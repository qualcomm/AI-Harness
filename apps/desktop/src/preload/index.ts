import { contextBridge, ipcRenderer } from "electron";

// The main window also hosts the gateway's Control UI (http://127.0.0.1); only local file: pages get the bridge.
if (location.protocol === "file:") {
  contextBridge.exposeInMainWorld("harness", {
    setupInfo: (): Promise<{
      mode: "first-run" | "add";
      configPath: string;
      problem: string;
      hasExistingConfig: boolean;
      geniex: "unsupported" | "installed" | "missing";
    }> => ipcRenderer.invoke("setup:info"),
    installGenieX: (): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke("setup:install-geniex"),
    submitSetup: (input: {
      providers: {
        providerId: string;
        baseUrl: string;
        apiKey: string;
        models: { modelId: string; contextWindow: number }[];
      }[];
      primary: { provider: number; model: number };
    }): Promise<{ ok: boolean; error?: string; mode?: "first-run" | "add" }> =>
      ipcRenderer.invoke("setup:submit", input),
    openConfigFile: (): Promise<void> => ipcRenderer.invoke("setup:open-config"),
    quit: (): Promise<void> => ipcRenderer.invoke("setup:quit"),
  });
}
