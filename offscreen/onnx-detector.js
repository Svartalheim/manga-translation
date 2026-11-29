import * as ort from '../vendor/ort/ort.wasm.min.mjs';
import {
  ONNX_INPUT_SIZE,
  ONNX_LOCAL_MODEL_PATH,
  ONNX_MODEL_URL,
  postprocessOnnxDetections,
  rgbaToOnnxInputFloat32
} from '../shared/onnx-postprocess.js';
import { MSG } from '../shared/constants.js';

// Point ONNX Runtime strictly to local extension assets with single-thread WASM (CSP safe in MV3)
ort.env.wasm.wasmPaths = {
  mjs: chrome.runtime.getURL('vendor/ort/ort-wasm-simd-threaded.mjs'),
  wasm: chrome.runtime.getURL('vendor/ort/ort-wasm-simd-threaded.wasm')
};
ort.env.wasm.numThreads = 1;
ort.env.wasm.proxy = false;

const IDB_NAME = 'omnitorii-onnx-models';
const IDB_STORE = 'models';
const IDB_KEY = 'detector-v4-s_int8.onnx';

let sessionPromise = null;
let inferenceChain = Promise.resolve();

function openModelDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(IDB_STORE)) {
        db.createObjectStore(IDB_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Failed to open IndexedDB'));
  });
}

async function readModelFromIdb() {
  try {
    const db = await openModelDb();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).get(IDB_KEY);
      req.onsuccess = () => resolve(req.result instanceof Uint8Array ? req.result : null);
      req.onerror = () => reject(req.error);
      tx.oncomplete = () => db.close();
    });
  } catch {
    return null;
  }
}

async function writeModelToIdb(bytes) {
  try {
    const db = await openModelDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).put(bytes, IDB_KEY);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        reject(tx.error);
      };
    });
  } catch {
    // Non-fatal cache failure
  }
}

async function loadModelBytes() {
  // 1. Try local extension asset bundled in assets/models/
  try {
    const localUrl = chrome.runtime.getURL(ONNX_LOCAL_MODEL_PATH);
    const localRes = await fetch(localUrl);
    if (localRes.ok) {
      const buf = new Uint8Array(await localRes.arrayBuffer());
      if (buf.byteLength > 1_000_000) {
        return buf;
      }
    }
  } catch {
    // Fall through to IndexedDB / Hugging Face fallback
  }

  // 2. Try cached bytes in IndexedDB
  const cached = await readModelFromIdb();
  if (cached && cached.byteLength > 1_000_000) {
    return cached;
  }

  // 3. Download once from Hugging Face and cache in IndexedDB
  const remoteRes = await fetch(ONNX_MODEL_URL);
  if (!remoteRes.ok) {
    throw new Error(`Failed to fetch ONNX model (HTTP ${remoteRes.status})`);
  }
  const bytes = new Uint8Array(await remoteRes.arrayBuffer());
  await writeModelToIdb(bytes);
  return bytes;
}

async function getSession() {
  if (!sessionPromise) {
    sessionPromise = (async () => {
      const modelBytes = await loadModelBytes();
      return await ort.InferenceSession.create(modelBytes, {
        executionProviders: ['wasm']
      });
    })().catch((err) => {
      sessionPromise = null;
      throw err;
    });
  }
  return sessionPromise;
}

async function decodeImageBitmap(imageDataUrl) {
  let blob;
  const match = String(imageDataUrl || '').match(/^data:([^;]+);base64,(.+)$/);
  if (match) {
    const mime = match[1] || 'image/jpeg';
    const binary = atob(match[2]);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    blob = new Blob([bytes], { type: mime });
  } else {
    const res = await fetch(imageDataUrl);
    blob = await res.blob();
  }
  return await createImageBitmap(blob);
}

function clamp(v, min, max) {
  return v < min ? min : v > max ? max : v;
}

function drawRoundedRectPath(ctx, x, y, w, h, radius) {
  const r = Math.min(radius, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function drawAnnotatedSetOfMark(bmp, anchors, quality = 0.88) {
  const outW = bmp.width;
  const outH = bmp.height;
  const canvas = document.createElement('canvas');
  canvas.width = outW;
  canvas.height = outH;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, outW, outH);
  ctx.drawImage(bmp, 0, 0, outW, outH);

  const badgeSize = Math.max(22, Math.min(34, Math.round(Math.min(outW, outH) * 0.034)));
  ctx.save();
  ctx.font = `700 ${Math.round(badgeSize * 0.72)}px sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  for (const b of anchors) {
    const { x, y, w, h } = b.px;
    ctx.strokeStyle = 'rgba(220, 38, 38, 0.72)';
    ctx.lineWidth = Math.max(2, Math.round(badgeSize * 0.09));
    ctx.strokeRect(x, y, w, h);

    const label = String(b.id);
    const bw = Math.max(badgeSize, Math.ceil(ctx.measureText(label).width + badgeSize * 0.55));
    const bh = badgeSize;
    const bx = clamp(x + 2, 2, Math.max(2, outW - bw - 2));
    const by = clamp(y - Math.round(bh * 0.45), 2, Math.max(2, outH - bh - 2));

    ctx.fillStyle = '#dc2626';
    drawRoundedRectPath(ctx, bx, by, bw, bh, 5);
    ctx.fill();
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 1.5;
    ctx.stroke();

    ctx.fillStyle = '#ffffff';
    ctx.fillText(label, bx + bw / 2, by + bh / 2 + 0.5);
  }
  ctx.restore();

  const jpegQuality = clamp(Number(quality) || 0.88, 0.4, 0.98);
  return canvas.toDataURL('image/jpeg', jpegQuality);
}

async function detectImageBubbles({ imageDataUrl, quality = 0.88 }) {
  const started = Date.now();
  let bmp = null;
  try {
    bmp = await decodeImageBitmap(imageDataUrl);
    const inputCanvas = document.createElement('canvas');
    inputCanvas.width = ONNX_INPUT_SIZE;
    inputCanvas.height = ONNX_INPUT_SIZE;
    const ictx = inputCanvas.getContext('2d', { willReadFrequently: true });
    ictx.drawImage(bmp, 0, 0, ONNX_INPUT_SIZE, ONNX_INPUT_SIZE);
    const { data } = ictx.getImageData(0, 0, ONNX_INPUT_SIZE, ONNX_INPUT_SIZE);

    const tensorData = rgbaToOnnxInputFloat32(data, ONNX_INPUT_SIZE, ONNX_INPUT_SIZE, ONNX_INPUT_SIZE);
    const images = new ort.Tensor('float32', tensorData, [1, 3, ONNX_INPUT_SIZE, ONNX_INPUT_SIZE]);
    const origTargetSizes = new ort.Tensor('int64', BigInt64Array.from([1000n, 1000n]), [1, 2]);

    const session = await getSession();
    const res = await session.run({ images, orig_target_sizes: origTargetSizes });

    const anchors = postprocessOnnxDetections({
      labels: res.labels?.data,
      boxes: res.boxes?.data,
      scores: res.scores?.data,
      imageWidth: bmp.width,
      imageHeight: bmp.height
    });

    const annotatedDataUrl =
      anchors.length > 0 ? drawAnnotatedSetOfMark(bmp, anchors, quality) : null;

    return {
      ok: true,
      anchors,
      annotatedDataUrl,
      detector: 'onnx',
      latencyMs: Date.now() - started
    };
  } finally {
    if (bmp && typeof bmp.close === 'function') {
      try {
        bmp.close();
      } catch {}
    }
  }
}

function enqueueDetect(payload) {
  const run = inferenceChain.then(() => detectImageBubbles(payload));
  // Keep chain alive even if an individual request fails
  inferenceChain = run.catch(() => {});
  return run;
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.target !== 'offscreen') return false;
  if (message?.type !== MSG.OFFSCREEN_DETECT_BUBBLES) return false;

  enqueueDetect(message)
    .then((res) => sendResponse(res))
    .catch((err) => {
      sendResponse({ ok: false, error: err?.message || String(err) });
    });

  return true;
});
