import fs from "node:fs";
import path from "node:path";
import { app } from "electron";

const MAX_BYTES = 5 * 1024 * 1024;
let stream: fs.WriteStream | null = null;

function open(): fs.WriteStream {
  if (stream) {
    return stream;
  }
  const dir = path.join(app.getPath("userData"), "logs");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "desktop.log");
  // Keep one previous generation instead of growing without bound.
  try {
    if (fs.statSync(file).size > MAX_BYTES) {
      fs.renameSync(file, `${file}.1`);
    }
  } catch {
    // no existing log yet
  }
  stream = fs.createWriteStream(file, { flags: "a" });
  return stream;
}

/** Diagnostic log of the desktop shell itself; the gateway's output goes to gateway.log. */
export function log(message: string): void {
  open().write(`${new Date().toISOString()} [desktop] ${message}\n`);
}
