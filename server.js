'use strict';
/**
 * Точка входа: Express (статика + /healthz) и WebSocket на одном порту (process.env.PORT для Render).
 * Отдаются только файлы клиента из белого списка, исходный код сервера и .env недоступны из браузера.
 */
const path = require('path');
const http = require('http');
const express = require('express');
const config = require('./config');
const { Hub } = require('./websocket');
const { TikTokService } = require('./tiktok');
const { GroqClient } = require('./groq');
const { TTSManager } = require('./tts');
const { AIEngine } = require('./ai-engine');

let compression = null;
try { compression = require('compression'); } catch (_) { /* необязательно */ }

const CLIENT_FILES = [
  'index.html', 'style.css', 'app.js', 'avatar-manager.js',
  'audio-manager.js', 'lip-sync.js', 'emotion-manager.js',
];

const app = express();
app.disable('x-powered-by');
if (compression) app.use(compression());

app.get('/healthz', (_req, res) => res.json({ ok: true, uptime: Math.round(process.uptime()) }));

app.get('/', (_req, res) => res.sendFile(path.join(__dirname, 'index.html'), { maxAge: 0 }));
for (const f of CLIENT_FILES) {
  app.get('/' + f, (_req, res) => res.sendFile(path.join(__dirname, f), { maxAge: f === 'index.html' ? 0 : '5m' }));
}

// Библиотеки Three.js и VRM отдаются с вашего же сервера (из npm-пакетов), без внешних CDN.
const nm = path.join(__dirname, 'node_modules');
const vendorOpts = { maxAge: '7d', index: false, dotfiles: 'deny' };
app.use('/vendor/three/build', express.static(path.join(nm, 'three', 'build'), vendorOpts));
app.use('/vendor/three/examples/jsm', express.static(path.join(nm, 'three', 'examples', 'jsm'), vendorOpts));
app.use('/vendor/three-vrm', express.static(path.join(nm, '@pixiv', 'three-vrm', 'lib'), vendorOpts));

app.use(express.static(path.join(__dirname, 'public'), {
  maxAge: '7d', etag: true, index: false, dotfiles: 'deny',
  setHeaders(res, file) {
    if (/\.(vrm|glb)$/i.test(file)) res.setHeader('Content-Type', 'model/gltf-binary');
  },
}));

app.use((_req, res) => res.status(404).type('text/plain').send('Not found'));

const server = http.createServer(app);
const hub = new Hub(server, { adminToken: config.adminToken });
const groq = new GroqClient();
const tts = new TTSManager();
const tiktok = new TikTokService();
const engine = new AIEngine({ groq, tts, hub, tiktok });

hub.on('connection', (ws) => {
  hub.send(ws, {
    type: 'hello',
    needsAuth: !!config.adminToken,
    authorized: hub.isAuthorized(ws),
    ...engine.snapshot(),
  });
});

hub.on('message', (ws, msg, authorized) => {
  // Клиент сообщает, что договорил, доступно всем зрителям страницы
  if (msg.type === 'speech_end') { engine.clientSpeechEnd(Number(msg.uid)); return; }

  if (!authorized) {
    hub.send(ws, { type: 'error', message: 'Нужен токен администратора (ADMIN_TOKEN).' });
    return;
  }
  switch (msg.type) {
    case 'tiktok_connect': tiktok.connect(msg.username); break;
    case 'tiktok_disconnect': tiktok.disconnect(); break;
    case 'tiktok_restart': tiktok.restart(); break;
    case 'manual': engine.manual(String(msg.text || ''), !!msg.verbatim); break;
    case 'set_settings': engine.setSettings(msg.settings || {}); break;
    case 'stop_speech': engine.stop(); break;
    case 'test_emotion':
      hub.broadcast({ type: 'reaction', emotion: String(msg.emotion || 'neutral'), animation: String(msg.animation || 'none') });
      break;
    default: break;
  }
});

server.listen(config.port, '0.0.0.0', () => {
  console.log(`[server] AI VTuber запущен на порту ${config.port}`);
  if (!process.env.GROQ_API_KEY) console.warn('[server] ВНИМАНИЕ: GROQ_API_KEY не задан, ИИ отвечать не будет.');
  if (!config.adminToken) console.warn('[server] ВНИМАНИЕ: ADMIN_TOKEN не задан, панель управления открыта всем, у кого есть ссылка.');
});

function shutdown() {
  console.log('[server] остановка...');
  try { tiktok.disconnect(); } catch (_) { /* ignore */ }
  engine.destroy();
  hub.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
process.on('unhandledRejection', (e) => console.warn('[unhandledRejection]', e && e.message ? e.message : e));
process.on('uncaughtException', (e) => console.error('[uncaughtException]', e));
