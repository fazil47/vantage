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
