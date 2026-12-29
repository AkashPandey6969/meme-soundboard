// Web Audio API soundboard engine shared across Web, Chrome Extension offscreen
// document, and Desktop. Supports cached decoded AudioBuffers, procedural starter
// synth clips (zero copyright risk), master limiter, overlap/restart/exclusive
// modes, per-sound volume trim, and anti-spam cooldowns.

const MAX_ACTIVE_VOICES = 24;
const VALID_MODES = new Set(['overlap', 'restart', 'exclusive']);

export const SYNTH_PRESETS = Object.freeze([
  'air-horn',
  'bass-boom',
  'ba-dum-tss',
  'wrong-buzzer',
  'victory-chime',
  'record-scratch',
  'dhol-accent',
  'desi-plot-twist',
  'tabla-cadence',
  'madal-punch',
  'ghanti-bell',
  'bansuri-riff',
]);

export class SoundPlayer {
  constructor({
    masterVolume = 0.75,
    mode = 'overlap',
    muted = false,
    sinkId = '',
    resolveSource = null,
  } = {}) {
    this.ctx = null;
    this.masterGain = null;
    this.limiter = null;
    this.noiseBuffer = null;

    this.masterVolume = clamp(masterVolume, 0, 1.5);
    this.mode = VALID_MODES.has(mode) ? mode : 'overlap';
    this.muted = Boolean(muted);
    this.sinkId = typeof sinkId === 'string' ? sinkId : '';
    this.resolveSource = resolveSource;

    this.bufferCache = new Map(); // cacheKey -> AudioBuffer
    this.activeVoices = new Map(); // voiceId -> { soundId, gain, stop }
    this.activeBySound = new Map(); // soundId -> count
    this.lastPlayedAt = new Map(); // soundId -> timestamp ms
    this.voiceCounter = 0;
    this.listeners = new Set();
  }

  onChange(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  _emit(event = { type: 'state' }) {
    for (const listener of this.listeners) {
      try {
        listener(event, this.getSnapshot());
      } catch (err) {
        console.error('Player listener error:', err);
      }
    }
  }

  getSnapshot() {
    return {
      masterVolume: this.masterVolume,
      mode: this.mode,
      muted: this.muted,
      sinkId: this.sinkId,
      audioState: this.ctx ? this.ctx.state : 'uninitialized',
      activeCount: this.activeVoices.size,
      activeSoundIds: [...this.activeBySound.keys()],
    };
  }

  static isSinkSelectionSupported() {
    return (
      typeof window !== 'undefined' &&
      typeof (window.AudioContext || window.webkitAudioContext) === 'function' &&
      typeof (window.AudioContext || window.webkitAudioContext).prototype.setSinkId === 'function'
    );
  }

  async setSinkId(sinkId) {
    const next = typeof sinkId === 'string' ? sinkId : '';
    const ctx = this.ensureContext();
    if (!SoundPlayer.isSinkSelectionSupported()) {
      throw new Error(
        'Direct output routing is not supported in this browser. Use Chrome/Edge or Windows Volume Mixer.'
      );
    }
    await ctx.setSinkId(next);
    this.sinkId = next;
    this._emit({ type: 'sink', sinkId: next });
    return next;
  }

  ensureContext() {
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) {
        throw new Error('Web Audio API is not supported in this browser.');
      }
      this.ctx = new AudioCtx();
      this.masterGain = this.ctx.createGain();
      this.masterGain.gain.value = this.muted ? 0 : this.masterVolume;

      // Soft safety limiter so stacked overlapping meme sounds don't clip ears.
      this.limiter = this.ctx.createDynamicsCompressor();
      this.limiter.threshold.value = -6;
      this.limiter.knee.value = 6;
      this.limiter.ratio.value = 12;
      this.limiter.attack.value = 0.003;
      this.limiter.release.value = 0.12;

      this.masterGain.connect(this.limiter);
      this.limiter.connect(this.ctx.destination);
      this.noiseBuffer = createNoiseBuffer(this.ctx, 1.5);

      if (this.sinkId && SoundPlayer.isSinkSelectionSupported()) {
        this.ctx.setSinkId(this.sinkId).catch((err) => {
          console.warn('Saved audio output unavailable, falling back to default:', err);
          this.sinkId = '';
          this._emit({ type: 'sink-fallback', error: err });
        });
      }
    }
    return this.ctx;
  }

  async unlock() {
    const ctx = this.ensureContext();
    if (ctx.state === 'suspended') {
      await ctx.resume();
    }
    return ctx;
  }

  setVolume(value) {
    this.masterVolume = clamp(Number(value) || 0, 0, 1.5);
    if (this.masterGain && this.ctx) {
      this.masterGain.gain.setTargetAtTime(
        this.muted ? 0 : this.masterVolume,
        this.ctx.currentTime,
        0.012
      );
    }
    this._emit({ type: 'volume' });
  }

  setMuted(muted) {
    this.muted = Boolean(muted);
    if (this.masterGain && this.ctx) {
      this.masterGain.gain.setTargetAtTime(
        this.muted ? 0 : this.masterVolume,
        this.ctx.currentTime,
        0.012
      );
    }
    this._emit({ type: 'mute' });
  }

  setMode(mode) {
    if (!VALID_MODES.has(mode)) return;
    this.mode = mode;
    this._emit({ type: 'mode' });
  }

  invalidateCache(soundId) {
    for (const key of this.bufferCache.keys()) {
      if (key === soundId || key.startsWith(`${soundId}::`)) {
        this.bufferCache.delete(key);
      }
    }
  }

  /**
   * Verifies that raw audio bytes decode cleanly (protects against corrupt or
   * renamed non-audio files on import) and returns duration in milliseconds.
   */
  async decodeCheck(arrayBuffer) {
    const ctx = this.ensureContext();
    const copy = arrayBuffer.slice(0);
    const decoded = await ctx.decodeAudioData(copy);
    return {
      durationMs: Math.round(decoded.duration * 1000),
      channels: decoded.numberOfChannels,
      sampleRate: decoded.sampleRate,
    };
  }

  async play(sound, { ignoreCooldown = false } = {}) {
    if (!sound || !sound.id) throw new Error('Invalid sound object.');

    const cooldownMs = Math.max(0, Number(sound.cooldownMs) || 0);
    const now = performance.now();
    const last = this.lastPlayedAt.get(sound.id) || 0;
    if (!ignoreCooldown && cooldownMs > 0 && now - last < cooldownMs) {
      this._emit({ type: 'cooldown', soundId: sound.id, remainingMs: cooldownMs - (now - last) });
      return false;
    }

    const ctx = await this.unlock();

    if (this.mode === 'exclusive') {
      this.stopAll();
    } else if (this.mode === 'restart') {
      this.stopSound(sound.id);
    }

    // Protect CPU/speakers from extreme spam stacking.
    while (this.activeVoices.size >= MAX_ACTIVE_VOICES) {
      const oldestKey = this.activeVoices.keys().next().value;
      if (oldestKey === undefined) break;
      this.activeVoices.get(oldestKey)?.stop(true);
    }

    const soundVolume = clamp(
      sound.volume === undefined || sound.volume === null ? 1 : Number(sound.volume),
      0,
      2
    );

    const resolved = this.resolveSource ? await this.resolveSource(sound) : null;
    const voiceId = ++this.voiceCounter;

    let controller;
    if (resolved?.synth || (!resolved?.url && !resolved?.arrayBuffer && sound.synth)) {
      const preset = resolved?.synth || sound.synth;
      controller = this._playSynth(ctx, preset, soundVolume, () => this._releaseVoice(voiceId));
    } else {
      const buffer = await this._loadBuffer(ctx, sound, resolved);
      controller = this._playBuffer(ctx, buffer, soundVolume, () => this._releaseVoice(voiceId));
    }

    this.lastPlayedAt.set(sound.id, now);
    this.activeVoices.set(voiceId, { soundId: sound.id, stop: controller.stop });
    this.activeBySound.set(sound.id, (this.activeBySound.get(sound.id) || 0) + 1);
    this._emit({ type: 'play', sound });
    return true;
  }

  stopSound(soundId) {
    let stopped = false;
    for (const [voiceId, voice] of [...this.activeVoices.entries()]) {
      if (voice.soundId === soundId) {
        voice.stop(true);
        stopped = true;
      }
    }
    return stopped;
  }

  stopAll() {
    for (const voice of [...this.activeVoices.values()]) {
      voice.stop(true);
    }
    this._emit({ type: 'stop-all' });
  }

  _releaseVoice(voiceId) {
    const voice = this.activeVoices.get(voiceId);
    if (!voice) return;
    this.activeVoices.delete(voiceId);
    const nextCount = (this.activeBySound.get(voice.soundId) || 1) - 1;
    if (nextCount <= 0) this.activeBySound.delete(voice.soundId);
    else this.activeBySound.set(voice.soundId, nextCount);
    this._emit({ type: 'end', soundId: voice.soundId });
  }

  async _loadBuffer(ctx, sound, resolved) {
    const sourceUrl = resolved?.url || (sound.file ? `./shared/${sound.file}` : null);
    const cacheKey = resolved?.cacheKey || `${sound.id}::${sourceUrl || 'blob'}`;
    if (this.bufferCache.has(cacheKey)) {
      return this.bufferCache.get(cacheKey);
    }

    let arrayBuffer;
    if (resolved?.arrayBuffer) {
      arrayBuffer = resolved.arrayBuffer.slice(0);
    } else if (sourceUrl) {
      const response = await fetch(sourceUrl);
      if (!response.ok) {
        throw new Error(`Could not load audio (${response.status}): ${sound.name}`);
      }
      arrayBuffer = await response.arrayBuffer();
    } else {
      throw new Error(`No audio source found for "${sound.name}".`);
    }

    const buffer = await ctx.decodeAudioData(arrayBuffer);
    this.bufferCache.set(cacheKey, buffer);
    return buffer;
  }

  _playBuffer(ctx, buffer, volume, onEnded) {
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    const gain = ctx.createGain();
    gain.gain.value = volume;

    source.connect(gain);
    gain.connect(this.masterGain);

    let finished = false;
    const cleanup = () => {
      if (finished) return;
      finished = true;
      try {
        source.disconnect();
        gain.disconnect();
      } catch {
        // Already disconnected.
      }
      onEnded();
    };

    source.onended = cleanup;
    source.start(ctx.currentTime);

    return {
      stop: (immediate = false) => {
        if (finished) return;
        const t = ctx.currentTime;
        const fade = immediate ? 0.018 : 0.03;
        try {
          gain.gain.cancelScheduledValues(t);
          gain.gain.setValueAtTime(Math.max(0.0001, gain.gain.value), t);
          gain.gain.exponentialRampToValueAtTime(0.0001, t + fade);
          source.stop(t + fade + 0.01);
        } catch {
          cleanup();
        }
      },
    };
  }

  _playSynth(ctx, preset, volume, onEnded) {
    const bus = ctx.createGain();
    bus.gain.value = volume;
    bus.connect(this.masterGain);

    const nodes = [];
    const track = (node) => {
      nodes.push(node);
      return node;
    };

    const t = ctx.currentTime + 0.005;
    const durationSec = runSynthPreset(ctx, this.noiseBuffer, bus, preset, t, track);

    let finished = false;
    let timerId = null;

    const cleanup = () => {
      if (finished) return;
      finished = true;
      if (timerId !== null) clearTimeout(timerId);
      for (const node of nodes) {
        try {
          if (typeof node.stop === 'function') node.stop();
        } catch {
          // Node may already have stopped.
        }
        try {
          node.disconnect();
        } catch {
          // Ignore disconnect errors.
        }
      }
      try {
        bus.disconnect();
      } catch {
        // Ignore disconnect errors.
      }
      onEnded();
    };

    timerId = setTimeout(cleanup, Math.ceil(durationSec * 1000) + 80);

    return {
      stop: () => {
        if (finished) return;
        const now = ctx.currentTime;
        try {
          bus.gain.cancelScheduledValues(now);
          bus.gain.setValueAtTime(Math.max(0.0001, bus.gain.value), now);
          bus.gain.exponentialRampToValueAtTime(0.0001, now + 0.02);
        } catch {
          // Ignore ramp errors.
        }
        if (timerId !== null) clearTimeout(timerId);
        timerId = setTimeout(cleanup, 35);
      },
    };
  }
}

function createNoiseBuffer(ctx, seconds) {
  const length = Math.floor(ctx.sampleRate * seconds);
  const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < length; i++) {
    data[i] = Math.random() * 2 - 1;
  }
  return buffer;
}

function runSynthPreset(ctx, noiseBuffer, dest, preset, t, track) {
  const osc = (type, freq, start, end, vol, target = dest) => {
    const o = track(ctx.createOscillator());
    const g = track(ctx.createGain());
    o.type = type;
    o.frequency.setValueAtTime(freq, start);
    g.gain.setValueAtTime(0.0001, start);
    g.gain.linearRampToValueAtTime(vol, start + 0.008);
    g.gain.exponentialRampToValueAtTime(0.0001, end);
    o.connect(g);
    g.connect(target);
    o.start(start);
    o.stop(end + 0.02);
    return { o, g };
  };

  const noise = (start, end, filterType, freq, q, vol, target = dest) => {
    const s = track(ctx.createBufferSource());
    s.buffer = noiseBuffer;
    const f = track(ctx.createBiquadFilter());
    f.type = filterType;
    f.frequency.setValueAtTime(freq, start);
    f.Q.value = q;
    const g = track(ctx.createGain());
    g.gain.setValueAtTime(0.0001, start);
    g.gain.linearRampToValueAtTime(vol, start + 0.006);
    g.gain.exponentialRampToValueAtTime(0.0001, end);
    s.connect(f);
    f.connect(g);
    g.connect(target);
    s.start(start);
    s.stop(end + 0.02);
    return { s, f, g };
  };

  switch (preset) {
    case 'air-horn': {
      // Iconic bright detuned triad blasts.
      const chord = [480, 602, 720];
      const filter = track(ctx.createBiquadFilter());
      filter.type = 'lowpass';
      filter.frequency.setValueAtTime(2800, t);
      filter.connect(dest);
      const bursts = [
        [0, 0.14],
        [0.18, 0.32],
        [0.36, 0.92],
      ];
      for (const [sOff, eOff] of bursts) {
        for (const freq of chord) {
          osc('sawtooth', freq * 0.996, t + sOff, t + eOff, 0.17, filter);
          osc('sawtooth', freq * 1.004, t + sOff, t + eOff, 0.12, filter);
        }
      }
      return 0.95;
    }

    case 'bass-boom': {
      // Dramatic vine-style sub drop + punch click.
      const { o } = osc('sine', 135, t, t + 1.15, 0.95);
      o.frequency.exponentialRampToValueAtTime(34, t + 0.55);
      const sub = osc('triangle', 92, t, t + 0.95, 0.35);
      sub.o.frequency.exponentialRampToValueAtTime(28, t + 0.45);
      noise(t, t + 0.09, 'lowpass', 420, 1.2, 0.4);
      return 1.2;
    }

    case 'ba-dum-tss': {
      // Two tom hits + crisp cymbal sizzle.
      const tom1 = osc('sine', 195, t, t + 0.2, 0.72);
      tom1.o.frequency.exponentialRampToValueAtTime(105, t + 0.16);
      noise(t, t + 0.07, 'bandpass', 1400, 1.5, 0.22);

      const tom2 = osc('sine', 155, t + 0.19, t + 0.42, 0.76);
      tom2.o.frequency.exponentialRampToValueAtTime(78, t + 0.36);
      noise(t + 0.19, t + 0.26, 'bandpass', 1100, 1.5, 0.2);

      noise(t + 0.4, t + 1.12, 'highpass', 5200, 0.9, 0.32);
      noise(t + 0.4, t + 0.8, 'bandpass', 8200, 1.2, 0.22);
      return 1.15;
    }

    case 'wrong-buzzer': {
      const f = track(ctx.createBiquadFilter());
      f.type = 'lowpass';
      f.frequency.setValueAtTime(1150, t);
      f.connect(dest);
      osc('sawtooth', 146, t, t + 0.28, 0.36, f);
      osc('sawtooth', 154, t, t + 0.28, 0.26, f);
      osc('sawtooth', 124, t + 0.27, t + 0.6, 0.4, f);
      osc('sawtooth', 131, t + 0.27, t + 0.6, 0.28, f);
      return 0.62;
    }

    case 'victory-chime': {
      const notes = [523.25, 659.25, 783.99, 1046.5];
      notes.forEach((n, i) => {
        osc('triangle', n, t + i * 0.095, t + i * 0.095 + 0.52, 0.28);
        osc('sine', n * 2, t + i * 0.095, t + i * 0.095 + 0.3, 0.08);
      });
      return 0.9;
    }

    case 'record-scratch': {
      const s = track(ctx.createBufferSource());
      s.buffer = noiseBuffer;
      const bp = track(ctx.createBiquadFilter());
      bp.type = 'bandpass';
      bp.Q.value = 3.2;
      bp.frequency.setValueAtTime(1800, t);
      bp.frequency.exponentialRampToValueAtTime(260, t + 0.19);
      bp.frequency.exponentialRampToValueAtTime(2200, t + 0.34);
      bp.frequency.exponentialRampToValueAtTime(320, t + 0.5);
      const g = track(ctx.createGain());
      g.gain.setValueAtTime(0.0001, t);
      g.gain.linearRampToValueAtTime(0.55, t + 0.015);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.52);
      s.connect(bp);
      bp.connect(g);
      g.connect(dest);
      s.start(t);
      s.stop(t + 0.54);

      const tone = osc('sawtooth', 520, t, t + 0.5, 0.15);
      tone.o.frequency.exponentialRampToValueAtTime(110, t + 0.19);
      tone.o.frequency.exponentialRampToValueAtTime(640, t + 0.34);
      tone.o.frequency.exponentialRampToValueAtTime(95, t + 0.5);
      return 0.55;
    }

    case 'dhol-accent': {
      // Energetic Dhol bass + crisp slap triplet ("dhak-taka-DHAK!").
      const hitBass = (off, f0, f1, v) => {
        const h = osc('sine', f0, t + off, t + off + 0.28, v);
        h.o.frequency.exponentialRampToValueAtTime(f1, t + off + 0.19);
        noise(t + off, t + off + 0.05, 'bandpass', 580, 1.3, v * 0.25);
      };
      const hitSlap = (off, v) => {
        osc('triangle', 340, t + off, t + off + 0.09, v * 0.45);
        noise(t + off, t + off + 0.07, 'bandpass', 1900, 1.8, v * 0.52);
      };
      hitBass(0, 155, 68, 0.78);
      hitSlap(0.18, 0.7);
      hitSlap(0.31, 0.65);
      hitBass(0.45, 168, 62, 0.92);
      hitSlap(0.45, 0.6);
      hitBass(0.68, 175, 58, 0.95);
      hitSlap(0.68, 0.65);
      return 1.05;
    }

    case 'desi-plot-twist': {
      // Classic dramatic triple sting inspired by TV soap zooms.
      const f = track(ctx.createBiquadFilter());
      f.type = 'lowpass';
      f.frequency.setValueAtTime(1750, t);
      f.connect(dest);
      [0, 0.32, 0.64].forEach((off, idx) => {
        const root = idx === 2 ? 196 : 220;
        const end = idx === 2 ? 0.6 : 0.24;
        osc('sawtooth', root, t + off, t + off + end, 0.2, f);
        osc('sawtooth', root * 1.189, t + off, t + off + end, 0.16, f); // minor 3rd
        osc('sawtooth', root * 1.498, t + off, t + off + end, 0.16, f);
        const drop = osc('sine', 130, t + off, t + off + end, 0.48);
        drop.o.frequency.exponentialRampToValueAtTime(42, t + off + 0.22);
      });
      return 1.25;
    }

    case 'tabla-cadence': {
      // Resonant bayan bend + sharp dayan strokes ("Dha-Ge-Tin-Na-Ka").
      const bayan = (off, f0, f1, v) => {
        const b = osc('sine', f0, t + off, t + off + 0.32, v);
        b.o.frequency.exponentialRampToValueAtTime(f1, t + off + 0.24);
      };
      const dayan = (off, f, v) => {
        const d = osc('sine', f, t + off, t + off + 0.22, v * 0.6);
        osc('triangle', f * 2.02, t + off, t + off + 0.12, v * 0.25);
        noise(t + off, t + off + 0.035, 'bandpass', 2400, 3, v * 0.3);
        return d;
      };
      bayan(0, 115, 76, 0.72);
      dayan(0, 329.6, 0.68);
      bayan(0.18, 92, 138, 0.55);
      dayan(0.36, 392, 0.64);
      dayan(0.52, 329.6, 0.6);
      dayan(0.68, 293.7, 0.55);
      bayan(0.84, 128, 70, 0.85);
      dayan(0.84, 329.6, 0.76);
      return 1.15;
    }

    case 'madal-punch': {
      // Punchy Jhyaure-style Madal accent ("Ghin-Tang-Tang-Ghin!").
      const ghin = (off, v) => {
        const b = osc('sine', 165, t + off, t + off + 0.28, v);
        b.o.frequency.exponentialRampToValueAtTime(72, t + off + 0.18);
        osc('triangle', 275, t + off, t + off + 0.13, v * 0.32);
        noise(t + off, t + off + 0.04, 'bandpass', 1200, 2, v * 0.24);
      };
      const tang = (off, v) => {
        osc('triangle', 420, t + off, t + off + 0.11, v * 0.5);
        noise(t + off, t + off + 0.06, 'bandpass', 2200, 2.2, v * 0.42);
      };
      ghin(0, 0.85);
      tang(0.22, 0.66);
      tang(0.38, 0.68);
      ghin(0.55, 0.9);
      tang(0.75, 0.62);
      ghin(0.85, 0.82);
      return 1.1;
    }

    case 'ghanti-bell': {
      // Shimmering Himalayan brass temple bell harmonics.
      const partials = [
        [528, 0.36, 1.6],
        [1058, 0.18, 1.3],
        [1592, 0.12, 1.0],
        [2214, 0.08, 0.75],
      ];
      for (const [freq, vol, dur] of partials) {
        osc('sine', freq, t, t + dur, vol);
      }
      noise(t, t + 0.025, 'highpass', 3000, 1, 0.16);
      return 1.65;
    }

    case 'bansuri-riff': {
      // Soft bamboo flute pentatonic phrase with gentle breathiness.
      const f = track(ctx.createBiquadFilter());
      f.type = 'lowpass';
      f.frequency.setValueAtTime(1950, t);
      f.connect(dest);
      const phrase = [
        [587.33, 0, 0.22],
        [659.25, 0.2, 0.22],
        [783.99, 0.4, 0.28],
        [880.0, 0.66, 0.2],
        [783.99, 0.84, 0.48],
      ];
      for (const [freq, off, dur] of phrase) {
        const { g } = osc('sine', freq, t + off, t + off + dur, 0.28, f);
        g.gain.linearRampToValueAtTime(0.32, t + off + 0.05);
        osc('triangle', freq, t + off, t + off + dur, 0.08, f);
        noise(t + off, t + off + dur * 0.8, 'bandpass', freq * 2.2, 4, 0.055, f);
      }
      return 1.35;
    }

    default:
      osc('sine', 440, t, t + 0.25, 0.35);
      return 0.28;
  }
}

function clamp(num, min, max) {
  return Math.min(max, Math.max(min, num));
}
