import * as THREE from 'three';
import { mergeGeometries, mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';
import { LANDMARK, PRESSURE_PLATES, WATER_TRIAL, WIND_TRIAL, EARTH_TRIAL, WORLD_HALF } from '../config';
import { clamp, makeRng, smoothstep } from '../core/math';
import { Noise2D } from '../core/noise';
import type { QualityLevel } from '../types';
import { riverAt, type RiverHit } from './hydrology';
import { injectAtmo, type AoStamp } from './atmosphere';
import { U } from './shared';
import { forestMask, heightAt, mountainMask, slopeAt } from './terrain';

/**
 * 树木、灌木与装饰岩石。
 *
 * 树按 125 米网格分块，每块每种树是一个 InstancedMesh，并带近/远两套几何体（LOD）。
 * 视锥裁剪按块生效，远处切换到简化几何体，所以上千棵树也只有几十个 draw call。
 * 近档使用树皮与树冠细节贴图。最近的阔叶树额外按树种合批绘制叶缘，和树身共用风场与时间。
 */

export interface FloraHandle {
  group: THREE.Group;
  /** 树的数量。 */
  readonly treeCount: number;
  /** 灌木位置（火焰系统把它们当作可燃物）。 */
  readonly bushes: ReadonlyArray<{ x: number; z: number; r: number }>;
  /** 树、灌木、岩石在地面上的接触遮蔽范围（烘焙进全局遮蔽贴图）。 */
  readonly stamps: ReadonlyArray<AoStamp>;
  update(camPos: THREE.Vector3): void;
  /** 把某处的树与灌木烧焦。 */
  charAt(x: number, z: number, radius: number): void;
  /** 还原所有被烧焦的树（重新开始时用）。 */
  resetChar(): void;
  dispose(): void;
}

const CELL = 125;
const CELLS = (WORLD_HALF * 2) / CELL; // 8
const TREE_TYPES = 4;
const OAK = 0;
const PINE = 1;
const GIANT = 2;
const BIRCH = 3;

const noiseB = new Noise2D(31337);
const hit: RiverHit = { s: 0, d: 0, half: 0, surfY: 0, tx: 0, tz: 0 };
/** 各类树在地面上的遮蔽半径与强度（顺序同 OAK / PINE / GIANT / BIRCH）。 */
const TREE_AO: ReadonlyArray<readonly [number, number]> = [
  [3.2, 0.5],
  [2.3, 0.5],
  [5.2, 0.55],
  [1.9, 0.42],
];

function blobGeo(radius: number, detail: number, rng: () => number, dark: THREE.Color, light: THREE.Color, squash = 0.8, leafDetail = false): THREE.BufferGeometry {
  let g: THREE.BufferGeometry = new THREE.IcosahedronGeometry(radius, detail);
  const p = g.getAttribute('position') as THREE.BufferAttribute;
  const col = new Float32Array(p.count * 3);
  const s1 = rng() * 10;
  const s2 = rng() * 10;
  const s3 = rng() * 10;
  const c = new THREE.Color();
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i);
    const y = p.getY(i);
    const z = p.getZ(i);
    const lobes = leafDetail ? 0.07 * Math.sin(x * 6 / radius + s3) * Math.cos(y * 6 / radius - z * 3 / radius + s2) : 0;
    const n = 1 + 0.16 * Math.sin((x * 3.1) / radius + s1) * Math.cos((z * 2.7) / radius + s2) + 0.1 * Math.sin((y * 4.1) / radius + s3) + lobes;
    p.setXYZ(i, x * n, y * squash * n, z * n);
    const t = clamp((y / radius) * 0.5 + 0.5, 0, 1);
    c.copy(dark).lerp(light, clamp(t * t * 0.9 + (n - 0.95) * 0.6, 0, 1));
    col[i * 3] = c.r;
    col[i * 3 + 1] = c.g;
    col[i * 3 + 2] = c.b;
  }
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  // 合并重复顶点后重算法线：位移后的树冠才有柔和的明暗过渡
  g.deleteAttribute('uv');
  g.deleteAttribute('normal');
  g = mergeVertices(g, 1e-3);
  g.computeVertexNormals();
  if (leafDetail) {
    const flat = g.toNonIndexed();
    g.dispose();
    g = flat;
    const points = g.getAttribute('position');
    const surface = new Float32Array(points.count * 3);
    const periods = Math.max(2, Math.round(2 * Math.PI * radius / 1.22));
    for (let i = 0; i < points.count; i += 3) {
      const u: number[] = [];
      for (let j = 0; j < 3; j++) {
        const x = points.getX(i + j), y = points.getY(i + j) / squash, z = points.getZ(i + j);
        u.push(Math.atan2(z, x) / (2 * Math.PI));
        surface[(i + j) * 3 + 1] = Math.atan2(y, Math.hypot(x, z)) * radius * squash / 1.22;
        surface[(i + j) * 3 + 2] = 3;
      }
      // 经线接缝两侧向同一方向插值，纹理不会被拉过整个冠团。
      const wraps = Math.max(...u) - Math.min(...u) > 0.5;
      for (let j = 0; j < 3; j++) surface[(i + j) * 3] = (u[j] + (wraps && u[j] < 0 ? 1 : 0)) * periods;
    }
    g.setAttribute('aTreeSurface', new THREE.BufferAttribute(surface, 3));
  }
  return g;
}

function trunkGeo(rb: number, rt: number, h: number, rng: () => number, color: THREE.Color, bend: number, radial: number, rings: number, barkType = 0): THREE.BufferGeometry {
  const indexed = new THREE.CylinderGeometry(rt, rb, h, radial, rings, true);
  indexed.translate(0, h / 2, 0);
  const p = indexed.getAttribute('position') as THREE.BufferAttribute;
  const col = new Float32Array(p.count * 3);
  const bx = (rng() - 0.5) * 2 * bend;
  const bz = (rng() - 0.5) * 2 * bend;
  const uv = indexed.getAttribute('uv');
  const surface = barkType ? new Float32Array(p.count * 3) : null;
  const repeats = Math.max(1, Math.round(rb * 2 * Math.PI / 1.2));
  const c = new THREE.Color();
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i);
    const y = p.getY(i);
    const z = p.getZ(i);
    const t = y / h;
    const angle = Math.atan2(z, x);
    const ribs = Math.cos(5 * angle + 0.7 * t) * 0.6 + Math.cos(3 * angle - t) * 0.4;
    const flare = 1 + (0.6 + (barkType ? 0.44 * ribs : 0)) * Math.pow(1 - t, 6);
    p.setXYZ(i, x * flare + bx * t * t, y, z * flare + bz * t * t);
    c.copy(color).multiplyScalar(0.75 + 0.4 * t);
    col[i * 3] = c.r;
    col[i * 3 + 1] = c.g;
    col[i * 3 + 2] = c.b;
    if (surface) surface.set([uv.getX(i) * repeats, y / 1.55, barkType], i * 3);
  }
  if (surface) indexed.setAttribute('aTreeSurface', new THREE.BufferAttribute(surface, 3));
  indexed.setAttribute('color', new THREE.BufferAttribute(col, 3));
  indexed.computeVertexNormals();
  // 圆柱 UV 的首末顶点重合；统一接缝两侧的法线，树皮能绕树干连续受光。
  if (surface) {
    const normals = indexed.getAttribute('normal');
    const normal = new THREE.Vector3();
    for (let row = 0; row <= rings; row++) {
      const first = row * (radial + 1), last = first + radial;
      normal.set(normals.getX(first) + normals.getX(last), normals.getY(first) + normals.getY(last), normals.getZ(first) + normals.getZ(last)).normalize();
      normals.setXYZ(first, normal.x, normal.y, normal.z);
      normals.setXYZ(last, normal.x, normal.y, normal.z);
    }
  }
  indexed.deleteAttribute('uv');
  return indexed.toNonIndexed();
}

function coneGeo(radius: number, height: number, y: number, radial: number, dark: THREE.Color, light: THREE.Color, boughs = false): THREE.BufferGeometry {
  const indexed = new THREE.ConeGeometry(radius, height, radial, boughs ? 2 : 1, false);
  indexed.translate(0, y + height / 2, 0);
  const p = indexed.getAttribute('position') as THREE.BufferAttribute;
  const col = new Float32Array(p.count * 3);
  const c = new THREE.Color();
  for (let i = 0; i < p.count; i++) {
    const t = clamp((p.getY(i) - y) / height, 0, 1);
    c.copy(dark).lerp(light, t);
    if (boughs) {
      const angle = Math.atan2(p.getZ(i), p.getX(i));
      const fan = 0.5 + 0.5 * Math.sin(7 * angle);
      const rim = (1 - t) ** 2;
      const taper = 1 + rim * (fan * 0.22 - 0.08);
      const sag = Math.min(1, Math.hypot(p.getX(i), p.getZ(i)) / radius);
      p.setXYZ(i, p.getX(i) * taper, p.getY(i) - sag * rim * fan * height * 0.13, p.getZ(i) * taper);
      c.multiplyScalar(0.88 + 0.22 * fan);
    }
    col[i * 3] = c.r;
    col[i * 3 + 1] = c.g;
    col[i * 3 + 2] = c.b;
  }
  indexed.setAttribute('color', new THREE.BufferAttribute(col, 3));
  indexed.computeVertexNormals();
  indexed.deleteAttribute('uv');
  if (boughs) indexed.rotateY(y * 0.53);
  return indexed.toNonIndexed();
}

function merged(parts: THREE.BufferGeometry[]): THREE.BufferGeometry {
  // 统一成非索引几何体后再合并
  const flat = parts.map((p) => (p.index ? p.toNonIndexed() : p));
  if (flat.some(p => p.hasAttribute('aTreeSurface'))) {
    for (const part of flat) {
      if (!part.hasAttribute('aTreeSurface')) part.setAttribute('aTreeSurface', new THREE.BufferAttribute(new Float32Array(part.getAttribute('position').count * 3), 3));
    }
  }
  const g = mergeGeometries(flat, false);
  for (const p of parts) p.dispose();
  for (const p of flat) p.dispose();
  g.computeBoundingSphere();
  g.computeBoundingBox();
  return g;
}

interface TreeGeo {
  near: THREE.BufferGeometry;
  far: THREE.BufferGeometry;
  detail?: THREE.BufferGeometry;
}

/** 从冠团实际表面长出少量折叠的叶簇，打散近景轮廓。每簇正反两面都能从林下看到。 */
function leafSprays(crown: THREE.BufferGeometry, radius: number, light: THREE.Color): THREE.BufferGeometry {
  const vertices = crown.getAttribute('position');
  const pos: number[] = [], colors: number[] = [];
  const anchor = new THREE.Vector3(), side = new THREE.Vector3(), out = new THREE.Vector3();
  const reach = Math.min(0.21, radius * 0.17);
  for (let i = 0; i < 7; i++) {
    const az = i * 2.39996 + radius;
    out.set(Math.cos(az), 0.5 * Math.sin(i * 1.7), Math.sin(az)).normalize();
    side.set(-Math.sin(az), 0, Math.cos(az));
    let best = -Infinity;
    for (let j = 0; j < vertices.count; j++) {
      const score = vertices.getX(j) * out.x + vertices.getY(j) * out.y + vertices.getZ(j) * out.z;
      if (score > best) { best = score; anchor.fromBufferAttribute(vertices, j); }
    }
    const root = anchor.clone().addScaledVector(out, -reach * 0.33);
    for (const spread of [-0.55, 0.55]) {
      const mid = anchor.clone().addScaledVector(out, reach * 0.32).addScaledVector(side, spread * reach * 0.46);
      const tip = anchor.clone().addScaledVector(out, reach * 0.95).addScaledVector(side, spread * reach);
      tip.y -= reach * 0.23;
      const l = mid.clone().addScaledVector(side, -reach * 0.22);
      const r = mid.clone().addScaledVector(side, reach * 0.22);
      l.y -= reach * 0.12;
      r.y -= reach * 0.12;
      const shape = [root, tip, l, root, r, tip];
      for (let k = 0; k < shape.length; k += 3) {
        // 薄片两面绕序相反，背光面的颜色更深。
        for (const back of [false, true]) {
          for (let v = 0; v < 3; v++) {
            const point = shape[k + (back ? 2 - v : v)];
            pos.push(point.x, point.y, point.z);
            const tint = (back ? 0.59 : 0.79) * (point === tip ? 1.15 : 1);
            colors.push(light.r * tint, light.g * tint, light.b * tint);
          }
        }
      }
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  g.computeVertexNormals();
  return g;
}

/** 横生的枝条接住偏离主干的树冠，玩家从下方也能读出树形。 */
function addCrowns(parts: THREE.BufferGeometry[], crowns: Array<[number, number, number, number]>, trunkH: number, rng: () => number, bark: THREE.Color, dark: THREE.Color, light: THREE.Color, squash: number, barkType = 1): THREE.BufferGeometry {
  const detail: THREE.BufferGeometry[] = [];
  const up = new THREE.Vector3(0, 1, 0);
  const trunk = parts[0].getAttribute('position');
  const tip = new THREE.Vector3();
  let tipCount = 0;
  for (let i = 0; i < trunk.count; i++) {
    if (Math.abs(trunk.getY(i) - trunkH) > 0.001) continue;
    tip.x += trunk.getX(i);
    tip.z += trunk.getZ(i);
    tipCount++;
  }
  tip.divideScalar(tipCount);
  for (const [x, y, z, radius] of crowns) {
    const crown = blobGeo(radius, 2, rng, dark, light, squash, true);
    const sprays = leafSprays(crown, radius, light);
    parts.push(crown.translate(x, y, z));
    detail.push(sprays.translate(x, y, z));
    if (Math.hypot(x, z) < radius * 0.48) continue;
    const baseY = Math.min(trunkH * 0.73, y - radius * 1.25);
    const base = tip.clone().multiplyScalar((baseY / trunkH) ** 2);
    base.y = baseY;
    const delta = new THREE.Vector3(x, y, z).sub(base);
    const branch = trunkGeo(radius * 0.065, radius * 0.028, delta.length(), () => 0.5, bark, 0, 5, 1, barkType);
    branch.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(up, delta.normalize()));
    branch.translate(base.x, base.y, base.z);
    parts.push(branch);
  }
  return merged(detail);
}

function buildOak(rng: () => number): TreeGeo {
  const bark = new THREE.Color('#7d6450');
  const dark = new THREE.Color('#2c6332');
  const light = new THREE.Color('#86b651');
  const parts = [trunkGeo(0.34, 0.2, 3.4, rng, bark, 0.35, 12, 4, 1)];
  const crowns: Array<[number, number, number, number]> = [
    [0, 4.9, 0, 2.1],
    [1.5, 4.2, 0.4, 1.5],
    [-1.3, 4.3, -0.6, 1.6],
    [0.3, 4.0, -1.5, 1.4],
    [-0.4, 5.9, 0.6, 1.5],
  ];
  const detail = addCrowns(parts, crowns, 3.4, rng, bark, dark, light, 0.8);
  const near = merged(parts);
  const farParts = [trunkGeo(0.34, 0.2, 3.4, rng, bark, 0.35, 5, 1)];
  const b1 = blobGeo(2.4, 1, rng, dark, light);
  b1.translate(0, 4.8, 0);
  const b2 = blobGeo(1.7, 1, rng, dark, light);
  b2.translate(0.2, 6.0, 0.2);
  farParts.push(b1, b2);
  return { near, far: merged(farParts), detail };
}

function buildPine(rng: () => number): TreeGeo {
  const bark = new THREE.Color('#6d5745');
  const dark = new THREE.Color('#1d4a31');
  const light = new THREE.Color('#4d8a4c');
  const parts = [trunkGeo(0.3, 0.1, 7.2, rng, bark, 0.15, 10, 4, 1)];
  const tiers: Array<[number, number, number]> = [
    [2.0, 2.8, 1.9],
    [1.6, 2.6, 3.9],
    [1.2, 2.4, 5.7],
    [0.75, 2.2, 7.3],
  ];
  for (const [r, h, y] of tiers) parts.push(coneGeo(r, h, y, 14, dark, light, true));
  const near = merged(parts);
  const farParts = [trunkGeo(0.3, 0.1, 7.2, rng, bark, 0.15, 5, 1), coneGeo(2.0, 4.4, 1.9, 6, dark, light), coneGeo(1.2, 4.2, 5.2, 6, dark, light)];
  return { near, far: merged(farParts) };
}

function buildGiant(rng: () => number): TreeGeo {
  const bark = new THREE.Color('#735c48');
  const dark = new THREE.Color('#25592d');
  const light = new THREE.Color('#74ab48');
  const parts = [trunkGeo(1.5, 0.75, 24, rng, bark, 0.8, 14, 6, 1)];
  const crowns: Array<[number, number, number, number]> = [
    [0, 26, 0, 5.2],
    [4.2, 23.5, 1.2, 3.8],
    [-4.0, 23.8, -1.6, 4.0],
    [1.0, 22.6, -4.4, 3.6],
    [-1.4, 22.8, 4.2, 3.7],
    [2.6, 28.6, -1.2, 3.2],
    [-2.4, 28.2, 1.6, 3.3],
    [0.4, 20.4, 2.6, 2.6],
  ];
  const detail = addCrowns(parts, crowns, 24, rng, bark, dark, light, 0.72);
  const near = merged(parts);
  const farParts = [trunkGeo(1.5, 0.75, 24, rng, bark, 0.8, 6, 2)];
  const b1 = blobGeo(6.4, 1, rng, dark, light, 0.7);
  b1.translate(0, 25.5, 0);
  const b2 = blobGeo(4.2, 1, rng, dark, light, 0.7);
  b2.translate(3.4, 22.6, 0.8);
  const b3 = blobGeo(4.2, 1, rng, dark, light, 0.7);
  b3.translate(-3.2, 23, -1.2);
  farParts.push(b1, b2, b3);
  return { near, far: merged(farParts), detail };
}

function buildBirch(rng: () => number): TreeGeo {
  const bark = new THREE.Color('#d9d3c6');
  const dark = new THREE.Color('#4f8f38');
  const light = new THREE.Color('#b4d062');
  const parts = [trunkGeo(0.17, 0.09, 5.6, rng, bark, 0.5, 9, 4, 2)];
  const crowns: Array<[number, number, number, number]> = [
    [0, 5.9, 0, 1.3],
    [0.8, 5.0, 0.3, 1.0],
    [-0.7, 5.2, -0.4, 1.05],
    [0.1, 6.9, 0.2, 0.95],
  ];
  const detail = addCrowns(parts, crowns, 5.6, rng, bark, dark, light, 0.9, 2);
  const near = merged(parts);
  const farParts = [trunkGeo(0.17, 0.09, 5.6, rng, bark, 0.5, 4, 1)];
  const b1 = blobGeo(1.6, 1, rng, dark, light, 0.95);
  b1.translate(0, 5.9, 0);
  farParts.push(b1);
  return { near, far: merged(farParts), detail };
}

function buildBush(rng: () => number): THREE.BufferGeometry {
  const dark = new THREE.Color('#2f6a34');
  const light = new THREE.Color('#7fae4c');
  const parts: THREE.BufferGeometry[] = [];
  const blobs: Array<[number, number, number, number]> = [
    [0, 0.55, 0, 0.75],
    [0.6, 0.42, 0.2, 0.55],
    [-0.5, 0.45, -0.3, 0.6],
  ];
  for (const [x, y, z, r] of blobs) {
    const b = blobGeo(r, 1, rng, dark, light, 0.78);
    b.translate(x, y, z);
    parts.push(b);
  }
  return merged(parts);
}

function buildRock(rng: () => number): THREE.BufferGeometry {
  const dark = new THREE.Color('#6e675d');
  const light = new THREE.Color('#a39a8a');
  const g = blobGeo(1, 1, rng, dark, light, 0.72);
  g.computeVertexNormals();
  g.computeBoundingSphere();
  return g;
}

const SWAY_PROJECT = /* glsl */ `
vec4 mvPosition = vec4(transformed, 1.0);
#ifdef USE_INSTANCING
  mvPosition = instanceMatrix * mvPosition;
  float hAbove = transformed.y * length(instanceMatrix[1].xyz);
  vec3 instPos = instanceMatrix[3].xyz;
  float phase = instPos.x * 0.07 + instPos.z * 0.05;
  float gust = sin(uTime * 0.9 + phase) * 0.5 + sin(uTime * 2.3 + phase * 1.7 + transformed.y * 0.3) * 0.25 + 0.6;
  mvPosition.xz += uWind.xy * uWind.z * gust * 0.0028 * hAbove * min(hAbove, 12.0);
  mvPosition.xyz += vec3(sin(uTime * 4.1 + transformed.x * 2.3 + phase), sin(uTime * 3.3 + transformed.y * 1.9), cos(uTime * 3.7 + transformed.z * 2.1 + phase)) * 0.018 * min(hAbove, 8.0);
#endif
mvPosition = modelViewMatrix * mvPosition;
gl_Position = projectionMatrix * mvPosition;
`;

/** 一个可平铺的细节图，R 为纵裂树皮，G 为白桦皮孔，B 为冠团中相叠的叶片。 */
function treeSurfaceTexture(): THREE.DataTexture {
  const size = 256;
  const data = new Uint8Array(size * size * 4);
  const tau = Math.PI * 2;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = x / size * tau, v = y / size * tau;
      const drift = 0.055 * Math.sin(v + 2 * u) + 0.028 * Math.sin(2 * v - 3 * u);
      const ridge = Math.cos(9 * (u + drift) + 0.92 * Math.sin(2 * u + v));
      const split = smoothstep(0.53, 0.97, ridge) * (0.58 + 0.42 * Math.cos(2 * v + 3 * u));
      const band = Math.sin(4 * u + Math.sin(v - u));
      const i = (y * size + x) * 4;
      const grain = 8 * Math.sin(31 * (u + drift) + v) + 7 * Math.cos(47 * u + 1.5 * Math.sin(4 * v));
      data[i] = Math.round(182 + 17 * band - 90 * split + grain);
      data[i + 1] = Math.round(189 + 6 * Math.sin(4 * v + Math.sin(u)));
      data[i + 2] = Math.round(159 + 12 * Math.sin(2 * u + Math.sin(v)) * Math.cos(3 * v));
      data[i + 3] = 255;
    }
  }
  const rng = makeRng(4113);
  for (let mark = 0; mark < 57; mark++) {
    const cx = Math.floor(rng() * size), cy = Math.floor(rng() * size);
    const w = 4 + rng() * 26, h = 1.3 + rng() * 2.1;
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -Math.ceil(w); dx <= w; dx++) {
        const shape = (dx / w) ** 2 + ((dy + 0.5 * (dx / w) ** 2) / h) ** 2;
        if (shape >= 1) continue;
        const i = (((cy + dy + size) % size) * size + (cx + dx + size) % size) * 4 + 1;
        data[i] = Math.min(data[i], 64 + 114 * shape);
      }
    }
  }
  for (let leaf = 0; leaf < 240; leaf++) {
    const cx = Math.floor(rng() * size), cy = Math.floor(rng() * size);
    const length = 5 + 10 * rng(), width = length * (0.28 + rng() * 0.25);
    const angle = 0.6 * Math.sin(cx / size * tau + cy / size * tau) + (rng() - 0.5) * 1.7;
    const cos = Math.cos(angle), sin = Math.sin(angle);
    const base = 158 + rng() * 46;
    const bound = Math.ceil(length);
    for (let dy = -bound; dy <= bound; dy++) {
      for (let dx = -bound; dx <= bound; dx++) {
        const along = (dx * cos + dy * sin) / length;
        const across = (-dx * sin + dy * cos) / width;
        const edge = Math.abs(across) + along * along;
        if (edge >= 1) continue;
        const i = (((cy + dy + size) % size) * size + (cx + dx + size) % size) * 4 + 2;
        const blade = base + (across < 0 ? 13 : -12) + 8 * along;
        data[i] += (blade - data[i]) * (1 - smoothstep(0.78, 1, edge));
      }
    }
  }
  const map = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  map.wrapS = map.wrapT = THREE.RepeatWrapping;
  map.magFilter = THREE.LinearFilter;
  map.minFilter = THREE.LinearMipmapLinearFilter;
  map.generateMipmaps = true;
  map.needsUpdate = true;
  return map;
}

function swayMaterial(surfaceMap?: THREE.DataTexture): THREE.MeshLambertMaterial {
  const material = new THREE.MeshLambertMaterial({ vertexColors: true });
  material.customProgramCacheKey = () => surfaceMap ? 'wildlands-sway-tree-detail' : 'wildlands-sway';
  material.onBeforeCompile = (shader) => {
    injectAtmo(shader);
    shader.uniforms.uTime = U.time;
    shader.uniforms.uWind = U.wind;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nuniform float uTime;\nuniform vec3 uWind;')
      .replace('#include <project_vertex>', SWAY_PROJECT);
    if (surfaceMap) {
      shader.uniforms.uTreeSurfaceMap = { value: surfaceMap };
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nattribute vec3 aTreeSurface;\nvarying vec4 vTreeSurface;')
        .replace(SWAY_PROJECT, SWAY_PROJECT + '\nvTreeSurface = vec4(aTreeSurface, 1.0 - smoothstep(16.0, 44.0, -mvPosition.z));');
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', '#include <common>\nuniform sampler2D uTreeSurfaceMap;\nvarying vec4 vTreeSurface;')
        .replace('#include <color_fragment>', `#include <color_fragment>
          if (vTreeSurface.z > 0.5 && vTreeSurface.w > 0.0) {
            vec3 grain = texture2D(uTreeSurfaceMap, vTreeSurface.xy).rgb;
            float tone = vTreeSurface.z > 2.5 ? grain.b : mix(grain.r, grain.g, step(1.5, vTreeSurface.z));
            diffuseColor.rgb *= 1.0 + (tone - 0.70) * 1.55 * vTreeSurface.w;
          }`);
    }
  };
  return material;
}

function excluded(x: number, z: number): boolean {
  const S = LANDMARK.start;
  const E = LANDMARK.earth;
  const T = LANDMARK.temple;
  const W = LANDMARK.windMesa;
  const I = LANDMARK.islet;
  if (Math.hypot(x - S.x, z - S.z) < 80) return true;
  if (Math.hypot(x - E.x, z - E.z) < 52) return true;
  if (Math.hypot(x - T.x, z - T.z) < 46) return true;
  if (Math.hypot(x - W.x, z - W.z) < 42) return true;
  if (Math.hypot(x - I.x, z - I.z) < 32) return true;
  if (Math.hypot(x - WATER_TRIAL.bridgeTree.x, z - WATER_TRIAL.bridgeTree.z) < 14) return true;
  if (Math.hypot(x - WIND_TRIAL.thermalBrush.x, z - WIND_TRIAL.thermalBrush.z) < 20) return true;
  if (Math.hypot(x - WIND_TRIAL.lowVent.x, z - WIND_TRIAL.lowVent.z) < 16) return true;
  if (Math.hypot(x - WIND_TRIAL.highVent.x, z - WIND_TRIAL.highVent.z) < 16) return true;
  if (Math.hypot(x - EARTH_TRIAL.boulderA.x, z - EARTH_TRIAL.boulderA.z) < 12) return true;
  for (const p of [PRESSURE_PLATES.earthA, PRESSURE_PLATES.earthB, PRESSURE_PLATES.sluice, EARTH_TRIAL.boulderB, WATER_TRIAL.boulder]) {
    if (Math.hypot(x - p.x, z - p.z) < 8) return true;
  }
  if (Math.max(Math.abs(x), Math.abs(z)) > WORLD_HALF - 30) return true;
  const r = riverAt(x, z, hit, 2.6);
  if (r && r.d < r.half * 2.2) return true;
  return false;
}

interface TreeRecord {
  x: number;
  top: number;
  z: number;
  mesh: THREE.InstancedMesh;
  far: THREE.InstancedMesh;
  index: number;
  tint: THREE.Color;
  charred: boolean;
  detail?: THREE.InstancedMesh;
  detailSlot: number;
}

export function createFlora(quality: QualityLevel): FloraHandle {
  const rng = makeRng(9001);
  const group = new THREE.Group();
  group.name = 'flora';
  const material = swayMaterial();
  const surfaceMap = treeSurfaceTexture();
  const nearMaterial = swayMaterial(surfaceMap);
  const rockMaterial = new THREE.MeshLambertMaterial({ vertexColors: true });

  const geos: TreeGeo[] = [buildOak(rng), buildPine(rng), buildGiant(rng), buildBirch(rng)];
  const bushGeo = buildBush(rng);
  const rockGeo = buildRock(rng);
  const density = quality === 'high' ? 1 : quality === 'medium' ? 0.78 : 0.55;

  // ---- 树：收集实例 ----
  interface Inst {
    x: number;
    y: number;
    z: number;
    yaw: number;
    scale: number;
    tint: THREE.Color;
    type: number;
  }
  const cells: Inst[][][] = [];
  const stamps: AoStamp[] = [];
  for (let i = 0; i < CELLS * CELLS; i++) {
    cells.push([]);
    for (let t = 0; t < TREE_TYPES; t++) cells[i].push([]);
  }
  const STEP = 10;
  for (let z = -480; z <= 480; z += STEP) {
    for (let x = -480; x <= 480; x += STEP) {
      const px = x + (rng() - 0.5) * STEP * 0.9;
      const pz = z + (rng() - 0.5) * STEP * 0.9;
      const r = rng();
      const rt = rng();
      const rs = rng();
      const rh = rng();
      const h = heightAt(px, pz);
      if (h < 0.7) continue;
      if (slopeAt(px, pz) > 0.26) continue;
      const forest = forestMask(px, pz);
      const mm = mountainMask(px, pz);
      let p = 0.02 + smoothstep(0.12, 0.5, noiseB.fbm(px * 0.012, pz * 0.012, 2)) * 0.36;
      if (forest > 0.05) p = Math.max(p, forest * 0.74);
      if (mm > 0.15) p = 0.05 + 0.24 * smoothstep(0.15, 0.6, mm);
      p *= 1 - smoothstep(98, 132, h);
      p *= density;
      if (r > p || excluded(px, pz)) continue;
      let type: number;
      if (forest > 0.4) type = rt < 0.5 ? OAK : rt < 0.78 ? GIANT : rt < 0.9 ? PINE : BIRCH;
      else if (mm > 0.15 || h > 60) type = rt < 0.8 ? PINE : OAK;
      else type = rt < 0.62 ? OAK : rt < 0.9 ? BIRCH : PINE;
      const scale = type === GIANT ? 0.85 + rs * 0.45 : 0.78 + rs * 0.6;
      const tint = new THREE.Color().setHSL(0.26 + rh * 0.06, 0.0, 0.86 + rh * 0.14);
      tint.multiplyScalar(0.92 + rt * 0.16);
      const cx = clamp(Math.floor((px + WORLD_HALF) / CELL), 0, CELLS - 1);
      const cz = clamp(Math.floor((pz + WORLD_HALF) / CELL), 0, CELLS - 1);
      cells[cz * CELLS + cx][type].push({ x: px, y: h - 0.15, z: pz, yaw: rh * Math.PI * 2, scale, tint, type });
      stamps.push({ shape: 'circle', x: px, z: pz, r: TREE_AO[type][0] * scale, k: TREE_AO[type][1] });
    }
  }

  const lodPairs: Array<{ near: THREE.InstancedMesh; far: THREE.InstancedMesh; cx: number; cz: number; state: boolean }> = [];
  const records: TreeRecord[] = [];
  const detailRadius = quality === 'high' ? 28 : quality === 'medium' ? 20 : 14;
  const exitRadius = detailRadius + 4;
  // 每个 10 米格子至多一棵，预留抖动后的最大覆盖范围。
  const capacity = (Math.ceil(2 * exitRadius / STEP) + 3) ** 2;
  const detailMeshes = geos.map(geo => {
    if (!geo.detail) return undefined;
    const mesh = new THREE.InstancedMesh(geo.detail, material, capacity);
    mesh.name = 'close-tree-leaves';
    mesh.count = 0;
    mesh.visible = false;
    mesh.castShadow = mesh.receiveShadow = true;
    mesh.matrixAutoUpdate = false;
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    group.add(mesh);
    return mesh;
  });
  const m = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  const s = new THREE.Vector3();
  const p = new THREE.Vector3();
  const up = new THREE.Vector3(0, 1, 0);
  let treeCount = 0;
  for (let ci = 0; ci < cells.length; ci++) {
    const cx = ci % CELLS;
    const cz = Math.floor(ci / CELLS);
    for (let t = 0; t < TREE_TYPES; t++) {
      const list = cells[ci][t];
      if (list.length === 0) continue;
      const near = new THREE.InstancedMesh(geos[t].near, nearMaterial, list.length);
      const far = new THREE.InstancedMesh(geos[t].far, material, list.length);
      list.forEach((inst, i) => {
        p.set(inst.x, inst.y, inst.z);
        q.setFromAxisAngle(up, inst.yaw);
        s.setScalar(inst.scale);
        m.compose(p, q, s);
        near.setMatrixAt(i, m);
        far.setMatrixAt(i, m);
        near.setColorAt(i, inst.tint);
        far.setColorAt(i, inst.tint);
        records.push({
          x: inst.x, z: inst.z, top: inst.y + geos[t].near.boundingBox!.max.y * inst.scale,
          mesh: near, far, index: i, tint: inst.tint, charred: false, detail: detailMeshes[t], detailSlot: -1,
        });
      });
      near.instanceMatrix.needsUpdate = true;
      far.instanceMatrix.needsUpdate = true;
      if (near.instanceColor) near.instanceColor.needsUpdate = true;
      if (far.instanceColor) far.instanceColor.needsUpdate = true;
      near.castShadow = true;
      near.receiveShadow = true;
      far.receiveShadow = false;
      far.visible = false;
      near.computeBoundingSphere();
      far.computeBoundingSphere();
      near.matrixAutoUpdate = false;
      far.matrixAutoUpdate = false;
      group.add(near, far);
      lodPairs.push({ near, far, cx, cz, state: true });
      treeCount += list.length;
    }
  }

  // ---- 灌木 ----
  const bushes: Array<{ x: number; z: number; r: number }> = [];
  const bushCells: Array<Array<{ x: number; y: number; z: number; yaw: number; scale: number }>> = [];
  for (let i = 0; i < CELLS * CELLS; i++) bushCells.push([]);
  for (let i = 0; i < 1500 * density; i++) {
    const x = (rng() * 2 - 1) * 470;
    const z = (rng() * 2 - 1) * 470;
    const h = heightAt(x, z);
    if (h < 0.8 || slopeAt(x, z) > 0.3 || excluded(x, z)) continue;
    const forest = forestMask(x, z);
    const keep = 0.25 + forest * 0.5 + (mountainMask(x, z) > 0.15 ? 0.15 : 0);
    if (rng() > keep) continue;
    const scale = 0.7 + rng() * 0.9;
    const cx = clamp(Math.floor((x + WORLD_HALF) / CELL), 0, CELLS - 1);
    const cz = clamp(Math.floor((z + WORLD_HALF) / CELL), 0, CELLS - 1);
    bushCells[cz * CELLS + cx].push({ x, y: h - 0.1, z, yaw: rng() * Math.PI * 2, scale });
    bushes.push({ x, z, r: 0.9 * scale });
    stamps.push({ shape: 'circle', x, z, r: 1.35 * scale, k: 0.5 });
  }
  const bushMeshes: Array<{ mesh: THREE.InstancedMesh; cx: number; cz: number }> = [];
  for (let ci = 0; ci < bushCells.length; ci++) {
    const list = bushCells[ci];
    if (list.length === 0) continue;
    const mesh = new THREE.InstancedMesh(bushGeo, material, list.length);
    list.forEach((b, i) => {
      p.set(b.x, b.y, b.z);
      q.setFromAxisAngle(up, b.yaw);
      s.set(b.scale, b.scale * (0.85 + (i % 5) * 0.05), b.scale);
      m.compose(p, q, s);
      mesh.setMatrixAt(i, m);
      mesh.setColorAt(i, new THREE.Color(1, 1, 1));
    });
    mesh.instanceMatrix.needsUpdate = true;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.computeBoundingSphere();
    mesh.matrixAutoUpdate = false;
    group.add(mesh);
    bushMeshes.push({ mesh, cx: ci % CELLS, cz: Math.floor(ci / CELLS) });
  }

  // ---- 装饰岩石 ----
  const rockCells: Array<Array<{ x: number; y: number; z: number; yaw: number; sx: number; sy: number; sz: number }>> = [];
  for (let i = 0; i < CELLS * CELLS; i++) rockCells.push([]);
  for (let i = 0; i < 1300 * density; i++) {
    const x = (rng() * 2 - 1) * 480;
    const z = (rng() * 2 - 1) * 480;
    const h = heightAt(x, z);
    if (h < -0.5) continue;
    const sl = slopeAt(x, z);
    const mm = mountainMask(x, z);
    const keep = 0.12 + mm * 0.5 + smoothstep(0.1, 0.35, sl) * 0.5 + (h < 1.6 ? 0.25 : 0);
    if (rng() > keep) continue;
    if (excluded(x, z)) continue;
    const big = rng() < 0.12;
    const base = big ? 1.6 + rng() * 2.2 : 0.35 + rng() * 0.8;
    const cx = clamp(Math.floor((x + WORLD_HALF) / CELL), 0, CELLS - 1);
    const cz = clamp(Math.floor((z + WORLD_HALF) / CELL), 0, CELLS - 1);
    rockCells[cz * CELLS + cx].push({
      x,
      y: h - base * 0.25,
      z,
      yaw: rng() * Math.PI * 2,
      sx: base * (0.8 + rng() * 0.6),
      sy: base * (0.6 + rng() * 0.5),
      sz: base * (0.8 + rng() * 0.6),
    });
    stamps.push({ shape: 'circle', x, z, r: Math.max(base * 1.5, 0.9), k: 0.5 });
  }
  const rockMeshes: Array<{ mesh: THREE.InstancedMesh; cx: number; cz: number }> = [];
  for (let ci = 0; ci < rockCells.length; ci++) {
    const list = rockCells[ci];
    if (list.length === 0) continue;
    const mesh = new THREE.InstancedMesh(rockGeo, rockMaterial, list.length);
    list.forEach((r, i) => {
      p.set(r.x, r.y, r.z);
      q.setFromAxisAngle(up, r.yaw);
      s.set(r.sx, r.sy, r.sz);
      m.compose(p, q, s);
      mesh.setMatrixAt(i, m);
      const g = 0.82 + ((i * 37) % 10) * 0.025;
      mesh.setColorAt(i, new THREE.Color(g, g * 0.98, g * 0.95));
    });
    mesh.instanceMatrix.needsUpdate = true;
    mesh.receiveShadow = true;
    mesh.castShadow = true;
    mesh.computeBoundingSphere();
    mesh.matrixAutoUpdate = false;
    group.add(mesh);
    rockMeshes.push({ mesh, cx: ci % CELLS, cz: Math.floor(ci / CELLS) });
  }

  const charColor = new THREE.Color(0.16, 0.14, 0.13);
  const lastDetailPos = new THREE.Vector3(Infinity, Infinity, Infinity);

  function updateTreeDetails(cam: THREE.Vector3, lodChanged: boolean): void {
    if (!lodChanged && lastDetailPos.distanceToSquared(cam) < 4) return;
    lastDetailPos.copy(cam);
    let changed = false;
    for (const tree of records) {
      if (!tree.detail) continue;
      const active = tree.detailSlot >= 0;
      const radius = active ? exitRadius : detailRadius;
      const dy = Math.max(0, cam.y - tree.top);
      const show = tree.mesh.visible && (cam.x - tree.x) ** 2 + dy ** 2 + (cam.z - tree.z) ** 2 < radius ** 2;
      if (show === active) continue;
      tree.detailSlot = show ? 0 : -1;
      changed = true;
    }
    if (!changed) return;
    for (const mesh of detailMeshes) if (mesh) mesh.count = 0;
    for (const tree of records) {
      const mesh = tree.detail;
      if (!mesh || tree.detailSlot < 0) continue;
      tree.detailSlot = mesh.count++;
      tree.mesh.getMatrixAt(tree.index, m);
      mesh.setMatrixAt(tree.detailSlot, m);
      mesh.setColorAt(tree.detailSlot, tree.charred ? charColor : tree.tint);
    }
    for (const mesh of detailMeshes) {
      if (!mesh) continue;
      mesh.visible = mesh.count > 0;
      if (!mesh.visible) continue;
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
      mesh.computeBoundingSphere();
    }
  }

  function setCharred(tree: TreeRecord, charred: boolean): void {
    tree.charred = charred;
    const color = charred ? charColor : tree.tint;
    for (const mesh of [tree.mesh, tree.far]) {
      mesh.setColorAt(tree.index, color);
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    }
    if (tree.detail && tree.detailSlot >= 0) {
      tree.detail.setColorAt(tree.detailSlot, color);
      if (tree.detail.instanceColor) tree.detail.instanceColor.needsUpdate = true;
    }
  }

  return {
    group,
    treeCount,
    bushes,
    stamps,
    update(camPos: THREE.Vector3) {
      let lodChanged = false;
      for (let i = 0; i < lodPairs.length; i++) {
        const pair = lodPairs[i];
        const cxw = -WORLD_HALF + (pair.cx + 0.5) * CELL;
        const czw = -WORLD_HALF + (pair.cz + 0.5) * CELL;
        const d = Math.hypot(camPos.x - cxw, camPos.z - czw);
        const wantNear = pair.state ? d < 118 : d < 104;
        if (wantNear !== pair.state) {
          lodChanged = true;
          pair.state = wantNear;
          pair.near.visible = wantNear;
          pair.far.visible = !wantNear;
        }
      }
      updateTreeDetails(camPos, lodChanged);
      for (let i = 0; i < rockMeshes.length; i++) {
        const rm = rockMeshes[i];
        const cxw = -WORLD_HALF + (rm.cx + 0.5) * CELL;
        const czw = -WORLD_HALF + (rm.cz + 0.5) * CELL;
        rm.mesh.castShadow = Math.hypot(camPos.x - cxw, camPos.z - czw) < 200;
      }
      for (let i = 0; i < bushMeshes.length; i++) {
        const bm = bushMeshes[i];
        const cxw = -WORLD_HALF + (bm.cx + 0.5) * CELL;
        const czw = -WORLD_HALF + (bm.cz + 0.5) * CELL;
        bm.mesh.castShadow = Math.hypot(camPos.x - cxw, camPos.z - czw) < 200;
      }
    },
    charAt(x: number, z: number, radius: number) {
      for (let i = 0; i < records.length; i++) {
        const rec = records[i];
        if (rec.charred) continue;
        if (Math.abs(rec.x - x) > radius || Math.abs(rec.z - z) > radius) continue;
        if (Math.hypot(rec.x - x, rec.z - z) > radius) continue;
        setCharred(rec, true);
      }
    },
    resetChar() {
      for (let i = 0; i < records.length; i++) {
        const rec = records[i];
        if (!rec.charred) continue;
        setCharred(rec, false);
      }
    },
    dispose() {
      for (const g of geos) {
        g.near.dispose();
        g.far.dispose();
        g.detail?.dispose();
      }
      for (const mesh of detailMeshes) mesh?.dispose();
      bushGeo.dispose();
      rockGeo.dispose();
      material.dispose();
      nearMaterial.dispose();
      surfaceMap.dispose();
      rockMaterial.dispose();
      for (const pair of lodPairs) {
        pair.near.dispose();
        pair.far.dispose();
      }
      for (const b of bushMeshes) b.mesh.dispose();
      for (const r of rockMeshes) r.mesh.dispose();
    },
  };
}
