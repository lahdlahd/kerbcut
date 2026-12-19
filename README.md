# Kerbcut

Kerbcut is a browser extension for screen reader users. Press **Alt+Shift+K** on any page and it captures the visible content, sends it to Fireworks AI, and opens a rebuilt, clean, semantic HTML version of the page in a new tab — with proper headings, descriptive link text, and alt text.

Built starting December 17, 2026 for the Fireworks Ultra-fast Buildathon, with AI help from Claude Code on Nexus.

> **Status:** version 0.2.0 — reading only. No forms, no interactive controls.

## What it does

1. **Capture** — Alt+Shift+K (or the toolbar button) opens the rebuilt tab immediately, where a live region announces **"Rebuilding page, please wait"**, then captures the active page in reading order: headings, paragraphs, lists, links, images (with `src`/`alt`). Scripts, styles, and hidden elements (`display:none`, `visibility:hidden`, `[hidden]`, `aria-hidden="true"`) are stripped. Every link on the real page is tagged with a `data-kc-id` attribute so rebuilt links can be mapped back to the original `href`.
2. **Trim** — the capture is cut down before it is sent: navigation/footer link lists are dropped from the HTML (they stay in the link map), tracking parameters are stripped from long hrefs and URLs/alt text are capped, and the payload is capped at 48,000 characters. The rebuilt page header shows the size sent and the size before trimming, in characters and rough tokens (characters ÷ 4).
3. **Rebuild** — the trimmed capture is sent to Fireworks' OpenAI-compatible chat completions API at `https://api.fireworks.ai/inference/v1` using the default model `auto` (Nexus Auto), with streaming enabled and `reasoning_effort` set to `low` by default (configurable; `none` turns reasoning off). The prompt asks for clean semantic HTML with the page's main task first — on recipe pages, ingredients and steps right after the title; on articles, the story body before related links, tips and reviews — keeping every other section after it (nothing dropped, only reordered): one `h1`, a logical heading order, descriptive link text, alt text for images, clutter removed, accessibility links kept, every `data-kc-id` preserved, and non-link text never turned into a link.
   - **Hedged requests** — if no content token has arrived 3 seconds after the first request starts (configurable; `0` turns it off), an identical second request is fired. Whichever stream delivers content first is rendered and the other is aborted with `AbortController`. When a second request was made, the header says **"hedged: 2nd request won"** or **"1st request won"** next to the timings.
4. **Show** — the rebuilt page opens in a new tab from the extension's own page. It renders progressively as the stream arrives (the first heading and first story become readable while the rest loads), then the live region announces **"Rebuilt page ready"**. Next to the model that served it (read from the response's `model` field), the page shows timings: if the model streamed reasoning tokens first, both the first reasoning token and the first content token are shown, otherwise just the first token, plus the total time, plus the hedging note when a second request was fired. Right after the main heading there is a **"Jump to"** list of links to each section of the rebuilt page (ingredients, steps, story…), so the user can skip straight to what they came for.
5. **Links** — clicking a rebuilt link opens the original link's `href` in a new tab; clicking a "Jump to" link moves focus to that section.
   - **Open links already rebuilt** (option, on by default): when the optional page-reading permission is granted, activating a rebuilt link instead announces **"Opening and rebuilding [link text], please wait"**, opens the original URL in a background tab, waits for it to finish loading, captures it with `capturePage`, closes that tab, and opens the result in a new Kerbcut tab. Without the permission, links just open in a new tab as before.
   At the bottom of the rebuilt page:
   - **Site menu** — a collapsed heading listing the menu/footer links and promotional/marketing lines (deals, site stats, newsletter sign-ups) that were removed from the main rebuilt page.
   - **Links missing from the rebuilt page** — a collapsed heading listing main-content links from the original capture that did not survive into the rebuilt page, with their original text and href.
   - **Accessibility links** (skip links, accessibility help, etc.) are never dropped: they are marked in the capture and, if the model leaves one out, added back at the top of the rebuilt main content.
6. **Cache** — the last 10 rebuilds (by page URL) are kept in `chrome.storage.session`. Rebuilding the same URL again within 10 minutes renders instantly without calling Fireworks: the header says **"from cache"** next to the model, and the live region announces **"Rebuilt page ready (from cache)."**
7. **Errors** — if Fireworks returns HTTP 403 for the configured model (for example, a model ID your Nexus plan does not include), the page tells you to set the Model ID in Kerbcut options to `auto`.

## Load it unpacked

1. Open `chrome://extensions` (Chrome) or `edge://extensions` (Edge).
2. Turn on **Developer mode**.
3. Click **Load unpacked** and select this folder (`kerbcut/`).
4. (Optional) Pin Kerbcut to the toolbar.
5. Check the shortcut: open `chrome://extensions/shortcuts` (or `edge://extensions/shortcuts`) and confirm **Alt+Shift+K** is assigned to "Capture this page and open a rebuilt, screen-reader-friendly version". Chrome may leave it unassigned if another extension already uses that shortcut — set it there if so.

## Add your Fireworks API key

1. Open the extension's options page: click the Kerbcut icon → **Options**, or go to `chrome://extensions` → Kerbcut → **Details** → **Extension options**.
2. Paste your Fireworks API key and click **Save**.

The key is stored only in this browser's `chrome.storage.local` and is sent only to `api.fireworks.ai`. Nothing with the key is written to the repository. You can optionally override the model ID on the same page; leave it blank for the default `auto` (Nexus Auto), which picks an available model per request. Naming a model ID directly — including an Ultra-fast router ID such as `accounts/fireworks/routers/deepseek-v4p1-flash-1017-ultrafast` — only works if your plan includes that model; on Nexus plans it may return HTTP 403, in which case set the Model ID back to `auto`.

**Reasoning effort** is set to `low` by default and sent as `reasoning_effort` on every request. Lower effort means less reasoning and a faster first token; `none` turns reasoning off entirely. Nexus Auto also uses the effort setting when it picks a model.

**Hedged request delay (ms)** is 3000 by default. If no content token has arrived that many milliseconds after a rebuild request starts, Kerbcut fires an identical second request and keeps whichever stream delivers content first, aborting the other. Set `0` to turn hedging off. Both requests count in the debug log, and the rebuilt page header says which one won.

**Open links already rebuilt** is on by default, but it only takes effect when the optional page-reading permission is granted. Use the **Allow reading pages opened from rebuilt links** button on the options page to grant it (the browser shows its own permission prompt) and **Remove that permission** to revoke it at any time. Without the permission, activating a rebuilt link opens the original page in a new tab as before.

**Debug — Run 3 times**: press Alt+Shift+K on the page you want to measure (for example BBC News), open Kerbcut options, and click "Run 3 times". It rebuilds that capture 3 times with the saved model, effort and hedge setting, logging the served model, first token, total time and number of requests (with the hedging note when a second request fired) for each run, plus a min/median/max summary, so you can see how much Nexus Auto varies.

### Models and Ultra-fast

- **Default: `auto`** — Nexus Auto chooses the model for each request; the rebuilt page shows which one served it (for example `glm-5p3`).
- **Pinning a model** — set a concrete model ID in options. As of December 2026, Fireworks' docs document no routing hint, header, or alias for requesting Ultra-fast models through Nexus Auto: `auto` is the only Nexus Auto model ID, `auto/...` route IDs are rejected, `--routing-preference` has no effect, and the latency-first `auto-instant` mix is retired. The only documented way to use Ultra-fast is to set the `model` field to the Ultra-fast router ID, which requires a plan that allows that model.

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
| `options.html` / `options.js` / `options.css` | Options page for the API key, model override, reasoning effort, hedge delay, follow-links switch and the optional permission buttons |
| `icons/` | 16, 48 and 128 px toolbar/extension icons |

## Permissions

- `activeTab` — lets Alt+Shift+K capture only the page you are on when you press it. It does not cover tabs the extension opens later.
- `scripting` — injects `capturePage` into the page being captured.
- `storage` — `chrome.storage.local` for your API key and options; `chrome.storage.session` for capture jobs and the rebuild cache.
- Host access to `https://api.fireworks.ai/*` — required to call the Fireworks chat completions API.
- **Optional** host access to `<all_urls>` (`optional_host_permissions`) — not granted at install. It is needed only for **Open links already rebuilt**: following a rebuilt link opens the original URL in a background tab, which `activeTab` does not cover, so Kerbcut needs permission to read that page. The options page requests it with a clear button (and the browser's own prompt) and can remove it again; without it, rebuilt links open normally.

## Security notes

- The API key is never hard-coded and is not in git. It lives in `chrome.storage.local` and is read only by the rebuild page.
- Model output is treated as untrusted: `lib.js` sanitizes it with a tag/attribute allowlist, drops scripts, styles, iframes, forms and event-handler attributes, allows only `http(s)` URLs, and replaces each rebuilt link's `href` with the original `href` captured from the page.
- Follow-links only accepts `http(s)` URLs, re-checks the optional permission in the background worker, and closes the background tab it opened even when the capture fails.

## Development

No build step — plain JavaScript, load the folder unpacked. A Node + jsdom harness can exercise `capture.js` and `lib.js` without a browser (see the project history for the test run against real pages).

### Known limitations of this slice

- Form controls and buttons are not captured or rebuilt (by design).
- Content inside iframes and shadow DOM is not captured.
- The trimmed capture payload is capped at 48,000 characters; longer pages are truncated with a note.
- Menu detection is heuristic (nav/footer elements, navigation roles, and link-dense lists of 5+ links); a menu built from plain divs without those cues is treated as content, and a link-dense content list is treated as a menu.
- Promo detection is also heuristic (short text blocks matching wording like deals, sign-ups, newsletters, or "51K recipes"-style site stats); wording that matches by accident is moved to the Site menu group, and marketing copy that avoids those phrases stays in the main content.
- Section ordering ("main task first") is requested from the model, not enforced locally; the "Jump to" list is generated locally from the rebuilt page's own headings.
- The model's output is not verified against the original page (no automated check that heading order or link count matches).
- Hedging sends a second request when the first is slow, so a hedged rebuild uses two requests' worth of tokens; the losing request is aborted as soon as the other delivers content, but the provider may still bill work done before the abort. A request that fails (for example HTTP 403) before the hedge timer fires is not hedged.
- The cache is per browser session (`chrome.storage.session`, cleared when the browser closes), keyed by exact page URL, holds at most 10 entries, and expires after 10 minutes. A cached rebuild does not call Fireworks even if the model or effort settings have changed since, and a page whose content changed within 10 minutes serves the old rebuild.
- Follow-links waits for the background tab's load event, which single-page apps may fire before their content has rendered, and pages that block extensions (browser internal pages, the Chrome Web Store, PDFs) cannot be captured this way — the live region reports the error instead. The followed tab is always closed; the new Kerbcut tab shows the final URL the site served (after redirects).
- The optional `<all_urls>` permission, once granted, applies to every site until removed from the options page (or the browser's extension settings).
