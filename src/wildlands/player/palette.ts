import type { Shading } from './geom';

/**
 * Aren Vale 的配色（sRGB），取自人物设定图的色板。
 *
 * 注意：游戏里的主光（3.4）加半球环境光（2.5）会把浅色冲得很亮，
 * 所以这里的颜色比设定图上的色块略深、略饱和一点，渲染出来才接近设定图的观感。
 */
export const PAL = {
  // 皮肤
  skin: '#eebf9a',
  skinShade: '#d59a76',
  skinDeep: '#b97a5c',
  blush: '#e59a84',
  lip: '#b8695a',
  lipLine: '#7d4034',

  // 头发：深红棕色
  hair: '#6a3028',
  hairLight: '#93483a',
  hairDark: '#3b1917',
  hairShine: '#b0604a',

  // 眼睛：青绿色
  eyeWhite: '#f6f3ec',
  eyeShade: '#cfd3d6',
  iris: '#2f9a8f',
  irisDark: '#165e5a',
  irisLight: '#7fe3d2',
  pupil: '#10201f',
  lash: '#2a1512',
  brow: '#4a221c',

  // 探险服：沙色
  tunic: '#dcc399',
  tunicLight: '#ead7b2',
  tunicShade: '#b89b70',
  tunicLine: '#8f7450',
  inner: '#c9ae84',

  // 围巾：铁锈橙
  scarf: '#b4532e',
  scarfLight: '#cf6f42',
  scarfDark: '#873a20',

  // 裤子：深棕
  pants: '#4a352b',
  pantsLight: '#5e463a',
  pantsDark: '#33241d',

  // 靴子
  boot: '#6d4a33',
  bootLight: '#86603f',
  bootDark: '#4a3122',
  sole: '#2b201a',

  // 皮革与金属
  leather: '#7a5234',
  leatherLight: '#96693f',
  leatherDark: '#52351f',
  strap: '#5f3f28',
  brass: '#d6a244',
  brassLight: '#f1cf7a',
  brassDark: '#9c6f2a',
  steel: '#c5d0d6',
  steelDark: '#7d8b93',

  // 织风斗篷
  cloak: '#3f5b41',
  cloakLight: '#587a5b',
  cloakDark: '#2a4030',
  lining: '#e9d6a6',
  liningShade: '#c9b17c',
  trim: '#d9aa4a',
  trimLight: '#f3d488',

  // 能量
  energy: '#3fe3cf',
  energyDeep: '#1fa596',
  lantern: '#f0a63a',
  lanternCore: '#fff3c8',

  // 长杖
  staff: '#3a302d',
  staffLight: '#54463f',
  wrap: '#6a4a33',
} as const;

/** 各材质的着色参数（高光、锐度、自发光、描边、织物纹理）。 */
export const SHADE = {
  /** 布料：哑光，几乎没有高光，带细织物纹理。 */
  cloth: { spec: 0.02, gloss: 0.2, fabric: 1 },
  /** 皮肤：很弱的高光，没有织物纹理。 */
  skin: { spec: 0.05, gloss: 0.3 },
  /** 头发：柔和的带状高光。 */
  hair: { spec: 0.3, gloss: 0.65 },
  /** 皮革：适度的高光。 */
  leather: { spec: 0.28, gloss: 0.45 },
  /** 黄铜：明亮的反射。 */
  brass: { spec: 0.9, gloss: 0.8 },
  /** 钢刃。 */
  steel: { spec: 1.0, gloss: 0.9 },
  /** 眼睛、眉毛、嘴线等细节：不描边。 */
  detail: { spec: 0, gloss: 0.3, outline: 0 },
  /** 眼球高光：不受光照的白色小点（自发光取顶点色）。 */
  glint: { spec: 0, gloss: 0.3, outline: 0, emissive: -1 },
  /** 能量纹路与风能核心：自发光，颜色与强度由材质的 uEmissive 决定。 */
  energy: { spec: 0.1, gloss: 0.6, emissive: 1, outline: 0 },
  /** 腰间的灯：暖黄自发光（自发光取顶点色），仍保留一点描边。 */
  lamp: { spec: 0.1, gloss: 0.5, emissive: -0.6, outline: 0.4 },
  /** 灯芯：更亮一档的白热点，不描边。 */
  lampCore: { spec: 0.1, gloss: 0.5, emissive: -1.3, outline: 0 },
} satisfies Record<string, Shading>;
