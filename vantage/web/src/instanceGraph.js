// The instance graph at a debugger stop, from what the adapter found (see
// `Values` in `server/debugger/lldb/adapter.py`): the program's instances,
// each with what holds it, grouped into one node per type and holders, so
// 2000 transforms held by one world are one node; boxed by the module (or
// library) defining their type; with the call stack drawn through the
// instances its methods run on.

// Where an instance was found, as people read it: its path from the
// variable it was reached from (`world[11v0].RenderPassTarget`), and the
// function whose variable that is (`update`).
export function instanceName(instance) {
  const at = instance.name.indexOf(":");
  if (at < 0) return { name: instance.name, function: null };
  return { name: instance.name.slice(at + 1), function: instance.name.slice(0, at) };
}

// The type's name without its path and generic arguments:
// `alloc::vec::Vec<app::Pass>` reads `Vec`, `app::render::Pass` reads `Pass`.
export function typeLabel(type) {
  const outer = (type ?? "").split("<")[0];
  return outer.split("::").pop() || type;
}

// A function's name, short: its type's name and its own
// (`<renderer_wgpu::RendererWgpu>::initialize` reads
// `RendererWgpu::initialize`), without generic arguments.
export function functionName(name) {
  const method = /<([^<>]+?)(?: as [^<>]+)?>::(\w+)/.exec(name ?? "");
  if (method) return `${typeLabel(method[1])}::${method[2]}`;
  const path = (name ?? "").split("<")[0].split("::").filter(Boolean);
  return path.slice(-2).join("::");
}

// Whether `functionName` is a method of `type`, by its path, as the language
// plugin's `method_of` tells: `<app::Graph>::render`, `app::Graph::render`,
// `<app::Graph as Draw>::draw`.
export function methodOf(functionName, type) {
  const path = (type ?? "").split("<")[0].trim();
  const name = functionName ?? "";
  return [`${path}::`, `<${path}>::`, `<${path} as `, `<${path}<`].some((prefix) => name.startsWith(prefix));
}

// Each instance's group: its type and its holders' groups, as a key. A
// frame holding an instance (a local) is its own holder.
function groupKeys(instances) {
  const byKey = new Map(instances.map((instance) => [instance.key, instance]));
  const keys = new Map();
  const visiting = new Set();
  const groupOf = (key) => {
    if (!byKey.has(key)) return key;
    if (keys.has(key)) return keys.get(key);
    const instance = byKey.get(key);
    // Held round in a circle: its type alone stands for where it is.
    if (visiting.has(key)) return `${instance.type} (circular)`;
    visiting.add(key);
    const holders = [...new Set(instance.holders.map(groupOf))].sort();
    visiting.delete(key);
    const group = `${instance.type} ⟵ ${holders.join(" + ")}`;
    keys.set(key, group);
    return group;
  };
  for (const instance of instances) groupOf(instance.key);
  return keys;
}

// The instance a value at `address` is in: the smallest whose memory holds
// it, the value itself if it is one.
function instanceAt(instances, address) {
  if (address == null) return null;
  let best = null;
  for (const instance of instances) {
    if (instance.address == null || !(instance.address <= address && address < instance.address + Math.max(instance.size ?? 0, 1))) continue;
    if (!best || (instance.size ?? 0) < (best.size ?? 0)) best = instance;
  }
  return best;
}

// What the step since the last stop did to an instance's GPU resources:
// made one (new), or wrote one (modified); null if neither.
export function gpuStatus(stop, instance) {
  const step = stop?.gpu?.step;
  if (!step || !instance.gpu?.length) return null;
  if (instance.gpu.some((id) => step.created?.includes(id))) return "new";
  if (instance.gpu.some((id) => [...(step.modified ?? []), ...(step.pending ?? [])].includes(id))) return "modified";
  return null;
}

// An instance's status with its GPU resources': written since the last
// stop, an instance otherwise the same is modified.
export function memberStatus(stop, instance) {
  const gpu = gpuStatus(stop, instance);
  return instance.status === "unchanged" && gpu ? "modified" : instance.status;
}

// A group's status, from its members': all new is new; any change, or some
// new among others, is changed; else unchanged.
function groupStatus(stop, members) {
  const kinds = new Set(members.filter((member) => !member.stale).map((member) => memberStatus(stop, member)));
  if (kinds.size === 1 && kinds.has("new")) return "new";
  if ([...kinds].some((kind) => kind !== "unchanged")) return "changed";
  return "unchanged";
}

// The instance graph of `stop`: groups of instances, frames that run on no
// instance, the boxes of the modules and libraries their types are in, what
// holds what, and the call stack. Each group's members are its instances.
export function instanceGraph(stop) {
  const instances = stop?.instances ?? [];
  const frames = stop?.frames ?? [];
  const groupOf = groupKeys(instances);
  const groups = new Map();
  for (const instance of instances) {
    const key = groupOf.get(instance.key);
    if (!groups.has(key)) groups.set(key, { key, type: instance.type, module: instance.module, container: instance.container, members: [], holders: [], holds: [] });
    const group = groups.get(key);
    group.members.push(instance);
    // What holds it: other groups by key, or frames (a function's locals).
    for (const holder of instance.holders) {
      const held = groupOf.get(holder) ?? holder;
      if (held !== key && !group.holders.includes(held)) group.holders.push(held);
    }
  }
  for (const group of groups.values()) {
    for (const holder of group.holders) {
      if (groups.has(holder) && !groups.get(holder).holds.includes(group.key)) groups.get(holder).holds.push(group.key);
    }
  }
  // Only instances are drawn: a frame is drawn on the instance its method
  // runs on, if it is one; a function running on none (a system, `main`)
  // is not drawn, nor what it holds, reads, or changes.
  const receiverOf = (functionName, address) => {
    const receiver = address != null
      && instances.find((instance) => instance.address === address && methodOf(functionName, instance.type));
    return receiver ? `group:${groupOf.get(receiver.key)}` : null;
  };
  const frameNode = new Map();
  for (const frame of frames) {
    const node = receiverOf(frame.function, frame.receiver);
    if (node) frameNode.set(frame.key, node);
  }
  // A local of a function running on no instance hangs from the nearest
  // instance up the stack whose method called on down to it, by way of
  // that function (`via`), so it is not left unconnected.
  const localHolder = new Map();
  frames.forEach((frame, index) => {
    if (frameNode.has(frame.key)) return;
    const outer = frames.slice(index + 1).find((candidate) => frameNode.has(candidate.key));
    if (outer) localHolder.set(frame.key, { node: frameNode.get(outer.key), via: functionName(frame.function) });
  });
  const nodeOf = (holder) => frameNode.get(holder) ?? localHolder.get(holder)?.node ?? (groupOf.has(holder) ? `group:${groupOf.get(holder)}` : null);
  const functionNode = (used) => receiverOf(used.function, used.receiver);
  // Where data went since the last stop (see `Flows` in the adapter): from
  // the instance read to the function reading it, or from the function to
  // the instance it changed; one arrow per kind and pair of nodes, with
  // what went along it, as the data-flow sidebar shows it.
  const flows = new Map();
  for (const flow of stop?.flows ?? []) {
    for (const used of flow.functions) {
      for (const use of used.uses) {
        const instance = instanceAt(instances, use.address);
        if (!instance) continue;
        const value = `group:${groupOf.get(instance.key)}`;
        const code = functionNode(used);
        if (!code) continue;
        const [source, target] = flow.kind === "write" ? [code, value] : [value, code];
        if (source === target) continue;
        const id = `flow-${flow.kind}:${source}->${target}`;
        if (!flows.has(id)) {
          flows.set(id, {
            id, source, target, kind: flow.kind, functions: new Map(),
            from: flow.kind === "write" ? used.function : typeLabel(instance.type),
            to: flow.kind === "write" ? typeLabel(instance.type) : used.function,
          });
        }
        const functions = flows.get(id).functions;
        if (!functions.has(used.function)) functions.set(used.function, { ...used, uses: [] });
        functions.get(used.function).uses.push(use);
      }
    }
  }

  const boxes = new Set();
  const elements = [];
  const box = (module) => {
    const id = `box:${module}`;
    if (!boxes.has(id)) {
      boxes.add(id);
      elements.push({ data: { id, label: module, box: true } });
    }
    return id;
  };
  for (const group of groups.values()) {
    const count = group.members.length;
    elements.push({
      data: {
        id: `group:${group.key}`,
        parent: box(group.module),
        group: group.key,
        label: count > 1 ? `${typeLabel(group.type)}  ×${count}` : typeLabel(group.type),
        status: groupStatus(stop, group.members),
        container: Boolean(group.container),
      },
    });
  }
  for (const flow of flows.values()) {
    const { id, source, target, kind, from, to } = flow;
    const functions = [...flow.functions.values()];
    elements.push({ data: { id, source, target, flow: kind, flows: [{ kind, from, to, functions }] } });
  }
  // What holds what, once per pair of nodes.
  const held = new Set();
  for (const instance of instances) {
    const target = `group:${groupOf.get(instance.key)}`;
    for (const holder of instance.holders) {
      const source = nodeOf(holder);
      const via = localHolder.get(holder)?.via;
      const id = `holds:${source}->${target}`;
      if (!source || source === target) continue;
      if (held.has(id)) {
        // Another function's local of the same group: named too.
        const edge = elements.find((element) => element.data.id === id);
        if (via && !(edge.data.via ?? []).includes(via)) edge.data.via = [...(edge.data.via ?? []), via];
        continue;
      }
      held.add(id);
      elements.push({ data: { id, source, target, holds: true, ...(via ? { via: [via] } : {}) } });
    }
  }
  // The call stack through the instances it runs on, from each caller to
  // what it called, numbered by the callee's place on the stack, 1 where
  // control is; frames on no instance are passed through.
  const calls = new Map();
  const drawn = frames.map((frame, index) => ({ index, node: frameNode.get(frame.key) })).filter((frame) => frame.node);
  drawn.forEach(({ index, node: target }, at) => {
    const caller = drawn[at + 1];
    if (!caller) return;
    const source = caller.node;
    if (source === target) return;
    const id = `call:${source}->${target}`;
    calls.set(id, { source, target, numbers: [...(calls.get(id)?.numbers ?? []), index + 1] });
  });
  for (const [id, call] of calls) {
    elements.push({ data: { id, source: call.source, target: call.target, call: true, number: call.numbers.join(", ") } });
  }
  // Where control is, or the instance nearest it on the stack.
  const here = drawn[0]?.node ?? null;
  // The nodes of the call stack, outermost first.
  const stack = [...new Set([...drawn].reverse().map((frame) => frame.node))];
  return { elements, groups, here, stack };
}
