// 临时工具：从某个机位沿若干像素发射射线，报告第一个命中的网格、命中点与该三角形的顶点色。
// 用法：node hitscan.mjs "yaw:pitch:dist:ty[:tz[:tx]]" px,py px,py ...   （像素坐标基于 1100x1100 的截图）
import { chromium } from 'playwright-core';
const [cam, ...pts] = process.argv.slice(2);
const only = process.env.ONLY ?? 'body,cloak';
const browser = await chromium.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  args: ['--use-gl=angle', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
});
const page = await browser.newPage({ viewport: { width: 1100, height: 1100 } });
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
await page.routeWebSocket(/.*/, () => {});
await page.goto(`http://localhost:5173/.tmp-wildlands/viewer.html?subject=parts&only=${only}`, { waitUntil: 'load' });
await page.waitForFunction(() => window.__viewer && window.__viewer.ready, null, { timeout: 30000 });
await page.evaluate((a) => window.__viewer.set({ pose: 'rest', armsOut: a }), Number(process.env.ARMS ?? 0));
await page.evaluate(() => window.__viewer.advance(1.0));
const out = await page.evaluate(({ cam, pts }) => {
  const THREE = window.__THREE;
  const [yaw, pitch, dist, ty, tz = 0, tx = 0] = cam.split(':').map(Number);
  const y = (yaw * Math.PI) / 180;
  const p = (pitch * Math.PI) / 180;
  const target = new THREE.Vector3(tx, ty, tz);
  const camera = new THREE.PerspectiveCamera(28, 1, 0.05, 200);
  camera.position.set(target.x + Math.sin(y) * Math.cos(p) * dist, target.y + Math.sin(p) * dist, target.z + Math.cos(y) * Math.cos(p) * dist);
  camera.lookAt(target);
  camera.updateMatrixWorld(true);
  const ray = new THREE.Raycaster();
  const meshes = [];
  window.__viewer.root.traverse((o) => {
    if (o.isMesh && o.visible && o.geometry?.getAttribute('position')) meshes.push(o);
  });
  const res = [];
  for (const s of pts) {
    const [px, py] = s.split(',').map(Number);
    ray.setFromCamera(new THREE.Vector2((px / 1100) * 2 - 1, -((py / 1100) * 2 - 1)), camera);
    const hits = ray.intersectObjects(meshes, false);
    const row = [];
    for (const h of hits.slice(0, Number(new URLSearchParams(location.search).get("n") || 8))) {
      const g = h.object.geometry;
      const col = g.getAttribute('color');
      let c = null;
      if (col && h.face) {
        const acc = [0, 0, 0];
        for (const i of [h.face.a, h.face.b, h.face.c]) { acc[0] += col.getX(i); acc[1] += col.getY(i); acc[2] += col.getZ(i); }
        c = acc.map((v) => +(v / 3).toFixed(3));
      }
      row.push({
        verts: g.getAttribute('position').count,
        mat: h.object.material?.name || h.object.material?.type,
        d: +h.distance.toFixed(4),
        p: [h.point.x, h.point.y, h.point.z].map((v) => +v.toFixed(4)),
        n: h.face ? [h.face.normal.x, h.face.normal.y, h.face.normal.z].map((v) => +v.toFixed(2)) : null,
        color: c,
        skinned: !!h.object.isSkinnedMesh,
      });
    }
    res.push({ px: s, hits: row });
  }
  return res;
}, { cam, pts });
for (const r of out) {
  console.log('pixel', r.px);
  for (const h of r.hits) console.log('   ', JSON.stringify(h));
}
console.log('errors', errors.length, errors.slice(0, 3));
await browser.close();
