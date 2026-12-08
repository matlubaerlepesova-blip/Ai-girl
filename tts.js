'use strict';
/**
 * TTS-адаптер. Провайдеры подключаются по цепочке с автоматическим откатом:
 *   edge        — Microsoft Edge TTS через npm msedge-tts (бесплатно, без ключа, неофициальный доступ)
 *   google      — Google Translate TTS (бесплатно, без ключа, неофициально, голос проще)
 *   elevenlabs  — ElevenLabs (нужен ELEVENLABS_API_KEY; есть ограниченный бесплатный тариф)
 * Если все провайдеры недоступны, возвращается null, и браузер озвучивает сам (speechSynthesis).
 *
 * Чтобы добавить свой сервис: создайте объект {name, available(), synth(text)} и добавьте в this.providers.
 */
const { EventEmitter } = require('events');
const config = require('./config');

/** Делит текст на фразы по знакам препинания, не длиннее max символов. */
function splitPhrases(text, max = config.tts.maxPhraseChars) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  const sentences = clean.match(/[^.!?…]+[.!?…]*/g) || [clean];
  const out = [];
  let buf = '';
  const push = () => { if (buf.trim()) out.push(buf.trim()); buf = ''; };
  for (let s of sentences) {
    s = s.trim();
    if (!s) continue;
    while (s.length > max) {
      let cut = s.lastIndexOf(',', max);
      if (cut < max * 0.4) cut = s.lastIndexOf(' ', max);
      if (cut < 1) cut = max;
      const head = s.slice(0, cut + 1).trim();
      if (buf && (buf + ' ' + head).length > max) push();
      buf = buf ? buf + ' ' + head : head;
      push();
      s = s.slice(cut + 1).trim();
    }
    if (buf && (buf + ' ' + s).length > max) push();
    buf = buf ? buf + ' ' + s : s;
    // короткие предложения склеиваем, длинные отправляем сразу
    if (buf.length > 60) push();
  }
  push();
  return out;
}

function withTimeout(promise, ms, label) {
  let t;
  const timeout = new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`${label}: таймаут`)), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(t));
}

function collect(stream, ms) {
  return withTimeout(new Promise((resolve, reject) => {
    const chunks = [];
    stream.on('data', (c) => chunks.push(Buffer.from(c)));
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('close', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
  }), ms, 'edge-tts');
}

class TTSManager extends EventEmitter {
  constructor() {
    super();
    this.cache = new Map();
    this.state = 'idle';
    this.lastError = null;
    this.lastProvider = null;
    this.fails = {};
    this.pausedUntil = {};

    this.providers = {
      edge: {
        name: 'edge',
        available: () => true,
        synth: (text) => this._edge(text),
      },
      google: {
        name: 'google',
        available: () => true,
        synth: (text) => this._google(text),
      },
      elevenlabs: {
        name: 'elevenlabs',
        available: () => !!process.env.ELEVENLABS_API_KEY && !!process.env.ELEVENLABS_VOICE_ID,
        synth: (text) => this._eleven(text),
      },
    };

    const first = this.providers[config.tts.provider] ? config.tts.provider : 'edge';
    const rest = ['edge', 'google', 'elevenlabs'].filter((n) => n !== first);
    this.chain = [first, ...rest];
  }

  status() {
    return { state: this.state, provider: this.lastProvider || this.chain[0], error: this.lastError };
  }

  _set(state, error = null) {
    const changed = state !== this.state || error !== this.lastError;
    this.state = state;
    this.lastError = error;
    if (changed) this.emit('state', this.status());
  }

  /** @returns {Promise<{buffer:Buffer, mime:string, provider:string}|null>} */
  async synthesize(text) {
    const key = text;
    if (this.cache.has(key)) {
      const v = this.cache.get(key);
      this.cache.delete(key);
      this.cache.set(key, v);
      return v;
    }
    let lastErr = null;
    for (const name of this.chain) {
      const p = this.providers[name];
      if (!p || !p.available()) continue;
      if ((this.pausedUntil[name] || 0) > Date.now()) continue;
      try {
        const res = await p.synth(text);
        if (!res || !res.buffer || res.buffer.length < 200) throw new Error('пустое аудио');
        this.fails[name] = 0;
        this.lastProvider = name;
        this._set(name === this.chain[0] ? 'ok' : 'fallback', name === this.chain[0] ? null : `Основной TTS недоступен, используется ${name}`);
        const out = { buffer: res.buffer, mime: res.mime, provider: name };
        this.cache.set(key, out);
        if (this.cache.size > config.tts.cacheSize) this.cache.delete(this.cache.keys().next().value);
        return out;
      } catch (e) {
        lastErr = e;
        this.fails[name] = (this.fails[name] || 0) + 1;
        if (this.fails[name] >= 3) this.pausedUntil[name] = Date.now() + 60000;
        console.warn(`[tts] ${name}: ${e.message}`);
      }
    }
    this._set('browser', lastErr ? `Серверный TTS недоступен (${lastErr.message}). Голос браузера.` : 'Серверный TTS недоступен. Голос браузера.');
    return null;
  }

  async _edge(text) {
    const mod = await import('msedge-tts');
    const { MsEdgeTTS, OUTPUT_FORMAT } = mod.MsEdgeTTS ? mod : (mod.default || mod);
    const tts = new MsEdgeTTS();
    try {
      await withTimeout(tts.setMetadata(config.tts.edgeVoice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3), config.tts.timeoutMs, 'edge-tts connect');
      const res = tts.toStream(text);
      const stream = (res && res.audioStream) || res;
      const buffer = await collect(stream, config.tts.timeoutMs);
      return { buffer, mime: 'audio/mpeg' };
    } finally {
      try { if (typeof tts.close === 'function') tts.close(); } catch (_) { /* ignore */ }
    }
  }

  async _google(text) {
    const url = 'https://translate.google.com/translate_tts?ie=UTF-8&client=tw-ob&tl=ru&total=1&idx=0'
      + `&textlen=${text.length}&q=${encodeURIComponent(text.slice(0, 200))}`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), config.tts.timeoutMs);
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36', Referer: 'https://translate.google.com/' },
        signal: ctrl.signal,
      });
      if (!res.ok) throw new Error(`google tts HTTP ${res.status}`);
      return { buffer: Buffer.from(await res.arrayBuffer()), mime: 'audio/mpeg' };
    } finally {
      clearTimeout(timer);
    }
  }

  async _eleven(text) {
    const voice = encodeURIComponent(process.env.ELEVENLABS_VOICE_ID);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), config.tts.timeoutMs);
    try {
      const res = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${voice}?output_format=mp3_44100_64`, {
        method: 'POST',
        headers: { 'xi-api-key': process.env.ELEVENLABS_API_KEY, 'Content-Type': 'application/json', Accept: 'audio/mpeg' },
        body: JSON.stringify({ text, model_id: config.tts.elevenModel, voice_settings: { stability: 0.45, similarity_boost: 0.8 } }),
        signal: ctrl.signal,
      });
      if (!res.ok) throw new Error(`elevenlabs HTTP ${res.status}`);
      return { buffer: Buffer.from(await res.arrayBuffer()), mime: 'audio/mpeg' };
    } finally {
      clearTimeout(timer);
    }
  }
}

module.exports = { TTSManager, splitPhrases };
