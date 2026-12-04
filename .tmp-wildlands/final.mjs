// 临时工具：最终验收——三档画质性能实测 + 运行时切画质 + 待机六视角 + 标题界面。
import { chromium } from 'playwright-core';

const browser = await chromium.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  args: ['--use-gl=angle', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
});
const page = await browser.newPage({ viewport: { width: 1100, height: 1100 }, deviceScaleFactor: 1 });
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
page.on('console', (m) => {
  if (m.type() === 'error') errors.push(m.text());
});
await page.routeWebSocket(/.*/, () => {});

// 1) 标题界面（不带 autostart）
await page.goto('http://localhost:5173/wildlands.html?nosave', { waitUntil: 'load' });
await page.waitForFunction(() => window.__wildlands, null, { timeout: 90000 });
await page.waitForTimeout(3500);
await page.screenshot({ path: '.tmp-wildlands/shots/final-title.png' });
console.log('shot title');

await page.goto('http://localhost:5173/wildlands.html?autostart&nointro&nosave&quality=high', { waitUntil: 'load' });
await page.waitForFunction(
  () => window.__wildlands && window.__wildlands.state().mode === 'play' && !window.__wildlands.state().cinematic,
  null,
  { timeout: 90000 },
);
await page.evaluate(() => {
  const g = window.__wildlands;
  g.setHour(10.5);
  g.setWeather('clear', 600);
  const ui = document.querySelector('#wildlands-ui');
  if (ui) ui.style.display = 'none';
  g.player.teleport(-30, g.heightAt(-30, 110) + 0.1, 110, 0);
});
await page.waitForTimeout(3000);

// 2) 三档画质的性能实测（每次切档后跑 4 秒取平均）
const perf = {};
for (const q of ['low', 'medium', 'high']) {
  await page.evaluate((qq) => window.__wildlands.setQuality(qq), q);
  await page.waitForTimeout(4500);
  const s = await page.evaluate(() => {
    const st = window.__wildlands.state();
    return { fps: st.fps, drawCalls: st.drawCalls, triangles: st.triangles };
  });
  perf[q] = s;
  console.log('quality', q, JSON.stringify(s));
}

// 3) 运行时切画质：high → low → high 各切一次，确认画面恢复
await page.evaluate(() => window.__wildlands.setQuality('low'));
await page.waitForTimeout(1500);
await page.evaluate(() => window.__wildlands.setQuality('high'));
await page.waitForTimeout(2000);
await page.screenshot({ path: '.tmp-wildlands/shots/final-switch.png' });
console.log('shot switch');

// 4) 待机六视角
const views = { front: 0, back: Math.PI, left: -Math.PI / 2, right: Math.PI / 2, q34f: -Math.PI / 4, q34b: Math.PI + Math.PI / 4 };
for (const [name, yaw] of Object.entries(views)) {
  await page.evaluate(({ yaw }) => {
    const g = window.__wildlands;
    g.camera.setAngles(yaw, 0.1);
    g.camera.setDistance(2.6);
  }, { yaw });
  await page.waitForTimeout(1100);
  await page.screenshot({ path: `.tmp-wildlands/shots/final-${name}.png` });
}
console.log('shot views');

// 5) 滑翔态（斗篷展开）
await page.evaluate(() => {
  const g = window.__wildlands;
  g.player.teleport(-30, g.heightAt(-30, 110) + 34, 110, 0);
});
await page.waitForTimeout(1200);
await page.keyboard.down('Space');
await page.waitForTimeout(700);
await page.keyboard.up('Space');
await page.waitForTimeout(1600);
await page.evaluate(() => window.__wildlands.camera.setDistance(5.5));
await page.waitForTimeout(900);
await page.screenshot({ path: '.tmp-wildlands/shots/final-glide.png' });
console.log('shot glide');

console.log('perf', JSON.stringify(perf));
console.log('errors', errors.length, errors.slice(0, 5));
await browser.close();
