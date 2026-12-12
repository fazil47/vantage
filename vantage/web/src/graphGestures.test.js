import { describe, expect, it } from "vitest";

import { unshifted } from "./graphGestures.js";

describe("unshifted", () => {
  it("reads a shifted wheel's sideways scroll as vertical, as without shift", () => {
    // A mouse: wholly sideways; while Cytoscape samples the wheel, a notch
    // reading 40 reads as the 4 it does unshifted, and after, as it is.
    expect(unshifted({ shiftKey: true, deltaX: 40, deltaY: 0 }, true)).toEqual({ deltaY: 4, deltaX: 0 });
    expect(unshifted({ shiftKey: true, deltaX: -80, deltaY: 0 }, false)).toEqual({ deltaY: -80, deltaX: 0 });
    // A trackpad: mostly sideways, the fingers drifting.
    expect(unshifted({ shiftKey: true, deltaX: -12, deltaY: 2 })).toEqual({ deltaY: -12, deltaX: 0 });
  });

  it("leaves other wheels as they are", () => {
    expect(unshifted({ shiftKey: false, deltaX: 40, deltaY: 0 })).toBeNull();
    expect(unshifted({ shiftKey: true, deltaX: 1, deltaY: 30 })).toBeNull();
  });
});
