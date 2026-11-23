import { deflateSync } from "node:zlib";
import type { RgbaImage } from "./image.ts";

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "ascii");
  Buffer.from(data).copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

/** Animated PNG with every frame full-size; `fps` sets each frame's delay. Loops forever. */
export function encodeApng(frames: RgbaImage[], fps: number): Buffer {
  const { width: W, height: H } = frames[0]!;
  const u32 = (...values: number[]) => {
    const b = Buffer.alloc(values.length * 4);
    values.forEach((v, i) => b.writeUInt32BE(v, i * 4));
    return b;
  };
  const ihdr = Buffer.concat([u32(W, H), Buffer.from([8, 6, 0, 0, 0])]);
  const parts: Buffer[] = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("acTL", u32(frames.length, 0))];
  let seq = 0;
  frames.forEach((frame, i) => {
    const fctl = Buffer.alloc(26);
    fctl.writeUInt32BE(seq++, 0);
    fctl.writeUInt32BE(W, 4);
    fctl.writeUInt32BE(H, 8);
    fctl.writeUInt32BE(0, 12);
    fctl.writeUInt32BE(0, 16);
    fctl.writeUInt16BE(1, 20); // delay = 1 / fps seconds
    fctl.writeUInt16BE(fps, 22);
    fctl[24] = 0; // dispose: none (every frame is full-size and opaque)
    fctl[25] = 0; // blend: source
    parts.push(chunk("fcTL", fctl));
    const raw = Buffer.alloc((W * 4 + 1) * H);
    for (let y = 0; y < H; y++) Buffer.from(frame.data.buffer, frame.data.byteOffset + y * W * 4, W * 4).copy(raw, y * (W * 4 + 1) + 1);
    const data = deflateSync(raw, { level: 9 });
    if (i === 0) parts.push(chunk("IDAT", data));
    else parts.push(chunk("fdAT", Buffer.concat([u32(seq++), data])));
  });
  parts.push(chunk("IEND", new Uint8Array()));
  return Buffer.concat(parts);
}
