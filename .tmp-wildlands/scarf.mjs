// 临时工具：在真实游戏里验证围巾两段布的弹簧链确实在动（开发用，不进构建）。
// 用法：node .tmp-wildlands/scarf.mjs [base]
// 输出：各状态下围巾骨骼相对胸骨的位置（米），以及若干截图。
import { chromium } from 'playwright-core';
import fs from 'node:fs';

const base = process.argv[2] ?? 'http://localhost:5173/wildlands.html';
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

const NAMES = ['scarf1', 'scarf2', 'scarfF1', 'scarfF2', 'scarfF3'];
async function probe(label, shoot = false) {
  const r = await page.evaluate((names) => {
    const g = window.__wildlands;
    const p = g.player;
    const root = p.character.root;
    const chest = root.getObjectByName('chest');
    const v = chest.position.clone();
    const out = {};
    for (const n of names) {
      const b = root.getObjectByName(n);
      b.getWorldPosition(v);
      chest.worldToLocal(v);
      out[n] = [v.x, v.y, v.z].map((x) => +x.toFixed(3));
    }
    return { st: `${p.state}/${p.anim}`, sp: +Math.hypot(p.velocity.x, p.velocity.z).toFixed(1), vy: +p.velocity.y.toFixed(1), dist: +g.camera.distance.toFixed(2), out };
  }, NAMES);
  console.log(label.padEnd(14), r.st.padEnd(12), `sp=${r.sp} vy=${r.vy} cam=${r.dist}`, JSON.stringify(r.out));
  if (shoot) await page.screenshot({ path: `${outDir}/sf-${label}.png` });
  return r;
}
async function camRel(name, pitch = 0.06, dist = 2.4) {
  const y = await page.evaluate(() => window.__wildlands.player.yaw);
  const REL = {
    side: Math.atan2(-Math.cos(y), -Math.sin(y)),
    back: Math.PI - y,
    q34b: Math.PI - y + Math.PI / 4,
    q34f: -y - Math.PI / 4,
    front: -y,
  };
  await page.evaluate(({ yaw, pitch, dist }) => {
    const g = window.__wildlands;
    g.camera.setAngles(yaw, pitch);
    g.camera.setDistance(dist);
  }, { yaw: REL[name], pitch, dist });
}
async function releaseAll() {
  for (const k of ['KeyW', 'KeyA', 'KeyS', 'KeyD', 'ShiftLeft', 'Space']) await page.keyboard.up(k);
}

console.log('静止形状（相对胸骨）：scarf2 (0, 0.197, -0.107)  scarfF2 (0.078, 0.083, 0.141)  scarfF3 (0.060, 0.007, 0.130)');
await page.evaluate(() => {
  const g = window.__wildlands;
  g.player.teleport(-30, g.heightAt(-30, 110) + 0.1, 110, 0);
});
await camRel('q34f', 0.05, 2.4);
await page.waitForTimeout(1800);
await probe('idle', true);
await camRel('q34b', 0.1, 2.4);
await page.waitForTimeout(600);
await probe('idle-b', true);

// 奔跑：按 S 让人物朝镜头跑，正面斜侧看前片
await camRel('q34f', 0.05, 2.4);
await page.keyboard.down('KeyS');
await page.keyboard.down('ShiftLeft');
await page.waitForTimeout(1500);
for (let i = 0; i < 6; i++) {
  await probe(`run-${i}`, true);
  await page.waitForTimeout(100);
}
// 急停：看回弹
await releaseAll();
for (let i = 0; i < 5; i++) {
  await probe(`stop-${i}`, i === 1);
  await page.waitForTimeout(90);
}
await page.waitForTimeout(700);

// 转身：跑动中按 D
await camRel('back', 0.12, 2.4);
await page.keyboard.down('KeyW');
await page.waitForTimeout(900);
await page.keyboard.up('KeyW');
await page.keyboard.down('KeyD');
for (let i = 0; i < 5; i++) {
  await probe(`turn-${i}`, i === 1);
  await page.waitForTimeout(90);
}
await releaseAll();
await page.waitForTimeout(800);

// 自由下落：传到 16 m 高
await page.evaluate(() => {
  const g = window.__wildlands;
  g.player.teleport(-30, g.heightAt(-30, 110) + 16, 110, 0);
});
await camRel('q34b', 0.1, 2.6);
await page.waitForTimeout(250);
await probe('fall-0', true);
await page.waitForTimeout(200);
await probe('fall-1', true);
// 展开斗篷滑翔
await page.keyboard.press('Space');
await page.waitForTimeout(500);
for (let i = 0; i < 4; i++) {
  await probe(`glide-${i}`, i === 0 || i === 2);
  await page.waitForTimeout(250);
}
await camRel('q34f', 0.0, 2.6);
await page.waitForTimeout(400);
await probe('glide-f', true);
await releaseAll();

console.log('errors:', errors.length, errors.slice(0, 6));
await browser.close();
