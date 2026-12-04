import * as THREE from 'three';
import { MeshBuilder, chainWeights, ellipsoid, lathe, loft, place, type LoftRing, type WeightFn } from './geom';
import {
  ARM,
  LEG,
  TORSO,
  armBand,
  armPoint,
  legBand,
  sectionAt,
  surfacePoint,
  torsoBand,
  torsoPatch,
  torsoPoint,
  type Section,
} from './shape';
import { PAL, SHADE } from './palette';
import type { Rig } from './rig';
import { writeClothPanelUV, type ToonMaterials } from './toon';
import { Cloth, writeWorldPositions, type Capsule } from './cloth';

/**
 * Aren Vale 的身体、服装与随身装备（不含头部、飞行斗篷与长杖——那三样由别的模块负责）。
 *
 * 外形全部来自 shape.ts 的剖面表（TORSO / ARM / LEG）：外衣躯干、袖子、护腕、靴筒都从同一张表长出来，
 * 所以各层衣服互相贴合、不会互相穿插。分层外扩量（off）沿用统一的约定：
 * 外衣躯干 +0.003、袖子 +0.004、披肩之上的零件 +0.014（厚 0.009）、腰带 +0.012（厚 0.008）、
 * 袖口卷边 +0.010、前臂护腕 +0.006、靴筒 +0.010。
 *
 * 约定：模型空间里脚底 y = 0、面向 +z、左侧是 +x，单位米；角度 a = 0 指向 +x，π/2 指向 +z。
 */

/* ---------------- 小工具 ---------------- */

/** 与 THREE.MathUtils.smoothstep 同义，但允许两个边界反序（e0 > e1 也成立）。 */
function sstep(e0: number, e1: number, x: number): number {
  const t = THREE.MathUtils.clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
}

/**
 * 调色：场景主光 3.4 + 半球光 2.5，浅色会被冲得很亮，
 * 这里在 sRGB 空间里把调色板的颜色压暗一档，渲染出来才接近设定图的观感。
 */
function dim(hex: string, k: number): string {
  // getHexString 不带 '#'，而 THREE.Color 只认带 '#' 的写法
  return `#${new THREE.Color(hex).multiplyScalar(k).getHexString()}`;
}

/** 角差，取 [-π, π]。 */
function angDelta(a: number, b: number): number {
  let d = (a - b) % (Math.PI * 2);
  if (d > Math.PI) d -= Math.PI * 2;
  if (d < -Math.PI) d += Math.PI * 2;
  return d;
}

/**
 * 简易网格收集器：按参考方向决定三角形绕序，保证法线朝外。
 * 自己拼网格比用 loft 更灵活（可以逐行给不同的外扩量），代价是每处都要给参考方向。
 */
class Surf {
  readonly pos: number[] = [];
  readonly idx: number[] = [];

  v(p: THREE.Vector3): number {
    this.pos.push(p.x, p.y, p.z);
    return this.pos.length / 3 - 1;
  }

  private get(i: number): THREE.Vector3 {
    return new THREE.Vector3(this.pos[i * 3], this.pos[i * 3 + 1], this.pos[i * 3 + 2]);
  }

  /** 加一个三角形；参考方向 ref 决定绕序。 */
  tri(a: number, b: number, c: number, ref: THREE.Vector3): void {
    const pa = this.get(a);
    const pb = this.get(b);
    const pc = this.get(c);
    const n = pb.sub(pa).cross(pc.sub(pa));
    if (n.dot(ref) < 0) this.idx.push(a, c, b);
    else this.idx.push(a, b, c);
  }

  quad(a: number, b: number, c: number, d: number, ref: THREE.Vector3): void {
    this.tri(a, b, c, ref);
    this.tri(a, c, d, ref);
  }

  build(): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setIndex(this.idx);
    g.computeVertexNormals();
    return g;
  }
}

/** 合并几个只有 position / normal / index 的几何体（保持各自的法线，不做平均）。 */
function mergeSimple(list: readonly THREE.BufferGeometry[]): THREE.BufferGeometry {
  const pos: number[] = [];
  const nrm: number[] = [];
  const idx: number[] = [];
  for (const g of list) {
    const p = g.getAttribute('position') as THREE.BufferAttribute;
    const n = g.getAttribute('normal') as THREE.BufferAttribute;
    const ix = g.getIndex();
    const base = pos.length / 3;
    for (let i = 0; i < p.count; i++) {
      pos.push(p.getX(i), p.getY(i), p.getZ(i));
      nrm.push(n.getX(i), n.getY(i), n.getZ(i));
    }
    if (ix) for (let i = 0; i < ix.count; i++) idx.push(base + ix.getX(i));
    else for (let i = 0; i < p.count; i++) idx.push(base + i);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
  g.setIndex(idx);
  return g;
}

/* ---------------- 剖面上的零件 ---------------- */

/**
 * 在剖面上做一圈带厚度的封闭壳（皮带、袖口卷边、靴口翻边、靴带…）。
 * 外表面在剖面外扩 off 处，内表面在 off - thick 处，上下各有封边，所以能看出厚度。
 */
function shellBand(
  t: Section[],
  axisX: number,
  y0: number,
  y1: number,
  off: number,
  thick: number,
  sides = 22,
  ny = 2,
): THREE.BufferGeometry {
  const s = new Surf();
  const outer: number[][] = [];
  const inner: number[][] = [];
  const p = new THREE.Vector3();
  for (let i = 0; i <= ny; i++) {
    const y = y0 + ((y1 - y0) * i) / ny;
    const ro: number[] = [];
    const ri: number[] = [];
    for (let j = 0; j < sides; j++) {
      const a = (j / sides) * Math.PI * 2;
      surfacePoint(t, axisX, y, a, off, p);
      ro.push(s.v(p.clone()));
      surfacePoint(t, axisX, y, a, off - thick, p);
      ri.push(s.v(p.clone()));
    }
    outer.push(ro);
    inner.push(ri);
  }
  const ref = new THREE.Vector3();
  const radial = (i: number, j: number): THREE.Vector3 => {
    const sec = sectionAt(t, y0 + ((y1 - y0) * i) / ny);
    const a = (j / sides) * Math.PI * 2;
    const e = 2 / sec.n;
    const c = Math.cos(a);
    const si = Math.sin(a);
    return new THREE.Vector3(
      axisX + sec.rx * Math.sign(c) * Math.pow(Math.abs(c), e) - axisX,
      0,
      sec.zc + sec.rz * Math.sign(si) * Math.pow(Math.abs(si), e) - sec.zc,
    ).normalize();
  };
  for (let i = 0; i < ny; i++) {
    for (let j = 0; j < sides; j++) {
      const j2 = (j + 1) % sides;
      ref.copy(radial(i, j));
      s.quad(outer[i][j], outer[i + 1][j], outer[i + 1][j2], outer[i][j2], ref);
      ref.copy(radial(i, j)).negate();
      s.quad(inner[i][j], inner[i + 1][j], inner[i + 1][j2], inner[i][j2], ref);
    }
  }
  // 上下封边（复制顶点，边缘是硬边）
  for (const [row, up] of [
    [0, false],
    [ny, true],
  ] as const) {
    for (let j = 0; j < sides; j++) {
      const j2 = (j + 1) % sides;
      const a = s.v(new THREE.Vector3(s.pos[outer[row][j] * 3], s.pos[outer[row][j] * 3 + 1], s.pos[outer[row][j] * 3 + 2]));
      const b = s.v(new THREE.Vector3(s.pos[outer[row][j2] * 3], s.pos[outer[row][j2] * 3 + 1], s.pos[outer[row][j2] * 3 + 2]));
      const c = s.v(new THREE.Vector3(s.pos[inner[row][j2] * 3], s.pos[inner[row][j2] * 3 + 1], s.pos[inner[row][j2] * 3 + 2]));
      const d = s.v(new THREE.Vector3(s.pos[inner[row][j] * 3], s.pos[inner[row][j] * 3 + 1], s.pos[inner[row][j] * 3 + 2]));
      const ref = new THREE.Vector3(0, up ? 1 : -1, 0);
      s.quad(a, b, c, d, ref);
    }
  }
  return s.build();
}

interface RibbonPoint {
  /** 中心线上的点。 */
  p: THREE.Vector3;
  /** 起点处厚度方向的朝向（之后沿路径平行移动，避免扭转）。 */
  hint: THREE.Vector3;
}

/**
 * 沿一条三维中心线铺一条扁带（背带过肩的那一段、围巾飘带）。
 * 截面用平行移动的标架，不会像「跟着提示向量走」那样在拐弯处拧成麻花。
 *
 * followHint = true 时改用每个路径点的 hint 来定截面的朝向（背带贴着袖子走时用得上：
 * 标架的扭转方向是路径曲率决定的，绕着肩头一转就会把扁带立成一片刀）。
 */
function ribbon(
  pts: readonly RibbonPoint[],
  halfWidth: number | ((t: number) => number),
  halfThick: number | ((t: number) => number),
  sides = 8,
  capEnd = true,
  followHint = false,
): THREE.BufferGeometry {
  const n = pts.length;
  const tangents: THREE.Vector3[] = [];
  for (let i = 0; i < n; i++) {
    const a = pts[Math.max(0, i - 1)].p;
    const b = pts[Math.min(n - 1, i + 1)].p;
    tangents.push(new THREE.Vector3().subVectors(b, a).normalize());
  }
  const frames: Array<{ w: THREE.Vector3; n: THREE.Vector3 }> = [];
  const q = new THREE.Quaternion();
  let nrm = pts[0].hint.clone().addScaledVector(tangents[0], -pts[0].hint.dot(tangents[0]));
  if (nrm.lengthSq() < 1e-8) nrm.set(0, 0, 1);
  nrm.normalize();
  for (let i = 0; i < n; i++) {
    if (i > 0) {
      q.setFromUnitVectors(tangents[i - 1], tangents[i]);
      nrm.applyQuaternion(q).normalize();
    }
    if (followHint) {
      const h = pts[i].hint.clone().addScaledVector(tangents[i], -pts[i].hint.dot(tangents[i]));
      if (h.lengthSq() > 1e-8) nrm.copy(h).normalize();
    }
    const w = new THREE.Vector3().crossVectors(nrm, tangents[i]);
    if (w.lengthSq() < 1e-8) w.set(1, 0, 0);
    w.normalize();
    frames.push({ w, n: nrm.clone() });
  }
  const s = new Surf();
  const rings: number[][] = [];
  const offsets: THREE.Vector3[][] = [];
  for (let i = 0; i < n; i++) {
    const t = n === 1 ? 0 : i / (n - 1);
    const hw = typeof halfWidth === 'function' ? halfWidth(t) : halfWidth;
    const ht = typeof halfThick === 'function' ? halfThick(t) : halfThick;
    const ring: number[] = [];
    const offs: THREE.Vector3[] = [];
    for (let k = 0; k < sides; k++) {
      const a = (k / sides) * Math.PI * 2;
      const c = Math.cos(a);
      const si = Math.sin(a);
      const e = 0.5; // 超椭圆指数 4：扁圆角矩形
      const ox = Math.sign(c) * Math.pow(Math.abs(c), e) * hw;
      const oy = Math.sign(si) * Math.pow(Math.abs(si), e) * ht;
      const dir = frames[i].w.clone().multiplyScalar(ox).addScaledVector(frames[i].n, oy);
      ring.push(s.v(pts[i].p.clone().add(dir)));
      offs.push(dir);
    }
    rings.push(ring);
    offsets.push(offs);
  }
  for (let i = 0; i < n - 1; i++) {
    for (let k = 0; k < sides; k++) {
      const k2 = (k + 1) % sides;
      const ref = offsets[i][k].clone().add(offsets[i][k2]).normalize();
      s.quad(rings[i][k], rings[i + 1][k], rings[i + 1][k2], rings[i][k2], ref);
    }
  }
  // 两端封口
  if (!capEnd) return s.build();
  for (const [row, dir] of [
    [0, -1],
    [n - 1, 1],
  ] as const) {
    const center = s.v(pts[row].p.clone());
    for (let k = 0; k < sides; k++) {
      const k2 = (k + 1) % sides;
      const ref = new THREE.Vector3().subVectors(pts[row].p, pts[Math.max(0, Math.min(n - 1, row + dir))].p).normalize();
      if (dir > 0) s.tri(center, rings[row][k], rings[row][k2], ref);
      else s.tri(center, rings[row][k2], rings[row][k], ref);
    }
  }
  return s.build();
}

/**
 * 黄铜搭扣：外框（矩形环）+ 扣针，是真正的三维结构，不是贴片。
 * 局部坐标：宽度沿 x、高度沿 y、厚度沿 z，扣针横在中间。
 */
function buckle(w: number, h: number, tubeR: number, depth: number): THREE.BufferGeometry {
  const hw = w / 2 - tubeR;
  const hh = h / 2 - tubeR;
  const radius = Math.min(hw * 0.6, hh * 0.6, tubeR * 1.8);
  // 圆角铜框，首尾接在底部直边中央，让接缝两侧的高光连续。
  const path = [new THREE.Vector3(0, -hh, 0)];
  for (let corner = 0; corner < 4; corner++) {
    const cx = (corner < 2 ? 1 : -1) * (hw - radius);
    const cy = (corner === 0 || corner === 3 ? -1 : 1) * (hh - radius);
    for (let step = 0; step <= 4; step++) {
      const angle = (corner - 1 + step / 4) * Math.PI / 2;
      path.push(new THREE.Vector3(cx + Math.cos(angle) * radius, cy + Math.sin(angle) * radius, 0));
    }
  }
  path.push(path[0].clone());
  const rings: LoftRing[] = path.map((p) => ({ p, rx: depth / 2, rz: tubeR }));
  const frame = loft(rings, { sides: 10, side: new THREE.Vector3(0, 0, 1) });
  // 扣针轻微拱起，逐渐收尖并落在外框的正面。
  const pin = loft(
    [
      { p: new THREE.Vector3(-hw, 0, depth * 0.3), rx: tubeR * 0.55, rz: tubeR * 0.55 },
      { p: new THREE.Vector3(-hw * 0.5, 0, depth * 0.62), rx: tubeR * 0.48, rz: tubeR * 0.48 },
      { p: new THREE.Vector3(hw * 0.65, 0, depth * 0.63), rx: tubeR * 0.38, rz: tubeR * 0.38 },
      { p: new THREE.Vector3(hw * 1.03, 0, depth * 0.52), rx: tubeR * 0.15, rz: tubeR * 0.15 },
    ],
    { sides: 8, side: new THREE.Vector3(0, 1, 0), capEnd: true },
  );
  return mergeSimple([frame, pin]);
}

/* ---------------- 权重 ---------------- */

/** 躯干：按高度在 hips / spine / chest / neck 之间平滑过渡。 */
function torsoWeights(p: THREE.Vector3): Array<[string, number]> {
  const t1 = sstep(1.0, 1.12, p.y);
  const t2 = sstep(1.17, 1.3, p.y);
  const t3 = sstep(1.44, 1.5, p.y);
  const out: Array<[string, number]> = [];
  if (1 - t1 > 0.002) out.push(['hips', 1 - t1]);
  if (t1 * (1 - t2) > 0.002) out.push(['spine', t1 * (1 - t2)]);
  if (t2 * (1 - t3) > 0.002) out.push(['chest', t2 * (1 - t3)]);
  if (t3 > 0.002) out.push(['neck', t3]);
  return out.length ? out : [['hips', 1]];
}

/** 手臂：上臂 → 前臂 → 手，肩顶与锁骨混合。 */
function armWeights(p: THREE.Vector3): Array<[string, number]> {
  const base = chainWeights(['upperArmL', 'foreArmL', 'handL'], [1.145, 0.885], 1, 0.045)(p);
  const t = sstep(1.4, 1.462, p.y) * 0.5;
  if (t <= 0.002) return base;
  const out: Array<[string, number]> = base.map(([n, w]) => [n, w * (1 - t)] as [string, number]);
  out.push(['clavL', t]);
  return out;
}

/** 腿：大腿 → 小腿 → 脚，大腿上端与髋混合。 */
function legWeights(p: THREE.Vector3): Array<[string, number]> {
  const base = chainWeights(['thighL', 'shinL', 'footL'], [0.5, 0.085], 1, 0.045)(p);
  const t = sstep(0.87, 0.96, p.y);
  if (t <= 0.002) return base;
  const out: Array<[string, number]> = base.map(([n, w]) => [n, w * (1 - t)] as [string, number]);
  out.push(['hips', t]);
  return out;
}

/** 手掌：整只手掌绑在手骨上。 */
const palmWeights = (): Array<[string, number]> => [['handL', 1]];

/** 四指：指根处与手掌混合，往下纯手指骨。 */
function fingerWeights(p: THREE.Vector3): Array<[string, number]> {
  const t = sstep(0.81, 0.795, p.y);
  if (t <= 0.002) return [['handL', 1]];
  if (t >= 0.998) return [['fingersL', 1]];
  return [
    ['handL', 1 - t],
    ['fingersL', t],
  ];
}

/** 拇指：根部与手掌混合，往下纯拇指骨。 */
function thumbWeights(p: THREE.Vector3): Array<[string, number]> {
  const t = sstep(0.862, 0.835, p.y);
  if (t <= 0.002) return [['handL', 1]];
  if (t >= 0.998) return [['thumbL', 1]];
  return [
    ['handL', 1 - t],
    ['thumbL', t],
  ];
}

/** 鞋：踝 → 脚掌 → 脚尖。 */
function bootWeights(p: THREE.Vector3): Array<[string, number]> {
  const foot = sstep(0.2, 0.1, p.y);
  const toe = sstep(0.05, 0.13, p.z);
  const out: Array<[string, number]> = [];
  if (1 - foot > 0.002) out.push(['shinL', 1 - foot]);
  if (foot * (1 - toe) > 0.002) out.push(['footL', foot * (1 - toe)]);
  if (foot * toe > 0.002) out.push(['toeL', foot * toe]);
  return out.length ? out : [['footL', 1]];
}

/** 肩膀：躯干 → 锁骨 → 上臂，过渡要连续，不能出现球形关节。 */
function shoulderWeights(p: THREE.Vector3): Array<[string, number]> {
  const a = sstep(0.02, 0.12, p.x);
  const b = sstep(0.13, 0.19, p.x);
  const out: Array<[string, number]> = [];
  if (1 - a > 0.002) out.push(['chest', 1 - a]);
  if (a * (1 - b) > 0.002) out.push(['clavL', a * (1 - b)]);
  if (b > 0.002) out.push(['upperArmL', b]);
  return out.length ? out : [['chest', 1]];
}

/**
 * 过肩背带：躯干段按横向位置 胸 → 锁骨（与肩梁一致）；
 * 上了肩之后必须与袖子、斗篷的肩部披片用同一条过渡（1.40 以下全跟上臂，肩顶混入一半锁骨）——
 * 背带夹在袖子与披片之间只差 1.3 mm，权重稍差一点，手臂一动它就从披片里戳出来。
 */
function strapWeights(p: THREE.Vector3): Array<[string, number]> {
  const a = sstep(0.02, 0.12, p.x);
  const b = sstep(0.13, 0.19, p.x);
  const t = sstep(1.4, 1.462, p.y) * 0.5;
  const out: Array<[string, number]> = [];
  if (1 - a > 0.002) out.push(['chest', 1 - a]);
  if (a * (1 - b) > 0.002) out.push(['clavL', a * (1 - b)]);
  if (a * b * (1 - t) > 0.002) out.push(['upperArmL', a * b * (1 - t)]);
  if (a * b * t > 0.002) out.push(['clavL', a * b * t]);
  return out.length ? out : [['chest', 1]];
}

/* ---------------- 外衣（上衣） ---------------- */

const V_HALF = 0.52; // V 领半角
const V_LOW = 1.26; // V 领最低点
const SHOULDER_TOP = 1.45; // 外衣上沿（肩线）
const TUNIC_BOTTOM = 0.972;

/** 外衣上沿：正前方是 V 形，其余绕到肩线高度。 */
function tunicTop(angle: number): number {
  const d = Math.abs(angDelta(angle, Math.PI / 2));
  if (d >= V_HALF) return SHOULDER_TOP;
  return V_LOW + (SHOULDER_TOP - V_LOW) * (d / V_HALF);
}

/** 外衣一列的角度分布：V 领附近加密，其余均匀。 */
function tunicColumns(): number[] {
  const cols: number[] = [];
  const nv = 10;
  for (let i = 0; i <= nv; i++) cols.push(Math.PI / 2 - V_HALF + ((2 * V_HALF) * i) / nv);
  const a0 = Math.PI / 2 + V_HALF;
  const a1 = Math.PI / 2 - V_HALF + Math.PI * 2;
  const rest = 30;
  for (let i = 1; i < rest; i++) cols.push(a0 + ((a1 - a0) * i) / rest);
  return cols;
}

/** 外衣表面：外扩量随高度变化（腰带上方略微鼓起）。 */
function tunicOffset(y: number): number {
  const bump = sstep(0.99, 1.03, y) * sstep(1.14, 1.03, y);
  return 0.003 + 0.007 * bump;
}

/**
 * 贴着外衣表面的一条带子（门襟缝线、胸带）。
 * 外扩量跟着外衣的起伏走，所以不会一半埋进布里、一半浮在外面。
 * extra 是外表面高出外衣多少，thick 是带子的厚度（往里嵌进布里）。
 */
function tunicBand(
  y0: number,
  y1: number,
  a0: number,
  a1: number,
  extra: number,
  thick: number,
  ny: number,
  na: number,
): THREE.BufferGeometry {
  const s = new Surf();
  const rows = ny + 1;
  const cols = na + 1;
  const outer: number[][] = [];
  const inner: number[][] = [];
  const p = new THREE.Vector3();
  for (let i = 0; i < rows; i++) {
    const y = y0 + ((y1 - y0) * i) / ny;
    const ro: number[] = [];
    const ri: number[] = [];
    for (let j = 0; j < cols; j++) {
      const a = a0 + ((a1 - a0) * j) / na;
      surfacePoint(TORSO, 0, y, a, tunicOffset(y) + extra, p);
      ro.push(s.v(p.clone()));
      surfacePoint(TORSO, 0, y, a, tunicOffset(y) + extra - thick, p);
      ri.push(s.v(p.clone()));
    }
    outer.push(ro);
    inner.push(ri);
  }
  // 剖面上某一点朝外的方向（用来定三角形绕序）
  const radial = (y: number, a: number): THREE.Vector3 => {
    const sec = sectionAt(TORSO, y);
    const e = 2 / sec.n;
    const c = Math.cos(a);
    const si = Math.sin(a);
    return new THREE.Vector3(
      sec.rx * Math.sign(c) * Math.pow(Math.abs(c), e),
      0,
      sec.zc + sec.rz * Math.sign(si) * Math.pow(Math.abs(si), e) - sec.zc,
    ).normalize();
  };
  const ref = new THREE.Vector3();
  for (let i = 0; i < rows - 1; i++) {
    const y = y0 + ((y1 - y0) * (i + 0.5)) / ny;
    for (let j = 0; j < cols - 1; j++) {
      const a = a0 + ((a1 - a0) * (j + 0.5)) / na;
      ref.copy(radial(y, a));
      s.quad(outer[i][j], outer[i + 1][j], outer[i + 1][j + 1], outer[i][j + 1], ref);
      ref.copy(radial(y, a)).negate();
      s.quad(inner[i][j], inner[i + 1][j], inner[i + 1][j + 1], inner[i][j + 1], ref);
    }
  }
  // 四条侧壁各自复制顶点，边缘是硬边
  const up = new THREE.Vector3(0, 1, 0);
  const down = new THREE.Vector3(0, -1, 0);
  for (let c = 0; c < cols - 1; c++) {
    s.quad(outer[rows - 1][c], outer[rows - 1][c + 1], inner[rows - 1][c + 1], inner[rows - 1][c], up);
    s.quad(outer[0][c], inner[0][c], inner[0][c + 1], outer[0][c + 1], down);
  }
  // 两条侧壁：法线是剖面上的切向（不是径向），绕序要按它来定
  const tangent = (a: number): THREE.Vector3 => new THREE.Vector3(-Math.sin(a), 0, Math.cos(a));
  for (let i = 0; i < rows - 1; i++) {
    s.quad(outer[i][0], outer[i + 1][0], inner[i + 1][0], inner[i][0], tangent(a0).negate());
    s.quad(outer[i][cols - 1], inner[i][cols - 1], inner[i + 1][cols - 1], outer[i + 1][cols - 1], tangent(a1));
  }
  return s.build();
}

/** 沙色多层探险服的外层（上衣）。 */
function buildTunic(b: MeshBuilder): void {
  const cols = tunicColumns();
  const rows = 17;
  const s = new Surf();
  const grid: number[][] = [];
  const p = new THREE.Vector3();
  for (let i = 0; i < rows; i++) {
    const row: number[] = [];
    for (let j = 0; j < cols.length; j++) {
      const a = cols[j];
      const top = tunicTop(a);
      const y = TUNIC_BOTTOM + (top - TUNIC_BOTTOM) * (i / (rows - 1));
      surfacePoint(TORSO, 0, y, a, tunicOffset(y), p);
      row.push(s.v(p.clone()));
    }
    grid.push(row);
  }
  const ref = new THREE.Vector3();
  for (let i = 0; i < rows - 1; i++) {
    for (let j = 0; j < cols.length; j++) {
      const j2 = (j + 1) % cols.length;
      const a = (cols[j] + cols[j2]) / 2;
      const y = TUNIC_BOTTOM + (tunicTop(a) - TUNIC_BOTTOM) * ((i + 0.5) / (rows - 1));
      const sec = sectionAt(TORSO, y);
      const e = 2 / sec.n;
      ref.set(
        sec.rx * Math.sign(Math.cos(a)) * Math.pow(Math.abs(Math.cos(a)), e),
        0,
        sec.zc + sec.rz * Math.sign(Math.sin(a)) * Math.pow(Math.abs(Math.sin(a)), e) - sec.zc,
      );
      s.quad(grid[i][j], grid[i + 1][j], grid[i + 1][j2], grid[i][j2], ref);
    }
  }
  b.add(s.build(), { color: dim(PAL.tunic, 0.42), shading: SHADE.cloth, weights: torsoWeights });

  // 领口滚边：沿 V 领上沿的一圈细管，遮住布料的切口（背面一圈被斗篷盖住就不做了）
  const front = cols.filter((a) => Math.abs(angDelta(a, Math.PI / 2)) <= V_HALF + 1e-6);
  const frontEdge: THREE.Vector3[] = [];
  for (const a of front) {
    const y = tunicTop(a);
    surfacePoint(TORSO, 0, y, a, tunicOffset(y) + 0.001, p);
    frontEdge.push(p.clone());
  }
  const collar = loft(
    frontEdge.map((q) => ({ p: q, rx: 0.0045, rz: 0.0045 })),
    { sides: 6 },
  );
  b.add(collar, { color: dim(PAL.tunicLight, 0.5), shading: SHADE.cloth, weights: torsoWeights });
}

/* ---------------- 身体装配 ---------------- */

/** 身体、服装与随身装备。头部、斗篷、长杖不在这里。 */
export function buildBody(b: MeshBuilder): void {
  buildTunic(b);

  // 内层（V 领里露出来的浅色衬衣）
  b.add(torsoBand(1.15, 1.44, { off: 0.002, sides: 28 }), { color: dim(PAL.inner, 0.44), shading: SHADE.cloth, weights: torsoWeights });
  // 脖子（皮肤）
  b.add(torsoBand(1.44, 1.57, { off: 0.002, sides: 26, capHigh: true }), { color: dim(PAL.skin, 0.58), shading: SHADE.skin, weights: torsoWeights });
  // 骨盆与臀部（裤子上端，深棕）
  b.add(torsoBand(0.86, 0.99, { off: 0.0015, sides: 28, capLow: true }), { color: dim(PAL.pants, 0.9), shading: SHADE.cloth, weights: torsoWeights });

  // 前襟：只用一条细的深色缝线表现门襟（胸口正中不再有硬边的浅色方块）
  b.add(
    tunicBand(TUNIC_BOTTOM, 1.285, Math.PI / 2 - 0.014, Math.PI / 2 + 0.014, 0.0022, 0.0044, 10, 2),
    { color: dim(PAL.tunicLine, 0.55), shading: SHADE.cloth, weights: torsoWeights },
  );

  buildShoulders(b);
  buildArms(b);
  buildLegs(b);
  buildBelt(b);
  buildHarness(b);
  buildScarf(b);
  buildLantern(b);
  buildPouches(b);
}

/** 肩部连接片：把躯干和上臂连成连续蒙皮，避免球形关节。 */
function buildShoulders(b: MeshBuilder): void {
  // 肩梁：贴着躯干侧壁爬到上臂外侧，把腋下的空隙补上
  const path = [
    { p: new THREE.Vector3(0.05, 1.396, 0), rx: 0.028, rz: 0.016 },
    { p: new THREE.Vector3(0.1, 1.424, 0), rx: 0.04, rz: 0.022 },
    { p: new THREE.Vector3(0.145, 1.441, 0), rx: 0.044, rz: 0.024 },
    { p: new THREE.Vector3(0.19, 1.443, 0), rx: 0.041, rz: 0.022 },
    { p: new THREE.Vector3(0.224, 1.416, 0), rx: 0.033, rz: 0.017 },
    { p: new THREE.Vector3(0.237, 1.368, 0), rx: 0.022, rz: 0.009 },
  ];
  const g = loft(
    path.map((r) => ({ p: r.p, rx: r.rx, rz: r.rz })),
    { sides: 14, side: new THREE.Vector3(0, 0, 1) },
  );
  b.addSym(g, { color: PAL.tunic, shading: SHADE.cloth, weights: shoulderWeights });
}

/** 手臂：短袖、卷边、露出的前臂、皮革护腕、露指手套。 */
function buildArms(b: MeshBuilder): void {
  buildSleeve(b);
  // 袖口卷边：加厚的一圈
  b.addSym(shellBand(ARM, 0.185, 1.19, 1.236, 0.01, 0.006, 16, 1), { color: PAL.tunicLight, shading: SHADE.cloth, weights: armWeights });
  // 前臂皮肤
  b.addSym(armBand(0.885, 1.19, { off: 0, sides: 14 }), { color: dim(PAL.skin, 0.58), shading: SHADE.skin, weights: armWeights });
  // 护腕
  b.addSym(shellBand(ARM, 0.185, 0.94, 1.062, 0.006, 0.006, 14, 2), { color: PAL.leather, shading: SHADE.leather, weights: armWeights });
  // 护腕上的两道细带
  b.addSym(shellBand(ARM, 0.185, 0.955, 0.973, 0.011, 0.005, 14, 1), { color: PAL.strap, shading: SHADE.leather, weights: armWeights });
  b.addSym(shellBand(ARM, 0.185, 1.028, 1.046, 0.011, 0.005, 14, 1), { color: PAL.strap, shading: SHADE.leather, weights: armWeights });
  // 护腕搭扣（外侧）
  const bracerBuckle = buckle(0.032, 0.026, 0.004, 0.012);
  b.addSym(bracerBuckle, {
    color: PAL.brass,
    shading: SHADE.brass,
    matrix: place(0.226, 0.995, 0, 0, Math.PI / 2, 0),
    weights: armWeights,
  });

  buildHand(b);
}

/**
 * 上臂的袖子：沿手臂剖面放样，中段（1.28–1.34）往外鼓 5 mm，
 * 袖口与肩头收回去——肩头要给过肩背带和斗篷披片让位
 * （披片内表面在手臂剖面外推 0.011，袖子不能超过 0.009）。
 */
function buildSleeve(b: MeshBuilder): void {
  const y0 = 1.19;
  const y1 = 1.462;
  const rows = 12;
  const sides = 16;
  const s = new Surf();
  const grid: number[][] = [];
  const p = new THREE.Vector3();
  for (let i = 0; i < rows; i++) {
    const y = y0 + ((y1 - y0) * i) / (rows - 1);
    const bulge = 0.005 * sstep(1.22, 1.28, y) * (1 - sstep(1.34, 1.395, y));
    const row: number[] = [];
    for (let j = 0; j < sides; j++) {
      const a = (j / sides) * Math.PI * 2;
      surfacePoint(ARM, 0.185, y, a, 0.004 + bulge, p);
      row.push(s.v(p.clone()));
    }
    grid.push(row);
  }
  const ref = new THREE.Vector3();
  for (let i = 0; i < rows - 1; i++) {
    const y = y0 + ((y1 - y0) * (i + 0.5)) / (rows - 1);
    const sec = sectionAt(ARM, y);
    const e = 2 / sec.n;
    for (let j = 0; j < sides; j++) {
      const j2 = (j + 1) % sides;
      const a = ((j + 0.5) / sides) * Math.PI * 2;
      const c = Math.cos(a);
      const si = Math.sin(a);
      ref.set(
        sec.rx * Math.sign(c) * Math.pow(Math.abs(c), e),
        0,
        sec.rz * Math.sign(si) * Math.pow(Math.abs(si), e),
      );
      s.quad(grid[i][j], grid[i + 1][j], grid[i + 1][j2], grid[i][j2], ref);
    }
  }
  b.addSym(s.build(), { color: PAL.tunic, shading: SHADE.cloth, weights: armWeights });
}

/** 露指手套：手背与掌根是深色皮革，四指与拇指是皮肤。 */
function buildHand(b: MeshBuilder): void {
  const x = 0.185;
  const palmRings: LoftRing[] = [
    { p: new THREE.Vector3(x, 0.888, 0.0), rx: 0.018, rz: 0.024, n: 3 },
    { p: new THREE.Vector3(x, 0.866, 0.001), rx: 0.021, rz: 0.028, n: 3 },
    { p: new THREE.Vector3(x, 0.84, 0.002), rx: 0.0225, rz: 0.029, n: 3 },
    { p: new THREE.Vector3(x, 0.815, 0.003), rx: 0.0235, rz: 0.025, n: 3 },
    { p: new THREE.Vector3(x, 0.799, 0.004), rx: 0.0215, rz: 0.018, n: 3 },
  ];
  b.addSym(loft(palmRings, { sides: 10 }), { color: PAL.leatherDark, shading: SHADE.leather, weights: palmWeights });
  // 腕口的皮革圈
  b.addSym(
    loft(
      [
        { p: new THREE.Vector3(x, 0.892, 0), rx: 0.017, rz: 0.025, n: 3 },
        { p: new THREE.Vector3(x, 0.878, 0), rx: 0.019, rz: 0.027, n: 3 },
        { p: new THREE.Vector3(x, 0.868, 0), rx: 0.018, rz: 0.026, n: 3 },
      ],
      { sides: 10 },
    ),
    { color: PAL.leatherDark, shading: SHADE.leather, weights: palmWeights },
  );
  // 手背上的黄铜铆钉
  b.addSym(ellipsoid(0.0055, 0.0055, 0.004, 8), {
    color: PAL.brass,
    shading: SHADE.brass,
    matrix: place(x + 0.016, 0.845, 0.002, 0, 0, Math.PI / 2),
    weights: palmWeights,
  });

  // 四指：从掌根往下自然下垂、略微弯曲，指尖约 y = 0.715
  const fingerX = [-0.0215, -0.0072, 0.0072, 0.0215];
  const tipY = [0.722, 0.715, 0.722, 0.74];
  const rootY = 0.802;
  for (let f = 0; f < 4; f++) {
    const fx = x + fingerX[f];
    const tip = tipY[f];
    const rings: LoftRing[] = [];
    const steps = 6;
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const y = rootY + (tip - rootY) * t;
      // 末端往掌心（-x）与前方（+z）微微卷
      const curl = sstep(0.55, 1, t);
      const px = fx - 0.004 * curl;
      const pz = 0.005 + 0.006 * curl;
      const r = 0.0103 - 0.0014 * t;
      rings.push({ p: new THREE.Vector3(px, y, pz), rx: r, rz: r * 0.92 });
    }
    b.addSym(loft(rings, { sides: 7 }), { color: dim(PAL.skin, 0.58), shading: SHADE.skin, weights: fingerWeights });
  }

  // 拇指：在手的内侧偏前
  const thumb: LoftRing[] = [];
  const tsteps = 5;
  for (let i = 0; i <= tsteps; i++) {
    const t = i / tsteps;
    const y = 0.848 - 0.073 * t;
    const px = 0.166 - 0.016 * t - 0.003 * sstep(0.6, 1, t);
    const pz = 0.022 + 0.019 * t;
    const r = 0.0105 - 0.0022 * t;
    thumb.push({ p: new THREE.Vector3(px, y, pz), rx: r, rz: r });
  }
  b.addSym(loft(thumb, { sides: 8 }), { color: dim(PAL.skin, 0.58), shading: SHADE.skin, weights: thumbWeights });
}

/** 腿：深棕长裤 + 棕色高筒皮靴。 */
function buildLegs(b: MeshBuilder): void {
  // 裤腿（LEG 表就是裤子的外表面）；膝盖与靴口上方的褶皱用一层阴影画出来
  b.addSym(legBand(0.085, 0.96, { off: 0, sides: 16 }), {
    color: dim(PAL.pants, 0.9),
    shading: SHADE.cloth,
    weights: legWeights,
    tint: (v, c) => {
      // 褶皱是斜的：折痕高度随绕腿的角度略有倾斜
      const a = Math.atan2(v.z, v.x - 0.092);
      const lean = Math.sin(a) * 0.014;
      const bands: Array<[number, number, number]> = [
        [0.452, 0.016, 0.3],
        [0.487, 0.014, 0.26],
        [0.532, 0.017, 0.22],
        [0.606, 0.02, 0.15],
        [0.716, 0.022, 0.11],
      ];
      let k = 0;
      for (const [y, w, s] of bands) k = Math.max(k, s * Math.exp(-(((v.y - y - lean) / w) ** 2)));
      if (k > 0.01) c.multiplyScalar(1 - Math.min(0.36, k));
    },
  });

  // 靴筒
  b.addSym(legBand(0.1, 0.43, { off: 0.01, sides: 16 }), { color: dim(PAL.boot, 0.78), shading: SHADE.leather, weights: bootWeights });
  // 靴口翻折的厚边
  b.addSym(shellBand(LEG, 0.092, 0.398, 0.432, 0.016, 0.007, 16, 1), { color: dim(PAL.bootLight, 0.8), shading: SHADE.leather, weights: bootWeights });
  // 靴带
  for (const y of [0.145, 0.245, 0.345]) {
    b.addSym(shellBand(LEG, 0.092, y, y + 0.013, 0.0125, 0.005, 16, 1), { color: PAL.strap, shading: SHADE.leather, weights: bootWeights });
  }
  // 靴带搭扣（外侧）
  for (const y of [0.1535, 0.2535, 0.3535]) {
    b.addSym(buckle(0.036, 0.028, 0.0042, 0.012), {
      color: PAL.brass,
      shading: SHADE.brass,
      matrix: place(0.092 + 0.062, y, 0, 0, Math.PI / 2, 0),
      weights: bootWeights,
    });
  }

  buildBootFoot(b);
}

/** 靴子的鞋面、鞋底与鞋跟（脚掌向前伸出，脚踝 → footL、脚尖 → toeL）。 */
function buildBootFoot(b: MeshBuilder): void {
  const x = 0.092;
  // 鞋面：从脚踝往前的一串截面
  const upper: LoftRing[] = [
    { p: new THREE.Vector3(x, 0.0765, -0.03), rx: 0.038, rz: 0.0485, n: 3 },
    { p: new THREE.Vector3(x, 0.0715, 0.0), rx: 0.046, rz: 0.0435, n: 3 },
    { p: new THREE.Vector3(x, 0.0615, 0.05), rx: 0.049, rz: 0.0335, n: 3 },
    { p: new THREE.Vector3(x, 0.0565, 0.1), rx: 0.05, rz: 0.0285, n: 3 },
    { p: new THREE.Vector3(x, 0.0525, 0.12), rx: 0.051, rz: 0.0265, n: 3 },
    { p: new THREE.Vector3(x, 0.05, 0.155), rx: 0.05, rz: 0.024, n: 3 },
    { p: new THREE.Vector3(x, 0.048, 0.183), rx: 0.046, rz: 0.021, n: 3 },
    { p: new THREE.Vector3(x, 0.0465, 0.2), rx: 0.037, rz: 0.018, n: 3 },
    { p: new THREE.Vector3(x, 0.045, 0.209), rx: 0.021, rz: 0.0135, n: 3 },
  ];
  b.addSym(loft(upper, { sides: 12, capEnd: true }), { color: dim(PAL.boot, 0.78), shading: SHADE.leather, weights: bootWeights });
  // 鞋底（贴地）
  const sole: LoftRing[] = [
    { p: new THREE.Vector3(x, 0.014, -0.012), rx: 0.038, rz: 0.014, n: 4 },
    { p: new THREE.Vector3(x, 0.014, 0.0), rx: 0.048, rz: 0.014, n: 4 },
    { p: new THREE.Vector3(x, 0.014, 0.08), rx: 0.056, rz: 0.013, n: 4 },
    { p: new THREE.Vector3(x, 0.014, 0.13), rx: 0.055, rz: 0.012, n: 4 },
    { p: new THREE.Vector3(x, 0.013, 0.17), rx: 0.049, rz: 0.011, n: 4 },
    { p: new THREE.Vector3(x, 0.012, 0.195), rx: 0.034, rz: 0.0095, n: 4 },
    { p: new THREE.Vector3(x, 0.011, 0.208), rx: 0.014, rz: 0.007, n: 4 },
  ];
  b.addSym(loft(sole, { sides: 12 }), { color: PAL.sole, shading: SHADE.leather, weights: bootWeights });
  // 鞋跟
  const heel: LoftRing[] = [
    { p: new THREE.Vector3(x, 0.026, -0.065), rx: 0.028, rz: 0.026, n: 4 },
    { p: new THREE.Vector3(x, 0.026, -0.04), rx: 0.033, rz: 0.026, n: 4 },
    { p: new THREE.Vector3(x, 0.026, -0.012), rx: 0.036, rz: 0.026, n: 4 },
  ];
  b.addSym(loft(heel, { sides: 12, capStart: true, capEnd: true }), { color: PAL.sole, shading: SHADE.leather, weights: bootWeights });
  // 正面交叉鞋带
  for (const sgn of [-1, 1]) {
    const lace: LoftRing[] = [
      { p: new THREE.Vector3(x + sgn * 0.032, 0.086, 0.022), rx: 0.0038, rz: 0.0038 },
      { p: new THREE.Vector3(x + sgn * 0.019, 0.094, 0.055), rx: 0.0038, rz: 0.0038 },
      { p: new THREE.Vector3(x - sgn * 0.004, 0.086, 0.086), rx: 0.0038, rz: 0.0038 },
      { p: new THREE.Vector3(x - sgn * 0.025, 0.07, 0.108), rx: 0.0038, rz: 0.0038 },
    ];
    b.addSym(loft(lace, { sides: 6 }), { color: PAL.strap, shading: SHADE.leather, weights: bootWeights });
  }
}

/** 腰带：宽皮带 + 黄铜搭扣 + 皮带环。 */
function buildBelt(b: MeshBuilder): void {
  // 主腰带：内壁 0.006、外壁 0.014，把外衣的表面（最多 0.010）整个盖住。
  // 下沿 0.955 正好是外衣下摆布料的起点，布料从腰带底下钻出来，不会互相穿插。
  b.add(shellBand(TORSO, 0, 0.955, 1.025, 0.014, 0.008, 26, 2), { color: PAL.leather, shading: SHADE.leather, weights: torsoWeights });
  // 正面大号搭扣
  const fz = surfacePoint(TORSO, 0, 0.99, Math.PI / 2, 0.014).z;
  b.add(buckle(0.075, 0.05, 0.007, 0.016), {
    color: PAL.brass,
    shading: SHADE.brass,
    matrix: place(0, 0.99, fz + 0.012),
    weights: torsoWeights,
  });
  // 腰带环：背面与两侧
  for (const a of [0, Math.PI, -Math.PI / 2 - 0.55, -Math.PI / 2 + 0.55]) {
    b.add(
      torsoPatch({ y0: 0.95, y1: 1.032, a0: a - 0.075, a1: a + 0.075, off: 0.023, thick: 0.005, ny: 4, na: 4 }),
      { color: PAL.leatherDark, shading: SHADE.leather, weights: torsoWeights },
    );
  }
}

/** 胸部背带：两条过肩背带 + 胸前横带 + 黄铜搭扣与能量宝石。 */
function buildHarness(b: MeshBuilder): void {
  const strapA = Math.PI / 2 - 0.3;
  // 胸前那一条（腰带 → 胸带）：贴在外衣表面上，弧宽约 2.6–3 cm
  b.add(
    tunicBand(0.985, 1.352, strapA - 0.095, strapA + 0.095, 0.003, 0.006, 12, 4),
    { color: PAL.strap, shading: SHADE.leather, weights: torsoWeights },
  );
  // 背面那一条
  const backA = -Math.PI / 2 + 0.42;
  b.add(
    torsoPatch({ y0: 0.985, y1: 1.352, a0: backA - 0.115, a1: backA + 0.115, off: 0.005, thick: 0.009, ny: 12, na: 6 }),
    { color: PAL.strap, shading: SHADE.leather, weights: torsoWeights },
  );
  // 过肩的那一段：沿三维曲线从胸口翻过肩头落到后背。
  // 肩部披片（cloak.ts）盖住手臂剖面 −1.72…1.72 弧度、1.292…1.462 的整段；背带在披片底下的那一段
  // 反正看不见，不建——留着只会在手臂抬起时从披片里戳出来（披片在肩顶只有两排顶点，弦会切进名义
  // 表面约 2 mm，而背带在袖子与披片之间只剩 1.3 mm 余量）。前后各留一小段伸进披片底下。
  const p = new THREE.Vector3();
  const radial = (y: number, a: number): THREE.Vector3 => {
    surfacePoint(TORSO, 0, y, a, 0, p);
    const sec = sectionAt(TORSO, y);
    return new THREE.Vector3(p.x, 0, p.z - sec.zc).normalize();
  };
  const armRadial = (q: THREE.Vector3): THREE.Vector3 => new THREE.Vector3(q.x - 0.185, 0, q.z).normalize();
  // 肩上那几段贴着袖子走：中心线在手臂剖面外推 0.0072、半厚 0.0025，外表面 0.0097 < 披片内表面 0.011
  const armRibbon = (y: number, a: number): RibbonPoint => {
    const q = armPoint(y, a, 0.0072).clone();
    return { p: q, hint: armRadial(q) };
  };
  const front: RibbonPoint[] = [
    { p: surfacePoint(TORSO, 0, 1.352, strapA, 0.006).clone(), hint: radial(1.352, strapA) },
    { p: surfacePoint(TORSO, 0, 1.408, 0.86, 0.005).clone(), hint: new THREE.Vector3(0.35, 0.85, 0.4) },
    // 肩头：肩梁顶面上、披片上沿的正下方
    { p: new THREE.Vector3(0.145, 1.452, 0.036), hint: new THREE.Vector3(0.3, 0.88, 0.37) },
    // 翻过袖子前上缘，钻进披片前缘（1.72）底下，再顺着袖子前面往下走一小段
    armRibbon(1.435, 1.45),
    armRibbon(1.405, 1.25),
  ];
  const back: RibbonPoint[] = [
    // 从披片后缘（−1.72）底下伸出来的一小段
    armRibbon(1.372, -1.38),
    { p: surfacePoint(TORSO, 0, 1.3, -Math.PI / 2 + 0.5, 0.0045).clone(), hint: radial(1.3, -Math.PI / 2 + 0.5) },
    { p: surfacePoint(TORSO, 0, 1.16, backA, 0.0045).clone(), hint: radial(1.16, backA) },
    { p: surfacePoint(TORSO, 0, 0.962, backA, 0.004).clone(), hint: radial(0.962, backA) },
  ];
  // 权重按横向位置走（胸 → 锁骨 → 上臂），肩上一段与袖子、肩部披片用同一条过渡：
  // 肩上的那一段必须跟着手臂转，否则手臂一垂背带就从披片里戳出来。
  const strapOpts = { color: PAL.strap, shading: SHADE.leather, weights: strapWeights };
  // 半厚与宽度：胸前保持原来的厚度，上了肩收薄收窄（塞进袖子与披片之间的空隙）
  b.addSym(
    ribbon(front, (t) => 0.016 - 0.005 * sstep(0.2, 0.55, t), (t) => 0.0048 - 0.0023 * sstep(0.25, 0.7, t), 8, true, true),
    strapOpts,
  );
  b.addSym(ribbon(back, 0.016, 0.0048, 8, true, true), strapOpts);

  // 胸前横带
  b.add(
    torsoPatch({ y0: 1.322, y1: 1.368, a0: Math.PI / 2 - 0.62, a1: Math.PI / 2 + 0.62, off: 0.005, thick: 0.009, ny: 3, na: 16 }),
    { color: PAL.strap, shading: SHADE.leather, weights: torsoWeights },
  );
  // 横带中央的黄铜搭扣与能量宝石
  const cz = surfacePoint(TORSO, 0, 1.345, Math.PI / 2, 0.014).z;
  b.add(buckle(0.05, 0.036, 0.005, 0.014), {
    color: PAL.brass,
    shading: SHADE.brass,
    matrix: place(0, 1.345, cz + 0.006),
    weights: torsoWeights,
  });
  b.add(ellipsoid(0.008, 0.0095, 0.005, 10), {
    color: PAL.energy,
    shading: SHADE.energy,
    matrix: place(0, 1.345, cz + 0.007),
    weights: torsoWeights,
  });
  // 肩带正面的搭扣
  const bz = surfacePoint(TORSO, 0, 1.245, strapA, 0.014).z;
  const bx = surfacePoint(TORSO, 0, 1.245, strapA, 0.014).x;
  b.addSym(buckle(0.034, 0.026, 0.0042, 0.012), {
    color: PAL.brass,
    shading: SHADE.brass,
    matrix: place(bx, 1.245, bz + 0.004),
    weights: torsoWeights,
  });
  // 胸前垂带上的一颗小黄铜扣（把带子扣在外衣上）
  const cbx = surfacePoint(TORSO, 0, 1.12, strapA, 0.011).x;
  const cbz = surfacePoint(TORSO, 0, 1.12, strapA, 0.011).z;
  b.add(buckle(0.026, 0.02, 0.0034, 0.01), {
    color: PAL.brass,
    shading: SHADE.brass,
    matrix: place(cbx, 1.12, cbz + 0.004),
    weights: torsoWeights,
  });
}

/** 结的位置（正面偏左 = 人物右肩前）的方向角。 */
const SCARF_KNOT_A = 2.35;

/** 斗篷披肩（cloak.ts 的躯干壳）的上沿：两侧 1.441、背面 1.469。 */
function mantleTopAt(a: number): number {
  return 1.441 + 0.014 * (1 - Math.sin(a));
}

/**
 * 围巾绕脖那一圈在某个角度上的样子。
 *
 * 前半圈维持原来的围裹形状；后半圈（落在斗篷披肩覆盖的那一段）整体抬高，
 * 下沿始终压在披肩上沿之上——既不会钻进斗篷的壳里，也不会垂到披肩下缘。
 */
function scarfRing(a: number): { p: THREE.Vector3; hw: number; ht: number } {
  const bulge = Math.max(0, Math.cos(a - 0.85)); // 左前方鼓出（搭到肩上的那片）
  const back = Math.max(0, -Math.sin(a));
  const rx = 0.088 + 0.02 * bulge;
  const rz = 0.086 + 0.016 * bulge;
  const y = 1.452 + 0.018 * Math.cos(a - 0.85) - 0.006 * Math.max(0, Math.sin(a));
  const hw = 0.016 + 0.013 * bulge + 0.005 * back;
  const bottom = y - hw;
  // 到披肩正面开口中心的角距离：开口里（w < 0.72）不抬，进了披肩的范围就抬起来
  const w = Math.abs(angDelta(a, 1.64));
  const s = sstep(0.72, 0.9, w);
  const lift = Math.max(0, mantleTopAt(a) + 0.006 - bottom) * s;
  return {
    p: new THREE.Vector3(rx * Math.cos(a), bottom + lift + hw, rz * Math.sin(a)),
    hw,
    ht: 0.0055 + 0.0012 * bulge,
  };
}

/**
 * 布带的顶点色：沿长度方向的纵向褶皱 + 中线上的横向折痕 + 边缘压暗。
 * 用最近的路径点算出「纵向进度」与「离中线的距离」，所以各段布的褶皱互相对不齐。
 */
function clothTint(
  pts: readonly RibbonPoint[],
  widths: readonly number[],
  phase: number,
  folds: number,
): (p: THREE.Vector3, c: THREE.Color) => void {
  const n = pts.length;
  return (p, c) => {
    let bi = 0;
    let bd = Infinity;
    for (let i = 0; i < n; i++) {
      const d = p.distanceToSquared(pts[i].p);
      if (d < bd) {
        bd = d;
        bi = i;
      }
    }
    const dir = new THREE.Vector3()
      .subVectors(pts[Math.min(n - 1, bi + 1)].p, pts[Math.max(0, bi - 1)].p)
      .normalize();
    const off = new THREE.Vector3().subVectors(p, pts[bi].p);
    const w = widths[bi] ?? widths[0] ?? 0.02;
    const u = Math.min(1, new THREE.Vector3().crossVectors(dir, off).length() / Math.max(1e-4, w));
    const t = n > 1 ? bi / (n - 1) : 0;
    const fold = Math.sin(t * folds * Math.PI * 2 + phase);
    const crease = Math.exp(-((u / 0.42) ** 2));
    const edge = u ** 3;
    const shade = 1 - 0.1 * (0.5 + 0.5 * fold) - 0.12 * crease - 0.09 * edge;
    c.multiplyScalar(Math.max(0.45, shade));
  };
}

/** 沿一条折线算「路径参数」（第几个路径点，可带小数）：把顶点投影到离它最近的那一段上。 */
function pathParam(p: THREE.Vector3, path: readonly THREE.Vector3[]): number {
  const ab = new THREE.Vector3();
  const q = new THREE.Vector3();
  let best = 0;
  let bd = Infinity;
  for (let i = 0; i < path.length - 1; i++) {
    ab.subVectors(path[i + 1], path[i]);
    const t = THREE.MathUtils.clamp(q.subVectors(p, path[i]).dot(ab) / ab.lengthSq(), 0, 1);
    const d = q.copy(path[i]).addScaledVector(ab, t).distanceToSquared(p);
    if (d < bd) {
      bd = d;
      best = i + t;
    }
  }
  return best;
}

/**
 * 围巾前片的权重：颈圈到胸口那一小段跟着躯干（钉死在颈圈上），
 * 再往下交给弹簧链 scarfF1–F3（骨骼在第 2 / 4 / 6 个路径点上），相邻两节线性混合，弯折处不出硬棱。
 */
function scarfFrontWeights(path: readonly THREE.Vector3[]): WeightFn {
  return (p) => {
    const t = pathParam(p, path);
    const k = sstep(1.3, 2.1, t);
    const out: Array<[string, number]> = torsoWeights(p).map(([n, w]) => [n, w * (1 - k)]);
    if (k > 0.002) {
      const u = THREE.MathUtils.clamp((t - 2) / 2, 0, 2);
      if (u <= 1) out.push(['scarfF1', k * (1 - u)], ['scarfF2', k * u]);
      else out.push(['scarfF2', k * (2 - u)], ['scarfF3', k * (u - 1)]);
    }
    return out;
  };
}

/**
 * 后领口垂片的权重：上沿跟着躯干（压在颈圈背面），往下逐渐交给弹簧链 scarf1–2
 * （骨骼在垂片上沿 1.492 与下沿 1.447）。
 */
function scarfBackWeights(p: THREE.Vector3): Array<[string, number]> {
  const s = THREE.MathUtils.clamp((1.492 - p.y) / 0.045, 0, 1.15);
  const k = sstep(0, 0.3, s);
  const out: Array<[string, number]> = torsoWeights(p).map(([n, w]) => [n, w * (1 - k)]);
  if (k > 0.002) {
    const u = Math.min(1, s);
    out.push(['scarf1', k * (1 - u)], ['scarf2', k * u]);
  }
  return out;
}

/**
 * 围巾：脖子上一圈厚实的围裹 + 胸前一片 + 肩前一处结 + 后领口的一片短垂片。
 *
 * 设定图里背面没有长飘带——围巾在背面是兜在颈后的一片 cowl，下沿压在斗篷披肩
 * （cloak.ts 的躯干壳，上沿背面 1.469、两侧 1.441）的上沿之上。
 * 所以围裹的后半圈要抬到披肩上沿之上，既不会钻进斗篷的壳里，也不会垂到披肩下缘；
 * 胸前垂片的下半段与后领口的垂片交给弹簧链（character.ts），随气流、惯性和重力摆动。
 */
function buildScarf(b: MeshBuilder): void {
  const color = dim(PAL.scarf, 0.62);

  // ① 斜绕颈部的一整圈：左前高、右后低，宽度从左前的宽片收到右侧的窄带
  const NC = 44;
  const ring: RibbonPoint[] = [];
  const ringW: number[] = [];
  const ringT: number[] = [];
  for (let i = 0; i <= NC; i++) {
    const a = (i / NC) * Math.PI * 2;
    const s = scarfRing(a);
    ring.push({ p: s.p, hint: new THREE.Vector3(Math.cos(a), 0, Math.sin(a)) });
    ringW.push(s.hw);
    ringT.push(s.ht);
  }
  b.add(
    ribbon(
      ring,
      (t) => ringW[Math.round(t * NC)],
      (t) => ringT[Math.round(t * NC)],
      8,
      false,
    ),
    { color, shading: SHADE.cloth, weights: torsoWeights, tint: clothTint(ring, ringW, 0.4, 6) },
  );

  // ② 前片：从颈圈左前垂到左胸前。跨过胸前横带时多让出 2 cm，压在带子外面而不穿插。
  const frontPath: Array<[number, number, number]> = [
    [1.452, 0.88, 0.012],
    [1.432, 0.98, 0.016],
    [1.404, 1.06, 0.024],
    [1.37, 1.12, 0.028],
    [1.332, 1.17, 0.028],
    [1.292, 1.21, 0.024],
    [1.258, 1.245, 0.018],
    [1.226, 1.266, 0.016],
  ];
  const frontW = [0.026, 0.026, 0.029, 0.031, 0.031, 0.029, 0.024, 0.016, 0.006];
  const ringJoin = scarfRing(0.85);
  const front: RibbonPoint[] = [
    // 起点接在颈圈左前，布带从这里顺下来不断开
    { p: ringJoin.p.clone(), hint: new THREE.Vector3(0.64, 0.1, 0.76) },
    ...frontPath.map(([y, a, off]) => {
      const p = torsoPoint(y, a, off);
      return { p, hint: new THREE.Vector3(p.x, 0.06, p.z).normalize() };
    }),
  ];
  b.add(ribbon(front, (t) => frontW[Math.min(frontW.length - 1, Math.round(t * (frontW.length - 1)))], 0.006, 8), {
    color,
    shading: SHADE.cloth,
    weights: scarfFrontWeights(front.map((f) => f.p)),
    tint: clothTint(front, frontW, 1.7, 3),
  });

  // ③ 正面偏右（人物右肩前）的一处交叠：一小束绞在一起的布 + 一条掖进去的布头
  const knot = new THREE.Vector3(-0.073, 1.446, 0.072);
  const knotPts: RibbonPoint[] = [];
  for (let i = 0; i <= 9; i++) {
    const t = i / 9;
    const ang = SCARF_KNOT_A + t * Math.PI * 2.4;
    const rr = 0.026 * (1 - 0.3 * t);
    knotPts.push({
      p: new THREE.Vector3(
        knot.x + Math.cos(ang) * rr * 0.85,
        knot.y + 0.026 * (t - 0.3),
        knot.z + Math.sin(ang) * rr,
      ),
      hint: new THREE.Vector3(Math.cos(ang), 0.25, Math.sin(ang)),
    });
  }
  b.add(ribbon(knotPts, 0.022, 0.0055, 8), {
    color,
    shading: SHADE.cloth,
    weights: torsoWeights,
    tint: clothTint(knotPts, knotPts.map(() => 0.022), 3.4, 2),
  });
  // 掖进结里的布头
  const flap: RibbonPoint[] = [
    { p: new THREE.Vector3(-0.05, 1.462, 0.068), hint: new THREE.Vector3(-0.5, 0.1, 0.85) },
    { p: new THREE.Vector3(-0.028, 1.455, 0.079), hint: new THREE.Vector3(-0.5, 0.1, 0.85) },
    { p: new THREE.Vector3(-0.012, 1.442, 0.086), hint: new THREE.Vector3(-0.5, 0.1, 0.85) },
  ];
  b.add(ribbon(flap, (t) => 0.017 - 0.006 * t, 0.004, 6), {
    color,
    shading: SHADE.cloth,
    weights: torsoWeights,
    tint: clothTint(flap, [0.017, 0.014, 0.011], 4.2, 1),
  });

  // ④ 后领口的短垂片：设定图背面那一片兜在颈后的布。根部压在颈圈背面，下沿搭在斗篷披肩的上沿之上，
  //    整片交给弹簧链（scarf1–2）——跑动时向后掀起、下落时上扬。
  {
    const NCB = 12;
    const top: THREE.Vector3[] = [];
    const bottom: THREE.Vector3[] = [];
    for (let i = 0; i <= NCB; i++) {
      const t = i / NCB;
      const a = Math.PI * 1.5 + (t * 2 - 1) * 1.05;
      const s = Math.pow(Math.sin(Math.PI * t), 1.1);
      const ringY = scarfRing(a).p.y;
      // 上沿：颈圈背面的中线（藏进颈圈的厚度里）
      top.push(new THREE.Vector3(0.091 * Math.cos(a), ringY, 0.089 * Math.sin(a)));
      // 下沿：贴着披肩外表面（外推 0.017 > 披肩的 0.009）；中间垂到核心座上方，
      // 两端收进颈圈里面（颈圈下沿比它的中线低 2 cm）——端面露在外面会成一块锯齿状的切口
      bottom.push(torsoPoint(THREE.MathUtils.lerp(ringY - 0.008, 1.4337, s), a, 0.017));
    }
    const mid = top.map((p, i) => p.clone().add(bottom[i]).multiplyScalar(0.5));
    const cowl: RibbonPoint[] = [];
    const cowlW: number[] = [];
    const d = new THREE.Vector3();
    const tan = new THREE.Vector3();
    for (let i = 0; i <= NCB; i++) {
      d.subVectors(bottom[i], top[i]);
      cowlW.push(d.length() * 0.5);
      d.normalize();
      tan.subVectors(mid[Math.min(NCB, i + 1)], mid[Math.max(0, i - 1)]).normalize();
      // 布面法线 = 切线 × 宽度方向（宽度方向 = 上沿 → 下沿），这样扁带的上沿落在 top、下沿落在 bottom
      cowl.push({ p: mid[i], hint: new THREE.Vector3().crossVectors(tan, d).normalize() });
    }
    b.add(ribbon(cowl, (t) => cowlW[Math.round(t * NCB)], 0.0045, 8, true, true), {
      color,
      shading: SHADE.cloth,
      weights: scarfBackWeights,
      tint: clothTint(cowl, cowlW, 5.1, 2),
    });
  }
}


/** 探索灯：挂在左前胯，黄铜提环 + 灯笼形框 + 暖黄发光玻璃。 */
function buildLantern(b: MeshBuilder): void {
  const x = 0.178;
  const z = 0.085;
  // 提环
  b.add(new THREE.TorusGeometry(0.012, 0.003, 6, 16), {
    color: PAL.brass,
    shading: SHADE.brass,
    matrix: place(x, 0.926, z),
    bone: 'lantern',
  });
  // 顶盖（剖面自下而上：lathe 的绕序跟着剖面方向，反过来会让整块几何内外翻转）
  b.add(
    lathe(
      [
        [0.034, 0.889],
        [0.033, 0.896],
        [0.026, 0.904],
        [0.012, 0.918],
        [0.004, 0.928],
      ],
      12,
    ),
    { color: PAL.brass, shading: SHADE.brass, matrix: place(x, 0, z), bone: 'lantern' },
  );
  // 玻璃
  b.add(
    lathe(
      [
        [0.001, 0.781],
        [0.016, 0.786],
        [0.027, 0.8],
        [0.03, 0.84],
        [0.028, 0.874],
        [0.018, 0.886],
        [0.001, 0.892],
      ],
      12,
    ),
    { color: PAL.lantern, shading: SHADE.lamp, matrix: place(x, 0, z), bone: 'lantern' },
  );
  // 灯芯
  b.add(ellipsoid(0.0085, 0.014, 0.0085, 8), {
    color: PAL.lanternCore,
    shading: SHADE.lampCore,
    matrix: place(x, 0.836, z),
    bone: 'lantern',
  });
  // 四根框架柱
  for (let i = 0; i < 4; i++) {
    const a = (i / 4) * Math.PI * 2 + Math.PI / 4;
    const px = x + Math.cos(a) * 0.032;
    const pz = z + Math.sin(a) * 0.032;
    b.add(
      loft(
        [
          { p: new THREE.Vector3(px, 0.892, pz), rx: 0.0034, rz: 0.0034 },
          { p: new THREE.Vector3(px, 0.855, pz), rx: 0.0034, rz: 0.0034 },
          { p: new THREE.Vector3(px, 0.81, pz), rx: 0.0034, rz: 0.0034 },
          { p: new THREE.Vector3(px, 0.784, pz), rx: 0.0034, rz: 0.0034 },
        ],
        { sides: 5 },
      ),
      { color: PAL.brass, shading: SHADE.brass, bone: 'lantern' },
    );
  }
  // 底座
  b.add(
    lathe(
      [
        [0.004, 0.761],
        [0.018, 0.764],
        [0.033, 0.775],
        [0.035, 0.786],
      ],
      12,
    ),
    { color: PAL.brass, shading: SHADE.brass, matrix: place(x, 0, z), bone: 'lantern' },
  );
}

/** 腰间工具包：右胯一个大的（左后胯一个小的是镜像件）。 */
function buildPouches(b: MeshBuilder): void {
  // 右胯的大包（皮面 + 翻盖 + 搭扣）
  const body = loft(
    [
      { p: new THREE.Vector3(0, 0.07, 0), rx: 0.042, rz: 0.03, n: 4 },
      { p: new THREE.Vector3(0, 0.034, 0), rx: 0.047, rz: 0.034, n: 4 },
      { p: new THREE.Vector3(0, -0.012, 0), rx: 0.046, rz: 0.033, n: 4 },
      { p: new THREE.Vector3(0, -0.056, 0), rx: 0.039, rz: 0.027, n: 4 },
    ],
    { sides: 12, capStart: true, capEnd: true },
  );
  b.add(body, {
    color: PAL.leather,
    shading: SHADE.leather,
    matrix: place(-0.232, 0.878, -0.035, 0.1, 0, -0.26),
    bone: 'pouchR',
  });
  // 翻盖
  const flap = loft(
    [
      { p: new THREE.Vector3(0, 0.004, 0), rx: 0.048, rz: 0.034, n: 4 },
      { p: new THREE.Vector3(0, -0.024, 0.005), rx: 0.049, rz: 0.035, n: 4 },
      { p: new THREE.Vector3(0, -0.048, 0.008), rx: 0.044, rz: 0.031, n: 4 },
    ],
    { sides: 12, capEnd: true },
  );
  b.add(flap, {
    color: PAL.leatherDark,
    shading: SHADE.leather,
    matrix: place(-0.232, 0.938, -0.03, 0.1, 0, -0.26),
    bone: 'pouchR',
  });
  b.add(buckle(0.03, 0.024, 0.0038, 0.012), {
    color: PAL.brass,
    shading: SHADE.brass,
    matrix: place(-0.228, 0.898, -0.006, 0.1, 0, -0.26),
    bone: 'pouchR',
  });

  // 左后胯的小包
  const small = loft(
    [
      { p: new THREE.Vector3(0, 0.04, 0), rx: 0.027, rz: 0.021, n: 4 },
      { p: new THREE.Vector3(0, 0.012, 0), rx: 0.029, rz: 0.023, n: 4 },
      { p: new THREE.Vector3(0, -0.024, 0), rx: 0.026, rz: 0.02, n: 4 },
    ],
    { sides: 10, capStart: true, capEnd: true },
  );
  b.add(small, {
    color: PAL.leatherDark,
    shading: SHADE.leather,
    matrix: place(0.208, 0.902, -0.086, -0.12, 0, 0.24),
    bone: 'pouchL',
  });
  b.add(buckle(0.024, 0.019, 0.0032, 0.01), {
    color: PAL.brass,
    shading: SHADE.brass,
    matrix: place(0.204, 0.9, -0.066, -0.12, 0, 0.24),
    bone: 'pouchL',
  });
}

/* ---------------- 外衣下摆（布料） ---------------- */

export interface Hem {
  /** 加到角色根节点下的网格（与 SkinnedMesh 平级，父节点就是角色根）。 */
  object: THREE.Object3D;
  /** air：相对气流速度（世界空间，= 风速 − 人物速度）；capsules：人体碰撞胶囊（世界空间）。 */
  update(dt: number, air: THREE.Vector3, capsules: readonly Capsule[]): void;
  /** 传送/复活后把布料贴回静止形状。 */
  reset(): void;
}

const HEM_COLS = 25;
const HEM_ROWS = 9;
/**
 * 下摆各行的高度：上沿（0.955）藏在腰带底下，往下逐行张开成 A 字形，
 * 最后一行是尖角锯齿形的底沿（最低处约 y = 0.66）。
 */
const HEM_ROW_Y = [0.955, 0.932, 0.905, 0.878, 0.85, 0.822, 0.795, 0.77, 0.748];
/** 下摆各行的半径（侧向半宽 / 前后半厚）。上沿贴着腰带，下沿要躲开大腿。 */
const HEM_RX = [0.1693, 0.1775, 0.1805, 0.183, 0.185, 0.1865, 0.1875, 0.1885, 0.1895];
const HEM_RZ = [0.111, 0.1215, 0.1265, 0.1305, 0.1335, 0.1355, 0.137, 0.138, 0.139];
const HEM_ZC = -0.0043;
/** 正面开衩：上沿是闭合的，往下裂开。 */
const HEM_SLIT_MAX = 0.16;
/** 底沿的尖角：三个朝下的尖角（正面偏左、背心、正面偏右）。 */
const HEM_SPIKE_DEPTH = 0.09;
const HEM_SPIKE_COLS = [4, 12, 20];

/** 底沿的尖角起伏：三处朝下的尖角，之间是平缓的弧。 */
function hemSpike(c: number): number {
  let k = 0;
  for (const p of HEM_SPIKE_COLS) {
    const d = Math.abs(c - p);
    k = Math.max(k, 1 - d / 1.35);
  }
  return k < 0 ? 0 : k;
}

/** 外衣下摆的动态布料网格。 */
export function createHem(rig: Rig, mats: ToonMaterials): Hem {
  const hipsRest = new THREE.Vector3(0, 0.98, 0);
  // 静止形状（模型空间）：上沿落在腰带底下的躯干剖面上，往下按 A 字形逐行放大
  const rest = new Float32Array(HEM_COLS * HEM_ROWS * 3);
  const top = new THREE.Vector3();
  for (let r = 0; r < HEM_ROWS; r++) {
    const y = HEM_ROW_Y[r];
    const slit = HEM_SLIT_MAX * (1 - sstep(0.86, 0.95, y));
    // 逐行相对上沿的放大系数
    const fx = HEM_RX[r] / HEM_RX[0];
    const fz = HEM_RZ[r] / HEM_RZ[0];
    for (let c = 0; c < HEM_COLS; c++) {
      let a = Math.PI / 2 + (Math.PI * 2 * c) / (HEM_COLS - 1);
      // 首尾两列在正面分开，形成开衩
      if (c === 0) a += slit;
      else if (c === HEM_COLS - 1) a -= slit;
      torsoPoint(0.955, a, 0.0025, top);
      const k = (r * HEM_COLS + c) * 3;
      rest[k] = top.x * fx;
      rest[k + 1] = r === HEM_ROWS - 1 ? y - HEM_SPIKE_DEPTH * hemSpike(c) : y;
      rest[k + 2] = HEM_ZC + (top.z - HEM_ZC) * fz;
    }
  }

  const cloth = new Cloth({
    rows: HEM_ROWS,
    cols: HEM_COLS,
    rest,
    damping: 0.97,
    gravity: 1,
    drag: 0.68,
    stretch: 1,
    bend: 0.44,
    radius: 0.011,
    iterations: 6,
  });
  // 上沿钉在髋骨上；正面开衩以上那几排也钉住，前襟才不会自己裂开
  const pinned: number[] = [];
  for (let c = 0; c < HEM_COLS; c++) pinned.push(c);
  for (let r = 1; r <= 3; r++) {
    pinned.push(r * HEM_COLS);
    pinned.push(r * HEM_COLS + HEM_COLS - 1);
  }
  for (const i of pinned) cloth.setPin(i, 1);

  // 网格：外层 + 内层（相隔 5 mm）+ 底沿封边
  const count = HEM_ROWS * HEM_COLS;
  const pos = new Float32Array(count * 3 * 2 + HEM_COLS * 2 * 3);
  const colors = new Float32Array(pos.length);
  const cOuter = new THREE.Color(dim(PAL.tunic, 0.42));
  const cHem = new THREE.Color(dim(PAL.tunicShade, 0.42));
  const cInner = new THREE.Color(dim(PAL.inner, 0.44));
  const idx: number[] = [];
  for (let r = 0; r < HEM_ROWS - 1; r++) {
    for (let c = 0; c < HEM_COLS - 1; c++) {
      const a = r * HEM_COLS + c;
      const b = (r + 1) * HEM_COLS + c;
      idx.push(a, b, a + 1, a + 1, b, b + 1);
    }
  }
  for (let r = 0; r < HEM_ROWS - 1; r++) {
    for (let c = 0; c < HEM_COLS - 1; c++) {
      const a = count + r * HEM_COLS + c;
      const b = count + (r + 1) * HEM_COLS + c;
      idx.push(a, a + 1, b, a + 1, b + 1, b);
    }
  }
  // 底沿封边（外层底排 → 内层底排）
  const rimBase = count * 2;
  for (let c = 0; c < HEM_COLS - 1; c++) {
    const o0 = rimBase + c * 2;
    const o1 = rimBase + (c + 1) * 2;
    const i0 = o0 + 1;
    const i1 = o1 + 1;
    idx.push(o0, i0, o1, i1, i0, i1);
  }
  // 颜色：外层（末行是滚边）、内层、封边
  for (let r = 0; r < HEM_ROWS; r++) {
    for (let c = 0; c < HEM_COLS; c++) {
      const i = r * HEM_COLS + c;
      const col = r === HEM_ROWS - 1 ? cHem : cOuter;
      colors[i * 3] = col.r;
      colors[i * 3 + 1] = col.g;
      colors[i * 3 + 2] = col.b;
      const j = count + i;
      colors[j * 3] = cInner.r;
      colors[j * 3 + 1] = cInner.g;
      colors[j * 3 + 2] = cInner.b;
    }
  }
  for (let c = 0; c < HEM_COLS; c++) {
    const i = rimBase + c * 2;
    colors[i * 3] = cHem.r;
    colors[i * 3 + 1] = cHem.g;
    colors[i * 3 + 2] = cHem.b;
    colors[(i + 1) * 3] = cHem.r;
    colors[(i + 1) * 3 + 1] = cHem.g;
    colors[(i + 1) * 3 + 2] = cHem.b;
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  const uv = new Float32Array((pos.length / 3) * 2);
  writeClothPanelUV(uv, rest, HEM_ROWS, HEM_COLS);
  geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  // 高光 / 自发光 / 描边倍率，缺省值和身上其它布料保持一致
  const mat = new Float32Array((pos.length / 3) * 4);
  for (let i = 0; i < pos.length / 3; i++) mat[i * 4 + 3] = 1;
  geo.setAttribute('aMat', new THREE.BufferAttribute(mat, 4));
  geo.setIndex(idx);
  geo.computeVertexNormals();

  const mesh = new THREE.Mesh(geo, mats.cloth);
  mesh.frustumCulled = false;
  mesh.castShadow = true;

  const tmp = new THREE.Vector3();
  const nrm = new THREE.Vector3();
  let started = false;

  /** 把静止形状放到世界空间（角色的根节点可能有位移）。 */
  const layout = (): void => {
    mesh.updateWorldMatrix(true, false);
    const parent = mesh.parent;
    const m = parent ? parent.matrixWorld : new THREE.Matrix4();
    for (let i = 0; i < count; i++) {
      tmp.set(rest[i * 3], rest[i * 3 + 1], rest[i * 3 + 2]).applyMatrix4(m);
      cloth.setPos(i, tmp.x, tmp.y, tmp.z);
    }
    started = true;
  };

  return {
    object: mesh,
    update(dt: number, air: THREE.Vector3, capsules: readonly Capsule[]): void {
      // 髋骨的世界矩阵必须是最新的（下摆钉在髋骨上）
      rig.bone('hips').updateWorldMatrix(true, false);
      if (!started) layout();
      const hips = rig.bone('hips');
      for (const i of pinned) {
        const k = i * 3;
        tmp.set(rest[k], rest[k + 1] - hipsRest.y, rest[k + 2]).applyMatrix4(hips.matrixWorld);
        cloth.setTarget(i, tmp.x, tmp.y, tmp.z);
      }
      cloth.step(dt, air, capsules);
      writeWorldPositions(mesh, cloth.pos, count);

      // 内层：沿法线向内偏 5 mm；底沿封边把内外两层接起来
      const attr = geo.getAttribute('normal') as THREE.BufferAttribute;
      const p = geo.getAttribute('position') as THREE.BufferAttribute;
      for (let i = 0; i < count; i++) {
        nrm.set(attr.getX(i), attr.getY(i), attr.getZ(i));
        const j = count + i;
        p.setXYZ(j, p.getX(i) - nrm.x * 0.005, p.getY(i) - nrm.y * 0.005, p.getZ(i) - nrm.z * 0.005);
      }
      const rimBase = count * 2;
      for (let c = 0; c < HEM_COLS; c++) {
        const i = (HEM_ROWS - 1) * HEM_COLS + c;
        const j = count + i;
        const r = rimBase + c * 2;
        p.setXYZ(r, p.getX(i), p.getY(i), p.getZ(i));
        p.setXYZ(r + 1, p.getX(j), p.getY(j), p.getZ(j));
      }
      p.needsUpdate = true;
      geo.computeVertexNormals();
    },
    reset(): void {
      started = false;
    },
  };
}
