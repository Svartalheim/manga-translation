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

  // Repair common lightweight-LLM JSON quirks:
  // 1. Trailing commas before } or ]
  // 2. Stray whitespace between minus sign and digits (e.g. "- 90" -> "-90")
  // 3. Bare dangling minus sign without digits (e.g. `"rotation": -` -> `"rotation": 0`)
  const repairJson = (str) =>
    str
      .replace(/([:\[,]\s*)-\s+(\d)/g, '$1-$2')
      .replace(/([:\[,]\s*)-(?=\s*[,}\]])/g, '$10')
      .replace(/,\s*([}\]])/g, '$1');

  const repaired = repairJson(candidate);

  try {
    return JSON.parse(repaired);
  } catch (err) {
    // Fallback salvage for truncated/malformed `"regions": [ {...}, {...` arrays:
    // Extract every complete top-level object inside the array so one malformed trailing item never loses the page!
    const arrIdx = repaired.indexOf('[');
    if (arrIdx !== -1) {
      const salvaged = [];
      let i = arrIdx + 1;
      while (i < repaired.length) {
        const objStart = repaired.indexOf('{', i);
        if (objStart === -1) break;
        let d = 0;
        let inStr = false;
        let esc = false;
        let objEnd = -1;
        for (let j = objStart; j < repaired.length; j++) {
          const ch = repaired[j];
          if (inStr) {
            if (esc) esc = false;
            else if (ch === '\\') esc = true;
            else if (ch === '"') inStr = false;
            continue;
          }
          if (ch === '"') inStr = true;
          else if (ch === '{') d++;
          else if (ch === '}') {
            d--;
            if (d === 0) {
              objEnd = j;
              break;
            }
          }
        }
        if (objEnd === -1) break;
        const slice = repairJson(repaired.slice(objStart, objEnd + 1));
        try {
          salvaged.push(JSON.parse(slice));
        } catch {
          // Skip only this single malformed object
        }
        i = objEnd + 1;
      }
      if (salvaged.length > 0) {
        return { regions: salvaged };
      }
    }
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
export function parseRegionsResponse(
  rawText,
  { imageWidth = 1000, imageHeight = 1000, requireTranslation = true, anchors = [] } = {}
) {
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

  const anchorMap = new Map();
  if (Array.isArray(anchors)) {
    for (const a of anchors) {
      if (a && Number.isFinite(Number(a.id)) && Array.isArray(a.bbox) && a.bbox.length === 4) {
        anchorMap.set(Number(a.id), a.bbox);
      }
    }
  }

  const regions = [];
  for (let i = 0; i < rawList.length; i++) {
    const item = rawList[i];
    if (!item || typeof item !== 'object') continue;

    const rawAnchorId = Number(item.anchorId ?? item.anchor_id ?? item.bubbleId ?? item.badgeId);
    const anchorId =
      Number.isInteger(rawAnchorId) && rawAnchorId > 0 && anchorMap.has(rawAnchorId)
        ? rawAnchorId
        : null;

    let bbox = normalizeBbox(
      item.bbox ?? item.box_2d ?? item.box ?? item.bounds,
      imageWidth,
      imageHeight
    );
    if (!bbox && anchorId != null) {
      bbox = [...anchorMap.get(anchorId)];
    }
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

    const rawRot = Number(item.rotation);
    const rotation =
      Number.isFinite(rawRot) && Math.abs(rawRot) >= 6
        ? Math.round(clamp(rawRot, -75, 75))
        : 0;

    regions.push({
      id: item.id ?? i + 1,
      anchorId,
      bbox,
      original,
      translation: translation || original,
      type,
      alignment,
      textColor: sanitizeColor(item.textColor, ''),
      bgColor: sanitizeColor(item.bgColor, ''),
      bold: Boolean(item.bold || item.fontWeight === 'bold' || type === 'sfx'),
      rotation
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

function computeContainment(a, b) {
  const y1 = Math.max(a[0], b[0]);
  const x1 = Math.max(a[1], b[1]);
  const y2 = Math.min(a[2], b[2]);
  const x2 = Math.min(a[3], b[3]);
  const inter = Math.max(0, y2 - y1) * Math.max(0, x2 - x1);
  if (inter <= 0) return 0;
  const areaA = Math.max(1, (a[2] - a[0]) * (a[3] - a[1]));
  const areaB = Math.max(1, (b[2] - b[0]) * (b[3] - b[1]));
  return inter / Math.min(areaA, areaB);
}

function clampBboxInside(inner, outer) {
  const ymin = clamp(inner[0], outer[0], outer[2] - 8);
  const xmin = clamp(inner[1], outer[1], outer[3] - 8);
  const ymax = clamp(inner[2], ymin + 8, outer[2]);
  const xmax = clamp(inner[3], xmin + 8, outer[3]);
  return [ymin, xmin, ymax, xmax];
}

function mergeTwoRegions(a, b, forceBbox = null) {
  // Manga reading order inside a bubble: right-to-left (higher xmax/centerX first), or top-to-bottom if stacked
  const aCx = (a.bbox[1] + a.bbox[3]) * 0.5;
  const bCx = (b.bbox[1] + b.bbox[3]) * 0.5;
  const aCy = (a.bbox[0] + a.bbox[2]) * 0.5;
  const bCy = (b.bbox[0] + b.bbox[2]) * 0.5;

  const dy = aCy - bCy;
  const firstIsA = Math.abs(dy) > 45 ? dy < 0 : aCx >= bCx;
  const first = firstIsA ? a : b;
  const second = firstIsA ? b : a;

  const normFirst = first.translation.trim().toLowerCase();
  const normSecond = second.translation.trim().toLowerCase();
  let translation = first.translation.trim();
  if (normSecond && !normFirst.includes(normSecond)) {
    if (normFirst && normSecond.includes(normFirst)) {
      translation = second.translation.trim();
    } else {
      translation = `${first.translation.trim()} ${second.translation.trim()}`.trim();
    }
  }

  const original =
    first.original && second.original && !first.original.includes(second.original)
      ? `${first.original} ${second.original}`.trim()
      : first.original || second.original;

  const bbox = forceBbox || [
    Math.min(a.bbox[0], b.bbox[0]),
    Math.min(a.bbox[1], b.bbox[1]),
    Math.max(a.bbox[2], b.bbox[2]),
    Math.max(a.bbox[3], b.bbox[3])
  ];

  return {
    ...first,
    bbox,
    original,
    translation,
    bold: Boolean(first.bold && second.bold)
  };
}

/**
 * Locks Set-of-Mark anchored regions to their exact deterministic bubble coordinates, filters
 * unwanted SFX when `translateSfx` is disabled, and merges/eliminates overlapping colliding boxes
 * so two translated blocks can NEVER print directly on top of each other!
 */
export function resolveAnchorsAndDeoverlap(regions, { anchors = [], translateSfx = true } = {}) {
  if (!Array.isArray(regions) || regions.length === 0) return [];

  const anchorMap = new Map();
  const anchorObjMap = new Map();
  if (Array.isArray(anchors)) {
    for (const a of anchors) {
      if (a && Number.isFinite(Number(a.id)) && Array.isArray(a.bbox) && a.bbox.length === 4) {
        const aid = Number(a.id);
        anchorMap.set(aid, a.bbox);
        anchorObjMap.set(aid, a);
      }
    }
  }

  // 1. Respect translateSfx === false (while preserving short speech exclamations inside highConf
  // speech bubbles, e.g. フッ -> "Hmph.") AND skip no-op regions already written in target language!
  const normCmp = (s) =>
    String(s || '')
      .toLowerCase()
      .replace(/[^a-z0-9\u00c0-\u024f]+/g, '');
  let working = [];
  for (const rawItem of regions) {
    let r = rawItem;
    if (!r?.bbox || !r.translation) continue;
    if (!translateSfx && r.type === 'sfx') {
      const aid = r.anchorId != null ? Number(r.anchorId) : null;
      const aObj = aid != null ? anchorObjMap.get(aid) : null;
      const aBbox = aid != null ? anchorMap.get(aid) : null;
      if (
        aObj?.highConf === true &&
        aBbox &&
        (computeIoU(r.bbox, aBbox) >= 0.08 || computeContainment(r.bbox, aBbox) >= 0.25)
      ) {
        r = { ...r, type: 'speech' };
      } else {
        continue;
      }
    }
    if (r.original && r.anchorId == null) {
      const nOrig = normCmp(r.original);
      const nTr = normCmp(r.translation);
      // Only drop if original is purely Latin/ASCII (>= 6 alnum chars) and matches translation verbatim
      if (nOrig.length >= 6 && nOrig === nTr && /^[\x00-\x7F\s\p{P}]+$/u.test(r.original)) {
        continue;
      }
    }
    working.push(r);
  }

  // 2. Group anchored regions by anchorId & snap/clamp them to exact deterministic bubble geometry
  const byAnchor = new Map();
  const unanchored = [];

  for (const r of working) {
    if (r.anchorId != null && anchorMap.has(r.anchorId)) {
      const aBbox = anchorMap.get(r.anchorId);
      const aObj = anchorObjMap.get(r.anchorId);
      // Prevent floating SFX from outside a bubble from hijacking a high-confidence speech bubble anchor
      if (
        r.type === 'sfx' &&
        aObj?.highConf === true &&
        computeIoU(r.bbox, aBbox) < 0.08 &&
        computeContainment(r.bbox, aBbox) < 0.25
      ) {
        unanchored.push({ ...r, anchorId: null });
        continue;
      }
      const list = byAnchor.get(r.anchorId) || [];
      list.push(r);
      byAnchor.set(r.anchorId, list);
    } else {
      unanchored.push(r);
    }
  }

  const resolved = [];
  for (const [anchorId, group] of byAnchor) {
    const aBbox = anchorMap.get(anchorId);
    if (group.length === 1) {
      // Single region for this bubble -> lock 100% deterministically to the bubble's exact bbox!
      resolved.push({ ...group[0], bbox: [...aBbox] });
    } else {
      // Multiple fragments reference the same bubble: merge any overlapping fragments,
      // and clamp genuinely separate sub-lobes strictly inside the anchor's bbox!
      const mergedSub = [];
      for (const item of group) {
        const clampedBox = clampBboxInside(item.bbox, aBbox);
        const candidate = { ...item, bbox: clampedBox };
        let mergedIdx = -1;
        for (let i = 0; i < mergedSub.length; i++) {
          if (
            computeIoU(mergedSub[i].bbox, candidate.bbox) >= 0.25 ||
            computeContainment(mergedSub[i].bbox, candidate.bbox) >= 0.45
          ) {
            mergedIdx = i;
            break;
          }
        }
        if (mergedIdx === -1) {
          mergedSub.push(candidate);
        } else {
          mergedSub[mergedIdx] = mergeTwoRegions(mergedSub[mergedIdx], candidate);
        }
      }

      if (mergedSub.length === 1) {
        resolved.push({ ...mergedSub[0], bbox: [...aBbox] });
      } else {
        resolved.push(...mergedSub);
      }
    }
  }

  // 3. Snap unanchored regions that overlap an unclaimed anchor, or keep bubbleless regions intact
  for (const r of unanchored) {
    let snapped = r;
    if (r.type !== 'sfx' && anchorMap.size > 0) {
      let bestAnchorId = null;
      let bestOverlap = 0;
      for (const [aid, aBbox] of anchorMap) {
        if (byAnchor.has(aid)) continue;
        const iou = computeIoU(r.bbox, aBbox);
        const cont = computeContainment(r.bbox, aBbox);
        const isMatch = r.bgColor === 'complex' ? cont >= 0.75 : iou >= 0.28 || cont >= 0.6;
        const score = Math.max(iou, cont * 0.75);
        if (score > bestOverlap && isMatch) {
          bestOverlap = score;
          bestAnchorId = aid;
        }
      }
      if (bestAnchorId != null) {
        snapped = { ...r, anchorId: bestAnchorId, bbox: [...anchorMap.get(bestAnchorId)] };
        byAnchor.set(bestAnchorId, [snapped]);
      }
    }
    resolved.push(snapped);
  }

  // 4. Final global anti-collision pass: merge colliding unanchored/same-anchor boxes so text NEVER
  // overlaps text — while NEVER merging two distinct deterministic bubble anchors whose outer
  // rectangles happen to overlap (e.g. a small oval tucked under a curved neighbor's belly/tail)!
  const finalList = [];
  for (const r of resolved) {
    let hitIdx = -1;
    for (let i = 0; i < finalList.length; i++) {
      const existing = finalList[i];
      if (existing.anchorId != null && r.anchorId != null && existing.anchorId !== r.anchorId) {
        continue;
      }
      if (
        computeIoU(existing.bbox, r.bbox) >= 0.35 ||
        computeContainment(existing.bbox, r.bbox) >= 0.55
      ) {
        hitIdx = i;
        break;
      }
    }
    if (hitIdx === -1) {
      finalList.push(r);
    } else {
      const existing = finalList[hitIdx];
      const preferredBox =
        existing.anchorId != null && anchorMap.has(existing.anchorId)
          ? [...anchorMap.get(existing.anchorId)]
          : r.anchorId != null && anchorMap.has(r.anchorId)
            ? [...anchorMap.get(r.anchorId)]
            : null;
      finalList[hitIdx] = mergeTwoRegions(existing, r, preferredBox);
    }
  }

  // 5. Drop nearby exact-duplicate hallucinations (e.g., model outputs a sentence inside an anchored
  // bubble AND echoes the exact same sentence unanchored onto an adjacent character's face!).
  const normalizeWords = (s) =>
    String(s || '')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim();

  const dropped = new Set();
  for (let i = 0; i < finalList.length; i++) {
    if (dropped.has(i)) continue;
    const a = finalList[i];
    const normA = normalizeWords(a.translation);
    const wordsA = normA ? normA.split(' ') : [];
    if (wordsA.length < 2 && normA.length < 8) continue;
    const aCx = (a.bbox[1] + a.bbox[3]) * 0.5;
    const aCy = (a.bbox[0] + a.bbox[2]) * 0.5;
    const aAnchored = a.anchorId != null;

    for (let j = i + 1; j < finalList.length; j++) {
      if (dropped.has(j)) continue;
      const b = finalList[j];
      if (normalizeWords(b.translation) !== normA) continue;
      const bAnchored = b.anchorId != null;
      if (aAnchored === bAnchored && wordsA.length < 3 && normA.length < 14) continue;
      const bCx = (b.bbox[1] + b.bbox[3]) * 0.5;
      const bCy = (b.bbox[0] + b.bbox[2]) * 0.5;
      const dist = Math.hypot(aCx - bCx, aCy - bCy);
      if (dist <= 420) {
        // Prefer the anchored bubble copy; drop the unanchored ghost duplicate!
        if (bAnchored && !aAnchored) {
          dropped.add(i);
          break;
        } else {
          dropped.add(j);
        }
      }
    }
  }
  const dedupedList = finalList.filter((_, idx) => !dropped.has(idx));

  // 6. Deduplicate absorbed neighbor fragments: if a longer bubble absorbed an adjacent bubble's
  // exact translation at its start or end (e.g. after missed-bubble recovery), strip the duplicate!
  for (let i = 0; i < dedupedList.length; i++) {
    const shorter = dedupedList[i];
    const shortRaw = (shorter.translation || '').trim();
    const shortNorm = normalizeWords(shortRaw);
    const shortWords = shortNorm ? shortNorm.split(' ') : [];
    // Strip multi-word phrases (>= 2 words and >= 9 chars, e.g. "Big brother!" or "Whoever got carved...")
    if (shortWords.length < 2 || shortNorm.length < 9) continue;

    // Build a punctuation/case-tolerant regex matching the phrase at the start or end of a longer bubble
    const escapedWords = shortWords.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    const tailRe = new RegExp(`\\s+${escapedWords.join('[\\s\\p{P}]+')}[\\s\\p{P}]*$`, 'iu');
    const headRe = new RegExp(`^[\\s\\p{P}]*${escapedWords.join('[\\s\\p{P}]+')}[\\s,;:.!?\\-—…"'“”‘’]+`, 'iu');

    for (let j = 0; j < dedupedList.length; j++) {
      if (i === j) continue;
      const longer = dedupedList[j];
      const longRaw = (longer.translation || '').trim();
      if (longRaw.length <= shortRaw.length + 5) continue;

      if (tailRe.test(longRaw)) {
        const trimmed = longRaw.replace(tailRe, '').trim();
        if (trimmed.length >= 6) {
          // Preserve clean trailing punctuation if stripping removed it awkwardly
          longer.translation = /[.!?…—-]$/.test(trimmed) ? trimmed : `${trimmed}...`;
        }
      } else if (headRe.test(longRaw)) {
        const trimmed = longRaw.replace(headRe, '').trim();
        if (trimmed.length >= 6) {
          longer.translation = trimmed;
        }
      }
    }
  }

  // 7. Drop unanchored combined-ghost duplicates whose words/phrases are already covered by nearby
  // anchored bubbles (e.g. a floating duplicate over black panel art right next to recovered figure-8 lobes).
  const finalFiltered = dedupedList.filter((u) => {
    if (u.anchorId != null) return true;
    const uNorm = normalizeWords(u.translation);
    const uWords = uNorm ? uNorm.split(' ').filter(Boolean) : [];
    if (uWords.length < 4) return true;

    const uCx = (u.bbox[1] + u.bbox[3]) * 0.5;
    const uCy = (u.bbox[0] + u.bbox[2]) * 0.5;
    const nearbyAnchored = dedupedList.filter((a) => {
      if (a.anchorId == null) return false;
      const aCx = (a.bbox[1] + a.bbox[3]) * 0.5;
      const aCy = (a.bbox[0] + a.bbox[2]) * 0.5;
      return Math.hypot(uCx - aCx, uCy - aCy) <= 420;
    });
    if (nearbyAnchored.length === 0) return true;

    const anchoredWords = new Set();
    const anchoredNormPadded = [];
    for (const a of nearbyAnchored) {
      const aNorm = normalizeWords(a.translation);
      if (!aNorm) continue;
      anchoredNormPadded.push(` ${aNorm} `);
      for (const w of aNorm.split(' ')) {
        if (w) anchoredWords.add(w);
      }
    }

    const matchedFrac = uWords.filter((w) => anchoredWords.has(w)).length / uWords.length;
    if (matchedFrac < 0.80) return true;

    let hasShared3Gram = false;
    for (let k = 0; k <= uWords.length - 3; k++) {
      const gram = ` ${uWords[k]} ${uWords[k + 1]} ${uWords[k + 2]} `;
      if (anchoredNormPadded.some((an) => an.includes(gram))) {
        hasShared3Gram = true;
        break;
      }
    }
    return !hasShared3Gram;
  });

  return finalFiltered.map((r, i) => ({ ...r, id: i + 1 }));
}

/**
 * Finds high-confidence detected bubble anchors that were missed by the Vision LLM (or dropped by
 * a malformed JSON line) so a fast targeted follow-up pass can recover them automatically.
 */
export function findMissingHighConfAnchors(regions = [], anchors = []) {
  if (!Array.isArray(anchors) || anchors.length === 0) return [];
  const claimedIds = new Set();
  for (const r of regions) {
    if (r?.anchorId != null) claimedIds.add(Number(r.anchorId));
  }
  const missing = [];
  for (const a of anchors) {
    if (!a || !Array.isArray(a.bbox) || a.bbox.length !== 4) continue;
    if (a.highConf === false) continue;
    if (claimedIds.has(Number(a.id))) continue;
    // Only consider covered if an unanchored region substantially overlaps inside this bubble
    // (never let an outside box clipping an empty corner of the outer rectangle suppress recovery!)
    const aArea = Math.max(1, (a.bbox[2] - a.bbox[0]) * (a.bbox[3] - a.bbox[1]));
    const alreadyCovered = regions.some((r) => {
      if (!r?.bbox) return false;
      if (computeIoU(r.bbox, a.bbox) >= 0.28) return true;
      const cont = computeContainment(r.bbox, a.bbox);
      if (cont < 0.65) return false;
      const rCx = (r.bbox[1] + r.bbox[3]) * 0.5;
      const rCy = (r.bbox[0] + r.bbox[2]) * 0.5;
      const centerInside =
        rCy >= a.bbox[0] && rCy <= a.bbox[2] && rCx >= a.bbox[1] && rCx <= a.bbox[3];
      if (!centerInside) return false;
      const iy = Math.max(0, Math.min(r.bbox[2], a.bbox[2]) - Math.max(r.bbox[0], a.bbox[0]));
      const ix = Math.max(0, Math.min(r.bbox[3], a.bbox[3]) - Math.max(r.bbox[1], a.bbox[1]));
      return iy * ix >= aArea * 0.12;
    });
    if (!alreadyCovered) {
      missing.push(a);
    }
  }
  return missing;
}
