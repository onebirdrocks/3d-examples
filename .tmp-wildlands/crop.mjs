// 裁剪并放大一张图片：node crop.mjs <src> <x> <y> <w> <h> <scale> <out>
// 在浏览器里画到 canvas 上再截图（没有 PIL / ImageMagick）。
import { chromium } from 'playwright-core';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const [src, x, y, w, h, scale, out] = process.argv.slice(2);
const X = +x, Y = +y, W = +w, H = +h, S = +scale;
const b64 = readFileSync(resolve(src)).toString('base64');
const mime = src.endsWith('.png') ? 'image/png' : 'image/jpeg';
const browser = await chromium.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  args: ['--use-gl=angle', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
});
const page = await browser.newPage({ viewport: { width: Math.round(W * S), height: Math.round(H * S) } });
await page.setContent(`<body style="margin:0;background:#000"><img id="i" src="data:${mime};base64,${b64}" style="display:block;image-rendering:auto"></body>`);
await page.waitForFunction(() => document.getElementById('i').complete && document.getElementById('i').naturalWidth > 0);
await page.evaluate(
  ([X, Y, W, H, S]) =>
    new Promise((res) => {
      const img = document.getElementById('i');
      const c = document.createElement('canvas');
      c.width = Math.round(W * S);
      c.height = Math.round(H * S);
      const g = c.getContext('2d');
      g.imageSmoothingQuality = 'high';
      g.drawImage(img, X, Y, W, H, 0, 0, c.width, c.height);
      img.replaceWith(c);
      res();
    }),
  [X, Y, W, H, S],
);
await page.screenshot({ path: resolve(out) });
await browser.close();
console.log('ok', out);
