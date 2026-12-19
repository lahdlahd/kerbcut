/*
 * Kerbcut — rebuild page.
 *
 * The background worker stores a pending job and opens this page right away
 * (so the live region announces "Rebuilding page, please wait"). Once the
 * capture is stored, this page streams a rebuilt semantic-HTML version from
 * Fireworks (OpenAI-compatible chat completions), renders completed blocks
 * progressively as they arrive, shows the model and timings, maps clicks on
 * rebuilt links back to the original hrefs via data-kc-id, and reports
 * accessibility links kept, dropped menu links, and any missing content links.
 */
'use strict';

let statusEl, progressEl, rebuiltEl, modelInfoEl, sourceInfoEl, setupEl, missingEl, captureInfoEl;
let linkMap = new Map();

document.addEventListener('DOMContentLoaded', function () {
  statusEl = document.getElementById('status');
  progressEl = document.getElementById('progress');
  rebuiltEl = document.getElementById('rebuilt');
  modelInfoEl = document.getElementById('model-info');
  sourceInfoEl = document.getElementById('source-info');
  setupEl = document.getElementById('setup');
  missingEl = document.getElementById('missing-links');
  captureInfoEl = document.getElementById('capture-info');
  statusEl.textContent = 'Rebuilding page, please wait';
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
  let job = stored[key];
  if (!job) {
    return fail('The captured page is no longer available. Go back to the original page and press Alt+Shift+K again.');
  }
  if (job.pending) {
    job = await waitForJob(key);
    if (!job) {
      return fail('The page capture did not finish. Go back to the original page and press Alt+Shift+K again.');
    }
  }
  await startJob(job);
}

/*
 * Wait for the background worker to replace the pending job with the
 * completed capture. Chrome only exposes one shared chrome.storage.onChanged
 * listener (callback (changes, areaName)); some engines instead expose a
 * per-area onChanged, so support both, poll as a fallback in case the change
 * fired before the listener was attached, and give up after a timeout
 * (window.KC_WAIT_TIMEOUT_MS, overridable for tests) instead of waiting
 * forever. Resolves with the job, or null on timeout.
 */
function waitForJob(key) {
  return new Promise(function (resolve) {
    let settled = false;
    let removeListener = null;
    let pollTimer = null;
    let timeoutTimer = null;

    function finish(job) {
      if (settled) return;
      settled = true;
      if (removeListener) removeListener();
      if (pollTimer) clearInterval(pollTimer);
      if (timeoutTimer) clearTimeout(timeoutTimer);
      resolve(job);
    }

    function onChanged(changes, area) {
      if (area && area !== 'session') return;
      const change = changes && changes[key];
      if (change && change.newValue && !change.newValue.pending) finish(change.newValue);
    }

    try {
      if (chrome.storage.onChanged && typeof chrome.storage.onChanged.addListener === 'function') {
        chrome.storage.onChanged.addListener(onChanged);
        removeListener = function () {
          try { chrome.storage.onChanged.removeListener(onChanged); } catch (e) { /* ignore */ }
        };
      } else if (chrome.storage.session.onChanged && typeof chrome.storage.session.onChanged.addListener === 'function') {
        chrome.storage.session.onChanged.addListener(onChanged);
        removeListener = function () {
          try { chrome.storage.session.onChanged.removeListener(onChanged); } catch (e) { /* ignore */ }
        };
      }
    } catch (e) { removeListener = null; /* fall back to polling */ }

    pollTimer = setInterval(function () {
      chrome.storage.session.get(key).then(function (again) {
        const latest = again && again[key];
        if (latest && !latest.pending) finish(latest);
      }).catch(function () { /* keep polling */ });
    }, 300);

    const timeoutMs = (typeof window !== 'undefined' && window.KC_WAIT_TIMEOUT_MS) || 30000;
    timeoutTimer = setTimeout(function () {
      finish(null);
    }, timeoutMs);
  });
}

async function startJob(job) {
  if (job.sourceUrl) {
    sourceInfoEl.textContent = 'Source: ' + (job.sourceTitle || job.sourceUrl);
  }
  if (job.capture) {
    document.title = 'Kerbcut — ' + (job.capture.title || 'Rebuilt page');
    if (job.capture.url && job.capture.url !== job.sourceUrl) {
      sourceInfoEl.textContent = 'Source: ' + (job.capture.title || job.capture.url);
    }
    linkMap = kcBuildLinkMap(job.capture.links);
    showCaptureStats(job.capture.stats);
  }
  if (job.error) return fail(job.error);

  const settings = await chrome.storage.local.get(['apiKey', 'model', 'effort']);
  const apiKey = (settings.apiKey || '').trim();
  const model = (settings.model || '').trim() || KC_DEFAULT_MODEL;
  const effort = (settings.effort || '').trim() || KC_DEFAULT_EFFORT;
  if (!apiKey) {
    statusEl.textContent = 'Kerbcut needs a Fireworks API key before it can rebuild pages.';
    setupEl.hidden = false;
    return;
  }

  try {
    await rebuild(job, apiKey, model, effort);
  } catch (err) {
    fail('Could not rebuild the page. ' + (err && err.message ? err.message : String(err)));
  }
}

function showCaptureStats(stats) {
  if (!stats) return;
  const before = stats.charsBefore.toLocaleString() + ' chars (~' + stats.tokensBefore.toLocaleString() + ' tokens)';
  const after = stats.charsAfter.toLocaleString() + ' chars (~' + stats.tokensAfter.toLocaleString() + ' tokens)';
  captureInfoEl.textContent = 'Capture: ' + after + ' sent, down from ' + before;
  console.log('[Kerbcut] capture size before: ' + before + '; after: ' + after +
    '; menu links dropped from payload: ' + (stats.menuLinks || 0));
}

function fail(message) {
  statusEl.textContent = message;
  statusEl.classList.add('kc-error');
}

async function rebuild(job, apiKey, model, effort) {
  statusEl.textContent = 'Rebuilding page, please wait';

  const startedAt = performance.now();
  let firstReasoningMs = null;
  let firstTokenMs = null; // first content token
  let servedModel = '';
  let text = '';
  let received = 0;
  let lastProgressUpdate = 0;
  let lastRenderAt = 0;
  let committedBlocks = 0;

  function showModelInfo(totalMs) {
    let info = 'Model: ' + (servedModel || '(pending)');
    if (firstReasoningMs !== null) info += ' · First reasoning token ' + formatSeconds(firstReasoningMs);
    if (firstTokenMs !== null) {
      info += ' · First ' + (firstReasoningMs !== null ? 'content ' : '') + 'token ' + formatSeconds(firstTokenMs);
    }
    if (totalMs !== null && totalMs !== undefined) info += ' · Total ' + formatSeconds(totalMs);
    modelInfoEl.textContent = info;
  }

  // Render the completed top-level blocks of whatever HTML has streamed so
  // far. The last top-level block may still be growing, so it is held back
  // until the stream finishes.
  function renderProgressively(finished) {
    const html = kcExtractHtml(text);
    if (!html) return;
    const frag = kcSanitizeHtml(html, linkMap);
    const blocks = Array.prototype.slice.call(frag.childNodes);
    const readyCount = finished ? blocks.length : Math.max(0, blocks.length - 1);
    for (let i = committedBlocks; i < readyCount; i++) {
      rebuiltEl.appendChild(blocks[i]);
      committedBlocks++;
    }
  }

  const response = await fetch(KC_API_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + apiKey
    },
    body: JSON.stringify(kcBuildRequestBody(job.capture, model, effort))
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

  const parser = kcCreateSseParser({
    onModel: function (m) {
      if (servedModel) return;
      servedModel = m;
      showModelInfo(null);
    },
    onReasoning: function () {
      if (firstReasoningMs === null) {
        firstReasoningMs = performance.now() - startedAt;
        showModelInfo(null);
      }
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
      if (now - lastRenderAt > 120) {
        lastRenderAt = now;
        try {
          renderProgressively(false);
        } catch (e) { /* ignore a bad partial parse; the final render will handle it */ }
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

  try {
    renderProgressively(true);
  } catch (e) { /* fall through to the full render below */ }
  if (!rebuiltEl.hasChildNodes()) {
    const frag = kcSanitizeHtml(kcExtractHtml(text), linkMap);
    rebuiltEl.replaceChildren(frag);
  }
  kcDedupeLinks(rebuiltEl);

  const report = buildLinkReports(
    job.capture.links || [],
    (job.capture && job.capture.promos) || []
  );
  buildJumpList();
  let status = 'Rebuilt page ready.';
  if (report.contentMissing.length) {
    status += ' ' + report.contentMissing.length +
      (report.contentMissing.length === 1 ? ' link from' : ' links from') + ' the original page ' +
      (report.contentMissing.length === 1 ? 'is' : 'are') +
      ' missing; the list is at the bottom of the page.';
  }
  statusEl.textContent = status;
  // Move focus to the rebuilt content so screen reader users start reading there.
  rebuiltEl.focus({ preventScroll: false });
}

function formatSeconds(ms) {
  return (ms / 1000).toFixed(2) + ' s';
}

function makeLink(l) {
  const anchor = document.createElement('a');
  anchor.setAttribute('href', l.href);
  anchor.setAttribute('target', '_blank');
  anchor.setAttribute('rel', 'noopener noreferrer');
  if (l.id) anchor.setAttribute('data-kc-id', l.id);
  anchor.textContent = (l.text && l.text.trim()) ? l.text.trim() : l.href;
  return anchor;
}

function makeLinkList(list) {
  const ul = document.createElement('ul');
  list.forEach(function (l) {
    const li = document.createElement('li');
    li.appendChild(makeLink(l));
    ul.appendChild(li);
  });
  return ul;
}

function makeCollapsedGroup(title, note, list, extraItems) {
  const details = document.createElement('details');
  const summary = document.createElement('summary');
  const heading = document.createElement('h2');
  heading.textContent = title;
  summary.appendChild(heading);
  details.appendChild(summary);
  if (note) {
    const p = document.createElement('p');
    p.textContent = note;
    details.appendChild(p);
  }
  details.appendChild(makeLinkList(list));
  (extraItems || []).forEach(function (text) {
    const li = document.createElement('li');
    li.textContent = text;
    details.querySelector('ul').appendChild(li);
  });
  return details;
}

/*
 * "Jump to" list: after the main heading, a nav of links to each section
 * (h2) of the rebuilt page, so the user can skip straight to ingredients,
 * steps, or the story.
 */
function buildJumpList() {
  const headings = Array.prototype.slice.call(rebuiltEl.querySelectorAll('h2'));
  if (headings.length < 2) return;

  const list = document.createElement('ul');
  headings.forEach(function (h, i) {
    if (!h.id) h.id = 'kc-section-' + (i + 1);
    h.setAttribute('tabindex', '-1');
    const li = document.createElement('li');
    const a = document.createElement('a');
    a.setAttribute('href', '#' + h.id);
    a.textContent = (h.textContent || '').replace(/\s+/g, ' ').trim();
    li.appendChild(a);
    list.appendChild(li);
  });

  const nav = document.createElement('nav');
  nav.className = 'kc-jump';
  nav.setAttribute('aria-label', 'Jump to sections');
  const heading = document.createElement('h2');
  heading.textContent = 'Jump to';
  nav.appendChild(heading);
  nav.appendChild(list);

  const h1 = rebuiltEl.querySelector('h1');
  if (h1 && h1.parentNode === rebuiltEl) {
    rebuiltEl.insertBefore(nav, h1.nextSibling);
  } else {
    rebuiltEl.insertBefore(nav, rebuiltEl.firstChild);
  }
}

/*
 * Compare the links captured from the original page with the rebuilt page.
 *  - Accessibility links that the model dropped are added back to the top of
 *    the rebuilt main content (they must always stay in the main page).
 *  - Menu/footer links and promo/marketing lines (dropped from the payload)
 *    are grouped under one collapsed "Site menu" heading.
 *  - Main-content links that did not survive are listed under one collapsed
 *    "Links missing from the rebuilt page" heading.
 */
function buildLinkReports(captureLinks, promos) {
  missingEl.replaceChildren();

  const present = new Set();
  rebuiltEl.querySelectorAll('[data-kc-id]').forEach(function (el) {
    present.add(el.getAttribute('data-kc-id'));
  });

  const menuLinks = [];
  const a11yMissing = [];
  const contentMissing = [];
  captureLinks.forEach(function (l) {
    if (!l || !l.id) return;
    const kind = l.kind || 'content';
    if (kind === 'menu') {
      menuLinks.push(l);
      return;
    }
    if (present.has(l.id)) return;
    if (kind === 'a11y') a11yMissing.push(l);
    else contentMissing.push(l);
  });
  const promoTexts = (promos || []).map(function (p) { return (p && p.text) || ''; }).filter(Boolean);

  if (a11yMissing.length) {
    const nav = document.createElement('nav');
    nav.className = 'kc-a11y';
    nav.setAttribute('aria-label', 'Accessibility links');
    nav.appendChild(makeLinkList(a11yMissing));
    rebuiltEl.insertBefore(nav, rebuiltEl.firstChild);
  }

  if (menuLinks.length || promoTexts.length) {
    missingEl.appendChild(makeCollapsedGroup(
      'Site menu (' + (menuLinks.length + promoTexts.length) + ')',
      'Links and promotional lines from the original page\'s menus, footer and marketing blocks, removed from the main rebuilt page.',
      menuLinks,
      promoTexts
    ));
  }
  if (contentMissing.length) {
    missingEl.appendChild(makeCollapsedGroup(
      'Links missing from the rebuilt page (' + contentMissing.length + ')',
      'These links were in the original page\'s main content but are not in the rebuilt version. Activating one opens the original link.',
      contentMissing
    ));
  }

  missingEl.hidden = !menuLinks.length && !promoTexts.length && !contentMissing.length;
  return { menuLinks: menuLinks, contentMissing: contentMissing, a11yRestored: a11yMissing.length };
}

function handleRebuiltClick(event) {
  let target = event.target;
  while (target && target.nodeType !== 1) target = target.parentNode;
  if (!target) return;
  const anchor = target.closest ? target.closest('a') : null;
  if (!anchor) return;
  if (!rebuiltEl.contains(anchor) && !missingEl.contains(anchor)) return;

  // In-page "Jump to" links: move focus (and scroll) to the target section.
  const rawHref = anchor.getAttribute('href') || '';
  if (rawHref.charAt(0) === '#') {
    event.preventDefault();
    const jumpTarget = rawHref.length > 1 ? document.getElementById(rawHref.slice(1)) : null;
    if (jumpTarget) {
      jumpTarget.setAttribute('tabindex', '-1');
      try { jumpTarget.scrollIntoView({ block: 'start' }); } catch (e) { /* not all engines */ }
      jumpTarget.focus({ preventScroll: true });
    }
    return;
  }

  event.preventDefault();
  const id = anchor.getAttribute('data-kc-id');
  const mappedHref = id ? linkMap.get(id) : null;
  const href = (kcIsSafeUrl(mappedHref) ? mappedHref : null) ||
    (kcIsSafeUrl(anchor.getAttribute('href')) ? anchor.getAttribute('href') : null);
  if (href) chrome.tabs.create({ url: href });
}
