// 临时工具：角色查看页截图。交付前随 .tmp-wildlands 删除。
// 用法：node .tmp-wildlands/vshot.mjs <subject> <prefix> <view,view,...> [setJson] [advanceSeconds] [extraQuery]
// 自定义机位：名字:yaw:pitch:dist:目标高度[:目标z偏移[:目标x偏移]]
import { chromium } from 'playwright-core';
import fs from 'node:fs';

const subject = process.argv[2] ?? 'character';
const prefix = process.argv[3] ?? subject;
const views = (process.argv[4] ?? 'front').split(',').filter(Boolean);
const patch = process.argv[5] ? JSON.parse(process.argv[5]) : null;
const advance = process.argv[6] ? Number(process.argv[6]) : 1.5;
const extra = process.argv[7] ?? '';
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
await page.goto(`http://localhost:5173/.tmp-wildlands/viewer.html?subject=${subject}${extra ? '&' + extra : ''}`, { waitUntil: 'load' });
try {
  await page.waitForFunction(() => window.__viewer && window.__viewer.ready, null, { timeout: 30000 });
} catch (e) {
  console.log('查看页没有就绪：', errors.slice(0, 8));
  await browser.close();
  process.exit(1);
}
if (patch) await page.evaluate((p) => window.__viewer.set(p), patch);
await page.evaluate((s) => window.__viewer.advance(s), advance);
// 可选连拍：第 8 个参数 = 每张间隔秒数，第 9 个参数 = 张数（>1 时只拍第一个机位，文件名带序号）。
const step = process.argv[8] ? Number(process.argv[8]) : 0;
const count = process.argv[9] ? Number(process.argv[9]) : 1;
for (let i = 0; i < count; i++) {
  for (const v of views) {
    const [name, ...rest] = v.split(':');
    if (rest.length >= 4) await page.evaluate((a) => window.__viewer.orbit(a[0], a[1], a[2], a[3], a[4] ?? 0, a[5] ?? 0), rest.map(Number));
    else await page.evaluate((n) => window.__viewer.view(n), name);
    await page.waitForTimeout(120);
    const suffix = count > 1 ? `-${i}` : '';
    await page.screenshot({ path: `${outDir}/${prefix}-${name}${suffix}.png` });
    console.log('shot', name + suffix);
  }
  if (count > 1 && i < count - 1) await page.evaluate((s) => window.__viewer.advance(s), step);
}
console.log('info', JSON.stringify(await page.evaluate(() => window.__viewer.info())));
console.log('errors:', errors.length, errors.slice(0, 6));
await browser.close();
