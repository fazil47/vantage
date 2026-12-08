// What a step asked Metal to do (see `server/debugger/metal.m`): what it
// wrote, each texture readable as an image, and the calls in order.
import { useEffect, useRef } from "react";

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

// A texture read back, drawn on a canvas: colours as they are, one-channel
// float formats as grey from their smallest value to their largest.
function TextureImage({ texture }) {
  const canvas = useRef(null);
  useEffect(() => {
    const element = canvas.current;
    const format = FORMATS[texture.format];
    if (!element || !format || !texture.pixels) return;
    const bytes = Uint8Array.from(atob(texture.pixels), (char) => char.charCodeAt(0));
    const { width, height, perRow } = texture;
    element.width = width;
    element.height = height;
    const context = element.getContext("2d");
    const image = context.createImageData(width, height);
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
          image.data.set([r, bytes[at + 1], b, 255], out);
        } else if (format.order === "half") {
          const at = y * perRow + x * 8;
          const channel = (index) => Math.round(Math.min(1, Math.max(0, half(view.getUint16(at + index * 2, true)))) * 255);
          image.data.set([channel(0), channel(1), channel(2), 255], out);
        } else {
          const value = view.getFloat32(y * perRow + x * 4, true);
          const grey = high > low ? Math.round(((value - low) / (high - low)) * 255) : 0;
          image.data.set([grey, grey, grey, 255], out);
        }
      }
    }
    context.putImageData(image, 0, 0);
  }, [texture]);
  if (texture.error) return <p className="form-error">{texture.error}</p>;
  if (!FORMATS[texture.format]) return <p className="empty-copy">Read back, but this view cannot draw {formatName(texture.format)} yet.</p>;
  return <canvas ref={canvas} className="gpu-image" title={`${texture.width}×${texture.height} ${formatName(texture.format)}`} />;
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

export default function GpuView({ gpu, textures, onShow }) {
  if (!gpu) {
    return <p className="empty-copy">The program was started without Vantage's Metal recorder.</p>;
  }
  const changed = written(gpu);
  const lines = gpu.calls.map((call) => describe(call, gpu.resources)).filter(Boolean);
  return (
    <div className="gpu-view">
      <h4>Written by this step</h4>
      {changed.length ? (
        <ul className="gpu-written">
          {changed.map((id) => {
            const resource = gpu.resources?.[id];
            const texture = textures[id];
            return (
              <li key={id}>
                <span className="gpu-name">{resourceName(gpu.resources, id)}</span>
                {resource?.kind === "texture" && <span className="debug-value-type">{resource.width}×{resource.height} {formatName(resource.format)}</span>}
                {resource?.kind === "texture" && <button type="button" className="debug-link" onClick={() => onShow(id)}>{texture ? "show again" : "show"}</button>}
                {texture && <TextureImage texture={texture} />}
              </li>
            );
          })}
        </ul>
      ) : <p className="empty-copy">This step wrote no GPU resource.</p>}
      <h4>All textures so far</h4>
      {gpu.textures?.length ? (
        <ul className="gpu-written">
          {gpu.textures.map((texture) => (
            <li key={texture.id}>
              <span className="gpu-name">{texture.label || `texture ${texture.id}`}</span>
              <span className="debug-value-type">{texture.width}×{texture.height} {formatName(texture.format)}</span>
              {texture.framebufferOnly
                ? <span className="debug-value-type">only drawn to, cannot be read</span>
                : <button type="button" className="debug-link" onClick={() => onShow(texture.id)}>{textures[texture.id] ? "show again" : "show"}</button>}
              {textures[texture.id] && !changed.includes(texture.id) && <TextureImage texture={textures[texture.id]} />}
            </li>
          ))}
        </ul>
      ) : <p className="empty-copy">No texture made yet.</p>}
      <h4>Metal calls</h4>
      {lines.length ? <pre className="gpu-calls">{lines.join("\n")}{gpu.more ? `\n… and ${gpu.more} more` : ""}</pre> : <p className="empty-copy">None.</p>}
    </div>
  );
}
