// How the graphs (modules, instances) take the mouse and trackpad, beyond
// Cytoscape's own: dragging with shift held pans, wherever it starts;
// without it, the left button only moves nodes and boxes, so a box that
// fills the view can still be dragged. The wheel zooms with shift held as it
// does without, so zooming between pans needs no letting go.

// A mouse wheel's notch turned sideways by shift reads in whole lines of
// this many pixels, ten times what the same notch reads without shift
// (measured on macOS: 40 sideways, 4 down). Cytoscape sizes its zoom steps
// from the first wheel events it sees, so a shifted notch read as it is
// would set them by the larger reading.
const SHIFTED_NOTCH = 40;
const SHIFTED_NOTCH_SCALE = 10;

// A shifted wheel event as it would be without shift: browsers turn a
// shifted wheel sideways, wholly (a mouse) or mostly (a trackpad, whose
// fingers drift), and Cytoscape zooms only on vertical movement. The larger
// of the two is the scroll, a mouse's notch scaled to what it reads unshifted;
// null if the event needs no change.
export function unshifted(event) {
  if (!event.shiftKey || Math.abs(event.deltaX) <= Math.abs(event.deltaY)) return null;
  const notch = event.deltaY === 0 && event.deltaX % SHIFTED_NOTCH === 0;
  return { deltaY: notch ? event.deltaX / SHIFTED_NOTCH_SCALE : event.deltaX, deltaX: 0 };
}

// Sets up `graph`, drawn in `container`; returns what undoes it.
export function graphGestures(graph, container) {
  // Cytoscape's own panning is off only while the left button is down,
  // since its wheel and trackpad zoom need it on.
  let panFrom = null;
  const pressed = (event) => {
    if (event.button !== 0) return;
    graph.userPanningEnabled(false);
    if (!event.shiftKey) return;
    // Nothing under the pointer moves with the view.
    graph.autoungrabify(true);
    panFrom = { x: event.clientX, y: event.clientY };
  };
  const ended = () => {
    panFrom = null;
    graph.userPanningEnabled(true);
    graph.autoungrabify(false);
  };
  const moved = (event) => {
    if (!panFrom) return;
    // The button was let go where no release reached the page.
    if ((event.buttons & 1) === 0) {
      ended();
      return;
    }
    graph.panBy({ x: event.clientX - panFrom.x, y: event.clientY - panFrom.y });
    panFrom = { x: event.clientX, y: event.clientY };
  };
  const released = (event) => {
    if (event.button === 0) ended();
  };
  // Changed on the way down, at the container's parent, since Cytoscape's
  // own listener captures on the container itself and was added first.
  const stage = container.parentElement;
  const wheeled = (event) => {
    const change = container.contains(event.target) && unshifted(event);
    if (!change) return;
    for (const [name, value] of Object.entries(change)) Object.defineProperty(event, name, { value });
  };
  // Before Cytoscape's own handlers, so a shift press never grabs a node.
  container.addEventListener("mousedown", pressed, true);
  stage.addEventListener("wheel", wheeled, true);
  window.addEventListener("mousemove", moved);
  window.addEventListener("mouseup", released);
  // A release outside the window never arrives; leaving it ends the press.
  window.addEventListener("blur", ended);
  return () => {
    container.removeEventListener("mousedown", pressed, true);
    stage.removeEventListener("wheel", wheeled, true);
    window.removeEventListener("mousemove", moved);
    window.removeEventListener("mouseup", released);
    window.removeEventListener("blur", ended);
  };
}
