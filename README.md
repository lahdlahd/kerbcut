# Kerbcut

Kerbcut is a browser extension for screen reader users. Press **Alt+Shift+K** on any page and it captures the visible content, sends it to Fireworks AI, and opens a rebuilt, clean, semantic HTML version of the page in a new tab — with proper headings, descriptive link text, and alt text.

Built starting December 17, 2026 for the Fireworks Ultra-fast Buildathon, with AI help from Claude Code on Nexus.

> **Status:** first slice — reading only. No forms, no interactive controls.

## What it does

1. **Capture** — Alt+Shift+K (or the toolbar button) captures the active page in reading order: headings, paragraphs, lists, links, images (with `src`/`alt`). Scripts, styles, and hidden elements (`display:none`, `visibility:hidden`, `[hidden]`, `aria-hidden="true"`) are stripped. Every link on the real page is tagged with a `data-kc-id` attribute so rebuilt links can be mapped back to the original `href`.
2. **Rebuild** — the capture is sent to Fireworks' OpenAI-compatible chat completions API at `https://api.fireworks.ai/inference/v1` using the Ultra-fast model `accounts/fireworks/routers/deepseek-v4p1-flash-1017-ultrafast`, with streaming enabled. The prompt asks for clean semantic HTML: one `h1`, a logical heading order, descriptive link text, alt text for images, clutter removed, and every `data-kc-id` preserved.
3. **Show** — the rebuilt page opens in a new tab from the extension's own page. A live region announces **"Rebuilt page ready"**, and the page shows which model served it (read from the response's `model` field).
4. **Links** — clicking a rebuilt link opens the original link's `href` in a new tab.

## Load it unpacked

1. Open `chrome://extensions` (Chrome) or `edge://extensions` (Edge).
2. Turn on **Developer mode**.
3. Click **Load unpacked** and select this folder (`kerbcut/`).
4. (Optional) Pin Kerbcut to the toolbar.
5. Check the shortcut: open `chrome://extensions/shortcuts` (or `edge://extensions/shortcuts`) and confirm **Alt+Shift+K** is assigned to "Capture this page and open a rebuilt, screen-reader-friendly version". Chrome may leave it unassigned if another extension already uses that shortcut — set it there if so.

## Add your Fireworks API key

1. Open the extension's options page: click the Kerbcut icon → **Options**, or go to `chrome://extensions` → Kerbcut → **Details** → **Extension options**.
2. Paste your Fireworks API key and click **Save**.

The key is stored only in this browser's `chrome.storage.local` and is sent only to `api.fireworks.ai`. Nothing with the key is written to the repository. You can optionally override the model ID on the same page; leave it blank for the default Ultra-fast model.

## Use it

1. Go to any web page.
2. Press **Alt+Shift+K** (or click the Kerbcut toolbar button).
3. A new tab opens, shows "Rebuilding page…", streams the rebuilt page, then announces "Rebuilt page ready." and moves focus to the rebuilt content.
4. Activate any link to open the original page's link in a new tab.

## Files

| File | Purpose |
| --- | --- |
| `manifest.json` | Manifest V3 definition: permissions, shortcut, service worker, options page |
| `background.js` | Service worker: handles Alt+Shift+K / toolbar click, injects the capture, stores the job in `chrome.storage.session`, opens the rebuild tab |
| `capture.js` | `capturePage()` — self-contained DOM walker injected into the active tab; assigns `data-kc-id` to links |
| `rebuild.html` / `rebuild.js` / `rebuilt.css` | Extension page that streams from Fireworks, sanitizes the model's HTML, renders it, announces readiness, and maps link clicks |
| `lib.js` | Shared logic: prompts, response extraction, HTML sanitizer, SSE stream parser |
| `options.html` / `options.js` / `options.css` | Options page for the API key and optional model override |

## Security notes

- The API key is never hard-coded and is not in git. It lives in `chrome.storage.local` and is read only by the rebuild page.
- Model output is treated as untrusted: `lib.js` sanitizes it with a tag/attribute allowlist, drops scripts, styles, iframes, forms and event-handler attributes, allows only `http(s)` URLs, and replaces each rebuilt link's `href` with the original `href` captured from the page.
- Only `activeTab`, `scripting`, and `storage` permissions are requested, plus host access to `https://api.fireworks.ai/*`.

## Development

No build step — plain JavaScript, load the folder unpacked. A Node + jsdom harness can exercise `capture.js` and `lib.js` without a browser (see the project history for the test run against real pages).

### Known limitations of this slice

- Form controls and buttons are not captured or rebuilt (by design).
- Content inside iframes and shadow DOM is not captured.
- Capture is capped at 150,000 characters; longer pages are truncated with a note.
- The model's output is not verified against the original page (no automated check that heading order or link count matches).
