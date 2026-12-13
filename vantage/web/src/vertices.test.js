import { describe, expect, it } from "vitest";

import { attributesOf, colourOf, meshOf, readAttribute } from "./vertices.js";

const float2 = { type: "f32", count: 2, normalized: false, name: "float32x2" };
const packed = { type: "u32", count: 1, normalized: false, name: "uint32" };

// Two triangles of a square, as egui lays its vertices out: a position, a
// texture coordinate, and a colour packed in a 32-bit integer.
function square() {
  const stride = 20;
  const vertices = new DataView(new ArrayBuffer(4 * stride));
  [[0, 0], [1, 0], [1, 1], [0, 1]].forEach(([x, y], at) => {
    vertices.setFloat32(at * stride, x, true);
    vertices.setFloat32(at * stride + 4, y, true);
    vertices.setUint32(at * stride + 16, 0xff0000ff, true);
  });
  const indices = new DataView(new ArrayBuffer(12));
  [0, 1, 2, 0, 2, 3].forEach((index, at) => indices.setUint16(at * 2, index, true));
  const draw = {
    pipeline: "egui", primitive: "triangle", count: 6, instances: 1, baseVertex: 0,
    index: { id: "i", type: "u16", offset: 0 },
    buffers: [{ id: "v", offset: 0, stride, perInstance: false, attributes: [
      { location: 0, format: float2, offset: 0 },
      { location: 1, format: float2, offset: 8 },
      { location: 2, format: packed, offset: 16 },
    ] }],
  };
  const bytes = { v: new Uint8Array(vertices.buffer), i: new Uint8Array(indices.buffer) };
  return { draw, bytes };
}

describe("meshOf", () => {
  it("joins a draw's vertices as its indices say", () => {
    const { draw, bytes } = square();
    const mesh = meshOf([draw], (id) => bytes[id]);
    expect(mesh.missing).toBe(null);
    expect(mesh.vertices.map((vertex) => vertex[0])).toEqual([[0, 0], [1, 0], [1, 1], [0, 1]]);
    expect(mesh.primitives).toEqual([[0, 1, 2], [0, 2, 3]]);
  });

  it("names a buffer not read yet", () => {
    const { draw, bytes } = square();
    expect(meshOf([draw], (id) => (id === "v" ? bytes.v : undefined)).missing).toBe("i");
  });

  it("offsets indices by the draw's base vertex", () => {
    const { draw, bytes } = square();
    const mesh = meshOf([{ ...draw, count: 3, baseVertex: 1 }], (id) => bytes[id]);
    expect(mesh.vertices.map((vertex) => vertex[0])).toEqual([[1, 0], [1, 1], [0, 1]]);
  });
});

describe("attributes", () => {
  it("shows the first float pair as a position and guesses a packed colour", () => {
    const { draw } = square();
    expect(attributesOf(draw).map(({ on, as }) => [on, as])).toEqual([[true, "position"], [false, "position"], [false, "colour"]]);
  });

  it("reads a packed colour red first, and normalized bytes as they are", () => {
    expect(colourOf([0xff0000ff], packed)).toEqual([1, 0, 0, 1]);
    const view = new DataView(new Uint8Array([255, 0, 51, 255]).buffer);
    const unorm = { type: "u8", count: 4, normalized: true };
    expect(colourOf(readAttribute(view, 0, unorm), unorm)).toEqual([1, 0, 0.2, 1]);
    expect(readAttribute(view, 0, { ...unorm, bgra: true })).toEqual([0.2, 0, 1, 1]);
  });
});
