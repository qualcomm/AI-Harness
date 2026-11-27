// Copyright (c) 2026 Qualcomm Innovation Center, Inc.
// SPDX-License-Identifier: MIT
import { Type } from "@sinclair/typebox";
import { readStringParam } from "openclaw/plugin-sdk/provider-web-search";
import { saveMediaBuffer } from "openclaw/plugin-sdk/media-runtime";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-runtime";
import { loadWebMedia } from "openclaw/plugin-sdk/web-media";
import { resolveSdcppConfig } from "./config.js";
import { generateWithSdCli } from "./sd-cli-exec.js";

const KEEP_REST = "Keep everything else in the image unchanged.";

/** Qwen Image edit prompts are sensitive to wording; these templates follow the setup README's examples. */
export function buildReplaceBackgroundPrompt(background: string): string {
  return `Change the background to ${background}. Keep the main subject exactly the same: its shape, colors, pose and details.`;
}

export function buildLocalEditPrompt(region: string, instruction: string): string {
  return `In ${region}, ${instruction}. ${KEEP_REST}`;
}

const ReplaceBackgroundSchema = Type.Object(
  {
    image: Type.String({ description: "Path or URL of the image whose background should be replaced." }),
    background: Type.String ({
      description: 'Description of the new background, e.g. "a sunset beach" or "a plain white studio".',
    }),
    size: Type.Optional(
      Type.String({
        description: "Optional output size such as 768x768. Defaults to the source aspect ratio, longest side capped by editMaxSide.",
      }),
    ),
  },
  { additionalProperties: false },
);

const LocalEditSchema = Type.Object(
  {
    image: Type.String({ description: "Path or URL of the image to edit." }),
    region: Type.String({
      description:
        'Which part of the image to change, e.g. "the red circle", "the sign on the left" or "the woman\'s jacket".',
    }),
    instruction: Type.String({
      description: 'What to change in that region, e.g. "change the text to SD.CPP" or "make it blue".',
    }),
    size: Type.Optional(Type.String({ description: "Optional output size such as 768x768." })),
  },
  { additionalProperties: false },
);

export function buildComposePrompt(instruction: string): string {
  return `${instruction}. Blend the elements naturally with consistent lighting, scale and perspective.`;
}

const MIN_COMPOSE_IMAGES = 2;
const MAX_COMPOSE_IMAGES = 3;

const ComposeSchema = Type.Object(
  {
    images: Type.Array(Type.String(), {
      description:
        "Paths or URLs of the images to combine, in order: the first is 'image 1', the second 'image 2', and so on.",
      minItems: MIN_COMPOSE_IMAGES,
      maxItems: MAX_COMPOSE_IMAGES,
    }),
    instruction: Type.String({
      description:
        'How to combine them, referring to images by number, e.g. "put the cat from image 1 on the sofa in image 2".',
    }),
    size: Type.Optional(
      Type.String({
        description: "Optional output size such as 768x768. Defaults to the first image's aspect ratio.",
      }),
    ),
  },
  { additionalProperties: false },
);

type EditRequest = { images: string[]; prompt: string; size?: string };

function createEditTool<S extends ReturnType<typeof Type.Object>>(
  api: OpenClawPluginApi,
  def: {
    name: string;
    label: string;
    description: string;
    parameters: S;
    buildRequest: (params: Record<string, unknown>) => EditRequest;
  },
) {
  return {
    name: def.name,
    label: def.label,
    description: def.description,
    parameters: def.parameters,
    execute: async (_toolCallId: string, rawParams: Record<string, unknown>) => {
      const { images, prompt, size } = def.buildRequest(rawParams);
      const config = resolveSdcppConfig(api.runtime.config.loadConfig());
      const refImages: { buffer: Buffer; mimeType: string }[] = [];
      for (const image of images) {
        const source = await loadWebMedia(image);
        if (source.kind !== "image") {
          throw new Error(`${def.name}: '${image}' is not an image.`);
        }
        refImages.push({ buffer: source.buffer, mimeType: source.contentType ?? "image/png" });
      }
      const result = await generateWithSdCli({ config, prompt, size, refImages });
      const saved = await saveMediaBuffer(
        result.buffer,
        "image/png",
        "tool-image-generation",
        undefined,
        "edit.png",
      );
      return {
        content: [{ type: "text" as const, text: `Edited image (${result.width}x${result.height}).\nMEDIA:${saved.path}` }],
        details: {
          provider: "sdcpp-hexagon",
          media: { mediaUrls: [saved.path] },
          paths: [saved.path],
          width: result.width,
          height: result.height,
          seed: result.seed,
        },
      };
    },
  };
}

export function createReplaceBackgroundTool(api: OpenClawPluginApi) {
  return createEditTool(api, {
    name: "image_replace_background",
    label: "Replace Image Background",
    description:
      "Replace the background of an existing image with a described new one, keeping the main subject unchanged. " +
      "Runs locally on the Hexagon NPU and takes minutes. Use for 'change/replace the background' requests on a user-supplied image; " +
      "use image_generate to create a new image from scratch. Windows ARM64 only.",
    parameters: ReplaceBackgroundSchema,
    buildRequest: (params) => ({
      images: [readStringParam(params, "image", { required: true })],
      prompt: buildReplaceBackgroundPrompt(readStringParam(params, "background", { required: true })),
      size: readStringParam(params, "size"),
    }),
  });
}

export function createLocalEditTool(api: OpenClawPluginApi) {
  return createEditTool(api, {
    name: "image_local_edit",
    label: "Edit Part of an Image",
    description:
      "Change only one region or object of an existing image (e.g. text on a sign, a color, an item) and leave the rest unchanged. " +
      "Runs locally on the Hexagon NPU and takes minutes. Use for partial/local modifications of a user-supplied image; " +
      "use image_replace_background when only the background changes. Windows ARM64 only.",
    parameters: LocalEditSchema,
    buildRequest: (params) => ({
      images: [readStringParam(params, "image", { required: true })],
      prompt: buildLocalEditPrompt(
        readStringParam(params, "region", { required: true }),
        readStringParam(params, "instruction", { required: true }),
      ),
      size: readStringParam(params, "size"),
    }),
  });
}

export function createComposeTool(api: OpenClawPluginApi) {
  return createEditTool(api, {
    name: "image_compose",
    label: "Compose Multiple Images",
    description:
      `Combine ${MIN_COMPOSE_IMAGES}-${MAX_COMPOSE_IMAGES} existing images into one (e.g. put the subject of image 1 into the scene of image 2). ` +
      "Pass the images in order and refer to them as 'image 1', 'image 2' in the instruction. " +
      "Runs locally on the Hexagon NPU and takes several minutes. Use only when the user supplies multiple images; " +
      "use image_replace_background or image_local_edit for a single image. Windows ARM64 only.",
    parameters: ComposeSchema,
    buildRequest: (params) => {
      const images = Array.isArray(params.images)
        ? params.images.filter((v): v is string => typeof v === "string" && v.trim() !== "")
        : [];
      if (images.length < MIN_COMPOSE_IMAGES || images.length > MAX_COMPOSE_IMAGES) {
        throw new Error(
          `image_compose needs ${MIN_COMPOSE_IMAGES}-${MAX_COMPOSE_IMAGES} images, got ${images.length}.`,
        );
      }
      return {
        images,
        prompt: buildComposePrompt(readStringParam(params, "instruction", { required: true })),
        size: readStringParam(params, "size"),
      };
    },
  });
}
