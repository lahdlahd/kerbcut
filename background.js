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
