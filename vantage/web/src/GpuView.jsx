// What the program's GPU resources are, and what a step did to them (see
// `server/debugger/metal.m`): textures as images, buffers as bytes, each
// change before and after, and the passes that made it.
import { useEffect, useMemo, useRef, useState } from "react";

// Metal's pixel formats this view can draw, by number (MTLPixelFormat).
const FORMATS = {
  70: { name: "rgba8", order: "rgba" },
  71: { name: "rgba8 sRGB", order: "rgba" },
  80: { name: "bgra8", order: "bgra" },
  81: { name: "bgra8 sRGB", order: "bgra" },
  115: { name: "rgba16 float", order: "half" },
  55: { name: "r32 float", order: "float" },
  252: { name: "depth32 float", order: "float" },
};

const formatName = (format) => FORMATS[format]?.name ?? `format ${format}`;

const INTERNAL = "(wgpu internal) ";

// A resource as people know it: its label, or what it is. wgpu's own
// resources are named without the prefix wgpu labels them with.
export function resourceName(resources, id) {
  const resource = resources?.[id];
  if (resource?.label) return resource.label.startsWith(INTERNAL) ? resource.label.slice(INTERNAL.length) : resource.label;
  return `${resource?.kind ?? "resource"} ${id}`;
}

// Whether wgpu made `resource` for itself rather than for the program.
export const isInternal = (resource) => Boolean(resource?.label?.startsWith(INTERNAL));

// A size in bytes, as people read it: 208 B, 512 KiB, 7.3 MiB.
export function formatBytes(bytes) {
  if (bytes == null) return "";
  if (bytes < 1024) return `${bytes} B`;
  const [value, unit] = bytes < 1024 ** 2 ? [bytes / 1024, "KiB"] : [bytes / 1024 ** 2, "MiB"];
  return `${Number.isInteger(value) ? value : value.toFixed(1)} ${unit}`;
}

// What a resource is, in a few words: a texture's size and format, a
// buffer's length.
export function resourceSize(resource) {
  if (!resource) return "";
  if (resource.kind === "texture") return `${resource.width}×${resource.height} ${formatName(resource.format)}`;
  return formatBytes(resource.length);
}

function half(bits) {
  const exponent = (bits >> 10) & 0x1f;
  const fraction = bits & 0x3ff;
  const sign = bits & 0x8000 ? -1 : 1;
  if (exponent === 0) return sign * 2 ** -14 * (fraction / 1024);
  if (exponent === 31) return fraction ? NaN : sign * Infinity;
  return sign * 2 ** (exponent - 15) * (1 + fraction / 1024);
}

// A texture read back, as RGBA pixels: colours as they are, one-channel
// float formats as grey from their smallest value to their largest. Null for
// a format this view cannot draw.
export function decodeTexture(texture) {
  const format = FORMATS[texture.format];
  if (!format || !texture.pixels) return null;
  const bytes = Uint8Array.from(atob(texture.pixels), (char) => char.charCodeAt(0));
  const { width, height, perRow } = texture;
  const data = new Uint8ClampedArray(width * height * 4);
  const view = new DataView(bytes.buffer);
  let low = Infinity;
  let high = -Infinity;
  if (format.order === "float") {
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      const value = view.getFloat32(y * perRow + x * 4, true);
      if (Number.isFinite(value)) { low = Math.min(low, value); high = Math.max(high, value); }
    }
  }
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const out = (y * width + x) * 4;
      if (format.order === "rgba" || format.order === "bgra") {
        const at = y * perRow + x * 4;
        const [r, b] = format.order === "rgba" ? [bytes[at], bytes[at + 2]] : [bytes[at + 2], bytes[at]];
        data.set([r, bytes[at + 1], b, 255], out);
      } else if (format.order === "half") {
        const at = y * perRow + x * 8;
        const channel = (index) => Math.round(Math.min(1, Math.max(0, half(view.getUint16(at + index * 2, true)))) * 255);
        data.set([channel(0), channel(1), channel(2), 255], out);
      } else {
        const value = view.getFloat32(y * perRow + x * 4, true);
        const grey = high > low ? Math.round(((value - low) / (high - low)) * 255) : 0;
        data.set([grey, grey, grey, 255], out);
      }
    }
  }
  return { width, height, data };
}

// Where two images of one size differ: each changed pixel bright, by how
// much it changed, over a dim copy of `after`; and how many changed.
export function diffImages(before, after) {
  const data = new Uint8ClampedArray(after.data.length);
  let changed = 0;
  for (let at = 0; at < data.length; at += 4) {
    const delta = Math.max(...[0, 1, 2].map((channel) => Math.abs(after.data[at + channel] - before.data[at + channel])));
    if (delta > 0) {
      changed += 1;
      const level = Math.min(255, 96 + delta * 4);
      data.set([level, level, 0, 255], at);
    } else {
      data.set([after.data[at] / 5, after.data[at + 1] / 5, after.data[at + 2] / 5, 255], at);
    }
  }
  return { image: { width: after.width, height: after.height, data }, changed };
}

// An image (`decodeTexture`'s) on a canvas.
function Pixels({ image, title }) {
  const canvas = useRef(null);
  useEffect(() => {
    const element = canvas.current;
    if (!element) return;
    element.width = image.width;
    element.height = image.height;
    element.getContext("2d").putImageData(new ImageData(image.data, image.width, image.height), 0, 0);
  }, [image]);
  return <canvas ref={canvas} className="gpu-image" title={title} />;
}

function TextureImage({ texture }) {
  const image = useMemo(() => (texture.error ? null : decodeTexture(texture)), [texture]);
  if (texture.error) return <p className="form-error">{texture.error}</p>;
  if (!image) return <p className="empty-copy">Read back, but this view cannot draw {formatName(texture.format)} yet.</p>;
  return <Pixels image={image} title={`${texture.width}×${texture.height} ${formatName(texture.format)}`} />;
}

// A texture a step wrote: what it held after, before, and where they differ.
function TextureChange({ before, after }) {
  const [shown, setShown] = useState("after");
  const images = useMemo(() => ({
    before: before && !before.error ? decodeTexture(before) : null,
    after: after && !after.error ? decodeTexture(after) : null,
  }), [before, after]);
  const diff = useMemo(() => (
    images.before && images.after && images.before.data.length === images.after.data.length
      ? diffImages(images.before, images.after) : null
  ), [images]);
  const choices = [["before", "Before"], ["after", "After"], ["diff", "Diff"]];
  let body;
  if (shown === "diff") {
    body = diff
      ? <><Pixels image={diff.image} title="Changed pixels in yellow" /><span className="debug-value-type">{diff.changed} pixel{diff.changed === 1 ? "" : "s"} changed</span></>
      : <p className="empty-copy">{before?.error ?? "Waiting for both images…"}</p>;
  } else {
    const texture = shown === "before" ? before : after;
    body = texture ? <TextureImage texture={texture} /> : <p className="empty-copy">Reading…</p>;
  }
  return (
    <>
      <div className="gpu-compare" role="tablist">
        {choices.map(([value, label]) => (
          <button key={value} type="button" role="tab" aria-selected={shown === value} className={shown === value ? "toggle active" : "toggle"} onClick={() => setShown(value)}>{label}</button>
        ))}
      </div>
      {body}
    </>
  );
}

// A step's GPU work in a few words, for the status line.
export function gpuSummary(gpu) {
  const calls = gpu?.calls ?? [];
  const count = (op) => calls.filter((call) => call.op === op).length;
  const parts = [
    [count("render pass"), "render pass", "render passes"],
    [count("compute pass"), "compute pass", "compute passes"],
    [count("copy"), "copy", "copies"],
    [count("commit"), "commit", "commits"],
    [count("present"), "present", "presents"],
  ].filter(([n]) => n > 0).map(([n, one, many]) => `${n} ${n === 1 ? one : many}`);
  return parts.length ? ` · GPU: ${parts.join(", ")}` : "";
}

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

// The passes of a step, in order, each as a line: what it wrote and how
// much work it did.
export function passList(gpu) {
  const name = (id) => resourceName(gpu?.resources, id);
  const passes = [];
  const byEncoder = new Map();
  for (const call of gpu?.calls ?? []) {
    if (call.op === "render pass" || call.op === "compute pass" || call.op === "copy pass") {
      const pass = { kind: call.op, targets: (call.attachments ?? []).map((a) => name(a.texture.id)), counts: {}, copies: [] };
      passes.push(pass);
      byEncoder.set(call.encoder, pass);
    } else if (call.op === "end pass") {
      const pass = byEncoder.get(call.encoder);
      if (pass) pass.counts = call.counts ?? {};
    } else if (call.op === "copy" || call.op === "fill") {
      const line = call.op === "fill" ? `fill ${name(call.to)}` : `${name(call.from)} → ${name(call.to)}`;
      // A copy pass begun in an earlier step goes on with its copies here.
      if (!byEncoder.has(call.encoder)) {
        const pass = { kind: "copy pass", targets: [], counts: {}, copies: [] };
        passes.push(pass);
        byEncoder.set(call.encoder, pass);
      }
      byEncoder.get(call.encoder).copies.push(line);
    } else if (call.op === "present") {
      passes.push({ kind: "present", targets: call.frame ? [name(call.frame.id)] : [], counts: {}, copies: [] });
    }
  }
  return passes.map((pass) => {
    if (pass.kind === "present") return "present the frame";
    if (pass.kind === "render pass") {
      const draws = pass.counts.draws ?? 0;
      return `render pass into ${pass.targets.join(", ") || "nothing"} (${plural(draws, "draw", "draws")})`;
    }
    if (pass.kind === "compute pass") return `compute pass (${plural(pass.counts.dispatches ?? 0, "dispatch", "dispatches")})`;
    return pass.copies.length ? `copy pass: ${pass.copies.join("; ")}` : "copy pass";
  });
}

// The passes of a step in a few words: 1 copy pass, 2 render passes (5
// draws), 1 present.
export function passSummary(gpu) {
  const calls = gpu?.calls ?? [];
  const count = (op) => calls.filter((call) => call.op === op).length;
  const draws = calls.filter((call) => call.op === "end pass").reduce((sum, call) => sum + (call.counts?.draws ?? 0), 0);
  const parts = [];
  // Copy passes, counting those begun in an earlier step.
  const copyPasses = new Set(calls.filter((call) => call.op === "copy pass" || call.op === "copy" || call.op === "fill").map((call) => call.encoder)).size;
  if (copyPasses) parts.push(plural(copyPasses, "copy pass", "copy passes"));
  if (count("render pass")) parts.push(`${plural(count("render pass"), "render pass", "render passes")} (${plural(draws, "draw", "draws")})`);
  if (count("compute pass")) parts.push(plural(count("compute pass"), "compute pass", "compute passes"));
  if (count("present")) parts.push(plural(count("present"), "present", "presents"));
  return parts.join(", ");
}

// A texture: its image once read back, or, when the step changed it, what
// it held before and after, and where they differ.
export function GpuTexture({ id, gpu, textures, changed }) {
  const resource = gpu?.resources?.[id] ?? {};
  const after = textures[id];
  let body;
  if (resource.framebufferOnly) body = <p className="empty-copy">Only drawn to; it cannot be read.</p>;
  else if (changed) body = <TextureChange before={textures[`${id} before`]} after={after} />;
  else body = after ? <TextureImage texture={after} /> : <p className="empty-copy">Reading…</p>;
  return (
    <li className="gpu-texture">
      <ResourceHead id={id} gpu={gpu} />
      {body}
    </li>
  );
}

function ResourceHead({ id, gpu }) {
  const resource = gpu?.resources?.[id];
  const name = resourceName(gpu?.resources, id);
  return (
    <div className="gpu-resource-head">
      <span className="gpu-name" title={name}>{name}</span>
      {isInternal(resource) && <span className="gpu-tag">wgpu</span>}
      <span className="debug-value-type">{resourceSize(resource)}</span>
    </div>
  );
}

// Buffers, one row each: name and size.
export function BufferRows({ ids, gpu, resources }) {
  const all = resources ?? gpu?.resources;
  return (
    <ul className="gpu-rows">
      {ids.map((id) => {
        const name = resourceName(all, id);
        return (
          <li key={id}>
            <span className="gpu-name" title={name}>{name}</span>
            {isInternal(all?.[id]) && <span className="gpu-tag">wgpu</span>}
            <span className="debug-value-type">{resourceSize(all?.[id])}</span>
          </li>
        );
      })}
    </ul>
  );
}

// The rows of 16 bytes where `before` and `after` (hex) differ, each byte
// marked if it changed; every row when there is nothing to compare with.
export function changedRows(before, after) {
  const bytes = (hex) => hex?.match(/../g) ?? [];
  const old = bytes(before);
  const now = bytes(after);
  const rows = [];
  for (let offset = 0; offset < now.length; offset += 16) {
    const cells = now.slice(offset, offset + 16).map((byte, index) => ({ byte, changed: before != null && old[offset + index] !== byte }));
    if (before == null || cells.some((cell) => cell.changed)) rows.push({ offset, cells, was: old.slice(offset, offset + 16) });
  }
  return rows;
}

const MAX_ROWS = 24;

// A buffer the step changed: the rows of bytes that differ, before and
// after, changed bytes marked.
export function BufferChange({ id, gpu, bytes }) {
  let body;
  if (!bytes) body = <p className="empty-copy">Reading…</p>;
  else if (bytes.error) body = <p className="empty-copy">{bytes.error}</p>;
  else {
    const rows = changedRows(bytes.before, bytes.after);
    const changed = rows.reduce((sum, row) => sum + row.cells.filter((cell) => cell.changed).length, 0);
    if (bytes.before != null && changed === 0) {
      body = <p className="empty-copy">Written, with the same bytes it held before.</p>;
    } else body = (
      <>
        <span className="debug-value-type">
          {bytes.before == null ? "No bytes from before the step; as it is now:" : `${plural(changed, "byte", "bytes")} changed`}
        </span>
        <pre className="gpu-bytes">
          {rows.slice(0, MAX_ROWS).map((row) => (
            <span key={row.offset}>
              {bytes.before != null && <span className="gpu-bytes-was">{row.offset.toString(16).padStart(4, "0")}  {row.was.join(" ")}{"\n"}</span>}
              {row.offset.toString(16).padStart(4, "0")}  {row.cells.map((cell, index) => (
                <span key={index} className={cell.changed ? "gpu-byte-changed" : undefined}>{cell.byte}{index < row.cells.length - 1 ? " " : ""}</span>
              ))}{"\n"}
            </span>
          ))}
          {rows.length > MAX_ROWS && `… and ${rows.length - MAX_ROWS} more rows`}
        </pre>
      </>
    );
  }
  return (
    <li className="gpu-texture">
      <ResourceHead id={id} gpu={gpu} />
      {body}
    </li>
  );
}
