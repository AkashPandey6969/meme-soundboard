# Meme Soundboard — Streamer Deck

A fast, zero-dependency, **copyright-safe** meme soundboard built for streamers and video calls.

It ships with **12 CC0 procedural starter sounds** (Global, India, Nepal) powered by the Web Audio API, and lets you load your own local clips via **drag & drop**, **folder import**, **portable `.soundpack.json` bundles**, or a **lossless MP4 → M4A converter** — without ever committing or hosting copyrighted audio.

> **Copyright policy:** This repository contains **zero** copyrighted movie, game, song, or viral meme audio files. Personal clips placed in `Video/` or `local-sounds/` are excluded by `.gitignore` and stay strictly on your own machine.

---

## Features

- **Web Audio API engine (`shared/player.js`)**
  - Low-latency cached buffer playback with a master `DynamicsCompressorNode` safety limiter (default 75% volume)
  - Playback modes: **Overlap** (stack/spam), **Restart** (retrigger same sound), and **Solo** (exclusive)
  - Per-sound **volume trim**, **anti-spam cooldown**, mute, and **Esc** panic stop
  - **12 CC0 built-in starter SFX** across Global, India, and Nepal (synthesized in real time — works immediately with zero downloads)
- **Physical key bindings (`shared/keys.js`)**
  - Uses physical `event.code` (`Alt+Shift+Digit1` shown as `Alt+Shift+1`), so shortcuts work across Shift/Option symbols and non-Latin keyboard layouts
  - Ignores held-key repeats (`event.repeat`) and editable inputs (`input`, `textarea`, `select`, `contenteditable`)
  - Conflict detection, reserved-shortcut warnings, and versioned JSON export/import backup
- **BYO-Sound local library (never uploaded)**
  - Drag & drop single/multiple audio files (`MP3`, `WAV`, `M4A`, `OGG`, `WebM`) or an **entire folder** (with optional `manifest.json`)
  - Verifies every upload by decoding via Web Audio before saving to `IndexedDB` (rejects corrupt/renamed files)
  - Custom pack tabs (e.g., `China`, `Stream Alerts`, `GTA`), search across names/tags including Devanagari script, favourites, and `.soundpack.json` pack export/import
  - Requests `navigator.storage.persist()` and renders all user-supplied text safely via `textContent` (no `innerHTML`)
- **Video-call & streaming tools**
  - **Audio Output Device Picker** (`AudioContext.setSinkId` in Chrome/Edge) to route sound straight into `VB-Cable` / `VoiceMeeter`
  - **PIN-protected Phone Remote deck** (`remote.html`) over local Wi-Fi using Server-Sent Events (SSE) — tap memes on your phone without leaving your game or call, while audio plays on your PC
  - **OBS Browser Source overlay** (`overlay.html`) with transparent background and `BroadcastChannel` trigger popups
- **Zero-ffmpeg MP4 → M4A converter (`scripts/extract-video-audio.py`)**
  - Pure-Python lossless remuxer that strips video tracks from `.mp4` files in `Video/` into faststart `.m4a` clips under `local-sounds/clips/`

---

## Quick Start

Requires **Node.js 20+** (and optional **Python 3** for MP4 → M4A conversion).

### Standard local mode (PC only)

```bash
npm run dev
# Or on Windows PowerShell if npm.ps1 is blocked:
node scripts/dev-server.mjs
```

Open `http://127.0.0.1:4173`.

### LAN mode (with Phone Remote over Wi-Fi)

```bash
npm run dev:lan
# Or directly:
node scripts/dev-server.mjs --lan
```

Click **Phone Remote** in the app header to get the Wi-Fi link and 6-character session PIN. *(Click any sound pad once on the PC tab so the browser unlocks audio for phone triggers. On Windows, allow Node.js on **Private networks** if Defender Firewall prompts.)*

---

## Using It in Video Calls (Zoom, Meet, Discord, Teams)

1. Install **VB-Cable** and **VoiceMeeter** (from [vb-audio.com](https://vb-audio.com/)) and reboot once.
2. In the soundboard, click **Audio Output** → **Show Device Names** → select **CABLE Input (VB-Audio Virtual Cable)** → click **Test Sound**.
   *(In Firefox/Safari, route your browser via Windows Settings → System → Sound → Volume mixer.)*
3. In **VoiceMeeter**:
   - **Hardware Input 1** (your real mic) → enable `B1` only
   - **Hardware Input 2** (`CABLE Output`) → enable both `A1` (your headphones) and `B1` (the call)
   - **Hardware Out `A1`** → your headphones
4. In Zoom / Google Meet / Discord / Teams, pick **VoiceMeeter Output** as your **Microphone** and turn **OFF** aggressive noise suppression (Krisp / Meet noise cancellation / Zoom: enable *Original Sound for Musicians*).

---

## Converting Local MP4 Videos to Audio

Put `.mp4` meme videos inside `Video/` (ignored by Git) and run:

```bash
python scripts/extract-video-audio.py
```

Each video's AAC track is extracted losslessly into `local-sounds/clips/*.m4a` and registered in `local-sounds/manifest.json` (both gitignored). Re-running preserves any custom names, packs, tags, or volumes you already edited in `manifest.json`. The local dev server auto-loads them on the host PC only; they are **never** copied into `dist/` or exposed to unauthenticated LAN clients.

---

## Optional Folder `manifest.json` Format

When importing a folder of local clips via drag & drop or the **Folder** button, include a `manifest.json` array to auto-fill metadata and hotkeys:

```json
[
  {
    "file": "example-clip.mp3",
    "name": "Example Clip",
    "pack": "global",
    "emoji": "🎬",
    "tags": ["reaction", "stream"],
    "volume": 0.9,
    "cooldownMs": 500,
    "key": "Alt+Shift+Digit1"
  }
]
```

---

## OBS Browser Source Overlay

Click **OBS Overlay** in the header (or open `http://127.0.0.1:4173/overlay.html?preview=1`). Customize placement and fade time with query parameters:

- `pos`: `bottom-left` (default), `bottom-right`, `top-left`, `top-right`, `center`
- `ms`: display duration in milliseconds (`600`–`10000`, default `2200`)
- `preview=1`: shows a sample badge immediately while positioning in OBS

---

## Scripts

| Command | Description |
|---|---|
| `npm run dev` | Starts local dev server (`127.0.0.1:4173`) serving `web/`, `/shared/`, and loopback-only `/local-sounds/` |
| `npm run dev:lan` | Same server with PIN-protected Phone Remote enabled on local Wi-Fi |
| `npm run validate` | Validates `shared/sounds.json` (schema, unique IDs, licenses, CC-BY attribution, file sizes, synth presets) |
| `npm run sync` | Copies `shared/` into `web/shared/` (gitignored) |
| `npm run build` | Validates catalog and builds a clean static deploy folder in `dist/` |
| `npm test` | Runs Node unit tests (`tests/keys-and-validate.test.mjs`) |

> **Windows PowerShell tip:** If `npm.ps1` is blocked by execution policy, use `npm.cmd run <script>` or invoke `node scripts/<name>.mjs` directly.

---

## Deploy (Static Website)

Build the clean, copyright-free static site:

```bash
node scripts/validate-sounds.mjs
node scripts/sync-shared.mjs --dist
```

Deploy the `dist/` folder to **GitHub Pages**, **Netlify**, or **Vercel**. Local clips in `Video/` and `local-sounds/` are never included in `dist/`. *(Phone Remote requires running `dev-server.mjs --lan` locally on your PC.)*

---

## Project Structure

```text
meme-soundboard/
  shared/
    sounds.json           CC0 starter catalog (version 1)
    sounds/               normalized rights-cleared clips (empty by default)
    keys.js               physical event.code key matcher & formatter
    player.js             Web Audio engine (limiter, synth presets, setSinkId)
  web/
    index.html            main desktop/mobile soundboard UI
    style.css             responsive dark streamer styling
    store.js              localStorage settings + IndexedDB local audio store
    app.js                UI controller, imports, packs, SSE remote bridge
    overlay.html          transparent OBS Browser Source overlay
    remote.html           PIN-protected mobile Phone Remote deck
  scripts/
    dev-server.mjs        zero-dependency HTTP + SSE LAN dev server
    extract-video-audio.py pure-Python lossless MP4 -> M4A extractor
    validate-sounds.mjs   catalog schema, license & size validator
    sync-shared.mjs       syncs shared/ -> web/shared/ and builds dist/
  tests/
    keys-and-validate.test.mjs
  local-sounds/           gitignored personal audio clips + manifest.json
  Video/                  gitignored personal MP4 clips
  NOTICE.md               attributions for CC-BY / creator-permitted clips
  meme-soundboard-roadmap.md
```

---

## Roadmap & Attribution

- Full build plan (including Phase 7 Chrome Manifest V3 extension, Phase 8 PWA / Electron desktop global hotkeys, and Phase 9 optional backend): [meme-soundboard-roadmap.md](./meme-soundboard-roadmap.md)
- Licensing and CC-BY credits: [NOTICE.md](./NOTICE.md)
