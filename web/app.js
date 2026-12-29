import {
  eventToCombo,
  findConflict,
  findSoundByCombo,
  formatCombo,
  isEditableTarget,
  isReservedCombo,
  isSingleKeyCombo,
  normalizeCombo,
} from './shared/keys.js';
import { SoundPlayer } from './shared/player.js';
import {
  arrayBufferToBase64,
  base64ToArrayBuffer,
  deleteUserSound,
  estimateStorage,
  listUserSounds,
  loadState,
  putUserSound,
  requestPersistentStorage,
  sanitizeId,
  saveState,
} from './store.js';

const MAX_UPLOAD_BYTES = 5 * 1024 * 1024; // 5 MB per clip
const MAX_PACK_BUNDLE_BYTES = 35 * 1024 * 1024; // 35 MB safety limit per .soundpack.json
const ALLOWED_EXT_RE = /\.(mp3|wav|m4a|ogg|webm|aac|flac)$/i;
const OVERLAY_CHANNEL_NAME = 'meme-soundboard-overlay';

const state = loadState();
let catalogPacks = [
  { id: 'global', name: 'Global', emoji: '🌍' },
  { id: 'india', name: 'India', emoji: '🇮🇳' },
  { id: 'nepal', name: 'Nepal', emoji: '🇳🇵' },
];
let catalogSounds = [];
let localFolderSounds = [];
let userSounds = [];
let activeTab = 'all';
let searchQuery = '';
let capturingForSoundId = null;
let editingSoundId = null;
const errorSoundIds = new Set();

const overlayChannel =
  typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel(OVERLAY_CHANNEL_NAME) : null;

// --- DOM references ---
const el = {
  packTabs: document.getElementById('pack-tabs'),
  soundGrid: document.getElementById('sound-grid'),
  resultsCount: document.getElementById('results-count'),
  emptyState: document.getElementById('empty-state'),
  emptyTitle: document.getElementById('empty-title'),
  emptyDesc: document.getElementById('empty-desc'),
  btnEmptyImport: document.getElementById('btn-empty-import'),
  btnEmptyReset: document.getElementById('btn-empty-reset'),
  searchInput: document.getElementById('search-input'),
  btnClearSearch: document.getElementById('btn-clear-search'),
  btnMute: document.getElementById('btn-mute'),
  volumeSlider: document.getElementById('volume-slider'),
  volumeLabel: document.getElementById('volume-label'),
  btnStopAll: document.getElementById('btn-stop-all'),
  modeButtons: [...document.querySelectorAll('.mode-btn')],
  captureBanner: document.getElementById('capture-banner'),
  captureText: document.getElementById('capture-text'),
  btnCancelCapture: document.getElementById('btn-cancel-capture'),
  dropOverlay: document.getElementById('drop-overlay'),
  storageStatus: document.getElementById('storage-status'),
  toasts: document.getElementById('toast-container'),

  // Topbar actions & hidden inputs
  btnImportFiles: document.getElementById('btn-import-files'),
  btnImportFolder: document.getElementById('btn-import-folder'),
  btnOpenPacks: document.getElementById('btn-open-packs'),
  btnOpenOutput: document.getElementById('btn-open-output'),
  outputDot: document.getElementById('output-dot'),
  btnOpenRemote: document.getElementById('btn-open-remote'),
  remoteDot: document.getElementById('remote-dot'),
  btnOpenOverlay: document.getElementById('btn-open-overlay'),
  btnAddPack: document.getElementById('btn-add-pack'),
  inputFiles: document.getElementById('input-files'),
  inputFolder: document.getElementById('input-folder'),
  inputBackupJson: document.getElementById('input-backup-json'),

  // Edit modal
  modalEdit: document.getElementById('modal-edit'),
  formEdit: document.getElementById('form-edit'),
  editTitle: document.getElementById('modal-edit-title'),
  editEmoji: document.getElementById('edit-emoji'),
  editName: document.getElementById('edit-name'),
  editPack: document.getElementById('edit-pack'),
  editLanguage: document.getElementById('edit-language'),
  editTags: document.getElementById('edit-tags'),
  editVolume: document.getElementById('edit-volume'),
  editVolumeVal: document.getElementById('edit-volume-val'),
  editCooldown: document.getElementById('edit-cooldown'),
  editHotkeyDisplay: document.getElementById('edit-hotkey-display'),
  btnEditSetKey: document.getElementById('btn-edit-set-key'),
  btnEditClearKey: document.getElementById('btn-edit-clear-key'),
  btnEditDelete: document.getElementById('btn-edit-delete'),
  editMetaNote: document.getElementById('edit-meta-note'),

  // New pack modal
  modalNewPack: document.getElementById('modal-new-pack'),
  formNewPack: document.getElementById('form-new-pack'),
  newPackEmoji: document.getElementById('new-pack-emoji'),
  newPackName: document.getElementById('new-pack-name'),

  // Packs & backup modal
  modalPacks: document.getElementById('modal-packs'),
  btnExportSettings: document.getElementById('btn-export-settings'),
  btnImportSettings: document.getElementById('btn-import-settings'),
  exportPackSelect: document.getElementById('export-pack-select'),
  btnExportPack: document.getElementById('btn-export-pack'),
  btnImportPack: document.getElementById('btn-import-pack'),
  customPacksList: document.getElementById('custom-packs-list'),

  // Audio Output modal
  modalOutput: document.getElementById('modal-output'),
  outputSupportNote: document.getElementById('output-support-note'),
  outputDeviceSelect: document.getElementById('output-device-select'),
  btnOutputUnlockNames: document.getElementById('btn-output-unlock-names'),
  btnOutputTest: document.getElementById('btn-output-test'),

  // Phone Remote modal
  modalRemote: document.getElementById('modal-remote'),
  remotePcAudioBadge: document.getElementById('remote-pc-audio-badge'),
  remoteClientsBadge: document.getElementById('remote-clients-badge'),
  remoteStatusNote: document.getElementById('remote-status-note'),
  remotePinBox: document.getElementById('remote-pin-box'),
  remotePinValue: document.getElementById('remote-pin-value'),
  remoteUrlInput: document.getElementById('remote-url-input'),
  btnCopyRemoteUrl: document.getElementById('btn-copy-remote-url'),
  btnOpenRemoteLocal: document.getElementById('btn-open-remote-local'),

  // OBS overlay modal
  modalOverlay: document.getElementById('modal-overlay'),
  toggleOverlay: document.getElementById('toggle-overlay'),
  overlayUrl: document.getElementById('overlay-url'),
  btnCopyOverlay: document.getElementById('btn-copy-overlay'),
  btnOpenOverlayTab: document.getElementById('btn-open-overlay-tab'),
  btnTestOverlay: document.getElementById('btn-test-overlay'),
};

// --- Player engine ---
const player = new SoundPlayer({
  masterVolume: state.settings.masterVolume,
  mode: state.settings.mode,
  muted: state.settings.muted,
  sinkId: state.settings.sinkId || '',
  resolveSource: async (sound) => {
    if (sound.origin === 'local') {
      if (!sound.audioData) throw new Error(`Local audio missing for "${sound.name}".`);
      return {
        arrayBuffer: sound.audioData,
        cacheKey: `local::${sound.id}::${sound.updatedAt || sound.createdAt || 0}`,
      };
    }
    if (sound.origin === 'local-file') {
      return {
        url: sound.url,
        cacheKey: `local-file::${sound.id}::${sound.url}`,
      };
    }
    if (sound.file) {
      return {
        url: `./shared/${sound.file}`,
        cacheKey: `catalog::${sound.id}::${sound.file}`,
      };
    }
    if (sound.synth) {
      return { synth: sound.synth };
    }
    return null;
  },
});

player.onChange((event, snapshot) => {
  if (event.type === 'play' && event.sound && state.settings.overlayEnabled && overlayChannel) {
    const packObj = getPackById(event.sound.pack);
    overlayChannel.postMessage({
      type: 'trigger',
      name: event.sound.name,
      emoji: event.sound.emoji || '🔊',
      pack: event.sound.origin === 'local' ? 'local' : event.sound.pack,
      packLabel: packObj ? `${packObj.emoji} ${packObj.name}` : 'My Sounds',
    });
  } else if (event.type === 'stop-all' && overlayChannel) {
    overlayChannel.postMessage({ type: 'stop-all' });
  } else if (event.type === 'cooldown') {
    toast(`Cooldown active (${Math.ceil(event.remainingMs / 100) / 10}s left)`, 'warning');
  } else if (event.type === 'sink-fallback') {
    state.settings.sinkId = '';
    persist();
    updateOutputIndicator();
    toast('Saved audio output device was disconnected — switched back to default.', 'warning');
  }
  syncPlayingClasses(snapshot.activeSoundIds);
  syncRemoteState(false);
  updateRemoteAudioBadge();
});

// --- Data helpers ---
function getAllPacks() {
  const seen = new Set();
  const out = [];
  for (const p of [...catalogPacks, ...state.customPacks]) {
    if (!seen.has(p.id)) {
      seen.add(p.id);
      out.push(p);
    }
  }
  return out;
}

function getPackById(id) {
  return getAllPacks().find((p) => p.id === id) || null;
}

function getAllSounds() {
  const builtIn = catalogSounds.map((s) => {
    const ov = state.soundOverrides[s.id] || {};
    return {
      ...s,
      origin: s.file ? 'file' : 'synth',
      volume: ov.volume !== undefined ? ov.volume : s.volume ?? 1,
      cooldownMs: ov.cooldownMs !== undefined ? ov.cooldownMs : s.cooldownMs ?? 0,
    };
  });
  const localFiles = localFolderSounds.map((s) => {
    const ov = state.soundOverrides[s.id] || {};
    return {
      ...s,
      origin: 'local-file',
      tags: Array.isArray(s.tags) ? s.tags : [],
      volume: ov.volume !== undefined ? ov.volume : s.volume ?? 1,
      cooldownMs: ov.cooldownMs !== undefined ? ov.cooldownMs : s.cooldownMs ?? 0,
    };
  });
  const local = userSounds.map((s) => ({
    ...s,
    origin: 'local',
    tags: Array.isArray(s.tags) ? s.tags : [],
    volume: s.volume ?? 1,
    cooldownMs: s.cooldownMs ?? 0,
  }));
  return [...localFiles, ...local, ...builtIn];
}

function getSoundById(id) {
  return getAllSounds().find((s) => s.id === id) || null;
}

function getFilteredSounds() {
  const all = getAllSounds();
  const q = searchQuery.trim().toLowerCase();

  return all.filter((s) => {
    if (activeTab === 'favourites' && !state.favourites.includes(s.id)) return false;
    if (activeTab === 'my-sounds' && s.origin !== 'local' && s.origin !== 'local-file') return false;
    if (
      activeTab !== 'all' &&
      activeTab !== 'favourites' &&
      activeTab !== 'my-sounds' &&
      s.pack !== activeTab
    ) {
      return false;
    }

    if (!q) return true;
    const haystack = [s.name, s.pack, s.language || '', ...(s.tags || [])]
      .join(' ')
      .toLowerCase();
    return haystack.includes(q);
  });
}

function persist() {
  state.settings.masterVolume = player.masterVolume;
  state.settings.mode = player.mode;
  state.settings.muted = player.muted;
  state.settings.sinkId = player.sinkId;
  saveState(state);
}

// --- Rendering (strictly safe DOM APIs, zero innerHTML) ---
function renderAll() {
  renderControls();
  renderPackTabs();
  renderGrid();
  updateOutputIndicator();
  syncRemoteState(true);
}

function renderControls() {
  el.volumeSlider.value = String(player.masterVolume);
  el.volumeLabel.textContent = player.muted
    ? 'Muted'
    : `${Math.round(player.masterVolume * 100)}%`;
  el.btnMute.textContent = player.muted || player.masterVolume === 0 ? '🔇' : '🔊';
  el.btnMute.setAttribute('aria-pressed', String(player.muted));
  for (const btn of el.modeButtons) {
    const active = btn.dataset.mode === player.mode;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
  }
  el.btnClearSearch.classList.toggle('hidden', !searchQuery);
}

function renderPackTabs() {
  const all = getAllSounds();
  const tabs = [
    { id: 'all', label: 'All', emoji: '🎛️', count: all.length },
    {
      id: 'favourites',
      label: 'Favourites',
      emoji: '⭐',
      count: all.filter((s) => state.favourites.includes(s.id)).length,
    },
    ...getAllPacks().map((p) => ({
      id: p.id,
      label: p.name,
      emoji: p.emoji || '📁',
      count: all.filter((s) => s.pack === p.id).length,
    })),
    {
      id: 'my-sounds',
      label: 'My Sounds',
      emoji: '📥',
      count: all.filter((s) => s.origin === 'local' || s.origin === 'local-file').length,
    },
  ];

  // Fallback if active custom pack was deleted.
  if (!tabs.some((t) => t.id === activeTab)) activeTab = 'all';

  el.packTabs.textContent = '';
  for (const tab of tabs) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.role = 'tab';
    btn.className = `pack-tab${tab.id === activeTab ? ' active' : ''}`;
    btn.setAttribute('aria-selected', String(tab.id === activeTab));

    const label = document.createElement('span');
    label.textContent = `${tab.emoji} ${tab.label}`;
    const count = document.createElement('span');
    count.className = 'tab-count';
    count.textContent = String(tab.count);

    btn.append(label, count);
    btn.addEventListener('click', () => {
      activeTab = tab.id;
      renderPackTabs();
      renderGrid();
    });
    el.packTabs.append(btn);
  }
}

function renderGrid() {
  const sounds = getFilteredSounds();
  const activeIds = new Set(player.getSnapshot().activeSoundIds);

  el.resultsCount.textContent = `${sounds.length} ${sounds.length === 1 ? 'sound' : 'sounds'}`;
  el.soundGrid.textContent = '';

  if (sounds.length === 0) {
    el.emptyState.classList.remove('hidden');
    if (searchQuery) {
      el.emptyTitle.textContent = `No match for "${searchQuery}"`;
      el.emptyDesc.textContent = 'Try another tag/script, or import your own MP3 for it.';
      el.btnEmptyReset.classList.remove('hidden');
    } else if (activeTab === 'favourites') {
      el.emptyTitle.textContent = 'No favourites yet';
      el.emptyDesc.textContent = 'Tap the ☆ icon on any sound pad to pin your go-to clips.';
      el.btnEmptyReset.classList.remove('hidden');
    } else {
      el.emptyTitle.textContent = 'No sounds in this pack yet';
      el.emptyDesc.textContent =
        'Drag & drop MP3/WAV/M4A files (or a whole folder) anywhere on this page to add local clips.';
      el.btnEmptyReset.classList.add('hidden');
    }
    return;
  }

  el.emptyState.classList.add('hidden');

  for (const sound of sounds) {
    el.soundGrid.append(buildSoundCard(sound, activeIds.has(sound.id)));
  }
}

function buildSoundCard(sound, isPlaying) {
  const card = document.createElement('article');
  card.className = 'sound-card';
  if (isPlaying) card.classList.add('playing');
  if (errorSoundIds.has(sound.id)) card.classList.add('error');
  card.dataset.soundId = sound.id;
  card.dataset.pack = sound.pack;
  card.dataset.origin = sound.origin === 'local-file' ? 'local' : sound.origin;

  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'sound-trigger';
  trigger.setAttribute('aria-label', `Play ${sound.name}`);

  const top = document.createElement('div');
  top.className = 'card-top';

  const emoji = document.createElement('span');
  emoji.className = 'sound-emoji';
  emoji.setAttribute('aria-hidden', 'true');
  emoji.textContent = sound.emoji || '🔊';

  const badge = document.createElement('span');
  badge.className = 'origin-badge';
  badge.textContent =
    sound.origin === 'local' || sound.origin === 'local-file'
      ? 'LOCAL'
      : sound.origin === 'file'
        ? 'CLIP'
        : 'SYNTH';

  top.append(emoji, badge);

  const name = document.createElement('div');
  name.className = 'sound-name';
  name.textContent = sound.name;

  const sub = document.createElement('div');
  sub.className = 'sound-sub';
  const packObj = getPackById(sound.pack);
  const packText = document.createElement('span');
  packText.textContent = packObj ? packObj.name : sound.pack;

  const dur = document.createElement('span');
  dur.textContent = formatDuration(sound.durationMs);
  sub.append(packText, dur);

  trigger.append(top, name, sub);
  trigger.addEventListener('click', () => triggerPlay(sound));

  // Footer: hotkey + fav + edit
  const footer = document.createElement('div');
  footer.className = 'card-footer';

  const combo = state.bindings[sound.id];
  const hotkeyBtn = document.createElement('button');
  hotkeyBtn.type = 'button';
  hotkeyBtn.className = `hotkey-btn${combo ? ' bound' : ''}`;
  hotkeyBtn.textContent = combo ? formatCombo(combo) : 'Set key';
  hotkeyBtn.title = combo
    ? `Bound to ${formatCombo(combo)} — click to change`
    : 'Click to assign a keyboard shortcut';
  hotkeyBtn.addEventListener('click', () => startKeyCapture(sound.id));

  const actions = document.createElement('div');
  actions.className = 'card-mini-actions';

  const isFav = state.favourites.includes(sound.id);
  const favBtn = document.createElement('button');
  favBtn.type = 'button';
  favBtn.className = `mini-btn${isFav ? ' fav-active' : ''}`;
  favBtn.textContent = isFav ? '★' : '☆';
  favBtn.setAttribute('aria-label', isFav ? `Unfavourite ${sound.name}` : `Favourite ${sound.name}`);
  favBtn.setAttribute('aria-pressed', String(isFav));
  favBtn.addEventListener('click', () => toggleFavourite(sound.id));

  const editBtn = document.createElement('button');
  editBtn.type = 'button';
  editBtn.className = 'mini-btn';
  editBtn.textContent = '⋯';
  editBtn.title = 'Edit sound, volume, cooldown, or delete';
  editBtn.setAttribute('aria-label', `Edit ${sound.name}`);
  editBtn.addEventListener('click', () => openEditModal(sound.id));

  actions.append(favBtn, editBtn);
  footer.append(hotkeyBtn, actions);
  card.append(trigger, footer);
  return card;
}

function syncPlayingClasses(activeSoundIds) {
  const active = new Set(activeSoundIds);
  for (const card of el.soundGrid.querySelectorAll('.sound-card')) {
    card.classList.toggle('playing', active.has(card.dataset.soundId));
  }
}

async function triggerPlay(sound) {
  try {
    errorSoundIds.delete(sound.id);
    await player.play(sound);
  } catch (err) {
    errorSoundIds.add(sound.id);
    renderGrid();
    toast(err.message || `Failed to play "${sound.name}".`, 'error');
  }
}

function toggleFavourite(soundId) {
  const idx = state.favourites.indexOf(soundId);
  if (idx >= 0) state.favourites.splice(idx, 1);
  else state.favourites.push(soundId);
  persist();
  renderPackTabs();
  renderGrid();
}

// --- Key bindings ---
function startKeyCapture(soundId) {
  const sound = getSoundById(soundId);
  if (!sound) return;
  capturingForSoundId = soundId;
  el.captureText.textContent = `Press a shortcut for "${sound.name}"… (Esc cancels)`;
  el.captureBanner.classList.remove('hidden');
}

function cancelKeyCapture() {
  capturingForSoundId = null;
  el.captureBanner.classList.add('hidden');
}

function applyKeyBinding(soundId, combo) {
  const normalized = normalizeCombo(combo);
  const sound = getSoundById(soundId);
  if (!sound) return;

  const conflictId = findConflict(state.bindings, normalized, soundId);
  if (conflictId) {
    const other = getSoundById(conflictId);
    const otherName = other ? other.name : conflictId;
    const ok = window.confirm(
      `${formatCombo(normalized)} is already bound to "${otherName}". Move it to "${sound.name}"?`
    );
    if (!ok) return;
    delete state.bindings[conflictId];
  }

  state.bindings[soundId] = normalized;
  persist();

  if (isReservedCombo(normalized)) {
    toast(
      `Bound ${formatCombo(normalized)} (warning: browser/OS may reserve this combo — Alt+Shift keys work best).`,
      'warning'
    );
  } else if (isSingleKeyCombo(normalized)) {
    toast(
      `Bound ${formatCombo(normalized)} (tip: single keys may trigger easily; Alt+Shift combos are safer).`,
      'warning'
    );
  } else {
    toast(`Bound "${sound.name}" to ${formatCombo(normalized)}`, 'success');
  }

  if (editingSoundId === soundId) {
    el.editHotkeyDisplay.textContent = formatCombo(normalized);
  }
  renderGrid();
}

window.addEventListener(
  'keydown',
  (event) => {
    // Capture mode takes priority over everything.
    if (capturingForSoundId) {
      if (event.code === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        cancelKeyCapture();
        return;
      }
      const combo = eventToCombo(event);
      if (!combo) return; // Ignore bare modifier press.
      event.preventDefault();
      event.stopPropagation();
      const targetSoundId = capturingForSoundId;
      cancelKeyCapture();
      applyKeyBinding(targetSoundId, combo);
      return;
    }

    // Ignore shortcuts while typing in any input/editable area or while a modal is open.
    if (event.code === 'Escape') {
      if (document.querySelector('dialog[open]')) return;
      if (player.getSnapshot().activeCount > 0) {
        event.preventDefault();
        player.stopAll();
        toast('Stopped all sounds');
      }
      return;
    }

    if (document.querySelector('dialog[open]')) return;
    if (event.repeat) return;
    if (isEditableTarget(event.target)) return;

    const combo = eventToCombo(event);
    if (!combo) return;
    const soundId = findSoundByCombo(state.bindings, combo);
    if (!soundId) return;

    const sound = getSoundById(soundId);
    if (!sound) return;
    event.preventDefault();
    triggerPlay(sound);
  },
  { capture: true }
);

// --- Import & validation (single, multi, folder + manifest.json, .soundpack.json) ---
async function handleFilesList(files) {
  if (!files || files.length === 0) return;

  // Check if a .soundpack.json bundle was selected.
  const bundleFiles = files.filter((f) => f.name.toLowerCase().endsWith('.soundpack.json'));
  for (const bundle of bundleFiles) {
    await importPackBundle(bundle);
  }

  // Check optional manifest.json for folder imports.
  let manifestMap = new Map();
  const manifestFile = files.find((f) => f.name.toLowerCase() === 'manifest.json');
  if (manifestFile) {
    try {
      const parsed = JSON.parse(await manifestFile.text());
      const entries = Array.isArray(parsed) ? parsed : parsed.sounds;
      if (Array.isArray(entries)) {
        for (const item of entries) {
          if (item && typeof item.file === 'string') {
            manifestMap.set(item.file.toLowerCase(), item);
          }
        }
      }
    } catch {
      toast('Skipped invalid manifest.json (importing audio files anyway).', 'warning');
    }
  }

  const audioFiles = files.filter(
    (f) =>
      !f.name.toLowerCase().endsWith('.soundpack.json') &&
      f.name.toLowerCase() !== 'manifest.json' &&
      (f.type.startsWith('audio/') || ALLOWED_EXT_RE.test(f.name))
  );

  if (audioFiles.length === 0 && bundleFiles.length === 0) {
    toast('No supported audio files found (MP3, WAV, M4A, OGG, WebM).', 'warning');
    return;
  }

  const defaultPack =
    ['all', 'favourites', 'my-sounds'].includes(activeTab) ? 'global' : activeTab;

  let imported = 0;
  let failed = 0;

  for (const file of audioFiles) {
    if (file.size > MAX_UPLOAD_BYTES) {
      toast(`Skipped "${file.name}" — over 5 MB limit.`, 'warning');
      failed++;
      continue;
    }

    try {
      const buffer = await file.arrayBuffer();
      const meta = await player.decodeCheck(buffer); // Rejects corrupt / renamed non-audio files.
      const manifestEntry = manifestMap.get(file.name.toLowerCase()) || null;

      const cleanBaseName = file.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim();
      const displayName = String(manifestEntry?.name || cleanBaseName || 'Imported Sound')
        .trim()
        .slice(0, 60);

      const packId = ensurePackExists(manifestEntry?.pack || defaultPack);
      const id = createUniqueUserSoundId(manifestEntry?.id || displayName);

      const record = {
        id,
        name: displayName,
        pack: packId,
        language: typeof manifestEntry?.language === 'string' ? manifestEntry.language.slice(0, 8) : '',
        tags: normalizeTags(manifestEntry?.tags),
        emoji:
          typeof manifestEntry?.emoji === 'string' && manifestEntry.emoji.trim()
            ? manifestEntry.emoji.trim().slice(0, 4)
            : '🎧',
        durationMs: meta.durationMs,
        volume:
          typeof manifestEntry?.volume === 'number'
            ? clamp(manifestEntry.volume, 0.1, 2)
            : 1,
        cooldownMs:
          typeof manifestEntry?.cooldownMs === 'number'
            ? Math.max(0, Math.round(manifestEntry.cooldownMs))
            : 0,
        mimeType: file.type || 'audio/mpeg',
        fileName: file.name,
        size: file.size,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        audioData: buffer,
      };

      await putUserSound(record);
      userSounds.push(record);

      if (typeof manifestEntry?.key === 'string' && manifestEntry.key.trim()) {
        state.bindings[record.id] = normalizeCombo(manifestEntry.key);
      }

      imported++;
    } catch (err) {
      failed++;
      console.warn(`Failed to import ${file.name}:`, err);
      toast(`Rejected "${file.name}": ${err.message || 'not a valid audio file'}`, 'error');
    }
  }

  if (imported > 0) {
    persist();
    renderPackTabs();
    renderGrid();
    refreshStorageStatus();
    syncRemoteState(true);
    toast(
      `Imported ${imported} ${imported === 1 ? 'sound' : 'sounds'} locally${failed ? ` (${failed} skipped)` : ''}.`,
      'success'
    );
  }
}

async function importPackBundle(file) {
  if (file.size > MAX_PACK_BUNDLE_BYTES) {
    toast(`Pack file "${file.name}" exceeds the 35 MB safety limit.`, 'error');
    return;
  }
  try {
    const parsed = JSON.parse(await file.text());
    if (parsed?.format !== 'meme-soundboard-pack' || !Array.isArray(parsed.sounds)) {
      throw new Error('Unrecognized .soundpack.json format.');
    }

    const packId = ensurePackExists(
      parsed.pack?.id || parsed.pack?.name || 'custom-pack',
      parsed.pack?.name,
      parsed.pack?.emoji
    );

    let count = 0;
    for (const s of parsed.sounds) {
      if (!s || typeof s.audioBase64 !== 'string' || typeof s.name !== 'string') continue;
      const buffer = base64ToArrayBuffer(s.audioBase64);
      if (buffer.byteLength > MAX_UPLOAD_BYTES) continue;
      const meta = await player.decodeCheck(buffer);
      const id = createUniqueUserSoundId(s.id || s.name);

      const record = {
        id,
        name: s.name.trim().slice(0, 60),
        pack: packId,
        language: typeof s.language === 'string' ? s.language.slice(0, 8) : '',
        tags: normalizeTags(s.tags),
        emoji: typeof s.emoji === 'string' && s.emoji.trim() ? s.emoji.trim().slice(0, 4) : '🎧',
        durationMs: meta.durationMs,
        volume: typeof s.volume === 'number' ? clamp(s.volume, 0.1, 2) : 1,
        cooldownMs: typeof s.cooldownMs === 'number' ? Math.max(0, Math.round(s.cooldownMs)) : 0,
        mimeType: typeof s.mimeType === 'string' ? s.mimeType : 'audio/mpeg',
        fileName: typeof s.fileName === 'string' ? s.fileName : `${id}.mp3`,
        size: buffer.byteLength,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        audioData: buffer,
      };
      await putUserSound(record);
      userSounds.push(record);

      if (typeof s.key === 'string' && s.key.trim()) {
        state.bindings[record.id] = normalizeCombo(s.key);
      }
      count++;
    }

    persist();
    activeTab = packId;
    renderPackTabs();
    renderGrid();
    refreshStorageStatus();
    syncRemoteState(true);
    toast(`Imported pack "${getPackById(packId)?.name || packId}" (${count} sounds).`, 'success');
  } catch (err) {
    toast(`Pack import failed: ${err.message}`, 'error');
  }
}

function ensurePackExists(rawPackId, rawName, rawEmoji) {
  const id = sanitizeId(rawPackId) || 'global';
  if (getPackById(id)) return id;
  const name = (rawName || rawPackId || id).trim().slice(0, 32);
  const emoji = (rawEmoji || '📁').trim().slice(0, 4);
  state.customPacks.push({ id, name, emoji });
  return id;
}

function createUniqueUserSoundId(seed) {
  const base = sanitizeId(seed) || 'sound';
  const existing = new Set([...catalogSounds.map((s) => s.id), ...userSounds.map((s) => s.id)]);
  if (!existing.has(base)) return `u-${base}`;
  let i = 2;
  while (existing.has(`u-${base}-${i}`)) i++;
  return `u-${base}-${i}`;
}

function normalizeTags(input) {
  if (Array.isArray(input)) {
    return input.map((t) => String(t).trim()).filter(Boolean).slice(0, 20);
  }
  if (typeof input === 'string') {
    return input
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean)
      .slice(0, 20);
  }
  return [];
}

// --- Edit Modal ---
function openEditModal(soundId) {
  const sound = getSoundById(soundId);
  if (!sound) return;
  editingSoundId = soundId;

  const isLocal = sound.origin === 'local';
  el.editTitle.textContent = isLocal ? 'Edit Local Sound' : 'Sound Settings (Built-in)';
  el.editEmoji.value = sound.emoji || '🔊';
  el.editName.value = sound.name;
  el.editLanguage.value = sound.language || '';
  el.editTags.value = (sound.tags || []).join(', ');
  el.editVolume.value = String(sound.volume ?? 1);
  el.editVolumeVal.textContent = `${Math.round((sound.volume ?? 1) * 100)}%`;
  el.editCooldown.value = String(sound.cooldownMs ?? 0);

  el.editPack.textContent = '';
  for (const p of getAllPacks()) {
    const opt = document.createElement('option');
    opt.value = p.id;
    opt.textContent = `${p.emoji} ${p.name}`;
    if (p.id === sound.pack) opt.selected = true;
    el.editPack.append(opt);
  }

  // Built-in catalog metadata stays read-only (volume, cooldown, and hotkey are editable).
  el.editEmoji.disabled = !isLocal;
  el.editName.disabled = !isLocal;
  el.editPack.disabled = !isLocal;
  el.editLanguage.disabled = !isLocal;
  el.editTags.disabled = !isLocal;
  el.btnEditDelete.classList.toggle('hidden', !isLocal);

  const bound = state.bindings[soundId];
  el.editHotkeyDisplay.textContent = bound ? formatCombo(bound) : 'Unbound';
  el.editMetaNote.textContent = isLocal
    ? `Stored locally in IndexedDB · ${sound.fileName || 'audio'} (${formatBytes(sound.size || 0)})`
    : sound.origin === 'local-file'
      ? `Local file from local-sounds/clips/ (gitignored, not deployed) · ${sound.sourceFile || sound.file}`
      : `License: ${sound.license || 'Unknown'} · Source: ${sound.source || 'Built-in'}`;

  el.modalEdit.showModal();
}

el.editVolume.addEventListener('input', () => {
  el.editVolumeVal.textContent = `${Math.round(Number(el.editVolume.value) * 100)}%`;
});

el.formEdit.addEventListener('submit', async (event) => {
  event.preventDefault();
  const sound = getSoundById(editingSoundId);
  if (!sound) return;

  const volume = clamp(Number(el.editVolume.value) || 1, 0.1, 2);
  const cooldownMs = Math.max(0, Math.min(60000, Math.round(Number(el.editCooldown.value) || 0)));

  if (sound.origin === 'local') {
    const target = userSounds.find((s) => s.id === sound.id);
    if (target) {
      target.name = el.editName.value.trim().slice(0, 60) || target.name;
      target.emoji = el.editEmoji.value.trim().slice(0, 4) || '🎧';
      target.pack = el.editPack.value || target.pack;
      target.language = el.editLanguage.value.trim().slice(0, 8);
      target.tags = normalizeTags(el.editTags.value);
      target.volume = volume;
      target.cooldownMs = cooldownMs;
      target.updatedAt = Date.now();
      try {
        await putUserSound(target);
      } catch (err) {
        toast(err.message, 'error');
        return;
      }
    }
  } else {
    state.soundOverrides[sound.id] = { volume, cooldownMs };
  }

  persist();
  el.modalEdit.close();
  renderPackTabs();
  renderGrid();
  syncRemoteState(true);
  toast(`Saved "${sound.name}".`, 'success');
});

el.btnEditSetKey.addEventListener('click', () => {
  if (!editingSoundId) return;
  el.modalEdit.close();
  startKeyCapture(editingSoundId);
});

el.btnEditClearKey.addEventListener('click', () => {
  if (!editingSoundId) return;
  delete state.bindings[editingSoundId];
  persist();
  el.editHotkeyDisplay.textContent = 'Unbound';
  renderGrid();
});

el.btnEditDelete.addEventListener('click', async () => {
  if (!editingSoundId) return;
  const sound = userSounds.find((s) => s.id === editingSoundId);
  if (!sound) return;
  if (!window.confirm(`Delete local sound "${sound.name}" from this browser?`)) return;

  try {
    player.stopSound(sound.id);
    player.invalidateCache(sound.id);
    await deleteUserSound(sound.id);
    userSounds = userSounds.filter((s) => s.id !== sound.id);
    delete state.bindings[sound.id];
    state.favourites = state.favourites.filter((id) => id !== sound.id);
    persist();
    el.modalEdit.close();
    renderPackTabs();
    renderGrid();
    refreshStorageStatus();
    syncRemoteState(true);
    toast(`Deleted "${sound.name}".`);
  } catch (err) {
    toast(err.message, 'error');
  }
});

// --- New Pack Modal ---
el.btnAddPack.addEventListener('click', () => {
  el.newPackName.value = '';
  el.newPackEmoji.value = '🎮';
  el.modalNewPack.showModal();
  el.newPackName.focus();
});

el.formNewPack.addEventListener('submit', (event) => {
  event.preventDefault();
  const name = el.newPackName.value.trim().slice(0, 32);
  const emoji = el.newPackEmoji.value.trim().slice(0, 4) || '📁';
  const id = sanitizeId(name);
  if (!id) {
    toast('Enter a pack name with at least one letter or number.', 'warning');
    return;
  }
  if (getPackById(id)) {
    toast(`Pack "${name}" already exists.`, 'warning');
    return;
  }
  state.customPacks.push({ id, name, emoji });
  persist();
  activeTab = id;
  el.modalNewPack.close();
  renderPackTabs();
  renderGrid();
  toast(`Created pack "${emoji} ${name}".`, 'success');
});

// --- Packs & Backup Modal ---
function openPacksModal() {
  el.exportPackSelect.textContent = '';
  const localPackIds = new Set(userSounds.map((s) => s.pack));
  const allOpt = document.createElement('option');
  allOpt.value = '__all__';
  allOpt.textContent = `All Local Sounds (${userSounds.length})`;
  el.exportPackSelect.append(allOpt);
  for (const p of getAllPacks()) {
    if (!localPackIds.has(p.id)) continue;
    const count = userSounds.filter((s) => s.pack === p.id).length;
    const opt = document.createElement('option');
    opt.value = p.id;
    opt.textContent = `${p.emoji} ${p.name} (${count})`;
    el.exportPackSelect.append(opt);
  }

  el.customPacksList.textContent = '';
  if (state.customPacks.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'meta-note';
    empty.textContent = 'No custom packs yet. Click "＋ New Pack" to add China, Stream Alerts, etc.';
    el.customPacksList.append(empty);
  } else {
    for (const pack of state.customPacks) {
      const row = document.createElement('div');
      row.className = 'custom-pack-item';
      const label = document.createElement('span');
      label.textContent = `${pack.emoji} ${pack.name}`;
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'btn btn-sm btn-ghost';
      del.textContent = 'Remove';
      del.addEventListener('click', async () => {
        const affected = userSounds.filter((s) => s.pack === pack.id);
        for (const s of affected) {
          s.pack = 'global';
          await putUserSound(s);
        }
        state.customPacks = state.customPacks.filter((p) => p.id !== pack.id);
        persist();
        openPacksModal();
        renderPackTabs();
        renderGrid();
        toast(
          affected.length
            ? `Removed "${pack.name}" (moved ${affected.length} sounds to Global).`
            : `Removed "${pack.name}".`
        );
      });
      row.append(label, del);
      el.customPacksList.append(row);
    }
  }

  el.modalPacks.showModal();
}

el.btnOpenPacks.addEventListener('click', openPacksModal);

el.btnExportSettings.addEventListener('click', () => {
  const payload = {
    format: 'meme-soundboard-settings',
    version: 1,
    exportedAt: new Date().toISOString(),
    ...state,
  };
  downloadJson(payload, 'meme-soundboard-bindings.json');
  toast('Exported bindings & settings JSON.', 'success');
});

el.btnImportSettings.addEventListener('click', () => el.inputBackupJson.click());

el.inputBackupJson.addEventListener('change', async () => {
  const file = el.inputBackupJson.files?.[0];
  el.inputBackupJson.value = '';
  if (!file) return;
  try {
    const parsed = JSON.parse(await file.text());
    if (parsed?.format && parsed.format !== 'meme-soundboard-settings') {
      throw new Error('Not a bindings backup file.');
    }
    if (parsed.bindings && typeof parsed.bindings === 'object') {
      state.bindings = { ...state.bindings, ...parsed.bindings };
    }
    if (Array.isArray(parsed.favourites)) {
      state.favourites = [...new Set([...state.favourites, ...parsed.favourites])];
    }
    if (Array.isArray(parsed.customPacks)) {
      for (const p of parsed.customPacks) {
        if (p?.name) ensurePackExists(p.id || p.name, p.name, p.emoji);
      }
    }
    if (parsed.soundOverrides && typeof parsed.soundOverrides === 'object') {
      state.soundOverrides = { ...state.soundOverrides, ...parsed.soundOverrides };
    }
    if (parsed.settings) {
      if (typeof parsed.settings.masterVolume === 'number') {
        player.setVolume(parsed.settings.masterVolume);
      }
      if (parsed.settings.mode) player.setMode(parsed.settings.mode);
      if (typeof parsed.settings.muted === 'boolean') player.setMuted(parsed.settings.muted);
    }
    persist();
    renderAll();
    toast('Imported bindings & settings.', 'success');
  } catch (err) {
    toast(`Could not import backup: ${err.message}`, 'error');
  }
});

el.btnExportPack.addEventListener('click', () => {
  const choice = el.exportPackSelect.value;
  const targets =
    choice === '__all__' ? userSounds : userSounds.filter((s) => s.pack === choice);
  if (targets.length === 0) {
    toast('No local imported sounds in that pack to export.', 'warning');
    return;
  }

  const packObj =
    choice === '__all__'
      ? { id: 'my-imported-pack', name: 'My Imported Pack', emoji: '📦' }
      : getPackById(choice) || { id: choice, name: choice, emoji: '📦' };

  const payload = {
    format: 'meme-soundboard-pack',
    version: 1,
    exportedAt: new Date().toISOString(),
    pack: packObj,
    sounds: targets.map((s) => ({
      id: s.id,
      name: s.name,
      language: s.language || '',
      tags: s.tags || [],
      emoji: s.emoji || '🎧',
      volume: s.volume ?? 1,
      cooldownMs: s.cooldownMs ?? 0,
      mimeType: s.mimeType || 'audio/mpeg',
      fileName: s.fileName || `${s.id}.mp3`,
      key: state.bindings[s.id] || '',
      audioBase64: arrayBufferToBase64(s.audioData),
    })),
  };

  downloadJson(payload, `${packObj.id}.soundpack.json`);
  toast(`Exported ${targets.length} local sounds to ${packObj.id}.soundpack.json`, 'success');
});

el.btnImportPack.addEventListener('click', () => el.inputFiles.click());

// --- Audio Output Device Picker (setSinkId) ---
function updateOutputIndicator() {
  el.outputDot.classList.toggle('hidden', !player.sinkId);
}

async function populateOutputDevices() {
  const supported = SoundPlayer.isSinkSelectionSupported();
  el.outputDeviceSelect.disabled = !supported;
  el.btnOutputUnlockNames.disabled = !supported;

  if (!supported) {
    el.outputSupportNote.textContent =
      'This browser does not support direct AudioContext output routing. Use Chrome/Edge, or route this browser via Windows Settings → System → Sound → Volume mixer.';
    el.outputDeviceSelect.textContent = '';
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent = 'Browser default output';
    el.outputDeviceSelect.append(opt);
    return;
  }

  el.outputSupportNote.textContent =
    'Select your speakers or "CABLE Input (VB-Audio Virtual Cable)" to send meme audio straight into your call.';

  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const outputs = devices.filter((d) => d.kind === 'audiooutput');
    el.outputDeviceSelect.textContent = '';

    const defOpt = document.createElement('option');
    defOpt.value = '';
    defOpt.textContent = 'System Default Output';
    el.outputDeviceSelect.append(defOpt);

    let hasLabels = false;
    outputs.forEach((d, idx) => {
      if (d.deviceId === 'default' || d.deviceId === 'communications') return;
      if (d.label) hasLabels = true;
      const opt = document.createElement('option');
      opt.value = d.deviceId;
      opt.textContent = d.label || `Audio Output ${idx + 1} (click Show Device Names)`;
      if (d.deviceId === player.sinkId) opt.selected = true;
      el.outputDeviceSelect.append(opt);
    });

    el.btnOutputUnlockNames.classList.toggle('hidden', hasLabels);
  } catch (err) {
    el.outputSupportNote.textContent = `Could not list audio devices: ${err.message}`;
  }
}

el.btnOpenOutput.addEventListener('click', async () => {
  await populateOutputDevices();
  el.modalOutput.showModal();
});

el.outputDeviceSelect.addEventListener('change', async () => {
  try {
    await player.setSinkId(el.outputDeviceSelect.value);
    persist();
    updateOutputIndicator();
    const label = el.outputDeviceSelect.selectedOptions[0]?.textContent || 'default';
    toast(`Audio output set to: ${label}`, 'success');
  } catch (err) {
    toast(err.message, 'error');
  }
});

el.btnOutputUnlockNames.addEventListener('click', async () => {
  try {
    // Requesting & immediately releasing mic permission unlocks output device labels in Chromium.
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    for (const track of stream.getTracks()) track.stop();
    await populateOutputDevices();
    toast('Device names unlocked.', 'success');
  } catch {
    toast('Permission denied — device labels stay hidden until allowed.', 'warning');
  }
});

el.btnOutputTest.addEventListener('click', async () => {
  const chime = getSoundById('victory-chime') || getAllSounds()[0];
  if (chime) await triggerPlay(chime);
});

if (navigator.mediaDevices?.addEventListener) {
  navigator.mediaDevices.addEventListener('devicechange', () => {
    if (el.modalOutput.open) populateOutputDevices();
  });
}

// --- Phone Remote Bridge (localhost SSE only; silent on static deploys) ---
const isLoopbackHost =
  location.hostname === '127.0.0.1' ||
  location.hostname === 'localhost' ||
  location.hostname === '[::1]';

let remoteConnectedCount = 0;
let remoteSyncTimer = null;
let pcEvents = null;

function updateRemoteAudioBadge() {
  const unlocked = player.ctx?.state === 'running';
  el.remotePcAudioBadge.textContent = unlocked
    ? 'PC Audio: Unlocked ✓'
    : 'PC Audio: click a pad once';
}

function buildRemoteCatalogPayload() {
  return {
    packs: getAllPacks(),
    sounds: getAllSounds().map((s) => ({
      id: s.id,
      name: s.name,
      pack: s.pack,
      emoji: s.emoji || '🔊',
      language: s.language || '',
      tags: Array.isArray(s.tags) ? s.tags : [],
      durationMs: s.durationMs || 0,
      origin: s.origin,
    })),
  };
}

function syncRemoteState(includeCatalog = false) {
  if (!isLoopbackHost || !pcEvents) return;
  if (remoteSyncTimer) clearTimeout(remoteSyncTimer);
  remoteSyncTimer = setTimeout(async () => {
    try {
      const payload = { state: player.getSnapshot() };
      if (includeCatalog) payload.catalog = buildRemoteCatalogPayload();
      await fetch('./api/remote/catalog', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
    } catch {
      // Dev server stopped or offline.
    }
  }, includeCatalog ? 120 : 40);
}

function startRemoteBridge() {
  if (!isLoopbackHost || typeof EventSource === 'undefined') return;
  pcEvents = new EventSource('./api/events');
  pcEvents.onopen = () => syncRemoteState(true);
  pcEvents.addEventListener('clients', (ev) => {
    try {
      const info = JSON.parse(ev.data);
      remoteConnectedCount = Number(info.remoteClients) || 0;
      el.remoteDot.classList.toggle('hidden', remoteConnectedCount === 0);
      el.remoteClientsBadge.textContent = `Phones: ${remoteConnectedCount}`;
    } catch {}
  });
  pcEvents.addEventListener('command', async (ev) => {
    let cmd;
    try {
      cmd = JSON.parse(ev.data);
    } catch {
      return;
    }
    if (!cmd || typeof cmd !== 'object') return;
    if (cmd.type === 'play') {
      const sound = getSoundById(cmd.soundId);
      if (sound) await triggerPlay(sound);
    } else if (cmd.type === 'stop-all') {
      player.stopAll();
    } else if (cmd.type === 'set-mute') {
      player.setMuted(Boolean(cmd.muted));
      persist();
      renderControls();
    } else if (cmd.type === 'set-volume') {
      player.setVolume(Number(cmd.volume));
      if (player.muted && Number(cmd.volume) > 0) player.setMuted(false);
      persist();
      renderControls();
    } else if (cmd.type === 'set-mode') {
      player.setMode(cmd.mode);
      persist();
      renderControls();
    }
    syncRemoteState(false);
  });
}

el.btnOpenRemote.addEventListener('click', async () => {
  updateRemoteAudioBadge();
  el.modalRemote.showModal();
  if (!isLoopbackHost) {
    el.remotePinBox.classList.add('hidden');
    el.remoteStatusNote.textContent =
      'Phone Remote requires running the local server on your PC: node scripts/dev-server.mjs --lan';
    return;
  }
  try {
    const res = await fetch('./api/remote/info');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const info = await res.json();
    el.remoteClientsBadge.textContent = `Phones: ${info.remoteClients || 0}`;
    el.remotePinValue.textContent = info.token;
    el.remotePinBox.classList.remove('hidden');

    if (info.lanEnabled && Array.isArray(info.urls) && info.urls.length > 0) {
      el.remoteStatusNote.textContent =
        'LAN mode is ON. Make sure your phone is on the same Wi-Fi, then open this link on your phone:';
      el.remoteUrlInput.value = info.urls[0].url;
    } else {
      el.remoteStatusNote.textContent =
        'LAN mode is currently OFF (loopback only). Start with "node scripts/dev-server.mjs --lan" to connect from your phone.';
      el.remoteUrlInput.value = info.localRemoteUrl;
    }
  } catch {
    el.remotePinBox.classList.add('hidden');
    el.remoteStatusNote.textContent =
      'Could not reach local remote API. Start with "node scripts/dev-server.mjs --lan".';
  }
});

el.btnCopyRemoteUrl.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(el.remoteUrlInput.value);
    toast('Copied Phone Remote link!', 'success');
  } catch {
    el.remoteUrlInput.select();
    toast('Select and copy the link above.', 'warning');
  }
});

el.btnOpenRemoteLocal.addEventListener('click', () => {
  const token = el.remotePinValue.textContent.trim();
  window.open(`./remote.html?token=${encodeURIComponent(token)}`, 'meme-soundboard-remote', 'noopener');
});

// --- OBS Overlay Modal ---
el.btnOpenOverlay.addEventListener('click', () => {
  const url = new URL('./overlay.html', location.href).href;
  el.overlayUrl.value = url;
  el.toggleOverlay.checked = state.settings.overlayEnabled;
  el.modalOverlay.showModal();
});

el.toggleOverlay.addEventListener('change', () => {
  state.settings.overlayEnabled = el.toggleOverlay.checked;
  persist();
});

el.btnCopyOverlay.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(el.overlayUrl.value);
    toast('Copied overlay URL.', 'success');
  } catch {
    el.overlayUrl.select();
    toast('Select and copy the URL above.', 'warning');
  }
});

el.btnOpenOverlayTab.addEventListener('click', () => {
  window.open('./overlay.html?preview=1', 'meme-soundboard-overlay', 'noopener');
});

el.btnTestOverlay.addEventListener('click', () => {
  if (!overlayChannel) {
    toast('BroadcastChannel is not supported in this browser.', 'warning');
    return;
  }
  overlayChannel.postMessage({
    type: 'trigger',
    emoji: '🔥',
    name: 'Test Meme Trigger!',
    pack: 'india',
    packLabel: '🇮🇳 Stream Test',
  });
  toast('Sent test pop to overlay.');
});

// --- Drag & drop (files & folders) ---
let dragDepth = 0;

window.addEventListener('dragenter', (event) => {
  if (!event.dataTransfer?.types?.includes('Files')) return;
  event.preventDefault();
  dragDepth++;
  el.dropOverlay.classList.remove('hidden');
});

window.addEventListener('dragover', (event) => {
  if (!event.dataTransfer?.types?.includes('Files')) return;
  event.preventDefault();
});

window.addEventListener('dragleave', () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) el.dropOverlay.classList.add('hidden');
});

window.addEventListener('drop', async (event) => {
  if (!event.dataTransfer?.files?.length && !event.dataTransfer?.items?.length) return;
  event.preventDefault();
  dragDepth = 0;
  el.dropOverlay.classList.add('hidden');

  const files = await extractDroppedFiles(event.dataTransfer);
  await handleFilesList(files);
});

async function extractDroppedFiles(dataTransfer) {
  const items = [...(dataTransfer.items || [])];
  if (items.length && typeof items[0].webkitGetAsEntry === 'function') {
    const collected = [];
    for (const item of items) {
      const entry = item.webkitGetAsEntry();
      if (entry) await walkEntry(entry, collected);
    }
    if (collected.length) return collected;
  }
  return [...(dataTransfer.files || [])];
}

async function walkEntry(entry, out) {
  if (entry.isFile) {
    const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
    out.push(file);
  } else if (entry.isDirectory) {
    const reader = entry.createReader();
    while (true) {
      const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
      if (!batch.length) break;
      for (const child of batch) await walkEntry(child, out);
    }
  }
}

// --- Misc UI wiring ---
el.btnImportFiles.addEventListener('click', () => el.inputFiles.click());
el.btnEmptyImport.addEventListener('click', () => el.inputFiles.click());
el.btnImportFolder.addEventListener('click', () => el.inputFolder.click());

el.inputFiles.addEventListener('change', async () => {
  const files = [...(el.inputFiles.files || [])];
  el.inputFiles.value = '';
  await handleFilesList(files);
});

el.inputFolder.addEventListener('change', async () => {
  const files = [...(el.inputFolder.files || [])];
  el.inputFolder.value = '';
  await handleFilesList(files);
});

el.searchInput.addEventListener('input', () => {
  searchQuery = el.searchInput.value;
  el.btnClearSearch.classList.toggle('hidden', !searchQuery);
  renderGrid();
});

el.btnClearSearch.addEventListener('click', () => {
  searchQuery = '';
  el.searchInput.value = '';
  el.btnClearSearch.classList.add('hidden');
  renderGrid();
  el.searchInput.focus();
});

el.btnEmptyReset.addEventListener('click', () => {
  activeTab = 'all';
  searchQuery = '';
  el.searchInput.value = '';
  renderAll();
});

el.volumeSlider.addEventListener('input', () => {
  const val = Number(el.volumeSlider.value);
  player.setVolume(val);
  if (player.muted && val > 0) player.setMuted(false);
  persist();
  renderControls();
});

el.btnMute.addEventListener('click', () => {
  player.setMuted(!player.muted);
  persist();
  renderControls();
});

el.btnStopAll.addEventListener('click', () => {
  player.stopAll();
});

for (const btn of el.modeButtons) {
  btn.addEventListener('click', () => {
    player.setMode(btn.dataset.mode);
    persist();
    renderControls();
  });
}

el.btnCancelCapture.addEventListener('click', cancelKeyCapture);

for (const closeBtn of document.querySelectorAll('[data-close]')) {
  closeBtn.addEventListener('click', () => {
    const dialog = document.getElementById(closeBtn.dataset.close);
    dialog?.close();
  });
}

// --- Helpers ---
function formatDuration(ms) {
  const num = Number(ms);
  if (!num || num <= 0) return '';
  return `${(num / 1000).toFixed(1)}s`;
}

function formatBytes(bytes) {
  if (!bytes) return '0 KB';
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function clamp(n, min, max) {
  return Math.min(max, Math.max(min, n));
}

function downloadJson(data, filename) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function toast(message, type = 'info') {
  const node = document.createElement('div');
  node.className = `toast ${type}`;
  node.textContent = message;
  el.toasts.append(node);
  setTimeout(() => {
    node.remove();
  }, type === 'error' ? 5000 : 3200);
}

async function refreshStorageStatus() {
  const est = await estimateStorage();
  const folderNote = localFolderSounds.length ? ` · Local folder: ${localFolderSounds.length}` : '';
  if (!est) {
    el.storageStatus.textContent = `IndexedDB clips: ${userSounds.length}${folderNote}`;
    return;
  }
  el.storageStatus.textContent = `IndexedDB clips: ${userSounds.length} (${formatBytes(est.usage)} used)${folderNote}`;
}

async function loadLocalFolderManifest() {
  try {
    const res = await fetch('./local-sounds/manifest.json', { cache: 'no-cache' });
    if (!res.ok) return; // Absent on public deploys — expected.
    const data = await res.json();
    const list = Array.isArray(data) ? data : data.sounds;
    if (!Array.isArray(list)) return;
    localFolderSounds = list
      .filter((s) => s && typeof s.id === 'string' && typeof s.file === 'string' && typeof s.name === 'string')
      .map((s) => ({
        ...s,
        url: `./local-sounds/clips/${encodeURIComponent(s.file)}`,
      }));
  } catch {
    // Public deploy or offline without local-sounds folder.
  }
}

// --- Boot ---
async function init() {
  renderControls();

  try {
    const res = await fetch('./shared/sounds.json');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const catalog = await res.json();
    if (Array.isArray(catalog.packs) && catalog.packs.length) {
      catalogPacks = catalog.packs;
    }
    catalogSounds = Array.isArray(catalog.sounds) ? catalog.sounds : [];
  } catch (err) {
    toast(`Could not load ./shared/sounds.json (${err.message}). Run via dev server or sync script.`, 'error');
  }

  await loadLocalFolderManifest();

  try {
    userSounds = await listUserSounds();
    requestPersistentStorage();
  } catch (err) {
    toast(`Local sound storage unavailable: ${err.message}`, 'warning');
  }

  renderAll();
  refreshStorageStatus();
  startRemoteBridge();
}

init();
