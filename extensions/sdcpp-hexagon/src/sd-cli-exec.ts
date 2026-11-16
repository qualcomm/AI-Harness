// Copyright (c) 2026 Qualcomm Innovation Center, Inc.
// SPDX-License-Identifier: MIT
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { findMissingPaths, isSdcppSupportedPlatform, type SdcppConfig, type SdcppStyle } from "./config.js";
import { fileExtensionForMime, readImageSize } from "./image-size.js";
import { countLoraWarnings, prepareLoraTags } from "./lora.js";
import { buildSdCliArgs, fitEditSize, parseSize } from "./sd-cli-args.js";

const MAX_LOG_BYTES = 4 * 1024 * 1024;
const SIGNING_HINT =
  "Check that the HTP libraries are signed (libggml-htp.cat next to libggml-htp-vNN.so) and that Windows test-signing is on.";

/** Best-effort: killing only sd-cli would leave any descendants (and the NPU session) alive after a timeout. */
function killProcessTreeWindows(pid: number): void {
  try {
    spawn("taskkill", ["/F", "/T", "/PID", String(pid)], {
      stdio: "ignore",
      detached: true,
      windowsHide: true,
    });
  } catch {
    // nothing more to do if taskkill itself cannot spawn
  }
}

/** sd-cli can exit 0 after a failed NPU session, so the log is checked as well as the exit code. */
export function findLogError(log: string): string | undefined {
  const line = log.split(/\r?\n/).find((l) => /failed to open session|\[ERROR/.test(l));
  return line?.replace(/^\s*\[ERROR\s*\]\s*\S+\s*-\s*/, "").trim();
}

function runSdCli(params: {
  config: SdcppConfig;
  args: string[];
}): Promise<{ code: number | null; log: string }> {
  const { config, args } = params;
  // FastRPC loads libggml-htp-vNN.so from CDSP_LIBRARY_PATH (the NPU is the CDSP domain) and checks it
  // against the signed libggml-htp.cat next to it.
  const env = {
    ...process.env,
    CDSP_LIBRARY_PATH: config.htpPackageDir,
    ADSP_LIBRARY_PATH: config.htpPackageDir,
    PATH: `${config.htpPackageDir}${path.delimiter}${process.env.PATH ?? ""}`,
    GGML_HEXAGON_VERBOSE: "1",
  };
  return new Promise((resolve, reject) => {
    const child = spawn(config.sdCliPath, args, { env, windowsHide: true });
    let log = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid) {
        killProcessTreeWindows(child.pid);
      }
    }, config.timeoutMs);
    const collect = (chunk: Buffer) => {
      if (log.length < MAX_LOG_BYTES) {
        log += chunk.toString("utf-8");
      }
    };
    child.stdout?.on("data", collect);
    child.stderr?.on("data", collect);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new Error(`sd-cli timed out after ${config.timeoutMs}ms and was killed`));
        return;
      }
      resolve({ code, log });
    });
  });
}

// The NPU runs one session at a time; later requests wait for earlier ones.
let queueTail: Promise<unknown> = Promise.resolve();

function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const run = queueTail.then(task, task);
  queueTail = run.catch(() => undefined);
  return run;
}

export type SdcppImage = {
  buffer: Buffer;
  width: number;
  height: number;
  seed: number;
  /** sd-cli lines about LoRA tensors that did not match the DiT; > 0 means the LoRA is only partly applied. */
  loraWarnings: number;
};

export type SdcppRefImage = { buffer: Buffer; mimeType: string };

export function generateWithSdCli(params: {
  config: SdcppConfig;
  prompt: string;
  size?: string;
  /** Reference images; their presence switches to edit mode. */
  refImages?: SdcppRefImage[];
  /** Style whose LoRAs are applied. Only honored in edit mode. */
  style?: SdcppStyle;
}): Promise<SdcppImage> {
  const { config, prompt } = params;
  const refImages = params.refImages ?? [];
  const isEdit = refImages.length > 0;
  if (!isSdcppSupportedPlatform()) {
    return Promise.reject(
      new Error(
        `sdcpp-hexagon is only available on Windows ARM64 (this host is ${process.platform}/${process.arch}).`,
      ),
    );
  }
  const missing = findMissingPaths(config, { edit: isEdit });
  if (missing.length > 0) {
    return Promise.reject(
      new Error(`sdcpp-hexagon setup incomplete, missing: ${missing.join(", ")}`),
    );
  }
  // Text-to-image never applies a style; a style only makes sense on top of a reference image.
  const style = isEdit ? params.style : undefined;
  // Explicit size wins; otherwise an edit follows the reference image, scaled down to editMaxSide.
  const refSize = isEdit ? readImageSize(refImages[0].buffer) : undefined;
  const { width, height } =
    !params.size && refSize ? fitEditSize(refSize, config.editMaxSide) : parseSize(params.size);
  const seed = config.seed ?? Math.floor(Math.random() * 0x7fffffff);

  return enqueue(async () => {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "sdcpp-hexagon-"));
    try {
      const promptFile = path.join(dir, "prompt.txt");
      const outputPath = path.join(dir, "out.png");
      const refFiles: string[] = [];
      for (const [i, ref] of refImages.entries()) {
        const file = path.join(dir, `ref-${i + 1}${fileExtensionForMime(ref.mimeType)}`);
        await fs.promises.writeFile(file, ref.buffer);
        refFiles.push(file);
      }
      // sd-cli resolves <lora:name:weight> tags in --lora-model-dir and strips them from the prompt
      const loraTags = style ? await prepareLoraTags(config, style.loras) : "";
      const text = `${style?.promptPrefix ? `${style.promptPrefix} ` : ""}${prompt}${loraTags}`;
      // UTF-8 without BOM, via a file: avoids command-line quoting and keeps Chinese/other text intact
      await fs.promises.writeFile(promptFile, text, "utf-8");
      const args = buildSdCliArgs({
        config,
        promptFile,
        outputPath,
        width,
        height,
        seed,
        refImages: refFiles,
        useLora: Boolean(style),
      });
      const { code, log } = await runSdCli({ config, args });
      const logError = findLogError(log);
      if (code !== 0 || logError || !fs.existsSync(outputPath)) {
        throw new Error(`sd-cli failed: ${logError ?? `exit code ${code}`}. ${SIGNING_HINT}`);
      }
      return {
        buffer: await fs.promises.readFile(outputPath),
        width,
        height,
        seed,
        loraWarnings: countLoraWarnings(log),
      };
    } finally {
      await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });
}
