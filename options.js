/*
 * Kerbcut — options page. Stores the Fireworks API key, optional model
 * override, reasoning effort, hedged-request delay and the "Open links
 * already rebuilt" switch in chrome.storage.local. Also requests/removes the
 * optional all-URLs host permission used by follow-links, and has a debug
 * button that rebuilds the most recently captured page 3 times and logs
 * model / first token / total time / requests for each run.
 */
'use strict';

const form = document.getElementById('options-form');
const apiKeyInput = document.getElementById('api-key');
const modelInput = document.getElementById('model');
const effortInput = document.getElementById('effort');
const hedgeInput = document.getElementById('hedge');
const followInput = document.getElementById('follow-links');
const statusEl = document.getElementById('status');
const clearButton = document.getElementById('clear-key');
const permStatus = document.getElementById('perm-status');
const grantButton = document.getElementById('grant-perms');
const revokeButton = document.getElementById('revoke-perms');
const runThreeButton = document.getElementById('run-three');
const runLog = document.getElementById('run-log');

const ALL_URLS = { origins: ['<all_urls>'] };

let statusTimer = null;
let running = false;

function announce(message) {
  statusEl.textContent = message;
  if (statusTimer) clearTimeout(statusTimer);
  statusTimer = setTimeout(function () {
    statusEl.textContent = '';
  }, 6000);
}

function readHedgeMs(raw) {
  const n = Number(raw);
  if (!isFinite(n) || raw === '' || raw === null || raw === undefined) return KC_DEFAULT_HEDGE_MS;
  return Math.max(0, Math.min(60000, Math.round(n)));
}

chrome.storage.local.get(['apiKey', 'model', 'effort', 'hedgeMs', 'followLinks']).then(function (settings) {
  apiKeyInput.value = settings.apiKey || '';
  modelInput.value = settings.model || '';
  effortInput.value = settings.effort || KC_DEFAULT_EFFORT;
  hedgeInput.value = (typeof settings.hedgeMs === 'number' && isFinite(settings.hedgeMs))
    ? settings.hedgeMs : KC_DEFAULT_HEDGE_MS;
  followInput.checked = settings.followLinks !== false;
});

form.addEventListener('submit', function (event) {
  event.preventDefault();
  const apiKey = apiKeyInput.value.trim();
  const model = modelInput.value.trim();
  const effort = effortInput.value;
  const hedgeMs = readHedgeMs(hedgeInput.value);
  const followLinks = !!followInput.checked;
  if (!apiKey) {
    announce('No API key entered. Paste your Fireworks API key, then choose Save.');
    apiKeyInput.focus();
    return;
  }
  hedgeInput.value = hedgeMs;
  chrome.storage.local.set({
    apiKey: apiKey,
    model: model,
    effort: effort,
    hedgeMs: hedgeMs,
    followLinks: followLinks
  }).then(function () {
    announce('Options saved.');
  }).catch(function (err) {
    announce('Could not save options: ' + (err && err.message ? err.message : String(err)));
  });
});

clearButton.addEventListener('click', function () {
  chrome.storage.local.remove(['apiKey']).then(function () {
    apiKeyInput.value = '';
    announce('Saved API key removed.');
    apiKeyInput.focus();
  });
});

[apiKeyInput, modelInput, effortInput, hedgeInput].forEach(function (input) {
  input.addEventListener('input', function () {
    if (statusTimer) clearTimeout(statusTimer);
    statusEl.textContent = '';
  });
});

// --------------------------------------------------------------------------
// Optional host permission for follow-links.

async function refreshPermStatus() {
  try {
    const granted = !!(await chrome.permissions.contains(ALL_URLS));
    permStatus.textContent = granted
      ? 'Granted: Kerbcut can read pages opened from rebuilt links.'
      : 'Not granted: rebuilt links open normally in a new tab.';
    grantButton.disabled = granted;
    revokeButton.disabled = !granted;
    return granted;
  } catch (err) {
    permStatus.textContent = 'Could not check the permission: ' + (err && err.message ? err.message : String(err));
    grantButton.disabled = false;
    revokeButton.disabled = true;
    return false;
  }
}

grantButton.addEventListener('click', function () {
  if (!chrome.permissions || typeof chrome.permissions.request !== 'function') {
    permStatus.textContent = 'This browser does not support optional permissions.';
    return;
  }
  Promise.resolve(chrome.permissions.request(ALL_URLS)).then(function (granted) {
    return refreshPermStatus().then(function () {
      if (!granted) permStatus.textContent = 'Permission was not granted: rebuilt links open normally in a new tab.';
    });
  }).catch(function (err) {
    permStatus.textContent = 'Could not request the permission: ' + (err && err.message ? err.message : String(err));
  });
});

revokeButton.addEventListener('click', function () {
  if (!chrome.permissions || typeof chrome.permissions.remove !== 'function') return;
  Promise.resolve(chrome.permissions.remove(ALL_URLS)).then(function (removed) {
    return refreshPermStatus().then(function () {
      if (removed) permStatus.textContent = 'Permission removed: rebuilt links open normally in a new tab.';
    });
  }).catch(function (err) {
    permStatus.textContent = 'Could not remove the permission: ' + (err && err.message ? err.message : String(err));
  });
});

refreshPermStatus();

// --------------------------------------------------------------------------
// Debug: rebuild the last captured page 3 times and log timings.

function logLine(text) {
  const p = document.createElement('p');
  p.textContent = text;
  runLog.appendChild(p);
  console.log('[Kerbcut debug] ' + text);
}

runThreeButton.addEventListener('click', function () {
  if (running) return;
  running = true;
  runThreeButton.disabled = true;
  runThree().catch(function (err) {
    logLine('Unexpected error: ' + (err && err.message ? err.message : String(err)));
  }).finally(function () {
    running = false;
    runThreeButton.disabled = false;
  });
});

async function runThree() {
  runLog.replaceChildren();
  const settings = await chrome.storage.local.get(['apiKey', 'model', 'effort', 'hedgeMs']);
  const apiKey = (settings.apiKey || '').trim();
  if (!apiKey) {
    logLine('No API key saved. Paste your Fireworks API key above and choose Save first.');
    return;
  }
  const model = (settings.model || '').trim() || KC_DEFAULT_MODEL;
  const effort = (settings.effort || '').trim() || KC_DEFAULT_EFFORT;
  const hedgeMs = (typeof settings.hedgeMs === 'number' && isFinite(settings.hedgeMs))
    ? settings.hedgeMs : KC_DEFAULT_HEDGE_MS;

  const all = await chrome.storage.session.get(null);
  const jobs = Object.keys(all)
    .filter(function (k) { return k.indexOf('job:') === 0 && all[k] && all[k].capture; })
    .map(function (k) { return all[k]; })
    .sort(function (a, b) { return (b.createdAt || 0) - (a.createdAt || 0); });
  const job = jobs[0];
  if (!job) {
    logLine('No captured page yet. Press Alt+Shift+K on the page you want to test (for example BBC News), then come back and click Run 3 times.');
    return;
  }

  const chars = (job.capture.stats && job.capture.stats.charsAfter) || job.capture.html.length;
  logLine('Rebuilding "' + (job.capture.title || job.sourceUrl || job.capture.url) +
    '" 3 times — capture ' + chars.toLocaleString() + ' chars, model ' + model + ', effort ' + effort +
    ', hedge ' + (hedgeMs > 0 ? hedgeMs + ' ms' : 'off') + '.');

  const totals = [];
  for (let i = 1; i <= 3; i++) {
    logLine('Run ' + i + ' of 3…');
    const line = await runOnce(job.capture, apiKey, model, effort, hedgeMs);
    logLine('Run ' + i + ' of 3: ' + line);
    const total = line.match(/total=(\d+\.\d+)s/);
    if (total) totals.push(parseFloat(total[1]));
  }
  if (totals.length) {
    totals.sort(function (a, b) { return a - b; });
    logLine('Totals: min ' + totals[0].toFixed(2) + 's, median ' +
      totals[Math.floor(totals.length / 2)].toFixed(2) + 's, max ' + totals[totals.length - 1].toFixed(2) + 's.');
  }
}

async function runOnce(capture, apiKey, model, effort, hedgeMs) {
  let result;
  try {
    result = await kcRunHedged({
      apiKey: apiKey,
      body: kcBuildRequestBody(capture, model, effort),
      hedgeMs: hedgeMs
    });
  } catch (err) {
    return 'error: ' + (err && err.message ? err.message : String(err));
  }
  const hadReasoning = result.firstReasoningMs !== null;
  const totalMs = result.totalMs;
  const parts = ['model=' + (result.model || '(not reported)')];
  if (hadReasoning) parts.push('first reasoning token=' + formatSecs(result.firstReasoningMs));
  parts.push('first ' + (hadReasoning ? 'content ' : '') + 'token=' +
    formatSecs(result.firstContentMs === null ? totalMs : result.firstContentMs));
  parts.push('total=' + formatSecs(totalMs));
  parts.push(result.contentLength.toLocaleString() + ' chars');
  parts.push('requests=' + result.requests + (result.hedgeNote ? ' (' + result.hedgeNote + ')' : ''));
  return parts.join(' · ');
}

function formatSecs(ms) {
  return (ms / 1000).toFixed(2) + 's';
}
