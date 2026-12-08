// The debugger's panel under the module graph: what runs, the controls, the
// module call stack, and the views of where control just crossed.
import { useState } from "react";

// A value from the debugger (`render` in `server/debugger/adapter.py`): its
// fields open below it; one with an address can be shown in memory.
function Value({ value, onMemory }) {
  const head = (
    <span className="debug-value-head">
      <code className="debug-value-name">{value.name || "·"}</code>
      {value.value != null && <code>{value.value}</code>}
      <span className="debug-value-type">{value.type}</span>
      {value.address != null && value.size > 0 && (
        <button type="button" className="debug-link" onClick={(event) => { event.preventDefault(); onMemory(value); }}>memory</button>
      )}
    </span>
  );
  if (!value.children?.length) return <li className="debug-value">{head}</li>;
  return (
    <li className="debug-value">
      <details>
        <summary>{head}</summary>
        <ul className="debug-values">
          {value.children.map((child, index) => <Value key={index} value={child} onMemory={onMemory} />)}
          {value.more > 0 && <li className="empty-copy">and {value.more} more</li>}
        </ul>
      </details>
    </li>
  );
}

function Values({ values, onMemory, empty }) {
  if (!values?.length) return <p className="empty-copy">{empty}</p>;
  return <ul className="debug-values">{values.map((value, index) => <Value key={index} value={value} onMemory={onMemory} />)}</ul>;
}

// Bytes as a hex dump: address, sixteen bytes, and those that print as text.
function Memory({ memory }) {
  if (!memory) return <p className="empty-copy">Choose “memory” on a value to see its bytes.</p>;
  const bytes = memory.bytes.match(/../g) ?? [];
  const rows = [];
  for (let offset = 0; offset < bytes.length; offset += 16) {
    const row = bytes.slice(offset, offset + 16);
    const text = row.map((byte) => {
      const code = parseInt(byte, 16);
      return code >= 32 && code < 127 ? String.fromCharCode(code) : "·";
    }).join("");
    rows.push(`${(memory.address + offset).toString(16).padStart(12, "0")}  ${row.join(" ").padEnd(47)}  ${text}`);
  }
  return <pre className="debug-memory">{rows.join("\n") || "No bytes."}</pre>;
}

// What the latest stop shows: going down, what the module was given; going
// up, what the module left changed, what it returned, and where control is.
function Views({ stop, memory, onMemory }) {
  const [tab, setTab] = useState("values");
  return (
    <div className="debug-views">
      <div className="debug-tabs" role="tablist">
        {["values", "memory"].map((name) => (
          <button key={name} type="button" role="tab" aria-selected={tab === name} className={tab === name ? "active" : ""} onClick={() => setTab(name)}>
            {name === "values" ? "Values" : "Memory"}
          </button>
        ))}
      </div>
      {tab === "memory" ? <Memory memory={memory} /> : stop.crossing === "up" ? (
        <>
          <h4>Changed by {stop.from}</h4>
          {stop.changed?.length ? (
            <ul className="debug-changes">
              {stop.changed.map((change) => (
                <li key={change.name}>
                  <div><span className="debug-label">before</span><Values values={[change.before]} onMemory={onMemory} /></div>
                  <div><span className="debug-label">after</span><Values values={[change.after]} onMemory={onMemory} /></div>
                </li>
              ))}
            </ul>
          ) : <p className="empty-copy">Nothing its arguments point to changed.</p>}
          <h4>Returned</h4>
          <Values values={stop.returned ? [stop.returned] : []} onMemory={onMemory} empty="Nothing, or nothing lldb can read." />
          <h4>Here</h4>
          <Values values={stop.values} onMemory={onMemory} empty="No variables." />
        </>
      ) : (
        <>
          <h4>Given to {stop.module}</h4>
          <Values values={stop.values} onMemory={onMemory} empty="No arguments." />
        </>
      )}
    </div>
  );
}

function headline(state) {
  const { status, stop, target, exit, message } = state;
  if (status === "building") return `Building ${target}…`;
  if (status === "running") return `Running ${target ?? ""}…`;
  if (status === "failed") return `Could not debug ${target ?? ""}: ${message}`;
  if (status === "exited") return `${target ?? "The program"} exited${exit?.code != null ? ` with code ${exit.code}` : ""}`;
  if (status === "stopped" && stop) {
    if (stop.crossing === "up") return `Back in ${stop.module} from ${stop.from}`;
    return stop.from ? `Entered ${stop.module} from ${stop.from}` : `Entered ${stop.module}`;
  }
  return "";
}

export default function DebugPanel({ debug, onSelectModule }) {
  const { state } = debug;
  const [open, setOpen] = useState(true);
  if (state.status === "idle") return null;
  const stopped = state.status === "stopped";
  const live = stopped || state.status === "running" || state.status === "building";
  const onMemory = (value) => debug.readMemory(value.address, Math.min(value.size, 512));
  return (
    <section className={open ? "debug-panel open" : "debug-panel"} aria-label="Debugger">
      <header className="debug-bar">
        <button type="button" className="debug-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "▾" : "▸"}</button>
        <span className={`debug-status ${state.status}`}>{headline(state)}</span>
        {state.message && state.status !== "failed" && <span className="form-error">{state.message}</span>}
        <span className="debug-controls">
          <button type="button" disabled={!stopped} onClick={debug.step} title="Run until control leaves this module, up or down">Step over module</button>
          <button type="button" disabled={!stopped} onClick={debug.resume} title="Run to the next module with a breakpoint">Continue</button>
          {live
            ? <button type="button" onClick={debug.stop}>Stop</button>
            : <button type="button" onClick={debug.stop}>Close</button>}
        </span>
      </header>
      {open && stopped && state.stop && (
        <div className="debug-body">
          <ol className="debug-stack" aria-label="Module call stack">
            {state.stop.stack.map((frame, index) => (
              <li key={index} className={index === 0 ? "current" : ""}>
                <button type="button" onClick={() => onSelectModule(frame.module)}>
                  <b>{frame.module}</b>
                  <span>{frame.function}</span>
                  <span className="debug-place">{frame.file?.split("/").pop()}:{frame.line}</span>
                </button>
              </li>
            ))}
          </ol>
          <Views key={state.stop.stack?.[0]?.function + state.stop.crossing} stop={state.stop} memory={state.memory} onMemory={onMemory} />
        </div>
      )}
      {open && state.status === "exited" && state.exit?.output && <pre className="debug-output">{state.exit.output}</pre>}
      {open && state.status === "failed" && <pre className="debug-output">{state.message}</pre>}
    </section>
  );
}
