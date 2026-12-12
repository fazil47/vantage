import { describe, expect, it } from "vitest";

import { BOX_TOP, NODE_GAP, columnPlaces } from "./instanceColumns.js";

describe("columnPlaces", () => {
  it("stacks a column's nodes by box, in the order of each box's first node", () => {
    const node = (id, box) => ({ id, box, width: 100, height: 30 });
    const places = columnPlaces([node("app", "a"), node("world", "b"), node("engine", "a")], 500);
    // The box of the first node first, with both its nodes, then the next.
    expect(places.get("app")).toEqual({ x: 550, y: BOX_TOP + 15 });
    expect(places.get("engine")).toEqual({ x: 550, y: BOX_TOP + 30 + NODE_GAP + 15 });
    expect(places.get("world").y).toBeGreaterThan(places.get("engine").y);
    // Left-aligned at the column's edge.
    expect(places.get("world").x).toBe(550);
  });

  it("goes on in another column beside it once one is a screen tall, keeping boxes whole", () => {
    const nodes = Array.from({ length: 40 }, (_, index) => ({ id: `n${index}`, box: `b${Math.floor(index / 4)}`, width: 100, height: 30 }));
    const places = columnPlaces(nodes, 0);
    const xs = new Set([...places.values()].map((place) => place.x));
    expect(xs.size).toBeGreaterThan(1);
    // Each box's nodes share a column.
    for (let box = 0; box < 10; box += 1) {
      expect(new Set([0, 1, 2, 3].map((index) => places.get(`n${box * 4 + index}`).x)).size).toBe(1);
    }
    expect(Math.max(...[...places.values()].map((place) => place.y))).toBeLessThan(800);
  });
});
