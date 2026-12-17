/*
 * Kerbcut — rebuild page.
 *
 * Loads the capture stored by the background worker, streams a rebuilt
 * semantic-HTML version from Fireworks (OpenAI-compatible chat completions),
 * sanitizes it, renders it, announces readiness in a live region, and maps
 * clicks on rebuilt links back to the original hrefs via data-kc-id.
 */
'use strict';

let statusEl, progressEl, rebuiltEl, modelInfoEl, sourceInfoEl, setupEl;
let linkMap = new Map();

document.addEventListener('DOMContentLoaded', function () {
  statusEl = document.getElementById('status');
  progressEl = document.getElementById('progress');
  rebuiltEl = document.getElementById('rebuilt');
  modelInfoEl = document.getElementById('model-info');
  sourceInfoEl = document.getElementById('source-info');
  setupEl = document.getElementById('setup');
  document.getElementById('open-options').addEventListener('click', function () {
    chrome.runtime.openOptionsPage();
  });
  rebuiltEl.addEventListener('click', handleRebuiltClick);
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

  const response = await fetch(KC_API_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + apiKey
    },
    body: JSON.stringify(kcBuildRequestBody(job.capture, model))
  });

  if (!response.ok) {
    let detail = '';
    try {
      detail = (await response.text()).slice(0, 400);
    } catch (e) { /* ignore */ }
    throw new Error('The Fireworks API returned HTTP ' + response.status +
      (detail ? ': ' + detail : '') + '. Check your API key in the Kerbcut options page.');
  }

  let servedModel = '';
  let text = '';
  let received = 0;
  let lastProgressUpdate = 0;

  const parser = kcCreateSseParser({
    onModel: function (m) {
      if (servedModel) return;
      servedModel = m;
      modelInfoEl.textContent = 'Model: ' + servedModel;
    },
    onContent: function (chunk) {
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
    if (json.model) {
      servedModel = json.model;
      modelInfoEl.textContent = 'Model: ' + servedModel;
    }
    const choice = json.choices && json.choices[0];
    text = (choice && choice.message && choice.message.content) || '';
  }

  progressEl.textContent = '';
  if (!servedModel) {
    servedModel = '(model not reported by the API)';
    modelInfoEl.textContent = 'Model: ' + servedModel;
  }
  if (!text.trim()) {
    throw new Error('The model returned an empty response. Try again.');
  }

  const rawHtml = kcExtractHtml(text);
  const frag = kcSanitizeHtml(rawHtml, linkMap);
  rebuiltEl.replaceChildren(frag);

  statusEl.textContent = 'Rebuilt page ready.';
  // Move focus to the rebuilt content so screen reader users start reading there.
  rebuiltEl.focus({ preventScroll: false });
}

function handleRebuiltClick(event) {
  let target = event.target;
  while (target && target.nodeType !== 1) target = target.parentNode;
  if (!target) return;
  const anchor = target.closest ? target.closest('a') : null;
  if (!anchor || !rebuiltEl.contains(anchor)) return;

  event.preventDefault();
  const id = anchor.getAttribute('data-kc-id');
  const mappedHref = id ? linkMap.get(id) : null;
  const href = (kcIsSafeUrl(mappedHref) ? mappedHref : null) ||
    (kcIsSafeUrl(anchor.getAttribute('href')) ? anchor.getAttribute('href') : null);
  if (href) chrome.tabs.create({ url: href });
}
