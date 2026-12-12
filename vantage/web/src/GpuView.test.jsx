import { describe, expect, it } from "vitest";
import { renderToString } from "react-dom/server";

import { BufferChange } from "./GpuView.jsx";

describe("BufferChange", () => {
  it("counts the bytes a step changed", () => {
    const gpu = { resources: { "0xa": { kind: "buffer", label: "Camera Uniform Buffer", length: 4 } } };
    const html = renderToString(<BufferChange id="0xa" gpu={gpu} bytes={{ before: "00000000", after: "00ff00ff" }} />);
    expect(html).toContain("2 bytes changed");
  });
});
