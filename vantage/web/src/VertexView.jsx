import { useEffect, useMemo, useRef, useState } from "react";

import { attributesOf, colourOf, drawGroups, hexBytes, meshOf } from "./vertices.js";

const HEIGHT = 300;

// The draws that read buffer `id` (as vertices or as indices), drawn from
// their vertex buffers: each attribute checked shows as a position (the
// draw's primitives, joined as its indices say), a vector from each
// position (a normal, say), or a colour. Drag to turn it.
export default function VertexView({ id, buffers, readBuffer }) {
  const draws = buffers[id]?.draws ?? [];
  const groups = useMemo(() => drawGroups(draws.filter(Boolean)), [draws]);
  const [pipeline, setPipeline] = useState(null);
  const group = groups.find((candidate) => candidate.pipeline === pipeline) ?? groups[0];
  const [attributes, setAttributes] = useState([]);
  useEffect(() => setAttributes(group ? attributesOf(group.draws[0]) : []), [group?.pipeline, id]);

  // The other buffers the draws read, read too.
  const needed = useMemo(() => [...new Set((group?.draws ?? []).flatMap((draw) =>
    [...draw.buffers.map((buffer) => buffer.id), draw.index?.id].filter(Boolean)))], [group]);
  useEffect(() => {
    for (const other of needed) if (!buffers[other]) readBuffer(other);
  }, [needed.join(" ")]);

  // Each buffer's bytes, decoded once for each reading of it.
  const decoded = useRef(new WeakMap());
  const mesh = useMemo(() => {
    if (!group) return null;
    return meshOf(group.draws, (other) => {
      const read = buffers[other];
      if (!read?.after) return undefined;
      if (!decoded.current.has(read)) decoded.current.set(read, hexBytes(read.after));
      return decoded.current.get(read);
    });
  }, [group, buffers]);

  if (!group) return null;
  const unreadable = mesh?.missing && buffers[mesh.missing]?.error;
  const submitted = needed.some((other) => buffers[other]?.submitted);
  const set = (location, change) => setAttributes((list) => list.map((attribute) =>
    (attribute.location === location ? { ...attribute, ...change } : attribute)));
  const triangles = mesh?.primitives.filter((primitive) => primitive.length === 3).length ?? 0;
  return (
    <div className="vertex-view">
      {groups.length > 1 && (
        <select value={group.pipeline} onChange={(event) => setPipeline(event.target.value)}>
          {groups.map((candidate) => (
            <option key={candidate.pipeline} value={candidate.pipeline}>
              {candidate.pipeline} · {candidate.draws.length} {candidate.draws.length === 1 ? "draw" : "draws"}
            </option>
          ))}
        </select>
      )}
      <ul className="vertex-attributes">
        {attributes.map((attribute) => (
          <li key={attribute.location}>
            <label>
              <input type="checkbox" checked={attribute.on} disabled={!attribute.format.type}
                onChange={(event) => set(attribute.location, { on: event.target.checked })} />
              {attribute.name && <code>{attribute.name}</code>}
              <span className="debug-value-type">@location({attribute.location})</span> <span className="debug-value-type">{attribute.format.name}{attribute.perInstance ? " · per instance" : ""}</span>
            </label>
            <select value={attribute.as} disabled={!attribute.on} onChange={(event) => set(attribute.location, { as: event.target.value })}>
              <option value="position">position</option>
              <option value="vector">vector</option>
              <option value="colour">colour</option>
            </select>
          </li>
        ))}
      </ul>
      {unreadable ? <p className="empty-copy">Its draws read a buffer that cannot be read: {unreadable}</p>
        : !mesh || mesh.missing ? <p className="empty-copy">Reading…</p>
        : (
          <>
            <span className="debug-value-type">
              {group.draws[0].positions && `Positions in ${group.draws[0].positions.space}, y down (${group.draws[0].positions.by}) · `}
              {mesh.vertices.length} vertices · {triangles || mesh.primitives.length} {triangles ? "triangles" : group.draws[0].primitive + "s"} in {group.draws.length} {group.draws.length === 1 ? "draw" : "draws"}
              {submitted && ", as the buffers will be once submitted"}
            </span>
            <MeshCanvas key={group.pipeline} mesh={mesh} attributes={attributes.filter((attribute) => attribute.on)}
              yDown={Boolean(group.draws[0].positions?.yDown)} />
          </>
        )}
    </div>
  );
}

const token = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

function MeshCanvas({ mesh, attributes, yDown }) {
  const canvas = useRef(null);
  // How it is turned, in radians: about the vertical axis, then the
  // horizontal; positions whose y points down start turned over.
  const [turn, setTurn] = useState({ yaw: 0, pitch: yDown ? Math.PI : 0 });
  const positions = attributes.filter((attribute) => attribute.as === "position");
  const vectors = attributes.filter((attribute) => attribute.as === "vector");
  const colour = attributes.find((attribute) => attribute.as === "colour");

  useEffect(() => {
    const element = canvas.current;
    if (!element) return;
    const scale = window.devicePixelRatio || 1;
    const width = element.clientWidth;
    element.width = width * scale;
    element.height = HEIGHT * scale;
    const context = element.getContext("2d");
    context.setTransform(scale, 0, 0, scale, 0, 0);
    context.clearRect(0, 0, width, HEIGHT);
    const { vertices, primitives } = mesh;
    const colourAt = (vertex) => {
      const values = vertex[colour.location];
      return values ? colourOf(values, colour.format) : [0, 0, 0, 0];
    };
    const css = ([red, green, blue, alpha]) => `rgba(${red * 255}, ${green * 255}, ${blue * 255}, ${alpha})`;
    if (!positions.length) {
      // Colours alone: a swatch for each vertex, in order.
      if (colour) {
        const size = Math.max(2, Math.min(16, Math.floor(Math.sqrt((width * HEIGHT) / Math.max(vertices.length, 1)))));
        const across = Math.floor(width / size);
        vertices.forEach((vertex, at) => {
          context.fillStyle = css(colourAt(vertex));
          context.fillRect((at % across) * size, Math.floor(at / across) * size, size - 1, size - 1);
        });
      }
      return;
    }
    const point = (vertex, attribute) => {
      const values = vertex[attribute.location] ?? [];
      return [values[0] ?? 0, values[1] ?? 0, values[2] ?? 0];
    };
    // Centred on the positions' middle, scaled so they fit, then turned.
    const all = vertices.flatMap((vertex) => positions.map((attribute) => point(vertex, attribute))).filter((p) => p.every(Number.isFinite));
    if (!all.length) return;
    const low = [0, 1, 2].map((axis) => Math.min(...all.map((p) => p[axis])));
    const high = [0, 1, 2].map((axis) => Math.max(...all.map((p) => p[axis])));
    const middle = low.map((value, axis) => (value + high[axis]) / 2);
    const radius = Math.max(1e-9, ...all.map((p) => Math.hypot(p[0] - middle[0], p[1] - middle[1], p[2] - middle[2])));
    const [cy, sy, cp, sp] = [Math.cos(turn.yaw), Math.sin(turn.yaw), Math.cos(turn.pitch), Math.sin(turn.pitch)];
    const turned = ([x, y, z]) => {
      const [dx, dy, dz] = [x - middle[0], y - middle[1], z - middle[2]];
      const rz = -dx * sy + dz * cy;
      return [dx * cy + dz * sy, dy * cp - rz * sp];
    };
    // Scaled so it fills the canvas as turned, with a margin.
    const flat = all.map(turned);
    const span = [0, 1].map((axis) => Math.max(1e-9, ...flat.map((p) => Math.abs(p[axis]))));
    const fit = Math.min((width / 2 - 8) / span[0], (HEIGHT / 2 - 8) / span[1]);
    const project = (p) => {
      const [x, y] = turned(p);
      return [width / 2 + x * fit, HEIGHT / 2 - y * fit];
    };
    const ink = token("--text-muted") || "#888";
    for (const [which, attribute] of positions.entries()) {
      const shown = vertices.map((vertex) => project(point(vertex, attribute)));
      // Filled with its vertices' colour, under the lines.
      if (colour && which === 0) {
        for (const primitive of primitives) {
          if (primitive.length !== 3) continue;
          const channels = [0, 1, 2, 3].map((channel) => primitive.reduce((sum, at) => sum + colourAt(vertices[at])[channel], 0) / 3);
          context.fillStyle = css(channels);
          context.beginPath();
          primitive.forEach((at, corner) => (corner ? context.lineTo(...shown[at]) : context.moveTo(...shown[at])));
          context.closePath();
          context.fill();
        }
      }
      context.strokeStyle = which === 0 ? ink : token("--flow-write") || ink;
      context.globalAlpha = colour ? 0.35 : 0.8;
      context.lineWidth = 0.6;
      context.beginPath();
      for (const primitive of primitives) {
        if (primitive.length === 1) {
          const [x, y] = shown[primitive[0]];
          context.rect(x - 1, y - 1, 2, 2);
          continue;
        }
        primitive.forEach((at, corner) => (corner ? context.lineTo(...shown[at]) : context.moveTo(...shown[at])));
        if (primitive.length === 3) context.closePath();
      }
      context.stroke();
      context.globalAlpha = 1;
    }
    // Vectors from the first position, the longest a tenth of its size.
    for (const attribute of vectors) {
      const longest = Math.max(1e-9, ...vertices.map((vertex) => Math.hypot(...point(vertex, attribute))));
      const length = (radius * 0.1) / longest;
      context.strokeStyle = token("--flow-read") || ink;
      context.lineWidth = 1;
      context.beginPath();
      for (const vertex of vertices) {
        const from = point(vertex, positions[0]);
        const along = point(vertex, attribute);
        context.moveTo(...project(from));
        context.lineTo(...project(from.map((value, axis) => value + along[axis] * length)));
      }
      context.stroke();
    }
  }, [mesh, attributes, turn]);

  const drag = (event) => {
    if (!positions.length) return;
    const start = { x: event.clientX, y: event.clientY, ...turn };
    const move = (moved) => setTurn({
      yaw: start.yaw + (moved.clientX - start.x) / 100,
      // Free all the way round, so it can be turned over.
      pitch: start.pitch + (moved.clientY - start.y) / 100,
    });
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };
  return <canvas ref={canvas} className="vertex-canvas" style={{ height: HEIGHT }} onPointerDown={drag} title={positions.length ? "Drag to turn it" : undefined} />;
}
