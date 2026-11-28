/**
 * Robustly extracts JSON from LLM outputs (handles ```json fences, leading/trailing prose,
 * trailing commas, and minor formatting quirks across diverse OmniRoute upstream providers).
 */
export function extractJsonFromText(rawText) {
  if (!rawText || typeof rawText !== 'string') {
    throw new Error('Empty model response');
  }

  let cleaned = rawText.trim();

  // Strip <think>...</think> reasoning blocks returned by reasoning models (DeepSeek R1, QwQ, etc.)
  cleaned = cleaned.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();

  // Prefer fenced ```json ... ``` or ``` ... ``` block
  const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch && fenceMatch[1]) {
    cleaned = fenceMatch[1].trim();
  }

  // Try direct parse first
  try {
    return JSON.parse(cleaned);
  } catch {
    // Fall through to balanced extraction + repair
  }

  // Find outermost JSON object or array
  const firstObj = cleaned.indexOf('{');
  const firstArr = cleaned.indexOf('[');
  let start = -1;
  let openChar = '{';
  let closeChar = '}';

  if (firstObj !== -1 && (firstArr === -1 || firstObj < firstArr)) {
    start = firstObj;
  } else if (firstArr !== -1) {
    start = firstArr;
    openChar = '[';
    closeChar = ']';
  }

  if (start === -1) {
    throw new Error('Model response did not contain JSON');
  }

  let depth = 0;
  let inString = false;
  let escape = false;
  let end = -1;

  for (let i = start; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (inString) {
      if (escape) {
        escape = false;
      } else if (ch === '\\') {
        escape = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === openChar) {
      depth++;
    } else if (ch === closeChar) {
      depth--;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }

  const candidate = end !== -1 ? cleaned.slice(start, end + 1) : cleaned.slice(start);

  // Repair trailing commas before } or ]
  const repaired = candidate.replace(/,\s*([}\]])/g, '$1');

  try {
    return JSON.parse(repaired);
  } catch (err) {
    throw new Error(`Failed to parse JSON from model response: ${err.message}`);
  }
}

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

function sanitizeColor(color, fallback) {
  if (typeof color !== 'string') return fallback;
  const trimmed = color.trim();
  if (trimmed.toLowerCase() === 'complex') return 'complex';
  if (/^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(trimmed)) {
    return trimmed;
  }
  return fallback;
}

/**
 * Normalizes a region bounding box to 0..1000 [ymin, xmin, ymax, xmax].
 * Supports:
 * - [ymin, xmin, ymax, xmax] in 0..1000 (standard prompt format)
 * - [ymin, xmin, ymax, xmax] in 0..1 normalized floats
 * - { x, y, width, height } or { xmin, ymin, xmax, ymax } objects
 * - pixel coordinates if imageWidth/imageHeight provided and values > 1000
 */
export function normalizeBbox(rawBbox, imageWidth = 1000, imageHeight = 1000) {
  let ymin, xmin, ymax, xmax;

  if (Array.isArray(rawBbox) && rawBbox.length === 4) {
    const nums = rawBbox.map(Number);
    if (nums.some((n) => !Number.isFinite(n))) return null;
    [ymin, xmin, ymax, xmax] = nums;
  } else if (rawBbox && typeof rawBbox === 'object') {
    if ('ymin' in rawBbox && 'xmin' in rawBbox && 'ymax' in rawBbox && 'xmax' in rawBbox) {
      ymin = Number(rawBbox.ymin);
      xmin = Number(rawBbox.xmin);
      ymax = Number(rawBbox.ymax);
      xmax = Number(rawBbox.xmax);
    } else if ('y1' in rawBbox && 'x1' in rawBbox && 'y2' in rawBbox && 'x2' in rawBbox) {
      ymin = Number(rawBbox.y1);
      xmin = Number(rawBbox.x1);
      ymax = Number(rawBbox.y2);
      xmax = Number(rawBbox.x2);
    } else if ('x' in rawBbox && 'y' in rawBbox && ('w' in rawBbox || 'width' in rawBbox)) {
      const w = Number(rawBbox.w ?? rawBbox.width);
      const h = Number(rawBbox.h ?? rawBbox.height);
      xmin = Number(rawBbox.x);
      ymin = Number(rawBbox.y);
      xmax = xmin + w;
      ymax = ymin + h;
    } else {
      return null;
    }
  } else {
    return null;
  }

  if ([ymin, xmin, ymax, xmax].some((n) => !Number.isFinite(n))) return null;

  // Detect 0..1 normalized coordinates
  const maxVal = Math.max(Math.abs(ymin), Math.abs(xmin), Math.abs(ymax), Math.abs(xmax));
  if (maxVal > 0 && maxVal <= 1.001) {
    ymin *= 1000;
    xmin *= 1000;
    ymax *= 1000;
    xmax *= 1000;
  } else if (maxVal > 1005 && imageWidth > 0 && imageHeight > 0) {
    // Detect pixel coordinates instead of 0..1000
    ymin = (ymin / imageHeight) * 1000;
    ymax = (ymax / imageHeight) * 1000;
    xmin = (xmin / imageWidth) * 1000;
    xmax = (xmax / imageWidth) * 1000;
  }

  // Ensure ordering
  if (ymin > ymax) [ymin, ymax] = [ymax, ymin];
  if (xmin > xmax) [xmin, xmax] = [xmax, xmin];

  ymin = Math.round(clamp(ymin, 0, 1000));
  xmin = Math.round(clamp(xmin, 0, 1000));
  ymax = Math.round(clamp(ymax, 0, 1000));
  xmax = Math.round(clamp(xmax, 0, 1000));

  // Filter out degenerate zero-area boxes
  if (ymax - ymin < 6 || xmax - xmin < 6) {
    return null;
  }

  return [ymin, xmin, ymax, xmax];
}

/**
 * Parses and normalizes regions returned by a Vision LLM response.
 */
export function parseRegionsResponse(rawText, { imageWidth = 1000, imageHeight = 1000, requireTranslation = true } = {}) {
  const parsed = typeof rawText === 'string' ? extractJsonFromText(rawText) : rawText;
  const rawList = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.regions)
      ? parsed.regions
      : Array.isArray(parsed?.blocks)
        ? parsed.blocks
        : Array.isArray(parsed?.items)
          ? parsed.items
          : [];

  const regions = [];
  for (let i = 0; i < rawList.length; i++) {
    const item = rawList[i];
    if (!item || typeof item !== 'object') continue;

    const bbox = normalizeBbox(
      item.bbox ?? item.box_2d ?? item.box ?? item.bounds,
      imageWidth,
      imageHeight
    );
    if (!bbox) continue;

    const original = String(item.original ?? item.source ?? item.text ?? '').trim();
    const translation = String(item.translation ?? item.translated ?? item.translatedText ?? '').trim();

    if (requireTranslation && !translation) continue;
    if (!requireTranslation && !original) continue;

    const validTypes = new Set(['speech', 'narration', 'thought', 'sfx', 'sign', 'ui']);
    const type = validTypes.has(String(item.type || '').toLowerCase())
      ? String(item.type).toLowerCase()
      : 'speech';

    const validAlign = new Set(['left', 'center', 'right']);
    const alignment = validAlign.has(String(item.alignment || '').toLowerCase())
      ? String(item.alignment).toLowerCase()
      : 'center';

    regions.push({
      id: item.id ?? i + 1,
      bbox,
      original,
      translation: translation || original,
      type,
      alignment,
      textColor: sanitizeColor(item.textColor, ''),
      bgColor: sanitizeColor(item.bgColor, ''),
      bold: Boolean(item.bold || item.fontWeight === 'bold' || type === 'sfx'),
      rotation: Number.isFinite(Number(item.rotation)) ? Number(item.rotation) : 0
    });
  }

  return regions;
}

/**
 * Parses Stage-2 translation JSON and merges translated text back into OCR regions.
 */
export function mergeStageTwoTranslations(ocrRegions, rawTranslationText) {
  const parsed = typeof rawTranslationText === 'string'
    ? extractJsonFromText(rawTranslationText)
    : rawTranslationText;

  const list = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.translations)
      ? parsed.translations
      : Array.isArray(parsed?.regions)
        ? parsed.regions
        : [];

  const byId = new Map();
  for (const item of list) {
    if (item && item.id != null) {
      byId.set(String(item.id), String(item.translation ?? item.translated ?? item.text ?? '').trim());
    }
  }

  return ocrRegions
    .map((region, idx) => {
      const matched = byId.get(String(region.id)) || list[idx]?.translation || '';
      return {
        ...region,
        translation: matched || region.original
      };
    })
    .filter((r) => r.translation && r.translation.trim().length > 0);
}

/**
 * Maps a slice-local region bbox (0..1000) to full-image normalized coordinates (0..1000).
 */
export function mapSliceRegionToFullImage(region, sliceInfo, fullHeight) {
  const [ymin, xmin, ymax, xmax] = region.bbox;
  const absYMin = sliceInfo.y + (ymin / 1000) * sliceInfo.height;
  const absYMax = sliceInfo.y + (ymax / 1000) * sliceInfo.height;
  return {
    ...region,
    bbox: [
      Math.round(clamp((absYMin / fullHeight) * 1000, 0, 1000)),
      xmin,
      Math.round(clamp((absYMax / fullHeight) * 1000, 0, 1000)),
      xmax
    ]
  };
}

/**
 * Computes Intersection-over-Union (IoU) for two [ymin, xmin, ymax, xmax] boxes.
 */
export function computeIoU(a, b) {
  const y1 = Math.max(a[0], b[0]);
  const x1 = Math.max(a[1], b[1]);
  const y2 = Math.min(a[2], b[2]);
  const x2 = Math.min(a[3], b[3]);

  const interH = Math.max(0, y2 - y1);
  const interW = Math.max(0, x2 - x1);
  const interArea = interH * interW;
  if (interArea <= 0) return 0;

  const areaA = Math.max(0, a[2] - a[0]) * Math.max(0, a[3] - a[1]);
  const areaB = Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]);
  const union = areaA + areaB - interArea;
  return union > 0 ? interArea / union : 0;
}

/**
 * Deduplicates overlapping regions created by overlapping vertical slices in tall webtoons.
 * Keeps the cleaner / more complete region when two boxes overlap strongly.
 */
export function deduplicateRegions(regions, iouThreshold = 0.42) {
  const kept = [];
  for (const region of regions) {
    let duplicateIdx = -1;
    for (let i = 0; i < kept.length; i++) {
      const existing = kept[i];
      const iou = computeIoU(existing.bbox, region.bbox);
      if (iou >= iouThreshold) {
        duplicateIdx = i;
        break;
      }
    }

    if (duplicateIdx === -1) {
      kept.push(region);
    } else {
      // Keep whichever has the longer/more complete translation & larger box (less likely cut off at slice border)
      const prev = kept[duplicateIdx];
      const prevArea = (prev.bbox[2] - prev.bbox[0]) * (prev.bbox[3] - prev.bbox[1]);
      const currArea = (region.bbox[2] - region.bbox[0]) * (region.bbox[3] - region.bbox[1]);
      const currScore = region.translation.length * 1.5 + Math.sqrt(currArea);
      const prevScore = prev.translation.length * 1.5 + Math.sqrt(prevArea);
      if (currScore > prevScore) {
        kept[duplicateIdx] = region;
      }
    }
  }

  // Re-assign clean sequential IDs sorted top-to-bottom, right-to-left (or left-to-right)
  kept.sort((a, b) => {
    const dy = a.bbox[0] - b.bbox[0];
    if (Math.abs(dy) > 35) return dy;
    return a.bbox[1] - b.bbox[1];
  });

  return kept.map((r, i) => ({ ...r, id: i + 1 }));
}
