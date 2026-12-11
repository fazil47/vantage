import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import cytoscape from "cytoscape";
import elk from "cytoscape-elk";

import { routes, WORKSPACE } from "./api.js";
import LanguageIcon from "./LanguageIcon.jsx";
import DebugBar from "./DebugBar.jsx";
import DebugTables, { TABLE_NODE } from "./DebugTables.jsx";
import { changesByNode, debugNode } from "./debugView.js";
import Properties from "./Properties.jsx";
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
      // While debugging, a module's node holds its table (see DebugTables),
      // its name along the top.
      selector: "node.debug-table",
      style: {
        width: TABLE_NODE.width,
        height: TABLE_NODE.height,
        padding: "0px",
        "text-valign": "top",
        "text-margin-y": 26,
      },
    },
    {
      selector: "node.debug-plain",
      style: { "border-color": color("--border-hover"), "border-width": 1, "background-color": color("--button"), "background-opacity": 1, "border-opacity": 1 },
    },
    {
      selector: ".debug-hidden",
      style: { display: "none" },
    },
    {
      selector: "node.debug-changed",
      style: { "border-color": color("--git-modified"), "border-width": 2, "background-color": color("--git-modified-bg") },
    },
    {
      selector: "node.breakpoint",
      style: { "border-color": color("--error"), "border-width": 3, "border-style": "solid" },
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
      selector: "edge.debug-call, edge.debug-step",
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
      // The call control just went along, down it or back up it.
      selector: "edge.debug-step",
      style: {
        "line-color": color("--accent"),
        "target-arrow-color": color("--accent"),
        width: 5,
        "line-style": "dashed",
        "line-dash-pattern": [10, 6],
        opacity: 1,
        "z-index": 998,
      },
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
  const debugging = debug.state.status !== "idle";
  // The row of a module's table the sidebar shows in full.
  const [selectedRow, setSelectedRow] = useState(null);

  // While debugging, every module's node holds its table: the graph is laid
  // out again for their size when a run starts and ends, and kept as it is
  // in between, so stops do not move it.
  useEffect(() => {
    const graph = graphRef.current;
    if (!graph || readyGraph !== graph) return;
    const modules = graph.nodes("[item]");
    if (modules.hasClass("debug-table") === debugging) return;
    if (debugging) modules.addClass("debug-table");
    else modules.removeClass("debug-table");
    const layout = graph.layout({ ...layoutOptions, fit: false });
    // The tables are read at full size: while debugging, the camera starts
    // there, on the whole graph only when it is done.
    layout.one("layoutstop", () => {
      if (debugging) graph.zoom(1);
      else graph.viewport(fullView(graph));
      graph.emit("debug-laid-out");
    });
    layout.run();
  }, [debugging, readyGraph]);

  // Where control is stays in view, at a size its table can be read.
  const stopModule = debug.state.stop?.module;
  useEffect(() => {
    const graph = graphRef.current;
    if (!graph || readyGraph !== graph || !stopModule) return undefined;
    const follow = () => {
      const node = graph.getElementById(debugNode(workspace, stopModule) ?? "");
      if (node.empty()) return;
      const box = node.renderedBoundingBox();
      const seen = box.x1 >= 0 && box.y1 >= 0 && box.x2 <= graph.width() && box.y2 <= graph.height();
      if (seen && graph.zoom() >= 0.8) return;
      graph.animate({ center: { eles: node }, zoom: Math.max(graph.zoom(), 1) }, cameraMove);
    };
    follow();
    graph.on("debug-laid-out", follow);
    return () => graph.off("debug-laid-out", follow);
  }, [stopModule, readyGraph, workspace]);

  // Focus changes are browser history entries, so back steps out of them.
  const focusOn = useCallback((id) => {
    const url = new URL(window.location.href);
    if (id) url.searchParams.set("focus", id);
    else url.searchParams.delete("focus");
    if (url.href !== window.location.href) window.history.pushState(null, "", url);
    setFocus(id);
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
    const step = graph.collection();
    // Not in a batch: Cytoscape leaves elements added in one unstyled (grey).
    (() => {
      graph.elements().removeClass("breakpoint debug-plain debug-hidden debug-changed debug-off debug-call debug-step");
      graph.remove("[?debugOnly]");
      for (const module of breakpoints) node(module).addClass("breakpoint");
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
      // The call just crossed: down it from `from`, or back up it.
      const from = node(stop.from);
      const here = node(stop.module);
      step.merge(stop.crossing === "up" ? call(here, from) : call(from, here));
      step.removeClass("debug-call").addClass("debug-step");
      // The modules that own what changed.
      const changed = graph.collection();
      for (const id of changesByNode(workspace, stop, owners).keys()) changed.merge(graph.getElementById(id));
      changed.addClass("debug-changed");
      const off = graph.nodes("[item]").not(path.union(from).union(changed));
      off.addClass("debug-off");
      off.connectedEdges().not(".debug-call, .debug-step").addClass("debug-off");
    })();
    // The crossed call's dashes run the way control went, for a moment.
    if (!step.empty()) {
      step.style("line-dash-offset", 0);
      step.animate({ style: { "line-dash-offset": -96 } }, { duration: 1400, complete: () => step.removeStyle("line-dash-offset") });
    }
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
        {debugging && (
          <DebugTables
            graph={readyGraph}
            workspace={workspace}
            stop={debug.state.stop}
            owners={debug.state.owners}
            selected={selectedRow}
            textures={debug.state.textures}
            readTexture={debug.readTexture}
            onSelect={(node, row) => {
              setSelectedRow(row);
              if (focus !== node) focusOn(node);
            }}
          />
        )}
        {focus && (
          <Properties
            whole={focus === WORKSPACE}
            folder={folder}
            moduleId={group ? null : focus}
            group={group}
            workspace={workspace}
            notes={notes}
            debug={debug}
            selectedRow={selectedRow}
            onClose={() => focusOn(null)}
          />
        )}
      </div>
      <DebugBar debug={debug} onSelectModule={(id) => focusOn(debugNode(workspace, id) ?? id)} />
    </main>
  );
}
