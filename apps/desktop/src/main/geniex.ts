import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { resolveLaunch } from "./gateway";
import { log } from "./log";

export type GenieXState = "unsupported" | "installed" | "missing";

/** The installer (scripts/geniex-install.mjs) only supports Windows ARM64. */
export function isGenieXPlatform(): boolean {
  return process.platform === "win32" && process.arch === "arm64";
}

/** Looks for geniex on this process's PATH, honouring PATHEXT the way cmd.exe does. */
function isOnPath(env: NodeJS.ProcessEnv = process.env): boolean {
  const exts = (env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";").filter(Boolean);
  for (const dir of (env.PATH ?? "").split(path.delimiter)) {
    const trimmed = dir.trim().replace(/^"|"$/g, "");
    if (!trimmed) {
      continue;
    }
    for (const ext of ["", ...exts]) {
      try {
        if (fs.statSync(path.join(trimmed, `geniex${ext}`)).isFile()) {
          return true;
        }
      } catch {
        // not in this directory
      }
    }
  }
  return false;
}

export function detectGenieX(): GenieXState {
  if (!isGenieXPlatform()) {
    return "unsupported";
  }
  return isOnPath() ? "installed" : "missing";
}

export type InstallResult = { ok: true } | { ok: false; error: string };

const INSTALL_TIMEOUT_MS = 15 * 60_000;

/**
 * Runs the same script as `pnpm geniex:install` with the bundled Node. The script downloads the
 * latest installer, verifies its SHA-256 and launches it interactively, so the user answers the
 * installer's own prompts. It edits the machine PATH, which this process cannot see until restart.
 */
export function installGenieX(): Promise<InstallResult> {
  if (!isGenieXPlatform()) {
    return Promise.resolve({ ok: false, error: "GenieX 仅支持 Windows ARM64" });
  }
  const { node, cwd } = resolveLaunch();
  const script = path.join(cwd, "scripts", "geniex-install.mjs");
  if (!fs.existsSync(script)) {
    return Promise.resolve({ ok: false, error: `未找到安装脚本：${script}` });
  }

  log("geniex install start");
  return new Promise((resolve) => {
    const child = spawn(node, [script], { cwd, windowsHide: false, stdio: ["ignore", "pipe", "pipe"] });
    let tail = "";
    const collect = (d: Buffer) => {
      tail = (tail + d.toString()).slice(-2000);
    };
    child.stdout?.on("data", collect);
    child.stderr?.on("data", collect);
    const timer = setTimeout(() => child.kill(), INSTALL_TIMEOUT_MS);
    child.once("error", (err) => {
      clearTimeout(timer);
      resolve({ ok: false, error: `无法启动安装脚本：${err.message}` });
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      log(`geniex install exited with code ${code}`);
      if (code === 0) {
        resolve({ ok: true });
        return;
      }
      log(`geniex install output tail: ${tail}`);
      resolve({ ok: false, error: `安装未成功（退出码 ${code}）：\n${tail.trim()}` });
    });
  });
}
