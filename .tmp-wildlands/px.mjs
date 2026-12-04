// 临时工具：读图片上若干点的平均颜色。用法：node px.mjs <img> x,y x,y ...
import { chromium } from 'playwright-core';
import { readFileSync } from 'node:fs';
const [file, ...pts] = process.argv.slice(2);
const b64 = readFileSync(file).toString('base64');
const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' });
const page = await browser.newPage();
const out = await page.evaluate(async ({ b64, pts }) => {
  const img = new Image();
  img.src = 'data:image/png;base64,' + b64;
  await img.decode();
  const c = document.createElement('canvas');
  c.width = img.width; c.height = img.height;
  const g = c.getContext('2d');
  g.drawImage(img, 0, 0);
  return pts.map((p) => {
    const [x, y] = p.split(',').map(Number);
    const d = g.getImageData(x - 2, y - 2, 5, 5).data;
    let r = 0, gg = 0, b = 0;
    for (let i = 0; i < d.length; i += 4) { r += d[i]; gg += d[i + 1]; b += d[i + 2]; }
    const n = d.length / 4;
    const h = (v) => Math.round(v / n).toString(16).padStart(2, '0');
    return `${p} #${h(r)}${h(gg)}${h(b)}`;
  });
}, { b64, pts });
console.log(out.join('\n'));
await browser.close();
