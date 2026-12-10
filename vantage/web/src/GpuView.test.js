import { describe, expect, it } from "vitest";

import { diffImages, gpuSummary, resourceName, written } from "./GpuView.jsx";

const gpu = {
  calls: [
    { op: "render pass", attachments: [
      { role: "color 0", store: 1, texture: { id: "0xa" } },
      { role: "depth", store: 0, texture: { id: "0xb" } },
    ] },
    { op: "end pass", counts: { draws: 3 } },
    { op: "copy", from: "0xc", to: "0xd" },
    { op: "write texture", id: "0xe" },
    { op: "commit" },
    { op: "present", frame: { id: "0xf" } },
  ],
  resources: { "0xa": { kind: "texture", label: "color target" }, "0xd": { kind: "buffer" } },
};

describe("the GPU view", () => {
  it("counts kept render targets, copy destinations and CPU writes as written", () => {
    expect(written(gpu)).toEqual(["0xa", "0xd", "0xe", "0xf"]);
  });

  it("sums a step's GPU work up", () => {
    expect(gpuSummary(gpu)).toBe(" · GPU: 1 render pass, 1 copy, 1 commit, 1 present");
    expect(gpuSummary({ calls: [] })).toBe("");
    expect(gpuSummary(null)).toBe("");
  });

  it("names resources by their labels, or by what they are", () => {
    expect(resourceName(gpu.resources, "0xa")).toBe("color target");
    expect(resourceName(gpu.resources, "0xd")).toBe("buffer 0xd");
    expect(resourceName(gpu.resources, "0xb")).toBe("resource 0xb");
  });
});

describe("comparing a texture before and after a step", () => {
  it("marks the pixels that changed and counts them", () => {
    const image = (pixels) => ({ width: 2, height: 1, data: Uint8ClampedArray.from(pixels.flat()) });
    const before = image([[10, 20, 30, 255], [0, 0, 0, 255]]);
    const after = image([[10, 20, 30, 255], [0, 50, 0, 255]]);
    const { image: diff, changed } = diffImages(before, after);
    expect(changed).toBe(1);
    expect([...diff.data.slice(0, 4)]).toEqual([2, 4, 6, 255]);
    expect([...diff.data.slice(4, 8)]).toEqual([255, 255, 0, 255]);
  });
});
