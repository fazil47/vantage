// A module's table while debugging, in its sidebar: what it has, its values
// and GPU resources, in bands of what is new since the last stop, modified,
// unchanged, and deleted, a row each, name and value.

import { debugNode } from "./debugView.js";
import { instanceName } from "./instanceGraph.js";
import { resourceName, resourceSize, TextureImage } from "./GpuView.jsx";

// How large a texture's thumbnail is read, on its longer side, and how
// many are read at each stop.
export const THUMBNAIL = 64;
export const MAX_THUMBNAILS = 12;

const BANDS = [
  ["new", "New"],
  ["modified", "Modified"],
  ["unchanged", "Unchanged"],
  ["deleted", "Deleted"],
];

// Every node's rows at a stop: the values the adapter found for each module
// (the instances of its types, see `Values` in `server/debugger/lldb/adapter.py`), and the GPU resources each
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
  // The instances of each module's types (a library container, such as a
  // bevy World, is no module's).
  for (const row of stop.instances ?? []) add(row.module, { ...row, kind: "value", ...instanceText(row) });
  const gpu = stop.gpu;
  if (gpu) {
    const step = { created: [], modified: [], pending: [], possibly: [], destroyed: [], ...gpu.step };
    // Its maker, as the plugin found it; else whoever first wrote it.
    const owner = (id, resource) => resource?.module ?? owners[id] ?? stop.from;
    for (const [id, resource] of Object.entries(gpu.resources ?? {})) {
      // One a plugin keeps for itself, such as a copy it shows as a view of
      // another resource.
      if (resource.hidden) continue;
      add(owner(id, resource), gpuRow(gpu, id));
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

// An instance's row text: its own value if it has one (an enum's), else
// what changed in it, or how many fields it has; a struct's own text is
// not read (see `Values` in the adapter), its fields are.
export function instanceText(row) {
  if (row.value) return {};
  const fields = Object.keys(row.parts ?? {}).length;
  const changed = row.changes?.length ?? 0;
  const value = changed
    ? `${changed} field${changed === 1 ? "" : "s"} changed`
    : fields ? `${fields} field${fields === 1 ? "" : "s"}` : "";
  return { value, before: null };
}

// A GPU resource's row at a stop, marked by what the step did to it.
export function gpuRow(gpu, id) {
  const step = { created: [], modified: [], pending: [], ...gpu.step };
  const resource = gpu.resources[id];
  // Written by commands the GPU has not run yet: modified, but nothing to
  // show of it until it has.
  const pending = step.pending.includes(id);
  const status = step.created.includes(id) ? "new" : pending || step.modified.includes(id) ? "modified" : "unchanged";
  // Its image: itself, or when it cannot be read, its first view.
  const image = pending ? null : resource.standIn?.texture ?? (resource.unreadable ? null : id);
  const value = pending ? `${resourceSize(resource)} · the GPU hasn't run it yet` : resourceSize(resource);
  return { key: id, kind: "gpu", id, image, status, pending, group: resource.group, name: resourceName(gpu.resources, id), type: resource.kind, value };
}

// The rows of some instances (a node of the instance graph's): each
// instance, and each GPU resource one of them holds.
export function instanceRows(stop, instances) {
  const rows = instances.map((row) => {
    // By where it was found, and in which function's variable.
    const { name, function: owner } = instanceName(row);
    return { ...row, kind: "value", ...instanceText(row), name: owner ? `${name} (in ${owner})` : name };
  });
  const resources = stop?.gpu?.resources ?? {};
  for (const id of new Set(instances.flatMap((instance) => instance.gpu ?? []))) {
    if (resources[id] && !resources[id].hidden) rows.push(gpuRow(stop.gpu, id));
  }
  return rows;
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
            <span className="debug-cell">{row.kind === "value" ? <><b>{shortType(row.type)}</b> {row.name}</> : row.name}</span>
            <span className="debug-cell">
              {thumbnails[`${row.image} thumbnail`] && !thumbnails[`${row.image} thumbnail`].error && <TextureImage texture={thumbnails[`${row.image} thumbnail`]} />}
              {row.status === "modified" && row.before != null ? `${row.before} → ${row.value}` : row.value}
            </span>
          </button>
        ))}
      </div>
    </section>
  );
}

// A type's own name, without its path or generic arguments:
// `renderer_wgpu::render_graph::color_pass::ColorPipeline` reads
// `ColorPipeline`.
export function shortType(type) {
  const outer = (type ?? "").split("<")[0].replace(/[*&\s]+$/, "");
  return outer.split("::").pop();
}

// The table: each band that has rows, a row each, picked rows open in the
// sidebar below it.
export default function ModuleTable({ rows, running, selected, onSelect, thumbnails }) {
  if (!rows.length) {
    return <p className="empty-copy">{running ? "Running: this fills in at the next stop." : "Nothing of this module's seen at this stop."}</p>;
  }
  return (
    <div className="debug-table">
      {BANDS.map(([status, label]) => (
        <Band key={status} status={status} label={label} rows={rows.filter((row) => row.status === status)} selected={selected?.key}
          onSelect={onSelect} thumbnails={thumbnails} />
      ))}
    </div>
  );
}
