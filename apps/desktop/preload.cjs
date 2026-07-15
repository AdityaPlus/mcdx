const { contextBridge, ipcRenderer } = require("electron");

const api = {
  getSnapshot: () => ipcRenderer.invoke("codenoker:getSnapshot"),
  createProject: (input) => ipcRenderer.invoke("codenoker:createProject", input),
  deleteProject: (projectId) => ipcRenderer.invoke("codenoker:deleteProject", projectId),
  createThread: (input) => ipcRenderer.invoke("codenoker:createThread", input),
  createRun: (input) => ipcRenderer.invoke("codenoker:createRun", input),
  cancelRun: (runId) => ipcRenderer.invoke("codenoker:cancelRun", runId),
  retryRun: (runId) => ipcRenderer.invoke("codenoker:retryRun", runId),
  saveProvider: (input) => ipcRenderer.invoke("codenoker:saveProvider", input),
  saveSettings: (input) => ipcRenderer.invoke("codenoker:saveSettings", input),
  testProvider: (providerId) => ipcRenderer.invoke("codenoker:testProvider", providerId),
  resolveApproval: (input) => ipcRenderer.invoke("codenoker:resolveApproval", input),
  pickWorkspace: () => ipcRenderer.invoke("codenoker:pickWorkspace"),
  openPath: (targetPath) => ipcRenderer.invoke("codenoker:openPath", targetPath),
  onSnapshot: (listener) => {
    const wrapped = (_event, payload) => listener(payload);
    ipcRenderer.on("codenoker:snapshot", wrapped);
    return () => ipcRenderer.removeListener("codenoker:snapshot", wrapped);
  },
  onEvent: (listener) => {
    const wrapped = (_event, payload) => listener(payload);
    ipcRenderer.on("codenoker:event", wrapped);
    return () => ipcRenderer.removeListener("codenoker:event", wrapped);
  },
  onLlamaLog: (listener) => {
    const wrapped = (_event, payload) => listener(payload);
    ipcRenderer.on("codenoker:llama-log", wrapped);
    return () => ipcRenderer.removeListener("codenoker:llama-log", wrapped);
  }
};

contextBridge.exposeInMainWorld("codenoker", api);
