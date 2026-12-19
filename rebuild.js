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
 *
 * Slice 6 additions:
 *  - Hedged requests: kcRunHedged fires a second identical request when no
 *    content token has arrived after the configured delay; whichever answers
 *    first wins and the other is aborted. The header says which one won.
 *  - Cache: the last 10 rebuilds (by URL) are kept in chrome.storage.session;
 *    repeating a rebuild of the same URL within 10 minutes renders instantly
 *    from cache.
 *  - Follow links: when "Open links already rebuilt" is on and the optional
 *    all-URLs permission is granted, activating a link asks the background
 *    worker to open the original in a background tab, capture it, close it,
 *    and open a rebuilt Kerbcut tab for it.
 */
'use strict';

const KC_CACHE_PREFIX = 'kc-cache:';
const KC_CACHE_TTL_MS = 10 * 60 * 1000;
const KC_CACHE_MAX = 10;

let statusEl, progressEl, rebuiltEl, modelInfoEl, sourceInfoEl, setupEl, missingEl, captureInfoEl;
let linkMap = new Map();
let committedBlocks = 0;
let followLinksEnabled = true;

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

  const settings = await chrome.storage.local.get(['apiKey', 'model', 'effort', 'hedgeMs', 'followLinks']);
  const apiKey = (settings.apiKey || '').trim();
  const model = (settings.model || '').trim() || KC_DEFAULT_MODEL;
  const effort = (settings.effort || '').trim() || KC_DEFAULT_EFFORT;
  const hedgeMs = (typeof settings.hedgeMs === 'number' && isFinite(settings.hedgeMs))
    ? settings.hedgeMs : KC_DEFAULT_HEDGE_MS;
  followLinksEnabled = settings.followLinks !== false;

  // A repeat rebuild of the same URL within 10 minutes renders from cache
  // without calling the API (and without needing an API key).
  const cacheUrl = (job.capture && job.capture.url) || job.sourceUrl || '';
  if (cacheUrl) {
    const cached = await cacheGet(cacheUrl);
    if (cached) {
      renderFromCache(job, cached);
      return;
    }
  }

  if (!apiKey) {
    statusEl.textContent = 'Kerbcut needs a Fireworks API key before it can rebuild pages.';
    setupEl.hidden = false;
    return;
  }

  try {
    await rebuild(job, apiKey, model, effort, hedgeMs);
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

// ---------------------------------------------------------------------------
// Cache: last KC_CACHE_MAX rebuilds by URL, kept in chrome.storage.session.

function cacheKey(url) {
  return KC_CACHE_PREFIX + url;
}

async function cacheGet(url) {
  const key = cacheKey(url);
  try {
    const stored = await chrome.storage.session.get(key);
    const entry = stored && stored[key];
    if (!entry || typeof entry.html !== 'string') return null;
    if (!entry.at || Date.now() - entry.at > KC_CACHE_TTL_MS) {
      try { chrome.storage.session.remove(key); } catch (e) { /* ignore */ }
      return null;
    }
    return entry;
  } catch (e) {
    return null; // cache is best-effort
  }
}

async function cachePut(url, entry) {
  if (!url) return;
  try {
    await chrome.storage.session.set({ [cacheKey(url)]: entry });
    const all = await chrome.storage.session.get(null);
    const entries = Object.keys(all || {})
      .filter(function (k) { return k.indexOf(KC_CACHE_PREFIX) === 0; })
      .map(function (k) { return { key: k, at: (all[k] && all[k].at) || 0 }; })
      .sort(function (a, b) { return a.at - b.at; });
    const toRemove = entries.slice(0, Math.max(0, entries.length - KC_CACHE_MAX)).map(function (e) { return e.key; });
    if (toRemove.length) await chrome.storage.session.remove(toRemove);
  } catch (e) {
    console.warn('[Kerbcut] could not cache this rebuild:', e);
  }
}

function renderFromCache(job, entry) {
  progressEl.textContent = '';
  const hadReasoning = entry.firstReasoningMs !== null && entry.firstReasoningMs !== undefined;
  let info = 'Model: ' + (entry.model || '(model not reported by the API)') + ' · from cache';
  if (hadReasoning) info += ' · First reasoning token ' + formatSeconds(entry.firstReasoningMs);
  if (entry.firstContentMs !== null && entry.firstContentMs !== undefined) {
    info += ' · First ' + (hadReasoning ? 'content ' : '') + 'token ' + formatSeconds(entry.firstContentMs);
  }
  if (entry.totalMs !== null && entry.totalMs !== undefined) info += ' · Total ' + formatSeconds(entry.totalMs);
  if (entry.hedgeNote) info += ' · ' + entry.hedgeNote;
  modelInfoEl.textContent = info;
  console.log('[Kerbcut] rendered from cache (' + Math.round((Date.now() - entry.at) / 1000) + ' s old)');
  finishRebuild(job, entry.html, ' (from cache)');
}

// ---------------------------------------------------------------------------
// Live rebuild.

async function rebuild(job, apiKey, model, effort, hedgeMs) {
  statusEl.textContent = 'Rebuilding page, please wait';

  const startedAt = performance.now();
  let firstReasoningMs = null;
  let firstTokenMs = null; // first content token
  let servedModel = '';
  let hedgeNote = '';
  let text = '';
  let received = 0;
  let lastProgressUpdate = 0;
  let lastRenderAt = 0;
  committedBlocks = 0;

  function showModelInfo(totalMs) {
    let info = 'Model: ' + (servedModel || '(pending)');
    if (firstReasoningMs !== null) info += ' · First reasoning token ' + formatSeconds(firstReasoningMs);
    if (firstTokenMs !== null) {
      info += ' · First ' + (firstReasoningMs !== null ? 'content ' : '') + 'token ' + formatSeconds(firstTokenMs);
    }
    if (totalMs !== null && totalMs !== undefined) info += ' · Total ' + formatSeconds(totalMs);
    if (hedgeNote) info += ' · ' + hedgeNote;
    modelInfoEl.textContent = info;
  }

  const result = await kcRunHedged({
    apiKey: apiKey,
    body: kcBuildRequestBody(job.capture, model, effort),
    hedgeMs: hedgeMs,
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
    onHedge: function (note) {
      hedgeNote = note;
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
      if (now - lastRenderAt > 120) {
        lastRenderAt = now;
        try {
          renderProgressively(text, false);
        } catch (e) { /* ignore a bad partial parse; the final render will handle it */ }
      }
    }
  });

  progressEl.textContent = '';
  // Final timings come from the winning request inside kcRunHedged.
  servedModel = result.model || '';
  firstReasoningMs = result.firstReasoningMs;
  firstTokenMs = result.firstContentMs;
  hedgeNote = result.hedgeNote || '';
  if (!servedModel) servedModel = '(model not reported by the API)';
  showModelInfo(result.totalMs);
  if (!text.trim()) {
    throw new Error('The model returned an empty response. Try again.');
  }

  finishRebuild(job, text, '');
  cachePut((job.capture && job.capture.url) || job.sourceUrl || '', {
    at: Date.now(),
    model: result.model || '',
    firstReasoningMs: result.firstReasoningMs,
    firstContentMs: result.firstContentMs,
    totalMs: result.totalMs,
    hedgeNote: result.hedgeNote || '',
    html: text
  });
}

// Render the completed top-level blocks of whatever HTML has streamed so far.
// The last top-level block may still be growing, so it is held back until the
// stream finishes.
function renderProgressively(text, finished) {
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

// Final render + link reports + Jump-to list + status + focus. Shared by the
// live and cached paths.
function finishRebuild(job, text, readySuffix) {
  try {
    renderProgressively(text, true);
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
  let status = 'Rebuilt page ready' + (readySuffix || '') + '.';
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

function permissionsAvailable() {
  return !!(typeof chrome !== 'undefined' && chrome.permissions &&
    typeof chrome.permissions.contains === 'function');
}

async function hasAllUrlsPermission() {
  try {
    return !!(await chrome.permissions.contains({ origins: ['<all_urls>'] }));
  } catch (e) {
    return false;
  }
}

async function handleRebuiltClick(event) {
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
  if (!href) return;

  // Follow links rebuilt: only when the option is on and the optional
  // all-URLs permission has been granted. Otherwise links open as before.
  // The permissions check is short-circuited when the API is unavailable so
  // the plain open path stays synchronous.
  if (followLinksEnabled && permissionsAvailable() && await hasAllUrlsPermission()) {
    const linkText = (anchor.textContent || '').replace(/\s+/g, ' ').trim() || href;
    statusEl.classList.remove('kc-error');
    statusEl.textContent = 'Opening and rebuilding ' + linkText + ', please wait';
    try {
      chrome.runtime.sendMessage({ type: 'follow-link', url: href, linkText: linkText }, function (response) {
        const lastErr = (chrome.runtime.lastError && chrome.runtime.lastError.message) || (response && response.error);
        if (lastErr) {
          fail('Could not open and rebuild ' + linkText + '. ' + lastErr);
        }
      });
    } catch (err) {
      fail('Could not open and rebuild ' + linkText + '. ' + (err && err.message ? err.message : String(err)));
    }
    return;
  }

  chrome.tabs.create({ url: href });
}
