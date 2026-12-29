import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(__filename), '..');
const WEB_DIR = path.join(ROOT, 'web');
const SHARED_DIR = path.join(ROOT, 'shared');
const LOCAL_SOUNDS_DIR = path.join(ROOT, 'local-sounds');

const LAN_ENABLED = process.argv.includes('--lan') || process.env.HOST === '0.0.0.0';
const PORT = Number(process.env.PORT) || 4173;
const HOST = process.env.HOST || (LAN_ENABLED ? '0.0.0.0' : '127.0.0.1');

// 6-character uppercase alphanumeric session PIN (easy to type on a phone).
const TOKEN_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const REMOTE_TOKEN =
  process.env.REMOTE_TOKEN?.trim().toUpperCase() || generateToken(6);

const VALID_MODES = new Set(['overlap', 'restart', 'exclusive']);
const MAX_CATALOG_BODY = 512 * 1024;
const MAX_TRIGGER_BODY = 8 * 1024;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.webm': 'audio/webm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

// In-memory hub bridging PC soundboard tab(s) and authenticated phone remote(s).
let liveCatalog = { packs: [], sounds: [] };
let liveState = {
  masterVolume: 0.75,
  mode: 'overlap',
  muted: false,
  activeSoundIds: [],
  audioState: 'uninitialized',
};
const pcClients = new Set();
const remoteClients = new Set();

function generateToken(len) {
  const bytes = crypto.randomBytes(len);
  let out = '';
  for (let i = 0; i < len; i++) {
    out += TOKEN_CHARS[bytes[i] % TOKEN_CHARS.length];
  }
  return out;
}

function getLanAddresses() {
  const out = [];
  const ifaces = os.networkInterfaces();
  for (const [name, list] of Object.entries(ifaces)) {
    if (!Array.isArray(list)) continue;
    for (const info of list) {
      if (info.family === 'IPv4' && !info.internal) {
        // Put typical Wi-Fi/Ethernet LAN ranges ahead of virtual adapters.
        const priority = /^192\.168\./.test(info.address)
          ? 0
          : /^10\./.test(info.address)
            ? 1
            : /^172\.(1[6-9]|2\d|3[01])\./.test(info.address)
              ? 2
              : 3;
        out.push({ name, address: info.address, priority });
      }
    }
  }
  out.sort((a, b) => a.priority - b.priority);
  return out;
}

function isLoopback(req) {
  const addr = req.socket?.remoteAddress || '';
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function extractToken(req, urlObj) {
  const header = req.headers['x-remote-token'];
  if (typeof header === 'string' && header.trim()) return header.trim().toUpperCase();
  const q = urlObj.searchParams.get('token');
  return typeof q === 'string' ? q.trim().toUpperCase() : '';
}

function tokenMatches(candidate) {
  if (!candidate || candidate.length !== REMOTE_TOKEN.length) return false;
  return crypto.timingSafeEqual(Buffer.from(candidate), Buffer.from(REMOTE_TOKEN));
}

function isAuthorizedRemote(req, urlObj) {
  return isLoopback(req) || tokenMatches(extractToken(req, urlObj));
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readJsonBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('PAYLOAD_TOO_LARGE'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(new Error('INVALID_JSON'));
      }
    });
    req.on('error', reject);
  });
}

function writeSse(res, event, data) {
  try {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  } catch {
    // Socket closed; cleanup listener will remove it.
  }
}

function broadcast(set, event, data) {
  for (const res of set) writeSse(res, event, data);
}

function broadcastConnectionCounts() {
  const status = { pcClients: pcClients.size, remoteClients: remoteClients.size };
  broadcast(pcClients, 'clients', status);
  broadcast(remoteClients, 'clients', status);
}

function openSse(req, res, clientSet, initialEvents) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write(': connected\n\n');
  clientSet.add(res);
  for (const [ev, payload] of initialEvents) {
    writeSse(res, ev, payload);
  }
  broadcastConnectionCounts();

  const ping = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch {
      clearInterval(ping);
      clientSet.delete(res);
    }
  }, 15000);

  req.on('close', () => {
    clearInterval(ping);
    clientSet.delete(res);
    broadcastConnectionCounts();
  });
}

function sanitizeCatalog(body) {
  const packs = Array.isArray(body?.packs)
    ? body.packs
        .slice(0, 64)
        .filter((p) => p && typeof p.id === 'string' && typeof p.name === 'string')
        .map((p) => ({
          id: p.id.slice(0, 64),
          name: p.name.slice(0, 48),
          emoji: typeof p.emoji === 'string' ? p.emoji.slice(0, 8) : '📁',
        }))
    : [];
  const sounds = Array.isArray(body?.sounds)
    ? body.sounds
        .slice(0, 500)
        .filter((s) => s && typeof s.id === 'string' && typeof s.name === 'string')
        .map((s) => ({
          id: s.id.slice(0, 80),
          name: s.name.slice(0, 80),
          pack: typeof s.pack === 'string' ? s.pack.slice(0, 64) : 'global',
          emoji: typeof s.emoji === 'string' ? s.emoji.slice(0, 8) : '🔊',
          language: typeof s.language === 'string' ? s.language.slice(0, 12) : '',
          tags: Array.isArray(s.tags)
            ? s.tags.slice(0, 20).map((t) => String(t).slice(0, 40))
            : [],
          durationMs: Number(s.durationMs) || 0,
          origin: typeof s.origin === 'string' ? s.origin.slice(0, 16) : 'synth',
        }))
    : [];
  return { packs, sounds };
}

function sanitizeState(raw) {
  if (!raw || typeof raw !== 'object') return null;
  return {
    masterVolume:
      typeof raw.masterVolume === 'number'
        ? Math.min(1.5, Math.max(0, raw.masterVolume))
        : liveState.masterVolume,
    mode: VALID_MODES.has(raw.mode) ? raw.mode : liveState.mode,
    muted: typeof raw.muted === 'boolean' ? raw.muted : liveState.muted,
    activeSoundIds: Array.isArray(raw.activeSoundIds)
      ? raw.activeSoundIds.slice(0, 32).filter((id) => typeof id === 'string')
      : liveState.activeSoundIds,
    audioState: typeof raw.audioState === 'string' ? raw.audioState.slice(0, 24) : liveState.audioState,
  };
}

function sanitizeCommand(body) {
  if (!body || typeof body !== 'object') return null;
  switch (body.type) {
    case 'play':
      if (typeof body.soundId !== 'string' || !body.soundId.trim()) return null;
      return { type: 'play', soundId: body.soundId.slice(0, 80) };
    case 'stop-all':
      return { type: 'stop-all' };
    case 'set-mute':
      return { type: 'set-mute', muted: Boolean(body.muted) };
    case 'set-volume': {
      const vol = Number(body.volume);
      if (!Number.isFinite(vol)) return null;
      return { type: 'set-volume', volume: Math.min(1.5, Math.max(0, vol)) };
    }
    case 'set-mode':
      if (!VALID_MODES.has(body.mode)) return null;
      return { type: 'set-mode', mode: body.mode };
    default:
      return null;
  }
}

async function handleApi(req, res, urlObj) {
  const pathname = urlObj.pathname;

  // PC-only: returns LAN remote URLs & PIN token.
  if (pathname === '/api/remote/info' && req.method === 'GET') {
    if (!isLoopback(req)) {
      sendJson(res, 403, { error: 'Loopback only' });
      return true;
    }
    const ips = LAN_ENABLED ? getLanAddresses() : [];
    const urls = ips.map((i) => ({
      interface: i.name,
      address: i.address,
      url: `http://${i.address}:${PORT}/remote.html?token=${REMOTE_TOKEN}`,
    }));
    sendJson(res, 200, {
      lanEnabled: LAN_ENABLED,
      port: PORT,
      token: REMOTE_TOKEN,
      urls,
      localRemoteUrl: `http://127.0.0.1:${PORT}/remote.html?token=${REMOTE_TOKEN}`,
      pcClients: pcClients.size,
      remoteClients: remoteClients.size,
    });
    return true;
  }

  // PC-only: SSE stream delivering remote commands to the PC deck.
  if (pathname === '/api/events' && req.method === 'GET') {
    if (!isLoopback(req)) {
      sendJson(res, 403, { error: 'Loopback only' });
      return true;
    }
    openSse(req, res, pcClients, [['state', liveState]]);
    return true;
  }

  // PC-only: publish live catalog & state to connected phones.
  if (pathname === '/api/remote/catalog' && req.method === 'POST') {
    if (!isLoopback(req)) {
      sendJson(res, 403, { error: 'Loopback only' });
      return true;
    }
    try {
      const body = await readJsonBody(req, MAX_CATALOG_BODY);
      if (body.catalog) {
        liveCatalog = sanitizeCatalog(body.catalog);
        broadcast(remoteClients, 'catalog', liveCatalog);
      }
      const nextState = sanitizeState(body.state);
      if (nextState) {
        liveState = nextState;
        broadcast(remoteClients, 'state', liveState);
      }
      sendJson(res, 200, { ok: true, remoteClients: remoteClients.size });
    } catch (err) {
      sendJson(res, err.message === 'PAYLOAD_TOO_LARGE' ? 413 : 400, { error: err.message });
    }
    return true;
  }

  // Authenticated remote: fetch sound list & state.
  if (pathname === '/api/remote/catalog' && req.method === 'GET') {
    if (!isAuthorizedRemote(req, urlObj)) {
      sendJson(res, 401, { error: 'Invalid or missing PIN token.' });
      return true;
    }
    sendJson(res, 200, {
      catalog: liveCatalog,
      state: liveState,
      pcClients: pcClients.size,
    });
    return true;
  }

  // Authenticated remote: SSE stream for live state/catalog sync on the phone.
  if (pathname === '/api/remote/events' && req.method === 'GET') {
    if (!isAuthorizedRemote(req, urlObj)) {
      sendJson(res, 401, { error: 'Invalid or missing PIN token.' });
      return true;
    }
    openSse(req, res, remoteClients, [
      ['catalog', liveCatalog],
      ['state', liveState],
    ]);
    return true;
  }

  // Authenticated remote: send play/stop/mute/volume/mode command to the PC.
  if (pathname === '/api/remote/trigger' && req.method === 'POST') {
    if (!isAuthorizedRemote(req, urlObj)) {
      sendJson(res, 401, { error: 'Invalid or missing PIN token.' });
      return true;
    }
    try {
      const body = await readJsonBody(req, MAX_TRIGGER_BODY);
      const command = sanitizeCommand(body);
      if (!command) {
        sendJson(res, 400, { error: 'Invalid command payload.' });
        return true;
      }
      broadcast(pcClients, 'command', command);
      sendJson(res, 200, { ok: true, pcClients: pcClients.size });
    } catch (err) {
      sendJson(res, err.message === 'PAYLOAD_TOO_LARGE' ? 413 : 400, { error: err.message });
    }
    return true;
  }

  return false;
}

function resolveRequestPath(urlPath) {
  const cleanPath = decodeURIComponent(urlPath.split('?')[0]);
  if (cleanPath.startsWith('/shared/')) {
    const rel = cleanPath.slice('/shared/'.length);
    const full = path.resolve(SHARED_DIR, rel);
    return full.startsWith(SHARED_DIR + path.sep) ? { full, localOnly: false } : null;
  }
  if (cleanPath.startsWith('/local-sounds/')) {
    const rel = cleanPath.slice('/local-sounds/'.length);
    const full = path.resolve(LOCAL_SOUNDS_DIR, rel);
    return full.startsWith(LOCAL_SOUNDS_DIR + path.sep) ? { full, localOnly: true } : null;
  }
  const rel = cleanPath === '/' ? 'index.html' : cleanPath.replace(/^\/+/, '');
  const full = path.resolve(WEB_DIR, rel);
  if (full === WEB_DIR) return { full: path.join(WEB_DIR, 'index.html'), localOnly: false };
  return full.startsWith(WEB_DIR + path.sep) ? { full, localOnly: false } : null;
}

const server = http.createServer(async (req, res) => {
  let urlObj;
  try {
    urlObj = new URL(req.url || '/', `http://127.0.0.1:${PORT}`);
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bad Request');
    return;
  }

  if (urlObj.pathname.startsWith('/api/')) {
    const handled = await handleApi(req, res, urlObj);
    if (!handled) sendJson(res, 404, { error: 'Not Found' });
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Method Not Allowed');
    return;
  }

  let resolved;
  try {
    resolved = resolveRequestPath(urlObj.pathname);
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bad Request');
    return;
  }

  if (!resolved) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
    return;
  }

  // Keep raw personal clips private to this PC even when LAN Remote is active.
  if (resolved.localOnly && !isLoopback(req)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden: local audio files stay on the host PC.');
    return;
  }

  const filePath = resolved.full;
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
    return;
  }

  const ext = path.extname(filePath).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Cache-Control': 'no-cache',
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  fs.createReadStream(filePath).pipe(res);
});

server.listen(PORT, HOST, () => {
  console.log(`Meme Soundboard dev server running at http://127.0.0.1:${PORT}`);
  console.log(`OBS Overlay preview:              http://127.0.0.1:${PORT}/overlay.html?preview=1`);
  if (LAN_ENABLED) {
    console.log(`Phone Remote PIN:                 ${REMOTE_TOKEN}`);
    const ips = getLanAddresses();
    if (ips.length) {
      for (const i of ips) {
        console.log(`Phone Remote (${i.name}): http://${i.address}:${PORT}/remote.html?token=${REMOTE_TOKEN}`);
      }
    } else {
      console.log(`Phone Remote (local test):        http://127.0.0.1:${PORT}/remote.html?token=${REMOTE_TOKEN}`);
    }
  } else {
    console.log('Tip: pass --lan (or npm run dev:lan) to enable Phone Remote over Wi-Fi.');
  }
  console.log('Press Ctrl+C to stop.');
});
