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

  const signature = {
    name: "render_triangle", line: 186, public: false,
    inputs: [{ name: "input", type: "Res<RenderInput>" }, { name: "commands", type: "Commands" }, { name: "self", type: "&mut self" }],
    output: "Result<(), Box<dyn Error>>",
  };

  it("puts its inputs on the left, as its signature writes them, and its output on the right", async () => {
    const { functionNodes, functionPlaces } = await import("./FunctionView.jsx");
    const nodes = functionNodes(frame, null, signature);
    const places = functionPlaces(nodes, 200);
    expect(nodes.map((node) => [node.label, node.detail, node.side])).toEqual([
      ["input", "Res<RenderInput>", "input"], ["commands", "Commands", "input"], ["self", "&mut self", "input"],
      ["Result<(), Box<dyn Error>>", "returns", "output"],
    ]);
    expect(places.get("input:input").x).toBeLessThan(0);
    expect(places.get("output").x).toBeGreaterThan(0);
    // What its code uses of an input, from the structures it leads to.
    expect(nodes[0].uses.map((use) => use.line)).toEqual([188]);
    // Picked in the modules, with no frame: its signature alone.
    expect(functionNodes(null, null, signature).map((node) => node.key)).toEqual(["input:input", "input:commands", "input:self", "output"]);
  });

  it("shows a step's result on the frame it stepped: inputs changed, what it returned, its side effects below", async () => {
    const { functionNodes, functionPlaces } = await import("./FunctionView.jsx");
    const stepped = {
      index: 0, nodes: [frame.nodes[0], { ...frame.nodes[1], changed: true, changes: [{ path: "commands.queue", before: "0", after: "1" }] }, frame.nodes[2]],
      returned: { name: "", type: "core::result::Result<(), Box<dyn Error>>", value: "Ok(())" },
      gpu: { resources: { t: { kind: "texture", label: "Surface texture" }, b: { kind: "buffer", label: "Vertices" } }, step: { created: ["b"], modified: ["t"], pending: [] } },
      world: { effects: [
        { type: "app::UiPassDone", detail: "resource inserted", status: "created" }, { type: "app::Particle", detail: "removed from 3 entities", status: "removed" },
        { type: "app::Score", detail: "resource changed", status: "changed" },
        // Through an input: its arrow shows it.
        { type: "bevy_ecs::system::commands::Commands", detail: "resource changed", status: "changed" },
        { type: "renderer_wgpu::resources::RenderDevice", detail: "resource changed", status: "changed" },
      ] },
    };
    const nodes = functionNodes(frame, stepped, signature);
    expect(nodes.map((node) => [node.label, node.side, Boolean(node.changed), node.status])).toEqual([
      ["input", "input", true, undefined], ["commands", "input", true, undefined], ["self", "input", false, undefined],
      ["Result<(), Box<dyn Error>>", "output", true, undefined],
      ["UiPassDone", "effect", false, "created"], ["Particle", "effect", false, "removed"], ["Score", "effect", false, "changed"],
      ["Vertices", "effect", false, "created"], ["Surface texture", "effect", false, "changed"],
    ]);
    expect(functionPlaces(nodes, 200).get("gpu:t").y).toBeGreaterThan(0);
    // Another frame than the one stepped shows nothing of the step.
    expect(functionNodes({ ...frame, index: 3 }, stepped, signature).some((node) => node.changed)).toBe(false);
  });

  it("names a frame's function as the analysis does", async () => {
    const { staticName } = await import("./FunctionView.jsx");
    expect(staticName("<renderer_wgpu::RendererWgpu as renderer_api::RendererApi>::render")).toBe("RendererWgpu::render");
    expect(staticName("renderer_wgpu::render_graph::ui_pass::render_ui")).toBe("render_ui");
    expect(staticName("<engine::Engine>::render::<app::build_ui>")).toBe("Engine::render");
  });

  it("says in the sidebar what an input is and what its code uses of it", async () => {
    const { FunctionSidebar } = await import("./DebugSidebar.jsx");
    const parameters = [{ name: "input", type: "bevy_ecs::change_detection::Res<renderer_wgpu::RenderInput>", value: { name: "input", type: "Res<RenderInput>", value: "{}", children: [] } }];
    const shown = { ...frame, parameters };
    const debug = { state: { ...initialDebugState, status: "stopped", frame: shown, stop: { frames: [shown], values: [] } }, readValue() {}, readMemory() {}, readBuffer() {}, readTexture() {}, toggleBreakpoint() {} };
    const html = renderToString(<FunctionSidebar pick="input:input" debug={debug} frame={shown} signature={signature} />);
    expect(html).toContain("Input");
    expect(html).toContain("Res&lt;RenderInput&gt;");
    expect(html).toContain("input.device.0");
    expect(html).toMatch(/line (<!-- -->)?188/);
  });
});
