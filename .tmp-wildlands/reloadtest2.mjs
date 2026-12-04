import { chromium } from 'playwright-core';
import fs from 'node:fs';
const browser = await chromium.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  args: ['--use-gl=angle', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
});
const page = await browser.newPage({ viewport: { width: 600, height: 600 } });
const logs = [];
page.on('console', (m) => logs.push(m.type() + ': ' + m.text().slice(0, 160)));
page.on('framenavigated', (f) => { if (f === page.mainFrame()) logs.push('NAV ' + Date.now()); });
await page.goto('http://localhost:5173/.tmp-wildlands/viewer.html?subject=anim', { waitUntil: 'load' });
await page.waitForFunction(() => window.__viewer && window.__viewer.ready, null, { timeout: 30000 });
const origin0 = await page.evaluate(() => performance.timeOrigin);
await page.evaluate(() => location.reload());
await page.waitForTimeout(800);
console.log('after direct reload():', await page.evaluate(() => performance.timeOrigin) === origin0 ? 'blocked' : 'RELOADED');
// 触发一次真实的 HMR：改一个被查看页导入的模块（只追加一个空格再还原）
const f = 'src/wildlands/player/anim.ts';
const src = fs.readFileSync(f, 'utf8');
fs.writeFileSync(f, src + '\n');
await page.waitForTimeout(1200);
fs.writeFileSync(f, src);
await page.waitForTimeout(1500);
const ok = await page.evaluate(() => !!window.__viewer && performance.timeOrigin);
console.log('after HMR touch:', ok === origin0 ? 'blocked (same page)' : 'RELOADED');
console.log(logs.join('\n'));
await browser.close();
