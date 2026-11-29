import { VERTEX_EXPRESS_MODELS } from './constants.js';
import {
  buildImageRedrawPrompt,
  buildOcrOnlyPrompt,
  buildSinglePassPrompt,
  buildTextTranslationPrompt
} from './prompt-builder.js';
import {
  findMissingHighConfAnchors,
  mergeStageTwoTranslations,
  parseRegionsResponse,
  resolveAnchorsAndDeoverlap
} from './response-parser.js';

const GEMINI_DEFAULT_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';
const VERTEX_EXPRESS_BASE_URL = 'https://aiplatform.googleapis.com/v1/publishers/google';
const GEMINI_SAFETY_SETTINGS = [
  { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_NONE' },
  { category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_NONE' },
  { category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', threshold: 'BLOCK_NONE' },
  { category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'BLOCK_NONE' }
];
let geminiKeyCursor = 0;

export function isVertexExpressProvider(profile = {}) {
  return (
    profile?.providerType === 'vertex-express' ||
    /aiplatform\.googleapis\.com/i.test(String(profile?.baseUrl || ''))
  );
}

export function isGeminiProvider(profile = {}) {
  return (
    isVertexExpressProvider(profile) ||
    profile?.providerType === 'gemini-aistudio' ||
    /generativelanguage\.googleapis\.com/i.test(String(profile?.baseUrl || ''))
  );
}

function isVertexExpressKey(apiKey) {
  return /^AQ\./.test(String(apiKey || '').trim());
}

/**
 * Parses one or multiple comma/newline-separated API keys (useful for Google AI Studio rotation).
 */
export function parseApiKeys(rawKey) {
  return String(rawKey || '')
    .split(/[\r\n,]+/)
    .map((k) => k.trim())
    .filter(Boolean);
}

export function dataUrlToInlineData(dataUrl) {
  const match = String(dataUrl || '').match(/^data:([^;]+);base64,(.+)$/);
  if (!match) {
    throw new Error('Invalid image data URL');
  }
  return {
    mimeType: match[1] || 'image/jpeg',
    data: match[2]
  };
}

export function buildEndpointUrl(baseUrl, path) {
  const cleanBase = String(baseUrl || 'http://localhost:20128/v1')
    .trim()
    .replace(/\/+$/, '');
  const cleanPath = path.startsWith('/') ? path : `/${path}`;
  return `${cleanBase}${cleanPath}`;
}

export function parseCustomHeaders(rawHeaders) {
  if (!rawHeaders) return {};
  if (typeof rawHeaders === 'object') return rawHeaders;
  try {
    const parsed = JSON.parse(rawHeaders);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function buildHeaders(profile, { includeContentType = true } = {}) {
  const headers = {
    ...(includeContentType ? { 'Content-Type': 'application/json' } : {}),
    ...parseCustomHeaders(profile.customHeaders)
  };
  if (profile.apiKey && profile.apiKey.trim()) {
    headers.Authorization = `Bearer ${profile.apiKey.trim()}`;
  }
  return headers;
}

async function fetchWithTimeout(url, options, timeoutMs = 120000, fetchImpl = fetch) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...options, signal: controller.signal });
  } catch (err) {
    if (err.name === 'AbortError') {
      throw new Error(`OmniRoute request timed out after ${Math.round(timeoutMs / 1000)}s`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function extractMessageText(data) {
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'string' ? part : part?.text || ''))
      .join('\n');
  }
  if (typeof data?.output_text === 'string') return data.output_text;
  return '';
}

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export function dataUrlToBlob(dataUrl) {
  const match = String(dataUrl || '').match(/^data:([^;]+);base64,(.+)$/);
  if (!match) {
    throw new Error('Invalid image data URL');
  }
  const mime = match[1] || 'image/png';
  const binary = atob(match[2]);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mime });
}

async function cropAnchorFromDataUrl(imageDataUrl, bbox) {
  if (
    typeof OffscreenCanvas !== 'function' ||
    typeof createImageBitmap !== 'function' ||
    typeof Blob !== 'function' ||
    !imageDataUrl?.startsWith('data:image/') ||
    !Array.isArray(bbox) ||
    bbox.length !== 4
  ) {
    return null;
  }

  let bmp = null;
  try {
    const blob = dataUrlToBlob(imageDataUrl);
    bmp = await createImageBitmap(blob);
    const [ymin, xmin, ymax, xmax] = bbox;
    const pad = Math.max(10, Math.round(Math.min(bmp.width, bmp.height) * 0.015));
    const sx = Math.max(0, Math.floor((xmin / 1000) * bmp.width) - pad);
    const sy = Math.max(0, Math.floor((ymin / 1000) * bmp.height) - pad);
    const ex = Math.min(bmp.width, Math.ceil((xmax / 1000) * bmp.width) + pad);
    const ey = Math.min(bmp.height, Math.ceil((ymax / 1000) * bmp.height) + pad);
    const cw = ex - sx;
    const ch = ey - sy;
    if (cw < 16 || ch < 16) {
      bmp.close();
      return null;
    }

    const maxCropDim = Math.max(cw, ch);
    const scale = maxCropDim < 180 ? Math.min(2, 220 / maxCropDim) : 1;
    const outW = Math.max(16, Math.round(cw * scale));
    const outH = Math.max(16, Math.round(ch * scale));

    const canvas = new OffscreenCanvas(outW, outH);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, outW, outH);
    ctx.drawImage(bmp, sx, sy, cw, ch, 0, 0, outW, outH);
    bmp.close();
    bmp = null;

    const outBlob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.90 });
    const buf = await outBlob.arrayBuffer();
    return `data:image/jpeg;base64,${arrayBufferToBase64(buf)}`;
  } catch {
    if (bmp && typeof bmp.close === 'function') {
      try {
        bmp.close();
      } catch {}
    }
    return null;
  }
}

function formatHttpError(status, bodyText, baseUrl) {
  let detail = bodyText?.slice(0, 260) || '';
  try {
    const parsed = JSON.parse(bodyText);
    detail = parsed?.error?.message || parsed?.message || detail;
  } catch {
    // keep text snippet
  }

  if (status === 401 || status === 403) {
    return `OmniRoute auth failed (${status}): ${detail || 'Check your OmniRoute API key in Settings.'}`;
  }
  if (status === 404) {
    return `Endpoint not found (404) at ${baseUrl}. Make sure Base URL ends with /v1 (e.g. http://localhost:20128/v1).`;
  }
  if (status === 429) {
    return `OmniRoute rate-limited (429): ${detail || 'Try again or add fallback providers in OmniRoute.'}`;
  }
  return `OmniRoute HTTP ${status}: ${detail || 'Request failed'}`;
}

/**
 * Extracts a generated/edited image (data URL or remote URL) from any OmniRoute / OpenAI /
 * OpenRouter / Gemini multimodal response envelope.
 * @returns {{ dataUrl?: string, remoteUrl?: string } | null}
 */
export function extractGeneratedImageFromResponse(json) {
  if (!json || typeof json !== 'object') return null;

  const normalizeDataOrUrl = (val, mime = 'image/png') => {
    if (!val || typeof val !== 'string') return null;
    const trimmed = val.trim();
    if (trimmed.startsWith('data:image/')) return { dataUrl: trimmed };
    if (/^https?:\/\//i.test(trimmed)) return { remoteUrl: trimmed };
    // Raw base64 payload
    if (trimmed.length > 100 && /^[A-Za-z0-9+/=\r\n]+$/.test(trimmed)) {
      return { dataUrl: `data:${mime};base64,${trimmed.replace(/\s+/g, '')}` };
    }
    return null;
  };

  // 1. OpenAI Images API format: { data: [{ b64_json, url }] }
  const firstData = Array.isArray(json.data) ? json.data[0] : null;
  if (firstData) {
    if (firstData.b64_json) {
      return normalizeDataOrUrl(firstData.b64_json, firstData.mime_type || 'image/png');
    }
    if (firstData.url) {
      return normalizeDataOrUrl(firstData.url);
    }
    if (firstData.image) {
      return normalizeDataOrUrl(firstData.image);
    }
  }

  // 2. Chat Completions multimodal output: choices[0].message.images[] (OpenRouter / OmniRoute / Gemini bridge)
  const message = json.choices?.[0]?.message;
  if (message) {
    if (Array.isArray(message.images)) {
      for (const img of message.images) {
        const hit =
          normalizeDataOrUrl(img?.image_url?.url) ||
          normalizeDataOrUrl(img?.url) ||
          normalizeDataOrUrl(img?.b64_json, img?.mime_type || 'image/png') ||
          normalizeDataOrUrl(img?.data, img?.mime_type || 'image/png') ||
          normalizeDataOrUrl(img);
        if (hit) return hit;
      }
    }

    // 3. Multimodal content parts array
    if (Array.isArray(message.content)) {
      for (const part of message.content) {
        if (!part || typeof part !== 'object') continue;
        const inline = part.inline_data || part.inlineData;
        if (inline?.data) {
          return normalizeDataOrUrl(inline.data, inline.mime_type || inline.mimeType || 'image/png');
        }
        const hit =
          normalizeDataOrUrl(part.image_url?.url) ||
          normalizeDataOrUrl(part.b64_json, part.mime_type || 'image/png') ||
          normalizeDataOrUrl(part.source?.data, part.source?.media_type || 'image/png') ||
          (part.type === 'image' ? normalizeDataOrUrl(part.data || part.url, part.mime_type || 'image/png') : null);
        if (hit) return hit;
      }
    }

    // 4. Markdown image embedded in text response: ![alt](data:image/... or https://...)
    if (typeof message.content === 'string') {
      const dataMatch = message.content.match(/data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+/);
      if (dataMatch) return { dataUrl: dataMatch[0] };
      const mdUrlMatch = message.content.match(/!\[[^\]]*\]\((https?:\/\/[^)\s]+)\)/);
      if (mdUrlMatch) return { remoteUrl: mdUrlMatch[1] };
    }
  }

  // 5. Raw Gemini candidates passthrough
  const parts = json.candidates?.[0]?.content?.parts;
  if (Array.isArray(parts)) {
    for (const part of parts) {
      const inline = part?.inlineData || part?.inline_data;
      if (inline?.data) {
        return normalizeDataOrUrl(inline.data, inline.mimeType || inline.mime_type || 'image/png');
      }
    }
  }

  return null;
}

/**
 * Resolves an extracted image reference into an always-safe base64 dataUrl.
 */
async function resolveExtractedImageToDataUrl(extracted, fetchImpl = fetch) {
  if (!extracted) return null;
  if (extracted.dataUrl) return extracted.dataUrl;
  if (extracted.remoteUrl) {
    const res = await fetchWithTimeout(extracted.remoteUrl, { method: 'GET' }, 45000, fetchImpl);
    if (!res.ok) {
      throw new Error(`Failed to download generated image URL (HTTP ${res.status})`);
    }
    const contentType = (res.headers.get('content-type') || 'image/png').split(';')[0].trim();
    const buf = await res.arrayBuffer();
    return `data:${contentType};base64,${arrayBufferToBase64(buf)}`;
  }
  return null;
}

/**
 * Chooses the best initial OmniRoute image-edit protocol based on model name & user setting.
 */
export function selectImageEditProtocol(profile) {
  if (profile.imageEditProtocol === 'chat-multimodal' || profile.imageEditProtocol === 'images-edits') {
    return profile.imageEditProtocol;
  }
  const model = String(profile.imageEditModel || '').toLowerCase();
  // Models typically exposed via OpenAI /v1/images/edits
  if (/(gpt-image|dall-e|flux|kontext|qwen-image|sdxl|stable-diffusion|seededit|ideogram)/i.test(model)) {
    return 'images-edits';
  }
  // Gemini Image / Nano Banana / OpenRouter / OmniRoute 'auto' work great via chat/completions modalities
  return 'chat-multimodal';
}

function extractGeminiText(json) {
  const parts = json?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) return '';
  return parts
    .filter((p) => typeof p?.text === 'string' && !p?.thought)
    .map((p) => p.text)
    .join('\n')
    .trim();
}

function formatGeminiHttpError(status, bodyText) {
  let detail = bodyText?.slice(0, 260) || '';
  try {
    const parsed = JSON.parse(bodyText);
    detail = parsed?.error?.message || parsed?.message || detail;
  } catch {
    // keep text snippet
  }
  if (status === 400 && /API key not valid/i.test(detail)) {
    return 'Google AI Studio API key is invalid. Check your key from aistudio.google.com/apikey.';
  }
  if (status === 401 || status === 403) {
    return `Google AI Studio auth failed (${status}): ${detail || 'Check your Gemini API key.'}`;
  }
  if (status === 429) {
    return `Google AI Studio rate-limited (429): ${detail || 'Quota exceeded. Wait a moment or add extra keys.'}`;
  }
  return `Gemini API HTTP ${status}: ${detail || 'Request failed'}`;
}

/**
 * Tests a Vertex AI Express Mode key (`AQ.*`) via a minimal :generateContent ping
 * (Vertex Express does not expose a public GET /models listing route).
 */
async function testVertexExpressConnection(profile, fetchImpl = fetch) {
  const started = Date.now();
  const keys = parseApiKeys(profile.apiKey);
  if (keys.length === 0) {
    throw new Error('Missing Vertex AI Express API key (AQ.*).');
  }

  const probeModel =
    profile.visionModel && profile.visionModel !== 'auto'
      ? profile.visionModel
      : 'gemini-2.5-flash';
  const vertexProfile = {
    ...profile,
    providerType: 'vertex-express',
    baseUrl: /aiplatform\.googleapis\.com/i.test(profile.baseUrl || '')
      ? profile.baseUrl
      : VERTEX_EXPRESS_BASE_URL
  };

  await callGeminiGenerateContent(vertexProfile, {
    model: probeModel,
    parts: [{ text: 'Reply with OK' }],
    jsonMode: false,
    temperature: 0,
    maxTokens: 8,
    retries: 0,
    fetchImpl
  });

  const models = [...new Set([probeModel, ...VERTEX_EXPRESS_MODELS])];
  return {
    ok: true,
    models,
    rawCount: models.length,
    latencyMs: Date.now() - started,
    resolvedProvider: 'vertex-express'
  };
}

/**
 * Fetches available Gemini models from Google AI Studio GET /v1beta/models,
 * OR validates a Vertex AI Express Mode (`AQ.*`) key via aiplatform.googleapis.com.
 */
export async function fetchGeminiModels(profile, fetchImpl = fetch) {
  const started = Date.now();
  const keys = parseApiKeys(profile.apiKey);
  if (keys.length === 0) {
    throw new Error('Missing Google AI Studio / Vertex Express API key. Create one at aistudio.google.com/apikey.');
  }

  if (isVertexExpressProvider(profile)) {
    return await testVertexExpressConnection(profile, fetchImpl);
  }

  const baseUrl = profile.baseUrl || GEMINI_DEFAULT_BASE_URL;
  const url = buildEndpointUrl(baseUrl, '/models?pageSize=100');
  const headers = {
    'x-goog-api-key': keys[0],
    ...parseCustomHeaders(profile.customHeaders)
  };

  let response;
  try {
    response = await fetchWithTimeout(url, { method: 'GET', headers }, 15000, fetchImpl);
  } catch (err) {
    throw new Error(`Cannot reach Google AI Studio (${err.message})`);
  }

  const text = await response.text();
  if (!response.ok) {
    // AQ.* keys are commonly issued by Vertex AI Express Mode — auto-test aiplatform.googleapis.com on 400/401/403!
    if (isVertexExpressKey(keys[0]) && (response.status === 400 || response.status === 401 || response.status === 403)) {
      try {
        return await testVertexExpressConnection(profile, fetchImpl);
      } catch {
        // Fall through with original + hint
      }
    }
    throw new Error(formatGeminiHttpError(response.status, text));
  }

  const data = JSON.parse(text);
  const rawList = Array.isArray(data?.models) ? data.models : [];
  const models = rawList
    .filter((m) =>
      !Array.isArray(m.supportedGenerationMethods) ||
      m.supportedGenerationMethods.includes('generateContent')
    )
    .map((m) => String(m.name || '').replace(/^models\//, ''))
    .filter((id) => /^gemini/i.test(id));

  const unique = [...new Set(models)];
  return {
    ok: true,
    models: unique,
    rawCount: unique.length,
    latencyMs: Date.now() - started,
    resolvedProvider: 'gemini-aistudio'
  };
}

/**
 * Native Google AI Studio / Vertex AI Express POST .../models/{model}:generateContent
 * Supports JSON vision/text output, native image editing (`responseModalities: ['TEXT', 'IMAGE']`),
 * manga-safe BLOCK_NONE safety filters, automatic multi-key rotation on 429, and automatic
 * AQ.* key routing fallback to Vertex AI Express Mode (`aiplatform.googleapis.com/v1/publishers/google`).
 */
export async function callGeminiGenerateContent(
  profile,
  {
    model,
    systemInstruction = '',
    parts,
    expectImage = false,
    jsonMode = false,
    temperature = 0.2,
    maxTokens = 4096,
    retries = 2,
    fetchImpl = fetch
  }
) {
  const keys = parseApiKeys(profile.apiKey);
  if (keys.length === 0) {
    throw new Error('Missing Google AI Studio / Vertex Express API key. Add it in OmniTorii Settings → Provider.');
  }

  const cleanModel = String(model || 'gemini-2.5-flash').trim().replace(/^models\//, '');
  const initialVertex = isVertexExpressProvider(profile);
  let activeBaseUrl = initialVertex
    ? profile.baseUrl || VERTEX_EXPRESS_BASE_URL
    : profile.baseUrl || GEMINI_DEFAULT_BASE_URL;
  let triedVertexFallback = initialVertex;

  const buildBody = (useJsonMime) => {
    const generationConfig = {
      temperature,
      ...(expectImage ? { responseModalities: ['TEXT', 'IMAGE'] } : { maxOutputTokens: maxTokens }),
      ...(!expectImage && useJsonMime ? { responseMimeType: 'application/json' } : {})
    };
    return {
      ...(systemInstruction && !expectImage
        ? { systemInstruction: { parts: [{ text: systemInstruction }] } }
        : {}),
      contents: [{ role: 'user', parts }],
      generationConfig,
      safetySettings: GEMINI_SAFETY_SETTINGS
    };
  };

  let useJsonMime = Boolean(jsonMode && profile.useJsonResponseFormat);
  const maxAttempts = Math.max(retries + 1, keys.length) + 1;
  const startCursor = geminiKeyCursor;
  let lastError = null;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const apiKey = keys[(startCursor + attempt) % keys.length];
    const url = buildEndpointUrl(activeBaseUrl, `/models/${encodeURIComponent(cleanModel)}:generateContent`);
    const headers = {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey,
      ...parseCustomHeaders(profile.customHeaders)
    };

    try {
      const response = await fetchWithTimeout(
        url,
        {
          method: 'POST',
          headers,
          body: JSON.stringify(buildBody(useJsonMime))
        },
        profile.timeoutMs || 120000,
        fetchImpl
      );
      const text = await response.text();

      if (!response.ok) {
        if (response.status === 400 && useJsonMime && /responseMimeType|JSON/i.test(text)) {
          useJsonMime = false;
          continue;
        }
        // Auto-route AQ.* Vertex AI Express keys if generativelanguage.googleapis.com rejects auth
        if (
          !triedVertexFallback &&
          isVertexExpressKey(apiKey) &&
          (response.status === 400 || response.status === 401 || response.status === 403)
        ) {
          triedVertexFallback = true;
          activeBaseUrl = VERTEX_EXPRESS_BASE_URL;
          continue;
        }
        const err = new Error(formatGeminiHttpError(response.status, text));
        err.status = response.status;
        if ((response.status === 429 || response.status >= 500) && attempt < maxAttempts - 1) {
          lastError = err;
          if (keys.length <= 1) {
            await new Promise((r) => setTimeout(r, 900 * (attempt + 1)));
          }
          continue;
        }
        throw err;
      }

      const json = JSON.parse(text);
      const blockReason = json?.promptFeedback?.blockReason;
      if (blockReason && !json?.candidates?.length) {
        throw new Error(`Gemini blocked the request (${blockReason})`);
      }

      const content = extractGeminiText(json);
      const extractedImg = extractGeneratedImageFromResponse(json);
      if (!content && !extractedImg) {
        const finishReason = json?.candidates?.[0]?.finishReason;
        throw new Error(
          finishReason
            ? `Gemini returned empty output (finishReason: ${finishReason})`
            : 'Gemini returned an empty response'
        );
      }

      // Advance key round-robin cursor cleanly when multiple keys are supplied
      if (keys.length > 1) {
        geminiKeyCursor = (startCursor + attempt + 1) % keys.length;
      }

      return {
        json,
        content,
        extractedImg,
        model: json.modelVersion || cleanModel,
        usage: json.usageMetadata || null
      };
    } catch (err) {
      lastError = err;
      const isTransient = !err.status || err.status === 429 || err.status >= 500;
      if (isTransient && attempt < maxAttempts - 1) {
        if (keys.length <= 1) {
          await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
        }
        continue;
      }
      throw err;
    }
  }

  throw lastError || new Error('Google AI Studio request failed');
}

/**
 * Fetches available models & combos from OmniRoute GET /v1/models OR Google AI Studio GET /v1beta/models
 */
export async function fetchOmniRouteModels(profile, fetchImpl = fetch) {
  if (isGeminiProvider(profile)) {
    return await fetchGeminiModels(profile, fetchImpl);
  }
  const started = Date.now();
  const url = buildEndpointUrl(profile.baseUrl, '/models');
  const headers = buildHeaders(profile, { includeContentType: false });

  let response;
  try {
    response = await fetchWithTimeout(url, { method: 'GET', headers }, 15000, fetchImpl);
  } catch (err) {
    throw new Error(
      `Cannot reach OmniRoute at ${profile.baseUrl}. Is OmniRoute running? (${err.message})`
    );
  }

  const text = await response.text();
  if (!response.ok) {
    throw new Error(formatHttpError(response.status, text, profile.baseUrl));
  }

  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('OmniRoute /models returned non-JSON response');
  }

  const rawList = Array.isArray(data?.data) ? data.data : Array.isArray(data) ? data : [];
  const models = rawList
    .map((m) => (typeof m === 'string' ? m : m?.id || m?.name))
    .filter(Boolean);

  // Always offer OmniRoute smart routing 'auto' first if not already listed
  const unique = [...new Set(['auto', ...models])];

  return {
    ok: true,
    models: unique,
    rawCount: models.length,
    latencyMs: Date.now() - started
  };
}

/**
 * Calls OmniRoute POST /v1/chat/completions with automatic retries on transient errors
 * and automatic fallback when an upstream model doesn't support response_format.
 */
export async function callChatCompletions(profile, payload, { retries = 2, fetchImpl = fetch } = {}) {
  const url = buildEndpointUrl(profile.baseUrl, '/chat/completions');
  const headers = buildHeaders(profile);
  let bodyPayload = { ...payload };
  let lastError = null;

  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const response = await fetchWithTimeout(
        url,
        {
          method: 'POST',
          headers,
          body: JSON.stringify(bodyPayload)
        },
        profile.timeoutMs || 120000,
        fetchImpl
      );

      const text = await response.text();

      if (!response.ok) {
        if (
          response.status === 400 &&
          bodyPayload.response_format &&
          /response_format|json_object|unsupported/i.test(text)
        ) {
          const { response_format, ...withoutFormat } = bodyPayload;
          bodyPayload = withoutFormat;
          continue;
        }

        const err = new Error(formatHttpError(response.status, text, profile.baseUrl));
        err.status = response.status;
        if ((response.status === 429 || response.status >= 500) && attempt < retries) {
          lastError = err;
          await new Promise((r) => setTimeout(r, 900 * (attempt + 1)));
          continue;
        }
        throw err;
      }

      const json = JSON.parse(text);
      const content = extractMessageText(json);
      if (!content && !extractGeneratedImageFromResponse(json)) {
        throw new Error('OmniRoute returned an empty completion');
      }

      return {
        json,
        content,
        model: json.model || bodyPayload.model,
        usage: json.usage || null
      };
    } catch (err) {
      lastError = err;
      const isNetworkOrTransient =
        !err.status || err.status === 429 || err.status >= 500;
      if (isNetworkOrTransient && attempt < retries) {
        await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
        continue;
      }
      throw err;
    }
  }

  throw lastError || new Error('OmniRoute request failed');
}

/**
 * Calls OmniRoute POST /v1/chat/completions expecting an edited image back (Gemini Image / Nano Banana / OpenRouter).
 */
async function callChatImageEdit(profile, { prompt, imageDataUrl, fetchImpl = fetch }) {
  const payload = {
    model: profile.imageEditModel || profile.visionModel || 'auto',
    modalities: ['image', 'text'],
    temperature: 0.25,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: prompt },
          {
            type: 'image_url',
            image_url: {
              url: imageDataUrl,
              detail: 'high'
            }
          }
        ]
      }
    ]
  };

  const res = await callChatCompletions(profile, payload, { retries: 1, fetchImpl });
  const extracted = extractGeneratedImageFromResponse(res.json);
  const dataUrl = await resolveExtractedImageToDataUrl(extracted, fetchImpl);
  if (!dataUrl) {
    const snippet = (res.content || '').slice(0, 140);
    throw new Error(
      `Model "${payload.model}" returned text instead of an edited image${snippet ? `: "${snippet}"` : ''}. Switch to "Aa Text Overlay" mode to use this Vision LLM, or pick an image-editing model (e.g. gemini-2.5-flash-image, Nano-Banana2, gpt-image-1).`
    );
  }
  return {
    dataUrl,
    modelUsed: res.model || payload.model,
    protocolUsed: 'chat-multimodal',
    usage: res.usage || null
  };
}

/**
 * Calls OmniRoute POST /v1/images/edits (tries standard OpenAI multipart/form-data first,
 * with automatic JSON fallback for JSON-based OmniRoute edit providers).
 */
async function callImagesEditsEndpoint(profile, { prompt, imageDataUrl, fetchImpl = fetch }) {
  const url = buildEndpointUrl(profile.baseUrl, '/images/edits');
  const model = profile.imageEditModel || profile.visionModel || 'gpt-image-1';
  const quality = profile.imageEditQuality || 'high';

  // Attempt 1: Standard OpenAI multipart/form-data
  const form = new FormData();
  const blob = dataUrlToBlob(imageDataUrl);
  const ext = blob.type.includes('png') ? 'png' : 'jpg';
  form.append('image', blob, `page.${ext}`);
  form.append('model', model);
  form.append('prompt', prompt);
  if (quality && quality !== 'auto') {
    form.append('quality', quality);
  }

  const multipartHeaders = buildHeaders(profile, { includeContentType: false });
  let response = await fetchWithTimeout(
    url,
    { method: 'POST', headers: multipartHeaders, body: form },
    profile.timeoutMs || 120000,
    fetchImpl
  );
  let text = await response.text();

  // Attempt 2: JSON body fallback (some OmniRoute gateways accept JSON on /v1/images/edits)
  if (!response.ok && (response.status === 400 || response.status === 415 || response.status === 422)) {
    const jsonHeaders = buildHeaders(profile, { includeContentType: true });
    const jsonBody = {
      model,
      prompt,
      image: imageDataUrl,
      response_format: 'b64_json',
      ...(quality && quality !== 'auto' ? { quality } : {})
    };
    const retryRes = await fetchWithTimeout(
      url,
      { method: 'POST', headers: jsonHeaders, body: JSON.stringify(jsonBody) },
      profile.timeoutMs || 120000,
      fetchImpl
    );
    const retryText = await retryRes.text();
    if (retryRes.ok) {
      response = retryRes;
      text = retryText;
    }
  }

  if (!response.ok) {
    const err = new Error(formatHttpError(response.status, text, profile.baseUrl));
    err.status = response.status;
    throw err;
  }

  const json = JSON.parse(text);
  const extracted = extractGeneratedImageFromResponse(json);
  const dataUrl = await resolveExtractedImageToDataUrl(extracted, fetchImpl);
  if (!dataUrl) {
    throw new Error(`OmniRoute /images/edits did not return image data for model "${model}".`);
  }

  return {
    dataUrl,
    modelUsed: json.model || model,
    protocolUsed: 'images-edits',
    usage: json.usage || null
  };
}

/**
 * Translates a single image (or webtoon slice) into JSON bounding boxes (Classic Overlay mode
 * OR Stage-1 script extraction for Guided AI Redraw).
 */
export async function translateImageSlice({
  profile,
  settings,
  imageDataUrl,
  annotatedDataUrl = null,
  anchors = [],
  imageWidth,
  imageHeight,
  sliceIndex = 0,
  sliceTotal = 1,
  contextHistory = [],
  fetchImpl = fetch
}) {
  const started = Date.now();
  const useTwoStage = Boolean(profile.useTwoStage && profile.translationModel?.trim());
  const useGemini = isGeminiProvider(profile);
  const visionImageUrl = annotatedDataUrl || imageDataUrl;
  // Deterministic low temperature for consistent first-try bubble detection & translation
  const visionTemp =
    profile.temperature != null && Number(profile.temperature) > 0.25
      ? Number(profile.temperature)
      : 0;

  if (!useTwoStage) {
    const { systemPrompt, userPrompt } = buildSinglePassPrompt(settings, {
      sliceIndex,
      sliceTotal,
      contextHistory,
      anchors
    });

    let result;
    if (useGemini) {
      result = await callGeminiGenerateContent(profile, {
        model: profile.visionModel || 'gemini-2.5-flash',
        systemInstruction: systemPrompt,
        parts: [
          { text: userPrompt },
          { inlineData: dataUrlToInlineData(visionImageUrl) }
        ],
        jsonMode: true,
        temperature: visionTemp,
        maxTokens: profile.maxTokens || 4096,
        fetchImpl
      });
    } else {
      const payload = {
        model: profile.visionModel || 'auto',
        temperature: visionTemp,
        max_tokens: profile.maxTokens || 4096,
        messages: [
          { role: 'system', content: systemPrompt },
          {
            role: 'user',
            content: [
              { type: 'text', text: userPrompt },
              {
                type: 'image_url',
                image_url: {
                  url: visionImageUrl,
                  detail: 'high'
                }
              }
            ]
          }
        ]
      };

      if (profile.useJsonResponseFormat) {
        payload.response_format = { type: 'json_object' };
      }

      result = await callChatCompletions(profile, payload, { fetchImpl });
    }

    const parsedRegions = parseRegionsResponse(result.content, {
      imageWidth,
      imageHeight,
      requireTranslation: true,
      anchors
    });
    let regions = resolveAnchorsAndDeoverlap(parsedRegions, {
      anchors,
      translateSfx: settings.translateSfx !== false
    });

    // Automatic missed-bubble recovery: if 1..6 high-confidence pre-detected bubbles were skipped
    // (or lost to a malformed JSON line), run tight per-bubble crops in Chrome MV3 (falling back
    // to a targeted batch pass when OffscreenCanvas/createImageBitmap cropping is unavailable).
    const missingAnchors = findMissingHighConfAnchors(regions, anchors);
    if (missingAnchors.length >= 1 && missingAnchors.length <= 6) {
      try {
        const targetLang = settings.targetLang || 'English';
        const translateSfx = settings.translateSfx !== false;
        const crops = await Promise.all(
          missingAnchors.map(async (anchor) => ({
            anchor,
            cropUrl: await cropAnchorFromDataUrl(imageDataUrl, anchor.bbox)
          }))
        );
        const croppedItems = crops.filter((c) => Boolean(c.cropUrl));

        if (croppedItems.length > 0) {
          const cropSystem = [
            'You are OmniTorii, an expert manga translator reading ONE tightly cropped speech bubble or caption box.',
            `Target language: ${targetLang}.`,
            'Transcribe and translate ALL readable foreign text inside this single cropped bubble/box cleanly into natural target-language dialogue.',
            'Group multiple columns inside this single bubble/box into ONE entry.',
            'If the crop contains NO readable text (only empty artwork, a face, or blank space), return {"regions": []}.',
            'Output ONLY valid JSON: {"regions": [{"bbox": [0, 0, 1000, 1000], "original": "...", "translation": "...", "type": "speech", "alignment": "center", "textColor": "#111111", "bgColor": "#ffffff", "bold": false, "rotation": 0}]}'
          ].join('\n');
          const cropUser = `Translate all readable text inside this cropped bubble into ${targetLang}. Return strict JSON.`;

          const perBubbleResults = await Promise.all(
            croppedItems.map(async ({ anchor, cropUrl }) => {
              try {
                let recRes;
                if (useGemini) {
                  recRes = await callGeminiGenerateContent(profile, {
                    model: profile.visionModel || 'gemini-2.5-flash',
                    systemInstruction: cropSystem,
                    parts: [
                      { text: cropUser },
                      { inlineData: dataUrlToInlineData(cropUrl) }
                    ],
                    jsonMode: true,
                    temperature: 0,
                    maxTokens: 512,
                    fetchImpl
                  });
                } else {
                  const recPayload = {
                    model: profile.visionModel || 'auto',
                    temperature: 0,
                    max_tokens: 512,
                    messages: [
                      { role: 'system', content: cropSystem },
                      {
                        role: 'user',
                        content: [
                          { type: 'text', text: cropUser },
                          { type: 'image_url', image_url: { url: cropUrl, detail: 'high' } }
                        ]
                      }
                    ]
                  };
                  if (profile.useJsonResponseFormat) {
                    recPayload.response_format = { type: 'json_object' };
                  }
                  recRes = await callChatCompletions(profile, recPayload, { retries: 0, fetchImpl });
                }

                const cropParsed = parseRegionsResponse(recRes.content, {
                  imageWidth: 1000,
                  imageHeight: 1000,
                  requireTranslation: true
                }).map((r) => (!translateSfx && r.type === 'sfx' ? { ...r, type: 'speech' } : r));

                if (cropParsed.length === 0) return null;

                let merged = cropParsed[0];
                if (cropParsed.length > 1) {
                  const ordered = [...cropParsed].sort((a, b) => {
                    const dy = a.bbox[0] - b.bbox[0];
                    if (Math.abs(dy) > 45) return dy;
                    return b.bbox[1] - a.bbox[1];
                  });
                  const combinedOrig = [];
                  const combinedTr = [];
                  for (const p of ordered) {
                    const o = String(p.original || '').trim();
                    const t = String(p.translation || '').trim();
                    if (o && !combinedOrig.includes(o)) combinedOrig.push(o);
                    if (t && !combinedTr.some((x) => x.toLowerCase() === t.toLowerCase())) {
                      combinedTr.push(t);
                    }
                  }
                  merged = {
                    ...ordered[0],
                    original: combinedOrig.join(' ').trim(),
                    translation: combinedTr.join(' ').trim(),
                    bold: ordered.some((p) => Boolean(p.bold))
                  };
                }

                return {
                  ...merged,
                  anchorId: anchor.id,
                  bbox: [...anchor.bbox]
                };
              } catch {
                return null;
              }
            })
          );

          const recovered = perBubbleResults.filter(Boolean);
          if (recovered.length > 0) {
            regions = resolveAnchorsAndDeoverlap([...regions, ...recovered], {
              anchors,
              translateSfx
            });
          }
        } else {
          const missingList = missingAnchors
            .map((a) => `Badge [${a.id}] (bbox ${JSON.stringify(a.bbox)})`)
            .join(', ');
          const recoverSystem = [
            'You are OmniTorii, a manga translator completing a missed-bubble check.',
            `Target language: ${targetLang}.`,
            'Look ONLY at the specified red-numbered bubble badge(s) on the image.',
            'For each listed badge that contains readable foreign text, return its translation with its exact "anchorId" and "bbox".',
            'If a listed badge is NOT a speech/narration bubble (e.g. a window or empty artwork), omit it.',
            'Output ONLY valid JSON: {"regions": [{"anchorId": 5, "bbox": [ymin, xmin, ymax, xmax], "original": "...", "translation": "...", "type": "speech", "alignment": "center", "textColor": "#111111", "bgColor": "#ffffff", "bold": false, "rotation": 0}]}'
          ].join('\n');
          const recoverUser = `Translate ONLY the text inside: ${missingList}. Return strict JSON.`;

          let recRes;
          if (useGemini) {
            recRes = await callGeminiGenerateContent(profile, {
              model: profile.visionModel || 'gemini-2.5-flash',
              systemInstruction: recoverSystem,
              parts: [
                { text: recoverUser },
                { inlineData: dataUrlToInlineData(visionImageUrl) }
              ],
              jsonMode: true,
              temperature: 0,
              maxTokens: 1024,
              fetchImpl
            });
          } else {
            const recPayload = {
              model: profile.visionModel || 'auto',
              temperature: 0,
              max_tokens: 1024,
              messages: [
                { role: 'system', content: recoverSystem },
                {
                  role: 'user',
                  content: [
                    { type: 'text', text: recoverUser },
                    { type: 'image_url', image_url: { url: visionImageUrl, detail: 'high' } }
                  ]
                }
              ]
            };
            if (profile.useJsonResponseFormat) {
              recPayload.response_format = { type: 'json_object' };
            }
            recRes = await callChatCompletions(profile, recPayload, { retries: 0, fetchImpl });
          }

          const recovered = parseRegionsResponse(recRes.content, {
            imageWidth,
            imageHeight,
            requireTranslation: true,
            anchors: missingAnchors
          }).filter((r) => r.anchorId != null);

          if (recovered.length > 0) {
            regions = resolveAnchorsAndDeoverlap([...regions, ...recovered], {
              anchors,
              translateSfx
            });
          }
        }
      } catch {
        // Non-fatal: keep all regions already translated in Pass 1
      }
    }

    return {
      regions,
      modelUsed: result.model,
      usage: result.usage,
      latencyMs: Date.now() - started,
      mode: 'single-pass'
    };
  }

  // Two-Stage Mode: Stage 1 Vision OCR -> Stage 2 Dedicated Translation Model
  const { systemPrompt: ocrSystem, userPrompt: ocrUser } = buildOcrOnlyPrompt(settings, {
    sliceIndex,
    sliceTotal,
    anchors
  });

  let ocrResult;
  if (useGemini) {
    ocrResult = await callGeminiGenerateContent(profile, {
      model: profile.visionModel || 'gemini-2.5-flash',
      systemInstruction: ocrSystem,
      parts: [
        { text: ocrUser },
        { inlineData: dataUrlToInlineData(visionImageUrl) }
      ],
      jsonMode: true,
      temperature: 0,
      maxTokens: profile.maxTokens || 4096,
      fetchImpl
    });
  } else {
    const ocrPayload = {
      model: profile.visionModel || 'auto',
      temperature: 0,
      max_tokens: profile.maxTokens || 4096,
      messages: [
        { role: 'system', content: ocrSystem },
        {
          role: 'user',
          content: [
            { type: 'text', text: ocrUser },
            {
              type: 'image_url',
              image_url: {
                url: visionImageUrl,
                detail: 'high'
              }
            }
          ]
        }
      ]
    };
    if (profile.useJsonResponseFormat) {
      ocrPayload.response_format = { type: 'json_object' };
    }
    ocrResult = await callChatCompletions(profile, ocrPayload, { fetchImpl });
  }

  const rawOcrRegions = parseRegionsResponse(ocrResult.content, {
    imageWidth,
    imageHeight,
    requireTranslation: false,
    anchors
  });
  const ocrRegions = resolveAnchorsAndDeoverlap(rawOcrRegions, {
    anchors,
    translateSfx: settings.translateSfx !== false
  });

  if (ocrRegions.length === 0) {
    return {
      regions: [],
      modelUsed: `${ocrResult.model} -> ${profile.translationModel}`,
      usage: ocrResult.usage,
      latencyMs: Date.now() - started,
      mode: 'two-stage'
    };
  }

  const { systemPrompt: trSystem, userPrompt: trUser } = buildTextTranslationPrompt(
    settings,
    ocrRegions,
    { contextHistory }
  );

  let trResult;
  if (useGemini) {
    trResult = await callGeminiGenerateContent(profile, {
      model: profile.translationModel.trim(),
      systemInstruction: trSystem,
      parts: [{ text: trUser }],
      jsonMode: true,
      temperature: profile.temperature ?? 0.25,
      maxTokens: profile.maxTokens || 4096,
      fetchImpl
    });
  } else {
    const trPayload = {
      model: profile.translationModel.trim(),
      temperature: profile.temperature ?? 0.25,
      max_tokens: profile.maxTokens || 4096,
      messages: [
        { role: 'system', content: trSystem },
        { role: 'user', content: trUser }
      ]
    };
    if (profile.useJsonResponseFormat) {
      trPayload.response_format = { type: 'json_object' };
    }
    trResult = await callChatCompletions(profile, trPayload, { fetchImpl });
  }

  const translatedRegions = mergeStageTwoTranslations(ocrRegions, trResult.content);

  return {
    regions: translatedRegions,
    modelUsed: `${ocrResult.model} -> ${trResult.model}`,
    usage: trResult.usage || ocrResult.usage,
    latencyMs: Date.now() - started,
    mode: 'two-stage'
  };
}

/**
 * Smart AI Image Redraw: regenerates/edits the image directly via OmniRoute so original text
 * is natively inpainted and translated lettering/SFX is drawn cleanly into the artwork.
 *
 * - If `profile.guidedRedraw` is true, first runs Vision LLM translation to obtain an accurate
 *   script (with glossary & chapter context) — skipping image generation entirely if 0 text blocks exist!
 * - Auto-selects between `/v1/chat/completions` (`modalities: ["image", "text"]`) and
 *   `/v1/images/edits`, automatically falling back to the alternate protocol in `auto` mode.
 */
export async function redrawImageSlice({
  profile,
  settings,
  imageDataUrl,
  imageWidth,
  imageHeight,
  sliceIndex = 0,
  sliceTotal = 1,
  contextHistory = [],
  fetchImpl = fetch
}) {
  const started = Date.now();
  let guidedRegions = [];
  let visionModelUsed = '';

  if (profile.guidedRedraw) {
    const scriptRes = await translateImageSlice({
      profile,
      settings,
      imageDataUrl,
      imageWidth,
      imageHeight,
      sliceIndex,
      sliceTotal,
      contextHistory,
      fetchImpl
    });
    guidedRegions = scriptRes.regions || [];
    visionModelUsed = scriptRes.modelUsed || '';

    // If Vision LLM confirms there is no translatable text on this page/slice, skip expensive image redraw!
    if (guidedRegions.length === 0) {
      return {
        redrawnDataUrl: null,
        unchanged: true,
        regions: [],
        modelUsed: visionModelUsed,
        mode: 'ai-redraw-guided',
        latencyMs: Date.now() - started
      };
    }
  }

  const prompt = buildImageRedrawPrompt(settings, {
    sliceIndex,
    sliceTotal,
    contextHistory,
    guidedRegions
  });

  let editResult;
  if (isGeminiProvider(profile)) {
    const imgModel = profile.imageEditModel || 'gemini-2.5-flash-image';
    const gemRes = await callGeminiGenerateContent(profile, {
      model: imgModel,
      parts: [
        { text: prompt },
        { inlineData: dataUrlToInlineData(imageDataUrl) }
      ],
      expectImage: true,
      temperature: 0.25,
      fetchImpl
    });
    const dataUrl = await resolveExtractedImageToDataUrl(gemRes.extractedImg, fetchImpl);
    if (!dataUrl) {
      throw new Error(
        `Gemini model "${imgModel}" returned text instead of an image. Select an image-generation model like "gemini-2.5-flash-image" or "gemini-3-pro-image-preview".`
      );
    }
    editResult = {
      dataUrl,
      modelUsed: gemRes.model,
      protocolUsed: 'gemini-native',
      usage: gemRes.usage
    };
  } else {
    const primary = selectImageEditProtocol(profile);
    const canFallback = profile.imageEditProtocol === 'auto';

    try {
      editResult =
        primary === 'images-edits'
          ? await callImagesEditsEndpoint(profile, { prompt, imageDataUrl, fetchImpl })
          : await callChatImageEdit(profile, { prompt, imageDataUrl, fetchImpl });
    } catch (primaryErr) {
      if (!canFallback || primaryErr.status === 401 || primaryErr.status === 403) {
        throw primaryErr;
      }
      try {
        editResult =
          primary === 'images-edits'
            ? await callChatImageEdit(profile, { prompt, imageDataUrl, fetchImpl })
            : await callImagesEditsEndpoint(profile, { prompt, imageDataUrl, fetchImpl });
      } catch (fallbackErr) {
        throw new Error(
          `AI Redraw failed via both protocols. Primary (${primary}): ${primaryErr.message} | Fallback: ${fallbackErr.message}`
        );
      }
    }
  }

  return {
    redrawnDataUrl: editResult.dataUrl,
    unchanged: false,
    regions: guidedRegions,
    modelUsed: visionModelUsed
      ? `${visionModelUsed} + ${editResult.modelUsed}`
      : editResult.modelUsed,
    protocolUsed: editResult.protocolUsed,
    mode: profile.guidedRedraw ? 'ai-redraw-guided' : 'ai-redraw-direct',
    usage: editResult.usage,
    latencyMs: Date.now() - started
  };
}
