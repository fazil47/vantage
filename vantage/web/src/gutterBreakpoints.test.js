import { describe, expect, it } from "vitest";

import { breakpointStyles } from "./gutterBreakpoints.js";

describe("breakpointStyles", () => {
  it("marks lines that can break, and those that do, by Pierre's line index", () => {
    const css = breakpointStyles([3, 9], [9]);
    expect(css).toContain('[data-gutter] > [data-line-index="3"] { cursor: pointer; }'.split(" {")[0]);
    expect(css).toContain('[data-gutter] > [data-line-index="9"]:hover');
    expect(css).toMatch(/\[data-line-index="9"\][^{]*\{[^}]*var\(--error\) 0 4\.5px/);
    expect(breakpointStyles([], [])).toBe("");
  });
});
