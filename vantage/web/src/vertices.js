// A draw's vertices, read from the bytes of the buffers it draws from, by
// the layout its pipeline declares (see the Metal plugin's `described_draw`).

export function hexBytes(hex) {
  const bytes = new Uint8Array(hex.length / 2);
  for (let at = 0; at < bytes.length; at += 1) bytes[at] = parseInt(hex.substr(at * 2, 2), 16);
  return bytes;
}

const SIZES = { u8: 1, i8: 1, u16: 2, i16: 2, f16: 2, f32: 4, u32: 4, i32: 4 };

function half(bits) {
  const exponent = (bits >> 10) & 0x1f;
  const fraction = bits & 0x3ff;
  const sign = bits & 0x8000 ? -1 : 1;
  if (exponent === 0) return sign * 2 ** -14 * (fraction / 1024);
  if (exponent === 31) return fraction ? NaN : sign * Infinity;
  return sign * 2 ** (exponent - 15) * (1 + fraction / 1024);
}

// Attribute `format`'s components at `at` in `view`, integers normalized as
// the format says; null past the end.
export function readAttribute(view, at, format) {
  const size = SIZES[format.type];
  if (!size || at < 0 || at + size * format.count > view.byteLength) return null;
  const values = [];
  for (let component = 0; component < format.count; component += 1) {
    const offset = at + component * size;
    let value;
    switch (format.type) {
      case "u8": value = view.getUint8(offset); if (format.normalized) value /= 255; break;
      case "i8": value = view.getInt8(offset); if (format.normalized) value = Math.max(value / 127, -1); break;
      case "u16": value = view.getUint16(offset, true); if (format.normalized) value /= 65535; break;
      case "i16": value = view.getInt16(offset, true); if (format.normalized) value = Math.max(value / 32767, -1); break;
      case "f16": value = half(view.getUint16(offset, true)); break;
      case "f32": value = view.getFloat32(offset, true); break;
      case "u32": value = view.getUint32(offset, true); break;
      default: value = view.getInt32(offset, true);
    }
    values.push(value);
  }
  return format.bgra ? [values[2], values[1], values[0], values[3]] : values;
}

// An attribute's values as a colour, each channel 0..1: a single 32-bit
// integer as four bytes (red first), integers not normalized by their
// type's largest value, a missing alpha as opaque.
export function colourOf(values, format) {
  if (format.count === 1 && (format.type === "u32" || format.type === "i32")) {
    const packed = values[0] >>> 0;
    return [0, 8, 16, 24].map((shift) => ((packed >>> shift) & 0xff) / 255);
  }
  const largest = { u8: 255, i8: 127, u16: 65535, i16: 32767, u32: 4294967295, i32: 2147483647 }[format.type];
  const channels = values.map((value) => (format.normalized || !largest ? value : value / largest));
  while (channels.length < 3) channels.push(channels.length === 1 ? channels[0] : 0);
  if (channels.length < 4) channels.push(1);
  return channels.slice(0, 4).map((value) => Math.min(1, Math.max(0, value)));
}

const CORNERS = { point: 1, line: 2, "line-strip": 2, triangle: 3, "triangle-strip": 3 };

// The vertices `draws` draw, each its attributes' values by location, and
// the primitives they make (each the vertices' places in that list), from
// the buffers' bytes (`bytesOf(id)`, a Uint8Array or undefined while
// unread). `missing` names a buffer not read yet, or what could not be.
export function meshOf(draws, bytesOf) {
  const vertices = [];
  const primitives = [];
  for (const draw of draws) {
    const views = new Map();
    for (const id of [...draw.buffers.map((buffer) => buffer.id), draw.index?.id].filter(Boolean)) {
      const bytes = bytesOf(id);
      if (!bytes) return { vertices, primitives, missing: id };
      views.set(id, new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    }
    // Which vertex each of the draw's corners is.
    const order = [];
    if (draw.index) {
      const view = views.get(draw.index.id);
      const size = draw.index.type === "u32" ? 4 : 2;
      for (let at = 0; at < draw.count; at += 1) {
        const offset = draw.index.offset + at * size;
        if (offset + size > view.byteLength) break;
        const index = size === 4 ? view.getUint32(offset, true) : view.getUint16(offset, true);
        order.push(index + (draw.baseVertex ?? 0));
      }
    } else {
      for (let at = 0; at < draw.count; at += 1) order.push(draw.start + at);
    }
    const place = new Map();
    const placeOf = (index) => {
      if (place.has(index)) return place.get(index);
      const vertex = {};
      for (const buffer of draw.buffers) {
        const view = views.get(buffer.id);
        // An instance's attributes are the first instance's.
        const base = buffer.offset + (buffer.perInstance ? 0 : index * buffer.stride);
        for (const attribute of buffer.attributes) {
          if (!attribute.format.type) continue;
          vertex[attribute.location] = readAttribute(view, base + attribute.offset, attribute.format);
        }
      }
      place.set(index, vertices.length);
      vertices.push(vertex);
      return vertices.length - 1;
    };
    const corners = CORNERS[draw.primitive] ?? 3;
    const strip = draw.primitive.endsWith("strip");
    const places = order.map(placeOf);
    for (let at = 0; at + corners <= places.length; at += strip ? 1 : corners) {
      primitives.push(places.slice(at, at + corners));
    }
  }
  return { vertices, primitives, missing: null };
}

// Draws that use the same pipeline, so the same layout: they show together.
export function drawGroups(draws) {
  const groups = new Map();
  for (const draw of draws) {
    if (!groups.has(draw.pipeline)) groups.set(draw.pipeline, []);
    groups.get(draw.pipeline).push(draw);
  }
  return [...groups].map(([pipeline, list]) => ({ pipeline, draws: list }));
}

// A layout's attributes, each with how it shows at first: the first with
// two or more float components as a position, the others off, guessed as
// a colour (four normalized bytes, or one 32-bit integer), a vector (three
// floats), or else a position.
export function attributesOf(draw) {
  let placed = false;
  return draw.buffers.flatMap((buffer) => buffer.attributes.map((attribute) => {
    const { format } = attribute;
    const floats = format.type === "f32" || format.type === "f16";
    const first = !placed && floats && format.count >= 2;
    if (first) placed = true;
    const colour = (format.normalized && format.count >= 3) || (format.count === 1 && format.type === "u32");
    return {
      ...attribute, perInstance: buffer.perInstance, on: first,
      as: first ? "position" : colour ? "colour" : floats && format.count === 3 ? "vector" : "position",
    };
  }));
}
