import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import { DEFAULT_GEMINI_PROFILE, DEFAULT_PROFILE, DEFAULT_SETTINGS, MSG } from '../shared/constants.js';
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
  findMissingHighConfAnchors,
  mapSliceRegionToFullImage,
  mergeStageTwoTranslations,
  normalizeBbox,
  parseRegionsResponse,
  resolveAnchorsAndDeoverlap
} from '../shared/response-parser.js';
import {
  postprocessOnnxDetections,
  rgbaToOnnxInputFloat32
} from '../shared/onnx-postprocess.js';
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
    Float64Array,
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

test('computeVerticalSlices cuts tall strips inside panel gutters without overlap', () => {
  const proc = loadContentModule('content/image-processor.js');
  // 800 x 6000 webtoon with blank gaps between panels
  const gutters = [
    { start: 1180, end: 1300 },
    { start: 2500, end: 2620 },
    { start: 3900, end: 3980 },
    { start: 5100, end: 5200 }
  ];
  const slices = proc.computeVerticalSlices(800, 6000, DEFAULT_SETTINGS, gutters);
  assert.ok(slices.length >= 4, `Expected >= 4 slices, got ${slices.length}`);
  assert.equal(slices[0].y, 0);
  const last = slices[slices.length - 1];
  assert.equal(last.y + last.sliceHeight, 6000);
  for (let i = 1; i < slices.length; i++) {
    const prevEnd = slices[i - 1].y + slices[i - 1].sliceHeight;
    assert.equal(slices[i].y, prevEnd, 'Gutter cuts must be contiguous (no overlap, no gap)');
    assert.ok(
      gutters.some((g) => prevEnd > g.start && prevEnd < g.end),
      `Cut at ${prevEnd} must fall inside a gutter`
    );
  }
  for (const sl of slices) assert.ok(sl.sliceHeight <= 1600, 'Slices must respect sliceMaxHeight');
});

test('computeVerticalSlices falls back to overlapping slices when no gutter is usable', () => {
  const proc = loadContentModule('content/image-processor.js');
  // Only a gutter far too early to use -> must fall back, still covering the full height
  const slices = proc.computeVerticalSlices(800, 6000, DEFAULT_SETTINGS, [{ start: 100, end: 160 }]);
  const last = slices[slices.length - 1];
  assert.equal(slices[0].y, 0);
  assert.equal(last.y + last.sliceHeight, 6000);
  for (let i = 1; i < slices.length; i++) {
    assert.ok(slices[i].y <= slices[i - 1].y + slices[i - 1].sliceHeight, 'No uncovered rows');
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
  assert.equal(getActiveProfile(s).renderMode, 'overlay');
  assert.equal(s.profiles[1].providerType, 'gemini-aistudio');

  // Legacy default font stack migrates automatically to include bundled OmniTorii Manga font
  const migrated = normalizeSettings({
    fontFamily: '"Wild Words", "CC Wild Words", "Anime Ace 2.0 BB", sans-serif'
  });
  assert.ok(migrated.fontFamily.includes('"OmniTorii Manga"'));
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

test('Bundled manga WOFF2 fonts exist, have valid wOF2 headers, and are web-accessible in manifest', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
  const war = manifest.web_accessible_resources || [];
  assert.ok(
    war.some((entry) => (entry.resources || []).includes('assets/fonts/*.woff2')),
    'manifest.json should expose assets/fonts/*.woff2 via web_accessible_resources'
  );

  const fontFiles = [
    'assets/fonts/comic-neue-400.woff2',
    'assets/fonts/comic-neue-700.woff2',
    'assets/fonts/comic-neue-700-italic.woff2',
    'assets/fonts/bangers-400.woff2'
  ];
  for (const rel of fontFiles) {
    const buf = fs.readFileSync(path.join(ROOT, rel));
    assert.ok(buf.length > 5000, `${rel} should be a non-empty font file`);
    assert.equal(buf.subarray(0, 4).toString('ascii'), 'wOF2', `${rel} should start with wOF2 magic bytes`);
  }
});

test('bubble-cleaner: oval bubble produces curved contour profile and trims narrow tail', () => {
  const W = 240;
  const H = 260;
  const rgba = new Uint8ClampedArray(W * H * 4);
  // Fill page background with medium gray
  for (let i = 0; i < W * H; i++) {
    rgba[i * 4] = 160;
    rgba[i * 4 + 1] = 160;
    rgba[i * 4 + 2] = 160;
    rgba[i * 4 + 3] = 255;
  }

  // Draw a tall oval speech bubble centered at (120, 120) with rx=64, ry=88, plus black border
  const cx = 120;
  const cy = 120;
  const rx = 64;
  const ry = 88;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const d = ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2;
      const idx = (y * W + x) * 4;
      if (d <= 0.92) {
        rgba[idx] = 255;
        rgba[idx + 1] = 255;
        rgba[idx + 2] = 255;
      } else if (d <= 1.04) {
        rgba[idx] = 15;
        rgba[idx + 1] = 15;
        rgba[idx + 2] = 15;
      }
    }
  }
  // Draw some dark kanji strokes inside
  for (let y = 85; y < 155; y++) {
    for (let x = 112; x < 128; x++) {
      const idx = (y * W + x) * 4;
      rgba[idx] = 12;
      rgba[idx + 1] = 12;
      rgba[idx + 2] = 12;
    }
  }

  const cleaner = loadContentModule('content/bubble-cleaner.js');
  const dom = cleaner.estimateDominantBackground(rgba, W, H, 80, 60, 80, 120);
  const bubble = cleaner.detectClosedBubble(rgba, W, H, { x: 85, y: 65, w: 70, h: 110 }, dom);
  assert.ok(bubble, 'Should detect closed oval bubble');
  assert.ok(bubble.contour && bubble.contour.rows.length >= 6, 'Should produce multi-row contour profile');

  const topRow = bubble.contour.rows[0];
  const midRow = bubble.contour.rows[Math.floor(bubble.contour.rows.length / 2)];
  const botRow = bubble.contour.rows[bubble.contour.rows.length - 1];
  assert.ok(midRow.width > topRow.width * 1.15, 'Middle of oval should be wider than top tip');
  assert.ok(midRow.width > botRow.width * 1.15, 'Middle of oval should be wider than bottom tip');
});

test('bubble-cleaner: outlined bubbleless text on dark background erases both white halo and dark core', () => {
  const W = 200;
  const H = 120;
  const rgba = new Uint8ClampedArray(W * H * 4);
  // Dark blazer background rgb(38, 40, 44)
  for (let i = 0; i < W * H; i++) {
    rgba[i * 4] = 38;
    rgba[i * 4 + 1] = 40;
    rgba[i * 4 + 2] = 44;
    rgba[i * 4 + 3] = 255;
  }

  // Draw a white-outlined black square glyph (like バカだ over dark clothes):
  // outer white halo [80..120, 45..75], inner black core [87..113, 52..68]
  for (let y = 45; y <= 75; y++) {
    for (let x = 80; x <= 120; x++) {
      const idx = (y * W + x) * 4;
      const isCore = x >= 87 && x <= 113 && y >= 52 && y <= 68;
      const v = isCore ? 10 : 252;
      rgba[idx] = v;
      rgba[idx + 1] = v;
      rgba[idx + 2] = v;
    }
  }

  const cleaner = loadContentModule('content/bubble-cleaner.js');
  const dom = cleaner.estimateDominantBackground(rgba, W, H, 76, 42, 48, 36);
  const patch = cleaner.inpaintTextStrokesPatch(rgba, W, H, { x: 76, y: 42, w: 48, h: 36 }, dom);
  assert.ok(patch, 'Should produce stroke-inpaint patch');

  // Verify the dark center core pixel (100, 60) was hole-filled and reconstructed back to blazer rgb(~38,40,44)!
  const lx = 100 - patch.x;
  const ly = 60 - patch.y;
  const pIdx = (ly * patch.w + lx) * 4;
  assert.equal(patch.patchRgba[pIdx + 3], 255, 'Inner dark text core should be masked & reconstructed');
  assert.ok(Math.abs(patch.patchRgba[pIdx] - 38) <= 10, `Expected reconstructed R~38, got ${patch.patchRgba[pIdx]}`);
  assert.ok(patch.bg.r < 60 && patch.bg.g < 60 && patch.bg.b < 60, 'Reported clean bg should be dark');
});

test('image-processor: fitTextToBubbleContour hugs oval contour with narrower tip lines and wider belly lines', () => {
  // Deterministic monospace mock canvas context (width = charCount * fontSize * 0.56)
  const mockCtx = {
    _fontSize: 16,
    set font(v) {
      const m = String(v).match(/(\d+(?:\.\d+)?)px/);
      if (m) this._fontSize = Number(m[1]);
    },
    measureText(str) {
      return { width: String(str).length * this._fontSize * 0.56 };
    }
  };

  // Synthetic oval contour: height 200 (y: 20..220), max width 150 at y=120, tapering to ~65 at tips
  const rows = [];
  for (let i = 0; i <= 20; i++) {
    const y = 20 + i * 10;
    const ny = (y - 120) / 100;
    const halfW = Math.max(28, 75 * Math.sqrt(Math.max(0.15, 1 - ny * ny)));
    rows.push({ y, left: 100 - halfW, right: 100 + halfW, width: halfW * 2, cx: 100 });
  }
  const contour = { minY: 20, maxY: 220, maxWidth: 150, centroidX: 100, centroidY: 120, rows };

  const proc = loadContentModule('content/image-processor.js');
  const text = 'EVEN IF YOU ARE CARVING A RELIEF OF THE HERO INTO THE FULLY RESTORED PILLAR...';
  const fit = proc.fitTextToBubbleContour(
    mockCtx,
    text,
    contour,
    '"OmniTorii Manga"',
    '600',
    10,
    22,
    null,
    4,
    0.92
  );

  assert.ok(fit, 'Should cleanly fit text into oval contour');
  assert.ok(fit.lines.length >= 4, 'Should wrap across multiple contour rows');
  assert.equal(fit.lines.join(' '), text, 'Should preserve every word without splitting mid-word');
  assert.equal(fit.lineY.length, fit.lines.length);
  assert.equal(fit.lineCx.length, fit.lines.length);

  // Middle line should be allowed wider than top/bottom tip lines
  const midIdx = Math.floor(fit.lines.length / 2);
  assert.ok(
    fit.lines[midIdx].length >= fit.lines[0].length || fit.lines[midIdx].length >= fit.lines[fit.lines.length - 1].length,
    'Belly of oval should hold at least as much text as the narrow tips'
  );
});

test('response-parser: clamps and snaps rotation angles cleanly', () => {
  const res = parseRegionsResponse(JSON.stringify({
    regions: [
      { bbox: [100, 100, 200, 200], original: 'あ', translation: 'Tiny jitter', rotation: 3 },
      { bbox: [300, 100, 400, 200], original: 'むちっ', translation: 'Squish', type: 'sfx', rotation: -52 },
      { bbox: [500, 100, 600, 200], original: 'ドン', translation: 'Boom', type: 'sfx', rotation: 120 }
    ]
  }));
  assert.equal(res[0].rotation, 0);
  assert.equal(res[1].rotation, -52);
  assert.equal(res[2].rotation, 75);
});

test('image-processor: fitTextToBubbleContour strictly clamps lines inside L-shaped stepped narration box', () => {
  const mockCtx = {
    _fontSize: 14,
    set font(v) {
      const m = String(v).match(/(\d+(?:\.\d+)?)px/);
      if (m) this._fontSize = Number(m[1]);
    },
    measureText(str) {
      return { width: String(str).length * this._fontSize * 0.56 };
    }
  };

  // Stepped L-shape: top half shifted right [120..240], bottom half shifted left [20..150]
  const rows = [];
  for (let y = 20; y <= 200; y += 10) {
    const isTop = y <= 110;
    const left = isTop ? 120 : 20;
    const right = isTop ? 240 : 150;
    rows.push({ y, left, right, width: right - left, cx: (left + right) / 2 });
  }
  const contour = { minY: 20, maxY: 200, maxWidth: 130, centroidX: 130, centroidY: 110, rows };

  const text = 'HE DOMINATES THE DWARF KINGDOM CONSTRUCTION INDUSTRY BY SUPPLYING TOP TOOLS.';
  const fit = loadContentModule('content/image-processor.js').fitTextToBubbleContour(
    mockCtx,
    text,
    contour,
    '"OmniTorii Manga"',
    '600',
    10,
    18,
    null,
    4,
    0.92
  );

  assert.ok(fit, 'Should fit text into stepped narration contour');
  mockCtx.font = `600 ${fit.fontSize}px "OmniTorii Manga"`;
  for (let i = 0; i < fit.lines.length; i++) {
    const y = fit.lineY[i];
    const row = rows.reduce((best, r) => (Math.abs(r.y - y) < Math.abs(best.y - y) ? r : best), rows[0]);
    const halfW = (mockCtx.measureText(fit.lines[i]).width * 0.92) / 2;
    assert.ok(fit.lineCx[i] - halfW >= row.left - 1, `Line ${i} left edge escaped box border`);
    assert.ok(fit.lineCx[i] + halfW <= row.right + 1, `Line ${i} right edge escaped box border`);
  }
});

test('bubble-cleaner: detectPageBubbles finds text-filled speech bubbles in RTL order and skips empty white areas', () => {
  const W = 400;
  const H = 300;
  const rgba = new Uint8ClampedArray(W * H * 4);
  for (let i = 0; i < W * H; i++) {
    rgba[i * 4] = 140;
    rgba[i * 4 + 1] = 140;
    rgba[i * 4 + 2] = 140;
    rgba[i * 4 + 3] = 255;
  }

  const drawBox = (x1, y1, x2, y2, withGlyphs) => {
    for (let y = y1; y <= y2; y++) {
      for (let x = x1; x <= x2; x++) {
        const idx = (y * W + x) * 4;
        const isBorder = x <= x1 + 2 || x >= x2 - 2 || y <= y1 + 2 || y >= y2 - 2;
        const v = isBorder ? 15 : 255;
        rgba[idx] = v;
        rgba[idx + 1] = v;
        rgba[idx + 2] = v;
      }
    }
    if (withGlyphs) {
      // Draw 8 distinct small dark glyph blobs inside
      for (let g = 0; g < 8; g++) {
        const gx = x1 + 14 + (g % 2) * 24;
        const gy = y1 + 14 + Math.floor(g / 2) * 16;
        for (let dy = 0; dy < 7; dy++) {
          for (let dx = 0; dx < 7; dx++) {
            const idx = ((gy + dy) * W + (gx + dx)) * 4;
            rgba[idx] = 15;
            rgba[idx + 1] = 15;
            rgba[idx + 2] = 15;
          }
        }
      }
    }
  };

  // Right bubble (should be #1 in manga RTL order), Left bubble (#2), Empty white shirt box (ignored!)
  drawBox(280, 20, 380, 130, true);
  drawBox(30, 30, 130, 140, true);
  drawBox(160, 170, 260, 270, false);

  const cleaner = loadContentModule('content/bubble-cleaner.js');
  const bubbles = cleaner.detectPageBubbles(rgba, W, H);
  assert.equal(bubbles.length, 2, 'Should detect both text-filled bubbles and skip empty white box');
  assert.equal(bubbles[0].id, 1);
  assert.equal(bubbles[1].id, 2);
  assert.ok(bubbles[0].bbox[1] > bubbles[1].bbox[1], 'Right bubble should be #1 before left bubble #2');
});

test('response-parser: resolveAnchorsAndDeoverlap snaps drifted boxes, merges overlaps, and filters SFX when disabled', () => {
  const anchors = [
    { id: 1, bbox: [30, 720, 90, 940] },
    { id: 2, bbox: [80, 80, 265, 280] },
    { id: 3, bbox: [570, 20, 980, 370] }
  ];

  const raw = parseRegionsResponse(
    JSON.stringify({
      regions: [
        // Drifted bbox on anchor 2 -> should snap strictly back to anchor 2!
        { anchorId: 2, bbox: [80, 420, 220, 620], original: 'こりゃ', translation: 'The guy carved into it...' },
        // Two overlapping fragments inside anchor 3 -> should merge without drawing text on top of text!
        { anchorId: 3, bbox: [620, 180, 720, 340], original: 'モード', translation: 'Maud.' },
        { anchorId: 3, bbox: [610, 120, 760, 350], original: 'アキナ商店', translation: 'Akina Trading Co. President' },
        // Stray SFX should be dropped when translateSfx=false
        { bbox: [540, 820, 660, 920], original: 'ふははっ', translation: 'BWAHAHA!', type: 'sfx' }
      ]
    }),
    { anchors }
  );

  const resolved = resolveAnchorsAndDeoverlap(raw, { anchors, translateSfx: false });
  assert.equal(resolved.length, 2, 'SFX filtered and overlapping anchor-3 fragments merged');
  const b2 = resolved.find((r) => r.anchorId === 2);
  assert.deepEqual(b2.bbox, [80, 80, 265, 280], 'Drifted anchor-2 bbox should snap to exact deterministic bubble');
  const b3 = resolved.find((r) => r.anchorId === 3);
  assert.deepEqual(b3.bbox, [570, 20, 980, 370], 'Merged anchor-3 region should lock to exact frame bbox');
  assert.ok(b3.translation.includes('Maud.') && b3.translation.includes('Akina Trading Co. President'));
});

test('OmniRoute client: translateImageSlice uses annotatedDataUrl, temperature 0, and snaps Set-of-Mark anchors', async () => {
  let sentBody = null;
  const mockFetch = async (_url, opts) => {
    sentBody = JSON.parse(opts.body);
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          model: 'antigravity/gemini-3.5-flash-lite',
          choices: [
            {
              message: {
                content: JSON.stringify({
                  regions: [
                    // Model returns only anchorId (even omitting bbox) -> should resolve cleanly!
                    { anchorId: 1, original: '嫌がるだろうな！', translation: 'Gonna hate this!', type: 'speech' }
                  ]
                })
              }
            }
          ]
        })
    };
  };

  const res = await translateImageSlice({
    profile: normalizeProfile({ ...DEFAULT_PROFILE, visionModel: 'antigravity/gemini-3.5-flash-lite' }),
    settings: DEFAULT_SETTINGS,
    imageDataUrl: 'data:image/jpeg;base64,CLEAN',
    annotatedDataUrl: 'data:image/jpeg;base64,ANNOTATED_SOM',
    anchors: [{ id: 1, bbox: [290, 700, 500, 925] }],
    imageWidth: 713,
    imageHeight: 1024,
    fetchImpl: mockFetch
  });

  assert.equal(sentBody.temperature, 0, 'Should use deterministic temperature 0');
  assert.equal(
    sentBody.messages[1].content[1].image_url.url,
    'data:image/jpeg;base64,ANNOTATED_SOM',
    'Should send Set-of-Mark annotated image to Vision LLM'
  );
  assert.equal(res.regions.length, 1);
  assert.deepEqual(res.regions[0].bbox, [290, 700, 500, 925]);
});

test('bubble-cleaner: horizontal pointy speech tail is amputated from contour profile so text stays centered in oval body', () => {
  const W = 280;
  const H = 240;
  const rgba = new Uint8ClampedArray(W * H * 4);
  for (let i = 0; i < W * H; i++) {
    rgba[i * 4] = 130;
    rgba[i * 4 + 1] = 130;
    rgba[i * 4 + 2] = 130;
    rgba[i * 4 + 3] = 255;
  }

  // Oval body centered at (190, 120) with rx=56, ry=90 (left body edge at x=134)
  // PLUS a long pointy left tail stretching from x=140 all the way left to x=55 around y=120..140!
  const cx = 190;
  const cy = 120;
  const rx = 56;
  const ry = 90;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const d = ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2;
      // Triangular tail pointing left to (55, 136), height <= 22px
      const tFrac = x >= 55 && x <= 145 ? (x - 55) / 90 : -1;
      const tailHalfH = tFrac >= 0 ? 2 + tFrac * 10 : -1;
      const tailCenterY = 136 - tFrac * 12;
      const inTailInterior = tFrac >= 0 && Math.abs(y - tailCenterY) <= tailHalfH;
      const inTailBorder = tFrac >= 0 && Math.abs(y - tailCenterY) <= tailHalfH + 3;

      const idx = (y * W + x) * 4;
      if (d <= 0.92 || inTailInterior) {
        rgba[idx] = 255;
        rgba[idx + 1] = 255;
        rgba[idx + 2] = 255;
      } else if (d <= 1.04 || inTailBorder) {
        rgba[idx] = 15;
        rgba[idx + 1] = 15;
        rgba[idx + 2] = 15;
      }
    }
  }
  // Draw kanji strokes inside the oval body
  for (let y = 85; y < 155; y++) {
    for (let x = 180; x < 200; x++) {
      const idx = (y * W + x) * 4;
      rgba[idx] = 12;
      rgba[idx + 1] = 12;
      rgba[idx + 2] = 12;
    }
  }

  const cleaner = loadContentModule('content/bubble-cleaner.js');
  const dom = cleaner.estimateDominantBackground(rgba, W, H, 150, 60, 80, 120);
  const bubble = cleaner.detectClosedBubble(rgba, W, H, { x: 155, y: 65, w: 70, h: 110 }, dom);
  assert.ok(bubble && bubble.contour, 'Should detect tailed bubble with contour');

  // Every contour row's left edge must stay inside the oval body (x >= 130), NEVER extending down the tail (x=55..120)!
  const minContourLeft = Math.min(...bubble.contour.rows.map((r) => r.left));
  assert.ok(minContourLeft >= 130, `Expected contour left >= 130 (tail amputated), got ${minContourLeft}`);
  assert.ok(Math.abs(bubble.contour.centroidX - 190) <= 10, `Expected centroidX ~190, got ${bubble.contour.centroidX}`);
});

test('bubble-cleaner: stroke inpainting does NOT blur adjacent character art or spiky bubble borders', () => {
  const W = 200;
  const H = 200;
  const rgba = new Uint8ClampedArray(W * H * 4);
  for (let i = 0; i < W * H; i++) {
    rgba[i * 4] = 255;
    rgba[i * 4 + 1] = 255;
    rgba[i * 4 + 2] = 255;
    rgba[i * 4 + 3] = 255;
  }

  // Character arm / spiky border crossing into the top-right edge of box [60..140, 60..140]
  for (let y = 30; y <= 75; y++) {
    for (let x = 125; x <= 165; x++) {
      const idx = (y * W + x) * 4;
      rgba[idx] = 20;
      rgba[idx + 1] = 20;
      rgba[idx + 2] = 20;
    }
  }
  // Isolated artwork blob 14px outside the box (previously caught by +28px corePad!)
  for (let y = 38; y <= 46; y++) {
    for (let x = 80; x <= 95; x++) {
      const idx = (y * W + x) * 4;
      rgba[idx] = 25;
      rgba[idx + 1] = 25;
      rgba[idx + 2] = 25;
    }
  }
  // Genuine Japanese text glyph cleanly inside the box [90..108, 90..112]
  for (let y = 90; y <= 112; y++) {
    for (let x = 92; x <= 104; x++) {
      const idx = (y * W + x) * 4;
      rgba[idx] = 15;
      rgba[idx + 1] = 15;
      rgba[idx + 2] = 15;
    }
  }

  const cleaner = loadContentModule('content/bubble-cleaner.js');
  const patch = cleaner.inpaintTextStrokesPatch(
    rgba,
    W,
    H,
    { x: 60, y: 60, w: 80, h: 80 },
    { r: 255, g: 255, b: 255, dominance: 0.85, isUniform: true }
  );
  assert.ok(patch, 'Should produce stroke-inpaint patch for interior text');

  // Interior text pixel (98, 100) MUST be erased (alpha === 255, white)
  const textIdx = ((100 - patch.y) * patch.w + (98 - patch.x)) * 4;
  assert.equal(patch.patchRgba[textIdx + 3], 255, 'Interior text stroke should be erased');
  assert.ok(patch.patchRgba[textIdx] >= 245, 'Erased text should match white background');

  // Edge-crossing character arm pixel (132, 68) MUST remain untouched (alpha === 0)
  const armIdx = ((68 - patch.y) * patch.w + (132 - patch.x)) * 4;
  assert.equal(patch.patchRgba[armIdx + 3], 0, 'Character arm crossing box edge must NOT be blurred');

  // Outside artwork pixel (85, 42) must not even be inside patch or must have alpha === 0
  const outsideInPatch = 42 >= patch.y && 42 < patch.y + patch.h && 85 >= patch.x && 85 < patch.x + patch.w;
  if (outsideInPatch) {
    const outIdx = ((42 - patch.y) * patch.w + (85 - patch.x)) * 4;
    assert.equal(patch.patchRgba[outIdx + 3], 0, 'Artwork outside text box must NOT be blurred');
  }
});

test('image-processor: fitTextToBubbleContour wraps long hyphenated words cleanly at hyphen without shrinking tiny', () => {
  const mockCtx = {
    _fontSize: 16,
    set font(v) {
      const m = String(v).match(/(\d+(?:\.\d+)?)px/);
      if (m) this._fontSize = Number(m[1]);
    },
    measureText(str) {
      return { width: String(str).length * this._fontSize * 0.56 };
    }
  };

  // Narrow vertical narration box (width 88px, height 180px)
  const rows = [];
  for (let y = 20; y <= 200; y += 10) {
    rows.push({ y, left: 10, right: 98, width: 88, cx: 54 });
  }
  const contour = { minY: 20, maxY: 200, maxWidth: 88, centroidX: 54, centroidY: 110, rows };

  const fit = loadContentModule('content/image-processor.js').fitTextToBubbleContour(
    mockCtx,
    'IN THIS "FEMALE-DOMINANT" WORLD—',
    contour,
    '"OmniTorii Manga"',
    '600',
    10,
    18,
    null,
    4,
    0.92
  );

  assert.ok(fit, 'Should fit hyphenated text cleanly');
  assert.ok(fit.fontSize >= 14, `Expected readable fontSize >= 14px by breaking at hyphen, got ${fit.fontSize}px`);
  assert.ok(
    fit.lines.some((l) => l.includes('FEMALE-')) && fit.lines.some((l) => l.includes('DOMINANT')),
    `Expected clean break at hyphen, got lines: ${JSON.stringify(fit.lines)}`
  );
});

test('extractJsonFromText repairs bare/spaced minus signs and salvages truncated region arrays', () => {
  // 1. Bare minus sign and spaced minus sign (exact "No number after minus sign" error!)
  const repaired = extractJsonFromText(
    '{"regions": [{"bbox": [10, 20, 100, 200], "translation": "Hi", "rotation": -}, {"bbox": [200, 20, 300, 200], "translation": "Tilted", "rotation": - 15}]}'
  );
  assert.equal(repaired.regions.length, 2);
  assert.equal(repaired.regions[0].rotation, 0);
  assert.equal(repaired.regions[1].rotation, -15);

  // 2. Truncated output cut off mid-minus-sign on trailing object -> salvages earlier valid regions
  const salvaged = extractJsonFromText(
    '{"regions": [{"bbox": [10, 20, 100, 200], "translation": "Saved!"}, {"bbox": [200, 20, 300, -'
  );
  assert.equal(salvaged.regions.length, 1);
  assert.equal(salvaged.regions[0].translation, 'Saved!');
});

test('OmniRoute client: automatically recovers a skipped high-confidence bubble anchor and drops English no-op credits', async () => {
  let callCount = 0;
  const mockFetch = async (_url, opts) => {
    callCount++;
    const body = JSON.parse(opts.body);
    if (callCount === 1) {
      // Pass 1 translates Anchor 1 + echoes English credit, but accidentally skips Anchor 2!
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            model: 'antigravity/gemini-3.5-flash-lite',
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    regions: [
                      { anchorId: 1, original: '女が', translation: 'Women', type: 'narration' },
                      {
                        bbox: [900, 650, 940, 920],
                        original: 'Presented by Kyoyasai & Nagi Saeki & Kakao',
                        translation: 'Presented by Kyoyasai & Nagi Saeki & Kakao',
                        type: 'sign'
                      }
                    ]
                  })
                }
              }
            ]
          })
      };
    }
    // Pass 2 should ask specifically for Badge [2]
    assert.match(body.messages[1].content[0].text, /Badge \[2\]/);
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          model: 'antigravity/gemini-3.5-flash-lite',
          choices: [
            {
              message: {
                content: JSON.stringify({
                  regions: [
                    {
                      anchorId: 2,
                      original: '男の人生のほぼ全てを握っている',
                      translation: "Hold nearly complete control over a man's life.",
                      type: 'narration'
                    }
                  ]
                })
              }
            }
          ]
        })
    };
  };

  const res = await translateImageSlice({
    profile: normalizeProfile({ ...DEFAULT_PROFILE, visionModel: 'antigravity/gemini-3.5-flash-lite' }),
    settings: DEFAULT_SETTINGS,
    imageDataUrl: 'data:image/jpeg;base64,CLEAN',
    annotatedDataUrl: 'data:image/jpeg;base64,ANNOTATED',
    anchors: [
      { id: 1, bbox: [458, 492, 519, 553], highConf: true },
      { id: 2, bbox: [479, 112, 608, 250], highConf: true }
    ],
    imageWidth: 712,
    imageHeight: 1024,
    fetchImpl: mockFetch
  });

  assert.equal(callCount, 2, 'Should trigger 1 targeted recovery pass for missed Anchor 2');
  assert.equal(res.regions.length, 2, 'Should contain Anchor 1 + recovered Anchor 2, with English credit dropped');
  assert.ok(res.regions.some((r) => r.anchorId === 2 && /control over a man's life/i.test(r.translation)));
});

test('response-parser: strips duplicated neighbor bubble tail absorbed into a longer adjacent bubble', () => {
  const anchors = [
    { id: 2, bbox: [14, 386, 247, 703] },
    { id: 3, bbox: [81, 80, 264, 279] }
  ];
  const resolved = resolveAnchorsAndDeoverlap(
    [
      {
        id: 1,
        anchorId: 2,
        bbox: anchors[0].bbox,
        original: 'おいおい棟梁…',
        translation:
          "Hey, hey, Boss... Even if you're carving this into the main pillar celebrating the hero's complete restoration... Whoever actually got carved here is...",
        type: 'speech'
      },
      {
        id: 2,
        anchorId: 3,
        bbox: anchors[1].bbox,
        original: 'こりゃ彫られた本人は……',
        translation: 'Whoever actually got carved here is...',
        type: 'speech'
      }
    ],
    { anchors, translateSfx: false }
  );

  assert.equal(resolved.length, 2);
  const a2 = resolved.find((r) => r.anchorId === 2);
  const a3 = resolved.find((r) => r.anchorId === 3);
  assert.equal(a3.translation, 'Whoever actually got carved here is...');
  assert.ok(!/whoever actually got carved/i.test(a2.translation), `Expected duplicate stripped, got: ${a2.translation}`);
  assert.ok(/complete restoration/i.test(a2.translation));
});

test('page enablement: defaults OFF, syncs MSG constants, and normalizes enabledDomains', () => {
  const utils = loadContentModule('content/utils.js');
  assert.equal(MSG.CMD_SET_PAGE_ENABLED, 'OMNITORII_CMD_SET_PAGE_ENABLED');
  assert.equal(utils.MSG.CMD_SET_PAGE_ENABLED, MSG.CMD_SET_PAGE_ENABLED);

  const defaults = normalizeSettings({});
  assert.deepEqual(defaults.enabledDomains, []);

  const custom = normalizeSettings({ enabledDomains: [' MangaDex.org ', '', 'mangadex.org', 'rawkuma.com'] });
  assert.deepEqual(custom.enabledDomains, ['mangadex.org', 'rawkuma.com']);

  // Verify popup HTML includes the default-OFF Enable on this page switch (unchecked attribute absent)
  const popupHtml = fs.readFileSync(path.join(ROOT, 'popup/popup.html'), 'utf8');
  assert.match(popupHtml, /id="chk-page-enabled"/);
  assert.doesNotMatch(popupHtml, /id="chk-page-enabled"[^>]*checked/);
});

test('response-parser: drops nearby unanchored exact-duplicate ghost text and strips 2-word absorbed tails', () => {
  const anchors = [
    { id: 1, bbox: [297, 109, 449, 264] },
    { id: 2, bbox: [482, 575, 782, 858] },
    { id: 3, bbox: [629, 533, 790, 655] }
  ];
  const resolved = resolveAnchorsAndDeoverlap(
    [
      // Anchored bubble + unanchored ghost duplicate on character's face right next to it
      {
        id: 1,
        anchorId: 1,
        bbox: anchors[0].bbox,
        original: 'フッ、大した相手じゃなかったな',
        translation: "Heh, for its size, it wasn't much of a fight.",
        type: 'speech'
      },
      {
        id: 2,
        anchorId: null,
        bbox: [200, 180, 340, 360],
        original: 'フッ、大した相手じゃなかったな',
        translation: "Heh, for its size, it wasn't much of a fight.",
        type: 'speech'
      },
      // 2-word bubble ("Big brother!") absorbed onto adjacent bubble ("Alex-san! Big brother!")
      {
        id: 3,
        anchorId: 2,
        bbox: anchors[1].bbox,
        original: 'アレックスさん',
        translation: 'Alex-san! Big brother!',
        type: 'speech'
      },
      {
        id: 4,
        anchorId: 3,
        bbox: anchors[2].bbox,
        original: 'お兄さーん',
        translation: 'Big brother!',
        type: 'speech'
      }
    ],
    { anchors, translateSfx: false }
  );

  assert.equal(resolved.length, 3, 'Unanchored ghost duplicate should be dropped');
  assert.equal(
    resolved.filter((r) => /wasn't much of a fight/i.test(r.translation)).length,
    1,
    'Only the anchored bubble copy should remain'
  );
  const alex = resolved.find((r) => r.anchorId === 2);
  assert.equal(alex.translation, 'Alex-san!', '2-word absorbed tail "Big brother!" should be stripped');
});

test('bubble-cleaner: detectPageBubbles rejects blush-shaded face while detecting high-res nameplate', () => {
  const cleaner = loadContentModule('content/bubble-cleaner.js');
  const W = 1020;
  const H = 1440;
  const rgba = new Uint8ClampedArray(W * H * 4);
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = 110;
    rgba[i + 1] = 110;
    rgba[i + 2] = 110;
    rgba[i + 3] = 255;
  }

  // 1. Blush-shaded white anime face oval at (750, 300): mostly gray blush + a few thin eye lines
  for (let y = 180; y <= 420; y++) {
    for (let x = 640; x <= 860; x++) {
      const d = ((x - 750) / 96) ** 2 + ((y - 300) / 112) ** 2;
      const idx = (y * W + x) * 4;
      if (d <= 0.92) {
        rgba[idx] = 255; rgba[idx + 1] = 255; rgba[idx + 2] = 255;
      } else if (d <= 1.03) {
        rgba[idx] = 15; rgba[idx + 1] = 15; rgba[idx + 2] = 15;
      }
    }
  }
  // Gray blush shading bands (lum=175) inside face
  for (let y = 300; y <= 332; y++) {
    for (let x = 685; x <= 815; x++) {
      const idx = (y * W + x) * 4;
      rgba[idx] = 175; rgba[idx + 1] = 175; rgba[idx + 2] = 175;
    }
  }
  // Small eye/mouth strokes (4 separate dark dots/lines -> fewer than 16 substantial glyphs)
  for (let g = 0; g < 4; g++) {
    const gx = 700 + g * 28;
    for (let dy = 0; dy < 8; dy++) {
      for (let dx = 0; dx < 12; dx++) {
        const idx = ((270 + dy) * W + (gx + dx)) * 4;
        rgba[idx] = 18; rgba[idx + 1] = 18; rgba[idx + 2] = 18;
      }
    }
  }

  // 2. Dense rectangular character nameplate at [300..520, 600..690]
  for (let y = 600; y <= 690; y++) {
    for (let x = 300; x <= 520; x++) {
      const idx = (y * W + x) * 4;
      const border = x <= 302 || x >= 518 || y <= 602 || y >= 688;
      const v = border ? 12 : 255;
      rgba[idx] = v; rgba[idx + 1] = v; rgba[idx + 2] = v;
    }
  }
  for (let row = 0; row < 2; row++) {
    for (let col = 0; col < 6; col++) {
      const gx = 325 + col * 28;
      const gy = 620 + row * 28;
      for (let dy = 0; dy < 14; dy++) {
        for (let dx = 0; dx < 14; dx++) {
          const idx = ((gy + dy) * W + (gx + dx)) * 4;
          rgba[idx] = 15; rgba[idx + 1] = 15; rgba[idx + 2] = 15;
        }
      }
    }
  }

  const bubbles = cleaner.detectPageBubbles(rgba, W, H);
  assert.equal(bubbles.length, 1, `Expected only the nameplate bubble, got ${JSON.stringify(bubbles)}`);
  assert.equal(bubbles[0].highConf, true);
  assert.ok(bubbles[0].bbox[0] >= 400 && bubbles[0].bbox[2] <= 500, 'Detected box should match the nameplate');
});

test('bubble-cleaner: regionHasVisibleTextStrokes rejects uniform dark hair and keeps real strokes', () => {
  const cleaner = loadContentModule('content/bubble-cleaner.js');
  const W = 240;
  const H = 200;
  const rgba = new Uint8ClampedArray(W * H * 4);
  for (let i = 0; i < W * H; i++) {
    rgba[i * 4] = 14;
    rgba[i * 4 + 1] = 14;
    rgba[i * 4 + 2] = 14;
    rgba[i * 4 + 3] = 255;
  }

  // Draw white-outlined text strokes inside [135..225, 30..110]
  for (let k = 0; k < 4; k++) {
    const bx = 148 + k * 18;
    for (let y = 45; y <= 85; y++) {
      for (let x = bx; x <= bx + 11; x++) {
        const idx = (y * W + x) * 4;
        const inner = x >= bx + 3 && x <= bx + 8 && y >= 50 && y <= 80;
        const v = inner ? 16 : 250;
        rgba[idx] = v; rgba[idx + 1] = v; rgba[idx + 2] = v;
      }
    }
  }

  assert.equal(
    cleaner.regionHasVisibleTextStrokes(rgba, W, H, { x: 20, y: 20, w: 100, h: 100 }),
    false,
    'Uniform dark hair should be rejected'
  );
  assert.equal(
    cleaner.regionHasVisibleTextStrokes(rgba, W, H, { x: 135, y: 30, w: 90, h: 80 }),
    true,
    'White-outlined SFX strokes on dark background must be kept'
  );
});

test('response-parser: prevents distant floating SFX from hijacking a highConf speech anchor', () => {
  const anchors = [
    { id: 1, bbox: [10, 560, 165, 695], highConf: true },
    { id: 2, bbox: [65, 360, 230, 520], highConf: true }
  ];
  const resolved = resolveAnchorsAndDeoverlap(
    [
      {
        id: 1,
        anchorId: 1,
        bbox: [260, 620, 345, 700],
        original: 'アハハハ',
        translation: 'AHAHAHA!',
        type: 'sfx'
      },
      {
        id: 2,
        anchorId: 2,
        bbox: [75, 370, 220, 510],
        original: '反応がいちいち可愛いですね',
        translation: 'Your reactions are so cute!',
        type: 'speech'
      }
    ],
    { anchors, translateSfx: true }
  );

  const sfx = resolved.find((r) => r.type === 'sfx');
  const speech = resolved.find((r) => r.type === 'speech');
  assert.ok(sfx && sfx.anchorId == null, 'Distant SFX must lose hijacked anchorId');
  assert.deepEqual(sfx.bbox, [260, 620, 345, 700], 'Distant SFX must stay at its own artwork bbox');
  assert.equal(speech.anchorId, 2, 'Speech bubble must keep its anchorId');
  assert.deepEqual(speech.bbox, [65, 360, 230, 520], 'Drifted speech box must still snap to anchor 2');
});

test('bubble-cleaner: detectPageBubbles splits diagonal conjoined figure-8 double bubble into 2 lobes without splitting single oval', () => {
  const cleaner = loadContentModule('content/bubble-cleaner.js');
  const W = 500;
  const H = 500;
  const rgba = new Uint8ClampedArray(W * H * 4);
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = 135; rgba[i + 1] = 135; rgba[i + 2] = 135; rgba[i + 3] = 255;
  }

  const inFig8 = (x, y, pad = 0) =>
    Math.hypot((x - 365) / (52 + pad), (y - 125) / (58 + pad)) <= 1 ||
    Math.hypot((x - 290) / (55 + pad), (y - 215) / (62 + pad)) <= 1 ||
    Math.hypot((x - 327) / (18 + pad), (y - 170) / (18 + pad)) <= 1;

  const inSingle = (x, y, pad = 0) =>
    Math.hypot((x - 110) / (55 + pad), (y - 350) / (75 + pad)) <= 1;

  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const idx = (y * W + x) * 4;
      if (inFig8(x, y, 0) || inSingle(x, y, 0)) {
        rgba[idx] = 255; rgba[idx + 1] = 255; rgba[idx + 2] = 255;
      } else if (inFig8(x, y, 3.5) || inSingle(x, y, 3.5)) {
        rgba[idx] = 14; rgba[idx + 1] = 14; rgba[idx + 2] = 14;
      }
    }
  }

  const paintGlyphs = (xStart, yStart, cols, rows) => {
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const gx = xStart + c * 15;
        const gy = yStart + r * 14;
        for (let dy = 0; dy < 7; dy++) {
          for (let dx = 0; dx < 7; dx++) {
            const idx = ((gy + dy) * W + (gx + dx)) * 4;
            rgba[idx] = 15; rgba[idx + 1] = 15; rgba[idx + 2] = 15;
          }
        }
      }
    }
  };

  paintGlyphs(340, 98, 3, 4);
  paintGlyphs(265, 188, 3, 4);
  paintGlyphs(86, 315, 3, 4);

  const bubbles = cleaner.detectPageBubbles(rgba, W, H);
  assert.equal(bubbles.length, 3, `Expected 2 figure-8 lobes + 1 single oval = 3 anchors, got ${JSON.stringify(bubbles)}`);
  assert.ok(bubbles.every((b) => b.highConf), 'All 3 speech bubble anchors should be highConf');
});

test('bubble-cleaner: planPageCleaning flood-fills unanchored speech bubble even when seed bbox is much smaller than full bubble', () => {
  const cleaner = loadContentModule('content/bubble-cleaner.js');
  const W = 500;
  const H = 500;
  const rgba = new Uint8ClampedArray(W * H * 4);
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = 120; rgba[i + 1] = 120; rgba[i + 2] = 120; rgba[i + 3] = 255;
  }

  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const d = ((x - 250) / 80) ** 2 + ((y - 250) / 100) ** 2;
      const idx = (y * W + x) * 4;
      if (d <= 0.93) {
        rgba[idx] = 255; rgba[idx + 1] = 255; rgba[idx + 2] = 255;
      } else if (d <= 1.03) {
        rgba[idx] = 12; rgba[idx + 1] = 12; rgba[idx + 2] = 12;
      }
    }
  }

  // Two dark text blocks inside the large bubble
  for (let y = 185; y <= 225; y++) {
    for (let x = 232; x <= 268; x++) {
      const idx = (y * W + x) * 4;
      rgba[idx] = 14; rgba[idx + 1] = 14; rgba[idx + 2] = 14;
    }
  }
  for (let y = 265; y <= 315; y++) {
    for (let x = 232; x <= 268; x++) {
      const idx = (y * W + x) * 4;
      rgba[idx] = 14; rgba[idx + 1] = 14; rgba[idx + 2] = 14;
    }
  }

  const plan = cleaner.planPageCleaning(
    rgba,
    W,
    H,
    [{ type: 'speech', anchored: false, box: { x: 225, y: 182, w: 48, h: 46 } }],
    'auto'
  );

  assert.equal(plan.layouts[0].usedClosedBubble, true, 'Full closed bubble must still be whiteout-cleaned');
  assert.equal(plan.patches.length, 1);
  const patch = plan.patches[0];
  const lx = 250 - patch.x;
  const ly = 290 - patch.y;
  const pIdx = (ly * patch.w + lx) * 4;
  assert.equal(patch.patchRgba[pIdx + 3], 255, 'Lower text pixel inside bubble must be covered by clean patch');
  assert.ok(patch.patchRgba[pIdx] >= 245, 'Lower text pixel inside bubble must be erased to white');
});

test('response-parser: outside ghost box does not suppress findMissingHighConfAnchors and is dropped once lobes are anchored', () => {
  const anchors = [
    { id: 1, bbox: [88, 755, 262, 912], highConf: true },
    { id: 2, bbox: [232, 638, 450, 882], highConf: true }
  ];

  // Unanchored ghost sitting on black artwork OUTSIDE anchor 2's bubble (clipping its outer bbox right edge)
  const ghostOnly = [
    {
      id: 1,
      anchorId: null,
      bbox: [255, 860, 380, 975],
      original: 'アレックス 攻撃スキルが少ないお前は',
      translation: "Alex. You don't have many attack skills,",
      type: 'speech',
      bgColor: 'complex'
    }
  ];

  const missing = findMissingHighConfAnchors(ghostOnly, anchors);
  assert.equal(missing.length, 2, 'Outside ghost must NOT suppress recovery of anchors 1 & 2');

  const combined = [
    ...ghostOnly,
    {
      id: 2,
      anchorId: 1,
      bbox: anchors[0].bbox,
      original: 'アレックス',
      translation: 'Alex.',
      type: 'speech'
    },
    {
      id: 3,
      anchorId: 2,
      bbox: anchors[1].bbox,
      original: '攻撃スキルが少ないお前は',
      translation: "You don't have many attack skills,",
      type: 'speech'
    }
  ];

  const resolved = resolveAnchorsAndDeoverlap(combined, { anchors, translateSfx: false });
  assert.equal(resolved.length, 2, 'Unanchored combined ghost should be dropped once both lobes are anchored');
  assert.ok(resolved.every((r) => r.anchorId != null), 'Only the two anchored lobe regions should remain');
});

test('ONNX runtime assets, MV3 offscreen manifest permissions, and settings default cleanly', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
  assert.ok((manifest.permissions || []).includes('offscreen'), 'manifest.json must declare "offscreen" permission');
  const csp = manifest.content_security_policy?.extension_pages || '';
  assert.match(csp, /'wasm-unsafe-eval'/, 'extension_pages CSP must allow WebAssembly compilation');

  const requiredAssets = [
    'vendor/ort/ort.wasm.min.mjs',
    'vendor/ort/ort-wasm-simd-threaded.mjs',
    'vendor/ort/ort-wasm-simd-threaded.wasm',
    'assets/models/detector-v4-s_int8.onnx',
    'offscreen/onnx-detector.html',
    'offscreen/onnx-detector.js'
  ];
  for (const rel of requiredAssets) {
    const abs = path.join(ROOT, rel);
    assert.ok(fs.existsSync(abs) && fs.statSync(abs).size > 0, `Missing or empty ONNX asset: ${rel}`);
  }

  const utils = loadContentModule('content/utils.js');
  assert.equal(MSG.OFFSCREEN_DETECT_BUBBLES, 'OMNITORII_OFFSCREEN_DETECT_BUBBLES');
  assert.equal(utils.MSG.OFFSCREEN_DETECT_BUBBLES, MSG.OFFSCREEN_DETECT_BUBBLES);

  assert.equal(normalizeSettings({}).useOnnxDetector, true);
  assert.equal(normalizeSettings({ useOnnxDetector: false }).useOnnxDetector, false);
});

test('onnx-postprocess: preprocesses RGBA cleanly and runs class-aware NMS, watermark filtering, and RTL sorting', () => {
  // 1. Preprocessing 1:1 and resized
  const rgba640 = new Uint8ClampedArray(640 * 640 * 4);
  rgba640[0] = 255; rgba640[1] = 128; rgba640[2] = 0; rgba640[3] = 255;
  const exact = rgbaToOnnxInputFloat32(rgba640, 640, 640, 640);
  assert.equal(exact.length, 3 * 640 * 640);
  assert.equal(exact[0], 1);
  assert.ok(Math.abs(exact[640 * 640] - 128 / 255) < 1e-5);
  assert.equal(exact[2 * 640 * 640], 0);

  const rgbaSmall = new Uint8ClampedArray(320 * 480 * 4).fill(255);
  const resized = rgbaToOnnxInputFloat32(rgbaSmall, 320, 480, 640);
  assert.equal(resized.length, 3 * 640 * 640);
  assert.ok(Math.abs(resized[0] - 1) < 1e-5);

  // 2. Postprocessing: [x1, y1, x2, y2] in 0..1000
  const labels = BigInt64Array.from([
    0n, // Left bubble with higher score? No, right bubble first in RTL!
    0n, // Duplicate overlapping left bubble with lower score (suppressed by NMS)
    0n, // Empty low-score bubble (< 0.72, no text_bubble -> dropped)
    1n, // text_bubble inside left bubble
    1n, // High-score orphan text_bubble (borderless speech -> rescued)
    2n, // Top-left corner scanlation watermark (dropped)
    2n  // Real floating text_free
  ]);
  const boxes = new Float32Array([
    100, 60, 260, 220,   // left bubble [60,100,220,260]
    104, 62, 258, 218,   // duplicate overlap
    650, 700, 820, 860,  // empty false positive
    130, 90, 190, 190,   // text inside left bubble
    760, 50, 880, 210,   // right borderless orphan text_bubble [50,760,210,880]
    40, 10, 210, 48,     // RawLazy top-left watermark [10,40,48,210]
    400, 320, 470, 460   // real text_free [320,400,460,470]
  ]);
  const scores = new Float32Array([0.91, 0.76, 0.55, 0.88, 0.79, 0.82, 0.74]);

  const anchors = postprocessOnnxDetections({
    labels,
    boxes,
    scores,
    imageWidth: 713,
    imageHeight: 1024
  });

  assert.equal(anchors.length, 3, `Expected right orphan, left bubble, and floating text_free; got ${JSON.stringify(anchors)}`);
  assert.equal(anchors[0].kind, 'text_bubble', 'Right-side borderless bubble must sort first in RTL order');
  assert.equal(anchors[0].highConf, true);
  assert.equal(anchors[1].kind, 'bubble', 'Left bubble must sort second with duplicate NMS-suppressed');
  assert.equal(anchors[1].highConf, true);
  assert.equal(anchors[2].kind, 'text_free');
  assert.equal(anchors[2].highConf, false);
});

test('response-parser: preserves short speech exclamation tagged as sfx inside highConf bubble when translateSfx is false', () => {
  const anchors = [
    { id: 1, bbox: [55, 448, 152, 548], highConf: true },
    { id: 2, bbox: [47, 107, 200, 237], highConf: true }
  ];

  const resolved = resolveAnchorsAndDeoverlap(
    [
      {
        id: 1,
        anchorId: 1,
        bbox: [55, 448, 152, 548],
        original: 'フッ',
        translation: 'Hmph.',
        type: 'sfx'
      },
      {
        id: 2,
        anchorId: 2,
        bbox: [240, 320, 420, 390], // Distant outside anchor 2 -> still dropped!
        original: 'ドサッ',
        translation: 'Thud',
        type: 'sfx'
      },
      {
        id: 3,
        anchorId: null,
        bbox: [600, 700, 680, 760],
        original: 'ザッ',
        translation: 'Rustle',
        type: 'sfx'
      }
    ],
    { anchors, translateSfx: false }
  );

  assert.equal(resolved.length, 1, 'Only speech-bubble exclamation フッ should survive when translateSfx=false');
  assert.equal(resolved[0].translation, 'Hmph.');
  assert.equal(resolved[0].type, 'speech');
  assert.equal(resolved[0].anchorId, 1);
});

test('bubble-cleaner: planPageCleaning cleanly flood-fills narrow white bubble over dark panel wall from ONNX outer bbox', () => {
  const cleaner = loadContentModule('content/bubble-cleaner.js');
  const W = 400;
  const H = 300;
  const rgba = new Uint8ClampedArray(W * H * 4);
  // Dark maroon background panel
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = 95; rgba[i + 1] = 58; rgba[i + 2] = 60; rgba[i + 3] = 255;
  }

  // Narrow vertical white oval speech bubble [80..136, 90..210] with 2px black border
  for (let y = 90; y <= 210; y++) {
    for (let x = 80; x <= 136; x++) {
      const idx = (y * W + x) * 4;
      const isBorder = x <= 82 || x >= 134 || y <= 92 || y >= 208;
      const v = isBorder ? 12 : 254;
      rgba[idx] = v; rgba[idx + 1] = v; rgba[idx + 2] = v;
    }
  }
  // Dense dark vertical kanji strokes inside (avoiding center pixel noise? no, gaps keep white dominant ~75%)
  for (let k = 0; k < 5; k++) {
    const gy = 104 + k * 19;
    for (let y = gy; y < gy + 10; y++) {
      for (let x = 101; x <= 115; x++) {
        const idx = (y * W + x) * 4;
        rgba[idx] = 14; rgba[idx + 1] = 14; rgba[idx + 2] = 14;
      }
    }
  }

  // ONNX outer bbox extends 5px past all edges onto the dark maroon panel wall
  const plan = cleaner.planPageCleaning(
    rgba,
    W,
    H,
    [{ type: 'speech', anchored: true, box: { x: 75, y: 85, w: 66, h: 130 } }],
    'auto'
  );

  const lay = plan.layouts[0];
  assert.equal(lay.usedClosedBubble, true, 'Narrow white bubble must be cleaned via closed flood-fill');
  assert.ok(lay.bg.r >= 240 && lay.bg.g >= 240 && lay.bg.b >= 240, `Clean bg must be white, got ${JSON.stringify(lay.bg)}`);
  assert.ok(
    lay.textRect.x >= 75 &&
      lay.textRect.y >= 85 &&
      lay.textRect.x + lay.textRect.w <= 141 &&
      lay.textRect.y + lay.textRect.h <= 215,
    `textRect must stay strictly inside bubble instead of escaping onto dark wall: ${JSON.stringify(lay.textRect)}`
  );
});

test('auto-scroll comic filter accepts manga/webtoon pages and rejects icons, avatars, banners, and chrome', () => {
  const utils = loadContentModule('content/utils.js');
  assert.equal(typeof utils.isLikelyComicImage, 'function');

  // MSG sync for per-tab auto-scroll
  assert.equal(utils.MSG.GET_TAB_AUTO_SCROLL, MSG.GET_TAB_AUTO_SCROLL);
  assert.equal(utils.MSG.SET_TAB_AUTO_SCROLL, MSG.SET_TAB_AUTO_SCROLL);
  assert.equal(utils.MSG.CMD_SET_TAB_AUTO_SCROLL, MSG.CMD_SET_TAB_AUTO_SCROLL);

  // Real manga page, tall webtoon strip, and double-page spread -> accepted
  assert.equal(
    utils.isLikelyComicImage({
      rectW: 720,
      rectH: 1024,
      naturalW: 720,
      naturalH: 1024,
      src: 'https://cdn.example.com/ch12/003.webp'
    }),
    true
  );
  assert.equal(
    utils.isLikelyComicImage({
      rectW: 680,
      rectH: 2400,
      naturalW: 800,
      naturalH: 2800,
      src: 'https://cdn.example.com/webtoon/ep4_part2.jpg'
    }),
    true
  );
  assert.equal(
    utils.isLikelyComicImage({
      rectW: 1100,
      rectH: 780,
      naturalW: 1600,
      naturalH: 1130,
      src: 'https://cdn.example.com/ch12/spread_04_05.png'
    }),
    true
  );

  // Profile photos, avatars, icons, banners, thumbnails, chrome -> rejected
  assert.equal(
    utils.isLikelyComicImage({
      rectW: 280,
      rectH: 280,
      naturalW: 512,
      naturalH: 512,
      src: 'https://cdn.example.com/users/42/avatar.png',
      isCircular: true
    }),
    false
  );
  assert.equal(
    utils.isLikelyComicImage({
      rectW: 320,
      rectH: 320,
      naturalW: 400,
      naturalH: 400,
      src: 'https://cdn.example.com/u/12345.png',
      alt: 'User profile photo',
      className: 'comment-pfp'
    }),
    false
  );
  assert.equal(
    utils.isLikelyComicImage({
      rectW: 64,
      rectH: 64,
      naturalW: 128,
      naturalH: 128,
      src: 'https://cdn.example.com/assets/icon-home.png'
    }),
    false
  );
  assert.equal(
    utils.isLikelyComicImage({
      rectW: 900,
      rectH: 180,
      naturalW: 900,
      naturalH: 180,
      src: 'https://cdn.example.com/promo/top-banner.png'
    }),
    false
  );
  assert.equal(
    utils.isLikelyComicImage({
      rectW: 700,
      rectH: 950,
      naturalW: 700,
      naturalH: 950,
      src: 'https://cdn.example.com/sidebar/promo.png',
      inChromeContainer: true
    }),
    false
  );
});
