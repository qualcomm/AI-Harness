import { dialog, ipcMain } from "electron";
import type { GatewayManager } from "./gateway";
import { log } from "./log";

/** Pages allowed to ask for a restart: the settings windows, nothing else (never the gateway's own UI). */
const ALLOWED_PAGES = ["agents.html", "orchestrator.html", "local-model.html"];

export type RestartOutcome = { ok: true } | { ok: false; cancelled?: boolean; error?: string };

/**
 * Confirms with the user, then restarts the gateway this app started. Shared by the settings
 * pages (through IPC) and the Config menu, so both ask the same question and refuse the same cases.
 */
export async function confirmAndRestart(gateway: GatewayManager, source: string): Promise<RestartOutcome> {
  // Restarting drops open chats and clears the per-session orchestrator mode, so confirm first.
  const { response } = await dialog.showMessageBox({
    type: "question",
    buttons: ["Restart", "Cancel"],
    defaultId: 1,
    cancelId: 1,
    message: "Restart the gateway?",
    detail:
      "Active conversations will be interrupted, and the orchestrator mode chosen for each session will be reset (choose Dynamic again after the restart).",
  });
  if (response !== 0) {
    return { ok: false, cancelled: true };
  }
  const result = await gateway.restart();
  log(`gateway restart requested from ${source}: ${result.ok ? "ok" : result.error}`);
  return result;
}

/**
 * Registers the restart channel. Lives apart from the two settings windows so neither has to
 * import the gateway, and the channel exists once no matter which window is opened first.
 */
export function registerGatewayControl(gateway: GatewayManager): void {
  ipcMain.handle("gateway:restart", async (e) => {
    const url = e.senderFrame?.url ?? "";
    if (!url.startsWith("file:") || !ALLOWED_PAGES.some((p) => url.endsWith(p))) {
      return { ok: false, error: "forbidden" };
    }
    return confirmAndRestart(gateway, "settings");
  });
}
