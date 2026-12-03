import {
  MSG,
  SOURCE_LANGUAGES,
  TARGET_LANGUAGES,
  TRANSLATION_STYLES
} from '../shared/constants.js';
import { getActiveProfile } from '../shared/storage.js';

let settings = null;
let currentTab = null;
let currentHostname = '';
let currentTabAutoScroll = false;

const $ = (id) => document.getElementById(id);

function showBanner(text, kind = 'info') {
  const el = $('status-banner');
  el.textContent = text;
  el.className = `banner ${kind}`;
  el.hidden = false;
}

function setConnState(state, label) {
  const dot = $('conn-dot');
  dot.className = `dot ${state}`;
  $('conn-label').textContent = label;
}

async function sendBg(payload) {
  return await chrome.runtime.sendMessage(payload);
}

async function sendToActiveTab(message) {
  if (!currentTab?.id) {
    throw new Error('No active browser tab');
  }
  try {
    return await chrome.tabs.sendMessage(currentTab.id, message);
  } catch {
    // Inject content scripts on demand if tab was opened before extension install
    await chrome.scripting.insertCSS({
      target: { tabId: currentTab.id },
      files: ['content/content.css']
    });
    await chrome.scripting.executeScript({
      target: { tabId: currentTab.id },
      files: [
        'content/utils.js',
        'content/zip-builder.js',
        'content/bubble-cleaner.js',
        'content/image-processor.js',
        'content/editor-modal.js',
        'content/crop-tool.js',
        'content/content.js'
      ]
    });
    return await chrome.tabs.sendMessage(currentTab.id, message);
  }
}

function populateStaticDropdowns() {
  const srcSel = $('source-lang');
  srcSel.innerHTML = SOURCE_LANGUAGES.map(
    (l) => `<option value="${l.value}">${l.label}</option>`
  ).join('');

  const tgtSel = $('target-lang');
  tgtSel.innerHTML = TARGET_LANGUAGES.map(
    (l) => `<option value="${l}">${l}</option>`
  ).join('');

  const styleSel = $('style-select');
  styleSel.innerHTML = Object.entries(TRANSLATION_STYLES)
    .map(([k, v]) => `<option value="${k}">${v.label}</option>`)
    .join('');
}

function isLikelyImageEditModel(modelId) {
  const m = String(modelId || '').toLowerCase();
  if (!m || m === 'auto') return true;
  return /image|banana|flux|kontext|dall-e|imagen|seedream|ideogram|recraft|gpt-image|edit|redraw/i.test(m);
}

function populateModelsDatalist(profile) {
  const dl = $('model-datalist');
  const isGemini = profile.providerType === 'gemini-aistudio' || profile.providerType === 'vertex-express';
  const cached = settings?.cachedModels?.[profile.id]?.models || [];
  const isAiRedraw = profile.renderMode !== 'overlay';
  const suggested = isAiRedraw
    ? isGemini
      ? ['gemini-2.5-flash-image', 'gemini-3-pro-image-preview']
      : ['gemini-2.5-flash-image', 'gemini-3-pro-image-preview', 'Nano-Banana2', 'gpt-image-1', 'auto']
    : isGemini
      ? ['gemini-2.5-flash', 'gemini-2.5-pro', 'gemini-2.5-flash-lite']
      : ['auto'];
  const orderedCached = isAiRedraw
    ? [
        ...cached.filter((m) => isLikelyImageEditModel(m)),
        ...cached.filter((m) => !isLikelyImageEditModel(m))
      ]
    : cached;
  const activeVal = isAiRedraw ? profile.imageEditModel : profile.visionModel;
  const list = [...new Set([activeVal, ...orderedCached, ...suggested].filter(Boolean))];
  dl.innerHTML = list.map((m) => `<option value="${m}"></option>`).join('');
}

function syncUiFromSettings() {
  const profile = getActiveProfile(settings);
  const isAiRedraw = profile.renderMode !== 'overlay';
  const isVertex = profile.providerType === 'vertex-express';
  const isGemini = isVertex || profile.providerType === 'gemini-aistudio';

  $('mode-ai-redraw').classList.toggle('active', isAiRedraw);
  $('mode-overlay').classList.toggle('active', !isAiRedraw);
  $('model-input-label').textContent = isAiRedraw
    ? 'Image Edit Model / Combo'
    : isGemini
      ? 'Gemini Vision Model'
      : 'Vision Model / Combo';
  $('model-input').placeholder = isAiRedraw
    ? 'gemini-2.5-flash-image'
    : isGemini
      ? 'gemini-2.5-flash'
      : 'auto';
  $('row-guided-redraw').style.display = isAiRedraw ? 'flex' : 'none';
  $('chk-guided').checked = profile.guidedRedraw !== false;

  const profSel = $('profile-select');
  profSel.innerHTML = settings.profiles
    .map((p) => `<option value="${p.id}">${p.name}</option>`)
    .join('');
  profSel.value = profile.id;

  $('profile-url-label').textContent = isVertex
    ? 'Vertex AI Express (AQ.*)'
    : isGemini
      ? 'Google AI Studio (Gemini API)'
      : profile.baseUrl;
  $('model-input').value = isAiRedraw
    ? profile.imageEditModel || 'gemini-2.5-flash-image'
    : profile.visionModel || (isGemini ? 'gemini-2.5-flash' : 'auto');
  populateModelsDatalist(profile);

  $('source-lang').value = settings.sourceLang || 'auto';
  if (!TARGET_LANGUAGES.includes(settings.targetLang)) {
    const opt = document.createElement('option');
    opt.value = settings.targetLang;
    opt.textContent = settings.targetLang;
    $('target-lang').appendChild(opt);
  }
  $('target-lang').value = settings.targetLang || 'English';
  $('style-select').value = settings.translationStyle || 'manga';

  $('chk-hover').checked = settings.showHoverButton !== false;
  $('chk-sfx').checked = settings.translateSfx !== false;
  syncAutoScrollPill();
}

function getEffectiveAutoScrollMode() {
  if (currentHostname && matchesDomainList(currentHostname, settings?.autoTranslateDomains)) {
    return 'site';
  }
  if (currentTabAutoScroll) return 'tab';
  return 'off';
}

function syncAutoScrollPill() {
  const mode = getEffectiveAutoScrollMode();
  const btns = document.querySelectorAll('#auto-scroll-switch .mode-btn');
  btns.forEach((btn) => {
    const active = btn.dataset.autoMode === mode;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-checked', String(active));
  });

  const siteBtn = $('btn-auto-site');
  if (siteBtn) {
    siteBtn.disabled = !currentHostname;
    siteBtn.title = currentHostname ? `Always auto-translate on ${currentHostname}` : 'Not available on this page';
  }

  const hint = $('auto-scroll-hint');
  if (hint) {
    if (mode === 'site' && currentHostname) {
      hint.textContent = currentHostname;
    } else if (mode === 'tab') {
      hint.textContent = 'This tab · comic pages';
    } else {
      hint.textContent = 'Comic pages only';
    }
  }
}

async function persistSettings(patch) {
  const res = await sendBg({ type: MSG.SAVE_SETTINGS, settings: patch });
  if (res?.ok) {
    settings = res.settings;
    syncUiFromSettings();
  }
}

async function updateActiveProfileField(patch) {
  const activeId = settings.activeProfileId;
  const profiles = settings.profiles.map((p) =>
    p.id === activeId ? { ...p, ...patch } : p
  );
  await persistSettings({ profiles });
}

async function checkConnection(showDetailBanner = false) {
  const profile = getActiveProfile(settings);
  setConnState('loading', 'Checking...');
  try {
    const res = await sendBg({ type: MSG.FETCH_MODELS, profile });
    if (res?.ok) {
      setConnState('ok', `${res.rawCount} models`);
      // Reload cached models
      const refreshed = await sendBg({ type: MSG.GET_SETTINGS });
      if (refreshed?.ok) {
        settings = refreshed.settings;
        populateModelsDatalist(getActiveProfile(settings));
      }
      if (showDetailBanner) {
        showBanner(`Connected to ${profile.name} (${res.latencyMs}ms • ${res.rawCount} models)`, 'ok');
      }
    } else {
      throw new Error(res?.error || 'Connection failed');
    }
  } catch (err) {
    setConnState('err', 'Offline');
    if (showDetailBanner) {
      showBanner(err.message, 'err');
    }
  }
}

function matchesDomainList(host, list = []) {
  if (!host) return false;
  return (list || []).some((d) => host === d || host.endsWith(`.${d}`));
}

function isCurrentSiteEnabledBySettings() {
  if (!currentHostname || !settings) return false;
  if (matchesDomainList(currentHostname, settings.disabledDomains)) return false;
  return (
    matchesDomainList(currentHostname, settings.enabledDomains) ||
    matchesDomainList(currentHostname, settings.autoTranslateDomains)
  );
}

function syncPageEnableUi(enabled, available = true) {
  const chk = $('chk-page-enabled');
  const card = $('page-switch-card');
  const sub = $('page-switch-sub');
  const targetLabel = currentHostname ? `${currentHostname}/*` : 'this file';

  if (!available) {
    chk.checked = false;
    chk.disabled = true;
    card.classList.remove('active');
    card.classList.add('disabled');
    sub.textContent = 'Unavailable on browser internal pages';
    return;
  }

  chk.disabled = false;
  chk.checked = Boolean(enabled);
  card.classList.remove('disabled');
  card.classList.toggle('active', Boolean(enabled));
  sub.textContent = enabled ? `Active on ${targetLabel}` : `Off on ${currentHostname || 'this page'}`;
}

async function refreshPageStatus() {
  if (!currentTab?.id || !/^https?:|^file:/i.test(currentTab.url || '')) {
    $('page-counts').textContent = 'N/A';
    syncPageEnableUi(false, false);
    return;
  }
  const siteEnabled = isCurrentSiteEnabledBySettings();
  try {
    const res = await chrome.tabs.sendMessage(currentTab.id, { type: MSG.CMD_GET_PAGE_STATUS });
    if (res?.ok) {
      $('page-counts').textContent = `${res.translatedCount} / ${res.eligibleCount}`;
      syncPageEnableUi(currentHostname ? siteEnabled : Boolean(res.pageEnabled), true);
    } else {
      syncPageEnableUi(siteEnabled, true);
    }
  } catch {
    $('page-counts').textContent = 'Ready';
    syncPageEnableUi(siteEnabled, true);
  }
}

async function init() {
  populateStaticDropdowns();

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  currentTab = tab || null;
  try {
    if (tab?.url && /^https?:/i.test(tab.url)) {
      currentHostname = new URL(tab.url).hostname.toLowerCase();
    }
  } catch {
    currentHostname = '';
  }

  const [res, tabAutoRes] = await Promise.all([
    sendBg({ type: MSG.GET_SETTINGS }),
    currentTab?.id
      ? sendBg({ type: MSG.GET_TAB_AUTO_SCROLL, tabId: currentTab.id, hostname: currentHostname }).catch(() => null)
      : Promise.resolve(null)
  ]);
  if (tabAutoRes?.ok) {
    currentTabAutoScroll = Boolean(tabAutoRes.enabled);
  }
  if (res?.ok) {
    settings = res.settings;
    syncUiFromSettings();
  }

  refreshPageStatus();
  checkConnection(false);

  $('btn-open-options').addEventListener('click', () => chrome.runtime.openOptionsPage());
  $('btn-footer-options').addEventListener('click', () => chrome.runtime.openOptionsPage());
  $('btn-test-conn').addEventListener('click', () => checkConnection(true));
  $('btn-refresh-models').addEventListener('click', () => checkConnection(true));

  $('chk-page-enabled').addEventListener('change', async (e) => {
    const enabled = e.target.checked;
    try {
      if (currentHostname) {
        const matchHost = (d) => currentHostname === d || currentHostname.endsWith(`.${d}`);
        const enabledSet = new Set(settings.enabledDomains || []);
        const autoList = settings.autoTranslateDomains || [];
        const disabledList = settings.disabledDomains || [];

        if (enabled) {
          enabledSet.add(currentHostname);
          await persistSettings({
            enabledDomains: [...enabledSet],
            disabledDomains: disabledList.filter((d) => !matchHost(d))
          });
        } else {
          await persistSettings({
            enabledDomains: [...enabledSet].filter((d) => !matchHost(d)),
            autoTranslateDomains: autoList.filter((d) => !matchHost(d))
          });
        }
      }

      // Immediately sync active tab (also handles file:// tabs and pre-existing tabs without reload)
      await sendToActiveTab({
        type: MSG.CMD_SET_PAGE_ENABLED,
        enabled,
        notify: true
      }).catch(() => null);

      syncPageEnableUi(enabled, true);
      showBanner(
        enabled
          ? `Enabled on ${currentHostname ? `${currentHostname}/*` : 'this page'}`
          : `Disabled on ${currentHostname || 'this page'}`,
        'ok'
      );
      refreshPageStatus();
    } catch (err) {
      syncPageEnableUi(!enabled, true);
      showBanner(`Cannot toggle on this site: ${err.message}`, 'err');
    }
  });

  $('profile-select').addEventListener('change', async (e) => {
    await persistSettings({ activeProfileId: e.target.value });
    checkConnection(true);
  });

  document.querySelectorAll('.mode-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const mode = btn.dataset.mode;
      await updateActiveProfileField({ renderMode: mode });
      showBanner(
        mode === 'ai-redraw'
          ? 'Switched to AI Smart Image Redraw mode'
          : 'Switched to Classic Text Overlay mode',
        'ok'
      );
    });
  });

  $('model-input').addEventListener('change', async (e) => {
    const profile = getActiveProfile(settings);
    const isAiRedraw = profile.renderMode !== 'overlay';
    const val = e.target.value.trim() || (isAiRedraw ? 'gemini-2.5-flash-image' : 'auto');
    await updateActiveProfileField(isAiRedraw ? { imageEditModel: val } : { visionModel: val });
    if (isAiRedraw && !isLikelyImageEditModel(val)) {
      showBanner(
        `"${val}" looks like a Vision/Text LLM — switch to "Aa Text Overlay" mode to use it!`,
        'err'
      );
    } else {
      showBanner(`${isAiRedraw ? 'Image Edit' : 'Vision'} model set to "${val}"`, 'ok');
    }
  });

  $('chk-guided').addEventListener('change', async (e) => {
    await updateActiveProfileField({ guidedRedraw: e.target.checked });
  });

  $('source-lang').addEventListener('change', (e) => persistSettings({ sourceLang: e.target.value }));
  $('target-lang').addEventListener('change', (e) => persistSettings({ targetLang: e.target.value }));
  $('style-select').addEventListener('change', (e) => persistSettings({ translationStyle: e.target.value }));

  document.querySelectorAll('#auto-scroll-switch .mode-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (btn.disabled) return;
      const mode = btn.dataset.autoMode;
      const autoSet = new Set(settings.autoTranslateDomains || []);
      const disabledSet = new Set(settings.disabledDomains || []);
      const matchHost = (d) => currentHostname && (currentHostname === d || currentHostname.endsWith(`.${d}`));

      if (mode === 'off') {
        currentTabAutoScroll = false;
        if (currentTab?.id) {
          await sendBg({ type: MSG.SET_TAB_AUTO_SCROLL, tabId: currentTab.id, hostname: currentHostname, enabled: false });
        }
        const nextAuto = [...autoSet].filter((d) => !matchHost(d));
        await persistSettings({ autoTranslate: false, autoTranslateDomains: nextAuto });
      } else if (mode === 'tab') {
        currentTabAutoScroll = true;
        const nextAuto = [...autoSet].filter((d) => !matchHost(d));
        await persistSettings({ autoTranslate: false, autoTranslateDomains: nextAuto });
        if (currentTab?.id) {
          await sendBg({ type: MSG.SET_TAB_AUTO_SCROLL, tabId: currentTab.id, hostname: currentHostname, enabled: true });
        }
      } else if (mode === 'site' && currentHostname) {
        currentTabAutoScroll = false;
        if (currentTab?.id) {
          await sendBg({ type: MSG.SET_TAB_AUTO_SCROLL, tabId: currentTab.id, hostname: currentHostname, enabled: false });
        }
        autoSet.add(currentHostname);
        const nextDisabled = [...disabledSet].filter((d) => !matchHost(d));
        await persistSettings({
          autoTranslate: false,
          autoTranslateDomains: [...autoSet],
          disabledDomains: nextDisabled
        });
      }

      syncAutoScrollPill();
      refreshPageStatus();
    });
  });

  $('chk-hover').addEventListener('change', (e) => persistSettings({ showHoverButton: e.target.checked }));
  $('chk-sfx').addEventListener('change', (e) => persistSettings({ translateSfx: e.target.checked }));

  $('btn-translate-all').addEventListener('click', async () => {
    try {
      await sendToActiveTab({ type: MSG.CMD_TRANSLATE_ALL });
      window.close();
    } catch (err) {
      showBanner(`Cannot run on this page: ${err.message}`, 'err');
    }
  });

  $('btn-crop').addEventListener('click', async () => {
    try {
      await sendToActiveTab({ type: MSG.CMD_START_CROP });
      window.close();
    } catch (err) {
      showBanner(`Cannot crop on this page: ${err.message}`, 'err');
    }
  });

  $('btn-toggle-overlays').addEventListener('click', async () => {
    try {
      await sendToActiveTab({ type: MSG.CMD_TOGGLE_OVERLAYS });
      refreshPageStatus();
    } catch (err) {
      showBanner(err.message, 'err');
    }
  });

  $('btn-download-zip').addEventListener('click', async () => {
    try {
      await sendToActiveTab({ type: MSG.CMD_DOWNLOAD_ZIP });
      window.close();
    } catch (err) {
      showBanner(err.message, 'err');
    }
  });

  $('btn-clear-page').addEventListener('click', async () => {
    try {
      await sendToActiveTab({ type: MSG.CMD_CLEAR_PAGE });
      refreshPageStatus();
    } catch (err) {
      showBanner(err.message, 'err');
    }
  });
}

init();
