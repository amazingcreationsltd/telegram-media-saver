# Telegram Media Saver

A Chrome / Edge / Brave / Opera extension (Manifest V3) that downloads **photos, videos,
GIFs, voice messages, audio and stories** from **Telegram Web** — including chats,
groups, DMs, channels and **bots where the download button is hidden or disabled**
("Restrict saving content" / protected chats).

> You keep watching the video in the browser — the extension re-fetches the *original
> file bytes* through the page's own Telegram session and saves a perfect copy.

---

## How it works (the short version)

The modern Telegram Web apps — **Web A** (`web.telegram.org/a/`) and **Web K**
(`web.telegram.org/k/`) — play videos through a **Service Worker** that streams the
original file in `206 Partial Content` chunks (`upload.getFile` over MTProto under the
hood). That streaming pipeline ignores the "download disabled" flag — which is exactly
why the video *plays* even when the download button is greyed out.

This extension:

1. **Hooks `URL.createObjectURL`** to capture fully-buffered media (photos, small videos,
   voice notes) with their true size and MIME type.
2. **Watches the DOM** for `<video>` / `<audio>` / `<img>` / `stream/` links and keeps a
   per-tab media catalogue (visible in the popup; the toolbar badge shows the count).
3. **Injects download buttons**:
   - a floating blue ⬇ button on every video in the chat,
   - buttons in the media viewer top bar & player controls,
   - buttons in Stories headers/footers,
   - and it *unhides* Telegram's own hidden download buttons (Web K).
4. **Downloads by replaying `Range` requests** against that same stream URL through the
   app's own Service Worker, in parallel chunks, verifying offsets via `Content-Range`,
   then reassembling the original file. Videos ≥ 300 MB (configurable) can stream
   straight to disk via the File System Access API.

Nothing is sent to any third-party server — everything happens inside your logged-in
Telegram Web tab.

---

## Install (unpacked — works in all Chromium browsers)

### Google Chrome
1. Open `chrome://extensions`
2. Toggle **Developer mode** (top-right)
3. Click **Load unpacked** → select this `telegram-media-saver` folder

### Microsoft Edge
1. Open `edge://extensions`
2. Enable **Developer mode** (left sidebar)
3. Click **Load unpacked** → select this folder

### Brave
1. Open `brave://extensions`
2. Toggle **Developer mode** (top-right)
3. Click **Load unpacked** → select this folder

### Opera
1. Open `opera://extensions`
2. Enable **Developer mode** (top-right)
3. Click **Load unpacked** → select this folder

> After loading, **pin the icon** and open <https://web.telegram.org> (or /k/).
> Reload the Telegram tab once if it was already open.

---

## Usage

- **Open any chat / channel / bot** and scroll — media is catalogued automatically.
- **Click the floating ⬇ button** on any video (top-right corner of the player), or
- **Open the popup** to see everything detected in the tab and download any item, or
  **Download all** to queue the whole list.
- Open a photo/video **full screen** — a download button appears in the viewer toolbar
  even when Telegram's own button is disabled.
- On-page progress cards (bottom-right) show percentage + speed; ✕ cancels.
- In protected chats the **right-click → "Save image as…"** context menu works again.

### Settings (in the popup)
| Setting | What it does |
|---|---|
| Master switch | Disable/enable all extension behaviour |
| Floating buttons | Show the ⬇ overlay on every video |
| Unhide native buttons | Reveal Telegram's hidden download/forward buttons (Web K) |
| Right-click fix | Stop the app from blocking the native context menu on media |
| Parallel chunks | 1–6 concurrent range requests (default 3) |
| Save-As dialog | `auto` (≥300 MB) / `always` / `never` |

---

## Notes & limits

- **Keep the tab open** while downloads run — the stream lives in the page session.
  Background tabs may throttle timers; the download still continues (network fetches
  aren't throttled).
- Files above the in-memory limit (1.5 GB) need the **Save-As dialog**; starting big
  downloads from the popup runs in memory — for very large files click the on-page
  button instead (it can stream straight to disk), or set *Save-As dialog: always*.
- The download button appears on a video once Telegram has started streaming it
  (i.e., you've opened/played it or it preloaded).
- Voice notes / audio messages: click the item once so it loads, then use the popup list.
- Works with multiple Telegram accounts (Web A supports account slots — the stream URL
  is per-origin so all slots work).
- Telegram Web updates frequently; if buttons stop appearing, hard-refresh the tab
  (Ctrl+Shift+R) and check `chrome://extensions` → *Update*.

## Troubleshooting

| Symptom | Fix |
|---|---|
| Popup says "reload the Telegram tab to connect" | Reload the tab (the page must load *after* the extension). |
| "Media request failed: HTTP 4xx/5xx" | The stream URL expired — close/reopen the media viewer so Telegram re-creates it, then retry. |
| Download stuck at X% | Telegram's DC is throttling. Try a lower *Parallel chunks* value and retry. |
| Very large file fails in memory mode | Set *Save-As dialog → always* and start it from an on-page button. |

## Privacy

- No analytics, no external requests, no tracking.
- The only network traffic is Telegram's own, from your own session.

## Files

```
telegram-media-saver/
├── manifest.json            MV3 manifest (minimal permissions: storage only)
├── background/
│   └── service-worker.js    Badge count + settings bootstrap
├── content/
│   ├── engine.js            MAIN world: hooks, media registry, range downloader, UI
│   └── bridge.js            ISOLATED world: chrome.runtime ⇄ page relay
├── popup/                   Popup UI (list, downloads, settings)
├── icons/                   16/32/48/128 px icons
└── test/                    Simulation + end-to-end tests (node)
```

## Tests

```
node test/engine-sim.test.js    # chunk pipeline vs a 512KB-clamping SW mock (SHA-256 verified)
node test/e2e-jsdom.test.js     # full engine+bridge flow in jsdom (needs `npm i jsdom`)
```

## Disclaimer

This tool is for saving media **you have legitimate access to** in your own chats.
Respect copyright and privacy — and note that saving protected content may violate
Telegram's Terms of Service or local law. Use responsibly.
