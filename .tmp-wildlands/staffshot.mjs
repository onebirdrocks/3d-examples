// 临时工具：长杖查看页截图（开发用，不进构建）。交付前随 .tmp-wildlands 删除。
// 用法：node .tmp-wildlands/staffshot.mjs <prefix> <view,view,...> <setJson> [extraQuery]
import { chromium } from 'playwright-core';
import fs from 'node:fs';

const prefix = process.argv[2] ?? 'staff';
const views = (process.argv[3] ?? 'full').split(',').filter(Boolean);
const patch = process.argv[4] ? JSON.parse(process.argv[4]) : null;
const extra = process.argv[5] ?? '';
const outDir = '.tmp-wildlands/shots';
fs.mkdirSync(outDir, { recursive: true });

const browser = await chromium.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  args: ['--use-gl=angle', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
});
const page = await browser.newPage({ viewport: { width: 1200, height: 800 }, deviceScaleFactor: 1 });
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
page.on('console', (m) => {
  if (m.type() === 'error') errors.push(m.text());
});
await page.goto(`http://localhost:5173/.tmp-wildlands/staff-view.html${extra ? '?' + extra : ''}`, { waitUntil: 'load' });
try {
  await page.waitForFunction(() => window.__staff && window.__staff.ready, null, { timeout: 30000 });
} catch (e) {
  console.log('查看页没有就绪：', errors.slice(0, 8));
  await browser.close();
  process.exit(1);
}
for (const v of views) {
  const [name, ...rest] = v.split(':');
  // 开发服务器热重载会让页面状态丢失，每张图前重新设置一次
  await page.waitForFunction(() => window.__staff && window.__staff.ready, null, { timeout: 30000 });
  if (patch) await page.evaluate((p) => window.__staff.set(p), patch);
  if (rest.length === 4) await page.evaluate((a) => window.__staff.orbit(a[0], a[1], a[2], a[3]), rest.map(Number));
  else await page.evaluate((n) => window.__staff.view(n), name);
  await page.waitForTimeout(150);
  await page.screenshot({ path: `${outDir}/${prefix}-${name}.png` });
  console.log('shot', name);
}
await page.waitForFunction(() => window.__staff && window.__staff.ready, null, { timeout: 30000 });
if (patch) await page.evaluate((p) => window.__staff.set(p), patch);
console.log('info', JSON.stringify(await page.evaluate(() => window.__staff.info())));
console.log('errors:', errors.length, errors.slice(0, 6));
await browser.close();
