// The debugger's bar under the module graph: where control is, the controls,
// and a pop-up with what the program wrote and why a run failed.
import { useEffect, useState } from "react";

import { apiUrl, routes } from "./api.js";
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
  if (status === "running") return <>Running {target ?? ""}… Pause stops it wherever it is. A program's window may open behind others; its icon is in the Dock.</>;
  if (status === "failed") return <>Could not debug {target ?? ""}: {message?.split("\n")[0]}</>;
  if (status === "exited") return <>{target ?? "The program"} exited{exit?.code != null ? ` with code ${exit.code}` : ""}</>;
  if (status !== "stopped" || !stop) return null;
  const place = (fn, module) => (
    <button type="button" className="debug-place" onClick={() => onSelectModule(module)}>
      {fn ? `${shortFunction(fn, module)} in ` : ""}<b>{module}</b>
    </button>
  );
  const here = stop.stack?.[0];
  const caller = stop.stack?.[1];
  const at = place(here?.function, here?.module ?? stop.module);
  const extra = changeSummary(stop);
  if (stop.crossing === "pause") return here ? <>Paused in {at}{extra}</> : <>Paused, outside the workspace's code{extra}</>;
  if (stop.crossing === "function") return <>Stopped in {at}, at its breakpoint{extra}</>;
  if (stop.crossing === "line") return <>Stopped in {at}, at the breakpoint on line {here?.line}{extra}</>;
  if (stop.crossing === "step") return <>Stepped to line {here?.line} of {at}</>;
  if (stop.crossing === "instance") return <>Stopped in {at}, running on an instance with a breakpoint{extra}</>;
  if (!stop.from) return <>Entered {at}</>;
  return <>Entered {at} from {place(caller?.module === stop.from ? caller.function : null, stop.from)}{extra}</>;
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

export default function DebugBar({ debug, view, onView, onSelectModule }) {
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
        {stopped && state.stop?.stack?.[0] && (
          <a className="button-link" href={routes.code(state.stop.stack[0].module, { line: state.stop.stack[0].line - 1 })}
            title="This line in the code view, to step from">Code</a>
        )}
        {stopped && (
          <span className="debug-view-switch" role="group" aria-label="View">
            <button type="button" className={view === "instances" ? "toggle active" : "toggle"} aria-pressed={view === "instances"} onClick={() => onView("instances")}
              title="The program's instances at this stop, by type and what holds them">Instances</button>
            <button type="button" className={view === "modules" ? "toggle active" : "toggle"} aria-pressed={view === "modules"} onClick={() => onView("modules")}
              title="The modules, with the call stack and what changed">Modules</button>
          </span>
        )}
        <button type="button" className={showOutput ? "toggle active" : "toggle"} aria-pressed={showOutput} onClick={() => setShowOutput(!showOutput)}>Output</button>
        {state.status === "running"
          ? <button type="button" onClick={debug.pause} title="Stop the program wherever it is">Pause</button>
          : <button type="button" disabled={!stopped} onClick={debug.resume} title="Run to the next breakpoint">Continue</button>}
        <button type="button" onClick={debug.stop}>{live ? "Stop" : "Close"}</button>
      </span>
    </footer>
  );
}
