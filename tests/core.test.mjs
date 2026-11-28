import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import { DEFAULT_GEMINI_PROFILE, DEFAULT_PROFILE, DEFAULT_SETTINGS } from '../shared/constants.js';
import { getActiveProfile, normalizeProfile, normalizeSettings } from '../shared/storage.js';
import {
  buildImageRedrawPrompt,
  buildOcrOnlyPrompt,
  buildSinglePassPrompt,
  buildTextTranslationPrompt
} from '../shared/prompt-builder.js';
import {
  computeIoU,
  deduplicateRegions,
  extractJsonFromText,
  mapSliceRegionToFullImage,
  mergeStageTwoTranslations,
  normalizeBbox,
  parseRegionsResponse
} from '../shared/response-parser.js';
import {
  buildEndpointUrl,
  extractGeneratedImageFromResponse,
  fetchOmniRouteModels,
  isGeminiProvider,
  parseApiKeys,
  redrawImageSlice,
  selectImageEditProtocol,
  translateImageSlice
} from '../shared/omniroute-client.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function loadContentModule(relPath) {
  const code = fs.readFileSync(path.join(ROOT, relPath), 'utf8');
  const sandbox = {
    globalThis: {},
    TextEncoder,
    Uint8Array,
    Uint8ClampedArray,
    Uint32Array,
    Int32Array,
    Float32Array,
    DataView,
    Map,
    Blob,
    Date,
    Math,
    Number,
    String,
    Array,
    Object,
    JSON
  };
  sandbox.globalThis = sandbox;
  sandbox.__OMNITORII__ = {
    clamp: (v, min, max) => Math.max(min, Math.min(max, v))
  };
  vm.runInNewContext(code, sandbox, { filename: relPath });
  return sandbox.__OMNITORII__;
}

test('Manifest V3 references valid existing files and icons', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.background.type, 'module');

  const filesToCheck = [
    manifest.action.default_popup,
    manifest.options_ui.page,
    manifest.background.service_worker,
    ...Object.values(manifest.icons),
    ...manifest.content_scripts.flatMap((cs) => [...(cs.css || []), ...(cs.js || [])])
  ];

  for (const rel of filesToCheck) {
    const abs = path.join(ROOT, rel);
    assert.ok(fs.existsSync(abs), `Missing manifest asset: ${rel}`);
  }
});

test('extractJsonFromText handles fenced JSON, reasoning tags, and trailing commas', () => {
  const messy = `
    <think>Let me locate the bubbles carefully...</think>
    Here is the JSON result:
    \`\`\`json
    {
      "regions": [
        { "bbox": [100, 200, 300, 400], "original": "こんにちは", "translation": "Hello!", },
      ],
    }
    \`\`\`
    Hope that helps!
  `;
  const parsed = extractJsonFromText(messy);
  assert.equal(parsed.regions.length, 1);
  assert.equal(parsed.regions[0].translation, 'Hello!');
});

test('normalizeBbox handles 0..1000, 0..1 floats, pixel coords, and object shapes', () => {
  assert.deepEqual(normalizeBbox([100, 200, 350, 500]), [100, 200, 350, 500]);
  assert.deepEqual(normalizeBbox([0.1, 0.2, 0.4, 0.8]), [100, 200, 400, 800]);
  assert.deepEqual(normalizeBbox([200, 400, 1200, 1600], 2000, 2000), [100, 200, 600, 800]);
  assert.deepEqual(normalizeBbox({ x: 150, y: 200, width: 300, height: 120 }), [200, 150, 320, 450]);
  // Swapped coordinates get corrected
  assert.deepEqual(normalizeBbox([500, 600, 200, 100]), [200, 100, 500, 600]);
  // Degenerate box rejected
  assert.equal(normalizeBbox([100, 100, 102, 102]), null);
});

test('parseRegionsResponse normalizes types, aliases, and filters empty items', () => {
  const raw = JSON.stringify({
    regions: [
      { box_2d: [50, 100, 250, 450], text: 'やめて！', translatedText: 'Stop it!', type: 'speech', bold: true },
      { bbox: [300, 300, 301, 301], original: 'tiny', translation: 'ignored' },
      { bbox: [400, 100, 550, 500], original: 'ドン！', translation: 'BOOM!', type: 'sfx', bgColor: 'complex' }
    ]
  });

  const regions = parseRegionsResponse(raw);
  assert.equal(regions.length, 2);
  assert.equal(regions[0].translation, 'Stop it!');
  assert.equal(regions[0].bold, true);
  assert.equal(regions[1].type, 'sfx');
  assert.equal(regions[1].bgColor, 'complex');
});

test('tall slice mapping & IoU deduplication merges overlapping webtoon bubbles cleanly', () => {
  const fullH = 4000;
  // Slice 1 covers y=[0..1600], Slice 2 covers y=[1420..3020]
  const regFromSlice1 = mapSliceRegionToFullImage(
    { id: 1, bbox: [900, 200, 990, 700], original: '待って', translation: 'Wait' },
    { y: 0, height: 1600 },
    fullH
  );
  const regFromSlice2 = mapSliceRegionToFullImage(
    { id: 2, bbox: [12, 205, 110, 705], original: '待って！', translation: 'Wait for me!' },
    { y: 1420, height: 1600 },
    fullH
  );

  const iou = computeIoU(regFromSlice1.bbox, regFromSlice2.bbox);
  assert.ok(iou > 0.5, `Expected strong overlap IoU, got ${iou}`);

  const deduped = deduplicateRegions([regFromSlice1, regFromSlice2]);
  assert.equal(deduped.length, 1);
  assert.equal(deduped[0].translation, 'Wait for me!');
});

test('mergeStageTwoTranslations maps translated lines back to OCR boxes by id', () => {
  const ocr = [
    { id: 1, bbox: [10, 10, 100, 200], original: 'おはよう', translation: 'おはよう', type: 'speech' },
    { id: 2, bbox: [200, 10, 300, 200], original: '行くぞ！', translation: '行くぞ！', type: 'speech' }
  ];
  const stage2 = JSON.stringify({
    translations: [
      { id: 2, translation: "Let's go!" },
      { id: 1, translation: 'Good morning!' }
    ]
  });
  const merged = mergeStageTwoTranslations(ocr, stage2);
  assert.equal(merged[0].translation, 'Good morning!');
  assert.equal(merged[1].translation, "Let's go!");
});

test('prompt builder includes glossary, context memory, style, and slice hints', () => {
  const settings = normalizeSettings({
    targetLang: 'Indonesian',
    sourceLang: 'Japanese',
    keepHonorifics: true,
    translateSfx: false,
    glossary: [{ source: '先輩', target: 'Senpai' }],
    customInstructions: 'Keep jokes punchy.'
  });

  const { systemPrompt, userPrompt } = buildSinglePassPrompt(settings, {
    sliceIndex: 1,
    sliceTotal: 3,
    contextHistory: [{ lines: ['田中 => Tanaka'] }]
  });

  assert.match(systemPrompt, /Indonesian/);
  assert.match(systemPrompt, /"先輩" => "Senpai"/);
  assert.match(systemPrompt, /Tanaka/);
  assert.match(systemPrompt, /Keep jokes punchy/);
  assert.match(systemPrompt, /Ignore decorative sound effects/);
  assert.match(userPrompt, /slice 2 of 3/i);

  const ocr = buildOcrOnlyPrompt(settings);
  assert.match(ocr.systemPrompt, /0\.\.1000/);

  const tr = buildTextTranslationPrompt(settings, [{ id: 1, original: '先輩！', type: 'speech' }]);
  assert.match(tr.userPrompt, /先輩！/);
});

test('OmniRoute client: fetches /v1/models, handles optional API key, and prepends auto', async () => {
  assert.equal(buildEndpointUrl('http://localhost:20128/v1/', '/models'), 'http://localhost:20128/v1/models');

  let capturedAuth = null;
  let capturedUrl = null;
  const mockFetch = async (url, init) => {
    capturedUrl = url;
    capturedAuth = init.headers?.Authorization ?? null;
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        data: [{ id: 'gemini-2.5-flash' }, { id: 'openai/gpt-4o' }, { id: 'my-manga-combo' }]
      })
    };
  };

  const localNoKey = normalizeProfile({ baseUrl: 'http://localhost:20128/v1', apiKey: '' });
  const res = await fetchOmniRouteModels(localNoKey, mockFetch);
  assert.equal(capturedUrl, 'http://localhost:20128/v1/models');
  assert.equal(capturedAuth, null);
  assert.deepEqual(res.models, ['auto', 'gemini-2.5-flash', 'openai/gpt-4o', 'my-manga-combo']);

  const withKey = normalizeProfile({ baseUrl: 'http://localhost:20128/v1', apiKey: 'sk-omni-secret' });
  await fetchOmniRouteModels(withKey, mockFetch);
  assert.equal(capturedAuth, 'Bearer sk-omni-secret');
});

test('OmniRoute client: Single-pass falls back cleanly if response_format is rejected', async () => {
  let calls = 0;
  const mockFetch = async (_url, init) => {
    calls++;
    const body = JSON.parse(init.body);
    if (calls === 1 && body.response_format) {
      return {
        ok: false,
        status: 400,
        text: async () => JSON.stringify({ error: { message: 'response_format json_object is unsupported by this model' } })
      };
    }
    assert.equal(body.response_format, undefined);
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        model: 'omni/gemini-2.5-flash',
        choices: [{
          message: {
            content: '```json\n{"regions":[{"bbox":[100,100,300,400],"original":"何！？","translation":"What?!","type":"speech"}]}\n```'
          }
        }]
      })
    };
  };

  const profile = normalizeProfile({ ...DEFAULT_PROFILE, visionModel: 'auto', useJsonResponseFormat: true });
  const res = await translateImageSlice({
    profile,
    settings: DEFAULT_SETTINGS,
    imageDataUrl: 'data:image/jpeg;base64,AAAA',
    imageWidth: 800,
    imageHeight: 1200,
    fetchImpl: mockFetch
  });

  assert.equal(calls, 2);
  assert.equal(res.mode, 'single-pass');
  assert.equal(res.modelUsed, 'omni/gemini-2.5-flash');
  assert.equal(res.regions.length, 1);
  assert.equal(res.regions[0].translation, 'What?!');
});

test('OmniRoute client: Two-stage mode runs Vision OCR then separate Translation LLM', async () => {
  const modelsCalled = [];
  const mockFetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    modelsCalled.push(body.model);

    if (modelsCalled.length === 1) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          model: 'vision-ocr-combo',
          choices: [{
            message: {
              content: JSON.stringify({
                regions: [{ id: 1, bbox: [120, 150, 280, 480], original: 'すごい！', type: 'speech' }]
              })
            }
          }]
        })
      };
    }

    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        model: 'deepseek-translator',
        choices: [{
          message: {
            content: JSON.stringify({
              translations: [{ id: 1, translation: 'Amazing!' }]
            })
          }
        }]
      })
    };
  };

  const profile = normalizeProfile({
    ...DEFAULT_PROFILE,
    visionModel: 'vision-ocr-combo',
    translationModel: 'deepseek-translator',
    useTwoStage: true
  });

  const res = await translateImageSlice({
    profile,
    settings: DEFAULT_SETTINGS,
    imageDataUrl: 'data:image/jpeg;base64,AAAA',
    imageWidth: 800,
    imageHeight: 1200,
    fetchImpl: mockFetch
  });

  assert.deepEqual(modelsCalled, ['vision-ocr-combo', 'deepseek-translator']);
  assert.equal(res.mode, 'two-stage');
  assert.equal(res.modelUsed, 'vision-ocr-combo -> deepseek-translator');
  assert.equal(res.regions[0].translation, 'Amazing!');
});

test('computeVerticalSlices preserves normal pages and cleanly slices tall webtoons', () => {
  const proc = loadContentModule('content/image-processor.js');

  // Normal manga page (900 x 1300) -> 1 slice
  const single = proc.computeVerticalSlices(900, 1300, DEFAULT_SETTINGS);
  assert.equal(single.length, 1);
  assert.equal(single[0].y, 0);
  assert.equal(single[0].sliceHeight, 1300);

  // Tall webtoon strip (800 x 6000) -> multiple overlapping slices covering full height
  const tall = proc.computeVerticalSlices(800, 6000, DEFAULT_SETTINGS);
  assert.ok(tall.length >= 4, `Expected >= 4 slices, got ${tall.length}`);
  assert.equal(tall[0].y, 0);
  const last = tall[tall.length - 1];
  assert.equal(last.y + last.sliceHeight, 6000);
  for (let i = 1; i < tall.length; i++) {
    assert.ok(tall[i].y < tall[i - 1].y + tall[i - 1].sliceHeight, 'Adjacent slices must overlap');
  }
});

test('ZIP builder produces valid PKZIP archive structure with intact file payloads', () => {
  const zipMod = loadContentModule('content/zip-builder.js');
  const f1 = new TextEncoder().encode('hello page 1');
  const f2 = new TextEncoder().encode('hello page 2!');
  const archive = zipMod.buildZipBytes([
    { name: 'page-001.txt', bytes: f1 },
    { name: 'page-002.txt', bytes: f2 }
  ]);

  // Starts with Local File Header signature PK\x03\x04
  assert.equal(archive[0], 0x50);
  assert.equal(archive[1], 0x4b);
  assert.equal(archive[2], 0x03);
  assert.equal(archive[3], 0x04);

  // Ends with EOCD signature PK\x05\x06 at -22 bytes
  const eocdOffset = archive.length - 22;
  const view = new DataView(archive.buffer, archive.byteOffset, archive.byteLength);
  assert.equal(view.getUint32(eocdOffset, true), 0x06054b50);
  assert.equal(view.getUint16(eocdOffset + 8, true), 2);
  assert.equal(view.getUint16(eocdOffset + 10, true), 2);

  // File payload is present intact
  const decoded = new TextDecoder().decode(archive);
  assert.ok(decoded.includes('page-001.txt'));
  assert.ok(decoded.includes('hello page 2!'));
});

test('settings normalization recovers safely from corrupted/partial storage', () => {
  const s = normalizeSettings({ activeProfileId: 'nonexistent', maxConcurrency: 99, profiles: [] });
  assert.equal(s.profiles.length, 2);
  assert.equal(s.activeProfileId, s.profiles[0].id);
  assert.equal(s.maxConcurrency, 6);
  assert.equal(getActiveProfile(s).baseUrl, 'http://localhost:20128/v1');
  assert.equal(getActiveProfile(s).renderMode, 'ai-redraw');
  assert.equal(s.profiles[1].providerType, 'gemini-aistudio');
});

test('extractGeneratedImageFromResponse parses all OmniRoute/OpenAI/Gemini image response formats', () => {
  const sampleB64 = 'A'.repeat(120);

  // 1. OpenAI /v1/images/edits b64_json
  assert.deepEqual(
    extractGeneratedImageFromResponse({ data: [{ b64_json: sampleB64 }] }),
    { dataUrl: `data:image/png;base64,${sampleB64}` }
  );

  // 2. OpenAI /v1/images/edits url
  assert.deepEqual(
    extractGeneratedImageFromResponse({ data: [{ url: 'https://cdn.example.com/out.png' }] }),
    { remoteUrl: 'https://cdn.example.com/out.png' }
  );

  // 3. OpenRouter / OmniRoute chat choices[0].message.images
  assert.deepEqual(
    extractGeneratedImageFromResponse({
      choices: [{ message: { images: [{ image_url: { url: 'data:image/png;base64,XYZ123' } }] } }]
    }),
    { dataUrl: 'data:image/png;base64,XYZ123' }
  );

  // 4. Multimodal content array inline_data
  assert.deepEqual(
    extractGeneratedImageFromResponse({
      choices: [{ message: { content: [{ inline_data: { mime_type: 'image/webp', data: sampleB64 } }] } }]
    }),
    { dataUrl: `data:image/webp;base64,${sampleB64}` }
  );

  // 5. Markdown inline image
  assert.deepEqual(
    extractGeneratedImageFromResponse({
      choices: [{ message: { content: 'Here is the translated page:\n![out](data:image/jpeg;base64,ABC999)' } }]
    }),
    { dataUrl: 'data:image/jpeg;base64,ABC999' }
  );

  // 6. Gemini raw candidates passthrough
  assert.deepEqual(
    extractGeneratedImageFromResponse({
      candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: sampleB64 } }] } }]
    }),
    { dataUrl: `data:image/png;base64,${sampleB64}` }
  );
});

test('selectImageEditProtocol picks optimal OmniRoute endpoint per model family', () => {
  assert.equal(selectImageEditProtocol({ imageEditProtocol: 'auto', imageEditModel: 'gemini-2.5-flash-image' }), 'chat-multimodal');
  assert.equal(selectImageEditProtocol({ imageEditProtocol: 'auto', imageEditModel: 'Nano-Banana2' }), 'chat-multimodal');
  assert.equal(selectImageEditProtocol({ imageEditProtocol: 'auto', imageEditModel: 'gpt-image-1' }), 'images-edits');
  assert.equal(selectImageEditProtocol({ imageEditProtocol: 'auto', imageEditModel: 'flux-kontext-pro' }), 'images-edits');
  assert.equal(selectImageEditProtocol({ imageEditProtocol: 'images-edits', imageEditModel: 'gemini-2.5-flash-image' }), 'images-edits');
});

test('buildImageRedrawPrompt embeds guided translation script, glossary, and art-fidelity rules', () => {
  const prompt = buildImageRedrawPrompt(
    normalizeSettings({ targetLang: 'English', glossary: [{ source: '領域展開', target: 'Domain Expansion' }] }),
    {
      guidedRegions: [
        { bbox: [80, 650, 260, 920], type: 'speech', original: '領域展開！', translation: 'Domain Expansion!' }
      ],
      sliceIndex: 0,
      sliceTotal: 2
    }
  );
  assert.match(prompt, /PRESERVE 100% of the original artwork/);
  assert.match(prompt, /EXACT TRANSLATION SCRIPT/);
  assert.match(prompt, /Replace "領域展開！" -> "Domain Expansion!"/);
  assert.match(prompt, /\[speech \| top-right\]/);
  assert.match(prompt, /vertical slice 1 of 2/i);
});

test('redrawImageSlice (Guided mode) runs Vision script then AI redraw and skips textless panels', async () => {
  const calls = [];
  const fakePngDataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

  // Case A: Page has text -> 1 Vision call + 1 Image Edit call with exact script
  const mockFetchWithText = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, model: body.model, modalities: body.modalities, body });

    if (calls.length === 1) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          model: 'gemini-2.5-flash',
          choices: [{
            message: {
              content: JSON.stringify({
                regions: [{ bbox: [100, 100, 300, 400], original: '行くぞ！', translation: "Let's go!", type: 'speech' }]
              })
            }
          }]
        })
      };
    }

    // Second call should include modalities: ['image', 'text'] and our guided script
    const promptText = body.messages[0].content[0].text;
    assert.match(promptText, /Let's go!/);
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        model: 'gemini-2.5-flash-image',
        choices: [{
          message: {
            images: [{ image_url: { url: fakePngDataUrl } }]
          }
        }]
      })
    };
  };

  const profile = normalizeProfile({
    ...DEFAULT_PROFILE,
    renderMode: 'ai-redraw',
    visionModel: 'gemini-2.5-flash',
    imageEditModel: 'gemini-2.5-flash-image',
    guidedRedraw: true,
    imageEditProtocol: 'auto'
  });

  const res = await redrawImageSlice({
    profile,
    settings: DEFAULT_SETTINGS,
    imageDataUrl: fakePngDataUrl,
    imageWidth: 800,
    imageHeight: 1200,
    fetchImpl: mockFetchWithText
  });

  assert.equal(calls.length, 2);
  assert.equal(res.unchanged, false);
  assert.equal(res.redrawnDataUrl, fakePngDataUrl);
  assert.equal(res.mode, 'ai-redraw-guided');
  assert.equal(res.modelUsed, 'gemini-2.5-flash + gemini-2.5-flash-image');
  assert.equal(res.regions.length, 1);

  // Case B: Silent textless panel -> skips image generation entirely!
  let silentCalls = 0;
  const mockFetchSilent = async () => {
    silentCalls++;
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        model: 'gemini-2.5-flash',
        choices: [{ message: { content: JSON.stringify({ regions: [] }) } }]
      })
    };
  };

  const silentRes = await redrawImageSlice({
    profile,
    settings: DEFAULT_SETTINGS,
    imageDataUrl: fakePngDataUrl,
    imageWidth: 800,
    imageHeight: 1200,
    fetchImpl: mockFetchSilent
  });

  assert.equal(silentCalls, 1);
  assert.equal(silentRes.unchanged, true);
  assert.equal(silentRes.redrawnDataUrl, null);
});

test('redrawImageSlice (Direct mode) auto-falls back from /images/edits multipart to JSON and across protocols', async () => {
  const fakePngDataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const outB64 = 'B'.repeat(120);
  const visited = [];

  const mockFetch = async (url, init) => {
    const isJson = init.headers?.['Content-Type'] === 'application/json';
    visited.push({ url, isJson });

    // Reject multipart on /images/edits with 415 so JSON fallback triggers
    if (url.endsWith('/images/edits') && !isJson) {
      return { ok: false, status: 415, text: async () => 'Unsupported Media Type' };
    }
    // Accept JSON /images/edits
    if (url.endsWith('/images/edits') && isJson) {
      const body = JSON.parse(init.body);
      assert.equal(body.model, 'gpt-image-1');
      assert.equal(body.image, fakePngDataUrl);
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ data: [{ b64_json: outB64 }] })
      };
    }
    throw new Error(`Unexpected URL ${url}`);
  };

  const profile = normalizeProfile({
    ...DEFAULT_PROFILE,
    renderMode: 'ai-redraw',
    imageEditModel: 'gpt-image-1',
    guidedRedraw: false,
    imageEditProtocol: 'auto'
  });

  const res = await redrawImageSlice({
    profile,
    settings: DEFAULT_SETTINGS,
    imageDataUrl: fakePngDataUrl,
    imageWidth: 800,
    imageHeight: 1200,
    fetchImpl: mockFetch
  });

  assert.equal(visited.length, 2);
  assert.equal(visited[0].isJson, false);
  assert.equal(visited[1].isJson, true);
  assert.equal(res.protocolUsed, 'images-edits');
  assert.equal(res.redrawnDataUrl, `data:image/png;base64,${outB64}`);
  assert.equal(res.mode, 'ai-redraw-direct');
});

test('bubble-cleaner: closed speech bubble flood-fill erases hanging kanji while preserving black outline', () => {
  const cleaner = loadContentModule('content/bubble-cleaner.js');
  const W = 220;
  const H = 220;
  const rgba = new Uint8ClampedArray(W * H * 4);

  // Fill entire page with gray screentone outside bubble
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const idx = (y * W + x) * 4;
      const tone = (x + y) % 4 === 0 ? 140 : 195;
      rgba[idx] = tone;
      rgba[idx + 1] = tone;
      rgba[idx + 2] = tone;
      rgba[idx + 3] = 255;
    }
  }

  // Draw crisp white oval speech bubble centered at (110, 110) with rx=75, ry=80 and 3px black border
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const nx = (x - 110) / 75;
      const ny = (y - 110) / 80;
      const d = Math.hypot(nx, ny);
      const idx = (y * W + x) * 4;
      if (d <= 0.96) {
        rgba[idx] = 255; rgba[idx + 1] = 255; rgba[idx + 2] = 255;
      } else if (d <= 1.02) {
        rgba[idx] = 10; rgba[idx + 1] = 10; rgba[idx + 2] = 10;
      }
    }
  }

  // Draw black "kanji" strokes inside the bubble — INCLUDING a hanging stroke at y=165 OUTSIDE a tight LLM bbox!
  const drawRect = (rx, ry, rw, rh, val = 15) => {
    for (let y = ry; y < ry + rh; y++) {
      for (let x = rx; x < rx + rw; x++) {
        const idx = (y * W + x) * 4;
        rgba[idx] = val; rgba[idx + 1] = val; rgba[idx + 2] = val;
      }
    }
  };
  drawRect(85, 65, 16, 45); // main column 1
  drawRect(118, 65, 16, 45); // main column 2
  drawRect(102, 156, 16, 18); // hanging trailing "した" BELOW the tight LLM bbox!

  // Tight LLM bbox misses the bottom hanging "した" (ends at y=130)
  const tightBox = { x: 78, y: 60, w: 64, h: 70 };
  const bg = cleaner.estimateDominantBackground(rgba, W, H, tightBox.x, tightBox.y, tightBox.w, tightBox.h);
  assert.ok(bg.r >= 245 && bg.g >= 245 && bg.b >= 245, `Expected crisp white bg, got ${JSON.stringify(bg)}`);

  const bubble = cleaner.detectClosedBubble(rgba, W, H, tightBox, bg);
  assert.ok(bubble, 'Should detect closed speech bubble');

  // Composite cleaned bubble patch onto a copy of rgba
  const out = new Uint8ClampedArray(rgba);
  for (let py = 0; py < bubble.h; py++) {
    for (let px = 0; px < bubble.w; px++) {
      const pIdx = (py * bubble.w + px) * 4;
      const a = bubble.patchRgba[pIdx + 3] / 255;
      if (a <= 0) continue;
      const dIdx = ((bubble.y + py) * W + (bubble.x + px)) * 4;
      out[dIdx] = Math.round(bubble.patchRgba[pIdx] * a + out[dIdx] * (1 - a));
      out[dIdx + 1] = Math.round(bubble.patchRgba[pIdx + 1] * a + out[dIdx + 1] * (1 - a));
      out[dIdx + 2] = Math.round(bubble.patchRgba[pIdx + 2] * a + out[dIdx + 2] * (1 - a));
    }
  }

  // Hanging stroke at (110, 165) MUST be erased to clean white!
  const hangIdx = (165 * W + 110) * 4;
  assert.ok(out[hangIdx] >= 250 && out[hangIdx + 1] >= 250 && out[hangIdx + 2] >= 250, 'Hanging kanji must be completely erased');

  // Black bubble border at (110, 31) MUST remain crisp black (untouched!)
  const borderIdx = (31 * W + 110) * 4;
  assert.ok(out[borderIdx] <= 25, `Bubble black outline must stay intact, got R=${out[borderIdx]}`);

  // Inscribed textRect should expand beyond the cramped tight box
  assert.ok(bubble.textRect.w > tightBox.w && bubble.textRect.h > tightBox.h);
});

test('bubble-cleaner: stroke-selective harmonic inpainting removes SFX strokes cleanly with zero gray halo', () => {
  const cleaner = loadContentModule('content/bubble-cleaner.js');
  const W = 180;
  const H = 180;
  const rgba = new Uint8ClampedArray(W * H * 4);

  // Smooth soft blue-white sky gradient background + solid black jet wing on right side
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const idx = (y * W + x) * 4;
      if (x > 130) {
        // Black jet wing crossing right edge
        rgba[idx] = 12; rgba[idx + 1] = 12; rgba[idx + 2] = 12; rgba[idx + 3] = 255;
      } else {
        const v = Math.round(235 + (y / H) * 20);
        rgba[idx] = v; rgba[idx + 1] = v; rgba[idx + 2] = 255; rgba[idx + 3] = 255;
      }
    }
  }

  // Draw crisp black SFX stroke in the sky at (60..75, 50..120)
  for (let y = 50; y < 120; y++) {
    for (let x = 60; x < 72; x++) {
      const idx = (y * W + x) * 4;
      rgba[idx] = 10; rgba[idx + 1] = 10; rgba[idx + 2] = 10;
    }
  }

  const box = { x: 45, y: 45, w: 60, h: 85 };
  const bg = cleaner.estimateDominantBackground(rgba, W, H, box.x, box.y, box.w, box.h);
  assert.ok(bg.r >= 230 && bg.b >= 245, `Dominant sky bg should ignore jet/strokes, got ${JSON.stringify(bg)}`);

  const patch = cleaner.inpaintTextStrokesPatch(rgba, W, H, box, bg);
  assert.ok(patch, 'Should produce stroke-selective inpaint patch');

  const out = new Uint8ClampedArray(rgba);
  for (let py = 0; py < patch.h; py++) {
    for (let px = 0; px < patch.w; px++) {
      const pIdx = (py * patch.w + px) * 4;
      if (patch.patchRgba[pIdx + 3] === 0) continue;
      const dIdx = ((patch.y + py) * W + (patch.x + px)) * 4;
      out[dIdx] = patch.patchRgba[pIdx];
      out[dIdx + 1] = patch.patchRgba[pIdx + 1];
      out[dIdx + 2] = patch.patchRgba[pIdx + 2];
    }
  }

  // Where the black SFX stroke used to be (66, 85), it MUST now match the bright smooth sky (NO muddy gray!)
  const erasedIdx = (85 * W + 66) * 4;
  assert.ok(out[erasedIdx] >= 235 && out[erasedIdx + 2] >= 250, `Erased stroke must match sky smoothly, got RGB(${out[erasedIdx]},${out[erasedIdx+1]},${out[erasedIdx+2]})`);

  // The black jet wing at (145, 85) MUST remain 100% crisp black (untouched!)
  const wingIdx = (85 * W + 145) * 4;
  assert.ok(out[wingIdx] <= 15, 'Surrounding jet artwork must stay 100% sharp and untouched');
});

test('bubble-cleaner: planPageCleaning merges conjoined double bubble once and Voronoi-splits both lobes', () => {
  const cleaner = loadContentModule('content/bubble-cleaner.js');
  const W = 360;
  const H = 220;
  const rgba = new Uint8ClampedArray(W * H * 4);

  // Dark gray manga background outside
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = 150; rgba[i + 1] = 150; rgba[i + 2] = 150; rgba[i + 3] = 255;
  }

  // Draw a figure-8 conjoined double speech bubble (left lobe centered x=115, right lobe centered x=235)
  const inDouble = (x, y, pad = 0) =>
    Math.hypot((x - 115) / (72 + pad), (y - 110) / (78 + pad)) <= 1 ||
    Math.hypot((x - 235) / (68 + pad), (y - 102) / (68 + pad)) <= 1;

  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const idx = (y * W + x) * 4;
      if (inDouble(x, y, 0)) {
        rgba[idx] = 255; rgba[idx + 1] = 255; rgba[idx + 2] = 255;
      } else if (inDouble(x, y, 4)) {
        rgba[idx] = 10; rgba[idx + 1] = 10; rgba[idx + 2] = 10;
      }
    }
  }

  // Draw text ink inside both lobes
  for (let y = 75; y < 145; y++) {
    for (let x = 95; x < 130; x++) {
      const idx = (y * W + x) * 4;
      rgba[idx] = 12; rgba[idx + 1] = 12; rgba[idx + 2] = 12;
    }
    for (let x = 220; x < 252; x++) {
      const idx = (y * W + x) * 4;
      rgba[idx] = 12; rgba[idx + 1] = 12; rgba[idx + 2] = 12;
    }
  }

  const items = [
    { type: 'speech', box: { x: 90, y: 70, w: 46, h: 80 } },
    { type: 'speech', box: { x: 215, y: 70, w: 42, h: 75 } }
  ];

  const plan = cleaner.planPageCleaning(rgba, W, H, items, 'auto');
  // Both regions MUST share ONE single unified clean patch (so one lobe never erases the other!)
  assert.equal(plan.patches.length, 1);
  assert.equal(plan.layouts[0].usedClosedBubble, true);
  assert.equal(plan.layouts[1].usedClosedBubble, true);

  // Voronoi partitioning MUST keep left lobe textRect on the left and right lobe textRect on the right with ZERO overlap!
  const leftRect = plan.layouts[0].textRect;
  const rightRect = plan.layouts[1].textRect;
  assert.ok(leftRect.x + leftRect.w <= rightRect.x + 2, `Expected non-overlapping lobes: left=${JSON.stringify(leftRect)}, right=${JSON.stringify(rightRect)}`);
});

test('Google AI Studio: fetches /v1beta/models with x-goog-api-key and parses multi-keys', async () => {
  assert.deepEqual(parseApiKeys('AIzaKey1, AIzaKey2\nAIzaKey3'), ['AIzaKey1', 'AIzaKey2', 'AIzaKey3']);
  assert.equal(isGeminiProvider(DEFAULT_GEMINI_PROFILE), true);
  assert.equal(isGeminiProvider(DEFAULT_PROFILE), false);

  let capturedUrl = '';
  let capturedHeader = '';
  const mockFetch = async (url, init) => {
    capturedUrl = url;
    capturedHeader = init.headers?.['x-goog-api-key'] || '';
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        models: [
          { name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] },
          { name: 'models/gemini-2.5-flash-image', supportedGenerationMethods: ['generateContent'] },
          { name: 'models/text-embedding-004', supportedGenerationMethods: ['embedContent'] }
        ]
      })
    };
  };

  const gemProfile = normalizeProfile({ ...DEFAULT_GEMINI_PROFILE, apiKey: 'AIzaTestKey123' });
  const res = await fetchOmniRouteModels(gemProfile, mockFetch);
  assert.equal(capturedUrl, 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=100');
  assert.equal(capturedHeader, 'AIzaTestKey123');
  assert.deepEqual(res.models, ['gemini-2.5-flash', 'gemini-2.5-flash-image']);
});

test('Google AI Studio: translateImageSlice uses native generateContent and rotates API keys on 429', async () => {
  const keysTried = [];
  const fakeImg = 'data:image/jpeg;base64,AAAA';

  const mockFetch = async (url, init) => {
    const key = init.headers?.['x-goog-api-key'];
    keysTried.push(key);
    assert.match(url, /\/v1beta\/models\/gemini-2\.5-flash:generateContent$/);
    const body = JSON.parse(init.body);
    assert.equal(body.generationConfig.responseMimeType, 'application/json');
    assert.equal(body.contents[0].parts[1].inlineData.mimeType, 'image/jpeg');
    assert.ok(Array.isArray(body.safetySettings) && body.safetySettings.length === 4);

    if (keysTried.length === 1) {
      return { ok: false, status: 429, text: async () => JSON.stringify({ error: { message: 'Quota exceeded' } }) };
    }
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        modelVersion: 'gemini-2.5-flash',
        candidates: [{
          content: {
            parts: [{
              text: JSON.stringify({
                regions: [{ bbox: [100, 100, 300, 400], original: 'ドワーフの国', translation: 'The Dwarf Kingdom', type: 'narration' }]
              })
            }]
          }
        }]
      })
    };
  };

  const gemProfile = normalizeProfile({
    ...DEFAULT_GEMINI_PROFILE,
    apiKey: 'AIzaKeyOne, AIzaKeyTwo',
    visionModel: 'gemini-2.5-flash'
  });

  const res = await translateImageSlice({
    profile: gemProfile,
    settings: DEFAULT_SETTINGS,
    imageDataUrl: fakeImg,
    imageWidth: 750,
    imageHeight: 1080,
    fetchImpl: mockFetch
  });

  assert.equal(keysTried.length, 2);
  assert.notEqual(keysTried[0], keysTried[1], 'Must rotate to the second AI Studio key on 429');
  assert.equal(res.regions.length, 1);
  assert.equal(res.regions[0].translation, 'The Dwarf Kingdom');
});

test('Google AI Studio: redrawImageSlice uses native responseModalities TEXT+IMAGE', async () => {
  const fakeImg = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const outB64 = 'C'.repeat(120);

  const mockFetch = async (url, init) => {
    assert.match(url, /\/v1beta\/models\/gemini-2\.5-flash-image:generateContent$/);
    const body = JSON.parse(init.body);
    assert.deepEqual(body.generationConfig.responseModalities, ['TEXT', 'IMAGE']);
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        modelVersion: 'gemini-2.5-flash-image',
        candidates: [{
          content: {
            parts: [{ inlineData: { mimeType: 'image/png', data: outB64 } }]
          }
        }]
      })
    };
  };

  const gemProfile = normalizeProfile({
    ...DEFAULT_GEMINI_PROFILE,
    apiKey: 'AIzaNativeImgKey',
    renderMode: 'ai-redraw',
    imageEditModel: 'gemini-2.5-flash-image',
    guidedRedraw: false
  });

  const res = await redrawImageSlice({
    profile: gemProfile,
    settings: DEFAULT_SETTINGS,
    imageDataUrl: fakeImg,
    imageWidth: 750,
    imageHeight: 1080,
    fetchImpl: mockFetch
  });

  assert.equal(res.protocolUsed, 'gemini-native');
  assert.equal(res.redrawnDataUrl, `data:image/png;base64,${outB64}`);
});

test('Vertex AI Express: AQ.* key auto-falls back from AI Studio to aiplatform.googleapis.com', async () => {
  const urls = [];
  const mockFetch = async (url, init) => {
    urls.push(url);
    assert.equal(init.headers?.['x-goog-api-key'], 'AQ.Ab8TestExpressKey');

    // generativelanguage.googleapis.com rejects Vertex Express AQ.* key with 401
    if (url.includes('generativelanguage.googleapis.com')) {
      return {
        ok: false,
        status: 401,
        text: async () => JSON.stringify({ error: { message: 'Request had invalid authentication credentials.' } })
      };
    }

    // aiplatform.googleapis.com/v1/publishers/google succeeds!
    assert.match(url, /^https:\/\/aiplatform\.googleapis\.com\/v1\/publishers\/google\/models\/gemini-2\.5-flash:generateContent$/);
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        candidates: [{
          content: {
            parts: [{
              text: JSON.stringify({
                regions: [{ bbox: [100, 100, 300, 400], original: 'テスト', translation: 'Test', type: 'speech' }]
              })
            }]
          }
        }]
      })
    };
  };

  // Even when configured on Google AI Studio URL, AQ.* key auto-routes to Vertex AI Express!
  const profile = normalizeProfile({
    ...DEFAULT_GEMINI_PROFILE,
    apiKey: 'AQ.Ab8TestExpressKey',
    visionModel: 'gemini-2.5-flash'
  });

  const connRes = await fetchOmniRouteModels(profile, mockFetch);
  assert.equal(connRes.ok, true);
  assert.equal(connRes.resolvedProvider, 'vertex-express');
  assert.ok(connRes.models.includes('gemini-2.5-flash'));

  const trRes = await translateImageSlice({
    profile,
    settings: DEFAULT_SETTINGS,
    imageDataUrl: 'data:image/jpeg;base64,AAAA',
    imageWidth: 750,
    imageHeight: 1080,
    fetchImpl: mockFetch
  });
  assert.equal(trRes.regions[0].translation, 'Test');
  assert.ok(urls.some((u) => u.includes('aiplatform.googleapis.com/v1/publishers/google')));
});
