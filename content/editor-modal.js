(function () {
  if (globalThis.__OMNITORII__?.editorReady) return;
  const OT = (globalThis.__OMNITORII__ = globalThis.__OMNITORII__ || {});

  /**
   * Opens the Torii-style In-Browser Visual Editor Modal inside an isolated Shadow DOM.
   * Allows dragging/resizing boxes, editing translations live, tweaking colors/mask/font/rotation,
   * adding/deleting regions, peeking original, and exporting PNG.
   */
  OT.openEditorModal = function openEditorModal({ sourceInfo, redrawnImg = null, regions, settings, onSave }) {
    // Deep clone regions so edits can be cancelled cleanly
    let workingRegions = JSON.parse(JSON.stringify(regions || []));
    let selectedId = workingRegions[0]?.id ?? null;
    let showingOriginal = false;

    const host = document.createElement('div');
    host.id = 'omnitorii-editor-host';
    host.style.cssText = 'position:fixed;inset:0;z-index:2147483647;';
    document.documentElement.appendChild(host);
    const shadow = host.attachShadow({ mode: 'open' });

    const style = document.createElement('style');
    style.textContent = `
      :host {
        all: initial;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
        color: #e2e8f0;
      }
      * { box-sizing: border-box; }
      .backdrop {
        position: fixed;
        inset: 0;
        background: rgba(2, 6, 23, 0.84);
        backdrop-filter: blur(8px);
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 18px;
      }
      .modal {
        width: min(1240px, 96vw);
        height: min(860px, 92vh);
        background: #0f172a;
        border: 1px solid rgba(148, 163, 184, 0.2);
        border-radius: 16px;
        box-shadow: 0 28px 70px rgba(0,0,0,0.65);
        display: flex;
        flex-direction: column;
        overflow: hidden;
      }
      .topbar {
        height: 54px;
        padding: 0 18px;
        background: #0b1120;
        border-bottom: 1px solid rgba(148, 163, 184, 0.16);
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
      }
      .brand {
        display: flex;
        align-items: center;
        gap: 10px;
        font-weight: 700;
        font-size: 14px;
        color: #f8fafc;
      }
      .badge {
        font-size: 11px;
        font-weight: 600;
        padding: 2px 8px;
        border-radius: 999px;
        background: rgba(99, 102, 241, 0.2);
        color: #a5b4fc;
        border: 1px solid rgba(99, 102, 241, 0.35);
      }
      .top-actions {
        display: flex;
        align-items: center;
        gap: 8px;
      }
      .btn {
        appearance: none;
        border: 1px solid rgba(148, 163, 184, 0.24);
        background: #1e293b;
        color: #f1f5f9;
        padding: 7px 12px;
        border-radius: 8px;
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
        transition: all 0.15s ease;
      }
      .btn:hover { background: #334155; border-color: rgba(148, 163, 184, 0.45); }
      .btn.primary {
        background: linear-gradient(135deg, #6366f1, #ec4899);
        border-color: transparent;
        color: #ffffff;
      }
      .btn.primary:hover { filter: brightness(1.08); }
      .btn.danger {
        background: rgba(127, 29, 29, 0.55);
        border-color: rgba(248, 113, 113, 0.35);
        color: #fecaca;
      }
      .btn.danger:hover { background: rgba(153, 27, 27, 0.8); }
      .btn.active {
        background: #4f46e5;
        border-color: #818cf8;
      }
      .body {
        flex: 1;
        display: flex;
        min-height: 0;
      }
      .stage-wrap {
        flex: 1;
        background: #020617;
        background-image: radial-gradient(rgba(148,163,184,0.12) 1px, transparent 1px);
        background-size: 18px 18px;
        overflow: auto;
        display: flex;
        align-items: flex-start;
        justify-content: center;
        padding: 20px;
        position: relative;
      }
      .canvas-box {
        position: relative;
        display: inline-block;
        box-shadow: 0 12px 40px rgba(0,0,0,0.6);
        user-select: none;
      }
      .canvas-box canvas {
        display: block;
        max-width: 100%;
        height: auto;
      }
      .handles-layer {
        position: absolute;
        inset: 0;
        pointer-events: auto;
      }
      .box-handle {
        position: absolute;
        border: 1.5px dashed rgba(129, 140, 248, 0.55);
        background: rgba(99, 102, 241, 0.04);
        cursor: move;
        transition: border-color 0.1s;
      }
      .box-handle:hover {
        border-color: #a5b4fc;
        background: rgba(99, 102, 241, 0.1);
      }
      .box-handle.selected {
        border: 2px solid #6366f1;
        background: rgba(99, 102, 241, 0.12);
        box-shadow: 0 0 0 1px rgba(255,255,255,0.6);
      }
      .box-num {
        position: absolute;
        top: -18px;
        left: -2px;
        background: #6366f1;
        color: #fff;
        font-size: 10px;
        font-weight: 700;
        padding: 1px 5px;
        border-radius: 4px;
        pointer-events: none;
      }
      .resize-grip {
        position: absolute;
        width: 10px;
        height: 10px;
        background: #ffffff;
        border: 2px solid #6366f1;
        border-radius: 2px;
      }
      .grip-nw { top: -5px; left: -5px; cursor: nwse-resize; }
      .grip-ne { top: -5px; right: -5px; cursor: nesw-resize; }
      .grip-sw { bottom: -5px; left: -5px; cursor: nesw-resize; }
      .grip-se { bottom: -5px; right: -5px; cursor: nwse-resize; }
      .sidebar {
        width: 340px;
        background: #0f172a;
        border-left: 1px solid rgba(148, 163, 184, 0.16);
        display: flex;
        flex-direction: column;
        overflow-y: auto;
        padding: 16px;
        gap: 14px;
      }
      .section-title {
        font-size: 11px;
        text-transform: uppercase;
        letter-spacing: 0.08em;
        color: #94a3b8;
        font-weight: 700;
        margin-bottom: 6px;
      }
      .region-pills {
        display: flex;
        flex-wrap: wrap;
        gap: 6px;
      }
      .pill {
        padding: 4px 9px;
        border-radius: 6px;
        border: 1px solid rgba(148, 163, 184, 0.22);
        background: #1e293b;
        color: #cbd5e1;
        font-size: 11px;
        font-weight: 600;
        cursor: pointer;
      }
      .pill.selected {
        background: #4f46e5;
        border-color: #818cf8;
        color: #ffffff;
      }
      .field {
        display: flex;
        flex-direction: column;
        gap: 5px;
      }
      .field label {
        font-size: 12px;
        font-weight: 600;
        color: #cbd5e1;
        display: flex;
        justify-content: space-between;
        align-items: center;
      }
      .field textarea, .field select, .field input[type="text"], .field input[type="number"] {
        width: 100%;
        background: #020617;
        border: 1px solid rgba(148, 163, 184, 0.24);
        border-radius: 8px;
        color: #f8fafc;
        padding: 8px 10px;
        font-size: 13px;
        font-family: inherit;
      }
      .field textarea:focus, .field select:focus, .field input:focus {
        outline: none;
        border-color: #6366f1;
      }
      .orig-box {
        background: rgba(2, 6, 23, 0.7);
        border: 1px solid rgba(148, 163, 184, 0.16);
        border-radius: 8px;
        padding: 8px 10px;
        font-size: 12px;
        color: #94a3b8;
        max-height: 76px;
        overflow-y: auto;
        white-space: pre-wrap;
      }
      .row {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 10px;
      }
      .color-row {
        display: flex;
        align-items: center;
        gap: 6px;
      }
      .color-row input[type="color"] {
        width: 34px;
        height: 30px;
        padding: 0;
        border: 1px solid rgba(148,163,184,0.3);
        border-radius: 6px;
        background: transparent;
        cursor: pointer;
      }
      .mini-btn {
        font-size: 11px;
        padding: 4px 7px;
        border-radius: 6px;
        border: 1px solid rgba(148,163,184,0.25);
        background: #1e293b;
        color: #cbd5e1;
        cursor: pointer;
      }
      .mini-btn:hover { background: #334155; }
      .empty-hint {
        color: #94a3b8;
        font-size: 13px;
        line-height: 1.5;
        text-align: center;
        padding: 20px 8px;
      }
    `;
    shadow.appendChild(style);

    const backdrop = document.createElement('div');
    backdrop.className = 'backdrop';
    backdrop.innerHTML = `
      <div class="modal">
        <div class="topbar">
          <div class="brand">
            <span>OmniTorii Editor</span>
            <span class="badge" id="ed-count">0 boxes</span>
          </div>
          <div class="top-actions">
            <button class="btn" id="ed-add">+ Add Box</button>
            <button class="btn" id="ed-peek">Compare Original</button>
            <button class="btn" id="ed-download">Download PNG</button>
            <button class="btn" id="ed-cancel">Cancel</button>
            <button class="btn primary" id="ed-save">Save &amp; Apply</button>
          </div>
        </div>
        <div class="body">
          <div class="stage-wrap" id="ed-stage">
            <div class="canvas-box" id="ed-canvas-box">
              <canvas id="ed-canvas"></canvas>
              <div class="handles-layer" id="ed-handles"></div>
            </div>
          </div>
          <div class="sidebar" id="ed-sidebar"></div>
        </div>
      </div>
    `;
    shadow.appendChild(backdrop);

    const canvas = shadow.getElementById('ed-canvas');
    const handlesLayer = shadow.getElementById('ed-handles');
    const sidebar = shadow.getElementById('ed-sidebar');
    const countBadge = shadow.getElementById('ed-count');
    const peekBtn = shadow.getElementById('ed-peek');

    // Render editor canvas at high quality capped reasonably for responsive editing
    const maxPreviewW = Math.min(sourceInfo.fullWidth, 1200);
    const scale = maxPreviewW / sourceInfo.fullWidth;
    canvas.width = Math.max(1, Math.round(sourceInfo.fullWidth * scale));
    canvas.height = Math.max(1, Math.round(sourceInfo.fullHeight * scale));

    function getSelected() {
      return workingRegions.find((r) => r.id === selectedId) || null;
    }

    function renderCanvas() {
      const modePrefix = redrawnImg ? 'AI Redraw • ' : '';
      countBadge.textContent = `${modePrefix}${workingRegions.length} box${workingRegions.length === 1 ? '' : 'es'}`;
      if (showingOriginal) {
        const ctx = canvas.getContext('2d');
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(sourceInfo.image, 0, 0, canvas.width, canvas.height);
        handlesLayer.style.display = 'none';
      } else {
        handlesLayer.style.display = 'block';
        OT.renderTranslatedCanvas({
          sourceImg: sourceInfo.image,
          redrawnImg,
          regions: workingRegions,
          settings,
          canvas,
          includeBaseImage: true,
          selectedRegionId: selectedId
        });
      }
      renderHandles();
    }

    function renderHandles() {
      handlesLayer.innerHTML = '';
      for (const region of workingRegions) {
        const [ymin, xmin, ymax, xmax] = region.bbox;
        const el = document.createElement('div');
        el.className = `box-handle${region.id === selectedId ? ' selected' : ''}`;
        el.style.top = `${ymin / 10}%`;
        el.style.left = `${xmin / 10}%`;
        el.style.height = `${Math.max(1, ymax - ymin) / 10}%`;
        el.style.width = `${Math.max(1, xmax - xmin) / 10}%`;

        const tag = document.createElement('span');
        tag.className = 'box-num';
        tag.textContent = `#${region.id}`;
        el.appendChild(tag);

        if (region.id === selectedId) {
          for (const dir of ['nw', 'ne', 'sw', 'se']) {
            const grip = document.createElement('div');
            grip.className = `resize-grip grip-${dir}`;
            grip.dataset.dir = dir;
            el.appendChild(grip);
          }
        }

        el.addEventListener('mousedown', (e) => {
          e.stopPropagation();
          const gripDir = e.target?.dataset?.dir || null;
          const changedSelection = selectedId !== region.id;
          selectedId = region.id;
          if (changedSelection) {
            renderSidebar();
            renderCanvas();
          }

          const rect = handlesLayer.getBoundingClientRect();
          const startX = e.clientX;
          const startY = e.clientY;
          const origBbox = [...region.bbox];

          function onMove(ev) {
            const dx = ((ev.clientX - startX) / rect.width) * 1000;
            const dy = ((ev.clientY - startY) / rect.height) * 1000;
            let [y1, x1, y2, x2] = origBbox;

            if (!gripDir) {
              const h = y2 - y1;
              const w = x2 - x1;
              y1 = OT.clamp(y1 + dy, 0, 1000 - h);
              x1 = OT.clamp(x1 + dx, 0, 1000 - w);
              y2 = y1 + h;
              x2 = x1 + w;
            } else {
              if (gripDir.includes('n')) y1 = OT.clamp(y1 + dy, 0, y2 - 15);
              if (gripDir.includes('s')) y2 = OT.clamp(y2 + dy, y1 + 15, 1000);
              if (gripDir.includes('w')) x1 = OT.clamp(x1 + dx, 0, x2 - 15);
              if (gripDir.includes('e')) x2 = OT.clamp(x2 + dx, x1 + 15, 1000);
            }

            region.bbox = [Math.round(y1), Math.round(x1), Math.round(y2), Math.round(x2)];
            renderCanvas();
          }

          function onUp() {
            window.removeEventListener('mousemove', onMove);
            window.removeEventListener('mouseup', onUp);
          }

          window.addEventListener('mousemove', onMove);
          window.addEventListener('mouseup', onUp);
        });

        handlesLayer.appendChild(el);
      }
    }

    function renderSidebar() {
      const sel = getSelected();
      const pillsHtml = workingRegions
        .map(
          (r) =>
            `<button class="pill${r.id === selectedId ? ' selected' : ''}" data-pick="${r.id}">#${r.id}</button>`
        )
        .join('');

      if (!sel) {
        sidebar.innerHTML = `
          <div>
            <div class="section-title">Text Regions</div>
            <div class="region-pills">${pillsHtml || '<span style="color:#64748b;font-size:12px;">None</span>'}</div>
          </div>
          <div class="empty-hint">
            Click a box on the image to edit it, or click <b>+ Add Box</b> to create a new translated bubble.
          </div>
        `;
      } else {
        sidebar.innerHTML = `
          <div>
            <div class="section-title">Text Regions (${workingRegions.length})</div>
            <div class="region-pills">${pillsHtml}</div>
          </div>

          <div class="field">
            <label>
              <span>Original Text (OCR)</span>
              <button class="mini-btn" id="ed-copy-orig">Copy</button>
            </label>
            <div class="orig-box">${OT.escapeHtml(sel.original || '(Manual box)')}</div>
          </div>

          <div class="field">
            <label><span>Translation</span></label>
            <textarea id="ed-translation" rows="3">${OT.escapeHtml(sel.translation || '')}</textarea>
          </div>

          <div class="row">
            <div class="field">
              <label><span>Region Type</span></label>
              <select id="ed-type">
                ${['speech', 'narration', 'thought', 'sfx', 'sign', 'ui']
                  .map((t) => `<option value="${t}"${sel.type === t ? ' selected' : ''}>${t}</option>`)
                  .join('')}
              </select>
            </div>
            <div class="field">
              <label><span>Clean / Mask</span></label>
              <select id="ed-mask">
                ${[
                  ['', 'Auto (Global)'],
                  ['solid', 'Solid Bubble Fill'],
                  ['inpaint', 'Edge Inpaint'],
                  ['oval', 'Oval Fill'],
                  ['pill', 'Translucent Card'],
                  ['none', 'No Background']
                ]
                  .map(
                    ([v, lbl]) =>
                      `<option value="${v}"${(sel.maskStyle || '') === v ? ' selected' : ''}>${lbl}</option>`
                  )
                  .join('')}
              </select>
            </div>
          </div>

          <div class="row">
            <div class="field">
              <label><span>Alignment</span></label>
              <select id="ed-align">
                ${['center', 'left', 'right']
                  .map((a) => `<option value="${a}"${(sel.alignment || 'center') === a ? ' selected' : ''}>${a}</option>`)
                  .join('')}
              </select>
            </div>
            <div class="field">
              <label><span>Font Size (px)</span><button class="mini-btn" id="ed-size-auto">Auto</button></label>
              <input type="number" id="ed-fontsize" min="8" max="120" placeholder="Auto" value="${sel.customFontSize || ''}" />
            </div>
          </div>

          <div class="row">
            <div class="field">
              <label><span>Text Color</span></label>
              <div class="color-row">
                <input type="color" id="ed-text-color" value="${sel.customTextColor || sel.textColor || '#111827'}" />
                <button class="mini-btn" id="ed-text-reset">Auto</button>
              </div>
            </div>
            <div class="field">
              <label><span>Fill Color</span></label>
              <div class="color-row">
                <input type="color" id="ed-bg-color" value="${sel.customBgColor || '#ffffff'}" />
                <button class="mini-btn" id="ed-bg-reset">Sample</button>
              </div>
            </div>
          </div>

          <div class="row">
            <div class="field">
              <label><span>Rotation: <b id="ed-rot-val">${sel.rotation || 0}°</b></span></label>
              <input type="range" id="ed-rotation" min="-45" max="45" value="${sel.rotation || 0}" />
            </div>
            <div class="field" style="justify-content:flex-end;">
              <label style="cursor:pointer;justify-content:flex-start;gap:8px;">
                <input type="checkbox" id="ed-bold"${sel.bold ? ' checked' : ''} />
                <span>Bold Text</span>
              </label>
            </div>
          </div>

          <div style="margin-top:auto;padding-top:10px;border-top:1px solid rgba(148,163,184,0.16);display:flex;justify-content:space-between;">
            <button class="btn danger" id="ed-delete">Delete Box #${sel.id}</button>
          </div>
        `;
      }

      sidebar.querySelectorAll('[data-pick]').forEach((btn) => {
        btn.addEventListener('click', () => {
          selectedId = Number(btn.dataset.pick);
          renderSidebar();
          renderCanvas();
        });
      });

      if (!sel) return;

      shadow.getElementById('ed-copy-orig')?.addEventListener('click', () => {
        navigator.clipboard?.writeText(sel.original || '');
        OT.showToast('Copied original text', 'success', 1600);
      });

      shadow.getElementById('ed-translation')?.addEventListener('input', (e) => {
        sel.translation = e.target.value;
        renderCanvas();
      });
      shadow.getElementById('ed-type')?.addEventListener('change', (e) => {
        sel.type = e.target.value;
        renderCanvas();
      });
      shadow.getElementById('ed-mask')?.addEventListener('change', (e) => {
        sel.maskStyle = e.target.value || undefined;
        renderCanvas();
      });
      shadow.getElementById('ed-align')?.addEventListener('change', (e) => {
        sel.alignment = e.target.value;
        sel.customAlignment = true;
        renderCanvas();
      });
      shadow.getElementById('ed-fontsize')?.addEventListener('input', (e) => {
        const val = Number(e.target.value);
        sel.customFontSize = val >= 8 ? val : undefined;
        renderCanvas();
      });
      shadow.getElementById('ed-size-auto')?.addEventListener('click', () => {
        sel.customFontSize = undefined;
        const inp = shadow.getElementById('ed-fontsize');
        if (inp) inp.value = '';
        renderCanvas();
      });
      shadow.getElementById('ed-text-color')?.addEventListener('input', (e) => {
        sel.customTextColor = e.target.value;
        renderCanvas();
      });
      shadow.getElementById('ed-text-reset')?.addEventListener('click', () => {
        sel.customTextColor = undefined;
        renderCanvas();
      });
      shadow.getElementById('ed-bg-color')?.addEventListener('input', (e) => {
        sel.customBgColor = e.target.value;
        renderCanvas();
      });
      shadow.getElementById('ed-bg-reset')?.addEventListener('click', () => {
        sel.customBgColor = undefined;
        renderCanvas();
      });
      shadow.getElementById('ed-rotation')?.addEventListener('input', (e) => {
        sel.rotation = Number(e.target.value) || 0;
        const lbl = shadow.getElementById('ed-rot-val');
        if (lbl) lbl.textContent = `${sel.rotation}°`;
        renderCanvas();
      });
      shadow.getElementById('ed-bold')?.addEventListener('change', (e) => {
        sel.bold = e.target.checked;
        renderCanvas();
      });
      shadow.getElementById('ed-delete')?.addEventListener('click', () => {
        workingRegions = workingRegions.filter((r) => r.id !== sel.id);
        selectedId = workingRegions[0]?.id ?? null;
        renderSidebar();
        renderCanvas();
      });
    }

    function close() {
      window.removeEventListener('keydown', onKeyDown);
      host.remove();
    }

    function onKeyDown(e) {
      if (e.key === 'Escape') {
        close();
      }
    }
    window.addEventListener('keydown', onKeyDown);

    shadow.getElementById('ed-add').addEventListener('click', () => {
      const nextId = workingRegions.reduce((m, r) => Math.max(m, r.id || 0), 0) + 1;
      workingRegions.push({
        id: nextId,
        bbox: [400, 350, 560, 650],
        original: '',
        translation: 'New text',
        type: 'speech',
        alignment: 'center',
        bold: false,
        rotation: 0
      });
      selectedId = nextId;
      showingOriginal = false;
      peekBtn.classList.remove('active');
      renderSidebar();
      renderCanvas();
    });

    peekBtn.addEventListener('click', () => {
      showingOriginal = !showingOriginal;
      peekBtn.classList.toggle('active', showingOriginal);
      peekBtn.textContent = showingOriginal ? 'Show Translated' : 'Compare Original';
      renderCanvas();
    });

    shadow.getElementById('ed-download').addEventListener('click', async () => {
      try {
        const blob = await OT.exportTranslatedPngBlob(sourceInfo, workingRegions, settings, redrawnImg);
        OT.downloadBlob(blob, `omnitorii-edited-${Date.now()}.png`);
        OT.showToast('Exported PNG!', 'success', 2000);
      } catch (err) {
        OT.showToast(`Export failed: ${err.message}`, 'error');
      }
    });

    shadow.getElementById('ed-cancel').addEventListener('click', close);
    shadow.getElementById('ed-save').addEventListener('click', () => {
      onSave?.(workingRegions);
      close();
    });

    renderSidebar();
    renderCanvas();
    if (OT.ensureBundledFontsLoaded) {
      OT.ensureBundledFontsLoaded().then(() => {
        if (host.isConnected) renderCanvas();
      });
    }
  };

  OT.editorReady = true;
})();
