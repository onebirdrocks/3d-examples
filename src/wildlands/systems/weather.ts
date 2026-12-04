import { clamp, makeRng, moveToward } from '../core/math';
import type { WeatherKind } from '../types';
import { weatherLabel } from '../world/sky';

/**
 * 天气状态机：晴 → 阴 → 雨 → 放晴，循环往复。
 * 云量与雨量是连续量，缓慢逼近目标值；打雷只发生在雨势最大的阶段。
 * 雨量会被火焰（熄灭）、攀爬（打滑、体力消耗）、水面（涟漪）、音频与 HUD 读取，
 * 所以天气是真实的玩法变量，而不是屏幕特效。
 */

export interface WeatherHandle {
  /** 云量 0..1 */
  readonly cloud: number;
  /** 雨量 0..1 */
  readonly rain: number;
  readonly kind: WeatherKind;
  /** 闪电闪光强度 0..1 */
  readonly flash: number;
  /** 地面湿润程度 0..1：下雨时等于雨量，雨停后慢慢变干。 */
  readonly wetness: number;
  /** 距离下一次天气变化的秒数 */
  readonly nextChangeIn: number;
  update(dt: number): void;
  /** 强制切换天气并保持一段时间（测试、剧情用）。 */
  set(kind: WeatherKind, holdSeconds?: number): void;
  /** 读取并清除「该打雷了」的信号。 */
  takeThunder(): boolean;
  reset(): void;
}

type Phase = 'clear' | 'cloudy' | 'rain' | 'clearing';

const TARGET: Record<Phase, { cloud: number; rain: number }> = {
  clear: { cloud: 0.2, rain: 0 },
  cloudy: { cloud: 0.74, rain: 0 },
  rain: { cloud: 0.97, rain: 1 },
  clearing: { cloud: 0.58, rain: 0 },
};

export function createWeather(seed = 20261203): WeatherHandle {
  const rng = makeRng(seed);
  let cloud = 0.2;
  let rain = 0;
  let phase: Phase = 'clear';
  let timer = 72;
  let sinceRain = 999;
  let strikeT = 6;
  let flashT = 99;
  let thunderT = -1;
  let thunder = false;
  let flash = 0;
  let cycles = 0;

  function next(): void {
    cycles++;
    // 第一轮固定：让玩家在开局两分钟左右就见到一场雨；之后随机
    if (cycles === 1) {
      phase = 'cloudy';
      timer = 30;
    } else if (cycles === 2) {
      phase = 'rain';
      timer = 56;
    } else if (cycles === 3) {
      phase = 'clearing';
      timer = 28;
    } else if (phase === 'clear') {
      phase = 'cloudy';
      timer = 35 + rng() * 30;
    } else if (phase === 'cloudy') {
      if (rng() < 0.28) {
        phase = 'clear';
        timer = 60 + rng() * 60;
      } else {
        phase = 'rain';
        timer = 45 + rng() * 32;
      }
    } else if (phase === 'rain') {
      phase = 'clearing';
      timer = 24 + rng() * 16;
    } else {
      phase = 'clear';
      timer = 80 + rng() * 70;
    }
    sinceRain = 0;
  }

  return {
    get cloud() {
      return cloud;
    },
    get rain() {
      return rain;
    },
    get kind() {
      return weatherLabel(cloud, rain);
    },
    get flash() {
      return flash;
    },
    get wetness() {
      return Math.max(rain, clamp(1 - sinceRain / 45, 0, 1));
    },
    get nextChangeIn() {
      return timer;
    },

    update(dt: number) {
      timer -= dt;
      if (timer <= 0) next();
      const target = TARGET[phase];
      cloud = moveToward(cloud, target.cloud, dt * 0.05);
      rain = moveToward(rain, target.rain, dt * (target.rain > rain ? 0.13 : 0.1));
      if (rain > 0.05) sinceRain = 0;
      else sinceRain += dt;

      // 闪电：两次闪烁的衰减包络
      if (rain > 0.75) {
        strikeT -= dt;
        if (strikeT <= 0) {
          strikeT = 9 + rng() * 15;
          flashT = 0;
          thunderT = 0.5 + rng() * 2.2;
        }
      }
      flashT += dt;
      if (flashT < 0.6) {
        const a = Math.exp(-flashT * 14);
        const b = flashT > 0.13 ? 0.75 * Math.exp(-(flashT - 0.13) * 16) : 0;
        flash = clamp(Math.max(a, b), 0, 1);
      } else {
        flash = 0;
      }
      if (thunderT >= 0) {
        thunderT -= dt;
        if (thunderT < 0) {
          thunderT = -1;
          thunder = true;
        }
      }
    },

    set(kind: WeatherKind, holdSeconds = 60) {
      phase = kind === 'rain' ? 'rain' : kind === 'cloudy' ? 'cloudy' : 'clear';
      timer = holdSeconds;
      if (kind === 'rain') strikeT = 4 + rng() * 5;
    },

    takeThunder() {
      const t = thunder;
      thunder = false;
      return t;
    },

    reset() {
      cloud = 0.2;
      rain = 0;
      phase = 'clear';
      timer = 72;
      cycles = 0;
      strikeT = 6;
      flashT = 99;
      thunderT = -1;
      thunder = false;
      flash = 0;
      sinceRain = 999;
    },
  };
}
