import { describe, expect, it } from "vitest";

import { debugNode, typeOwner, withGpuOwners } from "./debugView.js";

const workspace = {
  modules: [
    { id: "app", crate_name: "app" },
    { id: "app::shapes", crate_name: "app" },
    { id: "app::render", crate_name: "app" },
    { id: "app::render::passes", crate_name: "app", folded: true },
  ],
};
const ids = new Set(workspace.modules.map((module) => module.id));

describe("the debugger's view of the graph", () => {
  it("finds the module that defines a type, inside the standard library's types too", () => {
    expect(typeOwner("app::shapes::Profile", ids)).toBe("app::shapes");
    expect(typeOwner("alloc::vec::Vec<app::shapes::Point, alloc::alloc::Global>", ids)).toBe("app::shapes");
    expect(typeOwner("app::render::passes::Pass", ids)).toBe("app::render::passes");
    expect(typeOwner("u32", ids)).toBe(null);
    expect(typeOwner(undefined, ids)).toBe(null);
  });

  it("shows code that is no module of the graph on the module around it", () => {
    expect(debugNode(workspace, "app::shapes::tests")).toBe("app::shapes");
    expect(debugNode(workspace, "app::render::passes")).toBe("app::render");
    expect(debugNode(workspace, "other")).toBe(null);
  });

  it("gives a GPU resource to the module whose code made it", () => {
    const stop = {
      from: "app",
      gpu: { resources: { "0xa": { module: "app::render" } }, step: { created: ["0xa"], modified: [], possibly: [], destroyed: [] } },
    };
    expect(withGpuOwners({}, stop)).toEqual({ "0xa": "app::render" });
  });

  it("gives a GPU resource to the module that made it, or else first wrote it", () => {
    const stop = {
      from: "app::render",
      gpu: { step: { created: ["0xa"], modified: ["0xb", "0xc"], possibly: [], destroyed: [] } },
    };
    const owners = withGpuOwners({ "0xb": "app" }, stop);
    expect(owners).toEqual({ "0xa": "app::render", "0xb": "app", "0xc": "app::render" });
  });

});

describe("a table row's type", () => {
  it("is named by the type's own name", async () => {
    const { shortType } = await import("./ModuleTable.jsx");
    expect(shortType("renderer_wgpu::render_graph::color_pass::ColorPipeline")).toBe("ColorPipeline");
    expect(shortType("alloc::vec::Vec<app::Point, alloc::alloc::Global>")).toBe("Vec");
    expect(shortType("app::World *")).toBe("World");
  });
});
