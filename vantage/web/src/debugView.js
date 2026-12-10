// What a debugger stop means for each module of the graph: which modules
// own the values and GPU resources that changed, and so light up.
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

// The module that made resource `id`: the recorder's answer (the workspace
// function on the stack when it was made), else the module control left at
// the stop, whose step's work it was.
function maker(stop, id) {
  return stop.gpu?.resources?.[id]?.module ?? stop.from ?? stop.module;
}

// `owners` (resource id to module) with the resources of a stop's step: each
// one made, its maker's; one only written keeps its owner, or else is its
// maker's too.
export function withGpuOwners(owners, stop) {
  const step = stop.gpu?.step;
  if (!step) return owners;
  const next = { ...owners };
  for (const id of step.created) next[id] = maker(stop, id);
  for (const id of [...step.modified, ...step.possibly]) next[id] ??= maker(stop, id);
  return next;
}

// What a stop changed, by the graph node of the module each change is
// shown on: a value's, the module that defines its type (or else the module
// that changed it); a GPU resource's, the module that made it.
export function changesByNode(workspace, stop, owners) {
  const byNode = new Map();
  if (!stop) return byNode;
  const moduleIds = new Set(workspace.modules.map((module) => module.id));
  const entry = (module) => {
    const node = debugNode(workspace, module);
    if (!node) return null;
    if (!byNode.has(node)) byNode.set(node, { values: [], created: [], modified: [], possibly: [], destroyed: [] });
    return byNode.get(node);
  };
  for (const change of stop.changed ?? []) {
    entry(typeOwner(change.after?.type, moduleIds) ?? stop.from)?.values.push(change);
  }
  const step = stop.gpu?.step;
  if (step) {
    for (const id of step.created) entry(maker(stop, id))?.created.push(id);
    for (const id of step.modified) entry(owners[id] ?? maker(stop, id))?.modified.push(id);
    for (const id of step.possibly) entry(owners[id] ?? maker(stop, id))?.possibly.push(id);
    for (const resource of step.destroyed) entry(owners[resource.id] ?? resource.module ?? stop.from)?.destroyed.push(resource);
  }
  return byNode;
}
