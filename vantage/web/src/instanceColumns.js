// Where the instance graph puts what a stop adds (see InstanceGraph): to
// the right of what is drawn, a column per module box, left to right in
// the order given (the call stack's first, outermost first; then as the
// program's values were found, holders before what they hold), each box's
// nodes top to bottom. What is drawn never moves, so the graph reads left
// to right as the run went.

// Room above a box's first node for its label and padding, between nodes
// in a box, and between the boxes' columns.
export const BOX_TOP = 44;
export const NODE_GAP = 14;
export const BOX_GAP = 64;
// Between what a stop adds and what was drawn before.
export const COLUMN_GAP = 140;

// Each of `nodes` ({ id, box, width, height, room? }, in order; `room` is
// how wide its box needs it, for its label) placed from `x` rightwards,
// from `top` down: its centre, by id. A box's nodes go together in a
// column of their own, boxes left to right in the order of their first
// node; nodes are left-aligned in their box.
export function columnPlaces(nodes, x, top = 0) {
  const boxes = new Map();
  for (const node of nodes) {
    if (!boxes.has(node.box)) boxes.set(node.box, []);
    boxes.get(node.box).push(node);
  }
  const places = new Map();
  let left = x;
  for (const members of boxes.values()) {
    let y = top + BOX_TOP;
    let widest = 0;
    for (const node of members) {
      places.set(node.id, { x: left + node.width / 2, y: y + node.height / 2 });
      y += node.height + NODE_GAP;
      widest = Math.max(widest, node.room ?? 0, node.width);
    }
    left += widest + BOX_GAP;
  }
  return places;
}
