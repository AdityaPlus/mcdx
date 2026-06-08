const { contextBridge, ipcRenderer } = require("electron");

const api = {
  getSnapshot: () => ipcRenderer.invoke("mcodex:getSnapshot"),
  createProject: (input) => ipcRenderer.invoke("mcodex:createProject", input),
  deleteProject: (projectId) => ipcRenderer.invoke("mcodex:deleteProject", projectId),
  createThread: (input) => ipcRenderer.invoke("mcodex:createThread", input),
  createRun: (input) => ipcRenderer.invoke("mcodex:createRun", input),
  cancelRun: (runId) => ipcRenderer.invoke("mcodex:cancelRun", runId),
  retryRun: (runId) => ipcRenderer.invoke("mcodex:retryRun", runId),
  saveProvider: (input) => ipcRenderer.invoke("mcodex:saveProvider", input),
  saveSettings: (input) => ipcRenderer.invoke("mcodex:saveSettings", input),
  testProvider: (providerId) => ipcRenderer.invoke("mcodex:testProvider", providerId),
  resolveApproval: (input) => ipcRenderer.invoke("mcodex:resolveApproval", input),
  pickWorkspace: () => ipcRenderer.invoke("mcodex:pickWorkspace"),
  openPath: (targetPath) => ipcRenderer.invoke("mcodex:openPath", targetPath),
  onSnapshot: (listener) => {
    const wrapped = (_event, payload) => listener(payload);
    ipcRenderer.on("mcodex:snapshot", wrapped);
    return () => ipcRenderer.removeListener("mcodex:snapshot", wrapped);
  },
  onEvent: (listener) => {
    const wrapped = (_event, payload) => listener(payload);
    ipcRenderer.on("mcodex:event", wrapped);
    return () => ipcRenderer.removeListener("mcodex:event", wrapped);
  }
};

contextBridge.exposeInMainWorld("mcodex", api);
