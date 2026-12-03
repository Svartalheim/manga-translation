(function () {
  if (globalThis.__OMNITORII__?.utilsReady) return;
  const OT = (globalThis.__OMNITORII__ = globalThis.__OMNITORII__ || {});

  OT.MSG = {
    GET_SETTINGS: 'OMNITORII_GET_SETTINGS',
    SAVE_SETTINGS: 'OMNITORII_SAVE_SETTINGS',
    TEST_CONNECTION: 'OMNITORII_TEST_CONNECTION',
    FETCH_MODELS: 'OMNITORII_FETCH_MODELS',
    FETCH_IMAGE_DATA_URL: 'OMNITORII_FETCH_IMAGE_DATA_URL',
    TRANSLATE_IMAGE: 'OMNITORII_TRANSLATE_IMAGE',
    CAPTURE_VISIBLE_TAB: 'OMNITORII_CAPTURE_VISIBLE_TAB',
    CLEAR_TAB_CONTEXT: 'OMNITORII_CLEAR_TAB_CONTEXT',
    GET_LOGS: 'OMNITORII_GET_LOGS',
    CLEAR_LOGS: 'OMNITORII_CLEAR_LOGS',
    OFFSCREEN_DETECT_BUBBLES: 'OMNITORII_OFFSCREEN_DETECT_BUBBLES',
    GET_TAB_AUTO_SCROLL: 'OMNITORII_GET_TAB_AUTO_SCROLL',
    SET_TAB_AUTO_SCROLL: 'OMNITORII_SET_TAB_AUTO_SCROLL',

    CMD_TRANSLATE_ALL: 'OMNITORII_CMD_TRANSLATE_ALL',
    CMD_STOP_BATCH: 'OMNITORII_CMD_STOP_BATCH',
    CMD_START_CROP: 'OMNITORII_CMD_START_CROP',
    CMD_TOGGLE_OVERLAYS: 'OMNITORII_CMD_TOGGLE_OVERLAYS',
    CMD_CLEAR_PAGE: 'OMNITORII_CMD_CLEAR_PAGE',
    CMD_DOWNLOAD_ZIP: 'OMNITORII_CMD_DOWNLOAD_ZIP',
    CMD_TRANSLATE_SRC: 'OMNITORII_CMD_TRANSLATE_SRC',
    CMD_GET_PAGE_STATUS: 'OMNITORII_CMD_GET_PAGE_STATUS',
    CMD_SET_PAGE_ENABLED: 'OMNITORII_CMD_SET_PAGE_ENABLED',
    CMD_SET_TAB_AUTO_SCROLL: 'OMNITORII_CMD_SET_TAB_AUTO_SCROLL',
    SETTINGS_UPDATED: 'OMNITORII_SETTINGS_UPDATED'
  };

  OT.sendMessage = function sendMessage(payload) {
    return new Promise((resolve, reject) => {
      try {
        chrome.runtime.sendMessage(payload, (response) => {
          if (chrome.runtime.lastError) {
            reject(new Error(chrome.runtime.lastError.message));
            return;
          }
          resolve(response);
        });
      } catch (err) {
        reject(err);
      }
    });
  };

  OT.clamp = function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
  };

  OT.hashString = function hashString(str) {
    let hash = 2166136261;
    for (let i = 0; i < str.length; i++) {
      hash ^= str.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0).toString(36);
  };

  OT.escapeHtml = function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  };

  OT.downloadBlob = function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      a.remove();
      URL.revokeObjectURL(url);
    }, 1000);
  };

  OT.dataUrlToUint8Array = function dataUrlToUint8Array(dataUrl) {
    const base64 = dataUrl.split(',')[1] || '';
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  };

  OT.getUiShadowRoot = function getUiShadowRoot() {
    let host = document.getElementById('omnitorii-ui-host');
    if (!host) {
      host = document.createElement('div');
      host.id = 'omnitorii-ui-host';
      document.documentElement.appendChild(host);
    }
    if (!host.shadowRoot) {
      const shadow = host.attachShadow({ mode: 'open' });
      const style = document.createElement('style');
      style.textContent = `
        :host {
          all: initial;
          font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
        }
        * { box-sizing: border-box; }
        .ot-toast-stack {
          position: fixed;
          bottom: 20px;
          left: 50%;
          transform: translateX(-50%);
          display: flex;
          flex-direction: column;
          gap: 8px;
          pointer-events: none;
          z-index: 2147483647;
        }
        .ot-toast {
          background: rgba(15, 23, 42, 0.94);
          color: #f8fafc;
          border: 1px solid rgba(148, 163, 184, 0.25);
          padding: 9px 16px;
          border-radius: 10px;
          font-size: 13px;
          font-weight: 500;
          box-shadow: 0 12px 30px rgba(0,0,0,0.35);
          backdrop-filter: blur(10px);
          max-width: 460px;
          text-align: center;
          transition: opacity 0.25s ease, transform 0.25s ease;
        }
        .ot-toast.error {
          background: rgba(127, 29, 29, 0.95);
          border-color: rgba(248, 113, 113, 0.45);
          color: #fee2e2;
        }
        .ot-toast.success {
          background: rgba(6, 78, 59, 0.95);
          border-color: rgba(52, 211, 153, 0.45);
          color: #d1fae5;
        }
      `;
      shadow.appendChild(style);
      const toastStack = document.createElement('div');
      toastStack.className = 'ot-toast-stack';
      toastStack.id = 'ot-toast-stack';
      shadow.appendChild(toastStack);
    }
    return host.shadowRoot;
  };

  OT.showToast = function showToast(message, type = 'info', durationMs = 3400) {
    const shadow = OT.getUiShadowRoot();
    const stack = shadow.getElementById('ot-toast-stack');
    if (!stack) return;
    const toast = document.createElement('div');
    toast.className = `ot-toast ${type}`;
    toast.textContent = message;
    stack.appendChild(toast);
    setTimeout(() => {
      toast.style.opacity = '0';
      toast.style.transform = 'translateY(6px)';
      setTimeout(() => toast.remove(), 260);
    }, durationMs);
  };

  const NON_COMIC_ASSET_RE =
    /(?:^|[\s/_.-])(avatar|gravatar|profile|pfp|user-?pic|icon|favicon|logo|badge|emoji|emote|smiley|sticker|spinner|loader|loading|placeholder|banner|advert|adsense|ad-?box|sponsor|promo|discord|patreon|ko-?fi|paypal|twitter|facebook|instagram|tiktok|thumb(?:nail)?|cover-?card|manga-?card)(?:$|[\s/_.-])/i;

  /**
   * Heuristic filter for auto-translate-on-scroll so it targets actual manga/webtoon
   * reader pages instead of site chrome (avatars, profile photos, icons, logos, ads, thumbnails).
   */
  OT.isLikelyComicImage = function isLikelyComicImage(info = {}) {
    const rectW = Number(info.rectW) || 0;
    const rectH = Number(info.rectH) || 0;
    const naturalW = Number(info.naturalW) || 0;
    const naturalH = Number(info.naturalH) || 0;
    const viewportW = Number(info.viewportW) || 1200;

    if (info.inChromeContainer) return false;
    if (info.isCircular) return false;

    const src = String(info.src || '');
    const cleanSrc = src.split(/[?#]/)[0].toLowerCase();
    if (cleanSrc.endsWith('.svg') || cleanSrc.endsWith('.ico')) return false;

    const metaText = `${src} ${info.alt || ''} ${info.className || ''} ${info.id || ''}`;
    if (NON_COMIC_ASSET_RE.test(metaText)) return false;

    const minRenderedW = Math.min(260, Math.max(180, Math.round(viewportW * 0.35)));
    const minRenderedH = 260;
    if (rectW < minRenderedW || rectH < minRenderedH) return false;

    if (naturalW > 0 && naturalH > 0 && (naturalW < 240 || naturalH < 240)) {
      return false;
    }

    const aspect = rectW / Math.max(1, rectH);
    // Reject wide leaderboard/ad banners
    if (aspect > 3.2 && rectH < 300) return false;
    // Reject small square avatars / recommendation cards
    if (Math.max(rectW, rectH) < 340 && aspect >= 0.75 && aspect <= 1.33) return false;

    return true;
  };

  OT.utilsReady = true;
})();
