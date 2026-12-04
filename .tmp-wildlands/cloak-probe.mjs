// 临时工具（cloak 专用前缀）：独立查看页 + 度量。
// 用法：node .tmp-wildlands/cloak-probe.mjs <前缀> "<组1>" ["<组2>" ...]
//   组 = "<机位,机位,...>|<setJson>|<推进秒数>|<pose>"
import { chromium } from 'playwright-core';
import fs from 'node:fs';

const groups = process.argv.slice(2);
const prefix = groups[0];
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
await page.goto('http://localhost:5173/.tmp-wildlands/cloak-view.html', { waitUntil: 'load' });
try {
  await page.waitForFunction(() => window.__cloak && window.__cloak.ready, null, { timeout: 30000 });
} catch (e) {
  console.log('查看页没有就绪：', errors.slice(0, 8));
  await browser.close();
  process.exit(1);
}

for (const g of groups.slice(1)) {
  const [viewList, json, seconds, poseName] = g.split('|');
  const patch = json ? JSON.parse(json) : null;
  await page.evaluate((p) => window.__cloak.set(p), patch ?? {});
  await page.evaluate((n) => window.__cloak.pose(n), poseName ?? 'rest');
  await page.evaluate((s) => window.__cloak.advance(s), seconds ? Number(seconds) : 1.5);
  for (const v of viewList.split(',').filter(Boolean)) {
    const [name, ...rest] = v.split(':');
    if (rest.length === 4) await page.evaluate((a) => window.__cloak.orbit(a[0], a[1], a[2], a[3]), rest.map(Number));
    else await page.evaluate((n) => window.__cloak.view(n), name);
    await page.waitForTimeout(100);
    await page.screenshot({ path: `${outDir}/${prefix}-${name}.png` });
    console.log('shot', name);
  }
  console.log('measure', JSON.stringify(await page.evaluate(() => window.__cloak.measure())));
}
console.log('errors:', errors.length, errors.slice(0, 6));
await browser.close();
