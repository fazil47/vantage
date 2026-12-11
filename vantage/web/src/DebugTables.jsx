// While debugging, each module's node holds a table of what it has: its
// values and GPU resources, in bands of what is new since the last stop,
// modified, unchanged, and deleted. Drawn over the graph's canvas, following
// each node as the graph pans and zooms.
import { useEffect, useMemo, useRef } from "react";

import { debugNode } from "./debugView.js";
import { resourceName, resourceSize, TextureImage } from "./GpuView.jsx";

// A node's size while it holds a table, and where the table sits in it, in
// the graph's units.
export const TABLE_NODE = { width: 340, height: 250 };
const TABLE = { left: 10, top: 34, width: 320, height: 206 };

// How large a texture's thumbnail is read, on its longer side, and how
// many are read at each stop.
export const THUMBNAIL = 64;
const MAX_THUMBNAILS = 24;

const BANDS = [
  ["new", "New"],
  ["modified", "Modified"],
  ["unchanged", "Unchanged"],
  ["deleted", "Deleted"],
];

// Every node's rows at a stop: the values the adapter found for each module
// (see `Values` in `server/debugger/adapter.py`), and the GPU resources each
// module made, marked by what the step did to them.
export function tablesByNode(workspace, stop, owners) {
  const byNode = new Map();
  if (!stop) return byNode;
  const add = (module, row) => {
    const node = module && debugNode(workspace, module);
    if (!node) return;
    if (!byNode.has(node)) byNode.set(node, []);
    byNode.get(node).push(row);
  };
  for (const rows of Object.values(stop.modules ?? {})) {
    for (const row of rows) add(row.module, { ...row, kind: "value" });
  }
  const gpu = stop.gpu;
  if (gpu) {
    const step = gpu.step ?? { created: [], modified: [], possibly: [], destroyed: [] };
    const owner = (id, resource) => owners[id] ?? resource?.module ?? stop.from;
    for (const [id, resource] of Object.entries(gpu.resources ?? {})) {
      const status = step.created.includes(id) ? "new" : step.modified.includes(id) ? "modified" : "unchanged";
      add(owner(id, resource), { key: id, kind: "gpu", id, status, group: resource.group, name: resourceName(gpu.resources, id), type: resource.kind, value: resourceSize(resource) });
    }
    for (const resource of step.destroyed) {
      add(owner(resource.id, resource), {
        key: resource.id, kind: "gpu", id: resource.id, status: "deleted",
        name: resourceName({ [resource.id]: resource }, resource.id), type: resource.kind, value: resourceSize(resource),
      });
    }
  }
  return byNode;
}

// A band's rows, with those a plugin grouped (wgpu's own resources, say)
// folded into a row per group.
function folded(rows) {
  const groups = new Map();
  const shown = [];
  for (const row of rows) {
    if (!row.group) shown.push(row);
    else groups.set(row.group, [...(groups.get(row.group) ?? []), row]);
  }
  for (const [group, members] of groups) {
    shown.push({ key: `group:${group}`, kind: "group", name: group, type: "", value: `${members.length}`, status: members[0].status });
  }
  return shown;
}

function Band({ status, label, rows: all, selected, onSelect, thumbnails }) {
  const rows = folded(all);
  if (!rows.length) return null;
  return (
    <section className={`debug-band ${status}`}>
      <header>{label} <span>{rows.length}</span></header>
      <div className="debug-band-rows">
        {rows.map((row) => (
          <button
            key={row.key}
            type="button"
            className={selected === row.key ? "debug-row selected" : "debug-row"}
            onClick={() => row.kind !== "group" && onSelect(row)}
            title={`${row.name}: ${row.type}`}
          >
            <span className="debug-cell">{row.name}</span>
            <span className="debug-cell">
              {thumbnails[`${row.id} thumbnail`] && !thumbnails[`${row.id} thumbnail`].error && <TextureImage texture={thumbnails[`${row.id} thumbnail`]} />}
              {row.status === "modified" && row.before != null ? `${row.before} → ${row.value}` : row.value}
            </span>
          </button>
        ))}
      </div>
    </section>
  );
}

export default function DebugTables({ graph, workspace, stop, owners, selected, onSelect, textures, readTexture }) {
  const refs = useRef(new Map());
  const tables = useMemo(() => tablesByNode(workspace, stop, owners), [workspace, stop, owners]);

  // Thumbnails of the tables' textures, read afresh at each stop: the
  // changed ones first.
  const wanted = useMemo(() => {
    const rows = [...tables.values()].flat().filter((row) => row.kind === "gpu" && row.type === "texture" && row.status !== "deleted" && !row.group
      && !stop?.gpu?.resources?.[row.id]?.framebufferOnly);
    const order = { modified: 0, new: 1, unchanged: 2 };
    return rows.sort((a, b) => order[a.status] - order[b.status]).slice(0, MAX_THUMBNAILS).map((row) => row.id).join(",");
  }, [tables, stop]);
  useEffect(() => {
    if (!wanted) return;
    for (const id of wanted.split(",")) readTexture(id, false, THUMBNAIL);
  }, [wanted, stop, readTexture]);

  // Each table over its node, scaled with the graph.
  useEffect(() => {
    if (!graph) return undefined;
    const place = () => {
      const zoom = graph.zoom();
      for (const [id, element] of refs.current) {
        const node = graph.getElementById(id);
        if (node.empty() || !node.hasClass("debug-table")) {
          element.style.display = "none";
          continue;
        }
        const box = node.renderedBoundingBox({ includeLabels: false, includeOverlays: false });
        element.style.display = "";
        element.style.opacity = node.hasClass("debug-off") ? 0.35 : 1;
        element.style.transform = `translate(${box.x1 + TABLE.left * zoom}px, ${box.y1 + TABLE.top * zoom}px) scale(${zoom})`;
      }
    };
    graph.on("render", place);
    place();
    return () => graph.off("render", place);
  }, [graph, tables]);

  // Every module's node has its table, an empty one saying so.
  const nodes = graph ? graph.nodes("[item]").map((node) => node.id()) : [];
  return nodes.map((node) => [node, tables.get(node) ?? []]).map(([node, rows]) => (
    <div
      key={node}
      className="debug-table"
      style={{ display: "none", width: TABLE.width, height: TABLE.height }}
      ref={(element) => {
        if (element) refs.current.set(node, element);
        else refs.current.delete(node);
      }}
      // Scrolling a band scrolls it, not the graph.
      onWheel={(event) => event.stopPropagation()}
    >
      {rows.length === 0 && <p className="debug-table-empty">{stop ? "Nothing of this module's seen at this stop." : "Running: this fills in at the next stop."}</p>}
      {BANDS.map(([status, label]) => (
        <Band key={status} status={status} label={label} rows={rows.filter((row) => row.status === status)} selected={selected?.key}
          onSelect={(row) => onSelect(node, row)} thumbnails={textures} />
      ))}
    </div>
  ));
}
