// A module's sidebar while the debugger runs: only what debugging needs.
// Where control is in it, what it was given or left behind, the values and
// GPU resources it owns that changed, and its breakpoint.
import { useEffect, useState } from "react";

import { BufferChange, BufferRows, formatBytes, GpuTexture, passList, passSummary } from "./GpuView.jsx";
import { changesByNode, debugNode } from "./debugView.js";
import { shownModule } from "./graph.js";
import { shortFunction } from "./useDebugger.js";

// How many of a module's textures are read back at each stop.
const MAX_IMAGES = 8;

function Section({ title, children }) {
  return (
    <section className="properties-section">
      <div className="section-heading-row"><h3>{title}</h3></div>
      {children}
    </section>
  );
}

// A value from the debugger (`render` in `server/debugger/adapter.py`): its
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

function Values({ values, onMemory, empty }) {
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

// Textures and buffers of one kind of change: textures with their images
// (before and after, when `changed`), buffers with their bytes when changed.
function StepChanges({ title, ids, gpu, state, changed = false }) {
  if (!ids.length) return null;
  const textures = ids.filter((id) => gpu.resources[id]?.kind === "texture");
  const buffers = ids.filter((id) => gpu.resources[id]?.kind !== "texture");
  return (
    <>
      <h5 className="gpu-change-kind">{title}</h5>
      <ul className="gpu-textures">
        {textures.map((id) => <GpuTexture key={id} id={id} gpu={gpu} textures={state.textures} changed={changed} />)}
        {changed && buffers.map((id) => <BufferChange key={id} id={id} gpu={gpu} bytes={state.buffers[id]} />)}
      </ul>
      {!changed && buffers.length > 0 && <BufferRows ids={buffers} gpu={gpu} />}
    </>
  );
}

// The module's resources the step left alone: textures with their images,
// buffers in a table; those a plugin grouped (wgpu's own, say) folded into
// a line per group.
function Resources({ ids, gpu, state }) {
  const textures = ids.filter((id) => gpu.resources[id].kind === "texture" && !gpu.resources[id].group);
  const buffers = ids.filter((id) => gpu.resources[id].kind === "buffer" && !gpu.resources[id].group);
  const groups = new Map();
  for (const id of ids) {
    const group = gpu.resources[id].group;
    if (group) groups.set(group, [...(groups.get(group) ?? []), id]);
  }
  return (
    <>
      <h4 className="debug-subhead">Its resources</h4>
      {textures.length > 0 && (
        <ul className="gpu-textures">
          {textures.map((id) => <GpuTexture key={id} id={id} gpu={gpu} textures={state.textures} />)}
        </ul>
      )}
      {buffers.length > 0 && <BufferRows ids={buffers} gpu={gpu} />}
      {[...groups].map(([group, members]) => (
        <details key={group} className="gpu-internal">
          <summary>{group}: {members.length}, {formatBytes(members.reduce((sum, id) => sum + (gpu.resources[id].length ?? 0), 0))}</summary>
          <BufferRows ids={members} gpu={gpu} />
        </details>
      ))}
    </>
  );
}

// A changed value: each field that changed, before and after, and the whole
// value as it is now.
function Change({ change, onMemory }) {
  return (
    <div className="debug-change">
      <div className="debug-change-head"><code className="debug-value-name">{change.name}</code><span className="debug-value-type">{change.after?.type}</span></div>
      <ul className="debug-fields">
        {(change.fields ?? []).map((field, index) => (
          <li key={index}>
            <code>{field.path}</code>
            <span className="debug-before">{field.before ?? "new"}</span>
            <span aria-hidden="true">→</span>
            <span className="debug-after">{field.after ?? "?"}</span>
          </li>
        ))}
      </ul>
      {change.after && <Values values={[{ ...change.after, name: "now" }]} onMemory={onMemory} />}
    </div>
  );
}

function statusNote(status) {
  if (status === "building") return "Building. This fills in when the program first stops.";
  if (status === "running") return "Running. This fills in at the next stop.";
  if (status === "exited") return "The program has exited.";
  if (status === "failed") return "The run failed; the bar below has why.";
  return null;
}

export default function DebugSidebar({ module, workspace, debug, selectedRow }) {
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
  // What this step did to the module's GPU resources, and what it has.
  const gpu = state.status === "stopped" ? stop?.gpu : null;
  const owned = stop ? changesByNode(workspace, stop, state.owners).get(node) : null;
  const resources = gpu?.resources ?? {};
  const kind = (id) => resources[id]?.kind;
  const created = owned?.created ?? [];
  const modified = owned?.modified ?? [];
  const possibly = owned?.possibly ?? [];
  const destroyed = owned?.destroyed ?? [];
  const inStep = new Set([...created, ...modified, ...possibly]);
  const kept = Object.entries(state.owners).filter(([id, owner]) => here(owner) && resources[id] && !inStep.has(id)).map(([id]) => id);
  // Images and bytes are read afresh at each stop, a few at a time, for
  // what is shown: the step's changes first.
  // The row picked in the module's table, shown in full first.
  const picked = selectedRow && (selectedRow.kind === "gpu" ? resources[selectedRow.id] || selectedRow.status === "deleted" : here(selectedRow.module)) ? selectedRow : null;
  const textures = [...(picked?.kind === "gpu" ? [picked.id] : []), ...modified, ...created, ...kept].filter((id) => kind(id) === "texture" && !resources[id].framebufferOnly).slice(0, MAX_IMAGES);
  const buffers = [...new Set([...(picked?.kind === "gpu" && kind(picked.id) === "buffer" ? [picked.id] : []), ...modified])]
    .filter((id) => kind(id) === "buffer").slice(0, MAX_IMAGES);
  const reads = [
    ...textures.map((id) => `texture ${id}`),
    ...textures.filter((id) => modified.includes(id)).map((id) => `before ${id}`),
    ...buffers.map((id) => `buffer ${id}`),
  ].join(",");
  useEffect(() => {
    if (!reads) return;
    for (const read of reads.split(",")) {
      const [what, id] = read.split(" ");
      if (what === "buffer") debug.readBuffer(id);
      else debug.readTexture(id, what === "before");
    }
  }, [reads, stop, debug.readBuffer, debug.readTexture]);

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
  if (state.status !== "stopped" || !stop) {
    return <>{heading}<p className="empty-copy">{statusNote(state.status)}</p></>;
  }

  const frames = (stop.stack ?? []).map((frame, index) => ({ ...frame, index })).filter((frame) => here(frame.module));
  const isCurrent = here(stop.module);
  const left = stop.crossing === "up" && here(stop.from);
  // Going up, the module left made every change: they all show there, and
  // where the values' types are defined.
  const changes = left ? stop.changed ?? [] : owned?.values ?? [];
  const callsHere = here(stop.from) && passList(stop.gpu).length > 0;

  return (
    <>
      {heading}
      {picked && (
        <Section title={`Selected · ${picked.status}`}>
          {picked.kind === "gpu" && kind(picked.id) === "texture" ? (
            <ul className="gpu-textures"><GpuTexture id={picked.id} gpu={gpu} textures={state.textures} changed={picked.status === "modified"} /></ul>
          ) : picked.kind === "gpu" && kind(picked.id) === "buffer" ? (
            <ul className="gpu-textures"><BufferChange id={picked.id} gpu={gpu} bytes={state.buffers[picked.id]} /></ul>
          ) : (
            <div className="debug-picked">
              <code className="debug-value-name">{picked.name}</code>
              <span className="debug-value-type">{picked.type}</span>
              {picked.status === "modified" && picked.before != null && <pre className="debug-picked-value debug-before">{picked.before}</pre>}
              <pre className={picked.status === "modified" ? "debug-picked-value debug-after" : "debug-picked-value"}>{picked.value}</pre>
            </div>
          )}
        </Section>
      )}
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
        ) : <p className="empty-copy">{here(stop.from) ? "Control just left it." : "Not on the call stack."}</p>}
      </Section>
      {isCurrent && (
        <Section title={stop.crossing === "up" ? "Variables here" : "Given to it"}>
          <Values values={stop.values} onMemory={onMemory} empty={stop.crossing === "up" ? "No variables." : "No arguments."} />
        </Section>
      )}
      {left && (
        <Section title={`Returned${stop.returning ? ` from ${shortFunction(stop.returning, stop.from)}` : ""}`}>
          <Values values={stop.returned ? [stop.returned] : []} onMemory={onMemory} empty="Nothing, or nothing lldb can read." />
        </Section>
      )}
      {(changes.length > 0 || left) && (
        <Section title={left ? "What it changed" : "Its values that changed"}>
          {changes.length
            ? changes.map((change, index) => <Change key={index} change={change} onMemory={onMemory} />)
            : <p className="empty-copy">Nothing the debugger can see: what its arguments point to.</p>}
        </Section>
      )}
      {gpu && (inStep.size > 0 || destroyed.length > 0 || kept.length > 0 || callsHere) && (
        <Section title="GPU">
          {(inStep.size > 0 || destroyed.length > 0) && (
            <>
              <h4 className="debug-subhead">This step</h4>
              <StepChanges title="Modified" ids={modified} gpu={gpu} state={state} changed />
              <StepChanges title="Created" ids={created} gpu={gpu} state={state} />
              {possibly.length > 0 && (
                <>
                  <h5 className="gpu-change-kind">Possibly written, by a compute pass</h5>
                  <BufferRows ids={possibly} gpu={gpu} />
                </>
              )}
              {destroyed.length > 0 && (
                <>
                  <h5 className="gpu-change-kind">Destroyed</h5>
                  <BufferRows ids={destroyed.map((resource) => resource.id)} resources={Object.fromEntries(destroyed.map((resource) => [resource.id, resource]))} />
                </>
              )}
            </>
          )}
          {callsHere && (
            <details className="gpu-passes">
              <summary className="debug-subhead">Passes: {passSummary(gpu) || "none"}</summary>
              <ol>{passList(gpu).map((line, index) => <li key={index}>{line}</li>)}</ol>
            </details>
          )}
          {kept.length > 0 && <Resources ids={kept} gpu={gpu} state={state} />}
        </Section>
      )}
      {memoryOf && state.memory && (
        <Section title="Bytes">
          <Memory memory={state.memory} value={memoryOf} />
        </Section>
      )}
    </>
  );
}
