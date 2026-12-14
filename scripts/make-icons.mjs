#!/usr/bin/env node
// Regenerates the plugin's PNG icon (Stream Deck requires PNG for it) without any
// image tooling: a tiny rounded-rectangle rasteriser and PNG encoder.
// The design mirrors docs/logo.svg.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const OUT = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), 'com.razkom.agentdeck.sdPlugin', 'imgs');
const hex = (c) => [parseInt(c.slice(1, 3), 16), parseInt(c.slice(3, 5), 16), parseInt(c.slice(5, 7), 16)];

const inRoundRect = (px, py, x, y, w, h, r) => {
  if (px < x || py < y || px > x + w || py > y + h) return false;
  const cx = Math.min(Math.max(px, x + r), x + w - r);
  const cy = Math.min(Math.max(py, y + r), y + h - r);
  return (px - cx) ** 2 + (py - cy) ** 2 <= r * r;
};

// Shapes in a 256x256 design space, painted in order.
const SHAPES = [
  { fill: '#16181d', test: (x, y) => inRoundRect(x, y, 0, 0, 256, 256, 56) },
  { fill: '#2f6fde', test: (x, y) => inRoundRect(x, y, 40, 40, 80, 80, 16) },
  { fill: '#ffb020', test: (x, y) => inRoundRect(x, y, 136, 40, 80, 80, 16) },
  { fill: '#22c55e', test: (x, y) => inRoundRect(x, y, 40, 136, 80, 80, 16) },
  { fill: '#4a505c', test: (x, y) => inRoundRect(x, y, 136, 136, 80, 80, 16) && !inRoundRect(x, y, 144, 144, 64, 64, 10) },
].map((s) => ({ ...s, rgb: hex(s.fill) }));

function render(size) {
  const SS = 4;
  const scale = 256 / size;
  const pixels = Buffer.alloc(size * size * 4);
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const x = (px + (sx + 0.5) / SS) * scale;
          const y = (py + (sy + 0.5) / SS) * scale;
          let hit = null;
          for (const shape of SHAPES) if (shape.test(x, y)) hit = shape;
          if (hit) {
            r += hit.rgb[0]; g += hit.rgb[1]; b += hit.rgb[2]; a += 1;
          }
        }
      }
      const i = (py * size + px) * 4;
      if (a) {
        pixels[i] = Math.round(r / a); pixels[i + 1] = Math.round(g / a); pixels[i + 2] = Math.round(b / a);
        pixels[i + 3] = Math.round((a / (SS * SS)) * 255);
      }
    }
  }
  return pixels;
}

const CRC = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  let crc = 0xffffffff;
  for (const byte of body) crc = CRC[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE((crc ^ 0xffffffff) >>> 0, body.length + 4);
  return out;
}
function png(size, rgba) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8; // bit depth
  header[9] = 6; // RGBA
  const rows = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) rgba.copy(rows, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', header), chunk('IDAT', zlib.deflateSync(rows, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

for (const [name, size] of [['plugin.png', 256], ['plugin@2x.png', 512]]) {
  fs.writeFileSync(path.join(OUT, name), png(size, render(size)));
  console.log(`wrote imgs/${name} (${size}x${size})`);
}
