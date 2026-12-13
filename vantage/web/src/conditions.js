// Conditions on a function's breakpoint (see the server's `Condition`): it
// stops only when all of them hold, each a value of its inputs (a
// parameter, then fields by the names the values show them by) compared
// with what was given. The adapter's `holds` reads them.

const NUMBER = /^&?(?:mut )?(?:[ui](?:8|16|32|64|128|size)|f32|f64)$/;
const COLLECTION = /(?:^|::|&|\s)(?:Vec|VecDeque|HashMap|HashSet|BTreeMap|BTreeSet|IndexMap|SmallVec)</;

// How each kind of value can be compared, by `op`, with its words.
const OPS = {
  number: [["==", "=="], ["!=", "!="], ["<", "<"], ["<=", "<="], [">", ">"], [">=", ">="]],
  bool: [["true", "is true"], ["false", "is false"]],
  text: [["equals", "equals"], ["contains", "contains"]],
  collection: [["len >", "len >"], ["len <", "len <"], ["len ==", "len =="], ["empty", "is empty"]],
};
const CHANGED = ["changed", "changed since the last call"];

// What a value is, to compare it: its type, and its text when read.
export function kindOf(type, text) {
  const bare = (type ?? "").trim();
  if (bare === "bool" || bare === "&bool" || text === "true" || text === "false") return "bool";
  if (NUMBER.test(bare) || (text != null && text !== "" && !Number.isNaN(Number(text)))) return "number";
  if (COLLECTION.test(bare) || /^&?(?:mut )?\[/.test(bare)) return "collection";
  if (text != null || /^&?(?:str|String)$|::String$/.test(bare)) return "text";
  return null;
}

// The comparisons a value of `kind` offers, as [op, words]; any value can
// be compared with what it was at the last call.
export function opsFor(kind) {
  return [...(OPS[kind] ?? []), CHANGED];
}

// Whether `op` compares with a value given.
export function takesValue(op) {
  return !["true", "false", "empty", "changed"].includes(op);
}

// A condition in words: `shapes len > 100`, `kind equals "Tri"`.
export function conditionText({ path, op, value }) {
  const at = path.join(".");
  if (op === "true" || op === "false") return `${at} is ${op}`;
  if (op === "empty") return `${at} is empty`;
  if (op === "changed") return `${at} changed`;
  if (op === "equals" || op === "contains") return `${at} ${op} "${value}"`;
  return `${at} ${op} ${value}`;
}

// A condition as its input's arrow shows it: without the input's name,
// which the arrow already says, and when long, without the first fields
// of its path.
export function chipText(condition) {
  let path = condition.path.length > 1 ? condition.path.slice(1) : condition.path;
  let text = conditionText({ ...condition, path });
  while (text.length > CHIP_LENGTH && path.length > 1) {
    path = path.slice(1);
    text = `…${conditionText({ ...condition, path })}`;
  }
  return text;
}
const CHIP_LENGTH = 26;

// The places in a value's tree a condition can be on: the value, then its
// fields, to `depth` levels, each with its path from `root` and its kind.
export function pathsIn(value, root, depth = 3) {
  const found = [];
  const walk = (node, path, level) => {
    found.push({ path, type: node.type, kind: kindOf(node.type, node.value) });
    if (level >= depth) return;
    for (const child of node.children ?? []) {
      if (child.name) walk(child, [...path, child.name], level + 1);
    }
  };
  walk(value, [root], 0);
  return found;
}
