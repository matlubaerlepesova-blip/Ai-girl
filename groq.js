'use strict';
/**
 * Клиент Groq API (OpenAI-совместимый endpoint).
 * Ключ читается ТОЛЬКО из process.env.GROQ_API_KEY на сервере и никогда не уходит клиенту.
 * Есть: последовательная очередь, ограничение RPM, минимальный интервал, таймаут,
 * повторы при 429/5xx, "предохранитель" при серии ошибок.
 */
const { EventEmitter } = require('events');
const config = require('./config');

const ENDPOINT = 'https://api.groq.com/openai/v1/chat/completions';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class GroqError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = 'GroqError';
    this.code = code;
    Object.assign(this, extra);
  }
}

class GroqClient extends EventEmitter {
  constructor() {
    super();
    this.state = this.isConfigured() ? 'ok' : 'nokey';
    this.lastError = null;
    this.failures = 0;
    this.cooldownUntil = 0;
    this.stamps = [];
    this.lastCallAt = 0;
    this._chain = Promise.resolve();
  }

  get apiKey() {
    return process.env.GROQ_API_KEY || '';
  }

  isConfigured() {
    return this.apiKey.trim().length > 0;
  }

  status() {
    return {
      state: this.isConfigured() ? this.state : 'nokey',
      error: this.lastError,
      cooldownLeftSec: Math.max(0, Math.ceil((this.cooldownUntil - Date.now()) / 1000)),
    };
  }

  _set(state, error = null) {
    const changed = state !== this.state || error !== this.lastError;
    this.state = state;
    this.lastError = error;
    if (changed) this.emit('state', this.status());
  }

  /** Запросы выполняются строго по очереди. */
  chat(opts) {
    const run = () => this._chat(opts);
    const p = this._chain.then(run, run);
    this._chain = p.catch(() => {});
    return p;
  }

  async _chat({ messages, temperature = config.groq.temperature, maxTokens = config.groq.maxTokens, json = true, model = config.groq.model }) {
    if (!this.isConfigured()) {
      this._set('nokey', 'GROQ_API_KEY не задан');
      throw new GroqError('nokey', 'GROQ_API_KEY не задан');
    }
    const now = Date.now();
    if (now < this.cooldownUntil) {
      throw new GroqError('cooldown', 'Groq временно отключён после ошибок, ждём восстановления');
    }
    this.stamps = this.stamps.filter((t) => now - t < 60000);
    if (this.stamps.length >= config.groq.maxRpm) {
      throw new GroqError('local_rate', 'Локальный лимит запросов в минуту исчерпан');
    }
    const wait = this.lastCallAt + config.groq.minIntervalMs - now;
    if (wait > 0) await sleep(wait);

    let useJson = json;
    let lastErr = null;
    for (let attempt = 0; attempt <= config.groq.maxRetries; attempt++) {
      this.stamps.push(Date.now());
      this.lastCallAt = Date.now();
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), config.groq.timeoutMs);
      try {
        const body = { model, messages, temperature, max_tokens: maxTokens };
        if (useJson) body.response_format = { type: 'json_object' };
        const res = await fetch(ENDPOINT, {
          method: 'POST',
          headers: { Authorization: `Bearer ${this.apiKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: ctrl.signal,
        });
        if (res.ok) {
          const data = await res.json();
          const text = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
          if (!text) throw new GroqError('empty', 'Groq вернул пустой ответ');
          this.failures = 0;
          this._set('ok', null);
          return String(text);
        }
        const errText = (await res.text().catch(() => '')).slice(0, 200);
        if (res.status === 401 || res.status === 403) {
          this.cooldownUntil = Date.now() + 5 * 60000;
          this._set('error', 'Groq отклонил ключ (401/403). Проверьте GROQ_API_KEY');
          throw new GroqError('auth', 'Неверный GROQ_API_KEY', { status: res.status });
        }
        if (res.status === 400 && useJson) {
          useJson = false; // модель может не поддерживать json_object
          lastErr = new GroqError('bad_request', `400: ${errText}`);
          continue;
        }
        if (res.status === 429 || res.status >= 500) {
          const ra = Number(res.headers.get('retry-after'));
          const delay = Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 15000) : 1500 * (attempt + 1);
          lastErr = new GroqError(res.status === 429 ? 'rate_limited' : 'server', `Groq ${res.status}`, { status: res.status });
          if (attempt < config.groq.maxRetries && delay <= 15000) {
            await sleep(delay);
            continue;
          }
          throw lastErr;
        }
        throw new GroqError('http', `Groq HTTP ${res.status}: ${errText}`, { status: res.status });
      } catch (e) {
        if (e instanceof GroqError && ['auth', 'nokey', 'http', 'empty'].includes(e.code)) {
          this._fail(e);
          throw e;
        }
        lastErr = e.name === 'AbortError' ? new GroqError('timeout', 'Groq не ответил вовремя') : e;
        if (attempt < config.groq.maxRetries) {
          await sleep(1000 * (attempt + 1));
          continue;
        }
        this._fail(lastErr);
        throw lastErr;
      } finally {
        clearTimeout(timer);
      }
    }
    this._fail(lastErr);
    throw lastErr || new GroqError('unknown', 'Неизвестная ошибка Groq');
  }

  _fail(err) {
    this.failures += 1;
    const msg = (err && err.message) || 'ошибка';
    if (this.failures >= 3) {
      this.cooldownUntil = Date.now() + 30000;
      this._set('error', `${msg} (пауза 30 с)`);
    } else {
      this._set('error', msg);
    }
  }
}

module.exports = { GroqClient, GroqError };
