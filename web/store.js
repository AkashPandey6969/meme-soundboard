// Persistence layer: versioned localStorage for settings/bindings/custom packs
// and IndexedDB for locally imported user audio blobs (never uploaded anywhere).

const STATE_KEY = 'meme-soundboard-state-v1';
const DB_NAME = 'meme-soundboard-db';
const DB_VERSION = 1;
const STORE_SOUNDS = 'userSounds';

export function defaultState() {
  return {
    version: 1,
    bindings: {}, // soundId -> canonical event.code combo
    favourites: [], // soundId[]
    customPacks: [], // { id, name, emoji }[]
    soundOverrides: {}, // soundId -> { volume?, cooldownMs? }
    settings: {
      masterVolume: 0.75,
      mode: 'overlap',
      muted: false,
      sinkId: '',
      overlayEnabled: true,
    },
  };
}

export function loadState() {
  try {
    const raw = localStorage.getItem(STATE_KEY);
    if (!raw) return defaultState();
    const parsed = JSON.parse(raw);
    const base = defaultState();
    return {
      version: 1,
      bindings: isPlainObject(parsed.bindings) ? parsed.bindings : {},
      favourites: Array.isArray(parsed.favourites)
        ? parsed.favourites.filter((id) => typeof id === 'string')
        : [],
      customPacks: Array.isArray(parsed.customPacks)
        ? parsed.customPacks
            .filter((p) => p && typeof p.id === 'string' && typeof p.name === 'string')
            .map((p) => ({
              id: sanitizeId(p.id),
              name: p.name.trim().slice(0, 32),
              emoji: typeof p.emoji === 'string' && p.emoji.trim() ? p.emoji.trim().slice(0, 4) : '📁',
            }))
            .filter((p) => p.id && p.name)
        : [],
      soundOverrides: isPlainObject(parsed.soundOverrides) ? parsed.soundOverrides : {},
      settings: {
        masterVolume:
          typeof parsed.settings?.masterVolume === 'number'
            ? Math.min(1.5, Math.max(0, parsed.settings.masterVolume))
            : base.settings.masterVolume,
        mode: ['overlap', 'restart', 'exclusive'].includes(parsed.settings?.mode)
          ? parsed.settings.mode
          : base.settings.mode,
        muted: Boolean(parsed.settings?.muted),
        sinkId: typeof parsed.settings?.sinkId === 'string' ? parsed.settings.sinkId : '',
        overlayEnabled:
          parsed.settings?.overlayEnabled === undefined
            ? true
            : Boolean(parsed.settings.overlayEnabled),
      },
    };
  } catch {
    return defaultState();
  }
}

export function saveState(state) {
  try {
    localStorage.setItem(STATE_KEY, JSON.stringify({ ...state, version: 1 }));
    return true;
  } catch (err) {
    console.warn('Could not save settings to localStorage:', err);
    return false;
  }
}

let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB is unavailable in this browser/mode.'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_SOUNDS)) {
        db.createObjectStore(STORE_SOUNDS, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => {
      dbPromise = null;
      reject(req.error || new Error('Failed to open IndexedDB.'));
    };
  });
  return dbPromise;
}

export async function listUserSounds() {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_SOUNDS, 'readonly');
    const req = tx.objectStore(STORE_SOUNDS).getAll();
    req.onsuccess = () => {
      const rows = Array.isArray(req.result) ? req.result : [];
      rows.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
      resolve(rows);
    };
    req.onerror = () => reject(req.error || new Error('Failed to read local sounds.'));
  });
}

export async function putUserSound(record) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_SOUNDS, 'readwrite');
    const store = tx.objectStore(STORE_SOUNDS);
    const req = store.put(record);
    req.onerror = () => reject(translateStorageError(req.error));
    tx.oncomplete = () => resolve(record);
    tx.onerror = () => reject(translateStorageError(tx.error));
    tx.onabort = () => reject(translateStorageError(tx.error));
  });
}

export async function deleteUserSound(id) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_SOUNDS, 'readwrite');
    tx.objectStore(STORE_SOUNDS).delete(id);
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error || new Error('Failed to delete local sound.'));
  });
}

export async function requestPersistentStorage() {
  try {
    if (navigator.storage?.persist) {
      const persisted = await navigator.storage.persisted?.();
      if (persisted) return true;
      return await navigator.storage.persist();
    }
  } catch {
    // Ignore unsupported browsers.
  }
  return false;
}

export async function estimateStorage() {
  try {
    if (navigator.storage?.estimate) {
      const est = await navigator.storage.estimate();
      return {
        usage: Number(est.usage || 0),
        quota: Number(est.quota || 0),
      };
    }
  } catch {
    // Ignore unsupported browsers.
  }
  return null;
}

export function sanitizeId(input) {
  return String(input || '')
    .toLowerCase()
    .trim()
    .replace(/\.[^.]+$/, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
}

export function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export function base64ToArrayBuffer(base64) {
  const binary = atob(base64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

export function translateStorageError(err) {
  if (!err) return new Error('Could not save audio locally.');
  if (err.name === 'QuotaExceededError') {
    return new Error('Browser storage is full. Delete unused sounds or export a pack backup.');
  }
  return new Error(err.message || 'Could not save audio to local browser storage.');
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}
