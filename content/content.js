(function () {
  if (globalThis.__OMNITORII__?.controllerReady) return;
  const OT = (globalThis.__OMNITORII__ = globalThis.__OMNITORII__ || {});

  let settings = null;
  let pageEnabledOverride = null; // null = OFF by default (unless domain is in enabledDomains/autoTranslateDomains)
  let tabAutoScrollEnabled = false; // per-tab auto-translate on scroll (persisted in chrome.storage.session)
  let overlaysVisible = true;
  let batchCancelled = false;
  let batchRunning = false;
  let batchProgress = { done: 0, total: 0, errors: 0 };

  // Concurrency-limited queue for scroll-triggered auto-translation
  const scrollQueue = [];
  const scrollQueuedSet = new Set();
  let scrollActiveWorkers = 0;

  // Map<HTMLElement, ItemState>
  // ItemState: { el, status: 'idle'|'translating'|'done'|'error', sourceInfo, regions, meta, overlayCanvas, toolbarEl, hiddenOriginal: false, errorMsg }
  const items = new Map();
  let hoveredEl = null;
  let hideToolbarTimer = null;

  // Shadow DOM root anchored at top-left of document for smooth scroll-synced overlays
  let overlayShadow = null;
  let overlayLayer = null;
  let floatingToolbar = null;
  let batchHud = null;
  let intersectionObserver = null;
  let resizeObserver = null;
  let syncRaf = null;

  const TORII_ICON_SVG = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M5 10h14"/><path d="M7 6v14"/><path d="M17 6v14"/><path d="M12 6v4"/></svg>`;

  function ensureOverlayShadow() {
    if (overlayShadow) return overlayShadow;

    let host = document.getElementById('omnitorii-overlay-host');
    if (!host) {
      host = document.createElement('div');
      host.id = 'omnitorii-overlay-host';
      document.documentElement.appendChild(host);
    }
    overlayShadow = host.shadowRoot || host.attachShadow({ mode: 'open' });
    overlayShadow.innerHTML = '';

    const style = document.createElement('style');
    style.textContent = `
      :host {
        all: initial;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
      }
      * { box-sizing: border-box; }
      .layer {
        position: absolute;
        top: 0;
        left: 0;
        pointer-events: none;
      }
      .ot-overlay-canvas {
        position: absolute;
        pointer-events: none;
        transition: opacity 0.18s ease;
        image-rendering: auto;
      }
      .ot-toolbar {
        position: absolute;
        pointer-events: auto;
        display: none;
        align-items: center;
        gap: 4px;
        padding: 4px 6px;
        border-radius: 999px;
        background: rgba(15, 23, 42, 0.90);
        border: 1px solid rgba(148, 163, 184, 0.28);
        box-shadow: 0 10px 26px rgba(0, 0, 0, 0.42);
        backdrop-filter: blur(10px);
        z-index: 10;
        user-select: none;
      }
      .ot-toolbar.visible { display: flex; }
      .ot-tbtn {
        appearance: none;
        border: none;
        background: transparent;
        color: #f1f5f9;
        font-size: 12px;
        font-weight: 600;
        padding: 4px 9px;
        border-radius: 999px;
        cursor: pointer;
        display: inline-flex;
        align-items: center;
        gap: 5px;
        white-space: nowrap;
        transition: background 0.14s ease, color 0.14s ease;
      }
      .ot-tbtn:hover { background: rgba(99, 102, 241, 0.28); color: #ffffff; }
      .ot-tbtn.primary {
        background: linear-gradient(135deg, #6366f1, #ec4899);
        color: #ffffff;
        padding: 4px 11px;
      }
      .ot-tbtn.primary:hover { filter: brightness(1.08); }
      .ot-tbtn.icon-only { padding: 4px 7px; }
      .ot-tbtn.active { background: rgba(99, 102, 241, 0.42); color: #c7d2fe; }
      .ot-tbtn.danger:hover { background: rgba(239, 68, 68, 0.28); color: #fecaca; }
      .ot-spinner {
        width: 13px;
        height: 13px;
        border: 2px solid rgba(255,255,255,0.28);
        border-top-color: #a5b4fc;
        border-radius: 50%;
        animation: ot-spin 0.75s linear infinite;
      }
      .ot-status-pill {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        font-size: 11px;
        font-weight: 600;
        color: #e2e8f0;
        padding: 3px 8px;
      }
      @keyframes ot-spin { to { transform: rotate(360deg); } }
    `;
    overlayShadow.appendChild(style);

    overlayLayer = document.createElement('div');
    overlayLayer.className = 'layer';
    overlayShadow.appendChild(overlayLayer);

    floatingToolbar = document.createElement('div');
    floatingToolbar.className = 'ot-toolbar';
    floatingToolbar.addEventListener('mouseenter', () => {
      if (hideToolbarTimer) {
        clearTimeout(hideToolbarTimer);
        hideToolbarTimer = null;
      }
    });
    floatingToolbar.addEventListener('mouseleave', () => {
      scheduleHideToolbar();
    });
    overlayLayer.appendChild(floatingToolbar);

    return overlayShadow;
  }

  function ensureBatchHud() {
    if (batchHud) return batchHud;
    const uiShadow = OT.getUiShadowRoot();
    const style = document.createElement('style');
    style.textContent = `
      .ot-hud {
        position: fixed;
        right: 18px;
        bottom: 18px;
        width: 290px;
        background: rgba(15, 23, 42, 0.95);
        color: #f8fafc;
        border: 1px solid rgba(129, 140, 248, 0.35);
        border-radius: 14px;
        padding: 12px 14px;
        box-shadow: 0 18px 44px rgba(0, 0, 0, 0.52);
        backdrop-filter: blur(12px);
        pointer-events: auto;
        display: none;
        flex-direction: column;
        gap: 8px;
      }
      .ot-hud.visible { display: flex; }
      .ot-hud-top { display: flex; justify-content: space-between; align-items: center; font-size: 12px; font-weight: 700; }
      .ot-hud-bar { height: 6px; background: #1e293b; border-radius: 999px; overflow: hidden; }
      .ot-hud-fill { height: 100%; width: 0%; background: linear-gradient(90deg, #6366f1, #ec4899); transition: width 0.25s ease; }
      .ot-hud-actions { display: flex; gap: 6px; justify-content: flex-end; }
      .ot-hud-btn {
        border: 1px solid rgba(148, 163, 184, 0.25);
        background: #1e293b;
        color: #f1f5f9;
        font-size: 11px;
        font-weight: 600;
        padding: 4px 10px;
        border-radius: 7px;
        cursor: pointer;
      }
      .ot-hud-btn:hover { background: #334155; }
      .ot-hud-btn.danger { background: rgba(153, 27, 27, 0.7); border-color: rgba(248,113,113,0.4); }
    `;
    uiShadow.appendChild(style);

    batchHud = document.createElement('div');
    batchHud.className = 'ot-hud';
    batchHud.innerHTML = `
      <div class="ot-hud-top">
        <span id="ot-hud-title">OmniTorii Batch</span>
        <span id="ot-hud-count">0 / 0</span>
      </div>
      <div class="ot-hud-bar"><div class="ot-hud-fill" id="ot-hud-fill"></div></div>
      <div class="ot-hud-actions" id="ot-hud-actions"></div>
    `;
    uiShadow.appendChild(batchHud);
    return batchHud;
  }

  function updateBatchHud() {
    const hud = ensureBatchHud();
    const title = hud.querySelector('#ot-hud-title');
    const count = hud.querySelector('#ot-hud-count');
    const fill = hud.querySelector('#ot-hud-fill');
    const actions = hud.querySelector('#ot-hud-actions');

    const pct = batchProgress.total > 0 ? Math.round((batchProgress.done / batchProgress.total) * 100) : 0;
    count.textContent = `${batchProgress.done} / ${batchProgress.total}`;
    fill.style.width = `${pct}%`;

    if (batchRunning) {
      hud.classList.add('visible');
      title.textContent = 'Translating page...';
      actions.innerHTML = `<button class="ot-hud-btn danger" id="ot-hud-stop">Stop</button>`;
      actions.querySelector('#ot-hud-stop')?.addEventListener('click', () => {
        batchCancelled = true;
        OT.showToast('Stopping batch translation...', 'info', 2000);
      });
    } else if (batchProgress.total > 0) {
      hud.classList.add('visible');
      title.textContent = batchCancelled
        ? 'Batch stopped'
        : batchProgress.errors > 0
          ? `Done (${batchProgress.errors} failed)`
          : 'Chapter translated!';
      actions.innerHTML = `
        <button class="ot-hud-btn" id="ot-hud-zip">Download ZIP</button>
        <button class="ot-hud-btn" id="ot-hud-hide">Dismiss</button>
      `;
      actions.querySelector('#ot-hud-zip')?.addEventListener('click', downloadAllAsZip);
      actions.querySelector('#ot-hud-hide')?.addEventListener('click', () => {
        hud.classList.remove('visible');
      });
    } else {
      hud.classList.remove('visible');
    }
  }

  async function loadCurrentSettings() {
    try {
      const res = await OT.sendMessage({ type: OT.MSG.GET_SETTINGS });
      if (res?.ok && res.settings) {
        settings = res.settings;
      }
    } catch {
      // Fallback defaults if background not reachable yet
    }
    return settings || {};
  }

  function isDomainDisabled() {
    const host = location.hostname.toLowerCase();
    return (settings?.disabledDomains || []).some((d) => host === d || host.endsWith(`.${d}`));
  }

  function isDomainAllowedByRule() {
    const host = location.hostname.toLowerCase();
    if (!host) return false;
    const matchHost = (d) => host === d || host.endsWith(`.${d}`);
    return (
      (settings?.enabledDomains || []).some(matchHost) ||
      (settings?.autoTranslateDomains || []).some(matchHost)
    );
  }

  function isPageEnabled() {
    if (pageEnabledOverride !== null) return pageEnabledOverride;
    if (tabAutoScrollEnabled) return true;
    if (isDomainDisabled()) return false;
    return isDomainAllowedByRule();
  }

  function setPageEnabled(enabled, { notify = false } = {}) {
    pageEnabledOverride = Boolean(enabled);
    if (!pageEnabledOverride) {
      batchCancelled = true;
      hoveredEl = null;
      if (hideToolbarTimer) {
        clearTimeout(hideToolbarTimer);
        hideToolbarTimer = null;
      }
      floatingToolbar?.classList.remove('visible');
      if (intersectionObserver) {
        intersectionObserver.disconnect();
        intersectionObserver = null;
      }
    } else {
      setupAutoTranslateObserver();
    }
    for (const state of items.values()) {
      if (state.overlayCanvas) positionOverlayForState(state);
    }
    if (notify) {
      OT.showToast(
        pageEnabledOverride ? 'OmniTorii enabled on this page' : 'OmniTorii paused on this page',
        'info',
        1600
      );
    }
  }

  function isAutoTranslateActive() {
    if (!isPageEnabled()) return false;
    if (tabAutoScrollEnabled) return true;
    if (settings?.autoTranslate) return true;
    const host = location.hostname.toLowerCase();
    return (settings?.autoTranslateDomains || []).some((d) => host === d || host.endsWith(`.${d}`));
  }

  const CHROME_CONTAINER_SELECTOR =
    'header, nav, footer, aside, [role="banner"], [role="navigation"], [role="complementary"], [role="contentinfo"]';
  const CHROME_CLASS_RE =
    /(?:^|[\s_-])(avatar|profile|user-?pic|pfp|icon|logo|badge|emoji|sticker|comment|comments|reply|sidebar|navbar|topbar|footer|header|widget|ad-?box|adsense|banner|promo|recommend|related|thumbnail|thumb|cover-?card|manga-?card)(?:$|[\s_-])/i;

  // Decorative backdrops: e.g. a title page's full-width banner that is the cover thumbnail
  // stretched and blurred/faded with CSS. Real comic pages are never blurred, faded or
  // blown up far beyond their native resolution.
  const MAX_UPSCALE = 2;
  function isDecorativeBackdrop(el) {
    const rect = el.getBoundingClientRect();
    const natW = el instanceof HTMLImageElement ? el.naturalWidth : el.width;
    const natH = el instanceof HTMLImageElement ? el.naturalHeight : el.height;
    if (natW > 0 && natH > 0 && (rect.width > natW * MAX_UPSCALE || rect.height > natH * MAX_UPSCALE)) {
      return true;
    }
    let cur = el;
    for (let depth = 0; cur && depth < 4; depth++, cur = cur.parentElement) {
      if (cur.tagName === 'BODY' || cur.tagName === 'HTML') break;
      let cs = null;
      try {
        cs = getComputedStyle(cur);
      } catch {
        cs = null;
      }
      if (!cs) continue;
      if (/blur\(/i.test(cs.filter || '') || /blur\(/i.test(cs.backdropFilter || '')) return true;
      const op = Number(cs.opacity);
      if (Number.isFinite(op) && op < 0.85) return true;
      if (depth === 0 && parseInt(cs.zIndex, 10) < 0) return true;
    }
    return false;
  }

  function isAutoScrollComicCandidate(el) {
    if (!isEligibleElement(el)) return false;
    if (isDecorativeBackdrop(el)) return false;

    const rect = el.getBoundingClientRect();
    let cs = null;
    try {
      cs = getComputedStyle(el);
    } catch {
      cs = null;
    }

    // Check if inside site chrome (header/nav/footer/sidebar/comments/cards)
    let inChromeContainer = Boolean(el.closest?.(CHROME_CONTAINER_SELECTOR));
    if (!inChromeContainer) {
      let cur = el.parentElement;
      for (let depth = 0; cur && depth < 4; depth++, cur = cur.parentElement) {
        const tag = cur.tagName;
        if (tag === 'BODY' || tag === 'HTML' || tag === 'MAIN' || tag === 'ARTICLE') break;
        const cls = typeof cur.className === 'string' ? cur.className : '';
        const id = cur.id || '';
        if (CHROME_CLASS_RE.test(`${cls} ${id}`)) {
          inChromeContainer = true;
          break;
        }
      }
    }

    // Detect circular avatar styling (border-radius >= 45% or >= 42% of min side on near-square box)
    let isCircular = false;
    if (cs) {
      const br = cs.borderRadius || '';
      const aspect = rect.width / Math.max(1, rect.height);
      if (aspect >= 0.75 && aspect <= 1.33) {
        if (br.includes('%')) {
          const pct = parseFloat(br);
          if (Number.isFinite(pct) && pct >= 45) isCircular = true;
        } else {
          const px = parseFloat(br);
          if (Number.isFinite(px) && px >= Math.min(rect.width, rect.height) * 0.42) isCircular = true;
        }
      }
    }

    return OT.isLikelyComicImage({
      rectW: rect.width,
      rectH: rect.height,
      naturalW: el instanceof HTMLImageElement ? el.naturalWidth : el.width,
      naturalH: el instanceof HTMLImageElement ? el.naturalHeight : el.height,
      src: el instanceof HTMLImageElement ? el.currentSrc || el.src : '',
      alt: el instanceof HTMLImageElement ? el.alt || '' : '',
      className: typeof el.className === 'string' ? el.className : '',
      id: el.id || '',
      inChromeContainer,
      isCircular,
      viewportW: window.innerWidth || 1200
    });
  }

  function isEligibleElement(el) {
    if (!el || !el.isConnected) return false;
    if (el.closest('#omnitorii-overlay-host, #omnitorii-ui-host, #omnitorii-editor-host')) return false;

    const minW = settings?.minImageWidth || 180;
    const minH = settings?.minImageHeight || 180;
    const rect = el.getBoundingClientRect();
    if (rect.width < minW || rect.height < minH) return false;

    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false;

    if (el instanceof HTMLImageElement) {
      if (!el.complete || el.naturalWidth < minW * 0.7 || el.naturalHeight < minH * 0.7) return false;
      return Boolean(el.currentSrc || el.src);
    }
    if (el instanceof HTMLCanvasElement) {
      return el.width >= minW && el.height >= minH;
    }
    return false;
  }

  function getOrCreateState(el) {
    let state = items.get(el);
    if (!state) {
      state = {
        el,
        status: 'idle',
        renderMode: 'overlay',
        sourceInfo: null,
        redrawnImg: null,
        regions: [], // Overlay regions (or manual touch-up boxes when redrawnImg is set)
        transcriptRegions: [], // Guided OCR/translation transcript for reference
        meta: null,
        overlayCanvas: null,
        peekingOriginal: false,
        errorMsg: ''
      };
      items.set(el, state);
      resizeObserver?.observe(el);
    }
    return state;
  }

  function getRenderedImageRect(el, sourceInfo) {
    const rect = el.getBoundingClientRect();
    let cs = null;
    try {
      cs = window.getComputedStyle(el);
    } catch {
      cs = null;
    }

    const bl = cs ? parseFloat(cs.borderLeftWidth) || 0 : 0;
    const bt = cs ? parseFloat(cs.borderTopWidth) || 0 : 0;
    const br = cs ? parseFloat(cs.borderRightWidth) || 0 : 0;
    const bb = cs ? parseFloat(cs.borderBottomWidth) || 0 : 0;
    const pl = cs ? parseFloat(cs.paddingLeft) || 0 : 0;
    const pt = cs ? parseFloat(cs.paddingTop) || 0 : 0;
    const pr = cs ? parseFloat(cs.paddingRight) || 0 : 0;
    const pb = cs ? parseFloat(cs.paddingBottom) || 0 : 0;

    let left = rect.left + bl + pl;
    let top = rect.top + bt + pt;
    let width = Math.max(0, rect.width - bl - br - pl - pr);
    let height = Math.max(0, rect.height - bt - bb - pt - pb);

    const fit = cs?.objectFit || '';
    const natW = sourceInfo?.fullWidth || el.naturalWidth || 0;
    const natH = sourceInfo?.fullHeight || el.naturalHeight || 0;
    if (natW > 0 && natH > 0 && width > 0 && height > 0 && (fit === 'contain' || fit === 'scale-down')) {
      const natRatio = natW / natH;
      const boxRatio = width / height;
      if (Math.abs(natRatio - boxRatio) > 0.002) {
        let drawW = width;
        let drawH = height;
        if (boxRatio > natRatio) {
          drawW = height * natRatio;
        } else {
          drawH = width / natRatio;
        }
        if (fit === 'scale-down') {
          drawW = Math.min(drawW, natW);
          drawH = Math.min(drawH, natH);
        }
        left += (width - drawW) * 0.5;
        top += (height - drawH) * 0.5;
        width = drawW;
        height = drawH;
      }
    }

    return { left, top, width, height, right: left + width, bottom: top + height };
  }

  function getOverlayHostOrigin() {
    const host = document.getElementById('omnitorii-overlay-host');
    if (host) {
      const hr = host.getBoundingClientRect();
      return { left: hr.left, top: hr.top };
    }
    return { left: -window.scrollX, top: -window.scrollY };
  }

  function positionOverlayForState(state) {
    if (!state.overlayCanvas) return;
    if (!state.el.isConnected) {
      state.overlayCanvas.remove();
      state.overlayCanvas = null;
      return;
    }
    const rect = getRenderedImageRect(state.el, state.sourceInfo);
    if (rect.width < 10 || rect.height < 10) {
      state.overlayCanvas.style.display = 'none';
      return;
    }
    const origin = getOverlayHostOrigin();
    state.overlayCanvas.style.display = 'block';
    state.overlayCanvas.style.left = `${rect.left - origin.left}px`;
    state.overlayCanvas.style.top = `${rect.top - origin.top}px`;
    state.overlayCanvas.style.width = `${rect.width}px`;
    state.overlayCanvas.style.height = `${rect.height}px`;
    state.overlayCanvas.style.opacity =
      isPageEnabled() && overlaysVisible && !state.peekingOriginal ? '1' : '0';
  }

  function positionToolbarForEl(el) {
    if (!floatingToolbar || !el || !el.isConnected) return;
    const state = items.get(el);
    const rect = getRenderedImageRect(el, state?.sourceInfo);
    if (rect.width < 40 || rect.height < 40) {
      floatingToolbar.classList.remove('visible');
      return;
    }
    const origin = getOverlayHostOrigin();
    const top = Math.max(4, rect.top - origin.top + 8);
    const rightEdge = rect.right - origin.left - 8;
    floatingToolbar.classList.add('visible');
    const tbW = floatingToolbar.offsetWidth || 120;
    const left = Math.max(rect.left - origin.left + 6, rightEdge - tbW);
    floatingToolbar.style.top = `${top}px`;
    floatingToolbar.style.left = `${left}px`;
  }

  function scheduleSyncPositions() {
    if (syncRaf) return;
    syncRaf = requestAnimationFrame(() => {
      syncRaf = null;
      for (const state of items.values()) {
        if (state.overlayCanvas) positionOverlayForState(state);
      }
      if (hoveredEl && floatingToolbar?.classList.contains('visible')) {
        positionToolbarForEl(hoveredEl);
      }
    });
  }

  function renderToolbarFor(el) {
    if (!el || !settings) return;
    ensureOverlayShadow();
    const state = getOrCreateState(el);

    if (state.status === 'translating') {
      floatingToolbar.innerHTML = `
        <span class="ot-status-pill">
          <span class="ot-spinner"></span>
          <span>Translating...</span>
        </span>
      `;
    } else if (state.status === 'done') {
      floatingToolbar.innerHTML = `
        <button class="ot-tbtn icon-only${state.peekingOriginal ? ' active' : ''}" data-act="peek" title="Compare Original / Translated">
          ${state.peekingOriginal ? 'Original' : 'Translated'}
        </button>
        <button class="ot-tbtn icon-only" data-act="edit" title="Open Visual Editor">Edit</button>
        <button class="ot-tbtn icon-only" data-act="retranslate" title="Re-translate (bypass cache)">↻</button>
        <button class="ot-tbtn icon-only" data-act="download" title="Download PNG">⬇</button>
        <button class="ot-tbtn icon-only danger" data-act="clear" title="Remove overlay">✕</button>
      `;
    } else if (state.status === 'error') {
      floatingToolbar.innerHTML = `
        <button class="ot-tbtn primary" data-act="translate" title="${OT.escapeHtml(state.errorMsg)}">
          ${TORII_ICON_SVG}<span>Retry</span>
        </button>
      `;
    } else {
      floatingToolbar.innerHTML = `
        <button class="ot-tbtn primary" data-act="translate" title="Translate image via OmniRoute">
          ${TORII_ICON_SVG}<span>Translate</span>
        </button>
      `;
    }

    floatingToolbar.querySelectorAll('[data-act]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const act = btn.dataset.act;
        if (act === 'translate') translateElement(el, { bypassCache: false });
        else if (act === 'retranslate') translateElement(el, { bypassCache: true });
        else if (act === 'peek') {
          state.peekingOriginal = !state.peekingOriginal;
          positionOverlayForState(state);
          renderToolbarFor(el);
        } else if (act === 'edit') {
          openEditorForState(state);
        } else if (act === 'download') {
          downloadSingleState(state);
        } else if (act === 'clear') {
          clearState(state);
          renderToolbarFor(el);
        }
      });
    });

    positionToolbarForEl(el);
  }

  function scheduleHideToolbar() {
    if (hideToolbarTimer) clearTimeout(hideToolbarTimer);
    hideToolbarTimer = setTimeout(() => {
      if (floatingToolbar) floatingToolbar.classList.remove('visible');
      hoveredEl = null;
    }, 240);
  }

  function renderOverlayForState(state) {
    ensureOverlayShadow();
    if (!state.overlayCanvas) {
      const c = document.createElement('canvas');
      c.className = 'ot-overlay-canvas';
      overlayLayer.appendChild(c);
      state.overlayCanvas = c;
    }

    const rect = getRenderedImageRect(state.el, state.sourceInfo);
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const targetW = Math.min(state.sourceInfo.fullWidth, Math.max(Math.round(rect.width * dpr), 600));
    const ratio = state.sourceInfo.fullHeight / state.sourceInfo.fullWidth;
    state.overlayCanvas.width = Math.max(1, targetW);
    state.overlayCanvas.height = Math.max(1, Math.round(targetW * ratio));

    // Composite the base image + cleaned bubbles + text onto ONE canvas so the viewport view is
    // 100% pixel-identical to the exported PNG with zero possibility of border/scroll drift!
    OT.renderTranslatedCanvas({
      sourceImg: state.sourceInfo.image,
      redrawnImg: state.redrawnImg,
      regions: state.regions,
      settings,
      canvas: state.overlayCanvas,
      includeBaseImage: true
    });

    positionOverlayForState(state);
  }

  function openEditorForState(state) {
    if (!state?.sourceInfo) return;
    OT.openEditorModal({
      sourceInfo: state.sourceInfo,
      redrawnImg: state.redrawnImg,
      regions: state.regions,
      settings,
      onSave: (updatedRegions) => {
        state.regions = updatedRegions;
        state.peekingOriginal = false;
        renderOverlayForState(state);
        OT.showToast('Updated translation overlay', 'success', 1800);
      }
    });
  }

  async function downloadSingleState(state) {
    if (!state?.sourceInfo) return;
    try {
      const blob = await OT.exportTranslatedPngBlob(
        state.sourceInfo,
        state.regions,
        settings,
        state.redrawnImg
      );
      OT.downloadBlob(blob, `omnitorii-page-${Date.now()}.png`);
    } catch (err) {
      OT.showToast(`Download failed: ${err.message}`, 'error');
    }
  }

  function clearState(state) {
    if (state.overlayCanvas) {
      state.overlayCanvas.remove();
      state.overlayCanvas = null;
    }
    state.status = 'idle';
    state.redrawnImg = null;
    state.regions = [];
    state.transcriptRegions = [];
    state.peekingOriginal = false;
    state.errorMsg = '';
  }

  async function translateElement(el, { bypassCache = false, silent = false } = {}) {
    if (!settings) await loadCurrentSettings();
    const state = getOrCreateState(el);
    if (state.status === 'translating') return false;

    state.status = 'translating';
    state.errorMsg = '';
    // Remember which picture this result belongs to (readers may reuse the same <img>)
    state.autoSrc = el instanceof HTMLImageElement ? el.currentSrc || el.src || '' : '';
    if (hoveredEl === el) renderToolbarFor(el);

    try {
      const sourceInfo = await OT.acquireUntaintedSource(el);
      state.sourceInfo = sourceInfo;

      const payload = OT.prepareSlicesPayload(sourceInfo, settings);
      const res = await OT.sendMessage({
        type: OT.MSG.TRANSLATE_IMAGE,
        ...payload,
        sourceUrl: el.currentSrc || el.src || location.href,
        // Reading position, so context memory follows reading order (not completion order)
        pageUrl: location.href.split('#')[0],
        pageOrder: Math.round(el.getBoundingClientRect().top + window.scrollY),
        bypassCache
      });

      if (!res?.ok) {
        throw new Error(res?.error || 'Translation request failed');
      }

      state.renderMode = res.renderMode || 'overlay';
      state.meta = res;
      state.peekingOriginal = false;

      if (state.renderMode === 'ai-redraw') {
        state.redrawnImg = res.unchanged
          ? null
          : await OT.stitchRedrawnSlices(sourceInfo, res.redrawnSlices);
        state.transcriptRegions = res.regions || [];
        // Keep manual touch-up boxes empty initially so text isn't statically drawn over AI artwork
        state.regions = [];
      } else {
        state.redrawnImg = null;
        state.regions = OT.filterEmptyHallucinatedRegions
          ? OT.filterEmptyHallucinatedRegions(sourceInfo, res.regions || [])
          : (res.regions || []);
        state.transcriptRegions = state.regions;
      }

      if (OT.ensureBundledFontsLoaded) {
        await OT.ensureBundledFontsLoaded();
      }
      state.status = 'done';
      if (state.redrawnImg || state.regions.length > 0) {
        renderOverlayForState(state);
      }
      if (hoveredEl === el) renderToolbarFor(el);

      if (!silent) {
        const cacheTag = res.cached ? ' (cached)' : '';
        if (state.renderMode === 'ai-redraw') {
          if (!state.redrawnImg) {
            OT.showToast('No translatable text detected — kept original image.', 'info', 2400);
          } else {
            OT.showToast(
              `AI Redrawn via ${res.modelUsed || 'OmniRoute'} in ${res.latencyMs || 0}ms${cacheTag}`,
              'success',
              2600
            );
          }
        } else if (state.regions.length === 0) {
          OT.showToast('No translatable text detected in this image.', 'info', 2400);
        } else {
          const detTag = res.detectorUsed === 'onnx' ? ' · ONNX' : '';
          OT.showToast(
            `Translated ${state.regions.length} block(s) via ${res.modelUsed || 'OmniRoute'}${detTag} in ${res.latencyMs || 0}ms${cacheTag}`,
            'success',
            2400
          );
        }
      }
      return true;
    } catch (err) {
      state.status = 'error';
      state.errorMsg = err?.message || 'Translation failed';
      if (hoveredEl === el) renderToolbarFor(el);
      if (!silent) {
        OT.showToast(state.errorMsg, 'error', 4600);
      }
      return false;
    }
  }

  function getEligibleElementsSorted() {
    const candidates = Array.from(document.querySelectorAll('img, canvas')).filter(isEligibleElement);
    candidates.sort((a, b) => {
      const ra = a.getBoundingClientRect();
      const rb = b.getBoundingClientRect();
      const dy = (ra.top + window.scrollY) - (rb.top + window.scrollY);
      if (Math.abs(dy) > 40) return dy;
      return (ra.left + window.scrollX) - (rb.left + window.scrollX);
    });
    return candidates;
  }

  async function translateAllOnPage() {
    if (batchRunning) {
      OT.showToast('Batch translation is already running', 'info', 2000);
      return;
    }
    if (!settings) await loadCurrentSettings();

    const targets = getEligibleElementsSorted().filter((el) => {
      if (isDecorativeBackdrop(el)) return false;
      const st = items.get(el);
      return !st || st.status !== 'done';
    });

    if (targets.length === 0) {
      OT.showToast('No untranslated qualifying images found on this page.', 'info', 2600);
      return;
    }

    batchRunning = true;
    batchCancelled = false;
    batchProgress = { done: 0, total: targets.length, errors: 0 };
    updateBatchHud();

    const concurrency = Math.min(4, Math.max(1, Number(settings.maxConcurrency) || 2));
    let cursor = 0;

    async function worker() {
      while (cursor < targets.length && !batchCancelled) {
        const el = targets[cursor++];
        if (!el.isConnected) {
          batchProgress.done++;
          updateBatchHud();
          continue;
        }
        const ok = await translateElement(el, { silent: true });
        batchProgress.done++;
        if (!ok) batchProgress.errors++;
        updateBatchHud();
      }
    }

    await Promise.all(Array.from({ length: Math.min(concurrency, targets.length) }, () => worker()));

    batchRunning = false;
    updateBatchHud();

    if (!batchCancelled) {
      OT.showToast(
        `Finished translating ${batchProgress.done - batchProgress.errors}/${batchProgress.total} images!`,
        batchProgress.errors > 0 ? 'info' : 'success',
        3200
      );
    }
  }

  async function downloadAllAsZip() {
    const doneStates = Array.from(items.values())
      .filter((s) => s.status === 'done' && s.sourceInfo && s.el.isConnected)
      .sort((a, b) => {
        const ra = a.el.getBoundingClientRect();
        const rb = b.el.getBoundingClientRect();
        return (ra.top + window.scrollY) - (rb.top + window.scrollY);
      });

    if (doneStates.length === 0) {
      OT.showToast('No translated images to export yet.', 'info', 2200);
      return;
    }

    OT.showToast(`Packaging ${doneStates.length} page(s) into ZIP...`, 'info', 2500);
    try {
      const files = [];
      for (let i = 0; i < doneStates.length; i++) {
        const blob = await OT.exportTranslatedPngBlob(
          doneStates[i].sourceInfo,
          doneStates[i].regions,
          settings,
          doneStates[i].redrawnImg
        );
        const buf = await blob.arrayBuffer();
        const num = String(i + 1).padStart(3, '0');
        files.push({ name: `page-${num}.png`, bytes: new Uint8Array(buf) });
      }
      const zipBlob = OT.buildZipBlob(files);
      const safeHost = location.hostname.replace(/[^a-z0-9.-]/gi, '_') || 'chapter';
      OT.downloadBlob(zipBlob, `omnitorii-${safeHost}-${Date.now()}.zip`);
      OT.showToast(`Downloaded ZIP with ${files.length} translated image(s)!`, 'success', 2600);
    } catch (err) {
      OT.showToast(`ZIP export failed: ${err.message}`, 'error');
    }
  }

  function toggleAllOverlays() {
    overlaysVisible = !overlaysVisible;
    for (const state of items.values()) {
      if (state.overlayCanvas) positionOverlayForState(state);
    }
    OT.showToast(overlaysVisible ? 'Showing translated overlays' : 'Showing original images', 'info', 1600);
    return overlaysVisible;
  }

  function clearAllOverlays() {
    batchCancelled = true;
    for (const state of items.values()) {
      clearState(state);
    }
    batchProgress = { done: 0, total: 0, errors: 0 };
    if (batchHud) batchHud.classList.remove('visible');
    OT.showToast('Cleared translated overlays on this page', 'info', 1800);
  }

  // Auto-translate scroll observer with concurrency-limited queue.
  //
  // Design notes (why this is not "observe candidates once, unobserve on hit"):
  // - Every <img>/<canvas> is observed, not only ones that already look like comic pages.
  //   Lazy-loaded pages are usually tiny / not loaded / placeholder src at setup time.
  // - Elements stay observed after intersecting; we track which are in/near the viewport
  //   so we can re-check them when they finish loading or their src changes.
  // - src/srcset swaps (data-src -> src lazy loading, readers reusing one <img>) are
  //   watched via attribute mutations, and stale overlays are reset.
  const AUTO_MARGIN_PX = 450;
  const AUTO_MAX_RETRIES = 2;
  const AUTO_RETRY_DELAY_MS = 4000;
  const nearViewportEls = new Set();
  let autoSweepTimer = null;

  function isNearViewport(el, marginPx = AUTO_MARGIN_PX) {
    const r = el.getBoundingClientRect();
    const vh = window.innerHeight || 900;
    return r.bottom >= -marginPx && r.top <= vh + marginPx;
  }

  function clearScrollQueue() {
    scrollQueue.length = 0;
    scrollQueuedSet.clear();
  }

  function getElementSrc(el) {
    if (el instanceof HTMLImageElement) return el.currentSrc || el.src || '';
    return '';
  }

  // Whether this element still needs (re)translation from the auto pipeline.
  function needsAutoTranslate(el) {
    const st = items.get(el);
    if (!st) return true;
    if (st.status === 'translating') return false;
    // Same element now shows a different picture -> drop stale result and redo it
    if (st.status !== 'idle' && el instanceof HTMLImageElement && st.autoSrc && st.autoSrc !== getElementSrc(el)) {
      clearState(st);
      st.autoRetries = 0;
      st.autoSrc = '';
      return true;
    }
    if (st.status === 'idle') return true;
    if (st.status === 'error') {
      return (st.autoRetries || 0) < AUTO_MAX_RETRIES && Date.now() - (st.autoErrorAt || 0) >= AUTO_RETRY_DELAY_MS;
    }
    return false; // done
  }

  function pumpScrollQueue() {
    if (!isAutoTranslateActive()) {
      clearScrollQueue();
      return;
    }
    const maxWorkers = Math.min(4, Math.max(1, Number(settings?.maxConcurrency) || 2));
    while (scrollActiveWorkers < maxWorkers && scrollQueue.length > 0) {
      const el = scrollQueue.shift();
      scrollQueuedSet.delete(el);
      if (!el || !el.isConnected) continue;
      // Not eligible / scrolled away: it stays observed, so it will be picked up again later.
      if (!isAutoScrollComicCandidate(el) || !needsAutoTranslate(el)) continue;
      if (!isNearViewport(el)) continue;

      scrollActiveWorkers++;
      translateElement(el, { silent: true })
        .then((ok) => {
          const st = items.get(el);
          if (!st) return;
          if (ok) {
            st.autoRetries = 0;
          } else {
            st.autoRetries = (st.autoRetries || 0) + 1;
            st.autoErrorAt = Date.now();
            if (st.autoRetries < AUTO_MAX_RETRIES) setTimeout(runAutoSweep, AUTO_RETRY_DELAY_MS + 50);
          }
        })
        .catch(() => {})
        .finally(() => {
          scrollActiveWorkers = Math.max(0, scrollActiveWorkers - 1);
          pumpScrollQueue();
          // src may have changed while we were translating
          scheduleAutoSweep(150);
        });
    }
  }

  function enqueueScrollCandidate(el) {
    if (!el || scrollQueuedSet.has(el)) return;
    if (!isAutoTranslateActive()) return;
    if (!isAutoScrollComicCandidate(el)) return;
    if (!isNearViewport(el)) return;
    if (!needsAutoTranslate(el)) return;
    scrollQueuedSet.add(el);
    scrollQueue.push(el);
    // Always prioritize pages closest to the top of the current viewport
    scrollQueue.sort((a, b) => Math.abs(a.getBoundingClientRect().top) - Math.abs(b.getBoundingClientRect().top));
    pumpScrollQueue();
  }

  function observeForAutoTranslate(el) {
    if (!intersectionObserver || !el || !el.isConnected) return;
    if (!(el instanceof HTMLImageElement || el instanceof HTMLCanvasElement)) return;
    if (el.closest('#omnitorii-overlay-host, #omnitorii-ui-host, #omnitorii-editor-host')) return;
    intersectionObserver.observe(el); // idempotent for an already-observed element
  }

  // Safety net: re-check everything currently near the viewport.
  function runAutoSweep() {
    autoSweepTimer = null;
    if (!isAutoTranslateActive()) return;
    for (const el of nearViewportEls) {
      if (!el.isConnected) {
        nearViewportEls.delete(el);
        continue;
      }
      enqueueScrollCandidate(el);
    }
  }

  function scheduleAutoSweep(delay = 250) {
    if (!intersectionObserver) return;
    if (autoSweepTimer) return; // throttle: a sweep is already pending
    autoSweepTimer = setTimeout(runAutoSweep, delay);
  }

  function setupAutoTranslateObserver() {
    if (intersectionObserver) {
      intersectionObserver.disconnect();
      intersectionObserver = null;
    }
    nearViewportEls.clear();
    if (!isAutoTranslateActive()) {
      clearScrollQueue();
      return;
    }

    intersectionObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const el = entry.target;
          if (entry.isIntersecting) {
            nearViewportEls.add(el);
            enqueueScrollCandidate(el);
          } else {
            nearViewportEls.delete(el);
          }
        }
      },
      { rootMargin: `${AUTO_MARGIN_PX}px 0px` }
    );

    for (const el of document.querySelectorAll('img, canvas')) {
      observeForAutoTranslate(el);
    }
  }

  function attachGlobalListeners() {
    resizeObserver = new ResizeObserver(() => scheduleSyncPositions());
    window.addEventListener('resize', scheduleSyncPositions, { passive: true });
    // Capture scroll inside nested scroll containers as well
    window.addEventListener('scroll', scheduleSyncPositions, { passive: true, capture: true });

    // Hover detection for floating Torii-style pill
    document.addEventListener(
      'mouseover',
      (e) => {
        if (!isPageEnabled() || !settings?.showHoverButton) return;
        const target = e.target;
        if (!(target instanceof HTMLImageElement || target instanceof HTMLCanvasElement)) return;
        if (!isEligibleElement(target)) return;

        if (hideToolbarTimer) {
          clearTimeout(hideToolbarTimer);
          hideToolbarTimer = null;
        }
        hoveredEl = target;
        renderToolbarFor(target);
      },
      { passive: true }
    );

    document.addEventListener(
      'mouseout',
      (e) => {
        if (!hoveredEl || e.target !== hoveredEl) return;
        scheduleHideToolbar();
      },
      { passive: true }
    );

    // Re-check pages when they finish loading (load does not bubble, so use capture)
    document.addEventListener(
      'load',
      (e) => {
        const el = e.target;
        if (!(el instanceof HTMLImageElement) || !isAutoTranslateActive()) return;
        observeForAutoTranslate(el);
        if (nearViewportEls.has(el) || isNearViewport(el)) enqueueScrollCandidate(el);
      },
      true
    );

    // Safety net after scrolling settles (covers sites that resize/swap images without events we see)
    window.addEventListener(
      'scroll',
      () => {
        if (isAutoTranslateActive()) scheduleAutoSweep(300);
      },
      { passive: true, capture: true }
    );

    // Watch for lazy-loaded manga/webtoon images appended on scroll, and src swaps
    const mo = new MutationObserver((mutations) => {
      if (!isAutoTranslateActive()) return;
      let touched = false;
      for (const mut of mutations) {
        if (mut.type === 'attributes') {
          const el = mut.target;
          if (el instanceof HTMLImageElement || el instanceof HTMLCanvasElement) {
            observeForAutoTranslate(el);
            touched = true;
          }
          continue;
        }
        for (const node of mut.addedNodes) {
          if (node.nodeType !== 1) continue;
          const els =
            node instanceof HTMLImageElement || node instanceof HTMLCanvasElement
              ? [node]
              : Array.from(node.querySelectorAll?.('img, canvas') || []);
          for (const el of els) {
            observeForAutoTranslate(el);
            touched = true;
          }
        }
      }
      if (touched) scheduleAutoSweep(200);
    });
    mo.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['src', 'srcset', 'width', 'height', 'style', 'class']
    });
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    (async () => {
      switch (msg?.type) {
        case OT.MSG.SETTINGS_UPDATED: {
          settings = msg.settings;
          // Respect updated persisted site rules across all open tabs on this domain
          if (location.hostname) {
            pageEnabledOverride = null;
          }
          if (!isPageEnabled()) {
            batchCancelled = true;
            hoveredEl = null;
            if (hideToolbarTimer) {
              clearTimeout(hideToolbarTimer);
              hideToolbarTimer = null;
            }
            floatingToolbar?.classList.remove('visible');
          }
          // Re-render existing overlays with new typography/cleaning preferences & site visibility
          for (const state of items.values()) {
            if (state.status === 'done' && state.sourceInfo) {
              renderOverlayForState(state);
            }
          }
          setupAutoTranslateObserver();
          return { ok: true };
        }

        case OT.MSG.CMD_SET_PAGE_ENABLED:
          setPageEnabled(Boolean(msg.enabled), { notify: Boolean(msg.notify) });
          return { ok: true, pageEnabled: isPageEnabled() };

        case OT.MSG.CMD_SET_TAB_AUTO_SCROLL:
          tabAutoScrollEnabled = Boolean(msg.enabled);
          if (tabAutoScrollEnabled && !isPageEnabled()) {
            pageEnabledOverride = true;
          }
          setupAutoTranslateObserver();
          return {
            ok: true,
            tabAutoScroll: tabAutoScrollEnabled,
            pageEnabled: isPageEnabled()
          };

        case OT.MSG.CMD_TRANSLATE_ALL:
          if (!isPageEnabled()) setPageEnabled(true);
          translateAllOnPage();
          return { ok: true, pageEnabled: true };

        case OT.MSG.CMD_STOP_BATCH:
          batchCancelled = true;
          return { ok: true };

        case OT.MSG.CMD_START_CROP:
          if (!isPageEnabled()) setPageEnabled(true);
          OT.startCropTool(async () => (settings || (await loadCurrentSettings())));
          return { ok: true, pageEnabled: true };

        case OT.MSG.CMD_TOGGLE_OVERLAYS:
          return { ok: true, overlaysVisible: toggleAllOverlays() };

        case OT.MSG.CMD_CLEAR_PAGE:
          clearAllOverlays();
          return { ok: true };

        case OT.MSG.CMD_DOWNLOAD_ZIP:
          downloadAllAsZip();
          return { ok: true };

        case OT.MSG.CMD_TRANSLATE_SRC: {
          if (!isPageEnabled()) setPageEnabled(true);
          const imgs = Array.from(document.querySelectorAll('img'));
          const match = imgs.find((i) => i.currentSrc === msg.srcUrl || i.src === msg.srcUrl);
          if (match) {
            translateElement(match, { bypassCache: false });
            return { ok: true };
          }
          OT.showToast('Could not locate clicked image on page. Try Crop & Translate.', 'info');
          return { ok: false };
        }

        case OT.MSG.CMD_GET_PAGE_STATUS: {
          const eligibleCount = getEligibleElementsSorted().length;
          let translatedCount = 0;
          let translatingCount = 0;
          for (const st of items.values()) {
            if (st.status === 'done' && st.el.isConnected) translatedCount++;
            if (st.status === 'translating') translatingCount++;
          }
          return {
            ok: true,
            hostname: location.hostname,
            pageEnabled: isPageEnabled(),
            tabAutoScroll: tabAutoScrollEnabled,
            autoScrollActive: isAutoTranslateActive(),
            eligibleCount,
            translatedCount,
            translatingCount,
            overlaysVisible,
            batchRunning
          };
        }

        default:
          return { ok: false };
      }
    })()
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  });

  async function init() {
    await loadCurrentSettings();
    try {
      const res = await OT.sendMessage({ type: OT.MSG.GET_TAB_AUTO_SCROLL, hostname: location.hostname });
      if (res?.ok) tabAutoScrollEnabled = Boolean(res.enabled);
    } catch {
      // Ignore if background unavailable
    }
    attachGlobalListeners();
    setupAutoTranslateObserver();
  }

  init();
  OT.controllerReady = true;
})();
