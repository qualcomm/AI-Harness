// Copyright (c) 2026 Qualcomm Innovation Center, Inc.
// SPDX-License-Identifier: MIT
import { describe, expect, it } from "vitest";
import { resolveSdcppConfig } from "./config.js";
import { readImageSize } from "./image-size.js";
import { buildLoraTags, countLoraWarnings, prepareLoraTags } from "./lora.js";
import { buildSdCliArgs, fitEditSize, parseSize } from "./sd-cli-args.js";
import { findLogError } from "./sd-cli-exec.js";

describe("parseSize", () => {
  it("parses WxH", () => {
    expect(parseSize("768x1024")).toEqual({ width: 768, height: 1024 });
  });

  it("snaps to a multiple of 32", () => {
    expect(parseSize("1000x500")).toEqual({ width: 992, height: 512 });
  });

  it("falls back to 1024x1024 for missing or invalid input", () => {
    expect(parseSize(undefined)).toEqual({ width: 1024, height: 1024 });
    expect(parseSize("big")).toEqual({ width: 1024, height: 1024 });
  });
});

describe("buildSdCliArgs", () => {
  const config = resolveSdcppConfig(undefined, "C:\\Users\\test");
  const args = buildSdCliArgs({
    config,
    promptFile: "p.txt",
    outputPath: "o.png",
    width: 512,
    height: 768,
    seed: 7,
  });

  it("always passes --vae-conv-direct and the Turbo schedule", () => {
    expect(args).toContain("--vae-conv-direct");
    expect(args[args.indexOf("--steps") + 1]).toBe("8");
    expect(args[args.indexOf("--sigmas") + 1]).toMatch(/^1\.0,.*,0\.0$/);
  });

  it("passes the prompt by file and the geometry/seed through", () => {
    expect(args[args.indexOf("--prompt-file") + 1]).toBe("p.txt");
    expect(args[args.indexOf("-W") + 1]).toBe("512");
    expect(args[args.indexOf("-H") + 1]).toBe("768");
    expect(args[args.indexOf("--seed") + 1]).toBe("7");
    expect(args[args.indexOf("-o") + 1]).toBe("o.png");
  });
});

describe("resolveSdcppConfig", () => {
  it("defaults to the qwen21_npu layout under the home directory", () => {
    const config = resolveSdcppConfig(undefined, "C:\\Users\\test");
    expect(config.sdCliPath).toContain("qwen21_npu");
    expect(config.threads).toBe(4);
    expect(config.seed).toBeUndefined();
    expect(config.timeoutMs).toBe(15 * 60 * 1000);
  });

  it("reads overrides from plugins.entries.sdcpp-hexagon.config", () => {
    const config = resolveSdcppConfig({
      plugins: { entries: { "sdcpp-hexagon": { config: { threads: 8, seed: 42, modelDir: "D:\\m" } } } },
    });
    expect(config).toMatchObject({ threads: 8, seed: 42, modelDir: "D:\\m" });
  });
});

describe("edit / LoRA args", () => {
  const base = { promptFile: "p.txt", outputPath: "o.png", width: 512, height: 512, seed: 1 };
  const config = resolveSdcppConfig(undefined, "C:\\Users\\t");

  it("passes no LoRA or reference flags for plain text-to-image", () => {
    const args = buildSdCliArgs({ config, ...base });
    expect(args).not.toContain("--lora-model-dir");
    expect(args).not.toContain("-r");
    expect(args).not.toContain("--llm_vision");
  });

  it("passes each reference image with -r and the vision projector", () => {
    const args = buildSdCliArgs({ config, ...base, refImages: ["a.png"] });
    expect(args[args.indexOf("-r") + 1]).toBe("a.png");
    expect(args[args.indexOf("--llm_vision") + 1]).toContain("mmproj-");
  });

  it("passes the LoRA dir and apply mode only when useLora is set", () => {
    const args = buildSdCliArgs({ config, ...base, useLora: true });
    expect(args[args.indexOf("--lora-model-dir") + 1]).toBe(config.loraDir);
    expect(args[args.indexOf("--lora-apply-mode") + 1]).toBe("auto");
  });
});

describe("fitEditSize", () => {
  it("scales the longest side down to maxSide and keeps the aspect ratio", () => {
    expect(fitEditSize({ width: 1024, height: 1024 }, 768)).toEqual({ width: 768, height: 768 });
    expect(fitEditSize({ width: 2000, height: 1000 }, 768)).toEqual({ width: 768, height: 384 });
  });

  it("never scales up", () => {
    expect(fitEditSize({ width: 512, height: 256 }, 768)).toEqual({ width: 512, height: 256 });
  });

  it("snaps to a multiple of 32", () => {
    const { width, height } = fitEditSize({ width: 1000, height: 700 }, 768);
    expect(width % 32).toBe(0);
    expect(height % 32).toBe(0);
  });
});

describe("styles config", () => {
  const withConfig = (config: unknown) =>
    resolveSdcppConfig({ plugins: { entries: { "sdcpp-hexagon": { config } } } }, "C:\\Users\\t");

  it("parses styles, defaults weight to 1 and drops nameless LoRAs and empty styles", () => {
    const parsed = withConfig({
      styles: {
        anime: { loras: [{ name: "a", weight: 0.8 }, { name: "b" }, { weight: 2 }], promptPrefix: "anime," },
        empty: { loras: [] },
      },
    });
    expect(parsed.styles).toEqual({
      anime: {
        loras: [
          { name: "a", weight: 0.8 },
          { name: "b", weight: 1 },
        ],
        promptPrefix: "anime,",
      },
    });
  });

  it("defaults editMaxSide to 768", () => {
    expect(withConfig({}).editMaxSide).toBe(768);
    expect(withConfig({ editMaxSide: 512 }).editMaxSide).toBe(512);
  });
});

describe("LoRA helpers", () => {
  it("builds prompt tags", () => {
    expect(buildLoraTags([{ name: "a", weight: 0.8 }, { name: "b", weight: 1 }])).toBe(
      "<lora:a:0.8><lora:b:1>",
    );
  });

  it("counts unmatched-tensor warnings", () => {
    expect(countLoraWarnings("ok\nunused lora tensor x\nskip incompatible LoRA y")).toBe(2);
    expect(countLoraWarnings("clean")).toBe(0);
  });

  it("fails clearly when a LoRA file is missing", async () => {
    const config = resolveSdcppConfig({
      plugins: { entries: { "sdcpp-hexagon": { config: { loraDir: "C:\\does\\not\\exist" } } } },
    });
    await expect(prepareLoraTags(config, [{ name: "nope", weight: 1 }])).rejects.toThrow(
      "LoRA 'nope' not found",
    );
  });
});

describe("readImageSize", () => {
  it("reads PNG dimensions from the header", () => {
    const png = Buffer.alloc(24);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png);
    png.writeUInt32BE(640, 16);
    png.writeUInt32BE(480, 20);
    expect(readImageSize(png)).toEqual({ width: 640, height: 480 });
  });

  it("reads JPEG dimensions from the SOF marker", () => {
    // SOI, SOF0 (len 17, precision 8, height 300, width 400)
    const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0x2c, 0x01, 0x90, 0x03, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    expect(readImageSize(jpg)).toEqual({ width: 400, height: 300 });
  });

  it("returns undefined for unknown data", () => {
    expect(readImageSize(Buffer.from("not an image"))).toBeUndefined();
  });
});

describe("findLogError", () => {
  it("flags a failed NPU session even when the exit code would be 0", () => {
    expect(findLogError("ok\nfailed to open session 0x80000406\n")).toContain("failed to open session");
  });

  it("strips the [ERROR] log prefix", () => {
    expect(findLogError("[ERROR  ] ggml.cpp:12  - out of memory")).toBe("out of memory");
  });

  it("returns undefined for a clean log", () => {
    expect(findLogError("sampling completed, taking 20s")).toBeUndefined();
  });
});
