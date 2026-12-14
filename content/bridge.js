/**
 * ============================================================================
 *  Telegram Media Saver — Bridge (ISOLATED world content script)
 * ============================================================================
 *  Relays between the MAIN-world engine (window.postMessage) and the
 *  extension world (chrome.runtime / chrome.storage).
 *
 *  Engine -> bridge : { __tms: '__tgMediaSaver', type: 'ready' | 'media-changed'
 *                            | 'downloads-changed' | 'cmd-result', ... }
 *  bridge -> engine : { __tmsCmd: '__tgMediaSaverCmd', type: '...', reqId? }
 *  popup  -> bridge : chrome.runtime message { type: 'tms:cmd', cmd: {...} }
 * ============================================================================
 */
(() => {
  'use strict';

  const MSG_OUT = '__tgMediaSaver';
  const MSG_IN = '__tgMediaSaverCmd';

  const DEFAULT_SETTINGS = {
    enabled: true,
    floatingButtons: true,
    unhideNativeButtons: true,
    contextMenuFix: true,
    concurrency: 3,
    saveDialogMode: 'auto',
    saveDialogMinMB: 300
  };

  const pending = new Map(); // reqId -> sendResponse

  function postToEngine(msg) {
    try { window.postMessage(Object.assign({ __tmsCmd: MSG_IN }, msg), location.origin); } catch (_) {}
  }

  function sendSettingsToEngine() {
    try {
      chrome.storage.sync.get(DEFAULT_SETTINGS, (st) => {
        if (chrome.runtime.lastError) return;
        postToEngine({ type: 'set-settings', settings: st });
      });
    } catch (_) {}
  }

  /* ------------------------- engine -> world ------------------------- */
  window.addEventListener('message', (ev) => {
    if (ev.source !== window) return;
    const d = ev.data;
    if (!d || d.__tms !== MSG_OUT) return;

    switch (d.type) {
      case 'ready':
        sendSettingsToEngine();
        break;
      case 'media-changed':
        safeSend({ type: 'tms:media', media: d.media });
        break;
      case 'downloads-changed':
        safeSend({ type: 'tms:downloads', downloads: d.downloads });
        break;
      case 'cmd-result': {
        const res = pending.get(d.reqId);
        if (res) {
          pending.delete(d.reqId);
          try { res(d.result); } catch (_) {}
        }
        break;
      }
    }
  });

  function safeSend(msg) {
    try {
      chrome.runtime.sendMessage(msg).catch?.(() => {});
    } catch (_) { /* popup closed / SW asleep — fine */ }
  }

  /* ------------------------- world -> engine ------------------------- */
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || msg.type !== 'tms:cmd' || !msg.cmd) return;
    const reqId = 'r' + Math.random().toString(36).slice(2) + Date.now().toString(36);
    pending.set(reqId, sendResponse);
    postToEngine(Object.assign({}, msg.cmd, { reqId }));
    setTimeout(() => {
      if (pending.has(reqId)) {
        pending.delete(reqId);
        try { sendResponse({ error: 'Engine did not respond (is this a Telegram Web tab?)' }); } catch (_) {}
      }
    }, 15000);
    return true; // async sendResponse
  });

  /* ------------------------- settings sync -------------------------- */
  try {
    chrome.storage.onChanged.addListener((_changes, area) => {
      if (area === 'sync') sendSettingsToEngine();
    });
  } catch (_) {}
})();
