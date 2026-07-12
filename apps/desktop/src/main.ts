import { app, BrowserWindow, dialog, ipcMain, Menu, shell } from "electron";
import type { MenuItemConstructorOptions, OpenDialogOptions } from "electron";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CodexCore } from "@mcodex/core";
import type {
  CreateProjectInput,
  CreateRunInput,
  CreateThreadInput,
  ResolveApprovalInput,
  RunEvent,
  SaveSettingsInput,
  SaveProviderInput,
  Snapshot
} from "@mcodex/shared";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const APP_ID = "com.mcodex.desktop";

let mainWindow: BrowserWindow | null = null;
let core: CodexCore | null = null;
let handlersRegistered = false;

app.setName("mCodex");

if (process.platform === "win32") {
  app.setAppUserModelId(APP_ID);
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();

if (!gotSingleInstanceLock) {
  app.quit();
}

app.on("second-instance", () => {
  if (!mainWindow) {
    return;
  }

  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }

  mainWindow.focus();
});

process.on("uncaughtException", (error) => {
  console.error("Uncaught exception in desktop shell:", error);
});

process.on("unhandledRejection", (reason) => {
  console.error("Unhandled rejection in desktop shell:", reason);
});

async function bootstrap(): Promise<void> {
  try {
    await createMainWindow();
  } catch (error) {
    const message = error instanceof Error ? `${error.message}\n\n${error.stack ?? ""}` : String(error);
    console.error("Failed to bootstrap mCodex:", error);
    dialog.showErrorBox("mCodex failed to start", message);
    app.quit();
  }
}

async function createMainWindow(): Promise<void> {
  if (mainWindow) {
    mainWindow.focus();
    return;
  }

  const dataDir = path.join(app.getPath("userData"), "app-data");
  core = await CodexCore.create(dataDir);

  mainWindow = new BrowserWindow({
    width: 1560,
    height: 980,
    minWidth: 1280,
    minHeight: 840,
    backgroundColor: "#10161c",
    show: false,
    title: "mCodex",
    webPreferences: {
      // preload: path.join(__dirname, "../preload.cjs"),
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
  });

  attachDiagnostics(mainWindow);
  bindCoreEvents();
  registerIpcHandlers();
  Menu.setApplicationMenu(createApplicationMenu());

  await loadRenderer(mainWindow);
}

async function loadRenderer(window: BrowserWindow): Promise<void> {
  const devServerUrl = process.env.VITE_DEV_SERVER_URL;

  if (devServerUrl) {
    await window.loadURL(devServerUrl);
    window.webContents.openDevTools({ mode: "detach" });
    return;
  }

  await window.loadFile(resolveRendererEntry());
}

function resolveRendererEntry(): string {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, "ui", "dist", "index.html");
  }

  return path.join(__dirname, "../../ui/dist/index.html");
}

function attachDiagnostics(window: BrowserWindow): void {
  window.once("ready-to-show", () => {
    window.show();
  });

  window.webContents.on("did-fail-load", async (_event, code, description, validatedUrl) => {
    console.error("Renderer failed to load:", { code, description, validatedUrl });
    await window.loadURL(
      `data:text/html;charset=utf-8,${encodeURIComponent(`
        <html>
          <body style="margin:0;padding:32px;background:#10161c;color:#e9eee5;font-family:Segoe UI,sans-serif;">
            <h1 style="margin-top:0;">mCodex failed to load</h1>
            <p>The desktop shell opened, but the renderer assets did not load.</p>
            <pre style="white-space:pre-wrap;background:#151f27;padding:16px;border-radius:12px;">Code: ${code}
Description: ${description}
URL: ${validatedUrl}
Resolved renderer path: ${resolveRendererEntry()}</pre>
          </body>
        </html>
      `)}`
    );
  });

  window.webContents.on("render-process-gone", (_event, details) => {
    console.error("Renderer process exited:", details);
  });

  window.on("unresponsive", () => {
    console.error("Main window became unresponsive.");
  });
}

function createApplicationMenu(): Menu {
  const template: MenuItemConstructorOptions[] = [
    {
      label: "File",
      submenu: [
        {
          label: "Open Workspace Folder...",
          click: async () => {
            const selected = await pickWorkspace();
            if (selected) {
              await shell.openPath(selected);
            }
          }
        },
        {
          label: "Open App Data",
          click: async () => {
            await shell.openPath(app.getPath("userData"));
          }
        },
        {
          label: "Open Renderer Build",
          click: async () => {
            await shell.openPath(path.dirname(resolveRendererEntry()));
          }
        },
        { type: "separator" },
        { role: "quit", label: "Exit" }
      ]
    },
    {
      label: "Edit",
      submenu: [
        { role: "undo" },
        { role: "redo" },
        { type: "separator" },
        { role: "cut" },
        { role: "copy" },
        { role: "paste" },
        { role: "selectAll" }
      ]
    },
    {
      label: "View",
      submenu: [
        { role: "reload" },
        { role: "forceReload" },
        { role: "toggleDevTools" },
        { type: "separator" },
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { type: "separator" },
        { role: "togglefullscreen" }
      ]
    },
    {
      label: "Window",
      submenu: [{ role: "minimize" }, { role: "zoom" }, { role: "close" }]
    },
    {
      label: "Help",
      submenu: [
        {
          label: "Open Project Repository",
          click: async () => {
            const repoPath = path.resolve(path.join(__dirname, "../../.."));
            await shell.openPath(repoPath);
          }
        },
        {
          label: "Open Developer Tools",
          click: () => {
            mainWindow?.webContents.openDevTools({ mode: "detach" });
          }
        }
      ]
    }
  ];

  return Menu.buildFromTemplate(template);
}

function bindCoreEvents(): void {
  if (!core) {
    return;
  }

  core.on("snapshot", (snapshot: Snapshot) => {
    mainWindow?.webContents.send("mcodex:snapshot", snapshot);
  });

  core.on("event", (event: RunEvent) => {
    mainWindow?.webContents.send("mcodex:event", event);
  });
}

function registerIpcHandlers(): void {
  if (handlersRegistered) {
    return;
  }

  ipcMain.handle("mcodex:getSnapshot", () => core?.getSnapshot());
  ipcMain.handle("mcodex:createProject", (_event, input: CreateProjectInput) => core?.createProject(input));
  ipcMain.handle("mcodex:deleteProject", (_event, projectId: string) => core?.deleteProject(projectId));
  ipcMain.handle("mcodex:createThread", (_event, input: CreateThreadInput) => core?.createThread(input));
  ipcMain.handle("mcodex:createRun", (_event, input: CreateRunInput) => core?.createRun(input));
  ipcMain.handle("mcodex:cancelRun", (_event, runId: string) => core?.cancelRun(runId));
  ipcMain.handle("mcodex:retryRun", (_event, runId: string) => core?.retryRun(runId));
  ipcMain.handle("mcodex:saveProvider", (_event, input: SaveProviderInput) => core?.saveProvider(input));
  ipcMain.handle("mcodex:deleteProvider", (_event, input: string) => core?.deleteProvider(input));
  ipcMain.handle("mcodex:saveSettings", (_event, input: SaveSettingsInput) => core?.saveSettings(input));
  ipcMain.handle("mcodex:testProvider", (_event, providerId: string) => core?.testProvider(providerId));
  ipcMain.handle("mcodex:resolveApproval", (_event, input: ResolveApprovalInput) => core?.resolveApproval(input));
  ipcMain.handle("mcodex:pickWorkspace", () => pickWorkspace());
  ipcMain.handle("mcodex:openPath", async (_event, targetPath: string) => shell.openPath(targetPath));
  ipcMain.handle("mcodex:startTerminal", (_event, input: { command: string; cwd: string; shell?: string; timeoutMs?: number }) => {
    if (!core) return { success: false, error: "Core not initialized" };
    const session = core.startTerminalSession(input.command, input.cwd, input.shell as "default" | "powershell" | "bash" | undefined, input.timeoutMs);
    return session;
  });
  ipcMain.handle("mcodex:writeTerminal", (_event, sessionId: string, input: string) => {
    if (!core) return false;
    return core.writeTerminalInput(sessionId, input);
  });
  ipcMain.handle("mcodex:stopTerminal", (_event, sessionId: string) => {
    if (!core) return false;
    return core.stopTerminalSession(sessionId);
  });
  ipcMain.handle("mcodex:getTerminalOutput", (_event, sessionId: string) => {
    if (!core) return null;
    return core.getTerminalOutput(sessionId);
  });
  ipcMain.handle("mcodex:listTerminals", () => {
    if (!core) return [];
    return core.listTerminals();
  });
  ipcMain.handle("mcodex:navigateBrowser", (_event, url: string) => {
    if (!core) return { success: false, error: "Core not initialized" };
    return core.navigateBrowser(url);
  });
  ipcMain.handle("mcodex:evaluateBrowser", (_event, expression: string) => {
    if (!core) return { success: false, error: "Core not initialized" };
    return core.evaluateBrowser(expression);
  });
  ipcMain.handle("mcodex:browserScreenshot", () => {
    if (!core) return { success: false, error: "Core not initialized" };
    return core.browserScreenshot();
  });
  ipcMain.handle("mcodex:browserGetPage", () => {
    if (!core) return null;
    return core.getBrowserPage();
  });
  ipcMain.handle("mcodex:clearBrowser", () => {
    if (!core) return;
    core.clearBrowser();
  });

  handlersRegistered = true;
}

async function pickWorkspace(): Promise<string | null> {
  const dialogOptions: OpenDialogOptions = {
    title: "Choose a workspace folder",
    properties: ["openDirectory", "createDirectory"]
  };

  const result = mainWindow
    ? await dialog.showOpenDialog(mainWindow, dialogOptions)
    : await dialog.showOpenDialog(dialogOptions);

  if (result.canceled || result.filePaths.length === 0) {
    return null;
  }

  return result.filePaths[0];
}

app.whenReady().then(bootstrap);

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});

app.on("activate", () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    void createMainWindow();
    return;
  }

  mainWindow?.focus();
});
