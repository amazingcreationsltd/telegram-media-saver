/**
 * ============================================================================
 *  Telegram Media Saver — Background service worker
 * ============================================================================
 *  Lightweight: sets the per-tab badge with the number of detected media
 *  items and initializes default settings on install.
 * ============================================================================
 */

const DEFAULT_SETTINGS = {
  enabled: true,
  floatingButtons: true,
  unhideNativeButtons: true,
  contextMenuFix: true,
  concurrency: 3,
  saveDialogMode: 'auto',
  saveDialogMinMB: 300
};

chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.sync.get(DEFAULT_SETTINGS, (cur) => {
    chrome.storage.sync.set(Object.assign({}, DEFAULT_SETTINGS, cur));
  });
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg) return;
  if (msg.type === 'tms:media' && sender.tab && sender.tab.id != null) {
    const n = Array.isArray(msg.media) ? msg.media.length : 0;
    try {
      chrome.action.setBadgeText({ tabId: sender.tab.id, text: n ? String(Math.min(n, 99)) : '' });
      chrome.action.setBadgeBackgroundColor({ tabId: sender.tab.id, color: '#229ED9' });
      chrome.action.setTitle({
        tabId: sender.tab.id,
        title: n ? `Telegram Media Saver — ${n} media detected` : 'Telegram Media Saver'
      });
    } catch (_) {}
    sendResponse && sendResponse({ ok: true });
  }
  // no async work — do not return true
});
