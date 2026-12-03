import {
  DEFAULT_GEMINI_PROFILE,
  DEFAULT_PROFILE,
  DEFAULT_VERTEX_EXPRESS_PROFILE,
  FONT_PRESETS,
  MSG,
  SOURCE_LANGUAGES,
  TARGET_LANGUAGES,
  TRANSLATION_STYLES
} from '../shared/constants.js';
import { getActiveProfile, normalizeProfile } from '../shared/storage.js';

let settings = null;
let saveTimer = null;

const $ = (id) => document.getElementById(id);

function setSaveStatus(text, ok = true) {
  const el = $('save-indicator');
  el.textContent = text;
  el.style.color = ok ? '#10b981' : '#f59e0b';
}

async function sendBg(payload) {
  return await chrome.runtime.sendMessage(payload);
}

function scheduleSave() {
  setSaveStatus('Saving...', false);
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    const res = await sendBg({ type: MSG.SAVE_SETTINGS, settings });
    if (res?.ok) {
      settings = res.settings;
      setSaveStatus('All changes saved', true);
    } else {
      setSaveStatus('Save failed', false);
    }
  }, 260);
}

function populateStaticOptions() {
  $('opt-source-lang').innerHTML = SOURCE_LANGUAGES.map(
    (l) => `<option value="${l.value}">${l.label}</option>`
  ).join('');

  $('opt-target-list').innerHTML = TARGET_LANGUAGES.map(
    (l) => `<option value="${l}"></option>`
  ).join('');

  $('opt-style').innerHTML = Object.entries(TRANSLATION_STYLES)
    .map(([k, v]) => `<option value="${k}">${v.label}</option>`)
    .join('');

  $('opt-font-preset').innerHTML = FONT_PRESETS.map(
    (f) => `<option value="${f.css}">${f.label}</option>`
  ).join('');
}

function renderProfileFields() {
  const profile = getActiveProfile(settings);
  const isVertex = profile.providerType === 'vertex-express';
  const isGemini = isVertex || profile.providerType === 'gemini-aistudio';

  $('opt-profile-select').innerHTML = settings.profiles
    .map((p) => {
      const badge =
        p.providerType === 'vertex-express'
          ? 'Vertex Express'
          : p.providerType === 'gemini-aistudio'
            ? 'Gemini AI Studio'
            : p.baseUrl;
      return `<option value="${p.id}">${p.name} (${badge})</option>`;
    })
    .join('');
  $('opt-profile-select').value = profile.id;
  $('btn-del-profile').disabled = settings.profiles.length <= 1;

  $('opt-provider-type').value = profile.providerType || 'omniroute';
  $('opt-profile-name').value = profile.name;
  $('opt-base-url').value = profile.baseUrl;
  $('opt-api-key').value = profile.apiKey || '';

  // Dynamic hints/placeholders per provider type
  if (isVertex) {
    $('lbl-base-url').textContent = 'Vertex AI Express Base URL';
    $('opt-base-url').placeholder = 'https://aiplatform.googleapis.com/v1/publishers/google';
    $('hint-base-url').innerHTML = 'Default: <code>https://aiplatform.googleapis.com/v1/publishers/google</code> (uses <code>x-goog-api-key</code> with <code>AQ.*</code> keys).';
    $('lbl-api-key').textContent = 'Vertex AI Express API Key(s) (AQ.*)';
    $('opt-api-key').placeholder = 'AQ.Ab8... (comma-separate multiple keys to auto-rotate on 429)';
    $('hint-api-key').innerHTML = 'Paste your Vertex AI Express Mode <code>AQ.*</code> key. Test Connection verifies via a quick <code>:generateContent</code> ping.';
    $('opt-image-protocol').disabled = true;
  } else if (isGemini) {
    $('lbl-base-url').textContent = 'Google AI Studio API Base URL';
    $('opt-base-url').placeholder = 'https://generativelanguage.googleapis.com/v1beta';
    $('hint-base-url').innerHTML = 'Default: <code>https://generativelanguage.googleapis.com/v1beta</code> (<code>AQ.*</code> Vertex Express keys auto-fallback to <code>aiplatform.googleapis.com</code>).';
    $('lbl-api-key').textContent = 'Google AI Studio API Key(s)';
    $('opt-api-key').placeholder = 'AIzaSy... or AQ.... (comma-separate multiple keys to rotate)';
    $('hint-api-key').innerHTML = 'Get a key at <a href="https://aistudio.google.com/apikey" target="_blank" rel="noopener" style="color:#818cf8;font-weight:600;">aistudio.google.com/apikey ↗</a>. Paste multiple comma-separated keys to auto-rotate on rate limits.';
    $('opt-image-protocol').disabled = true;
  } else {
    $('lbl-base-url').textContent = 'OmniRoute Base URL';
    $('opt-base-url').placeholder = 'http://localhost:20128/v1';
    $('hint-base-url').innerHTML = 'Include <code>/v1</code>. Example: <code>http://localhost:20128/v1</code> or your remote VPS URL.';
    $('lbl-api-key').textContent = 'OmniRoute API Key (optional if local auth disabled)';
    $('opt-api-key').placeholder = 'sk-omni-...';
    $('hint-api-key').innerHTML = 'Generated in OmniRoute Dashboard → Endpoints / API Keys.';
    $('opt-image-protocol').disabled = false;
  }

  $('opt-render-mode').value = profile.renderMode === 'overlay' ? 'overlay' : 'ai-redraw';
  $('opt-image-edit-model').value = profile.imageEditModel || 'gemini-2.5-flash-image';
  $('opt-image-protocol').value = profile.imageEditProtocol || 'auto';
  $('opt-image-quality').value = profile.imageEditQuality || 'high';
  $('opt-guided-redraw').checked = profile.guidedRedraw !== false;
  $('opt-vision-model').value = profile.visionModel || (isGemini ? 'gemini-2.5-flash' : 'auto');
  $('opt-two-stage').checked = Boolean(profile.useTwoStage);
  $('opt-translation-model').value = profile.translationModel || '';
  $('opt-translation-model').disabled = !profile.useTwoStage;
  $('opt-temp').value = profile.temperature ?? 0.2;
  $('opt-max-tokens').value = profile.maxTokens ?? 4096;
  $('opt-timeout').value = profile.timeoutMs ?? 120000;
  $('opt-json-mode').checked = profile.useJsonResponseFormat !== false;
  $('opt-custom-headers').value = profile.customHeaders || '{}';

  const cached = settings.cachedModels?.[profile.id]?.models || [];
  const defaultVisionList = isGemini
    ? ['gemini-2.5-flash', 'gemini-2.5-pro', 'gemini-2.5-flash-lite', 'gemini-2.0-flash']
    : ['auto'];
  const allModels = [...new Set([profile.visionModel, profile.translationModel, ...cached, ...defaultVisionList].filter(Boolean))];
  $('opt-models-list').innerHTML = allModels.map((m) => `<option value="${m}"></option>`).join('');

  const imgSuggested = isGemini
    ? [profile.imageEditModel, 'gemini-2.5-flash-image', 'gemini-3-pro-image-preview', ...cached]
    : [profile.imageEditModel, 'gemini-2.5-flash-image', 'gemini-3-pro-image-preview', 'Nano-Banana2', 'gpt-image-1', 'gpt-image-1-mini', ...cached];
  const uniqueImgModels = [...new Set(imgSuggested.filter(Boolean))];
  $('opt-image-models-list').innerHTML = uniqueImgModels.map((m) => `<option value="${m}"></option>`).join('');
}

function renderGlossary() {
  const list = $('glossary-list');
  const glossary = settings.glossary || [];
  if (glossary.length === 0) {
    list.innerHTML = `<div class="hint">No glossary entries yet. Click <b>+ Add Term</b> to keep character names or special terms consistent.</div>`;
    return;
  }

  list.innerHTML = '';
  glossary.forEach((item, idx) => {
    const row = document.createElement('div');
    row.className = 'glossary-row';
    row.innerHTML = `
      <input type="text" class="g-src" placeholder="Source term (e.g. 鬼殺隊)" value="${item.source.replace(/"/g, '&quot;')}" />
      <span class="arrow">→</span>
      <input type="text" class="g-tgt" placeholder="Target term (e.g. Demon Slayer Corps)" value="${item.target.replace(/"/g, '&quot;')}" />
      <button class="btn small danger g-del" type="button">✕</button>
    `;
    row.querySelector('.g-src').addEventListener('input', (e) => {
      settings.glossary[idx].source = e.target.value;
      scheduleSave();
    });
    row.querySelector('.g-tgt').addEventListener('input', (e) => {
      settings.glossary[idx].target = e.target.value;
      scheduleSave();
    });
    row.querySelector('.g-del').addEventListener('click', () => {
      settings.glossary.splice(idx, 1);
      renderGlossary();
      scheduleSave();
    });
    list.appendChild(row);
  });
}

function renderAllFields() {
  renderProfileFields();

  $('opt-concurrency').value = settings.maxConcurrency ?? 2;
  $('opt-source-lang').value = settings.sourceLang || 'auto';
  $('opt-target-lang').value = settings.targetLang || 'English';
  $('opt-style').value = settings.translationStyle || 'manga';
  $('opt-translate-sfx').checked = settings.translateSfx !== false;
  $('opt-honorifics').checked = Boolean(settings.keepHonorifics);
  $('opt-context-mem').checked = settings.useContextMemory !== false;
  $('opt-context-pages').value = settings.contextWindowPages ?? 5;
  $('opt-custom-prompt').value = settings.customInstructions || '';

  renderGlossary();

  const presetMatch = FONT_PRESETS.some((f) => f.css === settings.fontFamily);
  $('opt-font-preset').value = presetMatch ? settings.fontFamily : FONT_PRESETS[0].css;
  $('opt-custom-font').value = settings.customFontName || '';
  $('opt-clean-mode').value = settings.cleanMode || 'auto';
  $('opt-stroke').value = settings.strokeText || 'auto';
  $('opt-font-scale').value = settings.fontScale ?? 1.0;
  $('lbl-font-scale').textContent = `${Number(settings.fontScale ?? 1.0).toFixed(2)}x`;
  $('opt-min-font').value = settings.minFontSize ?? 10;
  $('opt-max-font').value = settings.maxFontSize ?? 42;
  $('opt-padding').value = settings.textPadding ?? 6;
  $('opt-uppercase').checked = Boolean(settings.uppercaseSpeech);
  $('opt-bold-speech').checked = Boolean(settings.boldSpeech);

  $('opt-min-w').value = settings.minImageWidth ?? 180;
  $('opt-min-h').value = settings.minImageHeight ?? 180;
  $('opt-max-dim').value = settings.maxImageDimension ?? 1440;
  $('opt-quality').value = settings.imageQuality ?? 0.88;
  $('opt-use-onnx').checked = settings.useOnnxDetector !== false;
  $('opt-slice-tall').checked = settings.sliceTallImages !== false;
  $('opt-tall-ratio').value = settings.tallAspectRatio ?? 2.2;
  $('opt-slice-h').value = settings.sliceMaxHeight ?? 1600;
  $('opt-slice-overlap').value = settings.sliceOverlap ?? 180;

  $('opt-enabled-domains').value = (settings.enabledDomains || []).join('\n');
  $('opt-auto-domains').value = (settings.autoTranslateDomains || []).join('\n');
  $('opt-disabled-domains').value = (settings.disabledDomains || []).join('\n');
}

function updateActiveProfile(patch) {
  settings.profiles = settings.profiles.map((p) =>
    p.id === settings.activeProfileId ? { ...p, ...patch } : p
  );
  scheduleSave();
}

async function loadAndRenderLogs() {
  const tbody = $('logs-tbody');
  const res = await sendBg({ type: MSG.GET_LOGS });
  const logs = res?.logs || [];
  if (logs.length === 0) {
    tbody.innerHTML = '<tr><td colspan="6" class="empty-cell">No requests logged yet.</td></tr>';
    return;
  }
  tbody.innerHTML = logs
    .map((log) => {
      const d = new Date(log.timestamp);
      const dateTime = Number.isNaN(d.getTime())
        ? '-'
        : d.toLocaleString(undefined, {
            year: 'numeric',
            month: 'short',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit'
          });
      const statusHtml = log.ok
        ? '<span class="badge-ok">OK</span>'
        : `<span class="badge-err" title="${String(log.error || '').replace(/"/g, '&quot;')}">${log.error || 'Error'}</span>`;
      const modeTag = log.mode ? ` (${log.mode})` : '';
      return `
        <tr>
          <td>${dateTime}</td>
          <td>${log.hostname || '-'}</td>
          <td><code>${log.modelUsed || '-'}</code>${modeTag}</td>
          <td>${log.regionCount ?? '-'}</td>
          <td>${log.latencyMs ?? 0} ms</td>
          <td>${statusHtml}</td>
        </tr>
      `;
    })
    .join('');
}

function bindEvents() {
  // Sidebar tab switching
  document.querySelectorAll('.nav-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.nav-btn').forEach((b) => b.classList.remove('active'));
      document.querySelectorAll('.panel').forEach((p) => p.classList.remove('active'));
      btn.classList.add('active');
      $(`tab-${btn.dataset.tab}`)?.classList.add('active');
      if (btn.dataset.tab === 'logs') loadAndRenderLogs();
    });
  });

  // Profile management
  $('opt-profile-select').addEventListener('change', (e) => {
    settings.activeProfileId = e.target.value;
    renderProfileFields();
    scheduleSave();
  });

  $('btn-add-profile').addEventListener('click', () => {
    const newProf = normalizeProfile({
      ...DEFAULT_PROFILE,
      id: `omniroute-${Date.now()}`,
      name: `OmniRoute #${settings.profiles.length + 1}`
    });
    settings.profiles.push(newProf);
    settings.activeProfileId = newProf.id;
    renderProfileFields();
    scheduleSave();
  });

  $('btn-add-gemini').addEventListener('click', () => {
    const existingCount = settings.profiles.filter((p) => p.providerType === 'gemini-aistudio').length;
    const newProf = normalizeProfile({
      ...DEFAULT_GEMINI_PROFILE,
      id: `gemini-${Date.now()}`,
      name: existingCount === 0 ? 'Google AI Studio (Gemini)' : `Google AI Studio #${existingCount + 1}`
    });
    settings.profiles.push(newProf);
    settings.activeProfileId = newProf.id;
    renderProfileFields();
    scheduleSave();
  });

  $('opt-provider-type').addEventListener('change', (e) => {
    const nextType = e.target.value;
    const cur = getActiveProfile(settings);
    if (nextType === 'vertex-express') {
      updateActiveProfile({
        providerType: 'vertex-express',
        baseUrl: DEFAULT_VERTEX_EXPRESS_PROFILE.baseUrl,
        visionModel: cur.visionModel === 'auto' ? 'gemini-2.5-flash' : cur.visionModel
      });
    } else if (nextType === 'gemini-aistudio') {
      updateActiveProfile({
        providerType: 'gemini-aistudio',
        baseUrl: DEFAULT_GEMINI_PROFILE.baseUrl,
        visionModel: cur.visionModel === 'auto' ? 'gemini-2.5-flash' : cur.visionModel
      });
    } else {
      updateActiveProfile({
        providerType: 'omniroute',
        baseUrl: /googleapis\.com/i.test(cur.baseUrl)
          ? DEFAULT_PROFILE.baseUrl
          : cur.baseUrl
      });
    }
    renderProfileFields();
  });

  $('btn-del-profile').addEventListener('click', () => {
    if (settings.profiles.length <= 1) return;
    settings.profiles = settings.profiles.filter((p) => p.id !== settings.activeProfileId);
    settings.activeProfileId = settings.profiles[0].id;
    renderProfileFields();
    scheduleSave();
  });

  $('btn-toggle-key').addEventListener('click', () => {
    const inp = $('opt-api-key');
    const hidden = inp.type === 'password';
    inp.type = hidden ? 'text' : 'password';
    $('btn-toggle-key').textContent = hidden ? 'Hide' : 'Show';
  });

  $('opt-profile-name').addEventListener('input', (e) => {
    updateActiveProfile({ name: e.target.value });
    const opt = $('opt-profile-select').selectedOptions[0];
    if (opt) opt.textContent = `${e.target.value || 'Profile'} (${$('opt-base-url').value})`;
  });
  $('opt-base-url').addEventListener('input', (e) => updateActiveProfile({ baseUrl: e.target.value }));
  $('opt-api-key').addEventListener('input', (e) => updateActiveProfile({ apiKey: e.target.value }));
  $('opt-render-mode').addEventListener('change', (e) => updateActiveProfile({ renderMode: e.target.value }));
  $('opt-image-edit-model').addEventListener('input', (e) => updateActiveProfile({ imageEditModel: e.target.value }));
  $('opt-image-protocol').addEventListener('change', (e) => updateActiveProfile({ imageEditProtocol: e.target.value }));
  $('opt-image-quality').addEventListener('change', (e) => updateActiveProfile({ imageEditQuality: e.target.value }));
  $('opt-guided-redraw').addEventListener('change', (e) => updateActiveProfile({ guidedRedraw: e.target.checked }));
  $('opt-vision-model').addEventListener('input', (e) => updateActiveProfile({ visionModel: e.target.value }));
  $('opt-two-stage').addEventListener('change', (e) => {
    $('opt-translation-model').disabled = !e.target.checked;
    updateActiveProfile({ useTwoStage: e.target.checked });
  });
  $('opt-translation-model').addEventListener('input', (e) => updateActiveProfile({ translationModel: e.target.value }));
  $('opt-temp').addEventListener('change', (e) => updateActiveProfile({ temperature: Number(e.target.value) }));
  $('opt-max-tokens').addEventListener('change', (e) => updateActiveProfile({ maxTokens: Number(e.target.value) }));
  $('opt-timeout').addEventListener('change', (e) => updateActiveProfile({ timeoutMs: Number(e.target.value) }));
  $('opt-json-mode').addEventListener('change', (e) => updateActiveProfile({ useJsonResponseFormat: e.target.checked }));
  $('opt-custom-headers').addEventListener('change', (e) => {
    try {
      JSON.parse(e.target.value || '{}');
      updateActiveProfile({ customHeaders: e.target.value || '{}' });
    } catch {
      alert('Extra HTTP Headers must be valid JSON (e.g. {"X-Header": "value"}).');
    }
  });

  $('btn-test-omniroute').addEventListener('click', async () => {
    const status = $('opt-conn-status');
    status.className = 'conn-status';
    status.textContent = 'Testing OmniRoute endpoint & fetching /v1/models...';

    // Save current unsaved profile edits first
    const saveRes = await sendBg({ type: MSG.SAVE_SETTINGS, settings });
    if (saveRes?.ok) settings = saveRes.settings;

    const profile = getActiveProfile(settings);
    const res = await sendBg({ type: MSG.TEST_CONNECTION, profile });
    if (res?.ok) {
      status.className = 'conn-status ok';
      const via = res.resolvedProvider === 'vertex-express' ? ' via Vertex AI Express Mode' : '';
      status.textContent = `Connected${via}! ${res.rawCount} model(s) ready (${res.latencyMs}ms).`;
      const refreshed = await sendBg({ type: MSG.GET_SETTINGS });
      if (refreshed?.ok) {
        settings = refreshed.settings;
        renderProfileFields();
      }
    } else {
      status.className = 'conn-status err';
      status.textContent = res?.error || 'Connection failed';
    }
  });

  // Translation settings
  $('opt-concurrency').addEventListener('change', (e) => { settings.maxConcurrency = Number(e.target.value); scheduleSave(); });
  $('opt-source-lang').addEventListener('change', (e) => { settings.sourceLang = e.target.value; scheduleSave(); });
  $('opt-target-lang').addEventListener('input', (e) => { settings.targetLang = e.target.value.trim() || 'English'; scheduleSave(); });
  $('opt-style').addEventListener('change', (e) => { settings.translationStyle = e.target.value; scheduleSave(); });
  $('opt-translate-sfx').addEventListener('change', (e) => { settings.translateSfx = e.target.checked; scheduleSave(); });
  $('opt-honorifics').addEventListener('change', (e) => { settings.keepHonorifics = e.target.checked; scheduleSave(); });
  $('opt-context-mem').addEventListener('change', (e) => { settings.useContextMemory = e.target.checked; scheduleSave(); });
  $('opt-context-pages').addEventListener('change', (e) => { settings.contextWindowPages = Number(e.target.value); scheduleSave(); });
  $('opt-custom-prompt').addEventListener('input', (e) => { settings.customInstructions = e.target.value; scheduleSave(); });

  $('btn-clear-cache').addEventListener('click', async () => {
    await sendBg({ type: MSG.CLEAR_TAB_CONTEXT });
    setSaveStatus('Translation cache & context cleared!', true);
  });

  $('btn-add-glossary').addEventListener('click', () => {
    settings.glossary = settings.glossary || [];
    settings.glossary.push({ source: '', target: '' });
    renderGlossary();
  });

  // Visuals & slicing
  $('opt-font-preset').addEventListener('change', (e) => { settings.fontFamily = e.target.value; scheduleSave(); });
  $('opt-custom-font').addEventListener('input', (e) => { settings.customFontName = e.target.value; scheduleSave(); });
  $('opt-clean-mode').addEventListener('change', (e) => { settings.cleanMode = e.target.value; scheduleSave(); });
  $('opt-stroke').addEventListener('change', (e) => { settings.strokeText = e.target.value; scheduleSave(); });
  $('opt-font-scale').addEventListener('input', (e) => {
    settings.fontScale = Number(e.target.value);
    $('lbl-font-scale').textContent = `${settings.fontScale.toFixed(2)}x`;
    scheduleSave();
  });
  $('opt-min-font').addEventListener('change', (e) => { settings.minFontSize = Number(e.target.value); scheduleSave(); });
  $('opt-max-font').addEventListener('change', (e) => { settings.maxFontSize = Number(e.target.value); scheduleSave(); });
  $('opt-padding').addEventListener('change', (e) => { settings.textPadding = Number(e.target.value); scheduleSave(); });
  $('opt-uppercase').addEventListener('change', (e) => { settings.uppercaseSpeech = e.target.checked; scheduleSave(); });
  $('opt-bold-speech').addEventListener('change', (e) => { settings.boldSpeech = e.target.checked; scheduleSave(); });

  $('opt-min-w').addEventListener('change', (e) => { settings.minImageWidth = Number(e.target.value); scheduleSave(); });
  $('opt-min-h').addEventListener('change', (e) => { settings.minImageHeight = Number(e.target.value); scheduleSave(); });
  $('opt-max-dim').addEventListener('change', (e) => { settings.maxImageDimension = Number(e.target.value); scheduleSave(); });
  $('opt-quality').addEventListener('change', (e) => { settings.imageQuality = Number(e.target.value); scheduleSave(); });
  $('opt-use-onnx').addEventListener('change', (e) => { settings.useOnnxDetector = e.target.checked; scheduleSave(); });
  $('opt-slice-tall').addEventListener('change', (e) => { settings.sliceTallImages = e.target.checked; scheduleSave(); });
  $('opt-tall-ratio').addEventListener('change', (e) => { settings.tallAspectRatio = Number(e.target.value); scheduleSave(); });
  $('opt-slice-h').addEventListener('change', (e) => { settings.sliceMaxHeight = Number(e.target.value); scheduleSave(); });
  $('opt-slice-overlap').addEventListener('change', (e) => { settings.sliceOverlap = Number(e.target.value); scheduleSave(); });

  // Site rules
  const parseLines = (str) =>
    str
      .split(/\r?\n/)
      .map((s) => s.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, ''))
      .filter(Boolean);

  $('opt-enabled-domains').addEventListener('change', (e) => {
    settings.enabledDomains = parseLines(e.target.value);
    scheduleSave();
  });
  $('opt-auto-domains').addEventListener('change', (e) => {
    settings.autoTranslateDomains = parseLines(e.target.value);
    scheduleSave();
  });
  $('opt-disabled-domains').addEventListener('change', (e) => {
    settings.disabledDomains = parseLines(e.target.value);
    scheduleSave();
  });

  // Logs & Backup
  $('btn-refresh-logs').addEventListener('click', loadAndRenderLogs);
  $('btn-clear-logs').addEventListener('click', async () => {
    await sendBg({ type: MSG.CLEAR_LOGS });
    loadAndRenderLogs();
  });

  $('btn-export-settings').addEventListener('click', () => {
    const blob = new Blob([JSON.stringify(settings, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `omnitorii-settings-${Date.now()}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });

  $('btn-import-settings').addEventListener('click', () => $('import-file-input').click());
  $('import-file-input').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      const res = await sendBg({ type: MSG.SAVE_SETTINGS, settings: parsed });
      if (res?.ok) {
        settings = res.settings;
        renderAllFields();
        setSaveStatus('Imported settings!', true);
      }
    } catch (err) {
      alert(`Invalid JSON settings file: ${err.message}`);
    }
    e.target.value = '';
  });
}

async function init() {
  populateStaticOptions();
  const res = await sendBg({ type: MSG.GET_SETTINGS });
  if (res?.ok) {
    settings = res.settings;
    renderAllFields();
  }
  bindEvents();
  loadAndRenderLogs();
}

init();
