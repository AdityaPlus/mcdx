import { contextBridge, ipcRenderer } from "electron";
import type {
  CreateProjectInput,
  CreateRunInput,
  CreateThreadInput,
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
  retryRun: (runId: string) => ipcRenderer.invoke("mcodex:retryRun", runId),
  saveProvider: (input: SaveProviderInput) => ipcRenderer.invoke("mcodex:saveProvider", input),
  saveSettings: (input: SaveSettingsInput) => ipcRenderer.invoke("mcodex:saveSettings", input),
  testProvider: (providerId: string) =>
    ipcRenderer.invoke("mcodex:testProvider", providerId) as Promise<ProviderTestResult>,
  resolveApproval: (input: ResolveApprovalInput) => ipcRenderer.invoke("mcodex:resolveApproval", input),
  pickWorkspace: () => ipcRenderer.invoke("mcodex:pickWorkspace") as Promise<string | null>,
  openPath: (targetPath: string) => ipcRenderer.invoke("mcodex:openPath", targetPath) as Promise<string>,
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
