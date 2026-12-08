// The debugger's panel under the module graph: what runs, the controls, the
// module call stack, and the views of where control just crossed.
import { useState } from "react";

import GpuView, { gpuSummary } from "./GpuView.jsx";
import { shortFunction } from "./useDebugger.js";

// A value from the debugger (`render` in `server/debugger/adapter.py`): its
// fields open below it; one with an address can be shown in memory.
function Value({ value, onMemory }) {
  const head = (
    <span className={value.changed ? "debug-value-head changed" : "debug-value-head"}>
      <code className="debug-value-name">{value.name || "·"}</code>
      {value.value != null && <code>{value.value}</code>}
      {value.unread && <span className="debug-value-type">not read: reading this stop took too long</span>}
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

// Bytes as a hex dump: address, sixteen bytes, and those that print as text;
// headed by the value they are, where it lives, and how to read them.
function Memory({ memory, value }) {
  if (!memory) return <p className="empty-copy">Choose “memory” on a value to see its bytes.</p>;
  const header = value && (
    <p className="debug-memory-head">
      <code>{value.name || "value"}</code>{value.value != null && <> = <code>{value.value}</code></>}
      {" "}is {value.size} byte{value.size === 1 ? "" : "s"} of <code>{value.type}</code> at{" "}
      <code>0x{memory.address.toString(16)}</code>. Bytes run left to right from that address; numbers are stored least significant byte first.
    </p>
  );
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
  return <>{header}<pre className="debug-memory">{rows.join("\n") || "No bytes."}</pre></>;
}

// What a module changed as it went: each field, before and after.
function Changes({ stop }) {
  const fields = (stop.changed ?? []).flatMap((change) => change.fields ?? []);
  if (!fields.length) {
    return <p className="empty-copy">Nothing the debugger can see changed: what its arguments point to, and the variables here.</p>;
  }
  return (
    <ul className="debug-fields">
      {fields.map((field, index) => (
        <li key={index}>
          <code>{field.path}</code>
          <span className="debug-before">{field.before ?? "new"}</span>
          <span aria-hidden="true">→</span>
          <span className="debug-after">{field.after ?? "?"}</span>
        </li>
      ))}
    </ul>
  );
}

// A stop's changes in a few words, for the status line.
function changeSummary(stop) {
  const fields = (stop.changed ?? []).flatMap((change) => change.fields ?? []);
  if (!fields.length) return "";
  const [first] = fields;
  const more = fields.length > 1 ? ` and ${fields.length - 1} more` : "";
  return ` · changed ${first.path} ${first.before ?? "new"} → ${first.after ?? "?"}${more}`;
}

// What the latest stop shows: going down, what the module was given; going
// up, what the module left changed, what it returned, and where control is.
function Views({ stop, memory, memoryOf, onMemory, textures, onShowTexture, chosen, onChoose }) {
  // The tab chosen, unless it does not apply here: no GPU recorder.
  const tab = chosen === "gpu" && !stop.gpu ? "values" : chosen;
  const setTab = onChoose;
  return (
    <div className="debug-views">
      <div className="debug-tabs" role="tablist">
        {["values", "memory", ...(stop.gpu ? ["gpu"] : [])].map((name) => (
          <button key={name} type="button" role="tab" aria-selected={tab === name} className={tab === name ? "active" : ""} onClick={() => setTab(name)}>
            {{ values: "Values", memory: "Memory", gpu: "GPU" }[name]}
          </button>
        ))}
      </div>
      {tab === "gpu" ? <GpuView gpu={stop.gpu} textures={textures} onShow={onShowTexture} />
        : tab === "memory" ? <Memory memory={memory} value={memoryOf} /> : stop.crossing === "up" ? (
        <>
          <h4>What {stop.from} changed</h4>
          <Changes stop={stop} />
          {stop.changed?.length > 0 && (
            <>
              <h4>Changed values, after</h4>
              <Values values={stop.changed.map((change) => change.after)} onMemory={onMemory} />
            </>
          )}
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
  if (status === "running") return `Running ${target ?? ""}… (a program's window may open behind others; its icon is in the Dock)`;
  if (status === "failed") return `Could not debug ${target ?? ""}: ${message}`;
  if (status === "exited") return `${target ?? "The program"} exited${exit?.code != null ? ` with code ${exit.code}` : ""}`;
  if (status === "stopped" && stop) {
    const here = stop.stack?.[0];
    const caller = stop.stack?.[1];
    const at = here ? `${shortFunction(here.function, here.module)} in ${here.module}` : stop.module;
    if (stop.crossing === "up") {
      const returned = stop.returning ? `${shortFunction(stop.returning, stop.from)} in ${stop.from}` : stop.from;
      return `Back in ${at} from ${returned}${changeSummary(stop)}${gpuSummary(stop.gpu)}`;
    }
    if (!stop.from) return `Entered ${at}`;
    const from = caller ? `${shortFunction(caller.function, caller.module)} in ${caller.module}` : stop.from;
    return `Entered ${at} from ${from}${gpuSummary(stop.gpu)}`;
  }
  return "";
}

const TAB_KEY = "debug-tab";
const TABS = ["values", "memory", "gpu"];

function storedTab() {
  try {
    const stored = window.localStorage.getItem(TAB_KEY);
    return TABS.includes(stored) ? stored : "values";
  } catch {
    return "values";
  }
}

export default function DebugPanel({ debug, onSelectModule }) {
  const { state } = debug;
  const [open, setOpen] = useState(true);
  // The value the memory view shows the bytes of.
  const [memoryOf, setMemoryOf] = useState(null);
  // The views' tab, kept across stops and, in this browser, across runs.
  const [tab, setTab] = useState(storedTab);
  const chooseTab = (name) => {
    setTab(name);
    try {
      window.localStorage.setItem(TAB_KEY, name);
    } catch {
      // Without storage, the choice lasts until the page reloads.
    }
  };
  if (state.status === "idle") return null;
  const stopped = state.status === "stopped";
  const live = stopped || state.status === "running" || state.status === "building";
  const onMemory = (value) => {
    setMemoryOf(value);
    debug.readMemory(value.address, Math.min(value.size, 512));
  };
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
          <Views stop={state.stop} memory={state.memory} memoryOf={memoryOf} onMemory={onMemory} chosen={tab} onChoose={chooseTab}
            textures={state.textures} onShowTexture={debug.readTexture} />
        </div>
      )}
      {open && state.status === "exited" && state.exit?.output && <pre className="debug-output">{state.exit.output}</pre>}
      {open && state.status === "failed" && <pre className="debug-output">{state.message}</pre>}
    </section>
  );
}
