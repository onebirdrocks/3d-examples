import * as THREE from 'three';
import { GRID_N, WORLD_HALF, WORLD_SIZE } from '../config';
import { clamp, makeRng } from '../core/math';
import { Noise2D } from '../core/noise';
import type { ParticlesApi } from '../types';
import type { FloraHandle } from '../world/flora';
import type { TerrainHandle } from '../world/terrain';
import { heightAt } from '../world/terrain';
import type { HeatColumn, WindHandle } from '../world/wind';

/**
 * 火焰系统：一张覆盖整个世界的 2 米网格。
 *
 * - 燃料来自地表类型（干燥的草地才烧得起来，茂密森林与水边不着火），也可以由关卡显式添加（干草丛、荆棘）。
 * - 燃烧的格子按风向与坡度向邻格蔓延：顺风快、逆风慢、上坡快；下雨时蔓延变慢并且很快熄灭。
 * - 烧过的地方会写入地形的燃烧贴图（草被烧掉、地面焦黑），附近的树被烧焦。
 * - 燃烧的格子聚成热气流柱交给风场，滑翔伞可以乘着它上升。
 * - 火焰会伤害站在里面的角色与敌人（由调用方读取 intensityAt）。
 *
 * 火焰不是粒子特效：它改变燃料、植被、地表与气流的状态。
 */

export interface FireHandle {
  /** 尝试点燃某处；返回是否点着了东西。force 忽略潮湿度（剧情需要）。 */
  ignite(x: number, z: number, radius: number, force?: boolean): boolean;
  /** 熄灭某处的火（浇水、水闸泄洪）；返回熄灭的格子数。 */
  extinguish(x: number, z: number, radius: number): number;
  /** 某处的剩余燃料 0..1（自动化测试与调试用）。 */
  fuelAt(x: number, z: number): number;
  /** 某处的火势 0..1（站在里面会受伤）。 */
  intensityAt(x: number, z: number): number;
  /** 离最近火焰的接近程度 0..1（音频用）；range 之外为 0。 */
  proximity(x: number, y: number, z: number, range: number): number;
  /** 当前火场的大致位置（10 米桶的质心）与半径：用于对敌人造成环境伤害。 */
  hotSpots(): ReadonlyArray<{ x: number; y: number; z: number; radius: number }>;
  /** 添加一块高燃料区域（干草丛、荆棘）。seconds 是每个格子的燃烧时长。 */
  addFuel(x: number, z: number, radius: number, amount: number, seconds: number): void;
  /** 注册一处「烧起来就形成强热气流」的区域（风之试炼的干草丛）：半径内至少 5 个格子在燃烧时生效。 */
  addThermal(x: number, z: number, radius: number, height: number, strength: number): void;
  /** 移除燃料（荆棘烧光后）。 */
  removeFuel(x: number, z: number, radius: number): void;
  /** 立刻把地面烘干（自动化验收用：跳过雨后 70 秒的晾干时间）。 */
  dry(): void;
  /** 常驻火源（火盆、火把）：返回 id。 */
  addEmitter(x: number, y: number, z: number, scale?: number): number;
  setEmitterLit(id: number, lit: boolean): void;
  isEmitterLit(id: number): boolean;
  emitterPosition(id: number, out: THREE.Vector3): THREE.Vector3;
  /** 每帧推进：雨量、相机位置（用于粒子分级）。 */
  update(dt: number, time: number, rain: number, cam: THREE.Vector3): void;
  readonly burningCells: number;
  /** 累计成功点燃的次数（结局统计）。 */
  readonly firesLit: number;
  /** 还原到初始状态（重新开始）。 */
  reset(): void;
  dispose(): void;
}

const CELL = 2;
const N = WORLD_SIZE / CELL; // 500
const MAX_ACTIVE = 900;
const BUCKET = 10;
const BN = WORLD_SIZE / BUCKET;
/** 基础蔓延概率：每个燃烧格每 0.3 秒向每个邻格尝试一次。 */
const SPREAD = 0.12;
/** 一场火从起火点算起能烧多远（米）：火势不会吞没整片草原。 */
const REACH = 46;
const REACH_FORCED = 72;
/** 热气流柱在火势减弱后还能维持多久（秒）。 */
const COLUMN_FADE = 8;

interface Emitter {
  x: number;
  y: number;
  z: number;
  scale: number;
  lit: boolean;
  wet: number;
  alive: boolean;
}

interface Bucket {
  sumX: number;
  sumZ: number;
  count: number;
  maxY: number;
  /** 0..1：气流柱的热度，火灭后缓慢衰减，滑翔时不会突然失去升力。 */
  heat: number;
  cx: number;
  cz: number;
  ground: number;
  radius: number;
  top: number;
  strength: number;
}

interface Thermal {
  x: number;
  z: number;
  radius: number;
  height: number;
  strength: number;
  ground: number;
  count: number;
  heat: number;
}

export interface FireDeps {
  terrain: TerrainHandle;
  flora: FloraHandle;
  wind: WindHandle;
  particles: ParticlesApi;
  waterHeightAt(x: number, z: number): number;
}

export function createFire(deps: FireDeps): FireHandle {
  const { terrain, flora, wind, particles } = deps;
  const rng = makeRng(424242);
  const noise = new Noise2D(9001);

  const fuel = new Uint8Array(N * N);
  const state = new Uint8Array(N * N); // 0 未燃 1 燃烧 2 烧尽
  const life = new Float32Array(N * N);
  const total = new Float32Array(N * N);
  const spreadT = new Float32Array(N * N);
  const burnSec = new Float32Array(N * N);
  const cellY = new Float32Array(N * N);
  /** 每格所属火场的起火点与允许的最大蔓延距离。 */
  const originX = new Float32Array(N * N);
  const originZ = new Float32Array(N * N);
  const reachOf = new Float32Array(N * N);
  const wet = new Uint8Array(N * N); // 0 未知 1 水 2 陆地
  const charDone = new Uint8Array(N * N);
  const active = new Int32Array(MAX_ACTIVE);
  let activeCount = 0;
  let firesLit = 0;
  let dampness = 0;
  let flushT = 0;
  let columnT = 0;

  const emitters: Emitter[] = [];
  const thermals: Thermal[] = [];
  const buckets = new Map<number, Bucket>();
  const bucketList: Bucket[] = [];
  const columns: HeatColumn[] = [];
  const columnPool: HeatColumn[] = [];
  const spots: Array<{ x: number; y: number; z: number; radius: number }> = [];

  const biome = terrain.biomeTexture.image.data as Uint8Array;
  const aux = terrain.auxTexture.image.data as Uint8Array;

  function cellX(ix: number): number {
    return -WORLD_HALF + (ix + 0.5) * CELL;
  }

  function baseFuel(ix: number, iz: number): number {
    const o = (iz * GRID_N + ix) * 4;
    const grass = biome[o] / 255;
    const forest = biome[o + 3] / 255;
    const rock = biome[o + 2] / 255;
    const snow = aux[o] / 255;
    const lush = aux[o + 3] / 255;
    const x = cellX(ix);
    const z = cellX(iz);
    // 干燥度：与地表着色使用同一个「茂盛度」（越枯黄越干），再叠一层低频噪声让边界不规则
    const dry = 1 - lush + noise.fbm(x * 0.032, z * 0.032, 2) * 0.22;
    // 草地覆盖度：0.42 以上视为成片草场
    const cover = clamp(grass * 2.4, 0, 1);
    let f = clamp((dry - 0.4) * 2.4, 0, 1) * cover * (1 - rock) * (1 - snow);
    if (forest > 0.5) f = 0;
    return f < 0.12 ? 0 : f;
  }

  function initFuel(): void {
    state.fill(0);
    charDone.fill(0);
    wet.fill(0);
    activeCount = 0;
    for (let iz = 0; iz < N; iz++) {
      for (let ix = 0; ix < N; ix++) {
        const i = iz * N + ix;
        const f = baseFuel(ix, iz);
        fuel[i] = Math.round(f * 200);
        burnSec[i] = 3 + f * 4.6;
        cellY[i] = heightAt(cellX(ix), cellX(iz));
      }
    }
  }
  initFuel();

  function isWater(i: number): boolean {
    const w = wet[i];
    if (w !== 0) return w === 1;
    const ix = i % N;
    const iz = (i / N) | 0;
    const x = cellX(ix);
    const z = cellX(iz);
    const water = deps.waterHeightAt(x, z) > cellY[i] + 0.03;
    wet[i] = water ? 1 : 2;
    return water;
  }

  function light(i: number, forced: boolean, ox: number, oz: number, reach: number): boolean {
    if (state[i] !== 0 || fuel[i] === 0) return false;
    if (isWater(i)) return false;
    if (!forced && rng() > (0.45 + 0.55 * (fuel[i] / 255)) * (1 - dampness * 0.9)) return false;
    if (activeCount >= MAX_ACTIVE) return false;
    state[i] = 1;
    originX[i] = ox;
    originZ[i] = oz;
    reachOf[i] = reach;
    total[i] = burnSec[i];
    life[i] = burnSec[i];
    spreadT[i] = 0.25 + rng() * 0.3;
    active[activeCount++] = i;
    if (!charDone[i]) {
      charDone[i] = 1;
      flora.charAt(cellX(i % N), cellX((i / N) | 0), 2.8);
    }
    return true;
  }

  const NB: ReadonlyArray<readonly [number, number]> = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
    [1, 1],
    [1, -1],
    [-1, 1],
    [-1, -1],
  ];

  function spreadFrom(i: number, rain: number): void {
    const ix = i % N;
    const iz = (i / N) | 0;
    const wx = wind.x;
    const wz = wind.z;
    const windK = clamp(wind.strength / 5, 0.3, 1.6);
    const rainK = 1 - rain * 0.88;
    const h0 = cellY[i];
    const ox = originX[i];
    const oz = originZ[i];
    const reach = reachOf[i];
    const soft = reach * 0.5;
    for (let k = 0; k < 8; k++) {
      const nx = ix + NB[k][0];
      const nz = iz + NB[k][1];
      if (nx < 0 || nz < 0 || nx >= N || nz >= N) continue;
      const j = nz * N + nx;
      if (state[j] !== 0 || fuel[j] === 0) continue;
      if (wet[j] === 1) continue;
      // 离起火点越远越难继续蔓延，到达上限后火势自行熄灭
      const d = Math.hypot(cellX(nx) - ox, cellX(nz) - oz);
      if (d >= reach) continue;
      const fade = d < soft ? 1 : 1 - ((d - soft) / (reach - soft)) ** 2;
      const len = k < 4 ? 1 : Math.SQRT2;
      const align = (NB[k][0] * wx + NB[k][1] * wz) / len;
      // 顺风最多约 4.8 倍，逆风降到 0.45 倍
      const wf = align > 0 ? 1 + align * 2.4 * windK : 1 + align * 0.55;
      // 上坡更快
      const slope = clamp((cellY[j] - h0) * 0.3, -0.55, 1.3);
      const p = SPREAD * (0.5 + 0.5 * (fuel[j] / 255)) * wf * rainK * (1 + slope) * (1 - dampness * 0.6) * fade;
      if (rng() < p) light(j, false, ox, oz, reach);
    }
  }

  function burnOut(i: number): void {
    state[i] = 2;
    fuel[i] = 0;
    const ix = i % N;
    const iz = (i / N) | 0;
    terrain.burnAt(cellX(ix), cellX(iz), 0.5, 2.6);
  }

  function removeActive(k: number): void {
    activeCount--;
    active[k] = active[activeCount];
  }

  const handle: FireHandle = {
    get burningCells() {
      return activeCount;
    },
    get firesLit() {
      return firesLit;
    },

    ignite(x: number, z: number, radius: number, force = false): boolean {
      const r = Math.max(CELL * 0.75, radius);
      const x0 = Math.max(0, Math.floor((x - r + WORLD_HALF) / CELL));
      const x1 = Math.min(N - 1, Math.floor((x + r + WORLD_HALF) / CELL));
      const z0 = Math.max(0, Math.floor((z - r + WORLD_HALF) / CELL));
      const z1 = Math.min(N - 1, Math.floor((z + r + WORLD_HALF) / CELL));
      let lit = false;
      const reach = force ? REACH_FORCED : REACH;
      for (let iz = z0; iz <= z1; iz++) {
        for (let ix = x0; ix <= x1; ix++) {
          const cx = cellX(ix);
          const cz = cellX(iz);
          const d = Math.hypot(cx - x, cz - z);
          if (d > r) continue;
          if (d > CELL * 0.75 && !force && rng() > 0.6) continue;
          if (light(iz * N + ix, force, x, z, reach)) lit = true;
        }
      }
      if (lit) firesLit++;
      return lit;
    },

    dry() {
      dampness = 0;
    },

    extinguish(x: number, z: number, radius: number): number {
      let n = 0;
      for (let k = activeCount - 1; k >= 0; k--) {
        const i = active[k];
        const cx = cellX(i % N);
        const cz = cellX((i / N) | 0);
        if (Math.hypot(cx - x, cz - z) > radius) continue;
        state[i] = 2;
        fuel[i] = 0;
        particles.emit('mist', cx, cellY[i] + 0.4, cz, 2, { spread: 0.8, scale: 1.2 });
        removeActive(k);
        n++;
      }
      for (let e = 0; e < emitters.length; e++) {
        const em = emitters[e];
        if (em.alive && em.lit && Math.hypot(em.x - x, em.z - z) <= radius) {
          em.lit = false;
          em.wet = 0;
          particles.emit('mist', em.x, em.y + 0.3, em.z, 6, { spread: 0.6, scale: 1.4 });
        }
      }
      return n;
    },

    fuelAt(x: number, z: number) {
      const ix = clamp(Math.floor((x + WORLD_HALF) / CELL), 0, N - 1);
      const iz = clamp(Math.floor((z + WORLD_HALF) / CELL), 0, N - 1);
      return fuel[iz * N + ix] / 255;
    },

    intensityAt(x: number, z: number): number {
      const ix = clamp(Math.floor((x + WORLD_HALF) / CELL), 0, N - 1);
      const iz = clamp(Math.floor((z + WORLD_HALF) / CELL), 0, N - 1);
      let best = 0;
      for (let dz = -1; dz <= 1; dz++) {
        for (let dx = -1; dx <= 1; dx++) {
          const nx = ix + dx;
          const nz = iz + dz;
          if (nx < 0 || nz < 0 || nx >= N || nz >= N) continue;
          const i = nz * N + nx;
          if (state[i] !== 1) continue;
          const d = Math.hypot(cellX(nx) - x, cellX(nz) - z);
          const k = clamp(life[i] / Math.max(0.5, total[i] * 0.5), 0, 1) * (1 - d / 3.4);
          if (k > best) best = k;
        }
      }
      for (let e = 0; e < emitters.length; e++) {
        const em = emitters[e];
        if (!em.alive || !em.lit) continue;
        const d = Math.hypot(em.x - x, em.z - z);
        const k = 1 - d / (1.5 * em.scale + 0.6);
        if (k > best) best = k;
      }
      return best;
    },

    proximity(x: number, y: number, z: number, range: number): number {
      let best = 0;
      for (let b = 0; b < bucketList.length; b++) {
        const bk = bucketList[b];
        const d = Math.hypot(bk.sumX / bk.count - x, bk.sumZ / bk.count - z) - Math.sqrt(bk.count) * 0.7;
        if (d > range) continue;
        const dy = Math.max(0, bk.maxY - y);
        const k = 1 - Math.max(0, d + dy * 0.5) / range;
        if (k > best) best = k;
      }
      for (let e = 0; e < emitters.length; e++) {
        const em = emitters[e];
        if (!em.alive || !em.lit) continue;
        const d = Math.hypot(em.x - x, em.y - y, em.z - z);
        if (d > range) continue;
        const k = 1 - d / range;
        if (k > best) best = k;
      }
      return clamp(best, 0, 1);
    },

    hotSpots() {
      spots.length = 0;
      for (let b = 0; b < bucketList.length; b++) {
        const bk = bucketList[b];
        if (bk.count < 1) continue;
        spots.push({ x: bk.sumX / bk.count, y: bk.maxY + 0.8, z: bk.sumZ / bk.count, radius: Math.max(2.5, Math.sqrt(bk.count) * 0.9) });
      }
      for (let e = 0; e < emitters.length; e++) {
        const em = emitters[e];
        if (em.alive && em.lit) spots.push({ x: em.x, y: em.y, z: em.z, radius: 1.4 * em.scale });
      }
      return spots;
    },

    addFuel(x: number, z: number, radius: number, amount: number, seconds: number): void {
      const x0 = Math.max(0, Math.floor((x - radius + WORLD_HALF) / CELL));
      const x1 = Math.min(N - 1, Math.floor((x + radius + WORLD_HALF) / CELL));
      const z0 = Math.max(0, Math.floor((z - radius + WORLD_HALF) / CELL));
      const z1 = Math.min(N - 1, Math.floor((z + radius + WORLD_HALF) / CELL));
      for (let iz = z0; iz <= z1; iz++) {
        for (let ix = x0; ix <= x1; ix++) {
          const d = Math.hypot(cellX(ix) - x, cellX(iz) - z);
          if (d > radius) continue;
          const i = iz * N + ix;
          if (isWater(i)) continue;
          fuel[i] = Math.max(fuel[i], Math.round(amount));
          burnSec[i] = Math.max(burnSec[i], seconds);
          if (state[i] === 2) state[i] = 0;
        }
      }
    },

    removeFuel(x: number, z: number, radius: number): void {
      const x0 = Math.max(0, Math.floor((x - radius + WORLD_HALF) / CELL));
      const x1 = Math.min(N - 1, Math.floor((x + radius + WORLD_HALF) / CELL));
      const z0 = Math.max(0, Math.floor((z - radius + WORLD_HALF) / CELL));
      const z1 = Math.min(N - 1, Math.floor((z + radius + WORLD_HALF) / CELL));
      for (let iz = z0; iz <= z1; iz++) {
        for (let ix = x0; ix <= x1; ix++) {
          if (Math.hypot(cellX(ix) - x, cellX(iz) - z) > radius) continue;
          const i = iz * N + ix;
          if (state[i] === 0) fuel[i] = 0;
        }
      }
    },

    addThermal(x: number, z: number, radius: number, height: number, strength: number): void {
      thermals.push({ x, z, radius, height, strength, ground: heightAt(x, z), count: 0, heat: 0 });
    },

    addEmitter(x: number, y: number, z: number, scale = 1): number {
      emitters.push({ x, y, z, scale, lit: false, wet: 0, alive: true });
      return emitters.length - 1;
    },

    setEmitterLit(id: number, lit: boolean): void {
      const em = emitters[id];
      if (!em || !em.alive) return;
      em.lit = lit;
      em.wet = 0;
    },

    isEmitterLit(id: number): boolean {
      const em = emitters[id];
      return !!em && em.alive && em.lit;
    },

    emitterPosition(id: number, out: THREE.Vector3): THREE.Vector3 {
      const em = emitters[id];
      if (!em) return out.set(0, 0, 0);
      return out.set(em.x, em.y, em.z);
    },

    update(dt: number, time: number, rain: number, cam: THREE.Vector3): void {
      // 潮湿：下雨时升高，雨停后慢慢变干
      if (rain > 0.05) dampness = Math.min(1, dampness + dt * 0.35 * rain);
      else dampness = Math.max(0, dampness - dt / 70);

      const wx = wind.x;
      const wz = wind.z;
      const ws = wind.strength;
      void time;

      for (let k = activeCount - 1; k >= 0; k--) {
        const i = active[k];
        const ix = i % N;
        const iz = (i / N) | 0;
        const cx = cellX(ix);
        const cz = cellX(iz);
        const gy = cellY[i];
        life[i] -= dt * (1 + rain * 2.6);
        // 焦痕随燃烧加深
        terrain.burnAt(cx, cz, dt * 0.42, 2.4);
        if (life[i] <= 0) {
          burnOut(i);
          removeActive(k);
          continue;
        }
        spreadT[i] -= dt;
        if (spreadT[i] <= 0) {
          spreadT[i] = 0.26 + rng() * 0.12;
          spreadFrom(i, rain);
        }

        // 粒子：按离相机的距离分级，近处细致、远处只保留火舌与烟柱
        const dx = cx - cam.x;
        const dz = cz - cam.z;
        const d2 = dx * dx + dz * dz;
        let flameRate: number;
        let smokeRate: number;
        let emberRate: number;
        let scale: number;
        if (d2 < 4900) {
          flameRate = 9;
          smokeRate = 0.7;
          emberRate = 1.1;
          scale = 1;
        } else if (d2 < 28900) {
          flameRate = 2.6;
          smokeRate = 0.34;
          emberRate = 0.3;
          scale = 1.5;
        } else {
          flameRate = 0.55;
          smokeRate = 0.12;
          emberRate = 0;
          scale = 2.3;
        }
        const k2 = clamp(life[i] / Math.max(0.6, total[i] * 0.55), 0.12, 1);
        const size = scale * (0.75 + 0.55 * k2);
        if (rng() < flameRate * dt) {
          particles.emit('flame', cx, gy + 0.2, cz, 1, { spread: 0.75 * scale, scale: size, vy: 1.4 + rng() });
        }
        if (rng() < smokeRate * dt) {
          particles.emit('smoke', cx, gy + 1.1 + rng() * 0.6, cz, 1, { spread: 0.6 * scale, scale: size * 1.1, vx: wx * ws * 0.4, vz: wz * ws * 0.4 });
        }
        if (emberRate > 0 && rng() < emberRate * dt) {
          particles.emit('ember', cx, gy + 0.5, cz, 1, { spread: 0.8 * scale, vx: wx * ws * 0.5, vz: wz * ws * 0.5 });
        }
      }

      // 常驻火源
      for (let e = 0; e < emitters.length; e++) {
        const em = emitters[e];
        if (!em.alive) continue;
        if (em.lit) {
          if (rain > 0.45) {
            em.wet += dt;
            if (em.wet > 2.4) {
              em.lit = false;
              em.wet = 0;
              particles.emit('mist', em.x, em.y + 0.3, em.z, 6, { spread: 0.6, scale: 1.4 * em.scale });
              continue;
            }
          } else if (em.wet > 0) {
            em.wet = Math.max(0, em.wet - dt * 0.5);
          }
          const s = em.scale;
          const n = Math.floor(26 * s * dt + rng());
          if (n > 0) particles.emit('flame', em.x, em.y + 0.05, em.z, n, { spread: 0.28 * s, scale: 0.62 * s, vy: 1.2 });
          if (rng() < 3.2 * dt) particles.emit('smoke', em.x, em.y + 0.8 * s, em.z, 1, { spread: 0.25 * s, scale: 0.7 * s });
          if (rng() < 3 * dt) particles.emit('ember', em.x, em.y + 0.4 * s, em.z, 1, { spread: 0.3 * s });
        }
      }

      flushT += dt;
      if (flushT > 0.12) {
        flushT = 0;
        terrain.flushBurn();
      }

      // 热气流柱：每 0.25 秒把燃烧的格子按 10 米桶聚类
      columnT -= dt;
      if (columnT <= 0) {
        const step = 0.25;
        columnT = step;
        for (let b = 0; b < bucketList.length; b++) {
          const bk = bucketList[b];
          bk.sumX = 0;
          bk.sumZ = 0;
          bk.count = 0;
          bk.maxY = -1e9;
        }
        for (let t = 0; t < thermals.length; t++) thermals[t].count = 0;
        for (let k = 0; k < activeCount; k++) {
          const i = active[k];
          const cx = cellX(i % N);
          const cz = cellX((i / N) | 0);
          for (let t = 0; t < thermals.length; t++) {
            const th = thermals[t];
            if (Math.hypot(cx - th.x, cz - th.z) <= th.radius) th.count++;
          }
          const key = Math.floor((cz + WORLD_HALF) / BUCKET) * BN + Math.floor((cx + WORLD_HALF) / BUCKET);
          let bk = buckets.get(key);
          if (!bk) {
            bk = { sumX: 0, sumZ: 0, count: 0, maxY: -1e9, heat: 0, cx: 0, cz: 0, ground: 0, radius: 0, top: 0, strength: 0 };
            buckets.set(key, bk);
            bucketList.push(bk);
          }
          bk.sumX += cx;
          bk.sumZ += cz;
          bk.count++;
          if (cellY[i] > bk.maxY) bk.maxY = cellY[i];
        }
        let used = 0;
        for (let b = 0; b < bucketList.length; b++) {
          const bk = bucketList[b];
          if (bk.count >= 4) {
            bk.cx = bk.sumX / bk.count;
            bk.cz = bk.sumZ / bk.count;
            bk.ground = bk.maxY;
            bk.radius = clamp(Math.sqrt(bk.count) * 1.7, 4.5, 13);
            bk.top = bk.maxY + 26 + Math.min(78, bk.count * 1.7);
            bk.strength = clamp(3 + bk.count * 0.2, 3, 9.5);
            bk.heat = Math.min(1, bk.heat + step * 0.7);
          } else if (bk.heat > 0) {
            bk.heat = Math.max(0, bk.heat - step / COLUMN_FADE);
          }
          if (bk.heat < 0.04) continue;
          let col = columnPool[used];
          if (!col) {
            col = { x: 0, z: 0, radius: 0, top: 0, strength: 0 };
            columnPool[used] = col;
          }
          used++;
          col.x = bk.cx;
          col.z = bk.cz;
          col.radius = bk.radius * (0.6 + 0.4 * bk.heat);
          col.top = bk.ground + (bk.top - bk.ground) * (0.35 + 0.65 * bk.heat);
          col.strength = bk.strength * bk.heat;
          columns[used - 1] = col;
        }
        columns.length = used;
        for (let e = 0; e < emitters.length; e++) {
          const em = emitters[e];
          if (!em.alive || !em.lit) continue;
          let col = columnPool[used];
          if (!col) {
            col = { x: 0, z: 0, radius: 0, top: 0, strength: 0 };
            columnPool[used] = col;
          }
          used++;
          col.x = em.x;
          col.z = em.z;
          col.radius = 2.6 * em.scale;
          col.top = em.y + 22 * em.scale;
          col.strength = 5.5 * em.scale;
          columns[used - 1] = col;
        }
        columns.length = used;
        for (let t = 0; t < thermals.length; t++) {
          const th = thermals[t];
          if (th.count >= 5) th.heat = Math.min(1, th.heat + step * 0.9);
          else if (th.heat > 0) th.heat = Math.max(0, th.heat - step / COLUMN_FADE);
          if (th.heat < 0.04) continue;
          let col = columnPool[used];
          if (!col) {
            col = { x: 0, z: 0, radius: 0, top: 0, strength: 0 };
            columnPool[used] = col;
          }
          used++;
          col.x = th.x;
          col.z = th.z;
          col.radius = th.radius * (0.6 + 0.4 * th.heat);
          col.top = th.ground + th.height * (0.35 + 0.65 * th.heat);
          col.strength = th.strength * th.heat;
          columns[used - 1] = col;
        }
        columns.length = used;
        wind.setHeat(columns);
      }
    },

    reset(): void {
      initFuel();
      firesLit = 0;
      dampness = 0;
      terrain.burnData.fill(0);
      terrain.burnTexture.needsUpdate = true;
      for (let e = 0; e < emitters.length; e++) {
        emitters[e].lit = false;
        emitters[e].wet = 0;
      }
      columns.length = 0;
      for (let b = 0; b < bucketList.length; b++) bucketList[b].heat = 0;
      for (let t = 0; t < thermals.length; t++) thermals[t].heat = 0;
      wind.setHeat(columns);
    },

    dispose(): void {
      columns.length = 0;
      wind.setHeat(columns);
      activeCount = 0;
      emitters.length = 0;
    },
  };

  return handle;
}
