// Copyright (c) 2026 Qualcomm Innovation Center, Inc.
// SPDX-License-Identifier: MIT
import { describe, expect, it } from "vitest";
import { buildComposePrompt, buildLocalEditPrompt, buildReplaceBackgroundPrompt } from "./edit-tools.js";

describe("edit prompt templates", () => {
  it("builds the replace-background prompt", () => {
    expect(buildReplaceBackgroundPrompt("a sunset beach")).toBe(
      "Change the background to a sunset beach. Keep the main subject exactly the same: its shape, colors, pose and details.",
    );
  });

  it("builds the compose prompt around the user's instruction", () => {
    expect(buildComposePrompt("put the cat from image 1 on the sofa in image 2")).toBe(
      "put the cat from image 1 on the sofa in image 2. Blend the elements naturally with consistent lighting, scale and perspective.",
    );
  });

  it("builds the local-edit prompt and keeps the rest unchanged", () => {
    expect(buildLocalEditPrompt("the red circle", "make it blue")).toBe(
      "In the red circle, make it blue. Keep everything else in the image unchanged.",
    );
  });
});
