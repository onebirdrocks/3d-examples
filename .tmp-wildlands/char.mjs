// 临时工具：游戏内主角多视角截图（基准 / 复核用）。交付前随 .tmp-wildlands 删除。
// 用法：node .tmp-wildlands/char.mjs [base=http://localhost:5173/wildlands.html] [prefix=base] [views=front,back,...]
import { chromium } from 'playwright-core';
import fs from 'node:fs';

const base = process.argv[2] ?? 'http://localhost:5173/wildlands.html';
const prefix = process.argv[3] ?? 'base';
const only = (process.argv[4] ?? '').split(',').filter(Boolean);
const outDir = '.tmp-wildlands/shots';
fs.mkdirSync(outDir, { recursive: true });

// 相机朝向（相对主角朝向 y）：front 正面、back 背面、left 左侧、right 右侧、q34f 斜前、q34b 斜后
const VIEWS = {
  front: { yaw: (y) => -y, pitch: 0.06, dist: 3.4 },
  back: { yaw: (y) => Math.PI - y, pitch: 0.06, dist: 3.4 },
  left: { yaw: (y) => Math.atan2(-Math.cos(y), -Math.sin(y)), pitch: 0.06, dist: 3.4 },
  right: { yaw: (y) => Math.atan2(Math.cos(y), Math.sin(y)), pitch: 0.06, dist: 3.4 },
  q34f: { yaw: (y) => -y - Math.PI / 4, pitch: 0.08, dist: 3.4 },
  q34b: { yaw: (y) => Math.PI - y + Math.PI / 4, pitch: 0.08, dist: 3.4 },
  face: { yaw: (y) => -y - 0.35, pitch: -0.02, dist: 1.25 },
  upper: { yaw: (y) => -y - 0.5, pitch: 0.02, dist: 1.9 },
  gear: { yaw: (y) => Math.PI - y + 0.6, pitch: 0.1, dist: 1.9 },
};

const browser = await chromium.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  args: ['--use-gl=angle', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--autoplay-policy=no-user-gesture-required'],
});
const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 });
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
page.on('console', (m) => {
  if (m.type() === 'error') errors.push(m.text());
});
await page.routeWebSocket(/.*/, () => {
  /* 不连接服务器：屏蔽 HMR，避免截图中途整页刷新 */
});
await page.goto(`${base}?autostart&nointro&nosave&quality=high`, { waitUntil: 'load' });
await page.waitForFunction(() => window.__wildlands && window.__wildlands.state().mode === 'play' && !window.__wildlands.state().cinematic, null, { timeout: 90000 });
await page.evaluate(() => {
  const g = window.__wildlands;
  g.teleport(-30, 110);
  g.setHour(10.5);
  g.setWeather('clear', 600);
  const ui = document.querySelector('#wildlands-ui');
  if (ui) ui.style.display = 'none';
});
await page.waitForTimeout(3500);

for (const [name, v] of Object.entries(VIEWS)) {
  if (only.length && !only.includes(name)) continue;
  const yaw = await page.evaluate(() => window.__wildlands.player.yaw);
  await page.evaluate(
    ({ cy, pitch, dist }) => {
      const g = window.__wildlands;
      g.camera.setAngles(cy, pitch);
      g.camera.setDistance(dist);
    },
    { cy: v.yaw(yaw), pitch: v.pitch, dist: v.dist },
  );
  await page.waitForTimeout(1400);
  await page.screenshot({ path: `${outDir}/${prefix}-${name}.png` });
  console.log('shot', name);
}
console.log('errors:', errors.length, errors.slice(0, 5));
await browser.close();
