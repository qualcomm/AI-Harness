import { contextBridge, ipcRenderer } from "electron";

// Separate from the other preloads so each window only sees its own channels.
if (location.protocol === "file:") {
  contextBridge.exposeInMainWorld("localModelApi", {
    load: (): Promise<unknown> => ipcRenderer.invoke("localmodel:load"),
    save: (input: unknown): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke("localmodel:save", input),
    close: (): Promise<void> => ipcRenderer.invoke("localmodel:close"),
    restartGateway: (): Promise<{ ok: boolean; cancelled?: boolean; error?: string }> =>
      ipcRenderer.invoke("gateway:restart"),
  });
}
