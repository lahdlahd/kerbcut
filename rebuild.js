/*
 * Kerbcut — rebuild page.
 *
 * Loads the capture stored by the background worker, streams a rebuilt
 * semantic-HTML version from Fireworks (OpenAI-compatible chat completions),
 * sanitizes it, renders it, announces readiness in a live region, and maps
 * clicks on rebuilt links back to the original hrefs via data-kc-id.
 */
'use strict';

let statusEl, progressEl, rebuiltEl, modelInfoEl, sourceInfoEl, setupEl, missingEl;
let linkMap = new Map();

document.addEventListener('DOMContentLoaded', function () {
  statusEl = document.getElementById('status');
  progressEl = document.getElementById('progress');
  rebuiltEl = document.getElementById('rebuilt');
  modelInfoEl = document.getElementById('model-info');
  sourceInfoEl = document.getElementById('source-info');
  setupEl = document.getElementById('setup');
  missingEl = document.getElementById('missing-links');
  document.getElementById('open-options').addEventListener('click', function () {
    chrome.runtime.openOptionsPage();
  });
  rebuiltEl.addEventListener('click', handleRebuiltClick);
  missingEl.addEventListener('click', handleRebuiltClick);
  init();
});

async function init() {
  const jobId = new URLSearchParams(location.search).get('job');
  if (!jobId) return fail('No capture job was specified.');

  const key = 'job:' + jobId;
  const stored = await chrome.storage.session.get(key);
  const job = stored[key];
  if (!job) {
    return fail('The captured page is no longer available. Go back to the original page and press Alt+Shift+K again.');
  }

  if (job.sourceUrl) {
    sourceInfoEl.textContent = 'Source: ' + (job.sourceTitle || job.sourceUrl);
  }
  if (job.capture) {
    document.title = 'Kerbcut — ' + (job.capture.title || 'Rebuilt page');
    if (job.capture.url && job.capture.url !== job.sourceUrl) {
      sourceInfoEl.textContent = 'Source: ' + (job.capture.title || job.capture.url);
    }
    linkMap = kcBuildLinkMap(job.capture.links);
  }
  if (job.error) return fail(job.error);

  const settings = await chrome.storage.local.get(['apiKey', 'model']);
  const apiKey = (settings.apiKey || '').trim();
  const model = (settings.model || '').trim() || KC_DEFAULT_MODEL;
  if (!apiKey) {
    statusEl.textContent = 'Kerbcut needs a Fireworks API key before it can rebuild pages.';
    setupEl.hidden = false;
    return;
  }

  try {
    await rebuild(job, apiKey, model);
  } catch (err) {
    fail('Could not rebuild the page. ' + (err && err.message ? err.message : String(err)));
  }
}

function fail(message) {
  statusEl.textContent = message;
  statusEl.classList.add('kc-error');
}

async function rebuild(job, apiKey, model) {
  statusEl.textContent = 'Rebuilding page…';

  const startedAt = performance.now();
  let firstTokenMs = null;
  let servedModel = '';

  function showModelInfo(totalMs) {
    let text = 'Model: ' + (servedModel || '(pending)');
    if (firstTokenMs !== null) text += ' · First token ' + formatSeconds(firstTokenMs);
    if (totalMs !== null && totalMs !== undefined) text += ' · Total ' + formatSeconds(totalMs);
    modelInfoEl.textContent = text;
  }

  const response = await fetch(KC_API_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + apiKey
    },
    body: JSON.stringify(kcBuildRequestBody(job.capture, model))
  });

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
    throw new Error('Fireworks refused this model (HTTP 403 FORBIDDEN)' + suffix +
      '. Your Kerbcut options may name a model your Nexus plan does not allow. ' +
      'Open the Kerbcut options page and set the Model ID to "auto" (or clear it to use the default), then try again.');
  }
  if (!response.ok) {
    let detail = '';
    try {
      detail = (await response.text()).slice(0, 400);
    } catch (e) { /* ignore */ }
    throw new Error('The Fireworks API returned HTTP ' + response.status +
      (detail ? ': ' + detail : '') + '. Check your API key in the Kerbcut options page.');
  }

  let text = '';
  let received = 0;
  let lastProgressUpdate = 0;

  const parser = kcCreateSseParser({
    onModel: function (m) {
      if (servedModel) return;
      servedModel = m;
      showModelInfo(null);
    },
    onContent: function (chunk) {
      if (firstTokenMs === null) {
        firstTokenMs = performance.now() - startedAt;
        showModelInfo(null);
      }
      text += chunk;
      received += chunk.length;
      const now = Date.now();
      if (now - lastProgressUpdate > 300) {
        lastProgressUpdate = now;
        progressEl.textContent = received.toLocaleString() + ' characters received';
      }
    },
    onError: function (err) { throw err; }
  });

  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    for (;;) {
      const chunk = await reader.read();
      if (chunk.value) parser.feed(decoder.decode(chunk.value, { stream: true }));
      if (chunk.done) break;
    }
    parser.feed(decoder.decode());
    parser.end();
  } else {
    // Fallback for environments without a streaming body.
    const json = await response.json();
    if (json.model) servedModel = json.model;
    const choice = json.choices && json.choices[0];
    text = (choice && choice.message && choice.message.content) || '';
    if (text) firstTokenMs = performance.now() - startedAt;
  }

  const totalMs = performance.now() - startedAt;
  progressEl.textContent = '';
  if (!servedModel) servedModel = '(model not reported by the API)';
  showModelInfo(totalMs);
  if (!text.trim()) {
    throw new Error('The model returned an empty response. Try again.');
  }

  const rawHtml = kcExtractHtml(text);
  const frag = kcSanitizeHtml(rawHtml, linkMap);
  rebuiltEl.replaceChildren(frag);

  const missing = reportMissingLinks(job.capture.links || []);
  statusEl.textContent = missing.length
    ? 'Rebuilt page ready. ' + missing.length + (missing.length === 1 ? ' link from' : ' links from') +
      ' the original page ' + (missing.length === 1 ? 'is' : 'are') +
      ' missing; the list is at the bottom of the page.'
    : 'Rebuilt page ready.';
  // Move focus to the rebuilt content so screen reader users start reading there.
  rebuiltEl.focus({ preventScroll: false });
}

function formatSeconds(ms) {
  return (ms / 1000).toFixed(2) + ' s';
}

/*
 * Compare the links captured from the original page with the data-kc-id
 * links that survived into the rebuilt page. Any missing ones are listed at
 * the bottom of the rebuilt page with their original text and href.
 */
function reportMissingLinks(captureLinks) {
  missingEl.replaceChildren();
  const present = new Set();
  rebuiltEl.querySelectorAll('[data-kc-id]').forEach(function (el) {
    present.add(el.getAttribute('data-kc-id'));
  });
  const missing = captureLinks.filter(function (l) {
    return l && l.id && !present.has(l.id);
  });

  if (!missing.length) {
    missingEl.hidden = true;
    return missing;
  }

  const heading = document.createElement('h2');
  heading.textContent = 'Links missing from the rebuilt page (' + missing.length + ')';

  const note = document.createElement('p');
  note.textContent = 'These links were on the original page but are not in the rebuilt version. Activating one opens the original link.';

  const list = document.createElement('ul');
  missing.forEach(function (l) {
    const item = document.createElement('li');
    const anchor = document.createElement('a');
    anchor.setAttribute('href', l.href);
    anchor.setAttribute('target', '_blank');
    anchor.setAttribute('rel', 'noopener noreferrer');
    anchor.textContent = (l.text && l.text.trim()) ? l.text.trim() : l.href;
    item.appendChild(anchor);
    list.appendChild(item);
  });

  missingEl.appendChild(heading);
  missingEl.appendChild(note);
  missingEl.appendChild(list);
  missingEl.hidden = false;
  return missing;
}

function handleRebuiltClick(event) {
  let target = event.target;
  while (target && target.nodeType !== 1) target = target.parentNode;
  if (!target) return;
  const anchor = target.closest ? target.closest('a') : null;
  if (!anchor) return;
  if (!rebuiltEl.contains(anchor) && !missingEl.contains(anchor)) return;

  event.preventDefault();
  const id = anchor.getAttribute('data-kc-id');
  const mappedHref = id ? linkMap.get(id) : null;
  const href = (kcIsSafeUrl(mappedHref) ? mappedHref : null) ||
    (kcIsSafeUrl(anchor.getAttribute('href')) ? anchor.getAttribute('href') : null);
  if (href) chrome.tabs.create({ url: href });
}
