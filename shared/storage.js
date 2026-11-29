import {
  DEFAULT_GEMINI_PROFILE,
  DEFAULT_PROFILE,
  DEFAULT_SETTINGS,
  DEFAULT_VERTEX_EXPRESS_PROFILE
} from './constants.js';

const STORAGE_KEY = 'omnitorii_settings_v1';
const LOGS_KEY = 'omnitorii_logs_v1';
const MAX_LOGS = 60;

export function normalizeProfile(profile = {}) {
  const urlStr = String(profile.baseUrl || '');
  const inferredVertex =
    profile.providerType === 'vertex-express' ||
    /aiplatform\.googleapis\.com/i.test(urlStr);
  const inferredGemini =
    !inferredVertex &&
    (profile.providerType === 'gemini-aistudio' ||
      /generativelanguage\.googleapis\.com/i.test(urlStr));

  const providerType = inferredVertex
    ? 'vertex-express'
    : inferredGemini
      ? 'gemini-aistudio'
      : 'omniroute';
  const baseDefaults =
    providerType === 'vertex-express'
      ? DEFAULT_VERTEX_EXPRESS_PROFILE
      : providerType === 'gemini-aistudio'
        ? DEFAULT_GEMINI_PROFILE
        : DEFAULT_PROFILE;

  const baseUrl = String(profile.baseUrl || baseDefaults.baseUrl)
    .trim()
    .replace(/\/+$/, '');
  return {
    ...baseDefaults,
    ...profile,
    id: profile.id || `profile-${Date.now()}`,
    name: String(profile.name || baseDefaults.name).trim(),
    providerType,
    baseUrl: baseUrl || baseDefaults.baseUrl,
    apiKey: String(profile.apiKey || '').trim(),
    visionModel: String(profile.visionModel || baseDefaults.visionModel).trim() || baseDefaults.visionModel,
    translationModel: String(profile.translationModel || '').trim(),
    useTwoStage: Boolean(profile.useTwoStage),
    renderMode:
      profile.renderMode === 'ai-redraw' || profile.renderMode === 'overlay'
        ? profile.renderMode
        : baseDefaults.renderMode,
    imageEditModel: String(profile.imageEditModel || baseDefaults.imageEditModel).trim() || baseDefaults.imageEditModel,
    imageEditProtocol: ['auto', 'chat-multimodal', 'images-edits'].includes(profile.imageEditProtocol)
      ? profile.imageEditProtocol
      : 'auto',
    guidedRedraw: profile.guidedRedraw !== false,
    imageEditQuality: ['auto', 'medium', 'high'].includes(profile.imageEditQuality)
      ? profile.imageEditQuality
      : 'high',
    customHeaders: typeof profile.customHeaders === 'string' ? profile.customHeaders : '{}',
    useJsonResponseFormat: profile.useJsonResponseFormat !== false,
    temperature: Number.isFinite(Number(profile.temperature)) ? Number(profile.temperature) : 0.2,
    maxTokens: Number.isFinite(Number(profile.maxTokens)) ? Math.max(256, Number(profile.maxTokens)) : 4096,
    timeoutMs: Number.isFinite(Number(profile.timeoutMs)) ? Math.max(5000, Number(profile.timeoutMs)) : 120000
  };
}

export function normalizeSettings(raw = {}) {
  const merged = {
    ...DEFAULT_SETTINGS,
    ...raw
  };

  const profiles = Array.isArray(raw.profiles) && raw.profiles.length > 0
    ? raw.profiles.map(normalizeProfile)
    : [normalizeProfile(DEFAULT_PROFILE), normalizeProfile(DEFAULT_GEMINI_PROFILE)];

  const activeExists = profiles.some((p) => p.id === merged.activeProfileId);
  merged.profiles = profiles;
  merged.activeProfileId = activeExists ? merged.activeProfileId : profiles[0].id;
  merged.cachedModels = raw.cachedModels && typeof raw.cachedModels === 'object' ? raw.cachedModels : {};
  merged.glossary = Array.isArray(raw.glossary)
    ? raw.glossary
        .filter((g) => g && typeof g.source === 'string' && g.source.trim())
        .map((g) => ({ source: g.source.trim(), target: String(g.target || '').trim() }))
    : [];
  merged.enabledDomains = Array.isArray(raw.enabledDomains)
    ? [...new Set(raw.enabledDomains.map((d) => String(d).trim().toLowerCase()).filter(Boolean))]
    : [];
  merged.autoTranslateDomains = Array.isArray(raw.autoTranslateDomains)
    ? [...new Set(raw.autoTranslateDomains.map((d) => String(d).trim().toLowerCase()).filter(Boolean))]
    : [];
  merged.disabledDomains = Array.isArray(raw.disabledDomains)
    ? [...new Set(raw.disabledDomains.map((d) => String(d).trim().toLowerCase()).filter(Boolean))]
    : [];

  merged.useOnnxDetector = raw.useOnnxDetector !== false;
  merged.minImageWidth = Math.max(32, Number(merged.minImageWidth) || 180);
  merged.minImageHeight = Math.max(32, Number(merged.minImageHeight) || 180);
  merged.maxConcurrency = Math.min(6, Math.max(1, Number(merged.maxConcurrency) || 2));
  merged.maxImageDimension = Math.min(2560, Math.max(512, Number(merged.maxImageDimension) || 1440));
  merged.imageQuality = Math.min(0.98, Math.max(0.4, Number(merged.imageQuality) || 0.88));
  merged.fontScale = Math.min(2.0, Math.max(0.5, Number(merged.fontScale) || 1.0));
  merged.minFontSize = Math.max(8, Number(merged.minFontSize) || 10);
  merged.maxFontSize = Math.max(merged.minFontSize + 4, Number(merged.maxFontSize) || 42);

  // Seamlessly upgrade legacy default font stack so existing installs get the bundled WOFF2 comic font
  if (
    typeof merged.fontFamily === 'string' &&
    merged.fontFamily.includes('"Wild Words"') &&
    !merged.fontFamily.includes('"OmniTorii Manga"')
  ) {
    merged.fontFamily = DEFAULT_SETTINGS.fontFamily;
  }

  return merged;
}

export function getActiveProfile(settings) {
  const normalized = normalizeSettings(settings);
  return (
    normalized.profiles.find((p) => p.id === normalized.activeProfileId) ||
    normalized.profiles[0]
  );
}

export async function loadSettings() {
  const data = await chrome.storage.local.get(STORAGE_KEY);
  return normalizeSettings(data?.[STORAGE_KEY] || {});
}

export async function saveSettings(partialOrFull) {
  const current = await loadSettings();
  const next = normalizeSettings({ ...current, ...partialOrFull });
  await chrome.storage.local.set({ [STORAGE_KEY]: next });
  return next;
}

export async function appendLog(entry) {
  const data = await chrome.storage.local.get(LOGS_KEY);
  const logs = Array.isArray(data?.[LOGS_KEY]) ? data[LOGS_KEY] : [];
  logs.unshift({
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    timestamp: Date.now(),
    ...entry
  });
  const trimmed = logs.slice(0, MAX_LOGS);
  await chrome.storage.local.set({ [LOGS_KEY]: trimmed });
  return trimmed;
}

export async function loadLogs() {
  const data = await chrome.storage.local.get(LOGS_KEY);
  return Array.isArray(data?.[LOGS_KEY]) ? data[LOGS_KEY] : [];
}

export async function clearLogs() {
  await chrome.storage.local.set({ [LOGS_KEY]: [] });
}
