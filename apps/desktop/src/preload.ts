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
} from "@codenoker/shared";

const api = {
  getSnapshot: () => ipcRenderer.invoke("codenoker:getSnapshot") as Promise<Snapshot>,
  createProject: (input: CreateProjectInput) => ipcRenderer.invoke("codenoker:createProject", input),
  deleteProject: (projectId: string) => ipcRenderer.invoke("codenoker:deleteProject", projectId),
  createThread: (input: CreateThreadInput) => ipcRenderer.invoke("codenoker:createThread", input),
  createRun: (input: CreateRunInput) => ipcRenderer.invoke("codenoker:createRun", input),
  cancelRun: (runId: string) => ipcRenderer.invoke("codenoker:cancelRun", runId),
  retryRun: (runId: string) => ipcRenderer.invoke("codenoker:retryRun", runId),
  saveProvider: (input: SaveProviderInput) => ipcRenderer.invoke("codenoker:saveProvider", input),
  deleteProvider: (input: string) => ipcRenderer.invoke("codenoker:deleteProvider", input),
  saveSettings: (input: SaveSettingsInput) => ipcRenderer.invoke("codenoker:saveSettings", input),
  testProvider: (providerId: string) =>
    ipcRenderer.invoke("codenoker:testProvider", providerId) as Promise<ProviderTestResult>,
  resolveApproval: (input: ResolveApprovalInput) => ipcRenderer.invoke("codenoker:resolveApproval", input),
  pickWorkspace: () => ipcRenderer.invoke("codenoker:pickWorkspace") as Promise<string | null>,
  pickModelsDir: () => ipcRenderer.invoke("codenoker:pickModelsDir") as Promise<string | null>,
  openPath: (targetPath: string) => ipcRenderer.invoke("codenoker:openPath", targetPath) as Promise<string>,
  startTerminal: (input: { command: string; cwd: string; shell?: string; timeoutMs?: number }) =>
    ipcRenderer.invoke("codenoker:startTerminal", input),
  writeTerminal: (sessionId: string, input: string) =>
    ipcRenderer.invoke("codenoker:writeTerminal", sessionId, input),
  stopTerminal: (sessionId: string) => ipcRenderer.invoke("codenoker:stopTerminal", sessionId),
  getTerminalOutput: (sessionId: string) => ipcRenderer.invoke("codenoker:getTerminalOutput", sessionId),
  listTerminals: () => ipcRenderer.invoke("codenoker:listTerminals"),
  navigateBrowser: (url: string) => ipcRenderer.invoke("codenoker:navigateBrowser", url),
  evaluateBrowser: (expression: string) => ipcRenderer.invoke("codenoker:evaluateBrowser", expression),
  browserScreenshot: () => ipcRenderer.invoke("codenoker:browserScreenshot"),
  getBrowserPage: () => ipcRenderer.invoke("codenoker:browserGetPage"),
  clearBrowser: () => ipcRenderer.invoke("codenoker:clearBrowser"),
  restartLlama: (args?: string[]) => ipcRenderer.invoke("codenoker:restartLlama", args),
  stopLlama: () => ipcRenderer.invoke("codenoker:stopLlama"),
  getLlamaArgs: () => ipcRenderer.invoke("codenoker:getLlamaArgs") as Promise<string[]>,
  isLlamaRunning: () => ipcRenderer.invoke("codenoker:isLlamaRunning") as Promise<boolean>,
  downloadModel: (url: string) => ipcRenderer.invoke("codenoker:downloadModel", url),
  pauseDownload: (id: string) => ipcRenderer.invoke("codenoker:pauseDownload", id),
  resumeDownload: (id: string) => ipcRenderer.invoke("codenoker:resumeDownload", id),
  cancelDownload: (id: string) => ipcRenderer.invoke("codenoker:cancelDownload", id),
  getDownloads: () => ipcRenderer.invoke("codenoker:getDownloads"),
  listLocalModels: () => ipcRenderer.invoke("codenoker:listLocalModels") as Promise<string[]>,
  getLicenseInfo: () => ipcRenderer.invoke("codenoker:getLicenseInfo"),
  refreshLicense: () => ipcRenderer.invoke("codenoker:refreshLicense"),
  openPurchase: () => ipcRenderer.invoke("codenoker:openPurchase"),
  onSnapshot: (listener: (snapshot: Snapshot) => void) => {
    const wrapped = (_event: unknown, payload: Snapshot) => listener(payload);
    ipcRenderer.on("codenoker:snapshot", wrapped);
    return () => ipcRenderer.removeListener("codenoker:snapshot", wrapped);
  },
  onEvent: (listener: (event: RunEvent) => void) => {
    const wrapped = (_event: unknown, payload: RunEvent) => listener(payload);
    ipcRenderer.on("codenoker:event", wrapped);
    return () => ipcRenderer.removeListener("codenoker:event", wrapped);
  },
  onLlamaLog: (listener: (log: string) => void) => {
    const wrapped = (_event: unknown, payload: string) => listener(payload);
    ipcRenderer.on("codenoker:llama-log", wrapped);
    return () => ipcRenderer.removeListener("codenoker:llama-log", wrapped);
  },
  onDownloadProgress: (listener: (progress: any) => void) => {
    const wrapped = (_event: unknown, payload: any) => listener(payload);
    ipcRenderer.on("codenoker:download-progress", wrapped);
    return () => ipcRenderer.removeListener("codenoker:download-progress", wrapped);
  }
};

contextBridge.exposeInMainWorld("codenoker", api);
