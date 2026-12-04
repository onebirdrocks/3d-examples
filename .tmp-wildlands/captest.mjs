// 临时工具：诊断「站在石柱顶/边缘时状态停在 air」是否与站位有关（开发用，不进构建）。
// 用法：node .tmp-wildlands/captest.mjs [base]
import { chromium } from 'playwright-core';

const base = process.argv[2] ?? 'http://localhost:5173/wildlands.html';
const browser = await chromium.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  args: ['--use-gl=angle', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--autoplay-policy=no-user-gesture-required'],
});
const page = await browser.newPage({ viewport: { width: 640, height: 360 } });
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
await page.routeWebSocket(/.*/, () => {});
await page.goto(`${base}?autostart&nointro&nosave&quality=low`, { waitUntil: 'load' });
await page.waitForFunction(() => window.__wildlands && window.__wildlands.state().mode === 'play' && !window.__wildlands.state().cinematic, null, { timeout: 90000 });

const prof = await page.evaluate(() => {
  const g = window.__wildlands;
  const rows = [];
  for (let z = 65.8; z <= 68.4; z += 0.1) {
    const r = g.physics.raycast(34, 31.5, z, 0, -1, 0, 12);
    rows.push([+z.toFixed(1), r ? +(31.5 - r.toi).toFixed(2) : null]);
  }
  const xs = [];
  for (let x = 32.6; x <= 35.4; x += 0.1) {
    const r = g.physics.raycast(x, 31.5, 67.2, 0, -1, 0, 12);
    xs.push([+x.toFixed(1), r ? +(31.5 - r.toi).toFixed(2) : null]);
  }
  return { rows, xs };
});
console.log('z profile', JSON.stringify(prof.rows));
console.log('x profile', JSON.stringify(prof.xs));

async function drop(x, z, label) {
  await page.evaluate(({ x, z }) => {
    const g = window.__wildlands;
    g.player.teleport(x, 30.9, z, 0);
  }, { x, z });
  for (let i = 0; i < 5; i++) {
    await page.waitForTimeout(400);
    const s = await page.evaluate(() => {
      const p = window.__wildlands.player;
      return `${p.state}/${p.anim} vy=${p.velocity.y.toFixed(2)} y=${p.position.y.toFixed(2)} x=${p.position.x.toFixed(2)} z=${p.position.z.toFixed(2)}`;
    });
    console.log(label, i, s);
  }
}
// 柱心、离边缘不同距离的位置各试一次
await drop(34, 67.2, 'center');
await drop(34, 66.75, 'rim-ish');
await drop(34, 66.55, 'rim');
console.log('errors:', errors.length, errors.slice(0, 4));
await browser.close();
