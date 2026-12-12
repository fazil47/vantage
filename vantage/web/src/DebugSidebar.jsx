// A module's sidebar while the debugger runs: only what debugging needs.
// Where control is in it, its table of values and GPU resources (new,
// modified, unchanged, deleted since the last stop), what control was given,
// and its breakpoint.
import { useEffect, useMemo, useState } from "react";

import { BufferChange, GpuTexture, resourceName, resourceSize } from "./GpuView.jsx";
import ModuleTable, { instanceRows, MAX_THUMBNAILS, shortType, THUMBNAIL } from "./ModuleTable.jsx";
import { api, routes } from "./api.js";
import { debugNode } from "./debugView.js";
import { shownModule } from "./graph.js";
import { shortFunction } from "./useDebugger.js";
import { instanceGraph, instanceName, memberStatus, methodOf, typeLabel } from "./instanceGraph.js";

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

// A table of values and GPU resources (see ModuleTable), in bands of what
// is new since the last stop, modified, and unchanged; a row picked shows
// in full below it: an instance with what changed in it, all of it, and its
// breakpoint; a texture's images or a buffer's changed bytes, before and
// after. Textures are read afresh at each stop, as thumbnails (changed ones
// first), and the picked one in full.
function ValuesTable({ rows, debug, onMemory, open = null }) {
  const { state } = debug;
  const { stop } = state;
  // The row picked, from the start the one `open` names.
  const [picked, setPicked] = useState(open ? { key: open } : null);
  const gpu = stop?.gpu;
  const resources = gpu?.resources ?? {};
  const kind = (id) => resources[id]?.kind;
  // A row picked at an earlier stop shows as it is at this one.
  const current = picked && rows.find((row) => row.key === picked.key);
  const reads = useMemo(() => {
    const order = { modified: 0, new: 1, unchanged: 2 };
    const thumbnails = rows
      .filter((row) => row.kind === "gpu" && row.type === "texture" && row.status !== "deleted" && !row.group && row.image)
      .sort((a, b) => order[a.status] - order[b.status]).slice(0, MAX_THUMBNAILS).map((row) => `thumbnail ${row.image}`);
    const full = [];
    if (current?.kind === "gpu" && kind(current.id) === "texture" && !current.pending) {
      // Its images, or those of what stands in for it.
      const image = resources[current.id]?.standIn?.texture ?? current.id;
      if (image !== current.id || !resources[current.id]?.unreadable) full.push(`texture ${image}`);
      if (current.status === "modified") full.push(`before ${image}`);
    }
    if (current?.kind === "gpu" && kind(current.id) === "buffer" && current.status === "modified") full.push(`buffer ${current.id}`);
    return [...thumbnails, ...full].join(",");
  }, [rows, current, resources]);
  useEffect(() => {
    if (!reads) return;
    for (const read of reads.split(",")) {
      const [what, id] = read.split(" ");
      if (what === "buffer") debug.readBuffer(id);
      else if (what === "thumbnail") debug.readTexture(id, false, THUMBNAIL);
      else debug.readTexture(id, what === "before");
    }
  }, [reads, stop, debug.readBuffer, debug.readTexture]);
  // An instance picked is read in full.
  useEffect(() => {
    if (current?.kind === "value" && current.address != null && !state.values[current.key]) debug.readValue(current);
  }, [current?.key, stop]);
  const full = current && state.values[current.key];
  const set = current?.kind === "value" && current.address != null && state.breakpoints.has(instanceKey(current));

  return (
    <>
      <ModuleTable rows={rows} selected={current} onSelect={(row) => setPicked(current?.key === row.key ? null : row)} thumbnails={state.textures} />
      {current && (
        <div className="debug-picked">
          <div className="debug-change-head">
            <code className="debug-value-name">{current.name}</code>
            <span className="debug-value-type">{[current.type, current.kind === "gpu" && resourceSize(resources[current.id]), current.status].filter(Boolean).join(" · ")}</span>
          </div>
          {current.kind === "value" && current.address != null && (
            <div className="debug-actions">
              <button type="button" className={set ? "toggle active" : "toggle"} aria-pressed={set} onClick={() => debug.toggleBreakpoint(instanceKey(current))}
                title="Stop whenever one of its type's methods runs on it, this run">
                {set ? "● Breaks when code runs on it" : "Break when code runs on it"}
              </button>
            </div>
          )}
          {current.pending ? (
            <p className="empty-copy">Drawn into by commands the program hasn't submitted to the GPU yet, so there is nothing to show; it shows as modified, before and after, at the stop where they are submitted.</p>
          ) : current.kind === "gpu" && kind(current.id) === "texture" ? (
            <ul className="gpu-textures"><GpuTexture id={current.id} gpu={gpu} textures={state.textures} changed={current.status === "modified"} /></ul>
          ) : current.kind === "gpu" && kind(current.id) === "buffer" && current.status === "modified" ? (
            <ul className="gpu-textures"><BufferChange id={current.id} gpu={gpu} bytes={state.buffers[current.id]} /></ul>
          ) : (
            <>
              {/* What changed in it, by where. */}
              {current.changes?.length > 0 && (
                <ul className="debug-flows">
                  {current.changes.map((change) => (
                    <li key={change.path}>
                      <code>{change.path}</code>
                      <pre className="debug-before">{change.before ?? "(none)"}</pre>
                      <pre className="debug-after">{change.after ?? "(none)"}</pre>
                    </li>
                  ))}
                </ul>
              )}
              {full?.error && <p className="empty-copy">{full.error}</p>}
              {full?.value && <Values values={[full.value]} onMemory={onMemory} empty="" />}
              {!full && current.value && <pre className="debug-picked-value">{current.value}</pre>}
            </>
          )}
        </div>
      )}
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

// What a node of the instance graph is (a group's instances, or a function
// that runs on no instance), or what went along one of its arrows.
export function InstanceSidebar({ pick, stop, debug, workspace, onPick }) {
  const { groups, elements } = useMemo(() => instanceGraph(stop), [stop]);
  const [memoryOf, setMemoryOf] = useState(null);
  const onMemory = (value) => {
    setMemoryOf(value);
    debug.readMemory(value.address, Math.min(value.size, 512));
  };
  if (pick?.startsWith("flow-")) {
    const arrow = elements.find((element) => element.data.id === pick);
    return arrow ? <DataFlowSidebar flows={arrow.data.flows} /> : <p className="empty-copy">Nothing went that way since the last stop.</p>;
  }
  const group = groups.get(pick?.slice("group:".length));
  if (!group) return <p className="empty-copy">None of these at this stop.</p>;
  return (
    <>
      <GroupSidebar key={group.key} group={group} groups={groups} stop={stop} debug={debug} onMemory={onMemory} workspace={workspace} onPick={onPick} />
      {memoryOf && debug.state.memory && <Section title="Bytes"><Memory memory={debug.state.memory} value={memoryOf} /></Section>}
    </>
  );
}

// Frames of the call stack, numbered from where control is (1), each with
// its place in the code; the one control is in with its variables.
function Frames({ frames, stop, onMemory }) {
  return (
    <Section title="On the call stack">
      <ol className="debug-frames">
        {frames.map((frame) => (
          <li key={frame.key} className={frame.index === 0 ? "current" : ""}>
            <span className="debug-frame-number">{(stop.frames ?? []).indexOf(frame) + 1}</span>
            <LineLink module={frame.module} line={frame.line}><code>{shortFunction(frame.function, frame.module)}</code></LineLink>
            <span className="debug-value-type">{frame.file?.split("/").pop()}:{frame.line}</span>
          </li>
        ))}
      </ol>
      {frames.some((frame) => frame.index === (stop.frames ?? [])[0]?.index) && (
        <>
          <h4 className="debug-subheading">{stop.crossing === "pause" || stop.crossing === "step" ? "Variables here" : "Given to it"}</h4>
          <Values values={stop.values} onMemory={onMemory} empty="No variables." />
        </>
      )}
    </Section>
  );
}

// A group's instances, with the GPU resources they hold read afresh at
// each stop: textures as they are (and were, if written), buffers' bytes
// before and after, if written.
// Whether another group has `group`'s type, so its name alone is ambiguous.
const sameType = (groups, group) => [...groups.values()].some((other) => other !== group && other.type === group.type);

// Where an instance was found, as a row of the table names it.
function readableName(instance) {
  const { name, function: owner } = instanceName(instance);
  return owner ? `${name} (in ${owner})` : name;
}

// A group of the instance graph, or a frame holding one (a function's
// local), as a link to its node, or as words.
function Holder({ holder, groups, stop, onPick }) {
  const group = groups.get(holder);
  if (group) {
    return (
      <button type="button" className="debug-link" onClick={() => onPick?.(`group:${holder}`)}>
        {typeLabel(group.type)}
        {/* One of several of its type: which, by where it was found. */}
        {group.members.length > 1 ? ` ×${group.members.length}` : sameType(groups, group) ? ` · ${readableName(group.members[0])}` : ""}
      </button>
    );
  }
  const frame = (stop.frames ?? []).find((candidate) => candidate.key === holder);
  return <span className="debug-value-type">{frame ? `a local of ${shortFunction(frame.function, frame.module)}` : "the program's code"}</span>;
}

function GroupSidebar({ group, groups, stop, debug, onMemory, workspace, onPick }) {
  // The frames running on its instances: their methods on the stack.
  const running = (stop.frames ?? []).filter((frame) => frame.receiver != null
    && group.members.some((member) => member.address === frame.receiver && methodOf(frame.function, member.type)));
  const module = workspace?.modules.find((candidate) => candidate.id === group.module);
  const order = { modified: 0, new: 1, unchanged: 2 };
  const members = [...group.members].sort((a, b) => (order[memberStatus(stop, a)] ?? 3) - (order[memberStatus(stop, b)] ?? 3));
  return (
    <>
      <header className="properties-heading">
        <div className="eyebrow">{group.members.length === 1 ? "Instance" : `${group.members.length} instances`}</div>
        <h2>{typeLabel(group.type)}</h2>
        <p className="debug-value-type">{group.type}</p>
        <p className="debug-held">
          {group.holders.length ? <>Held by {group.holders.map((holder, index) => (
            <span key={holder}>{index > 0 && ", "}<Holder holder={holder} groups={groups} stop={stop} onPick={onPick} /></span>
          ))}</> : "Held by nothing the debugger saw"}
        </p>
      </header>
      {running.length > 0 && <Frames frames={running} stop={stop} onMemory={onMemory} />}
      {(stop.usedBy?.[group.type] ?? []).length > 0 && (
        <Section title="Used by">
          {/* The systems that say they read or write it (a bevy plugin's
              reading of their declared access), whether they ran or not. */}
          <ul className="debug-functions">
            {stop.usedBy[group.type].map((use) => {
              const at = use.system.lastIndexOf("::");
              const module = at < 0 ? use.system : use.system.slice(0, at);
              return (
                <li key={`${use.system} ${use.writes}`}>
                  <a className="code-link" href={routes.code(module)}><code>{use.system.slice(at + 2)}</code></a>
                  <span className="debug-value-type">{use.writes ? "writes" : "reads"} · in {module}</span>
                </li>
              );
            })}
          </ul>
        </Section>
      )}
      <Section title="Values and resources">
        <ValuesTable rows={instanceRows(stop, members)} debug={debug} onMemory={onMemory} open={members.length === 1 ? members[0].key : null} />
      </Section>
      {group.holds.length > 0 && (
        <Section title="Holds">
          <ul className="debug-holds">
            {group.holds.map((held) => <li key={held}><Holder holder={held} groups={groups} stop={stop} onPick={onPick} /></li>)}
          </ul>
        </Section>
      )}
      {module && <FunctionBreakpoints module={module} debug={debug} prefix={`${typeLabel(group.type)}::`} title="Methods" />}
    </>
  );
}
