# Meme Soundboard: Build Plan from Scratch

## 1. The product

Users browse safe built-in sounds (`Global`, `India`, `Nepal`, plus custom packs) **and** import their own local MP3s/sound packs for low-latency playback and hotkey triggers—built with **streamers** in mind.

**Core content rule:** the public site, GitHub repo, and Chrome Web Store listing **never** host copyrighted movie, game, song, or viral clip MP3s. Built-in packs ship only CC0, CC-BY, original recordings, or creator-permitted clips. Streamers load any personal clips locally into `IndexedDB` (or a `.gitignore`'d local folder).

**Order of building:** website, then Chrome extension, then PWA / desktop app. All platforms share the same sound catalog, validation logic, and key-binding logic.

| Platform | Where key bindings work | Tools |
|---|---|---|
| Website | Only while the tab is focused | HTML, CSS, ES modules (JS) |
| Chrome extension | On standard webpages while Chrome is focused (limited global combos via `chrome.commands`) | Manifest V3 |
| Desktop app | System-wide, even when minimised | Tauri or Electron |
| Mobile | Tap-first (no physical keys by default) | PWA first |

**v1 non-goals (keep scope small):** no user accounts, no backend/database, no native iOS/Android app, and no public community uploads yet.

---

## 2. Project structure & architecture

```text
meme-soundboard/
  shared/
    sounds.json           sound catalog (single source of truth)
    sounds/               normalized audio files (kebab-case filenames)
    keys.js               event.code normalization, matching & display labels
    player.js             Web Audio engine (cache, overlap/cut, gain, limiter)
  web/
    index.html
    style.css
    app.js                UI, tabs, search, local import (IndexedDB), bindings UI
    overlay.html          (Phase 6/8) optional OBS Browser Source popup overlay
    manifest.webmanifest  (Phase 8)
    sw.js                 (Phase 8)
  local-sounds/           .gitignore'd personal clips for local testing only
  extension/              (Phase 7: popup, content script, worker, offscreen)
  desktop/                (Phase 8: Tauri or Electron shell)
  scripts/
    validate-sounds.mjs   checks schema, IDs, missing files, licenses & sizes
    sync-shared.mjs       copies shared/ into web/, extension/ or dist/
  .gitignore              must ignore local-sounds/ so personal clips never push
  NOTICE.md               attributions for CC-BY & creator-permitted clips
```

> **Note:** Use native ES modules (`<script type="module">`)—no bundler is needed for v1. Because `shared/` sits outside `web/`, either serve the repo root during local development or run `scripts/sync-shared.mjs` before deploying `web/` / packaging `extension/` so relative paths never 404.

```mermaid
flowchart LR
  UI["UI Buttons / Search"] --> Matcher["keys.js (event.code)"]
  CS["Extension Content Script"] --> Matcher
  Matcher --> Resolver["Sound Resolver"]
  UI --> Resolver
  Resolver --> Catalog["shared/sounds.json"]
  Resolver --> IDB["IndexedDB (My Sounds)"]
  Resolver --> Engine["player.js (Web Audio API)"]
```

### `sounds.json` schema

Wrap the list with a `version` field so future schema changes stay backwards-compatible. Keep each `id` lowercase kebab-case matching its filename.

```json
{
  "version": 1,
  "sounds": [
    {
      "id": "air-horn",
      "name": "Air Horn",
      "pack": "global",
      "language": "en",
      "tags": ["horn", "loud", "mlg", "hype"],
      "emoji": "📣",
      "file": "sounds/air-horn.mp3",
      "durationMs": 2100,
      "volume": 0.9,
      "source": "https://example.com/original-source",
      "license": "CC0",
      "licenseUrl": "https://creativecommons.org/publicdomain/zero/1.0/",
      "attribution": ""
    }
  ]
}
```

* Use `tags` for Romanized Hindi/Nepali, Devanagari, and slang aliases so searches match regardless of spelling or script.
* Fill `attribution` whenever a license requires credit (e.g., CC-BY) and mirror it in `NOTICE.md`.

---

## 3. Audio & key-binding standards

| Area | Standard |
|---|---|
| Built-in format | **MP3** (works everywhere, incl. Safari/iOS; avoid Ogg Vorbis) |
| Built-in specs | Mono (stereo only if needed), 44.1 kHz, 96–128 kbps, ≤10–15 s, ≤500 KB |
| Loudness target | `-14` to `-16 LUFS`, true peak `≤ -1 dBTP` (Audacity or `ffmpeg loudnorm`) |
| Upload limits | MP3, WAV, or M4A (optional WebM/Ogg if decodable), ≤5 MB; verify by decoding |
| Default volume | 70–80% with a master `DynamicsCompressorNode` limiter to prevent clipping |
| Playback modes | `overlap` (default for spam), `restart` (cut same sound), `exclusive` (one at a time) |
| Key representation | Store physical `event.code` (`Alt+Shift+Digit1`), display friendly label (`Alt+Shift+1`) |
| Key safety rules | Ignore `event.repeat` and all editable targets (`input`, `textarea`, `select`, `contenteditable`); `Escape` cancels capture / stops all |

---

## 4. Phases

### Phase 0: Plan and setup *(~1 hr)*
- [ ] Pick a name and confirm v1 non-goals
- [ ] Install VS Code, Git, and Node.js
- [ ] Create a GitHub repository and folder skeleton (`shared/`, `web/`, `scripts/`)
- [ ] Sketch the main screen: search, pack tabs, sound grid, playback mode toggle, mute, volume, stop all

**Done when:** the folder structure and roadmap are pushed to GitHub.

### Phase 1: Play one sound + starter clips *(~1–2 hrs)*
- [ ] Grab 3–5 temporary CC0 clips to unblock Phases 2–4 before full curation
- [ ] Create `web/index.html` with one button loading a module script
- [ ] Play one file with `new Audio(file).play()` to prove audio works end-to-end

**Done when:** clicking the button plays a sound from a local server.

### Phase 2: Sound grid & Web Audio engine *(~1 day)*
- [ ] Run a local server (e.g., `npx serve .` or run `sync-shared.mjs` + `npx serve web`)
- [ ] Fetch `sounds.json` and render one button per sound using safe DOM APIs (`textContent`, never `innerHTML`)
- [ ] Implement `shared/player.js` with a clean source-resolver interface (URLs now, IndexedDB blobs in Phase 4)
- [ ] Upgrade playback from `new Audio()` to **Web Audio API**: `AudioContext`, cached `AudioBuffer`s, master `GainNode` (default 75%), and `DynamicsCompressorNode` limiter
- [ ] Add Stop All, mute, and playback mode toggle (`overlap` / `restart` / `exclusive`)
- [ ] Handle missing or failed audio files with a visible error state (no silent failures)

**Done when:** adding a sound only needs a file and a JSON entry, rapid repeated clicks play smoothly without clipping, and Stop All cuts active sounds immediately.

### Phase 3: Key bindings *(~1 day)*
- [ ] Build `shared/keys.js` to capture physical `event.code` + modifiers (handling `Cmd`/`Ctrl` and `AltGr` carefully) and format friendly labels
- [ ] Add "Set key" capture mode (`Escape` cancels; warn on reserved browser/OS combos)
- [ ] Save versioned bindings in `localStorage` with JSON export/import backup
- [ ] Handle duplicates, unbinding, `event.repeat` (held keys), global `Escape` panic/stop-all, and editable-element focus guards

**Done when:** `Alt+Shift+1` (even under non-Latin keyboard layouts) fires reliably, typing in the search box never triggers sounds, and bindings survive reload and export/import.

### Phase 4: Packs, search, favourites & local import (BYO Sounds) *(~1–2 days)*
- [ ] Tabs for Global, India, Nepal, Favourites, and My Sounds (plus user-created custom packs like `China` or `Stream Alerts`)
- [ ] Search across `name`, `tags` (Romanized + Devanagari/slang), and `language`
- [ ] Drag-and-drop **single MP3, multi-file, or whole folder import** stored locally in IndexedDB (validate type, size, **and** actual audio decoding)
- [ ] Support **local pack import/export** (`manifest.json` + audio files / `.zip`) so streamers can back up and reload their own packs in one click without hosting copyrighted clips
- [ ] Support rename, pack/tag label, per-sound volume trim, optional cooldown (anti-spam), preview, key binding, and delete
- [ ] Handle quota-exceeded and private-browsing storage errors cleanly; request `navigator.storage.persist()`

**Done when:** a corrupt/renamed file is rejected gracefully, a streamer can drop in a folder of local MP3s, assign them to any pack, play them after reload, and user-provided names cannot inject HTML.

### Phase 5: Collect & normalize safe built-in sounds *(~1–2 days)*
- [ ] Curate ~10 **rights-cleared** starter clips per pack (~30 total) — zero copyrighted game/movie/song rips
- [ ] Stick to **original recordings/parodies**, **verified CC0** (e.g., Freesound CC0, OpenGameArt, Kenney), **CC-BY** with credit, or **written creator permission** (e.g., Nepali/Indian comedy creators credited in `NOTICE.md`)
- [ ] Double-check redistribution rights (many "royalty-free" SFX licenses forbid standalone soundboard packs)
- [ ] Record `source`, `license`, `licenseUrl`, and `attribution` for every clip; update `NOTICE.md`
- [ ] Trim silence and batch-normalize to `-14` to `-16 LUFS` (`≤ -1 dBTP`) in Audacity or `ffmpeg`
- [ ] Add `local-sounds/` to `.gitignore` for personal test clips on your own machine
- [ ] Add and run `node scripts/validate-sounds.mjs` (schema, duplicate IDs, missing files, missing licenses, oversized files)

**Done when:** the validator passes with zero errors, `local-sounds/` is ignored by Git, and every shipped sound has verified redistribution rights.

### Phase 6: Polish, streamer extras, test & launch *(~1–2 days)*
- [ ] Responsive mobile layout with ≥44×44 px touch targets
- [ ] Optional **OBS Browser Source overlay** (`overlay.html` via `BroadcastChannel` / local page) that flashes the meme name/emoji when triggered on stream
- [ ] Accessibility pass: keyboard navigation, visible focus rings, ARIA labels on icon buttons, clear "playing" state, `prefers-reduced-motion`
- [ ] Test in Chrome, Firefox, Edge, and **Safari/iOS** (verify first-gesture `AudioContext` unlock, mute-switch behavior, and MP3 playback)
- [ ] Deploy via `sync-shared.mjs` to GitHub Pages, Netlify, or Vercel
- [ ] Watch 3–5 friends/streamers complete key tasks without help: find a sound, import a local MP3 folder, bind a key, stop mid-play, and play on mobile

**Done when:** anyone can use the live link across desktop and phone, Safari works, local pack import feels effortless, and major friend-test friction points are fixed.

### Phase 7: Chrome extension (Manifest V3) *(~2–4 days)*
- [ ] Package `shared/` and audio assets via `sync-shared.mjs`
- [ ] Add popup, content script, background service worker, and offscreen audio page (`reasons: ['AUDIO_PLAYBACK']`; single-instance limit; handle Chrome closing/recreating it)
- [ ] Support **`chrome.commands`** (works Chrome-wide without a normal webpage, capped at 4 suggested defaults) **plus** content-script `keydown` listeners (many custom combos; note blocked pages like `chrome://`, Web Store, PDFs, and some iframes)
- [ ] Enforce the editable-element guard and add a **per-site disable/mute toggle**
- [ ] Move bindings to `chrome.storage.local` (note `chrome.storage.sync` caps at 8 KB/item and 100 KB total; IndexedDB is separate from the website origin)
- [ ] Request minimal host permissions and publish to the Chrome Web Store with a privacy policy

**Done when:** a shortcut plays a sound on another website without triggering while typing in text fields, and per-site mute works.

### Phase 8: PWA & Desktop app *(~2–5 days)*
- [ ] **PWA:** add web manifest + service worker that precaches only the **app shell** (`index.html`, CSS, JS, `sounds.json`) and **caches audio clips on demand** with versioned cache cleanup
- [ ] **Desktop (if system-wide hotkeys are needed):** pick **Tauri** (tiny installer, low RAM, requires Rust) or **Electron** (pure JS/TS, larger bundle)
- [ ] Add tray icon, system-wide shortcut conflict handling (note Wayland limits on Linux), and optional **virtual microphone output** (VB-Cable / BlackHole / PipeWire-PulseAudio) for Discord, Zoom, and OBS

**Done when:** the PWA installs and replays cached sounds offline (and the desktop app triggers hotkeys globally if built).

### Phase 9: Later, only if people use it
- [ ] Accounts and synced bindings/settings
- [ ] Community uploads with review queue, abuse/audio-bombing limits, and a copyright/DMCA takedown process
- [ ] Shareable sound packs by link

A backend is only needed starting in this phase.

---

## 5. Main risks & mitigations

| Risk | What to do |
|---|---|
| Copyrighted clips & redistribution trap | Viral movie/social clips are rarely CC0, and many "free SFX" sites forbid redistributing standalone packs. Use originals/parodies, verified CC0/CC-BY, and let users import their own local files. |
| Shortcut clashes & layout bugs | Match physical `event.code`, suggest `Alt+Shift` combos, handle `Cmd`/`Ctrl` and `AltGr`, warn on reserved browser combos, and let users rebind everything. |
| Accidental playback on other sites | Ignore all editable elements (`input`, `textarea`, `select`, `contenteditable`), add a per-site mute toggle, and keep `Escape` as panic stop. |
| Browser autoplay & Safari unlock | Resume `AudioContext` on the first user gesture, stick to MP3, and test on real iOS Safari. |
| Ear-damaging volume / clipping | Normalize clips to `-14` to `-16 LUFS`, default master volume to 70–80%, and put a `DynamicsCompressorNode` limiter on the output. |
| Large files & free-tier bandwidth | Keep built-in clips short and compressed, lazy-load/cache on demand, and watch egress limits on GitHub Pages/Netlify/Vercel. |
| Data loss of uploads & bindings | Clearing site data wipes `localStorage` and IndexedDB—provide JSON export/import and call `navigator.storage.persist()`. |
| Search misses (transliteration/script) | Store Romanized Hindi/Nepali, Devanagari, and slang aliases in `tags`. |
| Extension store review friction | Avoid unnecessary `<all_urls>` requests, explain permissions clearly, and ship a clear privacy policy. |

---

## 6. First version checklist (v1)

Phases 0 to 6 deliver a complete, copyright-safe, streamer-ready first release: a fast, mobile-ready website with rights-cleared starter packs, drag-and-drop local MP3/folder/pack import, custom packs, search, backups, optional OBS overlay, and reliable key bindings—ready for launch when `validate-sounds.mjs` passes, `local-sounds/` is ignored in Git, Safari/iOS is verified, `NOTICE.md` is up to date, and a few friends/streamers have tested it.
