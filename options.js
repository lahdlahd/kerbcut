/*
 * Kerbcut — options page. Stores the Fireworks API key (and optional model
 * override) in chrome.storage.local. Nothing is hard-coded or persisted to disk.
 */
'use strict';

const form = document.getElementById('options-form');
const apiKeyInput = document.getElementById('api-key');
const modelInput = document.getElementById('model');
const statusEl = document.getElementById('status');
const clearButton = document.getElementById('clear-key');

let statusTimer = null;

function announce(message) {
  statusEl.textContent = message;
  if (statusTimer) clearTimeout(statusTimer);
  statusTimer = setTimeout(function () {
    statusEl.textContent = '';
  }, 6000);
}

chrome.storage.local.get(['apiKey', 'model']).then(function (settings) {
  apiKeyInput.value = settings.apiKey || '';
  modelInput.value = settings.model || '';
});

form.addEventListener('submit', function (event) {
  event.preventDefault();
  const apiKey = apiKeyInput.value.trim();
  const model = modelInput.value.trim();
  if (!apiKey) {
    announce('No API key entered. Paste your Fireworks API key, then choose Save.');
    apiKeyInput.focus();
    return;
  }
  chrome.storage.local.set({ apiKey: apiKey, model: model }).then(function () {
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

[apiKeyInput, modelInput].forEach(function (input) {
  input.addEventListener('input', function () {
    if (statusTimer) clearTimeout(statusTimer);
    statusEl.textContent = '';
  });
});
