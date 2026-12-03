import { MSG } from '../shared/constants.js';
import {
  appendLog,
  clearLogs,
  getActiveProfile,
  loadLogs,
  loadSettings,
  normalizeProfile,
  saveSettings
} from '../shared/storage.js';
import {
  deduplicateRegions,
  mapSliceRegionToFullImage
} from '../shared/response-parser.js';
import {
  fetchOmniRouteModels,
  redrawImageSlice,
  translateImageSlice
} from '../shared/omniroute-client.js';

// Per-tab rolling context memory for consistent names/terms across manga pages
const tabContextMap = new Map();
// Per-tab auto-translate-on-scroll state, scoped to the site it was turned on for.
// Stored as { [tabId]: hostname } in chrome.storage.session (survives SW sleep & chapter nav).
// If the tab navigates to a different site (e.g. Google Images), the toggle no longer applies
// and is cleared, so it can't trigger translation of every image there.
const TAB_AUTO_SCROLL_KEY = 'omnitorii_tab_auto_scroll_v2';
const tabAutoScrollMemory = new Map(); // tabId -> normalized hostname

function normalizeHost(host) {
  return String(host || '').toLowerCase().replace(/^www\./, '');
}

function hostFromUrl(url) {
  try {
    const u = new URL(url);
    return /^https?:$/.test(u.protocol) ? normalizeHost(u.hostname) : '';
  } catch {
    return '';
  }
}

async function loadTabAutoScrollMap() {
  try {
    if (chrome.storage?.session) {
      const data = await chrome.storage.session.get(TAB_AUTO_SCROLL_KEY);
      const obj = data?.[TAB_AUTO_SCROLL_KEY];
      tabAutoScrollMemory.clear();
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        for (const [id, host] of Object.entries(obj)) {
          const tabId = Number(id);
          if (Number.isInteger(tabId) && typeof host === 'string' && host) {
            tabAutoScrollMemory.set(tabId, host);
          }
        }
      }
    }
  } catch {
    // Fallback to in-memory map
  }
  return tabAutoScrollMemory;
}

async function saveTabAutoScrollMap(map) {
  try {
    if (chrome.storage?.session) {
      await chrome.storage.session.set({ [TAB_AUTO_SCROLL_KEY]: Object.fromEntries(map) });
    }
  } catch {
    // Ignore storage.session errors
  }
}

async function resolveTabHost(tabId, explicitHost, sender) {
  if (explicitHost) return normalizeHost(explicitHost);
  if (sender?.tab?.id === tabId && sender.tab.url) return hostFromUrl(sender.tab.url);
  try {
    const tab = await chrome.tabs.get(tabId);
    return hostFromUrl(tab?.url || tab?.pendingUrl || '');
  } catch {
    return '';
  }
}

// Returns true only if auto-scroll is on for this tab AND the tab is still on the same site.
async function getTabAutoScroll(tabId, currentHost) {
  if (!Number.isInteger(tabId)) return false;
  const map = await loadTabAutoScrollMap();
  const savedHost = map.get(tabId);
  if (!savedHost) return false;
  const host = normalizeHost(currentHost);
  if (!host) return false;
  if (host !== savedHost) {
    // Tab moved to another site: drop the stale toggle
    map.delete(tabId);
    await saveTabAutoScrollMap(map);
    return false;
  }
  return true;
}

async function setTabAutoScroll(tabId, enabled, host) {
  if (!Number.isInteger(tabId)) return false;
  const map = await loadTabAutoScrollMap();
  const normalized = normalizeHost(host);
  if (enabled && normalized) map.set(tabId, normalized);
  else map.delete(tabId);
  await saveTabAutoScrollMap(map);
  return map.has(tabId);
}

if (chrome.tabs?.onRemoved) {
  chrome.tabs.onRemoved.addListener((tabId) => {
    tabContextMap.delete(tabId);
    setTabAutoScroll(tabId, false).catch(() => {});
  });
}

// Clear the toggle as soon as the tab navigates to a different site
if (chrome.tabs?.onUpdated) {
  chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
    if (!changeInfo.url) return;
    (async () => {
      const map = await loadTabAutoScrollMap();
      const savedHost = map.get(tabId);
      if (!savedHost) return;
      if (hostFromUrl(changeInfo.url) !== savedHost) {
        map.delete(tabId);
        await saveTabAutoScrollMap(map);
      }
    })().catch(() => {});
  });
}

// Session translation cache (bounded LRU-like Map)
const translationCache = new Map();
const MAX_CACHE_ENTRIES = 120;

const CONTENT_SCRIPT_FILES = [
  'content/utils.js',
  'content/zip-builder.js',
  'content/bubble-cleaner.js',
  'content/image-processor.js',
  'content/editor-modal.js',
  'content/crop-tool.js',
  'content/content.js'
];

function setupContextMenus() {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: 'omnitorii-translate-image',
      title: 'OmniTorii: Translate this image',
      contexts: ['image']
    });
    chrome.contextMenus.create({
      id: 'omnitorii-crop-translate',
      title: 'OmniTorii: Crop & translate screen area',
      contexts: ['all']
    });
    chrome.contextMenus.create({
      id: 'omnitorii-translate-all',
      title: 'OmniTorii: Translate all images on page',
      contexts: ['all']
    });
  });
}

chrome.runtime.onInstalled.addListener(() => {
  setupContextMenus();
});

chrome.runtime.onStartup.addListener(() => {
  setupContextMenus();
});

chrome.tabs.onRemoved.addListener((tabId) => {
  tabContextMap.delete(tabId);
});

async function ensureContentScriptAndSend(tabId, message) {
  try {
    return await chrome.tabs.sendMessage(tabId, message);
  } catch {
    // Inject content scripts dynamically if the tab was already open before install/reload
    await chrome.scripting.insertCSS({
      target: { tabId },
      files: ['content/content.css']
    });
    await chrome.scripting.executeScript({
      target: { tabId },
      files: CONTENT_SCRIPT_FILES
    });
    return await chrome.tabs.sendMessage(tabId, message);
  }
}

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (!tab?.id) return;
  try {
    if (info.menuItemId === 'omnitorii-translate-image') {
      await ensureContentScriptAndSend(tab.id, {
        type: MSG.CMD_TRANSLATE_SRC,
        srcUrl: info.srcUrl
      });
    } else if (info.menuItemId === 'omnitorii-crop-translate') {
      await ensureContentScriptAndSend(tab.id, { type: MSG.CMD_START_CROP });
    } else if (info.menuItemId === 'omnitorii-translate-all') {
      await ensureContentScriptAndSend(tab.id, { type: MSG.CMD_TRANSLATE_ALL });
    }
  } catch (err) {
    console.warn('[OmniTorii] Context menu dispatch failed:', err);
  }
});

chrome.commands.onCommand.addListener(async (command) => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) return;
  try {
    if (command === 'crop-translate') {
      await ensureContentScriptAndSend(tab.id, { type: MSG.CMD_START_CROP });
    } else if (command === 'translate-all') {
      await ensureContentScriptAndSend(tab.id, { type: MSG.CMD_TRANSLATE_ALL });
    } else if (command === 'toggle-overlays') {
      await ensureContentScriptAndSend(tab.id, { type: MSG.CMD_TOGGLE_OVERLAYS });
    }
  } catch (err) {
    console.warn('[OmniTorii] Shortcut dispatch failed:', err);
  }
});

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

async function fetchImageAsDataUrl(url) {
  if (!url || typeof url !== 'string') {
    throw new Error('Missing image URL');
  }
  if (url.startsWith('data:image/')) {
    return { dataUrl: url, mimeType: url.slice(5, url.indexOf(';')) || 'image/png' };
  }

  let response;
  try {
    response = await fetch(url, { credentials: 'include' });
  } catch {
    response = await fetch(url, { credentials: 'omit' });
  }

  if (!response.ok) {
    throw new Error(`Failed to fetch image (HTTP ${response.status})`);
  }

  const contentType = response.headers.get('content-type') || 'image/jpeg';
  const mimeType = contentType.split(';')[0].trim() || 'image/jpeg';
  const buffer = await response.arrayBuffer();
  if (buffer.byteLength === 0) {
    throw new Error('Fetched image was empty');
  }
  const base64 = arrayBufferToBase64(buffer);
  return {
    dataUrl: `data:${mimeType};base64,${base64}`,
    mimeType
  };
}

function getCacheKey(imageKey, settings, profile, renderMode) {
  return [
    imageKey,
    profile.id,
    renderMode,
    profile.visionModel,
    profile.useTwoStage ? profile.translationModel : '',
    renderMode === 'ai-redraw' ? profile.imageEditModel : '',
    renderMode === 'ai-redraw' ? (profile.guidedRedraw ? 'g1' : 'g0') : '',
    settings.useOnnxDetector !== false ? 'onnx1' : 'onnx0',
    settings.sourceLang,
    settings.targetLang,
    settings.translationStyle,
    settings.translateSfx ? 'sfx1' : 'sfx0',
    settings.keepHonorifics ? 'hon1' : 'hon0'
  ].join('|');
}

let creatingOffscreenPromise = null;

async function ensureOffscreenDocument() {
  const offscreenUrl = chrome.runtime.getURL('offscreen/onnx-detector.html');
  if (typeof chrome.runtime.getContexts === 'function') {
    const existing = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [offscreenUrl]
    });
    if (existing.length > 0) return;
  } else if (typeof clients?.matchAll === 'function') {
    const matched = await clients.matchAll();
    if (matched.some((c) => c.url === offscreenUrl)) return;
  }

  if (creatingOffscreenPromise) {
    await creatingOffscreenPromise;
    return;
  }

  creatingOffscreenPromise = chrome.offscreen.createDocument({
    url: 'offscreen/onnx-detector.html',
    reasons: ['WORKERS'],
    justification: 'Run local ONNX Runtime WebAssembly manga speech bubble and text detection'
  });

  try {
    await creatingOffscreenPromise;
  } finally {
    creatingOffscreenPromise = null;
  }
}

async function detectSliceWithOnnx(imageDataUrl, quality = 0.88) {
  if (!chrome.offscreen || !imageDataUrl) return null;
  try {
    await ensureOffscreenDocument();
    const res = await chrome.runtime.sendMessage({
      target: 'offscreen',
      type: MSG.OFFSCREEN_DETECT_BUBBLES,
      imageDataUrl,
      quality
    });
    return res?.ok ? res : null;
  } catch {
    return null;
  }
}

function setCacheEntry(key, value) {
  if (translationCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = translationCache.keys().next().value;
    if (oldestKey) translationCache.delete(oldestKey);
  }
  translationCache.set(key, value);
}

function updateTabContext(tabId, regions, maxPages = 5) {
  if (!tabId || !Array.isArray(regions) || regions.length === 0) return;
  const lines = regions
    .filter((r) => r.original && r.translation)
    .slice(0, 14)
    .map((r) => `${r.original.slice(0, 45)} => ${r.translation.slice(0, 60)}`);
  if (lines.length === 0) return;

  const history = tabContextMap.get(tabId) || [];
  history.push({ ts: Date.now(), lines });
  while (history.length > Math.max(1, maxPages)) {
    history.shift();
  }
  tabContextMap.set(tabId, history);
}

async function runWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;

  async function next() {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await worker(items[idx], idx);
    }
  }

  const workers = Array.from({ length: Math.min(limit, items.length) }, () => next());
  await Promise.all(workers);
  return results;
}

async function handleTranslateImage(message, sender) {
  const started = Date.now();
  const settings = await loadSettings();
  const profile = getActiveProfile(settings);
  const tabId = sender?.tab?.id;

  const slices = Array.isArray(message.slices) && message.slices.length > 0
    ? message.slices
    : message.imageDataUrl
      ? [{
          dataUrl: message.imageDataUrl,
          width: message.fullWidth || 1000,
          height: message.fullHeight || 1000,
          y: 0,
          sliceHeight: message.fullHeight || 1000
        }]
      : [];

  if (slices.length === 0) {
    throw new Error('No image data provided for translation');
  }

  const fullHeight = message.fullHeight || slices[0].sliceHeight || slices[0].height || 1000;
  const renderMode = message.renderModeOverride || profile.renderMode || 'overlay';
  const cacheKey = message.imageKey ? getCacheKey(message.imageKey, settings, profile, renderMode) : null;

  if (cacheKey && !message.bypassCache && translationCache.has(cacheKey)) {
    const cached = translationCache.get(cacheKey);
    return {
      ok: true,
      ...cached,
      cached: true
    };
  }

  const contextHistory = tabId && settings.useContextMemory
    ? tabContextMap.get(tabId) || []
    : [];

  let hostname = '';
  try {
    hostname = sender?.tab?.url ? new URL(sender.tab.url).hostname : '';
  } catch {
    hostname = '';
  }

  try {
    const sliceConcurrency = Math.min(2, settings.maxConcurrency || 2);

    if (renderMode === 'ai-redraw') {
      const sliceResults = await runWithConcurrency(slices, sliceConcurrency, async (slice, idx) => {
        const res = await redrawImageSlice({
          profile,
          settings,
          imageDataUrl: slice.dataUrl,
          imageWidth: slice.width,
          imageHeight: slice.height,
          sliceIndex: idx,
          sliceTotal: slices.length,
          contextHistory
        });

        const mappedRegions =
          slices.length > 1 && res.regions?.length
            ? res.regions.map((r) =>
                mapSliceRegionToFullImage(
                  r,
                  { y: slice.y, height: slice.sliceHeight },
                  fullHeight
                )
              )
            : res.regions || [];

        return {
          ...res,
          y: slice.y,
          sliceHeight: slice.sliceHeight,
          regions: mappedRegions
        };
      });

      const combinedRaw = sliceResults.flatMap((r) => r.regions || []);
      const finalRegions = slices.length > 1
        ? deduplicateRegions(combinedRaw)
        : combinedRaw.map((r, i) => ({ ...r, id: i + 1 }));

      const redrawnSlices = sliceResults.map((r) => ({
        y: r.y,
        sliceHeight: r.sliceHeight,
        dataUrl: r.redrawnDataUrl || null,
        unchanged: Boolean(r.unchanged)
      }));

      const anyRedrawn = redrawnSlices.some((s) => s.dataUrl && !s.unchanged);
      const modelUsed = sliceResults[0]?.modelUsed || profile.imageEditModel;
      const mode = sliceResults[0]?.mode || 'ai-redraw';
      const latencyMs = Date.now() - started;

      if (tabId && settings.useContextMemory && finalRegions.length > 0) {
        updateTabContext(tabId, finalRegions, settings.contextWindowPages || 5);
      }

      const payload = {
        renderMode: 'ai-redraw',
        redrawnSlices,
        unchanged: !anyRedrawn,
        regions: finalRegions,
        modelUsed,
        mode,
        sliceCount: slices.length,
        latencyMs,
        cached: false
      };

      if (cacheKey) {
        setCacheEntry(cacheKey, payload);
      }

      await appendLog({
        ok: true,
        hostname,
        profileName: profile.name,
        modelUsed,
        mode,
        targetLang: settings.targetLang,
        regionCount: finalRegions.length || (anyRedrawn ? 'AI' : 0),
        sliceCount: slices.length,
        latencyMs
      });

      return { ok: true, ...payload };
    }

    let usedOnnx = false;
    const sliceResults = await runWithConcurrency(slices, sliceConcurrency, async (slice, idx) => {
      let anchors = Array.isArray(slice.anchors) ? slice.anchors : [];
      let annotatedDataUrl = slice.annotatedDataUrl || null;

      if (settings.useOnnxDetector !== false) {
        const onnxRes = await detectSliceWithOnnx(slice.dataUrl, settings.imageQuality || 0.88);
        if (onnxRes?.ok) {
          anchors = Array.isArray(onnxRes.anchors) ? onnxRes.anchors : [];
          annotatedDataUrl = onnxRes.annotatedDataUrl || null;
          usedOnnx = true;
        }
      }

      const res = await translateImageSlice({
        profile,
        settings,
        imageDataUrl: slice.dataUrl,
        annotatedDataUrl,
        anchors,
        imageWidth: slice.width,
        imageHeight: slice.height,
        sliceIndex: idx,
        sliceTotal: slices.length,
        contextHistory
      });

      const mappedRegions = slices.length > 1
        ? res.regions.map((r) =>
            mapSliceRegionToFullImage(
              r,
              { y: slice.y, height: slice.sliceHeight },
              fullHeight
            )
          )
        : res.regions;

      return { ...res, regions: mappedRegions };
    });

    const combinedRaw = sliceResults.flatMap((r) => r.regions);
    const finalRegions = slices.length > 1
      ? deduplicateRegions(combinedRaw)
      : combinedRaw.map((r, i) => ({ ...r, id: i + 1 }));

    const modelUsed = sliceResults[0]?.modelUsed || profile.visionModel;
    const mode = sliceResults[0]?.mode || 'single-pass';
    const detectorUsed = usedOnnx ? 'onnx' : 'heuristic';
    const latencyMs = Date.now() - started;

    if (tabId && settings.useContextMemory) {
      updateTabContext(tabId, finalRegions, settings.contextWindowPages || 5);
    }

    const payload = {
      renderMode: 'overlay',
      regions: finalRegions,
      modelUsed,
      mode,
      detectorUsed,
      sliceCount: slices.length,
      latencyMs,
      cached: false
    };

    if (cacheKey) {
      setCacheEntry(cacheKey, payload);
    }

    await appendLog({
      ok: true,
      hostname,
      profileName: profile.name,
      modelUsed,
      mode,
      targetLang: settings.targetLang,
      regionCount: finalRegions.length,
      sliceCount: slices.length,
      latencyMs
    });

    return { ok: true, ...payload };
  } catch (err) {
    await appendLog({
      ok: false,
      hostname,
      profileName: profile.name,
      modelUsed: renderMode === 'ai-redraw' ? profile.imageEditModel : profile.visionModel,
      mode: renderMode,
      targetLang: settings.targetLang,
      error: err.message,
      latencyMs: Date.now() - started
    });
    throw err;
  }
}

async function broadcastSettingsUpdated(settings) {
  try {
    const tabs = await chrome.tabs.query({});
    await Promise.allSettled(
      tabs
        .filter((t) => t.id && /^https?:|^file:/i.test(t.url || ''))
        .map((t) =>
          chrome.tabs.sendMessage(t.id, {
            type: MSG.SETTINGS_UPDATED,
            settings
          })
        )
    );
  } catch {
    // Ignore tabs without content scripts
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.target === 'offscreen') return false;
  (async () => {
    switch (message?.type) {
      case MSG.GET_SETTINGS: {
        const settings = await loadSettings();
        return { ok: true, settings, activeProfile: getActiveProfile(settings) };
      }

      case MSG.SAVE_SETTINGS: {
        const settings = await saveSettings(message.settings || {});
        await broadcastSettingsUpdated(settings);
        return { ok: true, settings, activeProfile: getActiveProfile(settings) };
      }

      case MSG.TEST_CONNECTION:
      case MSG.FETCH_MODELS: {
        const settings = await loadSettings();
        const targetProfile = message.profile
          ? normalizeProfile(message.profile)
          : getActiveProfile(settings);
        const result = await fetchOmniRouteModels(targetProfile);

        // Cache models list under this profile ID
        const cachedModels = {
          ...(settings.cachedModels || {}),
          [targetProfile.id]: {
            fetchedAt: Date.now(),
            models: result.models
          }
        };
        await saveSettings({ cachedModels });
        return result;
      }

      case MSG.FETCH_IMAGE_DATA_URL: {
        const result = await fetchImageAsDataUrl(message.url);
        return { ok: true, ...result };
      }

      case MSG.CAPTURE_VISIBLE_TAB: {
        const windowId = sender?.tab?.windowId ?? chrome.windows.WINDOW_ID_CURRENT;
        const dataUrl = await chrome.tabs.captureVisibleTab(windowId, { format: 'png' });
        return { ok: true, dataUrl };
      }

      case MSG.TRANSLATE_IMAGE: {
        return await handleTranslateImage(message, sender);
      }

      case MSG.CLEAR_TAB_CONTEXT: {
        const tabId = message.tabId || sender?.tab?.id;
        if (tabId) tabContextMap.delete(tabId);
        translationCache.clear();
        return { ok: true };
      }

      case MSG.GET_LOGS: {
        const logs = await loadLogs();
        return { ok: true, logs };
      }

      case MSG.CLEAR_LOGS: {
        await clearLogs();
        return { ok: true };
      }

      case MSG.GET_TAB_AUTO_SCROLL: {
        const tabId = message.tabId ?? sender?.tab?.id;
        const host = await resolveTabHost(tabId, message.hostname, sender);
        const enabled = await getTabAutoScroll(tabId, host);
        return { ok: true, enabled };
      }

      case MSG.SET_TAB_AUTO_SCROLL: {
        const tabId = message.tabId ?? sender?.tab?.id;
        const host = Number.isInteger(tabId) ? await resolveTabHost(tabId, message.hostname, sender) : '';
        const enabled = await setTabAutoScroll(tabId, Boolean(message.enabled), host);
        if (Number.isInteger(tabId)) {
          await ensureContentScriptAndSend(tabId, {
            type: MSG.CMD_SET_TAB_AUTO_SCROLL,
            enabled
          }).catch(() => {});
        }
        return { ok: true, enabled };
      }

      default:
        return { ok: false, error: `Unknown message type: ${message?.type}` };
    }
  })()
    .then((res) => sendResponse(res))
    .catch((err) => {
      sendResponse({ ok: false, error: err?.message || String(err) });
    });

  return true; // Keep message channel open for async response
});
