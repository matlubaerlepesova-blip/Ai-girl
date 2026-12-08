/**
 * Эмоции: плавные переходы весов выражений лица VRM и подсказки для позы головы/тела.
 * Имена выражений: happy, sad, relaxed, surprised, angry (в VRM 0.x: Joy, Sorrow, Fun, Surprised).
 */
export const EMOTIONS = {
  neutral:  { expr: {},                          pose: {} },
  joy:      { expr: { happy: 0.7 },              pose: { tilt: 0.07, pitch: -0.02 } },
  laugh:    { expr: { happy: 1.0 },              pose: { shake: 1, pitch: -0.04, bounce: 0.5 } },
  surprise: { expr: { surprised: 0.85 },         pose: { pitch: -0.07 } },
  thinking: { expr: { relaxed: 0.2, sad: 0.1 },  pose: { tilt: -0.1, yaw: 0.14, lookX: 0.35, lookY: 0.3 } },
  sad:      { expr: { sad: 0.55 },               pose: { pitch: 0.08, tilt: 0.04 } },
};

const EXPR_KEYS = ['happy', 'sad', 'relaxed', 'surprised', 'angry'];
const POSE_KEYS = ['tilt', 'pitch', 'yaw', 'shake', 'bounce', 'lookX', 'lookY'];

const damp = (cur, target, lambda, dt) => cur + (target - cur) * (1 - Math.exp(-lambda * dt));

export class EmotionManager {
  constructor() {
    this.name = 'neutral';
    this.until = Infinity;
    this.expr = Object.fromEntries(EXPR_KEYS.map((k) => [k, 0]));
    this.pose = Object.fromEntries(POSE_KEYS.map((k) => [k, 0]));
    this.time = 0;
  }

  /** @param holdMs сколько удерживать, затем вернуться к neutral (Infinity = до следующей команды) */
  set(name, holdMs = 4000) {
    this.name = EMOTIONS[name] ? name : 'neutral';
    this.until = Number.isFinite(holdMs) ? this.time + holdMs / 1000 : Infinity;
  }

  update(dt, speaking) {
    this.time += dt;
    if (this.name !== 'neutral' && this.time > this.until) this.name = 'neutral';
    const def = EMOTIONS[this.name];
    // лёгкая улыбка в покое, чтобы лицо выглядело живым
    const base = this.name === 'neutral' && !speaking ? { happy: 0.14 } : {};
    for (const k of EXPR_KEYS) {
      const target = def.expr[k] ?? base[k] ?? 0;
      this.expr[k] = damp(this.expr[k], target, target > this.expr[k] ? 7 : 4.5, dt);
    }
    for (const k of POSE_KEYS) {
      this.pose[k] = damp(this.pose[k], def.pose[k] ?? 0, 3.5, dt);
    }
    return { expr: this.expr, pose: this.pose, name: this.name };
  }
}
