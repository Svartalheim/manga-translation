# OmniTorii — Image & Manga Translator for OmniRoute

A Torii-style Manifest V3 Chrome extension for translating manga, manhwa, webtoons, comics, and screenshots directly in-place on webpages — powered natively by your own **OmniRoute** AI gateway (`http://localhost:20128/v1` or any remote OmniRoute instance).

## Features

- **First-Class OmniRoute + Google AI Studio (Gemini API) Support**
  - Connects directly to your local or self-hosted **OmniRoute** endpoint (`http://localhost:20128/v1`) OR natively to **Google AI Studio** (`https://generativelanguage.googleapis.com/v1beta`) with your `AIza...` Gemini API key(s) — including comma-separated multi-key rotation on 429 rate limits and manga-safe `BLOCK_NONE` safety filters.
  - Live model discovery via OmniRoute `GET /v1/models` or Google AI Studio `GET /v1beta/models`.
  - Supports multiple provider profiles, optional API keys (works whether `REQUIRE_API_KEY` is on or off), custom HTTP headers, automatic retries, and automatic `response_format` fallback.
  - **AI Smart Image Redraw (Default)**: Routes images through OmniRoute image-editing models (`gemini-2.5-flash-image`, `Nano-Banana2`, `gpt-image-1`, Flux/Qwen Edit, or custom combos) to natively erase foreign text, reconstruct artwork behind SFX, and hand-letter translated text directly inside the picture — supporting both `POST /v1/chat/completions` (`modalities: ["image", "text"]`) and `POST /v1/images/edits` with automatic protocol fallback.
  - **Guided AI Redraw**: Optionally runs your Vision LLM first to extract an exact glossary- & context-aware script (skipping textless panels automatically), then feeds that script into the image generator for accurate dialogue + seamless artwork.
  - **Classic Overlay Mode (Single-Pass or Two-Stage)**: Fast bounding-box cleaning + local font typesetting whenever you prefer ultra-fast/low-cost rendering or fully editable text boxes.
- **Torii-Style In-Place Translation**
  - **Hover Pill Toolbar** on any qualifying `<img>` or `<canvas>` with Translate, Compare Original/Translated, Visual Editor, Re-translate, Download PNG, and Clear.
  - **Smart Background Cleaning & Typesetting**: Samples surrounding bubble color for seamless feathered fills, uses edge-interpolated inpainting over complex artwork/SFX, and auto-fits wrapped text with contrast-aware colors & halo outlines.
  - **Automatic Tall Webtoon Slicing**: Splits tall manhwa/webtoon strips into overlapping slices and deduplicates bubbles via IoU so small text stays razor-sharp.
  - **Auto-Translate on Scroll** (global or per-domain) + **Translate All Page Images** batch mode with live HUD and **Download Chapter as ZIP**.
  - **Screen Crop & Translate (`Alt+Shift+S`)**: Drag anywhere on screen (videos, PDFs, protected canvases, UI) to capture and translate into a draggable result card.
  - **In-Browser Visual Editor**: Drag/resize bounding boxes, edit text live, switch mask styles (`solid`, `inpaint`, `oval`, `pill`, `none`), tweak fonts/colors/rotation, add/delete boxes, and export PNG.
  - **Cross-Page Context Memory & Custom Glossary**: Keeps character names and terms consistent across chapter pages.

## Install in Chrome (Unpacked)

1. Make sure your OmniRoute gateway is running (e.g. `omniroute` listening on `http://localhost:20128/v1`).
2. Open Chrome and navigate to `chrome://extensions`.
3. Enable **Developer mode** (top-right toggle).
4. Click **Load unpacked** and select this `omnitorii-extension` folder.
5. Click the **OmniTorii** icon in your toolbar (or open **Settings**) to test your OmniRoute connection, fetch your models, and start translating!

## Shortcuts

- `Alt + Shift + S` — Crop & translate any region on screen
- `Alt + Shift + A` — Translate all images on the current page
- `Alt + Shift + H` — Toggle translated overlays on/off

## Running Tests

```bash
npm test
```
