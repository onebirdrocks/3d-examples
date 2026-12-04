import * as THREE from 'three';
import { loft, type LoftRing } from './geom';
import { JOINT } from './rig';

/**
 * 人体外形剖面。
 *
 * 躯干、左臂、左腿在各个高度上的截面是超椭圆（rx 侧向半宽、rz 前后半厚、zc 前后中心偏移、n 超椭圆指数）。
 * 衣服、皮带、背带、斗篷披肩、护腕、靴筒都从这同一张表长出来，所以它们互相贴合、不会互相穿插——
 * 身体模块与斗篷模块都只读这张表，不要各自另写一套尺寸。
 *
 * 约定：y 向上，单位米；角度 a 绕竖直轴，a = 0 指向 +x（人物左侧），a = π/2 指向 +z（正面），
 * a = π 指向 -x（右侧），a = -π/2 指向 -z（背面）。角度按「超椭圆参数角」计（与 geom.loft 的截面一致）。
 * ARM / LEG 是左臂左腿（轴线 x = +0.185 / +0.092）；右侧用 MeshBuilder.addSym 镜像。
 *
 * TORSO 的下半段（y < 1.0）是骨盆与臀部的外形（裤子上端），y ≥ 1.0 是外衣贴着的那层躯干，1.475 以上是脖子。
 */

export interface Section {
  y: number;
  rx: number;
  rz: number;
  zc: number;
  n: number;
}

type Row = readonly [y: number, rx: number, rz: number, zc: number, n: number];

function makeTable(rows: readonly Row[]): Section[] {
  return rows.map(([y, rx, rz, zc, n]) => ({ y, rx, rz, zc, n }));
}

/** 躯干：骨盆 → 腰 → 胸 → 肩线 → 脖子。 */
export const TORSO: Section[] = makeTable([
  [0.86, 0.105, 0.08, -0.004, 2.2],
  [0.9, 0.162, 0.104, -0.006, 2.3],
  [0.94, 0.17, 0.11, -0.006, 2.3],
  [1.0, 0.154, 0.104, -0.003, 2.3],
  [1.06, 0.13, 0.092, 0.0, 2.3],
  [1.14, 0.134, 0.097, 0.004, 2.3],
  [1.24, 0.147, 0.108, 0.008, 2.35],
  [1.33, 0.154, 0.113, 0.008, 2.4],
  [1.39, 0.152, 0.104, 0.004, 2.4],
  [1.43, 0.136, 0.088, -0.002, 2.3],
  [1.455, 0.1, 0.072, -0.006, 2.2],
  [1.475, 0.064, 0.06, -0.008, 2.1],
  [1.52, 0.05, 0.052, -0.006, 2.0],
  [1.57, 0.047, 0.05, -0.004, 2.0],
]);

/** 左臂：手腕（0.885）→ 肘（1.145）→ 肩（1.425）→ 肩顶（1.462）。 */
export const ARM: Section[] = makeTable([
  [0.885, 0.027, 0.024, 0, 2.0],
  [0.94, 0.031, 0.03, 0, 2.0],
  [1.01, 0.037, 0.037, 0, 2.0],
  [1.09, 0.041, 0.042, 0, 2.0],
  [1.145, 0.04, 0.041, 0, 2.0],
  [1.21, 0.042, 0.044, 0, 2.0],
  [1.29, 0.046, 0.049, 0, 2.0],
  [1.36, 0.05, 0.053, 0, 2.0],
  [1.415, 0.05, 0.054, 0, 2.0],
  [1.445, 0.044, 0.048, 0, 2.0],
  [1.462, 0.022, 0.026, 0, 2.0],
]);

/**
 * 左腿（裤子外表面）：脚踝（0.085）→ 膝（0.5）→ 髋（0.93）。
 *
 * 0.43 以下是靴筒那一段（收在靴口里），0.43 以上是宽松的裤腿：
 * 大腿与膝盖处每条裤腿宽 0.17–0.175（rx ≈ 0.085），到靴口（0.43）收拢进靴筒。
 */
export const LEG: Section[] = makeTable([
  [0.085, 0.04, 0.046, 0.0, 2.0],
  [0.12, 0.042, 0.046, -0.002, 2.0],
  [0.22, 0.05, 0.054, -0.004, 2.0],
  [0.33, 0.058, 0.064, -0.004, 2.0],
  [0.43, 0.058, 0.062, 0.0, 2.0],
  [0.47, 0.066, 0.07, 0.002, 2.0],
  [0.5, 0.084, 0.086, 0.002, 2.0],
  [0.56, 0.085, 0.087, 0.0, 2.0],
  [0.68, 0.085, 0.088, 0.0, 2.0],
  [0.8, 0.084, 0.087, -0.002, 2.0],
  [0.9, 0.081, 0.086, -0.004, 2.0],
  [0.96, 0.076, 0.083, -0.004, 2.0],
]);

/* ---------------- 插值 ---------------- */

const KEYS = ['rx', 'rz', 'zc', 'n'] as const;
const curves = new WeakMap<Section[], number[][]>();

/** 单调三次插值（PCHIP）的切线：不会在两个截面之间鼓出或凹陷。 */
function slopesOf(t: Section[]): number[][] {
  let m = curves.get(t);
  if (m) return m;
  const n = t.length;
  m = [];
  for (let i = 0; i < n; i++) {
    const s = [0, 0, 0, 0];
    for (let k = 0; k < 4; k++) {
      const key = KEYS[k];
      if (i === 0) s[k] = (t[1][key] - t[0][key]) / (t[1].y - t[0].y);
      else if (i === n - 1) s[k] = (t[n - 1][key] - t[n - 2][key]) / (t[n - 1].y - t[n - 2].y);
      else {
        const h0 = t[i].y - t[i - 1].y;
        const h1 = t[i + 1].y - t[i].y;
        const d0 = (t[i][key] - t[i - 1][key]) / h0;
        const d1 = (t[i + 1][key] - t[i][key]) / h1;
        if (d0 * d1 > 0) {
          const w1 = 2 * h1 + h0;
          const w2 = h1 + 2 * h0;
          s[k] = (w1 + w2) / (w1 / d0 + w2 / d1);
        }
      }
    }
    m.push(s);
  }
  curves.set(t, m);
  return m;
}

/** 某个高度上的截面（超出表的两端时取端点）。 */
export function sectionAt(t: Section[], y: number): Section {
  const n = t.length;
  if (y <= t[0].y) return t[0];
  if (y >= t[n - 1].y) return t[n - 1];
  let i = 0;
  while (i < n - 2 && y > t[i + 1].y) i++;
  const a = t[i];
  const b = t[i + 1];
  const h = b.y - a.y;
  const u = (y - a.y) / h;
  const u2 = u * u;
  const u3 = u2 * u;
  const h00 = 2 * u3 - 3 * u2 + 1;
  const h10 = u3 - 2 * u2 + u;
  const h01 = -2 * u3 + 3 * u2;
  const h11 = u3 - u2;
  const m = slopesOf(t);
  const ma = m[i];
  const mb = m[i + 1];
  const f = (k: number): number => h00 * a[KEYS[k]] + h10 * h * ma[k] + h01 * b[KEYS[k]] + h11 * h * mb[k];
  return { y, rx: f(0), rz: f(1), zc: f(2), n: f(3) };
}

/* ---------------- 表面上的点 ---------------- */

function raw(s: Section, a: number): [number, number] {
  const c = Math.cos(a);
  const sn = Math.sin(a);
  const e = 2 / s.n;
  return [s.rx * Math.sign(c) * Math.pow(Math.abs(c), e), s.zc + s.rz * Math.sign(sn) * Math.pow(Math.abs(sn), e)];
}

/**
 * 剖面上的一点；offset 沿表面法线向外推（负值向里）。
 * 法线用数值差分求得，所以披肩这类贴着斜面的零件也能准确外推。
 */
export function surfacePoint(t: Section[], axisX: number, y: number, a: number, offset = 0, out = new THREE.Vector3()): THREE.Vector3 {
  const s = sectionAt(t, y);
  const [x, z] = raw(s, a);
  out.set(axisX + x, y, z);
  if (offset !== 0) {
    const e = 1e-3;
    const [xa, za] = raw(s, a + e);
    const [xb, zb] = raw(s, a - e);
    const [xu, zu] = raw(sectionAt(t, y + e), a);
    const [xd, zd] = raw(sectionAt(t, y - e), a);
    const ax = xa - xb;
    const az = za - zb;
    const bx = xu - xd;
    const by = 2 * e;
    const bz = zu - zd;
    // 法线 = dS/dy × dS/da
    const nx = by * az;
    const ny = bz * ax - bx * az;
    const nz = -by * ax;
    const l = Math.hypot(nx, ny, nz) || 1;
    out.x += (nx / l) * offset;
    out.y += (ny / l) * offset;
    out.z += (nz / l) * offset;
  }
  return out;
}

/** 躯干表面上的点。 */
export function torsoPoint(y: number, a: number, offset = 0, out?: THREE.Vector3): THREE.Vector3 {
  return surfacePoint(TORSO, 0, y, a, offset, out);
}

/** 左臂表面上的点。 */
export function armPoint(y: number, a: number, offset = 0, out?: THREE.Vector3): THREE.Vector3 {
  return surfacePoint(ARM, JOINT.shoulderX, y, a, offset, out);
}

/** 左腿表面上的点。 */
export function legPoint(y: number, a: number, offset = 0, out?: THREE.Vector3): THREE.Vector3 {
  return surfacePoint(LEG, JOINT.hipX, y, a, offset, out);
}

/* ---------------- 贴着剖面的零件 ---------------- */

export interface BandOptions {
  /** 相对剖面向外扩多少（米）。 */
  off?: number;
  /** 沿高度分几段，默认每 3 厘米一段。 */
  steps?: number;
  /** 截面分段数，默认 20。 */
  sides?: number;
  /** 较低一端封口。 */
  capLow?: boolean;
  /** 较高一端封口。 */
  capHigh?: boolean;
}

function band(t: Section[], axisX: number, y0: number, y1: number, o: BandOptions): THREE.BufferGeometry {
  const lo = Math.min(y0, y1);
  const hi = Math.max(y0, y1);
  const steps = o.steps ?? Math.max(2, Math.ceil((hi - lo) / 0.03));
  const off = o.off ?? 0;
  const rings: LoftRing[] = [];
  for (let i = 0; i <= steps; i++) {
    const y = lo + ((hi - lo) * i) / steps;
    const s = sectionAt(t, y);
    rings.push({ p: new THREE.Vector3(axisX, y, s.zc), rx: s.rx + off, rz: s.rz + off, n: s.n });
  }
  return loft(rings, { sides: o.sides ?? 20, capStart: o.capLow, capEnd: o.capHigh });
}

/** 躯干的一整圈（外衣、裤子腰臀、脖子）。 */
export function torsoBand(y0: number, y1: number, o: BandOptions = {}): THREE.BufferGeometry {
  return band(TORSO, 0, y0, y1, o);
}

/** 左臂的一整圈（袖子、前臂、护腕）。 */
export function armBand(y0: number, y1: number, o: BandOptions = {}): THREE.BufferGeometry {
  return band(ARM, JOINT.shoulderX, y0, y1, o);
}

/** 左腿的一整圈（裤腿、靴筒）。 */
export function legBand(y0: number, y1: number, o: BandOptions = {}): THREE.BufferGeometry {
  return band(LEG, JOINT.hipX, y0, y1, o);
}

export interface PatchOptions {
  y0: number;
  y1: number;
  /** 角度范围（弧度）。a0 = π/2、a1 = -π/2 就是从正面绕左肩到背面。 */
  a0: number;
  a1: number;
  /** 外表面相对剖面向外扩多少（米）。 */
  off?: number;
  /** 厚度（米）。0 表示只有一层单面薄片（背面会被剔除）；给厚度就是带侧壁的闭合薄壳。 */
  thick?: number;
  /** 沿高度分几段，默认每 2.5 厘米一段。 */
  ny?: number;
  /** 沿角度分几段，默认每 0.2 弧度一段。 */
  na?: number;
}

function patch(t: Section[], axisX: number, o: PatchOptions): THREE.BufferGeometry {
  const lo = Math.min(o.y0, o.y1);
  const hi = Math.max(o.y0, o.y1);
  const a0 = Math.min(o.a0, o.a1);
  const a1 = Math.max(o.a0, o.a1);
  const ny = o.ny ?? Math.max(1, Math.ceil((hi - lo) / 0.025));
  const na = o.na ?? Math.max(1, Math.ceil((a1 - a0) / 0.2));
  const off = o.off ?? 0;
  const thick = o.thick ?? 0;
  const cols = na + 1;
  const rows = ny + 1;
  const pos: number[] = [];
  const idx: number[] = [];
  const v = new THREE.Vector3();
  const outer: number[] = [];
  const inner: number[] = [];
  for (let i = 0; i < rows; i++) {
    const y = lo + ((hi - lo) * i) / ny;
    for (let j = 0; j < cols; j++) {
      const a = a0 + ((a1 - a0) * j) / na;
      surfacePoint(t, axisX, y, a, off, v);
      outer.push(v.x, v.y, v.z);
      if (thick > 0) {
        surfacePoint(t, axisX, y, a, off - thick, v);
        inner.push(v.x, v.y, v.z);
      }
    }
  }
  pos.push(...outer);
  for (let i = 0; i < ny; i++) {
    for (let j = 0; j < na; j++) {
      const p = i * cols + j;
      idx.push(p, p + cols, p + 1, p + 1, p + cols, p + cols + 1);
    }
  }
  if (thick > 0) {
    const base = pos.length / 3;
    pos.push(...inner);
    for (let i = 0; i < ny; i++) {
      for (let j = 0; j < na; j++) {
        const p = base + i * cols + j;
        idx.push(p, p + 1, p + cols, p + 1, p + cols + 1, p + cols);
      }
    }
    // 四条侧壁各自复制顶点，边缘才是硬边
    const wall = (ids: number[], flip: boolean): void => {
      const b = pos.length / 3;
      for (const p of ids) {
        pos.push(outer[p * 3], outer[p * 3 + 1], outer[p * 3 + 2], inner[p * 3], inner[p * 3 + 1], inner[p * 3 + 2]);
      }
      for (let k = 0; k + 1 < ids.length; k++) {
        const o0 = b + k * 2;
        const i0 = o0 + 1;
        const o1 = o0 + 2;
        const i1 = o0 + 3;
        if (flip) idx.push(o0, i0, o1, o1, i0, i1);
        else idx.push(o0, o1, i0, o1, i1, i0);
      }
    };
    const bottom: number[] = [];
    const top: number[] = [];
    const low: number[] = [];
    const high: number[] = [];
    for (let j = 0; j < cols; j++) {
      bottom.push(j);
      top.push(ny * cols + j);
    }
    for (let i = 0; i < rows; i++) {
      low.push(i * cols);
      high.push(i * cols + na);
    }
    wall(bottom, false);
    wall(top, true);
    wall(low, true);
    wall(high, false);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

/** 贴在躯干上的一块（皮带、背带、搭扣底板、披肩的前后片）。 */
export function torsoPatch(o: PatchOptions): THREE.BufferGeometry {
  return patch(TORSO, 0, o);
}

/** 贴在左臂上的一块（护腕、袖口卷边、肩部披片）。 */
export function armPatch(o: PatchOptions): THREE.BufferGeometry {
  return patch(ARM, JOINT.shoulderX, o);
}

/** 贴在左腿上的一块（靴筒绑带、护膝）。 */
export function legPatch(o: PatchOptions): THREE.BufferGeometry {
  return patch(LEG, JOINT.hipX, o);
}
