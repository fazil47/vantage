// The debugger as the page sees it: the server's debugger events (see
// `server/debugger.rs`) folded into one state, and the requests that drive it.
import { useCallback, useEffect, useReducer } from "react";

import { api, apiUrl } from "./api.js";
import { withGpuOwners } from "./debugView.js";

export const initialDebugState = {
  // idle, building, running, stopped, exited or failed.
  status: "idle",
  // What runs: a test's name as the harness knows it, or a crate.
  target: null,
  // The latest stop: where control crossed and what it carried.
  stop: null,
  breakpoints: new Set(),
  memory: null,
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
      return { ...state, breakpoints: new Set(event.modules) };
    case "idle":
      return { ...state, status: "idle" };
    case "building":
      return { ...state, status: "building", target: event.target, stop: null, memory: null, owners: {}, exit: null, message: null };
    case "started":
    case "running":
      return { ...state, status: "running", target: event.target ?? state.target, message: null };
    case "stopped":
      return { ...state, status: "stopped", stop: event, memory: null, textures: {}, buffers: {}, owners: withGpuOwners(state.owners, event) };
    case "texture":
      // What a texture held before the step, beside what it holds now.
      return { ...state, textures: { ...state.textures, [event.thumbnail ? `${event.id} thumbnail` : event.before ? `${event.id} before` : event.id]: event } };
    case "buffer":
      return { ...state, buffers: { ...state.buffers, [event.id]: event } };
    case "memory":
      return { ...state, memory: event };
    case "exited":
      return { ...state, status: "exited", stop: null, exit: { code: event.code, output: event.output ?? "" } };
    case "failed":
      return { ...state, status: "failed", stop: null, message: event.message || "the debugger stopped" };
    case "error":
      return { ...state, message: event.message };
    default:
      return state;
  }
}

export function useDebugger() {
  const [state, dispatch] = useReducer(debugReducer, initialDebugState);

  useEffect(() => {
    const events = new EventSource(apiUrl("/api/debug/events"));
    events.onmessage = (message) => {
      try {
        dispatch(JSON.parse(message.data));
      } catch {
        // Not an event, such as a keep-alive.
      }
    };
    return () => events.close();
  }, []);

  const post = useCallback((path, body) => api(path, { method: "POST", body: JSON.stringify(body) })
    .catch((error) => dispatch({ event: "error", message: error.message })), []);

  return {
    state,
    debugTest: useCallback((module, test) => post("/api/debug/start", { module, test }), [post]),
    debugProgram: useCallback((program) => post("/api/debug/start", { program }), [post]),
    stepOver: useCallback(() => post("/api/debug/command", { cmd: "over" }), [post]),
    stepInto: useCallback(() => post("/api/debug/command", { cmd: "into" }), [post]),
    resume: useCallback(() => post("/api/debug/command", { cmd: "continue" }), [post]),
    pause: useCallback(() => post("/api/debug/command", { cmd: "pause" }), [post]),
    stop: useCallback(() => post("/api/debug/command", { cmd: "stop" }), [post]),
    readMemory: useCallback((address, size) => post("/api/debug/command", { cmd: "memory", address, size }), [post]),
    readBuffer: useCallback((id) => post("/api/debug/command", { cmd: "buffer", id }), [post]),
    readTexture: useCallback((id, before = false, thumbnail = 0) => post("/api/debug/command", { cmd: "texture", id, before, thumbnail }), [post]),
    toggleBreakpoint: useCallback((module) => {
      const modules = new Set(state.breakpoints);
      if (modules.has(module)) modules.delete(module);
      else modules.add(module);
      api("/api/debug/breakpoints", { method: "PUT", body: JSON.stringify({ modules: [...modules] }) })
        .catch((error) => dispatch({ event: "error", message: error.message }));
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
