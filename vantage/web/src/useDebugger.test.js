import { describe, expect, it, vi } from "vitest";

vi.stubGlobal("window", { location: { search: "", origin: "http://localhost" }, localStorage: undefined });
const { breakpointHit, debugReducer, initialDebugState, shortFunction } = await import("./useDebugger.js");

describe("debugReducer", () => {
  it("follows a run from building to a stop to its exit", () => {
    const events = [
      { event: "breakpoints", breakpoints: ["app::brep"] },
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

  it("keeps which module made each GPU resource, until the next run", () => {
    const made = { event: "stopped", crossing: "up", module: "app", from: "app::render", stack: [],
      gpu: { calls: [], step: { created: ["0xa"], modified: [], possibly: [], destroyed: [] } } };
    const stopped = debugReducer(initialDebugState, made);
    expect(stopped.owners).toEqual({ "0xa": "app::render" });
    const later = debugReducer(stopped, { event: "stopped", crossing: "down", module: "app::render", from: "app", stack: [], gpu: { calls: [] } });
    expect(later.owners).toEqual({ "0xa": "app::render" });
    expect(debugReducer(later, { event: "building", target: "app" }).owners).toEqual({});
  });

  it("keeps a failure's reason, and errors without losing the stop", () => {
    const failed = debugReducer(initialDebugState, { event: "failed", message: "cargo could not build it" });
    expect(failed).toMatchObject({ status: "failed", message: "cargo could not build it" });
    const stopped = debugReducer(initialDebugState, { event: "stopped", module: "a", stack: [] });
    expect(debugReducer(stopped, { event: "error", message: "no" })).toMatchObject({ status: "stopped", message: "no" });
  });
});

describe("shortFunction", () => {
  it("drops the module's path and trailing generic arguments", () => {
    expect(shortFunction("<app::render::Pass as Draw>::draw::<f32>", "app::render")).toBe("<Pass as Draw>::draw");
    expect(shortFunction("<renderer_wgpu::RendererWgpu>::new::<alloc::sync::Arc<winit::Window>>", "renderer_wgpu")).toBe("<RendererWgpu>::new");
    expect(shortFunction("proto::shapes::rectangle", "proto::shapes")).toBe("rectangle");
    expect(shortFunction("core::ops::function::FnOnce::call_once", "app")).toBe("core::ops::function::FnOnce::call_once");
    expect(shortFunction(undefined, "app")).toBe("");
  });
});

describe("a function stepped to its return", () => {
  it("stays listed until the program runs on, and can be shown again", () => {
    const frame = { index: 0, function: "app::draw", nodes: [] };
    let state = debugReducer({ ...initialDebugState, status: "stopped", stop: { crossing: "function", frames: [frame] }, frame }, { event: "stepped", index: 0, function: "app::draw", nodes: [] });
    state = debugReducer(state, { event: "stopped", crossing: "step", frames: [{ index: 0, function: "app::main" }] });
    expect(state.returned.frame).toBe(frame);
    state = debugReducer(state, { event: "frame", index: 0, function: "app::main", nodes: [] });
    expect(state.returned).not.toBe(null);
    state = debugReducer(state, { event: "show-returned" });
    expect(state.frame).toBe(frame);
    expect(debugReducer(state, { event: "running" }).returned).toBe(null);
    // Stopped short by a breakpoint: the view follows the stop to where it is.
    let interrupted = debugReducer({ ...initialDebugState, frame, stop: { crossing: "function" } }, { event: "stepped", interrupted: "function" });
    expect(interrupted.returned).toBe(null);
    const there = { index: 0, function: "app::ui", nodes: [] };
    interrupted = debugReducer(interrupted, { event: "stopped", crossing: "step", frames: [there], view: there });
    expect(interrupted.frame).toBe(there);
    expect(interrupted.stepped).toBe(null);
  });
});

describe("a page opening after a function returned", () => {
  it("shows the function the server kept with the step", () => {
    const caller = { index: 0, function: "app::main", nodes: [] };
    const returned = { index: 0, function: "app::draw", nodes: [] };
    let state = debugReducer(initialDebugState, { event: "stopped", crossing: "step", frames: [caller], view: caller });
    state = debugReducer(state, { event: "stepped", index: 0, nodes: [], frame: returned });
    expect(state.frame).toBe(returned);
    expect(state.returned.frame).toBe(returned);
  });
});

describe("the schedules a run saw", () => {
  it("are kept by label until the next run builds", () => {
    let state = debugReducer(initialDebugState, { event: "schedule", label: "app::Draw", systems: [{ function: "app::triangle" }] });
    expect(state.schedules["app::Draw"]).toHaveLength(1);
    state = debugReducer(state, { event: "building", target: "app" });
    expect(state.schedules).toEqual({});
  });
});

describe("a breakpoint hit", () => {
  it("is a stop at any breakpoint after running, a schedule's included, not a pause, a step, or the stop a page opens on", () => {
    const stopped = (crossing) => ({ status: "stopped", stop: { crossing } });
    expect(breakpointHit("running", stopped("function"))).toBe(true);
    expect(breakpointHit("running", stopped("line"))).toBe(true);
    expect(breakpointHit("running", stopped("schedule"))).toBe(true);
    expect(breakpointHit("running", stopped("pause"))).toBe(false);
    expect(breakpointHit("running", stopped("step"))).toBe(false);
    expect(breakpointHit("idle", stopped("schedule"))).toBe(false);
  });
});
