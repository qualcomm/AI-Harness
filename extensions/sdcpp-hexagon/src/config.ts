// Copyright (c) 2026 Qualcomm Innovation Center, Inc.
// SPDX-License-Identifier: MIT
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const SDCPP_PROVIDER_ID = "sdcpp-hexagon";
export const SDCPP_DEFAULT_MODEL = "qwen-image-2.1-turbo";

export const DIFFUSION_MODEL_FILE = "Qwen-Image-2.1-Turbo-FP8.safetensors";
export const LLM_MODEL_FILE = "Qwen_Qwen3-VL-8B-Instruct-Q4_0.gguf";
export const VAE_MODEL_FILE = "qwen_image_2.1_vae_bf16.safetensors";
// Vision tower of the text encoder; only needed to read reference images when editing.
export const MMPROJ_FILE = "mmproj-Qwen_Qwen3-VL-8B-Instruct-f16.gguf";

export type SdcppLora = { name: string; weight: number };
/** A named edit style: selecting it as the model applies `loras` to the reference-image edit. */
export type SdcppStyle = { loras: SdcppLora[]; promptPrefix?: string };
export type SdcppLoraApplyMode = "auto" | "at_runtime" | "immediately";

export type SdcppConfig = {
  sdCliPath: string;
  htpPackageDir: string;
  modelDir: string;
  backend: string;
  threads: number;
  seed?: number;
  timeoutMs: number;
  /** Edit styles by model name, e.g. `anime`. Text-to-image never uses a style. */
  styles: Record<string, SdcppStyle>;
  /** Longest side (px) edits are scaled down to when `size` is not given. */
  editMaxSide: number;
  loraDir: string;
  loraApplyMode: SdcppLoraApplyMode;
  /** lora_split_gate_up.py; when unset, LoRA files are used as-is. */
  loraSplitScript?: string;
  /** Python used to run `loraSplitScript`; defaults to the `py -3` launcher. */
  pythonPath?: string;
};

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function readInt(value: unknown, min: number): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= min ? value : undefined;
}

function readLoras(value: unknown): SdcppLora[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const loras: SdcppLora[] = [];
  for (const item of value) {
    const entry = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
    const name = readString(entry.name);
    if (!name) {
      continue;
    }
    const weight =
      typeof entry.weight === "number" && Number.isFinite(entry.weight) ? entry.weight : 1;
    loras.push({ name, weight });
  }
  return loras;
}

function readStyles(value: unknown): Record<string, SdcppStyle> {
  const styles: Record<string, SdcppStyle> = {};
  if (!value || typeof value !== "object") {
    return styles;
  }
  for (const [id, raw] of Object.entries(value as Record<string, unknown>)) {
    const entry = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const loras = readLoras(entry.loras);
    if (id.trim() && loras.length > 0) {
      styles[id.trim()] = { loras, promptPrefix: readString(entry.promptPrefix) };
    }
  }
  return styles;
}

type ConfigLike = { plugins?: { entries?: Record<string, { config?: unknown } | undefined> } };

/** Reads `plugins.entries.sdcpp-hexagon.config`; every field falls back to the step-script layout. */
export function resolveSdcppConfig(cfg?: unknown, homeDir: string = os.homedir()): SdcppConfig {
  const raw = (cfg as ConfigLike | undefined)?.plugins?.entries?.[SDCPP_PROVIDER_ID]?.config;
  const c = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const root = path.join(homeDir, "qwen21_npu");
  const modelDir = readString(c.modelDir) ?? path.join(root, "models");
  const applyMode = c.loraApplyMode;
  return {
    sdCliPath:
      readString(c.sdCliPath) ??
      path.join(root, "stable-diffusion.cpp-hexagon", "pkg-hexagon", "bin", "sd-cli.exe"),
    htpPackageDir: readString(c.htpPackageDir) ?? path.join(root, "htp-package"),
    modelDir,
    backend: readString(c.backend) ?? "diffusion=HTP0,te=HTP0,vae=HTP0",
    threads: readInt(c.threads, 1) ?? 4,
    seed: readInt(c.seed, 0),
    timeoutMs: readInt(c.timeoutMs, 1000) ?? 15 * 60 * 1000,
    styles: readStyles(c.styles),
    editMaxSide: readInt(c.editMaxSide, 64) ?? 768,
    loraDir: readString(c.loraDir) ?? path.join(modelDir, "loras"),
    loraApplyMode:
      applyMode === "at_runtime" || applyMode === "immediately" ? applyMode : "auto",
    loraSplitScript: readString(c.loraSplitScript),
    pythonPath: readString(c.pythonPath),
  };
}

export function isSdcppSupportedPlatform(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): boolean {
  return platform === "win32" && arch === "arm64";
}

/** Paths that must exist before a generation can start; editing also needs the vision projector. */
export function listRequiredPaths(config: SdcppConfig, opts?: { edit?: boolean }): string[] {
  return [
    config.sdCliPath,
    config.htpPackageDir,
    path.join(config.modelDir, DIFFUSION_MODEL_FILE),
    path.join(config.modelDir, LLM_MODEL_FILE),
    path.join(config.modelDir, VAE_MODEL_FILE),
    ...(opts?.edit ? [path.join(config.modelDir, MMPROJ_FILE)] : []),
  ];
}

export function findMissingPaths(config: SdcppConfig, opts?: { edit?: boolean }): string[] {
  return listRequiredPaths(config, opts).filter((p) => !fs.existsSync(p));
}
