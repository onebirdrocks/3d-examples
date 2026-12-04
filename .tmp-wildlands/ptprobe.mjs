// 量围巾骨骼挂点：前片路径上的点、后领口垂片的点（模型空间）
import { chromium } from 'playwright-core';

const browser = await chromium.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  args: ['--use-gl=angle', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
});
const page = await browser.newPage();
await page.routeWebSocket(/.*/, () => {});
await page.goto('http://localhost:5173/.tmp-wildlands/viewer.html?subject=kernel', { waitUntil: 'load' });
const out = await page.evaluate(async () => {
  const m = await import('/src/wildlands/player/shape.ts');
  const f = (v) => [v.x, v.y, v.z].map((n) => +n.toFixed(4));
  const front = [
    [1.452, 0.88, 0.012],
    [1.432, 0.98, 0.016],
    [1.404, 1.06, 0.024],
    [1.37, 1.12, 0.028],
    [1.332, 1.17, 0.028],
    [1.292, 1.21, 0.024],
    [1.258, 1.245, 0.018],
    [1.226, 1.266, 0.016],
  ].map(([y, a, off]) => ({ y, a, off, p: f(m.torsoPoint(y, a, off)) }));
  const back = [];
  for (const a of [4.712 - 0.8, 4.712 - 0.4, 4.712, 4.712 + 0.4, 4.712 + 0.8]) {
    back.push({
      a: +a.toFixed(3),
      ring: f(m.torsoPoint(1.49, a, 0.0075)),
      collar1: f(m.torsoPoint(1.44, a, 0.016)),
      collar2: f(m.torsoPoint(1.43, a, 0.016)),
    });
  }
  return { front, back };
});
console.log(JSON.stringify(out, null, 1));
await browser.close();
