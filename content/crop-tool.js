(function () {
  if (globalThis.__OMNITORII__?.cropReady) return;
  const OT = (globalThis.__OMNITORII__ = globalThis.__OMNITORII__ || {});

  let activeCropHost = null;

  function showCropResultCard({ cropSourceInfo, redrawnImg = null, regions, meta, settings, anchorRect }) {
    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483645;';
    document.documentElement.appendChild(host);
    const shadow = host.attachShadow({ mode: 'open' });

    // In AI Redraw mode, overlay touch-ups start empty so guided regions aren't double-drawn on top of AI artwork
    let overlayRegions = redrawnImg ? [] : (regions || []);
    const transcriptRegions = regions || [];
    let activeTab = 'translated'; // translated | original | text

    const style = document.createElement('style');
    style.textContent = `
      :host { all: initial; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif; }
      * { box-sizing: border-box; }
      .card {
        position: fixed;
        pointer-events: auto;
        background: #0f172a;
        color: #f8fafc;
        border: 1px solid rgba(148, 163, 184, 0.28);
        border-radius: 14px;
        box-shadow: 0 24px 60px rgba(0, 0, 0, 0.55);
        max-width: min(680px, 92vw);
        min-width: 300px;
        max-height: 86vh;
        display: flex;
        flex-direction: column;
        overflow: hidden;
      }
      .hdr {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 9px 12px;
        background: #0b1120;
        border-bottom: 1px solid rgba(148, 163, 184, 0.16);
        cursor: move;
        user-select: none;
      }
      .title { font-size: 12px; font-weight: 700; display: flex; align-items: center; gap: 8px; }
      .meta { font-size: 11px; color: #94a3b8; font-weight: 500; }
      .tabs {
        display: flex;
        gap: 4px;
        padding: 8px 12px;
        background: #0f172a;
        border-bottom: 1px solid rgba(148, 163, 184, 0.12);
        flex-wrap: wrap;
        align-items: center;
      }
      .btn {
        border: 1px solid rgba(148, 163, 184, 0.22);
        background: #1e293b;
        color: #e2e8f0;
        padding: 4px 9px;
        border-radius: 6px;
        font-size: 11px;
        font-weight: 600;
        cursor: pointer;
      }
      .btn:hover { background: #334155; }
      .btn.active { background: #4f46e5; border-color: #818cf8; color: #fff; }
      .spacer { flex: 1; }
      .content {
        padding: 12px;
        overflow: auto;
        display: flex;
        justify-content: center;
        align-items: flex-start;
        background: #020617;
      }
      .content canvas {
        max-width: 100%;
        max-height: 62vh;
        height: auto;
        border-radius: 8px;
      }
      .text-list {
        width: 100%;
        display: flex;
        flex-direction: column;
        gap: 8px;
      }
      .item {
        background: #0f172a;
        border: 1px solid rgba(148, 163, 184, 0.18);
        border-radius: 8px;
        padding: 8px 10px;
      }
      .item-orig { font-size: 11px; color: #94a3b8; margin-bottom: 4px; }
      .item-tr { font-size: 13px; color: #f8fafc; font-weight: 500; white-space: pre-wrap; }
    `;
    shadow.appendChild(style);

    const card = document.createElement('div');
    card.className = 'card';
    const left = OT.clamp(anchorRect.left, 16, Math.max(16, window.innerWidth - 520));
    const top = OT.clamp(anchorRect.top, 16, Math.max(16, window.innerHeight - 420));
    card.style.left = `${left}px`;
    card.style.top = `${top}px`;

    card.innerHTML = `
      <div class="hdr" id="cr-drag">
        <div class="title">
          <span>OmniTorii Crop${redrawnImg ? ' (AI Redraw)' : ''}</span>
          <span class="meta">${OT.escapeHtml(meta?.modelUsed || '')} • ${meta?.latencyMs || 0}ms${transcriptRegions.length ? ` • ${transcriptRegions.length} block(s)` : ''}</span>
        </div>
        <button class="btn" id="cr-close">✕</button>
      </div>
      <div class="tabs">
        <button class="btn active" data-tab="translated">Translated</button>
        <button class="btn" data-tab="original">Original</button>
        <button class="btn" data-tab="text">Text (${transcriptRegions.length})</button>
        <div class="spacer"></div>
        <button class="btn" id="cr-edit">Edit</button>
        <button class="btn" id="cr-copy">Copy</button>
        <button class="btn" id="cr-save">PNG</button>
      </div>
      <div class="content" id="cr-body"></div>
    `;
    shadow.appendChild(card);

    const body = shadow.getElementById('cr-body');

    function renderBody() {
      body.innerHTML = '';
      if (activeTab === 'text') {
        const list = document.createElement('div');
        list.className = 'text-list';
        const itemsToShow = redrawnImg ? transcriptRegions : overlayRegions;
        if (itemsToShow.length === 0) {
          list.innerHTML = `<div class="item"><div class="item-orig">${redrawnImg ? 'Direct AI Redraw mode does not extract a separate text transcript. Enable Guided AI Redraw in Settings to also see copyable text.' : 'No translatable text detected in the cropped area.'}</div></div>`;
        } else {
          for (const r of itemsToShow) {
            const div = document.createElement('div');
            div.className = 'item';
            div.innerHTML = `
              <div class="item-orig">${OT.escapeHtml(r.original || '(no source text)')}</div>
              <div class="item-tr">${OT.escapeHtml(r.translation)}</div>
            `;
            list.appendChild(div);
          }
        }
        body.appendChild(list);
      } else {
        const canvas = document.createElement('canvas');
        canvas.width = cropSourceInfo.fullWidth;
        canvas.height = cropSourceInfo.fullHeight;
        if (activeTab === 'original') {
          canvas.getContext('2d').drawImage(cropSourceInfo.image, 0, 0);
        } else {
          OT.renderTranslatedCanvas({
            sourceImg: cropSourceInfo.image,
            redrawnImg,
            regions: overlayRegions,
            settings,
            canvas,
            includeBaseImage: true
          });
        }
        body.appendChild(canvas);
      }
    }

    shadow.querySelectorAll('[data-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        activeTab = btn.dataset.tab;
        shadow.querySelectorAll('[data-tab]').forEach((b) => b.classList.toggle('active', b === btn));
        renderBody();
      });
    });

    shadow.getElementById('cr-close').addEventListener('click', () => host.remove());

    shadow.getElementById('cr-copy').addEventListener('click', () => {
      const source = redrawnImg ? transcriptRegions : overlayRegions;
      const text = source.map((r) => r.translation).join('\n\n');
      navigator.clipboard?.writeText(text);
      OT.showToast(text ? 'Copied translated text' : 'No text transcript available', text ? 'success' : 'info', 1800);
    });

    shadow.getElementById('cr-save').addEventListener('click', async () => {
      const blob = await OT.exportTranslatedPngBlob(cropSourceInfo, overlayRegions, settings, redrawnImg);
      OT.downloadBlob(blob, `omnitorii-crop-${Date.now()}.png`);
    });

    shadow.getElementById('cr-edit').addEventListener('click', () => {
      OT.openEditorModal({
        sourceInfo: cropSourceInfo,
        redrawnImg,
        regions: overlayRegions,
        settings,
        onSave: (updated) => {
          overlayRegions = updated;
          activeTab = 'translated';
          renderBody();
        }
      });
    });

    // Draggable header
    const dragHdr = shadow.getElementById('cr-drag');
    dragHdr.addEventListener('mousedown', (e) => {
      if (e.target.closest('button')) return;
      const startX = e.clientX;
      const startY = e.clientY;
      const rect = card.getBoundingClientRect();
      function onMove(ev) {
        card.style.left = `${OT.clamp(rect.left + (ev.clientX - startX), 8, window.innerWidth - 120)}px`;
        card.style.top = `${OT.clamp(rect.top + (ev.clientY - startY), 8, window.innerHeight - 60)}px`;
      }
      function onUp() {
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
      }
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    });

    renderBody();
  }

  /**
   * Starts interactive full-screen region cropper to translate anything visible on screen.
   */
  OT.startCropTool = function startCropTool(getSettings) {
    if (activeCropHost) {
      activeCropHost.remove();
      activeCropHost = null;
    }

    const host = document.createElement('div');
    activeCropHost = host;
    host.style.cssText = 'position:fixed;inset:0;z-index:2147483647;';
    document.documentElement.appendChild(host);
    const shadow = host.attachShadow({ mode: 'open' });

    const style = document.createElement('style');
    style.textContent = `
      :host { all: initial; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif; }
      .overlay {
        position: fixed;
        inset: 0;
        background: rgba(2, 6, 23, 0.35);
        cursor: crosshair;
        user-select: none;
      }
      .hint {
        position: fixed;
        top: 18px;
        left: 50%;
        transform: translateX(-50%);
        background: rgba(15, 23, 42, 0.94);
        color: #f8fafc;
        border: 1px solid rgba(129, 140, 248, 0.4);
        padding: 8px 16px;
        border-radius: 999px;
        font-size: 13px;
        font-weight: 600;
        box-shadow: 0 12px 30px rgba(0, 0, 0, 0.45);
        pointer-events: none;
      }
      .sel {
        position: fixed;
        border: 2px solid #818cf8;
        background: rgba(99, 102, 241, 0.12);
        box-shadow: 0 0 0 9999px rgba(2, 6, 23, 0.45);
        display: none;
        pointer-events: none;
      }
      .dims {
        position: absolute;
        bottom: -26px;
        right: 0;
        background: #4f46e5;
        color: #fff;
        font-size: 11px;
        font-weight: 700;
        padding: 2px 7px;
        border-radius: 5px;
        white-space: nowrap;
      }
    `;
    shadow.appendChild(style);

    const overlay = document.createElement('div');
    overlay.className = 'overlay';
    overlay.innerHTML = `
      <div class="hint">Drag to crop area to translate via OmniRoute • Press ESC to cancel</div>
      <div class="sel" id="sel"><span class="dims" id="dims">0 × 0</span></div>
    `;
    shadow.appendChild(overlay);

    const selBox = shadow.getElementById('sel');
    const dims = shadow.getElementById('dims');

    let dragging = false;
    let x0 = 0;
    let y0 = 0;
    let rect = { left: 0, top: 0, width: 0, height: 0 };

    function cleanup() {
      window.removeEventListener('keydown', onKey);
      host.remove();
      if (activeCropHost === host) activeCropHost = null;
    }

    function onKey(e) {
      if (e.key === 'Escape') cleanup();
    }
    window.addEventListener('keydown', onKey);

    overlay.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      dragging = true;
      x0 = e.clientX;
      y0 = e.clientY;
      rect = { left: x0, top: y0, width: 0, height: 0 };
      selBox.style.display = 'block';
      selBox.style.left = `${x0}px`;
      selBox.style.top = `${y0}px`;
      selBox.style.width = '0px';
      selBox.style.height = '0px';
    });

    overlay.addEventListener('mousemove', (e) => {
      if (!dragging) return;
      const left = Math.min(x0, e.clientX);
      const top = Math.min(y0, e.clientY);
      const width = Math.abs(e.clientX - x0);
      const height = Math.abs(e.clientY - y0);
      rect = { left, top, width, height };
      selBox.style.left = `${left}px`;
      selBox.style.top = `${top}px`;
      selBox.style.width = `${width}px`;
      selBox.style.height = `${height}px`;
      dims.textContent = `${Math.round(width)} × ${Math.round(height)}`;
    });

    overlay.addEventListener('mouseup', async () => {
      if (!dragging) return;
      dragging = false;
      const finalRect = { ...rect };
      cleanup();

      if (finalRect.width < 20 || finalRect.height < 20) {
        OT.showToast('Selection too small', 'info', 1800);
        return;
      }

      // Wait two animation frames so the dimmed overlay is completely gone before captureVisibleTab
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

      OT.showToast('Capturing & translating cropped region...', 'info', 2500);
      try {
        const cap = await OT.sendMessage({ type: OT.MSG.CAPTURE_VISIBLE_TAB });
        if (!cap?.ok || !cap.dataUrl) {
          throw new Error(cap?.error || 'Could not capture visible tab');
        }

        const fullImg = await OT.loadImageFromDataUrl(cap.dataUrl);
        const scaleX = fullImg.naturalWidth / window.innerWidth;
        const scaleY = fullImg.naturalHeight / window.innerHeight;

        const cropCanvas = document.createElement('canvas');
        cropCanvas.width = Math.max(1, Math.round(finalRect.width * scaleX));
        cropCanvas.height = Math.max(1, Math.round(finalRect.height * scaleY));
        const ctx = cropCanvas.getContext('2d');
        ctx.drawImage(
          fullImg,
          Math.round(finalRect.left * scaleX),
          Math.round(finalRect.top * scaleY),
          cropCanvas.width,
          cropCanvas.height,
          0,
          0,
          cropCanvas.width,
          cropCanvas.height
        );

        const cropDataUrl = cropCanvas.toDataURL('image/png');
        const cropImg = await OT.loadImageFromDataUrl(cropDataUrl);
        const settings = await getSettings();
        const cropSourceInfo = {
          image: cropImg,
          fullWidth: cropCanvas.width,
          fullHeight: cropCanvas.height,
          sourceKey: `crop:${Date.now()}`
        };

        const payload = OT.prepareSlicesPayload(cropSourceInfo, settings);
        const res = await OT.sendMessage({
          type: OT.MSG.TRANSLATE_IMAGE,
          ...payload,
          bypassCache: true
        });

        if (!res?.ok) {
          throw new Error(res?.error || 'Translation failed');
        }

        let redrawnImg = null;
        if (res.renderMode === 'ai-redraw' && Array.isArray(res.redrawnSlices)) {
          redrawnImg = await OT.stitchRedrawnSlices(cropSourceInfo, res.redrawnSlices);
        }

        if (OT.ensureBundledFontsLoaded) {
          await OT.ensureBundledFontsLoaded();
        }
        showCropResultCard({
          cropSourceInfo,
          redrawnImg,
          regions: res.regions || [],
          meta: res,
          settings,
          anchorRect: finalRect
        });
      } catch (err) {
        OT.showToast(`Crop translate failed: ${err.message}`, 'error', 4500);
      }
    });
  };

  OT.cropReady = true;
})();
