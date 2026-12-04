// 临时工具：游戏内待机多视角截图。用法：node views.mjs <prefix> [dist] [state: idle|run]
import { chromium } from 'playwright-core';
const prefix = process.argv[2] ?? 'vw';
const dist = Number(process.argv[3] ?? 2.4);
const browser = await chromium.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  args: ['--use-gl=angle', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
});
const page = await browser.newPage({ viewport: { width: 1100, height: 1100 }, deviceScaleFactor: 1 });
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
await page.routeWebSocket(/.*/, () => {});
await page.goto('http://localhost:5173/wildlands.html?autostart&nointro&nosave&quality=high', { waitUntil: 'load' });
await page.waitForFunction(() => window.__wildlands && window.__wildlands.state().mode === 'play' && !window.__wildlands.state().cinematic, null, { timeout: 90000 });
await page.evaluate(() => {
  const g = window.__wildlands;
  g.setHour(10.5);
  g.setWeather('clear', 600);
  const ui = document.querySelector('#wildlands-ui');
  if (ui) ui.style.display = 'none';
  const y = 0;
  g.player.teleport(-30, g.heightAt(-30, 110) + 0.1, 110, y);
  window.__views = {
    front: -y,
    back: Math.PI - y,
    left: Math.atan2(-Math.cos(y), -Math.sin(y)),
    right: Math.atan2(Math.cos(y), Math.sin(y)),
    q34f: -y - Math.PI / 4,
    q34b: Math.PI - y + Math.PI / 4,
  };
});
await page.waitForTimeout(2500);
for (const [name, yaw] of Object.entries(await page.evaluate(() => window.__views))) {
  await page.evaluate(({ yaw, dist }) => {
    const g = window.__wildlands;
    g.camera.setAngles(yaw, 0.1);
    g.camera.setDistance(dist);
  }, { yaw, dist });
  await page.waitForTimeout(1200);
  await page.screenshot({ path: `.tmp-wildlands/shots/${prefix}-${name}.png` });
  console.log('shot', name);
}
console.log('info', await page.evaluate(() => JSON.stringify(window.__wildlands.state())));
console.log('errors', errors.length, errors.slice(0, 3));
await browser.close();
