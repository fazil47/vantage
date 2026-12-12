// The instance graph, shown while the debugger is stopped (see
// `instanceGraph`): a node per type and holders, stacked with its count, in
// the box of the module or library defining the type; what holds what; and
// the call stack through the instances its methods run on; and where data
// went since the last stop. Clicking a node shows its instances; an arrow,
// what went along it.
import { useEffect, useMemo, useRef } from "react";
import cytoscape from "cytoscape";
import elk from "cytoscape-elk";

import { graphGestures } from "./graphGestures.js";
import { instanceGraph } from "./instanceGraph.js";

cytoscape.use(elk);

const layout = {
  name: "elk",
  nodeDimensionsIncludeLabels: true,
  fit: false,
  padding: 48,
  animate: false,
  elk: {
    algorithm: "layered",
    "elk.direction": "RIGHT",
    "elk.hierarchyHandling": "INCLUDE_CHILDREN",
    "elk.layered.spacing.nodeNodeBetweenLayers": "64",
    "elk.spacing.nodeNode": "40",
  },
  nodeLayoutOptions: (node) => (node.isParent() ? { "elk.padding": "[top=44,left=24,bottom=24,right=24]" } : {}),
};

const labelWidth = (node) => 7.3 * Math.max(...node.data("label").split("\n").map((line) => line.length));

function style() {
  const styles = getComputedStyle(document.documentElement);
  const color = (name) => styles.getPropertyValue(name).trim();
  const mono = "IBM Plex Mono, ui-monospace, monospace";
  return [
    { selector: "core", style: { "active-bg-opacity": 0 } },
    {
      selector: "node[group], node[frame]",
      style: {
        shape: "round-rectangle", width: labelWidth, height: 30, padding: "12px", label: "data(label)",
        "font-family": mono, "font-size": 12, "font-weight": 600, color: color("--text"),
        "text-valign": "center", "text-halign": "center",
        "background-color": color("--button"), "border-color": color("--border-hover"), "border-width": 1,
      },
    },
    // A stack of instances: a second outline behind it.
    { selector: "node[group][label *= '×']", style: { "outline-width": 3, "outline-color": color("--border-hover"), "outline-offset": 3, "outline-opacity": 0.6 } },
    { selector: "node[frame]", style: { "border-style": "dashed", "background-color": color("--surface-hover") } },
    { selector: "node[?container]", style: { "background-color": color("--surface-hover") } },
    { selector: "node[status = 'new']", style: { "border-color": color("--git-added"), "border-width": 2, "background-color": color("--git-added-bg") } },
    { selector: "node[status = 'changed']", style: { "border-color": color("--git-modified"), "border-width": 2, "background-color": color("--git-modified-bg") } },
    {
      selector: "node[?box]",
      style: {
        shape: "round-rectangle", padding: "20px", label: "data(label)", "text-valign": "top", "text-halign": "center",
        "text-margin-y": -6, "font-family": mono, "font-size": 11, color: color("--text-faint"),
        "background-color": color("--surface"), "background-opacity": 0.6, "border-color": color("--border-strong"), "border-width": 1,
      },
    },
    { selector: "node.here", style: { "border-color": color("--accent"), "border-width": 4 } },
    { selector: "node.picked", style: { "underlay-color": color("--accent"), "underlay-opacity": 0.18, "underlay-padding": 6 } },
    {
      selector: "edge[?holds]",
      style: {
        width: 1.5, "line-color": color("--border-hover"), "target-arrow-color": color("--text-faint"),
        "target-arrow-shape": "triangle", "curve-style": "bezier", opacity: 0.8,
      },
    },
    {
      // Where data went since the last stop: dotted, read (blue) or
      // changed (purple).
      selector: "edge[flow]",
      style: {
        width: 2.5, "line-style": "dotted", "curve-style": "bezier", "target-arrow-shape": "triangle", opacity: 0.9, "z-index": 9,
      },
    },
    { selector: "edge[flow = 'read']", style: { "line-color": color("--flow-read"), "target-arrow-color": color("--flow-read") } },
    { selector: "edge[flow = 'write']", style: { "line-color": color("--flow-write"), "target-arrow-color": color("--flow-write") } },
    { selector: "edge.picked", style: { width: 4 } },
    {
      selector: "edge[?call]",
      style: {
        width: 2.5, "line-color": color("--accent"), "target-arrow-color": color("--accent"), "target-arrow-shape": "triangle",
        "line-style": "dashed", "line-dash-pattern": [6, 5], "curve-style": "bezier", label: "data(number)",
        "font-family": mono, "font-size": 13, "font-weight": 700, color: color("--surface"),
        "text-background-color": color("--accent"), "text-background-opacity": 1, "text-background-padding": "3px",
        "text-background-shape": "round-rectangle", "z-index": 10,
      },
    },
  ];
}

export default function InstanceGraph({ stop, picked, onPick, running }) {
  const containerRef = useRef(null);
  const graphRef = useRef(null);
  const { elements, here } = useMemo(() => instanceGraph(stop), [stop]);

  useEffect(() => {
    const graph = cytoscape({
      container: containerRef.current, elements: [], style: style(), minZoom: 0.1, maxZoom: 3,
      // As the module graph's, so both zoom alike.
      wheelSensitivity: 0.18, boxSelectionEnabled: false,
    });
    graph.on("tap", "node[group], node[frame], edge[flow]", (event) => {
      // Not on to the box around it.
      event.stopPropagation();
      onPick(event.target.id());
    });
    // A module's box: the module's own sidebar.
    graph.on("tap", "node[?box]", (event) => onPick(`module:${event.target.data("label")}`));
    graph.on("tap", (event) => {
      if (event.target === graph) onPick(null);
    });
    // Shift-drag pans and shift-scroll zooms, as on the module graph.
    const stopGestures = graphGestures(graph, containerRef.current);
    // Cytoscape keeps its container's size until told: the debug bar below
    // grows and shrinks with what it says (running, stopped).
    const resized = new ResizeObserver(() => graph.resize());
    resized.observe(containerRef.current);
    graphRef.current = graph;
    return () => {
      stopGestures();
      resized.disconnect();
      graphRef.current = null;
      graph.destroy();
    };
    // onPick is a state setter, the same all along.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Each stop's graph, without moving what is drawn: what stayed keeps
  // its place, and what went leaves its gap. What came is laid out on its
  // own and put to the right of the rest, as the stack grows from the entry
  // point on the left; one in a module whose box is drawn goes in another
  // box of that module beside it, so the drawn one keeps its size. The view
  // fits the graph the first time only.
  useEffect(() => {
    const graph = graphRef.current;
    if (!graph) return;
    const ids = new Set(elements.map((element) => element.data.id));
    const leaves = (collection) => collection.nodes().filter((node) => !node.data("box"));
    const drawn = leaves(graph).length;
    // A module's other boxes are the page's own: kept while they hold any.
    graph.remove(graph.elements().filter((element) => !ids.has(element.id()) && !element.data("continues")));
    // Most of it gone (as values move to where they live, early in a run),
    // there is nothing to keep one's bearings by: drawn afresh instead.
    if (leaves(graph).length < drawn / 2) graph.elements().remove();
    for (const element of elements) {
      const existing = graph.getElementById(element.data.id);
      // Its box is where it was put, whatever box its module's is.
      if (existing.empty()) continue;
      const { parent: _box, ...data } = element.data;
      existing.data(data);
    }
    const first = graph.nodes().empty();
    const added = elements.filter((element) => graph.getElementById(element.data.id).empty());
    const counter = (graph.scratch("boxes") ?? 0) + 1;
    graph.scratch("boxes", counter);
    const others = new Map();
    const nodes = added.filter((element) => !element.data.source).map((element) => {
      const parent = element.data.parent;
      if (first || !parent || graph.getElementById(parent).empty()) return element;
      if (!others.has(parent)) {
        others.set(parent, { data: { id: `${parent}~${counter}`, label: graph.getElementById(parent).data("label"), box: true, continues: parent } });
      }
      return { ...element, data: { ...element.data, parent: others.get(parent).data.id } };
    });
    const before = graph.nodes().boundingBox();
    const fresh = graph.add([...others.values(), ...nodes]).union(graph.add(added.filter((element) => element.data.source)));
    graph.nodes("[?box]").filter((box) => box.children().empty()).remove();
    graph.nodes().removeClass("here");
    if (here) graph.getElementById(here).addClass("here");
    const placed = fresh.nodes().filter((node) => node.inside());
    if (placed.empty()) return;
    // Laid out among themselves, with the edges between them only.
    const among = placed.union(placed.edgesWith(placed));
    const run = (first ? graph.elements() : among).layout(layout);
    run.one("layoutstop", () => {
      if (first) {
        // Once the boxes have taken their children's new places.
        requestAnimationFrame(() => graph.fit(undefined, 48));
        return;
      }
      const box = placed.boundingBox();
      const shift = { x: before.x2 + 140 - box.x1, y: before.y1 - box.y1 };
      placed.filter((node) => !node.isParent()).shift(shift);
    });
    run.run();
  }, [elements, here]);

  useEffect(() => {
    const graph = graphRef.current;
    if (!graph) return;
    graph.elements().removeClass("picked");
    if (picked) graph.getElementById(picked).addClass("picked");
  }, [picked, elements]);

  return <div className={running ? "graph-canvas instance-canvas running" : "graph-canvas instance-canvas"} ref={containerRef} aria-label="Instance graph" />;
}
