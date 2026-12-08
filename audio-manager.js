/**
 * Очередь озвучки на клиенте. Фразы играют строго по очереди, без наложения.
 * Режимы фразы (приходят с сервера):
 *   audio   — mp3 с сервера (Web Audio, синхронизация губ по амплитуде и спектру)
 *   browser — голос браузера speechSynthesis (запасной вариант), губы по тексту
 *   silent  — голос выключен: только субтитры и движение губ по тексту
 */
export class AudioManager {
  /**
   * @param {{lipSync:object, onUtteranceStart:Function, onChunk:Function, onUtteranceEnd:Function, onState:Function}} h
   */
  constructor(h) {
    this.h = h;
    this.ctx = null;
    this.gain = null;
    this.analyser = null;
    this.volume = 1;
    this.rate = 1;
    this.queue = [];
    this.playing = false;
    this.current = null;
    this.src = null;
    this.watchdog = null;
    this.cancelled = new Set();
    this.gen = 0;
    this.ruVoice = null;
    if ('speechSynthesis' in window) {
      const pick = () => {
        const vs = speechSynthesis.getVoices().filter((v) => /^ru/i.test(v.lang));
        this.ruVoice = vs.find((v) => /milena|alena|katya|irina|svetlana|ekaterina|anna|google.*рус|female/i.test(v.name)) || vs[0] || null;
      };
      pick();
      speechSynthesis.addEventListener?.('voiceschanged', pick);
    }
  }

  get running() { return !!this.ctx && this.ctx.state === 'running'; }

  ensureContext() {
    if (this.ctx) return this.ctx;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    this.ctx = new AC();
    this.analyser = this.ctx.createAnalyser();
    this.analyser.fftSize = 1024;
    this.analyser.smoothingTimeConstant = 0.3;
    this.gain = this.ctx.createGain();
    this.gain.gain.value = this.volume;
    // анализатор стоит ДО громкости: губы двигаются, даже если звук убавлен
    this.analyser.connect(this.gain);
    this.gain.connect(this.ctx.destination);
    this.h.lipSync.attachAnalyser(this.analyser, this.ctx.sampleRate);
    return this.ctx;
  }

  async unlock() {
    const ctx = this.ensureContext();
    if (ctx && ctx.state !== 'running') { try { await ctx.resume(); } catch (_) { /* нужен жест пользователя */ } }
    if ('speechSynthesis' in window) { try { speechSynthesis.getVoices(); } catch (_) { /* ignore */ } }
    this.h.onState?.(this.running);
    return this.running;
  }

  setVolume(v) {
    this.volume = Math.min(1, Math.max(0, v));
    if (this.gain) this.gain.gain.value = this.volume;
  }

  setRate(r) { this.rate = Math.min(1.5, Math.max(0.7, r)); }

  /** Новая фраза от сервера */
  enqueue(msg) {
    if (this.cancelled.has(msg.uid)) return;
    const item = { ...msg, gen: this.gen, buffer: null, decoding: null };
    if (msg.mode === 'audio' && msg.audio) {
      const ctx = this.ensureContext();
      if (ctx) item.decoding = this._decode(item);
    }
    this.queue.push(item);
    if (!this.playing) this._next();
  }

  async _decode(item) {
    try {
      const bin = atob(item.audio);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      item.audio = null;
      item.buffer = await new Promise((res, rej) => this.ctx.decodeAudioData(bytes.buffer, res, rej));
    } catch (e) {
      item.buffer = null;
      item.failed = true;
    }
  }

  async _next() {
    if (this.playing) return;
    const item = this.queue.shift();
    if (!item) return;
    this.playing = true;
    this.current = item;
    const myGen = this.gen;
    if (item.idx === 0) this.h.onUtteranceStart?.(item);
    this.h.onChunk?.(item);

    let mode = item.mode;
    if (mode === 'audio') {
      if (item.decoding) await item.decoding;
      if (myGen !== this.gen) return;
      if (!item.buffer || !this.running) mode = this.running === false && item.buffer ? 'silent' : 'browser';
    }
    if (mode === 'browser' && !('speechSynthesis' in window)) mode = 'silent';

    try {
      if (mode === 'audio') await this._playAudio(item, myGen);
      else if (mode === 'browser') await this._playBrowser(item, myGen);
      else await this._playSilent(item, myGen);
    } catch (_) { /* переходим к следующей */ }

    if (myGen !== this.gen) return;
    this.h.lipSync.stop();
    const last = item.idx === item.total - 1;
    this.current = null;
    this.playing = false;
    if (last) this.h.onUtteranceEnd?.(item);
    this._next();
  }

  _playAudio(item, gen) {
    return new Promise((resolve) => {
      const src = this.ctx.createBufferSource();
      src.buffer = item.buffer;
      src.playbackRate.value = this.rate;
      src.connect(this.analyser);
      this.src = src;
      this.h.lipSync.startAudio();
      const done = () => { clearTimeout(this.watchdog); this.src = null; resolve(); };
      src.onended = done;
      this.watchdog = setTimeout(done, (item.buffer.duration / this.rate) * 1000 + 1500);
      src.start();
    });
  }

  _playBrowser(item, gen) {
    return new Promise((resolve) => {
      const u = new SpeechSynthesisUtterance(item.text);
      u.lang = 'ru-RU';
      if (this.ruVoice) u.voice = this.ruVoice;
      u.rate = this.rate;
      u.volume = this.volume;
      this.h.lipSync.startText(item.text, this.rate * 1.05);
      const done = () => { clearTimeout(this.watchdog); resolve(); };
      u.onboundary = (e) => { if (typeof e.charIndex === 'number') this.h.lipSync.syncChar(e.charIndex); };
      u.onend = done;
      u.onerror = done;
      this.watchdog = setTimeout(done, 3000 + item.text.length * 140);
      try { speechSynthesis.cancel(); speechSynthesis.speak(u); } catch (_) { done(); }
    });
  }

  _playSilent(item, gen) {
    return new Promise((resolve) => {
      const ms = Math.max(700, item.text.length * 62 / this.rate);
      this.h.lipSync.startText(item.text, this.rate, ms);
      clearTimeout(this.watchdog);
      this.watchdog = setTimeout(resolve, ms + 200);
    });
  }

  /** Остановить речь и очистить очередь. Возвращает uid прерванной фразы, если была. */
  stop() {
    const interrupted = this.current ? this.current.uid : null;
    if (interrupted != null) this.cancelled.add(interrupted);
    for (const q of this.queue) this.cancelled.add(q.uid);
    if (this.cancelled.size > 50) this.cancelled = new Set([...this.cancelled].slice(-20));
    this.gen += 1;
    this.queue = [];
    clearTimeout(this.watchdog);
    if (this.src) { try { this.src.onended = null; this.src.stop(); } catch (_) { /* ignore */ } this.src = null; }
    if ('speechSynthesis' in window) { try { speechSynthesis.cancel(); } catch (_) { /* ignore */ } }
    this.h.lipSync.stop();
    this.playing = false;
    this.current = null;
    this.h.onUtteranceEnd?.(null);
  }
}
