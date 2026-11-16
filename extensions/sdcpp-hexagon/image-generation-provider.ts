// Copyright (c) 2026 Qualcomm Innovation Center, Inc.
// SPDX-License-Identifier: MIT
import type { ImageGenerationProvider } from "openclaw/plugin-sdk/image-generation";
import {
  SDCPP_DEFAULT_MODEL,
  SDCPP_PROVIDER_ID,
  findMissingPaths,
  isSdcppSupportedPlatform,
  resolveSdcppConfig,
} from "./src/config.js";
import { generateWithSdCli } from "./src/sd-cli-exec.js";

/** `styleNames` are the configured edit styles (e.g. "anime"); they are listed as selectable models. */
export function buildSdcppImageGenerationProvider(styleNames: string[] = []): ImageGenerationProvider {
  return {
    id: SDCPP_PROVIDER_ID,
    label: "Qwen Image 2.1 (Hexagon NPU)",
    defaultModel: SDCPP_DEFAULT_MODEL,
    models: [SDCPP_DEFAULT_MODEL, ...styleNames],
    isConfigured: ({ cfg }) =>
      isSdcppSupportedPlatform() && findMissingPaths(resolveSdcppConfig(cfg)).length === 0,
    capabilities: {
      generate: {
        maxCount: 1,
        supportsSize: true,
        supportsAspectRatio: false,
        supportsResolution: false,
      },
      edit: {
        enabled: true,
        maxCount: 1,
        maxInputImages: 1,
        supportsSize: true,
        supportsAspectRatio: false,
        supportsResolution: false,
      },
      geometry: {
        sizes: ["512x512", "768x768", "1024x1024", "768x1024", "1024x768"],
      },
    },
    async generateImage(req) {
      const config = resolveSdcppConfig(req.cfg);
      const inputImages = req.inputImages ?? [];
      const style = config.styles[req.model];
      if (req.model !== SDCPP_DEFAULT_MODEL && !style) {
        const known = [SDCPP_DEFAULT_MODEL, ...Object.keys(config.styles)].join(", ");
        throw new Error(`Unknown sdcpp-hexagon model '${req.model}'. Available: ${known}`);
      }
      if (style && inputImages.length === 0) {
        throw new Error(
          `Style '${req.model}' converts an existing image, so it needs a reference image. ` +
            `Pass the image path in 'image', or use '${SDCPP_DEFAULT_MODEL}' to generate from text.`,
        );
      }
      const image = await generateWithSdCli({
        config,
        prompt: req.prompt,
        size: req.size,
        refImages: inputImages.map((i) => ({ buffer: i.buffer, mimeType: i.mimeType })),
        style,
      });
      const metadata = {
        width: image.width,
        height: image.height,
        seed: image.seed,
        ...(style
          ? {
              style: req.model,
              loras: style.loras.map((l) => `${l.name}:${l.weight}`),
              loraWarnings: image.loraWarnings,
            }
          : {}),
      };
      return {
        images: [{ buffer: image.buffer, mimeType: "image/png", fileName: "image-1.png", metadata }],
        model: req.model || SDCPP_DEFAULT_MODEL,
        metadata,
      };
    },
  };
}
