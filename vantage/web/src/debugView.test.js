import { describe, expect, it } from "vitest";

import { changesByNode, debugNode, typeOwner, withGpuOwners } from "./debugView.js";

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

  it("gives a GPU resource to the module that made it, or else first used it", () => {
    const stop = {
      from: "app::render",
      gpu: { calls: [
        { op: "new texture", id: "0xa" },
        { op: "render pass", attachments: [{ texture: { id: "0xb" }, store: 1 }] },
      ] },
    };
    const owners = withGpuOwners({ "0xb": "app" }, stop);
    expect(owners).toEqual({ "0xa": "app::render", "0xb": "app" });
  });

  it("puts each change on the node of the module owning it", () => {
    const stop = {
      from: "app::render::passes",
      changed: [
        { name: "profile", after: { type: "app::shapes::Profile" } },
        { name: "count", after: { type: "u32" } },
      ],
      gpu: { calls: [{ op: "write texture", id: "0xa" }] },
    };
    const byNode = changesByNode(workspace, stop, { "0xa": "app" });
    expect(byNode.get("app::shapes").values.map((change) => change.name)).toEqual(["profile"]);
    expect(byNode.get("app::render").values.map((change) => change.name)).toEqual(["count"]);
    expect(byNode.get("app").textures).toEqual(["0xa"]);
  });
});
