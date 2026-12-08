import { describe, expect, it, vi } from "vitest";

vi.stubGlobal("window", { location: { search: "", origin: "http://localhost" }, localStorage: undefined });
const { sessionToken } = await import("./api.js");

function memory() {
  const values = new Map();
  return { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
}

describe("sessionToken", () => {
  it("remembers the token from the address for visits without one", () => {
    const storage = memory();
    expect(sessionToken("?token=abc", storage)).toBe("abc");
    expect(sessionToken("", storage)).toBe("abc");
    expect(sessionToken("?token=new", storage)).toBe("new");
    expect(sessionToken("?focus=x", storage)).toBe("new");
  });

  it("works without storage", () => {
    const broken = { getItem: () => { throw new Error("off"); }, setItem: () => { throw new Error("off"); } };
    expect(sessionToken("?token=abc", broken)).toBe("abc");
    expect(sessionToken("", broken)).toBe("");
    expect(sessionToken("", undefined)).toBe("");
  });
});
