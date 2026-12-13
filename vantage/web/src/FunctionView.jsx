// The function view: one function in the centre, its inputs (its
// parameters) on the left with grey arrows into it, its output on the
// right, and below it its side effects (the GPU resources a step made or
// wrote). Shown for a function picked in the modules, from its signature;
// stopped in it, with its values, and after a step (Step function, which
// runs it to its return) what changed turns orange, what was made green.
// While stopped, the stack's frames are listed in a corner; one picked
// becomes the centre.
import { useEffect, useMemo, useRef, useState } from "react";

import { api } from "./api.js";
import { resourceName } from "./GpuView.jsx";
import { BevyTag } from "./BevyIcon.jsx";
import { frameName, typeLabel } from "./debugNames.js";
import { chipText, conditionText } from "./conditions.js";

const NODE_HEIGHT = 42;
const NODE_GAP = 14;
const FUNCTION_HEIGHT = 56;
// How far the side columns are from the function, and the side effects
// below it.
const SIDE_GAP = 200;
const BELOW_GAP = 150;
const EFFECTS_PER_ROW = 4;
const width = (text) => Math.ceil(7.3 * text.length) + 28;
const WHEEL_ZOOM = 0.00166;
const PINCH_ZOOM = 0.01;
const CLICK_SLOP = 4;

// The function's name as the analysis names it (see `/api/debug/functions`):
// `Type::method` for a method (`<app::Graph as Run>::render` is
// `Graph::render`), else its own name, without generic arguments.
export function staticName(name) {
  const method = /<([^<>]+?)(?: as [^<>]+)?>::(\w+)/.exec(name ?? "");
  if (method) return `${typeLabel(method[1])}::${method[2]}`;
  return (name ?? "").split("<")[0].split("::").filter(Boolean).pop() ?? "";
}

// The view's nodes: the function's inputs (its parameters, as its
// signature writes them), its output, and below it, after a step, its side
// effects: what it did to the world (resources inserted, removed or
// changed, components added to, removed from or changed on entities), and
// the GPU resources it made, wrote or destroyed. Stopped in it
// (`frame`), each input has its value, and after a step (`stepped`) is
// changed if what it leads to changed; the output has what it returned.
export function functionNodes(frame, stepped, signature) {
  const shown = stepped && frame && stepped.index === frame.index ? stepped : null;
  const structures = shown?.nodes ?? frame?.nodes ?? [];
  const parameters = frame?.parameters ?? [];
  // What a plugin says the step changed in place (bevy's change ticks), by
  // type: told on the input it came through, else as a side effect.
  const written = new Set((shown?.world?.effects ?? []).filter((effect) => effect.status === "changed").map((effect) => effect.type));
  const inputs = signature?.inputs ?? parameters.map((parameter) => ({ name: parameter.name, type: parameter.type }));
  const nodes = inputs.map((input) => {
    // The names a parameter binds: its own, or a pattern's (`(a, b)`).
    const names = new Set((input.name.match(/[A-Za-z_]\w*/g) ?? []).filter((name) => name !== "mut" && name !== "ref"));
    const own = structures.filter((node) => names.has(node.path.split(".")[0]));
    const values = parameters.filter((parameter) => names.has(parameter.name)).map((parameter) => ({ ...parameter.value, name: parameter.name }));
    const changes = own.flatMap((node) => node.changes ?? []);
    const writes = own.filter((node) => written.has(node.type)).map((node) => node.type);
    return {
      key: `input:${input.name}`, kind: "input", side: "input", label: input.name.replace(/^mut /, ""), names: [...names],
      detail: signature ? input.type : typeLabel(input.type), type: values[0]?.type ?? input.type,
      values, structures: own, uses: own.flatMap((node) => node.uses ?? []), changes, writes,
      changed: changes.length > 0 || writes.length > 0,
    };
  });
  // Stepped to its return, it made its output, read or not.
  const returned = shown?.returned;
  const done = Boolean(shown) && !shown.interrupted;
  if (signature?.output || returned) {
    nodes.push({
      key: "output", kind: "output", side: "output", label: signature?.output ?? typeLabel(returned.type),
      detail: done ? "returned" : "returns", type: returned?.type ?? signature.output, value: returned, changed: done,
    });
  }
  // What it did to the world (a plugin's: bevy's), by component type; not
  // a change through an input, which its arrow shows (a system's `ResMut<T>`).
  const throughInputs = new Set(structures.map((node) => node.type));
  for (const effect of shown?.world?.effects ?? []) {
    if (effect.status === "changed" && throughInputs.has(effect.type)) continue;
    nodes.push({
      key: `world:${effect.type}:${effect.status}`, kind: "world", side: "effect", label: typeLabel(effect.type),
      detail: effect.detail, type: effect.type, status: effect.status,
    });
  }
  const gpu = shown?.gpu;
  if (gpu?.step) {
    const step = { created: [], modified: [], pending: [], destroyed: [], ...gpu.step };
    for (const id of new Set([...step.created, ...step.modified, ...step.pending, ...step.destroyed])) {
      const resource = gpu.resources?.[id];
      if (!resource || resource.hidden) continue;
      const created = step.created.includes(id);
      const destroyed = step.destroyed.includes(id);
      nodes.push({
        key: `gpu:${id}`, kind: "gpu", id, side: "effect", label: resourceName(gpu.resources, id),
        detail: destroyed ? "destroyed" : created ? "made"
          : step.pending.includes(id) ? (resource.kind === "texture" ? "drawn when submitted" : "written when submitted")
          : "written",
        status: destroyed ? "removed" : created ? "created" : "changed",
      });
    }
  }
  return nodes;
}

// Whether the shown function can be stepped to its return: not once it
// has returned, when a frame of the stack is picked to step next.
export function steppable({ frame, stepped }) {
  return Boolean(frame) && !(stepped?.index === frame.index && !stepped.interrupted);
}

// Where each node goes, around the function at (0, 0).
export function functionPlaces(nodes, functionWidth) {
  const places = new Map();
  const column = (members, side) => {
    const total = members.length * (NODE_HEIGHT + NODE_GAP) - NODE_GAP;
    members.forEach((node, index) => {
      const w = Math.max(width(node.label), width(node.detail ?? "") - 10);
      const edge = side === "left" ? -functionWidth / 2 - SIDE_GAP : functionWidth / 2 + SIDE_GAP;
      places.set(node.key, {
        x: side === "left" ? edge - w / 2 : edge + w / 2,
        y: -total / 2 + index * (NODE_HEIGHT + NODE_GAP) + NODE_HEIGHT / 2, w, h: NODE_HEIGHT,
      });
    });
  };
  column(nodes.filter((node) => node.side === "input"), "left");
  column(nodes.filter((node) => node.side === "output"), "right");
  // A row centred on the function, at height `y`.
  const row = (members, y) => {
    const widths = members.map((node) => Math.max(width(node.label), width(node.detail ?? "") - 10));
    const total = widths.reduce((sum, w) => sum + w, 0) + Math.max(0, members.length - 1) * 40;
    let x = -total / 2;
    members.forEach((node, index) => {
      places.set(node.key, { x: x + widths[index] / 2, y, w: widths[index], h: NODE_HEIGHT });
      x += widths[index] + 40;
    });
  };
  // Its side effects, below it, a few to a row.
  const effects = nodes.filter((node) => node.side === "effect");
  for (let start = 0; start < effects.length; start += EFFECTS_PER_ROW) {
    row(effects.slice(start, start + EFFECTS_PER_ROW), FUNCTION_HEIGHT / 2 + BELOW_GAP + (start / EFFECTS_PER_ROW) * (NODE_HEIGHT + NODE_GAP));
  }
  return places;
}

// A curve from `from` to `to`, leaving and arriving at their sides.
function curve(from, to) {
  const horizontal = Math.abs(to.x - from.x) > Math.abs(to.y - from.y);
  const start = horizontal
    ? { x: from.x + Math.sign(to.x - from.x) * from.w / 2, y: from.y }
    : { x: from.x, y: from.y + Math.sign(to.y - from.y) * from.h / 2 };
  const end = horizontal
    ? { x: to.x - Math.sign(to.x - from.x) * to.w / 2, y: to.y }
    : { x: to.x, y: to.y - Math.sign(to.y - from.y) * to.h / 2 };
  const middle = horizontal ? { x: (start.x + end.x) / 2, y: start.y } : { x: start.x, y: (start.y + end.y) / 2 };
  const middle2 = horizontal ? { x: (start.x + end.x) / 2, y: end.y } : { x: end.x, y: (start.y + end.y) / 2 };
  return `M${start.x},${start.y} C${middle.x},${middle.y} ${middle2.x},${middle2.y} ${end.x},${end.y}`;
}

// A module's functions with their signatures (see `/api/debug/functions`),
// and of them the one named `name`: null until read, or if none is.
export function useSignature(module, name) {
  const [read, setRead] = useState(null);
  useEffect(() => {
    if (!module) return undefined;
    let current = true;
    api("/api/debug/functions", {}, { module }).catch(() => []).then((list) => current && setRead({ module, list }));
    return () => { current = false; };
  }, [module]);
  return read && read.module === module ? read.list.find((candidate) => candidate.name === name) ?? null : null;
}

// The function view: one function in the centre, its inputs on the left
// with grey arrows into it, its output on the right, and below it, after
// a step, its side effects. `frame` is the stack's frame shown while
// stopped in it (null for a function picked in the modules, shown from
// its signature alone, `subject`); a step turns what it changed orange,
// what it made green.
export default function FunctionView({ debug, frame, subject, signature, picked, onPick, onFrame, running }) {
  const { stepped, stop } = debug.state;
  const shownIndex = frame?.index;
  const nodes = useMemo(() => functionNodes(frame, stepped, signature), [frame, stepped, signature]);
  // The conditions on its breakpoint, each shown on its input's arrow.
  const conditions = (subject && debug.state.conditions?.[`${subject.module}#${subject.name}`]) ?? [];
  const name = frame ? frameName(frame) : subject?.name ?? "";
  const place = frame
    ? (frame.schedule ? "schedule" : `${frame.file?.split("/").pop()}:${frame.line}`)
    : `${subject?.module.split("::").pop() ?? ""}${signature ? `, line ${signature.line + 1}` : ""}`;
  const functionWidth = Math.max(160, width(name), width(place) - 20);
  const places = useMemo(() => functionPlaces(nodes, functionWidth), [nodes, functionWidth]);

  // The view: the function at the middle of the canvas at first, then
  // wherever the viewer pans and zooms it.
  const containerRef = useRef(null);
  const [view, setView] = useState(null);
  const viewRef = useRef(view);
  viewRef.current = view;
  useEffect(() => {
    const bounds = containerRef.current?.getBoundingClientRect();
    if (!bounds) return;
    // Centred in what the sidebar leaves uncovered.
    const sidebar = document.querySelector(".properties")?.getBoundingClientRect();
    const covered = sidebar ? Math.max(0, bounds.right - sidebar.left) : 0;
    setView({ x: (bounds.width - covered) / 2, y: bounds.height / 2 - 20, zoom: 1 });
  }, [frame?.index, frame?.function, subject?.module, subject?.name]);
  useEffect(() => {
    const container = containerRef.current;
    const wheeled = (event) => {
      event.preventDefault();
      let delta = event.shiftKey && Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
      if (event.deltaMode === 1) delta *= 33;
      const factor = Math.exp(-delta * (event.ctrlKey ? PINCH_ZOOM : WHEEL_ZOOM));
      const bounds = container.getBoundingClientRect();
      const px = event.clientX - bounds.left;
      const py = event.clientY - bounds.top;
      setView((current) => {
        if (!current) return current;
        const zoom = Math.min(3, Math.max(0.2, current.zoom * factor));
        const ratio = zoom / current.zoom;
        return { zoom, x: px - (px - current.x) * ratio, y: py - (py - current.y) * ratio };
      });
    };
    container.addEventListener("wheel", wheeled, { passive: false });
    return () => container.removeEventListener("wheel", wheeled);
  }, []);
  const press = useRef(null);
  const pressed = (event, target) => {
    if (event.button !== 0 && event.button !== 1) return;
    if (event.button === 1) event.preventDefault();
    press.current = { x: event.clientX, y: event.clientY, moved: false, target, start: viewRef.current };
    try { containerRef.current.setPointerCapture(event.pointerId); } catch { /* a synthetic event */ }
    event.stopPropagation();
  };
  const moved = (event) => {
    const current = press.current;
    if (!current) return;
    const dx = event.clientX - current.x;
    const dy = event.clientY - current.y;
    if (Math.abs(dx) > CLICK_SLOP || Math.abs(dy) > CLICK_SLOP) current.moved = true;
    if (current.moved && current.start) setView({ ...current.start, x: current.start.x + dx, y: current.start.y + dy });
  };
  const released = () => {
    const current = press.current;
    press.current = null;
    if (current && !current.moved) onPick(current.target);
  };

  const centre = { x: 0, y: 0, w: functionWidth, h: FUNCTION_HEIGHT };
  const { returned } = debug.state;
  const showingReturned = Boolean(frame) && Boolean(returned) && stepped === returned.stepped;
  const frames = stop?.frames ?? [];
  return (
    <div
      ref={containerRef}
      className={running ? "graph-canvas function-canvas running" : "graph-canvas function-canvas"}
      aria-label="Function"
      onPointerDown={(event) => pressed(event, null)}
      onPointerMove={moved}
      onPointerUp={released}
      onPointerCancel={() => { press.current = null; }}
      onAuxClick={(event) => event.preventDefault()}
    >
      {view && (frame || subject) && (
        <div className="function-world" style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.zoom})` }}>
          <svg className="function-lines" aria-hidden="true">
            <defs>
              {["plain", "changed"].map((kind) => (
                <marker key={kind} id={`function-arrow-${kind}`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                  <path d="M0,0 L10,5 L0,10 z" className={`function-arrow ${kind}`} />
                </marker>
              ))}
            </defs>
            {nodes.map((node) => {
              const place = places.get(node.key);
              // Side effects have no arrows.
              if (!place || node.side === "effect") return null;
              const kind = node.changed ? "changed" : "plain";
              const [from, to] = node.side === "input" ? [place, centre] : [centre, place];
              return <path key={node.key} d={curve(from, to)} className={`function-line ${kind}`} markerEnd={`url(#function-arrow-${kind})`} />;
            })}
          </svg>
          <div
            className="function-centre"
            style={{ left: -functionWidth / 2, top: -FUNCTION_HEIGHT / 2, width: functionWidth, height: FUNCTION_HEIGHT }}
            onPointerDown={(event) => pressed(event, "function")}
          >
            <span>{name}</span>
            <span className="function-centre-place">{place}</span>
          </div>
          {nodes.map((node) => {
            const place = places.get(node.key);
            const own = node.side === "input" ? conditions.filter((condition) => node.names.includes(condition.path[0])) : [];
            if (!place || !own.length) return null;
            return (
              <div key={`conditions:${node.key}`} className="function-conditions"
                style={{ left: (place.x + place.w / 2 - functionWidth / 2) / 2, top: place.y / 2 }}>
                {own.map((condition) => <code key={conditionText(condition)} title={conditionText(condition)}>{chipText(condition)}</code>)}
              </div>
            );
          })}
          {nodes.map((node) => {
            const place = places.get(node.key);
            if (!place) return null;
            const classes = ["function-node", node.side, node.changed ? "changed" : "", node.status ?? "", picked === node.key ? "picked" : ""];
            return (
              <div
                key={node.key}
                className={classes.filter(Boolean).join(" ")}
                style={{ left: place.x - place.w / 2, top: place.y - place.h / 2, width: place.w, height: place.h }}
                onPointerDown={(event) => pressed(event, node.key)}
              >
                <span>{node.label}</span>
                {node.detail && <span className="function-node-detail">{node.detail}</span>}
              </div>
            );
          })}
        </div>
      )}
      {frames.length > 0 && <nav className="function-stack" aria-label="Call stack" onPointerDown={(event) => event.stopPropagation()}>
        <h3>Call stack</h3>
        <ol>
          {/* Stepped to its return: listed above the stack, marked, until
              the program runs on. */}
          {returned && (
            <li className={showingReturned ? "returned current" : "returned"}>
              <button type="button" onClick={() => onFrame("returned")} title="Returned: no longer on the stack">
                <span className="debug-frame-number">↩</span>
                <code>{frameName(returned.frame)}</code>
              </button>
            </li>
          )}
          {frames.map((entry, position) => (
            <li key={entry.index} className={!showingReturned && entry.index === shownIndex ? "current" : ""}>
              <button type="button" onClick={() => onFrame(entry.index)} title={`${entry.module} · ${entry.file?.split("/").pop()}:${entry.line}`}>
                <span className="debug-frame-number">{position + 1}</span>
                <code>{frameName(entry)}</code>
                {entry.schedule && <BevyTag>schedule</BevyTag>}
              </button>
            </li>
          ))}
        </ol>
      </nav>}
      {!frame && !subject && (
        <p className="function-empty">{stop ? "Stopped outside the workspace's code: no function of yours to show." : "Pick a function in Modules to show it here."}</p>
      )}
    </div>
  );
}
