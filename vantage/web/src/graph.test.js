import { describe, expect, it } from "vitest";

import { graphElements, placeAfterToggle, shownModule, toggled } from "./graph.js";

describe("graphElements", () => {
  it("contracts folded modules into their nearest visible parents", () => {
    const workspace = {
      modules: [
        module("sample", false),
        module("sample::internal", true),
        module("sample::render_api", false),
        module("sample::render_api::interface", true),
        module("sample::render_api::interface::details", false),
      ],
      edges: [
        edge("sample", "sample::render_api"),
        edge("sample::internal", "sample::render_api"),
        edge("sample::render_api", "sample::render_api::interface"),
        edge("sample::render_api::interface", "sample::render_api::interface::details"),
      ],
    };

    const elements = graphElements(workspace);
    const nodes = elements
      .filter((element) => element.data.item)
      .map((element) => element.data.item);
    const edges = elements
      .filter((element) => element.data.source)
      .map((element) => [element.data.source, element.data.target]);

    expect(nodes).toEqual([
      "sample",
      "sample::render_api",
      "sample::render_api::interface::details",
    ]);
    expect(edges).toEqual([
      ["sample", "sample::render_api"],
      ["sample::render_api", "sample::render_api::interface::details"],
    ]);
  });

  it("folds configured modules transitively", () => {
    const workspace = {
      modules: [module("sample", false), module("sample::internal", true), module("sample::internal::interface", true)],
      edges: [edge("sample::internal::interface", "sample")],
    };

    const elements = graphElements(workspace);
    expect(elements.filter((element) => element.data.item)).toHaveLength(1);
    expect(elements.filter((element) => element.data.source)).toHaveLength(0);
  });

  it("keeps crate roots and their edges alongside visible children", () => {
    const workspace = {
      modules: [module("engine", false), module("engine::render", false)],
      edges: [edge("engine", "engine::render"), edge("engine::render", "engine")],
    };

    const elements = graphElements(workspace);
    const container = elements.find((element) => element.data.id === "__crate__engine");
    const nodes = elements
      .filter((element) => element.data.item)
      .map((element) => element.data.item);
    const edges = elements
      .filter((element) => element.data.source)
      .map((element) => [element.data.source, element.data.target]);

    expect(container.data.item).toBeUndefined();
    expect(nodes).toEqual(["engine", "engine::render"]);
    expect(edges).toEqual([
      ["engine", "engine::render"],
      ["engine::render", "engine"],
    ]);
  });

  it("keeps binary crate roots visible", () => {
    const elements = graphElements({ modules: [module("app", false)], edges: [] });
    expect(
      elements
        .filter((element) => element.data.item)
        .map((element) => element.data.item),
    ).toEqual(["app"]);
  });

  it("keeps a library crate root when folding leaves its crate empty", () => {
    const workspace = {
      modules: [
        module("renderer_wgpu", false),
        module("renderer_wgpu::interface", true),
        module("renderer_wgpu::internal", true),
      ],
      edges: [
        edge("renderer_wgpu", "renderer_wgpu::interface"),
        edge("renderer_wgpu::internal", "renderer_wgpu"),
      ],
    };

    const elements = graphElements(workspace);
    expect(
      elements
        .filter((element) => element.data.item)
        .map((element) => element.data.item),
    ).toEqual(["renderer_wgpu"]);
    expect(elements.filter((element) => element.data.source)).toHaveLength(0);
  });
});

describe("graphElements and crate roots", () => {
  const rust = (id) => ({ ...module(id, false), language: "rust" });

  it("leaves out a crate root that nothing links, unless it is all its crate shows or it changed", () => {
    const workspace = { modules: [rust("maths"), rust("maths::vector"), rust("maths::matrix"), rust("solo"), rust("app")], edges: [edge("app", "maths::vector"), edge("maths::matrix", "maths::vector")] };
    const ids = (elements) => elements.filter((element) => element.data.item).map((element) => element.data.item);
    expect(ids(graphElements(workspace))).toEqual(["maths::vector", "maths::matrix", "solo", "app"]);
    expect(ids(graphElements(workspace, { modules: { maths: "modified" } }))).toContain("maths");
    const used = { ...workspace, edges: [...workspace.edges, edge("app", "maths")] };
    expect(ids(graphElements(used))).toContain("maths");
  });
});

describe("graphElements with changes since the last commit", () => {
  it("marks added and modified modules, folds changes into their node, and draws removed ones", () => {
    const workspace = {
      modules: [module("app", false), module("app::fresh", false), module("app::engine", false), module("app::engine::inner", true)],
      edges: [edge("app", "app::engine")],
    };
    const changes = {
      staged: ["app::fresh"],
      modules: { "app::fresh": "added", "app::engine::inner": "modified" },
      removed: [module("app::old", false), module("app::engine::gone", true)],
      removed_edges: [edge("app::old", "app::engine"), edge("app::old", "app::elsewhere")],
    };
    const elements = graphElements(workspace, changes);
    const change = (id) => elements.find((element) => element.data.id === id)?.data.change;
    expect(change("app::fresh")).toBe("added");
    expect(change("app::engine")).toBe("modified");
    expect(change("app")).toBeUndefined();
    const staged = (id) => Boolean(elements.find((element) => element.data.id === id)?.data.staged);
    expect([staged("app::fresh"), staged("app::engine")]).toEqual([true, false]);
    expect(change("app::old")).toBe("removed");
    expect(elements.find((element) => element.data.id === "app::old").data.item).toBeUndefined();
    expect(elements.some((element) => element.data.id === "app::engine::gone")).toBe(false);
    const removedEdges = elements.filter((element) => element.data.source && element.data.change === "removed");
    expect(removedEdges.map((element) => [element.data.source, element.data.target])).toEqual([["app::old", "app::engine"]]);
  });
});

describe("graphElements with modules opened", () => {
  const rust = (id, folded = false) => ({ ...module(id, folded), language: "rust" });
  const workspace = {
    modules: [rust("app"), rust("app::ui"), rust("engine"), rust("engine::render"), rust("engine::render::pass"), rust("engine::ecs"), rust("engine::hidden", true)],
    edges: [edge("app", "engine::render"), edge("app::ui", "engine::ecs"), edge("engine::render::pass", "engine::ecs")],
  };
  const nodes = (elements) => elements.filter((element) => element.data.item).map((element) => [element.data.id, element.data.label]);
  const edges = (elements) => elements.filter((element) => element.data.source).map((element) => [element.data.source, element.data.target]);

  it("shows a closed crate as its root, with its modules' edges, and an opened one a level down", () => {
    const elements = graphElements(workspace, null, new Set(["app"]));
    expect(nodes(elements)).toEqual([["app", "crate root"], ["app::ui", "ui"], ["engine", "crate root  +3"]]);
    expect(edges(elements)).toEqual([["app", "engine"], ["app::ui", "engine"]]);
    expect(elements.find((element) => element.data.id === "__crate__engine").data.box).toBe(true);

    const opened = graphElements(workspace, null, new Set(["app", "engine"]));
    expect(nodes(opened)).toEqual([["app", "crate root"], ["app::ui", "ui"], ["engine::render", "render  +1"], ["engine::ecs", "ecs"]]);
    expect(edges(opened)).toEqual([["app", "engine::render"], ["app::ui", "engine::ecs"], ["engine::render", "engine::ecs"]]);
    expect(opened.find((element) => element.data.id === "engine::render").data).toMatchObject({ opens: true, open: false });
  });

  it("starts at the programs and what nothing uses, and shows what a crate opened uses", () => {
    const programs = { ...workspace, modules: [...workspace.modules, rust("tool"), rust("spare")], edges: [...workspace.edges, edge("tool", "engine")], programs: ["app", "tool"] };
    const crates = (elements) => elements.filter((element) => element.data.box).map((element) => element.data.label).sort();
    expect(crates(graphElements(programs, null, new Set()))).toEqual(["app", "spare", "tool"]);
    expect(crates(graphElements(programs, null, new Set(["tool"])))).toEqual(["app", "engine", "spare", "tool"]);
    const closed = graphElements(programs, null, new Set());
    expect(closed.find((element) => element.data.id === "app").data).toMatchObject({ opens: true, open: false });
    expect(closed.find((element) => element.data.id === "tool").data).toMatchObject({ opens: true, open: false });
  });

  it("closes what is inside a module closed, and finds the node showing a module", () => {
    const all = new Set(["app", "engine", "engine::render"]);
    expect([...toggled(all, "engine")]).toEqual(["app"]);
    expect([...toggled(new Set(["app"]), "engine")]).toEqual(["app", "engine"]);
    expect(shownModule(workspace, "engine::render::pass", new Set(["engine"]))).toBe("engine::render");
    expect(shownModule(workspace, "engine::render::pass", new Set())).toBe("engine");
    expect(shownModule(workspace, "engine::hidden", all)).toBe("engine");
  });

  it("gives a closed package without a root module a node of its own", () => {
    const javascript = { modules: [{ ...module("web::App", false), language: "javascript" }], edges: [] };
    const elements = graphElements(javascript, null, new Set());
    expect(nodes(elements)).toEqual([["web", "package  +1"]]);
    expect(elements.find((element) => element.data.id === "web").data.item).toBe("__crate__web");
  });
});

describe("placeAfterToggle", () => {
  const node = (x, y, crate, w = 100, h = 34) => ({ x, y, w, h, crate });

  it("keeps the nodes that were there, and puts new ones beside the node opened as the layout has them", () => {
    const before = new Map([["a", node(0, 0, "A")], ["far", node(1000, 1000, "F")]]);
    // The fresh layout moved everything; `a::x` is 150 to the right of `a`.
    const after = new Map([["a", node(500, 500, "A")], ["a::x", node(650, 500, "A")], ["far", node(0, 0, "F")]]);
    const places = placeAfterToggle(before, after, "a");
    expect(places.get("a")).toEqual({ x: 0, y: 0 });
    expect(places.get("far")).toEqual({ x: 1000, y: 1000 });
    expect(places.get("a::x")).toEqual({ x: 150, y: 0 });
  });

  it("moves the new nodes together, by the least, off what is already there", () => {
    const before = new Map([["a", node(0, 0, "A")], ["b", node(150, 0, "B")]]);
    const after = new Map([["a", node(0, 0, "A")], ["b", node(400, 0, "B")], ["a::x", node(150, 0, "A")], ["a::y", node(150, 60, "A")]]);
    const places = placeAfterToggle(before, after, "a");
    expect([places.get("a"), places.get("b")]).toEqual([{ x: 0, y: 0 }, { x: 150, y: 0 }]);
    const [x, y] = [places.get("a::x"), places.get("a::y")];
    expect(y.x - x.x).toBe(0);
    expect(y.y - x.y).toBe(60);
    // Clear of `b`'s box: its padding and label, and the room around the new nodes.
    const clearOfB = (place) => Math.abs(place.x - 150) >= 100 + 24 + 28 || Math.abs(place.y) >= 17 + 17 + 24 + 28 + 32;
    expect([x, y].every(clearOfB)).toBe(true);
  });

  it("moves nothing when nothing is added", () => {
    const before = new Map([["a", node(10, 20, "A")], ["a::x", node(200, 20, "A")]]);
    const after = new Map([["a", node(0, 0, "A")]]);
    expect([...placeAfterToggle(before, after, "a")]).toEqual([["a", { x: 10, y: 20 }]]);
  });
});

function module(id, folded) {
  return {
    id,
    name: id.split("::").at(-1),
    crate_name: id.split("::")[0],
    path: `${id}.rs`,
    folded,
  };
}

function edge(source, target) {
  return { source, target };
}
