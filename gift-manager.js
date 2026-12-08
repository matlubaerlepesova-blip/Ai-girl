'use strict';
/**
 * Обработка подарков: учёт серий (streak), защита от дублей,
 * выбор реакции по ценности подарка и настройкам в config.reactions.gifts.
 *
 * События:
 *   'overlay' — немедленно, для визуального показа (обновление счётчика серии)
 *   'final'   — когда подарок/серия завершена; идёт в очередь ИИ
 */
const { EventEmitter } = require('events');
const config = require('./config');

class GiftManager extends EventEmitter {
  constructor() {
    super();
    this.streaks = new Map();
    this.seenMsg = new Map();
    this.gifters = new Map(); // userId -> {nick, diamonds, count}
    this.total = { gifts: 0, diamonds: 0 };
  }

  isSupporter(userId) {
    return !!userId && this.gifters.has(String(userId));
  }

  topGifters(n = 3) {
    return [...this.gifters.values()].sort((a, b) => b.diamonds - a.diamonds).slice(0, n);
  }

  reactionFor(giftName, totalDiamonds) {
    const cfg = config.reactions.gifts;
    let tier = cfg.tiers[0];
    for (const t of cfg.tiers) if (totalDiamonds >= t.minDiamonds) tier = t;
    const override = giftName && cfg.byName[giftName] ? cfg.byName[giftName] : {};
    return { tier: tier.name, speak: tier.speak, style: tier.style, emotion: tier.emotion, animation: tier.animation, ...override };
  }

  /** @param {object} g нормализованное событие подарка из tiktok.js */
  handle(g) {
    const now = Date.now();
    if (g.msgId) {
      if (this.seenMsg.has(g.msgId)) return;
      this.seenMsg.set(g.msgId, now);
      if (this.seenMsg.size > 500) {
        for (const [k, t] of this.seenMsg) if (now - t > 120000) this.seenMsg.delete(k);
      }
    }

    const streakable = g.giftType === 1;
    const unit = Math.max(0, Number(g.diamondCount) || 0);
    const key = `${g.userId || g.uniqueId}:${g.giftId || g.giftName || 'gift'}`;

    if (!streakable) {
      this._finalize({ ...g, count: Math.max(1, g.repeatCount || 1), unit });
      return;
    }

    let s = this.streaks.get(key);
    if (!s) {
      s = { ...g, unit, count: 0, key, timer: null };
      this.streaks.set(key, s);
    }
    s.count = Math.max(s.count, g.repeatCount || 1);
    s.giftName = g.giftName || s.giftName;
    s.unit = unit || s.unit;
    this.emit('overlay', this._overlay(s, false));

    clearTimeout(s.timer);
    if (g.repeatEnd) {
      this.streaks.delete(key);
      this._finalize(s);
    } else {
      s.timer = setTimeout(() => {
        this.streaks.delete(key);
        this._finalize(s);
      }, config.reactions.gifts.streakFlushMs);
    }
  }

  _overlay(g, done) {
    const total = (g.unit || 0) * (g.count || 1);
    const r = this.reactionFor(g.giftName, total);
    return {
      key: g.key || `${g.userId || g.uniqueId}:${g.giftId || g.giftName}`,
      userId: g.userId, uniqueId: g.uniqueId, nickname: g.nickname,
      giftName: g.giftName || null, count: g.count || 1, diamonds: total,
      tier: r.tier, animation: r.animation, emotion: r.emotion, done,
    };
  }

  _finalize(g) {
    const count = Math.max(1, g.count || 1);
    const diamonds = (g.unit || 0) * count;
    const reaction = this.reactionFor(g.giftName, diamonds);
    const id = String(g.userId || g.uniqueId || '');
    if (id) {
      const prev = this.gifters.get(id) || { nick: g.nickname || g.uniqueId, diamonds: 0, count: 0 };
      prev.diamonds += diamonds;
      prev.count += count;
      prev.nick = g.nickname || prev.nick;
      this.gifters.set(id, prev);
    }
    this.total.gifts += count;
    this.total.diamonds += diamonds;
    const done = { ...g, count, diamonds, reaction };
    this.emit('overlay', this._overlay({ ...g, count }, true));
    this.emit('final', done);
  }

  reset() {
    for (const s of this.streaks.values()) clearTimeout(s.timer);
    this.streaks.clear();
    this.seenMsg.clear();
    this.gifters.clear();
    this.total = { gifts: 0, diamonds: 0 };
  }
}

module.exports = { GiftManager };
