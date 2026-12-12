// The instance graph at a debugger stop, from what the adapter found (see
// `Values` in `server/debugger/lldb/adapter.py`): the program's instances,
// each with what holds it, grouped into one node per type and holders, so
// 2000 transforms held by one world are one node; boxed by the module (or
// library) defining their type; with the call stack drawn through the
// instances its methods run on.

// The type's name without its path and generic arguments:
// `alloc::vec::Vec<app::Pass>` reads `Vec`, `app::render::Pass` reads `Pass`.
export function typeLabel(type) {
  const outer = (type ?? "").split("<")[0];
  return outer.split("::").pop() || type;
}

// A function's own name, without its path or trailing generic arguments:
// `<engine::Engine>::render::<app::build_ui>` reads `render`.
function functionLabel(name) {
  let short = name ?? "";
  while (short.endsWith(">")) {
    let depth = 0;
    let index = short.length - 1;
    for (; index >= 0; index -= 1) {
      if (short[index] === ">") depth += 1;
      else if (short[index] === "<") depth -= 1;
      if (depth === 0) break;
    }
    if (index > 1 && short.slice(index - 2, index) === "::") short = short.slice(0, index - 2);
    else break;
  }
  let depth = 0;
  for (let index = short.length - 1; index > 0; index -= 1) {
    if (short[index] === ">") depth += 1;
    else if (short[index] === "<") depth -= 1;
    if (depth === 0 && short.slice(index - 1, index + 1) === "::") return short.slice(index + 1);
  }
  return short;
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
    if (!groups.has(key)) groups.set(key, { key, type: instance.type, module: instance.module, container: instance.container, members: [] });
    groups.get(key).members.push(instance);
  }
  // Where each frame is drawn: on the instance its method runs on, if that
  // is one, else as a node of its own in its module.
  const frameNode = new Map();
  const frameNodes = [];
  for (const frame of frames) {
    const receiver = frame.receiver != null
      && instances.find((instance) => instance.address === frame.receiver && methodOf(frame.function, instance.type));
    if (receiver) frameNode.set(frame.key, `group:${groupOf.get(receiver.key)}`);
    else {
      const id = `frame:${frame.function}`;
      frameNode.set(frame.key, id);
      if (!frameNodes.some((node) => node.id === id)) frameNodes.push({ id, frame });
    }
  }
  const nodeOf = (holder) => frameNode.get(holder) ?? (groupOf.has(holder) ? `group:${groupOf.get(holder)}` : null);
  // A function that ran since the last stop: the instance it ran on, if it
  // is a method of one, else a node of its own, as a frame's.
  const functionNode = (used) => {
    const receiver = used.receiver != null
      && instances.find((instance) => instance.address === used.receiver && methodOf(used.function, instance.type));
    if (receiver) return `group:${groupOf.get(receiver.key)}`;
    const id = `frame:${used.function}`;
    if (!frameNodes.some((node) => node.id === id)) frameNodes.push({ id, frame: { key: id, function: used.function, module: used.module } });
    return id;
  };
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
  for (const { id, frame } of frameNodes) {
    elements.push({ data: { id, parent: box(frame.module), frame: frame.key, label: `${functionLabel(frame.function)}()` } });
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
      const id = `holds:${source}->${target}`;
      if (!source || source === target || held.has(id)) continue;
      held.add(id);
      elements.push({ data: { id, source, target, holds: true } });
    }
  }
  // The call stack, from each caller to what it called, numbered by the
  // callee's place on the stack, 1 where control is.
  const calls = new Map();
  frames.forEach((frame, index) => {
    const caller = frames[index + 1];
    if (!caller) return;
    const source = frameNode.get(caller.key);
    const target = frameNode.get(frame.key);
    if (source === target) return;
    const id = `call:${source}->${target}`;
    calls.set(id, { source, target, numbers: [...(calls.get(id)?.numbers ?? []), index + 1] });
  });
  for (const [id, call] of calls) {
    elements.push({ data: { id, source: call.source, target: call.target, call: true, number: call.numbers.join(", ") } });
  }
  const here = frames[0] ? frameNode.get(frames[0].key) : null;
  // The nodes of the call stack, outermost first.
  const stack = [...new Set([...frames].reverse().map((frame) => frameNode.get(frame.key)))];
  return { elements, groups, here, stack };
}
