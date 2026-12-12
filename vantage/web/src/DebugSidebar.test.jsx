import { describe, expect, it, vi } from "vitest";
import { renderToString } from "react-dom/server";

vi.stubGlobal("window", { location: { search: "", origin: "http://localhost" }, localStorage: undefined });
const { default: DebugSidebar, DataFlowSidebar, flowSummary } = await import("./DebugSidebar.jsx");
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
  it("shows what control entered with, and leaves values to the instance view", () => {
    const down = { crossing: "down", module: "app::render", from: "app", stack: [{ module: "app::render", function: "app::render::draw", file: "render.rs", line: 3 }, { module: "app", function: "app::main" }], values: [value], gpu };
    expect(render("app::render", down)).toContain("Given to it");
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

describe("instance rows in a module's table", () => {
  it("say what changed, or how many fields there are, for a struct with no text of its own", async () => {
    const { instanceText } = await import("./ModuleTable.jsx");
    expect(instanceText({ value: "", parts: { a: "1", b: "2" }, changes: [{ path: "a" }] })).toEqual({ value: "1 field changed", before: null });
    expect(instanceText({ value: "", parts: { a: "1", b: "2" } })).toEqual({ value: "2 fields", before: null });
    expect(instanceText({ value: "Some(3)" })).toEqual({});
  });
});

describe("InstanceSidebar", () => {
  it("shows the frames running on a group's instances, with the variables where control is", async () => {
    const { InstanceSidebar } = await import("./DebugSidebar.jsx");
    const stop = {
      crossing: "function",
      instances: [{ key: "g", type: "app::Graph", module: "app", name: "update:self", address: 64, holders: [], status: "unchanged", parts: {} }],
      frames: [{ key: "frame:0", index: 0, function: "<app::Graph>::update", module: "app", file: "/w/app/src/lib.rs", line: 7, receiver: 64 }],
      values: [{ name: "self", type: "app::Graph *", value: "{}", children: [] }],
    };
    const debug = { state: { ...initialDebugState, stop, status: "stopped" }, readValue() {}, readMemory() {}, readBuffer() {}, readTexture() {}, toggleBreakpoint() {} };
    const html = renderToString(<InstanceSidebar pick="group:app::Graph ⟵ " stop={stop} debug={debug} workspace={{ modules: [] }} />);
    expect(html).toContain("On the call stack");
    expect(html).toContain("&lt;Graph&gt;::update");
    expect(html).toContain("Given to it");
    // Its instances' values and resources, as a table.
    expect(html).toContain("Values and resources");
    expect(html).toContain("self (in update)");
    expect(html).not.toContain("frame:");
  });
});
