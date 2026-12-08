import { describe, expect, it, vi } from "vitest";

vi.stubGlobal("window", { location: { search: "", origin: "http://localhost" }, localStorage: undefined });
const { debugReducer, initialDebugState } = await import("./useDebugger.js");

describe("debugReducer", () => {
  it("follows a run from building to a stop to its exit", () => {
    const events = [
      { event: "breakpoints", modules: ["app::brep"] },
      { event: "building", target: "tests::builds" },
      { event: "running", target: "tests::builds" },
      { event: "stopped", crossing: "down", module: "app::brep", from: "app", stack: [], values: [] },
    ];
    const stopped = events.reduce(debugReducer, initialDebugState);
    expect(stopped.status).toBe("stopped");
    expect(stopped.target).toBe("tests::builds");
    expect([...stopped.breakpoints]).toEqual(["app::brep"]);
    expect(stopped.stop.module).toBe("app::brep");

    const exited = debugReducer(stopped, { event: "exited", code: 0, output: "ok" });
    expect(exited).toMatchObject({ status: "exited", stop: null, exit: { code: 0, output: "ok" } });
    expect(debugReducer(exited, { event: "idle" }).status).toBe("idle");
  });

  it("keeps a failure's reason, and errors without losing the stop", () => {
    const failed = debugReducer(initialDebugState, { event: "failed", message: "cargo could not build it" });
    expect(failed).toMatchObject({ status: "failed", message: "cargo could not build it" });
    const stopped = debugReducer(initialDebugState, { event: "stopped", module: "a", stack: [] });
    expect(debugReducer(stopped, { event: "error", message: "no" })).toMatchObject({ status: "stopped", message: "no" });
  });
});
