/*
 * Kerbcut — shared, environment-independent logic.
 *
 * Used by the rebuild page (rebuild.js). Written with no chrome.* calls and
 * no top-level DOM access so it can also run under Node/jsdom for tests.
 */
'use strict';

// Nexus Auto ("auto") is the default: it picks an available model per request.
// Pinning an Ultra-fast router ID directly may return 403 on Nexus plans.
const KC_DEFAULT_MODEL = 'auto';

// Reasoning effort sent as reasoning_effort on the chat completions request.
// "low" is the lowest value documented to work with Nexus Auto's example
// request; "none" turns reasoning off entirely (fastest, no reasoning tokens).
const KC_DEFAULT_EFFORT = 'low';
const KC_EFFORT_VALUES = ['none', 'low', 'medium', 'high'];
const KC_API_URL = 'https://api.fireworks.ai/inference/v1/chat/completions';

// Hedged requests: if no content token has arrived this many milliseconds
// after the first request starts, a second identical request is fired and
// whichever stream delivers content first wins. 0 turns hedging off.
const KC_DEFAULT_HEDGE_MS = 3000;

const KC_SYSTEM_PROMPT = [
  'You are Kerbcut, an accessibility engine that rebuilds web pages for screen reader users.',
  'You receive a captured HTML representation of a web page (visible text, headings, links, images)',
  'and must output a rebuilt, clean, semantic HTML version of the page.',
  'Rules:',
  '1. Output exactly one fragment wrapped in <main>...</main>. No markdown, no code fences, no commentary.',
  '2. Start with exactly one <h1>: the page title or the page\'s own main heading. Never more than one h1.',
  '3. Use a logical heading order below it: h2 for major sections, h3 for subsections. Never skip heading levels.',
  '4. Put the page\'s main task first, and keep every other section after it in its original order —',
  '   nothing is dropped, only reordered. On recipe pages, the ingredients list and the steps come',
  '   immediately after the <h1>. On articles and news pages, the story body comes before related links,',
  '   tips, reviews and other extras. Navigation menus, footer link lists and promotional lines have',
  '   already been removed from the capture. Remove any remaining clutter: ads, cookie banners and',
  '   repeated boilerplate.',
  '4b. Accessibility links (such as "Skip to main content" or accessibility help, marked data-kc-a11y="true")',
  '   must always stay in the main content near the top of <main>. Never drop them.',
  '5. Give every link descriptive text. Replace "click here", "read more", "learn more", bare URLs, or empty',
  '   link text with a short phrase from the surrounding context. Never invent a link that was not captured.',
  '6. Keep each link\'s data-kc-id attribute exactly as given — it maps the rebuilt link back to the original href.',
  '   Put data-kc-id on the same <a> element whose text you improved.',
  '7. Keep every image. Use its existing alt text; if alt is empty or missing (data-kc-alt-missing="true") and the',
  '   image seems meaningful, write concise alt text yourself; if it looks decorative, use alt="".',
  '8. Use no scripts, styles, classes, ids, or inline formatting. Semantic HTML only.',
  '9. Preserve the original meaning faithfully. Do not summarize away details, do not add new content.',
  '10. Never turn non-link text into a link. Only the captured <a data-kc-id="..."> elements are links;',
  '    and every other piece of text (headings, summaries, paragraphs) must stay plain text.'
].join('\n');

function kcBuildUserPrompt(capture) {
  return [
    'Rebuild this page as clean semantic HTML following the rules.',
    'Page title: ' + (capture.title || '(none)'),
    'Page URL: ' + (capture.url || '(unknown)'),
    capture.truncated ? '(Note: the capture was truncated because the page is very long; rebuild what is there.)' : '',
    '',
    '<captured_page>',
    capture.html,
    '</captured_page>'
  ].filter(function (s) { return s !== ''; }).join('\n');
}

function kcBuildRequestBody(capture, model, effort) {
  const body = {
    model: model,
    stream: true,
    temperature: 0.2,
    max_tokens: 16384,
    messages: [
      { role: 'system', content: KC_SYSTEM_PROMPT },
      { role: 'user', content: kcBuildUserPrompt(capture) }
    ]
  };
  // Lower effort = less (or no) reasoning = faster first token. Nexus Auto
  // also uses this setting when it picks a model.
  if (effort && typeof effort === 'string' && effort !== 'model-default') {
    body.reasoning_effort = effort;
  }
  return body;
}

function kcIsSafeUrl(url) {
  return typeof url === 'string' && /^https?:\/\//i.test(url.trim());
}

/*
 * Pull the HTML fragment out of a model response: strips markdown fences,
 * full-document wrappers, and <head> blocks if the model ignored the rules.
 */
function kcExtractHtml(raw) {
  if (typeof raw !== 'string') return '';
  let s = raw.trim();
  if (/^`{1,3}[a-zA-Z]*$/.test(s)) return ''; // opening fence still arriving
  const fence = s.match(/^```[a-zA-Z]*\s*([\s\S]*?)\s*```$/);
  if (fence) {
    s = fence[1].trim();
  } else {
    s = s.replace(/^```[a-zA-Z]*\s*/i, '').replace(/\s*```$/, '');
  }
  const bodyMatch = s.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  if (bodyMatch) s = bodyMatch[1];
  s = s.replace(/<!DOCTYPE[^>]*>/gi, '');
  s = s.replace(/<head[\s\S]*?<\/head>/i, '');
  s = s.replace(/<\/?html[^>]*>/gi, '').replace(/<\/?body[^>]*>/gi, '');
  return s.trim();
}

/*
 * Sanitize model-generated HTML before it is inserted into the rebuild page.
 * Allowlist tags and attributes, drop entire subtrees for anything that can
 * execute code or trap focus, force safe URLs, and rewrite every link with a
 * known data-kc-id to the original href captured from the page.
 *
 * Needs a global `document` (real page or jsdom). Returns a DocumentFragment.
 */
// Note: <main> is deliberately not in this list. The rebuilt page's own
// container is the single <main>, so a <main> emitted by the model is
// unwrapped (its children are kept) to avoid nested main landmarks.
const KC_ALLOWED_TAGS = new Set([
  'section', 'article', 'header', 'footer', 'nav', 'aside',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'ul', 'ol', 'li', 'blockquote',
  'figure', 'figcaption', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th',
  'caption', 'dl', 'dt', 'dd', 'address', 'pre', 'code', 'hr', 'br',
  'a', 'img', 'strong', 'em', 'b', 'i', 'mark', 'abbr', 'time', 'sup', 'sub',
  'q', 'cite', 'small', 'u', 's', 'del', 'ins', 'kbd', 'span', 'div', 'dfn'
]);

const KC_DROP_SUBTREE_TAGS = new Set([
  'script', 'style', 'iframe', 'object', 'embed', 'svg', 'math', 'template',
  'noscript', 'link', 'meta', 'base', 'form', 'input', 'button', 'select',
  'textarea', 'video', 'audio', 'canvas', 'dialog', 'frame', 'frameset'
]);

const KC_ATTRS_FOR_TAG = {
  a: new Set(['href', 'title', 'target', 'rel']),
  img: new Set(['src', 'alt', 'width', 'height']),
  td: new Set(['colspan', 'rowspan']),
  th: new Set(['colspan', 'rowspan', 'scope']),
  ol: new Set(['start', 'type'])
};
const KC_ATTRS_ANY = new Set(['lang', 'dir', 'title']);

function kcSanitizeHtml(rawHtml, linkMap) {
  const parsed = new DOMParser().parseFromString('<body>' + rawHtml + '</body>', 'text/html');
  const frag = document.createDocumentFragment();
  const seenIds = new Set();

  function isSafeAttrValue(name, value) {
    if (name === 'href' || name === 'src') return kcIsSafeUrl(value);
    return true;
  }

  function walk(srcParent, destParent) {
    for (let i = 0; i < srcParent.childNodes.length; i++) {
      const node = srcParent.childNodes[i];
      if (node.nodeType === 3) { // text
        destParent.appendChild(document.createTextNode(node.nodeValue));
        continue;
      }
      if (node.nodeType !== 1) continue;

      const tag = node.tagName.toLowerCase();
      if (KC_DROP_SUBTREE_TAGS.has(tag)) continue;
      if (!KC_ALLOWED_TAGS.has(tag)) {
        walk(node, destParent); // unknown but harmless: unwrap, keep children
        continue;
      }

      // Links: only original captured links stay links — a known, not yet
      // used data-kc-id with a real http(s) href. Any other <a> the model
      // invented is unwrapped to plain text, so non-link text (for example a
      // story summary under a headline) can never become a link.
      if (tag === 'a') {
        const id = node.getAttribute('data-kc-id');
        const known = !!(id && linkMap && typeof linkMap.has === 'function' &&
          linkMap.has(id) && !seenIds.has(id));
        const mappedHref = known ? linkMap.get(id) : null;
        if (!mappedHref || !kcIsSafeUrl(mappedHref)) {
          walk(node, destParent);
          continue;
        }
        seenIds.add(id);
        const a = document.createElement('a');
        a.setAttribute('data-kc-id', id);
        a.setAttribute('href', mappedHref); // force the real original href
        a.setAttribute('target', '_blank');
        a.setAttribute('rel', 'noopener noreferrer');
        const titleAttr = node.getAttribute('title');
        if (titleAttr) a.setAttribute('title', titleAttr);
        walk(node, a);
        destParent.appendChild(a);
        continue;
      }

      const el = document.createElement(tag);

      for (const attr of Array.from(node.attributes)) {
        const name = attr.name.toLowerCase();
        if (name.startsWith('on') || name === 'data-kc-id') continue;
        const allowed = KC_ATTRS_FOR_TAG[tag] || null;
        if ((allowed && allowed.has(name)) || KC_ATTRS_ANY.has(name)) {
          if (!isSafeAttrValue(name, attr.value)) continue;
          el.setAttribute(name, attr.value);
        }
      }

      walk(node, el);
      destParent.appendChild(el);
    }
  }

  walk(parsed.body, frag);
  return frag;
}

/*
 * Progressive rendering parses the stream in slices, so the same data-kc-id
 * can slip in twice across commits. Keep only the first anchor for each id
 * and unwrap later duplicates to plain text.
 */
function kcDedupeLinks(root) {
  const seen = new Set();
  const anchors = root.querySelectorAll('a[data-kc-id]');
  for (let i = 0; i < anchors.length; i++) {
    const a = anchors[i];
    const id = a.getAttribute('data-kc-id');
    if (!seen.has(id)) {
      seen.add(id);
      continue;
    }
    const parent = a.parentNode;
    while (a.firstChild) parent.insertBefore(a.firstChild, a);
    parent.removeChild(a);
  }
}

function kcBuildLinkMap(links) {
  const map = new Map();
  (links || []).forEach(function (l) {
    if (l && l.id) map.set(l.id, l.href || null);
  });
  return map;
}

/*
 * Incremental parser for OpenAI-compatible SSE streams.
 *
 * const p = kcCreateSseParser({ onModel, onContent, onError });
 * p.feed(textChunk) -> true once the stream is finished ([DONE] or error)
 * p.end()           -> flush any trailing buffered line
 */
function kcCreateSseParser(handlers) {
  let buffer = '';
  let done = false;

  function processLine(rawLine) {
    const line = rawLine.replace(/\r$/, '');
    if (!line || line.startsWith(':')) return;
    if (!line.startsWith('data:')) return;
    const data = line.slice(5).trim();
    if (data === '[DONE]') {
      done = true;
      return;
    }
    let json;
    try {
      json = JSON.parse(data);
    } catch (e) {
      return; // ignore partial/keepalive lines
    }
    if (json.error) {
      done = true;
      if (handlers && handlers.onError) {
        handlers.onError(new Error(json.error.message || 'The API returned an error.'));
      }
      return;
    }
    if (json.model && handlers && handlers.onModel) handlers.onModel(json.model);
    const choice = json.choices && json.choices[0];
    const delta = choice && (choice.delta || choice.message);
    if (delta) {
      // Reasoning models (DeepSeek and others) stream reasoning text before
      // the answer: delta.reasoning_content or delta.reasoning.
      const reasoning = typeof delta.reasoning_content === 'string' ? delta.reasoning_content
        : (typeof delta.reasoning === 'string' ? delta.reasoning : '');
      if (reasoning && handlers && handlers.onReasoning) handlers.onReasoning(reasoning);
      if (typeof delta.content === 'string' && delta.content &&
          handlers && handlers.onContent) {
        handlers.onContent(delta.content);
      }
    }
  }

  return {
    feed: function (text) {
      if (done || typeof text !== 'string') return done;
      buffer += text;
      let idx;
      while ((idx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        processLine(line);
        if (done) break;
      }
      return done;
    },
    end: function () {
      if (buffer && !done) processLine(buffer);
      buffer = '';
      return done;
    },
    get done() { return done; }
  };
}

/*
 * Turn a failed HTTP response from the Fireworks API into a plain Error with
 * a message a screen reader user can act on.
 */
async function kcDescribeApiError(response) {
  if (response.status === 403) {
    let reason = '';
    try {
      const raw = await response.text();
      try {
        const parsed = JSON.parse(raw);
        const msg = (parsed && parsed.error && (parsed.error.message || parsed.error)) || (parsed && parsed.message) || '';
        if (typeof msg === 'string') reason = msg.slice(0, 120);
      } catch (e) {
        reason = raw.replace(/\s+/g, ' ').trim().slice(0, 120);
      }
    } catch (e) { /* ignore */ }
    const suffix = reason && !/^forbidden$/i.test(reason.trim()) ? ' (' + reason + ')' : '';
    return new Error('Fireworks refused this model (HTTP 403 FORBIDDEN)' + suffix +
      '. Your Kerbcut options may name a model your Nexus plan does not allow. ' +
      'Open the Kerbcut options page and set the Model ID to "auto" (or clear it to use the default), then try again.');
  }
  let detail = '';
  try {
    detail = (await response.text()).slice(0, 400);
  } catch (e) { /* ignore */ }
  return new Error('The Fireworks API returned HTTP ' + response.status +
    (detail ? ': ' + detail : '') + '. Check your API key in the Kerbcut options page.');
}

function kcIsAbortError(err) {
  return !!(err && (err.name === 'AbortError' || /abort/i.test(err.message || '')));
}

/*
 * Streaming chat completion with an optional hedged second request.
 *
 * settings = {
 *   apiKey: string,
 *   body: request JSON object (from kcBuildRequestBody),
 *   hedgeMs: number (0 turns hedging off),
 *   onModel(model), onReasoning(), onContent(chunk), onHedge(note)  // all optional
 * }
 *
 * Request 1 starts immediately. If hedgeMs > 0 and no content token has
 * arrived hedgeMs after request 1 started, an identical request 2 is fired.
 * Whichever stream delivers content first wins: the other is aborted, and
 * only the winner's content reaches onContent. A request that fails before
 * any content arrives from it is ignored while another request is still
 * pending. Resolves with
 *   { model, firstReasoningMs, firstContentMs, totalMs, content,
 *     contentLength, hedgeNote, requests }
 * and rejects with an Error on API failure. Timings are measured from the
 * start of request 1; firstReasoningMs / firstContentMs / model come from the
 * winning request. hedgeNote is '' unless two requests were made, in which
 * case it is "hedged: 2nd request won" or "1st request won".
 */
function kcRunHedged(settings) {
  const apiKey = settings.apiKey;
  const bodyJson = JSON.stringify(settings.body);
  const hedgeMs = Number(settings.hedgeMs) > 0 ? Number(settings.hedgeMs) : 0;
  const now = (typeof performance !== 'undefined' && typeof performance.now === 'function')
    ? function () { return performance.now(); }
    : function () { return Date.now(); };

  return new Promise(function (resolve, reject) {
    const startedAt = now();
    const attempts = [null]; // 1-based: attempts[1], attempts[2]
    let winner = null;
    let hedgeNote = '';
    let hedgeTimer = null;
    let hedgeFired = false;
    let settled = false;

    function eligible(n) {
      return winner === null || winner === n;
    }

    function settle(err, value) {
      if (settled) return;
      settled = true;
      if (hedgeTimer) { clearTimeout(hedgeTimer); hedgeTimer = null; }
      if (err) reject(err); else resolve(value);
    }

    function buildResult() {
      const w = winner !== null ? attempts[winner] : null;
      const any = w || attempts[1] || {};
      return {
        model: any.model || '',
        firstReasoningMs: w ? w.firstReasoningMs : null,
        firstContentMs: w ? w.firstContentMs : null,
        totalMs: now() - startedAt,
        content: w ? w.content : '',
        contentLength: w ? w.contentLength : 0,
        hedgeNote: hedgeNote,
        requests: attempts.length - 1
      };
    }

    function handleContent(a, chunk) {
      if (!chunk) return;
      if (winner !== null && winner !== a.n) return; // losing request's late data
      if (winner === null) {
        winner = a.n;
        if (hedgeTimer) { clearTimeout(hedgeTimer); hedgeTimer = null; }
        if (attempts.length === 3) { // two requests were made
          hedgeNote = a.n === 2 ? 'hedged: 2nd request won' : '1st request won';
          attempts.forEach(function (other) {
            if (other && other !== a) {
              try { other.controller.abort(); } catch (e) { /* ignore */ }
            }
          });
          if (settings.onHedge) {
            try { settings.onHedge(hedgeNote); } catch (e) { /* ignore */ }
          }
        }
      }
      if (a.firstContentMs === null) a.firstContentMs = now() - startedAt;
      a.content += chunk;
      a.contentLength += chunk.length;
      if (settings.onContent) settings.onContent(chunk);
    }

    async function runAttempt(a) {
      try {
        const response = await fetch(KC_API_URL, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': 'Bearer ' + apiKey
          },
          body: bodyJson,
          signal: a.controller.signal
        });
        if (!response.ok) throw await kcDescribeApiError(response);

        const parser = kcCreateSseParser({
          onModel: function (m) {
            if (!a.model) {
              a.model = m;
              if (eligible(a.n) && settings.onModel) settings.onModel(m);
            }
          },
          onReasoning: function () {
            if (a.firstReasoningMs === null) a.firstReasoningMs = now() - startedAt;
            if (eligible(a.n) && settings.onReasoning) settings.onReasoning();
          },
          onContent: function (chunk) { handleContent(a, chunk); },
          onError: function (err) { a.streamError = err; }
        });

        function stopped() {
          return settled || a.controller.signal.aborted || (winner !== null && winner !== a.n);
        }

        if (response.body && typeof response.body.getReader === 'function') {
          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          for (;;) {
            if (stopped()) break;
            const chunk = await reader.read();
            if (stopped()) break;
            if (chunk.value) parser.feed(decoder.decode(chunk.value, { stream: true }));
            if (chunk.done) break;
          }
          if (!stopped()) {
            parser.feed(decoder.decode());
            parser.end();
          }
        } else {
          // Fallback for environments without a streaming body.
          const json = await response.json();
          if (json.model) {
            a.model = json.model;
            if (eligible(a.n) && settings.onModel) settings.onModel(json.model);
          }
          const choice = json.choices && json.choices[0];
          const content = (choice && choice.message && choice.message.content) || '';
          handleContent(a, content);
        }
        if (a.streamError) throw a.streamError;
      } catch (err) {
        a.error = err;
      } finally {
        a.finished = true;
        if (!settled) onAttemptFinished(a);
      }
    }

    function onAttemptFinished(a) {
      if (settled) return;
      if (winner === a.n) {
        // The winning stream is complete: this rebuild is done.
        settle(null, buildResult());
        return;
      }
      if (winner !== null) return; // a losing request finished; ignore it
      // No content has arrived from any request yet.
      if (!hedgeFired) {
        // Request 1 finished before the hedge timer fired, so no second
        // request will be made. Settle with its error, or an empty result
        // (the caller reports an empty response).
        if (a.error) settle(a.error);
        else settle(null, buildResult());
        return;
      }
      // The hedge fired and there is still no winner: wait for the other one.
      const allDone = attempts.slice(1).every(function (x) { return x && x.finished; });
      if (!allDone) return;
      const errors = attempts.slice(1).map(function (x) { return x && x.error; }).filter(Boolean);
      const realError = errors.filter(function (e) { return !kcIsAbortError(e); })[0];
      if (realError) settle(realError);
      else if (errors.length) settle(errors[0]);
      else settle(null, buildResult());
    }

    function startAttempt(n) {
      const a = {
        n: n,
        controller: new AbortController(),
        model: '',
        firstReasoningMs: null,
        firstContentMs: null,
        content: '',
        contentLength: 0,
        finished: false,
        error: null,
        streamError: null
      };
      attempts[n] = a;
      runAttempt(a);
    }

    startAttempt(1);
    if (hedgeMs > 0) {
      hedgeTimer = setTimeout(function () {
        hedgeTimer = null;
        if (settled || winner !== null) return;
        if (attempts[1] && attempts[1].finished) return;
        hedgeFired = true;
        startAttempt(2);
      }, hedgeMs);
    }
  });
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    KC_DEFAULT_MODEL: KC_DEFAULT_MODEL,
    KC_DEFAULT_EFFORT: KC_DEFAULT_EFFORT,
    KC_EFFORT_VALUES: KC_EFFORT_VALUES,
    KC_DEFAULT_HEDGE_MS: KC_DEFAULT_HEDGE_MS,
    KC_API_URL: KC_API_URL,
    kcDescribeApiError: kcDescribeApiError,
    kcRunHedged: kcRunHedged,
    KC_SYSTEM_PROMPT: KC_SYSTEM_PROMPT,
    kcBuildUserPrompt: kcBuildUserPrompt,
    kcBuildRequestBody: kcBuildRequestBody,
    kcIsSafeUrl: kcIsSafeUrl,
    kcExtractHtml: kcExtractHtml,
    kcSanitizeHtml: kcSanitizeHtml,
    kcDedupeLinks: kcDedupeLinks,
    kcBuildLinkMap: kcBuildLinkMap,
    kcCreateSseParser: kcCreateSseParser
  };
}
