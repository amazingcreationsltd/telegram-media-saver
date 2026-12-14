/**
 * ============================================================================
 *  Telegram Media Saver — Popup
 * ============================================================================
 */
(() => {
  'use strict';

  const DEFAULT_SETTINGS = {
    enabled: true,
    floatingButtons: true,
    unhideNativeButtons: true,
    contextMenuFix: true,
    concurrency: 3,
    saveDialogMode: 'auto',
    saveDialogMinMB: 300
  };

  let media = [];
  let downloads = [];
  let isTelegram = false;
  let toastTimer = null;

  const $ = (id) => document.getElementById(id);
  const els = {
    statusLine: $('status-line'), master: $('master-enabled'),
    notTelegram: $('not-telegram'), mediaSection: $('media-section'),
    dlSection: $('downloads-section'), dlList: $('downloads-list'),
    mediaList: $('media-list'), mediaEmpty: $('media-empty'),
    mediaCount: $('media-count'), dlAll: $('download-all'), clear: $('clear-list'),
    version: $('version'),
    optFloating: $('opt-floating'), optUnhide: $('opt-unhide'), optContext: $('opt-context'),
    optConcurrency: $('opt-concurrency'), optSaveDialog: $('opt-savedialog')
  };

  els.version.textContent = chrome.runtime.getManifest().version;

  function formatBytes(b) {
    if (b == null || isNaN(b)) return '';
    const u = ['B', 'KB', 'MB', 'GB'];
    let i = 0; let v = Number(b);
    while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
    return (i === 0 ? v : v.toFixed(1)) + ' ' + u[i];
  }

  const KIND_ICONS = {
    video: '<svg viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M8 5.5v13a1 1 0 0 0 1.54.84l10-6.5a1 1 0 0 0 0-1.68l-10-6.5A1 1 0 0 0 8 5.5Z"/></svg>',
    audio: '<svg viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M12 3v10.55A4 4 0 1 0 14 17V7h4V3h-6Z"/></svg>',
    photo: '<svg viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Zm1 13.5h12l-3.9-5.2-2.85 3.8-2.05-2.55L6 16.5Zm2.4-7a1.9 1.9 0 1 0 0-3.8 1.9 1.9 0 0 0 0 3.8Z"/></svg>',
    document: '<svg viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M6 2h8l6 6v13a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1Zm7 2.5V9h4.5L13 4.5Z"/></svg>',
    file: '<svg viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M6 2h8l6 6v13a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1Z"/></svg>'
  };

  function toast(text, isErr) {
    let zone = $('toast-zone');
    if (!zone) {
      zone = document.createElement('div');
      zone.id = 'toast-zone';
      document.body.appendChild(zone);
    }
    const t = document.createElement('div');
    t.className = 'toast' + (isErr ? ' err' : '');
    t.textContent = text;
    zone.appendChild(t);
    setTimeout(() => t.remove(), isErr ? 4200 : 2600);
  }

  /* ---------------- tab plumbing ---------------- */
  async function getActiveTab() {
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      return tab || null;
    } catch (_) { return null; }
  }

  async function sendCmd(cmd) {
    const tab = await getActiveTab();
    if (!tab || tab.id == null) throw new Error('no tab');
    try {
      return await chrome.tabs.sendMessage(tab.id, { type: 'tms:cmd', cmd });
    } catch (e) {
      throw new Error('NO_ENGINE');
    }
  }

  /* ---------------- rendering ---------------- */
  function render() {
    els.notTelegram.classList.toggle('hidden', isTelegram);
    els.mediaSection.classList.toggle('hidden', !isTelegram);
    els.dlSection.classList.toggle('hidden', !isTelegram || downloads.length === 0);

    if (!isTelegram) {
      els.master.checked = false;
      els.master.disabled = true;
      return;
    }
    els.master.disabled = false;

    // media list
    els.mediaCount.textContent = String(media.length);
    els.mediaEmpty.classList.toggle('hidden', media.length > 0);
    els.dlAll.classList.toggle('hidden', media.length === 0);
    els.clear.classList.toggle('hidden', media.length === 0);
    els.mediaList.textContent = '';
    for (const m of media) {
      const row = document.createElement('div');
      row.className = 'media-row';

      const icon = document.createElement('div');
      icon.className = 'media-icon ' + (m.kind || 'file');
      icon.innerHTML = KIND_ICONS[m.kind] || KIND_ICONS.file;

      const meta = document.createElement('div');
      meta.className = 'media-meta';
      const name = document.createElement('div');
      name.className = 'media-name';
      name.textContent = m.fileName || (m.kind || 'media') + ' · ' + m.id;
      name.title = m.fileName || '';
      const sub = document.createElement('div');
      sub.className = 'media-sub';
      const size = formatBytes(m.size);
      sub.innerHTML =
        (size ? '<span>' + size + '</span>' : '') +
        '<span class="badge">' + (m.source === 'blob' ? 'buffered' : m.source === 'stream' ? 'stream' : 'url') + '</span>';
      meta.appendChild(name); meta.appendChild(sub);

      const btn = document.createElement('button');
      btn.className = 'btn icon';
      btn.type = 'button';
      btn.title = 'Download';
      btn.innerHTML = '<svg viewBox="0 0 24 24" width="15" height="15"><path fill="currentColor" d="M12 3a1 1 0 0 1 1 1v9.17l3.3-3.3a1 1 0 1 1 1.4 1.42l-5 5a1 1 0 0 1-1.4 0l-5-5a1 1 0 1 1 1.4-1.42l3.3 3.3V4a1 1 0 0 1 1-1ZM5 19h14a1 1 0 1 1 0 2H5a1 1 0 1 1 0-2Z"/></svg>';
      btn.addEventListener('click', async () => {
        try {
          const r = await sendCmd({ type: 'download', mediaId: m.id, userGesture: false });
          if (r && r.error) toast(r.error, true);
          else toast('Download started…');
          refresh();
        } catch (_) { toast('Could not reach the page — reload Telegram and try again.', true); }
      });

      row.appendChild(icon); row.appendChild(meta); row.appendChild(btn);
      els.mediaList.appendChild(row);
    }

    // downloads list
    els.dlList.textContent = '';
    for (const d of downloads) {
      const row = document.createElement('div');
      row.className = 'dl-row';

      const top = document.createElement('div');
      top.className = 'dl-top';
      const name = document.createElement('div');
      name.className = 'dl-name';
      name.textContent = d.fileName || d.mediaId;
      const pct = document.createElement('div');
      pct.className = 'dl-pct';
      pct.textContent = d.status === 'done' ? 'done'
        : d.total ? Math.floor((d.received / d.total) * 100) + '%' : d.status;
      const cancel = document.createElement('button');
      cancel.className = 'dl-cancel';
      cancel.type = 'button';
      cancel.title = 'Cancel';
      cancel.textContent = '\u00d7';
      cancel.addEventListener('click', async () => {
        try { await sendCmd({ type: 'cancel', downloadId: d.id }); } catch (_) {}
        refresh();
      });
      top.appendChild(name); top.appendChild(pct); top.appendChild(cancel);

      const bar = document.createElement('div');
      bar.className = 'dl-bar ' + (d.status === 'done' ? 'done' : d.status === 'failed' || d.status === 'cancelled' ? d.status : '');
      const fill = document.createElement('div');
      fill.style.width = (d.total ? Math.min(100, (d.received / d.total) * 100) : (d.status === 'done' ? 100 : 4)) + '%';
      bar.appendChild(fill);

      const sub = document.createElement('div');
      sub.className = 'dl-sub';
      const left = document.createElement('span');
      left.textContent =
        formatBytes(d.received) + (d.total ? ' / ' + formatBytes(d.total) : '') +
        (d.speed ? ' · ' + formatBytes(d.speed) + '/s' : '');
      const right = document.createElement('span');
      right.className = d.status === 'failed' ? 'dl-error' : '';
      right.textContent = d.status === 'failed' ? (d.error || 'failed').slice(0, 48) : d.status;
      sub.appendChild(left); sub.appendChild(right);

      row.appendChild(top); row.appendChild(bar); row.appendChild(sub);
      els.dlList.appendChild(row);
    }
  }

  /* ---------------- state sync ---------------- */
  function applyState(state) {
    if (!state) return;
    isTelegram = true;
    if (state.media) media = state.media;
    if (state.downloads) downloads = state.downloads;
    els.statusLine.textContent = 'connected · Web ' + (state.app || '?') + ' · engine v' + (state.version || '?');
    render();
  }

  const TELEGRAM_RE = /^https:\/\/(web\.telegram\.org|webk\.telegram\.org|webz\.telegram\.org)\//;

  let savedEnabled = true;

  async function refresh() {
    const tab = await getActiveTab();
    const onTelegram = !!(tab && tab.url && TELEGRAM_RE.test(tab.url));
    try {
      const st = await sendCmd({ type: 'get-state' });
      applyState(st);
    } catch (_) {
      isTelegram = false;
      render();
      els.statusLine.textContent = onTelegram
        ? 'reload the Telegram tab to connect'
        : 'not Telegram Web';
      els.master.disabled = !onTelegram;
      els.master.checked = !!savedEnabled;
    }
  }

  /* ---------------- settings ---------------- */
  async function loadSettings() {
    const st = await chrome.storage.sync.get(DEFAULT_SETTINGS);
    savedEnabled = !!st.enabled;
    els.master.checked = savedEnabled;
    els.optFloating.checked = !!st.floatingButtons;
    els.optUnhide.checked = !!st.unhideNativeButtons;
    els.optContext.checked = !!st.contextMenuFix;
    els.optConcurrency.value = String(st.concurrency);
    els.optSaveDialog.value = String(st.saveDialogMode);
  }

  async function saveSetting(key, value) {
    const patch = {};
    patch[key] = value;
    await chrome.storage.sync.set(patch);
    // the bridge picks up storage.onChanged and pushes settings into the page
  }

  els.master.addEventListener('change', () => {
    savedEnabled = els.master.checked;
    saveSetting('enabled', els.master.checked).then(() => toast(els.master.checked ? 'Enabled' : 'Disabled — reload the Telegram tab'));
  });
  els.optFloating.addEventListener('change', () => saveSetting('floatingButtons', els.optFloating.checked));
  els.optUnhide.addEventListener('change', () => saveSetting('unhideNativeButtons', els.optUnhide.checked));
  els.optContext.addEventListener('change', () => saveSetting('contextMenuFix', els.optContext.checked));
  els.optConcurrency.addEventListener('change', () => saveSetting('concurrency', Number(els.optConcurrency.value)));
  els.optSaveDialog.addEventListener('change', () => saveSetting('saveDialogMode', els.optSaveDialog.value));

  /* ---------------- bulk actions ---------------- */
  els.clear.addEventListener('click', async () => {
    try { await sendCmd({ type: 'clear-media' }); } catch (_) {}
    refresh();
  });

  els.dlAll.addEventListener('click', async () => {
    if (!media.length) return;
    toast('Queueing ' + media.length + ' item(s)…');
    const list = media.slice();
    let queued = 0;
    for (const m of list) {
      try {
        const r = await sendCmd({ type: 'download', mediaId: m.id, userGesture: false });
        if (r && r.error) { toast(r.error, true); break; }
        queued++;
      } catch (_) { break; }
      await new Promise((res) => setTimeout(res, 300)); // stagger
    }
    if (queued) toast(queued + ' download(s) queued — keep this tab open!');
    refresh();
  });

  /* ---------------- live updates ---------------- */
  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg) return;
    if (msg.type === 'tms:media') { media = msg.media || []; render(); }
    if (msg.type === 'tms:downloads') { downloads = msg.downloads || []; render(); }
  });

  /* ---------------- boot ---------------- */
  (async () => {
    await loadSettings();
    await refresh();
    if (!toastTimer) toastTimer = setInterval(refresh, 2500); // safety poll
  })();
})();
