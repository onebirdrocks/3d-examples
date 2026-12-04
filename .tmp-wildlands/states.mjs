// 临时工具：一次会话里依次切到多个动画状态并截图（开发用，不进构建）。
// 用法：node .tmp-wildlands/states.mjs <前缀> '<JSON 数组>'
// 数组每项：{ label, view: [yaw, pitch, dist, ty], steps: [[patch, advanceSeconds], ...] }
import { chromium } from 'playwright-core';
import fs from 'node:fs';

const prefix = process.argv[2] ?? 'st';
const list = JSON.parse(process.argv[3] ?? '[]');
const subject = process.argv[4] ?? 'anim';
const outDir = '.tmp-wildlands/shots';
fs.mkdirSync(outDir, { recursive: true });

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
await page.routeWebSocket(/.*/, () => {
  /* 不连接服务器：屏蔽 HMR，避免连拍中途整页刷新 */
});
await page.goto(`http://localhost:5173/.tmp-wildlands/viewer.html?subject=${subject}`, { waitUntil: 'load' });
try {
  await page.waitForFunction(() => window.__viewer && window.__viewer.ready, null, { timeout: 30000 });
} catch (e) {
  console.log('查看页没有就绪：', errors.slice(0, 8));
  await browser.close();
  process.exit(1);
}
for (const item of list) {
  for (const [patch, sec] of item.steps) {
    if (patch && Object.keys(patch).length) await page.evaluate((p) => window.__viewer.set(p), patch);
    await page.evaluate((s) => window.__viewer.advance(s), sec);
  }
  const v = item.view ?? [90, 4, 4.2, 1.0];
  await page.evaluate((a) => window.__viewer.orbit(a[0], a[1], a[2], a[3]), v);
  await page.waitForTimeout(120);
  await page.screenshot({ path: `${outDir}/${prefix}-${item.label}.png` });
  console.log('shot', item.label, 'errors so far:', errors.length, errors.slice(-2).map((e) => e.slice(0, 90)));
}
console.log('errors:', errors.length, errors.slice(0, 6));
await browser.close();
