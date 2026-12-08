function parentModule(id) {
  const separator = id.lastIndexOf("::");
  return separator < 0 ? id : id.slice(0, separator);
}

function visibleNode(id, folded) {
  let current = id;
  while (folded.has(current)) current = parentModule(current);
  return current;
}

// The module whose node shows module `id` in the module graph: itself, or the
// nearest parent it is folded into.
// The id of the box a crate or package is drawn in.
export const boxId = (name) => `__crate__${name}`;

// The crate or package whose box `id` is, or null.
export const boxName = (id) => (id?.startsWith("__crate__") ? id.slice("__crate__".length) : null);

export function shownModule(workspace, id) {
  return visibleNode(id, new Set(workspace.modules.filter((module) => module.folded).map((module) => module.id)));
}

// Each module's change since the last commit, as its node shows it: `added`,
// `modified`, or for the last commit's modules that are gone, `removed`. A
// folded module's change shows on the node it is folded into, as modified.
// Also the nodes whose changes are all staged.
function nodeChanges(changes, folded) {
  const shown = new Map();
  const staged = new Map();
  for (const [id, change] of Object.entries(changes?.modules ?? {})) {
    const node = visibleNode(id, folded);
    if (node === id) shown.set(id, change);
    else if (!shown.has(node)) shown.set(node, "modified");
    staged.set(node, (staged.get(node) ?? true) && (changes.staged ?? []).includes(id));
  }
  return [shown, new Set([...staged].filter(([, all]) => all).map(([node]) => node))];
}

// The module graph, coloured by `changes` (see the server's `Changes`) when given.
export function graphElements(workspace, changes) {
  const folded = new Set(
    workspace.modules.filter((module) => module.folded).map((module) => module.id),
  );
  const visibleModules = workspace.modules.filter(
    (module) => !folded.has(module.id),
  );
  const [changed, staged] = nodeChanges(changes, folded);
  // Removed modules that were folded into a module still here show as a change to it.
  const removed = [];
  for (const module of changes?.removed ?? []) {
    if (!module.folded) removed.push(module);
    else {
      if (!changed.has(parentModule(module.id))) changed.set(parentModule(module.id), "modified");
      staged.delete(parentModule(module.id));
    }
  }
  // Each Rust crate or JavaScript package is a box, labelled with its language.
  const languages = new Map([...workspace.modules, ...removed].map((module) => [module.crate_name, module.language]));
  const parents = [...languages].map(([name, language]) => ({
    data: { id: boxId(name), label: name, box: true, language },
  }));
  const modules = visibleModules.map((module) => ({
    data: {
      id: module.id,
      item: module.id,
      label: module.id === module.crate_name
        ? (module.language === "javascript" ? "package root" : "crate root")
        : module.name,
      parent: boxId(module.crate_name),
      fileBacked: Boolean(module.path),
      ...(changed.has(module.id) && { change: changed.get(module.id) }),
      ...(staged.has(module.id) && { staged: true }),
    },
  }));
  // Not `item`s: a removed module has nothing to show in the sidebar.
  const ghosts = removed.map((module) => ({
    data: {
      id: module.id,
      label: module.id === module.crate_name ? "crate root" : module.name,
      parent: boxId(module.crate_name),
      fileBacked: Boolean(module.path),
      change: "removed",
    },
  }));
  const nodes = new Set([...modules, ...ghosts].map((node) => node.data.id));
  const pairs = new Map();
  const link = (edge, wasRemoved) => {
    const source = visibleNode(edge.source, folded);
    const target = visibleNode(edge.target, folded);
    const key = `${source}\0${target}`;
    if (source === target || !nodes.has(source) || !nodes.has(target) || pairs.has(key)) return;
    pairs.set(key, wasRemoved);
  };
  for (const edge of workspace.edges) link(edge, false);
  for (const edge of changes?.removed_edges ?? []) link(edge, true);
  const edges = [...pairs].map(([pair, wasRemoved], index) => {
    const [source, target] = pair.split("\0");
    return { data: { id: `edge-${index}`, source, target, ...(wasRemoved && { change: "removed" }) } };
  });
  // A Rust crate root that only declares its modules, with nothing depending on
  // it and it on nothing, says nothing the box does not: it is left out, unless
  // it is all its crate shows or it changed since the last commit.
  const linked = new Set(edges.flatMap((edge) => [edge.data.source, edge.data.target]));
  const shown = modules.filter((node) => {
    const module = visibleModules.find((candidate) => candidate.id === node.data.id);
    const bare = module.language === "rust" && module.id === module.crate_name && !linked.has(module.id) && !node.data.change;
    return !bare || !modules.some((other) => other !== node && other.data.parent === node.data.parent);
  });
  return [...parents, ...shown, ...ghosts, ...edges];
}
