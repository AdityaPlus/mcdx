import { contextBridge, ipcRenderer } from "electron";
import type {
  CreateProjectInput,
  CreateRunInput,
  CreateThreadInput,
  FileInput,
  ProviderTestResult,
  ResolveApprovalInput,
  RunEvent,
  SaveSettingsInput,
  SaveProviderInput,
  Snapshot
} from "@mcodex/shared";

const api = {
  getSnapshot: () => ipcRenderer.invoke("mcodex:getSnapshot") as Promise<Snapshot>,
  createProject: (input: CreateProjectInput) => ipcRenderer.invoke("mcodex:createProject", input),
  deleteProject: (projectId: string) => ipcRenderer.invoke("mcodex:deleteProject", projectId),
  createThread: (input: CreateThreadInput) => ipcRenderer.invoke("mcodex:createThread", input),
  createRun: (input: CreateRunInput) => ipcRenderer.invoke("mcodex:createRun", input),
  cancelRun: (runId: string) => ipcRenderer.invoke("mcodex:cancelRun", runId),
  retryRun: (runId: string) => ipcRenderer.invoke("mcodex:retryRun", runId),
  saveProvider: (input: SaveProviderInput) => ipcRenderer.invoke("mcodex:saveProvider", input),
  deleteProvider: (input: string) => ipcRenderer.invoke("mcodex:deleteProvider", input),
  saveSettings: (input: SaveSettingsInput) => ipcRenderer.invoke("mcodex:saveSettings", input),
  testProvider: (providerId: string) =>
    ipcRenderer.invoke("mcodex:testProvider", providerId) as Promise<ProviderTestResult>,
  resolveApproval: (input: ResolveApprovalInput) => ipcRenderer.invoke("mcodex:resolveApproval", input),
  pickWorkspace: () => ipcRenderer.invoke("mcodex:pickWorkspace") as Promise<string | null>,
  openPath: (targetPath: string) => ipcRenderer.invoke("mcodex:openPath", targetPath) as Promise<string>,
  startTerminal: (input: { command: string; cwd: string; shell?: string; timeoutMs?: number }) =>
    ipcRenderer.invoke("mcodex:startTerminal", input),
  writeTerminal: (sessionId: string, input: string) =>
    ipcRenderer.invoke("mcodex:writeTerminal", sessionId, input),
  stopTerminal: (sessionId: string) => ipcRenderer.invoke("mcodex:stopTerminal", sessionId),
  getTerminalOutput: (sessionId: string) => ipcRenderer.invoke("mcodex:getTerminalOutput", sessionId),
  listTerminals: () => ipcRenderer.invoke("mcodex:listTerminals"),
  navigateBrowser: (url: string) => ipcRenderer.invoke("mcodex:navigateBrowser", url),
  evaluateBrowser: (expression: string) => ipcRenderer.invoke("mcodex:evaluateBrowser", expression),
  browserScreenshot: () => ipcRenderer.invoke("mcodex:browserScreenshot"),
  getBrowserPage: () => ipcRenderer.invoke("mcodex:browserGetPage"),
  clearBrowser: () => ipcRenderer.invoke("mcodex:clearBrowser"),
  onSnapshot: (listener: (snapshot: Snapshot) => void) => {
    const wrapped = (_event: unknown, payload: Snapshot) => listener(payload);
    ipcRenderer.on("mcodex:snapshot", wrapped);
    return () => ipcRenderer.removeListener("mcodex:snapshot", wrapped);
  },
  onEvent: (listener: (event: RunEvent) => void) => {
    const wrapped = (_event: unknown, payload: RunEvent) => listener(payload);
    ipcRenderer.on("mcodex:event", wrapped);
    return () => ipcRenderer.removeListener("mcodex:event", wrapped);
  }
};

contextBridge.exposeInMainWorld("mcodex", api);
