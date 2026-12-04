import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { FXAAPass } from 'three/addons/postprocessing/FXAAPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { createAudio } from '../audio/audio';
import { LANDMARK, PLAYER, PLAY_RADIUS, REGION_NAME, WORLD_SIZE } from '../config';
import { createInput, type InputState } from '../core/input';
import { clamp, damp, lerp } from '../core/math';
import { createEnemies } from '../entities/enemies';
import { createWildlife } from '../entities/wildlife';
import { createPhysics } from '../physics/physics';
import { createCamera, type CameraShot } from '../player/camera';
import { createPlayer, type PlayerEvent } from '../player/player';
import { createFire } from '../systems/fire';
import { createParticles } from '../systems/particles';
import { createWeather } from '../systems/weather';
import {
  DEFAULT_SETTINGS,
  type AudioEnv,
  type CrystalId,
  type EnemyEvents,
  type EnemySpawn,
  type GameSettings,
  type HudSnapshot,
  type MusicMode,
  type ParticlesApi,
  type PerfSnapshot,
  type QualityLevel,
  type SfxName,
  type UIApi,
  type UIHandlers,
  type WeatherKind,
  type WorldQuery,
} from '../types';
import { createUI } from '../ui/index';
import { ATMO, GroundAoMap, MAX_BLOBS, applyAoStamps, installAtmosphere } from '../world/atmosphere';
import { createFlora, type FloraHandle } from '../world/flora';
import { createGrass, type GrassHandle } from '../world/grass';
import { buildMapImage } from '../world/mapimage';
import { U } from '../world/shared';
import { createSky } from '../world/sky';
import { biomeAt, createTerrain, heightAt, regionAt } from '../world/terrain';
import { createWater, currentAt, waterHeightAt } from '../world/water';
import { createWind } from '../world/wind';
import { createRuinKit } from '../world/ruinkit';
import { createProps, type PropsEventKind } from './props';
import { createQuest } from './quest';

/**
 * 游戏主体：创建所有系统、驱动主循环、管理标题/过场/暂停/死亡/通关等状态。
 */

const SETTINGS_KEY = 'wildlands.settings.v1';
const SAVE_KEY = 'wildlands.save.v1';
const DAY_LENGTH = 840; // 现实秒 / 游戏日
const START_HOUR = 8.6;

const ENEMY_SPAWNS: EnemySpawn[] = [
  { id: 'earth-1', kind: 'rockling', x: -300, z: -40, patrol: 10 },
  { id: 'earth-2', kind: 'rockling', x: -272, z: -76, patrol: 9 },
  { id: 'earth-3', kind: 'sentinel', x: -290, z: -84, patrol: 5 },
  { id: 'mesa-1', kind: 'sentinel', x: 270, z: -102, patrol: 4 },
  { id: 'mesa-2', kind: 'rockling', x: 262, z: -116, patrol: 7 },
  { id: 'islet-1', kind: 'sentinel', x: -70, z: -137, patrol: 4 },
  { id: 'islet-2', kind: 'rockling', x: -60, z: -140, patrol: 6 },
  { id: 'meadow-1', kind: 'rockling', x: -120, z: 120, patrol: 12 },
  { id: 'meadow-2', kind: 'rockling', x: 20, z: 60, patrol: 12 },
  { id: 'forest-1', kind: 'rockling', x: 280, z: 170, patrol: 12 },
  { id: 'forest-2', kind: 'rockling', x: 320, z: 212, patrol: 10 },
  { id: 'canyon-1', kind: 'sentinel', x: 186, z: -252, patrol: 6 },
];

const MAX_RENDER_PIXELS = 4 * 1024 * 1024;
const QUALITY: Record<QualityLevel, { pixelRatio: number; shadow: number; shadowRange: number; anisotropy: number; bloom: boolean }> = {
  high: { pixelRatio: 2, shadow: 3072, shadowRange: 62, anisotropy: 8, bloom: true },
  medium: { pixelRatio: 1.5, shadow: 1536, shadowRange: 54, anisotropy: 4, bloom: true },
  low: { pixelRatio: 1, shadow: 1024, shadowRange: 46, anisotropy: 1, bloom: false },
};

/**
 * 最后的调色通道（在 OutputPass 之后，输入输出都是显示用的 sRGB 值）：
 * 冷暗部 / 暖高光的轻微分离、S 形对比、饱和度、暗角，再加一点抖动防止大面积渐变出现色带。
 */
const GradeShader = {
  name: 'WildlandsGrade',
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    uRes: { value: new THREE.Vector2(1, 1) },
    uVignette: { value: 0.2 },
    uContrast: { value: 0.12 },
    uSaturation: { value: 1.06 },
    uShadowTint: { value: new THREE.Vector3(-0.004, 0.002, 0.016) },
    uHighlightTint: { value: new THREE.Vector3(0.012, 0.004, -0.01) },
    uTime: { value: 0 },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform vec2 uRes;
    uniform float uVignette;
    uniform float uContrast;
    uniform float uSaturation;
    uniform vec3 uShadowTint;
    uniform vec3 uHighlightTint;
    uniform float uTime;
    varying vec2 vUv;

    float hash12(vec2 p) {
      vec3 p3 = fract(vec3(p.xyx) * 0.1031);
      p3 += dot(p3, p3.yzx + 33.33);
      return fract((p3.x + p3.y) * p3.z);
    }

    void main() {
      vec3 col = texture2D(tDiffuse, vUv).rgb;
      float l = dot(col, vec3(0.2126, 0.7152, 0.0722));
      col += uShadowTint * (1.0 - smoothstep(0.0, 0.42, l)) + uHighlightTint * smoothstep(0.55, 1.0, l);
      col = clamp(col, 0.0, 1.0);
      col = mix(col, col * col * (3.0 - 2.0 * col), uContrast);
      l = dot(col, vec3(0.2126, 0.7152, 0.0722));
      col = mix(vec3(l), col, uSaturation);
      vec2 q = (vUv - 0.5) * vec2(uRes.x / max(uRes.y, 1.0) * 0.75, 1.0);
      float v = 1.0 - smoothstep(0.32, 1.02, length(q) * 1.12);
      col *= mix(1.0 - uVignette, 1.0, v);
      col += (hash12(gl_FragCoord.xy + fract(uTime) * 61.7) - 0.5) / 255.0;
      gl_FragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
    }
  `,
};

interface SaveData {
  trackedQuestId?: string | null;
  crystals: Record<CrystalId, boolean>;
  inserted: Record<CrystalId, boolean>;
  x: number;
  y: number;
  z: number;
  hour: number;
  ended: boolean;
  runes: string[];
  playTime: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readStoredRecord(key: string): Record<string, unknown> | null {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const data: unknown = JSON.parse(raw);
    return isRecord(data) ? data : null;
  } catch {
    return null;
  }
}

function inRange(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
}

function loadSettings(): GameSettings {
  const settings = { ...DEFAULT_SETTINGS };
  const data = readStoredRecord(SETTINGS_KEY);
  if (!data) return settings;
  for (const key of ['masterVolume', 'musicVolume', 'sfxVolume'] as const) {
    if (inRange(data[key], 0, 1)) settings[key] = data[key];
  }
  if (inRange(data.mouseSensitivity, 0.2, 2.5)) settings.mouseSensitivity = data.mouseSensitivity;
  for (const key of ['muted', 'invertY', 'adaptiveResolution', 'showPerf'] as const) {
    if (typeof data[key] === 'boolean') settings[key] = data[key];
  }
  if (data.quality === 'low' || data.quality === 'medium' || data.quality === 'high') settings.quality = data.quality;
  return settings;
}

function crystalFlags(value: unknown): Record<CrystalId, boolean> {
  const flags = isRecord(value) ? value : {};
  return { wind: flags.wind === true, earth: flags.earth === true, water: flags.water === true };
}

function loadSave(): SaveData | null {
  const data = readStoredRecord(SAVE_KEY);
  if (!data) return null;
  const { x: savedX, z: savedZ } = data;
  const hasPosition = inRange(savedX, -PLAY_RADIUS, PLAY_RADIUS) && inRange(savedZ, -PLAY_RADIUS, PLAY_RADIUS);
  const hasProgress = isRecord(data.crystals) || isRecord(data.inserted) || Array.isArray(data.runes) || data.ended === true;
  if (!hasPosition && !hasProgress) return null;
  const x = hasPosition ? savedX : LANDMARK.start.spawnX;
  const z = hasPosition ? savedZ : LANDMARK.start.spawnZ;
  const ground = heightAt(x, z);
  // 旧档可能缺少高度。保留可用的水平位置，按当前地面或水面恢复。
  const y = hasPosition && inRange(data.y, ground - PLAYER.height, ground + WORLD_SIZE)
    ? data.y : Math.max(ground, waterHeightAt(x, z));
  const inserted = crystalFlags(data.inserted);
  const crystals = crystalFlags(data.crystals);
  for (const id of ['wind', 'earth', 'water'] as const) crystals[id] ||= inserted[id];
  return {
    x, y, z, crystals, inserted,
    hour: inRange(data.hour, 0, 24) ? data.hour % 24 : START_HOUR,
    playTime: inRange(data.playTime, 0, Number.MAX_SAFE_INTEGER) ? data.playTime : 0,
    runes: Array.isArray(data.runes) ? data.runes.filter((id): id is string => typeof id === 'string') : [],
    trackedQuestId: typeof data.trackedQuestId === 'string' ? data.trackedQuestId : null,
    ended: data.ended === true,
  };
}

const nextFrame = (): Promise<void> => new Promise((resolve) => requestAnimationFrame(() => resolve()));

export interface GameDebug {
  start(): void;
  skipIntro(): void;
  teleport(x: number, z: number, y?: number): void;
  setHour(h: number): void;
  setWeather(kind: WeatherKind, seconds?: number): void;
  setQuality(q: QualityLevel): void;
  state(): Record<string, unknown>;
  readonly player: ReturnType<typeof createPlayer>;
  readonly camera: ReturnType<typeof createCamera>;
  readonly input: ReturnType<typeof createInput>;
  readonly physics: Awaited<ReturnType<typeof createPhysics>>;
  /** 地形高度（调试与自动化验收用）。 */
  heightAt(x: number, z: number): number;
  /** 水面高度；没有水返回 -Infinity（调试与自动化验收用）。 */
  waterHeightAt(x: number, z: number): number;
  readonly props: ReturnType<typeof createProps>;
  readonly fire: ReturnType<typeof createFire>;
  readonly enemies: ReturnType<typeof createEnemies>;
  readonly weather: ReturnType<typeof createWeather>;
  readonly quest: ReturnType<typeof createQuest>;
  readonly renderer: THREE.WebGLRenderer;
  readonly settings: GameSettings;
  /** 大气层的共享 uniform（调试与自动化验收用）。 */
  readonly atmo: typeof ATMO;
  /** 开关最后的调色通道（调试时做性能对比用）。 */
  setGrade(on: boolean): void;
}

export async function createGame(canvas: HTMLCanvasElement, uiRoot: HTMLElement, initialQuality?: QualityLevel): Promise<GameDebug> {
  // 必须早于任何材质编译：改写 three 的雾片段并给所有材质注入大气 uniform
  installAtmosphere(!new URLSearchParams(location.search).has('noatmo'));

  /* ---------------- UI 与设置 ---------------- */

  let settings = loadSettings();
  if (initialQuality) settings.quality = initialQuality;
  let game: GameDebug | null = null;
  let mode: 'title' | 'play' = 'title';
  let cinematic = false;
  let dead = false;
  let modal: UIApi['modal'] = null;
  let hadLockBeforeMenu = false;
  let paused = false;
  let time = 0;
  let timeOfDay = START_HOUR;
  let playTime = 0;
  let defeated = 0;
  let treesFelled = 0;
  let deathT = 0;
  let saveT = 0;
  let fpsAcc = 0;
  let fpsFrames = 0;
  let fps = 60;
  let frameMs = 16.7;
  let slowT = 0;
  let fastT = 0;
  let resScale = 1;
  let waterNear = 0;
  let waterNearT = 0;
  let rippleT = 0;
  let fireTickT = 0;
  let musicMode: MusicMode = 'none';
  let pendingRespawn = false;
  let lastChopSwing = -1;
  let lastTorchSwing = -1;

  const handlers: UIHandlers = {
    onStart() {
      void begin();
    },
    onResume() {
      /* 关闭暂停菜单时由 onModalChange 统一恢复输入 */
    },
    onRestart() {
      if (dead) respawn();
      else newGame();
    },
    onQuitToTitle() {
      toTitle();
    },
    onSettingsChange(next) {
      const qualityChanged = next.quality !== settings.quality;
      settings = next;
      try {
        localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
      } catch {
        /* 无痕模式下可能写不进去 */
      }
      audio.setSettings(settings);
      if (qualityChanged) {
        applyQuality(settings.quality);
      } else if (!settings.adaptiveResolution && resScale < 1) {
        resScale = 1;
        slowT = fastT = 0;
        resize();
      }
      if (!settings.showPerf) ui.setPerf(null);
    },
    onSelectEquipment(kind) {
      player.setEquipment(kind);
      audio.play('ui-click');
    },
    onTrackQuest(id) {
      const tracked = quest.track(id);
      saveProgress();
      return tracked;
    },
    onModalChange(kind, resumeMouseLook) {
      if (kind && !modal) {
        // 切换标签页时，blur 可能已经释放指针，随后才由 visibilitychange 暂停。
        hadLockBeforeMenu = document.pointerLockElement === canvas ||
          (kind === 'pause' && document.hidden && input.hadLockOnBlur);
      }
      modal = kind;
      paused = kind === 'pause' || kind === 'settings' || kind === 'map';
      audio.setPaused(paused);
      syncInputEnabled();
      if (!kind && resumeMouseLook && hadLockBeforeMenu) input.requestLock();
      if (!kind) hadLockBeforeMenu = false;
    },
  };

  const ui = createUI(handlers, settings);
  ui.mount(uiRoot);
  ui.setLoading(0.04, '风正在醒来');
  await nextFrame();

  /* ---------------- 渲染器与场景 ---------------- */

  const renderer = new THREE.WebGLRenderer({ canvas, antialias: false, powerPreference: 'high-performance' });
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.0;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  renderer.info.autoReset = false;

  const scene = new THREE.Scene();
  let quality = settings.quality;
  let composer: EffectComposer | null = null;
  let bloom: UnrealBloomPass | null = null;
  let grade: ShaderPass | null = null;
  let contextLost = false;
  let useDirectRendering = false;

  function pixelRatio(w: number, h: number): number {
    const native = Math.min(window.devicePixelRatio || 1, QUALITY[quality].pixelRatio);
    return Math.min(native, Math.sqrt(MAX_RENDER_PIXELS / (w * h))) * resScale;
  }

  function disposeComposer(): void {
    if (!composer) return;
    for (const pass of composer.passes) pass.dispose();
    composer.dispose();
    composer = null;
    grade = null;
    bloom = null;
  }

  function validateTargets(): void {
    if (!composer) return;
    const gl = renderer.getContext();
    const targets = [composer.renderTarget1, composer.renderTarget2];
    if (bloom) targets.push(bloom.renderTargetBright, ...bloom.renderTargetsHorizontal, ...bloom.renderTargetsVertical);
    const previous = renderer.getRenderTarget();
    const complete = targets.every(target => {
      renderer.setRenderTarget(target);
      return gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    });
    renderer.setRenderTarget(previous);
    if (!complete) disposeComposer();
  }

  function buildComposer(): void {
    if (useDirectRendering || !(renderer.extensions.has('EXT_color_buffer_float') || renderer.extensions.has('EXT_color_buffer_half_float'))) return;
    composer = new EffectComposer(renderer);
    composer.addPass(new RenderPass(scene, cam.camera));
    if (QUALITY[quality].bloom) {
      const size = renderer.getDrawingBufferSize(new THREE.Vector2());
      bloom = new UnrealBloomPass(size, 0.34, 0.62, 1.0);
      composer.addPass(bloom);
    }
    composer.addPass(new OutputPass());
    // 屏幕空间抗锯齿无需给 HDR 颜色和深度缓冲区分配多份采样。
    if (QUALITY[quality].bloom) composer.addPass(new FXAAPass());
    grade = new ShaderPass(GradeShader);
    composer.addPass(grade);
    validateTargets();
    syncGrade();
  }

  function syncGrade(): void {
    if (!grade) return;
    renderer.getDrawingBufferSize(grade.uniforms.uRes.value);
  }

  /* ---------------- 世界 ---------------- */

  const terrain = createTerrain();
  scene.add(terrain.group);
  ui.setLoading(0.3, '堆叠山丘与湖盆');
  await nextFrame();

  const sky = createSky(scene);
  function applySurfaceQuality(): void {
    const preset = QUALITY[quality];
    sky.setShadowQuality(Math.min(preset.shadow, renderer.capabilities.maxTextureSize), preset.shadowRange);
    const anisotropy = Math.max(1, Math.min(preset.anisotropy, renderer.capabilities.getMaxAnisotropy()));
    for (const texture of [terrain.biomeTexture, terrain.auxTexture]) {
      texture.anisotropy = anisotropy;
      texture.needsUpdate = true;
    }
  }
  applySurfaceQuality();
  const wind = createWind();
  const water = createWater(scene);
  let grass: GrassHandle = createGrass(terrain, quality);
  scene.add(grass.group);
  let flora: FloraHandle = createFlora(quality);
  scene.add(flora.group);
  // 画质切换会重建植被与粒子系统；火焰、物件、任务持有的是稳定的转发对象
  const charredKeys = new Set<number>();
  const floraProxy: FloraHandle = {
    get group() {
      return flora.group;
    },
    get treeCount() {
      return flora.treeCount;
    },
    get bushes() {
      return flora.bushes;
    },
    get stamps() {
      return flora.stamps;
    },
    update: (camPos) => flora.update(camPos),
    charAt(x, z, radius) {
      charredKeys.add((Math.floor((x + 500) / 6) << 10) | Math.floor((z + 500) / 6));
      flora.charAt(x, z, radius);
    },
    resetChar() {
      charredKeys.clear();
      flora.resetChar();
    },
    dispose: () => flora.dispose(),
  };
  ui.setLoading(0.5, '种下森林与草浪');
  await nextFrame();

  const physics = await createPhysics();
  physics.setFluid((x, z) => {
    const y = waterHeightAt(x, z);
    if (y === -Infinity) return null;
    const c = currentAt(x, z);
    return { waterY: y, currentX: c ? c.x : 0, currentZ: c ? c.z : 0 };
  });
  ui.setLoading(0.62, '唤醒岩石与流水');
  await nextFrame();

  const audio = createAudio();
  audio.setSettings(settings);

  const worldQuery: WorldQuery = {
    heightAt,
    waterHeightAt,
    biomeAt,
    wind: () => ({ x: wind.x, z: wind.z, strength: wind.strength }),
    timeOfDay: () => timeOfDay,
    isNight: () => sky.night > 0.5,
  };

  let particleImpl = createParticles(scene, quality);
  const particles: ParticlesApi = {
    emit: (kind, x, y, z, count, opts) => particleImpl.emit(kind, x, y, z, count, opts),
    setRain: (intensity) => particleImpl.setRain(intensity),
    update: (dt, t, camera) => particleImpl.update(dt, t, camera),
    get activeCount() {
      return particleImpl.activeCount;
    },
    dispose: () => particleImpl.dispose(),
  };
  const fire = createFire({ terrain, flora: floraProxy, wind, particles, waterHeightAt });
  const weather = createWeather();
  const kit = createRuinKit();
  ui.setLoading(0.74, '立起遗迹与神庙');
  await nextFrame();

  let questRef: ReturnType<typeof createQuest> | null = null;
  const props = createProps({
    physics,
    kit,
    fire,
    particles,
    onEvent: (kind: PropsEventKind, x: number, y: number, z: number, value?: number) => {
      if (kind === 'tree-land' || kind === 'bridge') treesFelled++;
      if (kind === 'tree-land' || kind === 'bridge') wildlife.startle(x, y, z, 40);
      if (kind === 'trunk-splash') water.addRipple(x, z, 1);
      if (kind === 'rock-impact' && (value ?? 0) > 6) wildlife.startle(x, y, z, 30);
      questRef?.onPropsEvent(kind, x, y, z, value);
    },
  });
  scene.add(props.group);

  // 接触遮蔽：把树、灌木、岩石、遗迹的落地点烘焙进一张世界贴图（切换画质会重建植被，需要重烘）
  const groundAo = new GroundAoMap(heightAt);
  function bakeGroundAo(): void {
    groundAo.clear();
    applyAoStamps(groundAo, flora.stamps);
    applyAoStamps(groundAo, props.stamps);
    groundAo.commit();
  }
  bakeGroundAo();

  const player = createPlayer(physics, wind, onPlayerEvent);
  scene.add(player.character.root);
  const cam = createCamera(physics, player.collider);

  let enemies = createEnemies(scene, worldQuery, quality, ENEMY_SPAWNS);
  let wildlife = createWildlife(scene, worldQuery, quality);
  ui.setLoading(0.88, '放飞鸟群与萤火');
  await nextFrame();

  const quest = createQuest({
    ui,
    audio,
    props,
    player,
    fire,
    particles,
    rainNow: () => weather.rain,
    regionName: (id) => REGION_NAME[id],
    playCinematic: (kind, done) => playEnding(kind, done),
    stats: () => ({
      playTime,
      crystals: (quest.crystals.wind ? 1 : 0) + (quest.crystals.earth ? 1 : 0) + (quest.crystals.water ? 1 : 0),
      defeated,
      treesFelled,
      firesLit: fire.firesLit,
      distance: player.distance,
    }),
    shake: (amount) => cam.shake(amount),
  });
  questRef = quest;

  const input = createInput(canvas, () => player.clearQueuedAttack());
  syncInputEnabled();

  function syncInputEnabled(): void {
    input.setEnabled(mode === 'play' && !modal && !cinematic && !dead);
  }

  ui.setMapImage(buildMapImage(terrain, 512), WORLD_SIZE);

  /* ---------------- 玩家事件 ---------------- */

  const surfaceSfx: Record<string, SfxName> = {
    grass: 'step-grass',
    stone: 'step-stone',
    sand: 'step-sand',
    wood: 'step-wood',
    water: 'swim',
  };

  function onPlayerEvent(e: PlayerEvent, x: number, y: number, z: number, v: number): void {
    const at = { x, y, z };
    switch (e) {
      case 'step':
        audio.play(surfaceSfx[player.surface] ?? 'step-grass', at);
        break;
      case 'jump':
        audio.play('jump', at);
        break;
      case 'land':
        audio.play('land', { ...at, gain: clamp(v / 18, 0.3, 1) });
        if (v > 7) {
          particles.emit('dust', x, y + 0.1, z, Math.min(12, 3 + Math.floor(v * 0.5)), { spread: 0.5 });
          cam.shake(clamp(v / 40, 0.05, 0.5));
        }
        wildlife.startle(x, y, z, 14);
        break;
      case 'glider-open':
        audio.play('glider-open', at);
        break;
      case 'glider-close':
        audio.play('glider-close', at);
        break;
      case 'splash':
        audio.play('splash', { ...at, gain: clamp(v, 0.4, 1) });
        water.addRipple(x, z, clamp(v + 0.4, 0.5, 1.6));
        particles.emit('splash', x, y + 0.3, z, 18, { spread: 0.5, vy: 4.5, scale: 1.1 });
        break;
      case 'swim-stroke':
        audio.play('swim', at);
        water.addRipple(x, z, 0.5);
        break;
      case 'swing':
        audio.play('swing', at);
        wildlife.startle(x, y, z, 10);
        break;
      case 'hurt':
        audio.play('hurt', at);
        cam.shake(0.4);
        particles.emit('spark', x, y + 1.1, z, 8, { spread: 0.3 });
        break;
      case 'drown':
        audio.play('hurt', { ...at, gain: 0.5 });
        break;
      case 'death':
        audio.play('death', at);
        dead = true;
        deathT = 1.7;
        syncInputEnabled();
        break;
      case 'climb-start':
        audio.play('step-stone', at);
        break;
      case 'mantle':
        audio.play('jump', { ...at, gain: 0.6 });
        break;
      case 'exhausted':
        break;
      case 'fall':
        break;
      case 'torch':
        break;
    }
  }

  /* ---------------- 敌人事件 ---------------- */

  const enemyEvents: EnemyEvents = {
    onAttackPlayer(damage, cause, knockX, knockZ, x, y, z) {
      player.damage(damage, cause, knockX, knockZ);
      particles.emit('spark', x, y + 1, z, 8, { spread: 0.3 });
    },
    onSound(name, x, y, z) {
      audio.play(name, { x, y, z });
    },
    onDefeated(_id, _kind, x, y, z) {
      defeated++;
      particles.emit('dust', x, y + 0.5, z, 14, { spread: 0.9 });
      particles.emit('glow', x, y + 1, z, 10, { spread: 0.6, color: 0xbfe9d8 });
    },
    onHit(x, y, z) {
      particles.emit('spark', x, y, z, 10, { spread: 0.3 });
      particles.emit('dust', x, y - 0.3, z, 4, { spread: 0.4, scale: 0.7 });
      cam.shake(0.16);
    },
  };

  /* ---------------- 状态切换 ---------------- */

  function saveProgress(): void {
    const data: SaveData = {
      trackedQuestId: quest.tracked?.id ?? null,
      crystals: { ...quest.crystals },
      inserted: { ...props.temple.inserted },
      x: player.position.x,
      y: player.position.y,
      z: player.position.z,
      hour: timeOfDay,
      ended: quest.ended,
      runes: props.runes.filter((r) => r.found).map((r) => r.id),
      playTime,
    };
    try {
      localStorage.setItem(SAVE_KEY, JSON.stringify(data));
    } catch {
      /* 忽略 */
    }
  }

  function clearSave(): void {
    try {
      localStorage.removeItem(SAVE_KEY);
    } catch {
      /* 忽略 */
    }
  }

  function spawnPoint(): { x: number; z: number } {
    return { x: LANDMARK.start.spawnX, z: LANDMARK.start.spawnZ };
  }

  function placePlayer(x: number, z: number, y?: number): void {
    player.teleport(x, y ?? heightAt(x, z) + 0.1, z, Math.PI * 0.25);
    cam.setAngles(Math.PI * 0.25, 0.2);
  }

  async function begin(): Promise<void> {
    if (mode === 'play') return;
    // 音频必须在用户手势里创建；自动化测试没有手势时不能被它卡住
    await Promise.race([audio.init(), new Promise<void>((resolve) => window.setTimeout(resolve, 700))]);
    audio.setSettings(settings);
    ui.hideTitle();
    mode = 'play';
    ui.setHudVisible(false);
    const save = loadSave();
    if (save) {
      // 读取进度：晶石、已嵌入的晶石、符文石、神庙状态、位置与时间
      props.restore(save.crystals, save.inserted ?? { wind: false, earth: false, water: false }, save.runes ?? [], save.ended === true);
      quest.restore(save.crystals, save.ended === true, save.trackedQuestId);
      placePlayer(save.x, save.z, save.y + 0.2);
      timeOfDay = save.hour;
      playTime = save.playTime;
      syncInputEnabled();
      ui.setHudVisible(true);
      ui.notify('已从上次的进度继续', 'info');
      return;
    }
    playIntro();
  }

  function playIntro(): void {
    cinematic = true;
    syncInputEnabled();
    player.setFrozen(true);
    const sx = LANDMARK.start.spawnX;
    const sz = LANDMARK.start.spawnZ;
    const sy = heightAt(sx, sz);
    const from = new THREE.Vector3(sx - 0.4, sy + 1.75, sz + 1.5);
    const to = new THREE.Vector3(sx - 4.43, sy + 2.77, sz + 4.43);
    const lookA = new THREE.Vector3(sx + 70, sy - 16, sz - 70);
    const lookB = new THREE.Vector3(sx, sy + 1.5, sz);
    const subs: Array<[number, string]> = [
      [0.4, '……风把你带到了这里。'],
      [4.2, '远处的神庙，已经沉睡了数百年。'],
    ];
    const shot: CameraShot = {
      duration: 8.6,
      position(t, out) {
        // 先贴近肩后，再缓缓拉远升高
        const e = t * t * (3 - 2 * t);
        return out.lerpVectors(from, to, e);
      },
      look(t, out) {
        const e = clamp((t - 0.35) / 0.65, 0, 1);
        return out.lerpVectors(lookA, lookB, e * e * (3 - 2 * e));
      },
      fov: (t) => lerp(46, 55, t),
      onDone() {
        cinematic = false;
        player.setFrozen(false);
        ui.setCinematic(null);
        ui.setHudVisible(true);
        syncInputEnabled();
      },
    };
    cam.playShot(shot);
    // 字幕由主循环按时间切换
    introSubs = subs;
    introT = 0;
  }
  let introSubs: Array<[number, string]> = [];
  let introT = 0;

  function playEnding(_kind: 'ending', done: () => void): void {
    cinematic = true;
    syncInputEnabled();
    player.setFrozen(true);
    ui.setHudVisible(false);
    const T = props.temple;
    const a = T.altar;
    const door = T.door;
    // 镜头一：殿内缓缓推向祭坛；镜头二：退到门外，绕着神庙升起，看光柱冲天
    const out = new THREE.Vector3(door.x - a.x, 0, door.z - a.z).normalize();
    const side = new THREE.Vector3(-out.z, 0, out.x);
    const p0 = new THREE.Vector3(a.x + out.x * 7 + side.x * 2.4, a.y + 1.6, a.z + out.z * 7 + side.z * 2.4);
    const p1 = new THREE.Vector3(a.x + out.x * 3.4 + side.x * 1.2, a.y + 2.1, a.z + out.z * 3.4 + side.z * 1.2);
    const q0 = new THREE.Vector3(door.x + out.x * 22 + side.x * 16, T.altar.y + 8, door.z + out.z * 22 + side.z * 16);
    const q1 = new THREE.Vector3(door.x + out.x * 70 + side.x * 46, T.altar.y + 46, door.z + out.z * 70 + side.z * 46);
    const lookIn = new THREE.Vector3(a.x, a.y + 0.6, a.z);
    const lookOut = new THREE.Vector3(door.x - out.x * 8, T.altar.y + 20, door.z - out.z * 8);
    const shot: CameraShot = {
      duration: 15,
      position(t, out2) {
        if (t < 0.36) return out2.lerpVectors(p0, p1, t / 0.36);
        const k = (t - 0.36) / 0.64;
        return out2.lerpVectors(q0, q1, k * k * (3 - 2 * k));
      },
      look(t, out2) {
        if (t < 0.36) return out2.copy(lookIn);
        const k = clamp((t - 0.36) / 0.3, 0, 1);
        return out2.lerpVectors(lookIn, lookOut, k * k * (3 - 2 * k));
      },
      fov: (t) => (t < 0.36 ? lerp(50, 44, t / 0.36) : lerp(50, 60, (t - 0.36) / 0.64)),
      onDone() {
        ui.setCinematic(null);
        player.setFrozen(false);
        ui.setHudVisible(true);
        cinematic = false;
        done();
        syncInputEnabled();
      },
    };
    cam.playShot(shot);
    introSubs = [
      [0.6, '风醒了。'],
      [6.2, '它会记得，是谁把它唤醒。'],
    ];
    introT = 0;
  }

  function respawn(): void {
    ui.hideDeath();
    dead = false;
    pendingRespawn = false;
    // 复活点：离倒下处最近的已点亮符文石，否则回到初始高地
    let best = spawnPoint();
    let bestD = Infinity;
    for (const r of props.runes) {
      if (!r.found) continue;
      const d = Math.hypot(r.x - player.position.x, r.z - player.position.z);
      if (d < bestD) {
        bestD = d;
        best = { x: r.x + 2.2, z: r.z + 2.2 };
      }
    }
    player.revive();
    placePlayer(best.x, best.z);
    enemies.reset();
    syncInputEnabled();
    ui.notify('风把你送回了安全的地方', 'info');
  }

  function newGame(): void {
    clearSave();
    ui.hideDeath();
    ui.hideEnding();
    ui.closeTopModal();
    dead = false;
    cinematic = false;
    cam.endShot();
    props.reset();
    fire.reset();
    floraProxy.resetChar();
    enemies.reset();
    weather.reset();
    quest.reset();
    player.revive();
    player.distance = 0;
    player.setEquipment('sword');
    placePlayer(spawnPoint().x, spawnPoint().z);
    timeOfDay = START_HOUR;
    playTime = 0;
    defeated = 0;
    treesFelled = 0;
    introSubs = [];
    ui.setCinematic(null);
    ui.setHudVisible(true);
    syncInputEnabled();
  }

  function toTitle(): void {
    ui.hideDeath();
    ui.hideEnding();
    ui.closeTopModal();
    dead = false;
    cinematic = false;
    cam.endShot();
    introSubs = [];
    ui.setCinematic(null);
    ui.setHudVisible(false);
    ui.setTutorial(null);
    ui.setRegionBanner(null);
    mode = 'title';
    syncInputEnabled();
    player.setFrozen(false);
    placePlayer(spawnPoint().x, spawnPoint().z);
    ui.showTitle();
  }

  function applyQuality(q: QualityLevel): void {
    disposeComposer();
    quality = q;
    applySurfaceQuality();
    scene.remove(grass.group);
    grass.dispose();
    grass = createGrass(terrain, q);
    scene.add(grass.group);
    scene.remove(flora.group);
    flora.dispose();
    flora = createFlora(q);
    scene.add(flora.group);
    // 把烧焦的树重新标一遍
    for (const key of charredKeys) {
      flora.charAt(((key >> 10) + 0.5) * 6 - 500, ((key & 1023) + 0.5) * 6 - 500, 4.4);
    }
    bakeGroundAo();
    particleImpl.dispose();
    particleImpl = createParticles(scene, q);
    wildlife.dispose();
    wildlife = createWildlife(scene, worldQuery, q);
    enemies.dispose();
    enemies = createEnemies(scene, worldQuery, q, ENEMY_SPAWNS);
    resScale = 1;
    resize();
    buildComposer();
  }

  /* ---------------- 尺寸与后处理 ---------------- */

  function resize(): void {
    const w = Math.max(1, window.innerWidth);
    const h = Math.max(1, window.innerHeight);
    const ratio = pixelRatio(w, h);
    renderer.setDrawingBufferSize(w, h, ratio);
    cam.setAspect(w / h);
    if (composer) {
      composer.setPixelRatio(ratio);
      composer.setSize(w, h);
      validateTargets();
    }
    syncGrade();
  }
  window.addEventListener('resize', resize);
  contextLost = renderer.getContext().isContextLost();
  useDirectRendering = contextLost;
  canvas.addEventListener('webglcontextlost', () => {
    contextLost = true;
    useDirectRendering = true;
    disposeComposer();
  });
  canvas.addEventListener('webglcontextrestored', () => {
    // Three 已恢复上下文；此会话先用默认帧缓冲，避免重复申请刚才丢失的显存。
    contextLost = false;
    resScale = Math.min(resScale, 0.75);
    resize();
  });
  resize();
  buildComposer();

  /* ---------------- 真实与模拟的暂停键 ---------------- */

  function togglePauseFromInput(resumeMouseLook = false): boolean {
    if (modal) return ui.closeTopModal(resumeMouseLook);
    if (mode === 'play' && !cinematic && !dead) {
      ui.togglePause();
      return true;
    }
    return false;
  }

  window.addEventListener('keydown', (e) => {
    if (e.code !== 'Escape' && e.code !== 'KeyP') return;
    if (e.repeat) return;
    // 模态框打开时输入被禁用，按键到不了 input.state，由这里负责关闭；
    // 没有模态框时交给主循环里的 pausePressed，避免一次按键开关两次。
    if (modal && togglePauseFromInput(e.code === 'KeyP')) e.preventDefault();
  });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden && mode === 'play' && !modal && !cinematic && !dead) ui.togglePause();
  });

  /* ---------------- 每帧：环境 ---------------- */

  const focus = new THREE.Vector3();
  const tmpV = new THREE.Vector3();
  const tmpV2 = new THREE.Vector3();
  const snapshot: HudSnapshot = {
    hp: PLAYER.hpMax,
    hpMax: PLAYER.hpMax,
    stamina: PLAYER.staminaMax,
    staminaMax: PLAYER.staminaMax,
    staminaExhausted: false,
    staminaAnchor: { x: 0, y: 0, visible: false },
    equipment: 'sword',
    crystals: quest.crystals,
    objective: '',
    objectiveDetail: '',
    compassYaw: 0,
    markers: quest.markers,
    tracked: null,
    player: { x: 0, y: 0, z: 0, yaw: 0 },
    prompt: null,
    clock: START_HOUR,
    weather: 'clear',
    region: 'highland',
    enemyTarget: null,
  };
  const audioEnv: AudioEnv = {
    windStrength: 0.4,
    rain: 0,
    inWater: false,
    swimming: false,
    gliding: false,
    glideSpeed: 0,
    moving: false,
    sprint: false,
    surface: 'grass',
    fireNear: 0,
    waterNear: 0,
    waterfallNear: 0,
    night: 0,
    paused: false,
  };
  const playerView = { x: 0, y: 0, z: 0, alive: true, stealth: false };
  const cameraView = { position: player.position, velocity: player.velocity, state: player.state };

  /** 动态暗斑：角色、敌人、滚石脚下的接触阴影，槽位有限，离相机近的优先。 */
  const blobCandidates: Array<{ x: number; y: number; z: number; r: number; d: number }> = [];
  function updateContactBlobs(): void {
    const blobs = ATMO.uAtmoBlobs.value;
    const cx = cam.camera.position.x;
    const cz = cam.camera.position.z;
    // 角色：跳得越高，脚下的暗斑越小（落地时再涨回来）
    const px = player.position.x;
    const pz = player.position.z;
    const gy = heightAt(px, pz);
    blobs[0].set(px, gy, pz, 1.0 * clamp(1 - Math.max(0, player.position.y - gy) / 7, 0.25, 1));
    blobCandidates.length = 0;
    for (const e of enemies.snapshot()) {
      if (!e.alive) continue;
      blobCandidates.push({ x: e.x, y: heightAt(e.x, e.z), z: e.z, r: e.kind === 'sentinel' ? 1.25 : 0.85, d: Math.hypot(e.x - cx, e.z - cz) });
    }
    for (const b of physics.bodies) {
      if (b.kind !== 'boulder') continue;
      const t = b.body.translation();
      blobCandidates.push({ x: t.x, y: heightAt(t.x, t.z), z: t.z, r: b.radius * 1.5, d: Math.hypot(t.x - cx, t.z - cz) });
    }
    blobCandidates.sort((a, b) => a.d - b.d);
    let n = 1;
    for (let i = 0; i < blobCandidates.length && n < MAX_BLOBS; i++, n++) {
      const c = blobCandidates[i];
      blobs[n].set(c.x, c.y, c.z, c.r);
    }
    for (; n < MAX_BLOBS; n++) blobs[n].set(0, -9999, 0, 0);
  }

  function updateEnvironment(dt: number): void {
    U.time.value = time;
    wind.update(dt, time);
    weather.update(dt);
    sky.update(dt, focus, {
      timeOfDay,
      cloud: weather.cloud,
      rain: weather.rain,
      windX: wind.x,
      windZ: wind.z,
      flash: weather.flash,
    });
    U.sunDir.value.copy(sky.sunDir);
    U.sunColor.value.copy(sky.sun.color);
    U.sunStrength.value = sky.sun.intensity;
    U.ambient.value.copy(sky.hemi.color).multiplyScalar(sky.hemi.intensity);
    U.fogColor.value.copy(sky.fog.color);
    U.fogDensity.value = sky.fog.density;
    U.night.value = sky.night;
    U.rain.value = weather.rain;
    U.player.value.copy(player.position);
    const fwd = cam.forward;
    U.center.value.set(player.position.x + fwd.x * 26, player.position.z + fwd.z * 26);
    terrain.setWetness(weather.wetness);
    water.update(dt, time, {
      sunDir: sky.sunDir,
      sunColor: sky.sun.color,
      horizon: sky.horizonColor,
      zenith: sky.zenithColor,
      fogColor: sky.fog.color,
      fogDensity: sky.fog.density,
      rain: weather.rain,
      night: sky.night,
    });
    grass.update();
    flora.update(cam.camera.position);
    updateContactBlobs();
  }

  /** 环境粒子：上升气流里的光点、草原花瓣、瀑布水雾、火把火焰、晶石微光。 */
  function updateAmbientParticles(dt: number): void {
    const cx = cam.camera.position.x;
    const cz = cam.camera.position.z;
    // 上升气流柱：让玩家看得见「这里能飞」
    for (const v of wind.vents) {
      const d = Math.hypot(v.x - cx, v.z - cz);
      if (d > 190) continue;
      const n = Math.floor(16 * dt + Math.random());
      for (let i = 0; i < n; i++) {
        const a = Math.random() * Math.PI * 2;
        const r = Math.sqrt(Math.random()) * v.radius * 0.9;
        const y = heightAt(v.x + Math.sin(a) * r, v.z + Math.cos(a) * r);
        particles.emit('glow', v.x + Math.sin(a) * r, y + Math.random() * 3, v.z + Math.cos(a) * r, 1, {
          spread: 0.3,
          vy: 5 + Math.random() * 3,
          life: 1.8,
          color: 0xd9f7c4,
          scale: 0.8,
        });
      }
    }
    // 瀑布水雾
    const wf = LANDMARK.waterfall;
    if (Math.hypot(wf.bottomX - cx, wf.bottomZ - cz) < 170) {
      if (Math.random() < 16 * dt) particles.emit('mist', wf.bottomX, wf.bottomY + 0.6, wf.bottomZ, 1, { spread: 3.2, scale: 1.5, vy: 1.4 });
      if (Math.random() < 6 * dt) particles.emit('splash', wf.bottomX, wf.bottomY + 0.3, wf.bottomZ, 2, { spread: 2.4, vy: 3.2 });
    }
    // 草原与森林里飘落的花瓣、叶片
    const region = regionAt(player.position.x, player.position.z);
    if ((region === 'meadow' || region === 'forest') && sky.night < 0.5 && Math.random() < (region === 'meadow' ? 2.2 : 1.2) * dt) {
      const a = Math.random() * Math.PI * 2;
      const r = 5 + Math.random() * 14;
      const x = player.position.x + Math.sin(a) * r;
      const z = player.position.z + Math.cos(a) * r;
      particles.emit('petal', x, heightAt(x, z) + 1.5 + Math.random() * 3, z, 1, { color: region === 'meadow' ? (Math.random() < 0.5 ? 0xf6d7e4 : 0xfff3c4) : 0x86b25a });
    }
    // 晶石微光
    (Object.keys(props.crystals) as CrystalId[]).forEach((id) => {
      const s = props.crystals[id];
      if (s.taken) return;
      if (Math.hypot(s.position.x - cx, s.position.z - cz) > 60) return;
      if (Math.random() < 3 * dt) particles.emit('glow', s.position.x, s.position.y, s.position.z, 1, { spread: 0.7, scale: 0.7 });
    });
    // 神庙苏醒后的光点
    if (props.temple.awake > 0.05 && Math.random() < 40 * dt * props.temple.awake) {
      const a = props.temple.altar;
      particles.emit('glow', a.x, a.y + 1, a.z, 1, { spread: 3, vy: 3 + Math.random() * 4, life: 2.4, scale: 1.4, color: 0xbff5ea });
    }
    // 火把
    if (player.equipment === 'torch' && player.state !== 'swim' && player.state !== 'dead') {
      player.character.handWorld(tmpV);
      if (Math.random() < 30 * dt) particles.emit('flame', tmpV.x, tmpV.y + 0.12, tmpV.z, 1, { spread: 0.05, scale: 0.42, vy: 0.9 });
      if (Math.random() < 2 * dt) particles.emit('smoke', tmpV.x, tmpV.y + 0.4, tmpV.z, 1, { spread: 0.05, scale: 0.35 });
    }
    particles.setRain(weather.rain);
  }

  /* ---------------- 每帧：玩法 ---------------- */

  /** 子步用的输入：持续按键照常，边沿（刚按下）只在第一个子步里生效。 */
  const heldInput: InputState = { ...input.state };

  function updatePlay(dt: number): void {
    playTime += dt;
    timeOfDay = (timeOfDay + (dt * 24) / DAY_LENGTH) % 24;
    const active = !cinematic && !dead;

    // 低帧率时把角色与物理拆成多个子步（每步不超过 1/45 秒）。否则一帧走得太远，
    // 角色控制器会把岩石猛地顶飞、角色自己也会穿进岩壁，物理手感随帧率变化。
    const sub = Math.max(1, Math.ceil(dt * 45 - 1e-6));
    if (sub > 1) Object.assign(heldInput, input.state, { jumpPressed: false, interactPressed: false, attackPressed: false, equipPressed: false });
    for (let i = 0; i < sub; i++) {
      player.update(dt / sub, i === 0 ? input.state : heldInput, cam.yaw, weather.rain);
      physics.step(dt / sub);
    }

    // 挥击：剑打敌人/树/岩石，火把点火
    if (player.swingActive && active) {
      const p = player.position;
      const d = player.attackDir;
      if (player.equipment === 'sword') {
        enemies.strike(player.swingId, p.x, p.y + 0.9, p.z, d.x, d.z, 2.5, 0.25, player.attackCombo === 2 ? 26 : 18, enemyEvents);
        if (lastChopSwing !== player.swingId) {
          lastChopSwing = player.swingId;
          props.chopNear(p.x, p.y, p.z, d.x, d.z, 2.3);
          props.hitBoulder(p.x, p.y, p.z, d.x, d.z, 2.2);
        }
      } else if (lastTorchSwing !== player.swingId) {
        lastTorchSwing = player.swingId;
        // 火把点的是身前两米处的草：点火点太近的话，角色自己脚下那一格也会烧起来
        const ix = p.x + d.x * 2.0;
        const iz = p.z + d.z * 2.0;
        if (fire.ignite(ix, iz, 1.5)) {
          audio.play('ignite', { x: ix, y: p.y + 0.5, z: iz });
        }
      }
    }

    props.update(dt, time, sky.night, player.position);
    physics.sync();

    fire.update(dt, time, weather.rain, cam.camera.position);

    // 火焰伤害
    const heat = fire.intensityAt(player.position.x, player.position.z);
    // 站在火里会持续受伤，但别太狠：刚点着面前的草就被烧死体验很差（约 10 秒才会倒下）
    if (heat > 0.45 && player.position.y - heightAt(player.position.x, player.position.z) < 2.4) {
      player.damage(8, '被火焰灼伤');
    }
    fireTickT -= dt;
    if (fireTickT <= 0) {
      fireTickT = 0.5;
      const spots = fire.hotSpots();
      for (let i = 0; i < spots.length; i++) {
        const s = spots[i];
        enemies.damageAt(s.x, s.y, s.z, s.radius + 0.8, 9, '被火焰吞没', enemyEvents);
      }
    }

    playerView.x = player.position.x;
    playerView.y = player.position.y;
    playerView.z = player.position.z;
    playerView.alive = player.state !== 'dead';
    playerView.stealth = player.state === 'swim';
    enemies.update(dt, time, playerView, enemyEvents);

    cam.update(dt, cameraView, input.state, settings.mouseSensitivity, settings.invertY);
    // 相机被岩壁、树干挤到角色后脑勺时把角色藏起来（等于临时切成第一人称），
    // 否则整个画面都是后脑勺。过场镜头由镜头脚本摆位，不受影响。
    player.character.root.visible = cam.inShot || cam.distance > 1.1;
    wildlife.update(dt, time, cam.camera);

    // 涉水/游泳时的涟漪
    if (player.surface === 'water' || player.state === 'swim') {
      rippleT -= dt;
      if (rippleT <= 0) {
        rippleT = 0.4;
        water.addRipple(player.position.x, player.position.z, 0.45);
      }
    }

    updateAmbientParticles(dt);
    particles.update(dt, time, cam.camera);

    if (weather.takeThunder()) {
      audio.play('thunder');
      cam.shake(0.2);
    }

    quest.update(dt, time, input.state, active);

    if (input.state.inventoryPressed && active) ui.toggleInventory();
    if (input.state.mapPressed && active) ui.toggleMap();

    // 死亡 → 死亡界面
    if (dead && !pendingRespawn) {
      deathT -= dt;
      if (deathT <= 0) {
        pendingRespawn = true;
        ui.showDeath(player.lastCause);
      }
    }

    // 自动存档
    saveT += dt;
    if (saveT > 20 && !dead) {
      saveT = 0;
      saveProgress();
    }
  }

  function updateHud(dt: number): void {
    snapshot.hp = player.hp;
    snapshot.stamina = player.stamina;
    snapshot.staminaExhausted = player.exhausted;
    snapshot.equipment = player.equipment;
    snapshot.objective = quest.objective;
    snapshot.objectiveDetail = quest.objectiveDetail;
    snapshot.tracked = quest.tracked;
    snapshot.compassYaw = cam.yaw;
    snapshot.freeLookHint = input.needsLookHint && !modal && !cinematic && !dead;
    snapshot.player.x = player.position.x;
    snapshot.player.y = player.position.y;
    snapshot.player.z = player.position.z;
    snapshot.player.yaw = cam.yaw;
    snapshot.prompt = cinematic || dead ? null : quest.prompt;
    snapshot.clock = timeOfDay;
    snapshot.weather = weather.kind;
    snapshot.region = regionAt(player.position.x, player.position.z);
    snapshot.enemyTarget = enemies.target();

    // 体力环锚点：只在消耗体力时显示在角色肩侧
    const showRing = player.stamina < PLAYER.staminaMax - 0.5 || player.state === 'climb' || player.state === 'glide' || player.state === 'swim';
    if (showRing) {
      tmpV.set(player.position.x, player.position.y + 1.35, player.position.z).project(cam.camera);
      const behind = tmpV.z > 1;
      snapshot.staminaAnchor.x = (tmpV.x * 0.5 + 0.5) * window.innerWidth;
      snapshot.staminaAnchor.y = (-tmpV.y * 0.5 + 0.5) * window.innerHeight;
      snapshot.staminaAnchor.visible = !behind && !cinematic;
    } else {
      snapshot.staminaAnchor.visible = false;
    }
    ui.update(dt, snapshot);
  }

  function updateAudio(dt: number): void {
    const c = cam.camera.position;
    cam.camera.getWorldDirection(tmpV2);
    audio.setListener(c.x, c.y, c.z, tmpV2.x, tmpV2.y, tmpV2.z);

    waterNearT -= dt;
    if (waterNearT <= 0) {
      waterNearT = 0.25;
      let wet = 0;
      for (let i = 0; i < 12; i++) {
        const a = (i / 12) * Math.PI * 2;
        const r = i % 2 === 0 ? 12 : 28;
        if (waterHeightAt(c.x + Math.sin(a) * r, c.z + Math.cos(a) * r) !== -Infinity) wet++;
      }
      waterNear = clamp(wet / 5, 0, 1);
    }
    const p = player.position;
    const speed = Math.hypot(player.velocity.x, player.velocity.z);
    audioEnv.windStrength = clamp(wind.strength / 8, 0, 1);
    audioEnv.rain = weather.rain;
    audioEnv.inWater = player.surface === 'water' || player.state === 'swim';
    audioEnv.swimming = player.state === 'swim';
    audioEnv.gliding = player.state === 'glide';
    audioEnv.glideSpeed = speed;
    audioEnv.moving = speed > 0.6 && player.state === 'ground';
    audioEnv.sprint = speed > PLAYER.walkSpeed + 1;
    audioEnv.surface = player.surface;
    audioEnv.fireNear = fire.proximity(p.x, p.y, p.z, 45);
    audioEnv.waterNear = waterNear;
    const wf = LANDMARK.waterfall;
    audioEnv.waterfallNear = clamp(1 - Math.hypot(wf.bottomX - c.x, wf.bottomZ - c.z) / 110, 0, 1);
    audioEnv.night = sky.night;
    audioEnv.paused = paused;
    audio.update(dt, audioEnv);

    // 音乐：标题 / 探索 / 夜晚 / 神庙 / 结局
    let want: MusicMode = 'explore';
    if (mode === 'title') want = 'title';
    else if (cinematic && props.temple.awake > 0.05) want = 'ending';
    else if (Math.hypot(p.x - LANDMARK.temple.x, p.z - LANDMARK.temple.z) < 78) want = 'temple';
    else if (sky.night > 0.6) want = 'night';
    if (want !== musicMode) {
      musicMode = want;
      audio.setMusic(want);
    }
  }

  function updatePerf(dt: number, rawDt: number): void {
    fpsAcc += rawDt;
    fpsFrames++;
    frameMs = damp(frameMs, rawDt * 1000, 4, dt);
    if (fpsAcc >= 0.5) {
      fps = fpsFrames / fpsAcc;
      fpsAcc = 0;
      fpsFrames = 0;
      if (settings.showPerf) {
        const info = renderer.info;
        const perf: PerfSnapshot = {
          fps,
          frameMs,
          drawCalls: info.render.calls,
          triangles: info.render.triangles,
          physicsBodies: physics.bodyCount,
          activeBodies: physics.activeCount,
          quality,
          pixelRatio: renderer.getPixelRatio(),
          geometries: info.memory.geometries,
          textures: info.memory.textures,
          grassBlades: grass.bladeCount,
        };
        ui.setPerf(perf);
      }
    }
    // 自适应分辨率：持续掉帧就降低渲染分辨率，持续流畅再升回去
    if (settings.adaptiveResolution && !paused && mode === 'play') {
      if (frameMs > 22) {
        slowT += dt;
        fastT = 0;
      } else if (frameMs < 17.8) {
        fastT += dt;
        slowT = 0;
      } else {
        slowT = 0;
        fastT = 0;
      }
      if (slowT > 1.2 && resScale > 0.55) {
        resScale = Math.max(0.55, resScale - 0.1);
        slowT = 0;
        resize();
      } else if (fastT > 5 && resScale < 1) {
        resScale = Math.min(1, resScale + 0.1);
        fastT = 0;
        resize();
      }
    }
  }

  /* ---------------- 主循环 ---------------- */

  let last = performance.now();
  let frames = 0;

  function frame(now: number): void {
    const rawDt = Math.max(0, (now - last) / 1000);
    last = now;
    if (contextLost) {
      requestAnimationFrame(frame);
      return;
    }
    const dt = Math.min(rawDt, 0.1);
    input.update();

    // 暂停键（Esc / P）。真实按键在 input 被禁用时由上面的 keydown 监听处理，
    // 其余情况都走这里；放在 simulate 之外，暂停中也能用 Esc 关掉暂停菜单。
    if (input.state.pausePressed && mode === 'play') togglePauseFromInput();

    // 任务地图是静止画面，选中目标时由 UI 重绘。关闭后继续沿用当前帧时钟。
    if (modal === 'map') {
      requestAnimationFrame(frame);
      return;
    }

    const simulate = mode === 'play' && !paused;
    if (simulate) {
      time += dt;
      updatePlay(dt);
    } else if (mode === 'title') {
      time += dt;
      player.update(dt, input.state, cam.yaw, 0);
      physics.step(dt);
      physics.sync();
    }

    // 过场字幕
    if (introSubs.length > 0 && simulate) {
      if (!cinematic) {
        introSubs = [];
        ui.setCinematic(null);
      } else {
        introT += dt;
        let text: string | null = null;
        for (const [at, line] of introSubs) if (introT >= at) text = line;
        if (text) ui.setCinematic(text);
      }
    }

    if (mode === 'title') {
      const sx = LANDMARK.start.spawnX;
      const sz = LANDMARK.start.spawnZ;
      const sy = heightAt(sx, sz);
      const a = time * 0.05;
      cam.camera.position.set(sx - 2.4 + Math.sin(a) * 1.6, sy + 2.5 + Math.sin(a * 1.7) * 0.3, sz + 2.4 + Math.cos(a) * 1.6);
      cam.camera.lookAt(sx + 60, sy - 15, sz - 60);
      if (Math.abs(cam.camera.fov - 50) > 0.01) {
        cam.camera.fov = 50;
        cam.camera.updateProjectionMatrix();
      }
      focus.set(player.position.x, player.position.y + 1.5, player.position.z);
      wildlife.update(dt, time, cam.camera);
      updateAmbientParticles(dt);
      particles.update(dt, time, cam.camera);
      fire.update(dt, time, 0, cam.camera.position);
    }

    updateEnvironment(simulate || mode === 'title' ? dt : 0);
    if (mode === 'play') updateHud(dt);
    updateAudio(dt);

    // 调整绘图缓冲区会清空画面。先读取上一帧的统计、调整分辨率，再画这一帧。
    updatePerf(dt, rawDt);
    renderer.info.reset();
    if (grade) grade.uniforms.uTime.value = (now / 1000) % 97;
    if (composer) composer.render(dt);
    else renderer.render(scene, cam.camera);

    frames++;
    (window as unknown as { __frames: number }).__frames = frames;
    requestAnimationFrame(frame);
  }

  /* ---------------- 调试与自动化测试接口 ---------------- */

  game = {
    atmo: ATMO,
    setGrade(on: boolean) {
      if (grade) grade.enabled = on;
    },
    start() {
      void begin();
    },
    skipIntro() {
      if (cinematic) cam.endShot();
    },
    teleport(x: number, z: number, y?: number) {
      player.revive();
      placePlayer(x, z, y);
    },
    setHour(h: number) {
      timeOfDay = ((h % 24) + 24) % 24;
    },
    setWeather(kind: WeatherKind, seconds = 120) {
      weather.set(kind, seconds);
    },
    setQuality(q: QualityLevel) {
      settings = { ...settings, quality: q };
      applyQuality(q);
    },
    state() {
      return {
        mode,
        cinematic,
        dead,
        paused,
        modal,
        time,
        timeOfDay,
        weather: weather.kind,
        rain: weather.rain,
        cloud: weather.cloud,
        wind: { x: U.wind.value.x, z: U.wind.value.y, speed: U.windStrength.value },
        player: {
          x: player.position.x,
          y: player.position.y,
          z: player.position.z,
          state: player.state,
          hp: player.hp,
          stamina: player.stamina,
          equipment: player.equipment,
        },
        camera: { yaw: cam.yaw, pitch: cam.pitch, distance: cam.distance, fov: cam.camera.fov },
        crystals: { ...quest.crystals },
        objective: quest.objective,
        prompt: quest.prompt,
        plates: { a: props.plates.earthA.pressed, b: props.plates.earthB.pressed, sluice: props.plates.sluice.pressed },
        gate: props.earthGate.open,
        bramble: props.bramble.burn,
        fireRing: props.fireRing.lit,
        temple: { ...props.temple.inserted, open: props.temple.open, awake: props.temple.awake },
        fire: { cells: fire.burningCells, lit: fire.firesLit },
        enemies: enemies.aliveCount,
        enemyList: enemies.snapshot(),
        trees: props.trees.map((t) => ({ id: t.id, felled: t.felled, hp: t.hp })),
        bodies: physics.bodies.map((b) => {
          const t = b.body.translation();
          return { kind: b.kind, x: t.x, y: t.y, z: t.z, inWater: b.inWater };
        }),
        fps,
        frameMs,
        drawCalls: renderer.info.render.calls,
        triangles: renderer.info.render.triangles,
        particles: particles.activeCount,
        quality,
        pixelRatio: renderer.getPixelRatio(),
      };
    },
    player,
    camera: cam,
    input,
    physics,
    heightAt,
    waterHeightAt,
    props,
    fire,
    get enemies() {
      return enemies;
    },
    weather,
    quest,
    renderer,
    get settings() {
      return settings;
    },
  };

  // 初始：标题界面，镜头在悬崖上缓缓游移
  placePlayer(spawnPoint().x, spawnPoint().z);
  ui.setLoading(1, '荒野在等你');
  await nextFrame();
  ui.finishLoading();
  ui.showTitle();
  (window as unknown as { __wildlands: GameDebug }).__wildlands = game;
  requestAnimationFrame(frame);
  return game;
}
