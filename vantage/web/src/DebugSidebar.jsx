// A module's sidebar while the debugger runs: only what debugging needs.
// Where control is in it, its table of values and GPU resources (new,
// modified, unchanged, deleted since the last stop), what control was given,
// and its breakpoint.
import { useEffect, useMemo, useState } from "react";

import { BufferChange, GpuTexture, resourceName, resourceSize } from "./GpuView.jsx";
import ModuleTable, { MAX_THUMBNAILS, shortType, tablesByNode, THUMBNAIL } from "./ModuleTable.jsx";
import { api, routes } from "./api.js";
import { debugNode } from "./debugView.js";
import { shownModule } from "./graph.js";
import { shortFunction } from "./useDebugger.js";
import { instanceGraph, memberStatus, methodOf, typeLabel } from "./instanceGraph.js";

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
  // The row of the table shown in full below it.
  const [picked, setPicked] = useState(null);
  const breaks = state.breakpoints.has(module.id);
  const node = shownModule(workspace, module.id);
  const here = (id) => Boolean(id) && debugNode(workspace, id) === node;
  const onMemory = (value) => {
    setMemoryOf(value);
    debug.readMemory(value.address, Math.min(value.size, 512));
  };
  const stopped = state.status === "stopped" && stop;
  const gpu = stopped ? stop.gpu : null;
  const resources = gpu?.resources ?? {};
  const kind = (id) => resources[id]?.kind;
  const rows = useMemo(() => (stopped ? tablesByNode(workspace, stop, state.owners).get(node) ?? [] : []), [stopped, workspace, stop, state.owners, node]);
  // A row picked at an earlier stop shows as it is at this one.
  const current = picked && rows.find((row) => row.key === picked.key);

  // Read afresh at each stop: the table's textures as thumbnails (changed
  // ones first), and the picked row's texture or buffer in full, before and
  // after.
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
      <Section title="Values and resources">
        <ModuleTable rows={rows} selected={current} onSelect={(row) => setPicked(current?.key === row.key ? null : row)} thumbnails={state.textures} />
        {current && (
          <div className="debug-picked">
            <div className="debug-change-head">
              <code className="debug-value-name">{current.name}</code>
              <span className="debug-value-type">{[current.type, current.kind === "gpu" && resourceSize(resources[current.id]), current.status].filter(Boolean).join(" · ")}</span>
            </div>
            {current.pending ? (
              <p className="empty-copy">Drawn into by commands the program hasn't submitted to the GPU yet, so there is nothing to show; it shows as modified, before and after, at the stop where they are submitted.</p>
            ) : current.kind === "gpu" && kind(current.id) === "texture" ? (
              <>
                <ul className="gpu-textures"><GpuTexture id={current.id} gpu={gpu} textures={state.textures} changed={current.status === "modified"} /></ul>
              </>
            ) : current.kind === "gpu" && kind(current.id) === "buffer" && current.status === "modified" ? (
              <ul className="gpu-textures"><BufferChange id={current.id} gpu={gpu} bytes={state.buffers[current.id]} /></ul>
            ) : (
              <>
                {current.status === "modified" && current.before != null && current.before !== current.value && <pre className="debug-picked-value debug-before">{current.before}</pre>}
                <pre className={current.status === "modified" && current.before !== current.value ? "debug-picked-value debug-after" : "debug-picked-value"}>{current.value}</pre>
                {/* What changed of the values stored in it, by where. */}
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
              </>
            )}
          </div>
        )}
      </Section>
      {isCurrent && (
        <Section title={stop.crossing === "pause" ? "Variables here" : "Given to it"}>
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

// The most instances of a group listed.
const MAX_MEMBERS = 200;

// The breakpoint key of an instance (see `useDebugger`'s breakpoints).
export const instanceKey = (instance) => `@${instance.address.toString(16)}:${instance.type}`;

// One instance of a group: where it was found, what changed in it since
// the last stop, its fields, and its breakpoint, which stops whenever one
// of its type's methods runs on it.
function Member({ instance, debug, onMemory }) {
  const { stop } = debug.state;
  const set = instance.address != null && debug.state.breakpoints.has(instanceKey(instance));
  const parts = Object.entries(instance.parts ?? {});
  const status = memberStatus(stop, instance);
  const step = stop?.gpu?.step ?? {};
  const resources = stop?.gpu?.resources ?? {};
  return (
    <li className={`debug-member ${status}`}>
      <details open={status === "modified"} onToggle={(event) => {
        if (event.currentTarget.open && instance.address != null && !debug.state.values[instance.key]) debug.readValue(instance);
      }}>
        <summary>
          {instance.address != null && (
            <button type="button" className={set ? "breakpoint-dot set" : "breakpoint-dot"} aria-pressed={set}
              aria-label={set ? "Remove this instance's breakpoint" : "Break when code runs on this instance"}
              title={set ? "Breaks when a method runs on it" : "Break when a method runs on it"}
              onClick={(event) => { event.preventDefault(); debug.toggleBreakpoint(instanceKey(instance)); }} />
          )}
          <code>{instance.name}</code>
          <span className="debug-value-type">{status}{instance.stale ? " · not read this stop" : ""}</span>
        </summary>
        {/* The GPU resources it holds, as the GPU has them now. */}
        {(instance.gpu ?? []).map((id) => {
          const resource = resources[id];
          if (!resource) return null;
          const written = [...(step.modified ?? []), ...(step.pending ?? [])].includes(id);
          return (
            <div key={id} className="debug-picked">
              <div className="debug-change-head">
                <code className="debug-value-name">{resourceName(resources, id)}</code>
                <span className="debug-value-type">{[resource.kind, resourceSize(resource), step.created?.includes(id) ? "new" : written ? "modified" : "unchanged"].join(" · ")}</span>
              </div>
              {resource.kind === "texture"
                ? <ul className="gpu-textures"><GpuTexture id={id} gpu={stop.gpu} textures={debug.state.textures} changed={written} /></ul>
                : written && <ul className="gpu-textures"><BufferChange id={id} gpu={stop.gpu} bytes={debug.state.buffers[id]} /></ul>}
            </div>
          );
        })}
        {instance.changes?.length > 0 && (
          <ul className="debug-flows">
            {instance.changes.map((change) => (
              <li key={change.path}>
                <code>{change.path}</code>
                <pre className="debug-before">{change.before ?? "(none)"}</pre>
                <pre className="debug-after">{change.after ?? "(none)"}</pre>
              </li>
            ))}
          </ul>
        )}
        {instance.value && <pre className="debug-picked-value">{instance.value}</pre>}
        {/* All of it, read when opened: every field, with its bytes. */}
        {debug.state.values[instance.key] && (
          debug.state.values[instance.key].error
            ? <p className="empty-copy">{debug.state.values[instance.key].error}</p>
            : <Values values={[debug.state.values[instance.key].value]} onMemory={onMemory} empty="" />
        )}
        {!debug.state.values[instance.key] && parts.length > 0 && (
          <ul className="debug-parts">
            {parts.map(([path, text]) => <li key={path}><code>{path}</code> <span>{text}</span></li>)}
          </ul>
        )}
      </details>
    </li>
  );
}

// What a node of the instance graph is (a group's instances, or a function
// that runs on no instance), or what went along one of its arrows.
export function InstanceSidebar({ pick, stop, debug, workspace }) {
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
  if (pick?.startsWith("frame:")) {
    const name = pick.slice("frame:".length);
    const frame = (stop.frames ?? []).find((candidate) => candidate.function === name);
    // A function that ran since the last stop, though it is not running now.
    const ran = (stop.flows ?? []).flatMap((flow) => flow.functions).find((used) => used.function === name);
    const module = frame?.module ?? ran?.module;
    return (
      <>
        <header className="properties-heading">
          <div className="eyebrow">{frame ? "Function on the call stack" : "Function that ran since the last stop"}</div>
          <h2>{shortFunction(name, module)}</h2>
          <p className="debug-value-type">In {module}; it runs on no instance, so what it holds are its own variables.</p>
        </header>
        {frame && <Frames frames={[frame]} stop={stop} onMemory={onMemory} />}
        {memoryOf && debug.state.memory && <Section title="Bytes"><Memory memory={debug.state.memory} value={memoryOf} /></Section>}
      </>
    );
  }
  const group = groups.get(pick?.slice("group:".length));
  if (!group) return <p className="empty-copy">None of these at this stop.</p>;
  return (
    <>
      <GroupSidebar group={group} stop={stop} debug={debug} onMemory={onMemory} workspace={workspace} />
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
function GroupSidebar({ group, stop, debug, onMemory, workspace }) {
  const reads = useMemo(() => {
    const step = stop.gpu?.step ?? {};
    const resources = stop.gpu?.resources ?? {};
    const found = [];
    for (const id of new Set(group.members.slice(0, MAX_MEMBERS).flatMap((member) => member.gpu ?? []))) {
      const resource = resources[id];
      if (!resource || (step.pending ?? []).includes(id)) continue;
      const written = (step.modified ?? []).includes(id);
      if (resource.kind === "texture") {
        const image = resource.standIn?.texture ?? id;
        if (image !== id || !resource.unreadable) found.push(`texture ${image}`);
        if (written) found.push(`before ${image}`);
      } else if (written) found.push(`buffer ${id}`);
    }
    return found.join(",");
  }, [group, stop]);
  useEffect(() => {
    if (!reads) return;
    for (const read of reads.split(",")) {
      const [what, id] = read.split(" ");
      if (what === "buffer") debug.readBuffer(id);
      else debug.readTexture(id, what === "before");
    }
  }, [reads, debug.readBuffer, debug.readTexture]);
  // The frames running on its instances: their methods on the stack.
  const running = (stop.frames ?? []).filter((frame) => frame.receiver != null
    && group.members.some((member) => member.address === frame.receiver && methodOf(frame.function, member.type)));
  const module = workspace?.modules.find((candidate) => candidate.id === group.module);
  const order = { modified: 0, new: 1, unchanged: 2 };
  const members = [...group.members].sort((a, b) => (order[memberStatus(stop, a)] ?? 3) - (order[memberStatus(stop, b)] ?? 3));
  const held = group.key.split(" ⟵ ")[1];
  return (
    <>
      <header className="properties-heading">
        <div className="eyebrow">{group.members.length === 1 ? "Instance" : `${group.members.length} instances`}</div>
        <h2>{typeLabel(group.type)}</h2>
        <p className="debug-value-type">{group.type}{held ? ` · held by ${held.split(" + ").map((holder) => typeLabel(holder.split(" ⟵ ")[0])).join(", ")}` : ""}</p>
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
      <Section title="Instances">
        <ul className="debug-members">
          {members.slice(0, MAX_MEMBERS).map((instance) => <Member key={instance.key} instance={instance} debug={debug} onMemory={onMemory} />)}
          {members.length > MAX_MEMBERS && <li className="empty-copy">and {members.length - MAX_MEMBERS} more</li>}
        </ul>
      </Section>
      {module && <FunctionBreakpoints module={module} debug={debug} prefix={`${typeLabel(group.type)}::`} title="Methods" />}
    </>
  );
}
