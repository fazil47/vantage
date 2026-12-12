// A module's sidebar while the debugger runs: only what debugging needs.
// Where control is in it, its table of values and GPU resources (new,
// modified, unchanged, deleted since the last stop), what control was given,
// and its breakpoint.
import { useEffect, useMemo, useState } from "react";

import { BufferChange, GpuTexture } from "./GpuView.jsx";
import { shortType } from "./ModuleTable.jsx";
import { api, routes } from "./api.js";
import { debugNode } from "./debugView.js";
import { shownModule } from "./graph.js";
import { shortFunction } from "./useDebugger.js";
import { functionNodes } from "./FunctionView.jsx";

function Section({ title, children }) {
  return (
    <section className="properties-section">
      <div className="section-heading-row"><h3>{title}</h3></div>
      {children}
    </section>
  );
}

// A value from the debugger (`render` in `server/debugger/lldb/adapter.py`): its
// fields open below it; one with an address can show its bytes.
function Value({ value, onMemory }) {
  const head = (
    <span className={value.changed ? "debug-value-head changed" : "debug-value-head"}>
      <code className="debug-value-name">{value.name || "·"}</code>
      {value.value != null && <code>{value.value}</code>}
      {value.unread && <span className="debug-value-type">not read: reading this stop took too long</span>}
      {value.unreadable && <span className="debug-value-type">not readable: lldb cannot lay this type out</span>}
      <span className="debug-value-type">{value.type}</span>
      {value.address != null && value.size > 0 && (
        <button type="button" className="debug-link" onClick={(event) => { event.preventDefault(); onMemory(value); }}>bytes</button>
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

export function Values({ values, onMemory, empty }) {
  if (!values?.length) return <p className="empty-copy">{empty}</p>;
  return <ul className="debug-values top">{values.map((value, index) => <Value key={index} value={value} onMemory={onMemory} />)}</ul>;
}

// Bytes as a hex dump: address, sixteen bytes, and those that print as text;
// headed by the value they are, where it lives, and how to read them.
function Memory({ memory, value }) {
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
  return (
    <>
      <p className="debug-memory-head">
        <code>{value.name || "value"}</code>{value.value != null && <> = <code>{value.value}</code></>}
        {" "}is {value.size} byte{value.size === 1 ? "" : "s"} of <code>{value.type}</code> at{" "}
        <code>0x{memory.address.toString(16)}</code>. Bytes run left to right from that address; numbers are stored least significant byte first.
      </p>
      <pre className="debug-memory">{rows.join("\n") || "No bytes."}</pre>
    </>
  );
}

// A module's functions, each with its breakpoint: the debugger stops
// whenever one with a breakpoint is called, from anywhere. Public functions
// first, then the module's own.
export function FunctionBreakpoints({ module, debug, prefix = "", title = "Functions" }) {
  const [functions, setFunctions] = useState(null);
  useEffect(() => {
    let current = true;
    api("/api/debug/functions", {}, { module: module.id })
      .then((found) => current && setFunctions(found))
      .catch(() => current && setFunctions([]));
    return () => {
      current = false;
    };
  }, [module.id]);
  if (module.language !== "rust") return null;
  const shown = functions?.filter((function_) => function_.name.startsWith(prefix));
  return (
    <Section title={title}>
      {shown === undefined ? <p className="empty-copy">Loading…</p> : shown.length === 0 ? <p className="empty-copy">None in the workspace's code.</p> : (
        <ul className="debug-functions">
          {shown.map((function_) => {
            const key = `${module.id}#${function_.name}`;
            const set = debug.state.breakpoints.has(key);
            return (
              <li key={`${function_.name} ${function_.line}`} className={function_.public ? "" : "private"}>
                <button type="button" className={set ? "breakpoint-dot set" : "breakpoint-dot"} aria-pressed={set}
                  aria-label={`${set ? "Remove the breakpoint on" : "Break in"} ${function_.name}`}
                  title={set ? "Breaks whenever it is called" : "Break whenever it is called"}
                  onClick={() => debug.toggleBreakpoint(key)} />
                <a className="code-link" href={routes.code(module.id, { line: function_.line })}><code>{function_.name}</code></a>
                {!function_.public && <span className="debug-value-type">private</span>}
              </li>
            );
          })}
        </ul>
      )}
    </Section>
  );
}

function statusNote(status) {
  if (status === "building") return "Building. This fills in when the program first stops.";
  if (status === "running") return "Running. This fills in at the next stop.";
  if (status === "exited") return "The program has exited.";
  if (status === "failed") return "The run failed; the bar below has why.";
  return null;
}

export default function DebugSidebar({ module, workspace, debug }) {
  const { state } = debug;
  const { stop } = state;
  const [memoryOf, setMemoryOf] = useState(null);
  const breaks = state.breakpoints.has(module.id);
  const node = shownModule(workspace, module.id);
  const here = (id) => Boolean(id) && debugNode(workspace, id) === node;
  const onMemory = (value) => {
    setMemoryOf(value);
    debug.readMemory(value.address, Math.min(value.size, 512));
  };
  const stopped = state.status === "stopped" && stop;

  const heading = (
    <header className="properties-heading">
      <div className="eyebrow">Debugging</div>
      <h2>{module.id}</h2>
      {module.language === "rust" && (
        <div className="debug-actions">
          <button type="button" className={breaks ? "toggle active" : "toggle"} aria-pressed={breaks} onClick={() => debug.toggleBreakpoint(module.id)}
            title="Stop the debugger whenever control enters this module from another">
            {breaks ? "● Breaks on entry" : "Break on entry"}
          </button>
        </div>
      )}
    </header>
  );
  if (!stopped) {
    return <>{heading}<p className="empty-copy">{statusNote(state.status)}</p><FunctionBreakpoints module={module} debug={debug} /></>;
  }

  const frames = (stop.stack ?? []).map((frame, index) => ({ ...frame, index })).filter((frame) => here(frame.module));
  const isCurrent = here(stop.module);

  // Its values and GPU resources are in the instance view, by instance.
  return (
    <>
      {heading}
      <Section title="Call stack">
        {frames.length ? (
          <ol className="debug-frames">
            {frames.map((frame) => (
              <li key={frame.index} className={frame.index === 0 ? "current" : ""}>
                <span className="debug-frame-number">{frame.index + 1}</span>
                <code>{shortFunction(frame.function, frame.module)}</code>
                <span className="debug-value-type">{frame.file?.split("/").pop()}:{frame.line}</span>
              </li>
            ))}
          </ol>
        ) : <p className="empty-copy">Not on the call stack.</p>}
      </Section>
      {isCurrent && (
        <Section title={stop.crossing === "pause" || stop.crossing === "step" ? "Variables here" : "Given to it"}>
          <Values values={stop.values} onMemory={onMemory} empty={stop.crossing === "down" ? "No arguments." : "No variables."} />
        </Section>
      )}
      {memoryOf && state.memory && (
        <Section title="Bytes">
          <Memory memory={state.memory} value={memoryOf} />
        </Section>
      )}
      <FunctionBreakpoints module={module} debug={debug} />
    </>
  );
}

// The data-flow arrows (see `Flows` in `server/debugger/lldb/adapter.py`)
// through one arrow of the graph, in words: who read whose data, at a glance.
export function flowSummary(flows) {
  return flows.map((flow) => {
    const uses = flow.functions.reduce((count, used) => count + used.uses.length, 0);
    const names = flow.functions.map((used) => shortFunction(used.function, used.module)).join(", ");
    return flow.kind === "write"
      ? `${names} changed ${uses} value${uses === 1 ? "" : "s"} of ${flow.to}`
      : `${names} read ${uses} value${uses === 1 ? "" : "s"} of ${flow.from}`;
  }).join("\n");
}

// A link to a line of a module's code.
function LineLink({ module, line, children }) {
  return <a className="code-link" href={routes.code(module, { line: line - 1 })}>{children}</a>;
}

// What went along a data-flow arrow since the last stop: for each function
// that read the data (or changed it), what it used and where in its code;
// for a change, each field before and after.
export function DataFlowSidebar({ flows }) {
  return flows.map((flow) => (
    <div key={`${flow.kind} ${flow.from} ${flow.to}`}>
      <header className="properties-heading">
        <div className={`eyebrow flow-${flow.kind}`}>{flow.kind === "write" ? "Data changed" : "Data read"} since the last stop</div>
        <h2>{flow.from} → {flow.to}</h2>
      </header>
      <Section title={flow.kind === "write" ? `What ${flow.from} changed of ${flow.to}` : `What ${flow.to} read of ${flow.from}`}>
        <ul className="debug-flows">
          {flow.functions.map((used) => (
            <li key={used.function}>
              <span className="debug-flow-head">
                <LineLink module={used.module} line={used.line}><code>{shortFunction(used.function, used.module)}</code></LineLink>
                <span className="debug-value-type">{used.file.split("/").pop()}:{used.line} · called since the last stop</span>
              </span>
              <ul>
                {used.uses.map((use) => (
                  <li key={use.path}>
                    <span className="debug-flow-head">
                      <LineLink module={used.module} line={use.line}><code>{use.path}</code></LineLink>
                      <span className="debug-value-type">{shortType(use.type)} · line {use.line}</span>
                    </span>
                    {flow.kind === "write" && (
                      <>
                        {use.shared && <p className="empty-copy">Another function could change it too; one of them did.</p>}
                        <ul>
                          {(use.fields ?? []).map((field) => (
                            <li key={field.path}>
                              <code>{field.path}</code>
                              <pre className="debug-before">{field.before ?? "(none)"}</pre>
                              <pre className="debug-after">{field.after ?? "(none)"}</pre>
                            </li>
                          ))}
                        </ul>
                      </>
                    )}
                  </li>
                ))}
              </ul>
            </li>
          ))}
        </ul>
      </Section>
    </div>
  ));
}

// The breakpoint key of an instance (see `useDebugger`'s breakpoints).
export const instanceKey = (instance) => `@${instance.address.toString(16)}:${instance.type}`;

// What a node of the debugger view is (see FunctionView): a data structure
// the function was given (what its code uses of it, at which lines; all of
// it; what a step changed in it, before and after), what a step returned,
// or a GPU resource a step made or wrote; or, for the function itself,
// where it is and what it was given.
export function FunctionSidebar({ pick, debug }) {
  const { frame, stepped, stop } = debug.state;
  const [memoryOf, setMemoryOf] = useState(null);
  const onMemory = (value) => {
    setMemoryOf(value);
    debug.readMemory(value.address, Math.min(value.size, 512));
  };
  const node = useMemo(() => functionNodes(frame, stepped).find((candidate) => candidate.key === pick), [frame, stepped, pick]);
  const gpu = stepped?.gpu;
  // A GPU resource's images or bytes, read when picked.
  useEffect(() => {
    if (node?.kind !== "gpu" || !gpu) return;
    const resource = gpu.resources?.[node.id];
    if (resource?.kind === "texture") {
      const image = resource.standIn?.texture ?? node.id;
      debug.readTexture(image);
      debug.readTexture(image, true);
    } else debug.readBuffer(node.id);
  }, [node?.key, stepped]);
  if (!frame) return null;
  if (pick === "function") {
    const top = stop?.frames?.[0]?.index === frame.index;
    return (
      <>
        <header className="properties-heading">
          <div className="eyebrow">Function</div>
          <h2>{shortFunction(frame.function, frame.module)}</h2>
          <p className="debug-value-type">
            In {frame.module}, <LineLink module={frame.module} line={frame.line}>{frame.file?.split("/").pop()}:{frame.line}</LineLink>
          </p>
        </header>
        {top && (
          <Section title={stop.crossing === "pause" || stop.crossing === "step" ? "Variables here" : "Given to it"}>
            <Values values={stop.values} onMemory={onMemory} empty="No variables." />
          </Section>
        )}
        {memoryOf && debug.state.memory && <Section title="Bytes"><Memory memory={debug.state.memory} value={memoryOf} /></Section>}
      </>
    );
  }
  if (!node) return <p className="empty-copy">Not in this view any more.</p>;
  const sides = { input: "Lent to it", inout: "It can change it", output: "Its output" };
  return (
    <>
      <header className="properties-heading">
        <div className="eyebrow">{node.kind === "gpu" ? "GPU resource" : node.kind === "returned" ? "Returned" : sides[node.side]}</div>
        <h2>{node.label}</h2>
        {node.type && <p className="debug-value-type">{node.type}</p>}
        {node.kind === "structure" && <p className="debug-held">As <code>{node.path}</code> in {shortFunction(frame.function, frame.module)}</p>}
        {node.kind === "structure" && node.address != null && (
          <div className="debug-actions">
            <button type="button" className={debug.state.breakpoints.has(instanceKey(node)) ? "toggle active" : "toggle"}
              aria-pressed={debug.state.breakpoints.has(instanceKey(node))} onClick={() => debug.toggleBreakpoint(instanceKey(node))}
              title="Stop whenever one of its type's methods runs on it, this run">
              {debug.state.breakpoints.has(instanceKey(node)) ? "● Breaks when code runs on it" : "Break when code runs on it"}
            </button>
          </div>
        )}
      </header>
      {node.uses?.length > 0 && (
        <Section title="Used by its code">
          <ul className="debug-functions">
            {node.uses.map((use) => (
              <li key={`${use.path} ${use.line}`}>
                <LineLink module={frame.module} line={use.line}><code>{use.path}</code></LineLink>
                <span className="debug-value-type">{use.assigned ? "assigned" : "used"} · line {use.line}</span>
              </li>
            ))}
          </ul>
        </Section>
      )}
      {node.changes?.length > 0 && (
        <Section title="Changed by the step">
          <ul className="debug-flows">
            {node.changes.map((change) => (
              <li key={change.path}>
                <code>{change.path}</code>
                <pre className="debug-before">{change.before ?? "(none)"}</pre>
                <pre className="debug-after">{change.after ?? "(none)"}</pre>
              </li>
            ))}
          </ul>
        </Section>
      )}
      {node.kind === "gpu" && gpu && (
        <Section title={node.detail === "drawn when submitted" ? "Drawn when submitted" : "Before and after the step"}>
          {gpu.resources?.[node.id]?.kind === "texture"
            ? <ul className="gpu-textures"><GpuTexture id={node.id} gpu={gpu} textures={debug.state.textures} changed={node.detail !== "made"} /></ul>
            : <ul className="gpu-textures"><BufferChange id={node.id} gpu={gpu} bytes={debug.state.buffers[node.id]} /></ul>}
        </Section>
      )}
      {node.value && (
        <Section title={stepped && stepped.index === frame.index ? "Now" : "All of it"}>
          <Values values={[{ ...node.value, name: node.path ?? node.label }]} onMemory={onMemory} empty="" />
        </Section>
      )}
      {memoryOf && debug.state.memory && <Section title="Bytes"><Memory memory={debug.state.memory} value={memoryOf} /></Section>}
    </>
  );
}
