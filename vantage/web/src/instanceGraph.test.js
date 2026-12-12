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

  it("draws the call stack through the instances its methods run on, and no functions", () => {
    const { elements, here, stack } = instanceGraph({
      instances: [
        instance("e", "app::Engine", ["frame:2"], { address: 32 }),
        instance("g", "app::Graph", ["e"], { address: 64 }),
      ],
      frames: [
        { key: "frame:0", function: "<app::Graph>::render", module: "app", receiver: 64 },
        { key: "frame:1", function: "app::draw", module: "app", receiver: null },
        { key: "frame:2", function: "<app::Engine>::run", module: "app", receiver: 32 },
      ],
    });
    expect(here).toMatch(/^group:app::Graph/);
    // `draw` runs on no instance: passed through, the call numbered by its
    // callee's place on the stack.
    const call = elements.find((element) => element.data.call);
    expect(call.data.source).toMatch(/^group:app::Engine/);
    expect(call.data.target).toBe(here);
    expect(call.data.number).toBe("1");
    expect(elements.some((element) => element.data.id.startsWith("frame:"))).toBe(false);
    expect(stack[0]).toMatch(/^group:app::Engine/);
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
  it("draws what a method read from an instance to the instance it runs on, and a write back", () => {
    const { elements } = instanceGraph({
      instances: [
        instance("w", "bevy_ecs::world::World", [], { address: 0, size: 4096 }),
        instance("p", "app::pass::Pipeline", ["w"], { address: 512, size: 16 }),
        instance("b", "app::pass::Buffer", ["w"], { address: 528, size: 8 }),
        instance("r", "app::pass::Pass", [], { address: 8192, size: 8 }),
      ],
      frames: [],
      flows: [
        { kind: "read", functions: [{ function: "<app::pass::Pass>::render", module: "app::pass", file: "pass.rs", line: 3, receiver: 8192, uses: [{ path: "self.pipeline", line: 4, address: 512 }] }] },
        { kind: "write", functions: [{ function: "<app::pass::Pass>::update", module: "app::pass", file: "pass.rs", line: 9, receiver: 8192, uses: [{ path: "buffer.0", line: 10, address: 530 }] }] },
        // A system runs on no instance: not drawn.
        { kind: "read", functions: [{ function: "app::pass::system", module: "app::pass", file: "pass.rs", line: 20, receiver: null, uses: [{ path: "p", line: 21, address: 512 }] }] },
      ],
    });
    const flows = elements.filter((element) => element.data.flow).map((element) => [element.data.flow, element.data.source.split(" ")[0], element.data.target.split(" ")[0]]);
    expect(flows).toEqual([
      ["read", "group:app::pass::Pipeline", "group:app::pass::Pass"],
      ["write", "group:app::pass::Pass", "group:app::pass::Buffer"],
    ]);
  });
});

describe("instanceGraph's locals", () => {
  it("hangs a local of a function on no instance from the instance up the stack, by way of it", () => {
    const { elements } = instanceGraph({
      instances: [
        instance("a", "app::Application", ["frame:2"], { address: 8 }),
        instance("t", "render::Target", ["frame:0"], { address: 64 }),
      ],
      frames: [
        { key: "frame:0", function: "<render::Renderer>::initialize", module: "render", receiver: null },
        { key: "frame:1", function: "<render::Renderer>::new::<winit::Window>", module: "render", receiver: null },
        { key: "frame:2", function: "<app::Application as winit::ApplicationHandler>::resumed", module: "app", receiver: 8 },
      ],
    });
    const edge = elements.find((element) => element.data.holds && element.data.target.startsWith("group:render::Target"));
    expect(edge.data.source).toMatch(/^group:app::Application/);
    expect(edge.data.via).toEqual(["Renderer::initialize"]);
  });
});

describe("typeLabel", () => {
  it("drops paths and generic arguments", () => {
    expect(typeLabel("alloc::vec::Vec<app::Pass>")).toBe("Vec");
    expect(typeLabel("app::render::Pass")).toBe("Pass");
  });
});
