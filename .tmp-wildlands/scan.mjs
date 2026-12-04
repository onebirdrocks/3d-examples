// 临时工具：扫描世界里可攀爬的陡坡与深水区（开发用，不进构建）。
// 用法：node .tmp-wildlands/scan.mjs [base]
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

const out = await page.evaluate(() => {
  const g = window.__wildlands;
  const steep = [];
  const water = [];
  const start = { x: g.player.position.x, z: g.player.position.z };
  for (let x = -420; x <= 420; x += 3) {
    for (let z = -420; z <= 420; z += 3) {
      const h = g.heightAt(x, z);
      const wy = g.waterHeightAt(x, z);
      if (wy > -1e9 && wy - h > 1.5) water.push({ x, z, h: +h.toFixed(1), depth: +(wy - h).toFixed(1) });
      // 陡坡：1.2 m 内的最大高差
      let m = 0;
      for (let a = 0; a < 8; a++) {
        const dx = Math.cos((a * Math.PI) / 4) * 1.2;
        const dz = Math.sin((a * Math.PI) / 4) * 1.2;
        m = Math.max(m, Math.abs(g.heightAt(x + dx, z + dz) - h));
      }
      if (m > 1.6 && h > wy + 1) steep.push({ x, z, h: +h.toFixed(1), rise: +m.toFixed(2) });
    }
  }
  const byDist = (p) => Math.hypot(p.x - start.x, p.z - start.z);
  steep.sort((a, b) => byDist(a) - byDist(b));
  water.sort((a, b) => byDist(a) - byDist(b));
  return { start, steep: steep.slice(0, 14), water: water.slice(0, 8), steepCount: steep.length, waterCount: water.length };
});
console.log(JSON.stringify(out, null, 1));
console.log('errors:', errors.length, errors.slice(0, 4));
await browser.close();
