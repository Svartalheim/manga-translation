(function () {
  if (globalThis.__OMNITORII__?.processorReady) return;
  const OT = (globalThis.__OMNITORII__ = globalThis.__OMNITORII__ || {});

  let bundledFontsPromise = null;

  /**
   * Loads bundled SIL OFL manga comic WOFF2 fonts via ArrayBuffer -> FontFace so they
   * render identically on every webpage — even on sites with strict font-src CSP!
   */
  OT.ensureBundledFontsLoaded = function ensureBundledFontsLoaded() {
    if (bundledFontsPromise) return bundledFontsPromise;
    if (
      typeof FontFace === 'undefined' ||
      typeof document === 'undefined' ||
      !document.fonts ||
      typeof chrome === 'undefined' ||
      !chrome.runtime?.getURL
    ) {
      bundledFontsPromise = Promise.resolve(false);
      return bundledFontsPromise;
    }

    const defs = [
      { family: 'OmniTorii Manga', file: 'assets/fonts/comic-neue-400.woff2', weight: '400', style: 'normal' },
      { family: 'OmniTorii Manga', file: 'assets/fonts/comic-neue-700.woff2', weight: '600 700', style: 'normal' },
      { family: 'OmniTorii Manga', file: 'assets/fonts/comic-neue-700-italic.woff2', weight: '600 700', style: 'italic' },
      { family: 'OmniTorii Shout', file: 'assets/fonts/bangers-400.woff2', weight: '400 700', style: 'normal' }
    ];

    bundledFontsPromise = Promise.all(
      defs.map(async (def) => {
        const url = chrome.runtime.getURL(def.file);
        try {
          const resp = await fetch(url);
          if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
          const buf = await resp.arrayBuffer();
          const face = new FontFace(def.family, buf, { weight: def.weight, style: def.style });
          const loaded = await face.load();
          document.fonts.add(loaded);
          return true;
        } catch {
          try {
            const face = new FontFace(def.family, `url("${url}") format("woff2")`, {
              weight: def.weight,
              style: def.style
            });
            const loaded = await face.load();
            document.fonts.add(loaded);
            return true;
          } catch {
            return false;
          }
        }
      })
    )
      .then((results) => results.some(Boolean))
      .catch(() => false);

    return bundledFontsPromise;
  };

  // Start preloading immediately in browser contexts so fonts are ready before the first API reply
  if (typeof document !== 'undefined') {
    OT.ensureBundledFontsLoaded();
  }

  /**
   * Computes vertical slices for tall webtoon/manhwa images so vision models read text sharply.
   * Pure function — safe for unit testing.
   */
  /**
   * Finds horizontal "gutters": runs of rows that are a single flat colour across the full width
   * (the blank gaps between webtoon panels). Returns [{ start, end }] in full-image pixels.
   */
  OT.findHorizontalGutters = function findHorizontalGutters(image, fullWidth, fullHeight, options = {}) {
    const minRunPx = Math.max(12, Number(options.minRunPx) || 24);
    const tolerance = Number(options.tolerance) || 14;
    const sampleW = Math.max(16, Math.min(256, fullWidth));
    const sampleH = Math.max(1, Math.min(fullHeight, 8000));
    const scaleY = fullHeight / sampleH;
    try {
      const canvas = document.createElement('canvas');
      canvas.width = sampleW;
      canvas.height = sampleH;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(image, 0, 0, fullWidth, fullHeight, 0, 0, sampleW, sampleH);
      const { data } = ctx.getImageData(0, 0, sampleW, sampleH);
      const gutters = [];
      let runStart = -1;
      const flush = (rowEnd) => {
        if (runStart < 0) return;
        const start = Math.round(runStart * scaleY);
        const end = Math.round(rowEnd * scaleY);
        if (end - start >= minRunPx) gutters.push({ start, end });
        runStart = -1;
      };
      for (let y = 0; y < sampleH; y++) {
        let min = 255;
        let max = 0;
        const rowOff = y * sampleW * 4;
        for (let x = 0; x < sampleW; x++) {
          const i = rowOff + x * 4;
          const lum = (data[i] * 299 + data[i + 1] * 587 + data[i + 2] * 114) / 1000;
          if (lum < min) min = lum;
          if (lum > max) max = lum;
          if (max - min > tolerance) break;
        }
        if (max - min <= tolerance) {
          if (runStart < 0) runStart = y;
        } else {
          flush(y);
        }
      }
      flush(sampleH);
      return gutters;
    } catch {
      return [];
    }
  };

  /**
   * Splits tall strips into slices. When `gutters` (blank panel gaps) are supplied, each cut is
   * placed in the middle of the widest gap near the target height, with no overlap — so no
   * speech bubble is ever cut in half. Without a usable gap, falls back to overlapping slices.
   */
  OT.computeVerticalSlices = function computeVerticalSlices(fullWidth, fullHeight, settings = {}, gutters = []) {
    const sliceTall = settings.sliceTallImages !== false;
    const tallRatio = Number(settings.tallAspectRatio) || 2.2;
    const maxSliceH = Math.max(600, Number(settings.sliceMaxHeight) || 1600);
    const overlap = Math.min(Math.floor(maxSliceH * 0.25), Math.max(40, Number(settings.sliceOverlap) || 180));

    const shouldSlice =
      sliceTall &&
      fullWidth > 0 &&
      fullHeight > maxSliceH &&
      (fullHeight / fullWidth >= tallRatio || fullHeight > maxSliceH * 1.45);

    if (!shouldSlice) {
      return [{ y: 0, sliceHeight: fullHeight }];
    }

    const gaps = Array.isArray(gutters) ? gutters.filter((g) => g && g.end > g.start) : [];
    const minSliceH = Math.round(maxSliceH * 0.45);

    // Best gutter cut in (y + minSliceH, y + maxSliceH]: prefer wide gaps, then ones near the target.
    const findGutterCut = (y) => {
      const lo = y + minSliceH;
      const hi = y + maxSliceH;
      let best = null;
      let bestScore = -Infinity;
      for (const g of gaps) {
        const a = Math.max(g.start, lo);
        const b = Math.min(g.end, hi);
        if (b - a < 8) continue;
        const cut = Math.round((a + b) / 2);
        const score = Math.min(b - a, 120) * 4 + (cut - y) / maxSliceH * 100;
        if (score > bestScore) {
          bestScore = score;
          best = cut;
        }
      }
      return best;
    };

    const slices = [];
    let y = 0;
    while (y < fullHeight) {
      const remaining = fullHeight - y;
      if (remaining <= maxSliceH) {
        slices.push({ y, sliceHeight: remaining });
        break;
      }
      const cut = gaps.length ? findGutterCut(y) : null;
      // Don't leave a sliver after a gutter cut; just take the rest if it would be tiny
      if (cut !== null && fullHeight - cut >= maxSliceH * 0.2) {
        slices.push({ y, sliceHeight: cut - y, cutAtGutter: true });
        y = cut;
        continue;
      }
      // Fallback: fixed-height slices with overlap (dedupe handles bubbles seen twice)
      let sliceHeight = maxSliceH;
      if (remaining - (maxSliceH - overlap) < maxSliceH * 0.35) {
        sliceHeight = Math.ceil(remaining / 2) + Math.floor(overlap / 2);
      }
      slices.push({ y, sliceHeight });
      if (y + sliceHeight >= fullHeight) break;
      y += Math.max(200, sliceHeight - overlap);
    }
    return slices;
  };

  /**
   * Relative luminance for WCAG contrast checks (0..1).
   */
  OT.getLuminance = function getLuminance(r, g, b) {
    const toLin = (c) => {
      const v = c / 255;
      return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * toLin(r) + 0.7152 * toLin(g) + 0.0722 * toLin(b);
  };

  OT.parseHexRgb = function parseHexRgb(hex) {
    if (typeof hex !== 'string') return null;
    const m = hex.trim().match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
    if (!m) return null;
    let h = m[1];
    if (h.length === 3) {
      h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
    }
    return {
      r: parseInt(h.slice(0, 2), 16),
      g: parseInt(h.slice(2, 4), 16),
      b: parseInt(h.slice(4, 6), 16)
    };
  };

  OT.rgbToHex = function rgbToHex(r, g, b) {
    const toHex = (n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
    return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
  };

  /**
   * Loads a dataUrl into an HTMLImageElement cleanly.
   */
  OT.loadImageFromDataUrl = function loadImageFromDataUrl(dataUrl) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('Failed to decode image data'));
      img.src = dataUrl;
    });
  };

  /**
   * Returns an untainted HTMLImageElement (or Canvas) for pixel sampling and slicing.
   * Uses direct canvas draw if same-origin, otherwise fetches via MV3 background worker.
   */
  // Sample the whole data URL (not just its header) so different canvases with the same size
  // don't collide in the persistent translation cache.
  function sampleForFingerprint(str, chunks = 96, chunkLen = 48) {
    if (str.length <= chunks * chunkLen) return str;
    const step = Math.floor((str.length - chunkLen) / (chunks - 1));
    let out = `${str.length}:`;
    for (let i = 0; i < chunks; i++) out += str.substr(i * step, chunkLen);
    return out;
  }

  OT.acquireUntaintedSource = async function acquireUntaintedSource(el) {
    if (el instanceof HTMLCanvasElement) {
      try {
        const dataUrl = el.toDataURL('image/png');
        const img = await OT.loadImageFromDataUrl(dataUrl);
        return {
          image: img,
          fullWidth: el.width,
          fullHeight: el.height,
          sourceKey: `canvas:${el.width}x${el.height}:${OT.hashString(sampleForFingerprint(dataUrl))}`
        };
      } catch {
        throw new Error('This canvas is cross-origin protected. Use Crop & Translate (Alt+Shift+S) instead.');
      }
    }

    if (!(el instanceof HTMLImageElement)) {
      throw new Error('Unsupported target element');
    }

    const src = el.currentSrc || el.src;
    if (!src) throw new Error('Image has no source URL');

    const w = el.naturalWidth || el.width;
    const h = el.naturalHeight || el.height;
    if (w < 16 || h < 16) throw new Error('Image is not loaded or too small');

    // Fast path: test if element is already untainted (same-origin, blob:, data:)
    try {
      const probe = document.createElement('canvas');
      probe.width = Math.min(w, 16);
      probe.height = Math.min(h, 16);
      const ctx = probe.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(el, 0, 0, probe.width, probe.height);
      ctx.getImageData(0, 0, 1, 1); // throws SecurityError if tainted
      return {
        image: el,
        fullWidth: w,
        fullHeight: h,
        sourceKey: src.startsWith('data:') ? `data:${OT.hashString(src.slice(0, 4096))}:${w}x${h}` : `${src}|${w}x${h}`
      };
    } catch {
      // Cross-origin image: fetch cleanly through MV3 Service Worker
      const res = await OT.sendMessage({
        type: OT.MSG.FETCH_IMAGE_DATA_URL,
        url: src
      });
      if (!res?.ok || !res.dataUrl) {
        throw new Error(res?.error || 'Could not fetch cross-origin image');
      }
      const img = await OT.loadImageFromDataUrl(res.dataUrl);
      return {
        image: img,
        fullWidth: img.naturalWidth || w,
        fullHeight: img.naturalHeight || h,
        sourceKey: `${src}|${img.naturalWidth}x${img.naturalHeight}`
      };
    }
  };

  /**
   * Prepares scaled JPEG/PNG slice payloads ready for OmniRoute Vision models.
   */
  OT.prepareSlicesPayload = function prepareSlicesPayload(sourceInfo, settings = {}) {
    const { image, fullWidth, fullHeight, sourceKey } = sourceInfo;
    const maxDim = Math.max(512, Number(settings.maxImageDimension) || 1440);
    const quality = OT.clamp(Number(settings.imageQuality) || 0.88, 0.4, 0.98);
    const maxSliceH = Math.max(600, Number(settings.sliceMaxHeight) || 1600);
    const gutters =
      settings.sliceTallImages !== false && fullHeight > maxSliceH
        ? OT.findHorizontalGutters(image, fullWidth, fullHeight)
        : [];
    const sliceDefs = OT.computeVerticalSlices(fullWidth, fullHeight, settings, gutters);

    const slices = sliceDefs.map((def) => {
      const scale = Math.min(1, maxDim / Math.max(fullWidth, def.sliceHeight));
      const outW = Math.max(1, Math.round(fullWidth * scale));
      const outH = Math.max(1, Math.round(def.sliceHeight * scale));

      const canvas = document.createElement('canvas');
      canvas.width = outW;
      canvas.height = outH;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, outW, outH);
      ctx.drawImage(image, 0, def.y, fullWidth, def.sliceHeight, 0, 0, outW, outH);

      const dataUrl = canvas.toDataURL('image/jpeg', quality);

      // Deterministic Set-of-Mark (SoM) bubble pre-detection for Vision Overlay mode:
      // Skipped when local ONNX neural detection is enabled (handled in MV3 offscreen document).
      let anchors = [];
      let annotatedDataUrl = null;
      if (settings.useOnnxDetector === false && OT.detectPageBubbles && outW >= 120 && outH >= 120) {
        try {
          const imgData = ctx.getImageData(0, 0, outW, outH);
          const detected = OT.detectPageBubbles(imgData.data, outW, outH);
          if (detected.length > 0) {
            anchors = detected.map((d) => ({ id: d.id, bbox: d.bbox, highConf: Boolean(d.highConf) }));
            const badgeSize = Math.max(22, Math.min(34, Math.round(Math.min(outW, outH) * 0.034)));
            ctx.save();
            ctx.font = `700 ${Math.round(badgeSize * 0.72)}px sans-serif`;
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';

            for (const b of detected) {
              const { x, y, w, h } = b.px;
              // Crisp thin outline around the detected bubble
              ctx.strokeStyle = 'rgba(220, 38, 38, 0.72)';
              ctx.lineWidth = Math.max(2, Math.round(badgeSize * 0.09));
              ctx.strokeRect(x, y, w, h);

              // Numbered badge pinned to the inside top-left border corner so it won't spill left onto neighboring bubbles
              const label = String(b.id);
              const bw = Math.max(badgeSize, Math.ceil(ctx.measureText(label).width + badgeSize * 0.55));
              const bh = badgeSize;
              const bx = OT.clamp(x + 2, 2, Math.max(2, outW - bw - 2));
              const by = OT.clamp(y - Math.round(bh * 0.45), 2, Math.max(2, outH - bh - 2));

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
            annotatedDataUrl = canvas.toDataURL('image/jpeg', quality);
          }
        } catch {
          anchors = [];
          annotatedDataUrl = null;
        }
      }

      return {
        dataUrl,
        annotatedDataUrl,
        anchors,
        width: outW,
        height: outH,
        y: def.y,
        sliceHeight: def.sliceHeight
      };
    });

    return {
      slices,
      fullWidth,
      fullHeight,
      imageKey: sourceKey
    };
  };

  function drawPatchToCanvas(ctx, patch, scaleFromSampleX, scaleFromSampleY) {
    const tmp = document.createElement('canvas');
    tmp.width = patch.w;
    tmp.height = patch.h;
    const tctx = tmp.getContext('2d');
    const imgData = tctx.createImageData(patch.w, patch.h);
    imgData.data.set(patch.patchRgba);
    tctx.putImageData(imgData, 0, 0);

    ctx.save();
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(
      tmp,
      patch.x * scaleFromSampleX,
      patch.y * scaleFromSampleY,
      patch.w * scaleFromSampleX,
      patch.h * scaleFromSampleY
    );
    ctx.restore();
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

  /**
   * Tokenizes words so long hyphenated words ("FEMALE-DOMINANT") can break cleanly after a hyphen
   * instead of shrinking an entire narrow manga box down to microscopic 8px text.
   */
  function splitWrapTokens(text) {
    const raw = String(text || '').trim().split(/\s+/).filter(Boolean);
    const out = [];
    for (const w of raw) {
      if (w.length >= 9 && /[A-Za-z0-9]-[A-Za-z0-9]/.test(w)) {
        const parts = w.split(/(?<=-)/).filter(Boolean);
        if (parts.length > 1) {
          out.push(...parts);
          continue;
        }
      }
      out.push(w);
    }
    return out;
  }

  function joinWrapTokens(tokens) {
    let s = '';
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (i === 0) {
        s = tok;
      } else if (tokens[i - 1].endsWith('-') && /^[A-Za-z0-9"'\u201C]/.test(tok)) {
        s += tok;
      } else {
        s += ' ' + tok;
      }
    }
    return s;
  }

  /**
   * Balanced DP line wrapper (Knuth-Plass-lite) so manga speech bubbles wrap into symmetrical,
   * evenly-balanced diamond/oval lines with zero awkward orphan single-word trailing lines.
   */
  function balanceParagraphWords(ctx, words, maxWidth) {
    const n = words.length;
    if (n <= 1) return words.length ? [words[0]] : [''];

    // Precompute single-word widths and space width
    const spaceW = ctx.measureText(' ').width;
    const wordW = words.map((w) => ctx.measureText(w).width);

    // Check if any single word exceeds maxWidth (caller handles character-break fallback)
    for (let i = 0; i < n; i++) {
      if (wordW[i] > maxWidth) return null;
    }

    // Greedy pass first to know the minimum line count K
    let minLines = 1;
    let curW = wordW[0];
    for (let i = 1; i < n; i++) {
      if (curW + spaceW + wordW[i] <= maxWidth) {
        curW += spaceW + wordW[i];
      } else {
        minLines++;
        curW = wordW[i];
      }
    }
    if (minLines <= 1) return [words.join(' ')];

    // DP: dp[i] = min raggedness cost to wrap words[i..n-1]
    // Minimizing sum of squared slack against average target width produces balanced oval/diamond shapes!
    const totalWordsW = wordW.reduce((a, b) => a + b, 0) + spaceW * (n - 1);
    const targetW = Math.min(maxWidth, totalWordsW / minLines);

    const dp = new Float64Array(n + 1).fill(Infinity);
    const nextBreak = new Int32Array(n + 1).fill(n);
    const lineCount = new Int32Array(n + 1).fill(0);
    dp[n] = 0;

    for (let i = n - 1; i >= 0; i--) {
      let w = 0;
      for (let j = i; j < n; j++) {
        w = j === i ? wordW[j] : w + spaceW + wordW[j];
        if (w > maxWidth) break;
        const linesIfHere = 1 + lineCount[j + 1];
        // Slight penalty for extra lines beyond minLines, strong penalty for very uneven lines
        const diff = w - targetW;
        const extraLinePen = linesIfHere > minLines ? (linesIfHere - minLines) * (maxWidth * maxWidth * 0.45) : 0;
        const cost = diff * diff + extraLinePen + dp[j + 1];
        if (cost < dp[i]) {
          dp[i] = cost;
          nextBreak[i] = j + 1;
          lineCount[i] = linesIfHere;
        }
      }
    }

    const lines = [];
    let idx = 0;
    while (idx < n) {
      const end = nextBreak[idx];
      lines.push(words.slice(idx, end).join(' '));
      idx = end;
    }
    return lines;
  }

  /**
   * Smart word & CJK line wrapper returning both balanced lines and whether any Latin word had to be
   * forcefully split mid-word (so the font fitter shrinks font size instead of producing B/O/O/O/M!).
   */
  function wrapTextLinesWithMeta(ctx, text, maxWidth) {
    const paragraphs = String(text || '').split(/\r?\n/);
    const lines = [];
    let brokeWord = false;

    for (const para of paragraphs) {
      const trimmed = para.trim();
      if (!trimmed) {
        lines.push('');
        continue;
      }

      const words = trimmed.split(/\s+/);
      // Try symmetrical balanced manga wrap when every word fits individually
      if (words.length <= 45) {
        const balanced = balanceParagraphWords(ctx, words, maxWidth);
        if (balanced) {
          lines.push(...balanced);
          continue;
        }
      }

      // Fallback greedy + char wrap for very long words / CJK text
      let current = '';
      for (const word of words) {
        const testLine = current ? `${current} ${word}` : word;
        if (ctx.measureText(testLine).width <= maxWidth) {
          current = testLine;
        } else {
          if (current) {
            lines.push(current);
            current = '';
          }
          if (ctx.measureText(word).width > maxWidth) {
            if (/[A-Za-z0-9]/.test(word) && word.length > 1) {
              brokeWord = true;
            }
            let chunk = '';
            for (const ch of word) {
              if (chunk && ctx.measureText(chunk + ch).width > maxWidth) {
                lines.push(chunk);
                chunk = ch;
              } else {
                chunk += ch;
              }
            }
            current = chunk;
          } else {
            current = word;
          }
        }
      }
      if (current) lines.push(current);
    }

    return { lines: lines.length > 0 ? lines : [''], brokeWord };
  }

  OT.wrapTextLines = function wrapTextLines(ctx, text, maxWidth) {
    return wrapTextLinesWithMeta(ctx, text, maxWidth).lines;
  };

  /**
   * Binary-search font fitter so translated text fits cleanly inside any bounding box
   * WITHOUT chopping English words mid-word and with balanced diamond-shaped lines.
   */
  function fitTextToBox(ctx, text, boxW, boxH, fontFamily, fontStyleWeight, minPx, maxPx, fixedSize) {
    const lineHeightRatio = 1.17;

    if (fixedSize && fixedSize > 0) {
      ctx.font = `${fontStyleWeight} ${fixedSize}px ${fontFamily}`;
      const { lines } = wrapTextLinesWithMeta(ctx, text, Math.max(20, boxW));
      return { fontSize: fixedSize, lines, lineHeight: fixedSize * lineHeightRatio };
    }

    let low = minPx;
    let high = maxPx;
    let bestClean = null;
    let bestFallback = { fontSize: minPx, lines: [text], lineHeight: minPx * lineHeightRatio };

    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      ctx.font = `${fontStyleWeight} ${mid}px ${fontFamily}`;
      const { lines, brokeWord } = wrapTextLinesWithMeta(ctx, text, Math.max(16, boxW));
      const lineHeight = mid * lineHeightRatio;
      const totalH = lines.length * lineHeight;
      const widest = lines.reduce((m, l) => Math.max(m, ctx.measureText(l).width), 0);
      const fitsGeom = totalH <= boxH && widest <= boxW + 2;

      if (fitsGeom && !brokeWord) {
        bestClean = { fontSize: mid, lines, lineHeight };
        low = mid + 1;
      } else {
        if (fitsGeom) {
          bestFallback = { fontSize: mid, lines, lineHeight };
        }
        high = mid - 1;
      }
    }

    if (bestClean) return bestClean;

    for (let px = minPx - 1; px >= 8; px--) {
      ctx.font = `${fontStyleWeight} ${px}px ${fontFamily}`;
      const { lines, brokeWord } = wrapTextLinesWithMeta(ctx, text, Math.max(16, boxW));
      const lineHeight = px * lineHeightRatio;
      if (!brokeWord && lines.length * lineHeight <= boxH * 1.1) {
        return { fontSize: px, lines, lineHeight };
      }
    }

    ctx.font = `${fontStyleWeight} ${bestFallback.fontSize}px ${fontFamily}`;
    const finalWrap = wrapTextLinesWithMeta(ctx, text, Math.max(16, boxW));
    return {
      fontSize: bestFallback.fontSize,
      lines: finalWrap.lines,
      lineHeight: bestFallback.fontSize * lineHeightRatio
    };
  }

  /**
   * Queries the safe horizontal span inside a scaled bubble contour over vertical band [yTop, yBot].
   * Conservatively intersects ALL rows overlapping [yTop, yBot] PLUS their immediate bracketing rows
   * so sharp 90-degree corners/steps on ornate narration boxes can NEVER clip text edges!
   */
  function queryContourBand(scaledContour, yTop, yBot, sidePad) {
    const rows = scaledContour.rows;
    if (!rows || rows.length === 0) return null;

    const avgStep =
      rows.length > 1 ? Math.max(1, (rows[rows.length - 1].y - rows[0].y) / (rows.length - 1)) : 4;
    const expandY = avgStep * 0.6;

    let safeLeft = -Infinity;
    let safeRight = Infinity;
    let hits = 0;

    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      if (r.y >= yTop - expandY && r.y <= yBot + expandY) {
        if (r.left > safeLeft) safeLeft = r.left;
        if (r.right < safeRight) safeRight = r.right;
        hits++;
      }
    }

    // If the line band falls strictly between two sampled contour rows, take conservative intersection
    if (hits === 0) {
      const midY = (yTop + yBot) * 0.5;
      let prev = rows[0];
      let next = rows[rows.length - 1];
      for (let i = 0; i < rows.length; i++) {
        if (rows[i].y <= midY) prev = rows[i];
        if (rows[i].y >= midY) {
          next = rows[i];
          break;
        }
      }
      safeLeft = Math.max(prev.left, next.left);
      safeRight = Math.min(prev.right, next.right);
    }

    const left = safeLeft + sidePad;
    const right = safeRight - sidePad;
    const width = right - left;
    if (width < 12) return null;
    return { left, right, width, cx: (left + right) * 0.5 };
  }

  /**
   * Contour-aware DP word wrapper: packs `words` into exactly `rowCaps.length` lines where
   * line `k` has maximum visual width `rowCaps[k]` (narrow at oval tips, wide in the belly).
   * Minimizes squared slack ratio so text naturally forms a balanced manga oval/diamond shape!
   */
  function wrapWordsToRowWidths(ctx, words, rowCaps) {
    const n = words.length;
    const L = rowCaps.length;
    if (n === 0 || L === 0 || L > n) return null;

    const spaceW = ctx.measureText(' ').width;
    const wordW = words.map((w) => ctx.measureText(w).width);
    const maxCap = Math.max(...rowCaps);
    for (let i = 0; i < n; i++) {
      if (wordW[i] > maxCap) return null;
    }

    // dp[k][i] = min cost to place words[i..n-1] onto rows k..L-1
    const INF = 1e18;
    const dp = Array.from({ length: L + 1 }, () => new Float64Array(n + 1).fill(INF));
    const nextIdx = Array.from({ length: L }, () => new Int32Array(n + 1).fill(-1));
    dp[L][n] = 0;

    for (let k = L - 1; k >= 0; k--) {
      const cap = rowCaps[k];
      const maxRemainingWords = n - (L - 1 - k);
      for (let i = k; i <= maxRemainingWords; i++) {
        let w = 0;
        for (let j = i; j < maxRemainingWords; j++) {
          const glueW = j === i ? 0 : words[j - 1].endsWith('-') && /^[A-Za-z0-9"'\u201C]/.test(words[j]) ? 0 : spaceW;
          w = j === i ? wordW[j] : w + glueW + wordW[j];
          if (w > cap) break;
          const tailCost = dp[k + 1][j + 1];
          if (tailCost >= INF * 0.5) continue;
          // Target ~84% of each row's contour width (slightly less at top/bottom tips for natural diamond shape)
          const isEdgeRow = L >= 3 && (k === 0 || k === L - 1);
          const idealFill = isEdgeRow ? 0.78 : 0.88;
          const ratio = w / Math.max(1, cap);
          const diff = ratio - idealFill;
          // Mild penalty against tiny orphan words on interior lines
          const orphanPen = j === i && L >= 3 && ratio < 0.35 ? 0.25 : 0;
          const cost = diff * diff + orphanPen + tailCost;
          if (cost < dp[k][i]) {
            dp[k][i] = cost;
            nextIdx[k][i] = j + 1;
          }
        }
      }
    }

    if (dp[0][0] >= INF * 0.5) return null;

    const lines = [];
    let idx = 0;
    for (let k = 0; k < L; k++) {
      const end = nextIdx[k][idx];
      if (end <= idx) return null;
      lines.push(joinWrapTokens(words.slice(idx, end)));
      idx = end;
    }
    return { lines, cost: dp[0][0] / L };
  }

  /**
   * Fits translated manga text into a bubble's true contour (hugging oval/teardrop curves
   * instead of shrinking into an inscribed rectangle). Returns null if text cannot fit cleanly.
   */
  OT.fitTextToBubbleContour = function fitTextToBubbleContour(
    ctx,
    text,
    scaledContour,
    fontFamily,
    fontStyleWeight,
    minPx,
    maxPx,
    fixedSize,
    padPx = 4,
    condenseX = 0.92
  ) {
    if (!scaledContour?.rows || scaledContour.rows.length < 4) return null;
    const trimmed = String(text || '').replace(/\s+/g, ' ').trim();
    if (!trimmed) return null;
    const words = splitWrapTokens(trimmed);
    // Contour DP works best on word-segmented languages; fall back to box fitter for unspaced CJK blocks
    if (words.length === 1 && trimmed.length > 14 && !/[A-Za-z0-9]/.test(trimmed)) {
      return null;
    }

    const lineHeightRatio = 1.15;
    const availTop = scaledContour.minY + padPx;
    const availBot = scaledContour.maxY - padPx;
    const availH = availBot - availTop;
    if (availH < minPx * 1.1) return null;

    const trySize = (fontSize) => {
      ctx.font = `${fontStyleWeight} ${fontSize}px ${fontFamily}`;
      const lineHeight = fontSize * lineHeightRatio;
      const maxLines = Math.min(words.length, Math.floor(availH / lineHeight));
      if (maxLines < 1) return null;

      let best = null;
      for (let L = 1; L <= maxLines; L++) {
        const blockH = L * lineHeight;
        // Center vertically around the bubble's visual centroid, clamped cleanly within [availTop, availBot]
        let startTop = scaledContour.centroidY - blockH * 0.5;
        startTop = Math.max(availTop, Math.min(availBot - blockH, startTop));

        const rowCaps = [];
        const lineY = [];
        const bands = [];
        let valid = true;

        for (let k = 0; k < L; k++) {
          const bandTop = startTop + k * lineHeight + lineHeight * 0.08;
          const bandBot = startTop + (k + 1) * lineHeight - lineHeight * 0.08;
          const band = queryContourBand(scaledContour, bandTop, bandBot, padPx);
          if (!band) {
            valid = false;
            break;
          }
          rowCaps.push(band.width / Math.max(0.5, condenseX));
          lineY.push(startTop + (k + 0.5) * lineHeight);
          bands.push(band);
        }
        if (!valid) continue;

        const wrapped = wrapWordsToRowWidths(ctx, words, rowCaps);
        if (!wrapped) continue;

        // Strictly clamp every line's center inside [band.left + halfW, band.right - halfW]
        // so text NEVER crosses a bubble border (even in L-shaped or stepped narration frames!)
        const lineCx = wrapped.lines.map((line, k) => {
          const band = bands[k];
          const halfW = (ctx.measureText(line).width * condenseX) * 0.5;
          const minCx = band.left + halfW;
          const maxCx = band.right - halfW;
          if (minCx >= maxCx) return band.cx;
          const desired = band.cx * 0.7 + scaledContour.centroidX * 0.3;
          return Math.max(minCx, Math.min(maxCx, desired));
        });

        // Slight preference for balanced vertical fill (avoiding ultra-tall cramped stacks when fewer lines fit)
        const fillRatio = blockH / Math.max(1, availH);
        const verticalCost = Math.pow(fillRatio - 0.62, 2) * 0.35;
        const totalScore = wrapped.cost + verticalCost;

        if (!best || totalScore < best.score) {
          best = {
            fontSize,
            lineHeight,
            lines: wrapped.lines,
            lineY,
            lineCx,
            score: totalScore
          };
        }
      }
      return best;
    };

    if (fixedSize && fixedSize > 0) {
      return trySize(fixedSize);
    }

    let low = minPx;
    let high = maxPx;
    let bestClean = null;

    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      const attempt = trySize(mid);
      if (attempt) {
        bestClean = attempt;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }

    if (bestClean) return bestClean;

    for (let px = minPx - 1; px >= 8; px--) {
      const attempt = trySize(px);
      if (attempt) return attempt;
    }

    return null;
  };

  /**
   * Stitches one or more AI-redrawn slices back onto the full original image dimensions,
   * using smooth vertical alpha-feathered crossfading across overlapping tall webtoon slices.
   * Returns an HTMLImageElement ready for instant overlay rendering, editing, and PNG/ZIP export.
   */
  OT.stitchRedrawnSlices = async function stitchRedrawnSlices(sourceInfo, redrawnSlices) {
    const validSlices = (redrawnSlices || []).filter((s) => s && s.dataUrl && !s.unchanged);
    if (validSlices.length === 0) return null;

    // Fast path for single full-page redraw
    if (redrawnSlices.length === 1 && validSlices.length === 1) {
      return await OT.loadImageFromDataUrl(validSlices[0].dataUrl);
    }

    const canvas = document.createElement('canvas');
    canvas.width = sourceInfo.fullWidth;
    canvas.height = sourceInfo.fullHeight;
    const ctx = canvas.getContext('2d');
    // Start with crisp original artwork so any textless/unchanged slices remain untouched
    ctx.drawImage(sourceInfo.image, 0, 0, sourceInfo.fullWidth, sourceInfo.fullHeight);

    const sorted = [...redrawnSlices].sort((a, b) => a.y - b.y);
    let prevBottom = 0;

    for (let i = 0; i < sorted.length; i++) {
      const slice = sorted[i];
      if (!slice.dataUrl || slice.unchanged) {
        prevBottom = Math.max(prevBottom, slice.y + slice.sliceHeight);
        continue;
      }

      const sliceImg = await OT.loadImageFromDataUrl(slice.dataUrl);
      const overlap = i > 0 ? Math.max(0, prevBottom - slice.y) : 0;

      if (overlap > 8) {
        // Draw into temp canvas and apply smooth vertical alpha feather over the overlap zone
        const tmp = document.createElement('canvas');
        tmp.width = sourceInfo.fullWidth;
        tmp.height = slice.sliceHeight;
        const tctx = tmp.getContext('2d');
        tctx.drawImage(sliceImg, 0, 0, tmp.width, tmp.height);

        const featherH = Math.min(overlap, Math.floor(slice.sliceHeight * 0.25));
        const grad = tctx.createLinearGradient(0, 0, 0, featherH);
        grad.addColorStop(0, 'rgba(0,0,0,0)');
        grad.addColorStop(1, 'rgba(0,0,0,1)');
        tctx.globalCompositeOperation = 'destination-in';
        tctx.fillStyle = grad;
        tctx.fillRect(0, 0, tmp.width, featherH);
        tctx.fillStyle = '#000';
        tctx.fillRect(0, featherH, tmp.width, tmp.height - featherH);

        ctx.drawImage(tmp, 0, slice.y);
      } else {
        ctx.drawImage(sliceImg, 0, slice.y, sourceInfo.fullWidth, slice.sliceHeight);
      }

      prevBottom = Math.max(prevBottom, slice.y + slice.sliceHeight);
    }

    return await OT.loadImageFromDataUrl(canvas.toDataURL('image/png'));
  };

  /**
   * Renders cleaned backgrounds and typeset translated text for all regions onto a canvas,
   * or composites an AI-redrawn image (+ any optional manual touch-up regions from the Editor).
   * @param {Object} params
   * @param {HTMLImageElement} params.sourceImg - Untainted source image for pixel sampling
   * @param {HTMLImageElement|null} [params.redrawnImg=null] - AI-redrawn translated image
   * @param {Array} params.regions - Normalized 0..1000 regions (or manual touch-up regions when redrawnImg is set)
   * @param {Object} params.settings - User settings
   * @param {HTMLCanvasElement} params.canvas - Target canvas to draw onto
   * @param {boolean} [params.includeBaseImage=false] - True for PNG/ZIP export & editor preview; false for webpage overlay
   * @param {number} [params.selectedRegionId=null] - Highlights a region in the editor
   */
  OT.renderTranslatedCanvas = function renderTranslatedCanvas({
    sourceImg,
    redrawnImg = null,
    regions,
    settings = {},
    canvas,
    includeBaseImage = false,
    selectedRegionId = null
  }) {
    const outW = canvas.width;
    const outH = canvas.height;
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, outW, outH);

    if (redrawnImg) {
      ctx.drawImage(redrawnImg, 0, 0, outW, outH);
    } else if (includeBaseImage && sourceImg) {
      ctx.drawImage(sourceImg, 0, 0, outW, outH);
    }

    if (!Array.isArray(regions) || regions.length === 0) return;

    // Sample pixels from the active base image at high enough resolution for crisp bubble contours
    const sampleBase = redrawnImg || sourceImg;
    let sampleData = null;
    let sampleW = 0;
    let sampleH = 0;
    if (sampleBase) {
      const sampleScale = Math.min(1, 1100 / Math.max(sampleBase.naturalWidth || outW, sampleBase.naturalHeight || outH));
      sampleW = Math.max(16, Math.round((sampleBase.naturalWidth || outW) * sampleScale));
      sampleH = Math.max(16, Math.round((sampleBase.naturalHeight || outH) * sampleScale));
      const sc = document.createElement('canvas');
      sc.width = sampleW;
      sc.height = sampleH;
      const sctx = sc.getContext('2d', { willReadFrequently: true });
      sctx.drawImage(sampleBase, 0, 0, sampleW, sampleH);
      try {
        sampleData = sctx.getImageData(0, 0, sampleW, sampleH).data;
      } catch {
        sampleData = null;
      }
    }

    const scaleX = sampleW / outW;
    const scaleY = sampleH / outH;
    const invScaleX = sampleW > 0 ? outW / sampleW : 1;
    const invScaleY = sampleH > 0 ? outH / sampleH : 1;

    const baseFontFamily = settings.customFontName?.trim()
      ? `"${settings.customFontName.trim()}", ${settings.fontFamily || '"OmniTorii Manga", sans-serif'}`
      : settings.fontFamily || '"Wild Words", "CC Wild Words", "Anime Ace 2.0 BB", "Anime Ace", "OmniTorii Manga", "Comic Neue", "Trebuchet MS", sans-serif';

    const resScale = Math.max(0.65, Math.min(2.4, outW / 750));
    const fontScale = Number(settings.fontScale) || 1.0;
    const globalMinPx = Math.max(8, Math.round((Number(settings.minFontSize) || 10) * resScale * fontScale));
    // Page-harmonious manga cap: normal dialogue stays sleek & balanced (~16-19px at 750px width)
    // instead of blowing up into giant billboard letters inside roomy bubbles!
    const configuredMax = Math.round((Number(settings.maxFontSize) || 24) * resScale * fontScale);
    const dialogueMaxPx = Math.max(globalMinPx + 4, Math.min(configuredMax, Math.round(outW * 0.0235 * fontScale)));
    const shoutMaxPx = Math.max(dialogueMaxPx + 4, Math.min(Math.round(configuredMax * 1.35), Math.round(outW * 0.034 * fontScale)));
    const padPx = Math.max(3, Math.round((Number(settings.textPadding) ?? 8) * resScale));

    const validRegions = regions.filter((r) => r?.bbox && r.translation);
    if (validRegions.length === 0) return;

    const regionGeom = validRegions.map((region) => {
      const [ymin, xmin, ymax, xmax] = region.bbox;
      const x = (xmin / 1000) * outW;
      const y = (ymin / 1000) * outH;
      const w = Math.max(12, ((xmax - xmin) / 1000) * outW);
      const h = Math.max(12, ((ymax - ymin) / 1000) * outH);
      return {
        region,
        x,
        y,
        w,
        h,
        sBox: { x: x * scaleX, y: y * scaleY, w: w * scaleX, h: h * scaleY }
      };
    });

    // =========================================================================
    // PASS 1: CLEAN ALL BACKGROUNDS FIRST (Single bubbles, conjoined double
    // bubbles, overlapping narration boxes, and open-art stroke inpainting)
    // so adjacent boxes NEVER erase each other's rendered text!
    // =========================================================================
    let plan = null;
    if (sampleData && OT.planPageCleaning) {
      plan = OT.planPageCleaning(
        sampleData,
        sampleW,
        sampleH,
        regionGeom.map((g) => ({
          box: g.sBox,
          type: g.region.type,
          anchored: g.region.anchorId != null,
          customBgColor: g.region.customBgColor,
          maskStyle: g.region.maskStyle
        })),
        settings.cleanMode || 'auto'
      );

      for (const patch of plan.patches) {
        drawPatchToCanvas(ctx, patch, invScaleX, invScaleY);
      }
    }

    // Also render any non-pixel manual fills (solid / oval / pill / customBgColor / no-sample fallback) in Pass 1
    const expand = Math.max(2, Math.round(3 * resScale));
    for (let i = 0; i < regionGeom.length; i++) {
      const { region, x, y, w, h } = regionGeom[i];
      const lay = plan?.layouts?.[i];
      if (lay?.usedClosedBubble || lay?.usedStrokeInpaint) continue;

      const requestedMode = region.maskStyle || settings.cleanMode || 'auto';
      const fillRgb = region.customBgColor
        ? OT.parseHexRgb(region.customBgColor) || lay?.bg || { r: 255, g: 255, b: 255 }
        : lay?.bg || { r: 255, g: 255, b: 255 };

      ctx.save();
      if (requestedMode === 'solid' || requestedMode === 'auto') {
        const radius =
          region.type === 'speech' || region.type === 'thought'
            ? Math.min(w, h) * 0.24
            : Math.min(8 * resScale, Math.min(w, h) * 0.14);
        ctx.fillStyle = `rgb(${fillRgb.r}, ${fillRgb.g}, ${fillRgb.b})`;
        drawRoundedRectPath(ctx, x - expand, y - expand, w + expand * 2, h + expand * 2, radius);
        ctx.fill();
      } else if (requestedMode === 'oval') {
        ctx.fillStyle = `rgb(${fillRgb.r}, ${fillRgb.g}, ${fillRgb.b})`;
        ctx.beginPath();
        ctx.ellipse(x + w / 2, y + h / 2, w / 2 + expand, h / 2 + expand, 0, 0, Math.PI * 2);
        ctx.fill();
      } else if (requestedMode === 'pill') {
        const bgLum = OT.getLuminance(fillRgb.r, fillRgb.g, fillRgb.b);
        ctx.fillStyle = bgLum > 0.5 ? 'rgba(255, 255, 255, 0.94)' : 'rgba(15, 23, 42, 0.92)';
        drawRoundedRectPath(ctx, x - expand, y - expand, w + expand * 2, h + expand * 2, 10 * resScale);
        ctx.fill();
      }
      ctx.restore();
    }

    // =========================================================================
    // PASS 2: TYPESET ALL TRANSLATED TEXT WITH BALANCED MANGA LETTERING
    // =========================================================================
    for (let i = 0; i < regionGeom.length; i++) {
      const { region, x, y, w, h } = regionGeom[i];
      const lay = plan?.layouts?.[i];
      const usedClosedBubble = Boolean(lay?.usedClosedBubble);
      const usedStrokeInpaint = Boolean(lay?.usedStrokeInpaint);

      let tx = usedClosedBubble && lay?.textRect ? lay.textRect.x * invScaleX : x;
      let ty = usedClosedBubble && lay?.textRect ? lay.textRect.y * invScaleY : y;
      let tw = usedClosedBubble && lay?.textRect ? lay.textRect.w * invScaleX : w;
      let th = usedClosedBubble && lay?.textRect ? lay.textRect.h * invScaleY : h;

      // Only widen narrow vertical floating SFX over open artwork — NEVER expand speech/narration
      // boxes outside their borders!
      if (!usedClosedBubble && region.type === 'sfx' && tw < th * 0.65 && /[A-Za-z0-9]/.test(region.translation)) {
        const desiredW = OT.clamp(Math.max(tw * 2.2, th * 0.8), tw, outW * 0.32);
        const cx = tx + tw / 2;
        tx = OT.clamp(cx - desiredW / 2, 6, Math.max(6, outW - desiredW - 6));
        tw = desiredW;
      }

      const fillRgb = region.customBgColor
        ? OT.parseHexRgb(region.customBgColor) || lay?.bg || { r: 255, g: 255, b: 255 }
        : lay?.bg || { r: 255, g: 255, b: 255 };

      const bgLum = OT.getLuminance(fillRgb.r, fillRgb.g, fillRgb.b);
      let textColor = region.customTextColor || region.textColor || '';
      const textRgb = OT.parseHexRgb(textColor);
      if (!region.customTextColor) {
        if (!textRgb) {
          textColor = bgLum > 0.45 ? '#111111' : '#f8fafc';
        } else {
          const textLum = OT.getLuminance(textRgb.r, textRgb.g, textRgb.b);
          const contrast = (Math.max(bgLum, textLum) + 0.05) / (Math.min(bgLum, textLum) + 0.05);
          if (contrast < 4.2) {
            textColor = bgLum > 0.45 ? '#111111' : '#f8fafc';
          }
        }
      }

      const finalTextRgb = OT.parseHexRgb(textColor) || { r: 17, g: 17, b: 17 };
      const finalTextLum = OT.getLuminance(finalTextRgb.r, finalTextRgb.g, finalTextRgb.b);
      const strokeColor = finalTextLum > 0.5 ? '#0b0f19' : '#ffffff';

      const requestedMode = region.maskStyle || settings.cleanMode || 'auto';
      const strokePref = settings.strokeText || 'auto';
      const needsStroke =
        strokePref === 'always' ||
        (strokePref === 'auto' &&
          !usedClosedBubble &&
          (usedStrokeInpaint ||
            region.bgColor === 'complex' ||
            requestedMode === 'none' ||
            region.type === 'sfx' ||
            region.type === 'sign'));

      // Manga ALL-CAPS & shout/exclamation styling
      const uppercaseOn = settings.uppercaseSpeech !== false;
      let displayText = region.translation;
      if (uppercaseOn && region.type !== 'ui') {
        displayText = displayText.toUpperCase();
      }

      const isShout =
        Boolean(region.bold) ||
        region.type === 'sfx' ||
        (region.type === 'speech' && displayText.length <= 28 && /!/.test(displayText));
      const isItalic = isShout && region.type === 'speech';
      const fontFamily = region.fontFamily || baseFontFamily;
      const fontWeight = isShout || (settings.boldSpeech && region.type === 'speech') ? '700' : '600';
      const fontStyleWeight = `${isItalic ? 'italic ' : ''}${fontWeight}`;
      const fixedSize = region.customFontSize ? Math.round(region.customFontSize * resScale) : null;

      // Subtle horizontal condensation (0.92x) gives authentic Wild Words / Anime Ace comic proportion
      const condenseX = region.type === 'ui' ? 1.0 : 0.92;
      const effectivePad = usedClosedBubble ? Math.max(4, Math.round(padPx * 0.78)) : padPx;
      const innerW = Math.max(16, (tw - effectivePad * 2) / condenseX);
      const innerH = Math.max(14, th - effectivePad * 2);
      const targetMaxPx = isShout ? shoutMaxPx : dialogueMaxPx;
      const isDialogueOrBox =
        region.type === 'speech' || region.type === 'narration' || region.type === 'thought';
      const align =
        usedClosedBubble && isDialogueOrBox && !region.customAlignment
          ? 'center'
          : region.alignment || 'center';

      // Use true oval/bubble-contour-aware typesetting for closed speech/narration/thought bubbles
      // so text hugs curved outlines & stepped narration frames instead of collapsing into a left-aligned box!
      let contourFit = null;
      const allowContour = usedClosedBubble && lay?.contour && !region.rotation && align === 'center';
      if (allowContour) {
        const scaledContour = {
          minY: lay.contour.minY * invScaleY,
          maxY: lay.contour.maxY * invScaleY,
          maxWidth: lay.contour.maxWidth * invScaleX,
          centroidX: lay.contour.centroidX * invScaleX,
          centroidY: lay.contour.centroidY * invScaleY,
          rows: lay.contour.rows.map((r) => ({
            y: r.y * invScaleY,
            left: r.left * invScaleX,
            right: r.right * invScaleX,
            width: r.width * invScaleX,
            cx: r.cx * invScaleX
          }))
        };
        contourFit = OT.fitTextToBubbleContour(
          ctx,
          displayText,
          scaledContour,
          fontFamily,
          fontStyleWeight,
          globalMinPx,
          targetMaxPx,
          fixedSize,
          effectivePad,
          condenseX
        );
      }

      if (contourFit) {
        ctx.save();
        ctx.font = `${fontStyleWeight} ${contourFit.fontSize}px ${fontFamily}`;
        ctx.textBaseline = 'middle';
        ctx.textAlign = 'center';
        ctx.lineJoin = 'round';
        ctx.miterLimit = 2;

        for (let li = 0; li < contourFit.lines.length; li++) {
          const line = contourFit.lines[li];
          ctx.save();
          ctx.translate(contourFit.lineCx[li], contourFit.lineY[li]);
          if (condenseX !== 1.0) {
            ctx.scale(condenseX, 1);
          }
          if (needsStroke) {
            ctx.strokeStyle = strokeColor;
            ctx.lineWidth = Math.max(3, contourFit.fontSize * 0.22);
            ctx.strokeText(line, 0, 0);
          }
          ctx.fillStyle = textColor;
          ctx.fillText(line, 0, 0);
          ctx.restore();
        }
        ctx.restore();
      } else {
        // Ultra-skinny vertical borderless margin taglines/banners (e.g. left-margin vertical Japanese blurbs):
        // Rotate -90 deg along the vertical strip so English text reads cleanly instead of 1-letter-per-line!
        const autoVerticalRotate =
          !usedClosedBubble &&
          !region.rotation &&
          tw < th * 0.3 &&
          th >= 100 * resScale &&
          /[A-Za-z0-9]/.test(displayText);
        const effectiveRotation = autoVerticalRotate ? -90 : region.rotation || 0;
        const fitW = autoVerticalRotate ? Math.max(16, (th - effectivePad * 2) / condenseX) : innerW;
        const fitH = autoVerticalRotate ? Math.max(14, tw - Math.min(effectivePad, tw * 0.12) * 2) : innerH;
        const boxMaxPx = autoVerticalRotate ? Math.max(globalMinPx + 2, Math.min(shoutMaxPx, Math.round(fitH * 0.9))) : targetMaxPx;

        const fitted = fitTextToBox(ctx, displayText, fitW, fitH, fontFamily, fontStyleWeight, globalMinPx, boxMaxPx, fixedSize);

        ctx.save();
        const centerX = tx + tw / 2;
        const centerY = ty + th / 2;
        ctx.translate(centerX, centerY);
        if (effectiveRotation) {
          ctx.rotate((effectiveRotation * Math.PI) / 180);
        }
        if (condenseX !== 1.0) {
          ctx.scale(condenseX, 1);
        }

        ctx.font = `${fontStyleWeight} ${fitted.fontSize}px ${fontFamily}`;
        ctx.textBaseline = 'middle';
        ctx.textAlign = autoVerticalRotate ? 'center' : align;

        const drawX =
          !autoVerticalRotate && align === 'left'
            ? -fitW / 2
            : !autoVerticalRotate && align === 'right'
              ? fitW / 2
              : 0;

        const totalBlockH = fitted.lines.length * fitted.lineHeight;
        let startY = -totalBlockH / 2 + fitted.lineHeight / 2;

        ctx.lineJoin = 'round';
        ctx.miterLimit = 2;

        for (const line of fitted.lines) {
          if (needsStroke) {
            ctx.strokeStyle = strokeColor;
            ctx.lineWidth = Math.max(3.5, fitted.fontSize * (region.type === 'sfx' ? 0.28 : 0.24));
            ctx.strokeText(line, drawX, startY);
          }
          ctx.fillStyle = textColor;
          ctx.fillText(line, drawX, startY);
          startY += fitted.lineHeight;
        }
        ctx.restore();
      }

      if (selectedRegionId != null && region.id === selectedRegionId) {
        ctx.save();
        ctx.strokeStyle = '#6366f1';
        ctx.lineWidth = Math.max(2, 2.5 * resScale);
        ctx.setLineDash([6, 4]);
        ctx.strokeRect(x, y, w, h);
        ctx.restore();
      }
    }
  };

  /**
   * Filters out unanchored non-UI regions whose image area lacks visible text strokes
   * (e.g., hallucinations placed over uniform hair or empty panel artwork).
   */
  OT.filterEmptyHallucinatedRegions = function filterEmptyHallucinatedRegions(sourceInfo, regions) {
    if (
      !sourceInfo?.image ||
      !Array.isArray(regions) ||
      regions.length === 0 ||
      !OT.regionHasVisibleTextStrokes
    ) {
      return regions;
    }

    const hasCandidate = regions.some(
      (r) => r && r.anchorId == null && !r.userEdited && r.type !== 'ui' && Array.isArray(r.bbox)
    );
    if (!hasCandidate) {
      return regions;
    }

    try {
      const fullW = sourceInfo.fullWidth || sourceInfo.image.naturalWidth || sourceInfo.image.width || 0;
      const fullH = sourceInfo.fullHeight || sourceInfo.image.naturalHeight || sourceInfo.image.height || 0;
      if (fullW < 16 || fullH < 16) return regions;

      const sampleScale = Math.min(1, 1100 / Math.max(fullW, fullH));
      const sw = Math.max(16, Math.round(fullW * sampleScale));
      const sh = Math.max(16, Math.round(fullH * sampleScale));
      const sc = document.createElement('canvas');
      sc.width = sw;
      sc.height = sh;
      const sctx = sc.getContext('2d', { willReadFrequently: true });
      sctx.drawImage(sourceInfo.image, 0, 0, sw, sh);
      const data = sctx.getImageData(0, 0, sw, sh).data;

      const filtered = regions.filter((r) => {
        if (!r || r.anchorId != null || r.userEdited || r.type === 'ui' || !Array.isArray(r.bbox)) {
          return true;
        }
        const [ymin, xmin, ymax, xmax] = r.bbox;
        const pxBox = {
          x: (xmin / 1000) * sw,
          y: (ymin / 1000) * sh,
          w: Math.max(1, ((xmax - xmin) / 1000) * sw),
          h: Math.max(1, ((ymax - ymin) / 1000) * sh)
        };
        return OT.regionHasVisibleTextStrokes(data, sw, sh, pxBox);
      });

      return filtered.map((r, i) => ({ ...r, id: i + 1 }));
    } catch {
      return regions;
    }
  };

  /**
   * Exports a crisp full-resolution PNG Blob of the translated image (supports both AI Redraw and Classic Overlay).
   */
  OT.exportTranslatedPngBlob = async function exportTranslatedPngBlob(sourceInfo, regions, settings, redrawnImg = null) {
    if (OT.ensureBundledFontsLoaded) {
      await OT.ensureBundledFontsLoaded();
    }
    return await new Promise((resolve, reject) => {
      const canvas = document.createElement('canvas');
      canvas.width = sourceInfo.fullWidth;
      canvas.height = sourceInfo.fullHeight;
      OT.renderTranslatedCanvas({
        sourceImg: sourceInfo.image,
        redrawnImg,
        regions,
        settings,
        canvas,
        includeBaseImage: true
      });
      canvas.toBlob((blob) => {
        if (!blob) reject(new Error('Failed to export PNG'));
        else resolve(blob);
      }, 'image/png');
    });
  };

  OT.processorReady = true;
})();
