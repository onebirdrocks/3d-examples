import { chromium } from 'playwright-core';
const browser = await chromium.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  args: ['--use-gl=angle', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
});
const page = await browser.newPage({ viewport: { width: 600, height: 600 } });
const logs = [];
page.on('console', (m) => logs.push(m.type() + ': ' + m.text().slice(0, 200)));
page.on('framenavigated', (f) => { if (f === page.mainFrame()) logs.push('NAV: ' + f.url()); });
page.on('load', () => logs.push('LOAD'));
await page.goto('http://localhost:5173/.tmp-wildlands/viewer.html?subject=anim', { waitUntil: 'load' });
await page.waitForFunction(() => window.__viewer && window.__viewer.ready, null, { timeout: 30000 });
console.log('override:', await page.evaluate(() => String(Location.prototype.reload).slice(0, 80)));
await page.evaluate(() => window.__viewer.set({ state: 'fall', vy: -18 }));
for (let i = 0; i < 8; i++) {
  try {
    await page.evaluate(() => window.__viewer.advance(0.3));
    const st = await page.evaluate(() => ({ origin: Math.round(performance.timeOrigin), t: Math.round(performance.now()) }));
    console.log(i, JSON.stringify(st));
  } catch (e) {
    console.log(i, 'ERR', String(e).slice(0, 120));
  }
  await page.waitForTimeout(700);
}
console.log(logs.filter((l) => /NAV|LOAD|warn|error/i.test(l)).slice(0, 30).join('\n'));
await browser.close();
