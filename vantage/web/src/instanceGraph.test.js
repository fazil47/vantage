import { describe, expect, it } from "vitest";

import { instanceGraph, typeLabel } from "./instanceGraph.js";

const instance = (key, type, holders, extra = {}) => ({ key, type, module: type.split("::").slice(0, -1).join("::"), holders, status: "unchanged", ...extra });

describe("instanceGraph", () => {
  it("groups instances by type and holders, each drawn once", () => {
    const cs = Array.from({ length: 45 }, (_, index) => instance(`c${index}`, "app::C", index < 3 ? ["a", "b"] : ["a"]));
    const { elements, groups } = instanceGraph({
      instances: [instance("a", "app::A", []), instance("b", "app::B", []), ...cs],
      frames: [],
    });
    const sizes = [...groups.values()].map((group) => [group.type, group.members.length]).sort();
    expect(sizes).toEqual([["app::A", 1], ["app::B", 1], ["app::C", 3], ["app::C", 42]]);
    const labels = elements.filter((element) => element.data.group).map((element) => element.data.label).sort();
    expect(labels).toEqual(["A", "B", "C  ×3", "C  ×42"]);
    // A holds both stacks; B only the three it shares.
    const holds = elements.filter((element) => element.data.holds).map((element) => element.data.id);
    expect(holds).toHaveLength(3);
  });

  it("stacks instances held by instances of one group as one group", () => {
    const { groups } = instanceGraph({
      instances: [
        instance("a1", "app::A", []), instance("a2", "app::A", []),
        instance("c1", "app::C", ["a1"]), instance("c2", "app::C", ["a2"]),
      ],
      frames: [],
    });
    expect([...groups.values()].map((group) => group.members.length).sort()).toEqual([2, 2]);
  });

  it("draws the call stack through the instances its methods run on", () => {
    const { elements, here } = instanceGraph({
      instances: [instance("g", "app::Graph", ["frame:1"], { address: 64 })],
      frames: [
        { key: "frame:0", function: "<app::Graph>::render", module: "app", receiver: 64 },
        { key: "frame:1", function: "app::main", module: "app", receiver: null },
      ],
    });
    expect(here).toBe("group:app::Graph ⟵ frame:1");
    const call = elements.find((element) => element.data.call);
    expect(call.data).toMatchObject({ source: "frame:app::main", target: here, number: "1" });
    // `main` runs on no instance: a node of its own, holding the graph.
    expect(elements.find((element) => element.data.holds).data.source).toBe("frame:app::main");
  });

  it("marks a group new only when all of it is", () => {
    const { elements } = instanceGraph({
      instances: [
        instance("x", "app::X", [], { status: "new" }), instance("y", "app::X", [], { status: "unchanged" }),
      ],
      frames: [],
    });
    expect(elements.find((element) => element.data.group).data.status).toBe("changed");
  });
});

describe("instanceGraph's data flows", () => {
  it("draws a read from the instance holding the value to the function, and a write back", () => {
    const { elements } = instanceGraph({
      instances: [
        instance("w", "bevy_ecs::world::World", [], { address: 0, size: 4096 }),
        instance("p", "app::pass::Pipeline", ["w"], { address: 512, size: 16 }),
        instance("b", "app::pass::Buffer", ["w"], { address: 528, size: 8 }),
      ],
      frames: [],
      flows: [
        { kind: "read", from: "app::pass", to: "app::pass", functions: [{ function: "app::pass::render", module: "app::pass", file: "pass.rs", line: 3, receiver: null, uses: [{ path: "pipeline", type: "app::pass::Pipeline", line: 4, address: 512 }] }] },
        { kind: "write", from: "app::pass", to: "app::pass", functions: [{ function: "app::pass::update", module: "app::pass", file: "pass.rs", line: 9, receiver: null, uses: [{ path: "buffer.0", type: "u64", line: 10, address: 530 }] }] },
      ],
    });
    const flows = elements.filter((element) => element.data.flow).map((element) => [element.data.flow, element.data.source, element.data.target]);
    expect(flows).toEqual([
      ["read", "group:app::pass::Pipeline ⟵ bevy_ecs::world::World ⟵ ", "frame:app::pass::render"],
      ["write", "frame:app::pass::update", "group:app::pass::Buffer ⟵ bevy_ecs::world::World ⟵ "],
    ]);
    // A function that ran but is not on the stack still has its node.
    expect(elements.find((element) => element.data.id === "frame:app::pass::render").data.label).toBe("render()");
  });
});

describe("typeLabel", () => {
  it("drops paths and generic arguments", () => {
    expect(typeLabel("alloc::vec::Vec<app::Pass>")).toBe("Vec");
    expect(typeLabel("app::render::Pass")).toBe("Pass");
  });
});
