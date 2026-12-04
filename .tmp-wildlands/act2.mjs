// 临时工具：在真实游戏里验证转身、攀爬、游泳、精疲力竭、交互与长杖三连击（开发用，不进构建）。
// 用法：node .tmp-wildlands/act2.mjs [base] [prefix] [only]
import { chromium } from 'playwright-core';
import fs from 'node:fs';

const base = process.argv[2] ?? 'http://localhost:5173/wildlands.html';
const prefix = process.argv[3] ?? 'act2';
const only = process.argv[4] ?? '';
const outDir = '.tmp-wildlands/shots';
fs.mkdirSync(outDir, { recursive: true });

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
await page.routeWebSocket(/.*/, () => {});
await page.goto(`${base}?autostart&nointro&nosave&quality=high`, { waitUntil: 'load' });
await page.waitForFunction(() => window.__wildlands && window.__wildlands.state().mode === 'play' && !window.__wildlands.state().cinematic, null, { timeout: 90000 });
await page.bringToFront();
await page.evaluate(() => {
  const g = window.__wildlands;
  g.setHour(10.5);
  g.setWeather('clear', 600);
  const ui = document.querySelector('#wildlands-ui');
  if (ui) ui.style.display = 'none';
});

async function info() {
  return await page.evaluate(() => {
    const p = window.__wildlands.player;
    return `${p.state}/${p.anim} yaw=${p.yaw.toFixed(2)} vy=${p.velocity.y.toFixed(1)} sp=${Math.hypot(p.velocity.x, p.velocity.z).toFixed(1)} y=${p.position.y.toFixed(1)} st=${p.stamina.toFixed(0)}${p.exhausted ? ' EXH' : ''}`;
  });
}
async function shot(name) {
  const i = await info();
  await page.screenshot({ path: `${outDir}/${prefix}-${name}.png` });
  console.log('shot', name.padEnd(16), i);
}
async function waitState(s, timeout = 20000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    if ((await page.evaluate(() => window.__wildlands.player.state)) === s) return true;
    await page.waitForTimeout(25);
  }
  return false;
}
async function waitAnim(a, timeout = 2000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    if ((await page.evaluate(() => window.__wildlands.player.anim)) === a) return true;
    await page.waitForTimeout(12);
  }
  return false;
}
async function camWorld(yaw, pitch, dist) {
  await page.evaluate(({ yaw, pitch, dist }) => {
    const g = window.__wildlands;
    g.camera.setAngles(yaw, pitch);
    g.camera.setDistance(dist);
  }, { yaw, pitch, dist });
}
async function camRel(name, pitch = 0.06, dist = 3.2) {
  const y = await page.evaluate(() => window.__wildlands.player.yaw);
  const REL = {
    side: Math.atan2(-Math.cos(y), -Math.sin(y)),
    back: Math.PI - y,
    q34b: Math.PI - y + Math.PI / 4,
    q34f: -y - Math.PI / 4,
    front: -y,
  };
  await camWorld(REL[name], pitch, dist);
}
async function releaseAll() {
  for (const k of ['KeyW', 'KeyA', 'KeyS', 'KeyD', 'ShiftLeft']) await page.keyboard.up(k);
}
async function place(x, z, yaw, dy = 0.1) {
  await page.evaluate(({ x, z, yaw, dy }) => {
    const g = window.__wildlands;
    g.player.teleport(x, g.heightAt(x, z) + dy, z, yaw);
  }, { x, z, yaw, dy });
}
const want = (k) => !only || only.split(',').includes(k);

// ───────── 1 转身 ─────────
if (want('turn')) {
  console.log('== 1 turn');
  await place(-30, 110, 0);
  await camWorld(Math.PI, 0.42, 4.4);
  await page.waitForTimeout(1500);
  await page.keyboard.down('KeyW');
  await page.keyboard.down('ShiftLeft');
  await page.waitForTimeout(1300);
  await shot('turn-1-run');
  // 180° 掉头：松开 W，按 S
  await page.keyboard.up('KeyW');
  await page.keyboard.up('ShiftLeft');
  await page.keyboard.down('KeyS');
  for (let i = 0; i < 10; i++) {
    await page.waitForTimeout(35);
    await shot(`turn-2-rev${i}`);
  }
  await page.waitForTimeout(900);
  // 90° 右转：W → D
  await page.keyboard.up('KeyS');
  await page.keyboard.down('KeyW');
  await page.waitForTimeout(900);
  await page.keyboard.up('KeyW');
  await page.keyboard.down('KeyD');
  for (let i = 0; i < 7; i++) {
    await page.waitForTimeout(35);
    await shot(`turn-3-right${i}`);
  }
  await releaseAll();
  await page.waitForTimeout(1000);
  // 原地转身：站立时按 A
  await camWorld(Math.PI, 0.3, 3.4);
  await page.waitForTimeout(500);
  await shot('turn-4-idle0');
  await page.keyboard.down('KeyA');
  for (let i = 0; i < 5; i++) {
    await page.waitForTimeout(60);
    await shot(`turn-4-idle${i + 1}`);
  }
  await releaseAll();
  await page.waitForTimeout(800);
}

// ───────── 2 交互 ─────────
if (want('interact')) {
  console.log('== 2 interact');
  await place(-30, 110, 0);
  await camWorld(Math.PI - 0.9, 0.1, 2.3);
  await page.waitForTimeout(1500);
  await shot('interact-before');
  await page.evaluate(() => window.__wildlands.player.playInteract());
  for (const [i, ms] of [50, 90, 90, 90, 90].entries()) {
    await page.waitForTimeout(ms);
    await shot(`interact-${i}`);
  }
  await page.waitForTimeout(600);
}

// ───────── 3 长杖三连击 ─────────
if (want('combo')) {
  console.log('== 3 combo');
  await place(-30, 110, 0);
  await camWorld(Math.PI - 0.85, 0.12, 3.3);
  await page.waitForTimeout(1500);
  for (let k = 0; k < 3; k++) {
    await page.mouse.click(640, 360);
    const started = await waitAnim('attack', 800);
    const t = Date.now();
    console.log('attack', k, 'started', started);
    for (const [i, ms] of [70, 110, 120, 80].entries()) {
      await page.waitForTimeout(ms);
      await shot(`combo-${k}-${i}`);
    }
    // 等这一击结束（最多等到 0.44 s 后），立刻点下一击
    while (Date.now() - t < 900) {
      if ((await page.evaluate(() => window.__wildlands.player.anim)) !== 'attack') break;
      await page.waitForTimeout(10);
    }
  }
  await shot('combo-after');
  await page.waitForTimeout(500);
  await shot('combo-fold');
  await page.waitForTimeout(900);
  await shot('combo-stowed');
  await camRel('back', 0.1, 3.0);
  await page.waitForTimeout(500);
  await shot('combo-stowed-back');
}

// ───────── 4 游泳 ─────────
if (want('swim')) {
  console.log('== 4 swim');
  await page.evaluate(() => {
    const g = window.__wildlands;
    g.player.teleport(-108, -96, g.waterHeightAt(-108, -96) + 0.3, 0);
  });
  await camWorld(Math.PI / 2, 0.1, 2.8);
  await page.waitForTimeout(1600);
  await shot('swim-idle');
  // 相机在正侧面时 W 朝画面外游；改用相机朝后（朝 +z 游）
  await camWorld(Math.PI, 0.12, 2.8);
  await page.waitForTimeout(300);
  await page.keyboard.down('KeyW');
  for (let i = 0; i < 5; i++) {
    await page.waitForTimeout(330);
    await shot(`swim-stroke${i}`);
  }
  await releaseAll();
  await page.waitForTimeout(500);
}

// ───────── 5 精疲力竭 ─────────
if (want('exh')) {
  console.log('== 5 exhausted');
  await place(-30, 110, 0);
  await camWorld(Math.PI, 0.3, 4.0);
  await page.waitForTimeout(1300);
  await page.keyboard.down('KeyW');
  await page.keyboard.down('ShiftLeft');
  {
    const t = Date.now();
    let exh = false;
    while (Date.now() - t < 22000) {
      exh = await page.evaluate(() => window.__wildlands.player.exhausted);
      if (exh) break;
      await page.waitForTimeout(100);
    }
    console.log('exhausted after', ((Date.now() - t) / 1000).toFixed(1), 's', exh);
  }
  await page.keyboard.up('ShiftLeft');
  await camRel('side', 0.1, 3.0);
  await page.waitForTimeout(500);
  await shot('exh-walk');
  await releaseAll();
  await camRel('q34f', 0.08, 2.6);
  await page.waitForTimeout(900);
  await shot('exh-idle0');
  await page.waitForTimeout(700);
  await shot('exh-idle1');
}

// ───────── 6 攀爬 ─────────
if (want('climb')) {
  console.log('== 6 climb');
  const spots = await page.evaluate(async () => {
    const g = window.__wildlands;
    const terrain = await import('/src/wildlands/world/terrain.ts');
    const found = [];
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
          const px = x + dx * hit.toi;
          const pz = z + dz * hit.toi;
          const onTerrain = Math.abs(g.heightAt(px, pz) - oy) < 0.7;
          if (onTerrain && terrain.biomeAt(px, pz).climbable < 0.5) continue;
          // 墙要够高：胸口以上 2.6 m 仍然打得着
          const hit2 = g.physics.raycast(x, oy + 2.6, z, dx, 0, dz, 1.6);
          if (!hit2 || !g.physics.isClimbable(hit2.collider) || Math.abs(hit2.ny) > 0.5) continue;
          // 顶部要有能翻上去的平台
          const top = g.physics.raycast(px - hit.nx * 0.6, oy + 4.2, pz - hit.nz * 0.6, 0, -1, 0, 4.2);
          if (!top || top.ny < 0.7) continue;
          const topY = oy + 4.2 - top.toi;
          const d = Math.hypot(x + 30, z - 110);
          found.push({ x, z, y: +y.toFixed(2), dx, dz, nx: +hit.nx.toFixed(2), nz: +hit.nz.toFixed(2), kind: onTerrain ? 'terrain' : 'prop', topY: +topY.toFixed(2), d: +d.toFixed(0) });
        }
      }
    }
    found.sort((a, b) => a.d - b.d);
    return found.slice(0, 10);
  });
  console.log('climb candidates', JSON.stringify(spots));
  if (spots.length) {
    const s = spots[0];
    const yaw = Math.atan2(s.dx, s.dz);
    await place(s.x, s.z, yaw, 0.05);
    await camWorld(Math.PI - yaw + 0.95, 0.14, 3.4);
    await page.waitForTimeout(1500);
    await shot('climb-0-ground');
    await page.keyboard.down('KeyW');
    const ok = await waitState('climb', 5000);
    console.log('entered climb:', ok);
    if (ok) {
      await page.waitForTimeout(200);
      await shot('climb-1');
      for (let i = 0; i < 5; i++) {
        await page.waitForTimeout(240);
        await shot(`climb-2-${i}`);
      }
      // 横向移动
      await page.keyboard.up('KeyW');
      await page.keyboard.down('KeyD');
      await page.waitForTimeout(520);
      await shot('climb-3-side');
      await page.keyboard.up('KeyD');
      await page.keyboard.down('KeyW');
      const t = Date.now();
      let top = false;
      while (Date.now() - t < 14000) {
        const st = await page.evaluate(() => window.__wildlands.player.state);
        if (st !== 'climb') {
          top = true;
          break;
        }
        await page.waitForTimeout(30);
      }
      console.log('left climb (mantle/fall):', top);
      await shot('climb-4-top');
      await page.waitForTimeout(450);
      await shot('climb-5-top');
      await page.waitForTimeout(900);
      await shot('climb-6-stand');
    }
    await releaseAll();
  }
}

console.log('errors:', errors.length, errors.slice(0, 6));
await browser.close();
