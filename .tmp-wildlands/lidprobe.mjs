// 临时工具：量眼睑壳在眨眼前后的蒙皮位置与朝向。交付前随 .tmp-wildlands 删除。
import { chromium } from 'playwright-core';

const browser = await chromium.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  args: ['--use-gl=angle', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
});
const page = await browser.newPage({ viewport: { width: 900, height: 900 } });
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
page.on('console', (m) => {
  if (m.type() === 'error') errors.push(m.text());
});
await page.routeWebSocket(/.*/, () => {});
await page.goto(`http://localhost:5173/.tmp-wildlands/viewer.html?subject=parts&only=head`, { waitUntil: 'load' });
await page.waitForFunction(() => window.__viewer && window.__viewer.ready, null, { timeout: 30000 });
for (const b of [0, 0.5, 1]) {
  const r = await page.evaluate((v) => {
    window.__viewer.set({ pose: 'rest', blink: v });
    window.__viewer.advance(0.05);
    return { blink: v, lid: window.__viewer.skinProbe('lidL'), eye: window.__viewer.skinProbe('eyeL'), head: window.__viewer.skinProbe('head') };
  }, b);
  console.log(JSON.stringify(r.blink), 'lidL', JSON.stringify(r.lid));
  if (b === 0) console.log('eyeL', JSON.stringify(r.eye));
}
console.log('errors', errors.length, errors.slice(0, 5));
await browser.close();
