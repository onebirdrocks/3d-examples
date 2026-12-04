// 临时工具：检查伸缩节的套叠关系（相邻节不能脱开）。交付前随 .tmp-wildlands 删除。
import { chromium } from 'playwright-core';

const browser = await chromium.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  args: ['--use-gl=angle', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
});
const page = await browser.newPage({ viewport: { width: 600, height: 400 } });
await page.goto('http://localhost:5173/.tmp-wildlands/staff-view.html', { waitUntil: 'load' });
await page.waitForFunction(() => window.__staff && window.__staff.ready, null, { timeout: 30000 });
const folds = [];
for (let i = 0; i <= 40; i++) folds.push(i / 40);
const rows = await page.evaluate((f) => window.__staff.probe(f), folds);
let bad = 0;
for (const r of rows) {
  // 顺序：0=杖尾节 1=握点外壳 2=中节 3=杖尖节；每节区间 [a,b]（局部 z）
  const butt = [r.s0a, r.s0b];
  const hub = [r.s1a, r.s1b];
  const mid = [r.s2a, r.s2b];
  const tip = [r.s3a, r.s3b];
  // 杖尾节的前端要插进握点外壳里（不能悬空）
  const okButt = butt[1] >= hub[0] - 1e-6;
  // 中节的后端要留在握点外壳里
  const okMid = mid[0] >= hub[0] - 1e-6 && mid[0] <= hub[1] + 1e-6;
  // 杖尖节的后端要么藏在外壳里，要么藏在中节里
  const inHub = tip[0] >= hub[0] - 1e-6 && tip[0] <= hub[1] + 1e-6;
  const inMid = tip[0] >= mid[0] - 1e-6 && tip[0] <= mid[1] + 1e-6;
  const okTip = inHub || inMid;
  // 露出外壳的中节部分要被中节以外的东西盖住：外壳顶以上的中节应由杖尖节以外的部分遮住
  const okCover = tip[0] <= mid[1] + 1e-6;
  if (!okButt || !okMid || !okTip || !okCover) {
    bad++;
    console.log('BAD', JSON.stringify(r), { okButt, okMid, okTip, okCover });
  }
}
console.log(bad === 0 ? `OK 全部 ${rows.length} 个采样点套叠正常` : `FAIL ${bad} 个采样点脱开`);
console.log('sample', JSON.stringify(rows[0]), JSON.stringify(rows[10]), JSON.stringify(rows[20]), JSON.stringify(rows[40]));
await browser.close();
