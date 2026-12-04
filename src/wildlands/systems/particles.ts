import * as THREE from 'three';
import { makeRng } from '../core/math';
import { Noise2D } from '../core/noise';
import type { ParticleKind, ParticleOptions, ParticlesApi, QualityLevel } from '../types';
import { ATMO, ATMO_GLSL } from '../world/atmosphere';
import { U } from '../world/shared';

/**
 * 粒子系统：火焰、黑烟、火星、水花、尘土、花瓣、火花、光点、水雾、碎屑。
 *
 * 设计要点：
 * - 全部粒子共用一个定长池（SoA 类型化数组），CPU 模拟，逐帧写进实例属性。
 *   池满时新的 emit 直接丢弃，数组永不增长，热路径零分配。
 * - 只有两个池网格：加色（火焰/火星/火花/光点）与半透明（烟/水花/尘土/花瓣/水雾/碎屑），
 *   加上雨幕一共 3 个 draw call。
 * - 所有形状都是程序化生成的图集贴图（无外部资源），烟用值噪声，火焰是火舌形。
 * - 风与环境光直接读共享 uniform U，因此粒子和草、树、烟、火受同一阵风、同一光线。
 */

/* ---------------- 形状图集 ---------------- */

const ATLAS_COLS = 4;
const ATLAS_ROWS = 2;
const ATLAS_CELL = 128;

const SHAPE_BLOB = 0;
const SHAPE_SMOKE = 1;
const SHAPE_FLAME = 2;
const SHAPE_PETAL = 3;
const SHAPE_STREAK = 4;
const SHAPE_DROP = 5;
const SHAPE_CHIP = 6;
const SHAPE_MIST = 7;

/** SPECS 的下标即粒子种类下标。 */
const KIND_INDEX: Record<ParticleKind, number> = {
  flame: 0,
  smoke: 1,
  ember: 2,
  splash: 3,
  dust: 4,
  petal: 5,
  spark: 6,
  glow: 7,
  mist: 8,
  chip: 9,
};

/* ---------------- 画质预算 ---------------- */

const CAPACITY: Record<QualityLevel, number> = { high: 5000, medium: 3200, low: 1800 };
const RAIN_DROPS: Record<QualityLevel, number> = { high: 5000, medium: 3200, low: 1500 };

/* ---------------- 每种粒子的行为参数 ---------------- */

/** 颜色渐变模式：0 恒定、1 火焰（白黄→橙→暗红）、2 随年龄变亮、3 高亮衰减。 */
type RampMode = 0 | 1 | 2 | 3;

interface KindSpec {
  readonly additive: boolean;
  readonly shape: number;
  readonly emissive: boolean;
  /** 拉伸标记：长轴对齐速度方向（火花、水花）。 */
  readonly streak: boolean;
  readonly ramp: RampMode;
  /** 恒定颜色模式的亮度增益。 */
  readonly gain: number;
  /** 风的系数：稳态水平速度 = 风速 × windF。 */
  readonly windF: number;
  /** 跟随风的速度（1/s）。 */
  readonly windFollow: number;
  readonly grav: number;
  readonly turb: number;
  readonly dragH: number;
  readonly dragV: number;
  readonly riseMin: number;
  readonly riseMax: number;
  readonly hSpeedMin: number;
  readonly hSpeedMax: number;
  readonly lifeMin: number;
  readonly lifeMax: number;
  readonly sizeMin: number;
  readonly sizeMax: number;
  /** 尺寸随寿命的变化（相对初始尺寸）。 */
  readonly grow: number;
  /** 宽度 / 长度比。 */
  readonly aspect: number;
  readonly alpha: number;
  readonly fadeIn: number;
  readonly fadeOut: number;
  readonly spin: number;
  readonly flicker: number;
  readonly color: number;
}

const SPECS: KindSpec[] = [
  {
    additive: true,
    shape: SHAPE_FLAME,
    emissive: true,
    streak: false,
    ramp: 1,
    gain: 1,
    windF: 0.36,
    windFollow: 2.2,
    grav: 0.8,
    turb: 0.5,
    dragH: 1,
    dragV: 0.2,
    riseMin: 1.5,
    riseMax: 3,
    hSpeedMin: 0.02,
    hSpeedMax: 0.12,
    lifeMin: 0.5,
    lifeMax: 0.9,
    sizeMin: 0.7,
    sizeMax: 1.1,
    grow: -0.62,
    aspect: 1,
    alpha: 0.85,
    fadeIn: 0.18,
    fadeOut: 0.55,
    spin: 0.6,
    flicker: 0.18,
    color: 0xff8c1a,
  },
  {
    additive: false,
    shape: SHAPE_SMOKE,
    emissive: false,
    streak: false,
    ramp: 2,
    gain: 1,
    windF: 0.9,
    windFollow: 1.4,
    grav: 0.25,
    turb: 0.35,
    dragH: 0.5,
    dragV: 0.12,
    riseMin: 1,
    riseMax: 1.6,
    hSpeedMin: 0.05,
    hSpeedMax: 0.3,
    lifeMin: 2.2,
    lifeMax: 3.6,
    sizeMin: 0.5,
    sizeMax: 0.66,
    grow: 3.4,
    aspect: 1,
    alpha: 0.42,
    fadeIn: 0.12,
    fadeOut: 0.6,
    spin: 0.25,
    flicker: 0,
    color: 0x6f6a63,
  },
  {
    additive: true,
    shape: SHAPE_BLOB,
    emissive: true,
    streak: false,
    ramp: 3,
    gain: 1,
    windF: 0.8,
    windFollow: 2,
    grav: 1.2,
    turb: 1.8,
    dragH: 0.9,
    dragV: 0.25,
    riseMin: 3,
    riseMax: 5,
    hSpeedMin: 0.1,
    hSpeedMax: 0.5,
    lifeMin: 0.6,
    lifeMax: 1.4,
    sizeMin: 0.06,
    sizeMax: 0.12,
    grow: -0.3,
    aspect: 1,
    alpha: 1,
    fadeIn: 0.08,
    fadeOut: 0.65,
    spin: 0,
    flicker: 0.3,
    color: 0xffb347,
  },
  {
    additive: false,
    shape: SHAPE_DROP,
    emissive: false,
    streak: true,
    ramp: 0,
    gain: 1,
    windF: 0,
    windFollow: 0.5,
    grav: -18,
    turb: 0,
    dragH: 0.05,
    dragV: 0.02,
    riseMin: 1.5,
    riseMax: 4,
    hSpeedMin: 1,
    hSpeedMax: 3,
    lifeMin: 0.5,
    lifeMax: 0.9,
    sizeMin: 0.07,
    sizeMax: 0.15,
    grow: 0,
    aspect: 0.55,
    alpha: 0.9,
    fadeIn: 0.04,
    fadeOut: 0.6,
    spin: 0,
    flicker: 0,
    color: 0xcfe4f7,
  },
  {
    additive: false,
    shape: SHAPE_SMOKE,
    emissive: false,
    streak: false,
    ramp: 2,
    gain: 1,
    windF: 0.3,
    windFollow: 1,
    grav: -1.2,
    turb: 0.25,
    dragH: 1.6,
    dragV: 1,
    riseMin: 0.3,
    riseMax: 1,
    hSpeedMin: 0.8,
    hSpeedMax: 2.2,
    lifeMin: 0.7,
    lifeMax: 1.1,
    sizeMin: 0.25,
    sizeMax: 0.5,
    grow: 1.6,
    aspect: 1.5,
    alpha: 0.42,
    fadeIn: 0.1,
    fadeOut: 0.65,
    spin: 0.3,
    flicker: 0,
    color: 0xc2ab7d,
  },
  {
    additive: false,
    shape: SHAPE_PETAL,
    emissive: false,
    streak: false,
    ramp: 0,
    gain: 0.85,
    windF: 1,
    windFollow: 1.2,
    grav: -0.55,
    turb: 0.55,
    dragH: 1.2,
    dragV: 0.8,
    riseMin: -0.4,
    riseMax: 0.1,
    hSpeedMin: 0.1,
    hSpeedMax: 0.5,
    lifeMin: 3,
    lifeMax: 6,
    sizeMin: 0.07,
    sizeMax: 0.14,
    grow: 0,
    aspect: 0.7,
    alpha: 0.95,
    fadeIn: 0.06,
    fadeOut: 0.4,
    spin: 3,
    flicker: 0,
    color: 0xffffff,
  },
  {
    additive: true,
    shape: SHAPE_STREAK,
    emissive: true,
    streak: true,
    ramp: 3,
    gain: 1,
    windF: 0,
    windFollow: 0.4,
    grav: -14,
    turb: 0.2,
    dragH: 0.4,
    dragV: 0.1,
    riseMin: 1.5,
    riseMax: 5,
    hSpeedMin: 3,
    hSpeedMax: 7,
    lifeMin: 0.2,
    lifeMax: 0.5,
    sizeMin: 0.18,
    sizeMax: 0.4,
    grow: 0,
    aspect: 0.18,
    alpha: 1,
    fadeIn: 0.02,
    fadeOut: 0.5,
    spin: 0,
    flicker: 0.12,
    color: 0xffe9a0,
  },
  {
    additive: true,
    shape: SHAPE_BLOB,
    emissive: true,
    streak: false,
    ramp: 0,
    gain: 1.3,
    windF: 0.35,
    windFollow: 1,
    grav: 0.15,
    turb: 0.25,
    dragH: 0.6,
    dragV: 0.3,
    riseMin: 0.4,
    riseMax: 0.9,
    hSpeedMin: 0.02,
    hSpeedMax: 0.15,
    lifeMin: 1.5,
    lifeMax: 3,
    sizeMin: 0.25,
    sizeMax: 0.6,
    grow: 0.5,
    aspect: 1,
    alpha: 0.45,
    fadeIn: 0.25,
    fadeOut: 0.5,
    spin: 0,
    flicker: 0.08,
    color: 0x8fd0ff,
  },
  {
    additive: false,
    shape: SHAPE_MIST,
    emissive: false,
    streak: false,
    ramp: 0,
    gain: 1,
    windF: 0.4,
    windFollow: 0.8,
    grav: 0.05,
    turb: 0.2,
    dragH: 0.3,
    dragV: 0.15,
    riseMin: 0.05,
    riseMax: 0.3,
    hSpeedMin: 0.05,
    hSpeedMax: 0.25,
    lifeMin: 2.5,
    lifeMax: 5,
    sizeMin: 2,
    sizeMax: 4,
    grow: 0.25,
    aspect: 1,
    alpha: 0.1,
    fadeIn: 0.25,
    fadeOut: 0.5,
    spin: 0.1,
    flicker: 0,
    color: 0xcfd9e4,
  },
  {
    additive: false,
    shape: SHAPE_CHIP,
    emissive: false,
    streak: false,
    ramp: 0,
    gain: 1,
    windF: 0,
    windFollow: 0.3,
    grav: -16,
    turb: 0.1,
    dragH: 0.2,
    dragV: 0.05,
    riseMin: 1,
    riseMax: 3,
    hSpeedMin: 1,
    hSpeedMax: 3,
    lifeMin: 0.6,
    lifeMax: 1.2,
    sizeMin: 0.06,
    sizeMax: 0.18,
    grow: 0,
    aspect: 0.8,
    alpha: 1,
    fadeIn: 0.02,
    fadeOut: 0.5,
    spin: 4,
    flicker: 0,
    color: 0x9a8b78,
  },
];

/* ---------------- 着色器 ---------------- */

const PARTICLE_VERT = /* glsl */ `
attribute vec3 aPos;
attribute vec3 aVel;
attribute vec3 aSize;
attribute vec3 aColor;
attribute vec4 aParams;
attribute float aAlpha;

varying vec2 vUv;
varying vec3 vColor;
varying float vAlpha;
varying float vShape;
varying float vEmissive;
varying float vFogDepth;
varying vec3 vWPos;

void main() {
  vUv = uv;
  vColor = aColor;
  vAlpha = aAlpha;
  vShape = aParams.z;
  vEmissive = aParams.w;
  vWPos = (modelMatrix * vec4(aPos, 1.0)).xyz;

  vec4 mv = modelViewMatrix * vec4(aPos, 1.0);
  vec2 q = position.xy;
  vec2 off;
  if (aSize.z > 0.5) {
    // 拉伸型：长轴对齐屏幕上的速度方向
    vec3 vd = (modelViewMatrix * vec4(aVel, 0.0)).xyz;
    vec2 d = vd.xy;
    float l = length(d);
    if (l > 1e-4) {
      d = d / l;
      off = d * (q.x * aSize.x) + vec2(-d.y, d.x) * (q.y * aSize.y);
    } else {
      off = q * aSize.xy;
    }
  } else {
    float c = cos(aParams.x);
    float s = sin(aParams.x);
    vec2 r = vec2(q.x * c - q.y * s, q.x * s + q.y * c);
    off = r * aSize.xy;
  }
  mv.xy += off;
  vFogDepth = -mv.z;
  gl_Position = projectionMatrix * mv;
}
`;

const PARTICLE_FRAG = /* glsl */ `
uniform sampler2D uAtlas;
uniform vec2 uAtlasGrid;
uniform vec3 uFogColor;
uniform float uFogDensity;
${ATMO_GLSL}

varying vec2 vUv;
varying vec3 vColor;
varying float vAlpha;
varying float vShape;
varying float vEmissive;
varying float vFogDepth;
varying vec3 vWPos;

void main() {
  float col = mod(vShape, uAtlasGrid.x);
  float row = floor(vShape / uAtlasGrid.x);
  vec2 local = clamp(vUv, vec2(0.004), vec2(0.996));
  vec2 auv = (vec2(col, row) + local) / uAtlasGrid;
  vec4 tex = texture2D(uAtlas, auv);
  float a = tex.a * vAlpha;
  if (a < 0.004) discard;
  vec3 c = vColor * tex.rgb;
  float fogFactor = atmoFogAmount(vWPos, vFogDepth, uFogDensity);
  #ifdef ADDITIVE
    // 加色粒子靠降低透明度融入雾里，避免把雾色也加上去
    a *= 1.0 - fogFactor * (1.0 - 0.3 * vEmissive);
  #else
    c = atmoFog(c, vWPos, cameraPosition, vFogDepth, uFogColor, uFogDensity);
  #endif
  gl_FragColor = vec4(c, a);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

const RAIN_VERT = /* glsl */ `
attribute vec3 aSeed;

uniform vec3 uCamPos;
uniform vec3 uBox;
uniform float uFall;
uniform vec2 uDrift;
uniform vec3 uRainVel;
uniform float uIntensity;

varying vec2 vUv;
varying float vAlpha;
varying float vFogDepth;
varying vec3 vWPos;

void main() {
  vUv = uv;
  float speed = mix(16.0, 20.0, aSeed.z);
  float fall = uFall * (speed / 18.0) + aSeed.y * uBox.y;
  float py = uCamPos.y + uBox.y * 0.5 - mod(fall, uBox.y);

  float px = aSeed.x * uBox.x + uDrift.x;
  float pz = aSeed.z * uBox.z + uDrift.y;
  px = uCamPos.x + mod(px - uCamPos.x + uBox.x * 0.5, uBox.x) - uBox.x * 0.5;
  pz = uCamPos.z + mod(pz - uCamPos.z + uBox.z * 0.5, uBox.z) - uBox.z * 0.5;

  vec4 mv = modelViewMatrix * vec4(vec3(px, py, pz), 1.0);
  vWPos = vec3(px, py, pz);
  vec3 vd = (modelViewMatrix * vec4(uRainVel, 0.0)).xyz;
  vec2 dir = length(vd.xy) > 1e-4 ? normalize(vd.xy) : vec2(0.0, 1.0);
  vec2 perp = vec2(-dir.y, dir.x);
  float len = 0.45 + 0.45 * aSeed.y;
  mv.xy += dir * (position.x * len) + perp * (position.y * 0.022);
  vFogDepth = -mv.z;
  // 太靠近相机的雨丝会占满屏幕，淡出。
  vAlpha = uIntensity * (0.35 + 0.5 * aSeed.x) * smoothstep(0.4, 2.4, vFogDepth);
  gl_Position = projectionMatrix * mv;
}
`;

const RAIN_FRAG = /* glsl */ `
uniform sampler2D uAtlas;
uniform vec3 uColor;
uniform vec3 uFogColor;
uniform float uFogDensity;
${ATMO_GLSL}

varying vec2 vUv;
varying float vAlpha;
varying float vFogDepth;
varying vec3 vWPos;

void main() {
  vec2 local = clamp(vUv, vec2(0.004), vec2(0.996));
  vec2 auv = (vec2(0.0, 1.0) + local) / vec2(4.0, 2.0);
  vec4 tex = texture2D(uAtlas, auv);
  float a = tex.a * vAlpha;
  if (a < 0.004) discard;
  vec3 c = uColor * tex.rgb;
  c = atmoFog(c, vWPos, cameraPosition, vFogDepth, uFogColor, uFogDensity);
  gl_FragColor = vec4(c, a);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

/* ---------------- 小工具 ---------------- */

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function smoothstep(e0: number, e1: number, x: number): number {
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
}

/* ---------------- 程序化形状图集 ---------------- */

/** 不规则碎片的多边形顶点（0xRRGGBB 无关，纯形状）。 */
const CHIP_POLY: number[] = [-0.46, -0.24, -0.1, -0.46, 0.36, -0.28, 0.46, 0.12, 0.1, 0.44, -0.34, 0.34];

function fillShape(shape: number, field: Float32Array, noise: Noise2D): void {
  for (let y = 0; y < ATLAS_CELL; y++) {
    const v = (y + 0.5) / ATLAS_CELL; // 0 = 底
    for (let x = 0; x < ATLAS_CELL; x++) {
      const u = (x + 0.5) / ATLAS_CELL;
      const i = (y * ATLAS_CELL + x) * 2;
      let a = 0;
      let d = 1;
      switch (shape) {
        case SHAPE_BLOB: {
          const r = Math.hypot(u - 0.5, v - 0.5) * 2;
          a = Math.pow(clamp(1 - r, 0, 1), 1.7);
          break;
        }
        case SHAPE_SMOKE: {
          const r = Math.hypot(u - 0.5, v - 0.5) * 2;
          const n = noise.fbm(u * 4.2 + 3.1, v * 4.2, 4) * 0.5 + 0.5;
          const edge = clamp(1 - r, 0, 1);
          a = Math.pow(edge, 1.2) * clamp(0.12 + 1.3 * n, 0, 1);
          d = 0.72 + 0.4 * n;
          break;
        }
        case SHAPE_FLAME: {
          // 下宽上尖的火舌
          const env = Math.pow(1 - v, 0.85) * Math.pow(Math.min(1, v * 6 + 0.12), 0.4);
          const halfW = 0.34 * env;
          const dx = Math.abs(u - 0.5 + 0.045 * Math.sin(v * 5.5));
          const e = clamp(1 - dx / Math.max(0.02, halfW), 0, 1);
          a = Math.pow(e, 1.15) * (0.4 + 0.6 * (1 - v));
          d = 0.45 + 0.5 * (1 - v);
          break;
        }
        case SHAPE_PETAL: {
          const t = (v - 0.5) * 2;
          const w = 0.66 * Math.sqrt(Math.max(0, 1 - t * t)) * (1 - 0.42 * Math.max(0, t));
          const dx = Math.abs((u - 0.5) * 2) / Math.max(0.06, w);
          a = smoothstep(1, 0.72, dx);
          d = 0.78 + 0.32 * (1 - Math.abs(t));
          break;
        }
        case SHAPE_STREAK: {
          const dx = Math.abs(u - 0.5) * 2;
          const dy = Math.abs(v - 0.5) * 2;
          a = Math.pow(clamp(1 - dx, 0, 1), 1.4) * Math.pow(clamp(1 - dy, 0, 1), 2.6);
          break;
        }
        case SHAPE_DROP: {
          const dx = (u - 0.5) * 2;
          const dy = (v - 0.46) * 2.3;
          const r = Math.hypot(dx, dy);
          a = smoothstep(1, 0.45, r);
          const tail = clamp(1 - Math.hypot(dx * 1.5, (v - 0.82) * 2.6), 0, 1);
          a = Math.max(a, tail * 0.45);
          d = 0.85 + 0.25 * (1 - r);
          break;
        }
        case SHAPE_CHIP: {
          const px = (u - 0.5) * 2;
          const py = (v - 0.5) * 2;
          let hit = 0;
          for (let s = 0; s < 3; s++) {
            for (let t = 0; t < 3; t++) {
              if (pointInPoly(px + (s - 1) * 0.012, py + (t - 1) * 0.012)) hit++;
            }
          }
          a = hit / 9;
          const n = noise.fbm(u * 7 + 13, v * 7, 2) * 0.5 + 0.5;
          d = (0.62 + 0.5 * clamp((px + py) * 0.5 + 0.5, 0, 1)) * (0.88 + 0.24 * n);
          break;
        }
        default: {
          // SHAPE_MIST：很软的大团
          const r = Math.hypot(u - 0.5, v - 0.5) * 2;
          const n = noise.fbm(u * 2.6 + 11, v * 2.6, 3) * 0.5 + 0.5;
          a = smoothstep(1, 0.12, r) * (0.4 + 0.8 * n);
          break;
        }
      }
      field[i] = a;
      field[i + 1] = d;
    }
  }
}

function pointInPoly(px: number, py: number): boolean {
  let inside = false;
  const n = CHIP_POLY.length / 2;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = CHIP_POLY[i * 2];
    const yi = CHIP_POLY[i * 2 + 1];
    const xj = CHIP_POLY[j * 2];
    const yj = CHIP_POLY[j * 2 + 1];
    if (yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function buildAtlasTexture(): THREE.DataTexture {
  const width = ATLAS_COLS * ATLAS_CELL;
  const height = ATLAS_ROWS * ATLAS_CELL;
  const data = new Uint8Array(width * height * 4);
  const field = new Float32Array(ATLAS_CELL * ATLAS_CELL * 2);
  const noise = new Noise2D(20240607);
  for (let shape = 0; shape < ATLAS_COLS * ATLAS_ROWS; shape++) {
    fillShape(shape, field, noise);
    const ox = (shape % ATLAS_COLS) * ATLAS_CELL;
    const oy = Math.floor(shape / ATLAS_COLS) * ATLAS_CELL;
    for (let y = 0; y < ATLAS_CELL; y++) {
      for (let x = 0; x < ATLAS_CELL; x++) {
        const i = (y * ATLAS_CELL + x) * 2;
        const p = ((oy + y) * width + (ox + x)) * 4;
        const detail = Math.round(clamp(field[i + 1], 0, 1) * 255);
        data[p] = detail;
        data[p + 1] = detail;
        data[p + 2] = detail;
        data[p + 3] = Math.round(clamp(field[i], 0, 1) * 255);
      }
    }
  }
  const tex = new THREE.DataTexture(data, width, height, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.colorSpace = THREE.NoColorSpace;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = false;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.needsUpdate = true;
  return tex;
}

/* ---------------- 池网格 ---------------- */

interface PoolAttrs {
  aPos: THREE.InstancedBufferAttribute;
  aVel: THREE.InstancedBufferAttribute;
  aSize: THREE.InstancedBufferAttribute;
  aColor: THREE.InstancedBufferAttribute;
  aParams: THREE.InstancedBufferAttribute;
  aAlpha: THREE.InstancedBufferAttribute;
}

interface PoolMesh {
  mesh: THREE.Mesh;
  geo: THREE.InstancedBufferGeometry;
  material: THREE.ShaderMaterial;
  attrs: PoolAttrs;
}

function quadGeometry(): THREE.InstancedBufferGeometry {
  const geo = new THREE.InstancedBufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute([-0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 0], 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 1, 0, 1, 1, 0, 1], 2));
  geo.setIndex([0, 1, 2, 0, 2, 3]);
  return geo;
}

function createPoolMesh(
  scene: THREE.Scene,
  capacity: number,
  uniforms: Record<string, THREE.IUniform>,
  additive: boolean,
): PoolMesh {
  const geo = quadGeometry();
  const attrs: PoolAttrs = {
    aPos: new THREE.InstancedBufferAttribute(new Float32Array(capacity * 3), 3),
    aVel: new THREE.InstancedBufferAttribute(new Float32Array(capacity * 3), 3),
    aSize: new THREE.InstancedBufferAttribute(new Float32Array(capacity * 3), 3),
    aColor: new THREE.InstancedBufferAttribute(new Float32Array(capacity * 3), 3),
    aParams: new THREE.InstancedBufferAttribute(new Float32Array(capacity * 4), 4),
    aAlpha: new THREE.InstancedBufferAttribute(new Float32Array(capacity), 1),
  };
  attrs.aPos.setUsage(THREE.DynamicDrawUsage);
  attrs.aVel.setUsage(THREE.DynamicDrawUsage);
  attrs.aSize.setUsage(THREE.DynamicDrawUsage);
  attrs.aColor.setUsage(THREE.DynamicDrawUsage);
  attrs.aParams.setUsage(THREE.DynamicDrawUsage);
  attrs.aAlpha.setUsage(THREE.DynamicDrawUsage);
  geo.setAttribute('aPos', attrs.aPos);
  geo.setAttribute('aVel', attrs.aVel);
  geo.setAttribute('aSize', attrs.aSize);
  geo.setAttribute('aColor', attrs.aColor);
  geo.setAttribute('aParams', attrs.aParams);
  geo.setAttribute('aAlpha', attrs.aAlpha);
  geo.instanceCount = 0;

  const material = new THREE.ShaderMaterial({
    uniforms,
    vertexShader: PARTICLE_VERT,
    fragmentShader: PARTICLE_FRAG,
    transparent: true,
    depthWrite: false,
    depthTest: true,
    side: THREE.DoubleSide,
    blending: additive ? THREE.AdditiveBlending : THREE.NormalBlending,
    defines: additive ? { ADDITIVE: 1 } : {},
  });
  const mesh = new THREE.Mesh(geo, material);
  mesh.frustumCulled = false;
  mesh.castShadow = false;
  mesh.receiveShadow = false;
  mesh.matrixAutoUpdate = false;
  mesh.renderOrder = additive ? 12 : 10;
  mesh.name = additive ? 'particles-additive' : 'particles-alpha';
  scene.add(mesh);
  return { mesh, geo, material, attrs };
}

/* ---------------- 主入口 ---------------- */

export function createParticles(scene: THREE.Scene, quality: QualityLevel): ParticlesApi {
  const capacity = CAPACITY[quality];
  const rng = makeRng(0x51ed270b ^ capacity);

  /* 粒子池（SoA） */
  const posX = new Float32Array(capacity);
  const posY = new Float32Array(capacity);
  const posZ = new Float32Array(capacity);
  const velX = new Float32Array(capacity);
  const velY = new Float32Array(capacity);
  const velZ = new Float32Array(capacity);
  const life = new Float32Array(capacity);
  const maxLife = new Float32Array(capacity);
  const size0 = new Float32Array(capacity);
  const growRatio = new Float32Array(capacity);
  const rot = new Float32Array(capacity);
  const spin = new Float32Array(capacity);
  const seed = new Float32Array(capacity);
  const baseR = new Float32Array(capacity);
  const baseG = new Float32Array(capacity);
  const baseB = new Float32Array(capacity);
  const kindArr = new Uint8Array(capacity);

  /* 空闲槽位环形缓冲 */
  const freeRing = new Int32Array(capacity);
  for (let i = 0; i < capacity; i++) freeRing[i] = i;
  let freeTop = 0;
  let freeCount = capacity;

  function popFree(): number {
    freeTop = (freeTop - 1 + capacity) % capacity;
    freeCount--;
    return freeRing[freeTop];
  }

  function pushFree(idx: number): void {
    freeRing[freeTop] = idx;
    freeTop = (freeTop + 1) % capacity;
    freeCount++;
  }

  /* 默认颜色（线性工作空间） */
  const specColors: THREE.Color[] = SPECS.map((s) => new THREE.Color(s.color));
  const petalColors: THREE.Color[] = ['#ff9ec4', '#fff6f5', '#ffe9a0', '#ffb3c1', '#ffd6e0'].map((c) => new THREE.Color(c));
  const tmpColor = new THREE.Color();
  const rampOut = new Float32Array(3);
  const tmpVec = new THREE.Vector3();

  /* 贴图与材质 */
  const atlas = buildAtlasTexture();
  const sharedUniforms: Record<string, THREE.IUniform> = {
    uAtlas: { value: atlas },
    uAtlasGrid: { value: new THREE.Vector2(ATLAS_COLS, ATLAS_ROWS) },
    uFogColor: U.fogColor,
    uFogDensity: U.fogDensity,
    uLit: { value: 1 },
    ...ATMO,
  };
  const addPool = createPoolMesh(scene, capacity, sharedUniforms, true);
  const alphaPool = createPoolMesh(scene, capacity, sharedUniforms, false);

  /* 雨幕 */
  const rainMax = RAIN_DROPS[quality];
  const rainGeo = quadGeometry();
  const rainSeeds = new Float32Array(rainMax * 3);
  for (let i = 0; i < rainMax * 3; i++) rainSeeds[i] = rng();
  rainGeo.setAttribute('aSeed', new THREE.InstancedBufferAttribute(rainSeeds, 3));
  rainGeo.instanceCount = 0;
  const rainUniforms: Record<string, THREE.IUniform> = {
    uAtlas: { value: atlas },
    uCamPos: { value: new THREE.Vector3() },
    uBox: { value: new THREE.Vector3(44, 28, 44) },
    uFall: { value: 0 },
    uDrift: { value: new THREE.Vector2() },
    uRainVel: { value: new THREE.Vector3(0, -18, 0) },
    uIntensity: { value: 0 },
    uFogColor: U.fogColor,
    uFogDensity: U.fogDensity,
    uColor: { value: new THREE.Color('#b9cfe6') },
    ...ATMO,
  };
  const rainMaterial = new THREE.ShaderMaterial({
    uniforms: rainUniforms,
    vertexShader: RAIN_VERT,
    fragmentShader: RAIN_FRAG,
    transparent: true,
    depthWrite: false,
    depthTest: true,
    side: THREE.DoubleSide,
    blending: THREE.NormalBlending,
  });
  const rainMesh = new THREE.Mesh(rainGeo, rainMaterial);
  rainMesh.frustumCulled = false;
  rainMesh.castShadow = false;
  rainMesh.receiveShadow = false;
  rainMesh.matrixAutoUpdate = false;
  rainMesh.renderOrder = 11;
  rainMesh.name = 'rain';
  rainMesh.visible = false;
  scene.add(rainMesh);

  const rainDay = new THREE.Color('#b9cfe6');
  const rainNight = new THREE.Color('#2b3a55');

  let rainIntensity = 0;
  let rainFall = 0;
  let rainDriftX = 0;
  let rainDriftZ = 0;
  let liveCount = 0;
  let disposed = false;

  /** 颜色渐变：写入 rampOut。 */
  function rampInto(mode: RampMode, r: number, g: number, b: number, t: number): void {
    switch (mode) {
      case 1: {
        // 白黄核心 → 橙 → 暗红。
        // 加色混合无法「变暗」，所以末端仍然保持足够亮度，靠 alpha 淡出而不是靠压暗颜色。
        const m0 = clamp(t / 0.4, 0, 1);
        const m1 = clamp((t - 0.4) / 0.6, 0, 1);
        const wr = 2.2;
        const wg = 2.0;
        const wb = 1.55;
        const ar = wr + (r * 1.75 - wr) * m0;
        const ag = wg + (g * 1.75 - wg) * m0;
        const ab = wb + (b * 1.75 - wb) * m0;
        rampOut[0] = ar + (r * 0.8 - ar) * m1;
        rampOut[1] = ag + (g * 0.8 - ag) * m1;
        rampOut[2] = ab + (b * 0.8 - ab) * m1;
        break;
      }
      case 2: {
        // 随年龄变亮
        const k = 0.55 + 0.6 * t;
        rampOut[0] = r * k;
        rampOut[1] = g * k;
        rampOut[2] = b * k;
        break;
      }
      case 3: {
        // 高亮 → 中亮 → 熄灭
        const m0 = clamp(t / 0.5, 0, 1);
        const m1 = clamp((t - 0.5) / 0.5, 0, 1);
        const ar = r * 2.6;
        const ag = g * 2.6;
        const ab = b * 2.6;
        const br = r * 1.5;
        const bg = g * 1.5;
        const bb = b * 1.5;
        const cr = ar + (br - ar) * m0;
        const cg = ag + (bg - ag) * m0;
        const cb = ab + (bb - ab) * m0;
        rampOut[0] = cr + (r * 0.4 - cr) * m1;
        rampOut[1] = cg + (g * 0.4 - cg) * m1;
        rampOut[2] = cb + (b * 0.4 - cb) * m1;
        break;
      }
      default: {
        rampOut[0] = r;
        rampOut[1] = g;
        rampOut[2] = b;
        break;
      }
    }
  }

  function emit(kind: ParticleKind, x: number, y: number, z: number, count: number, opts?: ParticleOptions): void {
    if (disposed) return;
    const ki = KIND_INDEX[kind];
    const spec = SPECS[ki];
    const n = Math.floor(count);
    if (!(n > 0)) return;

    const spread = opts?.spread ?? 0;
    const scale = opts?.scale ?? 1;
    const lifeMul = opts?.life ?? 1;
    const hasVel = opts !== undefined && (opts.vx !== undefined || opts.vy !== undefined || opts.vz !== undefined);
    const ovx = opts?.vx ?? 0;
    const ovy = opts?.vy ?? 0;
    const ovz = opts?.vz ?? 0;
    const override = opts?.color;

    for (let i = 0; i < n; i++) {
      if (freeCount === 0) return; // 池满：丢弃剩余发射
      const idx = popFree();

      // 位置：在发射点附近的球内随机
      let ex = x;
      let ey = y;
      let ez = z;
      if (spread > 0) {
        const r = spread * Math.cbrt(rng());
        const th = rng() * Math.PI * 2;
        const ph = Math.acos(2 * rng() - 1);
        ex += Math.sin(ph) * Math.cos(th) * r;
        ey += Math.cos(ph) * r * 0.6;
        ez += Math.sin(ph) * Math.sin(th) * r;
      }
      posX[idx] = ex;
      posY[idx] = ey;
      posZ[idx] = ez;

      // 初速度
      let vx: number;
      let vy: number;
      let vz: number;
      if (hasVel) {
        const j = 0.85 + rng() * 0.3;
        vx = ovx * j;
        vy = ovy * j;
        vz = ovz * j;
      } else {
        const ang = rng() * Math.PI * 2;
        const hs = lerp(spec.hSpeedMin, spec.hSpeedMax, rng());
        vx = Math.cos(ang) * hs;
        vz = Math.sin(ang) * hs;
        vy = lerp(spec.riseMin, spec.riseMax, rng());
      }
      velX[idx] = vx;
      velY[idx] = vy;
      velZ[idx] = vz;

      // 寿命与尺寸
      const lf = lerp(spec.lifeMin, spec.lifeMax, rng()) * lifeMul;
      life[idx] = lf;
      maxLife[idx] = lf;
      size0[idx] = lerp(spec.sizeMin, spec.sizeMax, rng()) * scale;
      growRatio[idx] = spec.grow * (0.8 + rng() * 0.4);

      // 自转（花瓣、碎屑翻转）；火舌是「下宽上尖」的形状，只能小幅倾斜，否则会横着飞
      const s = rng();
      seed[idx] = s;
      if (spec.shape === SHAPE_FLAME) {
        rot[idx] = (rng() - 0.5) * 0.5;
        spin[idx] = 0;
      } else {
        rot[idx] = rng() * Math.PI * 2;
        spin[idx] = spec.spin > 0 ? (rng() < 0.5 ? -1 : 1) * lerp(spec.spin * 0.4, spec.spin, rng()) : 0;
      }

      // 基础颜色
      let cr: number;
      let cg: number;
      let cb: number;
      if (override !== undefined) {
        tmpColor.setHex(override);
        cr = tmpColor.r;
        cg = tmpColor.g;
        cb = tmpColor.b;
      } else if (kind === 'petal') {
        const c = petalColors[(rng() * petalColors.length) | 0];
        cr = c.r;
        cg = c.g;
        cb = c.b;
      } else {
        const c = specColors[ki];
        cr = c.r;
        cg = c.g;
        cb = c.b;
      }
      baseR[idx] = cr;
      baseG[idx] = cg;
      baseB[idx] = cb;
      kindArr[idx] = ki;
    }
  }

  function setRain(intensity: number): void {
    if (disposed) return;
    rainIntensity = clamp(intensity, 0, 1);
    rainUniforms.uIntensity.value = rainIntensity;
    if (rainIntensity <= 0) {
      rainMesh.visible = false;
      rainGeo.instanceCount = 0;
    } else {
      rainMesh.visible = true;
      rainGeo.instanceCount = Math.max(1, Math.round(rainMax * rainIntensity));
    }
  }

  function update(dt: number, time: number, camera: THREE.Camera): void {
    if (disposed) return;
    const step = dt > 0 ? Math.min(dt, 0.1) : 0;

    // 风：U.wind.x / U.wind.y 是单位方向，U.wind.z 与 U.windStrength 是风速（m/s）
    const wind = U.wind.value;
    const windSpeed = U.windStrength.value;
    const windVx = wind.x * windSpeed;
    const windVz = wind.y * windSpeed;

    // 环境亮度：非自发光粒子不能夜里发光
    const amb = U.ambient.value;
    const lum = amb.r * 0.2126 + amb.g * 0.7152 + amb.b * 0.0722;
    const bright = lum * 0.8 + Math.min(1, Math.max(0, U.sunStrength.value)) * 0.2;
    sharedUniforms.uLit.value = clamp(0.18 + bright, 0.18, 1);

    /* ---- 模拟 ---- */
    for (let i = 0; i < capacity; i++) {
      const l = life[i];
      if (l <= 0) continue;
      const spec = SPECS[kindArr[i]];

      // 水平速度趋向风速 × windF
      const k = Math.min(1, spec.windFollow * step);
      let vx = velX[i] + (windVx * spec.windF - velX[i]) * k;
      let vz = velZ[i] + (windVz * spec.windF - velZ[i]) * k;
      let vy = velY[i] + spec.grav * step;

      // 湍流
      if (spec.turb > 0) {
        const s = seed[i];
        vx += Math.sin(s * 41.3 + time * 2.7) * spec.turb * step;
        vz += Math.cos(s * 27.9 + time * 2.3) * spec.turb * step;
        vy += Math.sin(s * 13.7 + time * 3.1) * spec.turb * 0.4 * step;
      }

      // 阻力
      const dh = 1 - spec.dragH * step;
      const dv = 1 - spec.dragV * step;
      vx *= dh > 0 ? dh : 0;
      vy *= dv > 0 ? dv : 0;
      vz *= dh > 0 ? dh : 0;

      velX[i] = vx;
      velY[i] = vy;
      velZ[i] = vz;
      posX[i] += vx * step;
      posY[i] += vy * step;
      posZ[i] += vz * step;
      rot[i] += spin[i] * step;

      const nl = l - step;
      if (nl <= 0) {
        life[i] = 0;
        pushFree(i);
      } else {
        life[i] = nl;
      }
    }

    /* ---- 写入实例属性 ---- */
    const add = addPool.attrs;
    const alp = alphaPool.attrs;
    const addPos = add.aPos.array as Float32Array;
    const addVel = add.aVel.array as Float32Array;
    const addSize = add.aSize.array as Float32Array;
    const addColor = add.aColor.array as Float32Array;
    const addParams = add.aParams.array as Float32Array;
    const addAlpha = add.aAlpha.array as Float32Array;
    const alpPos = alp.aPos.array as Float32Array;
    const alpVel = alp.aVel.array as Float32Array;
    const alpSize = alp.aSize.array as Float32Array;
    const alpColor = alp.aColor.array as Float32Array;
    const alpParams = alp.aParams.array as Float32Array;
    const alpAlpha = alp.aAlpha.array as Float32Array;
    const lit = sharedUniforms.uLit.value as number;

    let ai = 0;
    let xi = 0;
    for (let i = 0; i < capacity; i++) {
      const l = life[i];
      if (l <= 0) continue;
      const spec = SPECS[kindArr[i]];
      const t = 1 - l / maxLife[i];

      let size = size0[i] * (1 + growRatio[i] * t);
      let alpha = spec.alpha * smoothstep(0, spec.fadeIn, t) * (1 - smoothstep(1 - spec.fadeOut, 1, t));
      if (spec.flicker > 0) {
        const f = Math.sin(time * (9 + seed[i] * 12) + seed[i] * 37);
        size *= 1 + spec.flicker * f;
        alpha *= 1 + spec.flicker * 0.45 * f;
      }
      if (alpha < 0) alpha = 0;

      // 颜色
      let cr: number;
      let cg: number;
      let cb: number;
      if (spec.ramp === 0) {
        cr = baseR[i] * spec.gain;
        cg = baseG[i] * spec.gain;
        cb = baseB[i] * spec.gain;
      } else {
        rampInto(spec.ramp, baseR[i], baseG[i], baseB[i], t);
        cr = rampOut[0];
        cg = rampOut[1];
        cb = rampOut[2];
      }
      if (!spec.emissive) {
        cr *= lit;
        cg *= lit;
        cb *= lit;
      }

      // 尺寸：拉伸型长轴沿速度，其余长轴为高度
      let w: number;
      let h: number;
      if (spec.streak) {
        w = size;
        h = size * spec.aspect;
      } else {
        w = size * spec.aspect;
        h = size;
        if (spec.spin > 0) {
          // 翻转的碎屑/花瓣：转到侧面时变窄
          const f = 0.35 + 0.65 * Math.abs(Math.sin(rot[i]));
          w *= f;
        }
      }

      const r3 = spec.streak ? 0 : rot[i];
      const p3 = ai * 3;
      const p4 = ai * 4;
      if (spec.additive) {
        addPos[p3] = posX[i];
        addPos[p3 + 1] = posY[i];
        addPos[p3 + 2] = posZ[i];
        addVel[p3] = velX[i];
        addVel[p3 + 1] = velY[i];
        addVel[p3 + 2] = velZ[i];
        addSize[p3] = w;
        addSize[p3 + 1] = h;
        // 只有拉伸型（火花、水滴）才让长轴对齐速度；火舌、余烬、光点必须按自己的朝向画，
        // 否则竖直上升的火舌会被转成横着飞
        addSize[p3 + 2] = spec.streak ? 1 : 0;
        addColor[p3] = cr;
        addColor[p3 + 1] = cg;
        addColor[p3 + 2] = cb;
        addParams[p4] = r3;
        addParams[p4 + 1] = t;
        addParams[p4 + 2] = spec.shape;
        addParams[p4 + 3] = spec.emissive ? 1 : 0;
        addAlpha[ai] = alpha;
        ai++;
      } else {
        const q3 = xi * 3;
        const q4 = xi * 4;
        alpPos[q3] = posX[i];
        alpPos[q3 + 1] = posY[i];
        alpPos[q3 + 2] = posZ[i];
        alpVel[q3] = velX[i];
        alpVel[q3 + 1] = velY[i];
        alpVel[q3 + 2] = velZ[i];
        alpSize[q3] = w;
        alpSize[q3 + 1] = h;
        alpSize[q3 + 2] = spec.streak ? 1 : 0;
        alpColor[q3] = cr;
        alpColor[q3 + 1] = cg;
        alpColor[q3 + 2] = cb;
        alpParams[q4] = r3;
        alpParams[q4 + 1] = t;
        alpParams[q4 + 2] = spec.shape;
        alpParams[q4 + 3] = spec.emissive ? 1 : 0;
        alpAlpha[xi] = alpha;
        xi++;
      }
    }

    liveCount = ai + xi;
    addPool.geo.instanceCount = ai;
    alphaPool.geo.instanceCount = xi;
    add.aPos.needsUpdate = true;
    add.aVel.needsUpdate = true;
    add.aSize.needsUpdate = true;
    add.aColor.needsUpdate = true;
    add.aParams.needsUpdate = true;
    add.aAlpha.needsUpdate = true;
    alp.aPos.needsUpdate = true;
    alp.aVel.needsUpdate = true;
    alp.aSize.needsUpdate = true;
    alp.aColor.needsUpdate = true;
    alp.aParams.needsUpdate = true;
    alp.aAlpha.needsUpdate = true;

    /* ---- 雨幕 ---- */
    if (rainIntensity > 0) {
      rainFall += 18 * step;
      const slant = windSpeed * 0.4;
      rainDriftX += wind.x * slant * step;
      rainDriftZ += wind.y * slant * step;
      rainUniforms.uFall.value = rainFall;
      (rainUniforms.uDrift.value as THREE.Vector2).set(rainDriftX, rainDriftZ);
      (rainUniforms.uRainVel.value as THREE.Vector3).set(wind.x * slant, -18, wind.y * slant);
      camera.getWorldPosition(tmpVec);
      (rainUniforms.uCamPos.value as THREE.Vector3).copy(tmpVec);
      (rainUniforms.uColor.value as THREE.Color).copy(rainDay).lerp(rainNight, U.night.value);
    }
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    scene.remove(addPool.mesh);
    scene.remove(alphaPool.mesh);
    scene.remove(rainMesh);
    addPool.geo.dispose();
    alphaPool.geo.dispose();
    rainGeo.dispose();
    addPool.material.dispose();
    alphaPool.material.dispose();
    rainMaterial.dispose();
    atlas.dispose();
    liveCount = 0;
    freeCount = capacity;
  }

  return {
    emit,
    setRain,
    update,
    get activeCount(): number {
      return liveCount;
    },
    dispose,
  };
}
