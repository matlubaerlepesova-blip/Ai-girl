/**
 * Синхронизация губ.
 *  Режим "audio": по реальному звуку (AnalyserNode): громкость задаёт раскрытие рта,
 *                 спектральный центроид выбирает гласную (аа/оо/уу/ии/ее).
 *  Режим "text":  по тексту (для голоса браузера и беззвучного режима): гласные русского языка
 *                 превращаются в виземы по таймлайну, на знаках препинания рот закрывается.
 * Без случайного дёргания: при тишине рот плавно закрывается.
 */
const damp = (cur, target, lambda, dt) => cur + (target - cur) * (1 - Math.exp(-lambda * dt));
const clamp01 = (v) => Math.min(1, Math.max(0, v));

const VOWEL_MAP = { 'а': 'aa', 'я': 'aa', 'о': 'oh', 'ё': 'oh', 'у': 'ou', 'ю': 'ou', 'и': 'ih', 'ы': 'ih', 'е': 'ee', 'э': 'ee' };
const VISEMES = ['aa', 'ih', 'ou', 'ee', 'oh'];

/** Треугольная функция принадлежности */
const tri = (x, a, b, c) => (x <= a || x >= c ? 0 : x < b ? (x - a) / (b - a) : (c - x) / (c - b));

export class LipSync {
  constructor() {
    this.mode = 'idle';
    this.analyser = null;
    this.sampleRate = 48000;
    this.td = null;
    this.fd = null;
    this.peak = 0.08;
    this.open = 0;
    this.out = { aa: 0, ih: 0, ou: 0, ee: 0, oh: 0, open: 0 };
    this.timeline = [];
    this.tStart = 0;
    this.tNow = 0;
    this.tOffset = 0;
    this.tEnd = 0;
    this.charStarts = [];
  }

  attachAnalyser(analyser, sampleRate) {
    this.analyser = analyser;
    this.sampleRate = sampleRate || 48000;
    this.td = new Float32Array(analyser.fftSize);
    this.fd = new Uint8Array(analyser.frequencyBinCount);
  }

  startAudio() { this.mode = 'audio'; this.peak = Math.max(this.peak, 0.08); }

  /** Таймлайн по тексту. rate: скорость речи (1 = обычная). */
  startText(text, rate = 1, durationMs = 0) {
    const r = Math.max(0.5, rate);
    const tl = [];
    this.charStarts = [];
    let t = 0;
    const s = String(text).toLowerCase();
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      this.charStarts.push(t);
      let d; let v = null; let amp = 0;
      if (VOWEL_MAP[ch]) { v = VOWEL_MAP[ch]; d = 0.085; amp = 0.62 + ((i * 7) % 5) * 0.07; }
      else if (/[a-zа-я]/.test(ch)) { d = 0.055; amp = ch === 'м' || ch === 'б' || ch === 'п' ? 0 : 0.14; }
      else if (/[,;:\-—]/.test(ch)) { d = 0.22; }
      else if (/[.!?…]/.test(ch)) { d = 0.4; }
      else { d = 0.035; }
      tl.push({ t0: t, t1: t + d / r, v, amp });
      t += d / r;
    }
    // подгоняем под заданную длительность, если известна
    if (durationMs > 0 && t > 0) {
      const k = (durationMs / 1000) / t;
      for (const e of tl) { e.t0 *= k; e.t1 *= k; }
      this.charStarts = this.charStarts.map((x) => x * k);
      t *= k;
    }
    this.timeline = tl;
    this.tNow = 0;
    this.tOffset = 0;
    this.tEnd = t;
    this.mode = 'text';
  }

  /** Подстройка по событию boundary голоса браузера */
  syncChar(charIndex) {
    if (this.mode !== 'text' || !this.charStarts.length) return;
    const i = Math.min(charIndex, this.charStarts.length - 1);
    this.tNow = this.charStarts[i];
  }

  stop() {
    this.mode = 'idle';
    this.timeline = [];
  }

  update(dt) {
    let target = 0;
    const w = { aa: 0, ih: 0, ou: 0, ee: 0, oh: 0 };

    if (this.mode === 'audio' && this.analyser) {
      this.analyser.getFloatTimeDomainData(this.td);
      let sum = 0;
      for (let i = 0; i < this.td.length; i++) sum += this.td[i] * this.td[i];
      const rms = Math.sqrt(sum / this.td.length);
      this.peak = Math.max(rms, this.peak * (1 - 0.35 * dt)); // адаптивная нормировка громкости
      const v = clamp01((rms - 0.012) / Math.max(0.06, this.peak * 0.9));
      target = Math.pow(v, 0.75);

      if (target > 0.05) {
        this.analyser.getByteFrequencyData(this.fd);
        const binHz = this.sampleRate / this.analyser.fftSize;
        let num = 0; let den = 0;
        const lo = Math.floor(200 / binHz); const hi = Math.min(this.fd.length - 1, Math.floor(3800 / binHz));
        for (let i = lo; i <= hi; i++) { const m = this.fd[i] * this.fd[i]; num += m * i * binHz; den += m; }
        const c = den > 0 ? num / den : 1100;
        w.ou = tri(c, 200, 520, 850);
        w.oh = tri(c, 550, 850, 1150);
        w.aa = tri(c, 850, 1250, 1750);
        w.ih = tri(c, 1350, 1850, 2400);
        w.ee = tri(c, 1900, 2600, 4200);
        const s = w.ou + w.oh + w.aa + w.ih + w.ee || 1;
        for (const k of VISEMES) w[k] /= s;
      } else {
        w.aa = 1;
      }
    } else if (this.mode === 'text') {
      this.tNow += dt;
      const t = this.tNow;
      let cur = null;
      // таймлайн отсортирован, ищем текущий символ
      const tl = this.timeline;
      let lo = 0; let hi = tl.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (t < tl[mid].t0) hi = mid - 1; else if (t >= tl[mid].t1) lo = mid + 1; else { cur = tl[mid]; break; }
      }
      if (cur) {
        target = cur.amp;
        if (cur.v) w[cur.v] = 1; else w.ih = 0.5;
      }
      if (t > this.tEnd + 0.3) this.mode = 'idle';
    }

    const attack = 38; const release = 16;
    this.open = damp(this.open, target, target > this.open ? attack : release, dt);
    const o = this.open;
    for (const k of VISEMES) {
      const goal = o * w[k] * (k === 'aa' ? 0.95 : 0.8);
      this.out[k] = damp(this.out[k], goal, 28, dt);
    }
    this.out.open = o;
    if (this.mode === 'idle' && o < 0.01) { for (const k of VISEMES) this.out[k] = 0; this.out.open = 0; }
    return this.out;
  }
}
