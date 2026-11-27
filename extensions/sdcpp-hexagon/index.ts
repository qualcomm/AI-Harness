// Copyright (c) 2026 Qualcomm Innovation Center, Inc.
// SPDX-License-Identifier: MIT
import { definePluginEntry, type AnyAgentTool } from "openclaw/plugin-sdk/plugin-entry";
import { buildSdcppImageGenerationProvider } from "./image-generation-provider.js";
import { createComposeTool, createLocalEditTool, createReplaceBackgroundTool } from "./src/edit-tools.js";
import {
  SDCPP_PROVIDER_ID,
  findMissingPaths,
  isSdcppSupportedPlatform,
  resolveSdcppConfig,
} from "./src/config.js";

export default definePluginEntry({
  id: SDCPP_PROVIDER_ID,
  name: "sd.cpp Hexagon Image Provider",
  description: "Local text-to-image on the Qualcomm Hexagon NPU via stable-diffusion.cpp",
  register(api) {
    // Off by default; turns itself on only on Windows ARM64 once the NPU build and models are in place.
    api.registerAutoEnableProbe(({ config }) => {
      if (!isSdcppSupportedPlatform()) {
        return null;
      }
      return findMissingPaths(resolveSdcppConfig(config)).length === 0
        ? "sd-cli.exe and Qwen Image 2.1 models detected"
        : null;
    });
    api.registerProvider({
      id: SDCPP_PROVIDER_ID,
      label: "sd.cpp Hexagon",
      auth: [],
    });
    // Styles are read once at registration so they show up in `image_generate action=list`.
    // Editing `styles` needs a gateway restart, like any other `plugins.*` change.
    const styleNames = Object.keys(resolveSdcppConfig(api.runtime.config.loadConfig()).styles);
    api.registerImageGenerationProvider(buildSdcppImageGenerationProvider(styleNames));
    api.registerTool(createReplaceBackgroundTool(api) as AnyAgentTool);
    api.registerTool(createLocalEditTool(api) as AnyAgentTool);
    api.registerTool(createComposeTool(api) as AnyAgentTool);
  },
});
