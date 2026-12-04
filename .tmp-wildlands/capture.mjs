// 临时工具：在真实游戏里逐帧抓取画面（每个渲染帧存一张 JPEG），用来检查实时动作（开发用，不进构建）。
// 用法：node .tmp-wildlands/capture.mjs [base] [prefix] [场景,场景,...]
// 场景：turn / combo / air / climb / swim / interact
import { chromium } from 'playwright-core';
import fs from 'node:fs';

const base = process.argv[2] ?? 'http://localhost:5173/wildlands.html';
const prefix = process.argv[3] ?? 'cap';
const only = (process.argv[4] ?? 'turn,combo,air,climb,swim,interact').split(',');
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
await page.exposeFunction('__saveFrame', (name, dataUrl) => {
  fs.writeFileSync(`${outDir}/${name}.jpg`, Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64'));
});
// 在游戏脚本之前包一层 requestAnimationFrame：每帧渲染完立刻把画布缩到 800x450 存成 JPEG
await page.addInitScript(() => {
  const raf = window.requestAnimationFrame.bind(window);
  const small = document.createElement('canvas');
  small.width = 800;
  small.height = 450;
  const ctx = small.getContext('2d');
  window.__cap = { on: false, prefix: '', i: 0, t: [] };
  window.requestAnimationFrame = (cb) =>
    raf((t) => {
      cb(t);
      const cap = window.__cap;
      if (!cap.on) return;
      const src = window.__wildlands && window.__wildlands.renderer ? window.__wildlands.renderer.domElement : null;
      if (!src) return;
      cap.i++;
      cap.t.push(Math.round(t));
      ctx.drawImage(src, 0, 0, 800, 450);
      window.__saveFrame(`${cap.prefix}-${String(cap.i).padStart(4, '0')}`, small.toDataURL('image/jpeg', 0.84));
    });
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
console.log('fps', await page.evaluate(() => window.__wildlands.state().fps));

async function start(name) {
  await page.evaluate((p) => {
    window.__cap.prefix = p;
    window.__cap.i = 0;
    window.__cap.t = [];
    window.__cap.on = true;
  }, `${prefix}-${name}`);
}
async function stop() {
  return await page.evaluate(() => {
    window.__cap.on = false;
    const t = window.__cap.t;
    const dt = t.length > 1 ? (t[t.length - 1] - t[0]) / (t.length - 1) : 0;
    return { frames: t.length, ms: Math.round(dt), fps: dt > 0 ? +(1000 / dt).toFixed(1) : 0 };
  });
}
async function info() {
  return await page.evaluate(() => {
    const p = window.__wildlands.player;
    return `${p.state}/${p.anim} yaw=${p.yaw.toFixed(2)} vy=${p.velocity.y.toFixed(1)} sp=${Math.hypot(p.velocity.x, p.velocity.z).toFixed(1)} y=${p.position.y.toFixed(1)}`;
  });
}
async function camWorld(yaw, pitch, dist) {
  await page.evaluate(({ yaw, pitch, dist }) => {
    const g = window.__wildlands;
    g.camera.setAngles(yaw, pitch);
    g.camera.setDistance(dist);
  }, { yaw, pitch, dist });
}
async function place(x, z, yaw, dy = 0.1) {
  await page.evaluate(({ x, z, yaw, dy }) => {
    const g = window.__wildlands;
    g.player.teleport(x, g.heightAt(x, z) + dy, z, yaw);
  }, { x, z, yaw, dy });
}
async function releaseAll() {
  for (const k of ['KeyW', 'KeyA', 'KeyS', 'KeyD', 'ShiftLeft']) await page.keyboard.up(k);
}
async function waitAnim(a, timeout = 2000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    if ((await page.evaluate(() => window.__wildlands.player.anim)) === a) return true;
    await page.waitForTimeout(10);
  }
  return false;
}

if (only.includes('turn')) {
  console.log('== turn');
  await place(-30, 110, 0);
  await camWorld(Math.PI - 0.6, 0.3, 3.8);
  await page.waitForTimeout(1500);
  await page.keyboard.down('KeyW');
  await page.keyboard.down('ShiftLeft');
  await page.waitForTimeout(1100);
  await start('turn');
  await page.waitForTimeout(250);
  await page.keyboard.up('KeyW');
  await page.keyboard.up('ShiftLeft');
  await page.keyboard.down('KeyS');
  await page.waitForTimeout(1300);
  await releaseAll();
  await page.waitForTimeout(500);
  console.log('turn', JSON.stringify(await stop()), await info());
}

if (only.includes('combo')) {
  console.log('== combo');
  await place(-30, 110, 0);
  await camWorld(Math.PI - 2.2, 0.14, 3.4);
  await page.waitForTimeout(1500);
  await start('combo');
  for (let k = 0; k < 3; k++) {
    await page.mouse.click(640, 360);
    await waitAnim('attack', 800);
    const t = Date.now();
    while (Date.now() - t < 900) {
      if ((await page.evaluate(() => window.__wildlands.player.anim)) !== 'attack') break;
      await page.waitForTimeout(8);
    }
  }
  await page.waitForTimeout(1700);
  console.log('combo', JSON.stringify(await stop()), await info());
}

if (only.includes('interact')) {
  console.log('== interact');
  await place(-30, 110, 0);
  await camWorld(Math.PI - 2.3, 0.1, 2.6);
  await page.waitForTimeout(1500);
  await start('interact');
  await page.waitForTimeout(200);
  await page.evaluate(() => window.__wildlands.player.playInteract());
  await page.waitForTimeout(900);
  console.log('interact', JSON.stringify(await stop()), await info());
}

if (only.includes('air')) {
  console.log('== air');
  await place(-30, 110, 0);
  await camWorld(Math.PI - 1.3, 0.12, 4.0);
  await page.waitForTimeout(1500);
  await start('air');
  await page.keyboard.press('Space');
  await page.waitForTimeout(1500);
  console.log('air(jump)', JSON.stringify(await stop()), await info());
  // 高处下落 → 展开 → 滑翔 → 落地
  await page.evaluate(() => {
    const g = window.__wildlands;
    g.player.teleport(-30, g.heightAt(-30, 110) + 13, 110, 0);
  });
  await page.waitForTimeout(350);
  await start('glide');
  await page.keyboard.press('Space');
  await page.waitForTimeout(1500);
  console.log('glide(deploy)', JSON.stringify(await stop()), await info());
  await start('land');
  const t0 = Date.now();
  while (Date.now() - t0 < 15000) {
    if ((await page.evaluate(() => window.__wildlands.player.state)) === 'ground') break;
    await page.waitForTimeout(30);
  }
  await page.waitForTimeout(1400);
  console.log('land', JSON.stringify(await stop()), await info());
}

if (only.includes('dive')) {
  console.log('== dive');
  await page.evaluate(() => {
    const g = window.__wildlands;
    g.player.teleport(-30, g.heightAt(-30, 110) + 60, 110, 0);
  });
  await camWorld(Math.PI - 1.25, 0.2, 5.2);
  await page.waitForTimeout(1000);
  console.log('before', await info());
  await start('dive');
  await page.keyboard.press('Space');
  await page.waitForTimeout(1300);
  console.log('dive', JSON.stringify(await stop()), await info());
}

if (only.includes('run')) {
  console.log('== run');
  await place(-30, 110, 0);
  await camWorld(-0.9, 0.12, 3.6);
  await page.waitForTimeout(1500);
  await page.keyboard.down('KeyS');
  await page.waitForTimeout(600);
  await start('run');
  await page.keyboard.down('ShiftLeft');
  await page.waitForTimeout(1300);
  await releaseAll();
  await page.waitForTimeout(700);
  console.log('run', JSON.stringify(await stop()), await info());
}

if (only.includes('bank')) {
  console.log('== bank');
  await page.evaluate(() => {
    const g = window.__wildlands;
    g.player.teleport(-30, g.heightAt(-30, 110) + 40, 110, 0);
  });
  await camWorld(Math.PI - 1.25, 0.16, 4.8);
  await page.waitForTimeout(400);
  await start('bank');
  await page.keyboard.press('Space');
  await page.waitForTimeout(1700);
  await page.keyboard.down('KeyA');
  await page.waitForTimeout(1300);
  await page.keyboard.up('KeyA');
  await page.keyboard.down('KeyD');
  await page.waitForTimeout(1300);
  await page.keyboard.up('KeyD');
  await page.waitForTimeout(700);
  console.log('bank', JSON.stringify(await stop()), await info());
}

if (only.includes('updraft')) {
  console.log('== updraft');
  await page.evaluate(() => {
    const g = window.__wildlands;
    g.player.teleport(342, g.heightAt(342, -78) + 12, -78, 0);
  });
  await camWorld(Math.PI - 1.3, 0.1, 4.6);
  await page.waitForTimeout(350);
  await start('updraft');
  await page.keyboard.press('Space');
  await page.waitForTimeout(3600);
  console.log('updraft', JSON.stringify(await stop()), await info());
  await page.waitForTimeout(1500);
}

if (only.includes('updraft2')) {
  console.log('== updraft2（在气流柱里盘旋）');
  await page.evaluate(() => {
    const g = window.__wildlands;
    g.player.teleport(342, g.heightAt(342, -78) + 12, -78, 0);
  });
  await camWorld(Math.PI - 1.3, 0.1, 4.6);
  await page.waitForTimeout(350);
  await start('updraft2');
  await page.keyboard.press('Space');
  await page.waitForTimeout(900);
  await page.keyboard.down('KeyA');
  for (let i = 0; i < 22; i++) {
    await page.waitForTimeout(250);
    console.log('  t', ((i + 1) * 0.25).toFixed(2), await info());
  }
  await page.keyboard.up('KeyA');
  console.log('updraft2', JSON.stringify(await stop()), await info());
}

if (only.includes('swim')) {
  console.log('== swim');
  await page.evaluate(() => {
    const g = window.__wildlands;
    g.player.teleport(-108, g.waterHeightAt(-108, -96) + 0.3, -96, 0);
  });
  await camWorld(Math.PI / 2 + 0.5, 0.16, 2.8);
  await page.waitForTimeout(1600);
  await start('swim');
  await page.waitForTimeout(700);
  await camWorld(Math.PI + 0.9, 0.16, 2.8);
  await page.keyboard.down('KeyW');
  await page.waitForTimeout(2200);
  await releaseAll();
  console.log('swim', JSON.stringify(await stop()), await info());
}

if (only.includes('climb')) {
  console.log('== climb');
  // 石柱（风蚀台附近的立柱）：从扫描结果里取最近的一个可攀爬立面
  const s = await page.evaluate(() => {
    const g = window.__wildlands;
    const terrain = window.__terrain;
    void terrain;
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
          if (Math.abs(g.heightAt(px, pz) - oy) < 0.7) continue;
          const hit2 = g.physics.raycast(x, oy + 2.6, z, dx, 0, dz, 1.6);
          if (!hit2 || !g.physics.isClimbable(hit2.collider) || Math.abs(hit2.ny) > 0.5) continue;
          const top = g.physics.raycast(px - hit.nx * 0.6, oy + 4.2, pz - hit.nz * 0.6, 0, -1, 0, 4.2);
          if (!top || top.ny < 0.7) continue;
          found.push({ x, z, y, dx, dz, d: Math.hypot(x + 30, z - 110) });
        }
      }
    }
    found.sort((a, b) => a.d - b.d);
    return found[0] ?? null;
  });
  console.log('climb spot', JSON.stringify(s));
  if (s) {
    const yaw = Math.atan2(s.dx, s.dz);
    await place(s.x, s.z, yaw, 0.05);
    await camWorld(Math.PI - yaw + 1.0, 0.16, 3.3);
    await page.waitForTimeout(1500);
    await page.keyboard.down('KeyW');
    const t0 = Date.now();
    let ok = false;
    while (Date.now() - t0 < 5000) {
      if ((await page.evaluate(() => window.__wildlands.player.state)) === 'climb') {
        ok = true;
        break;
      }
      await page.waitForTimeout(20);
    }
    console.log('entered climb', ok);
    await start('climb');
    await page.waitForTimeout(1000);
    // 爬到顶：翻越时松开方向键（相机是斜着看的，继续按会把人推下柱顶）
    let left = false;
    const t1 = Date.now();
    while (Date.now() - t1 < 12000) {
      const st = await page.evaluate(() => window.__wildlands.player.state);
      if (st !== 'climb') {
        left = true;
        break;
      }
      await page.waitForTimeout(15);
    }
    await page.keyboard.up('KeyW');
    console.log('left climb', left, await info());
    await page.waitForTimeout(1800);
    console.log('climb', JSON.stringify(await stop()), await info());
    await releaseAll();
    // 落地后是否卡在腾空状态：每 0.2 秒打印一次，再按 W 看能否恢复行走
    for (let i = 0; i < 6; i++) {
      await page.waitForTimeout(200);
      console.log('  after', i, await info());
    }
    await page.keyboard.down('KeyW');
    for (let i = 0; i < 4; i++) {
      await page.waitForTimeout(250);
      console.log('  walk', i, await info());
    }
    await page.keyboard.up('KeyW');
  }
}

console.log('errors:', errors.length, errors.slice(0, 6));
await browser.close();
