// 临时工具：在查看页里推进若干秒后打印骨骼数据。用法：node .tmp-wildlands/probe.mjs <subject> <setJson> <推进秒数> [extraQuery]
import { chromium } from 'playwright-core';
const subject = process.argv[2] ?? 'anim';
const patch = process.argv[3] ? JSON.parse(process.argv[3]) : null;
const advance = Number(process.argv[4] ?? 1.5);
const extra = process.argv[5] ?? '';
const browser = await chromium.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  args: ['--use-gl=angle', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
});
const page = await browser.newPage({ viewport: { width: 600, height: 600 } });
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
await page.routeWebSocket(/.*/, () => {
  /* 不连接服务器：屏蔽 HMR，避免连拍中途整页刷新 */
});
await page.goto(`http://localhost:5173/.tmp-wildlands/viewer.html?subject=${subject}${extra ? '&' + extra : ''}`, { waitUntil: 'load' });
await page.waitForFunction(() => window.__viewer && window.__viewer.ready, null, { timeout: 30000 });
if (patch) await page.evaluate((p) => window.__viewer.set(p), patch);
await page.evaluate((s) => window.__viewer.advance(s), advance);
if (process.argv[6] === 'measure') {
  const m = await page.evaluate(() => window.__viewer.measure());
  console.log('ALL size', JSON.stringify(m.size), 'min', JSON.stringify(m.min), 'max', JSON.stringify(m.max));
  for (const q of m.per) console.log('  ', q.name.padEnd(18), 'size', JSON.stringify(q.size), 'min', JSON.stringify(q.min), 'max', JSON.stringify(q.max));
  console.log('errors:', errors.length, errors.slice(0, 5));
  await browser.close();
  process.exit(0);
}
if (process.argv[6] === 'trace') {
  // 轨迹：按固定步长推进，打印脚的踝关节高度 / 前后位置 / 脚掌俯仰
  const step = Number(process.argv[7] ?? 0.05);
  const count = Number(process.argv[8] ?? 14);
  for (let i = 0; i < count; i++) {
    const o = await page.evaluate((n) => window.__viewer.bones(n), ['hips', 'footL', 'footR', 'toeL', 'toeR']);
    const z0 = o.hips.p[2];
    console.log(String(i).padStart(2), 'hipY', o.hips.p[1].toFixed(3),
      '| L y', o.footL.p[1].toFixed(3), 'dz', (o.footL.p[2] - z0).toFixed(3), 'pitch', o.footL.r[0],
      '| R y', o.footR.p[1].toFixed(3), 'dz', (o.footR.p[2] - z0).toFixed(3), 'pitch', o.footR.r[0]);
    await page.evaluate((s) => window.__viewer.advance(s), step);
  }
  console.log('errors:', errors.length, errors.slice(0, 5));
  await browser.close();
  process.exit(0);
}
const names = ['upperArmL', 'foreArmL', 'handL', 'upperArmR', 'foreArmR', 'handR', 'hips', 'chest', 'head', 'thighL', 'shinL', 'footL', 'thighR', 'shinR', 'footR'];
const out = await page.evaluate((n) => window.__viewer.bones(n), names);
for (const n of names) console.log(n.padEnd(10), JSON.stringify(out[n]));
console.log('errors:', errors.length, errors.slice(0, 5));
await browser.close();
