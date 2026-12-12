// The debugger view: one function of the stack in the centre, with the data
// structures it was given around it (see `FrameView` in the lldb adapter):
// on the left those only lent to it, below those it can change, on the
// right what it outputs (and, after a step, what it returned and the GPU
// resources the step made or wrote). Blue lines run into it from what its
// code uses; a step to its return turns a structure it changed purple, the
// line running out to it. The stack's frames are listed in a corner; one
// picked becomes the centre, and Step runs it to its return.
import { useEffect, useMemo, useRef, useState } from "react";

import { resourceName } from "./GpuView.jsx";
import { functionName, typeLabel } from "./debugNames.js";

const NODE_HEIGHT = 42;
const NODE_GAP = 14;
const FUNCTION_HEIGHT = 56;
// How far the side columns are from the function, and the row below it.
const SIDE_GAP = 200;
const BELOW_GAP = 150;
const width = (text) => Math.ceil(7.3 * text.length) + 28;
const WHEEL_ZOOM = 0.00166;
const PINCH_ZOOM = 0.01;
const CLICK_SLOP = 4;

// The view's nodes: the frame's structures (as the step left them, after
// one), what a step returned, and the GPU resources it made or wrote.
export function functionNodes(frame, stepped) {
  const shown = stepped && stepped.index === frame?.index ? stepped : null;
  const nodes = (shown?.nodes ?? frame?.nodes ?? []).map((node) => ({
    ...node, kind: "structure", label: typeLabel(node.type), detail: node.path,
  }));
  if (shown?.returned) {
    nodes.push({ key: "returned", kind: "returned", side: "output", label: typeLabel(shown.returned.type) || "returned", detail: "returned", value: shown.returned, changed: true });
  }
  const gpu = shown?.gpu;
  if (gpu?.step) {
    const step = { created: [], modified: [], pending: [], ...gpu.step };
    for (const id of new Set([...step.created, ...step.modified, ...step.pending])) {
      const resource = gpu.resources?.[id];
      if (!resource || resource.hidden) continue;
      nodes.push({
        key: `gpu:${id}`, kind: "gpu", id, side: "output", label: resourceName(gpu.resources, id),
        detail: step.created.includes(id) ? "made" : step.pending.includes(id) ? "drawn when submitted" : "written",
        changed: true,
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
  const below = nodes.filter((node) => node.side === "inout");
  const widths = below.map((node) => Math.max(width(node.label), width(node.detail ?? "") - 10));
  const total = widths.reduce((sum, w) => sum + w, 0) + Math.max(0, below.length - 1) * 40;
  let x = -total / 2;
  below.forEach((node, index) => {
    places.set(node.key, { x: x + widths[index] / 2, y: FUNCTION_HEIGHT / 2 + BELOW_GAP, w: widths[index], h: NODE_HEIGHT });
    x += widths[index] + 40;
  });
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

export default function FunctionView({ debug, picked, onPick, running }) {
  const { frame, stepped, stop } = debug.state;
  const shownIndex = frame?.index;
  const nodes = useMemo(() => functionNodes(frame, stepped), [frame, stepped]);
  const name = frame ? functionName(frame.function) : "";
  const functionWidth = Math.max(160, width(name));
  const places = useMemo(() => functionPlaces(nodes, functionWidth), [nodes, functionWidth]);
  const after = stepped && stepped.index === shownIndex;

  // The view: the function at the middle of the canvas at first, then
  // wherever the viewer pans and zooms it.
  const containerRef = useRef(null);
  const [view, setView] = useState(null);
  const viewRef = useRef(view);
  viewRef.current = view;
  useEffect(() => {
    const bounds = containerRef.current?.getBoundingClientRect();
    if (bounds) setView({ x: bounds.width / 2, y: bounds.height / 2 - 20, zoom: 1 });
  }, [frame?.index, frame?.function]);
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
  const showingReturned = Boolean(returned) && stepped === returned.stepped;
  const frames = stop?.frames ?? [];
  return (
    <div
      ref={containerRef}
      className={running ? "graph-canvas function-canvas running" : "graph-canvas function-canvas"}
      aria-label="Debugger"
      onPointerDown={(event) => pressed(event, null)}
      onPointerMove={moved}
      onPointerUp={released}
      onPointerCancel={() => { press.current = null; }}
      onAuxClick={(event) => event.preventDefault()}
    >
      {view && frame && (
        <div className="function-world" style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.zoom})` }}>
          <svg className="function-lines" aria-hidden="true">
            <defs>
              {["read", "write"].map((kind) => (
                <marker key={kind} id={`function-arrow-${kind}`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                  <path d="M0,0 L10,5 L0,10 z" className={`function-arrow ${kind}`} />
                </marker>
              ))}
            </defs>
            {nodes.map((node) => {
              const place = places.get(node.key);
              if (!place) return null;
              // Changed by the step: a purple line out to it, in place of
              // the blue one in; output before a step: no line yet.
              if (node.changed) {
                return <path key={node.key} d={curve(centre, place)} className="function-line write" markerEnd="url(#function-arrow-write)" />;
              }
              if (node.side === "output") return null;
              return <path key={node.key} d={curve(place, centre)} className="function-line read" markerEnd="url(#function-arrow-read)" />;
            })}
          </svg>
          <div
            className="function-centre"
            style={{ left: -functionWidth / 2, top: -FUNCTION_HEIGHT / 2, width: functionWidth, height: FUNCTION_HEIGHT }}
            onPointerDown={(event) => pressed(event, "function")}
          >
            <span>{name}</span>
            <span className="function-centre-place">{frame.file?.split("/").pop()}:{frame.line}</span>
          </div>
          {nodes.map((node) => {
            const place = places.get(node.key);
            if (!place) return null;
            const classes = ["function-node", node.side, node.changed ? "changed" : "", picked === node.key ? "picked" : ""];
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
      <nav className="function-stack" aria-label="Call stack" onPointerDown={(event) => event.stopPropagation()}>
        <h3>Call stack</h3>
        <ol>
          {/* Stepped to its return: listed above the stack, marked, until
              the program runs on. */}
          {returned && (
            <li className={showingReturned ? "returned current" : "returned"}>
              <button type="button" onClick={debug.showReturned} title="Returned: no longer on the stack">
                <span className="debug-frame-number">↩</span>
                <code>{functionName(returned.frame.function)}</code>
              </button>
            </li>
          )}
          {frames.map((entry, position) => (
            <li key={entry.index} className={!showingReturned && entry.index === shownIndex ? "current" : ""}>
              <button type="button" onClick={() => debug.showFrame(entry.index)} title={`${entry.module} · ${entry.file?.split("/").pop()}:${entry.line}`}>
                <span className="debug-frame-number">{position + 1}</span>
                <code>{functionName(entry.function)}</code>
              </button>
            </li>
          ))}
        </ol>
      </nav>
      {/* Stepping is the debug bar's (see `steppable`). */}
      {frame && after && (
        <div className="function-controls" onPointerDown={(event) => event.stopPropagation()}>
          {after && (stepped.interrupted ? (
            <span className="function-note">
              Stopped at a breakpoint before it returned, in <code>{functionName(stepped.at.function)}</code>
            </span>
          ) : (
            <span className="function-note">
              Returned{frames[0] ? <>; control is back in <code>{functionName(frames[0].function)}</code>. Pick a frame of the stack to step it</> : ""}.
            </span>
          ))}
        </div>
      )}
      {!frame && <p className="function-empty">Stopped outside the workspace's code: no function of yours to show.</p>}
    </div>
  );
}
