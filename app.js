/**
 * Клиент: связывает WebSocket, 3D-аватар, звук и интерфейс.
 * Параметры URL: ?clean=1 (скрыть шестерёнку), ?chat=0 (скрыть чат), ?token=... (пароль панели)
 */
import { AvatarManager } from './avatar-manager.js';
import { AudioManager } from './audio-manager.js';

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const store = {
  get(k, d) { try { const v = localStorage.getItem('vt_' + k); return v === null ? d : JSON.parse(v); } catch (_) { return d; } },
  set(k, v) { try { localStorage.setItem('vt_' + k, JSON.stringify(v)); } catch (_) { /* ignore */ } },
};
const DEFAULT_MODEL = '/models/character.vrm';

// ---------- сцена ----------
const frame = $('frame');
function fitFrame() {
  const portrait = innerWidth / innerHeight < 0.75;
  frame.classList.toggle('ratio', !portrait);
  requestAnimationFrame(() => avatar.resize(frame.clientWidth, frame.clientHeight));
}

const avatar = new AvatarManager($('stage'), {
  onLoadProgress: (p) => { $('loadBar').style.width = Math.round(p * 100) + '%'; $('loadText').textContent = `Загрузка 3D-модели… ${Math.round(p * 100)}%`; },
});
avatar.onContextLost = () => showLoadError('Графический контекст потерян. Перезагрузите страницу.');
new ResizeObserver(() => avatar.resize(frame.clientWidth, frame.clientHeight)).observe(frame);
addEventListener('resize', fitFrame);

if (params.get('clean') === '1') document.body.classList.add('clean');
let showChat = params.get('chat') !== '0' && store.get('chat', true);
document.body.classList.toggle('nochat', !showChat);
$('chkChat').checked = showChat;

// ---------- фон ----------
function applyBg(name) {
  frame.dataset.bg = name;
  $('selBg').value = name;
  if (name !== 'custom') $('bg').style.backgroundImage = '';
  store.set('bg', name);
}
$('selBg').addEventListener('change', (e) => {
  if (e.target.value === 'custom') $('bgFile').click(); else applyBg(e.target.value);
});
$('bgFile').addEventListener('change', (e) => {
  const f = e.target.files[0];
  if (!f) return;
  const url = URL.createObjectURL(f);
  $('bg').style.backgroundImage = `url("${url}")`;
  applyBg('custom');
});
applyBg(store.get('bg', 'neon') === 'custom' ? 'neon' : store.get('bg', 'neon'));

$('selCam').addEventListener('change', (e) => { avatar.setFraming(e.target.value); store.set('cam', e.target.value); });
avatar.framingName = store.get('cam', 'half');
$('selCam').value = avatar.framingName;

// ---------- модель ----------
function showLoadError(msg) {
  $('loading').hidden = false;
  $('spinner').hidden = true;
  $('loadText').textContent = 'Не удалось загрузить модель';
  $('loadBar').parentElement.hidden = true;
  $('loadErr').hidden = false;
  $('loadErr').textContent = msg;
  $('loadPick').hidden = false;
}

async function loadModel(url, isBlob = false) {
  $('loading').hidden = false;
  $('spinner').hidden = false;
  $('loadErr').hidden = true;
  $('loadPick').hidden = true;
  $('loadBar').parentElement.hidden = false;
  $('loadBar').style.width = '0%';
  $('loadText').textContent = 'Загрузка 3D-модели…';
  try {
    const r = await avatar.loadModel(url);
    $('loading').hidden = true;
    if (!r.vrm) toast('Загружена обычная GLB-модель: доступны дыхание, моргание и губы только если есть morph targets.');
    return true;
  } catch (e) {
    console.error(e);
    const notFound = !isBlob && /404|Failed to fetch|not found|Unexpected token|JSON/i.test(String(e && e.message));
    showLoadError(notFound
      ? 'Файл /models/character.vrm не найден. Положите свою VRM-модель в public/models/character.vrm или загрузите файл вручную.'
      : 'Ошибка чтения модели: ' + (e && e.message ? e.message : 'неизвестная ошибка') + '. Попробуйте другой VRM/GLB файл.');
    return false;
  } finally {
    if (isBlob) setTimeout(() => URL.revokeObjectURL(url), 5000);
  }
}
function pickModelFile(e) {
  const f = e.target.files[0];
  if (f) loadModel(URL.createObjectURL(f), true);
  e.target.value = '';
}
$('modelFile').addEventListener('change', pickModelFile);
$('modelFile2').addEventListener('change', pickModelFile);
addEventListener('dragover', (e) => e.preventDefault());
addEventListener('drop', (e) => {
  e.preventDefault();
  const f = e.dataTransfer && e.dataTransfer.files[0];
  if (f && /\.(vrm|glb|gltf)$/i.test(f.name)) loadModel(URL.createObjectURL(f), true);
});

// ---------- аудио ----------
let curUid = null;
let neutralTimer = null;
const caption = $('caption');
let captionTimer = null;

const audio = new AudioManager({
  lipSync: avatar.lipSync,
  onUtteranceStart: (m) => {
    clearTimeout(neutralTimer);
    curUid = m.uid;
    avatar.setSpeaking(true);
    avatar.setEmotion(m.emotion || 'neutral', Infinity);
  },
  onChunk: (m) => {
    clearTimeout(captionTimer);
    caption.innerHTML = '';
    const s = document.createElement('span');
    s.textContent = m.text;
    caption.appendChild(s);
    caption.classList.add('on');
  },
  onUtteranceEnd: (m) => {
    avatar.setSpeaking(false);
    captionTimer = setTimeout(() => caption.classList.remove('on'), 1400);
    neutralTimer = setTimeout(() => avatar.setEmotion('neutral'), 1200);
    if (m && m.uid != null) send('speech_end', { uid: m.uid }, true);
    curUid = null;
  },
  onState: (running) => { $('start').hidden = running; },
});

$('startBtn').addEventListener('click', async () => {
  await audio.unlock();
  $('start').hidden = true;
  try { if (!document.fullscreenElement && !/iPhone|iPod/.test(navigator.userAgent)) await document.documentElement.requestFullscreen?.(); } catch (_) { /* ignore */ }
  try { if ('wakeLock' in navigator) await navigator.wakeLock.request('screen'); } catch (_) { /* ignore */ }
});
addEventListener('pointerdown', () => { if (!audio.running) audio.unlock(); }, { passive: true });
document.addEventListener('visibilitychange', async () => {
  if (!document.hidden) { try { if ('wakeLock' in navigator) await navigator.wakeLock.request('screen'); } catch (_) { /* ignore */ } }
});

// ---------- WebSocket ----------
let ws = null;
let wsTimer = null;
let wsDelay = 1000;
let needsAuth = false;
let authorized = true;
let token = params.get('token') || store.get('token', '');
let state = null;

function send(type, payload = {}, quiet = false) {
  if (!ws || ws.readyState !== 1) { if (!quiet) toast('Нет соединения с сервером'); return; }
  ws.send(JSON.stringify({ type, ...payload }));
}

function connectWS() {
  clearTimeout(wsTimer);
  ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
  ws.onopen = () => {
    wsDelay = 1000;
    if (token) ws.send(JSON.stringify({ type: 'auth', token }));
  };
  ws.onmessage = (e) => { let m; try { m = JSON.parse(e.data); } catch (_) { return; } handle(m); };
  ws.onclose = () => {
    setPill('pillLive', 'bad', 'OFFLINE');
    wsTimer = setTimeout(connectWS, wsDelay);
    wsDelay = Math.min(15000, wsDelay * 1.7);
  };
  ws.onerror = () => { try { ws.close(); } catch (_) { /* ignore */ } };
}

function handle(m) {
  switch (m.type) {
    case 'hello':
      needsAuth = m.needsAuth; authorized = m.authorized;
      updateAuthUI();
      applyStatus(m);
      break;
    case 'auth_result':
      authorized = m.ok;
      updateAuthUI(m.ok ? '' : 'Неверный токен');
      if (m.ok) store.set('token', token);
      break;
    case 'status': applyStatus(m); break;
    case 'error': toast(m.message); if (needsAuth && !authorized) updateAuthUI(m.message); break;
    case 'speak': audio.enqueue(m); break;
    case 'speech_start': break;
    case 'stop_speech': audio.stop(); break;
    case 'reaction':
      avatar.setEmotion(m.emotion || 'joy', 3500);
      avatar.playReaction(m.animation);
      break;
    case 'gift_overlay': showGift(m); break;
    case 'session_reset': $('gifts').innerHTML = ''; $('chatfeed').innerHTML = ''; break;
    case 'event': onEvent(m); break;
    default: break;
  }
}

// ---------- события на экране ----------
const nameOf = (m) => m.nickname || m.uniqueId || 'зритель';

function onEvent(m) {
  if (m.kind === 'chat') addChat(nameOf(m), m.text);
  else if (m.kind === 'like') { spawnHearts(Math.min(3, m.count || 1)); if (m.total) setCounter('cLikes', '❤ ' + fmt(m.total)); }
  else if (m.kind === 'follow') showBanner(`${nameOf(m)} теперь подписан ✨`);
  else if (m.kind === 'subscribe') showBanner(`${nameOf(m)} оформил(а) подписку 💜`);
  else if (m.kind === 'share') toast(`${nameOf(m)} поделился(ась) эфиром`);
}

function fmt(n) { return n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e4 ? (n / 1e3).toFixed(1) + 'K' : String(n); }
function setCounter(id, text) { $(id).textContent = text; }

function addChat(nick, text) {
  if (!showChat) return;
  const feed = $('chatfeed');
  const d = document.createElement('div');
  d.className = 'msg';
  const b = document.createElement('b'); b.textContent = nick.slice(0, 24);
  d.append(b, document.createTextNode(text.slice(0, 120)));
  feed.appendChild(d);
  while (feed.children.length > 4) feed.firstChild.remove();
  setTimeout(() => d.classList.add('out'), 12000);
  setTimeout(() => d.remove(), 12700);
}

const giftEls = new Map();
function showGift(m) {
  const box = $('gifts');
  let el = giftEls.get(m.key);
  if (!el) {
    el = document.createElement('div');
    el.className = 'gift';
    el.innerHTML = '<span class="ico">🎁</span><span><span class="who"></span><small class="what"></small></span><span class="n"></span>';
    box.appendChild(el);
    giftEls.set(m.key, el);
    while (box.children.length > 4) { const f = box.firstChild; for (const [k, v] of giftEls) if (v === f) giftEls.delete(k); f.remove(); }
  }
  el.querySelector('.who').textContent = nameOf(m);
  el.querySelector('.what').textContent = m.giftName || 'подарок';
  const n = el.querySelector('.n');
  const text = '×' + m.count;
  if (n.textContent !== text) { n.textContent = text; el.classList.remove('bump'); void el.offsetWidth; el.classList.add('bump'); }
  if (m.tier === 'big' || m.tier === 'huge') el.classList.add('big');
  clearTimeout(el._t);
  el._t = setTimeout(() => { el.classList.add('out'); setTimeout(() => { el.remove(); giftEls.delete(m.key); }, 520); }, m.done ? 5000 : 7000);
  if (m.done && (m.tier === 'big' || m.tier === 'huge')) showBanner(`${nameOf(m)} · ${m.giftName || 'подарок'} ×${m.count} 🎉`);
}

let bannerT = null;
function showBanner(text) {
  const b = $('banner');
  b.textContent = text;
  b.classList.remove('show'); void b.offsetWidth; b.classList.add('show');
  clearTimeout(bannerT);
}

let lastHeart = 0;
function spawnHearts(n) {
  const now = performance.now();
  if (now - lastHeart < 250) return;
  lastHeart = now;
  const box = $('hearts');
  if (box.children.length > 14) return;
  for (let i = 0; i < n; i++) {
    const h = document.createElement('i');
    h.textContent = ['❤', '💖', '💗', '💜'][Math.floor(Math.random() * 4)];
    h.style.setProperty('--dx', (Math.random() * 50 - 25) + 'px');
    h.style.left = Math.random() * 30 + 'px';
    box.appendChild(h);
    setTimeout(() => h.remove(), 2700);
  }
}

let toastT = null;
function toast(text) {
  const c = $('caption');
  if (c.classList.contains('on')) return;
  c.innerHTML = '';
  const s = document.createElement('span'); s.textContent = text; c.appendChild(s);
  c.classList.add('on');
  clearTimeout(toastT);
  toastT = setTimeout(() => c.classList.remove('on'), 3500);
}

// ---------- статусы ----------
function setPill(id, cls, text) {
  const p = $(id);
  p.className = 'pill ' + cls;
  p.querySelector('span').textContent = text;
}

const LIVE_TEXT = {
  idle: ['Не подключено', ''], connecting: ['Подключение…', 'warn'], connected: ['Подключено', 'ok'],
  reconnecting: ['Переподключение…', 'warn'], offline: ['Эфир не найден', 'warn'], ended: ['Эфир завершён', 'warn'],
  error: ['Ошибка', 'bad'], disconnected: ['Отключено', ''],
};
const AI_TEXT = { ok: ['AI: готов', 'ok'], thinking: ['AI: думает', 'warn'], disabled: ['AI: выкл', ''], nokey: ['AI: нет ключа', 'bad'], error: ['AI: ошибка', 'bad'] };
const TTS_TEXT = { idle: ['TTS: ожидание', ''], ok: ['TTS: ок', 'ok'], fallback: ['TTS: запасной', 'warn'], browser: ['TTS: браузер', 'warn'], error: ['TTS: ошибка', 'bad'] };

function applyStatus(s) {
  state = s;
  const t = s.tiktok || {};
  const [lt, lc] = LIVE_TEXT[t.state] || LIVE_TEXT.idle;
  setPill('pillLive', lc, t.state === 'connected' ? 'LIVE' : 'OFF');
  $('liveStatus').textContent = lt + (t.username ? ` (@${t.username})` : '');
  $('stLive').textContent = lt;
  $('liveErr').hidden = !t.error;
  $('liveErr').textContent = t.error || '';
  $('liveInfo').textContent = t.state === 'connected'
    ? `Аккаунт: @${t.username} · Room ID: ${t.roomId || '—'} · зрителей: ${t.viewers || 0} · лайков: ${t.likes || 0}` : '';
  if (t.username && !$('userInput').value) $('userInput').value = t.username;
  setCounter('cViewers', '👁 ' + fmt(t.viewers || 0));
  setCounter('cLikes', '❤ ' + fmt(t.likes || 0));

  const [at, ac] = AI_TEXT[s.ai.state] || AI_TEXT.ok;
  setPill('pillAi', ac, 'AI');
  $('stAi').textContent = at.replace('AI: ', '');
  $('aiErr').hidden = !s.ai.error;
  $('aiErr').textContent = s.ai.error || '';
  const [tt, tc] = TTS_TEXT[s.tts.state] || TTS_TEXT.idle;
  setPill('pillTts', s.settings.voiceEnabled ? tc : '', 'TTS');
  $('stTts').textContent = s.settings.voiceEnabled ? tt.replace('TTS: ', '') + (s.tts.provider ? ` (${s.tts.provider})` : '') : 'выкл';
  $('stQueue').textContent = s.queue;

  const st = s.settings;
  $('btnVoice').textContent = 'Голос: ' + (st.voiceEnabled ? 'вкл' : 'выкл');
  $('btnVoice').classList.toggle('off', !st.voiceEnabled);
  $('btnAi').textContent = 'ИИ: ' + (st.aiEnabled ? 'вкл' : 'выкл');
  $('btnAi').classList.toggle('off', !st.aiEnabled);
  if (!dragging) {
    $('rDelay').value = st.replyDelaySec; $('oDelay').textContent = Math.round(st.replyDelaySec) + ' с';
    $('rFreq').value = Math.round(st.reactionFreq * 100); $('oFreq').textContent = Math.round(st.reactionFreq * 100) + '%';
  }
}

// ---------- панель ----------
const panel = $('panel');
const togglePanel = (v) => { panel.hidden = v === undefined ? !panel.hidden : !v; };
$('gear').addEventListener('click', () => togglePanel());
$('panelClose').addEventListener('click', () => togglePanel(false));
addEventListener('keydown', (e) => { if (e.key === 'p' && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName)) togglePanel(); });

function updateAuthUI(msg) {
  $('authBox').hidden = !(needsAuth && !authorized);
  $('authMsg').textContent = msg || '';
  if (needsAuth && !authorized) panel.hidden = false;
}
$('tokenBtn').addEventListener('click', () => {
  token = $('tokenInput').value.trim();
  send('auth', { token });
});

$('btnConnect').addEventListener('click', () => {
  const u = $('userInput').value.trim();
  if (!u) { $('liveErr').hidden = false; $('liveErr').textContent = 'Введите TikTok username.'; return; }
  store.set('user', u);
  send('tiktok_connect', { username: u });
});
$('btnDisconnect').addEventListener('click', () => send('tiktok_disconnect'));
$('btnRestart').addEventListener('click', () => send('tiktok_restart'));
$('userInput').value = store.get('user', '');

$('btnManual').addEventListener('click', () => {
  const t = $('manualText').value.trim();
  if (!t) return;
  send('manual', { text: t, verbatim: $('manualVerbatim').checked });
  $('manualText').value = '';
});
$('btnVoice').addEventListener('click', () => send('set_settings', { settings: { voiceEnabled: !(state && state.settings.voiceEnabled) } }));
$('btnAi').addEventListener('click', () => send('set_settings', { settings: { aiEnabled: !(state && state.settings.aiEnabled) } }));
$('btnStop').addEventListener('click', () => { audio.stop(); send('stop_speech', {}, true); });

let dragging = false;
for (const id of ['rDelay', 'rFreq']) {
  const el = $(id);
  el.addEventListener('pointerdown', () => { dragging = true; });
  addEventListener('pointerup', () => { dragging = false; });
}
$('rDelay').addEventListener('input', (e) => { $('oDelay').textContent = e.target.value + ' с'; });
$('rDelay').addEventListener('change', (e) => send('set_settings', { settings: { replyDelaySec: Number(e.target.value) } }));
$('rFreq').addEventListener('input', (e) => { $('oFreq').textContent = e.target.value + '%'; });
$('rFreq').addEventListener('change', (e) => send('set_settings', { settings: { reactionFreq: Number(e.target.value) / 100 } }));

const vol = store.get('vol', 100);
$('rVol').value = vol; $('oVol').textContent = vol + '%'; audio.setVolume(vol / 100);
$('rVol').addEventListener('input', (e) => { audio.setVolume(e.target.value / 100); $('oVol').textContent = e.target.value + '%'; store.set('vol', Number(e.target.value)); });
const rate = store.get('rate', 100);
$('rRate').value = rate; $('oRate').textContent = (rate / 100).toFixed(2).replace(/0$/, '') + '×'; audio.setRate(rate / 100);
$('rRate').addEventListener('input', (e) => { audio.setRate(e.target.value / 100); $('oRate').textContent = (e.target.value / 100).toFixed(2).replace(/0$/, '') + '×'; store.set('rate', Number(e.target.value)); });

$('chkChat').addEventListener('change', (e) => { showChat = e.target.checked; store.set('chat', showChat); document.body.classList.toggle('nochat', !showChat); });
$('btnFull').addEventListener('click', () => { document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen?.().catch(() => {}); });
for (const b of document.querySelectorAll('[data-emo]')) {
  b.addEventListener('click', () => {
    const emo = b.dataset.emo;
    avatar.setEmotion(emo, 4000);
    avatar.playReaction(emo === 'joy' ? 'wave' : emo === 'laugh' ? 'bounce' : 'none');
  });
}

// ---------- старт ----------
fitFrame();
avatar.start();
connectWS();
loadModel(DEFAULT_MODEL).then(() => {
  setTimeout(() => { if (!audio.running && $('loading').hidden) $('start').hidden = false; }, 600);
});
