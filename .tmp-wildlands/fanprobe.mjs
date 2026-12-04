// 临时工具：量一下收纳态里垂片、扇面束、支撑肋的前后位置（z）。交付前随 .tmp-wildlands 删除。
// 用法：node .tmp-wildlands/fanprobe.mjs [deploy] [推进秒数]
import { chromium } from 'playwright-core';

const deploy = Number(process.argv[2] ?? 0);
const advance = Number(process.argv[3] ?? 1.5);

const browser = await chromium.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  args: ['--use-gl=angle', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
});
const page = await browser.newPage({ viewport: { width: 800, height: 800 } });
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
page.on('console', (m) => {
  if (m.type() === 'error') errors.push(m.text());
});
await page.routeWebSocket(/.*/, () => {});
await page.goto('http://localhost:5173/.tmp-wildlands/viewer.html?subject=parts&only=body,cloak', { waitUntil: 'load' });
await page.waitForFunction(() => window.__viewer && window.__viewer.ready, null, { timeout: 30000 });
await page.evaluate((p) => window.__viewer.set(p), { pose: 'rest', deploy });
await page.evaluate((s) => window.__viewer.advance(s), advance);
const out = await page.evaluate(() => {
  const THREE = window.__THREE;
  const root = window.__viewer.root;
  const res = [];
  root.traverse((o) => {
    if (!o.isMesh || !o.geometry || !o.geometry.getAttribute('position')) return;
    const pos = o.geometry.getAttribute('position');
    if (pos.count < 100) return;
    const bands = [
      [1.3, 1.4],
      [1.15, 1.25],
      [1.02, 1.12],
      [0.84, 0.95],
    ];
    const rows = [];
    for (const [y0, y1] of bands) {
      let minZ = 1e9;
      let maxZ = -1e9;
      let n = 0;
      let minX = 1e9;
      let maxX = -1e9;
      for (let i = 0; i < pos.count; i++) {
        const y = pos.getY(i);
        if (y < y0 || y >= y1) continue;
        const z = pos.getZ(i);
        minZ = Math.min(minZ, z);
        maxZ = Math.max(maxZ, z);
        minX = Math.min(minX, pos.getX(i));
        maxX = Math.max(maxX, pos.getX(i));
        n++;
      }
      rows.push({ y: `${y0}-${y1}`, n, z: n ? [+minZ.toFixed(4), +maxZ.toFixed(4)] : null, x: n ? [+minX.toFixed(3), +maxX.toFixed(3)] : null });
    }
    res.push({ verts: pos.count, material: o.material?.name ?? o.material?.type, rows });
  });
  // 膜面外层在几行上的横截面（左侧第 0–8 列）
  const mem = [];
  root.traverse((o) => {
    if (!o.isMesh || !o.geometry || o.geometry.getAttribute('position')?.count !== 1176) return;
    const pos = o.geometry.getAttribute('position');
    const COLS = 17;
    for (const r of [3, 5, 7, 8]) {
      const row = [];
      for (let c = 0; c <= 8; c++) {
        const i = r * COLS + c;
        row.push([+pos.getX(i).toFixed(3), +pos.getY(i).toFixed(3), +pos.getZ(i).toFixed(4)]);
      }
      mem.push({ r, row });
    }
  });
  // 垂片外层（10 行 × 9 列）的 z，以及同一高度上各根肋最靠外的 z
  const drape = [];
  const ribAt = [];
  root.traverse((o) => {
    if (!o.isMesh || !o.geometry) return;
    const pos = o.geometry.getAttribute('position');
    if (pos.count === 428) {
      for (let r = 0; r < 10; r++) {
        const row = [];
        for (let c = 0; c < 13; c++) {
          const i = r * 13 + c;
          row.push([+pos.getX(i).toFixed(3), +pos.getY(i).toFixed(3), +pos.getZ(i).toFixed(3)]);
        }
        drape.push(row);
      }
    }
    if (pos.count === 430) {
      for (let k = 0; k < 10; k++) {
        const pts = [];
        for (let j = 0; j < 7; j++) {
          const i = k * 43 + j * 6;
          let mz = 1e9;
          for (let n = 0; n < 6; n++) mz = Math.min(mz, pos.getZ(i + n));
          pts.push([+pos.getX(i).toFixed(3), +pos.getY(i).toFixed(3), +mz.toFixed(3)]);
        }
        ribAt.push(pts);
      }
    }
  });
  const caps = (window.__cloakCaps ?? []).map((c) => ({ a: [c.ax, c.ay, c.az].map((n) => +n.toFixed(3)), b: [c.bx, c.by, c.bz].map((n) => +n.toFixed(3)), r: +c.r.toFixed(4) }));
  // 垂片外层每个顶点附近（xy 平面 3 cm 内）最靠外的肋：间隙 = 肋 z − 垂片 z（负数 = 肋从垂片前面透出）
  const clear = [];
  const allRib = ribAt.flat();
  for (let r = 0; r < drape.length; r++) {
    const row = [];
    for (const [x, y, z] of drape[r]) {
      let best = null;
      for (const [rx, ry, rz] of allRib) {
        if (Math.hypot(rx - x, ry - y) > 0.03) continue;
        if (best === null || rz < best) best = rz;
      }
      row.push(best === null ? null : +(best - z).toFixed(3));
    }
    clear.push(row);
  }
  return { res, mem, caps, drape, ribAt, clear };
});
for (const m of out.res) {
  console.log(`mesh verts=${m.verts} mat=${m.material}`);
  for (const r of m.rows) console.log('  ', JSON.stringify(r));
}
console.log('drape rows (x,y,z)');
for (const row of out.drape) console.log('  ', row.map((p) => p.join(',')).join(' | '));
console.log('clearance rib−drape per drape vertex (null = no rib within 3 cm)');
for (const row of out.clear) console.log('  ', row.map((v) => (v === null ? '  .  ' : v.toFixed(3))).join(' | '));
console.log('ribs (x,y,zmin)');
for (const rib of out.ribAt) console.log('  ', rib.map((p) => p.join(',')).join(' | '));
if (process.env.NOCAPS) { console.log('capsules', out.caps.length); }
for (const c of out.caps) console.log('   ', JSON.stringify(c));
for (const m of out.mem) {
  console.log('membrane row', m.r);
  for (const c of m.row) console.log('   ', JSON.stringify(c));
}
console.log('errors', errors.length, errors.slice(0, 5));
await browser.close();
