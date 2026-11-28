import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ASSETS_DIR = path.join(ROOT, 'assets');
fs.mkdirSync(ASSETS_DIR, { recursive: true });

// CRC32 for PNG chunks
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const typeBytes = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.concat([typeBytes, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(crcBuf), 0);
  return Buffer.concat([len, typeBytes, data, crc]);
}

function encodePngRgba(width, height, rgba) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter None
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }

  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    sig,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', idat),
    makeChunk('IEND', Buffer.alloc(0))
  ]);
}

function sdfRoundedBox(px, py, cx, cy, hw, hh, r) {
  const qx = Math.abs(px - cx) - hw + r;
  const qy = Math.abs(py - cy) - hh + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

function inToriiGate(u, v) {
  // u, v in [0, 1]
  // Top curved kasagi lintel
  const curve = 0.045 * Math.pow((u - 0.5) * 2, 2);
  const topY = 0.27 - curve;
  if (u >= 0.14 && u <= 0.86 && v >= topY - 0.042 && v <= topY + 0.046) {
    return true;
  }
  // Secondary nuki crossbar
  if (u >= 0.20 && u <= 0.80 && v >= 0.41 && v <= 0.485) {
    return true;
  }
  // Center gakuzuka strut
  if (u >= 0.455 && u <= 0.545 && v >= topY + 0.03 && v <= 0.43) {
    return true;
  }
  // Left & right pillars (hashira)
  if (u >= 0.275 && u <= 0.365 && v >= 0.31 && v <= 0.82) {
    return true;
  }
  if (u >= 0.635 && u <= 0.725 && v >= 0.31 && v <= 0.82) {
    return true;
  }
  // Subtle pillar bases
  if ((u >= 0.25 && u <= 0.39 || u >= 0.61 && u <= 0.75) && v >= 0.77 && v <= 0.83) {
    return true;
  }
  return false;
}

function renderIcon(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const ss = 4; // 4x4 supersampling for crisp anti-aliasing

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let rAcc = 0, gAcc = 0, bAcc = 0, aAcc = 0;

      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const u = (x + (sx + 0.5) / ss) / size;
          const v = (y + (sy + 0.5) / ss) / size;

          const d = sdfRoundedBox(u, v, 0.5, 0.5, 0.47, 0.47, 0.21);
          if (d > 0) continue;

          // Rich diagonal vermilion -> rose -> indigo gradient
          const t = Math.max(0, Math.min(1, u * 0.55 + v * 0.65 - 0.1));
          let r = 239 * (1 - t) + 79 * t;
          let g = 68 * (1 - t) + 70 * t;
          let b = 68 * (1 - t) + 229 * t;

          // Subtle top sheen
          if (v < 0.45) {
            const sheen = (0.45 - v) * 0.28;
            r = Math.min(255, r + 255 * sheen);
            g = Math.min(255, g + 255 * sheen);
            b = Math.min(255, b + 255 * sheen);
          }

          // Crisp white Torii silhouette with soft drop shadow
          if (inToriiGate(u, v)) {
            r = 255;
            g = 255;
            b = 255;
          } else if (inToriiGate(u - 0.015, v - 0.02)) {
            r *= 0.62;
            g *= 0.62;
            b *= 0.62;
          }

          // Small OmniRoute routing accent dot at bottom center
          const dotDist = Math.hypot(u - 0.5, v - 0.69);
          if (dotDist < 0.055) {
            r = 253;
            g = 224;
            b = 71;
          }

          rAcc += r;
          gAcc += g;
          bAcc += b;
          aAcc += 255;
        }
      }

      const samples = ss * ss;
      const idx = (y * size + x) * 4;
      if (aAcc > 0) {
        const covered = aAcc / 255;
        rgba[idx] = Math.round(rAcc / covered);
        rgba[idx + 1] = Math.round(gAcc / covered);
        rgba[idx + 2] = Math.round(bAcc / covered);
        rgba[idx + 3] = Math.round(aAcc / samples);
      }
    }
  }

  return encodePngRgba(size, size, rgba);
}

for (const size of [16, 32, 48, 128]) {
  const png = renderIcon(size);
  const outPath = path.join(ASSETS_DIR, `icon-${size}.png`);
  fs.writeFileSync(outPath, png);
  console.log(`Generated ${outPath} (${png.length} bytes)`);
}
