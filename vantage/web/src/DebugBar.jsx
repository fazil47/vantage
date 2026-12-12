// The debugger's bar under the module graph: where control is, the controls,
// and a pop-up with what the program wrote and why a run failed.
import { useEffect, useState } from "react";

import { steppable } from "./FunctionView.jsx";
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
  const place = (fn, module) => (
    <button type="button" className="debug-place" onClick={() => onSelectModule(module)}>
      {fn ? `${shortFunction(fn, module)} in ` : ""}<b>{module}</b>
    </button>
  );
  const here = stop.stack?.[0];
  const at = place(here?.function, here?.module ?? stop.module);
  const extra = changeSummary(stop);
  if (stop.crossing === "pause") return here ? <>Paused in {at}{extra}</> : <>Paused, outside the workspace's code{extra}</>;
  if (stop.crossing === "function") return <>Stopped in {at}, at its breakpoint{extra}</>;
  if (stop.crossing === "line") return <>Stopped in {at}, at the breakpoint on line {here?.line}{extra}</>;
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

// `stepping`: the debugger view is showing, whose function the bar steps.
// `lines`: the editor is showing, which steps a line at a time, and shows
// the variables (`showVariables`) where it stopped.
export default function DebugBar({ debug, onSelectModule, stepping = false, lines = false, showVariables = false, onShowVariables }) {
  const { state } = debug;
  const [showOutput, setShowOutput] = useState(false);
  // A failure is explained in the output.
  useEffect(() => {
    if (state.status === "failed") setShowOutput(true);
  }, [state.status]);
  if (state.status === "idle") return null;
  const stopped = state.status === "stopped";
  const live = stopped || state.status === "running" || state.status === "building";
  return (
    <footer className="debug-bar" aria-label="Debugger">
      {showOutput && <Output state={state} />}
      <span className={`debug-status ${state.status}`}><Headline state={state} onSelectModule={onSelectModule} /></span>
      {state.message && state.status !== "failed" && <span className="form-error">{state.message}</span>}
      <span className="debug-controls">
        <button type="button" className={showOutput ? "toggle active" : "toggle"} aria-pressed={showOutput} onClick={() => setShowOutput(!showOutput)}>Output</button>
        {stepping && stopped && steppable(state) && (
          <button type="button" onClick={() => debug.stepFrame(state.frame.index)}
            title="Run the function shown to its return; what it changed turns purple">Step</button>
        )}
        {lines && stopped && (
          <>
            <button type="button" onClick={() => debug.step("over")} title="Run this line, calls and all">Step over</button>
            <button type="button" onClick={() => debug.step("into")} title="Into the call on this line, if it is the workspace's code">Step into</button>
            <button type="button" onClick={() => debug.step("out")} title="Run to where this function returns">Step out</button>
            <button type="button" className={showVariables ? "toggle active" : "toggle"} aria-pressed={showVariables} onClick={() => onShowVariables(!showVariables)}>Variables</button>
          </>
        )}
        {state.status === "running"
          ? <button type="button" onClick={debug.pause} title="Stop the program wherever it is">Pause</button>
          : <button type="button" disabled={!stopped} onClick={debug.resume} title="Run to the next breakpoint">Continue</button>}
        <button type="button" onClick={debug.stop}>{live ? "Stop" : "Close"}</button>
      </span>
    </footer>
  );
}
