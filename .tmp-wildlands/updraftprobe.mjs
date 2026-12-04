// 临时工具：在气流柱里采样主角与镜头的位置，判断发暗的帧是不是镜头钻到地表下面。
import { chromium } from 'playwright-core';
const browser = await chromium.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  args: ['--use-gl=angle', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
});
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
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
  g.player.teleport(342, g.heightAt(342, -78) + 12, -78, 0);
  g.camera.setAngles(Math.PI - 1.3, 0.1);
  g.camera.setDistance(4.6);
});
await page.waitForTimeout(350);
await page.keyboard.press('Space');
for (let i = 0; i < 36; i++) {
  await page.waitForTimeout(100);
  console.log(await page.evaluate(() => {
    const g = window.__wildlands;
    const p = g.player.position;
    const c = g.camera.camera.position;
    return `t=${(performance.now() / 1000).toFixed(2)} ${g.player.state}/${g.player.anim} py=${p.y.toFixed(1)} vy=${g.player.velocity.y.toFixed(1)} cam=(${c.x.toFixed(1)},${c.y.toFixed(1)},${c.z.toFixed(1)}) ground@cam=${g.heightAt(c.x, c.z).toFixed(1)} dist=${g.camera.distance.toFixed(2)}`;
  }));
}
console.log('errors', errors.length, errors.slice(0, 3));
await browser.close();
