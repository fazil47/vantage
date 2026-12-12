// Where the instance graph puts what a stop adds (see InstanceGraph): one
// column to the right of what is drawn, read top to bottom in the order
// given (the call stack first, outermost first), in a box per module. What
// is drawn never moves, so the graph reads left to right as the run went.

// Room above a box's first node for its label and padding, between nodes
// in a box, and between boxes in a column.
export const BOX_TOP = 44;
export const NODE_GAP = 14;
export const BOX_GAP = 36;
// Between columns.
export const COLUMN_GAP = 140;

// How tall a column grows before the next box starts another beside it,
// and the room a box takes beside its widest node.
export const MAX_COLUMN = 720;
export const BOX_SIDES = 48;
export const WRAP_GAP = 48;

// Each of `nodes` ({ id, box, width, height, room? }, in order; `room` is
// how wide its box needs it, for its label) placed in columns
// from `x` rightwards, from `top` down: its centre, by id. A box's nodes go
// together, boxes in the order of their first node; a column taller than
// MAX_COLUMN goes on in another beside it, never splitting a box.
export function columnPlaces(nodes, x, top = 0) {
  const boxes = new Map();
  for (const node of nodes) {
    if (!boxes.has(node.box)) boxes.set(node.box, []);
    boxes.get(node.box).push(node);
  }
  const places = new Map();
  let left = x;
  let y = top;
  let widest = 0;
  for (const members of boxes.values()) {
    const height = BOX_TOP + members.reduce((sum, node) => sum + node.height + NODE_GAP, 0);
    if (y > top && y + height - top > MAX_COLUMN) {
      left += widest + BOX_SIDES + WRAP_GAP;
      y = top;
      widest = 0;
    }
    y += BOX_TOP;
    for (const node of members) {
      places.set(node.id, { x: left + node.width / 2, y: y + node.height / 2 });
      y += node.height + NODE_GAP;
      widest = Math.max(widest, node.room ?? node.width, node.width);
    }
    y += BOX_GAP;
  }
  return places;
}
