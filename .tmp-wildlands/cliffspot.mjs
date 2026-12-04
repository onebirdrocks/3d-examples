// 临时工具：直接用地形高度场找「3~14 m 高、顶部有平台」的可攀爬岩壁（供攀爬/翻越验证用）。
// 用法：node .tmp-wildlands/cliffspot.mjs [base]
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

const out = await page.evaluate(async () => {
  const g = window.__wildlands;
  const terrain = await import('/src/wildlands/world/terrain.ts');
  const found = [];
  const dirs = [];
  for (let a = 0; a < 16; a++) dirs.push([Math.sin((a * Math.PI) / 8), Math.cos((a * Math.PI) / 8)]);
  const STEP = 0.25;
  for (let x = -400; x <= 400; x += 2) {
    for (let z = -400; z <= 400; z += 2) {
      const y = g.heightAt(x, z);
      if (g.waterHeightAt(x, z) > y - 0.5) continue;
      // 脚下要平
      if (Math.abs(g.heightAt(x - 0.7, z) - y) > 0.35 || Math.abs(g.heightAt(x + 0.7, z) - y) > 0.35) continue;
      for (const [dx, dz] of dirs) {
        // 沿方向取 8 m 的高度剖面
        const prof = [];
        for (let s = 0; s <= 8; s += STEP) prof.push(g.heightAt(x + dx * s, z + dz * s) - y);
        // 胸口（1 m）必须在 0.8 m 内被挡住，而且这一段要陡（法线 |ny| <= 0.42）
        let i1 = -1;
        for (let i = 1; i < prof.length; i++) {
          if (prof[i] >= 1.0) {
            i1 = i;
            break;
          }
        }
        if (i1 < 0 || i1 * STEP > 0.8) continue;
        const slope = (prof[i1] - prof[i1 - 1]) / STEP;
        if (slope < 2.2) continue; // 坡度 < 65° 爬不上去
        if (terrain.biomeAt(x + dx * i1 * STEP, z + dz * i1 * STEP).climbable < 0.5) continue;
        // 顶：在 8 m 内达到的最大高度，之后要有 >= 3 m 的平台（起伏 <= 0.6 m）
        let top = 0;
        let it = 0;
        for (let i = 0; i < prof.length; i++) {
          if (prof[i] > top) {
            top = prof[i];
            it = i;
          }
        }
        if (top < 3 || top > 14) continue;
        let flat = 0;
        for (let i = it; i < prof.length; i++) {
          if (Math.abs(prof[i] - top) > 0.6) break;
          flat = (i - it) * STEP;
        }
        if (flat < 3) continue;
        // 整面墙都要陡：从胸口到顶，每 0.25 m 的升高 >= 0.5 m
        let steep = true;
        for (let i = i1 + 1; i <= it; i++) {
          if (prof[i] - prof[i - 1] < 0.5) {
            steep = false;
            break;
          }
        }
        if (!steep) continue;
        found.push({ x, z, y: +y.toFixed(2), dx: +dx.toFixed(3), dz: +dz.toFixed(3), top: +top.toFixed(2), flat: +flat.toFixed(2), foot: +(i1 * STEP).toFixed(2), d: Math.round(Math.hypot(x + 30, z - 110)) });
      }
    }
  }
  found.sort((a, b) => a.d - b.d);
  return { n: found.length, list: found.slice(0, 12) };
});
console.log('n', out.n);
for (const f of out.list) console.log(JSON.stringify(f));
console.log('errors:', errors.length, errors.slice(0, 4));
await browser.close();
