import { createGame } from './game/game';
import type { QualityLevel, WeatherKind } from './types';

/**
 * Wildlands: Echoes of the Wind — 入口。
 *
 * 可选的 URL 参数（调试与自动化验收用，正常游玩不需要）：
 *   ?autostart        跳过标题界面直接开始
 *   ?nointro          跳过开场镜头
 *   ?quality=low|medium|high
 *   ?hour=0..24       设定时间
 *   ?weather=clear|cloudy|rain
 *   ?nosave           忽略本地存档
 *   ?noatmo           关闭内置材质上的接触遮蔽、云影与高度雾（着色器水面、粒子与调色通道不受影响），
 *                     调试时做性能对比用
 */

const canvas = document.querySelector<HTMLCanvasElement>('#wildlands-canvas');
const uiRoot = document.querySelector<HTMLElement>('#wildlands-ui');

if (!canvas || !uiRoot) {
  throw new Error('Wildlands: 页面缺少 #wildlands-canvas 或 #wildlands-ui');
}

const params = new URLSearchParams(location.search);
if (params.has('nosave')) {
  try {
    localStorage.removeItem('wildlands.save.v1');
  } catch {
    /* 忽略 */
  }
}

createGame(canvas, uiRoot)
  .then((game) => {
    const q = params.get('quality');
    if ((q === 'low' || q === 'medium' || q === 'high') && q !== game.settings.quality) game.setQuality(q as QualityLevel);
    if (params.has('hour')) game.setHour(Number(params.get('hour')));
    const w = params.get('weather');
    if (w === 'clear' || w === 'cloudy' || w === 'rain') game.setWeather(w as WeatherKind, 600);
    if (params.has('autostart')) {
      game.start();
      if (params.has('nointro')) window.setTimeout(() => game.skipIntro(), 50);
    }
  })
  .catch((err: unknown) => {
    const message = err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : String(err);
    console.error(err);
    const box = document.createElement('pre');
    box.style.cssText =
      'position:fixed;inset:0;margin:0;padding:32px;background:#05060a;color:#f2c46d;font:14px/1.6 ui-monospace,Menlo,monospace;white-space:pre-wrap;z-index:99';
    box.textContent = `Wildlands 启动失败：\n${message}`;
    document.body.appendChild(box);
  });
