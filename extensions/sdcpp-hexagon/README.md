# sdcpp-hexagon

Local text-to-image on the Qualcomm Hexagon NPU. Registers an `image_generate` provider
(`sdcpp-hexagon/qwen-image-2.1-turbo`) that runs `sd-cli.exe` (stable-diffusion.cpp) with
Qwen Image 2.1 Turbo. Images never leave the device.

Windows ARM64 only. Supports text-to-image and single-image editing with optional LoRA styles.

## Prerequisites (one-time, done outside this plugin)

The plugin does not build or install anything. The target machine needs, under
`%USERPROFILE%\qwen21_npu` by default:

- `stable-diffusion.cpp-hexagon\pkg-hexagon\bin\sd-cli.exe` built with the Hexagon backend
- `htp-package\` with signed `libggml-htp-vNN.so` files and `libggml-htp.cat`, and Windows test-signing on
- `models\` with `Qwen-Image-2.1-Turbo-FP8.safetensors`, `Qwen_Qwen3-VL-8B-Instruct-Q4_0.gguf`,
  `qwen_image_2.1_vae_bf16.safetensors`

Confirm it works first by running the setup scripts' `07_run_npu_test.ps1`.

## Configuration

The plugin auto-enables on Windows ARM64 once all of the files above exist. To pick it as the
image model:

```json5
{
  agents: {
    defaults: {
      imageGenerationModel: {
        primary: "sdcpp-hexagon/qwen-image-2.1-turbo",
        fallbacks: ["openai/gpt-image-1"], // optional
      },
    },
  },
}
```

Optional settings under `plugins.entries.sdcpp-hexagon.config`:

| Field           | Default                                  |
| --------------- | ---------------------------------------- |
| `sdCliPath`     | `<home>\qwen21_npu\...\bin\sd-cli.exe`   |
| `htpPackageDir` | `<home>\qwen21_npu\htp-package`          |
| `modelDir`      | `<home>\qwen21_npu\models`               |
| `backend`       | `diffusion=HTP0,te=HTP0,vae=HTP0`        |
| `threads`       | `4`                                      |
| `seed`          | random per image; set for reproducibility |
| `timeoutMs`     | `900000` (15 min)                        |

## Editing and styles (e.g. photo to anime)

With a reference image the provider runs in edit mode (one image). A **style** is a named set of LoRAs that is
applied only to edits; text-to-image never uses one. Pick a style by passing its name as the model.

```json5
"sdcpp-hexagon": {
  enabled: true,
  config: {
    styles: {
      anime: { loras: [{ name: "2anime-QwenImage2.1", weight: 0.8 }] }
    },
    loraSplitScript: "C:\\path\\to\\qwen21_lab_crd_setup\\tools\\lora_split_gate_up.py"
  }
}
```

Typical flow:

1. "Draw a girl by the sea" runs `sdcpp-hexagon/qwen-image-2.1-turbo`, no LoRA.
2. "Turn the image above into anime style" runs `sdcpp-hexagon/anime` with `image` set to the first image's
   path.

Notes:

- Editing also needs `mmproj-Qwen_Qwen3-VL-8B-Instruct-f16.gguf` in `modelDir` (the text encoder's vision
  tower, which lets the model read the reference image). It is checked when an edit starts.
- Without `size`, an edit follows the reference image's aspect ratio and is scaled down so the longest side is
  at most `editMaxSide` (default 768). Edits are much slower than text-to-image, so keep this small.
- A style used without a reference image is rejected with an error.
- `name` is a file in `loraDir` (default `<modelDir>\loras`); the extension is optional.
- `loraSplitScript` converts ComfyUI-layout LoRAs (fused `img_mlp.gate_up`) to the layout this DiT uses. The
  result is cached as `<name>.gateup-split.safetensors` next to the original. Without it such a LoRA can load
  without error and still not take effect. Needs Python 3 (`py -3`, or set `pythonPath`).
- `loraApplyMode`: `auto` (default), `at_runtime`, or `immediately`.
- After an edit with a style, `loraWarnings` in the result metadata counts LoRA tensors that did not match the
  model. Anything above 0 means the LoRA is only partly applied.
- Styles are read at gateway start; changing them needs a restart.

## Behavior

- Sizes: `512x512`, `768x768`, `1024x1024`, `768x1024`, `1024x768` (others snap to the nearest).
  A 1024x1024 image takes about 85 s; 512x512 about 35 s.
- One image per call. The NPU runs one session at a time, so requests queue.
- Every call starts a fresh `sd-cli` process and reloads the model weights.

## Troubleshooting

- `failed to open session ... 0x80000406`: the HTP libraries are not accepted. Re-sign
  `libggml-htp.cat` and check test-signing is enabled.
- `setup incomplete, missing: ...`: one of the paths above does not exist.

## Agent tools for image editing

Besides the `image_generate` provider, the plugin registers three tools that wrap edit mode with fixed prompt
templates, so the agent does not have to phrase the edit instruction itself:

| Tool | Parameters | Use for |
| --- | --- | --- |
| `image_replace_background` | `image`, `background`, optional `size` | "Change the background to a sunset beach" |
| `image_local_edit` | `image`, `region`, `instruction`, optional `size` | "Change the sign text to SD.CPP", "make the jacket blue" |

Users trigger them in plain language with an attached image; the agent picks the tool from its description.
For a local edit, drawing a red circle on the image first and passing `region: "the red circle"` is the most
reliable way to point at an area. Each call takes minutes and is queued behind other NPU jobs.

`image_compose` takes `images` (2-3 paths, referred to as "image 1", "image 2", ... in the instruction),
`instruction` and optional `size`, e.g. "put the cat from image 1 on the sofa in image 2". The output size
follows the first image. Every extra reference image adds tokens, so expect it to be slower than a single-image
edit; verify on the device with `07_run_npu_test.ps1 -RefImage a.png,b.png` first.
