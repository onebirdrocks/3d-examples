// 临时工具：在真实游戏里驱动输入并截取主角的各个动作（开发用，不进构建）。
// 用法：node .tmp-wildlands/act.mjs [base] [prefix]
import { chromium } from 'playwright-core';
import fs from 'node:fs';

const base = process.argv[2] ?? 'http://localhost:5173/wildlands.html';
const prefix = process.argv[3] ?? 'act';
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
await page.routeWebSocket(/.*/, () => {
  /* 不连接服务器：屏蔽 HMR，避免截图中途整页刷新 */
});
await page.goto(`${base}?autostart&nointro&nosave&quality=high`, { waitUntil: 'load' });
await page.waitForFunction(() => window.__wildlands && window.__wildlands.state().mode === 'play' && !window.__wildlands.state().cinematic, null, { timeout: 90000 });
await page.bringToFront();
await page.evaluate(() => {
  const g = window.__wildlands;
  g.teleport(-30, 110);
  g.setHour(10.5);
  g.setWeather('clear', 600);
  const ui = document.querySelector('#wildlands-ui');
  if (ui) ui.style.display = 'none';
});
await page.waitForTimeout(3000);

// 相机机位（相对主角朝向 y）：side 左侧、back 背面、q34b 斜后、q34f 斜前、front 正面
const REL = {
  side: (y) => Math.atan2(-Math.cos(y), -Math.sin(y)),
  back: (y) => Math.PI - y,
  q34b: (y) => Math.PI - y + Math.PI / 4,
  q34f: (y) => -y - Math.PI / 4,
  front: (y) => -y,
};
async function cam(name, pitch = 0.06, dist = 3.2) {
  const yaw = await page.evaluate(() => window.__wildlands.player.yaw);
  await page.evaluate(
    ({ cy, pitch, dist }) => {
      const g = window.__wildlands;
      g.camera.setAngles(cy, pitch);
      g.camera.setDistance(dist);
    },
    { cy: REL[name](yaw), pitch, dist },
  );
}
async function info() {
  return await page.evaluate(() => {
    const p = window.__wildlands.player;
    return `${p.state}/${p.anim} vy=${p.velocity.y.toFixed(1)} sp=${Math.hypot(p.velocity.x, p.velocity.z).toFixed(1)} y=${p.position.y.toFixed(1)}`;
  });
}
async function shot(name) {
  const i = await info();
  await page.screenshot({ path: `${outDir}/${prefix}-${name}.png` });
  console.log('shot', name.padEnd(12), i);
}
async function waitState(s, timeout = 20000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    if ((await page.evaluate(() => window.__wildlands.player.state)) === s) return true;
    await page.waitForTimeout(40);
  }
  return false;
}

// 1 待机
await cam('q34b');
await page.waitForTimeout(900);
await shot('idle');

// 2 行走 → 奔跑
await page.keyboard.down('KeyW');
await page.waitForTimeout(1600);
await cam('side');
await page.waitForTimeout(500);
await shot('walk');
await page.keyboard.down('ShiftLeft');
await page.waitForTimeout(1600);
await shot('run');
await cam('q34b', 0.1, 3.6);
await page.waitForTimeout(500);
await shot('run-back');

// 3 跳跃：起跳 / 最高点 / 落地
await page.keyboard.up('ShiftLeft');
await page.waitForTimeout(700);
await cam('side');
await page.waitForTimeout(300);
await page.keyboard.press('Space');
await page.waitForTimeout(230);
await shot('jump');
await page.waitForTimeout(330);
await shot('apex');
await waitState('ground', 6000);
await shot('land');

// 4 高处下落 → 展开斗篷 → 滑翔 → 落地
await page.keyboard.up('KeyW');
await page.waitForTimeout(600);
await page.evaluate(() => {
  const g = window.__wildlands;
  g.teleport(-30, 110, g.heightAt(-30, 110) + 46);
});
await page.waitForTimeout(900);
await cam('side', 0.1, 3.6);
await shot('fall');
await page.keyboard.press('Space');
await page.waitForTimeout(200);
await shot('deploy');
await page.waitForTimeout(450);
await shot('deploy2');
await page.waitForTimeout(1200);
await cam('q34b', 0.22, 4.2);
await page.waitForTimeout(400);
await shot('glide');
await cam('side', 0.1, 3.8);
await page.waitForTimeout(400);
await shot('glide-side');
await waitState('ground', 60000);
await shot('touchdown');
await page.waitForTimeout(350);
await shot('landed');

// 4b 挥击
await cam('q34f', 0.08, 3.4);
await page.waitForTimeout(500);
await page.mouse.click(640, 360);
await page.waitForTimeout(170);
await shot('swing1');
await page.waitForTimeout(260);
await shot('swing2');
await page.waitForTimeout(900);

// 5 上升气流里的拉升
await page.evaluate(() => {
  const g = window.__wildlands;
  g.teleport(342, -78, g.heightAt(342, -78) + 12);
});
await page.waitForTimeout(600);
await page.keyboard.press('Space');
await page.waitForTimeout(2200);
await cam('side', 0.05, 4.2);
await page.waitForTimeout(300);
await shot('updraft');
console.log('errors:', errors.length, errors.slice(0, 6));
await browser.close();
