import { describe, expect, it, vi } from "vitest";
import { renderToString } from "react-dom/server";

vi.stubGlobal("window", { location: { search: "", origin: "http://localhost" }, localStorage: undefined });
const { default: DebugSidebar } = await import("./DebugSidebar.jsx");
const { initialDebugState } = await import("./useDebugger.js");

const workspace = {
  modules: [
    { id: "app", crate_name: "app", language: "rust" },
    { id: "app::render", crate_name: "app", language: "rust" },
  ],
};
const value = { name: "schedule", type: "Schedule *", value: "{}", address: 4096, size: 8, children: [] };
const gpu = {
  calls: [{ op: "copy pass", encoder: "e" }, { op: "copy", encoder: "e", from: "0xa", to: "0xb" }],
  resources: {
    "0xa": { kind: "buffer", label: "(wgpu internal) Staging", length: 208 },
    "0xb": { kind: "buffer", label: "uniforms", length: 64 },
    "0xc": { kind: "texture", label: "target", width: 4, height: 4, format: 80 },
  },
  textures: [],
  step: { created: ["0xa"], modified: ["0xb", "0xc"], possibly: [], destroyed: [{ id: "0xd", kind: "buffer", length: 8 }] },
};
const debug = (stop) => ({
  state: { ...initialDebugState, status: "stopped", stop, owners: {} },
  toggleBreakpoint() {},
  readMemory() {},
  readTexture() {},
  readBuffer() {},
});
const render = (module, stop) => renderToString(<DebugSidebar module={workspace.modules.find((m) => m.id === module)} workspace={workspace} debug={debug(stop)} />);

describe("a module's sidebar while debugging", () => {
  it("shows what control entered with, and what the step left, without failing", () => {
    const down = { crossing: "down", module: "app::render", from: "app", stack: [{ module: "app::render", function: "app::render::draw", file: "render.rs", line: 3 }, { module: "app", function: "app::main" }], values: [value], gpu };
    expect(render("app::render", down)).toContain("Given to it");
    const html = render("app", down);
    expect(html).toContain("Values and resources");
    expect(html).toContain("Passes");
    const up = { ...down, crossing: "up", module: "app", from: "app::render", stack: [{ module: "app", function: "app::main" }], returned: value, changed: [] };
    expect(render("app::render", up)).toContain("Returned");
  });
});
