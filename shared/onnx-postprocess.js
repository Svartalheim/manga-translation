import { computeIoU } from './response-parser.js';

export const ONNX_MODEL_URL =
  'https://huggingface.co/ogkalu/comic-text-and-bubble-detector/resolve/main/detector-v4-s_int8.onnx';
export const ONNX_LOCAL_MODEL_PATH = 'assets/models/detector-v4-s_int8.onnx';
export const ONNX_INPUT_SIZE = 640;

function clamp(v, min, max) {
  return v < min ? min : v > max ? max : v;
}

function computeContainment(a, b) {
  const y1 = Math.max(a[0], b[0]);
  const x1 = Math.max(a[1], b[1]);
  const y2 = Math.min(a[2], b[2]);
  const x2 = Math.min(a[3], b[3]);
  const inter = Math.max(0, y2 - y1) * Math.max(0, x2 - x1);
  if (inter <= 0) return 0;
  const aa = Math.max(1, (a[2] - a[0]) * (a[3] - a[1]));
  const ba = Math.max(1, (b[2] - b[0]) * (b[3] - b[1]));
  return inter / Math.min(aa, ba);
}

function classAwareNms(items, iouThresh = 0.45, contThresh = 0.85) {
  const sorted = [...items].sort((a, b) => b.score - a.score);
  const kept = [];
  for (const item of sorted) {
    const overlaps = kept.some(
      (k) => computeIoU(k.bbox, item.bbox) >= iouThresh || computeContainment(k.bbox, item.bbox) >= contThresh
    );
    if (!overlaps) {
      kept.push(item);
    }
  }
  return kept;
}

/**
 * Converts RGBA image pixels into CHW float32 tensor normalized to [0..1] for RT-DETR (640x640).
 */
export function rgbaToOnnxInputFloat32(rgba, width, height, targetSize = ONNX_INPUT_SIZE) {
  const S = Math.max(32, Math.round(targetSize) || ONNX_INPUT_SIZE);
  const plane = S * S;
  const out = new Float32Array(3 * plane);

  if (width === S && height === S) {
    for (let i = 0; i < plane; i++) {
      const s = i * 4;
      out[i] = rgba[s] / 255;
      out[plane + i] = rgba[s + 1] / 255;
      out[2 * plane + i] = rgba[s + 2] / 255;
    }
    return out;
  }

  const sxScale = width / S;
  const syScale = height / S;
  for (let y = 0; y < S; y++) {
    const sy = clamp((y + 0.5) * syScale - 0.5, 0, Math.max(0, height - 1));
    const y0 = Math.floor(sy);
    const y1 = Math.min(height - 1, y0 + 1);
    const wy = sy - y0;
    const rowDst = y * S;

    for (let x = 0; x < S; x++) {
      const sx = clamp((x + 0.5) * sxScale - 0.5, 0, Math.max(0, width - 1));
      const x0 = Math.floor(sx);
      const x1 = Math.min(width - 1, x0 + 1);
      const wx = sx - x0;

      const i00 = (y0 * width + x0) * 4;
      const i10 = (y0 * width + x1) * 4;
      const i01 = (y1 * width + x0) * 4;
      const i11 = (y1 * width + x1) * 4;
      const dst = rowDst + x;

      for (let c = 0; c < 3; c++) {
        const top = rgba[i00 + c] * (1 - wx) + rgba[i10 + c] * wx;
        const bot = rgba[i01 + c] * (1 - wx) + rgba[i11 + c] * wx;
        out[c * plane + dst] = (top * (1 - wy) + bot * wy) / 255;
      }
    }
  }
  return out;
}

/**
 * Converts raw RT-DETR ONNX model outputs (with orig_target_sizes = [1000, 1000])
 * into clean RTL-ordered Set-of-Mark bubble & text anchors.
 */
export function postprocessOnnxDetections({
  labels,
  boxes,
  scores,
  imageWidth,
  imageHeight,
  bubbleScoreThreshold = 0.45,
  textBubbleScoreThreshold = 0.35,
  textFreeScoreThreshold = 0.58
}) {
  if (!labels || !boxes || !scores) return [];

  const rawBubbles = [];
  const rawTextBubble = [];
  const rawTextFree = [];

  for (let i = 0; i < scores.length; i++) {
    const score = Number(scores[i]);
    if (!Number.isFinite(score) || score < textBubbleScoreThreshold) continue;

    const label = Number(labels[i]);
    const x1 = clamp(Math.round(Number(boxes[i * 4])), 0, 1000);
    const y1 = clamp(Math.round(Number(boxes[i * 4 + 1])), 0, 1000);
    const x2 = clamp(Math.round(Number(boxes[i * 4 + 2])), 0, 1000);
    const y2 = clamp(Math.round(Number(boxes[i * 4 + 3])), 0, 1000);
    if (x2 - x1 < 18 || y2 - y1 < 14) continue;

    const bbox = [y1, x1, y2, x2];
    if (label === 0 && score >= bubbleScoreThreshold) {
      rawBubbles.push({ bbox, score });
    } else if (label === 1 && score >= textBubbleScoreThreshold) {
      rawTextBubble.push({ bbox, score });
    } else if (label === 2 && score >= textFreeScoreThreshold) {
      rawTextFree.push({ bbox, score });
    }
  }

  const bubbles = classAwareNms(rawBubbles, 0.45, 0.85);
  const textBubbles = classAwareNms(rawTextBubble, 0.50, 0.85);
  const textFree = classAwareNms(rawTextFree, 0.45, 0.85);

  const anchors = [];
  for (const b of bubbles) {
    const hasText = textBubbles.some(
      (tb) => computeContainment(tb.bbox, b.bbox) >= 0.45 || computeIoU(tb.bbox, b.bbox) >= 0.15
    );
    if (!hasText && b.score < 0.72) continue;
    anchors.push({
      bbox: b.bbox,
      score: b.score,
      kind: 'bubble',
      highConf: hasText || b.score >= 0.78
    });
  }

  for (const tb of textBubbles) {
    if (tb.score < 0.60) continue;
    const covered = anchors.some(
      (a) => computeContainment(tb.bbox, a.bbox) >= 0.45 || computeIoU(tb.bbox, a.bbox) >= 0.20
    );
    if (!covered) {
      anchors.push({
        bbox: tb.bbox,
        score: tb.score,
        kind: 'text_bubble',
        highConf: tb.score >= 0.75
      });
    }
  }

  for (const tf of textFree) {
    const [y1, x1, y2, x2] = tf.bbox;
    // Skip scanlation corner watermarks (top-left RawLazy.Si / bottom-right DL-Raw.Se)
    if ((y2 <= 60 && x2 <= 280) || (y1 >= 940 && x1 >= 720)) continue;
    const covered = anchors.some(
      (a) => computeContainment(tf.bbox, a.bbox) >= 0.40 || computeIoU(tf.bbox, a.bbox) >= 0.20
    );
    if (!covered) {
      anchors.push({
        bbox: tf.bbox,
        score: tf.score,
        kind: 'text_free',
        highConf: false
      });
    }
  }

  anchors.sort((a, b) => {
    const bandA = Math.floor(a.bbox[0] / 140);
    const bandB = Math.floor(b.bbox[0] / 140);
    if (bandA !== bandB) return bandA - bandB;
    return b.bbox[1] - a.bbox[1];
  });

  const imgW = Math.max(1, Number(imageWidth) || 1000);
  const imgH = Math.max(1, Number(imageHeight) || 1000);

  return anchors.slice(0, 28).map((a, idx) => ({
    id: idx + 1,
    bbox: a.bbox,
    px: {
      x: Math.round((a.bbox[1] / 1000) * imgW),
      y: Math.round((a.bbox[0] / 1000) * imgH),
      w: Math.max(8, Math.round(((a.bbox[3] - a.bbox[1]) / 1000) * imgW)),
      h: Math.max(8, Math.round(((a.bbox[2] - a.bbox[0]) / 1000) * imgH))
    },
    kind: a.kind,
    score: Number(a.score.toFixed(2)),
    highConf: Boolean(a.highConf)
  }));
}
