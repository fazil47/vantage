import { describe, expect, it, vi } from "vitest";
import { renderToString } from "react-dom/server";

vi.stubGlobal("window", { location: { search: "", origin: "http://localhost" }, localStorage: undefined });
const { default: DebugSidebar, DataFlowSidebar, flowSummary } = await import("./DebugSidebar.jsx");
const { initialDebugState } = await import("./useDebugger.js");

const workspace = {
  modules: [
    { id: "app", crate_name: "app", language: "rust", items: [] },
    { id: "app::render", crate_name: "app", language: "rust", path: "app/src/render.rs", items: [
      { visibility: "pub", kind: "struct", name: "Pass", line: 2 },
      { visibility: "pub", kind: "fn", name: "draw", line: 3, summary: "Draws a frame" },
    ] },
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
  it("shows what its function was given, and its interface with a breakpoint dot per function", () => {
    const down = { crossing: "function", module: "app::render", from: "app", stack: [{ module: "app::render", function: "app::render::draw", file: "render.rs", line: 3 }, { module: "app", function: "app::main" }], values: [value], gpu };
    const sidebar = render("app::render", down);
    expect(sidebar).toContain("Given to it");
    expect(sidebar).toContain("Draws a frame");
    expect(sidebar.match(/breakpoint-dot/g)).toHaveLength(1);
    const html = render("app", down);
    expect(html).not.toContain("Values and resources");
    const paused = { ...down, crossing: "pause", from: null };
    expect(render("app::render", paused)).toContain("Variables here");
  });
});

describe("a data-flow arrow's sidebar", () => {
  const read = { kind: "read", from: "app::gpu", to: "app::render", functions: [
    { function: "app::render::draw", module: "app::render", file: "/w/render.rs", line: 4, uses: [{ path: "input.device", type: "app::gpu::Device", line: 6, mutable: false }] },
  ] };
  const write = { kind: "write", from: "app::render", to: "app::scene", functions: [
    { function: "app::render::draw", module: "app::render", file: "/w/render.rs", line: 4, uses: [{ path: "input.ui", type: "app::scene::Ui", line: 7, mutable: true, shared: true, fields: [{ path: "input.ui.count", before: "1", after: "2" }] }] },
  ] };

  it("lists each function with what it read, and each change before and after", () => {
    const html = renderToString(<DataFlowSidebar flows={[read, write]} />);
    expect(html).toContain("input.device");
    expect(html).toContain("input.ui.count");
    expect(html).toContain("one of them did");
  });

  it("says in a line who read or changed what", () => {
    expect(flowSummary([read])).toBe("draw read 1 value of app::gpu");
    expect(flowSummary([write])).toBe("draw changed 1 value of app::scene");
  });
});

describe("the debugger view", () => {
  const frame = {
    index: 0, function: "renderer_wgpu::render_graph::color_pass::render_triangle", module: "renderer_wgpu::render_graph::color_pass",
    file: "/w/color_pass.rs", line: 187,
    nodes: [
      { key: "a", type: "renderer_wgpu::resources::RenderDevice", path: "input.device", side: "input", uses: [{ path: "input.device.0", line: 188, assigned: false }], value: { name: "*value", type: "RenderDevice", value: "{}", children: [] } },
      { key: "b", type: "bevy_ecs::system::commands::Commands", path: "commands", side: "output", uses: [], value: { name: "commands", type: "Commands", value: "{}", children: [] } },
      { key: "c", type: "app::Graph", path: "self", side: "inout", uses: [], value: { name: "self", type: "Graph", value: "{}", children: [] } },
    ],
  };

  it("puts what is only lent on the left, what it can change below, and its output on the right", async () => {
    const { functionNodes, functionPlaces } = await import("./FunctionView.jsx");
    const nodes = functionNodes(frame, null);
    const places = functionPlaces(nodes, 200);
    expect(places.get("a").x).toBeLessThan(0);
    expect(places.get("b").x).toBeGreaterThan(0);
    expect(places.get("c").y).toBeGreaterThan(0);
    expect(nodes.map((node) => node.label)).toEqual(["RenderDevice", "Commands", "Graph"]);
  });

  it("shows a step's result on the frame it stepped: what changed, what it returned, the GPU work", async () => {
    const { functionNodes } = await import("./FunctionView.jsx");
    const stepped = {
      index: 0, nodes: [{ ...frame.nodes[1], changed: true, changes: [{ path: "commands.queue", before: "0", after: "1" }] }],
      returned: { name: "", type: "core::result::Result<(), Box<dyn Error>>", value: "Ok(())" },
      gpu: { resources: { t: { kind: "texture", label: "Surface texture" } }, step: { created: [], modified: ["t"], pending: [] } },
    };
    const nodes = functionNodes(frame, stepped);
    expect(nodes.map((node) => [node.label, node.side, Boolean(node.changed)])).toEqual([
      ["Commands", "output", true], ["Result", "output", true], ["Surface texture", "output", true],
    ]);
    // Another frame than the one stepped shows its own structures.
    expect(functionNodes({ ...frame, index: 3 }, stepped)).toHaveLength(3);
  });

  it("says in the sidebar what a structure is, what its code uses of it, and its breakpoint", async () => {
    const { FunctionSidebar } = await import("./DebugSidebar.jsx");
    const debug = { state: { ...initialDebugState, status: "stopped", frame, stop: { frames: [frame], values: [] } }, readValue() {}, readMemory() {}, readBuffer() {}, readTexture() {}, toggleBreakpoint() {} };
    const html = renderToString(<FunctionSidebar pick="a" debug={debug} />);
    expect(html).toContain("Lent to it");
    expect(html).toContain("input.device.0");
    expect(html).toMatch(/line (<!-- -->)?188/);
    // The value named by where it is, not lldb's `*value`.
    expect(html).not.toContain("*value");
  });
});
