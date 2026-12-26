function parentModule(id) {
  const separator = id.lastIndexOf("::");
  return separator < 0 ? id : id.slice(0, separator);
}

// Which modules of `workspace` have no node of their own in the module
// graph, with `open` the modules opened (a crate by its name, which its
// root module has): a module opened shows its submodules, each closed until
// opened in turn, and a crate closed shows only its root, standing for all
// of it. Without `open`, every module is open. Modules the settings fold
// (`[module_graph] fold`) never have a node: they are part of their parent,
// and their submodules show when that parent is open.
export function folding(workspace, open) {
  const folded = new Set(workspace.modules.filter((module) => module.folded).map((module) => module.id));
  const isOpen = (id) => !open || open.has(id);
  // The module whose opening shows `id`: its parent, or for a module folded
  // into its parent, the first ancestor that is not.
  const opener = (id) => {
    let current = parentModule(id);
    while (folded.has(current) && current.includes("::")) current = parentModule(current);
    return current;
  };
  const hiddenCache = new Map();
  const hidden = (id) => {
    if (!id.includes("::")) return false;
    if (!hiddenCache.has(id)) {
      const parent = opener(id);
      hiddenCache.set(id, folded.has(id) || !isOpen(parent) || hidden(parent));
    }
    return hiddenCache.get(id);
  };
  // The node showing `id`: its own, or the nearest parent's it is folded into.
  const shown = (id) => {
    let current = id;
    while (hidden(current)) current = parentModule(current);
    return current;
  };
  // The modules a module's opening would show.
  const inside = new Map();
  for (const module of workspace.modules) {
    if (!module.id.includes("::") || folded.has(module.id)) continue;
    const parent = opener(module.id);
    inside.set(parent, (inside.get(parent) ?? 0) + 1);
  }
  return {
    hidden,
    shown,
    // Whether `id` has submodules to show.
    opens: (id) => inside.has(id),
    isOpen,
  };
}

// The crates and packages each one uses: those with a module one of its
// modules depends on.
export function crateUses(workspace) {
  const crateOf = new Map(workspace.modules.map((module) => [module.id, module.crate_name]));
  const uses = new Map();
  for (const edge of workspace.edges) {
    const [from, to] = [crateOf.get(edge.source), crateOf.get(edge.target)];
    if (!from || !to || from === to) continue;
    if (!uses.has(from)) uses.set(from, new Set());
    uses.get(from).add(to);
  }
  return uses;
}

// The crates and packages the module graph shows, with `open` the modules
// opened (all of them, without it): at first only where the workspace
// starts, its programs and whatever nothing else in it uses; and the
// crates each crate shown and opened uses, closed until opened in turn.
export function shownCrates(workspace, open) {
  const crates = new Set(workspace.modules.map((module) => module.crate_name));
  if (!open) return crates;
  const uses = crateUses(workspace);
  const used = new Set([...uses.values()].flatMap((targets) => [...targets]));
  const shown = new Set([...crates].filter((crate) => (workspace.programs ?? []).includes(crate) || !used.has(crate)));
  const waiting = [...shown];
  while (waiting.length) {
    const crate = waiting.pop();
    if (!open.has(crate)) continue;
    for (const target of uses.get(crate) ?? []) {
      if (!shown.has(target)) {
        shown.add(target);
        waiting.push(target);
      }
    }
  }
  return shown;
}

// The id of the box a crate or package is drawn in.
export const boxId = (name) => `__crate__${name}`;

// The crate or package whose box `id` is, or null.
export const boxName = (id) => (id?.startsWith("__crate__") ? id.slice("__crate__".length) : null);

// The node showing module `id` in the module graph (see `folding`).
export function shownModule(workspace, id, open) {
  return folding(workspace, open).shown(id);
}

// `open` with module `id` opened or closed: closing one closes what is
// inside it too, so it opens again one level at a time.
export function toggled(open, id) {
  const next = new Set(open);
  if (next.has(id)) {
    for (const other of open) if (other === id || other.startsWith(`${id}::`)) next.delete(other);
  } else next.add(id);
  return next;
}

// Each module's change since the last commit, as its node shows it: `added`,
// `modified`, or for the last commit's modules that are gone, `removed`. A
// folded module's change shows on the node it is folded into, as modified.
// Also the nodes whose changes are all staged.
function nodeChanges(changes, fold) {
  const shown = new Map();
  const staged = new Map();
  for (const [id, change] of Object.entries(changes?.modules ?? {})) {
    const node = fold.shown(id);
    if (node === id) shown.set(id, change);
    else if (!shown.has(node)) shown.set(node, "modified");
    staged.set(node, (staged.get(node) ?? true) && (changes.staged ?? []).includes(id));
  }
  return [shown, new Set([...staged].filter(([, all]) => all).map(([node]) => node))];
}

// The module graph, coloured by `changes` (see the server's `Changes`) when
// given, with the modules `open` opened (see `folding`; all, without it).
// A node with modules inside it that are not shown says how many.
export function graphElements(workspace, changes, open) {
  const fold = folding(workspace, open);
  const crates = shownCrates(workspace, open);
  const uses = crateUses(workspace);
  const visibleModules = workspace.modules.filter((module) => crates.has(module.crate_name) && !fold.hidden(module.id));
  const [changed, staged] = nodeChanges(changes, fold);
  // Removed modules that were folded into a module still here show as a change to it.
  const removed = [];
  for (const module of changes?.removed ?? []) {
    if (!crates.has(module.crate_name)) continue;
    if (!module.folded && !fold.hidden(module.id)) removed.push(module);
    else {
      const node = fold.shown(parentModule(module.id));
      if (!changed.has(node)) changed.set(node, "modified");
      staged.delete(node);
    }
  }
  // How many modules each node has inside it to show, once opened: not
  // those the settings fold into it, which it never shows.
  const within = new Map();
  for (const module of workspace.modules) {
    if (module.folded) continue;
    const node = fold.shown(module.id);
    if (node !== module.id) within.set(node, (within.get(node) ?? 0) + 1);
  }
  // Each Rust crate or JavaScript package is a box, labelled with its language.
  const languages = new Map([...workspace.modules, ...removed]
    .filter((module) => crates.has(module.crate_name))
    .map((module) => [module.crate_name, module.language]));
  const parents = [...languages].map(([name, language]) => ({
    data: { id: boxId(name), label: name, box: true, language },
  }));
  const name = (module) => (module.id === module.crate_name
    ? (module.language === "javascript" ? "package root" : "crate root")
    : module.name);
  // A crate closed whose root is no module (a package without an index)
  // still has a node, for all of it.
  const standIns = [...languages].filter(([crate]) => !fold.isOpen(crate) && !workspace.modules.some((module) => module.id === crate))
    .map(([crate, language]) => ({ id: crate, crate_name: crate, name: crate, language, path: null, standIn: true }));
  const modules = [...visibleModules, ...standIns].map((module) => ({
    data: {
      id: module.id,
      item: module.standIn ? boxId(module.crate_name) : module.id,
      label: within.has(module.id) ? `${module.standIn ? "package" : name(module)}  +${within.get(module.id)}` : name(module),
      // A crate's root opens also to show the crates it uses.
      ...((fold.opens(module.id) || (module.id === module.crate_name && uses.has(module.id))) && { opens: true, open: fold.isOpen(module.id) }),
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
    const source = fold.shown(edge.source);
    const target = fold.shown(edge.target);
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
    if (!module) return true;
    const bare = !within.has(module.id) && module.language === "rust" && module.id === module.crate_name && !linked.has(module.id) && !node.data.change;
    return !bare || !modules.some((other) => other !== node && other.data.parent === node.data.parent);
  });
  return [...parents, ...shown, ...ghosts, ...edges];
}
