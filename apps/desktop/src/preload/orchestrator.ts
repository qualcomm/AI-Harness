import { contextBridge, ipcRenderer } from "electron";

// Separate from index.ts so the setup form and this window each only see their own channels.
if (location.protocol === "file:") {
  contextBridge.exposeInMainWorld("orchestrator", {
    load: (): Promise<unknown> => ipcRenderer.invoke("orchestrator:load"),
    save: (input: unknown): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke("orchestrator:save", input),
    close: (): Promise<void> => ipcRenderer.invoke("orchestrator:close"),
    restartGateway: (): Promise<{ ok: boolean; cancelled?: boolean; error?: string }> =>
      ipcRenderer.invoke("gateway:restart"),
  });
}
