// 临时工具：把多张截图拼成一张对照表（开发用，不进构建）。
// 用法：node .tmp-wildlands/sheet.mjs <输出.png> <列数> <单格宽度> <图1> <图2> ...
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import path from 'node:path';

const out = process.argv[2];
const cols = Number(process.argv[3] ?? 3);
const cell = Number(process.argv[4] ?? 360);
const files = process.argv.slice(5);
if (!out || files.length === 0) {
  console.error('用法：sheet.mjs <输出.png> <列数> <单格宽度> <图...>');
  process.exit(1);
}
const rows = Math.ceil(files.length / cols);
const html = `<!doctype html><meta charset="utf-8"><style>
html,body{margin:0;background:#15171a;color:#e8e6df;font:12px/1.2 -apple-system,sans-serif}
.g{display:grid;grid-template-columns:repeat(${cols},${cell}px);gap:2px;width:${cols * cell + (cols - 1) * 2}px}
.c{position:relative;width:${cell}px}
.c img{display:block;width:${cell}px;height:${cell}px;object-fit:cover}
.c span{position:absolute;left:4px;top:3px;padding:1px 5px;background:rgba(0,0,0,.6);border-radius:3px}
</style><div class="g">${files
  .map((f) => {
    const b64 = fs.readFileSync(f).toString('base64');
    const label = path.basename(f).replace(/\.(png|jpe?g)$/i, '');
    const mime = /\.jpe?g$/i.test(f) ? 'image/jpeg' : 'image/png';
    return `<div class="c"><img src="data:${mime};base64,${b64}"><span>${label}</span></div>`;
  })
  .join('')}</div>`;
const browser = await chromium.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  args: ['--use-gl=angle', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
});
const page = await browser.newPage({ viewport: { width: cols * cell + (cols - 1) * 2, height: rows * cell + (rows - 1) * 2 }, deviceScaleFactor: 1 });
await page.setContent(html, { waitUntil: 'load' });
await page.waitForTimeout(150);
await page.screenshot({ path: out });
console.log('sheet', out, files.length, 'cells', cols, 'x', rows);
await browser.close();
