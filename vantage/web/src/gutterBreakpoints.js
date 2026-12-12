// The gutter's breakpoints: lines where one can be set (a function's first
// line) take a pointer and show a ring on hover; lines with one, a red dot.
// Lines are counted from 0, as Pierre's `data-line-index`.
export function breakpointStyles(breakable, set) {
  const select = (indexes, suffix = "") => indexes.map((index) => `[data-gutter] > [data-line-index="${index}"]${suffix}`).join(",");
  const rules = [];
  const dot = (fill) => `background-image: radial-gradient(circle, ${fill}); background-repeat: no-repeat; background-size: 12px 12px; background-position: 3px center;`;
  if (breakable.length) {
    rules.push(`${select(breakable)} { cursor: pointer; }`);
    rules.push(`${select(breakable, ":hover")} { ${dot("transparent 0 3px, var(--error) 3.5px 4.5px, transparent 5px")} }`);
  }
  if (set.length) rules.push(`${select(set)}, ${select(set, ":hover")} { ${dot("var(--error) 0 4.5px, transparent 5px")} }`);
  return rules.join("\n");
}
