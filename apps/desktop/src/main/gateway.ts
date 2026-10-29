import { ChildProcess, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { app } from "electron";
import { log } from "./log";

export type GatewayState = "stopped" | "starting" | "ready" | "crashed";

const DEFAULT_PORT = 18789;
const MAX_RESTARTS = 3;

function isPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once("error", () => resolve(false));
    srv.once("listening", () => srv.close(() => resolve(true)));
    srv.listen(port, "127.0.0.1");
  });
}

async function findFreePort(start: number): Promise<number> {
  for (let p = start; p < start + 50; p++) {
    if (await isPortFree(p)) {
      return p;
    }
  }
  throw new Error(`No free port found from ${start}`);
}

let lastProbeResult = "";

async function probe(port: number, route: string): Promise<boolean> {
  let result: string;
  let ok = false;
  try {
    const res = await fetch(`http://127.0.0.1:${port}${route}`, {
      signal: AbortSignal.timeout(2000),
    });
    result = `HTTP ${res.status}`;
    ok = res.ok;
  } catch (err) {
    result = `failed: ${String(err)}`;
  }
  // Polled every 500ms, so only log when the outcome changes.
  const line = `probe ${route} on ${port} ${result}`;
  if (line !== lastProbeResult) {
    lastProbeResult = line;
    log(line);
  }
  return ok;
}

/** Dev: node on PATH + repo root. Packaged: bundled Node + harness under resources. */
export function resolveLaunch(): { node: string; entry: string; cwd: string } {
  if (app.isPackaged) {
    const cwd = path.join(process.resourcesPath, "harness");
    return {
      node: path.join(process.resourcesPath, "runtime", "node.exe"),
      entry: path.join(cwd, "openclaw.mjs"),
      cwd,
    };
  }
  const cwd = path.resolve(__dirname, "..", "..", "..", "..");
  return { node: "node", entry: path.join(cwd, "openclaw.mjs"), cwd };
}

export class GatewayManager extends EventEmitter {
  state: GatewayState = "stopped";
  port = DEFAULT_PORT;
  private child: ChildProcess | null = null;
  private stopping = false;
  private restarts = 0;
  private logStream: fs.WriteStream | null = null;
  /** When the child process we started was spawned; null for an adopted or stopped gateway. */
  private startedAt: number | null = null;

  private setState(s: GatewayState): void {
    this.state = s;
    this.emit("state", s);
  }

  /** Start the gateway, or adopt one that is already healthy on the default port. */
  async start(): Promise<void> {
    if (this.child || this.state === "starting") {
      return;
    }
    this.stopping = false;
    this.setState("starting");

    if (await probe(DEFAULT_PORT, "/healthz")) {
      this.port = DEFAULT_PORT;
      this.setState("ready");
      return;
    }

    this.port = await findFreePort(DEFAULT_PORT);
    const { node, entry, cwd } = resolveLaunch();
    const logDir = path.join(app.getPath("userData"), "logs");
    fs.mkdirSync(logDir, { recursive: true });
    this.logStream = fs.createWriteStream(path.join(logDir, "gateway.log"), { flags: "a" });

    const child = spawn(node, [entry, "gateway", "run", "--allow-unconfigured", "--port", String(this.port)], {
      cwd,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.child = child;
    this.startedAt = Date.now();
    child.stdout?.pipe(this.logStream, { end: false });
    child.stderr?.pipe(this.logStream, { end: false });
    child.once("error", (err) => {
      this.logStream?.write(`[desktop] spawn error: ${err.message}\n`);
    });
    child.once("exit", (code) => {
      this.child = null;
      this.startedAt = null;
      this.logStream?.write(`[desktop] gateway exited with code ${code}\n`);
      if (this.stopping) {
        this.setState("stopped");
        return;
      }
      this.setState("crashed");
      if (this.restarts < MAX_RESTARTS) {
        this.restarts++;
        setTimeout(() => void this.start(), 1000 * this.restarts);
      }
    });

    // If the process dies while waiting, the exit handler above already set the state.
    if (await this.waitReady()) {
      this.restarts = 0;
      this.setState("ready");
    }
  }

  /** Waits for as long as the child is alive; cold starts on ARM64 can take minutes. */
  private async waitReady(): Promise<boolean> {
    while (this.child) {
      // /readyz waits for channels and sidecars (feishu, GenieX, ...), which can take minutes
      // on a cold start; the Control UI retries on its own, so liveness is enough to load it.
      if (await probe(this.port, "/healthz")) {
        return true;
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    return false;
  }

  async stop(): Promise<void> {
    this.stopping = true;
    const child = this.child;
    log(`stop() called, child pid=${child?.pid ?? "none"}`);
    if (!child) {
      this.setState("stopped");
      return;
    }
    await new Promise<void>((resolve) => {
      child.once("exit", () => resolve());
      // child.kill() only ends the node process; /T also ends what it spawned (e.g. geniex serve).
      const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
        windowsHide: true,
      });
      killer.stdout?.on("data", (d) => log(`taskkill: ${String(d).trim()}`));
      killer.stderr?.on("data", (d) => log(`taskkill err: ${String(d).trim()}`));
      killer.once("error", (err) => log(`taskkill spawn failed: ${String(err)}`));
    });
  }

  /**
   * Stops the gateway this app started and starts it again so changed config is loaded.
   * A gateway that was already running when the app launched is not ours to kill, and start()
   * would adopt it right back, so that case is refused instead of reported as a restart.
   */
  async restart(): Promise<{ ok: true } | { ok: false; error: string }> {
    if (this.state === "starting") {
      return { ok: false, error: "The gateway is still starting. Try again once it is running." };
    }
    if (!this.child && this.state === "ready") {
      return {
        ok: false,
        error: "This gateway was not started by this app (it was already running), so it cannot be restarted from here. Restart it manually.",
      };
    }
    log("restart() called");
    await this.stop();
    // start() adopts anything that still answers on the port, so make sure the old process is gone first.
    for (let i = 0; i < 20 && (await probe(this.port, "/healthz")); i++) {
      await new Promise((r) => setTimeout(r, 500));
    }
    if (await probe(this.port, "/healthz")) {
      return { ok: false, error: "The previous gateway is still running after being stopped." };
    }
    this.restarts = 0;
    void this.start();
    return { ok: true };
  }

  /**
   * A read-only picture for the status dialog. `owned` is false when the app adopted a gateway
   * that was already running, in which case there is no child process to report.
   */
  get snapshot(): { state: GatewayState; port: number; pid: number | null; owned: boolean; startedAt: number | null } {
    return {
      state: this.state,
      port: this.port,
      pid: this.child?.pid ?? null,
      owned: this.child !== null,
      startedAt: this.startedAt,
    };
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}/`;
  }

  get logDir(): string {
    return path.join(app.getPath("userData"), "logs");
  }
}
