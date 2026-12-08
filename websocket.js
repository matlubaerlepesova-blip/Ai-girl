'use strict';
/**
 * WebSocket-хаб: рассылка событий клиентам и приём команд управления.
 * Команды управления защищены ADMIN_TOKEN (если он задан).
 */
const { EventEmitter } = require('events');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

class Hub extends EventEmitter {
  constructor(server, { adminToken = '' } = {}) {
    super();
    this.adminToken = adminToken;
    this.wss = new WebSocketServer({ server, path: '/ws', maxPayload: 64 * 1024 });
    this.authed = new WeakSet();

    this.wss.on('connection', (ws) => {
      ws.isAlive = true;
      ws.bucket = { n: 0, t: Date.now() };
      if (!this.adminToken) this.authed.add(ws);
      ws.on('pong', () => { ws.isAlive = true; });
      ws.on('error', () => {});
      ws.on('message', (raw) => this._onMessage(ws, raw));
      this.emit('connection', ws);
    });

    this.hb = setInterval(() => {
      for (const ws of this.wss.clients) {
        if (!ws.isAlive) { ws.terminate(); continue; }
        ws.isAlive = false;
        try { ws.ping(); } catch (_) { /* ignore */ }
      }
    }, 25000);
  }

  isAuthorized(ws) {
    return !this.adminToken || this.authed.has(ws);
  }

  _onMessage(ws, raw) {
    const now = Date.now();
    if (now - ws.bucket.t > 10000) ws.bucket = { n: 0, t: now };
    if (++ws.bucket.n > 60) return;
    let msg;
    try { msg = JSON.parse(String(raw)); } catch (_) { return; }
    if (!msg || typeof msg.type !== 'string') return;

    if (msg.type === 'auth') {
      const ok = !this.adminToken || (typeof msg.token === 'string' && safeEqual(msg.token, this.adminToken));
      if (ok) this.authed.add(ws); else this.authed.delete(ws);
      this.send(ws, { type: 'auth_result', ok, needsAuth: !!this.adminToken });
      return;
    }
    if (msg.type === 'ping') { this.send(ws, { type: 'pong' }); return; }
    this.emit('message', ws, msg, this.isAuthorized(ws));
  }

  send(ws, obj) {
    if (ws.readyState !== 1) return;
    try { ws.send(JSON.stringify(obj)); } catch (_) { /* ignore */ }
  }

  broadcast(obj) {
    const data = JSON.stringify(obj);
    for (const ws of this.wss.clients) {
      if (ws.readyState !== 1) continue;
      if (ws.bufferedAmount > 8 * 1024 * 1024) continue; // медленный клиент
      try { ws.send(data); } catch (_) { /* ignore */ }
    }
  }

  clientCount() {
    let n = 0;
    for (const ws of this.wss.clients) if (ws.readyState === 1) n++;
    return n;
  }

  close() {
    clearInterval(this.hb);
    try { this.wss.close(); } catch (_) { /* ignore */ }
  }
}

module.exports = { Hub };
