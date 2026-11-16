// Copyright (c) 2026 Qualcomm Innovation Center, Inc.
// SPDX-License-Identifier: MIT
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { SdcppConfig } from "./config.js";

const LORA_EXTENSIONS = ["", ".safetensors", ".gguf", ".pt", ".ckpt"];
const SPLIT_SUFFIX = ".gateup-split";
const SPLIT_TIMEOUT_MS = 2 * 60 * 1000;

/** Finds the LoRA file for `name` in `dir`; the extension is optional. */
export function resolveLoraFile(dir: string, name: string): string | undefined {
  return LORA_EXTENSIONS.map((ext) => path.join(dir, `${name}${ext}`)).find((candidate) => {
    try {
      return fs.statSync(candidate).isFile();
    } catch {
      return false;
    }
  });
}

export function buildLoraTags(loras: Array<{ name: string; weight: number }>): string {
  return loras.map((l) => `<lora:${l.name}:${l.weight}>`).join("");
}

function runPython(config: SdcppConfig, scriptArgs: string[]): Promise<string> {
  // Without an explicit interpreter use the `py -3` launcher, like the step scripts do.
  const command = config.pythonPath ?? "py";
  const args = [...(config.pythonPath ? [] : ["-3"]), ...scriptArgs];
  return new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      { timeout: SPLIT_TIMEOUT_MS, windowsHide: true, encoding: "utf-8" },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(`${command} ${scriptArgs[0]} failed: ${stderr || err.message}`));
          return;
        }
        resolve(stdout.trim());
      },
    );
  });
}

/**
 * Qwen Image DiT here uses the diffusers layout (img_mlp.gate_layer + img_mlp.proj). ComfyUI-layout LoRAs fuse
 * those into img_mlp.gate_up, which sd-cli would silently drop. lora_split_gate_up.py rewrites such a LoRA into
 * `<name>.gateup-split.safetensors` (cached next to it), and that file is used instead.
 */
async function resolveEffectiveLoraName(config: SdcppConfig, name: string, file: string) {
  if (!config.loraSplitScript || !file.endsWith(".safetensors") || name.endsWith(SPLIT_SUFFIX)) {
    return name;
  }
  const baseName = path.parse(file).name;
  const splitName = `${baseName}${SPLIT_SUFFIX}`;
  const splitFile = path.join(config.loraDir, `${splitName}.safetensors`);
  if (fs.existsSync(splitFile) && fs.statSync(splitFile).mtimeMs >= fs.statSync(file).mtimeMs) {
    return splitName;
  }
  const out = await runPython(config, [config.loraSplitScript, file, splitFile]);
  return out.startsWith("converted") ? splitName : name;
}

/** Validates the given LoRAs and returns the prompt tags to append. Empty when there are none. */
export async function prepareLoraTags(
  config: SdcppConfig,
  loras: Array<{ name: string; weight: number }>,
): Promise<string> {
  const resolved: Array<{ name: string; weight: number }> = [];
  for (const lora of loras) {
    const file = resolveLoraFile(config.loraDir, lora.name);
    if (!file) {
      throw new Error(
        `LoRA '${lora.name}' not found in ${config.loraDir} (.safetensors/.gguf/.pt/.ckpt)`,
      );
    }
    resolved.push({
      name: await resolveEffectiveLoraName(config, lora.name, file),
      weight: lora.weight,
    });
  }
  return buildLoraTags(resolved);
}

/** Lines sd-cli prints when part of a LoRA does not match the DiT (wrong format or wrong base model). */
export function countLoraWarnings(log: string): number {
  return log.split(/\r?\n/).filter((l) => /unused lora tensor|skip incompatible LoRA/.test(l)).length;
}
