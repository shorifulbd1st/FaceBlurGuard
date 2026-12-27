// Draws the extension icons (a shield with a soft blurred circle) and saves
// them as PNG files. No image library needed. Run with: npm run make-icons
import { writeFileSync, mkdirSync } from 'node:fs';
import { deflateSync, crc32 } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const outDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../extension/icons');
const SAMPLES = 6; // sub-pixels per pixel side, for smooth edges

const mix = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);
const clamp = (v) => Math.min(1, Math.max(0, v));

// Half the width of the shield at height y (coordinates 0..1), or -1 outside.
function shieldHalfWidth(y) {
  if (y < 0.04 || y > 0.97) return -1;
  const top = 0.43 - 0.05 * clamp((0.12 - y) / 0.08) ** 2;
  if (y < 0.5) return top;
  return 0.43 * Math.sqrt(Math.max(0, 1 - ((y - 0.5) / 0.47) ** 2)) ** 1.15;
}

// Colour [r, g, b] of a point, or null if it is outside the shield.
function colorAt(x, y) {
  if (Math.abs(x - 0.5) > shieldHalfWidth(y)) return null;
  const base = mix([20, 148, 136], [13, 84, 88], y);
  const distance = Math.hypot(x - 0.5, y - 0.45);
  const glow = 1 - clamp((distance - 0.1) / 0.2);
  return mix(base, [236, 253, 250], glow * glow * (3 - 2 * glow)); // soft edge
}

function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), body.length + 4);
  return out;
}

function makePng(size) {
  const rows = Buffer.alloc(size * (size * 4 + 1)); // each row starts with a 0 byte
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      const sum = [0, 0, 0];
      let hits = 0;
      for (let i = 0; i < SAMPLES * SAMPLES; i++) {
        const x = (px + ((i % SAMPLES) + 0.5) / SAMPLES) / size;
        const y = (py + (Math.floor(i / SAMPLES) + 0.5) / SAMPLES) / size;
        const color = colorAt(x, y);
        if (!color) continue;
        hits++;
        color.forEach((v, c) => (sum[c] += v));
      }
      if (!hits) continue;
      const at = py * (size * 4 + 1) + 1 + px * 4;
      sum.forEach((v, c) => (rows[at + c] = Math.round(v / hits)));
      rows[at + 3] = Math.round((255 * hits) / SAMPLES ** 2);
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 6, 0, 0, 0], 8); // 8 bits per channel, RGBA
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

mkdirSync(outDir, { recursive: true });
for (const size of [16, 32, 48, 128]) writeFileSync(path.join(outDir, `icon${size}.png`), makePng(size));
console.log('Icons written to', outDir);
