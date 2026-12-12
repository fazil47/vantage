import { describe, expect, it } from "vitest";

import { breakpointStyles } from "./gutterBreakpoints.js";

describe("breakpointStyles", () => {
  it("marks lines with breakpoints, and the line control is at, by Pierre's line index", () => {
    const css = breakpointStyles([9], 4);
    expect(css).toMatch(/\[data-gutter\] > \[data-line-index="9"\][^{]*\{[^}]*var\(--error\) 0 4\.5px/);
    expect(css).toContain('[data-content] > [data-line-index="4"] { background-color');
    expect(breakpointStyles([], null)).not.toContain("--accent");
  });
});
