import { describe, expect, it } from "vitest";

import { BOX_GAP, BOX_TOP, NODE_GAP, columnPlaces } from "./instanceColumns.js";

describe("columnPlaces", () => {
  it("puts each box in a column of its own, left to right in the order of its first node", () => {
    const node = (id, box, width = 100) => ({ id, box, width, height: 30 });
    const places = columnPlaces([node("app", "a"), node("world", "b"), node("engine", "a", 120)], 500);
    // The first node's box leftmost, both its nodes in it, top to bottom.
    expect(places.get("app")).toEqual({ x: 550, y: BOX_TOP + 15 });
    expect(places.get("engine")).toEqual({ x: 560, y: BOX_TOP + 30 + NODE_GAP + 15 });
    // The next box to its right, past its widest node.
    expect(places.get("world")).toEqual({ x: 500 + 120 + BOX_GAP + 50, y: BOX_TOP + 15 });
  });

  it("makes a box's column as wide as its label needs", () => {
    const places = columnPlaces([
      { id: "a", box: "long", width: 60, height: 30, room: 300 },
      { id: "b", box: "next", width: 60, height: 30 },
    ], 0);
    expect(places.get("b").x).toBe(300 + BOX_GAP + 30);
  });
});
