// The function view's sidebar (see FunctionView): the function shown, or
// what of it is picked, with its values, bytes, and GPU resources.
import { useEffect, useMemo, useState } from "react";

import { BufferChange, GpuTexture } from "./GpuView.jsx";
import { routes } from "./api.js";
import { shortFunction } from "./useDebugger.js";
import { functionNodes } from "./FunctionView.jsx";
import { accessText, functionName, typeLabel } from "./debugNames.js";
import { BevyTag } from "./BevyIcon.jsx";
import VertexView from "./VertexView.jsx";
import { conditionText, kindOf, opsFor, pathsIn, takesValue } from "./conditions.js";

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

// Where something of the function view comes from in the workspace: for a
// data structure, the module defining its type and the definition; for a
// GPU resource, the module and line whose code made it. Null for what the
// workspace's code did not define or make (a library's type, say).
export function originOf(node, workspace, gpu) {
  if (node.kind === "gpu") {
    const made = gpu?.resources?.[node.id]?.made;
    return made?.module ? { verb: "Made in", module: made.module, line: made.line } : null;
  }
  const path = (node.type ?? "").split("<")[0].replace(/[*&\s]+$/, "").replace(/^[*&\s]+/, "");
  const at = path.lastIndexOf("::");
  if (at < 0) return null;
  const module = workspace?.modules.find((candidate) => candidate.id === path.slice(0, at));
  if (!module) return null;
  const name = path.slice(at + 2);
  const item = module.items?.find((candidate) => candidate.name === name);
  return { verb: "Defined in", module: module.id, line: item?.line };
}

function Origin({ origin }) {
  return (
    <p className="debug-origin">
      {origin.verb} <a href={routes.graph({ view: "modules", focus: origin.module })}>{origin.module}</a>
      {" · "}<a href={routes.code(origin.module, origin.line ? { line: origin.line - 1 } : {})}>{origin.line ? `code, line ${origin.line}` : "code"}</a>
    </p>
  );
}

// The conditions on function `functionKey`'s breakpoint that are on input
// `node`, and a form to add one: a place in the input picked from its
// tree (its value's, stopped in the function; else the input alone), how
// to compare it, and with what.
function BreakWhen({ node, functionKey, debug }) {
  const all = debug.state.conditions[functionKey] ?? [];
  const paths = node.values?.length
    ? node.values.flatMap((value) => pathsIn(value, value.name))
    : [{ path: [node.label], type: node.detail, kind: kindOf(node.detail) }];
  const roots = new Set(paths.map((place) => place.path[0]));
  const mine = all.filter((condition) => roots.has(condition.path[0]));
  const [at, setAt] = useState(0);
  const [op, setOp] = useState("");
  const [value, setValue] = useState("");
  const place = paths[Math.min(at, paths.length - 1)];
  const ops = opsFor(place?.kind);
  const shownOp = ops.some(([candidate]) => candidate === op) ? op : ops[0][0];
  const add = (event) => {
    event.preventDefault();
    debug.setConditions(functionKey, [...all, { path: place.path, op: shownOp, value: takesValue(shownOp) ? value : "" }]);
    setValue("");
  };
  return (
    <Section title="Break when">
      {mine.length > 0 && (
        <ul className="condition-list">
          {mine.map((condition) => (
            <li key={conditionText(condition)}>
              <code>{conditionText(condition)}</code>
              <button type="button" className="debug-link" aria-label={`Remove ${conditionText(condition)}`}
                onClick={() => debug.setConditions(functionKey, all.filter((other) => other !== condition))}>remove</button>
            </li>
          ))}
        </ul>
      )}
      <form className="condition-form" onSubmit={add}>
        <select aria-label="Where" value={Math.min(at, paths.length - 1)} onChange={(event) => setAt(Number(event.target.value))}>
          {paths.map((candidate, index) => <option key={candidate.path.join(".")} value={index}>{candidate.path.join(".")}</option>)}
        </select>
        <select aria-label="How" value={shownOp} onChange={(event) => setOp(event.target.value)}>
          {ops.map(([candidate, words]) => <option key={candidate} value={candidate}>{words}</option>)}
        </select>
        {takesValue(shownOp) && <input aria-label="Value" required value={value} onChange={(event) => setValue(event.target.value)} />}
        <button type="submit">Add</button>
      </form>
      {!debug.state.breakpoints.has(functionKey) && <p className="empty-copy">Its breakpoint is off: adding a condition sets it.</p>}
      {mine.length > 1 && <p className="empty-copy">It stops only when all of them hold.</p>}
      {!node.values?.length && <p className="empty-copy">Stopped in it, its fields can be picked too.</p>}
    </Section>
  );
}

// A link to a line of a module's code.
function LineLink({ module, line, children }) {
  return <a className="code-link" href={routes.code(module, { line: line - 1 })}>{children}</a>;
}

// What a node of the function view is (see FunctionView): an input (what
// its code uses of it, at which lines; its value; what a step changed in
// what it leads to, before and after), the output (what a step returned),
// or a side effect, a GPU resource a step made, wrote or destroyed; or, for
// the function itself, where it is and, stopped in it, what it was given.
export function FunctionSidebar({ pick, debug, workspace, frame, subject, signature }) {
  const functionKey = subject ? `${subject.module}#${subject.name}` : null;
  const { stepped, stop } = debug.state;
  const [memoryOf, setMemoryOf] = useState(null);
  const onMemory = (value) => {
    setMemoryOf(value);
    debug.readMemory(value.address, Math.min(value.size, 512));
  };
  const node = useMemo(() => functionNodes(frame, stepped, signature).find((candidate) => candidate.key === pick), [frame, stepped, signature, pick]);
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
  if (!frame && !subject) return null;
  if (!frame && pick === "function") {
    // A function picked in the modules, from its signature.
    return (
      <header className="properties-heading">
        <div className="eyebrow">Function</div>
        <h2>{subject.name}</h2>
        <p className="debug-value-type">
          In {subject.module}{signature && <>, <LineLink module={subject.module} line={signature.line + 1}>line {signature.line + 1}</LineLink></>}
        </p>
        <div className="debug-actions">
          <a className="button-link" href={routes.code(subject.module, signature ? { line: signature.line } : {})}>Open in code</a>
        </div>
      </header>
    );
  }
  if (pick === "function" && frame.schedule) {
    // A bevy schedule (its `Schedule::run`), as its plugin tells it.
    const label = frame.schedule.label;
    const origin = originOf({ kind: "structure", type: label }, workspace, null);
    return (
      <>
        <header className="properties-heading">
          <div className="eyebrow">Schedule</div>
          <h2>{typeLabel(label)} <BevyTag>schedule</BevyTag></h2>
          <p className="debug-value-type">{label}</p>
          {origin && <Origin origin={{ ...origin, verb: "Defined in" }} />}
        </header>
        <Section title="Its systems, in order">
          {frame.schedule.systems?.length ? (
            <ol className="schedule-systems">
              {frame.schedule.systems.map((system) => (
                <li key={system.function}><code>{functionName(system.function)}</code>{accessText(system) && <span>{accessText(system)}</span>}</li>
              ))}
            </ol>
          ) : <p className="empty-copy">Not built yet: it builds on its first run.</p>}
        </Section>
      </>
    );
  }
  if (pick === "function") {
    // Not one stepped to its return, whose place on the stack the caller now has.
    const returnedShown = Boolean(debug.state.returned) && stepped === debug.state.returned.stepped;
    const top = !returnedShown && stop?.frames?.[0]?.index === frame.index;
    return (
      <>
        <header className="properties-heading">
          <div className="eyebrow">Function</div>
          <h2>{shortFunction(frame.function, frame.module)}</h2>
          <p className="debug-value-type">
            In {frame.module}, <LineLink module={frame.module} line={frame.line}>{frame.file?.split("/").pop()}:{frame.line}</LineLink>
          </p>
          <div className="debug-actions">
            <a className="button-link" href={routes.code(frame.module, { line: frame.line - 1 })} title="This line in the editor, to step from">Open in code</a>
          </div>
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
  // What was picked is not in this function's view (another function is
  // shown, or the step left it out): the function, then.
  if (!node) return <FunctionSidebar pick="function" debug={debug} workspace={workspace} frame={frame} subject={subject} signature={signature} />;
  const sides = { input: "Input", output: "Output", effect: "Side effect" };
  const module = frame?.module ?? subject?.module;
  return (
    <>
      <header className="properties-heading">
        <div className="eyebrow">{node.kind === "gpu" ? `Side effect · GPU resource ${{ created: "made", removed: "destroyed" }[node.status] ?? "changed"}`
          : node.kind === "world" ? `Side effect · ${node.detail}` : sides[node.side]}</div>
        <h2>{node.label}</h2>
        {node.kind === "input" && <p className="debug-value-type">{node.detail}</p>}
        {node.type && node.type !== node.detail && node.type !== node.label && <p className="debug-value-type">{node.type}</p>}
        {originOf(node, workspace, gpu) && <Origin origin={originOf(node, workspace, gpu)} />}
      </header>
      {node.kind === "input" && functionKey && <BreakWhen node={node} functionKey={functionKey} debug={debug} />}
      {node.uses?.length > 0 && (
        <Section title="Used by its code">
          <ul className="debug-functions">
            {node.uses.map((use) => (
              <li key={`${use.path} ${use.line}`}>
                <LineLink module={module} line={use.line}><code>{use.path}</code></LineLink>
                <span className="debug-value-type">{use.assigned ? "assigned" : "used"} · line {use.line}</span>
              </li>
            ))}
          </ul>
        </Section>
      )}
      {node.writes?.length > 0 && (
        <Section title="Written by the step">
          <p className="empty-copy">
            bevy recorded a write to {node.writes.map((type, index) => <span key={type}>{index > 0 && ", "}<code>{typeLabel(type)}</code></span>)} through
            it (its change detection: a mutable borrow){node.changes?.length ? "." : ", though its value reads the same."}
          </p>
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
      {node.kind === "gpu" && gpu && node.detail === "drawn when submitted" && (
        <Section title="Not drawn yet">
          <p className="empty-copy">
            This step recorded the passes that draw into it; the GPU runs them when they are submitted
            (<code>queue.submit</code>). It holds what it held before until then: step on past the submit to see what they drew.
          </p>
        </Section>
      )}
      {node.kind === "gpu" && gpu && node.detail !== "drawn when submitted" && node.status !== "removed" && (
        <Section title={node.detail === "written when submitted" ? "Now, and once submitted" : "Before and after the step"}>
          {gpu.resources?.[node.id]?.kind === "texture"
            ? <ul className="gpu-textures"><GpuTexture id={node.id} gpu={gpu} textures={debug.state.textures} changed={node.detail !== "made"} /></ul>
            : <ul className="gpu-textures"><BufferChange id={node.id} gpu={gpu} bytes={debug.state.buffers[node.id]} /></ul>}
        </Section>
      )}
      {node.kind === "gpu" && debug.state.buffers[node.id]?.draws?.length > 0 && (
        <Section title="Drawn from it">
          <VertexView id={node.id} buffers={debug.state.buffers} readBuffer={debug.readBuffer} />
        </Section>
      )}
      {node.kind === "input" && frame && (
        <Section title={stepped && stepped.index === frame.index ? "When the step began" : "Now"}>
          <Values values={node.values} onMemory={onMemory} empty="Not read: lldb does not see this parameter here." />
        </Section>
      )}
      {node.kind === "output" && node.changed && (
        <Section title="What it returned">
          {node.value
            ? <Values values={[{ ...node.value, name: "returned" }]} onMemory={onMemory} empty="" />
            : <p className="empty-copy">Not read: lldb could not read what it returned.</p>}
        </Section>
      )}
      {memoryOf && debug.state.memory && <Section title="Bytes"><Memory memory={debug.state.memory} value={memoryOf} /></Section>}
    </>
  );
}
