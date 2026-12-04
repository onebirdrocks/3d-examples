import * as THREE from 'three';
import {
  GRID_N,
  GRID_STEP,
  LANDMARK,
  PLAY_RADIUS,
  PRESSURE_PLATES,
  WATER_TRIAL,
  WORLD_HALF,
  WORLD_SIZE,
  type RegionId,
} from '../config';
import { clamp, lerp, smoothstep } from '../core/math';
import { Noise2D } from '../core/noise';
import type { BiomeSample } from '../types';
import { injectAtmo } from './atmosphere';
import { riverAt, type RiverHit } from './hydrology';
import { GRASS_COLORS } from './shared';

/**
 * 地形：一个连续的解析高度函数 → 烘焙成高度场 → 分块网格 + 物理高度场共用同一套采样。
 * 所有玩法系统都通过 heightAt() / biomeAt() 查询，保证「看到的地面」和「踩到的地面」一致。
 */

const N = GRID_N;
const nA = new Noise2D(1337);
const nB = new Noise2D(4242);
const nC = new Noise2D(9001);

/** 高度场，行优先：index = iz * N + ix。 */
export const heights = new Float32Array(N * N);
const normals = new Float32Array(N * N * 3);
/** R=草 G=沙 B=岩 A=森林地表 */
const biomeBytes = new Uint8Array(N * N * 4);
/** R=雪 G=可攀爬 B=峡谷暖色 A=草色变化 */
const auxBytes = new Uint8Array(N * N * 4);

/** 供着色器采样高度场用的浮点贴图（NEAREST，着色器里手动做三角形插值）。 */
export const heightTexture = new THREE.DataTexture(heights, N, N, THREE.RedFormat, THREE.FloatType);
heightTexture.magFilter = THREE.NearestFilter;
heightTexture.minFilter = THREE.NearestFilter;
heightTexture.wrapS = heightTexture.wrapT = THREE.ClampToEdgeWrapping;

/** 着色器里查询地形高度：与 heightAt() 完全一致。 */
export const HEIGHT_GLSL = /* glsl */ `
uniform sampler2D uHeightTex;
uniform float uWorldSize;
uniform float uGridN;
float terrainHeight(vec2 xz) {
  vec2 f = (xz + uWorldSize * 0.5) / uWorldSize * (uGridN - 1.0);
  f = clamp(f, vec2(0.0), vec2(uGridN - 1.001));
  vec2 i = floor(f);
  vec2 t = f - i;
  ivec2 ii = ivec2(i);
  float h00 = texelFetch(uHeightTex, ii, 0).r;
  float h10 = texelFetch(uHeightTex, ii + ivec2(1, 0), 0).r;
  float h01 = texelFetch(uHeightTex, ii + ivec2(0, 1), 0).r;
  float h11 = texelFetch(uHeightTex, ii + ivec2(1, 1), 0).r;
  if (t.x + t.y <= 1.0) return h00 + (h10 - h00) * t.x + (h01 - h00) * t.y;
  return h11 + (h01 - h11) * (1.0 - t.x) + (h10 - h11) * (1.0 - t.y);
}
`;

const hit: RiverHit = { s: 0, d: 0, half: 0, surfY: 0, tx: 0, tz: 0 };
const PLATES = [PRESSURE_PLATES.earthA, PRESSURE_PLATES.earthB, PRESSURE_PLATES.sluice];

/** 起始高地东北面崖带的宽度（米）：三级岩壁 + 两级平台。 */
const CLIFF_BAND = 27;
const CLIFF_STEPS = 3;
/** 每级平台占崖带宽度的比例（7 m）。网格步长是 2 m，平台至少要三个采样宽才踩得稳。 */
const CLIFF_LEDGE = 7 / CLIFF_BAND;

export function mountainMask(x: number, z: number): number {
  const north = smoothstep(-290, -400, z);
  const east = smoothstep(360, 462, x);
  const west = smoothstep(-400, -470, x);
  const south = smoothstep(405, 472, z);
  return Math.max(north, east, west, south);
}

function mound(x: number, z: number, cx: number, cz: number, r: number, h: number): number {
  const d = Math.hypot(x - cx, z - cz);
  if (d >= r) return 0;
  return h * (1 - smoothstep(r * 0.25, r, d));
}

/** 森林地表的强度 0..1。 */
export function forestMask(x: number, z: number): number {
  const F = LANDMARK.forest;
  const d = Math.hypot(x - F.x, z - F.z) + nB.fbm(x * 0.02, z * 0.02, 2) * 18;
  return 1 - smoothstep(F.radius * 0.62, F.radius * 1.05, d);
}

/** 峡谷暖色岩壁的强度 0..1。 */
function canyonMask(x: number, z: number): number {
  const r = riverAt(x, z, hit, 22);
  if (!r) return 0;
  const upstream = 1 - smoothstep(0.34, 0.62, r.s);
  return smoothstep(r.half * 1.4, r.half * 3.6, r.d) * (1 - smoothstep(r.half * 10, r.half * 22, r.d)) * upstream;
}

/** 初始高地脚下的基底地形：基础起伏 + 群山 + 草原丘陵 + 西侧山嘴。 */
function highlandBase(x: number, z: number): number {
  // 1 基础起伏
  let h =
    21 +
    nA.fbm(x * 0.0034, z * 0.0034, 4) * 13 +
    nB.fbm(x * 0.0125, z * 0.0125, 3) * 4.2 +
    nB.fbm(x * 0.047 + 31, z * 0.047 - 17, 2) * 1.0;

  // 2 群山：北、东、西、南四面环山
  const mm = mountainMask(x, z);
  if (mm > 0) {
    const ridge = nC.ridged(x * 0.0042, z * 0.0042, 3, 2.0, 0.45) * 0.55 + (nC.fbm(x * 0.0042, z * 0.0042, 3) * 0.5 + 0.5) * 0.45;
    const big = nA.fbm(x * 0.0021 + 11, z * 0.0021 - 7, 2);
    h += mm * (40 + 96 * ridge + 34 * big + 12 * nA.fbm(x * 0.012 + 7, z * 0.012 - 3, 3));
  }

  // 3 草原丘陵 + 西侧山脉伸出的山嘴
  const S = LANDMARK.start;
  h += mound(x, z, 40, 60, 70, 8) + mound(x, z, -130, 170, 60, 6) + mound(x, z, 60, 190, 55, 5);
  h += mound(x, z, S.x - 52, S.z + 52, 200, 52);
  return h;
}

function computeHeight(x: number, z: number): number {
  const S = LANDMARK.start;
  const W = LANDMARK.windMesa;
  const R = LANDMARK.launchRidge;
  const E = LANDMARK.earth;
  const T = LANDMARK.temple;
  const F = LANDMARK.forest;
  const L = LANDMARK.lake;
  const I = LANDMARK.islet;
  const P = LANDMARK.plunge;
  const A = LANDMARK.tarn;

  let h = highlandBase(x, z);

  // 4 初始高地：面向草原的悬崖平台。东北面的崖壁是三级台阶（每级岩壁约 26 m，
  //   中间两级平台可以歇脚恢复体力），整面崖壁约 80 m 高，一口气爬不完。
  {
    const dx = x - S.x;
    const dz = z - S.z;
    const d0 = Math.hypot(dx, dz);
    const dir = d0 > 1e-3 ? (dx * 0.7071 - dz * 0.7071) / d0 : 0; // 1 = 朝东北，正对草原
    // 崖线沿方位角起伏。只用一维噪声：沿径向是纯平移，台阶宽度处处一致；
    // 若用二维噪声，崖带内的等距线会被噪声梯度挤压，平台忽宽忽窄。
    const theta = Math.atan2(dz, dx);
    const rim = 4.2 * Math.sin(3 * theta + 1.3) + 2.4 * Math.sin(7 * theta + 0.4) + 1.2 * Math.sin(13 * theta + 2.1) + 0.6 * Math.sin(23 * theta + 0.7);
    const d = d0 + rim;
    const facing = smoothstep(-0.35, 0.35, dir);
    const edge = 104 - dir * 26 - lerp(62, 9, facing); // 崖顶线（不受台阶影响）
    const width = lerp(62, CLIFF_BAND, facing); // 崖带宽度：东北面加宽成台阶
    const u = (d - edge) / width; // 0 = 崖顶，1 = 崖脚
    if (u < 1) {
      const top = S.top + nB.fbm(x * 0.05, z * 0.05, 2) * 1.6;
      let m = 1 - smoothstep(0, 1, u);
      if (u > 0 && facing > 0.001) {
        // 崖脚处的基底高度：沿径向推到崖带外缘，用它把落差平均分给各级岩壁
        const k = d0 > 1e-3 ? (edge + width - rim) / d0 : 1;
        const foot = highlandBase(S.x + dx * k, S.z + dz * k);
        const stepH = (top - foot) / CLIFF_STEPS;
        if (stepH > 8 && top - h > 1) {
          const a = (1 - CLIFF_LEDGE * (CLIFF_STEPS - 1)) / CLIFF_STEPS; // 每级岩壁占崖带的比例
          const l1 = a;
          const l2 = l1 + CLIFF_LEDGE;
          const l3 = l2 + a;
          const l4 = l3 + CLIFF_LEDGE;
          let ht: number;
          if (u < l1) ht = top - stepH * smoothstep(0, l1, u);
          else if (u < l2) ht = top - stepH;
          else if (u < l3) ht = top - stepH * (1 + smoothstep(l2, l3, u));
          else if (u < l4) ht = top - 2 * stepH;
          else ht = lerp(top - 2 * stepH, h, smoothstep(l4, 1, u)); // 最后一级落到脚下实际的地面
          m = lerp(m, clamp((ht - h) / (top - h), 0, 1), facing);
        }
      }
      h = lerp(h, top, m);
    }
  }

  // 5 风蚀台：四面陡壁，不可攀爬；崖脚有一圈碎石坡
  {
    const dRaw = Math.hypot(x - W.x, z - W.z);
    if (dRaw < W.radius + 34) {
      h += 26 * (1 - smoothstep(W.radius - 4, W.radius + 32, dRaw));
      const d = dRaw + nB.fbm(x * 0.022, z * 0.022, 3) * 9;
      const m = 1 - smoothstep(W.radius - 8, W.radius, d);
      h = lerp(h, W.top + nB.fbm(x * 0.06, z * 0.06, 2) * 1.2, m);
    }
  }

  // 6 起飞山脊：带台阶的岩壁，方便中途歇脚恢复体力
  {
    const ex = (x - R.x) / 46;
    const ez = (z - R.z) / 84;
    const d = Math.hypot(ex, ez) + nB.fbm(x * 0.03, z * 0.03, 2) * 0.06;
    const t = smoothstep(0.3, 1.0, d);
    if (t < 1) {
      const target = R.top + nB.fbm(x * 0.04, z * 0.04, 2) * 2.5;
      let hh = lerp(target, h, t);
      const step = 32;
      const k = hh / step;
      const f = Math.floor(k);
      const frac = k - f;
      const terraced = (f + smoothstep(0.42, 0.62, frac)) * step;
      const band = smoothstep(0.0, 0.12, t) * (1 - smoothstep(0.82, 1.0, t));
      hh = lerp(hh, terraced, band * 0.92);
      h = hh;
    }
  }

  // 7 神庙山丘
  {
    const d = Math.hypot(x - T.x, z - T.z);
    const m = 1 - smoothstep(T.radius * 0.8, T.radius * 2.2, d);
    h = lerp(h, T.y, m);
  }

  // 8 大地试炼台地、西侧高台与滚石斜槽
  {
    const d = Math.hypot(x - E.x, z - E.z);
    const m = 1 - smoothstep(E.radius, E.radius + 44, d);
    h = lerp(h, E.y, m);
    const ds = Math.hypot(x - (E.x - 46), z - E.z);
    const ms = 1 - smoothstep(12, 30, ds);
    h = lerp(h, E.y + 15, ms);
    const along = E.x - x; // 自台地向西为正
    const off = Math.abs(z - E.z);
    if (along > 8 && along < 42 && off < 12) {
      const k = smoothstep(8, 30, along);
      const side = smoothstep(12, 6, off);
      const chute = lerp(E.y, E.y + 15, k) - 1.2 * (1 - smoothstep(0, 5, off));
      h = lerp(h, chute, side);
    }
  }

  // 9 森林盆地：更平缓、地表起伏更细碎
  {
    const d = Math.hypot(x - F.x, z - F.z);
    const m = (1 - smoothstep(F.radius * 0.55, F.radius * 1.25, d)) * 0.8;
    h = lerp(h, 27 + nB.fbm(x * 0.03, z * 0.03, 3) * 3.5 + nB.fbm(x * 0.09, z * 0.09, 2) * 0.8, m);
  }

  // 10 回响峡谷：沿上游河段两侧抬升岩壁
  {
    const r = riverAt(x, z, hit, 22);
    if (r && r.s < 0.62) {
      const upstream = 1 - smoothstep(0.34, 0.62, r.s);
      const band = smoothstep(r.half * 1.6, r.half * 4.2, r.d) * (1 - smoothstep(r.half * 9, r.half * 20, r.d));
      h += band * upstream * (30 + 16 * nC.ridged(x * 0.02, z * 0.02, 3));
    }
  }

  // 11 镜湖：抛物线湖盆 + 平缓沙滩，湖心岛
  {
    const dl = Math.hypot(x - L.x, z - L.z);
    const u = dl / L.radius;
    if (u < 1.45) {
      const bowl = u < 1 ? -14 * (1 - u * u) : (u - 1) * L.radius * 0.09;
      h = lerp(h, bowl, 1 - smoothstep(1.0, 1.45, u));
    }
    const di = Math.hypot(x - I.x, z - I.z);
    const ui = di / I.radius;
    if (ui < 1.5) {
      const profile = ui < 1 ? lerp(I.top, 0, smoothstep(0.55, 1, ui)) : -(ui - 1) * I.radius * 0.35;
      h = lerp(h, Math.max(h, profile + nB.fbm(x * 0.09, z * 0.09, 2) * 0.35 * (1 - ui)), 1 - smoothstep(1.0, 1.5, ui));
    }
  }

  // 12 瀑布深潭与上潭
  {
    const dp = Math.hypot(x - P.x, z - P.z);
    const up = dp / P.radius;
    if (up < 1.45) {
      const bowl = up < 1 ? P.level - 4.5 * (1 - up * up) : P.level + (up - 1) * P.radius * 0.12;
      h = lerp(h, bowl, 1 - smoothstep(1.0, 1.45, up));
    }
    const da = Math.hypot(x - A.x, z - A.z);
    if (da < 30) {
      const target = da < A.radius ? A.level - 0.6 - 1.4 * (1 - (da / A.radius) ** 2) : A.level + 0.6 + (da - A.radius) * 0.4;
      h = lerp(h, target, 1 - smoothstep(A.radius + 2, 30, da));
    }
  }

  // 13 河道：抛物线河床，两岸不低于水面
  {
    const r = riverAt(x, z, hit, 3.2);
    if (r) {
      const q = r.d / r.half;
      const bed = r.surfY - 1.6 * Math.max(0, 1 - q * q);
      const bank = smoothstep(r.half, r.half * 2.4, r.d);
      h = lerp(bed, Math.max(h, r.surfY + 0.45), bank);
    }
  }

  // 14 世界边界：陡升成不可翻越的山脊
  const e = Math.max(Math.abs(x), Math.abs(z));
  if (e > PLAY_RADIUS) h += smoothstep(PLAY_RADIUS, WORLD_HALF, e) * 80;

  // 15 水闸石道：把滚石到水闸压力板之间的地面整平成一条等高的小路（两侧缓坡过渡）。
  //    岛顶有噪声起伏、东缘又紧挨着压力板，角色力气小推不动 280 kg 的石头爬坡，
  //    不整平的话石头会被横坡带偏、滚进湖里。
  {
    const a = WATER_TRIAL.boulder;
    const b = PRESSURE_PLATES.sluice;
    const abx = b.x - a.x;
    const abz = b.z - a.z;
    const t = clamp(((x - a.x) * abx + (z - a.z) * abz) / (abx * abx + abz * abz), 0, 1);
    const d = Math.hypot(x - (a.x + abx * t), z - (a.z + abz * t));
    if (d < 11) h = lerp(h, I.top, 1 - smoothstep(6, 11, d));
  }

  // 16 压力板浅坑
  for (let i = 0; i < PLATES.length; i++) {
    const d = Math.hypot(x - PLATES[i].x, z - PLATES[i].z);
    if (d < 4.2) h -= 0.42 * (1 - smoothstep(1.4, 4.2, d));
  }
  return h;
}

let built = false;

/** 烘焙高度场、法线与地表类型。必须在任何查询之前调用一次。 */
export function buildTerrainData(): void {
  if (built) return;
  built = true;
  heightTexture.needsUpdate = true;
  for (let iz = 0; iz < N; iz++) {
    const z = -WORLD_HALF + iz * GRID_STEP;
    for (let ix = 0; ix < N; ix++) {
      const x = -WORLD_HALF + ix * GRID_STEP;
      heights[iz * N + ix] = computeHeight(x, z);
    }
  }
  // 法线：中心差分
  for (let iz = 0; iz < N; iz++) {
    for (let ix = 0; ix < N; ix++) {
      const i = iz * N + ix;
      const hx = heights[iz * N + Math.min(N - 1, ix + 1)] - heights[iz * N + Math.max(0, ix - 1)];
      const hz = heights[Math.min(N - 1, iz + 1) * N + ix] - heights[Math.max(0, iz - 1) * N + ix];
      const nx = -hx;
      const ny = 2 * GRID_STEP;
      const nz = -hz;
      const inv = 1 / Math.hypot(nx, ny, nz);
      normals[i * 3] = nx * inv;
      normals[i * 3 + 1] = ny * inv;
      normals[i * 3 + 2] = nz * inv;
    }
  }
  // 地表类型
  const W = LANDMARK.windMesa;
  for (let iz = 0; iz < N; iz++) {
    const z = -WORLD_HALF + iz * GRID_STEP;
    for (let ix = 0; ix < N; ix++) {
      const x = -WORLD_HALF + ix * GRID_STEP;
      const i = iz * N + ix;
      const h = heights[i];
      const slope = 1 - normals[i * 3 + 1];
      const rock = smoothstep(0.2, 0.42, slope);
      const snow = smoothstep(172, 198, h + nB.fbm(x * 0.02, z * 0.02, 2) * 10);
      const forest = forestMask(x, z);
      const lush = nB.fbm(x * 0.018 + 3, z * 0.018 - 5, 3) * 0.5 + 0.5;
      // 近水沙地：按最近的水面高度判断
      let shore = 0;
      const lake = LANDMARK.lake;
      const dl = Math.hypot(x - lake.x, z - lake.z);
      if (dl < lake.radius * 1.5) shore = Math.max(shore, smoothstep(2.0, 0.3, h));
      const r = riverAt(x, z, hit, 2.4);
      if (r) shore = Math.max(shore, smoothstep(r.surfY + 1.3, r.surfY + 0.2, h) * (1 - smoothstep(r.half, r.half * 2, r.d)));
      const pool = LANDMARK.plunge;
      if (Math.hypot(x - pool.x, z - pool.z) < pool.radius * 1.5) shore = Math.max(shore, smoothstep(pool.level + 1.6, pool.level + 0.3, h));
      shore *= 1 - rock * 0.6;
      const grass = (1 - rock) * (1 - snow) * (1 - shore) * (1 - forest * 0.72) * (0.5 + 0.5 * lush);
      // 风蚀台岩壁不可攀爬；世界边界也不可攀爬
      const dMesa = Math.hypot(x - W.x, z - W.z);
      const noClimb = (dMesa > W.radius - 22 && dMesa < W.radius + 14) || Math.max(Math.abs(x), Math.abs(z)) > PLAY_RADIUS - 4;
      const o = i * 4;
      biomeBytes[o] = Math.round(clamp(grass, 0, 1) * 255);
      biomeBytes[o + 1] = Math.round(clamp(shore, 0, 1) * 255);
      biomeBytes[o + 2] = Math.round(clamp(rock, 0, 1) * 255);
      biomeBytes[o + 3] = Math.round(clamp(forest, 0, 1) * 255);
      auxBytes[o] = Math.round(clamp(snow, 0, 1) * 255);
      auxBytes[o + 1] = noClimb ? 0 : 255;
      auxBytes[o + 2] = Math.round(clamp(canyonMask(x, z), 0, 1) * 255);
      auxBytes[o + 3] = Math.round(clamp(lush, 0, 1) * 255);
    }
  }
}

/** 地面高度。三角形插值与渲染网格的剖分一致，所以角色正好踩在看得见的地面上。 */
export function heightAt(x: number, z: number): number {
  const fx = clamp((x + WORLD_HALF) / GRID_STEP, 0, N - 1.0001);
  const fz = clamp((z + WORLD_HALF) / GRID_STEP, 0, N - 1.0001);
  const ix = Math.floor(fx);
  const iz = Math.floor(fz);
  const tx = fx - ix;
  const tz = fz - iz;
  const i = iz * N + ix;
  const h00 = heights[i];
  const h10 = heights[i + 1];
  const h01 = heights[i + N];
  const h11 = heights[i + N + 1];
  if (tx + tz <= 1) return h00 + (h10 - h00) * tx + (h01 - h00) * tz;
  return h11 + (h01 - h11) * (1 - tx) + (h10 - h11) * (1 - tz);
}

/** 地面法线。 */
export function normalAt(x: number, z: number, out: THREE.Vector3): THREE.Vector3 {
  const e = 1.0;
  const hx = heightAt(x + e, z) - heightAt(x - e, z);
  const hz = heightAt(x, z + e) - heightAt(x, z - e);
  return out.set(-hx, 2 * e, -hz).normalize();
}

/** 所在三角面的精确法线（与 heightAt 的剖分、物理高度场、渲染网格完全一致）。 */
export function faceNormalAt(x: number, z: number, out: THREE.Vector3): THREE.Vector3 {
  const fx = clamp((x + WORLD_HALF) / GRID_STEP, 0, N - 1.0001);
  const fz = clamp((z + WORLD_HALF) / GRID_STEP, 0, N - 1.0001);
  const ix = Math.floor(fx);
  const iz = Math.floor(fz);
  const i = iz * N + ix;
  const h00 = heights[i];
  const h10 = heights[i + 1];
  const h01 = heights[i + N];
  const h11 = heights[i + N + 1];
  // 两种剖分：上三角 (00,10,01) 与下三角 (10,11,01)，对角线都是 10–01
  const upper = fx - ix + (fz - iz) <= 1;
  const dhx = (upper ? h10 - h00 : h11 - h01) / GRID_STEP;
  const dhz = (upper ? h01 - h00 : h11 - h10) / GRID_STEP;
  return out.set(-dhx, 1, -dhz).normalize();
}

/** 坡度（0 平地，1 垂直）。 */
export function slopeAt(x: number, z: number): number {
  const e = 1.0;
  const hx = heightAt(x + e, z) - heightAt(x - e, z);
  const hz = heightAt(x, z + e) - heightAt(x, z - e);
  return 1 - (2 * e) / Math.hypot(hx, 2 * e, hz);
}

function sampleBytes(bytes: Uint8Array, x: number, z: number, channel: number): number {
  const fx = clamp((x + WORLD_HALF) / GRID_STEP, 0, N - 1.0001);
  const fz = clamp((z + WORLD_HALF) / GRID_STEP, 0, N - 1.0001);
  const ix = Math.floor(fx);
  const iz = Math.floor(fz);
  const tx = fx - ix;
  const tz = fz - iz;
  const o = (iz * N + ix) * 4 + channel;
  const a = bytes[o] + (bytes[o + 4] - bytes[o]) * tx;
  const b = bytes[o + N * 4] + (bytes[o + N * 4 + 4] - bytes[o + N * 4]) * tx;
  return (a + (b - a) * tz) / 255;
}

export function biomeAt(x: number, z: number): BiomeSample {
  return {
    grass: sampleBytes(biomeBytes, x, z, 0),
    sand: sampleBytes(biomeBytes, x, z, 1),
    rock: sampleBytes(biomeBytes, x, z, 2),
    forest: sampleBytes(biomeBytes, x, z, 3),
    snow: sampleBytes(auxBytes, x, z, 0),
    climbable: sampleBytes(auxBytes, x, z, 1),
  };
}

export function regionAt(x: number, z: number): RegionId {
  const S = LANDMARK.start;
  const T = LANDMARK.temple;
  const E = LANDMARK.earth;
  const F = LANDMARK.forest;
  const L = LANDMARK.lake;
  const W = LANDMARK.windMesa;
  if (Math.hypot(x - T.x, z - T.z) < 54) return 'temple';
  if (Math.hypot(x - E.x, z - E.z) < 64) return 'ruins';
  if (Math.hypot(x - W.x, z - W.z) < 58) return 'ruins';
  if (Math.hypot(x - S.x, z - S.z) < 98) return 'highland';
  if (Math.hypot(x - F.x, z - F.z) < F.radius * 0.9) return 'forest';
  if (Math.hypot(x - L.x, z - L.z) < L.radius + 26) return 'lake';
  const r = riverAt(x, z, hit, 8);
  if (r && r.s < 0.6) return 'canyon';
  if (mountainMask(x, z) > 0.3 || heightAt(x, z) > 66) return 'mountain';
  return 'meadow';
}

/* ------------------------------------------------------------------ */
/* 渲染                                                                */
/* ------------------------------------------------------------------ */

export const BURN_SIZE = 512;

export interface TerrainHandle {
  group: THREE.Group;
  material: THREE.MeshStandardMaterial;
  biomeTexture: THREE.DataTexture;
  auxTexture: THREE.DataTexture;
  /** 燃烧痕迹贴图（R8，512×512，覆盖整个世界）。 */
  burnTexture: THREE.DataTexture;
  burnData: Uint8Array;
  /** 0..1，地面湿润程度（下雨时升高）。 */
  setWetness(v: number): void;
  setTime(t: number): void;
  /** 在世界坐标处写入燃烧痕迹；radius 是笔刷半径（米），带柔和衰减。 */
  burnAt(x: number, z: number, amount: number, radius?: number): void;
  flushBurn(): void;
  dispose(): void;
}

const CHUNK_CELLS = 50;
const CHUNKS = (N - 1) / CHUNK_CELLS;

const VERT_DECL = /* glsl */ `
varying vec3 vWPos;
varying vec3 vWNormal;
`;

const VERT_BODY = /* glsl */ `
vWPos = (modelMatrix * vec4(transformed, 1.0)).xyz;
vWNormal = normalize(mat3(modelMatrix) * objectNormal);
`;

const FRAG_DECL = /* glsl */ `
uniform sampler2D uBiomeTex;
uniform sampler2D uAuxTex;
uniform sampler2D uBurnTex;
uniform vec3 uGrassA;
uniform vec3 uGrassB;
uniform vec3 uGrassDry;
uniform vec3 uForestFloor;
uniform vec3 uLitter;
uniform vec3 uRockA;
uniform vec3 uRockB;
uniform vec3 uRockWarm;
uniform vec3 uSand;
uniform vec3 uSnow;
uniform vec3 uBurn;
uniform float uWet;
uniform float uWorldSize;
varying vec3 vWPos;
varying vec3 vWNormal;

float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
// 值噪声及对两个坐标的解析梯度，共用四个格点。法线不会随相机视角或三角形边界跳变。
vec3 noiseField(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 w = f * f * (3.0 - 2.0 * f);
  vec2 dw = 6.0 * f * (1.0 - f);
  float a = hash12(i), b = hash12(i + vec2(1.0, 0.0));
  float c = hash12(i + vec2(0.0, 1.0)), d = hash12(i + vec2(1.0, 1.0));
  float low = mix(a, b, w.x), high = mix(c, d, w.x);
  return vec3(mix(low, high, w.y), dw.x * mix(b-a, d-c, w.y), dw.y * (high-low));
}
// 三平面投影，返回噪声和世界坐标的 XYZ 斜率。
vec4 rockField(vec3 p, vec3 bw, float s) {
  vec3 x = noiseField(p.zy * s), y = noiseField(p.xz * s), z = noiseField(p.xy * s);
  vec3 slope = vec3(0.0, x.z, x.y) * bw.x + vec3(y.y, 0.0, y.z) * bw.y + vec3(z.y, z.z, 0.0) * bw.z;
  return vec4(dot(vec3(x.x, y.x, z.x), bw), slope * s);
}
`;

const FRAG_ALBEDO = /* glsl */ `
vec2 tuv = (vWPos.xz + uWorldSize * 0.5) / uWorldSize;
vec4 bio = texture2D(uBiomeTex, tuv);
vec4 aux = texture2D(uAuxTex, tuv);
float burn = texture2D(uBurnTex, tuv).r;
float camDist = length(cameraPosition - vWPos);
float detailFade = 1.0 - smoothstep(45.0, 210.0, camDist);
// 像素覆盖的地表长度随掠视角增大，近处斜坡也可能已经看不清最小的砂粒。
float footprint = max(length(dFdx(vWPos)), length(dFdy(vWPos)));
float soilFilter = detailFade * (1.0 - smoothstep(0.22, 0.68, footprint * 4.7));
float chipFilter = detailFade * (1.0 - smoothstep(0.22, 0.68, footprint * 3.4));
float grainFilter = detailFade * (1.0 - smoothstep(0.22, 0.68, footprint * 9.0));
vec3 bw = abs(normalize(vWNormal));
bw = bw * bw * bw * bw;
bw /= (bw.x + bw.y + bw.z);
vec4 land = rockField(vWPos, bw, 0.11);
vec4 outcrop = rockField(vWPos + 13.0, bw, 0.9);
float d1 = land.x;
float d2 = mix(0.5, outcrop.x, 0.35 + 0.65 * detailFade);
vec3 soil = noiseField(vWPos.xz * 4.7);
float d3 = mix(0.5, soil.x, soilFilter);

vec3 grassCol = mix(uGrassB, uGrassA, aux.a);
grassCol = mix(grassCol, uGrassDry, smoothstep(0.55, 0.9, d1) * 0.45);
grassCol *= 0.84 + 0.3 * d2;
vec3 forestCol = mix(uForestFloor, uLitter, smoothstep(0.35, 0.8, d2));
vec3 rockCol = mix(uRockB, uRockA, d2);
rockCol = mix(rockCol, uRockWarm, aux.b * 0.7);
rockCol *= mix(vec3(0.82, 0.9, 0.72), vec3(1.0), smoothstep(26.0, 120.0, vWPos.y));
float strata = sin(vWPos.y * 0.85 + d1 * 5.0) * 0.5 + 0.5;
rockCol *= 0.86 + 0.22 * strata;
// 同一组岩片、细粒和节理也用来决定光照法线。
vec4 chip = rockField(vWPos + 31.0, bw, 3.4);
vec4 grain = rockField(vWPos + 57.0, bw, 9.0);
float d4 = chip.x, d5 = grain.x;
rockCol *= 1.0 + 0.24 * (d4 - 0.5) * chipFilter;
rockCol *= 1.0 + 0.16 * (d5 - 0.5) * grainFilter;
// 裂隙沿略有倾角的沉积层断续出现。先对连续层位求像素宽度，跨过相邻岩层时也能稳定滤波。
float bedPhase = dot(vWPos, vec3(0.12, 0.97, -0.08)) + 0.91 * d1 + 0.24 * d2 + 0.035 * d4;
float seamOffset = fract(bedPhase + 0.5) - 0.5;
float seamDistance = abs(seamOffset);
float seamExposure = smoothstep(0.36, 0.64, 0.72 * d2 + 0.28 * d4);
float crackWidth = max(0.032, fwidth(bedPhase));
float crack = (1.0 - smoothstep(0.0, crackWidth, seamDistance)) * (0.032 / crackWidth) * seamExposure;
rockCol *= 1.0 - 0.28 * crack * chipFilter;
float bedding = cos(6.2831853 * bedPhase) * 0.5 + 0.5;
rockCol *= 1.0 - 0.16 * bedding * chipFilter;
vec3 sandCol = uSand * (0.9 + 0.16 * d3);
vec3 snowCol = uSnow * (0.93 + 0.09 * d2);

vec3 albedo = grassCol;
albedo = mix(albedo, forestCol, bio.a * 0.88);
albedo = mix(albedo, sandCol, bio.g);
// 在已烘焙的草岩交界处露出零散的土与碎石。纯草地、整面岩壁及远景仍跟随原生态区权重。
float contact = 4.0 * bio.b * (1.0 - bio.b);
float rockWeight = saturate(bio.b + contact * (d4 - 0.5) * 1.25 * chipFilter);
vec3 looseSoil = mix(uLitter, uRockB, 0.37) * (0.78 + 0.44 * d3);
albedo = mix(albedo, looseSoil, contact * 0.56 * (1.0 - bio.g) * chipFilter);
albedo = mix(albedo, rockCol, rockWeight);
albedo = mix(albedo, snowCol, aux.r);
albedo = mix(albedo, uBurn * (0.7 + 0.6 * d3), smoothstep(0.12, 0.7, burn));
albedo *= mix(1.0, 0.7, uWet * (1.0 - aux.r));
diffuseColor.rgb = albedo;
`;

const FRAG_ROUGH = /* glsl */ `
roughnessFactor = mix(0.96, 0.42, uWet * (1.0 - aux.r));
`;

const FRAG_NORMAL = /* glsl */ `
{
  // 一道张开的节理约 7 毫米深，凹槽向两侧圆滑过渡。这里只取已解析的世界空间斜率。
  float across = saturate(seamDistance / 0.07);
  float jointSlope = 0.6 * across * (1.0 - across) * sign(seamOffset) * seamExposure;
  float bedSlope = 0.024 * 3.14159 * sin(6.2831853 * bedPhase);
  vec3 bedDirection = vec3(0.12, 0.97, -0.08) + 0.91 * land.yzw
    + 0.24 * (0.35 + 0.65 * detailFade) * outcrop.yzw + 0.035 * chip.yzw;
  vec3 rockGradient = ((bedSlope + jointSlope) * bedDirection + 0.074 * chip.yzw) * chipFilter
    + 0.015 * grain.yzw * grainFilter;
  vec3 soilGradient = 0.021 * 4.7 * vec3(soil.y, 0.0, soil.z) * soilFilter;
  vec3 gradient = mix(soilGradient, rockGradient, rockWeight) * (1.0 - aux.r);
  vec3 worldNormal = normalize(vWNormal);
  vec3 tangentSlope = gradient - worldNormal * dot(worldNormal, gradient);
  normal = normalize(normal - mat3(viewMatrix) * tangentSlope);
}
`;

/** 生成地形网格与材质。 */
export function createTerrain(): TerrainHandle {
  buildTerrainData();

  const biomeTex = new THREE.DataTexture(biomeBytes, N, N, THREE.RGBAFormat, THREE.UnsignedByteType);
  biomeTex.magFilter = THREE.LinearFilter;
  biomeTex.minFilter = THREE.LinearMipmapLinearFilter;
  biomeTex.generateMipmaps = true;
  biomeTex.wrapS = biomeTex.wrapT = THREE.ClampToEdgeWrapping;
  biomeTex.needsUpdate = true;
  const auxTex = new THREE.DataTexture(auxBytes, N, N, THREE.RGBAFormat, THREE.UnsignedByteType);
  auxTex.magFilter = THREE.LinearFilter;
  auxTex.minFilter = THREE.LinearMipmapLinearFilter;
  auxTex.generateMipmaps = true;
  auxTex.wrapS = auxTex.wrapT = THREE.ClampToEdgeWrapping;
  auxTex.needsUpdate = true;

  const burnData = new Uint8Array(BURN_SIZE * BURN_SIZE);
  const burnTexture = new THREE.DataTexture(burnData, BURN_SIZE, BURN_SIZE, THREE.RedFormat, THREE.UnsignedByteType);
  burnTexture.magFilter = THREE.LinearFilter;
  burnTexture.minFilter = THREE.LinearFilter;
  burnTexture.wrapS = burnTexture.wrapT = THREE.ClampToEdgeWrapping;
  burnTexture.needsUpdate = true;

  const uniforms = {
    uBiomeTex: { value: biomeTex },
    uAuxTex: { value: auxTex },
    uBurnTex: { value: burnTexture },
    uGrassA: { value: GRASS_COLORS.a },
    uGrassB: { value: GRASS_COLORS.b },
    uGrassDry: { value: GRASS_COLORS.dry },
    uForestFloor: { value: new THREE.Color('#46592f') },
    uLitter: { value: new THREE.Color('#6d5636') },
    uRockA: { value: new THREE.Color('#979080') },
    uRockB: { value: new THREE.Color('#6b645a') },
    uRockWarm: { value: new THREE.Color('#a8825f') },
    uSand: { value: new THREE.Color('#dfcf9f') },
    uSnow: { value: new THREE.Color('#f1f5fa') },
    uBurn: { value: new THREE.Color('#1b1816') },
    uWet: { value: 0 },
    uWorldSize: { value: WORLD_SIZE },
  };

  const material = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.95, metalness: 0 });
  material.customProgramCacheKey = () => 'wildlands-terrain';
  material.onBeforeCompile = (shader) => {
    injectAtmo(shader);
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\n${VERT_DECL}`)
      .replace('#include <begin_vertex>', `#include <begin_vertex>\n${VERT_BODY}`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\n${FRAG_DECL}`)
      .replace('#include <map_fragment>', FRAG_ALBEDO)
      .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>\n${FRAG_ROUGH}`)
      .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>\n${FRAG_NORMAL}`);
  };

  const group = new THREE.Group();
  group.name = 'terrain';
  const verts = (CHUNK_CELLS + 1) * (CHUNK_CELLS + 1);
  for (let cz = 0; cz < CHUNKS; cz++) {
    for (let cx = 0; cx < CHUNKS; cx++) {
      const pos = new Float32Array(verts * 3);
      const nor = new Float32Array(verts * 3);
      let p = 0;
      for (let j = 0; j <= CHUNK_CELLS; j++) {
        const iz = cz * CHUNK_CELLS + j;
        for (let i = 0; i <= CHUNK_CELLS; i++) {
          const ix = cx * CHUNK_CELLS + i;
          const src = iz * N + ix;
          pos[p] = -WORLD_HALF + ix * GRID_STEP;
          pos[p + 1] = heights[src];
          pos[p + 2] = -WORLD_HALF + iz * GRID_STEP;
          nor[p] = normals[src * 3];
          nor[p + 1] = normals[src * 3 + 1];
          nor[p + 2] = normals[src * 3 + 2];
          p += 3;
        }
      }
      const idx = new Uint16Array(CHUNK_CELLS * CHUNK_CELLS * 6);
      let q = 0;
      const row = CHUNK_CELLS + 1;
      for (let j = 0; j < CHUNK_CELLS; j++) {
        for (let i = 0; i < CHUNK_CELLS; i++) {
          const a = j * row + i;
          const b = a + 1;
          const c = a + row;
          const d = c + 1;
          // 对角线与 heightAt() 的三角形剖分保持一致
          idx[q++] = a;
          idx[q++] = c;
          idx[q++] = b;
          idx[q++] = b;
          idx[q++] = c;
          idx[q++] = d;
        }
      }
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      geo.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
      geo.setIndex(new THREE.BufferAttribute(idx, 1));
      geo.computeBoundingSphere();
      geo.computeBoundingBox();
      const mesh = new THREE.Mesh(geo, material);
      mesh.receiveShadow = true;
      mesh.castShadow = true;
      mesh.matrixAutoUpdate = false;
      group.add(mesh);
    }
  }

  let burnDirty = false;
  return {
    group,
    material,
    biomeTexture: biomeTex,
    auxTexture: auxTex,
    burnTexture,
    burnData,
    setWetness(v: number) {
      uniforms.uWet.value = v;
    },
    setTime(_t: number) {
      /* 地形着色器暂不随时间变化 */
    },
    burnAt(x: number, z: number, amount: number, radius = 2.2) {
      const s = BURN_SIZE / WORLD_SIZE;
      const cx = (x + WORLD_HALF) * s;
      const cz = (z + WORLD_HALF) * s;
      const r = Math.max(0.6, radius * s);
      const x0 = Math.max(0, Math.floor(cx - r));
      const x1 = Math.min(BURN_SIZE - 1, Math.ceil(cx + r));
      const z0 = Math.max(0, Math.floor(cz - r));
      const z1 = Math.min(BURN_SIZE - 1, Math.ceil(cz + r));
      for (let iz = z0; iz <= z1; iz++) {
        for (let ix = x0; ix <= x1; ix++) {
          const d = Math.hypot(ix + 0.5 - cx, iz + 0.5 - cz) / r;
          if (d >= 1) continue;
          const fall = 1 - d * d;
          const o = iz * BURN_SIZE + ix;
          const next = Math.min(255, burnData[o] + Math.round(amount * 255 * fall));
          if (next !== burnData[o]) {
            burnData[o] = next;
            burnDirty = true;
          }
        }
      }
    },
    flushBurn() {
      if (!burnDirty) return;
      burnDirty = false;
      burnTexture.needsUpdate = true;
    },
    dispose() {
      for (const child of group.children) {
        if (child instanceof THREE.Mesh) child.geometry.dispose();
      }
      material.dispose();
      biomeTex.dispose();
      auxTex.dispose();
      burnTexture.dispose();
    },
  };
}
