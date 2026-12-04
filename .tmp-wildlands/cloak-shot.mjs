// 临时工具（cloak 专用前缀）：与 vshot.mjs 同样的用法，但一次会话里连拍多组状态，
// 并在每组之前检查页面是否被热更新重载过（别人同时改文件会重载页面、丢掉状态）。
// 用法：node .tmp-wildlands/cloak-shot.mjs <前缀> <组1> [<组2> ...]
//   组 = "<机位,机位,...>|<setJson>|<推进秒数>"
import { chromium } from 'playwright-core';
import fs from 'node:fs';

const groups = process.argv.slice(2);
if (groups.length === 0) {
  console.log('用法：node .tmp-wildlands/cloak-shot.mjs <前缀> <组1> [<组2> ...]');
  process.exit(1);
}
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
const only = process.env.CLOAK_ONLY ?? 'cloak';
await page.goto(`http://localhost:5173/.tmp-wildlands/viewer.html?subject=parts&only=${only}`, { waitUntil: 'load' });
try {
  await page.waitForFunction(() => window.__viewer && window.__viewer.ready, null, { timeout: 30000 });
} catch (e) {
  console.log('查看页没有就绪：', errors.slice(0, 8));
  await browser.close();
  process.exit(1);
}

for (const g of groups.slice(1)) {
  const [viewList, json, seconds] = g.split('|');
  const patch = json ? JSON.parse(json) : null;
  const advance = seconds ? Number(seconds) : 1.5;
  // 每次都重新设定状态并推进（热更新重载会清掉状态，所以每组单独确认一次）
  await page.evaluate((p) => window.__viewer.set(p), patch ?? {});
  await page.evaluate((s) => window.__viewer.advance(s), advance);
  for (const v of viewList.split(',').filter(Boolean)) {
    const [name, ...rest] = v.split(':');
    if (rest.length === 4) await page.evaluate((a) => window.__viewer.orbit(a[0], a[1], a[2], a[3]), rest.map(Number));
    else await page.evaluate((n) => window.__viewer.view(n), name);
    await page.waitForTimeout(120);
    await page.screenshot({ path: `${outDir}/${prefix}-${name}.png` });
    console.log('shot', name);
  }
  console.log('info', JSON.stringify(await page.evaluate(() => window.__viewer.info())));
}
console.log('errors:', errors.length, errors.slice(0, 6));
await browser.close();
