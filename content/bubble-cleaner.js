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
  OT.estimateDominantBackground = function estimateDominantBackground(
    rgba,
    imgW,
    imgH,
    x,
    y,
    w,
    h,
    options = {}
  ) {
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

    if (options.interiorOnly) {
      // Sample strictly inside the box's inscribed ellipse so outer dark panel walls
      // adjacent to an ONNX outer bubble bbox NEVER contaminate bubble fill estimation.
      const cx = x + w * 0.5;
      const cy = y + h * 0.5;
      const rx = Math.max(1, w * 0.5);
      const ry = Math.max(1, h * 0.5);
      const grid = 14;
      for (let gy = 1; gy < grid; gy++) {
        for (let gx = 1; gx < grid; gx++) {
          const px = x + (w * gx) / grid;
          const py = y + (h * gy) / grid;
          const d2 = ((px - cx) / rx) ** 2 + ((py - cy) / ry) ** 2;
          if (d2 > 0.85) continue;
          addPixel(px, py, d2 <= 0.45 ? 2.0 : 1.0);
        }
      }
    } else {
      const ring = clamp(Math.round(Math.min(w, h) * 0.06), 2, 8);
      const stepX = Math.max(1, Math.floor(w / 28));
      const stepY = Math.max(1, Math.floor(h / 28));

      for (let px = x; px <= x + w; px += stepX) {
        addPixel(px, y - ring, 1.5);
        addPixel(px, y + h + ring, 1.5);
      }
      for (let py = y; py <= y + h; py += stepY) {
        addPixel(x - ring, py, 1.5);
        addPixel(x + w + ring, py, 1.5);
      }

      const gridCols = 10;
      const gridRows = 10;
      for (let gy = 1; gy < gridRows; gy++) {
        for (let gx = 1; gx < gridCols; gx++) {
          addPixel(x + (w * gx) / gridCols, y + (h * gy) / gridRows, 1.5);
        }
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
   * Computes a row-by-row horizontal contour profile inside a binary speech-bubble mask
   * so the typesetter can hug oval/teardrop/lobe contours (narrow top & bottom, full belly width)
   * instead of shrinking text into an inscribed rectangle!
   */
  function computeBubbleContourProfile(mask, winW, winH, winX, winY, anchorBox = null) {
    let sumX = 0;
    let sumY = 0;
    let count = 0;
    let minLy = winH;
    let maxLy = -1;

    for (let y = 0; y < winH; y++) {
      const rowOff = y * winW;
      for (let x = 0; x < winW; x++) {
        if (mask[rowOff + x]) {
          sumX += x;
          sumY += y;
          count++;
          if (y < minLy) minLy = y;
          if (y > maxLy) maxLy = y;
        }
      }
    }

    if (count < 64 || maxLy - minLy < 12) return null;

    let targetCx = sumX / count;
    let targetCy = sumY / count;
    if (anchorBox) {
      const ax = anchorBox.x + anchorBox.w / 2 - winX;
      const ay = anchorBox.y + anchorBox.h / 2 - winY;
      targetCx = targetCx * 0.65 + ax * 0.35;
      targetCy = targetCy * 0.65 + ay * 0.35;
    }

    const spanH = maxLy - minLy + 1;

    // Amputate narrow horizontal speech-bubble tails (left/right pointy tails like on oval dialogue bubbles)
    // by requiring each column segment to have vertical thickness >= minTailH (falls back to mask if too small).
    const minTailH = clamp(Math.round(spanH * 0.22), 14, 42);
    const bodyMask = new Uint8Array(winW * winH);
    let bodyCount = 0;
    for (let x = 0; x < winW; x++) {
      let y = minLy;
      while (y <= maxLy) {
        while (y <= maxLy && !mask[y * winW + x]) y++;
        if (y > maxLy) break;
        const runStart = y;
        while (y <= maxLy && mask[y * winW + x]) y++;
        const runLen = y - runStart;
        if (runLen >= minTailH) {
          for (let ry = runStart; ry < y; ry++) {
            bodyMask[ry * winW + x] = 1;
            bodyCount++;
          }
        }
      }
    }
    const useMask = bodyCount >= Math.max(64, count * 0.45) ? bodyMask : mask;

    // Recompute visual centroid on the tail-free bodyMask so pointy tails never pull text off-center!
    if (useMask === bodyMask) {
      let bSumX = 0;
      let bSumY = 0;
      for (let y = minLy; y <= maxLy; y++) {
        const rowOff = y * winW;
        for (let x = 0; x < winW; x++) {
          if (useMask[rowOff + x]) {
            bSumX += x;
            bSumY += y;
          }
        }
      }
      targetCx = bSumX / bodyCount;
      targetCy = bSumY / bodyCount;
      if (anchorBox) {
        const ax = anchorBox.x + anchorBox.w / 2 - winX;
        const ay = anchorBox.y + anchorBox.h / 2 - winY;
        targetCx = targetCx * 0.65 + ax * 0.35;
        targetCy = targetCy * 0.65 + ay * 0.35;
      }
    }

    const rawRows = [];
    let maxSpanW = 0;

    for (let ly = minLy; ly <= maxLy; ly++) {
      const rowOff = ly * winW;
      let bestStart = -1;
      let bestEnd = -1;
      let bestScore = -Infinity;
      let x = 0;
      while (x < winW) {
        while (x < winW && !useMask[rowOff + x]) x++;
        if (x >= winW) break;
        const start = x;
        while (x < winW && useMask[rowOff + x]) x++;
        const end = x - 1;
        const w = end - start + 1;
        const cx = (start + end) * 0.5;
        // Prefer the wide contiguous span centered near the bubble/lobe centroid
        const distPen = Math.abs(cx - targetCx) * 0.35;
        const score = w - distPen;
        if (score > bestScore) {
          bestScore = score;
          bestStart = start;
          bestEnd = end;
        }
      }
      if (bestStart !== -1) {
        const w = bestEnd - bestStart + 1;
        if (w > maxSpanW) maxSpanW = w;
        rawRows.push({ ly, left: bestStart, right: bestEnd, width: w });
      }
    }

    if (rawRows.length < 10 || maxSpanW < 20) return null;

    // Trim skinny speech-bubble tails at top/bottom (< 30% of max bubble width)
    const minUsableW = Math.max(16, maxSpanW * 0.3);
    let trimStart = 0;
    while (trimStart < rawRows.length - 1 && rawRows[trimStart].width < minUsableW) trimStart++;
    let trimEnd = rawRows.length - 1;
    while (trimEnd > trimStart && rawRows[trimEnd].width < minUsableW) trimEnd--;

    const trimmed = rawRows.slice(trimStart, trimEnd + 1);
    if (trimmed.length < 8) return null;

    const topPad = clamp(Math.round(trimmed.length * 0.065), 4, 14);
    const usableTop = trimmed[0].ly + topPad;
    const usableBot = trimmed[trimmed.length - 1].ly - topPad;
    if (usableBot - usableTop < 12) return null;

    // Resample up to 64 dense contour slices (taking conservative min-width inside each bin so sharp
    // 90-degree corners & curved borders never let a single character clip outside the bubble outline!)
    const numBins = Math.min(64, Math.max(16, Math.floor((usableBot - usableTop) / 2)));
    const rows = [];
    const binH = (usableBot - usableTop) / numBins;
    const byLy = new Map(trimmed.map((r) => [r.ly, r]));

    let trimSumX = 0;
    let trimSumY = 0;
    let trimWeight = 0;

    for (let b = 0; b < numBins; b++) {
      const y0 = Math.floor(usableTop + b * binH);
      const y1 = Math.ceil(usableTop + (b + 1) * binH);
      let safeLeft = -Infinity;
      let safeRight = Infinity;
      let hits = 0;
      for (let ly = y0; ly <= y1; ly++) {
        const r = byLy.get(ly);
        if (!r) continue;
        if (r.left > safeLeft) safeLeft = r.left;
        if (r.right < safeRight) safeRight = r.right;
        hits++;
      }
      if (hits === 0 || safeRight <= safeLeft) continue;
      const w = safeRight - safeLeft + 1;
      const sideInset = clamp(Math.round(w * 0.055), 4, 12);
      const left = winX + safeLeft + sideInset;
      const right = winX + safeRight - sideInset;
      if (right - left < 12) continue;
      const rowY = winY + (y0 + y1) * 0.5;
      const rowW = right - left;
      const rowCx = (left + right) * 0.5;
      trimSumX += rowCx * rowW;
      trimSumY += rowY * rowW;
      trimWeight += rowW;
      rows.push({
        y: rowY,
        left,
        right,
        width: rowW,
        cx: rowCx
      });
    }

    if (rows.length < 4) return null;

    const finalCx = trimWeight > 0 ? trimSumX / trimWeight : winX + targetCx;
    const finalCy = trimWeight > 0 ? trimSumY / trimWeight : winY + targetCy;

    return {
      minY: winY + usableTop,
      maxY: winY + usableBot,
      maxWidth: maxSpanW,
      centroidX: anchorBox ? finalCx * 0.7 + (winX + targetCx) * 0.3 : finalCx,
      centroidY: anchorBox ? finalCy * 0.7 + (winY + targetCy) * 0.3 : finalCy,
      spanH,
      rows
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
  function floodFillClosedBubbleInternal(rgba, imgW, imgH, seedBoxes, bg, options = {}) {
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

    // Single-component seeding per seedBox: NEVER seed multiple disconnected regions (which would
    // merge the bubble interior with an adjacent white wall if one seed slipped over a curved border!).
    // Probe outward from each seedBox center to find the first bright interior pixel inside that bubble.
    const findInteriorSeed = (b) => {
      const cx = clamp(Math.round(b.x + b.w * 0.5), 1, imgW - 2);
      const cy = clamp(Math.round(b.y + b.h * 0.5), 1, imgH - 2);
      const maxRx = Math.max(4, Math.round(b.w * 0.36));
      const maxRy = Math.max(4, Math.round(b.h * 0.36));

      // Check center first, then concentric rings outward (inner 36% first, then outer 45% inscribed ellipse)
      const innerOffsets = [[0, 0]];
      const outerOffsets = [];
      for (let ring = 1; ring <= 10; ring++) {
        const frac = ring / 8;
        const rx = Math.round(maxRx * frac);
        const ry = Math.round(maxRy * frac);
        const dest = ring <= 8 ? innerOffsets : outerOffsets;
        for (let a = 0; a < 12; a++) {
          const ang = (a * Math.PI * 2) / 12;
          dest.push([Math.round(Math.cos(ang) * rx), Math.round(Math.sin(ang) * ry)]);
        }
      }
      const offsets = innerOffsets.concat(outerOffsets);

      // Pass 1: require a 5x5 bright patch (>= 21/25 pixels) so we jump past narrow trapped kanji loops
      if (imgW >= 5 && imgH >= 5) {
        for (const [ox, oy] of offsets) {
          const gx = clamp(cx + ox, 2, imgW - 3);
          const gy = clamp(cy + oy, 2, imgH - 3);
          if (!isBgPixel(gx, gy)) continue;
          let brightNbrs = 0;
          for (let dy = -2; dy <= 2; dy++) {
            for (let dx = -2; dx <= 2; dx++) {
              if (isBgPixel(gx + dx, gy + dy)) brightNbrs++;
            }
          }
          if (brightNbrs >= 21) return [gx, gy];
        }
      }

      // Pass 2: fall back to a 3x3 bright patch for thin/tight speech bubbles
      for (const [ox, oy] of offsets) {
        const gx = clamp(cx + ox, 1, imgW - 2);
        const gy = clamp(cy + oy, 1, imgH - 2);
        if (!isBgPixel(gx, gy)) continue;
        // Require a small 3x3 bright patch so we don't seed inside a 1px white hole of a kanji!
        let brightNbrs = 0;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            if (isBgPixel(gx + dx, gy + dy)) brightNbrs++;
          }
        }
        if (brightNbrs >= 7) return [gx, gy];
      }

      // Relaxed fallback (any single bright pixel near center)
      for (const [ox, oy] of offsets) {
        const gx = clamp(cx + ox, 1, imgW - 2);
        const gy = clamp(cy + oy, 1, imgH - 2);
        if (isBgPixel(gx, gy)) return [gx, gy];
      }
      return null;
    };

    for (const b of seedBoxes) {
      const seed = findInteriorSeed(b);
      if (seed) {
        if (!pushPixel(seed[0], seed[1])) return null;
      }
    }

    if (qTail < 1) return null;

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

    const edgeMarginY = Math.max(40, spanH * 0.25);
    const edgeMarginX = Math.max(40, spanW * 0.25);
    const leakedToDistantFrameEdge =
      (frameHitsTop > 4 && minSy > edgeMarginY) ||
      (frameHitsBot > 4 && imgH - 1 - maxSy > edgeMarginY) ||
      (frameHitsLeft > 4 && minSx > edgeMarginX) ||
      (frameHitsRight > 4 && imgW - 1 - maxSx > edgeMarginX);

    // Reject if leaked into an unbordered open background/page margin
    const leakedOpenBg =
      leakedToDistantFrameEdge ||
      (frameEdgesTouched >= 3 && frameHitRatio > 0.22) ||
      frameHitRatio > 0.35 ||
      (foundW > imgW * 0.85 && foundH > imgH * 0.80 && frameEdgesTouched >= 2);

    if (leakedOpenBg || filledCount < Math.max(80, spanW * spanH * 0.18)) {
      return null;
    }
    if (
      options.strictUnanchored &&
      (filledCount > imgTotal * 0.26 || (foundW > imgW * 0.68 && foundH > imgH * 0.55))
    ) {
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

    let seedCovered = false;
    for (const b of seedBoxes) {
      const scx = Math.round(b.x + b.w * 0.5) - winX;
      const scy = Math.round(b.y + b.h * 0.5) - winY;
      if (scx >= 0 && scx < winW && scy >= 0 && scy < winH && safeCleanMask[scy * winW + scx]) {
        seedCovered = true;
        break;
      }
      const bx1 = clamp(Math.floor(b.x) - winX, 0, winW - 1);
      const by1 = clamp(Math.floor(b.y) - winY, 0, winH - 1);
      const bx2 = clamp(Math.ceil(b.x + b.w) - winX, bx1, winW - 1);
      const by2 = clamp(Math.ceil(b.y + b.h) - winY, by1, winH - 1);
      let hit = 0;
      const bArea = Math.max(1, (bx2 - bx1 + 1) * (by2 - by1 + 1));
      for (let ly = by1; ly <= by2; ly += 2) {
        const rowOff = ly * winW;
        for (let lx = bx1; lx <= bx2; lx += 2) {
          if (safeCleanMask[rowOff + lx]) hit += 4;
        }
      }
      if (hit >= bArea * 0.25) {
        seedCovered = true;
        break;
      }
    }
    if (!seedCovered) return null;

    if (options.strictUnanchored && bg.r >= 220 && bg.g >= 220 && bg.b >= 220) {
      let darkInt = 0;
      let grayInt = 0;
      for (let ly = 0; ly < winH; ly++) {
        const rowOff = ly * winW;
        for (let lx = 0; lx < winW; lx++) {
          const pos = rowOff + lx;
          if (safeCleanMask[pos] && !bubbleBgMask[pos]) {
            const gIdx = ((winY + ly) * imgW + (winX + lx)) * 4;
            const lum = (rgba[gIdx] * 299 + rgba[gIdx + 1] * 587 + rgba[gIdx + 2] * 114) / 1000;
            if (lum < 150) darkInt++;
            else if (lum < 224) grayInt++;
          }
        }
      }
      if (darkInt > 0 && grayInt / darkInt > 0.90 && interiorArea / (foundW * foundH) < 0.85) {
        return null;
      }
    }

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
    const contour = computeBubbleContourProfile(res.safeCleanMask, res.winW, res.winH, res.winX, res.winY);
    return {
      x: res.x,
      y: res.y,
      w: res.w,
      h: res.h,
      patchRgba: res.patchRgba,
      bg: res.bg,
      textRect,
      contour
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
    const outerDominants = new Array(n).fill(null);
    const dominants = items.map((it, idx) => {
      const innerDom = OT.estimateDominantBackground(
        rgba,
        imgW,
        imgH,
        it.box.x,
        it.box.y,
        it.box.w,
        it.box.h,
        { interiorOnly: it.type !== 'sfx' }
      );
      // Fallback for small synthetic boxes where heavy dark text dominates the interior ellipse
      if (it.type !== 'sfx' && (innerDom.r + innerDom.g + innerDom.b) / 3 < 95) {
        const outerDom = OT.estimateDominantBackground(
          rgba,
          imgW,
          imgH,
          it.box.x,
          it.box.y,
          it.box.w,
          it.box.h
        );
        outerDominants[idx] = outerDom;
        if (outerDom.r >= 220 && outerDom.g >= 220 && outerDom.b >= 220 && outerDom.dominance >= 0.45) {
          return outerDom;
        }
      }
      return innerDom;
    });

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

      const strictUnanchored = item.anchored === false && imgW >= 400 && imgH >= 400;
      let bubble = floodFillClosedBubbleInternal(rgba, imgW, imgH, [item.box], dom, { strictUnanchored });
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
        const contour = computeBubbleContourProfile(
          bubble.safeCleanMask,
          bubble.winW,
          bubble.winH,
          bubble.winX,
          bubble.winY
        );
        layouts[i] = {
          textRect,
          contour,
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
          const contour = computeBubbleContourProfile(
            subMasks[m],
            bubble.winW,
            bubble.winH,
            bubble.winX,
            bubble.winY,
            items[idx].box
          );
          layouts[idx] = {
            textRect,
            contour,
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
      const dom =
        item.type !== 'sfx'
          ? outerDominants[i] ||
            OT.estimateDominantBackground(rgba, imgW, imgH, item.box.x, item.box.y, item.box.w, item.box.h)
          : dominants[i];

      if ((mode === 'auto' && !item.customBgColor) || mode === 'inpaint') {
        const patch = OT.inpaintTextStrokesPatch(rgba, imgW, imgH, item.box, dom);
        if (patch) {
          patches.push(patch);
          layouts[i] = {
            textRect: item.box,
            bg: patch.bg || dom,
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
    // Keep core search tight around the detected text box (2-6px, NOT 28px!) so surrounding
    // character art, sleeves, hair, and jagged shout-bubble spikes are NEVER blurred.
    const corePadX = Math.round(clamp(box.w * 0.04, 2, 6));
    const corePadY = Math.round(clamp(box.h * 0.04, 2, 6));
    const boundaryPad = 6;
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

        // Reject anything outside the text box, any line/art/bubble-spike crossing the box boundary
        // (touchesEdge >= 2), or any oversized non-text artwork blob!
        const isBorderOrArt =
          touchesInner === 0 ||
          touchesEdge >= 2 ||
          (touchesEdge > 0 && compArea > coreArea * 0.18) ||
          compArea > coreArea * 0.8;

        if (!isBorderOrArt) {
          for (let i = 0; i < qt; i++) {
            strokeMask[q[i]] = 1;
          }
        }
      }
    }

    let rawInnerCount = 0;
    let keptInnerCount = 0;
    for (let ly = innerY1; ly <= innerY2; ly++) {
      const rowOff = ly * winW;
      for (let lx = innerX1; lx <= innerX2; lx++) {
        const p = rowOff + lx;
        if (rawMask[p]) {
          rawInnerCount++;
          if (strokeMask[p]) keptInnerCount++;
        }
      }
    }
    // If < 25% of inner non-bg strokes survived edge-rejection (e.g. dense bold header text over solid bg),
    // abort stroke-selective inpainting so image-processor falls back to a clean uniform bg fill.
    if (bg.isUniform && bg.dominance >= 0.60 && rawInnerCount >= 60 && keptInnerCount < rawInnerCount * 0.25) {
      return null;
    }

    // Fill small enclosed interior holes inside stroke rings (catches dark text cores surrounded by white
    // outlines on dark manga clothing/backgrounds, e.g. white-haloed kana like バカだ、バカww!)
    const extVis = new Uint8Array(total);
    let eqh = 0;
    let eqt = 0;
    for (let lx = coreX1; lx <= coreX2; lx++) {
      const pTop = coreY1 * winW + lx;
      const pBot = coreY2 * winW + lx;
      if (!strokeMask[pTop] && !extVis[pTop]) { extVis[pTop] = 1; q[eqt++] = pTop; }
      if (!strokeMask[pBot] && !extVis[pBot]) { extVis[pBot] = 1; q[eqt++] = pBot; }
    }
    for (let ly = coreY1; ly <= coreY2; ly++) {
      const pL = ly * winW + coreX1;
      const pR = ly * winW + coreX2;
      if (!strokeMask[pL] && !extVis[pL]) { extVis[pL] = 1; q[eqt++] = pL; }
      if (!strokeMask[pR] && !extVis[pR]) { extVis[pR] = 1; q[eqt++] = pR; }
    }
    while (eqh < eqt) {
      const p = q[eqh++];
      const py = (p / winW) | 0;
      const px = p - py * winW;
      if (px > coreX1 && !strokeMask[p - 1] && !extVis[p - 1]) { extVis[p - 1] = 1; q[eqt++] = p - 1; }
      if (px < coreX2 && !strokeMask[p + 1] && !extVis[p + 1]) { extVis[p + 1] = 1; q[eqt++] = p + 1; }
      if (py > coreY1 && !strokeMask[p - winW] && !extVis[p - winW]) { extVis[p - winW] = 1; q[eqt++] = p - winW; }
      if (py < coreY2 && !strokeMask[p + winW] && !extVis[p + winW]) { extVis[p + winW] = 1; q[eqt++] = p + winW; }
    }
    for (let ly = coreY1 + 1; ly < coreY2; ly++) {
      const rowOff = ly * winW;
      for (let lx = coreX1 + 1; lx < coreX2; lx++) {
        const p = rowOff + lx;
        if (!strokeMask[p] && !extVis[p]) {
          strokeMask[p] = 1;
        }
      }
    }

    const dilateR = clamp(Math.round(Math.min(box.w, box.h) * 0.02), 1, 3);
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

    // Successive Over-Relaxation (SOR) converges ~4x faster than plain Gauss-Seidel so wide
    // thick outlined strokes fill cleanly all the way to their centers without faint ghosting.
    const iterations = 28;
    const omega = 1.6;
    const oneMinusOmega = 1 - omega;
    for (let iter = 0; iter < iterations; iter++) {
      for (let i = 0; i < mPtr; i++) {
        const p = maskedIndices[i];
        const avgR = (rArr[p - 1] + rArr[p + 1] + rArr[p - winW] + rArr[p + winW]) * 0.25;
        const avgG = (gArr[p - 1] + gArr[p + 1] + gArr[p - winW] + gArr[p + winW]) * 0.25;
        const avgB = (bArr[p - 1] + bArr[p + 1] + bArr[p - winW] + bArr[p + winW]) * 0.25;
        rArr[p] = clamp(oneMinusOmega * rArr[p] + omega * avgR, 0, 255);
        gArr[p] = clamp(oneMinusOmega * gArr[p] + omega * avgG, 0, 255);
        bArr[p] = clamp(oneMinusOmega * bArr[p] + omega * avgB, 0, 255);
      }
    }

    let bgRSum = 0;
    let bgGSum = 0;
    let bgBSum = 0;
    const patchRgba = new Uint8ClampedArray(total * 4);
    for (let i = 0; i < mPtr; i++) {
      const p = maskedIndices[i];
      const oIdx = p * 4;
      const rr = clamp(Math.round(rArr[p]), 0, 255);
      const gg = clamp(Math.round(gArr[p]), 0, 255);
      const bb = clamp(Math.round(bArr[p]), 0, 255);
      bgRSum += rr;
      bgGSum += gg;
      bgBSum += bb;
      patchRgba[oIdx] = rr;
      patchRgba[oIdx + 1] = gg;
      patchRgba[oIdx + 2] = bb;
      patchRgba[oIdx + 3] = 255;
    }

    const cleanBg =
      mPtr > 0
        ? {
            r: Math.round(bgRSum / mPtr),
            g: Math.round(bgGSum / mPtr),
            b: Math.round(bgBSum / mPtr),
            dominance: bg?.dominance ?? 0.5,
            isUniform: false
          }
        : bg;

    return { x: winX, y: winY, w: winW, h: winH, patchRgba, bg: cleanBg, maskedCount };
  };

  /**
   * Pixel guard against solid-hair / uniform empty-background hallucinations:
   * returns false when an unanchored region is nearly uniform and lacks sharp text strokes.
   */
  OT.regionHasVisibleTextStrokes = function regionHasVisibleTextStrokes(rgba, imgW, imgH, box) {
    if (!rgba || !box || imgW < 8 || imgH < 8) return true;
    const x1 = clamp(Math.floor(box.x), 0, imgW - 1);
    const y1 = clamp(Math.floor(box.y), 0, imgH - 1);
    const x2 = clamp(Math.ceil(box.x + box.w) - 1, x1, imgW - 1);
    const y2 = clamp(Math.ceil(box.y + box.h) - 1, y1, imgH - 1);
    const w = x2 - x1 + 1;
    const h = y2 - y1 + 1;
    if (w < 8 || h < 8) return true;

    const padX = Math.min(Math.floor(w * 0.1), Math.max(0, Math.floor((w - 8) / 2)));
    const padY = Math.min(Math.floor(h * 0.1), Math.max(0, Math.floor((h - 8) / 2)));
    const ix1 = x1 + padX;
    const ix2 = x2 - padX;
    const iy1 = y1 + padY;
    const iy2 = y2 - padY;

    const hist = new Int32Array(16);
    let corePixels = 0;
    let sharpEdges = 0;

    for (let y = iy1; y <= iy2; y++) {
      for (let x = ix1; x <= ix2; x++) {
        const i = (y * imgW + x) * 4;
        const r = rgba[i];
        const g = rgba[i + 1];
        const b = rgba[i + 2];
        const lum = (r * 299 + g * 587 + b * 114) / 1000;
        hist[Math.min(15, lum >> 4)]++;
        corePixels++;

        if (x < ix2) {
          const j = (y * imgW + x + 1) * 4;
          const r2 = rgba[j];
          const g2 = rgba[j + 1];
          const b2 = rgba[j + 2];
          const lum2 = (r2 * 299 + g2 * 587 + b2 * 114) / 1000;
          if (
            Math.abs(lum - lum2) >= 45 ||
            Math.abs(r - r2) + Math.abs(g - g2) + Math.abs(b - b2) >= 130
          ) {
            sharpEdges++;
          }
        }
        if (y < iy2) {
          const j = ((y + 1) * imgW + x) * 4;
          const r2 = rgba[j];
          const g2 = rgba[j + 1];
          const b2 = rgba[j + 2];
          const lum2 = (r2 * 299 + g2 * 587 + b2 * 114) / 1000;
          if (
            Math.abs(lum - lum2) >= 45 ||
            Math.abs(r - r2) + Math.abs(g - g2) + Math.abs(b - b2) >= 130
          ) {
            sharpEdges++;
          }
        }
      }
    }

    if (corePixels === 0) return true;
    let maxBucket = 0;
    for (let b = 0; b < 16; b++) {
      if (hist[b] > maxBucket) maxBucket = hist[b];
    }
    const domFrac = maxBucket / corePixels;
    const edgeDensity = sharpEdges / corePixels;
    return !(edgeDensity < 0.032 && domFrac >= 0.82);
  };

  /**
   * Splits conjoined figure-8 double speech bubbles (pinched waist between 2 lobes) into two
   * individual lobe anchors using a 2-pass Chamfer 3-4 distance transform + max-bottleneck BFS.
   */
  function tryFigure8Split(
    outside,
    holeMask,
    winW,
    winH,
    winX,
    winY,
    w,
    h,
    scaleBackX,
    scaleBackY,
    resScale,
    darkHolePixels,
    glyphCount
  ) {
    const winTot = winW * winH;
    const INF = 1e9;
    const dist = new Int32Array(winTot);
    for (let lp = 0; lp < winTot; lp++) {
      dist[lp] = outside[lp] ? 0 : INF;
    }

    for (let ly = 1; ly < winH - 1; ly++) {
      const off = ly * winW;
      for (let lx = 1; lx < winW - 1; lx++) {
        const lp = off + lx;
        if (dist[lp] === 0) continue;
        let d = dist[lp];
        if (dist[lp - 1] + 3 < d) d = dist[lp - 1] + 3;
        if (dist[lp - winW] + 3 < d) d = dist[lp - winW] + 3;
        if (dist[lp - winW - 1] + 4 < d) d = dist[lp - winW - 1] + 4;
        if (dist[lp - winW + 1] + 4 < d) d = dist[lp - winW + 1] + 4;
        dist[lp] = d;
      }
    }

    for (let ly = winH - 2; ly >= 1; ly--) {
      const off = ly * winW;
      for (let lx = winW - 2; lx >= 1; lx--) {
        const lp = off + lx;
        if (dist[lp] === 0) continue;
        let d = dist[lp];
        if (dist[lp + 1] + 3 < d) d = dist[lp + 1] + 3;
        if (dist[lp + winW] + 3 < d) d = dist[lp + winW] + 3;
        if (dist[lp + winW - 1] + 4 < d) d = dist[lp + winW - 1] + 4;
        if (dist[lp + winW + 1] + 4 < d) d = dist[lp + winW + 1] + 4;
        dist[lp] = d;
      }
    }

    let p1 = -1;
    let maxD1 = 0;
    for (let lp = 0; lp < winTot; lp++) {
      if (dist[lp] > maxD1 && dist[lp] < INF) {
        maxD1 = dist[lp];
        p1 = lp;
      }
    }
    const r1 = maxD1 / 3;
    if (p1 < 0 || r1 < 18 * resScale) return null;
    const x1 = p1 % winW;
    const y1 = (p1 / winW) | 0;

    const candPeaks = [];
    for (let ly = 2; ly < winH - 2; ly += 2) {
      const off = ly * winW;
      for (let lx = 2; lx < winW - 2; lx += 2) {
        const lp = off + lx;
        const r2 = dist[lp] / 3;
        if (r2 < 16 * resScale) continue;
        const sep = Math.hypot(lx - x1, ly - y1);
        if (sep < (r1 + r2) * 0.85) continue;

        const steps = Math.max(8, Math.ceil(sep / 2));
        let minLineR = INF;
        for (let s = 1; s < steps; s++) {
          const t = s / steps;
          const sx = Math.round(x1 + (lx - x1) * t);
          const sy = Math.round(y1 + (ly - y1) * t);
          const sr = dist[sy * winW + sx] / 3;
          if (sr < minLineR) minLineR = sr;
        }
        const minPeak = Math.min(r1, r2);
        if (minLineR <= minPeak * 0.62) {
          candPeaks.push({
            lp,
            x: lx,
            y: ly,
            r2,
            score: r2 * (1 - minLineR / minPeak)
          });
        }
      }
    }
    if (candPeaks.length === 0) return null;
    candPeaks.sort((a, b) => b.score - a.score);

    const distinct = [];
    for (const c of candPeaks) {
      if (distinct.every((d) => Math.hypot(c.x - d.x, c.y - d.y) >= 24 * resScale)) {
        distinct.push(c);
        if (distinct.length >= 4) break;
      }
    }

    const reach = new Uint8Array(winTot);
    const bq = new Int32Array(winTot);
    const minSubInk = Math.max(Math.round(24 * resScale * resScale), Math.round(darkHolePixels * 0.06));
    const minDim = Math.round(28 * resScale);

    for (const cand of distinct) {
      const thresh = Math.round(Math.min(r1, cand.r2) * 0.68 * 3);
      reach.fill(0);
      let bqh = 0;
      let bqt = 0;
      let thickConnected = false;
      reach[p1] = 1;
      bq[bqt++] = p1;
      while (bqh < bqt) {
        const cp = bq[bqh++];
        if (cp === cand.lp) {
          thickConnected = true;
          break;
        }
        const n0 = cp - 1;
        const n1 = cp + 1;
        const n2 = cp - winW;
        const n3 = cp + winW;
        if (n0 >= 0 && !reach[n0] && dist[n0] > thresh) { reach[n0] = 1; bq[bqt++] = n0; }
        if (n1 < winTot && !reach[n1] && dist[n1] > thresh) { reach[n1] = 1; bq[bqt++] = n1; }
        if (n2 >= 0 && !reach[n2] && dist[n2] > thresh) { reach[n2] = 1; bq[bqt++] = n2; }
        if (n3 < winTot && !reach[n3] && dist[n3] > thresh) { reach[n3] = 1; bq[bqt++] = n3; }
      }
      if (thickConnected) continue;

      let minY1 = winH, minX1 = winW, maxY1 = 0, maxX1 = 0, ink1 = 0;
      let minY2 = winH, minX2 = winW, maxY2 = 0, maxX2 = 0, ink2 = 0;
      for (let ly = 1; ly < winH - 1; ly++) {
        const off = ly * winW;
        for (let lx = 1; lx < winW - 1; lx++) {
          const lp = off + lx;
          if (outside[lp]) continue;
          const d1 = Math.hypot(lx - x1, ly - y1) / r1;
          const d2 = Math.hypot(lx - cand.x, ly - cand.y) / cand.r2;
          if (d1 <= d2) {
            if (ly < minY1) minY1 = ly;
            if (lx < minX1) minX1 = lx;
            if (ly > maxY1) maxY1 = ly;
            if (lx > maxX1) maxX1 = lx;
            if (holeMask[lp]) ink1++;
          } else {
            if (ly < minY2) minY2 = ly;
            if (lx < minX2) minX2 = lx;
            if (ly > maxY2) maxY2 = ly;
            if (lx > maxX2) maxX2 = lx;
            if (holeMask[lp]) ink2++;
          }
        }
      }

      if (ink1 < minSubInk || ink2 < minSubInk) continue;
      if (maxX1 - minX1 < minDim || maxY1 - minY1 < minDim) continue;
      if (maxX2 - minX2 < minDim || maxY2 - minY2 < minDim) continue;

      const buildPart = (ty1, tx1, ty2, tx2) => {
        const gx1 = winX + tx1;
        const gy1 = winY + ty1;
        const gx2 = winX + tx2;
        const gy2 = winY + ty2;
        return {
          bbox: [
            clamp(Math.round((gy1 / h) * 1000), 0, 1000),
            clamp(Math.round((gx1 / w) * 1000), 0, 1000),
            clamp(Math.round((gy2 / h) * 1000), 0, 1000),
            clamp(Math.round((gx2 / w) * 1000), 0, 1000)
          ],
          px: {
            x: Math.round(gx1 * scaleBackX),
            y: Math.round(gy1 * scaleBackY),
            w: Math.round((gx2 - gx1 + 1) * scaleBackX),
            h: Math.round((gy2 - gy1 + 1) * scaleBackY)
          },
          glyphCount
        };
      };

      return [buildPart(minY1, minX1, maxY1, maxX1), buildPart(minY2, minX2, maxY2, maxX2)];
    }

    return null;
  }

  /**
   * Deterministically detects enclosed bright manga speech bubbles & narration boxes containing
   * dark text strokes (Set-of-Mark pre-detection). Eliminates Vision-LLM bbox hallucinations and
   * missed bubbles so small/lite models produce consistent, locked placement on the very first try!
   *
   * @param {Uint8ClampedArray} rgba
   * @param {number} imgW
   * @param {number} imgH
   * @returns {Array<{ id: number, bbox: [number,number,number,number], px: {x,y,w,h} }>}
   */
  OT.detectPageBubbles = function detectPageBubbles(rgba, imgW, imgH) {
    if (!rgba || imgW < 64 || imgH < 64) return [];

    // Box-average downsample only when > 1500px so <= 1440px pages run on native pixels without
    // min-luma stroke dilation fusing outlined kanji (e.g. nameplates) or thickening face lines.
    let w = imgW;
    let h = imgH;
    let src = rgba;
    const maxDim = Math.max(imgW, imgH);
    if (maxDim > 1500) {
      const scale = 1200 / maxDim;
      w = Math.max(64, Math.round(imgW * scale));
      h = Math.max(64, Math.round(imgH * scale));
      src = new Uint8ClampedArray(w * h * 4);
      const stepX = imgW / w;
      const stepY = imgH / h;
      for (let y = 0; y < h; y++) {
        const sy0 = Math.min(imgH - 1, Math.floor(y * stepY));
        const sy1 = Math.min(imgH - 1, Math.ceil((y + 1) * stepY) - 1);
        const dstRow = y * w;
        for (let x = 0; x < w; x++) {
          const sx0 = Math.min(imgW - 1, Math.floor(x * stepX));
          const sx1 = Math.min(imgW - 1, Math.ceil((x + 1) * stepX) - 1);
          let rSum = 0;
          let gSum = 0;
          let bSum = 0;
          let count = 0;
          for (let sy = sy0; sy <= sy1; sy++) {
            const row = sy * imgW;
            for (let sx = sx0; sx <= sx1; sx++) {
              const idx = (row + sx) * 4;
              rSum += rgba[idx];
              gSum += rgba[idx + 1];
              bSum += rgba[idx + 2];
              count++;
            }
          }
          const dIdx = (dstRow + x) * 4;
          src[dIdx] = Math.round(rSum / count);
          src[dIdx + 1] = Math.round(gSum / count);
          src[dIdx + 2] = Math.round(bSum / count);
          src[dIdx + 3] = 255;
        }
      }
    }

    const total = w * h;
    const bright = new Uint8Array(total);
    for (let p = 0; p < total; p++) {
      const idx = p * 4;
      const r = src[idx];
      const g = src[idx + 1];
      const b = src[idx + 2];
      const maxC = r > g ? (r > b ? r : b) : (g > b ? g : b);
      const minC = r < g ? (r < b ? r : b) : (g < b ? g : b);
      if (minC >= 220 && maxC - minC <= 35) bright[p] = 1;
    }

    const visited = new Uint8Array(total);
    const q = new Int32Array(total);
    const minArea = Math.max(320, Math.round(total * 0.0022));
    const maxArea = Math.round(total * 0.28);
    const minW = Math.max(32, Math.round(w * 0.048));
    const minH = Math.max(22, Math.round(h * 0.022));
    const resScale = Math.max(1, Math.min(w, h) / 720);
    const minDarkHole = Math.round(30 * resScale * resScale);
    const minGlyphPx = Math.max(4, Math.round(4 * resScale * resScale));
    const subMinDim = Math.round(5 * resScale);
    const subMinArea = Math.round(8 * resScale * resScale);
    const candidates = [];

    for (let start = 0; start < total; start++) {
      if (!bright[start] || visited[start]) continue;
      let qh = 0;
      let qt = 0;
      visited[start] = 1;
      q[qt++] = start;

      let minX = w, minY = h, maxX = 0, maxY = 0;
      let frameTop = 0, frameBot = 0, frameLeft = 0, frameRight = 0;
      let pureWhitePixels = 0;

      while (qh < qt) {
        const p = q[qh++];
        const y = (p / w) | 0;
        const x = p - y * w;
        const sIdx = p * 4;
        if (src[sIdx] >= 245 && src[sIdx + 1] >= 245 && src[sIdx + 2] >= 245) pureWhitePixels++;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        if (y === 0) frameTop++;
        if (y === h - 1) frameBot++;
        if (x === 0) frameLeft++;
        if (x === w - 1) frameRight++;

        if (x > 0 && bright[p - 1] && !visited[p - 1]) { visited[p - 1] = 1; q[qt++] = p - 1; }
        if (x + 1 < w && bright[p + 1] && !visited[p + 1]) { visited[p + 1] = 1; q[qt++] = p + 1; }
        if (y > 0 && bright[p - w] && !visited[p - w]) { visited[p - w] = 1; q[qt++] = p - w; }
        if (y + 1 < h && bright[p + w] && !visited[p + w]) { visited[p + w] = 1; q[qt++] = p + w; }
      }

      const area = qt;
      const bw = maxX - minX + 1;
      const bh = maxY - minY + 1;
      if (area < minArea || area > maxArea || bw < minW || bh < minH) continue;

      const frameEdges =
        (frameTop > 3 ? 1 : 0) +
        (frameBot > 3 ? 1 : 0) +
        (frameLeft > 3 ? 1 : 0) +
        (frameRight > 3 ? 1 : 0);
      const frameHits = frameTop + frameBot + frameLeft + frameRight;
      if (frameEdges >= 2 || frameHits > (bw + bh) * 0.45) continue;

      // Reverse BFS inside tight window to isolate enclosed interior text strokes & verify border enclosure
      const winX = Math.max(0, minX - 2);
      const winY = Math.max(0, minY - 2);
      const winX2 = Math.min(w - 1, maxX + 2);
      const winY2 = Math.min(h - 1, maxY + 2);
      const winW = winX2 - winX + 1;
      const winH = winY2 - winY + 1;
      const winTot = winW * winH;

      const compMask = new Uint8Array(winTot);
      for (let i = 0; i < area; i++) {
        const p = q[i];
        const y = (p / w) | 0;
        const x = p - y * w;
        compMask[(y - winY) * winW + (x - winX)] = 1;
      }

      const outside = new Uint8Array(winTot);
      const rq = new Int32Array(winTot);
      let rqh = 0;
      let rqt = 0;
      const pushOut = (lx, ly) => {
        const lp = ly * winW + lx;
        if (!compMask[lp] && !outside[lp]) {
          outside[lp] = 1;
          rq[rqt++] = lp;
        }
      };
      for (let lx = 0; lx < winW; lx++) { pushOut(lx, 0); pushOut(lx, winH - 1); }
      for (let ly = 0; ly < winH; ly++) { pushOut(0, ly); pushOut(winW - 1, ly); }
      while (rqh < rqt) {
        const lp = rq[rqh++];
        const ly = (lp / winW) | 0;
        const lx = lp - ly * winW;
        if (lx > 0 && !compMask[lp - 1] && !outside[lp - 1]) { outside[lp - 1] = 1; rq[rqt++] = lp - 1; }
        if (lx + 1 < winW && !compMask[lp + 1] && !outside[lp + 1]) { outside[lp + 1] = 1; rq[rqt++] = lp + 1; }
        if (ly > 0 && !compMask[lp - winW] && !outside[lp - winW]) { outside[lp - winW] = 1; rq[rqt++] = lp - winW; }
        if (ly + 1 < winH && !compMask[lp + winW] && !outside[lp + winW]) { outside[lp + winW] = 1; rq[rqt++] = lp + winW; }
      }

      let interiorArea = 0;
      let darkHolePixels = 0;
      let grayHolePixels = 0;
      let borderPixels = 0;
      let darkBorderPixels = 0;
      const holeMask = new Uint8Array(winTot);

      for (let ly = 1; ly < winH - 1; ly++) {
        const rowOff = ly * winW;
        for (let lx = 1; lx < winW - 1; lx++) {
          const lp = rowOff + lx;
          if (!outside[lp]) {
            interiorArea++;
            if (!compMask[lp]) {
              const gIdx = ((winY + ly) * w + (winX + lx)) * 4;
              const lum = (src[gIdx] * 299 + src[gIdx + 1] * 587 + src[gIdx + 2] * 114) / 1000;
              if (lum < 150) {
                darkHolePixels++;
                holeMask[lp] = 1;
              } else {
                grayHolePixels++;
              }
            }
          } else if (compMask[lp - 1] || compMask[lp + 1] || compMask[lp - winW] || compMask[lp + winW]) {
            borderPixels++;
            const gIdx = ((winY + ly) * w + (winX + lx)) * 4;
            const lum = (src[gIdx] * 299 + src[gIdx + 1] * 587 + src[gIdx + 2] * 114) / 1000;
            if (lum < 185) darkBorderPixels++;
          }
        }
      }

      if (interiorArea < minArea || darkHolePixels < minDarkHole) continue;
      const inkRatio = darkHolePixels / interiorArea;
      const borderDarkRatio = borderPixels > 0 ? darkBorderPixels / borderPixels : 0;
      const fillRatio = interiorArea / (bw * bh);

      const hVis = new Uint8Array(winTot);
      let glyphCount = 0;
      let substantialGlyphs = 0;
      let maxGlyphArea = 0;
      let maxGH = 0;
      const glyphHeights = [];
      for (let lp = 0; lp < winTot; lp++) {
        if (!holeMask[lp] || hVis[lp]) continue;
        let hqh = 0;
        let hqt = 0;
        let gx1 = winW, gx2 = 0, gy1 = winH, gy2 = 0;
        hVis[lp] = 1;
        rq[hqt++] = lp;
        while (hqh < hqt) {
          const cp = rq[hqh++];
          const ly = (cp / winW) | 0;
          const lx = cp - ly * winW;
          if (lx < gx1) gx1 = lx;
          if (lx > gx2) gx2 = lx;
          if (ly < gy1) gy1 = ly;
          if (ly > gy2) gy2 = ly;
          if (lx > 0 && holeMask[cp - 1] && !hVis[cp - 1]) { hVis[cp - 1] = 1; rq[hqt++] = cp - 1; }
          if (lx + 1 < winW && holeMask[cp + 1] && !hVis[cp + 1]) { hVis[cp + 1] = 1; rq[hqt++] = cp + 1; }
          if (ly > 0 && holeMask[cp - winW] && !hVis[cp - winW]) { hVis[cp - winW] = 1; rq[hqt++] = cp - winW; }
          if (ly + 1 < winH && holeMask[cp + winW] && !hVis[cp + winW]) { hVis[cp + winW] = 1; rq[hqt++] = cp + winW; }
        }
        if (hqt >= minGlyphPx) {
          glyphCount++;
          const gw = gx2 - gx1 + 1;
          const gh = gy2 - gy1 + 1;
          if (Math.max(gw, gh) >= subMinDim && hqt >= subMinArea) substantialGlyphs++;
          if (hqt > maxGlyphArea) maxGlyphArea = hqt;
          if (gh > maxGH) maxGH = gh;
          glyphHeights.push(gh);
        }
      }

      const maxGlyphFrac = maxGlyphArea / interiorArea;
      const pureWhiteRatio = area > 0 ? pureWhitePixels / area : 0;
      glyphHeights.sort((a, b) => a - b);
      const medGH = (glyphHeights[Math.floor(glyphHeights.length / 2)] || 0) / resScale;
      const grayToInk = grayHolePixels / Math.max(1, darkHolePixels);
      const isRectCaption =
        fillRatio >= 0.90 &&
        ((glyphCount >= 8 && borderDarkRatio >= 0.42) ||
          (glyphCount >= 14 && substantialGlyphs >= 10 && borderDarkRatio >= 0.34));
      const hasDenseText =
        (substantialGlyphs >= 16 && medGH >= 3.5) ||
        (substantialGlyphs >= 10 && medGH >= 3.5 && grayToInk <= 0.85 && borderDarkRatio >= 0.65);
      const passesAntiFace =
        isRectCaption ||
        hasDenseText ||
        (grayToInk <= 0.85 && medGH >= 4.5 && substantialGlyphs >= 2);

      // Crisp short speech bubbles (e.g. フッ, エリー, お兄さーん, えっ) have 3-4 glyphs inside a
      // pure-white, cleanly outlined oval — catch them without catching shaded anime faces!
      const isCrispShortBubble =
        glyphCount >= 3 &&
        borderDarkRatio >= 0.68 &&
        fillRatio >= 0.56 &&
        pureWhiteRatio >= 0.92 &&
        inkRatio >= 0.022;
      const isStandardBubble =
        (borderDarkRatio >= 0.48 || (borderDarkRatio >= 0.34 && glyphCount >= 14)) &&
        glyphCount >= 6 &&
        fillRatio >= 0.48 &&
        pureWhiteRatio >= 0.88 &&
        inkRatio >= 0.022;
      const maybeConjoinedDiagonal =
        !isCrispShortBubble &&
        !isStandardBubble &&
        !isRectCaption &&
        borderDarkRatio >= 0.68 &&
        pureWhiteRatio >= 0.93 &&
        fillRatio >= 0.34 &&
        glyphCount >= 12 &&
        inkRatio >= 0.022;

      if (
        passesAntiFace &&
        (isCrispShortBubble || isStandardBubble || isRectCaption || maybeConjoinedDiagonal) &&
        inkRatio <= 0.45 &&
        maxGlyphFrac <= 0.15
      ) {
        const scaleBackX = imgW / w;
        const scaleBackY = imgH / h;

        let splitParts = null;
        if (!isRectCaption) {
          splitParts = tryFigure8Split(
            outside,
            holeMask,
            winW,
            winH,
            winX,
            winY,
            w,
            h,
            scaleBackX,
            scaleBackY,
            resScale,
            darkHolePixels,
            glyphCount
          );
        }
        if (maybeConjoinedDiagonal && !splitParts) continue;

        // Detect stepped multi-box narration frames (e.g. stacked ornate character-intro boxes)
        // that share a connected white interior with a sharp horizontal step & ink gap, and split
        // them into separate anchors so each box gets its own clean, centered translated block!
        if (
          !splitParts &&
          fillRatio >= 0.62 &&
          inkRatio >= 0.045 &&
          bw >= Math.round(70 * resScale) &&
          bh >= Math.round(100 * resScale) &&
          darkHolePixels >= Math.round(160 * resScale * resScale)
        ) {
          const rowLeft = new Int32Array(winH).fill(-1);
          const rowRight = new Int32Array(winH).fill(-1);
          const rowInk = new Int32Array(winH);
          let iMinX = winW, iMaxX = 0, iMinY = winH, iMaxY = 0;

          for (let ly = 1; ly < winH - 1; ly++) {
            const off = ly * winW;
            for (let lx = 1; lx < winW - 1; lx++) {
              const lp = off + lx;
              if (outside[lp]) continue;
              if (lx < iMinX) iMinX = lx;
              if (lx > iMaxX) iMaxX = lx;
              if (ly < iMinY) iMinY = ly;
              if (ly > iMaxY) iMaxY = ly;
              if (rowLeft[ly] === -1) rowLeft[ly] = lx;
              rowRight[ly] = lx;
              if (holeMask[lp]) rowInk[ly]++;
            }
          }

          const ibw = iMaxX - iMinX + 1;
          const ibh = iMaxY - iMinY + 1;
          const yStart = iMinY + Math.round(ibh * 0.22);
          const yEnd = iMinY + Math.round(ibh * 0.78);
          let bestStepY = -1;
          let bestStepScore = 0;

          for (let ly = yStart; ly <= yEnd; ly++) {
            // Require a SHARP 90-degree rectangular corner step (±5px, NOT a gentle curved oval slope!)
            const a = Math.max(iMinY, ly - 5);
            const b = Math.min(iMaxY, ly + 5);
            if (rowLeft[a] === -1 || rowLeft[b] === -1) continue;
            const jump = Math.max(Math.abs(rowLeft[b] - rowLeft[a]), Math.abs(rowRight[b] - rowRight[a]));
            if (jump >= ibw * 0.24) {
              // Require a genuine clean horizontal ink-free band (7px tall with <= 4 total ink pixels)
              // so vertical Japanese text inside diagonal oval bubbles is NEVER sliced mid-sentence!
              let bestGapY = ly;
              let minGapInk = Infinity;
              for (let gy = Math.max(yStart, ly - 16); gy <= Math.min(yEnd, ly + 16); gy++) {
                let bandInk = 0;
                for (let d = -3; d <= 3; d++) {
                  bandInk += rowInk[gy + d] || 0;
                }
                if (bandInk < minGapInk) {
                  minGapInk = bandInk;
                  bestGapY = gy;
                }
              }
              if (minGapInk <= 4) {
                const score = jump - minGapInk * 4;
                if (score > bestStepScore) {
                  bestStepScore = score;
                  bestStepY = bestGapY;
                }
              }
            }
          }

          if (bestStepY !== -1) {
            const buildSub = (subY1, subY2) => {
              let tx1 = iMaxX, tx2 = iMinX, ty1 = subY2, ty2 = subY1, subInk = 0;
              for (let ly = Math.max(iMinY, subY1); ly <= Math.min(iMaxY, subY2); ly++) {
                const off = ly * winW;
                for (let lx = iMinX; lx <= iMaxX; lx++) {
                  if (!outside[off + lx]) {
                    if (lx < tx1) tx1 = lx;
                    if (lx > tx2) tx2 = lx;
                    if (ly < ty1) ty1 = ly;
                    if (ly > ty2) ty2 = ly;
                    if (holeMask[off + lx]) subInk++;
                  }
                }
              }
              if (tx2 - tx1 < 36 || ty2 - ty1 < 44 || subInk < Math.max(80, darkHolePixels * 0.2)) {
                return null;
              }
              const gx1 = winX + tx1;
              const gy1 = winY + ty1;
              const gx2 = winX + tx2;
              const gy2 = winY + ty2;
              return {
                bbox: [
                  clamp(Math.round((gy1 / h) * 1000), 0, 1000),
                  clamp(Math.round((gx1 / w) * 1000), 0, 1000),
                  clamp(Math.round((gy2 / h) * 1000), 0, 1000),
                  clamp(Math.round((gx2 / w) * 1000), 0, 1000)
                ],
                px: {
                  x: Math.round(gx1 * scaleBackX),
                  y: Math.round(gy1 * scaleBackY),
                  w: Math.round((gx2 - gx1 + 1) * scaleBackX),
                  h: Math.round((gy2 - gy1 + 1) * scaleBackY)
                },
                glyphCount
              };
            };

            const topSub = buildSub(iMinY, bestStepY - 2);
            const botSub = buildSub(bestStepY + 4, iMaxY);
            if (topSub && botSub) {
              splitParts = [topSub, botSub];
            }
          }
        }

        const isSfxLike = !isRectCaption && (maxGH / resScale) >= 34 && maxGlyphFrac >= 0.028 && glyphCount <= 14;
        const isHighConf =
          !isSfxLike &&
          (isRectCaption || isCrispShortBubble || (glyphCount >= 8 && borderDarkRatio >= 0.55));
        if (splitParts) {
          for (const part of splitParts) candidates.push({ ...part, highConf: isHighConf });
        } else {
          candidates.push({
            bbox: [
              clamp(Math.round((minY / h) * 1000), 0, 1000),
              clamp(Math.round((minX / w) * 1000), 0, 1000),
              clamp(Math.round((maxY / h) * 1000), 0, 1000),
              clamp(Math.round((maxX / w) * 1000), 0, 1000)
            ],
            px: {
              x: Math.round(minX * scaleBackX),
              y: Math.round(minY * scaleBackY),
              w: Math.round(bw * scaleBackX),
              h: Math.round(bh * scaleBackY)
            },
            glyphCount,
            highConf: isHighConf
          });
        }
      }
    }

    // Sort in natural manga reading order (top-to-bottom bands, right-to-left within band)
    candidates.sort((a, b) => {
      const bandA = Math.floor(a.bbox[0] / 140);
      const bandB = Math.floor(b.bbox[0] / 140);
      if (bandA !== bandB) return bandA - bandB;
      return b.bbox[1] - a.bbox[1];
    });

    return candidates.slice(0, 24).map((c, idx) => ({
      id: idx + 1,
      bbox: c.bbox,
      px: c.px,
      highConf: Boolean(c.highConf)
    }));
  };

  OT.cleanerReady = true;
})();
