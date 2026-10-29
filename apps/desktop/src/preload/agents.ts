import { contextBridge, ipcRenderer } from "electron";

// Separate from the setup and orchestrator preloads so each window only sees its own channels.
if (location.protocol === "file:") {
  contextBridge.exposeInMainWorld("agentsApi", {
    load: (): Promise<unknown> => ipcRenderer.invoke("agents:load"),
    save: (input: unknown): Promise<unknown> => ipcRenderer.invoke("agents:save", input),
    close: (): Promise<void> => ipcRenderer.invoke("agents:close"),
    restartGateway: (): Promise<{ ok: boolean; cancelled?: boolean; error?: string }> =>
      ipcRenderer.invoke("gateway:restart"),
  });
}
