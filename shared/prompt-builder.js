import { TRANSLATION_STYLES } from './constants.js';

function formatGlossary(glossary = []) {
  if (!Array.isArray(glossary) || glossary.length === 0) return '';
  const lines = glossary
    .filter((item) => item?.source && item?.target)
    .map((item) => `- "${item.source}" => "${item.target}"`);
  if (lines.length === 0) return '';
  return `\nGLOSSARY (always follow these exact term translations when applicable):\n${lines.join('\n')}`;
}

function formatContextMemory(contextHistory = []) {
  if (!Array.isArray(contextHistory) || contextHistory.length === 0) return '';
  const recent = contextHistory.slice(-5).map((entry, idx) => {
    const snippets = (entry.lines || []).slice(0, 12).join(' | ');
    return `Page -${contextHistory.length - idx}: ${snippets}`;
  });
  return `\nRECENT PAGE CONTEXT (for consistent character names, pronouns, and terminology — do NOT re-output old lines):\n${recent.join('\n')}`;
}

function formatAnchorsBlock(anchors = []) {
  if (!Array.isArray(anchors) || anchors.length === 0) return '';
  const list = anchors.map((a) => `  - Badge [${a.id}]: bbox ${JSON.stringify(a.bbox)}`).join('\n');
  return [
    '',
    'DETECTED BUBBLE ANCHORS (RED NUMBERED BADGES [1], [2], ... DRAWN ON THE IMAGE):',
    'We pre-detected speech bubbles and narration boxes and drew red numbered badges on their corners:',
    list,
    '- For EVERY numbered badge that encloses readable speech/narration/caption text, you MUST include a JSON entry with `"anchorId": <badge number>` and its `"bbox"` (you may copy the badge bbox above — we lock anchored bubbles to their exact pixel geometry!).',
    '- NEVER skip a numbered bubble that has Japanese/foreign dialogue inside it, and NEVER merge two different numbered bubbles (e.g. [2] and [3]) into a single entry even if they continue the same sentence!',
    '- STRICT BADGE-CONTENT MATCH: Before setting `"anchorId": N`, verify that the exact foreign text you transcribed is PHYSICALLY INSIDE red box [N]. NEVER put floating SFX or remarks from outside a box (such as アハハハ or むぐむぐ) into a nearby speech bubble\'s `anchorId`, and NEVER place dialogue on empty hair, faces, or blank background outside its red box.',
    '- If a numbered badge landed on a non-text area (e.g. a window, shirt, or unreadable background prop), simply omit that badge number.',
    '- For readable text OUTSIDE all numbered red boxes (e.g. bubbleless remarks or dark bubbles), include it normally with its own `"bbox"` and omit `"anchorId"`.'
  ].join('\n');
}

/**
 * Builds system + user prompt for Single-Pass Vision (Detect + OCR + Translate).
 */
export function buildSinglePassPrompt(settings, options = {}) {
  const style = TRANSLATION_STYLES[settings.translationStyle] || TRANSLATION_STYLES.manga;
  const sourceDesc =
    settings.sourceLang && settings.sourceLang !== 'auto'
      ? `The source language is primarily ${settings.sourceLang}.`
      : 'Auto-detect the source language of any foreign text in the image.';

  const sfxRule = settings.translateSfx
    ? 'Include readable sound effects (SFX), signs, handwritten side remarks, and bubbleless text, marking large sound effects and floating stylized laughs (e.g. ふははっ, ゴゴゴ) as "sfx" and signs as "sign".'
    : 'Ignore decorative sound effects (SFX) drawn as stylized artwork OR floating stylized laugh/onomatopoeia outside bubbles (e.g., ゴゴゴ, ドン, キリッ, ふははっ — NEVER mislabel floating SFX laughs as "speech"). Focus on speech bubbles, narration boxes, signs, captions, and clearly readable bubbleless spoken dialogue.';

  const honorificsRule = settings.keepHonorifics
    ? 'Preserve Japanese/Korean honorifics when present (e.g., -san, -kun, -chan, -sama, -senpai, oppa, hyung, sunbae).'
    : 'Translate or adapt honorifics naturally into the target language unless essential.';

  const customBlock = settings.customInstructions?.trim()
    ? `\nEXTRA USER INSTRUCTIONS:\n${settings.customInstructions.trim()}`
    : '';

  const glossaryBlock = formatGlossary(settings.glossary);
  const contextBlock = settings.useContextMemory
    ? formatContextMemory(options.contextHistory)
    : '';
  const anchorsBlock = formatAnchorsBlock(options.anchors);

  const systemPrompt = [
    'You are OmniTorii, an expert manga, comic, webtoon, and image text detector and translator.',
    'Analyze the provided image carefully, find EVERY readable text block / speech bubble / narration box / caption / sign, and translate it accurately.',
    sourceDesc,
    `Target language: ${settings.targetLang || 'English'}.`,
    style.guidance,
    sfxRule,
    honorificsRule,
    glossaryBlock,
    contextBlock,
    anchorsBlock,
    customBlock,
    '',
    'BOUNDING BOX & COMPLETENESS RULES (CRITICAL):',
    '- Scan the ENTIRE image systematically (top-to-bottom, right-to-left, including every left-edge bubble and stacked narration box) so ZERO bubbles or text boxes are missed.',
    '- Return a JSON object with a single key "regions": an array of detected text regions.',
    '- STRICT 1-BUBBLE = 1-REGION RULE (NEVER MERGE SEPARATE BUBBLES): Even if a single sentence continues across 2 or 3 separate speech bubbles, you MUST return ONE separate JSON region for EACH physical bubble, containing ONLY the translated fragment that belongs inside that specific bubble! NEVER dump two bubbles\' text into one bubble and leave the other bubble empty.',
    '- CONJOINED DOUBLE BUBBLES & STEPPED MULTI-BOX NARRATION FRAMES: When two speech-bubble lobes are pinched/joined together (figure-8 double bubble) OR multiple rectangular narration/caption boxes are staggered/overlapping in steps (e.g., 2 or 3 connected character-intro boxes), you MUST return ONE separate region per lobe / per rectangular sub-box — each with its own tight bbox inside that specific lobe/sub-box and ONLY the text printed inside that lobe/sub-box! Keep all vertical columns within the SAME single lobe/box grouped together.',
    '- Each region MUST have:',
    '  - "bbox": [ymin, xmin, ymax, xmax] as integers normalized to 0..1000 where (0,0) is top-left and (1000,1000) is bottom-right.',
    '  - CRITICAL FOR VERTICAL MANGA/CJK TEXT: Vertical Japanese/Chinese dialogue runs top-to-bottom across multiple columns (right-to-left) and often has small furigana beside kanji. Make EVERY bbox cover 100% of ALL columns from the very top character to the very bottom kana/punctuation and furigana — NEVER leave trailing characters like した or bottom kana outside the bbox!',
    '  - For speech bubbles and narration boxes, size the bbox to cover the full interior text span of that single bubble/sub-box (staying just inside its border).',
    '  - BUBBLELESS TEXT, MARGIN HEADERS & TINY PROPS: For floating text outside bubbles, make the bbox tightly hug the text strokes and set "bgColor": "complex". For horizontal promotional headers across the top/bottom page margin, the bbox MUST be wide and short (matching the horizontal line across the page — NEVER a skinny vertical box!). For vertical margin taglines running down the left/right margin outside panels, cover the ENTIRE vertical tagline from top character to bottom punctuation (even if its color changes midway, e.g. pink to black) as ONE region. Completely IGNORE microscopic unreadable prop filler text (e.g. tiny fake lines on a worksheet/book/newspaper).',
    '  - "original": the exact transcribed source text.',
    '  - "translation": the natural, punchy translated text in the target language (concise enough to fit cleanly in the bubble). If the text is already purely in the target language or just meaningless punctuation/logos, omit that region.',
    '  - "type": one of "speech", "narration", "thought", "sfx", "sign", "ui".',
    '  - "alignment": "center", "left", or "right".',
    '  - "textColor": suggested hex color for the translated text (e.g. "#111111" on light bubbles, "#ffffff" on dark bubbles/backgrounds).',
    '  - "bgColor": hex color of the background immediately behind the text (e.g. "#ffffff", "#000000"), or "complex" if over detailed artwork or bubbleless.',
    '  - "bold": boolean (true for shouting, titles, SFX, or emphasized speech).',
    '  - "rotation": integer degrees (-60 to 60); use 0 for normal bubbles/boxes, and non-zero ONLY for visibly slanted/tilted floating text or signs.',
    '- If there is NO translatable text in the image, return {"regions": []}.',
    '- Output ONLY valid JSON. Do not include any commentary outside the JSON object.'
  ]
    .filter(Boolean)
    .join('\n');

  const sliceHint =
    options.sliceTotal && options.sliceTotal > 1
      ? ` (Vertical slice ${options.sliceIndex + 1} of ${options.sliceTotal} from a tall webtoon/comic strip; detect all readable text within this slice.)`
      : '';

  const hasAnchors = Array.isArray(options.anchors) && options.anchors.length > 0;
  const userPrompt = hasAnchors
    ? `Translate EVERY numbered red-boxed bubble [1..${options.anchors.length}] that contains readable text (plus any readable text outside them) into ${settings.targetLang || 'English'}.${sliceHint} Return strict JSON: {"regions": [{"anchorId": 1, "bbox": [ymin, xmin, ymax, xmax], "original": "...", "translation": "...", "type": "speech", "alignment": "center", "textColor": "#111111", "bgColor": "#ffffff", "bold": false, "rotation": 0}]}`
    : `Detect all text regions in this image and translate them to ${settings.targetLang || 'English'}.${sliceHint} Return strict JSON: {"regions": [{"bbox": [ymin, xmin, ymax, xmax], "original": "...", "translation": "...", "type": "speech", "alignment": "center", "textColor": "#111111", "bgColor": "#ffffff", "bold": false, "rotation": 0}]}`;

  return { systemPrompt, userPrompt };
}

/**
 * Builds Stage-1 OCR + Detection prompt for Two-Stage mode (Vision model detects & transcribes only).
 */
export function buildOcrOnlyPrompt(settings, options = {}) {
  const sourceDesc =
    settings.sourceLang && settings.sourceLang !== 'auto'
      ? `Expected source language: ${settings.sourceLang}.`
      : 'Auto-detect all visible text languages.';

  const sfxRule = settings.translateSfx
    ? 'Include sound effects (SFX), signs, and handwritten notes.'
    : 'Skip decorative background SFX; focus on dialogue bubbles, narration boxes, signs, and captions.';

  const anchorsBlock = formatAnchorsBlock(options.anchors);

  const systemPrompt = [
    'You are an accurate OCR and comic/image layout detector.',
    sourceDesc,
    sfxRule,
    anchorsBlock,
    'Group all text belonging to the same speech bubble or box into a single region. Never merge two separate bubbles.',
    'Return ONLY valid JSON: {"regions": [{"id": 1, "anchorId": 1, "bbox": [ymin, xmin, ymax, xmax], "original": "...", "type": "speech"|"narration"|"thought"|"sfx"|"sign"|"ui", "alignment": "center"|"left"|"right", "textColor": "#111111", "bgColor": "#ffffff", "bold": false}]}',
    'Coordinates MUST be integers in 0..1000 scale [ymin, xmin, ymax, xmax].',
    'If no text is found, return {"regions": []}.'
  ]
    .filter(Boolean)
    .join('\n');

  const sliceHint =
    options.sliceTotal && options.sliceTotal > 1
      ? ` (Slice ${options.sliceIndex + 1}/${options.sliceTotal})`
      : '';

  const userPrompt = `Extract all text regions and their bounding boxes from this image.${sliceHint} Output valid JSON only.`;
  return { systemPrompt, userPrompt };
}

/**
 * Builds Stage-2 Text Translation prompt for Two-Stage mode (dedicated OmniRoute LLM translates OCR regions).
 */
export function buildTextTranslationPrompt(settings, regions, options = {}) {
  const style = TRANSLATION_STYLES[settings.translationStyle] || TRANSLATION_STYLES.manga;
  const honorificsRule = settings.keepHonorifics
    ? 'Preserve honorifics like -san, -kun, -chan, -sama, -senpai, oppa, hyung.'
    : 'Adapt honorifics naturally into the target language.';

  const glossaryBlock = formatGlossary(settings.glossary);
  const contextBlock = settings.useContextMemory
    ? formatContextMemory(options.contextHistory)
    : '';
  const customBlock = settings.customInstructions?.trim()
    ? `\nEXTRA USER INSTRUCTIONS:\n${settings.customInstructions.trim()}`
    : '';

  const systemPrompt = [
    `You are an expert translator translating extracted image/comic text blocks into ${settings.targetLang || 'English'}.`,
    style.guidance,
    honorificsRule,
    glossaryBlock,
    contextBlock,
    customBlock,
    'Return ONLY valid JSON: {"translations": [{"id": 1, "translation": "..."}]}.',
    'Preserve every item "id" exactly. Keep translations concise so they fit nicely inside their original speech bubbles or labels.'
  ]
    .filter(Boolean)
    .join('\n');

  const payload = regions.map((r, i) => ({
    id: r.id ?? i + 1,
    type: r.type || 'speech',
    original: r.original
  }));

  const userPrompt = `Translate the following extracted text regions to ${settings.targetLang || 'English'}:\n${JSON.stringify(payload)}`;
  return { systemPrompt, userPrompt };
}

/**
 * Builds an image-to-image translation/redraw prompt for native multimodal image editing models
 * (Gemini Image / Nano Banana, GPT-Image, Flux Kontext, Qwen-Image-Edit, etc. via OmniRoute).
 *
 * When `guidedRegions` is supplied (Guided AI Redraw mode), it passes the exact verified OCR +
 * translation pairs so the image generator gets both 100% accurate dialogue AND natural artwork redrawing.
 */
export function buildImageRedrawPrompt(settings, options = {}) {
  const style = TRANSLATION_STYLES[settings.translationStyle] || TRANSLATION_STYLES.manga;
  const targetLang = settings.targetLang || 'English';
  const sourceDesc =
    settings.sourceLang && settings.sourceLang !== 'auto'
      ? `Translate all ${settings.sourceLang} text in this image into ${targetLang}.`
      : `Detect and translate all foreign text in this image into ${targetLang}.`;

  const sfxRule = settings.translateSfx
    ? 'Also seamlessly redraw stylized sound effects (SFX), background signs, and handwritten notes into natural matching art-styled lettering in the target language, cleanly reconstructing any artwork behind the removed strokes.'
    : 'Leave artistic background sound effects (SFX) untouched; focus on speech bubbles, narration boxes, signs, and captions.';

  const honorificsRule = settings.keepHonorifics
    ? 'Keep Japanese/Korean honorifics (-san, -kun, -chan, -sama, -senpai, oppa, hyung) where present.'
    : 'Adapt honorifics naturally into the target language.';

  const glossaryBlock = formatGlossary(settings.glossary);
  const contextBlock = settings.useContextMemory
    ? formatContextMemory(options.contextHistory)
    : '';
  const customBlock = settings.customInstructions?.trim()
    ? `\nEXTRA INSTRUCTIONS:\n${settings.customInstructions.trim()}`
    : '';

  const guidedRegions = Array.isArray(options.guidedRegions) ? options.guidedRegions : [];
  let scriptBlock = '';
  if (guidedRegions.length > 0) {
    const lines = guidedRegions.map((r, idx) => {
      const [ymin, xmin, ymax, xmax] = r.bbox || [0, 0, 1000, 1000];
      const cy = (ymin + ymax) / 2;
      const cx = (xmin + xmax) / 2;
      const vPos = cy < 333 ? 'top' : cy > 666 ? 'bottom' : 'middle';
      const hPos = cx < 333 ? 'left' : cx > 666 ? 'right' : 'center';
      return `${idx + 1}. [${r.type || 'speech'} | ${vPos}-${hPos}] Replace "${r.original}" -> "${r.translation}"`;
    });
    scriptBlock = [
      '',
      'EXACT TRANSLATION SCRIPT (follow these exact translated lines verbatim for each text area):',
      ...lines
    ].join('\n');
  }

  const sliceHint =
    options.sliceTotal && options.sliceTotal > 1
      ? `Note: This is vertical slice ${options.sliceIndex + 1} of ${options.sliceTotal} from a webtoon strip. Preserve exact top/bottom edge alignment and colors so slices stitch seamlessly.`
      : '';

  return [
    'Edit this image to perform professional, seamless in-place comic/image translation.',
    sourceDesc,
    style.guidance,
    sfxRule,
    honorificsRule,
    '',
    'CRITICAL VISUAL FIDELITY RULES:',
    '- PRESERVE 100% of the original artwork, characters, faces, expressions, lineart, screentones, lighting, colors, panel borders, and exact framing/aspect ratio.',
    '- DO NOT alter, crop, zoom, restyle, or hallucinate any non-text visual details.',
    '- SMOOTH BACKGROUND MATCHING (CRITICAL): Inside speech bubbles and narration boxes, make the cleaned background 100% smooth, flat, and identical to the original paper/bubble tone (e.g., spotless pure white on B&W manga — NEVER leave gray smudges, foggy halos, blurry rectangles, or leftover original Japanese/Korean/Chinese stroke fragments!).',
    '- Over complex artwork or sound effects, cleanly reconstruct the continuous background lines, clouds, screentones, or gradients so the removed strokes disappear completely without any rectangular blur box.',
    '- Render the translated text in crisp, legible, well-spaced horizontal comic/manga lettering (never chop short words letter-by-letter vertically) centered naturally inside each speech bubble, box, or surface perspective.',
    '- Ensure every single translated word is spelled accurately with clean kerning and high contrast.',
    sliceHint,
    scriptBlock,
    glossaryBlock,
    contextBlock,
    customBlock
  ]
    .filter(Boolean)
    .join('\n');
}

