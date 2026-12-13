import { describe, expect, it, vi } from "vitest";

vi.stubGlobal("window", { location: { search: "", origin: "http://localhost" }, localStorage: undefined });
const { folderTree } = await import("./FilesPage.jsx");

describe("folderTree", () => {
  it("lists each folder's folders first, then its files, each by name", () => {
    const tree = folderTree([
      { path: "src/main.rs", module: "app" },
      { path: "README.md" },
      { path: "src/render/pass.rs", module: "app::render::pass" },
      { path: "Cargo.toml" },
    ]);
    expect(tree.get("").map((entry) => entry.name)).toEqual(["src", "Cargo.toml", "README.md"]);
    expect(tree.get("src").map((entry) => [entry.name, entry.kind])).toEqual([["render", "folder"], ["main.rs", "file"]]);
    expect(tree.get("src/render")[0]).toMatchObject({ path: "src/render/pass.rs", module: "app::render::pass" });
  });
});

describe("workspacePath", () => {
  it("names an absolute path as the workspace's file it is", async () => {
    const { workspacePath } = await import("./FilesPage.jsx");
    const files = [{ path: "lib.rs" }, { path: "renderer_wgpu/src/lib.rs" }, { path: "app/src/main.rs" }];
    expect(workspacePath(files, "/w/toy/renderer_wgpu/src/lib.rs")).toBe("renderer_wgpu/src/lib.rs");
    expect(workspacePath(files, undefined)).toBe(null);
  });
});

describe("linkedPath", () => {
  it("opens a link's file, its module's, or an inline module's enclosing one", async () => {
    const { linkedPath } = await import("./FilesPage.jsx");
    const files = [{ path: "a/src/lib.rs", module: "a" }, { path: "a/src/graph/mod.rs", module: "a::graph" }];
    expect(linkedPath(files, "a::graph", null)).toBe("a/src/graph/mod.rs");
    expect(linkedPath(files, "a::graph::tests", null)).toBe("a/src/graph/mod.rs");
    expect(linkedPath(files, "a", "a/web/x.test.js")).toBe("a/web/x.test.js");
    expect(linkedPath(files, "b", null)).toBe(null);
  });
});

describe("matches", () => {
  it("is smart-case, as yazi's filter and find are", async () => {
    const { matches } = await import("./FilesPage.jsx");
    expect(matches("render_graph", "graph")).toBe(true);
    expect(matches("RenderGraph.md", "graph")).toBe(true);
    expect(matches("render_graph", "Graph")).toBe(false);
    expect(matches("RenderGraph.md", "Graph")).toBe(true);
    expect(matches("anything", "")).toBe(true);
  });
});
