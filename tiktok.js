'use strict';
/**
 * Подключение к TikTok LIVE по username через tiktok-live-connector (неофициальная библиотека).
 * Не требует пароля, cookies, Session ID или Stream Key.
 * Код совместим с версиями 1.x (WebcastPushConnection) и 2.x (TikTokLiveConnection).
 * Эмитит: 'event' (нормализованные события) и 'status'.
 */
const { EventEmitter } = require('events');
const config = require('./config');

function pick(...vals) {
  for (const v of vals) if (v !== undefined && v !== null && v !== '') return v;
  return undefined;
}

function userOf(d) {
  const u = d.user || {};
  return {
    userId: String(pick(d.userId, u.userId, u.id, '') ),
    uniqueId: String(pick(d.uniqueId, u.uniqueId, '')),
    nickname: String(pick(d.nickname, u.nickname, d.uniqueId, u.uniqueId, 'зритель')),
  };
}

function humanError(e) {
  const m = String((e && (e.message || e.exception && e.exception.message)) || e || '');
  if (/offline|not currently live|isn't live|not live|LIVE has ended|UserOffline|room id|roomId/i.test(m)) {
    return 'Эфир не найден: пользователь сейчас не в LIVE или username указан неверно.';
  }
  if (/429|rate.?limit|too many/i.test(m)) return 'TikTok ограничил число запросов. Повтор позже.';
  if (/403|captcha|blocked|sign|forbidden|cloudflare/i.test(m)) {
    return 'TikTok отклонил запрос (возможна блокировка IP сервера или ключа подписи). Повторяем попытку.';
  }
  if (/ENOTFOUND|ECONN|ETIMEDOUT|timeout|network|fetch failed/i.test(m)) return 'Сетевая ошибка при подключении к TikTok.';
  return `Ошибка подключения: ${m.slice(0, 160) || 'неизвестная'}`;
}

class TikTokService extends EventEmitter {
  constructor() {
    super();
    this.conn = null;
    this.username = '';
    this.state = 'idle'; // idle | connecting | connected | reconnecting | offline | ended | error | disconnected
    this.error = null;
    this.roomId = null;
    this.viewers = 0;
    this.likes = 0;
    this.attempt = 0;
    this.timer = null;
    this.want = false;
    this.session = 0;
    this.connectedAt = 0;
  }

  status() {
    return {
      state: this.state, username: this.username, error: this.error, roomId: this.roomId,
      viewers: this.viewers, likes: this.likes, attempt: this.attempt, connectedAt: this.connectedAt,
    };
  }

  _set(state, error = null) {
    this.state = state;
    this.error = error;
    this.emit('status', this.status());
  }

  static normalizeUsername(raw) {
    let s = String(raw || '').trim();
    const m = s.match(/tiktok\.com\/@([^/?#\s]+)/i);
    if (m) s = m[1];
    s = s.replace(/^@+/, '').replace(/\s+/g, '');
    return /^[A-Za-z0-9._]{2,40}$/.test(s) ? s : '';
  }

  async connect(raw) {
    const name = TikTokService.normalizeUsername(raw);
    if (!name) {
      this._set('error', 'Некорректный username TikTok. Используйте только буквы, цифры, точку и подчёркивание.');
      return false;
    }
    this._teardown();
    this.username = name;
    this.want = true;
    this.attempt = 0;
    this.likes = 0;
    this.viewers = 0;
    this.emit('reset');
    return this._open();
  }

  disconnect() {
    this.want = false;
    this._teardown();
    this.roomId = null;
    this._set('disconnected', null);
  }

  restart() {
    if (!this.username) return this._set('error', 'Сначала введите username.');
    this._teardown();
    this.want = true;
    this.attempt = 0;
    return this._open();
  }

  _teardown() {
    this.session += 1;
    clearTimeout(this.timer);
    this.timer = null;
    if (this.conn) {
      const c = this.conn;
      this.conn = null;
      try { c.removeAllListeners(); } catch (_) { /* ignore */ }
      try { c.disconnect(); } catch (_) { /* ignore */ }
    }
  }

  async _open() {
    const my = ++this.session;
    this._set(this.attempt > 0 ? 'reconnecting' : 'connecting', null);
    try {
      const mod = await import('tiktok-live-connector');
      const root = mod.default && !mod.TikTokLiveConnection && !mod.WebcastPushConnection ? mod.default : mod;
      const Ctor = root.TikTokLiveConnection || root.WebcastPushConnection || (mod.default && (mod.default.TikTokLiveConnection || mod.default.WebcastPushConnection));
      if (!Ctor) throw new Error('tiktok-live-connector: не найден класс подключения');

      const key = config.tiktok.signApiKey;
      if (key && root.SignConfig) { try { root.SignConfig.apiKey = key; } catch (_) { /* ignore */ } }
      const opts = { processInitialData: false, enableExtendedGiftInfo: true, fetchRoomInfoOnConnect: true };
      if (key) opts.signApiKey = key;
      const conn = new Ctor(this.username, opts);
      if (my !== this.session) return false;
      this.conn = conn;
      this._bind(conn, my);

      const st = await conn.connect();
      if (my !== this.session) { try { conn.disconnect(); } catch (_) { /* ignore */ } return false; }
      this.roomId = String(pick(st && st.roomId, conn.roomId, '') || '') || null;
      this.attempt = 0;
      this.connectedAt = Date.now();
      this._set('connected', null);
      return true;
    } catch (e) {
      if (my !== this.session) return false;
      const msg = humanError(e);
      console.warn('[tiktok] connect error:', e && e.message);
      const offline = /не в LIVE/.test(msg);
      this._schedule(msg, offline);
      return false;
    }
  }

  _schedule(msg, offline) {
    if (!this.want) return;
    this.attempt += 1;
    if (offline && this.attempt > config.tiktok.offlineMaxRetries) {
      this.want = false;
      this._set('offline', msg + ' Автоповтор остановлен, нажмите «Подключить LIVE» снова.');
      return;
    }
    const delay = offline
      ? config.tiktok.offlineRetryMs
      : Math.min(config.tiktok.reconnectMaxMs, config.tiktok.reconnectMinMs * 2 ** Math.min(this.attempt - 1, 5));
    this._set(offline ? 'offline' : 'reconnecting', `${msg} Повтор через ${Math.round(delay / 1000)} с (попытка ${this.attempt}).`);
    clearTimeout(this.timer);
    const my = this.session;
    this.timer = setTimeout(() => { if (my === this.session && this.want) this._open(); }, delay);
  }

  _bind(conn, my) {
    const guard = (fn) => (d) => {
      if (my !== this.session) return;
      try { fn(d || {}); } catch (e) { console.warn('[tiktok] handler error:', e.message); }
    };
    const out = (ev) => this.emit('event', { ...ev, at: Date.now() });

    conn.on('chat', guard((d) => out({ type: 'chat', ...userOf(d), text: String(pick(d.comment, d.content, d.text, '')) })));
    conn.on('questionNew', guard((d) => out({ type: 'question', ...userOf(d), text: String(pick(d.questionText, d.text, d.content, '')) })));
    conn.on('gift', guard((d) => {
      const det = d.giftDetails || d.gift || {};
      const rep = pick(d.repeatEnd, d.repeat_end);
      out({
        type: 'gift', ...userOf(d),
        giftId: pick(d.giftId, det.id, det.giftId),
        giftName: pick(d.giftName, det.giftName, det.name) || null,
        giftType: pick(d.giftType, det.giftType, det.type),
        diamondCount: Number(pick(d.diamondCount, det.diamondCount, det.diamond_count, 0)) || 0,
        repeatCount: Number(pick(d.repeatCount, d.repeat_count, 1)) || 1,
        repeatEnd: rep === true || rep === 1 || rep === '1',
        msgId: pick(d.msgId, d.msgID, d.logId) ? String(pick(d.msgId, d.msgID, d.logId)) : undefined,
      });
    }));
    conn.on('like', guard((d) => {
      const total = Number(pick(d.totalLikeCount, d.total, 0)) || 0;
      if (total) this.likes = Math.max(this.likes, total);
      out({ type: 'like', ...userOf(d), count: Number(pick(d.likeCount, d.count, 1)) || 1, total: this.likes });
    }));
    conn.on('follow', guard((d) => out({ type: 'follow', ...userOf(d) })));
    conn.on('share', guard((d) => out({ type: 'share', ...userOf(d) })));
    conn.on('subscribe', guard((d) => out({ type: 'subscribe', ...userOf(d) })));
    conn.on('member', guard((d) => out({ type: 'member', ...userOf(d) })));
    conn.on('emote', guard((d) => out({ type: 'emote', ...userOf(d) })));
    conn.on('envelope', guard((d) => out({ type: 'envelope', ...userOf(d) })));
    conn.on('roomUser', guard((d) => {
      const v = Number(pick(d.viewerCount, d.viewer_count, d.userCount));
      if (Number.isFinite(v)) {
        this.viewers = v;
        out({ type: 'viewers', viewers: v });
        this.emit('status', this.status());
      }
    }));

    const ended = guard(() => {
      this._teardown();
      this.attempt = 0;
      this._set('ended', 'Трансляция завершена.');
      this._schedule('Трансляция завершена.', true);
    });
    conn.on('streamEnd', ended);
    conn.on('liveEnd', ended);
    conn.on('disconnected', guard(() => {
      if (!this.want) return;
      this._teardown();
      this._schedule('Соединение с TikTok потеряно.', false);
    }));
    conn.on('error', guard((e) => {
      console.warn('[tiktok] error event:', e && (e.message || e.info));
    }));
  }
}

module.exports = { TikTokService };
