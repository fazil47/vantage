// The debugger's bar under the module graph: where control is, the controls,
// and a pop-up with what the program wrote and why a run failed.
import { useEffect, useState } from "react";

import { steppable } from "./FunctionView.jsx";
import { frameName } from "./debugNames.js";
import { apiUrl } from "./api.js";
import { shortFunction } from "./useDebugger.js";

// A stop's changes in a few words.
function changeSummary(stop) {
  const count = (stop.changed ?? []).reduce((sum, change) => sum + (change.fields?.length ?? 0), 0);
  return count ? ` · ${count} field${count === 1 ? "" : "s"} changed` : "";
}

// Where control is, with each module a link to its sidebar.
function Headline({ state, onSelectModule }) {
  const { status, stop, target, exit, message } = state;
  if (status === "building") return <>Building {target}…</>;
  if (status === "running") return <>Running {target ?? ""}…</>;
  if (status === "failed") return <>Could not debug {target ?? ""}: {message?.split("\n")[0]}</>;
  if (status === "exited") return <>{target ?? "The program"} exited{exit?.code != null ? ` with code ${exit.code}` : ""}</>;
  if (status !== "stopped" || !stop) return null;
  // `onSelectModule` gets the frame too, for a view that can show its line.
  const place = (fn, module, frame) => (
    <button type="button" className="debug-place" onClick={() => onSelectModule(module, frame)}>
      {fn ? `${shortFunction(fn, module)} in ` : ""}<b>{module}</b>
    </button>
  );
  const here = stop.stack?.[0];
  const at = place(here?.function, here?.module ?? stop.module, here);
  const extra = changeSummary(stop);
  if (stop.crossing === "pause") return here ? <>Paused in {at}{extra}</> : <>Paused, outside the workspace's code{extra}</>;
  if (stop.crossing === "function") return <>Stopped in {at}, at its breakpoint{extra}</>;
  if (stop.crossing === "line") return <>Stopped in {at}, at the breakpoint on line {here?.line}{extra}</>;
  if (stop.crossing === "schedule") return <>Stopped as <b>{frameName(stop.frames?.[0])}</b> runs, at its breakpoint{extra}</>;
  return <>Stepped to line {here?.line} of {at}</>;
}

// What the latest run's program wrote, read again whenever the run moves on.
function Output({ state }) {
  const [text, setText] = useState("");
  useEffect(() => {
    let current = true;
    fetch(apiUrl("/api/debug/output"))
      .then((response) => (response.ok ? response.text() : ""))
      .then((body) => { if (current) setText(body); })
      .catch(() => {});
    return () => { current = false; };
  }, [state.status, state.stop]);
  return (
    <div className="debug-popup" role="dialog" aria-label="Output">
      {state.status === "failed" && <pre className="debug-output failed">{state.message}</pre>}
      <pre className="debug-output">{text || "The program has written nothing yet."}</pre>
    </div>
  );
}

// How tall the bar's drawer opens at first, and its bounds while dragged.
const DRAWER_HEIGHT = 220;
const DRAWER_MIN = 80;

// Dragging from `start` (a pointer press at `y`) by the pointer's moves:
// `onDrag(dy)` with how far up it has gone, `onClick` if it barely moved.
function dragFrom(event, onDrag, onClick) {
  const y = event.clientY;
  let moved = false;
  const move = (next) => {
    if (Math.abs(next.clientY - y) > 3) moved = true;
    if (moved) onDrag(y - next.clientY);
  };
  const up = () => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    if (!moved) onClick?.();
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
}

// `stepping`: the debugger view is showing, whose function the bar steps.
// `lines`: the editor is showing, which steps a line at a time. `drawer`,
// what the bar opens upwards to show (an arrow on its edge opens it, and
// dragged, resizes it).
export default function DebugBar({ debug, onSelectModule, stepping = false, lines = false, drawer = null }) {
  const { state } = debug;
  const [showOutput, setShowOutput] = useState(false);
  const [open, setOpen] = useState(false);
  const [height, setHeight] = useState(DRAWER_HEIGHT);
  const drag = (event) => {
    event.preventDefault();
    const from = open ? height : 0;
    dragFrom(event, (dy) => {
      const next = Math.max(DRAWER_MIN, Math.min(window.innerHeight * 0.7, from + dy));
      setOpen(true);
      setHeight(next);
    }, () => setOpen((current) => !current));
  };
  // A failure is explained in the output.
  useEffect(() => {
    if (state.status === "failed") setShowOutput(true);
  }, [state.status]);
  if (state.status === "idle") return null;
  const stopped = state.status === "stopped";
  const live = stopped || state.status === "running" || state.status === "building";
  return (
    <>
    {drawer && open && <section className="debug-drawer" style={{ height }} aria-label="Variables">{drawer}</section>}
    <footer className="debug-bar" aria-label="Debugger">
      {drawer && (
        <button type="button" className="debug-drawer-handle" onPointerDown={drag}
          aria-expanded={open} aria-label={open ? "Close the variables" : "Show the variables"} title="Variables: click, or drag to resize">
          {open ? "▾" : "▴"}
        </button>
      )}
      {showOutput && <Output state={state} />}
      <span className={`debug-status ${state.status}`}><Headline state={state} onSelectModule={onSelectModule} /></span>
      {state.message && state.status !== "failed" && <span className="form-error">{state.message}</span>}
      <span className="debug-controls">
        <button type="button" className={showOutput ? "toggle active" : "toggle"} aria-pressed={showOutput} onClick={() => setShowOutput(!showOutput)}>Output</button>
        {stepping && stopped && steppable(state) && (
          <button type="button" onClick={() => debug.stepFrame(state.frame.index)}
            title="Run the function shown to its return, stopping only at breakpoints the module view shows; what it changed turns purple">Step function</button>
        )}
        {/* After a step of a system: on until its commands are applied. */}
        {stepping && stopped && state.stepped?.system && !state.stepped.applied && !state.stepped.interrupted && (
          <button type="button" onClick={debug.applyDeferred}
            title="Run on until its schedule applies what this system's Commands queued; what that changed turns purple">Apply its commands</button>
        )}
        {lines && stopped && (
          <>
            <button type="button" onClick={() => debug.step("over")} title="Run this line, calls and all">Step over</button>
            <button type="button" onClick={() => debug.step("into")} title="Into the call on this line, if it is the workspace's code">Step into</button>
            <button type="button" onClick={() => debug.step("out")} title="Run to where this function returns">Step out</button>
          </>
        )}
        {state.status === "running"
          ? <button type="button" onClick={debug.pause} title="Stop the program wherever it is">Pause</button>
          : <button type="button" disabled={!stopped} onClick={debug.resume} title="Run to the next breakpoint">Continue</button>}
        <button type="button" onClick={debug.stop}>{live ? "Stop" : "Close"}</button>
      </span>
    </footer>
    </>
  );
}
