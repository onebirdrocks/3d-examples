import { LANDMARK, RIVER_PATH, WATER_LEVEL } from '../config';

/**
 * 水文几何：只描述「哪里可能有水、水面多高」，不依赖地形高度。
 * 某点是否真的有水，由地形模块用 heightAt() 与水面高度比较后决定。
 */

export interface RiverHit {
  /** 沿河道的归一化进度 0..1 */
  s: number;
  /** 到河道中心线的距离 */
  d: number;
  /** 河面半宽 */
  half: number;
  /** 水面高度 */
  surfY: number;
  /** 水流方向（单位向量） */
  tx: number;
  tz: number;
}

interface Seg {
  ax: number;
  az: number;
  bx: number;
  bz: number;
  dx: number;
  dz: number;
  len: number;
  start: number;
  w0: number;
  w1: number;
  y0: number;
  y1: number;
}

const SEGS: Seg[] = [];
let TOTAL = 0;
{
  for (let i = 0; i < RIVER_PATH.length - 1; i++) {
    const a = RIVER_PATH[i];
    const b = RIVER_PATH[i + 1];
    const dx = b.x - a.x;
    const dz = b.z - a.z;
    const len = Math.hypot(dx, dz);
    SEGS.push({ ax: a.x, az: a.z, bx: b.x, bz: b.z, dx, dz, len, start: TOTAL, w0: a.w, w1: b.w, y0: a.y, y1: b.y });
    TOTAL += len;
  }
}

export const RIVER_LENGTH = TOTAL;

/** 查询离 (x,z) 最近的河道位置；range 为影响范围（以河面半宽为单位的倍数）。 */
export function riverAt(x: number, z: number, out?: RiverHit, range = 3.2): RiverHit | null {
  let bestD = Infinity;
  let best: Seg | null = null;
  let bestT = 0;
  for (let i = 0; i < SEGS.length; i++) {
    const s = SEGS[i];
    const t = Math.max(0, Math.min(1, ((x - s.ax) * s.dx + (z - s.az) * s.dz) / (s.len * s.len)));
    const px = s.ax + s.dx * t;
    const pz = s.az + s.dz * t;
    const d = Math.hypot(x - px, z - pz);
    if (d < bestD) {
      bestD = d;
      best = s;
      bestT = t;
    }
  }
  if (!best) return null;
  const half = (best.w0 + (best.w1 - best.w0) * bestT) * 0.5;
  if (bestD > half * range) return null;
  const target = out ?? { s: 0, d: 0, half: 0, surfY: 0, tx: 0, tz: 0 };
  target.s = (best.start + best.len * bestT) / TOTAL;
  target.d = bestD;
  target.half = half;
  target.surfY = best.y0 + (best.y1 - best.y0) * bestT;
  target.tx = best.dx / best.len;
  target.tz = best.dz / best.len;
  return target;
}

const hit: RiverHit = { s: 0, d: 0, half: 0, surfY: 0, tx: 0, tz: 0 };

/**
 * 该处的水面高度；没有水体返回 -Infinity。
 * 只判断几何范围，是否有水由调用方结合地形高度决定。
 */
export function waterSurfaceAt(x: number, z: number): number {
  const lake = LANDMARK.lake;
  const dl = Math.hypot(x - lake.x, z - lake.z);
  if (dl < lake.radius * 1.06) return WATER_LEVEL;
  const pool = LANDMARK.plunge;
  if (Math.hypot(x - pool.x, z - pool.z) < pool.radius * 1.04) return pool.level;
  const tarn = LANDMARK.tarn;
  if (Math.hypot(x - tarn.x, z - tarn.z) < tarn.radius * 1.04) return tarn.level;
  const r = riverAt(x, z, hit);
  if (r && r.d < r.half * 1.02) return r.surfY;
  return -Infinity;
}

/** 水流方向与强度（m/s）。静水返回 null。 */
export function currentAt(x: number, z: number): { x: number; z: number; speed: number } | null {
  const lake = LANDMARK.lake;
  if (Math.hypot(x - lake.x, z - lake.z) < lake.radius * 1.06) return null;
  const r = riverAt(x, z, hit);
  if (!r || r.d > r.half) return null;
  // 河道中心流速最快
  const k = 1 - (r.d / r.half) * (r.d / r.half);
  const speed = 1.2 + 2.6 * k;
  return { x: r.tx * speed, z: r.tz * speed, speed };
}
