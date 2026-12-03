export const DEFAULT_PROFILE = {
  id: 'omniroute-local',
  name: 'OmniRoute (Local)',
  providerType: 'omniroute', // 'omniroute' | 'gemini-aistudio'
  baseUrl: 'http://localhost:20128/v1',
  apiKey: '',
  visionModel: 'auto',
  translationModel: '', // Empty = Single-pass vision mode; set a model ID for Two-stage mode
  useTwoStage: false,

  // Render Mode: 'overlay' works with ANY Vision LLM (clean local bubble cleaning + bundled manga font);
  // 'ai-redraw' uses dedicated image-editing models (gemini-2.5-flash-image, Nano-Banana2, gpt-image-1).
  renderMode: 'overlay', // 'overlay' | 'ai-redraw'
  imageEditModel: 'gemini-2.5-flash-image', // e.g. gemini-2.5-flash-image, Nano-Banana2, gpt-image-1, or OmniRoute combo
  imageEditProtocol: 'auto', // 'auto' | 'chat-multimodal' | 'images-edits'
  guidedRedraw: true, // Step 1: Vision LLM extracts exact script (with glossary/context) -> Step 2: Image model redraws with script
  imageEditQuality: 'high', // 'auto' | 'medium' | 'high'

  customHeaders: '{}',
  useJsonResponseFormat: true,
  temperature: 0,
  maxTokens: 4096,
  timeoutMs: 120000
};

export const DEFAULT_GEMINI_PROFILE = {
  id: 'gemini-aistudio',
  name: 'Google AI Studio (Gemini)',
  providerType: 'gemini-aistudio',
  baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
  apiKey: '',
  visionModel: 'gemini-2.5-flash',
  translationModel: '',
  useTwoStage: false,
  renderMode: 'overlay',
  imageEditModel: 'gemini-2.5-flash-image',
  imageEditProtocol: 'auto',
  guidedRedraw: true,
  imageEditQuality: 'high',
  customHeaders: '{}',
  useJsonResponseFormat: true,
  temperature: 0,
  maxTokens: 4096,
  timeoutMs: 120000
};

export const DEFAULT_VERTEX_EXPRESS_PROFILE = {
  id: 'vertex-express',
  name: 'Vertex AI Express (AQ.* Key)',
  providerType: 'vertex-express',
  baseUrl: 'https://aiplatform.googleapis.com/v1/publishers/google',
  apiKey: '',
  visionModel: 'gemini-2.5-flash',
  translationModel: '',
  useTwoStage: false,
  renderMode: 'overlay',
  imageEditModel: 'gemini-2.5-flash-image',
  imageEditProtocol: 'auto',
  guidedRedraw: true,
  imageEditQuality: 'high',
  customHeaders: '{}',
  useJsonResponseFormat: true,
  temperature: 0,
  maxTokens: 4096,
  timeoutMs: 120000
};

export const VERTEX_EXPRESS_MODELS = [
  'gemini-2.5-flash',
  'gemini-2.5-pro',
  'gemini-2.5-flash-lite',
  'gemini-2.5-flash-image',
  'gemini-3-pro-image-preview',
  'gemini-2.0-flash'
];

export const DEFAULT_SETTINGS = {
  activeProfileId: 'omniroute-local',
  profiles: [DEFAULT_PROFILE, DEFAULT_GEMINI_PROFILE],
  cachedModels: {}, // { [profileId]: { fetchedAt: number, models: string[] } }

  // Translation preferences
  sourceLang: 'auto',
  targetLang: 'English',
  translationStyle: 'manga', // manga | webtoon | literal | ui
  translateSfx: false,
  keepHonorifics: false,
  useContextMemory: true,
  contextWindowPages: 5,
  customInstructions: '',
  glossary: [], // [{ source: string, target: string }]

  // Behavior & detection
  useOnnxDetector: true,
  showHoverButton: true,
  autoTranslate: false,
  minImageWidth: 180,
  minImageHeight: 180,
  maxConcurrency: 2,
  maxImageDimension: 1440,
  imageQuality: 0.88,
  sliceTallImages: true,
  tallAspectRatio: 2.2,
  sliceMaxHeight: 1600,
  sliceOverlap: 180,

  // Visual typesetting & cleaning
  fontFamily: '"Wild Words", "CC Wild Words", "Anime Ace 2.0 BB", "Anime Ace", "OmniTorii Manga", "Comic Neue", "Comic Sans MS", "Trebuchet MS", sans-serif',
  customFontName: '',
  cleanMode: 'auto', // auto | solid | inpaint | pill | none
  minFontSize: 10,
  maxFontSize: 24,
  fontScale: 1.0,
  textPadding: 8,
  strokeText: 'auto', // auto | always | never
  uppercaseSpeech: true,
  boldSpeech: false,

  // Domain rules (pages are OFF by default unless toggled on via "Enable on this page" or listed below)
  enabledDomains: [],
  autoTranslateDomains: [],
  disabledDomains: []
};

export const SOURCE_LANGUAGES = [
  { value: 'auto', label: 'Auto-Detect' },
  { value: 'Japanese', label: 'Japanese (日本語)' },
  { value: 'Korean', label: 'Korean (한국어)' },
  { value: 'Chinese (Simplified)', label: 'Chinese Simplified (简体中文)' },
  { value: 'Chinese (Traditional)', label: 'Chinese Traditional (繁體中文)' },
  { value: 'English', label: 'English' },
  { value: 'Spanish', label: 'Spanish (Español)' },
  { value: 'French', label: 'French (Français)' },
  { value: 'German', label: 'German (Deutsch)' },
  { value: 'Russian', label: 'Russian (Русский)' },
  { value: 'Portuguese', label: 'Portuguese (Português)' },
  { value: 'Italian', label: 'Italian (Italiano)' },
  { value: 'Indonesian', label: 'Indonesian (Bahasa Indonesia)' },
  { value: 'Thai', label: 'Thai (ไทย)' },
  { value: 'Vietnamese', label: 'Vietnamese (Tiếng Việt)' },
  { value: 'Arabic', label: 'Arabic (العربية)' }
];

export const TARGET_LANGUAGES = [
  'English',
  'Indonesian',
  'Japanese',
  'Korean',
  'Chinese (Simplified)',
  'Chinese (Traditional)',
  'Spanish',
  'French',
  'German',
  'Portuguese',
  'Italian',
  'Russian',
  'Thai',
  'Vietnamese',
  'Arabic',
  'Turkish',
  'Polish',
  'Dutch',
  'Tagalog',
  'Malay',
  'Hindi'
];

export const FONT_PRESETS = [
  {
    id: 'manga-lettering',
    label: 'Manga Lettering (Bundled Comic / Wild Words)',
    css: '"Wild Words", "CC Wild Words", "Anime Ace 2.0 BB", "Anime Ace", "OmniTorii Manga", "Comic Neue", "Comic Sans MS", "Trebuchet MS", sans-serif'
  },
  {
    id: 'bundled-comic',
    label: 'OmniTorii Comic (Always Bundled)',
    css: '"OmniTorii Manga", "Comic Neue", sans-serif'
  },
  {
    id: 'comic-classic',
    label: 'Comic Classic',
    css: '"OmniTorii Manga", "Comic Sans MS", "Chalkboard SE", "Marker Felt", cursive, sans-serif'
  },
  {
    id: 'bold-impact',
    label: 'Manga Shout / Bangers (Bundled)',
    css: '"OmniTorii Shout", "Bangers", "Impact", "Arial Black", sans-serif'
  },
  {
    id: 'modern-sans',
    label: 'Modern Clean Sans',
    css: '"Inter", "Segoe UI", -apple-system, BlinkMacSystemFont, Roboto, sans-serif'
  },
  {
    id: 'editorial-serif',
    label: 'Editorial Serif',
    css: 'Georgia, "Times New Roman", serif'
  },
  {
    id: 'mono-tech',
    label: 'UI / Technical Mono',
    css: '"JetBrains Mono", Consolas, "Courier New", monospace'
  }
];

export const TRANSLATION_STYLES = {
  manga: {
    label: 'Natural Manga / Comic',
    guidance:
      'Translate dialogue naturally like a professional manga/comic localizer. Keep lines punchy and concise so they fit neatly inside speech bubbles. Preserve speaker personality, exclamations, and emotional tone.'
  },
  webtoon: {
    label: 'Manhwa / Webtoon',
    guidance:
      'Translate dialogue naturally for modern webtoons/manhwa. Keep pacing smooth, expressive, and conversational. Keep sentences brief enough for vertical scroll bubbles.'
  },
  literal: {
    label: 'Accurate / Faithful',
    guidance:
      'Translate accurately and faithfully to the source meaning without heavy localization or embellishment, while remaining grammatical and clear.'
  },
  ui: {
    label: 'UI / Screenshot / Document',
    guidance:
      'Translate labels, headings, menus, buttons, and captions accurately and concisely, preserving technical terms and formatting.'
  }
};

export const MSG = {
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

  // Background/Popup -> Content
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
