// How the graphs (modules, instances) take the mouse and trackpad, beyond
// Cytoscape's own: dragging with shift held, or with the middle button,
// pans, wherever it starts; otherwise the left button only moves nodes and
// boxes, so a box that fills the view can still be dragged. The wheel zooms with shift held as it
// does without, so zooming between pans needs no letting go.

// A mouse wheel's notch turned sideways by shift reads in whole lines of
// this many pixels, ten times what the same notch first reads without
// shift (measured on macOS: 40 sideways, 4 down, more as the wheel spins
// faster, which shift does not do).
const SHIFTED_NOTCH = 40;
const SHIFTED_NOTCH_SCALE = 10;
// Cytoscape sizes its zoom steps from the first this many wheel events it
// sees (in its wheel handler): read at 40, a mouse's shifted notches would
// set them for good as though from another device.
const SAMPLED_WHEELS = 4;

// A shifted wheel event as it would be without shift: browsers turn a
// shifted wheel sideways, wholly (a mouse) or mostly (a trackpad, whose
// fingers drift), and Cytoscape zooms only on vertical movement. The larger
// of the two is the scroll; while Cytoscape is still `sampling` the wheel, a
// mouse's notch reads as it would unshifted. Null if the event needs no
// change.
export function unshifted(event, sampling = false) {
  if (!event.shiftKey || Math.abs(event.deltaX) <= Math.abs(event.deltaY)) return null;
  const notch = event.deltaY === 0 && event.deltaX % SHIFTED_NOTCH === 0;
  return { deltaY: notch && sampling ? event.deltaX / SHIFTED_NOTCH_SCALE : event.deltaX, deltaX: 0 };
}

// Sets up `graph`, drawn in `container`; returns what undoes it.
export function graphGestures(graph, container) {
  // Cytoscape's own panning is off only while the left button is down,
  // since its wheel and trackpad zoom need it on.
  let panFrom = null;
  // The button panning, as `MouseEvent.button` numbers it (0 left, 1
  // middle), and as `buttons` holds it while down.
  let panButton = null;
  const held = { 0: 1, 1: 4 };
  const pressed = (event) => {
    if (event.button !== 0 && event.button !== 1) return;
    graph.userPanningEnabled(false);
    if (event.button === 0 && !event.shiftKey) return;
    // No autoscroll from the middle button.
    if (event.button === 1) event.preventDefault();
    // Nothing under the pointer moves with the view.
    graph.autoungrabify(true);
    panFrom = { x: event.clientX, y: event.clientY };
    panButton = event.button;
  };
  const ended = () => {
    panFrom = null;
    panButton = null;
    graph.userPanningEnabled(true);
    graph.autoungrabify(false);
  };
  const moved = (event) => {
    if (!panFrom) return;
    // The button was let go where no release reached the page.
    if ((event.buttons & held[panButton]) === 0) {
      ended();
      return;
    }
    graph.panBy({ x: event.clientX - panFrom.x, y: event.clientY - panFrom.y });
    panFrom = { x: event.clientX, y: event.clientY };
  };
  const released = (event) => {
    if (event.button === 0 || event.button === 1) ended();
  };
  // Changed on the way down, at the container's parent, since Cytoscape's
  // own listener captures on the container itself and was added first.
  const stage = container.parentElement;
  // How many wheel events Cytoscape has sized its steps by (it skips those
  // with no vertical movement).
  let sampled = 0;
  const wheeled = (event) => {
    if (!container.contains(event.target)) return;
    const change = unshifted(event, sampled < SAMPLED_WHEELS);
    if (change) for (const [name, value] of Object.entries(change)) Object.defineProperty(event, name, { value });
    if (event.deltaY !== 0) sampled += 1;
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
