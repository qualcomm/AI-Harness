// Copyright (c) 2026 Qualcomm Innovation Center, Inc.
// SPDX-License-Identifier: MIT
import path from "node:path";
import {
  DIFFUSION_MODEL_FILE,
  LLM_MODEL_FILE,
  MMPROJ_FILE,
  VAE_MODEL_FILE,
  type SdcppConfig,
} from "./config.js";

export const DEFAULT_SIZE = { width: 1024, height: 1024 } as const;

// Qwen Image 2.1 Turbo 8-step schedule (the sd.cpp fork has no named preset for it)
const TURBO_SIGMAS = "1.0,0.978453,0.95418,0.926626,0.89508,0.845148,0.704534,0.414568,0.0";

/** Parses "1024x768"; falls back to the default for missing/invalid input. Dimensions snap to a multiple of 32. */
export function parseSize(size: string | undefined): { width: number; height: number } {
  const m = size?.trim().match(/^(\d{2,5})\s*[x×]\s*(\d{2,5})$/i);
  if (!m) {
    return { ...DEFAULT_SIZE };
  }
  const align = (n: number) => Math.max(32, Math.round(n / 32) * 32);
  return { width: align(Number(m[1])), height: align(Number(m[2])) };
}

/**
 * Output size for an edit when `size` is not given: follow the reference image's aspect ratio, scaled down so the
 * longest side is at most `maxSide`, with both sides a multiple of 32.
 */
export function fitEditSize(
  source: { width: number; height: number },
  maxSide: number,
): { width: number; height: number } {
  const scale = Math.min(1, maxSide / Math.max(source.width, source.height));
  const align = (n: number) => Math.max(32, Math.round((n * scale) / 32) * 32);
  return { width: align(source.width), height: align(source.height) };
}

export function buildSdCliArgs(params: {
  config: SdcppConfig;
  promptFile: string;
  outputPath: string;
  width: number;
  height: number;
  seed: number;
  /** Reference image files for an edit; makes the text encoder load its vision projector. */
  refImages?: string[];
  /** Whether LoRA tags are present in the prompt. */
  useLora?: boolean;
}): string[] {
  const { config, promptFile, outputPath, width, height, seed } = params;
  const refImages = params.refImages ?? [];
  return [
    "--diffusion-model",
    path.join(config.modelDir, DIFFUSION_MODEL_FILE),
    "--vae",
    path.join(config.modelDir, VAE_MODEL_FILE),
    "--llm",
    path.join(config.modelDir, LLM_MODEL_FILE),
    "--prompt-file",
    promptFile,
    "--sigmas",
    TURBO_SIGMAS,
    "--steps",
    "8",
    "--cfg-scale",
    "1.0",
    "--sampling-method",
    "euler",
    "-W",
    String(width),
    "-H",
    String(height),
    "--seed",
    String(seed),
    "-t",
    String(config.threads),
    "--fa",
    "--backend",
    config.backend,
    "--params-backend",
    "all=disk",
    "--vae-tiling",
    "--vae-tile-size",
    "64x64",
    // Required on HTP0, not an optimization: the Hexagon backend repacks F16 conv weights and only the
    // direct-conv kernel reads that layout.
    "--vae-conv-direct",
    ...(params.useLora
      ? ["--lora-model-dir", config.loraDir, "--lora-apply-mode", config.loraApplyMode]
      : []),
    ...(refImages.length > 0
      ? [
          "--llm_vision",
          path.join(config.modelDir, MMPROJ_FILE),
          ...refImages.flatMap((file) => ["-r", file]),
        ]
      : []),
    "-v",
    "-o",
    outputPath,
  ];
}
