// The code view's gutter while debugging, as styles for Pierre's lines
// (counted from 0, as its `data-line-index`): any line number takes a
// click for a breakpoint, ringed on hover; lines with one show a red dot;
// the line a stopped thread is at is lit, with an arrow in the gutter.
export function breakpointStyles(set, current) {
  const select = (column, indexes, suffix = "") => indexes.map((index) => `[data-${column}] > [data-line-index="${index}"]${suffix}`).join(",");
  const dot = (fill) => `background-image: radial-gradient(circle, ${fill}); background-repeat: no-repeat; background-size: 12px 12px; background-position: 3px center;`;
  const rules = [
    "[data-gutter] > [data-line-index] { cursor: pointer; }",
    `[data-gutter] > [data-line-index]:hover { ${dot("transparent 0 3px, var(--error) 3.5px 4.5px, transparent 5px")} }`,
  ];
  if (set.length) rules.push(`${select("gutter", set)}, ${select("gutter", set, ":hover")} { ${dot("var(--error) 0 4.5px, transparent 5px")} }`);
  if (current != null) {
    rules.push(`${select("content", [current])} { background-color: color-mix(in srgb, var(--accent) 22%, transparent); }`);
    rules.push(`${select("gutter", [current])} { box-shadow: inset 3px 0 0 var(--accent); font-weight: 700; }`);
  }
  return rules.join("\n");
}
