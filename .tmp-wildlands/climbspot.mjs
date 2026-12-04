// 临时工具：找「顶部够宽」的可攀爬立面（地形岩壁或建筑），供攀爬/翻越验证用。
// 用法：node .tmp-wildlands/climbspot.mjs [base]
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
  const stage = { hit: 0, climbable: 0, tall: 0, top: 0, wall: 0 };
  const dirs = [];
  for (let a = 0; a < 16; a++) dirs.push([Math.sin((a * Math.PI) / 8), Math.cos((a * Math.PI) / 8)]);
  for (let x = -400; x <= 400; x += 2) {
    for (let z = -400; z <= 400; z += 2) {
      const y = g.heightAt(x, z);
      if (g.waterHeightAt(x, z) > y - 0.5) continue;
      const oy = y + 1.0;
      for (const [dx, dz] of dirs) {
        const hit = g.physics.raycast(x, oy, z, dx, 0, dz, 0.85);
        if (!hit || Math.abs(hit.ny) > 0.42 || !g.physics.isClimbable(hit.collider)) continue;
        stage.hit++;
        const px = x + dx * hit.toi;
        const pz = z + dz * hit.toi;
        const onTerrain = Math.abs(g.heightAt(px, pz) - oy) < 0.7;
        if (onTerrain && terrain.biomeAt(px, pz).climbable < 0.5) continue;
        stage.climbable++;
        // 墙要够高：胸口以上 2.5 m 仍然打得着
        const hit2 = g.physics.raycast(x, oy + 2.5, z, dx, 0, dz, 1.8);
        if (!hit2 || Math.abs(hit2.ny) > 0.5) continue;
        stage.tall++;
        // 顶部：从高处往下打三条射线（往里 0.6 / 2.5 / 4.5 m），都要打到近乎水平的顶面且高度一致
        let topY = null;
        let ok = true;
        for (const k of [0.6, 2.5, 4.5]) {
          const r = g.physics.raycast(px + dx * k, oy + 26, pz + dz * k, 0, -1, 0, 30);
          if (!r || r.ny < 0.7) {
            ok = false;
            break;
          }
          const h = oy + 26 - r.toi;
          if (topY === null) topY = h;
          else if (Math.abs(h - topY) > 0.5) {
            ok = false;
            break;
          }
        }
        if (!ok || topY === null) continue;
        stage.top++;
        const wall = topY - y;
        if (wall < 2.5) continue;
        stage.wall++;
        found.push({ x, z, y: +y.toFixed(2), dx: +dx.toFixed(3), dz: +dz.toFixed(3), ny: +hit.ny.toFixed(2), kind: onTerrain ? 'terrain' : 'prop', topY: +topY.toFixed(2), wall: +wall.toFixed(2), d: Math.round(Math.hypot(x + 30, z - 110)) });
      }
    }
  }
  found.sort((a, b) => a.wall - b.wall);
  return { stage, n: found.length, list: found.slice(0, 14) };
});
console.log(JSON.stringify(out.stage));
for (const f of out.list) console.log(JSON.stringify(f));
console.log('errors:', errors.length, errors.slice(0, 4));
await browser.close();
