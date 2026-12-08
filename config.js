'use strict';
/**
 * Единая конфигурация. Все секреты берутся ТОЛЬКО из переменных окружения.
 * Реакции на подарки и другие события настраиваются в разделе REACTIONS ниже.
 */
try { require('dotenv').config(); } catch (_) { /* dotenv нужен только для локального запуска */ }

const env = process.env;
const num = (v, d, min = -Infinity, max = Infinity) => {
  if (v === undefined || v === '') return d;
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d;
};

const config = {
  port: num(env.PORT, 3000, 1, 65535),
  adminToken: env.ADMIN_TOKEN || '',

  persona: {
    name: (env.VTUBER_NAME || 'Мия').trim(),
    extra: (env.VTUBER_PERSONA_EXTRA || '').trim(),
  },

  groq: {
    model: env.GROQ_MODEL || 'llama-3.3-70b-versatile',
    temperature: 0.85,
    maxTokens: 260,
    timeoutMs: 15000,
    minIntervalMs: num(env.GROQ_MIN_INTERVAL_MS, 1200, 0, 60000),
    maxRpm: num(env.GROQ_MAX_RPM, 20, 1, 300),
    maxRetries: 2,
  },

  tts: {
    provider: (env.TTS_PROVIDER || 'edge').toLowerCase(),
    edgeVoice: env.TTS_EDGE_VOICE || 'ru-RU-SvetlanaNeural',
    elevenModel: env.ELEVENLABS_MODEL || 'eleven_multilingual_v2',
    timeoutMs: 15000,
    maxPhraseChars: 170,
    cacheSize: 60,
  },

  tiktok: {
    signApiKey: env.TIKTOK_SIGN_API_KEY || '',
    reconnectMinMs: 4000,
    reconnectMaxMs: 60000,
    offlineRetryMs: 30000,
    offlineMaxRetries: 40,
  },

  defaults: {
    aiEnabled: true,
    voiceEnabled: true,
    replyDelaySec: num(env.DEFAULT_REPLY_DELAY_SEC, 8, 2, 60),
    reactionFreq: num(env.DEFAULT_REACTION_FREQ, 0.7, 0, 1),
  },

  chat: {
    maxTextLength: 220,
    userMinIntervalMs: 2500,
    duplicateWindowMs: 45000,
    sameUserDuplicateWindowMs: 300000,
    commentMaxAgeMs: 60000,
    maxPending: 30,
    recentKeep: 14,
  },

  ai: {
    maxReplyChars: 240,
    historyKeep: 8,
    summarizeEvery: 10,
    idleAfterSec: 50,
    idleEverySec: 90,
    maxQueue: 40,
  },

  /**
   * НАСТРОЙКИ РЕАКЦИЙ. Меняйте под себя.
   *  emotion: laugh | joy | surprise | thinking | sad | neutral
   *  animation: nod | wave | bounce | none
   *  speak: произносить ли благодарность голосом
   *  style: подсказка для ИИ, как именно реагировать
   */
  reactions: {
    gifts: {
      streakFlushMs: 3500,
      mergeWindowMs: 6000,
      tiers: [
        { name: 'small', minDiamonds: 0, emotion: 'joy', animation: 'nod', speak: true, style: 'Поблагодари коротко и тепло, одно предложение.' },
        { name: 'medium', minDiamonds: 30, emotion: 'joy', animation: 'wave', speak: true, style: 'Поблагодари искренне и с радостью, одно-два предложения.' },
        { name: 'big', minDiamonds: 200, emotion: 'laugh', animation: 'bounce', speak: true, style: 'Очень обрадуйся, горячо поблагодари, два предложения.' },
        { name: 'huge', minDiamonds: 1000, emotion: 'surprise', animation: 'bounce', speak: true, style: 'Ты в полном восторге и удивлении, поблагодари от души, два-три предложения.' },
      ],
      // Переопределения по названию подарка (названия берутся из TikTok как есть)
      byName: {
        'Rose': { emotion: 'joy', animation: 'wave' },
        'Finger Heart': { emotion: 'joy', animation: 'nod' },
      },
    },
    follow: { emotion: 'joy', animation: 'wave', style: 'Тепло поприветствуй нового подписчика и поблагодари.' },
    subscribe: { emotion: 'surprise', animation: 'bounce', style: 'Очень обрадуйся и горячо поблагодари за подписку на эфир.' },
    share: { emotion: 'joy', animation: 'nod', style: 'Коротко поблагодари за то, что поделился трансляцией.' },
    likes: { everyN: 120, minIntervalMs: 70000, emotion: 'joy', animation: 'none', style: 'Порадуйся активности зрителей в целом, не благодари каждого.' },
  },
};

module.exports = config;
