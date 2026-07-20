import { app, BrowserWindow, dialog, ipcMain, Menu, shell } from "electron";
import type { MenuItemConstructorOptions, OpenDialogOptions } from "electron";
import path from "node:path";
import dns from "node:dns";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import crypto from "node:crypto";
import { machineIdSync } from "node-machine-id";

dns.setDefaultResultOrder("ipv4first");
import { spawn } from "node:child_process";
import { CodexCore } from "@codenoker/core";

// --- LICENSING SYSTEM CONFIG ---
const BASE_URL = "https://shreedevgajanankase.com/codenoker/server";
const API_BASE = `${BASE_URL}/api.php`; // CHANGE THIS
const LICENSE_FILE = path.join(app.getPath("userData"), "license.dat");

class LicenseManager {
  private static instance: LicenseManager;
  private status: any = { activated: false, trial_valid: false, days_left: 0 };
  private mid: string = "";

  private constructor() {
    try {
      this.mid = machineIdSync();
    } catch (e) {
      this.mid = "UNKNOWN-" + crypto.randomBytes(4).toString("hex");
    }
  }

  public static getInstance(): LicenseManager {
    if (!LicenseManager.instance) {
      LicenseManager.instance = new LicenseManager();
    }
    return LicenseManager.instance;
  }

  public getMachineId(): string {
    return this.mid;
  }

  // Verify with server
  public async syncWithServer(): Promise<any> {
    try {
      // First, ensure machine is registered (init trial)
      await fetch(`${API_BASE}?action=init&machine_id=${this.mid}`);

      // Get status
      const res = await fetch(`${API_BASE}?action=status&machine_id=${this.mid}`);
      const data = await res.json();

      this.status = data;

      // Local cache to allow offline launch if trial/active was recently verified
      fs.writeFileSync(LICENSE_FILE, JSON.stringify({
        ...data,
        last_check: Date.now()
      }));

      return data;
    } catch (e) {
      // Offline fallback: check local cache
      if (fs.existsSync(LICENSE_FILE)) {
        try {
           const cache = JSON.parse(fs.readFileSync(LICENSE_FILE, "utf8"));
           // Allow offline use for 24 hours since last check
           if (Date.now() - cache.last_check < 86400000) {
             this.status = cache;
             return cache;
           }
        } catch (err) {}
      }
      return this.status;
    }
  }

  public get isAuthorized(): boolean {
    return this.status.activated || this.status.trial_valid;
  }

  public get licenseInfo() {
    return {
      ...this.status,
      machineId: this.mid,
      purchaseUrl: `${BASE_URL}/buy.php?machine_id=${this.mid}`
    };
  }
}

const license = LicenseManager.getInstance();
// -------------------------------
import type {
  CreateProjectInput,
  CreateRunInput,
  CreateThreadInput,
  ResolveApprovalInput,
  RunEvent,
  SaveSettingsInput,
  SaveProviderInput,
  Snapshot
} from "@codenoker/shared";

const APP_ID = "com.codenoker.desktop";

let mainWindow: BrowserWindow | null = null;
let core: CodexCore | null = null;
let licensingHandlersRegistered = false;
let coreHandlersRegistered = false;
let llamaProcess: any = null;
let currentLlamaArgs: string[] = [];

function getModelsDir(): string {
  const settings = core?.getSnapshot()?.settings;
  const modelsDir = settings?.modelsDir;

  if (modelsDir && fs.existsSync(modelsDir)) {
    return modelsDir;
  }

  if (modelsDir) {
    console.warn(`Models directory in settings does not exist: ${modelsDir}. Falling back to default.`);
  }

  const defaultDir = path.join(app.getPath("userData"), "models");
  if (!fs.existsSync(defaultDir)) {
    fs.mkdirSync(defaultDir, { recursive: true });
  }
  return defaultDir;
}

interface ModelDownload {
  id: string;
  url: string;
  fileName: string;
  filePath: string;
  totalBytes: number;
  downloadedBytes: number;
  status: "downloading" | "paused" | "completed" | "error" | "cancelled";
  errorMessage?: string;
  createdAt: string;
}

const downloads = new Map<string, {
  info: ModelDownload;
  request?: http.ClientRequest;
  writeStream?: fs.WriteStream;
}>();

app.setName("CodeNoker");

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
    const status = await license.syncWithServer();
    const isAuthorized = license.isAuthorized;
    await createMainWindow();

    if (!isAuthorized) {
      mainWindow?.webContents.send("codenoker:license-status", {
        ...license.licenseInfo,
        expired: true
      });
      console.log("App not authorized. Machine ID:", license.getMachineId());
      return;
    }

    // Initialize core if authorized (Trial or Activated)
    const dataDir = path.join(app.getPath("userData"), "app-data");
    core = await CodexCore.create(dataDir);
    bindCoreEvents();
    registerIpcHandlers();

    mainWindow?.webContents.send("codenoker:license-status", { activated: true });

    // Default initial args
    const modelsDir = getModelsDir();
    const modelPath = path.join(modelsDir, "local-model.gguf");

    const mModelPath = app.isPackaged
      ? path.join(process.resourcesPath, "models", "mproj-local-model.gguf")
      : path.join(__dirname, "../../../models/mproj-local-model.gguf");

    currentLlamaArgs = [
//       "--model", fs.existsSync(modelPath) ? modelPath : "models/local-model.gguf",
//       "--mmproj", mModelPath,
      "--n-gpu-layers", "auto",
//       "--n-cpu-moe", "40",
      "--no-mmap",
      "--mlock",
      "--ctx-size", "4096",
      "-np", "1",
//       "--host", "127.0.0.1",
      "--cache-type-k", "q8_0",
      "--cache-type-v", "q8_0",
      "--port", "8123"
    ];

    // startLlamaServer(currentLlamaArgs);
  } catch (error) {
    const message = error instanceof Error ? `${error.message}\n\n${error.stack ?? ""}` : String(error);
    console.error("Failed to bootstrap CodeNoker:", error);
    dialog.showErrorBox("CodeNoker failed to start", message);
    app.quit();
  }
}

function startLlamaServer(args: string[]) {
  if (llamaProcess) {
    llamaProcess.kill();
    llamaProcess = null;
  }

  const isWin = process.platform === "win32";
  const binName = isWin ? "llama-server.exe" : "llama-server";

  const llamaPath = app.isPackaged
    ? path.join(process.resourcesPath, "bin", binName)
    : path.join(__dirname, "../../../bin", binName);

  console.log(`Starting llama server from: ${llamaPath} with args: ${args.join(" ")}`);
  mainWindow?.webContents.send("codenoker:llama-log", `\n--- Starting server ---\nCommand: ${binName} ${args.join(" ")}\n`);

  try {
    llamaProcess = spawn(llamaPath, args);

    llamaProcess.stdout.on("data", (data: Buffer) => {
      const log = data.toString();
      mainWindow?.webContents.send("codenoker:llama-log", log);
    });

    llamaProcess.stderr.on("data", (data: Buffer) => {
      const log = data.toString();
      mainWindow?.webContents.send("codenoker:llama-log", log);
    });

    llamaProcess.on("exit", (code: number | null) => {
      mainWindow?.webContents.send("codenoker:llama-log", `\n--- Server exited with code ${code} ---\n`);
      llamaProcess = null;
    });

    llamaProcess.on("error", (err: Error) => {
      mainWindow?.webContents.send("codenoker:llama-log", `\nFailed to start llama server: ${err.message}\n`);
    });
  } catch (err) {
    console.error("Llama server spawn error:", err);
    mainWindow?.webContents.send("codenoker:llama-log", `\nSpawn error: ${err instanceof Error ? err.message : String(err)}\n`);
  }
}

async function createMainWindow(): Promise<void> {
  if (mainWindow) {
    mainWindow.focus();
    return;
  }

  mainWindow = new BrowserWindow({
    width: 1560,
    height: 980,
    minWidth: 1280,
    minHeight: 840,
    backgroundColor: "#10161c",
    show: false,
    title: "CodeNoker",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
    if (llamaProcess) {
      llamaProcess.kill();
    }
  });

  attachDiagnostics(mainWindow);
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
            <h1 style="margin-top:0;">CodeNoker failed to load</h1>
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
//         {
//           label: "Open Workspace Folder...",
//           click: async () => {
//             const selected = await pickWorkspace();
//             if (selected) {
//               await shell.openPath(selected);
//             }
//           }
//         },
//         {
//           label: "Open App Data",
//           click: async () => {
//             await shell.openPath(app.getPath("userData"));
//           }
//         },
//         {
//           label: "Open Renderer Build",
//           click: async () => {
//             await shell.openPath(path.dirname(resolveRendererEntry()));
//           }
//         },
//         { type: "separator" },
        { role: "quit", label: "Exit" }
      ]
    },
//     {
//       label: "Edit",
//       submenu: [
//         { role: "undo" },
//         { role: "redo" },
//         { type: "separator" },
//         { role: "cut" },
//         { role: "copy" },
//         { role: "paste" },
//         { role: "selectAll" }
//       ]
//     },
    {
      label: "View",
      submenu: [
//         { role: "reload" },
//         { role: "forceReload" },
//         { role: "toggleDevTools" },
//         { type: "separator" },
//         { role: "resetZoom" },
//         { role: "zoomIn" },
//         { role: "zoomOut" },
//         { type: "separator" },
        { role: "togglefullscreen" }
      ]
    },
    {
      label: "Window",
      submenu: [
          { role: "minimize" },
//           { role: "zoom" },
//           { role: "close" }
      ]
    },
//     {
//       label: "Help",
//       submenu: [
//         {
//           label: "Open Project Repository",
//           click: async () => {
//             const repoPath = path.resolve(path.join(__dirname, "../../.."));
//             await shell.openPath(repoPath);
//           }
//         },
//         {
//           label: "Open Developer Tools",
//           click: () => {
//             mainWindow?.webContents.openDevTools({ mode: "detach" });
//           }
//         }
//       ]
//     }
  ];

  return Menu.buildFromTemplate(template);
}

function bindCoreEvents(): void {
  if (!core) {
    return;
  }

  core.on("snapshot", (snapshot: Snapshot) => {
    mainWindow?.webContents.send("codenoker:snapshot", snapshot);
  });

  core.on("event", (event: RunEvent) => {
    mainWindow?.webContents.send("codenoker:event", event);
  });
}

function registerIpcHandlers(): void {
  if (!licensingHandlersRegistered) {
    // Licensing Handlers (Always available)
    ipcMain.handle("codenoker:getLicenseInfo", () => license.licenseInfo);

    ipcMain.handle("codenoker:refreshLicense", async () => {
      const status = await license.syncWithServer();
      if (license.isAuthorized) {
        app.relaunch();
        app.exit();
      }
      return status;
    });

    ipcMain.handle("codenoker:openPurchase", () => {
      shell.openExternal(license.licenseInfo.purchaseUrl);
    });

    licensingHandlersRegistered = true;
  }

  if (coreHandlersRegistered || !license.isAuthorized || !core) {
    return;
  }

  ipcMain.handle("codenoker:getSnapshot", () => core?.getSnapshot());
  ipcMain.handle("codenoker:createProject", (_event, input: CreateProjectInput) => core?.createProject(input));
  ipcMain.handle("codenoker:deleteProject", (_event, projectId: string) => core?.deleteProject(projectId));
  ipcMain.handle("codenoker:createThread", (_event, input: CreateThreadInput) => core?.createThread(input));
  ipcMain.handle("codenoker:createRun", (_event, input: CreateRunInput) => core?.createRun(input));
  ipcMain.handle("codenoker:cancelRun", (_event, runId: string) => core?.cancelRun(runId));
  ipcMain.handle("codenoker:retryRun", (_event, runId: string) => core?.retryRun(runId));
  ipcMain.handle("codenoker:saveProvider", (_event, input: SaveProviderInput) => core?.saveProvider(input));
  ipcMain.handle("codenoker:deleteProvider", (_event, input: string) => core?.deleteProvider(input));
  ipcMain.handle("codenoker:saveSettings", (_event, input: SaveSettingsInput) => core?.saveSettings(input));
  ipcMain.handle("codenoker:testProvider", (_event, providerId: string) => core?.testProvider(providerId));
  ipcMain.handle("codenoker:resolveApproval", (_event, input: ResolveApprovalInput) => core?.resolveApproval(input));
  ipcMain.handle("codenoker:pickWorkspace", () => pickWorkspace());
  ipcMain.handle("codenoker:pickModelsDir", () => pickModelsDir());
  ipcMain.handle("codenoker:openPath", async (_event, targetPath: string) => shell.openPath(targetPath));

  // Llama control handlers
  ipcMain.handle("codenoker:restartLlama", (_event, args?: string[]) => {
    if (args) currentLlamaArgs = args;
    currentLlamaArgs.push("--host");
    currentLlamaArgs.push("127.0.0.1");
    startLlamaServer(currentLlamaArgs);
    return true;
  });

  ipcMain.handle("codenoker:stopLlama", () => {
    if (llamaProcess) {
      llamaProcess.kill();
      llamaProcess = null;
      mainWindow?.webContents.send("codenoker:llama-log", "\n--- Server stopped by user ---\n");
      return true;
    }
    return false;
  });

  ipcMain.handle("codenoker:getLlamaArgs", () => currentLlamaArgs);
  ipcMain.handle("codenoker:isLlamaRunning", () => llamaProcess !== null);

  ipcMain.handle("codenoker:downloadModel", async (_event, url: string) => {
    const id = crypto.randomUUID();
    const fileName = path.basename(new URL(url).pathname) || "model.gguf";
    const filePath = path.join(getModelsDir(), fileName);

    const info: ModelDownload = {
      id,
      url,
      fileName,
      filePath,
      totalBytes: 0,
      downloadedBytes: 0,
      status: "downloading",
      createdAt: new Date().toISOString()
    };

    const downloadState = { info };
    downloads.set(id, downloadState);
    startDownloadTask(id);
    return info;
  });

  ipcMain.handle("codenoker:pauseDownload", (_event, id: string) => {
    const state = downloads.get(id);
    if (state && state.info.status === "downloading") {
      state.request?.destroy();
      state.writeStream?.end();
      state.info.status = "paused";
      return true;
    }
    return false;
  });

  ipcMain.handle("codenoker:resumeDownload", (_event, id: string) => {
    const state = downloads.get(id);
    if (state && state.info.status === "paused") {
      state.info.status = "downloading";
      startDownloadTask(id);
      return true;
    }
    return false;
  });

  ipcMain.handle("codenoker:cancelDownload", (_event, id: string) => {
    const state = downloads.get(id);
    if (state) {
      state.request?.destroy();
      state.writeStream?.end();
      if (fs.existsSync(state.info.filePath)) {
        fs.unlinkSync(state.info.filePath);
      }
      downloads.delete(id);
      return true;
    }
    return false;
  });

  ipcMain.handle("codenoker:getDownloads", () => Array.from(downloads.values()).map(s => s.info));

  ipcMain.handle("codenoker:listLocalModels", async () => {
    const modelsDir = getModelsDir();
    if (!fs.existsSync(modelsDir)) return [];
    const files = fs.readdirSync(modelsDir);
    return files.filter(f => f.endsWith(".gguf")).map(f => ({
      name: f,
      path: path.join(modelsDir, f)
    }));
  });

  ipcMain.handle("codenoker:startTerminal", (_event, input: { command: string; cwd: string; shell?: string; timeoutMs?: number }) => {
    if (!core) return { success: false, error: "Core not initialized" };
    const session = core.startTerminalSession(input.command, input.cwd, input.shell as "default" | "powershell" | "bash" | undefined, input.timeoutMs);
    return session;
  });
  ipcMain.handle("codenoker:writeTerminal", (_event, sessionId: string, input: string) => {
    if (!core) return false;
    return core.writeTerminalInput(sessionId, input);
  });
  ipcMain.handle("codenoker:stopTerminal", (_event, sessionId: string) => {
    if (!core) return false;
    return core.stopTerminalSession(sessionId);
  });
  ipcMain.handle("codenoker:getTerminalOutput", (_event, sessionId: string) => {
    if (!core) return null;
    return core.getTerminalOutput(sessionId);
  });
  ipcMain.handle("codenoker:listTerminals", () => {
    if (!core) return [];
    return core.listTerminals();
  });
  ipcMain.handle("codenoker:navigateBrowser", (_event, url: string) => {
    if (!core) return { success: false, error: "Core not initialized" };
    return core.navigateBrowser(url);
  });
  ipcMain.handle("codenoker:evaluateBrowser", (_event, expression: string) => {
    if (!core) return { success: false, error: "Core not initialized" };
    return core.evaluateBrowser(expression);
  });
  ipcMain.handle("codenoker:browserScreenshot", () => {
    if (!core) return { success: false, error: "Core not initialized" };
    return core.browserScreenshot();
  });
  ipcMain.handle("codenoker:browserGetPage", () => {
    if (!core) return null;
    return core.getBrowserPage();
  });
  ipcMain.handle("codenoker:clearBrowser", () => {
    if (!core) return;
    core.clearBrowser();
  });

  coreHandlersRegistered = true;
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

async function pickModelsDir(): Promise<string | null> {
  console.log("Opening models directory picker...");
  const dialogOptions: OpenDialogOptions = {
    title: "Choose models download folder",
    properties: ["openDirectory", "createDirectory"]
  };

  try {
    const result = await dialog.showOpenDialog(mainWindow!, dialogOptions);

    if (result.canceled || result.filePaths.length === 0) {
      console.log("Models directory picker cancelled.");
      return null;
    }

    console.log("Selected models directory:", result.filePaths[0]);
    return result.filePaths[0];
  } catch (err) {
    console.error("Error showing models directory picker:", err);
    throw err;
  }
}

app.whenReady().then(bootstrap);

function startDownloadTask(id: string) {
  const state = downloads.get(id);
  if (!state) return;

  const { info } = state;
  const options: any = {
    headers: {}
  };

  if (info.downloadedBytes > 0) {
    options.headers["Range"] = `bytes=${info.downloadedBytes}-`;
  }

  const performRequest = (requestUrl: string) => {
    const req = https.get(requestUrl, options, (res) => {
      if (res.statusCode === 301 || res.statusCode === 302) {
        performRequest(res.headers.location!);
        return;
      }

      if (res.statusCode === 200 || res.statusCode === 206) {
        if (res.statusCode === 200) {
          info.totalBytes = parseInt(res.headers["content-length"] || "0", 10);
          info.downloadedBytes = 0;
        }

        const writeStream = fs.createWriteStream(info.filePath, { flags: info.downloadedBytes > 0 ? "a" : "w" });
        state.writeStream = writeStream;

        let lastUpdate = Date.now();
        let lastDownloaded = info.downloadedBytes;

        res.on("data", (chunk) => {
          info.downloadedBytes += chunk.length;
          writeStream.write(chunk);

          const now = Date.now();
          if (now - lastUpdate > 500) {
            const speed = (info.downloadedBytes - lastDownloaded) / ((now - lastUpdate) / 1000);
            mainWindow?.webContents.send("codenoker:download-progress", {
              id,
              downloadedBytes: info.downloadedBytes,
              totalBytes: info.totalBytes,
              speed
            });
            lastUpdate = now;
            lastDownloaded = info.downloadedBytes;
          }
        });

        res.on("end", () => {
          writeStream.end();
          if (info.downloadedBytes >= info.totalBytes) {
            info.status = "completed";
            mainWindow?.webContents.send("codenoker:download-progress", {
              id,
              downloadedBytes: info.downloadedBytes,
              totalBytes: info.totalBytes,
              speed: 0,
              status: "completed"
            });
          }
        });

        res.on("error", (err) => {
          info.status = "error";
          info.errorMessage = err.message;
          mainWindow?.webContents.send("codenoker:download-progress", { id, status: "error", errorMessage: err.message });
        });
      } else {
        info.status = "error";
        info.errorMessage = `Server responded with ${res.statusCode}`;
        mainWindow?.webContents.send("codenoker:download-progress", { id, status: "error", errorMessage: info.errorMessage });
      }
    });

    req.on("error", (err) => {
      info.status = "error";
      info.errorMessage = err.message;
      mainWindow?.webContents.send("codenoker:download-progress", { id, status: "error", errorMessage: err.message });
    });

    state.request = req;
  };

  performRequest(info.url);
}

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
