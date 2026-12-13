// The debugger as the page sees it: the server's debugger events (see
// `server/debugger.rs`) folded into one state, and the requests that drive it.
import { useCallback, useEffect, useReducer, useRef } from "react";

import { api, listen } from "./api.js";
import { withGpuOwners } from "./debugView.js";

export const initialDebugState = {
  // idle, building, running, stopped, exited or failed.
  status: "idle",
  // What runs: a test's name as the harness knows it, or a crate.
  target: null,
  // The latest stop: where control crossed and what it carried.
  stop: null,
  // By key: a module's id (stop entering it), `module#function` (stop in
  // that function), `module#L12` (stop whenever line 12 of its file runs),
  // `@address:type` (stop when a method runs on that instance, this run
  // only).
  breakpoints: new Set(),
  // The conditions on function breakpoints, by key (see `conditions.js`).
  conditions: {},
  memory: null,
  // Instances read in full at this stop, by their key.
  values: {},
  // The function view: the frame of the stack it shows (see `FrameView` in
  // the adapter), and the last step of a frame to its return, shown until
  // something else happens; `keepStep` lets the stop a step ends with
  // leave it shown.
  frame: null,
  stepped: null,
  keepStep: false,
  // A function stepped to its return, with what the step did: listed above
  // the stack, though it is no longer on it, until the program runs on.
  returned: null,
  // Each schedule seen running this run (a plugin's: bevy's), by its
  // label's type: its systems in order, with what each reads and writes.
  schedules: {},
  // Textures read back at this stop, by the recorder's id.
  textures: {},
  // Buffers' bytes read at this stop, before the step and now, by id.
  buffers: {},
  // The module each GPU resource seen in this run belongs to (see `withGpuOwners`).
  owners: {},
  // An exited program's code and the end of its output, or why a run failed.
  exit: null,
  message: null,
};

// The state after `event`, one of the server's debugger events.
export function debugReducer(state, event) {
  switch (event.event) {
    case "breakpoints":
      return { ...state, breakpoints: new Set(event.breakpoints) };
    case "conditions":
      return { ...state, conditions: event.conditions ?? {} };
    case "idle":
      return { ...state, status: "idle" };
    case "building":
      return { ...state, status: "building", target: event.target, stop: null, memory: null, owners: {}, exit: null, message: null, returned: null, schedules: {} };
    case "started":
    case "running":
      return { ...state, status: "running", target: event.target ?? state.target, message: null, returned: null };
    case "stopped":
      // A step reads only where it ended and the variables there: the
      // program's instances, GPU and data flows stay as the last stop's.
      if (event.crossing === "step" && state.stop) {
        return {
          ...state, status: "stopped", stop: { ...state.stop, ...event, flows: [] }, memory: null,
          // After a step of a frame to its return, the view stays on that
          // function, with what the step did, though control has moved on.
          frame: state.keepStep ? state.frame : event.view ?? state.frame,
          stepped: state.keepStep ? state.stepped : null, keepStep: false,
        };
      }
      return {
        ...state, status: "stopped", stop: event, memory: null, values: {}, textures: {}, buffers: {},
        owners: withGpuOwners(state.owners, event), frame: event.view ?? null, stepped: null, keepStep: false, returned: null,
      };
    case "schedule":
      return { ...state, schedules: { ...state.schedules, [event.label]: event.systems } };
    case "frame":
      return { ...state, frame: event, stepped: null };
    case "stepped": {
      // Stopped short by a breakpoint, the view goes where it stopped (the
      // stop that follows), as a debugger does.
      if (event.interrupted) return { ...state, stepped: null, keepStep: false, returned: null };
      // The function stepped: the one shown, or for a page opening later,
      // the one the server kept with the step (`frame`).
      const frame = event.frame ?? state.frame;
      return {
        ...state, frame, stepped: event, keepStep: true, textures: {}, buffers: {},
        returned: { frame, stepped: event },
      };
    }
    case "show-returned":
      return state.returned ? { ...state, frame: state.returned.frame, stepped: state.returned.stepped } : state;
    case "texture":
      // What a texture held before the step, beside what it holds now.
      return { ...state, textures: { ...state.textures, [event.thumbnail ? `${event.id} thumbnail` : event.before ? `${event.id} before` : event.id]: event } };
    case "buffer":
      return { ...state, buffers: { ...state.buffers, [event.id]: event } };
    case "memory":
      return { ...state, memory: event };
    case "value":
      return { ...state, values: { ...state.values, [event.key]: event } };
    case "exited":
      return { ...state, status: "exited", stop: null, exit: { code: event.code, output: event.output ?? "" }, returned: null };
    case "failed":
      return { ...state, status: "failed", stop: null, message: event.message || "the debugger stopped" };
    case "error":
      return { ...state, message: event.message };
    default:
      return state;
  }
}

// Calls `onHit` when the program, seen running, stops at a breakpoint (a
// function's, a line's, or a plugin's such as a bevy schedule's): not at a
// stop the page opened on, a pause, or a step.
export function breakpointHit(was, state) {
  return was === "running" && state.status === "stopped" && Boolean(state.stop) && !["pause", "step"].includes(state.stop.crossing);
}

export function useBreakpointHit(state, onHit) {
  const was = useRef(state.status);
  const hit = useRef(onHit);
  hit.current = onHit;
  useEffect(() => {
    const before = was.current;
    was.current = state.status;
    if (breakpointHit(before, state)) hit.current();
  }, [state.status, state.stop]);
}

export function useDebugger() {
  const [state, dispatch] = useReducer(debugReducer, initialDebugState);

  useEffect(() => {
    return listen("/api/debug/events", (message) => {
      try {
        dispatch(JSON.parse(message.data));
      } catch {
        // Not an event, such as a keep-alive.
      }
    });
  }, []);

  // A program that has exited has nothing more to show: its session closes
  // by itself.
  useEffect(() => {
    if (state.status === "exited") api("/api/debug/command", { method: "POST", body: JSON.stringify({ cmd: "stop" }) }).catch(() => {});
  }, [state.status]);

  const post = useCallback((path, body) => api(path, { method: "POST", body: JSON.stringify(body) })
    .catch((error) => dispatch({ event: "error", message: error.message })), []);

  return {
    state,
    debugTest: useCallback((module, test) => post("/api/debug/start", { module, test }), [post]),
    debugProgram: useCallback((program) => post("/api/debug/start", { program }), [post]),
    resume: useCallback(() => post("/api/debug/command", { cmd: "continue" }), [post]),
    pause: useCallback(() => post("/api/debug/command", { cmd: "pause" }), [post]),
    // A line on from a stop: "over" calls, "into" them, or "out" of the function.
    step: useCallback((kind) => post("/api/debug/command", { cmd: "step", kind }), [post]),
    // The function view of frame `index` of the stack, and running that
    // frame to its return.
    showFrame: useCallback((index) => post("/api/debug/command", { cmd: "frame", index }), [post]),
    stepFrame: useCallback((index) => post("/api/debug/command", { cmd: "stepframe", index }), [post]),
    stop: useCallback(() => post("/api/debug/command", { cmd: "stop" }), [post]),
    // The function last stepped to its return, shown again (see `returned`).
    showReturned: useCallback(() => dispatch({ event: "show-returned" }), []),
    readValue: useCallback((instance) => post("/api/debug/command", { cmd: "value", address: instance.address, type: instance.type, key: instance.key }), [post]),
    readMemory: useCallback((address, size) => post("/api/debug/command", { cmd: "memory", address, size }), [post]),
    readBuffer: useCallback((id) => post("/api/debug/command", { cmd: "buffer", id }), [post]),
    readTexture: useCallback((id, before = false, thumbnail = 0) => post("/api/debug/command", { cmd: "texture", id, before, thumbnail }), [post]),
    toggleBreakpoint: useCallback((key) => {
      const keys = new Set(state.breakpoints);
      if (keys.has(key)) keys.delete(key);
      else keys.add(key);
      api("/api/debug/breakpoints", { method: "PUT", body: JSON.stringify({ breakpoints: [...keys] }) })
        .catch((error) => dispatch({ event: "error", message: error.message }));
    }, [state.breakpoints]),
    // The conditions on function `key`'s breakpoint, set with it on.
    setConditions: useCallback((key, conditions) => {
      api("/api/debug/conditions", { method: "PUT", body: JSON.stringify({ key, conditions }) })
        .catch((error) => dispatch({ event: "error", message: error.message }));
      if (conditions.length > 0 && !state.breakpoints.has(key)) {
        api("/api/debug/breakpoints", { method: "PUT", body: JSON.stringify({ breakpoints: [...state.breakpoints, key] }) })
          .catch((error) => dispatch({ event: "error", message: error.message }));
      }
    }, [state.breakpoints]),
  };
}

// A function's name as the debugger shows it, short: without the path of
// `module`, which is shown beside it, and without trailing generic arguments,
// so `<app::render::Pass as Draw>::draw::<f32>` in `app::render` reads
// `<Pass as Draw>::draw`.
export function shortFunction(name, module) {
  if (!name) return "";
  let short = module ? name.split(`${module}::`).join("") : name;
  while (short.endsWith(">")) {
    let depth = 0;
    let index = short.length - 1;
    for (; index >= 0; index -= 1) {
      if (short[index] === ">") depth += 1;
      else if (short[index] === "<") depth -= 1;
      if (depth === 0) break;
    }
    if (index > 1 && short.slice(index - 2, index) === "::") short = short.slice(0, index - 2);
    else break;
  }
  return short;
}
