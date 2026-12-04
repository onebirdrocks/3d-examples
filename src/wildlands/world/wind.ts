import { WIND_TRIAL } from '../config';
import { Noise2D } from '../core/noise';
import type { WindSample } from '../types';
import { U } from './shared';

/**
 * 统一风场：一个缓慢转向、带阵风的基础风，加上若干上升气流柱。
 * 草、树、粒子、烟、火焰传播和玩家滑翔都从这里取风，所以玩家能「看出」风向。
 */

export interface HeatColumn {
  x: number;
  z: number;
  radius: number;
  top: number;
  strength: number;
}

export interface WindHandle {
  /** 基础风方向（单位向量）与强度 m/s。 */
  readonly x: number;
  readonly z: number;
  readonly strength: number;
  /** 风向角（弧度），0 = 吹向 +x。 */
  readonly angle: number;
  update(dt: number, time: number): void;
  /** 某点的风（含阵风）。 */
  sample(x: number, z: number, out: WindSample): WindSample;
  /** 某点的上升气流速度 m/s（没有则 0）。 */
  updraftAt(x: number, y: number, z: number): number;
  /** 由火焰系统每帧提供当前的热气流柱。 */
  setHeat(columns: readonly HeatColumn[]): void;
  /** 固定气流柱（风之试炼）。 */
  readonly vents: readonly HeatColumn[];
}

const noise = new Noise2D(77);

export function createWind(): WindHandle {
  const vents: HeatColumn[] = [
    { x: WIND_TRIAL.lowVent.x, z: WIND_TRIAL.lowVent.z, radius: WIND_TRIAL.lowVent.radius, top: WIND_TRIAL.lowVent.top, strength: WIND_TRIAL.lowVent.strength },
    { x: WIND_TRIAL.highVent.x, z: WIND_TRIAL.highVent.z, radius: WIND_TRIAL.highVent.radius, top: WIND_TRIAL.highVent.top, strength: WIND_TRIAL.highVent.strength },
  ];
  let heat: readonly HeatColumn[] = [];
  let angle = -Math.PI / 4; // 默认吹向东北
  let strength = 3.2;
  let wx = Math.cos(angle);
  let wz = Math.sin(angle);

  const handle: WindHandle = {
    get x() {
      return wx;
    },
    get z() {
      return wz;
    },
    get strength() {
      return strength;
    },
    get angle() {
      return angle;
    },
    vents,
    update(_dt: number, time: number) {
      // 风向缓慢摆动，强度带阵风
      angle = -Math.PI / 4 + 0.75 * Math.sin(time * 0.019) + 0.35 * Math.sin(time * 0.053 + 1.3);
      wx = Math.cos(angle);
      wz = Math.sin(angle);
      strength = 3.3 + 1.5 * Math.sin(time * 0.11) + 1.1 * noise.noise(time * 0.21, 3.7);
      if (strength < 0.8) strength = 0.8;
      U.wind.value.set(wx, wz, strength);
      U.windStrength.value = strength;
    },
    sample(x: number, z: number, out: WindSample): WindSample {
      const gust = 0.75 + 0.5 * noise.noise(x * 0.018 + U.time.value * 0.35, z * 0.018);
      out.x = wx;
      out.z = wz;
      out.strength = strength * Math.max(0.25, gust);
      return out;
    },
    updraftAt(x: number, y: number, z: number): number {
      let v = 0;
      for (let i = 0; i < vents.length; i++) {
        const c = vents[i];
        const d = Math.hypot(x - c.x, z - c.z);
        if (d < c.radius && y < c.top) {
          const k = 1 - (d / c.radius) * (d / c.radius);
          const fade = Math.min(1, (c.top - y) / 14);
          v += c.strength * k * Math.max(0, fade);
        }
      }
      for (let i = 0; i < heat.length; i++) {
        const c = heat[i];
        const d = Math.hypot(x - c.x, z - c.z);
        if (d < c.radius && y < c.top) {
          const k = 1 - (d / c.radius) * (d / c.radius);
          const fade = Math.min(1, (c.top - y) / 18);
          v += c.strength * k * Math.max(0, fade);
        }
      }
      return v;
    },
    setHeat(columns: readonly HeatColumn[]) {
      heat = columns;
    },
  };
  return handle;
}
