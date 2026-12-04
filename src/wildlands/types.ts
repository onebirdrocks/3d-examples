import type * as THREE from 'three';
import type { RegionId } from './config';

export type QualityLevel = 'low' | 'medium' | 'high';
export type WeatherKind = 'clear' | 'cloudy' | 'rain';
export type EquipmentKind = 'sword' | 'torch';
export type CrystalId = 'wind' | 'earth' | 'water';

export interface GameSettings {
  /** 0..1 */
  masterVolume: number;
  musicVolume: number;
  sfxVolume: number;
  muted: boolean;
  /** 0.2..2.5，1 为默认 */
  mouseSensitivity: number;
  invertY: boolean;
  quality: QualityLevel;
  adaptiveResolution: boolean;
  showPerf: boolean;
}

export const DEFAULT_SETTINGS: GameSettings = {
  masterVolume: 0.8,
  musicVolume: 0.6,
  sfxVolume: 0.85,
  muted: false,
  mouseSensitivity: 1,
  invertY: false,
  quality: 'high',
  adaptiveResolution: true,
  showPerf: false,
};

export interface MapMarker {
  id: string;
  x: number;
  z: number;
  kind: 'crystal' | 'temple' | 'trial' | 'landmark';
  label: string;
  collected?: boolean;
  task?: {
    status: 'available' | 'locked' | 'done';
    hint: string;
    target: { x: number; z: number };
  };
}

export interface EnemyTargetInfo {
  name: string;
  hp: number;
  hpMax: number;
}

export interface HudSnapshot {
  hp: number;
  hpMax: number;
  stamina: number;
  staminaMax: number;
  /** 体力耗尽后需要完全恢复到阈值才能再次使用。 */
  staminaExhausted: boolean;
  /** 体力环在屏幕上的锚点（像素）。visible 为 false 时 UI 可隐藏体力环。 */
  staminaAnchor: { x: number; y: number; visible: boolean };
  equipment: EquipmentKind;
  crystals: Record<CrystalId, boolean>;
  /** 当前主线目标，一句话。 */
  objective: string;
  /** 目标补充说明，可为空串。 */
  objectiveDetail: string;
  /** 相机朝向（弧度）。0 表示朝北（-z），顺时针为正。 */
  compassYaw: number;
  markers: MapMarker[];
  tracked: MapMarker | null;
  player: { x: number; y: number; z: number; yaw: number };
  /** 交互提示，例如「E 拾取晶石」。 */
  prompt: string | null;
  /** 可游玩、鼠标已释放时，提示如何继续转动视角。 */
  freeLookHint?: boolean;
  /** 0..24 */
  clock: number;
  weather: WeatherKind;
  region: RegionId;
  enemyTarget: EnemyTargetInfo | null;
}

export interface PerfSnapshot {
  fps: number;
  frameMs: number;
  drawCalls: number;
  triangles: number;
  physicsBodies: number;
  activeBodies: number;
  quality: QualityLevel;
  pixelRatio: number;
  geometries: number;
  textures: number;
  grassBlades: number;
}

export type Tone = 'info' | 'good' | 'warn';

export type ModalKind = 'title' | 'pause' | 'settings' | 'inventory' | 'map' | 'death' | 'ending';

export interface EndingStats {
  /** 秒 */
  playTime: number;
  crystals: number;
  defeated: number;
  treesFelled: number;
  firesLit: number;
  distance: number;
}

export interface UIHandlers {
  onStart(): void;
  onResume(): void;
  onRestart(): void;
  onQuitToTitle(): void;
  onSettingsChange(settings: GameSettings): void;
  /** 背包里切换装备。 */
  onSelectEquipment(kind: EquipmentKind): void;
  onTrackQuest(id: string | null): MapMarker | null;
  /** 打开/关闭背包、地图等模态框时通知游戏（用于释放鼠标）。 */
  onModalChange(kind: ModalKind | null, resumeMouseLook?: boolean): void;
}

export interface UIApi {
  /** 把界面挂到给定容器里。 */
  mount(root: HTMLElement): void;
  setLoading(progress: number, label: string): void;
  /** 加载结束，移除加载层。 */
  finishLoading(): void;
  showTitle(): void;
  hideTitle(): void;
  /** 是否显示游戏内 HUD。 */
  setHudVisible(visible: boolean): void;
  update(dt: number, snapshot: HudSnapshot): void;
  notify(text: string, tone?: Tone): void;
  /** 进入新区域时的横幅；传 null 收起。 */
  setRegionBanner(name: string | null, subtitle?: string): void;
  /** 教学提示；传 null 收起。 */
  setTutorial(text: string | null): void;
  /** 电影字幕（开场与结局）。 */
  setCinematic(text: string | null): void;
  togglePause(): void;
  toggleInventory(): void;
  toggleMap(): void;
  openSettings(): void;
  closeTopModal(resumeMouseLook?: boolean): boolean;
  showDeath(reason: string): void;
  hideDeath(): void;
  showEnding(stats: EndingStats): void;
  hideEnding(): void;
  /** 传入俯视地图底图（世界范围见 mapWorldSize）。 */
  setMapImage(canvas: HTMLCanvasElement, mapWorldSize: number): void;
  setPerf(snapshot: PerfSnapshot | null): void;
  /** 当前打开的模态框；没有则返回 null。 */
  readonly modal: ModalKind | null;
  readonly settings: GameSettings;
  dispose(): void;
}

/* ---------------- 音频 ---------------- */

export type SfxName =
  | 'step-grass'
  | 'step-stone'
  | 'step-sand'
  | 'step-wood'
  | 'jump'
  | 'land'
  | 'swing'
  | 'hit'
  | 'hurt'
  | 'enemy-hit'
  | 'enemy-alert'
  | 'enemy-die'
  | 'pickup'
  | 'crystal'
  | 'puzzle'
  | 'glider-open'
  | 'glider-close'
  | 'chop'
  | 'tree-fall'
  | 'rock-impact'
  | 'ignite'
  | 'extinguish'
  | 'splash'
  | 'swim'
  | 'gate-open'
  | 'plate-on'
  | 'plate-off'
  | 'thunder'
  | 'ui-click'
  | 'ui-open'
  | 'death'
  | 'temple';

export interface AudioEnv {
  /** 0..1 */
  windStrength: number;
  /** 0..1 */
  rain: number;
  inWater: boolean;
  swimming: boolean;
  gliding: boolean;
  /** 滑翔速度 m/s */
  glideSpeed: number;
  moving: boolean;
  sprint: boolean;
  surface: 'grass' | 'stone' | 'sand' | 'wood' | 'water';
  /** 0..1，离最近火焰的接近程度 */
  fireNear: number;
  /** 0..1，离河流/湖面的接近程度 */
  waterNear: number;
  /** 0..1，离瀑布的接近程度 */
  waterfallNear: number;
  /** 0..1，夜晚虫鸣强度 */
  night: number;
  paused: boolean;
}

export type MusicMode = 'none' | 'title' | 'explore' | 'night' | 'temple' | 'ending';

export interface AudioApi {
  /** 必须在用户手势中调用，创建并恢复 AudioContext。 */
  init(): Promise<void>;
  setSettings(settings: Pick<GameSettings, 'masterVolume' | 'musicVolume' | 'sfxVolume' | 'muted'>): void;
  setListener(px: number, py: number, pz: number, fx: number, fy: number, fz: number): void;
  update(dt: number, env: AudioEnv): void;
  play(name: SfxName, opts?: { x?: number; y?: number; z?: number; gain?: number; pitch?: number }): void;
  setMusic(mode: MusicMode): void;
  /** 暂停时整体静音/恢复。 */
  setPaused(paused: boolean): void;
  dispose(): void;
}

/* ---------------- 世界查询（供各系统与子模块使用） ---------------- */

export interface BiomeSample {
  /** 草密度 0..1 */
  grass: number;
  /** 森林地表 0..1 */
  forest: number;
  /** 沙地 0..1 */
  sand: number;
  /** 岩石 0..1 */
  rock: number;
  /** 雪 0..1 */
  snow: number;
  /** 岩壁是否可攀爬：1 可，0 不可 */
  climbable: number;
}

export interface WindSample {
  /** 风吹向的方向（单位向量分量） */
  x: number;
  z: number;
  /** m/s */
  strength: number;
}

export interface WorldQuery {
  heightAt(x: number, z: number): number;
  /** 该处水面高度；没有水返回 -Infinity。 */
  waterHeightAt(x: number, z: number): number;
  biomeAt(x: number, z: number): BiomeSample;
  wind(): WindSample;
  /** 0..24 */
  timeOfDay(): number;
  isNight(): boolean;
}

/* ---------------- 粒子 ---------------- */

export type ParticleKind =
  /** 火焰：加色、上升、随风倾斜 */
  | 'flame'
  /** 黑烟：随风漂移、逐渐变大变淡 */
  | 'smoke'
  /** 火星：细小明亮、上升快、寿命短 */
  | 'ember'
  /** 水花：受重力、抛物线 */
  | 'splash'
  /** 尘土：贴地扩散（落地、落石） */
  | 'dust'
  /** 花瓣/落叶：随风飘落、翻转 */
  | 'petal'
  /** 金属/岩石火花：高速、受重力、寿命很短 */
  | 'spark'
  /** 柔和光点：缓慢上升（晶石、符文激活） */
  | 'glow'
  /** 水雾：体积大、柔和、缓慢（瀑布、呵气） */
  | 'mist'
  /** 碎屑：受重力的小石块/木屑 */
  | 'chip';

export interface ParticleOptions {
  /** 初始位置的随机半径（米）。 */
  spread?: number;
  /** 初始速度（m/s）。 */
  vx?: number;
  vy?: number;
  vz?: number;
  /** 尺寸倍率，默认 1。 */
  scale?: number;
  /** 寿命倍率，默认 1。 */
  life?: number;
  /** 覆盖颜色（0xRRGGBB）；只有 flame/smoke/ember/glow/petal/dust 会采用。 */
  color?: number;
}

export interface ParticlesApi {
  /** 在世界坐标处发射 count 个粒子。 */
  emit(kind: ParticleKind, x: number, y: number, z: number, count: number, opts?: ParticleOptions): void;
  /** 围绕相机的雨幕强度 0..1。 */
  setRain(intensity: number): void;
  update(dt: number, time: number, camera: THREE.Camera): void;
  /** 当前存活粒子数（性能面板用）。 */
  readonly activeCount: number;
  dispose(): void;
}

/* ---------------- 敌人 ---------------- */

export type EnemyKind = 'rockling' | 'sentinel';

export interface EnemySpawn {
  id: string;
  kind: EnemyKind;
  x: number;
  z: number;
  /** 初始朝向（弧度，0 = 朝 +z）。 */
  yaw?: number;
  /** 巡逻半径（米），0 表示原地待机。 */
  patrol?: number;
}

export interface EnemyPlayerView {
  x: number;
  y: number;
  z: number;
  alive: boolean;
  /** 玩家是否难以被发现（游泳、潜行）。 */
  stealth: boolean;
}

export interface EnemyEvents {
  /** 敌人的攻击命中玩家。 */
  onAttackPlayer(damage: number, cause: string, knockX: number, knockZ: number, x: number, y: number, z: number): void;
  /** 需要播放的音效（带位置）。 */
  onSound(name: SfxName, x: number, y: number, z: number): void;
  /** 敌人被击败。 */
  onDefeated(id: string, kind: EnemyKind, x: number, y: number, z: number): void;
  /** 敌人受击（粒子反馈）。 */
  onHit(x: number, y: number, z: number, killed: boolean): void;
}

export interface EnemyStrike {
  hit: boolean;
  killed: boolean;
  x: number;
  y: number;
  z: number;
}

export interface EnemiesApi {
  update(dt: number, time: number, player: EnemyPlayerView, events: EnemyEvents): void;
  /**
   * 玩家近战判定：只有同时满足「在 reach 范围内」「在扇形内（与 dir 的夹角余弦 > arcCos）」「高度差在 2.2m 内」的敌人会被命中。
   * 同一个 swingId 的多次调用不会对同一敌人重复造成伤害。
   */
  strike(swingId: number, px: number, py: number, pz: number, dirX: number, dirZ: number, reach: number, arcCos: number, damage: number, events: EnemyEvents): EnemyStrike[];
  /** 环境伤害（火焰、落石）。返回受影响的敌人数。 */
  damageAt(x: number, y: number, z: number, radius: number, amount: number, cause: string, events: EnemyEvents): number;
  /** 玩家正在交战的目标（最近一次攻击过玩家或被玩家攻击的存活敌人）。 */
  target(): EnemyTargetInfo | null;
  /** 所有敌人的只读快照（调试与自动化验收用）。 */
  snapshot(): Array<{ id: string; kind: EnemyKind; x: number; y: number; z: number; hp: number; alive: boolean; state: string }>;
  /** 重置所有敌人到初始状态。 */
  reset(): void;
  readonly aliveCount: number;
  dispose(): void;
}

/* ---------------- 遗迹构件 ---------------- */

export interface ColliderBox {
  /** 中心（构件局部坐标）。 */
  x: number;
  y: number;
  z: number;
  /** 半尺寸。 */
  hx: number;
  hy: number;
  hz: number;
  /** 绕 y 轴的旋转（弧度）。 */
  yaw?: number;
}

export interface ColliderCylinder {
  x: number;
  y: number;
  z: number;
  halfH: number;
  r: number;
}

/** 一个可摆放的遗迹构件：网格 + 建议的静态碰撞体（都在构件局部坐标系里，原点在地面中心）。 */
export interface RuinPiece {
  object: THREE.Object3D;
  boxes: ColliderBox[];
  cylinders: ColliderCylinder[];
}

export interface RuinKit {
  /** 石柱。broken 时顶部断裂并带碎块。 */
  pillar(o: { height: number; radius?: number; broken?: boolean; seed?: number }): RuinPiece;
  /** 墙体：沿本地 x 轴延伸。ruin 0..1 控制残破程度（顶部缺口、坍塌）。 */
  wall(o: { length: number; height: number; thickness?: number; ruin?: number; seed?: number }): RuinPiece;
  /** 拱门：门洞沿本地 z 轴穿过。 */
  arch(o: { width: number; height: number; depth?: number; broken?: boolean; seed?: number }): RuinPiece;
  /** 圆形阶梯平台。 */
  dais(o: { radius: number; height: number; steps?: number; seed?: number }): RuinPiece;
  /** 台阶：沿本地 +z 方向上行。 */
  stairs(o: { width: number; rise: number; run: number; steps: number }): RuinPiece;
  /** 晶石祭坛；anchor 是晶石悬浮点（局部坐标）。 */
  altar(o?: { width?: number; height?: number }): RuinPiece & { anchor: THREE.Vector3 };
  /** 刻有发光符文的石碑；setGlow 0..1 控制符文亮度。 */
  runeStone(o: { height: number; seed?: number }): RuinPiece & { setGlow(v: number): void };
  /** 石火盆；anchor 是火焰位置。 */
  brazier(o?: { height?: number }): RuinPiece & { anchor: THREE.Vector3 };
  /** 门框（不含门扇）：门洞沿本地 z 轴。 */
  gateFrame(o: { width: number; height: number; depth?: number }): RuinPiece;
  /** 双开门扇：setOpen(0) 关闭、setOpen(1) 完全打开。返回的 boxes 是关闭状态的碰撞体。 */
  gateLeaves(o: { width: number; height: number; thickness?: number }): { object: THREE.Group; setOpen(v: number): void; boxes: ColliderBox[] };
  /** 压力板；setPressed(0..1) 控制下沉程度。 */
  pressurePlate(o?: { radius?: number }): { object: THREE.Group; setPressed(v: number): void; box: ColliderBox };
  /** 元素晶石（悬浮旋转由调用方驱动）。 */
  crystal(kind: CrystalId): { object: THREE.Group; setGlow(v: number): void; setVisible(v: boolean): void };
  /** 荆棘丛；setBurnt(0..1) 逐渐烧成灰。 */
  bramble(o: { radius: number; seed?: number }): { object: THREE.Group; setBurnt(v: number): void; box: ColliderBox };
  /** 可推动的岩石（碰撞体是同半径的球）。 */
  boulder(radius: number, seed: number): THREE.Object3D;
  /** 倒下的树干：沿本地 y 轴，半长 halfLength。 */
  trunk(halfLength: number, radius: number, seed: number): THREE.Object3D;
  /** 树桩。 */
  stump(radius: number, height: number, seed: number): THREE.Object3D;
  /** 可砍伐的树；canopy 单独返回，砍倒时调用方把它移除或淡出。 */
  tree(o: { kind: 'giant' | 'oak' | 'pine'; height: number; seed: number }): { object: THREE.Group; trunkRadius: number; canopy: THREE.Object3D };
  /** 最终神庙（局部坐标，原点在入口前广场中心的地面）。 */
  temple(): RuinPiece & {
    /** 三个晶石插槽（局部坐标，顺序 wind / earth / water）。 */
    sockets: THREE.Vector3[];
    /** 神庙大门中心（地面）。 */
    door: THREE.Vector3;
    /** 中央祭坛顶部。 */
    altar: THREE.Vector3;
    /** 门扇控制。 */
    setDoorOpen(v: number): void;
    /** 0..1：符文与光柱的激活程度。 */
    setAwake(v: number): void;
  };
  dispose(): void;
}
