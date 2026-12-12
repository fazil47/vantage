// The instance graph, shown while the debugger is stopped (see
// `instanceGraph`): a node per type and holders, stacked with its count, in
// a box of the module or library defining the type; what holds what; the
// call stack through the instances its methods run on; and where data went
// since the last stop. Clicking a node shows its instances; an arrow, what
// went along it; a box, its module.
//
// Drawn by the page itself, not a graph library, so nothing moves but by
// the viewer: a node keeps the place it got when it first appeared (or was
// dragged to), and what a stop adds goes to the right of what is drawn (see
// `columnPlaces`). Dragging a node moves it, a box its nodes; dragging the
// background, with shift held, or with the middle button pans the view;
// the wheel zooms it, shift held or not.
import { useEffect, useMemo, useRef, useState } from "react";

import { COLUMN_GAP, columnPlaces } from "./instanceColumns.js";
import { instanceGraph } from "./instanceGraph.js";

// A node's size, from its label in the monospace font it is set in.
const NODE_HEIGHT = 30;
const nodeWidth = (label) => Math.ceil(7.3 * label.length) + 24;
// Room around a box's nodes, and above them for its label, set in 11px
// monospace.
const BOX_PADDING = 18;
const BOX_LABEL = 18;
const boxLabelWidth = (label) => Math.ceil(6.7 * (label ?? "").length) + 12;
// How far the view zooms per pixel the wheel scrolls (as the module graph's
// Cytoscape does), and per pixel a pinch does.
const WHEEL_ZOOM = 0.00166;
const PINCH_ZOOM = 0.01;
const MIN_ZOOM = 0.1;
const MAX_ZOOM = 3;
// How far a press may move and still be a click.
const CLICK_SLOP = 4;

// Gives the nodes of `elements` that `places` (node id to { x, y, w, h,
// box }) lacks a place in a new column right of the rest, the call
// stack's (`stack`, outermost first) first; and forgets the places of those
// gone. Places once given are never changed.
export function place(places, elements, stack, columns) {
  const labels = new Map(elements.filter((element) => element.data.box).map((element) => [element.data.id, element.data.label]));
  const nodes = elements.filter((element) => element.data.group);
  const present = new Set(nodes.map((element) => element.data.id));
  for (const id of [...places.keys()]) if (!present.has(id)) places.delete(id);
  const fresh = nodes.filter((element) => !places.has(element.data.id));
  if (!fresh.length) return;
  columns.count += 1;
  const rank = (element) => {
    const at = stack.indexOf(element.data.id);
    return at < 0 ? stack.length + nodes.indexOf(element) : at;
  };
  fresh.sort((a, b) => rank(a) - rank(b));
  const right = Math.max(...[...places.values()].map((node) => node.x - node.w / 2 + Math.max(node.w, node.room)), -Infinity);
  const x = Number.isFinite(right) ? right + COLUMN_GAP : 0;
  const sized = fresh.map((element) => ({
    id: element.data.id,
    box: `${element.data.parent}@${columns.count}`,
    width: nodeWidth(element.data.label),
    height: NODE_HEIGHT,
    // As wide as its box's label needs.
    room: boxLabelWidth(labels.get(element.data.parent)) - 2 * BOX_PADDING,
  }));
  const spots = columnPlaces(sized, x, 0);
  for (const node of sized) {
    const spot = spots.get(node.id);
    places.set(node.id, { x: spot.x, y: spot.y, w: node.width, h: node.height, room: node.room, box: node.box });
  }
}

// Where a line from the centre of `from` towards `to` leaves `from`'s box.
function edgePoint(from, to) {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  if (!dx && !dy) return { x: from.x, y: from.y };
  const scale = Math.min(Math.abs(from.w / 2 / (dx || 1e-9)), Math.abs(from.h / 2 / (dy || 1e-9)));
  return { x: from.x + dx * scale, y: from.y + dy * scale };
}

// How far each kind of line bows, so lines between the same two nodes
// (what holds what, the call stack, data read and changed) stay apart.
const BOW = { holds: 0, call: 28, read: -22, write: 22, local: -30 };

export default function InstanceGraph({ stop, picked, onPick, running }) {
  const { elements, here, stack } = useMemo(() => instanceGraph(stop), [stop]);
  const places = useRef(new Map());
  const columns = useRef({ count: 0 });
  // Placed while rendering: a node's place is fixed the first time it is
  // drawn, and the same each time after.
  place(places.current, elements, stack, columns.current);
  const labels = new Map(elements.filter((element) => element.data.box).map((element) => [element.data.id, element.data.label]));
  const nodes = elements.filter((element) => element.data.group && places.current.has(element.data.id));
  const boxes = new Map();
  for (const element of nodes) {
    const spot = places.current.get(element.data.id);
    const bounds = boxes.get(spot.box) ?? { x1: Infinity, y1: Infinity, x2: -Infinity, y2: -Infinity, label: labels.get(element.data.parent), members: [] };
    bounds.members.push(element.data.id);
    bounds.x1 = Math.min(bounds.x1, spot.x - spot.w / 2);
    bounds.y1 = Math.min(bounds.y1, spot.y - spot.h / 2);
    bounds.x2 = Math.max(bounds.x2, spot.x + spot.w / 2);
    bounds.y2 = Math.max(bounds.y2, spot.y + spot.h / 2);
    boxes.set(spot.box, bounds);
  }
  const edges = elements.filter((element) => element.data.source && places.current.has(element.data.source) && places.current.has(element.data.target));

  // The view: where the graph's origin is on screen, and its scale; moved
  // only by the viewer.
  const [view, setView] = useState({ x: 48, y: 48, zoom: 1 });
  const viewRef = useRef(view);
  viewRef.current = view;
  const containerRef = useRef(null);

  useEffect(() => {
    const container = containerRef.current;
    const wheeled = (event) => {
      event.preventDefault();
      // A shifted wheel turns sideways: its larger movement is the scroll.
      let delta = event.shiftKey && Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
      if (event.deltaMode === 1) delta *= 33;
      const factor = Math.exp(-delta * (event.ctrlKey ? PINCH_ZOOM : WHEEL_ZOOM));
      const bounds = container.getBoundingClientRect();
      const px = event.clientX - bounds.left;
      const py = event.clientY - bounds.top;
      setView((current) => {
        const zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, current.zoom * factor));
        const ratio = zoom / current.zoom;
        return { zoom, x: px - (px - current.x) * ratio, y: py - (py - current.y) * ratio };
      });
    };
    container.addEventListener("wheel", wheeled, { passive: false });
    return () => container.removeEventListener("wheel", wheeled);
  }, []);

  // A press: a pan if on the background, with shift, or with the middle
  // button; else a move of the nodes it is on (`carries`, a node's or a
  // box's); a click if it hardly moved.
  const press = useRef(null);
  const [, setMoved] = useState(0);
  const pressed = (event, target, carries = []) => {
    if (event.button !== 0 && event.button !== 1) return;
    if (event.button === 1) event.preventDefault();
    const pans = event.button === 1 || event.shiftKey || target === null;
    const from = new Map(carries.map((id) => [id, { ...places.current.get(id) }]));
    press.current = { x: event.clientX, y: event.clientY, moved: false, pans, target, from, start: viewRef.current };
    containerRef.current.setPointerCapture(event.pointerId);
    event.stopPropagation();
  };
  const moved = (event) => {
    const current = press.current;
    if (!current) return;
    const dx = event.clientX - current.x;
    const dy = event.clientY - current.y;
    if (Math.abs(dx) > CLICK_SLOP || Math.abs(dy) > CLICK_SLOP) current.moved = true;
    if (!current.moved) return;
    if (current.pans) {
      setView({ ...current.start, x: current.start.x + dx, y: current.start.y + dy });
      return;
    }
    // Where it is dragged to is its place from now on.
    const zoom = viewRef.current.zoom;
    for (const [id, was] of current.from) {
      const spot = places.current.get(id);
      if (spot) Object.assign(spot, { x: was.x + dx / zoom, y: was.y + dy / zoom });
    }
    setMoved((count) => count + 1);
  };
  const released = () => {
    const current = press.current;
    press.current = null;
    if (current && !current.moved) onPick(current.target);
  };

  const node = (id) => places.current.get(id);
  return (
    <div
      ref={containerRef}
      className={running ? "graph-canvas instance-canvas running" : "graph-canvas instance-canvas"}
      aria-label="Instance graph"
      onPointerDown={(event) => pressed(event, null)}
      onPointerMove={moved}
      onPointerUp={released}
      onPointerCancel={() => { press.current = null; }}
      onAuxClick={(event) => event.preventDefault()}
    >
      <div className="instance-world" style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.zoom})` }}>
        {[...boxes.entries()].map(([id, bounds]) => (
          <div
            key={id}
            className="instance-box"
            style={{
              left: bounds.x1 - BOX_PADDING,
              top: bounds.y1 - BOX_PADDING - BOX_LABEL,
              width: Math.max(bounds.x2 - bounds.x1 + 2 * BOX_PADDING, boxLabelWidth(bounds.label)),
              height: bounds.y2 - bounds.y1 + 2 * BOX_PADDING + BOX_LABEL,
            }}
            onPointerDown={(event) => pressed(event, `module:${bounds.label}`, bounds.members)}
          />
        ))}
        <svg className="instance-edges" aria-hidden="true">
          <defs>
            {["holds", "call", "read", "write"].map((kind) => (
              <marker key={kind} id={`instance-arrow-${kind}`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                <path d="M0,0 L10,5 L0,10 z" className={`instance-arrow ${kind}`} />
              </marker>
            ))}
          </defs>
          {edges.map((element) => {
            const { id, source, target } = element.data;
            const kind = element.data.call ? "call" : element.data.flow ?? "holds";
            // A local's line (dashed) arcs a little over what lies between;
            // its function shows on hover, and in the sidebar.
            const bow = BOW[element.data.via ? "local" : kind];
            const from = node(source);
            const to = node(target);
            const start = edgePoint(from, to);
            const end = edgePoint(to, from);
            const length = Math.hypot(end.x - start.x, end.y - start.y) || 1;
            const control = {
              x: (start.x + end.x) / 2 - ((end.y - start.y) / length) * bow,
              y: (start.y + end.y) / 2 + ((end.x - start.x) / length) * bow,
            };
            const path = `M${start.x},${start.y} Q${control.x},${control.y} ${end.x},${end.y}`;
            const middle = { x: (start.x + 2 * control.x + end.x) / 4, y: (start.y + 2 * control.y + end.y) / 4 };
            return (
              <g key={id} className={`instance-edge ${kind}${element.data.via ? " local" : ""}${picked === id ? " picked" : ""}`}>
                {element.data.flow && (
                  <path d={path} className="instance-edge-hit" onPointerDown={(event) => pressed(event, id)} />
                )}
                <path d={path} className="instance-edge-line" markerEnd={`url(#instance-arrow-${kind})`} />
                {/* A local, held by way of a function running on no instance. */}
                {element.data.via && (
                  <path d={path} className="instance-edge-hover">
                    <title>{`A local of ${element.data.via.map((name) => `${name}()`).join(", ")}, called on down from here`}</title>
                  </path>
                )}
                {element.data.call && (
                  <g transform={`translate(${middle.x}, ${middle.y})`}>
                    <rect className="instance-call-badge" x={-4 - 4 * element.data.number.length} y={-9} width={8 + 8 * element.data.number.length} height={18} rx={4} />
                    <text className="instance-call-number" textAnchor="middle" dy="4">{element.data.number}</text>
                  </g>
                )}
              </g>
            );
          })}
        </svg>
        {/* The boxes' names, over the lines that cross them. */}
        {[...boxes.entries()].map(([id, bounds]) => (
          <span
            key={id}
            className="instance-box-label"
            style={{ left: bounds.x1 - BOX_PADDING, top: bounds.y1 - BOX_PADDING - BOX_LABEL + 3, width: Math.max(bounds.x2 - bounds.x1 + 2 * BOX_PADDING, boxLabelWidth(bounds.label)) }}
          >
            <span>{bounds.label}</span>
          </span>
        ))}
        {nodes.map((element) => {
          const { id, label, status, container } = element.data;
          const spot = node(id);
          const classes = ["instance-node", status, container ? "container" : "", label.includes("×") ? "stacked" : "", here === id ? "here" : "", picked === id ? "picked" : ""];
          return (
            <div
              key={id}
              className={classes.filter(Boolean).join(" ")}
              style={{ left: spot.x - spot.w / 2, top: spot.y - spot.h / 2, width: spot.w, height: spot.h }}
              onPointerDown={(event) => pressed(event, id, [id])}
            >
              {label}
            </div>
          );
        })}
      </div>
    </div>
  );
}
