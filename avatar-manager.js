/**
 * 3D-аватар: Three.js + @pixiv/three-vrm (VRM 0.x и 1.0). Запасной вариант: обычный GLB/GLTF.
 * Живая анимация процедурная: дыхание, моргание, взгляд, повороты головы, жесты при разговоре,
 * эмоции, реакции на подарки. Позу рук можно подстроить в константах POSE.
 */
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { VRMLoaderPlugin, VRMUtils } from '@pixiv/three-vrm';
import { EmotionManager } from './emotion-manager.js';
import { LipSync } from './lip-sync.js';

// Поза в радианах. Если у вашей модели руки торчат не так, меняйте здесь.
const POSE = {
  armDown: 1.28,     // опускание плеча (0 = T-поза)
  armForward: 0.12,  // руки чуть вперёд
  elbow: 0.34,       // сгиб локтя
  finger: 0.38,      // лёгкий изгиб пальцев
  shoulderDrop: 0.05,
};

const FRAMING = {
  bust: { bottom: 'chest', span: 0.62, width: 0.62 },
  half: { bottom: 'hips', span: 1.0, width: 0.82 },
  full: { bottom: 'feet', span: 1.0, width: 1.0 },
};

const rand = (a, b) => a + Math.random() * (b - a);
const damp = (c, t, l, dt) => c + (t - c) * (1 - Math.exp(-l * dt));
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

export class AvatarManager {
  constructor(canvas, { onLoadProgress } = {}) {
    this.canvas = canvas;
    this.onLoadProgress = onLoadProgress;
    this.isMobile = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && innerWidth < 900);
    this.maxPixelRatio = this.isMobile ? 1.5 : 2;
    this.pixelRatio = Math.min(devicePixelRatio || 1, this.maxPixelRatio);

    this.renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: !this.isMobile || (devicePixelRatio || 1) < 2, powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(this.pixelRatio);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.setClearColor(0x000000, 0);

    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(28, 9 / 16, 0.05, 50);
    this.camera.position.set(0, 1.25, 2.6);
    this._setupLights();

    this.emotion = new EmotionManager();
    this.lipSync = new LipSync();
    this.vrm = null;
    this.plain = null;
    this.bones = {};
    this.expr = {};
    this.time = 0;
    this.speaking = false;
    this.lookTarget = new THREE.Object3D();
    this.scene.add(this.lookTarget);

    this.blink = { next: 2, phase: -1, double: false, did: false };
    this.head = { yaw: 0, pitch: 0, roll: 0, ty: 0, tp: 0, tr: 0, next: 1 };
    this.eyes = { x: 0, y: 0, tx: 0, ty: 0, next: 1 };
    this.reaction = null;
    this.hipsBase = 0;
    this.framingName = 'half';
    this.cam = { y: 1.25, d: 2.6, ty: 1.25, td: 2.6, fov: 28 };
    this.modelInfo = { head: 1.5, hips: 0.9, chest: 1.2, feet: 0, top: 1.7 };

    this.frameAcc = 0; this.frameN = 0; this.lowCount = 0;
    this.running = false;
    this.contextLost = false;
    canvas.addEventListener('webglcontextlost', (e) => { e.preventDefault(); this.contextLost = true; this.onContextLost?.(); });
    canvas.addEventListener('webglcontextrestored', () => { this.contextLost = false; this.onContextRestored?.(); });
  }

  _setupLights() {
    this.scene.add(new THREE.HemisphereLight(0xfff2ee, 0x6a5a88, 0.9));
    const key = new THREE.DirectionalLight(0xfff0e6, 1.6);
    key.position.set(0.8, 1.8, 2.2);
    this.scene.add(key);
    const rim = new THREE.DirectionalLight(0xb9a6ff, 1.1);
    rim.position.set(-1.8, 1.6, -1.6);
    this.scene.add(rim);
    const fill = new THREE.DirectionalLight(0xffc6dd, 0.5);
    fill.position.set(-1.2, 0.6, 1.8);
    this.scene.add(fill);
  }

  // ---------- загрузка ----------
  async loadModel(url) {
    const loader = new GLTFLoader();
    loader.register((parser) => new VRMLoaderPlugin(parser));
    const gltf = await new Promise((resolve, reject) => {
      loader.load(url, resolve, (e) => { if (e.lengthComputable) this.onLoadProgress?.(e.loaded / e.total); }, reject);
    });
    this._clearModel();

    const vrm = gltf.userData.vrm;
    if (vrm) {
      try { VRMUtils.removeUnnecessaryVertices?.(gltf.scene); } catch (_) { /* ignore */ }
      try { VRMUtils.combineSkeletons?.(gltf.scene); } catch (_) { /* ignore */ }
      VRMUtils.rotateVRM0?.(vrm); // модели VRM 0.x смотрят в -Z, разворачиваем к камере
      vrm.scene.traverse((o) => { o.frustumCulled = false; });
      this.vrm = vrm;
      this.scene.add(vrm.scene);
      this._cacheBones();
      this._resolveExpressions();
      if (vrm.lookAt) vrm.lookAt.target = this.lookTarget;
      this._measure();
    } else {
      this._setupPlain(gltf);
    }
    this.setFraming(this.framingName, true);
    return { vrm: !!vrm };
  }

  _clearModel() {
    const old = this.vrm ? this.vrm.scene : this.plain && this.plain.scene;
    if (old) {
      this.scene.remove(old);
      old.traverse((o) => {
        if (o.geometry) o.geometry.dispose();
        const mats = o.material ? (Array.isArray(o.material) ? o.material : [o.material]) : [];
        for (const m of mats) {
          for (const k in m) if (m[k] && m[k].isTexture) m[k].dispose();
          m.dispose?.();
        }
      });
    }
    this.vrm = null; this.plain = null; this.bones = {}; this.expr = {};
  }

  _cacheBones() {
    const h = this.vrm.humanoid;
    const names = ['hips', 'spine', 'chest', 'upperChest', 'neck', 'head', 'leftShoulder', 'rightShoulder',
      'leftUpperArm', 'rightUpperArm', 'leftLowerArm', 'rightLowerArm', 'leftHand', 'rightHand'];
    for (const s of ['left', 'right']) {
      for (const f of ['Index', 'Middle', 'Ring', 'Little']) for (const j of ['Proximal', 'Intermediate']) names.push(`${s}${f}${j}`);
      names.push(`${s}ThumbProximal`);
    }
    for (const n of names) {
      const node = h.getNormalizedBoneNode(n);
      if (node) this.bones[n] = node;
    }
    this.hipsBase = this.bones.hips ? this.bones.hips.position.y : 0;
  }

  _resolveExpressions() {
    const em = this.vrm.expressionManager;
    if (!em) return;
    const keys = Object.keys(em.expressionMap || {});
    const find = (...cands) => {
      for (const c of cands) { const k = keys.find((x) => x.toLowerCase() === c.toLowerCase()); if (k) return k; }
      return null;
    };
    this.expr = {
      happy: find('happy', 'joy'),
      sad: find('sad', 'sorrow'),
      relaxed: find('relaxed', 'fun'),
      surprised: find('surprised', 'surprise') || keys.find((x) => /surpris/i.test(x)) || null,
      angry: find('angry'),
      blink: find('blink'),
      aa: find('aa', 'a'), ih: find('ih', 'i'), ou: find('ou', 'u'), ee: find('ee', 'e'), oh: find('oh', 'o'),
    };
  }

  _measure() {
    this.vrm.scene.updateMatrixWorld(true);
    const wp = (n) => { const b = this.bones[n]; return b ? b.getWorldPosition(new THREE.Vector3()).y : null; };
    const head = wp('head') ?? 1.5;
    const hips = wp('hips') ?? 0.9;
    const chest = wp('upperChest') ?? wp('chest') ?? (head + hips) / 2;
    const box = new THREE.Box3().setFromObject(this.vrm.scene);
    this.modelInfo = { head, hips, chest, feet: box.min.y, top: Math.max(head + 0.17, Math.min(box.max.y, head + 0.3)) };
  }

  _setupPlain(gltf) {
    const scene = gltf.scene;
    const box = new THREE.Box3().setFromObject(scene);
    const size = box.getSize(new THREE.Vector3());
    const k = size.y > 0 ? 1.7 / size.y : 1;
    scene.scale.setScalar(k);
    scene.position.y = -box.min.y * k;
    scene.position.x = -((box.min.x + box.max.x) / 2) * k;
    this.scene.add(scene);
    const morphs = [];
    scene.traverse((o) => { o.frustumCulled = false; if (o.morphTargetDictionary) morphs.push(o); });
    const find = (names) => {
      const out = [];
      for (const m of morphs) for (const n of names) if (n in m.morphTargetDictionary) out.push([m, m.morphTargetDictionary[n]]);
      return out;
    };
    this.plain = {
      scene, base: scene.position.clone(),
      mouth: find(['jawOpen', 'mouthOpen', 'viseme_aa', 'MouthOpen', 'aa']),
      blink: find(['eyeBlinkLeft', 'eyeBlinkRight', 'Blink', 'blink', 'eye_blink']),
      smile: find(['mouthSmile', 'Joy', 'smile', 'happy']),
    };
    this.modelInfo = { head: 1.55, hips: 0.95, chest: 1.3, feet: 0, top: 1.75 };
  }

  // ---------- камера ----------
  setFraming(name, instant = false) {
    if (!FRAMING[name]) name = 'half';
    this.framingName = name;
    const f = FRAMING[name];
    const m = this.modelInfo;
    const bottom = f.bottom === 'chest' ? m.chest - 0.08 : f.bottom === 'hips' ? m.hips + 0.1 : m.feet;
    const top = m.top + 0.06;
    const spanV = Math.max(0.4, top - bottom);
    this.cam.ty = (top + bottom) / 2;
    this._framing = { spanV, width: f.width * (spanV / (f.bottom === 'feet' ? 1.8 : f.span)) };
    this._applyDistance();
    if (instant) { this.cam.y = this.cam.ty; this.cam.d = this.cam.td; }
  }

  _applyDistance() {
    const fov = THREE.MathUtils.degToRad(this.camera.fov);
    const dV = (this._framing.spanV / 2) / Math.tan(fov / 2);
    const dH = (Math.max(0.5, this._framing.width) / 2) / (Math.tan(fov / 2) * this.camera.aspect);
    this.cam.td = Math.max(dV, dH, 0.6);
  }

  resize(w, h) {
    w = Math.max(1, Math.floor(w)); h = Math.max(1, Math.floor(h));
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    if (this._framing) this._applyDistance();
  }

  // ---------- управление ----------
  setEmotion(name, holdMs) { this.emotion.set(name, holdMs); }
  setSpeaking(v) { this.speaking = v; }

  playReaction(name) {
    if (!name || name === 'none') return;
    this.reaction = { name, t: 0, dur: name === 'wave' ? 2.6 : name === 'bounce' ? 1.8 : 1.1 };
  }

  start() {
    if (this.running) return;
    this.running = true;
    let last = performance.now();
    const loop = (now) => {
      if (!this.running) return;
      requestAnimationFrame(loop);
      if (document.hidden || this.contextLost) { last = now; return; }
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      this.update(dt);
      this.renderer.render(this.scene, this.camera);
      this._adaptQuality(dt);
    };
    requestAnimationFrame(loop);
  }

  /** Если кадры долго тяжёлые, снижаем разрешение рендера. */
  _adaptQuality(dt) {
    this.frameAcc += dt; this.frameN += 1;
    if (this.frameAcc < 3) return;
    const avg = this.frameAcc / this.frameN;
    this.frameAcc = 0; this.frameN = 0;
    if (avg > 0.034 && this.pixelRatio > 1) {
      if (++this.lowCount >= 2) {
        this.pixelRatio = Math.max(1, this.pixelRatio - 0.25);
        this.renderer.setPixelRatio(this.pixelRatio);
        this.resize(this.canvas.clientWidth, this.canvas.clientHeight);
        this.lowCount = 0;
      }
    } else this.lowCount = 0;
  }

  // ---------- кадр ----------
  update(dt) {
    this.time += dt;
    const t = this.time;
    const lip = this.lipSync.update(dt);
    const emo = this.emotion.update(dt, this.speaking || lip.open > 0.05);
    const talk = this.talk = damp(this.talk || 0, this.speaking ? 1 : 0, 4, dt);

    // камера: плавное движение и лёгкое покачивание
    this.cam.y = damp(this.cam.y, this.cam.ty, 3, dt);
    this.cam.d = damp(this.cam.d, this.cam.td, 3, dt);
    this.camera.position.set(Math.sin(t * 0.22) * 0.025, this.cam.y + Math.sin(t * 0.17) * 0.012, this.cam.d);
    this.camera.lookAt(0, this.cam.y, 0);

    this._updateRandom(dt, talk, emo);

    if (this.vrm) this._poseVRM(dt, t, lip, emo, talk);
    else if (this.plain) this._posePlain(t, lip, emo);
  }

  _updateRandom(dt, talk, emo) {
    const h = this.head;
    h.next -= dt;
    if (h.next <= 0) {
      const amp = 1 + talk * 0.9;
      h.ty = rand(-0.13, 0.13) * amp; h.tp = rand(-0.05, 0.06) * amp; h.tr = rand(-0.05, 0.05) * amp;
      h.next = rand(1.2, 3.6);
    }
    h.yaw = damp(h.yaw, h.ty, 2.2, dt); h.pitch = damp(h.pitch, h.tp, 2.2, dt); h.roll = damp(h.roll, h.tr, 2.2, dt);

    const e = this.eyes;
    e.next -= dt;
    if (e.next <= 0) {
      const away = Math.random() < 0.18;
      e.tx = away ? rand(-0.35, 0.35) : rand(-0.08, 0.08);
      e.ty = away ? rand(-0.12, 0.2) : rand(-0.04, 0.05);
      e.next = rand(0.8, 2.6);
    }
    e.x = damp(e.x, e.tx + emo.pose.lookX, 9, dt);
    e.y = damp(e.y, e.ty + emo.pose.lookY, 9, dt);

    const b = this.blink;
    if (b.phase < 0 && this.time >= b.next) { b.phase = 0; b.double = Math.random() < 0.2; }
    if (b.phase >= 0) {
      b.phase += dt / 0.17;
      if (b.phase >= 1) {
        b.phase = -1;
        if (b.double && !b.did) { b.did = true; b.next = this.time + 0.09; }
        else { b.did = false; b.next = this.time + rand(2.2, 5.5); }
      }
    }
  }

  _blinkWeight(emo) {
    const b = this.blink;
    const w = b.phase >= 0 ? Math.sin(Math.min(1, b.phase) * Math.PI) : 0;
    return w * (1 - 0.55 * Math.min(1, emo.expr.happy));
  }

  _reactionEnv() {
    const r = this.reaction;
    if (!r) return null;
    const p = r.t / r.dur;
    if (p >= 1) { this.reaction = null; return null; }
    return { name: r.name, p, env: Math.min(1, p / 0.15, (1 - p) / 0.2), t: r.t };
  }

  _poseVRM(dt, t, lip, emo, talk) {
    const B = this.bones;
    const set = (n, x = 0, y = 0, z = 0) => { if (B[n]) B[n].rotation.set(x, y, z); };
    if (this.reaction) this.reaction.t += dt;
    const R = this._reactionEnv();
    const bounce = R && R.name === 'bounce' ? Math.abs(Math.sin(R.t * 7)) * R.env : 0;
    const laugh = emo.pose.shake * Math.sin(t * 22) * 0.012;
    const open = lip.open;

    // дыхание и покачивание корпуса
    const br = Math.sin(t * 1.6) * 0.5 + 0.5;
    if (B.hips) {
      B.hips.position.y = this.hipsBase + bounce * 0.035 + emo.pose.bounce * Math.abs(Math.sin(t * 9)) * 0.01;
      B.hips.rotation.set(0, Math.sin(t * 0.4) * 0.035, Math.sin(t * 0.5) * 0.012);
    }
    set('spine', 0.01 - br * 0.008 + talk * 0.01, Math.sin(t * 0.35) * 0.02, Math.sin(t * 0.5 + 1) * 0.012);
    const chestX = -br * 0.014 + laugh * 3 + bounce * 0.03;
    if (B.upperChest) { set('chest', chestX * 0.5, 0, 0); set('upperChest', chestX * 0.5, 0, 0); } else set('chest', chestX, 0, 0);

    // голова и шея
    const nod = open * 0.05 + (R && R.name === 'nod' ? Math.sin(R.p * Math.PI * 2 * 2) * 0.09 * R.env : 0);
    const yaw = this.head.yaw + emo.pose.yaw + this.eyes.x * 0.35;
    const pitch = this.head.pitch + emo.pose.pitch + nod + laugh * 5 - this.eyes.y * 0.25;
    const roll = this.head.roll + emo.pose.tilt;
    set('neck', pitch * 0.4, yaw * 0.4, roll * 0.4);
    set('head', pitch * 0.6, yaw * 0.6, roll * 0.6);

    // руки: опущены, чуть вперёд, лёгкий жест при разговоре
    const A = POSE.armDown; const g = talk;
    const sway = Math.sin(t * 0.9) * 0.015;
    const gl = Math.sin(t * 1.3) * 0.5 + 0.5; const gr = Math.sin(t * 1.1 + 2) * 0.5 + 0.5;
    set('leftShoulder', 0, 0, -POSE.shoulderDrop + br * 0.01);
    set('rightShoulder', 0, 0, POSE.shoulderDrop - br * 0.01);
    set('leftUpperArm', 0, POSE.armForward, -A + sway + g * 0.1 * gl);
    set('leftLowerArm', 0, -POSE.elbow - g * 0.35 * gl, 0);
    set('leftHand', 0, 0, -0.1 * g * gl);
    let rUpZ = A - sway - g * 0.1 * gr; let rUpY = -POSE.armForward; let rLowY = POSE.elbow + g * 0.3 * gr; let rLowZ = 0;
    if (R && R.name === 'wave') {
      rUpZ = A + (-0.75 - A) * R.env; rUpY = -POSE.armForward + 0.35 * R.env;
      rLowY = POSE.elbow * (1 - R.env); rLowZ = -(0.95 + Math.sin(R.t * 10) * 0.35) * R.env;
    }
    set('rightUpperArm', 0, rUpY, rUpZ);
    set('rightLowerArm', 0, rLowY, rLowZ);
    set('rightHand', 0, 0, 0);
    for (const s of ['left', 'right']) {
      const sign = s === 'left' ? -1 : 1;
      for (const f of ['Index', 'Middle', 'Ring', 'Little']) {
        const k = POSE.finger * (f === 'Index' ? 0.8 : f === 'Little' ? 1.15 : 1);
        set(`${s}${f}Proximal`, 0, 0, sign * k);
        set(`${s}${f}Intermediate`, 0, 0, sign * k * 0.9);
      }
      set(`${s}ThumbProximal`, 0, sign * 0.15, sign * 0.1);
    }

    // взгляд
    const c = this.camera.position;
    this.lookTarget.position.set(c.x + this.eyes.x * 1.2, this.modelInfo.head + this.eyes.y * 0.8, c.z);

    // лицо
    const em = this.vrm.expressionManager;
    if (em) {
      const set1 = (key, v) => { const k = this.expr[key]; if (k) em.setValue(k, clamp(v, 0, 1)); };
      const mouthDamp = 1 - 0.4 * open;
      set1('happy', emo.expr.happy * mouthDamp);
      set1('sad', emo.expr.sad);
      set1('relaxed', emo.expr.relaxed);
      set1('surprised', emo.expr.surprised * mouthDamp);
      set1('angry', 0);
      set1('blink', this._blinkWeight(emo));
      set1('aa', lip.aa); set1('ih', lip.ih); set1('ou', lip.ou); set1('ee', lip.ee); set1('oh', lip.oh);
    }
    this.vrm.update(dt);
  }

  _posePlain(t, lip, emo) {
    const p = this.plain;
    const br = Math.sin(t * 1.6) * 0.5 + 0.5;
    p.scene.position.y = p.base.y + br * 0.004;
    p.scene.rotation.y = Math.sin(t * 0.4) * 0.05 + this.head.yaw * 0.3;
    const setMorph = (list, v) => { for (const [m, i] of list) m.morphTargetInfluences[i] = v; };
    setMorph(p.mouth, clamp(lip.open, 0, 1));
    setMorph(p.blink, this._blinkWeight(emo));
    setMorph(p.smile, emo.expr.happy);
  }

  dispose() {
    this.running = false;
    this._clearModel();
    this.renderer.dispose();
  }
}
