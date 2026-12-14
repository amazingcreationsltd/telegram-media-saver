/**
 * ============================================================================
 *  Telegram Media Saver — Page Engine (runs in the MAIN world)
 * ============================================================================
 *
 *  How it works
 *  ------------
 *  Modern Telegram Web apps ("A" = web.telegram.org/a/, "K" = web.telegram.org/k/)
 *  register a Service Worker that intercepts same-origin media URLs such as
 *
 *      .../stream/{"dcId":4,"location":{...},"size":1048576,"mimeType":"video/mp4",...}
 *      .../download/...
 *
 *  The SW fetches MTProto chunks (upload.getFile) on behalf of the page and
 *  answers HTTP Range requests with 206 Partial Content + Content-Range.
 *  This is how <video> elements stream — and it works even in chats/bots
 *  where the download button is hidden or disabled ("restrict saving content").
 *
 *  This engine therefore:
 *    1. Hooks URL.createObjectURL to capture fully-buffered blobs (photos,
 *       small videos, voice notes) together with their true size/mime.
 *    2. Watches the DOM for <video>/<audio>/<img>/stream links and builds a
 *       media registry (listed in the extension popup).
 *    3. Injects a floating download button on every <video> (chat, media
 *       viewer, stories) and integrates with the apps' own viewer toolbars.
 *    4. Downloads by re-fetching the stream URL with explicit Range requests
 *       through the app's own Service Worker, reassembling the ORIGINAL file
 *       bytes (not a screen/buffer capture).
 *
 *  Everything stays inside the page session — no extra Telegram sessions,
 *  no external servers, no data leaves your machine apart from the download.
 * ============================================================================
 */
(() => {
  'use strict';

  if (window.__tgMediaSaverLoaded) return; // avoid double-injection on extension reload
  window.__tgMediaSaverLoaded = true;

  const VERSION = '1.0.0';
  const LOG = '[TG Media Saver]';
  const MSG_OUT = '__tgMediaSaver';   // engine -> bridge marker
  const MSG_IN = '__tgMediaSaverCmd'; // bridge -> engine marker

  /* ------------------------------------------------------------------ *
   *  Logging
   * ------------------------------------------------------------------ */
  const log = (...a) => { try { console.log(LOG, ...a); } catch (_) {} };
  const warn = (...a) => { try { console.warn(LOG, ...a); } catch (_) {} };
  const errLog = (...a) => { try { console.error(LOG, ...a); } catch (_) {} };

  /* ------------------------------------------------------------------ *
   *  Settings (mirrored from the isolated-world bridge)
   * ------------------------------------------------------------------ */
  const DEFAULT_SETTINGS = {
    enabled: true,             // master switch
    floatingButtons: true,     // floating download button on every video
    unhideNativeButtons: true, // unhide Telegram's own hidden download/forward buttons (Web K)
    contextMenuFix: true,      // restore right-click "Save image/video as..." on media
    concurrency: 3,            // parallel range fetches (1..6)
    saveDialogMode: 'auto',    // 'auto' | 'always' | 'never'
    saveDialogMinMB: 300       // threshold for 'auto'
  };
  let settings = { ...DEFAULT_SETTINGS };

  /* ------------------------------------------------------------------ *
   *  State
   * ------------------------------------------------------------------ */
  const MB = 1024 * 1024;
  const registry = new Map();      // entryId -> media entry
  const urlToId = new Map();       // absolute media URL -> entryId
  const blobRegistry = new Map();  // blob: URL -> { blob, internal, ts }
  let blobRegistryBytes = 0;
  const BLOB_REGISTRY_MAX_BYTES = 512 * MB; // keep at most ~512MB of captured blobs
  const downloads = new Map();     // downloadId -> state (+ private fields)
  let mediaSeq = 0;
  let dlSeq = 0;

  const appVariant = (() => {
    const p = location.pathname;
    if (location.hostname === 'webk.telegram.org' || p.startsWith('/k/')) return 'K';
    if (p.startsWith('/a/')) return 'A';
    if (p.startsWith('/z/')) return 'Z';
    return '?';
  })();

  /* ------------------------------------------------------------------ *
   *  Utilities
   * ------------------------------------------------------------------ */
  function classifyMime(mime) {
    const m = (mime || '').split(';')[0].toLowerCase();
    if (m.startsWith('video/')) return 'video';
    if (m.startsWith('audio/')) return 'audio';
    if (m.startsWith('image/')) return 'photo';
    if (m) return 'document';
    return 'file';
  }

  const EXT_BY_MIME = {
    'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov',
    'video/x-matroska': 'mkv', 'video/mpeg': 'mpeg', 'video/3gpp': '3gp',
    'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp',
    'image/gif': 'gif', 'image/heic': 'heic', 'image/bmp': 'bmp',
    'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a',
    'audio/aac': 'aac', 'audio/wav': 'wav', 'audio/opus': 'opus',
    'application/pdf': 'pdf', 'application/zip': 'zip'
  };

  const EXT_HINTS = {
    mp4: 'video', mov: 'video', webm: 'video', mkv: 'video', avi: 'video', m4v: 'video', '3gp': 'video',
    mp3: 'audio', ogg: 'audio', oga: 'audio', opus: 'audio', m4a: 'audio', wav: 'audio', aac: 'audio', flac: 'audio',
    jpg: 'photo', jpeg: 'photo', png: 'photo', webp: 'photo', gif: 'photo', heic: 'photo', bmp: 'photo',
    pdf: 'document', zip: 'document', doc: 'document', docx: 'document', apk: 'document'
  };

  function extForMime(mime, fb) {
    const e = EXT_BY_MIME[(mime || '').split(';')[0].toLowerCase()];
    return e || fb || 'bin';
  }

  function kindFromName(name) {
    const m = /\.([a-z0-9]{1,5})$/i.exec(name || '');
    return m ? (EXT_HINTS[m[1].toLowerCase()] || 'document') : null;
  }

  function sanitizeName(name) {
    let n = String(name || '').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_').replace(/\s+/g, ' ').trim();
    if (n.length > 150) n = n.slice(n.length - 150);
    return n;
  }

  function formatBytes(b) {
    if (b == null || isNaN(b)) return '';
    const u = ['B', 'KB', 'MB', 'GB'];
    let i = 0; let v = Number(b);
    while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
    return (i === 0 ? v : v.toFixed(1)) + ' ' + u[i];
  }

  function parseContentRange(hdr) {
    if (!hdr) return null;
    const m = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(hdr.trim());
    if (!m) return null;
    return { start: Number(m[1]), end: Number(m[2]), total: m[3] === '*' ? null : Number(m[3]) };
  }

  function sleep(ms, signal) {
    return new Promise((res, rej) => {
      const t = setTimeout(res, ms);
      if (signal) signal.addEventListener('abort', () => { clearTimeout(t); rej(makeAbort()); }, { once: true });
    });
  }

  function makeAbort() { const e = new Error('Cancelled'); e.name = 'AbortError'; return e; }

  /* ------------------------------------------------------------------ *
   *  Media URL parsing
   *  Telegram stream URLs carry metadata either as a URI-encoded JSON
   *  trailing path segment (".../stream/{...}") or as query params
   *  (?fileSize=&mimeType=&fileName=) depending on app/version.
   * ------------------------------------------------------------------ */
  function parseMediaUrl(rawUrl) {
    const info = { kind: 'file', fileName: null, size: null, mime: null, blobBacked: false, rangeCapable: false };
    if (!rawUrl || typeof rawUrl !== 'string') return info;

    if (rawUrl.startsWith('blob:') || rawUrl.startsWith('data:')) {
      info.blobBacked = rawUrl.startsWith('blob:');
      return info;
    }
    if (!/^(https?:|\/)/.test(rawUrl)) return info;

    try {
      const u = new URL(rawUrl, location.href);

      // Trailing JSON metadata segment
      const segs = u.pathname.split('/').filter(Boolean);
      const last = segs[segs.length - 1] || '';
      let decoded = last;
      try { decoded = decodeURIComponent(last); } catch (_) {}
      if (decoded && decoded.startsWith('{')) {
        try {
          const meta = JSON.parse(decoded);
          if (meta && typeof meta === 'object') {
            if (typeof meta.fileName === 'string') info.fileName = meta.fileName;
            if (Number.isFinite(meta.size)) info.size = meta.size;
            if (typeof meta.mimeType === 'string') info.mime = meta.mimeType;
          }
        } catch (_) { /* not JSON */ }
      }

      // Query-param variant (e.g. ?fileSize=...&mimeType=...&fileName=...)
      const q = u.searchParams;
      if (info.size == null && q.has('fileSize')) info.size = Number(q.get('fileSize')) || null;
      if (!info.mime && q.has('mimeType')) info.mime = q.get('mimeType');
      if (!info.fileName && q.has('fileName')) info.fileName = q.get('fileName');

      // Range-capable service-worker paths
      const p = u.pathname;
      info.rangeCapable = /\/stream\//.test(p) || /\/download\//.test(p);

      if (!info.fileName) {
        const base = (u.pathname.split('/').pop() || '').split('?')[0];
        if (base && !base.startsWith('%7B') && !base.startsWith('{') && /\.[a-z0-9]{1,5}$/i.test(base)) {
          try { info.fileName = decodeURIComponent(base); } catch (_) { info.fileName = base; }
        }
      }
      if (!info.mime && info.fileName) {
        const k = kindFromName(info.fileName);
        if (k === 'video') info.mime = 'video/mp4';
        else if (k === 'audio') info.mime = 'audio/ogg';
        else if (k === 'photo') info.mime = 'image/jpeg';
      }
      info.kind = info.mime ? classifyMime(info.mime)
        : (info.fileName ? (kindFromName(info.fileName) || 'document') : 'file');
    } catch (_) { /* odd URL — leave defaults */ }
    return info;
  }

  /* ------------------------------------------------------------------ *
   *  Blob capture — hook URL.createObjectURL / revokeObjectURL
   *  (installed at document_start, before the app runs)
   * ------------------------------------------------------------------ */
  const origCreateObjectURL = URL.createObjectURL;
  const origRevokeObjectURL = URL.revokeObjectURL;

  URL.createObjectURL = function (obj) {
    const url = origCreateObjectURL.call(URL, obj);
    try { if (obj instanceof Blob) rememberBlob(url, obj, false); } catch (_) {}
    return url;
  };

  URL.revokeObjectURL = function (url) {
    try { blobRegistry.delete(url); } catch (_) {}
    return origRevokeObjectURL.call(URL, url);
  };

  function rememberBlob(url, blob, internal) {
    if (blobRegistry.has(url)) return;
    blobRegistry.set(url, { blob, internal: !!internal, ts: Date.now() });
    blobRegistryBytes += blob.size;
    while (blobRegistryBytes > BLOB_REGISTRY_MAX_BYTES && blobRegistry.size > 4) {
      const oldest = blobRegistry.keys().next().value;
      const rec = blobRegistry.get(oldest);
      blobRegistry.delete(oldest);
      blobRegistryBytes -= rec.blob.size;
    }
    if (!internal) catalogBlob(url, blob);
  }

  function catalogBlob(url, blob) {
    const type = (blob.type || '').split(';')[0];
    const isMedia = /^(video|audio)\//.test(type);
    const isBigImage = /^image\//.test(type) && blob.size >= 150 * 1024; // skip avatars/stickers/thumbs
    if (!isMedia && !isBigImage) return;
    upsertMedia(url, {
      mime: type || null,
      size: blob.size,
      fileName: (typeof File !== 'undefined' && blob instanceof File && blob.name) ? blob.name : null
    });
  }

  /* ------------------------------------------------------------------ *
   *  Media registry
   * ------------------------------------------------------------------ */
  function upsertMedia(rawUrl, hint) {
    hint = hint || {};
    if (!rawUrl || typeof rawUrl !== 'string') return null;
    if (!/^(blob:|https?:|\/)/.test(rawUrl)) return null;

    let abs = rawUrl;
    try { abs = new URL(rawUrl, location.href).href; } catch (_) {}

    let id = urlToId.get(abs);
    if (!id) {
      const p = parseMediaUrl(abs);
      id = 'm' + (++mediaSeq);
      const entry = {
        id,
        url: abs,
        kind: p.kind,
        fileName: p.fileName || hint.fileName || null,
        size: (p.size != null ? p.size : (hint.size != null ? hint.size : null)),
        mime: p.mime || hint.mime || null,
        source: p.blobBacked ? 'blob' : (p.rangeCapable ? 'stream' : 'url'),
        seenAt: Date.now()
      };
      const bRec = p.blobBacked ? blobRegistry.get(abs) : null;
      if (bRec) {
        const b = bRec.blob;
        if (!entry.mime && b.type) { entry.mime = b.type; entry.kind = classifyMime(b.type); }
        if (entry.size == null) entry.size = b.size;
        if (!entry.fileName && typeof File !== 'undefined' && b instanceof File && b.name) entry.fileName = b.name;
      }
      if (entry.kind === 'file' && entry.fileName) entry.kind = kindFromName(entry.fileName) || 'document';
      registry.set(id, entry);
      urlToId.set(abs, id);
      broadcast('media');
      return entry;
    }

    const e = registry.get(id);
    if (e) {
      let changed = false;
      if (e.size == null && hint.size != null) { e.size = hint.size; changed = true; }
      if (!e.fileName && hint.fileName) { e.fileName = hint.fileName; changed = true; }
      if (!e.mime && hint.mime) { e.mime = hint.mime; changed = true; }
      if (changed) broadcast('media');
      return e;
    }
    return null;
  }

  /* ------------------------------------------------------------------ *
   *  Download engine
   * ------------------------------------------------------------------ */
  const PIECE = 1024 * 1024;          // requested piece size (SW may clamp to its own chunk size)
  const LOOKAHEAD = 8 * PIECE;        // max bytes in flight ahead of the flush cursor
  const MAX_PARALLEL_DOWNLOADS = 6;
  const MEMORY_SAVE_LIMIT = 1500 * MB;

  function concatChunks(chunks) {
    let len = 0;
    for (const c of chunks) len += c.byteLength;
    const out = new Uint8Array(len);
    let pos = 0;
    for (const c of chunks) { out.set(c, pos); pos += c.byteLength; }
    return out;
  }

  function canUseFilePicker() {
    return typeof window.showSaveFilePicker === 'function' && window.self === window.top;
  }

  function shouldUseSaveDialog(totalBytes) {
    if (!canUseFilePicker()) return false;
    if (settings.saveDialogMode === 'always') return true;
    if (settings.saveDialogMode === 'auto') {
      return Number.isFinite(totalBytes) && totalBytes >= settings.saveDialogMinMB * MB;
    }
    return false;
  }

  function scheduleRemoval(dlId, ms) {
    setTimeout(() => {
      const d = downloads.get(dlId);
      if (d && (d.status === 'done' || d.status === 'cancelled' || d.status === 'failed')) {
        downloads.delete(dlId);
        broadcast('downloads');
      }
    }, ms);
  }

  function startDownload(entry, opts) {
    opts = opts || {};
    if (!entry) return { error: 'No media selected' };
    if (downloads.size >= MAX_PARALLEL_DOWNLOADS) {
      return { error: 'Too many active downloads (max ' + MAX_PARALLEL_DOWNLOADS + ')' };
    }
    const dlId = 'd' + (++dlSeq);
    const state = {
      id: dlId, mediaId: entry.id, fileName: null, mime: null,
      status: 'preparing', received: 0, total: entry.size != null ? entry.size : null,
      progress: 0, speed: 0, startedAt: Date.now(), error: null
    };
    state._ac = new AbortController();
    downloads.set(dlId, state);
    broadcast('downloads');

    runDownload(state, entry, opts).then(() => {
      if (state.status !== 'cancelled' && state.status !== 'failed') {
        state.status = 'done';
        state.progress = 100;
        state.speed = 0;
        toastStatus(state, 'done');
        broadcast('downloads');
        log('Download finished:', state.fileName);
        scheduleRemoval(dlId, 8000);
      }
    }).catch((e) => {
      if (e && e.name === 'AbortError') {
        state.status = 'cancelled';
      } else {
        state.status = 'failed';
        state.error = (e && e.message) ? e.message : String(e);
        errLog('Download failed:', state.fileName || entry.url, state.error);
      }
      toastStatus(state, state.status);
      broadcast('downloads');
      scheduleRemoval(dlId, 10000);
    });
    return { ok: true, downloadId: dlId, fileName: entry.fileName || null };
  }

  function cancelDownload(dlId) {
    const d = downloads.get(dlId);
    if (!d) return { error: 'not found' };
    d.status = 'cancelled';
    try { d._ac && d._ac.abort(); } catch (_) {}
    try { d._writer && d._writer.abort && d._writer.abort(); } catch (_) {}
    toastStatus(d, 'cancelled');
    broadcast('downloads');
    scheduleRemoval(dlId, 4000);
    return { ok: true };
  }

  async function runDownload(state, entry, opts) {
    const ac = state._ac;
    const signal = ac.signal;

    /* ---------- Path 1: blob:/data: URLs (fully buffered media) -------- */
    if (entry.url.startsWith('blob:') || entry.url.startsWith('data:')) {
      const res = await fetchPlain(entry.url, signal);
      if (!res.ok) throw new Error('Blob fetch failed: HTTP ' + res.status);
      const blob = await res.blob();
      if (signal.aborted) throw makeAbort();
      const mime = blob.type || entry.mime || '';
      state.mime = mime;
      state.total = blob.size;
      state.fileName = buildFileName(entry, mime, blob);
      state.status = 'saving';
      broadcast('downloads');
      await saveBlob(blob, state, opts);
      return;
    }

    /* ---------- Path 2: stream URLs (Range via the app's SW) ----------- */
    // Probe with an open-ended range: reveals mime + total size, returns first chunk.
    const probe = await fetchRange(entry.url, 0, null, signal);
    if (!probe) throw new Error('Could not reach the media stream');
    if (!probe.ok && probe.status !== 206) throw new Error('Media request failed: HTTP ' + probe.status);

    const firstBuf = new Uint8Array(await probe.res.arrayBuffer());
    if (signal.aborted) throw makeAbort();
    if (firstBuf.byteLength === 0) throw new Error('Empty response for media');

    const mime = ((probe.res.headers.get('Content-Type') || entry.mime || '') + '').split(';')[0] || '';
    state.mime = mime;
    state.fileName = buildFileName(entry, mime, null);

    const probeCR = parseContentRange(probe.res.headers.get('Content-Range'));
    let total = probeCR && probeCR.total != null ? probeCR.total : null;
    if (total == null) {
      const cl = Number(probe.res.headers.get('Content-Length'));
      if (Number.isFinite(cl) && cl > 0) total = cl;
    }
    if (total == null && entry.size != null) total = entry.size;

    // Server ignored Range and handed us the whole file in one response?
    if (probe.res.status === 200 || (probeCR === null && total != null && firstBuf.byteLength >= total)) {
      state.total = total != null ? total : firstBuf.byteLength;
      state.received = firstBuf.byteLength;
      state.status = 'saving';
      broadcast('downloads');
      const blob = new Blob([firstBuf], { type: mime || 'application/octet-stream' });
      await saveBlob(blob, state, opts);
      return;
    }

    if (total == null) throw new Error('Unknown file size (no Content-Range from stream)');

    state.total = total;

    // Piece map: exact file offset -> bytes. Writes are flushed in order.
    const pieces = new Map();
    let flushCursor = 0;
    let nextClaim = 0;
    let writer = null;

    // Optionally stream straight to disk via the File System Access API
    if (shouldUseSaveDialog(total) && opts.userGesture) {
      try {
        const picked = await pickSaveName(state.fileName);
        writer = await picked.handle.createWritable();
        state.fileName = picked.name;
        state._writer = writer;
      } catch (e) {
        if (e && e.name === 'AbortError') { state.status = 'cancelled'; throw e; }
        warn('Save-As dialog unavailable, falling back to in-memory:', e && e.message);
        writer = null;
      }
    }

    // Local speed tracker
    let spdBytes = 0;
    let spdTs = Date.now();

    const flush = async () => {
      while (pieces.has(flushCursor)) {
        const buf = pieces.get(flushCursor);
        pieces.delete(flushCursor);
        if (writer) await writer.write(buf);
        else {
          state._parts = state._parts || [];
          state._parts.push(buf);
          state._partsBytes = (state._partsBytes || 0) + buf.byteLength;
          if (state._partsBytes > MEMORY_SAVE_LIMIT) {
            throw new Error('File exceeds in-memory limit (' + formatBytes(MEMORY_SAVE_LIMIT) +
              '). Enable "Always use Save-As dialog" in the extension settings.');
          }
        }
        flushCursor += buf.byteLength;
        state.received = flushCursor;
        state.progress = Math.min(99.5, (flushCursor / total) * 100);

        const now = Date.now();
        const dt = (now - spdTs) / 1000;
        if (dt >= 0.4) {
          state.speed = Math.max(0, (flushCursor - spdBytes) / dt);
          spdBytes = flushCursor; spdTs = now;
        }
      }
      toastStatus(state, 'progress');
      broadcast('downloads');
    };

    // Seed the pipeline with the probe chunk
    pieces.set(0, firstBuf);
    nextClaim = firstBuf.byteLength;
    await flush();

    state.status = 'downloading';
    broadcast('downloads');

    const worker = async () => {
      for (;;) {
        if (signal.aborted) throw makeAbort();
        if (flushCursor >= total) return;
        if (nextClaim >= total) { await sleep(80, signal); continue; }
        if (nextClaim >= flushCursor + LOOKAHEAD) { await sleep(50, signal); continue; } // bounded lookahead

        // Claim one contiguous piece. The chain below guarantees the piece
        // arrives COMPLETE (the SW may answer with smaller chunks), so stored
        // pieces always tile the file: [0..total) with no gaps or overlaps.
        const offset = nextClaim;
        const claimEnd = Math.min(offset + PIECE, total);
        nextClaim = claimEnd;
        if (pieces.has(offset)) continue;

        let got = offset;
        let chainTurns = 0;
        const chain = [];
        try {
          while (got < claimEnd) {
            if (signal.aborted) throw makeAbort();
            if (++chainTurns > 64) throw new Error('Too many continuation chunks at offset ' + offset);
            const r = await fetchRange(entry.url, got, claimEnd - 1, signal);
            if (!r || (!r.ok && r.status !== 206)) throw new Error('HTTP ' + (r ? r.status : '??'));
            if (r.res.status === 200) throw new Error('Stream stopped honoring Range requests');
            let buf = new Uint8Array(await r.res.arrayBuffer());
            if (signal.aborted) throw makeAbort();
            if (buf.byteLength === 0) throw new Error('Empty chunk at offset ' + got);

            // Align to the requested offset using Content-Range (defensive)
            const rc = parseContentRange(r.res.headers.get('Content-Range'));
            if (rc) {
              if (rc.total != null && rc.total !== total) {
                if (total == null) { total = rc.total; state.total = total; }
                else warn('Total size changed mid-download; continuing.');
              }
              if (rc.start !== got) {
                if (rc.start < got) {
                  const drop = got - rc.start;
                  if (drop >= buf.byteLength) {
                    // Server sent data entirely before our offset — retry.
                    if (++chainTurns > 64) throw new Error('Stream kept sending stale ranges at offset ' + got);
                    await sleep(80, signal);
                    continue;
                  }
                  buf = buf.subarray(drop);
                } else {
                  throw new Error('Stream gap: expected offset ' + got + ' got ' + rc.start);
                }
              }
            }
            if (got + buf.byteLength > claimEnd) buf = buf.subarray(0, claimEnd - got);
            chain.push(buf);
            got += buf.byteLength;
          }

          if (!pieces.has(offset)) {
            pieces.set(offset, chain.length === 1 ? chain[0] : concatChunks(chain));
          }
          await flush();
        } catch (e) {
          if (signal.aborted) throw makeAbort();
          nextClaim = Math.min(nextClaim, offset); // let someone retry this piece
          throw e;
        }
      }
    };

    const n = Math.max(1, Math.min(6, Number(settings.concurrency) || 3));
    const workers = [];
    for (let i = 0; i < n; i++) workers.push(worker());
    try {
      await Promise.all(workers);
    } catch (e) {
      if (signal.aborted) throw makeAbort();
      throw e;
    }

    if (flushCursor < total) {
      throw new Error('Incomplete download (' + flushCursor + '/' + total + ' bytes)');
    }

    state.status = 'saving';
    state.progress = 100;
    broadcast('downloads');

    if (writer) {
      try { await writer.close(); } catch (e) { throw new Error('Failed to finalize file: ' + (e && e.message)); }
      toastStatus(state, 'done');
    } else {
      const blob = new Blob(state._parts, { type: mime || 'application/octet-stream' });
      state._parts = null;
      await saveBlob(blob, state, opts);
    }
  }

  async function pickSaveName(fileName) {
    const handle = await window.showSaveFilePicker({ suggestedName: fileName });
    return { name: fileName, handle };
  }

  async function saveBlob(blob, state, opts) {
    let writer = null;
    if (canUseFilePicker() && shouldUseSaveDialog(blob.size) && opts.userGesture) {
      try {
        const picked = await pickSaveName(state.fileName);
        writer = await picked.handle.createWritable();
        state.fileName = picked.name;
      } catch (e) {
        if (e && e.name === 'AbortError') { state.status = 'cancelled'; throw e; }
        warn('Save-As unavailable, saving via browser download:', e && e.message);
      }
    }
    if (writer) {
      await writer.write(blob);
      await writer.close();
      return;
    }
    if (blob.size > MEMORY_SAVE_LIMIT) {
      throw new Error('File is ' + formatBytes(blob.size) + ' — too large for in-memory saving. Enable "Always use Save-As dialog" in settings.');
    }
    saveViaAnchor(blob, state.fileName);
  }

  function saveViaAnchor(blob, fileName) {
    const url = origCreateObjectURL.call(URL, blob); // bypass our hook (don't self-catalog)
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    a.style.display = 'none';
    (document.body || document.documentElement).appendChild(a);
    a.click();
    a.remove();
    // give the browser time to flush to disk before revoking
    setTimeout(() => { try { origRevokeObjectURL.call(URL, url); } catch (_) {} }, 120000);
  }

  function buildFileName(entry, mime, blob) {
    let name = entry.fileName
      || (blob && typeof File !== 'undefined' && blob instanceof File && blob.name)
      || null;
    if (!name) {
      const d = new Date();
      const p = (x) => String(x).padStart(2, '0');
      const stamp = '' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
      const kindWord = entry.kind === 'file' ? 'media' : entry.kind;
      const ext = extForMime(mime, entry.kind === 'photo' ? 'jpg' : entry.kind === 'video' ? 'mp4' : entry.kind === 'audio' ? 'ogg' : 'bin');
      name = 'telegram_' + kindWord + '_' + stamp + '.' + ext;
    } else {
      name = sanitizeName(name);
      if (!/\.[a-z0-9]{1,5}$/i.test(name)) name += '.' + extForMime(mime, 'bin');
    }
    return name;
  }

  /**
   * Fetch a byte range through the page's Service Worker.
   * end === null  -> open-ended range ("bytes=offset-"), used for the probe.
   * Each attempt is time-boxed so a stalled SW connection can't hang forever.
   */
  function withTimeoutSignal(parentSignal, ms) {
    const ctrl = new AbortController();
    const onParentAbort = () => ctrl.abort(parentSignal ? parentSignal.reason : new Error('aborted'));
    if (parentSignal) {
      if (parentSignal.aborted) ctrl.abort(parentSignal.reason);
      else parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
    const timer = setTimeout(() => ctrl.abort(new Error('Chunk timed out')), ms);
    return {
      signal: ctrl.signal,
      done() {
        clearTimeout(timer);
        if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort);
      }
    };
  }

  async function fetchRange(url, offset, end, signal) {
    let lastErr = null;
    for (let attempt = 0; attempt < 5; attempt++) {
      if (signal && signal.aborted) throw makeAbort();
      const to = withTimeoutSignal(signal, 60000);
      try {
        const range = end == null ? ('bytes=' + offset + '-') : ('bytes=' + offset + '-' + end);
        const res = await fetch(url, {
          method: 'GET',
          headers: { Range: range },
          signal: to.signal,
          credentials: 'include',
          cache: 'no-store'
        });
        if (res.status === 404 || res.status === 429 || res.status === 500 || res.status === 502 || res.status === 503) {
          lastErr = new Error('HTTP ' + res.status);
          await sleep(Math.min(8000, 900 * Math.pow(2, attempt)), signal);
          continue;
        }
        return { ok: res.ok, status: res.status, res };
      } catch (e) {
        if (signal && signal.aborted) throw makeAbort();
        lastErr = e;
        await sleep(Math.min(8000, 900 * Math.pow(2, attempt)), signal);
      } finally {
        to.done();
      }
    }
    throw lastErr || new Error('Range fetch failed');
  }

  async function fetchPlain(url, signal) {
    let lastErr = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (signal && signal.aborted) throw makeAbort();
      try {
        return await fetch(url, { signal, credentials: 'include', cache: 'no-store' });
      } catch (e) {
        if (signal && signal.aborted) throw makeAbort();
        lastErr = e;
        await sleep(600, signal);
      }
    }
    throw lastErr || new Error('Fetch failed');
  }

  /* ------------------------------------------------------------------ *
   *  DOM scanning — build the media registry
   * ------------------------------------------------------------------ */
  const elUrls = new WeakMap(); // element -> last seen URL

  function mediaUrlOf(el) {
    try {
      let node = el;
      if (node.tagName === 'SOURCE') node = node.parentElement || node;
      if (!node) return null;
      const tag = node.tagName;
      if (tag === 'VIDEO' || tag === 'AUDIO' || tag === 'AUDIO-ELEMENT') {
        const inner = node.audio && node.audio instanceof HTMLMediaElement ? node.audio : null;
        const q = node.querySelector ? node.querySelector('source') : null;
        return node.currentSrc || node.src || (q && q.src) || (inner && (inner.currentSrc || inner.src)) || null;
      }
      if (tag === 'IMG') {
        const src = node.currentSrc || node.src;
        return (src && !src.startsWith('data:')) ? src : null;
      }
      if (tag === 'A') {
        const href = node.getAttribute('href');
        if (href && (/\/stream\//.test(href) || /\/download\//.test(href))) return href;
        return null;
      }
    } catch (_) {}
    return null;
  }

  function hintForElement(el, url) {
    if (url && url.startsWith('blob:')) {
      const rec = blobRegistry.get(url);
      if (rec) {
        const b = rec.blob;
        return {
          mime: b.type || null,
          size: b.size,
          fileName: (typeof File !== 'undefined' && b instanceof File && b.name) ? b.name : null
        };
      }
    }
    return null;
  }

  function sweep() {
    if (!settings.enabled) return;
    try {
      const nodes = document.querySelectorAll('video, video source, audio, audio source, audio-element, img, a[href*="/stream/"], a[href*="/download/"]');
      for (const el of nodes) {
        const target = el.tagName === 'SOURCE' ? el.parentElement : el;
        if (!target) continue;
        const url = mediaUrlOf(el);
        if (!url) continue;
        if (elUrls.get(target) === url) continue;
        elUrls.set(target, url);

        if (target.tagName === 'IMG') {
          // catalog only meaningful photos (avoid avatar/sticker noise)
          const rec = url.startsWith('blob:') ? blobRegistry.get(url) : null;
          const size = rec ? rec.blob.size : (parseMediaUrl(url).size || 0);
          if (size && size < 150 * 1024) continue;
        }
        upsertMedia(url, hintForElement(target, url));
      }
    } catch (e) { warn('sweep error', e); }
    try { pruneVideoButtons(); } catch (_) {}
  }

  /* ------------------------------------------------------------------ *
   *  Floating download button on every <video>
   * ------------------------------------------------------------------ */
  let overlayEl = null;
  const videoBtns = new WeakMap(); // video -> { btn, url }
  const videoBtnList = new Set();  // videos we made buttons for (iterable tracking)

  const SVG_DL = '<svg viewBox="0 0 24 24" width="17" height="17" aria-hidden="true"><path fill="currentColor" d="M12 2.8a1.1 1.1 0 0 1 1.1 1.1v9.53l3.06-3.06a1.1 1.1 0 1 1 1.56 1.56l-4.94 4.94a1.1 1.1 0 0 1-1.56 0l-4.94-4.94a1.1 1.1 0 1 1 1.56-1.56l3.06 3.06V3.9A1.1 1.1 0 0 1 12 2.8ZM4.9 19.2h14.2a1.1 1.1 0 1 1 0 2.2H4.9a1.1 1.1 0 1 1 0-2.2Z"/></svg>';

  // CSP-safe inline styling via CSSOM
  function st(el, styles) {
    for (const k in styles) { try { el.style.setProperty(k, styles[k]); } catch (_) {} }
  }

  function ensureOverlay() {
    if (overlayEl && overlayEl.isConnected) return overlayEl;
    overlayEl = document.createElement('div');
    overlayEl.id = 'tg-media-saver-overlay';
    st(overlayEl, { position: 'fixed', left: '0', top: '0', width: '0', height: '0', pointerEvents: 'none', zIndex: '2147483000' });
    (document.body || document.documentElement).appendChild(overlayEl);
    return overlayEl;
  }

  function ensureVideoButton(video) {
    if (!settings.enabled || !settings.floatingButtons) return;
    if (videoBtns.has(video)) return;
    ensureOverlay();
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'tg-media-saver-fab';
    btn.title = 'Download this video (Telegram Media Saver)';
    btn.setAttribute('aria-label', 'Download this video');
    setIcon(btn, SVG_DL);
    st(btn, {
      position: 'fixed', display: 'none', pointerEvents: 'auto',
      width: '34px', height: '34px', borderRadius: '50%',
      border: 'none', cursor: 'pointer',
      background: 'linear-gradient(135deg,#2AABEE,#229ED9)',
      color: '#fff', boxShadow: '0 2px 10px rgba(0,0,0,.45)',
      alignItems: 'center', justifyContent: 'center',
      transition: 'transform .12s ease, filter .12s ease',
      outline: 'none'
    });
    btn.addEventListener('mouseenter', () => { btn.style.transform = 'scale(1.12)'; btn.style.filter = 'brightness(1.1)'; });
    btn.addEventListener('mouseleave', () => { btn.style.transform = 'scale(1)'; btn.style.filter = 'none'; });
    btn.addEventListener('click', (e) => {
      e.preventDefault(); e.stopPropagation();
      const url = mediaUrlOf(video);
      if (!url) { warn('No source on this video yet — open/play it once first.'); return; }
      const entry = upsertMedia(url, hintForElement(video, url));
      flash(btn);
      if (entry) startDownload(entry, { userGesture: true });
    });
    for (const t of ['mousedown', 'mouseup', 'pointerdown', 'dblclick', 'contextmenu']) {
      btn.addEventListener(t, (e) => e.stopPropagation());
    }
    ensureOverlay().appendChild(btn);
    videoBtns.set(video, { btn, url: null });
    videoBtnList.add(video);
    positionVideoButton(video);
  }

  function positionVideoButton(video) {
    const rec = videoBtns.get(video);
    if (!rec) return;
    const btn = rec.btn;
    let r = null;
    try { r = video.getBoundingClientRect(); } catch (_) {}
    const visible = video.isConnected && r && r.width >= 48 && r.height >= 48;
    if (!visible) { btn.style.display = 'none'; return; }
    const size = 34;
    let x = r.right - size - 10;
    let y = r.top + 10;
    x = Math.max(4, Math.min(x, window.innerWidth - size - 4));
    y = Math.max(4, Math.min(y, window.innerHeight - size - 4));
    btn.style.display = 'flex';
    btn.style.left = x + 'px';
    btn.style.top = y + 'px';
  }

  function flash(btn) {
    btn.style.filter = 'brightness(1.6)';
    setTimeout(() => { btn.style.filter = 'none'; }, 350);
  }

  function positionAllVideoButtons() {
    if (!settings.enabled || !settings.floatingButtons) return;
    const videos = document.querySelectorAll('video');
    for (const v of videos) {
      ensureVideoButton(v);
      positionVideoButton(v);
      const rec = videoBtns.get(v);
      if (rec) {
        const url = mediaUrlOf(v);
        if (url && url !== rec.url) {
          rec.url = url;
          upsertMedia(url, hintForElement(v, url));
        }
      }
    }
  }

  function pruneVideoButtons() {
    for (const v of Array.from(videoBtnList)) {
      const rec = videoBtns.get(v);
      if (!rec) { videoBtnList.delete(v); continue; }
      if (!v.isConnected) { try { rec.btn.remove(); } catch (_) {} videoBtns.delete(v); videoBtnList.delete(v); }
    }
  }

  /* ------------------------------------------------------------------ *
   *  Media viewer / stories integration
   * ------------------------------------------------------------------ */
  const DOWNLOAD_ICON = '\ue979'; // tweb icon-font glyph
  const FORWARD_ICON = '\ue99a';

  // CSP/Trusted-Types-safe HTML injection (falls back to a text glyph)
  function setIcon(el, html, fallbackText) {
    try { el.innerHTML = html; }
    catch (_) { try { el.textContent = fallbackText || '\u2193'; } catch (_) {} }
  }

  function wireBtn(btn, getEntry) {
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const entry = getEntry();
      if (entry) startDownload(entry, { userGesture: true });
    });
    for (const t of ['mousedown', 'dblclick']) btn.addEventListener(t, (e) => e.stopPropagation());
  }

  /**
   * Mount a toolbar button tied to a specific media URL: if the viewer moved
   * to different media, replace our stale button with a freshly wired one.
   */
  function mountFresh(container, url, makeBtn, prependBefore) {
    if (!container) return;
    let mine = null;
    for (const b of container.querySelectorAll('.tg-media-saver-btn')) { mine = b; break; }
    if (mine && mine.isConnected && mine._tmsUrl === url) return; // still current
    if (mine) mine.remove();
    const btn = makeBtn();
    btn._tmsUrl = url;
    const anchor = prependBefore || container.firstChild;
    if (anchor && anchor.parentNode === container) container.insertBefore(btn, anchor);
    else container.prepend(btn);
  }

  function hasOfficialDownload(container) {
    if (!container) return false;
    for (const b of container.querySelectorAll('button')) {
      if (b.classList.contains('tg-media-saver-btn')) continue;
      if (!b.disabled && (b.title === 'Download' || b.getAttribute('aria-label') === 'Download' ||
          (b.querySelector && b.querySelector('.tgico-download')))) return true;
    }
    return false;
  }

  function integrateViewerA() {
    const mv = document.getElementById('MediaViewer');
    if (!mv) return;
    const slide = mv.querySelector('.MediaViewerSlide--active');
    const actions = mv.querySelector('.MediaViewerActions');
    if (!slide || !actions) return;

    const video = slide.querySelector('.MediaViewerContent video');
    const img = slide.querySelector('.MediaViewerContent img');
    const mediaEl = video || (img && img.src ? img : null);
    if (!mediaEl) return;
    const url = mediaUrlOf(mediaEl);
    if (!url) return;

    // If Telegram's own (working) download button is present, don't duplicate.
    if (hasOfficialDownload(actions)) {
      actions.querySelectorAll('.tg-media-saver-btn').forEach((b) => b.remove());
      return;
    }

    mountFresh(actions, url, () => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'Button smaller translucent-white round tg-media-saver-btn';
      btn.setAttribute('title', 'Download (Telegram Media Saver)');
      btn.setAttribute('aria-label', 'Download');
      const ic = document.createElement('i');
      ic.className = 'icon icon-download';
      btn.appendChild(ic);
      wireBtn(btn, () => upsertMedia(url, hintForElement(mediaEl, url)));
      return btn;
    });
  }

  function integrateViewerK() {
    const whole = document.querySelector('.media-viewer-whole');
    if (!whole) return;
    const aspecter = whole.querySelector('.media-viewer-movers .media-viewer-aspecter');
    const buttons = whole.querySelector('.media-viewer-topbar .media-viewer-buttons');
    if (!aspecter || !buttons) return;

    // Optionally unhide Telegram's own hidden download/forward buttons
    let officialBtn = null;
    if (settings.unhideNativeButtons) {
      try {
        for (const b of buttons.querySelectorAll('button.btn-icon.hide')) {
          b.classList.remove('hide');
          const txt = (b.textContent || '').trim();
          if (txt === DOWNLOAD_ICON) b.classList.add('tgico-download');
          if (txt === FORWARD_ICON) b.classList.add('tgico-forward');
        }
      } catch (_) {}
    }
    for (const b of buttons.querySelectorAll('button.btn-icon')) {
      if (b.classList.contains('tg-media-saver-btn')) continue;
      if ((b.textContent || '').trim() === DOWNLOAD_ICON || b.classList.contains('tgico-download')) { officialBtn = b; break; }
    }

    const video = aspecter.querySelector('video');
    const img = aspecter.querySelector('img.thumbnail, img');
    let url = null;
    let el = null;
    if (video) { url = mediaUrlOf(video); el = video; }
    else if (img && img.src && !img.src.startsWith('data:')) { url = img.src; el = img; }
    if (!url) return;

    const entryGetter = () => upsertMedia(url, hintForElement(el, url));
    // If Telegram's own download button exists and works, prefer triggering it.
    const useOfficial = officialBtn || null;
    const clickGetter = useOfficial
      ? () => { try { useOfficial.click(); } catch (_) {} }
      : null;

    // Custom-skin player controls (ckin)
    try {
      const controls = aspecter.querySelector('.default__controls.ckin__controls');
      if (controls) {
        const existing = controls.querySelector('.tg-media-saver-btn');
        if (existing && existing._tmsUrl !== url) existing.remove();
        if (!controls.querySelector('.tg-media-saver-btn')) {
          const right = controls.querySelector('.bottom-controls .right-controls');
          if (right) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'btn-icon default__button tgico-download tg-media-saver-btn';
            btn.setAttribute('title', 'Download (Telegram Media Saver)');
            setIcon(btn, '<span class="tgico">' + DOWNLOAD_ICON + '</span>');
            wireBtn(btn, clickGetter || entryGetter);
            btn._tmsUrl = url;
            right.prepend(btn);
          }
        }
      }
    } catch (_) {}

    // Topbar: skip when the app's own button is already usable
    if (useOfficial) {
      buttons.querySelectorAll('.tg-media-saver-btn').forEach((b) => b.remove());
      return;
    }
    mountFresh(buttons, url, () => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn-icon tgico-download tg-media-saver-btn';
      btn.setAttribute('title', 'Download (Telegram Media Saver)');
      setIcon(btn, '<span class="tgico button-icon">' + DOWNLOAD_ICON + '</span>');
      wireBtn(btn, entryGetter);
      return btn;
    });
  }

  function integrateStories() {
    // --- /a/ stories ---
    try {
      const sv = document.getElementById('StoryViewer');
      if (sv) {
        const header = sv.querySelector('.GrsJNw3y') ||
          (sv.querySelector('.DropdownMenu') && sv.querySelector('.DropdownMenu').parentNode);
        const el = sv.querySelector('video') || sv.querySelector('img');
        if (header && el) {
          const url = mediaUrlOf(el);
          if (url && !hasOfficialDownload(header)) {
            mountFresh(header, url, () => {
              const btn = document.createElement('button');
              btn.type = 'button';
              btn.className = 'Button tiny translucent-white round tg-media-saver-btn';
              btn.setAttribute('title', 'Download (Telegram Media Saver)');
              setIcon(btn, '<i class="icon icon-download"></i>');
              wireBtn(btn, () => upsertMedia(url, hintForElement(el, url)));
              return btn;
            }, header.querySelector('button'));
          }
        }
      }
    } catch (_) {}
    // --- /k/ stories ---
    try {
      const sv = document.getElementById('stories-viewer');
      if (sv) {
        const el = sv.querySelector('video.media-video') || sv.querySelector('img.media-photo');
        if (el) {
          const url = mediaUrlOf(el);
          if (url) {
            const slots = [
              sv.querySelector("[class^='_ViewerStoryHeaderRight']"),
              sv.querySelector("[class^='_ViewerStoryFooterRight']")
            ];
            for (const slot of slots) {
              if (slot && !hasOfficialDownload(slot)) {
                mountFresh(slot, url, () => {
                  const btn = document.createElement('button');
                  btn.type = 'button';
                  btn.className = 'btn-icon rp tg-media-saver-btn';
                  btn.setAttribute('title', 'Download (Telegram Media Saver)');
                  setIcon(btn, '<span class="tgico">' + DOWNLOAD_ICON + '</span>');
                  wireBtn(btn, () => upsertMedia(url, hintForElement(el, url)));
                  return btn;
                });
              }
            }
          }
        }
      }
    } catch (_) {}
  }

  /* ------------------------------------------------------------------ *
   *  Context-menu fix (protected chats block right-click on media)
   * ------------------------------------------------------------------ */
  window.addEventListener('contextmenu', (e) => {
    if (!settings.enabled || !settings.contextMenuFix) return;
    const t = e.target;
    if (t instanceof HTMLVideoElement || t instanceof HTMLImageElement || t instanceof HTMLAudioElement) {
      e.stopImmediatePropagation(); // block the app's blocker; native menu stays available
    }
  }, true);

  /* ------------------------------------------------------------------ *
   *  On-page progress toasts
   * ------------------------------------------------------------------ */
  let toastContainer = null;
  const toastCards = new Map();

  function ensureToasts() {
    if (toastContainer && toastContainer.isConnected) return toastContainer;
    toastContainer = document.createElement('div');
    toastContainer.id = 'tg-media-saver-toasts';
    st(toastContainer, {
      position: 'fixed', right: '14px', bottom: '14px', zIndex: '2147483600',
      display: 'flex', flexDirection: 'column', gap: '8px', pointerEvents: 'none', maxWidth: '340px'
    });
    (document.body || document.documentElement).appendChild(toastContainer);
    return toastContainer;
  }

  function toastStatus(state, kind) {
    try {
      ensureToasts();
      let ui = toastCards.get(state.id);
      if (!ui) {
        const card = document.createElement('div');
        st(card, {
          pointerEvents: 'auto', background: 'rgba(17,20,26,.92)', color: '#fff',
          borderRadius: '12px', padding: '10px 12px', boxShadow: '0 6px 24px rgba(0,0,0,.4)',
          font: '12.5px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
          minWidth: '260px', maxWidth: '100%'
        });
        const title = document.createElement('div');
        st(title, { display: 'flex', justifyContent: 'space-between', gap: '8px', alignItems: 'center' });
        const name = document.createElement('span');
        name.textContent = state.fileName || 'Media';
        st(name, { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: '600', flex: '1' });
        const cancel = document.createElement('span');
        cancel.textContent = '\u00d7';
        st(cancel, { cursor: 'pointer', fontSize: '16px', color: '#9aa4b2', padding: '0 2px', flex: '0 0 auto' });
        cancel.addEventListener('click', () => cancelDownload(state.id));
        title.appendChild(name); title.appendChild(cancel);

        const barOuter = document.createElement('div');
        st(barOuter, { marginTop: '8px', height: '5px', background: 'rgba(255,255,255,.14)', borderRadius: '4px', overflow: 'hidden' });
        const barInner = document.createElement('div');
        st(barInner, { height: '100%', width: '0%', borderRadius: '4px', background: 'linear-gradient(90deg,#2AABEE,#229ED9)', transition: 'width .2s ease' });
        barOuter.appendChild(barInner);

        const sub = document.createElement('div');
        st(sub, { marginTop: '6px', fontSize: '11px', color: '#9aa4b2', display: 'flex', justifyContent: 'space-between', gap: '8px' });
        const pct = document.createElement('span'); pct.textContent = 'Starting…';
        const spd = document.createElement('span'); spd.textContent = '';
        sub.appendChild(pct); sub.appendChild(spd);

        card.appendChild(title); card.appendChild(barOuter); card.appendChild(sub);
        toastContainer.appendChild(card);
        ui = { card, name, barInner, pct, spd, cancel, lastBytes: state.received, lastTs: Date.now() };
        toastCards.set(state.id, ui);
      }

      if (kind === 'done' || kind === 'cancelled' || kind === 'failed') {
        ui.cancel.textContent = '';
        ui.cancel.style.cursor = 'default';
        if (kind === 'done') { ui.barInner.style.background = '#4fae4e'; ui.barInner.style.width = '100%'; ui.pct.textContent = 'Completed'; }
        else if (kind === 'cancelled') { ui.barInner.style.background = '#8a9299'; ui.pct.textContent = 'Cancelled'; }
        else { ui.barInner.style.background = '#e53935'; ui.pct.textContent = 'Failed: ' + (state.error || '').slice(0, 80); }
        ui.spd.textContent = '';
        setTimeout(() => { try { ui.card.remove(); toastCards.delete(state.id); } catch (_) {} }, kind === 'done' ? 5000 : 12000);
        return;
      }

      // progress
      const p = state.total ? Math.min(100, (state.received / state.total) * 100) : 0;
      ui.barInner.style.width = (state.status === 'saving' ? 100 : p) + '%';
      ui.pct.textContent = (state.status === 'saving'
        ? 'Saving… '
        : (p > 0 ? p.toFixed(0) + '% · ' : '')) +
        formatBytes(state.received) + (state.total ? ' / ' + formatBytes(state.total) : '');
      ui.spd.textContent = state.speed ? formatBytes(state.speed) + '/s' : '';
    } catch (_) {}
  }

  /* ------------------------------------------------------------------ *
   *  Messaging with the isolated-world bridge
   * ------------------------------------------------------------------ */
  function post(msg) {
    try { window.postMessage(Object.assign({ __tms: MSG_OUT }, msg), location.origin); } catch (_) {}
  }

  let mediaEmitTimer = null;
  let dlEmitTimer = null;
  let dlLastEmit = 0;

  function broadcast(what) {
    if (what === 'media') {
      if (mediaEmitTimer) return;
      mediaEmitTimer = setTimeout(() => {
        mediaEmitTimer = null;
        post({ type: 'media-changed', media: serializeMedia() });
      }, 200);
    } else {
      if (dlEmitTimer) return;
      const now = Date.now();
      const delay = Math.max(0, 250 - (now - dlLastEmit));
      dlEmitTimer = setTimeout(() => {
        dlEmitTimer = null;
        dlLastEmit = Date.now();
        post({ type: 'downloads-changed', downloads: serializeDownloads() });
      }, delay);
    }
  }

  function serializeMedia() {
    const arr = Array.from(registry.values());
    arr.sort((a, b) => b.seenAt - a.seenAt);
    return arr.slice(0, 400).map((e) => ({
      id: e.id, kind: e.kind, fileName: e.fileName, size: e.size,
      mime: e.mime, source: e.source, seenAt: e.seenAt
    }));
  }

  function serializeDownloads() {
    return Array.from(downloads.values()).map((d) => ({
      id: d.id, mediaId: d.mediaId, fileName: d.fileName, status: d.status,
      received: d.received, total: d.total, progress: d.progress,
      speed: d.speed, error: d.error, startedAt: d.startedAt
    }));
  }

  function reply(cmd, result) { post({ type: 'cmd-result', reqId: cmd.reqId, result }); }

  function handleCmd(cmd) {
    switch (cmd.type) {
      case 'ping':
        reply(cmd, { ok: true, version: VERSION, app: appVariant });
        break;
      case 'set-settings':
        settings = Object.assign({}, DEFAULT_SETTINGS, cmd.settings || {});
        applySettings();
        reply(cmd, { ok: true });
        break;
      case 'get-state':
        reply(cmd, { ok: true, version: VERSION, app: appVariant, media: serializeMedia(), downloads: serializeDownloads() });
        break;
      case 'download': {
        const entry = registry.get(cmd.mediaId);
        if (!entry) { reply(cmd, { error: 'Media not found (list may be stale — reopen the popup)' }); break; }
        reply(cmd, startDownload(entry, { userGesture: !!cmd.userGesture }));
        break;
      }
      case 'cancel':
        reply(cmd, cancelDownload(cmd.downloadId));
        break;
      case 'clear-media':
        registry.clear();
        urlToId.clear();
        broadcast('media');
        reply(cmd, { ok: true });
        break;
      default:
        reply(cmd, { error: 'unknown command' });
    }
  }

  window.addEventListener('message', (ev) => {
    if (ev.source !== window) return;
    const d = ev.data;
    if (!d || d.__tmsCmd !== MSG_IN) return;
    try { handleCmd(d); } catch (e) { warn('command error', e); }
  });

  function applySettings() {
    if (!settings.enabled || !settings.floatingButtons) {
      for (const v of videoBtnList) {
        const rec = videoBtns.get(v);
        if (rec) { try { rec.btn.remove(); } catch (_) {} }
      }
    }
    if (!settings.enabled) {
      document.querySelectorAll('.tg-media-saver-btn').forEach((b) => b.remove());
    }
    if (settings.enabled && settings.floatingButtons) {
      // allow detached/removed buttons to be recreated on the next sweep
      for (const v of Array.from(videoBtnList)) {
        const rec = videoBtns.get(v);
        if (rec && !rec.btn.isConnected) { videoBtns.delete(v); videoBtnList.delete(v); }
      }
    }
  }

  // Debug / power-user handle
  try {
    const api = {
      version: VERSION,
      app: appVariant,
      get registry() { return Array.from(registry.values()); },
      get downloads() { return Array.from(downloads.values()); },
      get settings() { return Object.assign({}, settings); },
      downloadUrl(url) {
        const e = upsertMedia(url);
        return e ? startDownload(e, { userGesture: true }) : { error: 'bad url' };
      }
    };
    Object.defineProperty(window, '__tgMediaSaver', { value: api, writable: false, configurable: false });
  } catch (_) {}

  /* ------------------------------------------------------------------ *
   *  Boot
   * ------------------------------------------------------------------ */
  let sweepTimer = null;
  function scheduleSweep() {
    if (sweepTimer) return;
    sweepTimer = setTimeout(() => {
      sweepTimer = null;
      sweep();
      positionAllVideoButtons();
      try { integrateViewerA(); } catch (_) {}
      try { integrateViewerK(); } catch (_) {}
      try { integrateStories(); } catch (_) {}
    }, 150);
  }

  function start() {
    log('Engine v' + VERSION + ' ready (app ' + appVariant + ').');

    const mo = new MutationObserver(scheduleSweep);
    try {
      mo.observe(document.documentElement || document, {
        childList: true, subtree: true, attributes: true, attributeFilter: ['src', 'href']
      });
    } catch (_) {}

    window.addEventListener('scroll', positionAllVideoButtons, { passive: true, capture: true });
    window.addEventListener('resize', positionAllVideoButtons, { passive: true });
    setInterval(() => {
      sweep();
      positionAllVideoButtons();
      // safety net in case a viewer opened without mutations we observed
      try { integrateViewerA(); } catch (_) {}
      try { integrateViewerK(); } catch (_) {}
      try { integrateStories(); } catch (_) {}
    }, 1500);

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', () => { ensureOverlay(); sweep(); positionAllVideoButtons(); }, { once: true });
    } else {
      ensureOverlay(); sweep(); positionAllVideoButtons();
    }

    post({ type: 'ready', version: VERSION, app: appVariant });
  }

  start();
})();
