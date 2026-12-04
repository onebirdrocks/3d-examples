// 临时工具：从给定起点沿给定方向发射射线，报告前两个命中的位置与顶点色（用来量身体表面）。
// 用法：node surfprobe.mjs ox,oy,oz,dx,dy,dz ...   环境变量 ARMS（默认 0）
import { chromium } from 'playwright-core';
const pts = process.argv.slice(2);
const only = process.env.ONLY ?? 'body';
const browser = await chromium.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  args: ['--use-gl=angle', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
});
const page = await browser.newPage({ viewport: { width: 800, height: 800 } });
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
await page.routeWebSocket(/.*/, () => {});
await page.goto(`http://localhost:5173/.tmp-wildlands/viewer.html?subject=parts&only=${only}`, { waitUntil: 'load' });
await page.waitForFunction(() => window.__viewer && window.__viewer.ready, null, { timeout: 30000 });
await page.evaluate((a) => window.__viewer.set({ pose: 'rest', armsOut: a }), Number(process.env.ARMS ?? 0));
await page.evaluate(() => window.__viewer.advance(1.0));
const out = await page.evaluate((pts) => {
  const THREE = window.__THREE;
  const ray = new THREE.Raycaster();
  const meshes = [];
  window.__viewer.root.traverse((o) => {
    if (o.isMesh && o.visible && o.material?.type === 'MeshToonMaterial' && o.geometry?.getAttribute('position')) meshes.push(o);
  });
  const res = [];
  for (const s of pts) {
    const v = s.split(',').map(Number);
    ray.set(new THREE.Vector3(v[0], v[1], v[2]), new THREE.Vector3(v[3], v[4], v[5]).normalize());
    const hits = ray.intersectObjects(meshes, false);
    const row = [];
    for (const h of hits.slice(0, 2)) {
      const g = h.object.geometry;
      const col = g.getAttribute('color');
      let c = null;
      if (col && h.face) {
        const acc = [0, 0, 0];
        for (const i of [h.face.a, h.face.b, h.face.c]) { acc[0] += col.getX(i); acc[1] += col.getY(i); acc[2] += col.getZ(i); }
        c = acc.map((x) => +(x / 3).toFixed(3));
      }
      row.push({ p: [h.point.x, h.point.y, h.point.z].map((x) => +x.toFixed(4)), color: c });
    }
    res.push({ s, row });
  }
  return res;
}, pts);
for (const r of out) console.log(r.s.padEnd(34), r.row.map((h) => `${h.p.join(',')} ${JSON.stringify(h.color)}`).join('  |  '));
console.log('errors', errors.length, errors.slice(0, 3));
await browser.close();
