import { describe, expect, it } from "vitest";

import { changedRows, diffImages, formatBytes, gpuSummary, passList, passSummary, resourceName } from "./GpuView.jsx";

const gpu = {
  calls: [
    { op: "copy pass", encoder: "e1" },
    { op: "copy", encoder: "e1", from: "0xc", to: "0xd" },
    { op: "end pass", encoder: "e1", counts: {} },
    { op: "render pass", encoder: "e2", attachments: [
      { role: "color 0", store: 1, texture: { id: "0xa" } },
      { role: "depth", store: 0, texture: { id: "0xb" } },
    ] },
    { op: "end pass", encoder: "e2", counts: { draws: 3 } },
    { op: "write texture", id: "0xe" },
    { op: "commit" },
    { op: "present", frame: { id: "0xf" } },
    { op: "copy", encoder: "e0", from: "0xc", to: "0xa" },
  ],
  resources: {
    "0xa": { kind: "texture", label: "color target" },
    "0xc": { kind: "buffer", label: "(wgpu internal) Staging" },
    "0xd": { kind: "buffer", label: "uniforms" },
  },
};

describe("the GPU view", () => {
  it("lists a step's passes and sums them up", () => {
    expect(passList(gpu)).toEqual([
      "copy pass: (wgpu internal) Staging → uniforms",
      "render pass into color target, resource 0xb (3 draws)",
      "present the frame",
      "copy pass: (wgpu internal) Staging → color target",
    ]);
    expect(passSummary(gpu)).toBe("2 copy passes, 1 render pass (3 draws), 1 present");
  });

  it("writes sizes as people read them", () => {
    expect([formatBytes(208), formatBytes(524288), formatBytes(1536), formatBytes(7654321)]).toEqual(["208 B", "512 KiB", "1.5 KiB", "7.3 MiB"]);
  });

  it("keeps the rows of bytes that changed", () => {
    const before = "00".repeat(32);
    const after = `${"00".repeat(20)}ff${"00".repeat(11)}`;
    const rows = changedRows(before, after);
    expect(rows.map((row) => row.offset)).toEqual([16]);
    expect(rows[0].cells.filter((cell) => cell.changed).map((cell) => cell.byte)).toEqual(["ff"]);
    expect(changedRows(null, after)).toHaveLength(2);
  });

  it("sums a step's GPU work up", () => {
    expect(gpuSummary(gpu)).toBe(" · GPU: 1 render pass, 2 copies, 1 commit, 1 present");
    expect(gpuSummary({ calls: [] })).toBe("");
    expect(gpuSummary(null)).toBe("");
  });

  it("names resources by their labels, or by what they are", () => {
    expect(resourceName(gpu.resources, "0xa")).toBe("color target");
    expect(resourceName(gpu.resources, "0xc")).toBe("(wgpu internal) Staging");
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
