import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MODEL_URL =
  'https://huggingface.co/ogkalu/comic-text-and-bubble-detector/resolve/main/detector-v4-s_int8.onnx';
const MODEL_PATH = path.join(ROOT, 'assets/models/detector-v4-s_int8.onnx');

const ORT_FILES = [
  'vendor/ort/ort.wasm.min.mjs',
  'vendor/ort/ort-wasm-simd-threaded.mjs',
  'vendor/ort/ort-wasm-simd-threaded.wasm'
];

async function main() {
  for (const rel of ORT_FILES) {
    const abs = path.join(ROOT, rel);
    if (!fs.existsSync(abs) || fs.statSync(abs).size === 0) {
      throw new Error(`Missing ONNX Runtime Web asset: ${rel}`);
    }
    console.log(`Verified ${rel} (${(fs.statSync(abs).size / 1024).toFixed(1)} KB)`);
  }

  if (fs.existsSync(MODEL_PATH) && fs.statSync(MODEL_PATH).size > 1_000_000) {
    console.log(
      `Model already present at assets/models/detector-v4-s_int8.onnx (${(
        fs.statSync(MODEL_PATH).size /
        (1024 * 1024)
      ).toFixed(2)} MB)`
    );
    return;
  }

  fs.mkdirSync(path.dirname(MODEL_PATH), { recursive: true });
  console.log(`Downloading detector-v4-s_int8.onnx from ${MODEL_URL}...`);
  const res = await fetch(MODEL_URL);
  if (!res.ok) {
    throw new Error(`Failed to download ONNX model (HTTP ${res.status})`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  fs.writeFileSync(MODEL_PATH, buf);
  console.log(`Saved (${(buf.length / (1024 * 1024)).toFixed(2)} MB) to ${MODEL_PATH}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
