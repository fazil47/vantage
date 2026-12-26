import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import cytoscape from "cytoscape";
import elk from "cytoscape-elk";

import { routes, WORKSPACE } from "./api.js";
import LanguageIcon from "./LanguageIcon.jsx";
import DebugBar from "./DebugBar.jsx";
import { debugNode } from "./debugView.js";
import Properties from "./Properties.jsx";
import { FunctionSidebar } from "./DebugSidebar.jsx";
import FunctionView, { staticName, useSignature } from "./FunctionView.jsx";
import ViewSwitch from "./ViewSwitch.jsx";
import { graphGestures } from "./graphGestures.js";
import { useBreakpointHit, useDebugger } from "./useDebugger.js";
import { boxId, boxName, graphElements, placeAfterToggle, shownCrates, shownModule, toggled } from "./graph.js";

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

// Each node (not a box) of `graph`: its middle, size and crate.
function nodePlaces(graph) {
  const places = new Map();
  graph.nodes().forEach((node) => {
    if (node.isParent() || node.id() === "debug-cursor") return;
    const box = node.boundingBox({ includeLabels: false, includeOverlays: false });
    places.set(node.id(), { ...node.position(), w: box.w, h: box.h, crate: node.data("parent") });
  });
  return places;
}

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

// The modules opened in the graph (see `folding`), kept in the address; at
// first none, so the graph starts at its programs, closed (see `shownCrates`).
function openFromUrl() {
  const named = new URLSearchParams(window.location.search).get("open");
  return new Set(named == null ? [] : named.split(",").filter(Boolean));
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
    {
      // The module the sidebar shows: filled, as Files fills its selected
      // row, so it stands apart from outlines (where control is, changes).
      selector: "node[item].focus",
      style: {
        "background-color": color("--accent"),
        "background-opacity": 1,
        color: color("--surface"),
      },
    },
    // A module with a breakpoint in it (one of its functions' or lines').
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
      // A call on the module call stack, while debugging: dashed, apart from
      // the modules' dependency lines, numbered with its place on the stack.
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
      // Where control is, while debugging: a ring over the module's node
      // that glides to the next one on each stop.
      selector: "node#debug-cursor",
      style: {
        shape: "round-rectangle",
        "background-opacity": 0,
        "border-color": color("--accent"),
        "border-width": 4,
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
// stays put. It starts with only the programs (and crates nothing uses),
// closed; double-clicking a node with modules inside opens it a level, or
// closes it again, a crate opened also showing the crates it uses, closed,
// and double-clicking a crate's box closes the crate. Opening and closing
// moves nothing else: only what it adds is placed, beside the node.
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
  // Kept by content: the workspace reloads on every change (a note saved, a
  // file edited), and a new graph is laid out afresh, losing what was moved.
  const [open, setOpenState] = useState(openFromUrl);
  // The node double-clicked to open or close something, with where every
  // node was and the camera, for the next graph to keep them there.
  const anchorRef = useRef(null);
  const toggle = useCallback((id, graph) => {
    anchorRef.current = { id: boxName(id) ?? id, before: nodePlaces(graph), zoom: graph.zoom(), pan: { ...graph.pan() } };
    setOpenState((current) => {
      const toggledOpen = toggled(current, boxName(id) ?? id);
      // A crate no longer shown forgets what of it was open.
      const crates = shownCrates(workspace, toggledOpen);
      const crateOf = (module) => module.split("::")[0];
      const next = new Set([...toggledOpen].filter((module) => crates.has(crateOf(module))));
      const url = new URL(window.location.href);
      url.searchParams.set("open", [...next].join(","));
      window.history.replaceState(window.history.state, "", url);
      return next;
    });
  }, [workspace]);
  const elementsJson = useMemo(() => JSON.stringify(graphElements(workspace, changes, open)), [workspace, changes, open]);
  const elements = useMemo(() => JSON.parse(elementsJson), [elementsJson]);
  const boxes = useMemo(() => elements.filter((element) => element.data.box).map((element) => element.data), [elements]);
  // A crate or package focused as a whole.
  const group = focusedGroup(workspace, focus);
  // A folded module has no node of its own, so the node showing it is
  // highlighted; the sidebar still shows the folded module.
  const focused = focus && (group ? boxId(group) : shownModule(workspace, focus, open));
  const debug = useDebugger();
  const { breakpoints, stop } = debug.state;
  const debugging = debug.state.status !== "idle";
  // The modules or the function view (see FunctionView), as the top bar's
  // switch picks, and the function picked in the modules to show there
  // (`module#name`, as a breakpoint names it); kept in the address.
  const [view, setViewState] = useState(() => {
    const named = new URLSearchParams(window.location.search).get("view");
    return named === "debugger" ? "function" : named ?? "modules";
  });
  const [pickedFunction, setPickedFunctionState] = useState(() => new URLSearchParams(window.location.search).get("function"));
  const remember = (name, value) => {
    const url = new URL(window.location.href);
    if (value) url.searchParams.set(name, value);
    else url.searchParams.delete(name);
    window.history.replaceState(window.history.state, "", url);
  };
  const setView = useCallback((next) => {
    setViewState(next);
    remember("view", next);
  }, []);
  const setPickedFunction = useCallback((key) => {
    setPickedFunctionState(key);
    remember("function", key);
  }, []);
  const openFunction = useCallback((key) => {
    setPickedFunction(key);
    setView("function");
  }, []);
  const [instancePick, setInstancePick] = useState(null);
  // The stack's frame shown, while stopped (the stop stays shown, dimmed,
  // while the program runs on), unless another function was picked.
  const { frame } = debug.state;
  const frameKey = frame && !frame.schedule ? `${frame.module}#${staticName(frame.function)}` : null;
  const liveFrame = debugging && stop && frame && (!pickedFunction || pickedFunction === frameKey) ? frame : null;
  const subject = liveFrame
    ? (frameKey ? { module: frame.module, name: staticName(frame.function) } : null)
    : pickedFunction ? { module: pickedFunction.split("#")[0], name: pickedFunction.split("#").slice(1).join("#") } : null;
  const signature = useSignature(subject?.module, subject?.name);
  // Another function shown (a frame of the stack picked, a new stop, one
  // picked in the modules): its sidebar starts at the function.
  useEffect(() => setInstancePick(null), [frame?.index, frame?.function, pickedFunction]);
  const showFunction = view === "function";
  // A frame of the stack picked: shown, in place of a function picked.
  const showFrame = (index) => {
    if (index === "returned") debug.showReturned();
    else debug.showFrame(index);
    setPickedFunction(null);
  };
  // A breakpoint hit shows it in the function view; the session's end, the
  // modules.
  useBreakpointHit(debug.state, () => {
    setPickedFunction(null);
    setView("function");
  });
  const wasDebugging = useRef(debugging);
  useEffect(() => {
    if (wasDebugging.current && !debugging) setView("modules");
    wasDebugging.current = debugging;
  }, [debugging]);


  // Focus changes are browser history entries, so back steps out of them.
  const focusOn = useCallback((id) => {
    const url = new URL(window.location.href);
    if (id) url.searchParams.set("focus", id);
    else url.searchParams.delete("focus");
    if (url.href !== window.location.href) window.history.pushState(null, "", url);
    setFocus(id);
  }, []);

  useEffect(() => {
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
    // Opening and closing: a node with modules inside, or a crate's box,
    // which closes only.
    graph.on("dbltap", "node[item]", (event) => {
      event.stopPropagation();
      if (event.target.data("opens")) toggle(event.target.id(), graph);
    });
    graph.on("dbltap", "node[box][language]", (event) => {
      if (open.has(boxName(event.target.id()))) toggle(event.target.id(), graph);
    });
    graph.on("tap", (event) => {
      if (event.target === graph) focusOn(null);
    });
    // Shift-drag pans and shift-scroll zooms, as scrolling does (see `graphGestures`).
    const stopGestures = graphGestures(graph, containerRef.current);
    // Cytoscape keeps its container's size until told: the debug bar below
    // comes and goes, and grows with what it says.
    const resized = new ResizeObserver(() => graph.resize());
    resized.observe(containerRef.current);
    // The ring stays on its module's node when it moves: dragged, or with
    // the box it is in.
    graph.on("position", "node[item]", (event) => {
      const cursor = graph.getElementById("debug-cursor");
      if (cursor.empty() || cursor.data("follows") !== event.target.id()) return;
      const box = event.target.boundingBox({ includeLabels: false, includeOverlays: false });
      cursor.stop(true, true);
      cursor.position({ x: (box.x1 + box.x2) / 2, y: (box.y1 + box.y2) / 2 });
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
      // After an opening or closing, what was there stays put, and what is
      // new goes beside the node double-clicked (see `placeAfterToggle`).
      const anchor = anchorRef.current;
      if (anchor) {
        const places = placeAfterToggle(anchor.before, nodePlaces(graph), anchor.id);
        graph.batch(() => {
          for (const [id, place] of places) graph.getElementById(id).position(place);
        });
      }
      setReadyGraph(graph);
    });
    initial.run();
    const scheme = window.matchMedia("(prefers-color-scheme: light)");
    const restyle = () => graph.style(graphStyle());
    scheme.addEventListener("change", restyle);
    return () => {
      stopGestures();
      resized.disconnect();
      scheme.removeEventListener("change", restyle);
      graphRef.current = null;
      graph.destroy();
    };
  }, [elements, focusOn, toggle, open]);

  // The breakpoints' marks on the graph: a band on each module with one.
  useEffect(() => {
    const graph = graphRef.current;
    if (!graph || readyGraph !== graph) return;
    graph.nodes().removeClass("breakpoint");
    for (const key of breakpoints) graph.getElementById(debugNode(workspace, key.split("#")[0], open) ?? "").addClass("breakpoint");
  }, [workspace, breakpoints, readyGraph, open]);

  // The module call stack, while stopped: a dashed arrow from each caller's
  // module to its callee's, numbered with the callee's place on the stack,
  // 1 where control is. Not in a batch: Cytoscape leaves elements added in
  // one unstyled.
  useEffect(() => {
    const graph = graphRef.current;
    if (!graph || readyGraph !== graph) return;
    graph.remove("edge.debug-call");
    const stack = stop?.stack ?? [];
    const node = (id) => graph.getElementById(debugNode(workspace, id, open) ?? "");
    const numbers = new Map();
    stack.forEach((frame, index) => {
      const caller = stack[index + 1];
      if (!caller) return;
      const [from, to] = [node(caller.module), node(frame.module)];
      if (from.empty() || to.empty() || from.same(to)) return;
      const id = `debug-call-${from.id()}-${to.id()}`;
      if (!numbers.has(id)) numbers.set(id, { source: from.id(), target: to.id(), places: [] });
      numbers.get(id).places.push(index + 1);
    });
    for (const [id, { source, target, places }] of numbers) {
      graph.add({ group: "edges", classes: "debug-call", data: { id, source, target, number: places.join(", ") } });
    }
  }, [workspace, stop, readyGraph, open]);

  // Where control is, while debugging: the ring glides from the module it
  // was on to the next, then pulses, so a stop in the same module shows too.
  useEffect(() => {
    const graph = graphRef.current;
    if (!graph || readyGraph !== graph) return;
    let cursor = graph.getElementById("debug-cursor");
    const target = stop?.module ? graph.getElementById(debugNode(workspace, stop.module, open) ?? "") : graph.collection();
    if (target.empty()) {
      cursor.remove();
      return;
    }
    const box = target.boundingBox({ includeLabels: false, includeOverlays: false });
    const position = { x: (box.x1 + box.x2) / 2, y: (box.y1 + box.y2) / 2 };
    const size = { width: box.w + 14, height: box.h + 14 };
    const pulse = () => cursor
      .animate({ style: { "border-width": 9 } }, { duration: CURSOR_PULSE })
      .animate({ style: { "border-width": 4 } }, { duration: CURSOR_PULSE });
    if (cursor.empty()) {
      cursor = graph.add({ group: "nodes", data: { id: "debug-cursor", follows: target.id() }, position });
      cursor.style(size);
      pulse();
      return;
    }
    cursor.stop(true, true);
    cursor.data({ follows: target.id() });
    cursor.animate({ position, style: size }, { duration: CURSOR_MOVE, easing: "ease-in-out-cubic", complete: pulse });
  }, [workspace, stop, readyGraph, open]);

  // Before paint, so a page opened already focused never shows the full graph.
  useLayoutEffect(() => {
    const graph = graphRef.current;
    // Until a new graph's first layout finishes, focus waits for it.
    if (!graph || readyGraph !== graph) return;
    // A new graph opens showing all of it, or after an opening or closing,
    // with the camera where it was, as are the nodes; focusing later leaves
    // the camera alone.
    if (graph.scratch("shown") !== true) {
      const anchor = anchorRef.current;
      anchorRef.current = null;
      graph.viewport(anchor ? { zoom: anchor.zoom, pan: anchor.pan } : fullView(graph));
    }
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
      graph.elements().not(kept.union(kept.nodes().ancestors())).not("#debug-cursor").addClass("faded");
    });
  }, [focused, readyGraph]);

  function search(event) {
    event.preventDefault();
    const normalized = query.trim().toLowerCase();
    if (!normalized || !graphRef.current) return;
    // Every module, by id and by name: one without a node of its own (folded,
    // or in a module closed) is focused on the node showing it; one in a
    // crate not shown, in the sidebar alone.
    const found = workspace.modules.find((module) => [module.id, module.name].some((field) => field.toLowerCase().includes(normalized)));
    if (!found) return;
    focusOn(found.id);
    const match = graphRef.current.getElementById(shownModule(workspace, found.id, open));
    if (match.empty()) return;
    // Brought into view without zooming, as focusing does not move the camera.
    graphRef.current.animate({ center: { eles: match } }, cameraMove);
  }

  return (
    <main className="graph-page">
      <header className="topbar graph-toolbar">
        <a className="brand" href={routes.graph()}>{folder}</a>
        <ViewSwitch current={showFunction ? "function" : "modules"} onSelect={setView} />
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
        {showFunction && (
          <FunctionView debug={debug} frame={liveFrame} subject={subject} signature={signature} picked={instancePick}
            onPick={setInstancePick} onFrame={showFrame} running={Boolean(liveFrame) && debug.state.status !== "stopped"} />
        )}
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
            {/* A program, which its sidebar can debug. */}
            {workspace.programs?.includes(box.label) && <span className="box-program" title="A program"><svg viewBox="0 0 7 8" aria-hidden="true"><path d="M0 0 7 4 0 8z" /></svg>program</span>}
          </div>
        ))}
        {showFunction ? (subject || liveFrame) && (
          // The function, until something else of the view is picked.
          <aside className="properties" aria-label="Instance">
            {instancePick && instancePick !== "function" && (
              <button className="properties-close" type="button" aria-label="Back to the function" onClick={() => setInstancePick(null)}>×</button>
            )}
            <FunctionSidebar key={instancePick ?? "function"} pick={instancePick ?? "function"} debug={debug} workspace={workspace}
              frame={liveFrame} subject={subject} signature={signature} />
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
            onOpenFunction={openFunction}
            onClose={() => focusOn(null)}
          />
        )}
      </div>
      <DebugBar debug={debug} stepping={showFunction && Boolean(liveFrame)} onSelectModule={(id) => {
        // In the function view, the function control is in; in the
        // modules, its module, focused.
        if (showFunction) {
          const top = stop?.frames?.[0];
          if (top) showFrame(top.index);
          setInstancePick(null);
        } else focusOn(debugNode(workspace, id, open) ?? id);
      }} />
    </main>
  );
}
