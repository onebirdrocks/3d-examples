/**
 * Wildlands: Echoes of the Wind — 世界布局与全局常量。
 *
 * 坐标约定：x 向东为正，z 向南为正，y 向上。世界中心在原点。
 * 所有地标都定义在这一个连续世界里，没有分场景。
 */

export const WORLD_SIZE = 1000;
export const WORLD_HALF = WORLD_SIZE / 2;
/** 地形网格步长（米）。渲染网格、物理高度场、烘焙贴图共用同一套采样。 */
export const GRID_STEP = 2;
export const GRID_N = WORLD_SIZE / GRID_STEP + 1;
/** 湖水水位。河流与瀑布有自己的水面高度，见 water.ts。 */
export const WATER_LEVEL = 0;
/** 玩家可活动的软边界半径，超出后地形会陡升成不可翻越的山脊。 */
export const PLAY_RADIUS = 455;

export interface Vec2 {
  x: number;
  z: number;
}

export const LANDMARK = {
  /** 初始高地：玩家醒来的悬崖。 */
  start: { x: -300, z: 300, top: 108, radius: 74, spawnX: -254, spawnZ: 254 },
  /** 风之草原。 */
  meadow: { x: -30, z: 110, radius: 190 },
  /** 古老森林。 */
  forest: { x: 300, z: 190, radius: 150 },
  /** 镜湖（中心与半径）。 */
  lake: { x: -70, z: -190, radius: 110 },
  /** 湖心岛：第三颗晶石所在的沉眠之匣。 */
  islet: { x: -70, z: -145, radius: 30, top: 5.0 },
  /** 瀑布上方的山间小潭。 */
  tarn: { x: 232, z: -300, radius: 16, level: 58 },
  /** 瀑布落点与深潭。 */
  plunge: { x: 208, z: -272, radius: 17, level: 7.2 },
  /** 瀑布水帘位置（从上潭边缘到深潭）。 */
  waterfall: { topX: 222, topZ: -289, topY: 58, bottomX: 210, bottomZ: -274, bottomY: 7.2 },
  /** 大地试炼遗迹。 */
  earth: { x: -290, z: -60, y: 44, radius: 46 },
  /** 风之试炼的风蚀台（台顶不可攀爬）。 */
  windMesa: { x: 270, z: -110, top: 124, radius: 46 },
  /** 起飞山脊（风蚀台东侧更高处）。 */
  launchRidge: { x: 385, z: -40, top: 168, radius: 44 },
  /** 最终神庙。 */
  temple: { x: 120, z: -40, y: 48, radius: 40 },
} as const;

/** 河流：自瀑布深潭流向镜湖，水面高度沿途下降。 */
export interface RiverNode {
  x: number;
  z: number;
  /** 河面宽度（米）。 */
  w: number;
  /** 该处水面高度。 */
  y: number;
}

export const RIVER_PATH: readonly RiverNode[] = [
  { x: 208, z: -272, w: 18, y: 7.2 },
  { x: 176, z: -256, w: 13, y: 6.2 },
  { x: 140, z: -243, w: 12, y: 5.0 },
  { x: 100, z: -231, w: 12, y: 3.6 },
  { x: 68, z: -222, w: 12, y: 2.0 },
  { x: 43, z: -216, w: 14, y: 0 },
];

/** 区域名称（用于 HUD 与地图）。 */export type RegionId = 'highland' | 'meadow' | 'forest' | 'lake' | 'canyon' | 'mountain' | 'ruins' | 'temple';

export const REGION_NAME: Record<RegionId, string> = {
  highland: '初始高地',
  meadow: '风之草原',
  forest: '古老森林',
  lake: '镜湖',
  canyon: '回响峡谷',
  mountain: '北境群山',
  ruins: '古代遗迹',
  temple: '风之神庙',
};

export const GAME_TITLE = 'Wildlands: Echoes of the Wind';
export const GAME_SUBTITLE = '荒野之境 · 风之回响';

/** 玩家基础数值。 */
export const PLAYER = {
  radius: 0.42,
  height: 1.75,
  walkSpeed: 3.4,
  runSpeed: 6.6,
  swimSpeed: 2.7,
  climbSpeed: 2.3,
  jumpSpeed: 8.6,
  gravity: 24,
  hpMax: 100,
  staminaMax: 100,
  staminaRegen: 24,
  staminaRegenDelay: 0.7,
  sprintDrain: 8,
  climbDrain: 5.2,
  climbWetDrain: 8.6,
  swimDrain: 9,
  glideDrain: 1.3,
  glideSink: 1.55,
  glideSpeed: 9.4,
} as const;

/** 压力板：地形会在这些位置压出浅坑，让滚石停稳。 */
export const PRESSURE_PLATES = {
  /** 大地试炼：滚石斜槽底部的压力板（紧贴挡墙，滚石撞墙后停在坑里）。 */
  earthA: { x: -299, z: -60 },
  /** 大地试炼：庭院内需要推石压住的第二块压力板。 */
  earthB: { x: -266, z: -42 },
  /** 水与火试炼：湖心岛上的水闸压力板。 */
  sluice: { x: -56, z: -152 },
} as const;

/** 大地试炼的机关布局（世界坐标）。 */
export const EARTH_TRIAL = {
  gate: { x: -290, z: -92 },
  altar: { x: -290, z: -103 },
  boulderA: { x: -336, z: -60 },
  boulderB: { x: -259, z: -33 },
} as const;

/** 水与火试炼的机关布局（世界坐标）。 */
export const WATER_TRIAL = {
  /** 岸边的巨木，砍倒后横跨湖面成为桥。 */
  bridgeTree: { x: -70, z: -74, height: 44 },
  /** 岛上的沉眠之匣与晶石祭坛。 */
  vault: { x: -70, z: -151 },
  /** 堵住匣门的荆棘。 */
  bramble: { x: -70, z: -144.5 },
  /** 匣内祭坛周围的火环。 */
  fireRing: { x: -70, z: -151, radius: 2.4 },
  /** 岛上的滚石，可推上水闸压力板。 */
  boulder: { x: -58, z: -136 },
} as const;

/** 风之试炼：上升气流位置。 */
export const WIND_TRIAL = {
  /** 山脚的气流柱：只够把人送到半山腰。 */
  lowVent: { x: 342, z: -78, radius: 9, top: 96, strength: 7 },
  /** 山脊台阶上的气流柱：足以飞上风蚀台。 */
  highVent: { x: 360, z: -46, radius: 9, top: 178, strength: 7.5 },
  /** 风蚀台脚下的干草丛：点燃后形成强烈热气流。 */
  thermalBrush: { x: 212, z: -104, radius: 13 },
} as const;
