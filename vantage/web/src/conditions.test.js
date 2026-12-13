import { describe, expect, it } from "vitest";

import { chipText, conditionText, kindOf, opsFor, pathsIn, takesValue } from "./conditions.js";

describe("breakpoint conditions", () => {
  it("tells how a value can be compared from its type, or its text when read", () => {
    expect(kindOf("u32")).toBe("number");
    expect(kindOf("&mut f64")).toBe("number");
    expect(kindOf("bool")).toBe("bool");
    expect(kindOf("Vec<Shape>")).toBe("collection");
    expect(kindOf("&[u8]")).toBe("collection");
    expect(kindOf("&str")).toBe("text");
    expect(kindOf("UiPassRenderInput")).toBe(null);
    expect(kindOf("usize", "12")).toBe("number");
    expect(kindOf("app::Kind", "Some(Tri)")).toBe("text");
    // Anything can be compared with what it was at the last call.
    expect(opsFor(null).map(([op]) => op)).toEqual(["changed"]);
    expect(opsFor("collection").map(([op]) => op)).toEqual(["len >", "len <", "len ==", "empty", "changed"]);
    expect(takesValue("len >")).toBe(true);
    expect(takesValue("empty")).toBe(false);
  });

  it("lists the places in an input's tree, and says a condition in words", () => {
    const value = { name: "ui", type: "Ui", value: "{...}", children: [
      { name: "shapes", type: "Vec<Shape>", value: "size=3", children: [{ name: "[0]", type: "Shape", children: [] }] },
      { name: "scale", type: "f32", value: "1.5" },
    ] };
    expect(pathsIn(value, "ui", 1).map((place) => [place.path.join("."), place.kind])).toEqual([
      ["ui", "text"], ["ui.shapes", "collection"], ["ui.scale", "number"],
    ]);
    expect(conditionText({ path: ["ui", "shapes"], op: "len >", value: "100" })).toBe("ui.shapes len > 100");
    expect(conditionText({ path: ["kind"], op: "equals", value: "Tri" })).toBe('kind equals "Tri"');
    expect(conditionText({ path: ["ui", "dirty"], op: "true", value: "" })).toBe("ui.dirty is true");
    // On its input's arrow, without the input's name, and short.
    expect(chipText({ path: ["ui", "shapes"], op: "len >", value: "100" })).toBe("shapes len > 100");
    expect(chipText({ path: ["count"], op: ">", value: "3" })).toBe("count > 3");
    expect(chipText({ path: ["input", "ui", "value", "primitives"], op: "len >", value: "0" })).toBe("…value.primitives len > 0");
  });
});
