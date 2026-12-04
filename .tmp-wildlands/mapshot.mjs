// 临时工具：画一张高分辨率全图（地形高度场 + 生物群系 + 地标 + 玩家位置）。
// 用法：node .tmp-wildlands/mapshot.mjs [size] [outPng]
import { chromium } from 'playwright-core';
import { writeFileSync } from 'node:fs';

const size = Number(process.argv[2] ?? 2048);
const out = process.argv[3] ?? 'docs/wildlands-map.png';

const browser = await chromium.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  args: ['--use-gl=angle', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
});
const page = await browser.newPage({ viewport: { width: 1400, height: 1000 }, deviceScaleFactor: 1 });
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
page.on('console', (m) => {
  if (m.type() === 'error') errors.push(m.text());
});
await page.routeWebSocket(/.*/, () => {});
await page.goto('http://localhost:5173/wildlands.html?autostart&nointro&nosave&quality=high', { waitUntil: 'load' });
await page.waitForFunction(
  () => window.__wildlands && window.__wildlands.state().mode === 'play' && !window.__wildlands.state().cinematic,
  null,
  { timeout: 90000 },
);

const dataUrl = await page.evaluate(async (S) => {
  const cfg = await import('/src/wildlands/config.ts');
  const terr = await import('/src/wildlands/world/terrain.ts');
  const mapMod = await import('/src/wildlands/world/mapimage.ts');
  const g = window.__wildlands;

  // 用游戏自己的高度场与生物群系贴图画底图（和游戏内 M 键地图同一套数据）
  const handle = terr.createTerrain();
  const base = mapMod.buildMapImage(handle, S);
  handle.dispose();

  const cv = document.createElement('canvas');
  cv.width = S;
  cv.height = S;
  const ctx = cv.getContext('2d');
  ctx.drawImage(base, 0, 0, S, S);

  const HALF = cfg.WORLD_HALF;
  const WSZ = cfg.WORLD_SIZE;
  const toPx = (x, z) => [((x + HALF) / WSZ) * S, ((z + HALF) / WSZ) * S];
  const scale = S / WSZ;

  // 地名（按 config.LANDMARK）
  const L = cfg.LANDMARK;
  const places = [
    { x: L.start.x, z: L.start.z, name: '初始高地', sub: '苏醒的悬崖' },
    { x: L.meadow.x, z: L.meadow.z, name: '风之草原' },
    { x: L.forest.x, z: L.forest.z, name: '古老森林' },
    { x: L.lake.x, z: L.lake.z, name: '镜湖' },
    { x: L.islet.x, z: L.islet.z, name: '湖心岛' },
    { x: L.waterfall.topX, z: L.waterfall.topZ, name: '风瀑' },
    { x: L.earth.x, z: L.earth.z, name: '大地遗迹' },
    { x: L.windMesa.x, z: L.windMesa.z, name: '风蚀台' },
    { x: L.launchRidge.x, z: L.launchRidge.z, name: '起飞山脊' },
    { x: L.temple.x, z: L.temple.z, name: '风之神庙' },
  ];
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const markers = g.quest.markers;
  for (const p of places) {
    const [x, y] = toPx(p.x, p.z);
    // 同名地标上也有任务标记（风蚀台 / 湖心岛）：把地名让到标记左边，标记名留在下面
    const near = markers.some((m) => Math.hypot(m.x - p.x, m.z - p.z) < 30);
    const tx = near ? x - S / 11 : x;
    const ty = y;
    ctx.font = `600 ${Math.round(S / 46)}px "PingFang SC", "Noto Sans CJK SC", sans-serif`;
    ctx.lineWidth = Math.max(2, S / 420);
    ctx.strokeStyle = 'rgba(10,14,20,0.85)';
    ctx.strokeText(p.name, tx, ty);
    ctx.fillStyle = 'rgba(248,244,232,0.96)';
    ctx.fillText(p.name, tx, ty);
    if (p.sub) {
      ctx.font = `400 ${Math.round(S / 78)}px "PingFang SC", "Noto Sans CJK SC", sans-serif`;
      ctx.strokeText(p.sub, tx, ty + S / 38);
      ctx.fillStyle = 'rgba(224,216,196,0.9)';
      ctx.fillText(p.sub, tx, ty + S / 38);
    }
  }

  // 任务标记（晶石 / 神庙 / 符文石……）
  const MARK = { crystal: '#7fe0d0', temple: '#f2c46d', trial: '#7fb6ff', landmark: '#efe6d2' };
  for (const m of markers) {
    const [x, y] = toPx(m.x, m.z);
    const r = Math.max(5, S / 150);
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fillStyle = MARK[m.kind] ?? '#efe6d2';
    ctx.globalAlpha = m.collected ? 0.35 : 1;
    ctx.fill();
    ctx.globalAlpha = 1;
    ctx.lineWidth = Math.max(2, S / 640);
    ctx.strokeStyle = 'rgba(12,16,22,0.9)';
    ctx.stroke();
    if (m.kind === 'crystal') {
      // 晶石名放在标记下方，免得和同位置的地名叠字
      ctx.font = `600 ${Math.round(S / 62)}px "PingFang SC", "Noto Sans CJK SC", sans-serif`;
      ctx.strokeStyle = 'rgba(10,14,20,0.85)';
      ctx.strokeText(m.label, x, y + r * 2.4);
      ctx.fillStyle = '#bff2e8';
      ctx.fillText(m.label, x, y + r * 2.4);
    }
  }

  // 玩家位置与朝向
  const p = g.player.position;
  const [px, py] = toPx(p.x, p.z);
  const yaw = g.player.yaw;
  ctx.save();
  ctx.translate(px, py);
  ctx.rotate(-yaw);
  ctx.beginPath();
  ctx.moveTo(0, -S / 74);
  ctx.lineTo(S / 128, S / 96);
  ctx.lineTo(0, S / 150);
  ctx.lineTo(-S / 128, S / 96);
  ctx.closePath();
  ctx.fillStyle = '#ffd166';
  ctx.fill();
  ctx.lineWidth = Math.max(2, S / 640);
  ctx.strokeStyle = 'rgba(12,16,22,0.9)';
  ctx.stroke();
  ctx.restore();

  // 指北针
  const nx = S - S / 22;
  const ny = S / 22;
  ctx.save();
  ctx.translate(nx, ny);
  ctx.beginPath();
  ctx.moveTo(0, -S / 40);
  ctx.lineTo(S / 90, 0);
  ctx.lineTo(0, S / 40);
  ctx.lineTo(-S / 90, 0);
  ctx.closePath();
  ctx.fillStyle = 'rgba(248,244,232,0.9)';
  ctx.fill();
  ctx.restore();
  ctx.font = `600 ${Math.round(S / 60)}px system-ui, sans-serif`;
  ctx.textAlign = 'center';
  ctx.fillStyle = 'rgba(248,244,232,0.95)';
  ctx.fillText('N', nx, ny + S / 26);

  // 标题与比例尺
  ctx.textAlign = 'left';
  ctx.font = `700 ${Math.round(S / 46)}px "PingFang SC", "Noto Sans CJK SC", sans-serif`;
  ctx.fillStyle = 'rgba(248,244,232,0.96)';
  ctx.fillText('荒野之境 · 风之回响', S / 34, S / 30);
  ctx.font = `400 ${Math.round(S / 78)}px "PingFang SC", "Noto Sans CJK SC", sans-serif`;
  ctx.fillStyle = 'rgba(220,212,192,0.9)';
  ctx.fillText(`Wildlands: Echoes of the Wind · ${WSZ} × ${WSZ} m`, S / 34, S / 30 + S / 34);

  const barM = 200;
  const barPx = barM * scale;
  const bx = S / 34;
  const by = S - S / 22;
  ctx.strokeStyle = 'rgba(248,244,232,0.95)';
  ctx.lineWidth = Math.max(2, S / 640);
  ctx.beginPath();
  ctx.moveTo(bx, by);
  ctx.lineTo(bx + barPx, by);
  ctx.moveTo(bx, by - S / 150);
  ctx.lineTo(bx, by + S / 150);
  ctx.moveTo(bx + barPx, by - S / 150);
  ctx.lineTo(bx + barPx, by + S / 150);
  ctx.stroke();
  ctx.font = `400 ${Math.round(S / 78)}px system-ui, sans-serif`;
  ctx.fillStyle = 'rgba(248,244,232,0.95)';
  ctx.fillText(`${barM} m`, bx + barPx / 2, by - S / 56);

  return cv.toDataURL('image/png');
}, size);

writeFileSync(out, Buffer.from(dataUrl.split(',')[1], 'base64'));
console.log('wrote', out, 'errors', errors.length, errors.slice(0, 3));

// 游戏内 M 键地图实拍
await page.keyboard.press('m');
await page.waitForTimeout(700);
await page.screenshot({ path: 'docs/wildlands-map-ingame.png' });
console.log('wrote docs/wildlands-map-ingame.png');
await browser.close();
