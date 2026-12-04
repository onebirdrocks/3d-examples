import type { QualityLevel } from './types';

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
const status = document.querySelector<HTMLElement>('#wildlands-status');
const statusText = status?.querySelector('p');
const retryLink = status?.querySelector('a');

if (!canvas || !uiRoot || !status || !statusText || !retryLink) {
  throw new Error('荒野之境的页面不完整。');
}

const showRecovery = (message: string): void => {
  statusText.textContent = message;
  retryLink.hidden = false;
  status.hidden = false;
  if (document.pointerLockElement === canvas) document.exitPointerLock();
};

let contextLost = false;
let startupFailed = false;
canvas.addEventListener('webglcontextlost', event => {
  event.preventDefault();
  contextLost = true;
  showRecovery('图形连接已中断，正在等待浏览器恢复画面…');
});
canvas.addEventListener('webglcontextrestored', () => {
  contextLost = false;
  if (!startupFailed) status.hidden = true;
});

const params = new URLSearchParams(location.search);
if (params.has('nosave')) {
  try {
    localStorage.removeItem('wildlands.save.v1');
  } catch {
    /* 忽略 */
  }
}

void import('./game/game')
  .then(({ createGame }) => {
    const q = params.get('quality');
    const initialQuality: QualityLevel | undefined = q === 'low' || q === 'medium' || q === 'high' ? q : undefined;
    const game = createGame(canvas, uiRoot, initialQuality);
    if (!contextLost) status.hidden = true;
    return game;
  })
  .then((game) => {
    const hour = params.get('hour');
    if (hour?.trim() && Number.isFinite(Number(hour))) game.setHour(Number(hour));
    const w = params.get('weather');
    if (w === 'clear' || w === 'cloudy' || w === 'rain') game.setWeather(w, 600);
    if (params.has('autostart')) {
      game.start();
      if (params.has('nointro')) window.setTimeout(() => game.skipIntro(), 50);
    }
  })
  .catch((err: unknown) => {
    startupFailed = true;
    console.error(err);
    showRecovery(err instanceof Error && /WebGL/i.test(err.message)
      ? '浏览器未能启动 3D 画面。请确认浏览器已启用图形加速。'
      : '荒野之境加载失败，请重新打开。');
  });
