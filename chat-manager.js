'use strict';
/**
 * Приём комментариев зрителей: фильтрация (спам, повторы, токсичность, частота),
 * оценка важности и выбор того, на что стоит ответить.
 */
const config = require('./config');

const BLOCK = /(?<![а-яё])(?:хуй|хуе|хуя|хуё|пизд|еба[нтлш]|ёба|бляд|блят|сука|суки|мудак|пидор|пидар|гондон|залуп|шлюх|долбо[еёй]б|нахуй|сдохни|убей\s+себя|нацист|чурк|хач[и ]|негр)/i;
const QUESTION_START = /^(как|что|почему|зачем|кто|где|когда|сколько|какой|какая|какие|чем|откуда|а\s+ты|ты\s+)/i;

function normalizeKey(t) {
  return t.toLowerCase().replace(/ё/g, 'е').replace(/[^a-zа-я0-9]+/g, ' ').trim();
}

function clean(raw) {
  return String(raw || '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/[«»"]/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

class ChatManager {
  /**
   * @param {{personaName:string, isSupporter:(userId:string)=>boolean}} opts
   */
  constructor(opts = {}) {
    this.personaName = (opts.personaName || '').toLowerCase();
    this.isSupporter = opts.isSupporter || (() => false);
    this.pending = [];
    this.recentList = [];
    this.lastByUser = new Map();
    this.seenText = new Map();
    this.userText = new Map();
    this.seenUsers = new Set();
    this.answered = new Map(); // userId -> [timestamps]
    this.counter = 0;
    this.stats = { accepted: 0, dropped: 0, reasons: {} };
  }

  _drop(reason) {
    this.stats.dropped += 1;
    this.stats.reasons[reason] = (this.stats.reasons[reason] || 0) + 1;
    return { accepted: false, reason };
  }

  /** @returns {{accepted:boolean, reason?:string, entry?:object}} */
  ingest(ev, opts = {}) {
    const now = Date.now();
    let text = clean(ev.text);
    if (!text) return this._drop('empty');
    if (text.length > config.chat.maxTextLength) text = text.slice(0, config.chat.maxTextLength);
    const userKey = ev.userId || ev.uniqueId || ev.nickname || 'anon';

    const last = this.lastByUser.get(userKey) || 0;
    if (now - last < config.chat.userMinIntervalMs) return this._drop('rate');

    if (BLOCK.test(text)) return this._drop('toxic');
    if (/(.)\1{7,}/u.test(text)) return this._drop('spam');
    if (/https?:\/\/|www\.|\b[a-z0-9-]+\.(com|ru|net|org|me|ly|io)\b/i.test(text)) return this._drop('link');

    const key = normalizeKey(text);
    const seen = this.seenText.get(key);
    if (key && seen && now - seen < config.chat.duplicateWindowMs) return this._drop('dup');
    const uk = `${userKey}|${key}`;
    const useen = this.userText.get(uk);
    if (key && useen && now - useen < config.chat.sameUserDuplicateWindowMs) return this._drop('dup_user');

    this.lastByUser.set(userKey, now);
    if (key) { this.seenText.set(key, now); this.userText.set(uk, now); }
    this._gc(now);

    const hasLetters = /[a-zа-яё]/i.test(text);
    const isQuestion = text.includes('?') || QUESTION_START.test(text);
    const firstTime = !this.seenUsers.has(userKey);
    this.seenUsers.add(userKey);

    let score = 1;
    if (isQuestion) score += 2.5;
    if (text.length >= 12 && text.length <= 140) score += 1;
    if (text.length < 4) score -= 1;
    if (firstTime) score += 1.5;
    if (this.personaName && text.toLowerCase().includes(this.personaName)) score += 2;
    if (opts.boost) score += opts.boost;
    if (this.isSupporter(ev.userId)) score += 2;
    const recentAnswers = (this.answered.get(userKey) || []).filter((t) => now - t < 300000).length;
    score -= recentAnswers * 1.2;

    const entry = {
      id: ++this.counter,
      userId: ev.userId || '',
      key: userKey,
      nick: (ev.nickname || ev.uniqueId || 'зритель').slice(0, 40),
      uniqueId: ev.uniqueId || '',
      text,
      at: now,
      score,
      isQuestion,
      aiEligible: hasLetters,
    };
    this.stats.accepted += 1;
    this.recentList.push(entry);
    if (this.recentList.length > config.chat.recentKeep) this.recentList.shift();
    if (entry.aiEligible) {
      this.pending.push(entry);
      if (this.pending.length > config.chat.maxPending) {
        this.pending.sort((a, b) => b.score - a.score);
        this.pending.length = config.chat.maxPending;
      }
    }
    return { accepted: true, entry };
  }

  _gc(now) {
    if (this.seenText.size > 400) {
      for (const [k, t] of this.seenText) if (now - t > config.chat.duplicateWindowMs) this.seenText.delete(k);
    }
    if (this.userText.size > 600) {
      for (const [k, t] of this.userText) if (now - t > config.chat.sameUserDuplicateWindowMs) this.userText.delete(k);
    }
    if (this.lastByUser.size > 600) {
      for (const [k, t] of this.lastByUser) if (now - t > 60000) this.lastByUser.delete(k);
    }
  }

  expire(now = Date.now()) {
    this.pending = this.pending.filter((e) => now - e.at <= config.chat.commentMaxAgeMs);
  }

  hasPending() {
    return this.pending.length > 0;
  }

  /** Лучший комментарий с оценкой не ниже minScore (очень старые берутся без порога). */
  takeBest(minScore = 0, now = Date.now()) {
    this.expire(now);
    if (!this.pending.length) return null;
    let best = null;
    for (const e of this.pending) {
      const age = (now - e.at) / 1000;
      const eff = e.score + Math.min(age / 10, 2); // ожидание повышает шанс
      const forced = age > 30;
      if (eff < minScore && !forced) continue;
      if (!best || eff > best.eff) best = { e, eff };
    }
    if (!best) return null;
    this.pending = this.pending.filter((e) => e !== best.e);
    const arr = (this.answered.get(best.e.key) || []).filter((t) => now - t < 300000);
    arr.push(now);
    this.answered.set(best.e.key, arr);
    return best.e;
  }

  /** Несколько других ожидающих комментариев для контекста. */
  peekOthers(n = 3) {
    return this.pending.slice().sort((a, b) => b.score - a.score).slice(0, n);
  }

  recent(n = 10) {
    return this.recentList.slice(-n);
  }

  clear() {
    this.pending = [];
  }
}

module.exports = { ChatManager, clean };
