(function () {
  if (globalThis.__OMNITORII__?.cleanerReady) return;
  const OT = (globalThis.__OMNITORII__ = globalThis.__OMNITORII__ || {});

  function clamp(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v;
  }

  function colorDistSq(r1, g1, b1, r2, g2, b2) {
    const dr = r1 - r2;
    const dg = g1 - g2;
    const db = b1 - b2;
    return dr * dr + dg * dg + db * db;
  }

  /**
   * Finds the true dominant background color using 3D histogram mode clustering (16x16x16 bins).
   * Ignores dark text strokes & bubble outlines so manga bubbles always sample crisp pure white
   * (or exact bubble fill color) with zero gray contamination.
   */
  OT.estimateDominantBackground = function estimateDominantBackground(rgba, imgW, imgH, x, y, w, h) {
    const buckets = new Map();
    const samples = [];

    const addPixel = (px, py, weight = 1) => {
      const cx = clamp(Math.round(px), 0, imgW - 1);
      const cy = clamp(Math.round(py), 0, imgH - 1);
      const idx = (cy * imgW + cx) * 4;
      if (rgba[idx + 3] < 40) return;
      const r = rgba[idx];
      const g = rgba[idx + 1];
      const b = rgba[idx + 2];
      const key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
      buckets.set(key, (buckets.get(key) || 0) + weight);
      samples.push([r, g, b, weight]);
    };

    const ring = clamp(Math.round(Math.min(w, h) * 0.06), 2, 8);
    const stepX = Math.max(1, Math.floor(w / 28));
    const stepY = Math.max(1, Math.floor(h / 28));

    for (let px = x; px <= x + w; px += stepX) {
      addPixel(px, y - ring, 2);
      addPixel(px, y + h + ring, 2);
    }
    for (let py = y; py <= y + h; py += stepY) {
      addPixel(x - ring, py, 2);
      addPixel(x + w + ring, py, 2);
    }

    const gridCols = 9;
    const gridRows = 9;
    for (let gy = 1; gy < gridRows; gy++) {
      for (let gx = 1; gx < gridCols; gx++) {
        addPixel(x + (w * gx) / gridCols, y + (h * gy) / gridRows, 1);
      }
    }

    if (samples.length === 0) {
      return { r: 255, g: 255, b: 255, dominance: 1, isUniform: true };
    }

    // Find true peak color bin (prefer single highest-weight bin so boundary bins like pure white 15,15,15
    // are never pulled downward into bin 14 by 3x3 neighborhood counts!)
    let bestKey = 0;
    let bestScore = -1;
    for (const [key, count] of buckets) {
      const br = (key >> 8) & 15;
      const bg = (key >> 4) & 15;
      const bb = key & 15;
      let neighborBonus = 0;
      for (let dr = -1; dr <= 1; dr++) {
        for (let dg = -1; dg <= 1; dg++) {
          for (let db = -1; db <= 1; db++) {
            if (dr === 0 && dg === 0 && db === 0) continue;
            const nr = br + dr;
            const ng = bg + dg;
            const nb = bb + db;
            if (nr < 0 || nr > 15 || ng < 0 || ng > 15 || nb < 0 || nb > 15) continue;
            neighborBonus += buckets.get((nr << 8) | (ng << 4) | nb) || 0;
          }
        }
      }
      const score = count + neighborBonus * 0.15;
      if (score > bestScore) {
        bestScore = score;
        bestKey = key;
      }
    }

    const mr = (((bestKey >> 8) & 15) << 4) + 8;
    const mg = (((bestKey >> 4) & 15) << 4) + 8;
    const mb = ((bestKey & 15) << 4) + 8;

    let rSum = 0;
    let gSum = 0;
    let bSum = 0;
    let matchW = 0;
    let totalW = 0;
    const tolSq = 48 * 48;

    for (const [r, g, b, wt] of samples) {
      totalW += wt;
      if (colorDistSq(r, g, b, mr, mg, mb) <= tolSq) {
        rSum += r * wt;
        gSum += g * wt;
        bSum += b * wt;
        matchW += wt;
      }
    }

    const r = matchW > 0 ? Math.round(rSum / matchW) : mr;
    const g = matchW > 0 ? Math.round(gSum / matchW) : mg;
    const b = matchW > 0 ? Math.round(bSum / matchW) : mb;
    const dominance = totalW > 0 ? matchW / totalW : 0;

    return {
      r,
      g,
      b,
      dominance,
      isUniform: dominance >= 0.45
    };
  };

  /**
   * Finds the largest clean readable rectangle inside a binary mask (1 = inside bubble/lobe),
   * centered smoothly around the region's visual mass with generous manga breathing margins.
   */
  function computeUsableBubbleRect(mask, winW, winH, winX, winY, anchorBox = null) {
    const heights = new Int32Array(winW);
    let bestScore = -1;
    let bestRect = null;

    let sumX = 0;
    let sumY = 0;
    let count = 0;
    for (let y = 0; y < winH; y++) {
      const rowOff = y * winW;
      for (let x = 0; x < winW; x++) {
        if (mask[rowOff + x]) {
          sumX += x;
          sumY += y;
          count++;
        }
      }
    }
    if (count < 64) return null;

    // Prefer centering near the mask centroid (blended gently with anchorBox center if multi-lobe)
    let targetCx = sumX / count;
    let targetCy = sumY / count;
    if (anchorBox) {
      const ax = anchorBox.x + anchorBox.w / 2 - winX;
      const ay = anchorBox.y + anchorBox.h / 2 - winY;
      targetCx = targetCx * 0.55 + ax * 0.45;
      targetCy = targetCy * 0.55 + ay * 0.45;
    }

    const step = winH > 240 ? 2 : 1;
    for (let y = 0; y < winH; y++) {
      const rowOff = y * winW;
      for (let x = 0; x < winW; x++) {
        heights[x] = mask[rowOff + x] ? heights[x] + 1 : 0;
      }
      if (y % step !== 0 && y !== winH - 1) continue;

      const stack = [];
      for (let x = 0; x <= winW; x++) {
        const h = x < winW ? heights[x] : 0;
        let start = x;
        while (stack.length > 0 && stack[stack.length - 1][1] > h) {
          const [sx, sh] = stack.pop();
          const rw = x - sx;
          if (rw >= 18 && sh >= 14) {
            const rx = sx + rw / 2;
            const ry = y - sh / 2;
            const area = rw * sh;
            const aspect = rw / sh;
            const aspectBonus = aspect >= 0.65 && aspect <= 3.2 ? 1.28 : aspect >= 0.45 ? 1.05 : 0.8;
            const distPenalty =
              1 / (1 + (Math.abs(rx - targetCx) / Math.max(1, winW) + Math.abs(ry - targetCy) / Math.max(1, winH)) * 0.7);
            const score = area * aspectBonus * distPenalty;
            if (score > bestScore) {
              bestScore = score;
              bestRect = { x: winX + sx, y: winY + (y - sh + 1), w: rw, h: sh };
            }
          }
          start = sx;
        }
        stack.push([start, h]);
      }
    }

    if (!bestRect) return null;
    // Light safety inset (image-processor applies final text padding without double-shrinking!)
    const insetX = Math.min(8, Math.max(2, Math.round(bestRect.w * 0.03)));
    const insetY = Math.min(8, Math.max(2, Math.round(bestRect.h * 0.03)));
    return {
      x: bestRect.x + insetX,
      y: bestRect.y + insetY,
      w: Math.max(16, bestRect.w - insetX * 2),
      h: Math.max(14, bestRect.h - insetY * 2)
    };
  }

  /**
   * Builds a clean RGBA patch from a binary safeCleanMask inside a window.
   */
  function buildCleanPatchFromMask(safeCleanMask, winW, winH, winX, winY, cleanBg) {
    let minIx = winW;
    let minIy = winH;
    let maxIx = 0;
    let maxIy = 0;
    let count = 0;

    for (let ly = 0; ly < winH; ly++) {
      const rowOff = ly * winW;
      for (let lx = 0; lx < winW; lx++) {
        if (safeCleanMask[rowOff + lx]) {
          count++;
          if (lx < minIx) minIx = lx;
          if (lx > maxIx) maxIx = lx;
          if (ly < minIy) minIy = ly;
          if (ly > maxIy) maxIy = ly;
        }
      }
    }
    if (count < 40) return null;

    const outX = Math.max(0, minIx - 1);
    const outY = Math.max(0, minIy - 1);
    const outW = Math.min(winW - outX, maxIx - minIx + 3);
    const outH = Math.min(winH - outY, maxIy - minIy + 3);
    const patchRgba = new Uint8ClampedArray(outW * outH * 4);

    for (let py = 0; py < outH; py++) {
      const ly = outY + py;
      const srcRow = ly * winW;
      const dstRow = py * outW;
      for (let px = 0; px < outW; px++) {
        const lx = outX + px;
        const pos = srcRow + lx;
        if (!safeCleanMask[pos]) continue;

        let alpha = 255;
        if (
          lx > 0 && lx < winW - 1 && ly > 0 && ly < winH - 1 &&
          (!safeCleanMask[pos - 1] || !safeCleanMask[pos + 1] || !safeCleanMask[pos - winW] || !safeCleanMask[pos + winW])
        ) {
          alpha = 232;
        }
        const oIdx = (dstRow + px) * 4;
        patchRgba[oIdx] = cleanBg.r;
        patchRgba[oIdx + 1] = cleanBg.g;
        patchRgba[oIdx + 2] = cleanBg.b;
        patchRgba[oIdx + 3] = alpha;
      }
    }

    return { x: winX + outX, y: winY + outY, w: outW, h: outH, patchRgba };
  }

  /**
   * Core flood-fill + reverse-BFS interior hole-fill on a single or conjoined bubble seed box(es).
   * Runs unbounded across the full sampled page with an area & span ceiling so large conjoined
   * double bubbles and 3-box stepped ornate narration clusters are never clipped by a tiny window,
   * while unbordered open backgrounds abort cleanly in <5ms.
   */
  function floodFillClosedBubbleInternal(rgba, imgW, imgH, seedBoxes, bg) {
    const imgTotal = imgW * imgH;
    if (imgW < 12 || imgH < 12 || imgTotal > 2500000) return null;

    let minSx = imgW, minSy = imgH, maxSx = 0, maxSy = 0;
    for (const b of seedBoxes) {
      if (b.x < minSx) minSx = b.x;
      if (b.y < minSy) minSy = b.y;
      if (b.x + b.w > maxSx) maxSx = b.x + b.w;
      if (b.y + b.h > maxSy) maxSy = b.y + b.h;
    }
    const spanW = Math.max(16, maxSx - minSx);
    const spanH = Math.max(16, maxSy - minSy);

    const bgTolSq = 46 * 46;
    const isBgPixel = (gx, gy) => {
      const idx = (gy * imgW + gx) * 4;
      return colorDistSq(rgba[idx], rgba[idx + 1], rgba[idx + 2], bg.r, bg.g, bg.b) <= bgTolSq;
    };

    // Allow closed bubbles up to 72% of image area (handles tightly cropped single-bubble Crop & Translate!)
    // while catching leaked unbordered backgrounds via image-frame perimeter hits.
    const maxBubbleArea = Math.min(500000, Math.round(imgTotal * 0.72));
    const visited = new Uint8Array(imgTotal);
    const queue = new Int32Array(maxBubbleArea + 16);
    let qHead = 0;
    let qTail = 0;

    let minBx = imgW, minBy = imgH, maxBx = 0, maxBy = 0;
    let frameHitsTop = 0, frameHitsBot = 0, frameHitsLeft = 0, frameHitsRight = 0;

    const pushPixel = (gx, gy) => {
      const pos = gy * imgW + gx;
      if (visited[pos] || !isBgPixel(gx, gy)) return true;
      if (qTail >= maxBubbleArea) return false; // leaked!
      visited[pos] = 1;
      queue[qTail++] = pos;
      if (gx < minBx) minBx = gx;
      if (gx > maxBx) maxBx = gx;
      if (gy < minBy) minBy = gy;
      if (gy > maxBy) maxBy = gy;
      if (gy === 0) frameHitsTop++;
      if (gy === imgH - 1) frameHitsBot++;
      if (gx === 0) frameHitsLeft++;
      if (gx === imgW - 1) frameHitsRight++;
      return true;
    };

    for (const b of seedBoxes) {
      const sx1 = clamp(Math.floor(b.x), 0, imgW - 1);
      const sy1 = clamp(Math.floor(b.y), 0, imgH - 1);
      const sx2 = clamp(Math.ceil(b.x + b.w), 0, imgW - 1);
      const sy2 = clamp(Math.ceil(b.y + b.h), 0, imgH - 1);
      for (let gy = sy1; gy <= sy2; gy += 2) {
        for (let gx = sx1; gx <= sx2; gx += 2) {
          if (!pushPixel(gx, gy)) return null;
        }
      }
    }

    if (qTail < 10) return null;

    while (qHead < qTail) {
      const pos = queue[qHead++];
      const gy = (pos / imgW) | 0;
      const gx = pos - gy * imgW;

      if (gx > 0 && !pushPixel(gx - 1, gy)) return null;
      if (gx + 1 < imgW && !pushPixel(gx + 1, gy)) return null;
      if (gy > 0 && !pushPixel(gx, gy - 1)) return null;
      if (gy + 1 < imgH && !pushPixel(gx, gy + 1)) return null;
    }

    const filledCount = qTail;
    const foundW = maxBx - minBx + 1;
    const foundH = maxBy - minBy + 1;
    const frameEdgesTouched =
      (frameHitsTop > 2 ? 1 : 0) +
      (frameHitsBot > 2 ? 1 : 0) +
      (frameHitsLeft > 2 ? 1 : 0) +
      (frameHitsRight > 2 ? 1 : 0);
    const frameHitRatio =
      (frameHitsTop + frameHitsBot + frameHitsLeft + frameHitsRight) / Math.max(1, 2 * (imgW + imgH));

    // Reject if leaked into an unbordered open background/page margin
    const leakedOpenBg =
      (frameEdgesTouched >= 3 && frameHitRatio > 0.22) ||
      frameHitRatio > 0.35 ||
      (foundW > imgW * 0.85 && foundH > imgH * 0.80 && frameEdgesTouched >= 2);

    if (leakedOpenBg || filledCount < Math.max(80, spanW * spanH * 0.18)) {
      return null;
    }

    // Build tight local window around the discovered bubble (+2px padding for outside reverse-BFS)
    const winX = Math.max(0, minBx - 2);
    const winY = Math.max(0, minBy - 2);
    const winX2 = Math.min(imgW - 1, maxBx + 2);
    const winY2 = Math.min(imgH - 1, maxBy + 2);
    const winW = winX2 - winX + 1;
    const winH = winY2 - winY + 1;
    const totalPixels = winW * winH;

    const bubbleBgMask = new Uint8Array(totalPixels);
    let rSum = 0, gSum = 0, bSum = 0, bgCount = 0;

    for (let i = 0; i < filledCount; i++) {
      const pos = queue[i];
      const gy = (pos / imgW) | 0;
      const gx = pos - gy * imgW;
      const lx = gx - winX;
      const ly = gy - winY;
      bubbleBgMask[ly * winW + lx] = 1;
      if ((i & 3) === 0) {
        const idx = pos * 4;
        rSum += rgba[idx];
        gSum += rgba[idx + 1];
        bSum += rgba[idx + 2];
        bgCount++;
      }
    }

    // Reverse BFS from outer window boundary through non-bubble pixels -> isolates interior text + preserves ornate corners!
    const outsideMask = new Uint8Array(totalPixels);
    const revQ = new Int32Array(totalPixels);
    let rqHead = 0;
    let rqTail = 0;

    const pushOutside = (lx, ly) => {
      const pos = ly * winW + lx;
      if (!bubbleBgMask[pos] && !outsideMask[pos]) {
        outsideMask[pos] = 1;
        revQ[rqTail++] = pos;
      }
    };
    for (let lx = 0; lx < winW; lx++) { pushOutside(lx, 0); pushOutside(lx, winH - 1); }
    for (let ly = 0; ly < winH; ly++) { pushOutside(0, ly); pushOutside(winW - 1, ly); }

    while (rqHead < rqTail) {
      const pos = revQ[rqHead++];
      const ly = (pos / winW) | 0;
      const lx = pos - ly * winW;
      if (lx > 0 && !bubbleBgMask[pos - 1] && !outsideMask[pos - 1]) { outsideMask[pos - 1] = 1; revQ[rqTail++] = pos - 1; }
      if (lx + 1 < winW && !bubbleBgMask[pos + 1] && !outsideMask[pos + 1]) { outsideMask[pos + 1] = 1; revQ[rqTail++] = pos + 1; }
      if (ly > 0 && !bubbleBgMask[pos - winW] && !outsideMask[pos - winW]) { outsideMask[pos - winW] = 1; revQ[rqTail++] = pos - winW; }
      if (ly + 1 < winH && !bubbleBgMask[pos + winW] && !outsideMask[pos + winW]) { outsideMask[pos + winW] = 1; revQ[rqTail++] = pos + winW; }
    }

    const safeCleanMask = new Uint8Array(totalPixels);
    let interiorArea = 0;
    for (let pos = 0; pos < totalPixels; pos++) {
      if (!outsideMask[pos]) {
        safeCleanMask[pos] = 1;
        interiorArea++;
      }
    }
    if (interiorArea < 80) return null;

    // Preserve 1px anti-aliased inner rim of black bubble outline & ornate box borders
    for (let ly = 1; ly < winH - 1; ly++) {
      const rowOff = ly * winW;
      for (let lx = 1; lx < winW - 1; lx++) {
        const pos = rowOff + lx;
        if (!safeCleanMask[pos]) continue;
        if (outsideMask[pos - 1] || outsideMask[pos + 1] || outsideMask[pos - winW] || outsideMask[pos + winW]) {
          const idx = ((winY + ly) * imgW + (winX + lx)) * 4;
          if (colorDistSq(rgba[idx], rgba[idx + 1], rgba[idx + 2], bg.r, bg.g, bg.b) > 25 * 25) {
            safeCleanMask[pos] = 0;
          }
        }
      }
    }

    const cleanBg = bgCount > 0
      ? {
          r: Math.round(rSum / bgCount),
          g: Math.round(gSum / bgCount),
          b: Math.round(bSum / bgCount)
        }
      : { r: bg.r, g: bg.g, b: bg.b };

    const patch = buildCleanPatchFromMask(safeCleanMask, winW, winH, winX, winY, cleanBg);
    if (!patch) return null;

    return {
      ...patch,
      winX,
      winY,
      winW,
      winH,
      safeCleanMask,
      bg: cleanBg
    };
  }

  /**
   * Single-region closed speech-bubble detector (kept for direct calls & unit tests).
   */
  OT.detectClosedBubble = function detectClosedBubble(rgba, imgW, imgH, box, bg) {
    const res = floodFillClosedBubbleInternal(rgba, imgW, imgH, [box], bg);
    if (!res) return null;
    const textRect =
      computeUsableBubbleRect(res.safeCleanMask, res.winW, res.winH, res.winX, res.winY) || {
        x: box.x,
        y: box.y,
        w: box.w,
        h: box.h
      };
    return {
      x: res.x,
      y: res.y,
      w: res.w,
      h: res.h,
      patchRgba: res.patchRgba,
      bg: res.bg,
      textRect
    };
  };

  /**
   * Page-wide Two-Pass Cleaning Planner!
   * Handles conjoined double bubbles AND overlapping multi-box narration clusters seamlessly:
   * 1. Detects closed bubbles and discovers when 2+ regions share ONE continuous flood-filled interior.
   * 2. Cleans every shared bubble ONCE (eliminating cross-erasure bugs and preserving ornate borders!).
   * 3. Uses Voronoi distance partitioning inside shared conjoined bubbles so every text block gets
   *    centered cleanly inside its OWN lobe/sub-box with zero overlap!
   * 4. Falls back to Stroke-Selective Harmonic Inpainting for open artwork / SFX regions.
   *
   * @param {Uint8ClampedArray} rgba
   * @param {number} imgW
   * @param {number} imgH
   * @param {Array<{box:{x,y,w,h}, type:string, customBgColor?:string, maskStyle?:string}>} items
   * @param {string} globalCleanMode
   * @returns {{ patches: Array, layouts: Array<{textRect, bg, usedClosedBubble, usedStrokeInpaint}> }}
   */
  OT.planPageCleaning = function planPageCleaning(rgba, imgW, imgH, items, globalCleanMode = 'auto') {
    const n = items.length;
    const layouts = new Array(n);
    const patches = [];
    const dominants = items.map((it) =>
      OT.estimateDominantBackground(rgba, imgW, imgH, it.box.x, it.box.y, it.box.w, it.box.h)
    );

    // Track which items have already been absorbed into a closed (single or conjoined) bubble
    const handled = new Uint8Array(n);

    for (let i = 0; i < n; i++) {
      if (handled[i]) continue;
      const item = items[i];
      const mode = item.maskStyle || globalCleanMode || 'auto';
      const dom = dominants[i];

      if (mode !== 'auto' || item.customBgColor || item.type === 'sfx' || dom.dominance < 0.35) {
        continue;
      }

      let bubble = floodFillClosedBubbleInternal(rgba, imgW, imgH, [item.box], dom);
      if (!bubble) continue;

      // Check if any OTHER non-SFX regions also fall inside this exact same flood-filled bubble!
      // (Handles conjoined double bubbles AND 3-step overlapping ornate narration boxes!)
      const memberIndices = [i];
      for (let j = 0; j < n; j++) {
        if (j === i || handled[j]) continue;
        const other = items[j];
        const oMode = other.maskStyle || globalCleanMode || 'auto';
        if (oMode !== 'auto' || other.customBgColor || other.type === 'sfx') continue;

        const cx = Math.round(other.box.x + other.box.w / 2) - bubble.winX;
        const cy = Math.round(other.box.y + other.box.h / 2) - bubble.winY;
        if (cx >= 0 && cx < bubble.winW && cy >= 0 && cy < bubble.winH) {
          if (bubble.safeCleanMask[cy * bubble.winW + cx]) {
            memberIndices.push(j);
          }
        }
      }

      // If multiple regions share this conjoined bubble, re-run flood-fill using ALL member boxes as seeds
      // so the search window comfortably encloses the entire conjoined structure!
      if (memberIndices.length > 1) {
        const unionBubble = floodFillClosedBubbleInternal(
          rgba,
          imgW,
          imgH,
          memberIndices.map((idx) => items[idx].box),
          dom
        );
        if (unionBubble) {
          bubble = unionBubble;
          // Re-check for any additional chained member (e.g., 3rd box attached to 2nd box!)
          let added = true;
          while (added) {
            added = false;
            for (let j = 0; j < n; j++) {
              if (handled[j] || memberIndices.includes(j)) continue;
              const other = items[j];
              const oMode = other.maskStyle || globalCleanMode || 'auto';
              if (oMode !== 'auto' || other.customBgColor || other.type === 'sfx') continue;
              const cx = Math.round(other.box.x + other.box.w / 2) - bubble.winX;
              const cy = Math.round(other.box.y + other.box.h / 2) - bubble.winY;
              if (cx >= 0 && cx < bubble.winW && cy >= 0 && cy < bubble.winH && bubble.safeCleanMask[cy * bubble.winW + cx]) {
                memberIndices.push(j);
                added = true;
              }
            }
            if (added) {
              const expanded = floodFillClosedBubbleInternal(
                rgba,
                imgW,
                imgH,
                memberIndices.map((idx) => items[idx].box),
                dom
              );
              if (expanded) bubble = expanded;
              else break;
            }
          }
        }
      }

      // Emit ONE unified spotless clean patch for this bubble / conjoined cluster
      patches.push({
        x: bubble.x,
        y: bubble.y,
        w: bubble.w,
        h: bubble.h,
        patchRgba: bubble.patchRgba
      });

      if (memberIndices.length === 1) {
        handled[i] = 1;
        const textRect =
          computeUsableBubbleRect(bubble.safeCleanMask, bubble.winW, bubble.winH, bubble.winX, bubble.winY) ||
          item.box;
        layouts[i] = {
          textRect,
          bg: bubble.bg,
          usedClosedBubble: true,
          usedStrokeInpaint: false
        };
      } else {
        // Voronoi-partition `safeCleanMask` among the conjoined member boxes so each lobe/sub-box
        // gets its own crisp non-overlapping layout rectangle!
        const memberBoxes = memberIndices.map((idx) => {
          const b = items[idx].box;
          return {
            idx,
            box: b,
            x1: b.x - bubble.winX,
            y1: b.y - bubble.winY,
            x2: b.x + b.w - bubble.winX,
            y2: b.y + b.h - bubble.winY
          };
        });

        const subMasks = memberIndices.map(() => new Uint8Array(bubble.winW * bubble.winH));
        for (let ly = 0; ly < bubble.winH; ly++) {
          const rowOff = ly * bubble.winW;
          for (let lx = 0; lx < bubble.winW; lx++) {
            const pos = rowOff + lx;
            if (!bubble.safeCleanMask[pos]) continue;

            // Assign pixel to the nearest member bbox (distance to bbox rectangle, breaking ties by center)
            let bestM = 0;
            let bestDist = Infinity;
            for (let m = 0; m < memberBoxes.length; m++) {
              const mb = memberBoxes[m];
              const dx = lx < mb.x1 ? mb.x1 - lx : lx > mb.x2 ? lx - mb.x2 : 0;
              const dy = ly < mb.y1 ? mb.y1 - ly : ly > mb.y2 ? ly - mb.y2 : 0;
              // Add small center distance tie-breaker so interior pixels split smoothly at the waist
              const cx = (mb.x1 + mb.x2) * 0.5;
              const cy = (mb.y1 + mb.y2) * 0.5;
              const d = dx * dx + dy * dy + ((lx - cx) * (lx - cx) + (ly - cy) * (ly - cy)) * 0.04;
              if (d < bestDist) {
                bestDist = d;
                bestM = m;
              }
            }
            subMasks[bestM][pos] = 1;
          }
        }

        for (let m = 0; m < memberIndices.length; m++) {
          const idx = memberIndices[m];
          handled[idx] = 1;
          const textRect =
            computeUsableBubbleRect(
              subMasks[m],
              bubble.winW,
              bubble.winH,
              bubble.winX,
              bubble.winY,
              items[idx].box
            ) || items[idx].box;
          layouts[idx] = {
            textRect,
            bg: bubble.bg,
            usedClosedBubble: true,
            usedStrokeInpaint: false
          };
        }
      }
    }

    // Handle remaining regions (open background, SFX, manual modes)
    for (let i = 0; i < n; i++) {
      if (handled[i]) continue;
      const item = items[i];
      const mode = item.maskStyle || globalCleanMode || 'auto';
      const dom = dominants[i];

      if ((mode === 'auto' && !item.customBgColor) || mode === 'inpaint') {
        const patch = OT.inpaintTextStrokesPatch(rgba, imgW, imgH, item.box, dom);
        if (patch) {
          patches.push(patch);
          layouts[i] = {
            textRect: item.box,
            bg: dom,
            usedClosedBubble: false,
            usedStrokeInpaint: true
          };
          continue;
        }
      }

      layouts[i] = {
        textRect: item.box,
        bg: dom,
        usedClosedBubble: false,
        usedStrokeInpaint: false
      };
    }

    return { patches, layouts };
  };

  /**
   * Stroke-Selective Masked Harmonic Inpainting for borderless text, SFX, and complex artwork.
   */
  OT.inpaintTextStrokesPatch = function inpaintTextStrokesPatch(rgba, imgW, imgH, box, bg) {
    const corePadX = Math.round(clamp(box.w * 0.16, 8, 28));
    const corePadY = Math.round(clamp(box.h * 0.16, 8, 28));
    const boundaryPad = 8;
    const winX = Math.max(0, Math.floor(box.x - corePadX - boundaryPad));
    const winY = Math.max(0, Math.floor(box.y - corePadY - boundaryPad));
    const winX2 = Math.min(imgW - 1, Math.ceil(box.x + box.w + corePadX + boundaryPad));
    const winY2 = Math.min(imgH - 1, Math.ceil(box.y + box.h + corePadY + boundaryPad));
    const winW = winX2 - winX + 1;
    const winH = winY2 - winY + 1;
    const total = winW * winH;

    if (winW < 8 || winH < 8 || total > 500000) return null;

    const rArr = new Float32Array(total);
    const gArr = new Float32Array(total);
    const bArr = new Float32Array(total);

    for (let ly = 0; ly < winH; ly++) {
      const sy = winY + ly;
      const dstRow = ly * winW;
      for (let lx = 0; lx < winW; lx++) {
        const sIdx = (sy * imgW + (winX + lx)) * 4;
        const p = dstRow + lx;
        rArr[p] = rgba[sIdx];
        gArr[p] = rgba[sIdx + 1];
        bArr[p] = rgba[sIdx + 2];
      }
    }

    const coreX1 = clamp(Math.floor(box.x - corePadX) - winX, 2, winW - 3);
    const coreY1 = clamp(Math.floor(box.y - corePadY) - winY, 2, winH - 3);
    const coreX2 = clamp(Math.ceil(box.x + box.w + corePadX) - winX, 2, winW - 3);
    const coreY2 = clamp(Math.ceil(box.y + box.h + corePadY) - winY, 2, winH - 3);
    const coreW = Math.max(1, coreX2 - coreX1 + 1);
    const coreH = Math.max(1, coreY2 - coreY1 + 1);

    const innerX1 = clamp(Math.floor(box.x) - winX, coreX1, coreX2);
    const innerY1 = clamp(Math.floor(box.y) - winY, coreY1, coreY2);
    const innerX2 = clamp(Math.ceil(box.x + box.w) - winX, coreX1, coreX2);
    const innerY2 = clamp(Math.ceil(box.y + box.h) - winY, coreY1, coreY2);

    const rawMask = new Uint8Array(total);
    const diffThresholdSq = 46 * 46;

    for (let ly = coreY1; ly <= coreY2; ly++) {
      const rowOff = ly * winW;
      for (let lx = coreX1; lx <= coreX2; lx++) {
        const p = rowOff + lx;
        if (colorDistSq(rArr[p], gArr[p], bArr[p], bg.r, bg.g, bg.b) > diffThresholdSq) {
          rawMask[p] = 1;
        }
      }
    }

    const visited = new Uint8Array(total);
    const strokeMask = new Uint8Array(total);
    const q = new Int32Array(total);
    const coreArea = coreW * coreH;

    for (let ly = coreY1; ly <= coreY2; ly++) {
      for (let lx = coreX1; lx <= coreX2; lx++) {
        const start = ly * winW + lx;
        if (!rawMask[start] || visited[start]) continue;

        let qh = 0;
        let qt = 0;
        visited[start] = 1;
        q[qt++] = start;

        let touchesEdge = 0;
        let touchesInner = 0;
        let minCx = lx, maxCx = lx, minCy = ly, maxCy = ly;

        while (qh < qt) {
          const p = q[qh++];
          const py = (p / winW) | 0;
          const px = p - py * winW;
          if (px < minCx) minCx = px;
          if (px > maxCx) maxCx = px;
          if (py < minCy) minCy = py;
          if (py > maxCy) maxCy = py;

          if (px <= coreX1 || px >= coreX2 || py <= coreY1 || py >= coreY2) touchesEdge++;
          if (px >= innerX1 && px <= innerX2 && py >= innerY1 && py <= innerY2) touchesInner++;

          if (px > coreX1 && rawMask[p - 1] && !visited[p - 1]) { visited[p - 1] = 1; q[qt++] = p - 1; }
          if (px < coreX2 && rawMask[p + 1] && !visited[p + 1]) { visited[p + 1] = 1; q[qt++] = p + 1; }
          if (py > coreY1 && rawMask[p - winW] && !visited[p - winW]) { visited[p - winW] = 1; q[qt++] = p - winW; }
          if (py < coreY2 && rawMask[p + winW] && !visited[p + winW]) { visited[p + winW] = 1; q[qt++] = p + winW; }
        }

        const compArea = qt;
        const compW = maxCx - minCx + 1;
        const compH = maxCy - minCy + 1;

        const isBorderOrArt =
          (touchesEdge > 3 && (compW > coreW * 0.62 || compH > coreH * 0.62)) ||
          (compArea > coreArea * 0.42 && touchesEdge > (compW + compH) * 0.25) ||
          (touchesInner === 0 && touchesEdge > 2);

        if (!isBorderOrArt) {
          for (let i = 0; i < qt; i++) {
            strokeMask[q[i]] = 1;
          }
        }
      }
    }

    const dilateR = clamp(Math.round(Math.min(box.w, box.h) * 0.025), 2, 4);
    const dilatedMask = new Uint8Array(total);
    let maskedCount = 0;

    const horiz = new Uint8Array(total);
    for (let ly = 1; ly < winH - 1; ly++) {
      const rowOff = ly * winW;
      for (let lx = 1; lx < winW - 1; lx++) {
        if (!strokeMask[rowOff + lx]) continue;
        const xStart = Math.max(1, lx - dilateR);
        const xEnd = Math.min(winW - 2, lx + dilateR);
        for (let nx = xStart; nx <= xEnd; nx++) horiz[rowOff + nx] = 1;
      }
    }
    for (let ly = 1; ly < winH - 1; ly++) {
      const rowOff = ly * winW;
      for (let lx = 1; lx < winW - 1; lx++) {
        if (!horiz[rowOff + lx]) continue;
        const yStart = Math.max(1, ly - dilateR);
        const yEnd = Math.min(winH - 2, ly + dilateR);
        for (let ny = yStart; ny <= yEnd; ny++) {
          const np = ny * winW + lx;
          if (!dilatedMask[np]) {
            dilatedMask[np] = 1;
            maskedCount++;
          }
        }
      }
    }

    if (maskedCount === 0) return null;

    const known = new Uint8Array(total);
    let qh = 0;
    let qt = 0;
    const maskedIndices = new Int32Array(maskedCount);
    let mPtr = 0;

    for (let p = 0; p < total; p++) {
      if (!dilatedMask[p]) known[p] = 1;
      else maskedIndices[mPtr++] = p;
    }

    const inQueue = new Uint8Array(total);
    for (let i = 0; i < mPtr; i++) {
      const p = maskedIndices[i];
      if (known[p - 1] || known[p + 1] || known[p - winW] || known[p + winW]) {
        q[qt++] = p;
        inQueue[p] = 1;
      }
    }

    while (qh < qt) {
      const p = q[qh++];
      let rs = 0, gs = 0, bs = 0, cnt = 0;
      const neighbors = [p - 1, p + 1, p - winW, p + winW, p - winW - 1, p - winW + 1, p + winW - 1, p + winW + 1];
      for (let k = 0; k < 8; k++) {
        const np = neighbors[k];
        if (np >= 0 && np < total && known[np]) {
          rs += rArr[np];
          gs += gArr[np];
          bs += bArr[np];
          cnt++;
        }
      }
      if (cnt > 0) {
        rArr[p] = rs / cnt;
        gArr[p] = gs / cnt;
        bArr[p] = bs / cnt;
      } else {
        rArr[p] = bg.r;
        gArr[p] = bg.g;
        bArr[p] = bg.b;
      }
      known[p] = 1;

      const card = [p - 1, p + 1, p - winW, p + winW];
      for (let k = 0; k < 4; k++) {
        const np = card[k];
        if (np > winW && np < total - winW && dilatedMask[np] && !known[np] && !inQueue[np]) {
          inQueue[np] = 1;
          q[qt++] = np;
        }
      }
    }

    const iterations = 16;
    for (let iter = 0; iter < iterations; iter++) {
      for (let i = 0; i < mPtr; i++) {
        const p = maskedIndices[i];
        rArr[p] = (rArr[p - 1] + rArr[p + 1] + rArr[p - winW] + rArr[p + winW]) * 0.25;
        gArr[p] = (gArr[p - 1] + gArr[p + 1] + gArr[p - winW] + gArr[p + winW]) * 0.25;
        bArr[p] = (bArr[p - 1] + bArr[p + 1] + bArr[p - winW] + bArr[p + winW]) * 0.25;
      }
    }

    const patchRgba = new Uint8ClampedArray(total * 4);
    for (let i = 0; i < mPtr; i++) {
      const p = maskedIndices[i];
      const oIdx = p * 4;
      patchRgba[oIdx] = clamp(Math.round(rArr[p]), 0, 255);
      patchRgba[oIdx + 1] = clamp(Math.round(gArr[p]), 0, 255);
      patchRgba[oIdx + 2] = clamp(Math.round(bArr[p]), 0, 255);
      patchRgba[oIdx + 3] = 255;
    }

    return { x: winX, y: winY, w: winW, h: winH, patchRgba, bg, maskedCount };
  };

  OT.cleanerReady = true;
})();
