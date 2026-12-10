// What a debugger stop means for each module of the graph: which modules
// own the values and GPU resources that changed, and so light up.
import { written } from "./GpuView.jsx";
import { shownModule } from "./graph.js";

// The node showing module `id` in the graph: its own, the one it is folded
// into, or for code that is no module of the graph (`tests` inside a module),
// the nearest module around it.
export function debugNode(workspace, id) {
  const ids = new Set(workspace.modules.map((module) => module.id));
  let current = id;
  while (current && !ids.has(current)) {
    const at = current.lastIndexOf("::");
    current = at < 0 ? null : current.slice(0, at);
  }
  return current ? shownModule(workspace, current) : null;
}

// The workspace module that defines a type, from the type's name as lldb
// gives it: `shapes::Profile` is `shapes`'s. In a type of the standard library
// or a dependency, such as `alloc::vec::Vec<shapes::Point>`, the first of the
// workspace's types inside it counts. Null when none is the workspace's.
export function typeOwner(type, moduleIds) {
  for (const [path] of (type ?? "").matchAll(/[A-Za-z_]\w*(?:::[A-Za-z_]\w*)+/g)) {
    const segments = path.split("::");
    // Without the type's own name, the longest path that is a module.
    for (let end = segments.length - 1; end > 0; end -= 1) {
      const module = segments.slice(0, end).join("::");
      if (moduleIds.has(module)) return module;
    }
  }
  return null;
}

// The ids of the resources a step's GPU calls name, created or used: a
// resource is its creator's, or failing that, its first user's.
function namedResources(gpu) {
  const created = [];
  const used = [];
  for (const call of gpu?.calls ?? []) {
    if (call.op === "new texture" || call.op === "new buffer") created.push(call.id);
    for (const attachment of call.attachments ?? []) used.push(attachment.texture.id);
    if (call.op === "copy") used.push(call.from, call.to);
    if (call.op === "write texture") used.push(call.id);
    if (call.frame) used.push(call.frame.id);
  }
  return { created, used: used.filter(Boolean) };
}

// `owners` (resource id to module) with the resources of a stop's step: the
// step's work was the module control left's, `from`.
export function withGpuOwners(owners, stop) {
  const module = stop.from ?? stop.module;
  if (!module || !stop.gpu) return owners;
  const { created, used } = namedResources(stop.gpu);
  const next = { ...owners };
  for (const id of created) next[id] = module;
  for (const id of used) next[id] ??= module;
  return next;
}

// What a stop changed, by the module each change is shown on: a value's,
// the module that defines its type (or else the module that changed it); a
// GPU resource's, the module that made it. Keyed by graph node.
export function changesByNode(workspace, stop, owners) {
  const byNode = new Map();
  if (!stop) return byNode;
  const moduleIds = new Set(workspace.modules.map((module) => module.id));
  const entry = (module) => {
    const node = debugNode(workspace, module);
    if (!node) return null;
    if (!byNode.has(node)) byNode.set(node, { values: [], textures: [] });
    return byNode.get(node);
  };
  for (const change of stop.changed ?? []) {
    entry(typeOwner(change.after?.type, moduleIds) ?? stop.from)?.values.push(change);
  }
  for (const id of written(stop.gpu)) entry(owners[id] ?? stop.from)?.textures.push(id);
  return byNode;
}
