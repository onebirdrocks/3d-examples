import { GRID_N, GRID_STEP, WORLD_HALF, WORLD_SIZE } from '../config';
import type { TerrainHandle } from './terrain';
import { heights } from './terrain';
import { waterHeightAt } from './water';

/**
 * 俯视地图底图：直接用高度场与地表类型绘制（不是截图），带山体阴影与等高线。
 * 传入 UI 的 setMapImage，地图范围即整个世界。
 */
export function buildMapImage(terrain: TerrainHandle, size = 512): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) return canvas;
  const img = ctx.createImageData(size, size);
  const data = img.data;
  const biome = terrain.biomeTexture.image.data as Uint8Array;
  const aux = terrain.auxTexture.image.data as Uint8Array;
  const N = GRID_N;

  const hAt = (gx: number, gz: number): number => heights[Math.max(0, Math.min(N - 1, gz)) * N + Math.max(0, Math.min(N - 1, gx))];

  // 光从西北上方照来
  const lx = -0.55;
  const ly = 0.62;
  const lz = -0.55;

  for (let py = 0; py < size; py++) {
    const z = -WORLD_HALF + ((py + 0.5) / size) * WORLD_SIZE;
    const fz = (z + WORLD_HALF) / GRID_STEP;
    const gz = Math.round(fz);
    for (let px = 0; px < size; px++) {
      const x = -WORLD_HALF + ((px + 0.5) / size) * WORLD_SIZE;
      const fx = (x + WORLD_HALF) / GRID_STEP;
      const gx = Math.round(fx);
      const h = hAt(gx, gz);
      const o = (gz * N + gx) * 4;
      const grass = biome[o] / 255;
      const sand = biome[o + 1] / 255;
      const rock = biome[o + 2] / 255;
      const forest = biome[o + 3] / 255;
      const snow = aux[o] / 255;
      const lush = aux[o + 3] / 255;

      // 山体阴影
      const nx = hAt(gx - 1, gz) - hAt(gx + 1, gz);
      const nz = hAt(gx, gz - 1) - hAt(gx, gz + 1);
      const ny = 2 * GRID_STEP;
      const inv = 1 / Math.hypot(nx, ny, nz);
      const shade = Math.max(0, nx * inv * lx + ny * inv * ly + nz * inv * lz);
      const k = 0.5 + shade * 0.95;

      let r = 96 + (142 - 96) * lush;
      let g = 142 + (178 - 142) * lush;
      let b = 74 + (92 - 74) * lush;
      // 森林
      r += (52 - r) * forest * 0.85;
      g += (96 - g) * forest * 0.85;
      b += (62 - b) * forest * 0.85;
      // 岩石
      r += (134 - r) * rock;
      g += (126 - g) * rock;
      b += (114 - b) * rock;
      // 雪
      r += (232 - r) * snow;
      g += (238 - g) * snow;
      b += (242 - b) * snow;
      // 沙
      r += (203 - r) * sand;
      g += (188 - g) * sand;
      b += (142 - b) * sand;
      void grass;

      const water = waterHeightAt(x, z);
      let contour = 1;
      if (water > h) {
        const depth = water - h;
        const t = Math.min(1, depth / 6);
        r = 96 + (34 - 96) * t;
        g = 156 + (78 - 156) * t;
        b = 172 + (108 - 172) * t;
        // 岸线
        if (depth < 0.5) {
          r += 30;
          g += 26;
          b += 18;
        }
      } else {
        const m = ((h % 20) + 20) % 20;
        if (m < 1.1 && h > 2) contour = 0.86;
        if (water - h > -0.5) {
          r += (203 - r) * 0.5;
          g += (188 - g) * 0.5;
          b += (142 - b) * 0.5;
        }
      }
      const p = (py * size + px) * 4;
      data[p] = Math.min(255, r * k * contour);
      data[p + 1] = Math.min(255, g * k * contour);
      data[p + 2] = Math.min(255, b * k * contour);
      data[p + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);

  // 轻微的暗角，让地图边缘沉入界面
  const grad = ctx.createRadialGradient(size / 2, size / 2, size * 0.42, size / 2, size / 2, size * 0.74);
  grad.addColorStop(0, 'rgba(8,12,18,0)');
  grad.addColorStop(1, 'rgba(8,12,18,0.5)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, size, size);
  return canvas;
}
