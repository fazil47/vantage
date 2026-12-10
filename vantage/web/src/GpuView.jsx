// What a step asked Metal to do (see `server/debugger/metal.m`): what it
// wrote, each texture readable as an image, and the calls in order.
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

// A resource as people know it: its label, or what it is.
export function resourceName(resources, id) {
  const resource = resources?.[id];
  if (resource?.label) return resource.label;
  return `${resource?.kind ?? "resource"} ${id}`;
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

// What the calls of a step wrote: render targets kept after their pass,
// copies' destinations, and textures written from the CPU.
export function written(gpu) {
  const ids = new Set();
  for (const call of gpu?.calls ?? []) {
    if (call.op === "render pass") {
      // MTLStoreActionDontCare (0) throws the result away.
      for (const attachment of call.attachments ?? []) if (attachment.store !== 0) ids.add(attachment.texture.id);
    } else if (call.op === "copy" && call.to) ids.add(call.to);
    else if (call.op === "write texture") ids.add(call.id);
    // The frame a present showed, as the recorder copied it.
    else if (call.op === "present" && call.frame) ids.add(call.frame.id);
  }
  return [...ids];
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

function describe(call, resources) {
  const name = (id) => resourceName(resources, id);
  switch (call.op) {
    case "render pass": {
      const targets = (call.attachments ?? []).map((a) => `${a.role} → ${name(a.texture.id)}`).join(", ");
      return `render pass writing ${targets || "nothing"}`;
    }
    case "end pass": {
      const counts = Object.entries(call.counts ?? {}).map(([what, n]) => `${n} ${what}`).join(", ");
      return counts ? `  … ${counts}` : null;
    }
    case "copy": return `copy ${name(call.from)} → ${name(call.to)}${call.bytes ? ` (${call.bytes} bytes)` : ""}`;
    case "new texture": return `new texture ${call.width}×${call.height} ${formatName(call.format)}`;
    case "new buffer": return `new buffer, ${call.length} bytes`;
    case "label": return `named ${call.id} “${call.label}”`;
    case "write texture": return `write into ${name(call.id)} from the CPU`;
    case "completed": return call.error ? `GPU finished, with an error: ${call.error}` : "GPU finished a command buffer";
    case "loaded": return `Metal recorder loaded (${call.device})`;
    case "present": return call.frame ? `present the frame (copied as “${name(call.frame.id)}”)` : "present the frame";
    default: return call.op;
  }
}

// Textures, by id: each one's name, size and format, and its image once
// read back.
// One the step wrote shows before and after, and their difference.
export function GpuTextures({ ids, gpu, textures, written = [] }) {
  return (
    <ul className="gpu-textures">
      {ids.map((id) => {
        const resource = gpu?.resources?.[id] ?? {};
        const texture = textures[id];
        return (
          <li key={id}>
            <div className="gpu-texture-head">
              <span className="gpu-name">{resourceName(gpu?.resources, id)}</span>
              <span className="debug-value-type">{resource.width}×{resource.height} {formatName(resource.format)}</span>
            </div>
            {resource.framebufferOnly
              ? <p className="empty-copy">Only drawn to; it cannot be read.</p>
              : written.includes(id)
                ? <TextureChange before={textures[`${id} before`]} after={texture} />
                : texture ? <TextureImage texture={texture} /> : <p className="empty-copy">Reading…</p>}
          </li>
        );
      })}
    </ul>
  );
}

// Buffers, by id: each one's name and size.
export function GpuBuffers({ ids, gpu }) {
  return (
    <ul className="gpu-buffers">
      {ids.map((id) => (
        <li key={id}>
          <span className="gpu-name">{resourceName(gpu?.resources, id)}</span>
          {gpu?.resources?.[id]?.length != null && <span className="debug-value-type">{gpu.resources[id].length} bytes</span>}
        </li>
      ))}
    </ul>
  );
}

// A step's Metal calls, in order.
export function GpuCalls({ gpu }) {
  const lines = (gpu?.calls ?? []).map((call) => describe(call, gpu.resources)).filter(Boolean);
  if (!lines.length) return <p className="empty-copy">None.</p>;
  return <pre className="gpu-calls">{lines.join("\n")}{gpu.more ? `\n… and ${gpu.more} more` : ""}</pre>;
}
