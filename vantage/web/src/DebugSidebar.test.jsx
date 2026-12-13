import { describe, expect, it, vi } from "vitest";
import { renderToString } from "react-dom/server";

vi.stubGlobal("window", { location: { search: "", origin: "http://localhost" }, localStorage: undefined });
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
describe("a module's interface", () => {
  it("gives each function a breakpoint dot", async () => {
    const { default: Interface } = await import("./Interface.jsx");
    const debug = { state: { ...initialDebugState }, toggleBreakpoint() {} };
    const html = renderToString(<Interface module={workspace.modules[1]} debug={debug} />);
    expect(html).toContain("Draws a frame");
    expect(html.match(/breakpoint-dot/g)).toHaveLength(1);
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

  it("puts what is only lent on the left, what it can change above, and its output on the right", async () => {
    const { functionNodes, functionPlaces } = await import("./FunctionView.jsx");
    const nodes = functionNodes(frame, null);
    const places = functionPlaces(nodes, 200);
    expect(places.get("a").x).toBeLessThan(0);
    expect(places.get("b").x).toBeGreaterThan(0);
    expect(places.get("c").y).toBeLessThan(0);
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
      ["Commands", "output", true], ["Result", "returned", true], ["Surface texture", "output", true],
    ]);
    // What it returned goes below it.
    const { functionPlaces } = await import("./FunctionView.jsx");
    expect(functionPlaces(nodes, 200).get("returned").y).toBeGreaterThan(0);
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

describe("where a node of the debugger view comes from", () => {
  it("names the module defining a structure's type, and the code that made a GPU resource", async () => {
    const { originOf } = await import("./DebugSidebar.jsx");
    expect(originOf({ kind: "structure", type: "app::render::Pass *" }, workspace, null)).toEqual({ verb: "Defined in", module: "app::render", line: 2 });
    expect(originOf({ kind: "structure", type: "bevy_ecs::world::World *" }, workspace, null)).toBe(null);
    const gpu = { resources: { t: { made: { module: "app::render", file: "/w/app/src/render.rs", line: 9 } } } };
    expect(originOf({ kind: "gpu", id: "t" }, workspace, gpu)).toEqual({ verb: "Made in", module: "app::render", line: 9 });
  });
});

describe("a module's schedules", () => {
  it("give each a breakpoint dot and list its systems once seen running", async () => {
    const { default: Interface } = await import("./Interface.jsx");
    const module = { id: "app::render", language: "rust", path: "app/src/render.rs", items: [
      { visibility: "pub", kind: "struct", name: "Draw", line: 4, schedule: true },
    ] };
    const state = { ...initialDebugState, breakpoints: new Set(["app::render#schedule:Draw"]), schedules: {
      "app::render::Draw": [{ function: "app::render::triangle", reads: ["app::Device"], writes: [] }],
    } };
    const html = renderToString(<Interface module={module} debug={{ state, toggleBreakpoint() {} }} />);
    expect(html).toContain("breakpoint-dot set");
    expect(html).toContain("render::triangle");
    expect(html).toContain("reads Device");
  });
});

describe("a module's systems", () => {
  it("are the functions it registers, with the schedule running each and its access once seen", async () => {
    const { systemsOf } = await import("./Interface.jsx");
    const schedules = {
      "app::Update": [{ function: "app::render::tick", reads: [], writes: ["app::Time"] }],
      "app::render::Draw": [{ function: "app::render::triangle", reads: ["app::Device"], writes: [] }, { function: "app::ui::draw", reads: [], writes: [] }],
    };
    expect(systemsOf({ id: "app::render" }, schedules).map((system) => [system.name, system.schedule])).toEqual([
      ["tick", "app::Update"], ["triangle", "app::render::Draw"],
    ]);
    const registered = { id: "app::render", items: [{ visibility: "", kind: "fn", name: "triangle", line: 9, system: true }, { visibility: "", kind: "fn", name: "idle", line: 12, system: true }] };
    expect(systemsOf(registered, {}).map((system) => [system.name, system.line, system.schedule])).toEqual([["triangle", 9, undefined], ["idle", 12, undefined]]);
    expect(systemsOf(registered, schedules).map((system) => [system.name, system.schedule])).toEqual([
      ["triangle", "app::render::Draw"], ["idle", undefined], ["tick", "app::Update"],
    ]);
  });
});
