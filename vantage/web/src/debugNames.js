// Names as the function view shows them: a type's and a function's,
// without paths and generic arguments.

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

// A type's own name, without its path, generics or pointer marks.
export function shortType(type) {
  const outer = (type ?? "").split("<")[0].replace(/[*&\s]+$/, "");
  return outer.split("::").pop();
}

// A frame of the stack, short: a schedule by its label's type's name, a
// function by `functionName`.
export function frameName(frame) {
  return frame?.schedule ? typeLabel(frame.function) : functionName(frame?.function);
}

// What a system declares it accesses, in a line: `reads A, B · writes C`.
export function accessText(system) {
  const reads = (system.reads ?? []).map(typeLabel);
  const writes = (system.writes ?? []).map(typeLabel);
  return [reads.length ? `reads ${reads.join(", ")}` : "", writes.length ? `writes ${writes.join(", ")}` : ""].filter(Boolean).join(" · ");
}
