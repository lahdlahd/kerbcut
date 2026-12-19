/*
 * Kerbcut — background service worker (Manifest V3).
 *
 * Alt+Shift+K (or the toolbar button) immediately stores a pending job and
 * opens the rebuild tab, whose live region announces "Rebuilding page, please
 * wait". The capture then runs in the active tab and is written back to the
 * same session job; the rebuild page picks it up via storage.session.onChanged.
 */
'use strict';

importScripts('capture.js');

const JOB_KEY_PREFIX = 'job:';
const KEEP_JOBS = 5;

async function handleRebuildCommand(tab) {
  let activeTab = tab;
  if (!activeTab || typeof activeTab.id !== 'number') {
    const [current] = await chrome.tabs.query({ active: true, currentWindow: true });
    activeTab = current;
  }
  if (!activeTab || typeof activeTab.id !== 'number') return;

  const jobId = crypto.randomUUID();
  const key = JOB_KEY_PREFIX + jobId;
  const baseJob = {
    id: jobId,
    createdAt: Date.now(),
    pending: true,
    sourceUrl: activeTab.url || '',
    sourceTitle: activeTab.title || ''
  };

  try {
    await pruneOldJobs(jobId);
    await chrome.storage.session.set({ [key]: baseJob });
  } catch (err) {
    console.error('Kerbcut: could not store the capture job:', err);
    return;
  }

  // Open the rebuild tab first so it announces the wait state right away.
  await chrome.tabs.create({
    url: chrome.runtime.getURL('rebuild.html') + '?job=' + encodeURIComponent(jobId)
  });

  const job = Object.assign({}, baseJob, { pending: false });
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId: activeTab.id },
      func: capturePage
    });
    const capture = results && results[0] && results[0].result;
    if (!capture || typeof capture.html !== 'string') {
      throw new Error('the page returned no content');
    }
    job.capture = capture;
  } catch (err) {
    job.error = 'Kerbcut cannot read this page. ' +
      (err && err.message ? err.message : String(err)) +
      ' (Built-in browser pages, the Chrome Web Store, PDFs and pages that block extensions cannot be captured.)';
  }

  try {
    await chrome.storage.session.set({ [key]: job });
  } catch (err) {
    console.error('Kerbcut: could not store the capture:', err);
  }
}

async function pruneOldJobs(keepId) {
  const all = await chrome.storage.session.get(null);
  const jobKeys = Object.keys(all)
    .filter(function (k) { return k.indexOf(JOB_KEY_PREFIX) === 0 && k !== JOB_KEY_PREFIX + keepId; })
    .sort(function (a, b) { return (all[a].createdAt || 0) - (all[b].createdAt || 0); });
  // Keep the few most recent old jobs so open rebuild tabs survive a re-trigger.
  const toRemove = jobKeys.slice(0, Math.max(0, jobKeys.length - (KEEP_JOBS - 1)));
  if (toRemove.length) await chrome.storage.session.remove(toRemove);
}

chrome.commands.onCommand.addListener(function (command, tab) {
  if (command !== 'rebuild-page') return;
  handleRebuildCommand(tab).catch(function (err) {
    console.error('Kerbcut:', err);
  });
});

// Toolbar fallback for users who cannot use the keyboard shortcut.
chrome.action.onClicked.addListener(function (tab) {
  handleRebuildCommand(tab).catch(function (err) {
    console.error('Kerbcut:', err);
  });
});

// ---------------------------------------------------------------------------
// Follow links rebuilt.
//
// When the rebuild page activates a link and "Open links already rebuilt" is
// on (with the optional all-URLs host permission granted), it sends a
// follow-link message. The link's original URL is opened in a background tab,
// captured once it finishes loading, the tab is closed, and the capture is
// stored as a finished job so a new rebuild tab can render it.

const FOLLOW_LOAD_TIMEOUT_MS = 30000;

function hasAllUrlsPermission() {
  if (!chrome.permissions || typeof chrome.permissions.contains !== 'function') {
    return Promise.resolve(false);
  }
  return chrome.permissions.contains({ origins: ['<all_urls>'] }).catch(function () { return false; });
}

function waitForTabLoad(tabId) {
  return new Promise(function (resolve, reject) {
    let settled = false;
    let timer = null;
    function finish(err) {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { chrome.tabs.onUpdated.removeListener(onUpdated); } catch (e) { /* ignore */ }
      try { chrome.tabs.onRemoved.removeListener(onRemoved); } catch (e) { /* ignore */ }
      if (err) reject(err); else resolve();
    }
    function onUpdated(updatedTabId, info) {
      if (updatedTabId === tabId && info && info.status === 'complete') finish();
    }
    function onRemoved(removedTabId) {
      if (removedTabId === tabId) finish(new Error('the tab was closed before the page finished loading'));
    }
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
    timer = setTimeout(function () {
      finish(new Error('the page did not finish loading within 30 seconds'));
    }, FOLLOW_LOAD_TIMEOUT_MS);
    // The tab may already be complete before the listeners were attached.
    chrome.tabs.get(tabId).then(function (t) {
      if (t && t.status === 'complete') finish();
    }).catch(function (err) {
      finish(new Error('the tab could not be opened: ' + (err && err.message ? err.message : String(err))));
    });
  });
}

async function handleFollowLink(message) {
  const url = (message && message.url) || '';
  if (!/^https?:\/\//i.test(url.trim())) {
    return { ok: false, error: 'Kerbcut can only follow http(s) links.' };
  }
  const linkText = ((message && message.linkText) || '').replace(/\s+/g, ' ').trim();
  if (!(await hasAllUrlsPermission())) {
    return {
      ok: false,
      error: 'Kerbcut does not have permission to read other pages. Open the Kerbcut options page and allow it.'
    };
  }

  const tab = await chrome.tabs.create({ url: url, active: false });
  try {
    await waitForTabLoad(tab.id);
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: capturePage
    });
    const capture = results && results[0] && results[0].result;
    if (!capture || typeof capture.html !== 'string') {
      throw new Error('the page returned no content (it may block extensions)');
    }
    const jobId = crypto.randomUUID();
    const job = {
      id: jobId,
      createdAt: Date.now(),
      pending: false,
      sourceUrl: url,
      sourceTitle: linkText || capture.title || url,
      capture: capture
    };
    try {
      await pruneOldJobs(jobId);
      await chrome.storage.session.set({ [JOB_KEY_PREFIX + jobId]: job });
    } catch (err) {
      console.error('Kerbcut: could not store the followed capture:', err);
      throw new Error('the capture could not be stored');
    }
    await chrome.tabs.create({
      url: chrome.runtime.getURL('rebuild.html') + '?job=' + encodeURIComponent(jobId)
    });
    return { ok: true, jobId: jobId };
  } finally {
    try { await chrome.tabs.remove(tab.id); } catch (err) { /* already closed */ }
  }
}

chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
  if (!message || message.type !== 'follow-link') return;
  handleFollowLink(message)
    .then(function (result) { sendResponse(result); })
    .catch(function (err) {
      sendResponse({ ok: false, error: err && err.message ? err.message : String(err) });
    });
  return true; // sendResponse will be called asynchronously
});
