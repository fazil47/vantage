import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import cytoscape from "cytoscape";
import elk from "cytoscape-elk";

import { routes, WORKSPACE } from "./api.js";
import LanguageIcon from "./LanguageIcon.jsx";
import DebugBar from "./DebugBar.jsx";
import { tablesByNode } from "./ModuleTable.jsx";
import { debugNode } from "./debugView.js";
import Properties from "./Properties.jsx";
import { DataFlowSidebar, flowSummary, InstanceSidebar } from "./DebugSidebar.jsx";
import InstanceGraph from "./InstanceGraph.jsx";
import { shortFunction, useDebugger } from "./useDebugger.js";
import { boxId, boxName, graphElements, shownModule } from "./graph.js";

cytoscape.use(elk);

const layoutOptions = {
  name: "elk",
  nodeDimensionsIncludeLabels: true,
  fit: true,
  padding: 48,
  animate: false,
  elk: {
    algorithm: "layered",
    "elk.direction": "RIGHT",
    "elk.hierarchyHandling": "INCLUDE_CHILDREN",
    "elk.layered.spacing.nodeNodeBetweenLayers": "72",
    // Crates and packages are far apart, so separate graphs read as separate.
    "elk.spacing.nodeNode": "120",
    "elk.edgeRouting": "ORTHOGONAL",
  },
  // Cytoscape pads each group's box and draws its label above it, which ELK
  // does not know about; the same room in ELK keeps groups and labels apart.
  nodeLayoutOptions: (node) => (node.isParent()
    ? { "elk.padding": "[top=60,left=32,bottom=32,right=32]", "elk.spacing.nodeNode": "38" }
    : {}),
};

// How search moves the camera to what it found.
const cameraMove = { duration: 450, easing: "ease-in-out-cubic" };

const PADDING = 48;


// Undoes what focusing changed on the graph's elements.
function clearFocus(graph) {
  graph.elements().removeClass("faded focus");
}

// The crate or package `focus` names as a whole: by its box's id, or by a name
// that is no module's (a package's, coming back from one of its notes).
function focusedGroup(workspace, focus) {
  if (!focus) return null;
  const name = boxName(focus) ?? (workspace.modules.some((module) => module.id === focus) ? null : focus);
  return workspace.modules.some((module) => module.crate_name === name) ? name : null;
}

function focusFromUrl() {
  return new URLSearchParams(window.location.search).get("focus");
}

// The viewport that centers the whole graph, zoomed to fit but never past full
// size, so a small graph is not blown up.
function fullView(graph) {
  const box = graph.elements().boundingBox();
  const fit = Math.min(1, (graph.width() - 2 * PADDING) / (box.x2 - box.x1), (graph.height() - 2 * PADDING) / (box.y2 - box.y1));
  const zoom = Math.max(graph.minZoom(), fit);
  return {
    zoom,
    pan: { x: (graph.width() - (box.x1 + box.x2) * zoom) / 2, y: (graph.height() - (box.y1 + box.y2) * zoom) / 2 },
  };
}

// A node's label width, from its longest line in the labels' monospace font.
// Not Cytoscape's "label" width: that is 0 until the label is measured, and
// Cytoscape caches a node found that way as taking no space, so layouts would
// pack it as a dot.
const labelWidth = (node) => 7.3 * Math.max(...node.data("label").split("\n").map((line) => line.length));

// A one-colour image, for drawing a band of that colour on a node.
const band = (fill) => `data:image/svg+xml;utf8,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><rect width="1" height="1" fill="${fill}"/></svg>`,
)}`;

// Cytoscape draws on a canvas, so it takes the stylesheet's theme colors as values.
function graphStyle() {
  const styles = getComputedStyle(document.documentElement);
  const color = (name) => styles.getPropertyValue(name).trim();
  return [
    // No grey circle where the background is pressed.
    {
      selector: "core",
      style: { "active-bg-opacity": 0 },
    },
    {
      selector: "node[item]",
      style: {
        shape: "round-rectangle",
        width: labelWidth,
        height: 34,
        padding: "14px",
        label: "data(label)",
        "font-family": "IBM Plex Mono, ui-monospace, monospace",
        "font-size": 12,
        "font-weight": 600,
        color: color("--text"),
        "background-color": color("--button"),
        "border-color": color("--border-hover"),
        "border-width": 1,
        "text-valign": "center",
        "text-halign": "center",
      },
    },
    {
      // A module without a file of its own, such as a package with no index.
      selector: "node[item][!fileBacked]",
      style: {
        "border-style": "dashed",
        "background-color": color("--surface-hover"),
      },
    },
    // Changes since the last commit, in diff colours (see `graphElements`).
    {
      selector: "node[change = 'added']",
      style: { "border-color": color("--git-added"), "border-width": 2, "background-color": color("--git-added-bg") },
    },
    {
      selector: "node[change = 'modified']",
      style: { "border-color": color("--git-modified"), "border-width": 2, "background-color": color("--git-modified-bg") },
    },
    {
      // A module the last commit has that is gone: drawn as a module, in red.
      selector: "node[change = 'removed']",
      style: {
        shape: "round-rectangle",
        width: labelWidth,
        height: 34,
        padding: "14px",
        label: "data(label)",
        "font-family": "IBM Plex Mono, ui-monospace, monospace",
        "font-size": 12,
        "font-weight": 600,
        "text-valign": "center",
        "text-halign": "center",
        "text-decoration": "line-through",
        color: color("--git-removed"),
        "background-color": color("--git-removed-bg"),
        "border-color": color("--git-removed"),
        "border-width": 2,
        "border-style": "dashed",
      },
    },
    {
      // Labelled by an HTML overlay with the language's icon (see GraphPage).
      selector: "node[box]",
      style: {
        shape: "round-rectangle",
        padding: "28px",
        "background-color": color("--surface"),
        "background-opacity": 0.72,
        "border-color": color("--border-strong"),
        "border-width": 1,
      },
    },
    {
      selector: "edge",
      style: {
        width: 1.5,
        "line-color": color("--border-hover"),
        "target-arrow-color": color("--text-faint"),
        "target-arrow-shape": "triangle",
        // Each edge its own curve, so edges from or to one node stay apart.
        "curve-style": "bezier",
        opacity: 0.72,
      },
    },
    {
      selector: "edge[change = 'removed']",
      style: { "line-color": color("--git-removed"), "target-arrow-color": color("--git-removed"), "line-style": "dashed", opacity: 0.45 },
    },
    {
      // Changes already staged in full: a little fainter, as editors show them.
      selector: "node[change][?staged]",
      style: { "border-opacity": 0.45, "background-opacity": 0.5 },
    },
    // Focus mode: what the focused node does not depend on fades.
    {
      selector: ".faded",
      style: { opacity: 0.15 },
    },
    // A box's opacity multiplies into its children's, so a faded box fades only itself.
    {
      selector: "node[box].faded",
      style: { opacity: 1, "background-opacity": 0.2, "border-opacity": 0.2 },
    },
    {
      selector: "edge.focus",
      style: { "line-color": "#d9480f", "target-arrow-color": "#d9480f", width: 2.6, color: "#d9480f", "font-weight": 700 },
    },
    {
      selector: "node.focus",
      style: {
        "border-color": color("--accent"),
        "border-width": 2,
        "border-style": "solid",
      },
    },
    // The debugger. While it runs, change colours give way to its own: the
    // modules on the call stack, numbered from where control is, with the
    // calls between them; the call control just crossed; the modules owning
    // what changed; and the modules it stops on entering.
    {
      selector: "node.debug-plain",
      style: { "border-color": color("--border-hover"), "border-width": 1, "background-color": color("--button"), "background-opacity": 1, "border-opacity": 1 },
    },
    {
      selector: ".debug-hidden",
      style: { display: "none" },
    },
    {
      selector: "node.debug-new",
      style: { "border-color": color("--git-added"), "border-width": 2, "background-color": color("--git-added-bg") },
    },
    {
      selector: "node.debug-changed",
      style: { "border-color": color("--git-modified"), "border-width": 2, "background-color": color("--git-modified-bg") },
    },
    {
      selector: "node.debug-deleted",
      style: { "border-color": color("--git-removed"), "border-width": 2, "background-color": color("--git-removed-bg") },
    },
    {
      // A red band across the top of the node, over whatever colours it has.
      // An image, not a gradient, so it leaves the node's own background be;
      // the node's shape clips it to the rounded corners.
      selector: "node.breakpoint",
      style: {
        "background-image": band(color("--error")),
        "background-width": "100%",
        "background-height": 6,
        "background-position-x": 0,
        "background-position-y": 0,
        "background-clip": "node",
        "background-image-smoothing": "no",
      },
    },
    {
      // While the debugger is stopped, what is neither on the module call
      // stack nor changed.
      selector: ".debug-off",
      style: { opacity: 0.22 },
    },
    {
      // A call on the stack: dashed, apart from the module's dependency lines,
      // with its place on the stack.
      selector: "edge.debug-call",
      style: {
        label: "data(number)",
        "font-family": "IBM Plex Mono, ui-monospace, monospace",
        "font-size": 14,
        "font-weight": 700,
        color: color("--surface"),
        "text-background-color": color("--accent"),
        "text-background-opacity": 1,
        "text-background-padding": "4px",
        "text-background-shape": "round-rectangle",
      },
    },
    {
      selector: "edge.debug-call",
      style: {
        "line-color": color("--accent"),
        "target-arrow-color": color("--accent"),
        width: 2.5,
        "line-style": "dashed",
        "line-dash-pattern": [6, 5],
        opacity: 0.85,
        "z-index": 997,
      },
    },
    {
      // Where data went since the last stop: dotted, read from a module
      // (blue) or changed in one (purple).
      selector: "edge.debug-read, edge.debug-write",
      style: {
        width: 2.5,
        "line-style": "dotted",
        opacity: 0.9,
        "z-index": 996,
      },
    },
    {
      selector: "edge.debug-read",
      style: { "line-color": color("--flow-read"), "target-arrow-color": color("--flow-read") },
    },
    {
      selector: "edge.debug-write",
      style: { "line-color": color("--flow-write"), "target-arrow-color": color("--flow-write") },
    },
    {
      // Where control is: a ring over the module's node that glides to the
      // next one on each stop (see the debugger's effect in GraphPage).
      selector: "node#debug-cursor",
      style: {
        shape: "round-rectangle",
        "background-opacity": 0,
        "border-color": color("--accent"),
        "border-width": 4,
        // The function control is in, above the module's node.
        label: "data(label)",
        "text-valign": "top",
        "text-halign": "center",
        "text-margin-y": -6,
        "font-family": "IBM Plex Mono, ui-monospace, monospace",
        "font-size": 12,
        "font-weight": 700,
        color: color("--text-strong"),
        "text-background-color": color("--surface"),
        "text-background-opacity": 0.95,
        "text-background-padding": "3px",
        "text-background-shape": "round-rectangle",
        events: "no",
        "z-compound-depth": "top",
        "z-index": 999,
      },
    },
  ];
}

// How long the ring marking where control is takes to move, and to pulse
// once it gets there.
const CURSOR_MOVE = 450;
const CURSOR_PULSE = 220;

// The module graph. Clicking a node focuses it: everything but it and what it
// depends on fades, and the properties sidebar shows what it is. The camera
// stays put.
export default function GraphPage({ workspace, changes, comparison, notes, folder }) {
  const containerRef = useRef(null);
  const graphRef = useRef(null);
  // Each box's label overlay (a crate's or a package's), by box id.
  const labelsRef = useRef(new Map());
  const [query, setQuery] = useState("");
  // Search floats below the top bar while open: Cmd/Ctrl+F opens it, Escape closes it.
  const [searching, setSearching] = useState(false);
  useEffect(() => {
    const open = (event) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.key.toLowerCase() !== "f") return;
      event.preventDefault();
      setSearching(true);
    };
    window.addEventListener("keydown", open, true);
    return () => window.removeEventListener("keydown", open, true);
  }, []);
  // The graph whose initial layout has finished, so focus can be applied to it.
  const [readyGraph, setReadyGraph] = useState(null);
  const [focus, setFocus] = useState(focusFromUrl);
  // A data-flow arrow clicked: what went along it, shown instead of a
  // module's sidebar until something else is clicked or the program runs.
  const [flowPick, setFlowPick] = useState(null);
  // Kept by content: the workspace reloads on every change (a note saved, a
  // file edited), and a new graph is laid out afresh, losing what was moved.
  const elementsJson = useMemo(() => JSON.stringify(graphElements(workspace, changes)), [workspace, changes]);
  const elements = useMemo(() => JSON.parse(elementsJson), [elementsJson]);
  const boxes = useMemo(() => elements.filter((element) => element.data.box).map((element) => element.data), [elements]);
  // A crate or package focused as a whole.
  const group = focusedGroup(workspace, focus);
  // A folded module has no node of its own, so the node showing it is
  // highlighted; the sidebar still shows the folded module.
  const focused = focus && (group ? boxId(group) : shownModule(workspace, focus));
  const debug = useDebugger();
  const { breakpoints, stop, owners } = debug.state;
  useEffect(() => setFlowPick(null), [stop]);
  const debugging = debug.state.status !== "idle";
  // At a stop, the program's instances, or the modules (see InstanceGraph).
  const [view, setView] = useState("instances");
  const [instancePick, setInstancePick] = useState(null);
  const showInstances = debug.state.status === "stopped" && Boolean(stop) && view === "instances";


  // Focus changes are browser history entries, so back steps out of them.
  const focusOn = useCallback((id) => {
    const url = new URL(window.location.href);
    if (id) url.searchParams.set("focus", id);
    else url.searchParams.delete("focus");
    if (url.href !== window.location.href) window.history.pushState(null, "", url);
    setFocus(id);
    setFlowPick(null);
  }, []);

  useEffect(() => {
    // Links from before the other views were removed name one; forget it.
    const url = new URL(window.location.href);
    if (url.searchParams.has("view")) {
      url.searchParams.delete("view");
      window.history.replaceState(window.history.state, "", url);
    }
    const restore = () => setFocus(focusFromUrl());
    window.addEventListener("popstate", restore);
    return () => window.removeEventListener("popstate", restore);
  }, []);

  useEffect(() => {
    if (!focus) return undefined;
    const leave = (event) => {
      if (event.key === "Escape") focusOn(null);
    };
    window.addEventListener("keydown", leave);
    return () => window.removeEventListener("keydown", leave);
  }, [focus, focusOn]);

  useEffect(() => {
    if (!containerRef.current) return undefined;
    const graph = cytoscape({
      container: containerRef.current,
      elements,
      minZoom: 0.15,
      maxZoom: 3,
      wheelSensitivity: 0.18,
      // A left drag on the background neither pans (below) nor selects.
      boxSelectionEnabled: false,
      style: graphStyle(),
      layout: { name: "preset" },
    });
    // A click selects what is under it, not the boxes around it as well.
    graph.on("tap", "node[item]", (event) => {
      event.stopPropagation();
      focusOn(event.target.data("item"));
    });
    // A crate's or package's box focuses it as a whole.
    graph.on("tap", "node[box][language]", (event) => focusOn(event.target.id()));
    graph.on("tap", (event) => {
      if (event.target === graph) focusOn(null);
    });
    // A data-flow arrow shows what went along it; hovered, it says briefly.
    graph.on("tap", "edge.debug-read, edge.debug-write", (event) => {
      event.stopPropagation();
      setFlowPick(event.target.data("flows"));
    });
    graph.on("mouseover", "edge.debug-read, edge.debug-write", (event) => {
      containerRef.current.title = flowSummary(event.target.data("flows"));
    });
    graph.on("mouseout", "edge.debug-read, edge.debug-write", () => {
      containerRef.current.title = "";
    });
    // Dragging with shift held pans, wherever it starts; without it, the left
    // button only moves nodes and boxes, so a box that fills the view can
    // still be dragged. Cytoscape's own panning is off only while the left
    // button is down, since its wheel and trackpad zoom need it on.
    const container = containerRef.current;
    let panFrom = null;
    const pressed = (event) => {
      if (event.button !== 0) return;
      graph.userPanningEnabled(false);
      if (!event.shiftKey) return;
      // Nothing under the pointer moves with the view.
      graph.autoungrabify(true);
      panFrom = { x: event.clientX, y: event.clientY };
    };
    const ended = () => {
      panFrom = null;
      graph.userPanningEnabled(true);
      graph.autoungrabify(false);
    };
    const moved = (event) => {
      if (!panFrom) return;
      // The button was let go where no release reached the page.
      if ((event.buttons & 1) === 0) {
        ended();
        return;
      }
      graph.panBy({ x: event.clientX - panFrom.x, y: event.clientY - panFrom.y });
      panFrom = { x: event.clientX, y: event.clientY };
    };
    const released = (event) => {
      if (event.button === 0) ended();
    };
    // The wheel zooms with shift held too, so zooming between pans needs no
    // letting go. Browsers turn a shifted wheel sideways, and Cytoscape zooms
    // only on vertical movement, so the event reaches it reading as vertical:
    // swapped on the way down, at the stage, since Cytoscape's own listener
    // captures on the container itself and was added first.
    const stage = container.parentElement;
    const wheeled = (event) => {
      if (!event.shiftKey || event.deltaY !== 0 || event.deltaX === 0 || !container.contains(event.target)) return;
      Object.defineProperty(event, "deltaY", { value: event.deltaX });
      Object.defineProperty(event, "deltaX", { value: 0 });
    };
    // Before Cytoscape's own handlers, so a shift press never grabs a node.
    container.addEventListener("mousedown", pressed, true);
    stage.addEventListener("wheel", wheeled, true);
    window.addEventListener("mousemove", moved);
    window.addEventListener("mouseup", released);
    // A release outside the window never arrives; leaving it ends the press.
    window.addEventListener("blur", ended);
    // The debugger's ring and badges stay on their module's node when it
    // moves: dragged, or with the box it is in.
    graph.on("position", "node[item]", (event) => {
      const moved = event.target;
      const box = moved.boundingBox({ includeLabels: false, includeOverlays: false });
      for (const mark of graph.nodes("[follows]")) {
        if (mark.data("follows") !== moved.id()) continue;
        mark.stop(true, true);
        if (mark.id() === "debug-cursor") mark.position({ x: (box.x1 + box.x2) / 2, y: (box.y1 + box.y2) / 2 });
        else mark.position({ x: box.x1 + 4, y: box.y1 + 2 });
      }
    });
    // Keeps the box labels above their boxes while panning, zooming, and animating.
    graph.on("render", () => {
      // Hidden while the graph is hidden for its first layout, and faded with their boxes.
      const laidOut = containerRef.current?.style.visibility !== "hidden";
      for (const [id, label] of labelsRef.current) {
        const box = graph.getElementById(id);
        if (!laidOut || box.empty()) {
          label.style.display = "none";
          continue;
        }
        const bounds = box.renderedBoundingBox({ includeLabels: false });
        label.style.display = "";
        label.style.opacity = box.hasClass("faded") ? 0.15 : 1;
        label.style.transform = `translate(${bounds.x1}px, ${bounds.y1}px) scale(${graph.zoom()}) translateY(calc(-100% - 8px))`;
      }
    });
    graphRef.current = graph;
    // Hidden until laid out and focused, so the unarranged graph never shows.
    containerRef.current.style.visibility = "hidden";
    const initial = graph.layout({ ...layoutOptions, fit: false });
    initial.one("layoutstop", () => {
      if (graphRef.current !== graph) return;
      setReadyGraph(graph);
    });
    initial.run();
    const scheme = window.matchMedia("(prefers-color-scheme: light)");
    const restyle = () => graph.style(graphStyle());
    scheme.addEventListener("change", restyle);
    return () => {
      container.removeEventListener("mousedown", pressed, true);
      stage.removeEventListener("wheel", wheeled, true);
      window.removeEventListener("mousemove", moved);
      window.removeEventListener("mouseup", released);
      window.removeEventListener("blur", ended);
      scheme.removeEventListener("change", restyle);
      graphRef.current = null;
      graph.destroy();
    };
  }, [elements, focusOn]);

  // The debugger's marks on the graph.
  useEffect(() => {
    const graph = graphRef.current;
    if (!graph || readyGraph !== graph) return;
    const node = (id) => (id ? graph.getElementById(debugNode(workspace, id) ?? "") : graph.collection());
    // Not in a batch: Cytoscape leaves elements added in one unstyled (grey).
    (() => {
      graph.elements().removeClass("breakpoint debug-plain debug-hidden debug-new debug-changed debug-deleted debug-off debug-call debug-read debug-write");
      graph.remove("[?debugOnly]");
      // A module's breakpoint, or one of its functions'.
      for (const key of breakpoints) if (!key.startsWith("@")) node(key.split("#")[0]).addClass("breakpoint");
      if (!debugging) return;
      graph.nodes("[change]").addClass("debug-plain");
      graph.elements("[change = 'removed']").addClass("debug-hidden");
      if (!stop) return;
      // The call from `caller` to `callee`, drawn as a line of its own beside
      // any dependency between them, so calls read apart from the graph.
      const call = (caller, callee) => {
        if (caller.empty() || callee.empty() || caller.same(callee)) return graph.collection();
        const id = `debug-${caller.id()}-${callee.id()}`;
        const drawn = graph.getElementById(id);
        if (!drawn.empty()) return drawn;
        return graph.add({ group: "edges", data: { id, source: caller.id(), target: callee.id(), debugOnly: true } });
      };
      // The call stack: each call's arrow numbered with the place on the
      // stack of the module it called, 1 where control is.
      let path = graph.collection();
      const numbers = new Map();
      (stop.stack ?? []).forEach((frame, index) => {
        const at = node(frame.module);
        if (at.empty()) return;
        path = path.union(at);
        const caller = stop.stack[index + 1];
        if (!caller) return;
        const arrow = call(node(caller.module), at);
        if (arrow.empty()) return;
        arrow.addClass("debug-call");
        numbers.set(arrow.id(), [...(numbers.get(arrow.id()) ?? []), index + 1]);
      });
      for (const [id, list] of numbers) graph.getElementById(id).data("number", list.join(", "));
      // Where data went since the last stop (see `Flows` in the lldb
      // adapter): one arrow per pair of nodes and kind, from the module
      // whose data was read, or to the one whose data was changed.
      for (const flow of stop.flows ?? []) {
        const source = node(flow.from);
        const target = node(flow.to);
        if (source.empty() || target.empty() || source.same(target)) continue;
        const id = `flow-${flow.kind}-${source.id()}-${target.id()}`;
        let arrow = graph.getElementById(id);
        if (arrow.empty()) {
          arrow = graph.add({ group: "edges", data: { id, source: source.id(), target: target.id(), debugOnly: true, flows: [] } });
        }
        arrow.data("flows", [...arrow.data("flows"), flow]);
        arrow.addClass(flow.kind === "write" ? "debug-write" : "debug-read");
        path = path.union(source).union(target);
      }
      // The modules that own what changed, coloured as git colours a file,
      // by everything in it: all of it new (the module just appeared),
      // green; all of it deleted (gone), red; any other change, orange.
      const changed = graph.collection();
      for (const [id, rows] of tablesByNode(workspace, stop, owners)) {
        const kinds = new Set(rows.filter((row) => !row.stale).map((row) => row.status));
        if (![...kinds].some((kind) => kind !== "unchanged")) continue;
        const node = graph.getElementById(id);
        changed.merge(node);
        if (kinds.size === 1 && kinds.has("new")) node.addClass("debug-new");
        else if (kinds.size === 1 && kinds.has("deleted")) node.addClass("debug-deleted");
        else node.addClass("debug-changed");
      }
      const off = graph.nodes("[item]").not(path.union(changed));
      off.addClass("debug-off");
      off.connectedEdges().not(".debug-call, .debug-read, .debug-write").addClass("debug-off");
    })();
    // The ring around where control is: it glides from the module it was on
    // to the next, then pulses, so a stop in the same module shows too.
    let cursor = graph.getElementById("debug-cursor");
    const target = stop ? node(stop.module) : graph.collection();
    if (target.empty()) {
      cursor.remove();
      return;
    }
    const here = stop.stack?.[0];
    const label = here ? shortFunction(here.function, here.module) : "";
    const box = target.boundingBox({ includeLabels: false, includeOverlays: false });
    const position = { x: (box.x1 + box.x2) / 2, y: (box.y1 + box.y2) / 2 };
    const size = { width: box.w + 14, height: box.h + 14 };
    const pulse = () => cursor
      .animate({ style: { "border-width": 9 } }, { duration: CURSOR_PULSE })
      .animate({ style: { "border-width": 4 } }, { duration: CURSOR_PULSE });
    if (cursor.empty()) {
      cursor = graph.add({ group: "nodes", data: { id: "debug-cursor", label, follows: target.id() }, position });
      cursor.style(size);
      pulse();
      return;
    }
    cursor.stop(true, true);
    cursor.data({ label, follows: target.id() });
    cursor.animate({ position, style: size }, { duration: CURSOR_MOVE, easing: "ease-in-out-cubic", complete: pulse });
  }, [workspace, breakpoints, debugging, stop, owners, readyGraph]);

  // Before paint, so a page opened already focused never shows the full graph.
  useLayoutEffect(() => {
    const graph = graphRef.current;
    // Until a new graph's first layout finishes, focus waits for it.
    if (!graph || readyGraph !== graph) return;
    // A new graph opens showing all of it; focusing later leaves the camera alone.
    if (graph.scratch("shown") !== true) graph.viewport(fullView(graph));
    graph.scratch("shown", true);
    containerRef.current.style.visibility = "";
    // Shows the box labels, which stay hidden until now (see the render handler).
    graph.emit("render");
    const node = focused ? graph.getElementById(focused) : graph.collection();
    // A box keeps its modules, and what they depend on.
    const own = node.union(node.descendants());
    const kept = own.union(own.successors());
    graph.batch(() => {
      clearFocus(graph);
      if (node.empty()) return;
      node.addClass("focus");
      // While the debugger runs, its dimming (what is off the call stack) is
      // the one that counts; the focused module keeps its outline only.
      if (debugging) return;
      graph.elements().not(kept.union(kept.nodes().ancestors())).not("#debug-cursor").addClass("faded");
    });
  }, [focused, readyGraph, debugging]);

  function search(event) {
    event.preventDefault();
    const normalized = query.trim().toLowerCase();
    if (!normalized || !graphRef.current) return;
    // Folded modules have no node of their own, so search the graph's nodes, by
    // id and by what they show.
    const match = graphRef.current
      .nodes("[item]")
      .filter((node) => ["item", "label"].some((field) => node.data(field)?.toLowerCase().includes(normalized)))[0];
    if (!match) return;
    focusOn(match.data("item"));
    // Brought into view without zooming, as focusing does not move the camera.
    graphRef.current.animate({ center: { eles: match } }, cameraMove);
  }

  return (
    <main className="graph-page">
      <header className="topbar graph-toolbar">
        <a className="brand" href={routes.graph()}>{folder}</a>
        {comparison && <span className="comparison" title="What the change colours compare">changes: <code>{comparison}</code></span>}
        <button className={focus === WORKSPACE ? "toggle toolbar-end active" : "toggle toolbar-end"} type="button" aria-pressed={focus === WORKSPACE} onClick={() => focusOn(focus === WORKSPACE ? null : WORKSPACE)}>Notes</button>
      </header>
      {workspace.warnings.length > 0 && (
        <div className="warning-strip">{workspace.warnings.length} analysis warning(s)</div>
      )}
      <div className="graph-stage">
        {searching && (
          <form className="graph-search" role="search" onSubmit={search}>
            <label className="sr-only" htmlFor="module-search">Find</label>
            <input
              id="module-search"
              autoFocus
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              // Escape closes the search only, not the focus behind it.
              onKeyDown={(event) => {
                if (event.key !== "Escape") return;
                event.stopPropagation();
                setSearching(false);
              }}
              placeholder="Find a module…"
            />
          </form>
        )}
        <div className="graph-canvas" ref={containerRef} aria-label="Module dependency graph" />
        {showInstances && <InstanceGraph stop={stop} picked={instancePick} onPick={setInstancePick} />}
        {boxes.map((box) => (
          <div
            key={box.id}
            className="box-label"
            style={{ display: "none" }}
            ref={(label) => {
              if (label) labelsRef.current.set(box.id, label);
              else labelsRef.current.delete(box.id);
            }}
          >
            <LanguageIcon language={box.language} />
            {box.label}
          </div>
        ))}
        {showInstances ? instancePick && (
          <aside className="properties" aria-label="Instance">
            <button className="properties-close" type="button" aria-label="Close" onClick={() => setInstancePick(null)}>×</button>
            <InstanceSidebar pick={instancePick} stop={stop} debug={debug} />
          </aside>
        ) : flowPick ? (
          <aside className="properties" aria-label="Data flow">
            <button className="properties-close" type="button" aria-label="Close" onClick={() => setFlowPick(null)}>×</button>
            <DataFlowSidebar flows={flowPick} />
          </aside>
        ) : focus && (
          <Properties
            whole={focus === WORKSPACE}
            folder={folder}
            moduleId={group ? null : focus}
            group={group}
            workspace={workspace}
            notes={notes}
            debug={debug}
            onClose={() => focusOn(null)}
          />
        )}
      </div>
      <DebugBar debug={debug} view={view} onView={setView} onSelectModule={(id) => { setView("modules"); focusOn(debugNode(workspace, id) ?? id); }} />
    </main>
  );
}
