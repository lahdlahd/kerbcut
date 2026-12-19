/*
 * Kerbcut — options page. Stores the Fireworks API key, optional model
 * override and reasoning effort in chrome.storage.local. Also has a debug
 * button that rebuilds the most recently captured page 3 times and logs
 * model / first token / total time for each run.
 */
'use strict';

const form = document.getElementById('options-form');
const apiKeyInput = document.getElementById('api-key');
const modelInput = document.getElementById('model');
const effortInput = document.getElementById('effort');
const statusEl = document.getElementById('status');
const clearButton = document.getElementById('clear-key');
const runThreeButton = document.getElementById('run-three');
const runLog = document.getElementById('run-log');

let statusTimer = null;
let running = false;

function announce(message) {
  statusEl.textContent = message;
  if (statusTimer) clearTimeout(statusTimer);
  statusTimer = setTimeout(function () {
    statusEl.textContent = '';
  }, 6000);
}

chrome.storage.local.get(['apiKey', 'model', 'effort']).then(function (settings) {
  apiKeyInput.value = settings.apiKey || '';
  modelInput.value = settings.model || '';
  effortInput.value = settings.effort || KC_DEFAULT_EFFORT;
});

form.addEventListener('submit', function (event) {
  event.preventDefault();
  const apiKey = apiKeyInput.value.trim();
  const model = modelInput.value.trim();
  const effort = effortInput.value;
  if (!apiKey) {
    announce('No API key entered. Paste your Fireworks API key, then choose Save.');
    apiKeyInput.focus();
    return;
  }
  chrome.storage.local.set({ apiKey: apiKey, model: model, effort: effort }).then(function () {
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

[apiKeyInput, modelInput, effortInput].forEach(function (input) {
  input.addEventListener('input', function () {
    if (statusTimer) clearTimeout(statusTimer);
    statusEl.textContent = '';
  });
});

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
  const settings = await chrome.storage.local.get(['apiKey', 'model', 'effort']);
  const apiKey = (settings.apiKey || '').trim();
  if (!apiKey) {
    logLine('No API key saved. Paste your Fireworks API key above and choose Save first.');
    return;
  }
  const model = (settings.model || '').trim() || KC_DEFAULT_MODEL;
  const effort = (settings.effort || '').trim() || KC_DEFAULT_EFFORT;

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
    '" 3 times — capture ' + chars.toLocaleString() + ' chars, model ' + model + ', effort ' + effort + '.');

  const totals = [];
  for (let i = 1; i <= 3; i++) {
    logLine('Run ' + i + ' of 3…');
    const line = await runOnce(job.capture, apiKey, model, effort);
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

async function runOnce(capture, apiKey, model, effort) {
  const startedAt = performance.now();
  let firstReasoningMs = null;
  let firstContentMs = null;
  let servedModel = '';
  let content = '';
  let streamErr = null;

  const parser = kcCreateSseParser({
    onModel: function (m) { if (!servedModel) servedModel = m; },
    onReasoning: function () {
      if (firstReasoningMs === null) firstReasoningMs = performance.now() - startedAt;
    },
    onContent: function (chunk) {
      if (firstContentMs === null) firstContentMs = performance.now() - startedAt;
      content += chunk;
    },
    onError: function (err) { streamErr = err; }
  });

  let response;
  try {
    response = await fetch(KC_API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + apiKey
      },
      body: JSON.stringify(kcBuildRequestBody(capture, model, effort))
    });
  } catch (err) {
    return 'error: ' + (err && err.message ? err.message : String(err));
  }
  if (!response.ok) {
    let detail = '';
    try { detail = (await response.text()).slice(0, 200); } catch (e) { /* ignore */ }
    return 'error: HTTP ' + response.status + (detail ? ' — ' + detail : '');
  }

  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    for (;;) {
      const chunk = await reader.read();
      if (chunk.value) parser.feed(decoder.decode(chunk.value, { stream: true }));
      if (chunk.done || streamErr) break;
    }
    parser.feed(decoder.decode());
    parser.end();
  } else {
    const json = await response.json();
    if (json.model) servedModel = json.model;
    const choice = json.choices && json.choices[0];
    content = (choice && choice.message && choice.message.content) || '';
    if (content) firstContentMs = performance.now() - startedAt;
  }
  if (streamErr) return 'error: ' + streamErr.message;

  const totalMs = performance.now() - startedAt;
  const parts = ['model=' + (servedModel || '(not reported)')];
  if (firstReasoningMs !== null) parts.push('first reasoning token=' + formatSecs(firstReasoningMs));
  parts.push('first ' + (firstReasoningMs !== null ? 'content ' : '') + 'token=' +
    formatSecs(firstContentMs === null ? totalMs : firstContentMs));
  parts.push('total=' + formatSecs(totalMs));
  parts.push(content.length.toLocaleString() + ' chars');
  return parts.join(' · ');
}

function formatSecs(ms) {
  return (ms / 1000).toFixed(2) + 's';
}
