// 量围巾弹簧链骨骼的位置（世界坐标；查看页里角色根节点在原点）
import { chromium } from 'playwright-core';

const patch = process.argv[2] ? JSON.parse(process.argv[2]) : { state: 'idle' };
const advance = process.argv[3] ? Number(process.argv[3]) : 1.5;
const browser = await chromium.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  args: ['--use-gl=angle', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
});
const page = await browser.newPage({ viewport: { width: 600, height: 600 } });
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
await page.routeWebSocket(/.*/, () => {});
await page.goto('http://localhost:5173/.tmp-wildlands/viewer.html?subject=character', { waitUntil: 'load' });
await page.waitForFunction(() => window.__viewer && window.__viewer.ready, null, { timeout: 30000 });
await page.evaluate((p) => window.__viewer.set(p), patch);
await page.evaluate((s) => window.__viewer.advance(s), advance);
const out = await page.evaluate(() => {
  const names = ['chest', 'scarf1', 'scarf2', 'scarfF1', 'scarfF2', 'scarfF3', 'pony3', 'lantern'];
  const b = window.__viewer.bones(names);
  const r = {};
  for (const n of names) r[n] = (Array.isArray(b) ? b : b[n]).map ? null : b[n];
  return { raw: b, r };
});
console.log(JSON.stringify(out.raw));
console.log('errors', errors.length, errors.slice(0, 4));
await browser.close();
