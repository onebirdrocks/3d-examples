import * as THREE from 'three';
import { clamp, lerp, makeRng, saturate, smoothstep } from '../core/math';
import type { ColliderBox, ColliderCylinder, CrystalId, RuinKit, RuinPiece } from '../types';
import { injectAtmo } from './atmosphere';

/* =====================================================================
 * 遗迹构件工具箱（ruinkit）
 *
 * 一个「古代文明」石造物的程序化工具箱：石柱、砌墙、拱门、祭坛、门楼、
 * 最终神庙等。每个 builder 返回的对象都在自己的局部坐标里，原点位于
 * 脚印中心、地面 y = 0；碰撞体同样是局部坐标，由宿主在摆放时变换。
 *
 * 风格约定：
 *  - 石料为风化的浅灰黄石灰岩（#cfc6ae），背光/老化处偏暗（#8f8672）；
 *  - 铜绿（#3fa79b）金属带与镶嵌；
 *  - 朝上面长苔藓，檐下有水渍条纹；
 *  - 发光符文字体为本文明自创的几何语言：同心弧、风螺线、三角、点列、波纹。
 *
 * 性能约定：
 *  - 共享材质与共享单位几何体只在 createRuinKit() 里创建一次；
 *  - 每个构件最多 1 个石头网格 + 1 个发光网格（会动的东西才多一个网格）。
 * ===================================================================== */

/* ------------------------------ 调色板 ------------------------------ */

const C_STONE_HI = new THREE.Color('#cfc6ae');
const C_STONE = new THREE.Color('#a89c85');
const C_STONE_LO = new THREE.Color('#8f8672');
const C_STONE_SHADE = new THREE.Color('#6b6458');
const C_MOSS_DARK = new THREE.Color('#4c6a2b');
const C_VERDIGRIS = new THREE.Color('#3fa79b');
const C_GLYPH = new THREE.Color('#8ff5ea');
const C_BARK = new THREE.Color('#6d5643');
const C_BARK_DARK = new THREE.Color('#3c2f24');
const C_BARK_LIGHT = new THREE.Color('#8d7458');
const C_WOOD_END = new THREE.Color('#c6ae87');
const C_VINE = new THREE.Color('#4d2c26');
const C_VINE_LIGHT = new THREE.Color('#713f31');
const C_THORN = new THREE.Color('#2b1f19');
const C_LEAF_DRY = new THREE.Color('#8b7a48');
const C_FOLIAGE_DARK = new THREE.Color('#2c5c2f');
const C_FOLIAGE_MID = new THREE.Color('#4d8a3c');
const C_FOLIAGE_LIGHT = new THREE.Color('#8ab84f');

const CRYSTAL_COLORS: Record<CrystalId, THREE.Color> = {
  wind: new THREE.Color('#dffff6'),
  earth: new THREE.Color('#ffbe5c'),
  water: new THREE.Color('#4fc9f2'),
};

/* ------------------------------ 着色器 ------------------------------ */

const STONE_VERT_DECL = /* glsl */ `
attribute float metal;
varying float vMetal;
varying vec3 vRuinPos;
varying float vRuinUp;
`;

const STONE_VERT_BODY = /* glsl */ `
  vMetal = metal;
  vRuinPos = transformed;
  vRuinUp = objectNormal.y;
`;

const STONE_FRAG_DECL = /* glsl */ `
varying float vMetal;
varying vec3 vRuinPos;
varying float vRuinUp;
uniform vec3 uMossColor;
float rkHash(vec3 p) {
  p = fract(p * 0.3183099 + vec3(0.71, 0.113, 0.419));
  p *= 17.0;
  return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
}
float rkNoise(vec3 x) {
  vec3 i = floor(x);
  vec3 f = fract(x);
  f = f * f * (3.0 - 2.0 * f);
  float n000 = rkHash(i);
  float n100 = rkHash(i + vec3(1.0, 0.0, 0.0));
  float n010 = rkHash(i + vec3(0.0, 1.0, 0.0));
  float n110 = rkHash(i + vec3(1.0, 1.0, 0.0));
  float n001 = rkHash(i + vec3(0.0, 0.0, 1.0));
  float n101 = rkHash(i + vec3(1.0, 0.0, 1.0));
  float n011 = rkHash(i + vec3(0.0, 1.0, 1.0));
  float n111 = rkHash(i + vec3(1.0, 1.0, 1.0));
  return mix(mix(mix(n000, n100, f.x), mix(n010, n110, f.x), f.y),
             mix(mix(n001, n101, f.x), mix(n011, n111, f.x), f.y), f.z);
}
`;

const STONE_FRAG_ALBEDO = /* glsl */ `
  // 纹理随石块移动；投影到一个像素以内时逐渐滤掉细颗粒。
  float rkFootprint = max(length(dFdx(vRuinPos)), length(dFdy(vRuinPos)));
  vec2 rkResolved = 1.0 - smoothstep(vec2(0.25), vec2(1.0), rkFootprint * vec2(6.5, 23.0));
  float rkGrain = rkNoise(vRuinPos * 6.5);
  float rkFine = rkNoise(vRuinPos * 23.0);
  float rkBlotch = rkNoise(vRuinPos * 1.05);
  float rkStreak = rkNoise(vec3(vRuinPos.x * 8.0, vRuinPos.y * 0.42, vRuinPos.z * 8.0));
  float rkUp = clamp(vRuinUp, 0.0, 1.0);
  float rkMoss = smoothstep(0.55, 0.92, rkUp) * smoothstep(0.58, 0.86, rkNoise(vRuinPos * 3.4));
  diffuseColor.rgb *= 1.0 + 0.18 * (rkGrain - 0.5) * rkResolved.x;
  diffuseColor.rgb *= 0.93 + 0.13 * rkBlotch;
  diffuseColor.rgb *= 1.0 + 0.08 * (rkFine - 0.5) * rkResolved.y;
  diffuseColor.rgb *= 1.0 - 0.2 * rkStreak * (1.0 - rkUp);
  diffuseColor.rgb = mix(diffuseColor.rgb, uMossColor, rkMoss * 0.13);
`;

const STONE_FRAG_ROUGH = /* glsl */ `
  roughnessFactor = clamp(roughnessFactor + (rkGrain - 0.5) * 0.18 * rkResolved.x - rkMoss * 0.05, 0.05, 1.0);
  roughnessFactor = mix(roughnessFactor, 0.48, clamp(vMetal, 0.0, 1.0));
`;

const STONE_FRAG_METAL = /* glsl */ `
  metalnessFactor = clamp(vMetal, 0.0, 1.0) * 0.34;
`;

// 用同一组颗粒构造毫米级表面起伏。由屏幕导数换算到视空间，平面、倒角和滚石都无需 UV 接缝。
const STONE_FRAG_NORMAL = /* glsl */ `
  vec3 rkAcross = cross(dFdy(-vViewPosition), normal);
  vec3 rkAlong = cross(normal, dFdx(-vViewPosition));
  float rkArea = dot(dFdx(-vViewPosition), rkAcross);
  vec2 rkHeight = vec2(0.008, 0.003) * rkResolved * (1.0 - clamp(vMetal, 0.0, 1.0));
  vec2 rkNoisePair = vec2(rkGrain, rkFine);
  vec3 rkSlope = rkAcross * dot(dFdx(rkNoisePair), rkHeight) + rkAlong * dot(dFdy(rkNoisePair), rkHeight);
  normal = normalize(normal - sign(rkArea) * rkSlope / max(abs(rkArea), 1e-10));
`;

const BRAMBLE_FRAG_DECL = /* glsl */ `
uniform float uBurn;
varying float vBurnMask;
`;

const BRAMBLE_FRAG_ALBEDO = /* glsl */ `
  diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.055, 0.048, 0.042), uBurn * (0.55 + 0.45 * vBurnMask));
  diffuseColor.rgb *= mix(1.0, 0.72, uBurn);
`;

const FOLIAGE_VERT_DECL = /* glsl */ `
uniform float uTime;
uniform vec2 uWindDir;
uniform float uWindAmp;
uniform float uWindPhase;
`;

const FOLIAGE_VERT_BODY = /* glsl */ `
  {
    float gust = 0.35 + 0.65 * sin(uTime * 1.15 + uWindPhase) + 0.22 * sin(uTime * 2.7 + uWindPhase * 1.7);
    float d = length(transformed.xz);
    float amp = uWindAmp * 0.0055 * d * d;
    transformed.x += uWindDir.x * gust * amp;
    transformed.z += uWindDir.y * gust * amp;
  }
`;

/* --------------------------- 几何构建工具 --------------------------- */

/** 一个顶点：x,y,z, nx,ny,nz, r,g,b, metal。 */
type Vtx = number[];

const _c = new THREE.Color();

/** 三角形面片的累加器：非索引三角汤，法线/颜色逐顶点可控。 */
class Part {
  readonly pos: number[] = [];
  readonly nor: number[] = [];
  readonly col: number[] = [];
  readonly met: number[] = [];

  vert(x: number, y: number, z: number, nx: number, ny: number, nz: number, c: THREE.Color, m = 0): void {
    this.pos.push(x, y, z);
    this.nor.push(nx, ny, nz);
    this.col.push(c.r, c.g, c.b);
    this.met.push(m);
  }

  raw(v: Vtx): void {
    this.vert(v[0], v[1], v[2], v[3], v[4], v[5], _c.setRGB(v[6], v[7], v[8]), v[9]);
  }

  tri(a: Vtx, b: Vtx, c: Vtx): void {
    this.raw(a);
    this.raw(b);
    this.raw(c);
  }

  quad(a: Vtx, b: Vtx, c: Vtx, d: Vtx): void {
    this.tri(a, b, c);
    this.tri(a, c, d);
  }

  /** 按期望法线自动纠正绕序的四边形。 */
  quadFacing(a: Vtx, b: Vtx, c: Vtx, d: Vtx, want: THREE.Vector3): void {
    if (faceNormal(a, b, c).dot(want) < 0) this.quad(a, d, c, b);
    else this.quad(a, b, c, d);
  }

  /** 按期望法线自动纠正绕序的三角形。 */
  triFacing(a: Vtx, b: Vtx, c: Vtx, want: THREE.Vector3): void {
    if (faceNormal(a, b, c).dot(want) < 0) this.tri(a, c, b);
    else this.tri(a, b, c);
  }

  /**
   * 追加另一个 Part。用循环而不是展开推送：
   * 神庙的单个 Part 有几十万数字，`push(...other.pos)` 会超出
   * V8 的展开参数上限并抛 RangeError。
   */
  append(other: Part): void {
    appendNumbers(this.pos, other.pos);
    appendNumbers(this.nor, other.nor);
    appendNumbers(this.col, other.col);
    appendNumbers(this.met, other.met);
  }
}

/** 循环追加数字（避免展开推送的参数上限）。 */
function appendNumbers(dst: number[], src: ArrayLike<number>): void {
  for (let i = 0; i < src.length; i++) dst.push(src[i]);
}

function faceNormal(a: Vtx, b: Vtx, c: Vtx): THREE.Vector3 {
  const ux = b[0] - a[0];
  const uy = b[1] - a[1];
  const uz = b[2] - a[2];
  const vx = c[0] - a[0];
  const vy = c[1] - a[1];
  const vz = c[2] - a[2];
  return new THREE.Vector3(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx).normalize();
}

/** 把 Part 整体做一次刚体变换。 */
function transformPart(part: Part, m: THREE.Matrix4): void {
  const v = new THREE.Vector3();
  const n = new THREE.Matrix3().getNormalMatrix(m);
  for (let i = 0; i < part.pos.length; i += 3) {
    v.set(part.pos[i], part.pos[i + 1], part.pos[i + 2]).applyMatrix4(m);
    part.pos[i] = v.x;
    part.pos[i + 1] = v.y;
    part.pos[i + 2] = v.z;
    const nx = part.nor[i];
    const ny = part.nor[i + 1];
    const nz = part.nor[i + 2];
    v.set(nx, ny, nz).applyMatrix3(n).normalize();
    part.nor[i] = v.x;
    part.nor[i + 1] = v.y;
    part.nor[i + 2] = v.z;
  }
}

/** 合并若干 Part 为一个几何体。 */
function partToGeometry(parts: Part[]): THREE.BufferGeometry {
  let total = 0;
  for (const p of parts) total += p.pos.length / 3;
  const pos = new Float32Array(total * 3);
  const nor = new Float32Array(total * 3);
  const col = new Float32Array(total * 3);
  const met = new Float32Array(total);
  let o = 0;
  for (const p of parts) {
    pos.set(p.pos, o * 3);
    nor.set(p.nor, o * 3);
    col.set(p.col, o * 3);
    met.set(p.met, o);
    o += p.pos.length / 3;
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  g.setAttribute('metal', new THREE.BufferAttribute(met, 1));
  g.computeBoundingSphere();
  g.computeBoundingBox();
  return g;
}

/** 顶点着色回调：写入目标颜色。 */
type ColorFn = (x: number, y: number, z: number, nx: number, ny: number, nz: number, out: THREE.Color) => void;

/* ---- 3D 值噪声（确定性） ---- */

function hash3i(x: number, y: number, z: number, seed: number): number {
  let h = (x * 374761393 + y * 668265263 + z * 1442695041 + seed * 1274126177) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

function vnoise3(x: number, y: number, z: number, seed: number): number {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const iz = Math.floor(z);
  const fx = x - ix;
  const fy = y - iy;
  const fz = z - iz;
  const ux = fx * fx * (3 - 2 * fx);
  const uy = fy * fy * (3 - 2 * fy);
  const uz = fz * fz * (3 - 2 * fz);
  const c = (dx: number, dy: number, dz: number) => hash3i(ix + dx, iy + dy, iz + dz, seed);
  const x00 = lerp(c(0, 0, 0), c(1, 0, 0), ux);
  const x10 = lerp(c(0, 1, 0), c(1, 1, 0), ux);
  const x01 = lerp(c(0, 0, 1), c(1, 0, 1), ux);
  const x11 = lerp(c(0, 1, 1), c(1, 1, 1), ux);
  return lerp(lerp(x00, x10, uy), lerp(x01, x11, uy), uz);
}

/* ---- 倒角石块（所有石构件的基本单位） ---- */

/** 立方体某个面的顶点：面轴取满，另外两轴各内缩 cham。 */
function faceVert(axis: number, signs: number[], half: number[], cham: number): number[] {
  const p = [0, 0, 0];
  for (let i = 0; i < 3; i++) p[i] = i === axis ? signs[i] * half[i] : signs[i] * (half[i] - cham);
  return p;
}

interface BlockOpts {
  /** 竖直方向渐变：底部变暗（模拟灰缝阴影）。 */
  gradient?: boolean;
  /** 顶面苔藓强度。 */
  moss?: number;
  /** 竖向水痕强度。 */
  streak?: number;
  /** 随机色斑强度。 */
  blotch?: number;
  /** 金属度（铜绿镶件）。 */
  metal?: number;
  /** 额外的随机抖动种子。 */
  seed?: number;
  /** 竖直方向的色阶端点（默认取块自身高度）。 */
  y0?: number;
  y1?: number;
}

/**
 * 一块带倒角与风化的石块。倒角让边缘接到高光，底部压暗让砌缝读得出来。
 */
function stoneBlock(
  part: Part,
  cx: number,
  cy: number,
  cz: number,
  hx: number,
  hy: number,
  hz: number,
  cham: number,
  base: THREE.Color,
  rng: () => number,
  opts: BlockOpts = {},
): void {
  const half = [hx, hy, hz];
  cham = Math.min(cham, hx * 0.4, hy * 0.4, hz * 0.4);
  const y0 = opts.y0 ?? cy - hy;
  const y1 = opts.y1 ?? cy + hy;
  const seed = opts.seed ?? Math.floor(rng() * 100000);
  const mossAmt = opts.moss ?? 0.25;
  const streakAmt = opts.streak ?? 0.5;
  const blotchAmt = opts.blotch ?? 0.5;
  const metal = opts.metal ?? 0;

  const colFn: ColorFn = (x, y, z, _nx, ny, _nz, out) => {
    const t = clamp((y - y0) / Math.max(0.0001, y1 - y0), 0, 1);
    const grain = vnoise3(x * 5.5, y * 5.5, z * 5.5, seed);
    const blot = vnoise3(x * 1.3, y * 1.3, z * 1.3, seed + 17);
    const streak = vnoise3(x * 7.5, y * 0.5, z * 7.5, seed + 41);
    // 每块石头一个自己的色调，避免整面墙像同一个模子刻出来的
    const bv = hash3i(Math.round(cx * 5), Math.round(cy * 5), Math.round(cz * 5), seed);
    out.copy(base);
    out.offsetHSL((bv - 0.5) * 0.022, (bv - 0.5) * 0.05, (bv - 0.5) * 0.13);
    // 竖向渐变：根部积垢、顶部被雨水洗白
    out.multiplyScalar(0.80 + 0.26 * smoothstep(0.0, 0.34, t) + 0.05 * smoothstep(0.7, 1.0, t));
    // 石料本身的斑驳
    out.multiplyScalar(1 - blotchAmt * 0.16 * blot);
    out.multiplyScalar(0.94 + 0.12 * grain);
    // 顶面偏亮
    if (ny > 0.55) out.multiplyScalar(1 + 0.07 * (ny - 0.55) * 2);
    // 檐下水痕
    const st = saturate(streak - 0.52) * 2.2 * streakAmt * (1 - Math.abs(ny));
    out.multiplyScalar(1 - 0.24 * st);
    // 苔藓：朝上 + 噪声
    if (mossAmt > 0) {
      const m = smoothstep(0.66, 0.96, ny) * smoothstep(0.58, 0.84, blot) * mossAmt;
      out.lerp(C_MOSS_DARK, m * 0.5);
    }
    // 底部更脏
    out.lerp(C_STONE_SHADE, (1 - smoothstep(0.0, 0.18, t)) * 0.45);
    if (metal > 0) out.lerp(C_VERDIGRIS, metal);
  };

  const V = (p: number[], n: THREE.Vector3): Vtx => {
    const x = p[0] + cx;
    const y = p[1] + cy;
    const z = p[2] + cz;
    const c = _c.clone();
    colFn(x, y, z, n.x, n.y, n.z, c);
    return [x, y, z, n.x, n.y, n.z, c.r, c.g, c.b, metal];
  };
  const nrm = new THREE.Vector3();

  // 六个面
  for (let axis = 0; axis < 3; axis++) {
    const a1 = (axis + 1) % 3;
    const a2 = (axis + 2) % 3;
    for (const side of [-1, 1]) {
      const quad: number[][] = [];
      const order: Array<[number, number]> = [
        [-1, -1],
        [1, -1],
        [1, 1],
        [-1, 1],
      ];
      for (const [o1, o2] of order) {
        const sg = [0, 0, 0];
        sg[axis] = side;
        sg[a1] = o1;
        sg[a2] = o2;
        quad.push(faceVert(axis, sg, half, cham));
      }
      nrm.set(0, 0, 0);
      nrm.setComponent(axis, side);
      part.quadFacing(V(quad[0], nrm), V(quad[1], nrm), V(quad[2], nrm), V(quad[3], nrm), nrm);
    }
  }

  // 十二条倒角棱
  for (let a = 0; a < 3; a++) {
    for (let b = a + 1; b < 3; b++) {
      const along = 3 - a - b;
      for (const sa of [-1, 1]) {
        for (const sb of [-1, 1]) {
          const sg = [0, 0, 0];
          sg[a] = sa;
          sg[b] = sb;
          sg[along] = -1;
          const p0 = faceVert(a, sg, half, cham);
          const p3 = faceVert(b, sg, half, cham);
          sg[along] = 1;
          const p1 = faceVert(a, sg, half, cham);
          const p2 = faceVert(b, sg, half, cham);
          nrm.set(0, 0, 0);
          nrm.setComponent(a, sa);
          nrm.setComponent(b, sb);
          nrm.normalize();
          part.quadFacing(V(p0, nrm), V(p1, nrm), V(p2, nrm), V(p3, nrm), nrm);
        }
      }
    }
  }

  // 八个角
  for (const sx of [-1, 1]) {
    for (const sy of [-1, 1]) {
      for (const sz of [-1, 1]) {
        const sg = [sx, sy, sz];
        const p0 = faceVert(0, sg, half, cham);
        const p1 = faceVert(1, sg, half, cham);
        const p2 = faceVert(2, sg, half, cham);
        nrm.set(sx, sy, sz).normalize();
        part.triFacing(V(p0, nrm), V(p1, nrm), V(p2, nrm), nrm);
      }
    }
  }
}

/* ---- 旋转体（车削轮廓） ---- */

interface LathePoint {
  r: number;
  y: number;
}

/**
 * 把 (r, y) 轮廓绕 y 轴旋转成面。轮廓按「从下往上」排列，
 * 侧面法线由轮廓切线推出（t.y, -t.x），因此外壁朝外、内壁朝内。
 */
function revolve(
  part: Part,
  profile: LathePoint[],
  segs: number,
  colorFn: ColorFn,
  metal = 0,
  cx = 0,
  cz = 0,
  phase = 0,
): void {
  if (profile.length < 2) return;
  const rows = profile.length;
  const grid: THREE.Vector3[][] = [];
  for (let i = 0; i < rows; i++) {
    const row: THREE.Vector3[] = [];
    for (let j = 0; j < segs; j++) {
      const a = (j / segs) * Math.PI * 2 + phase;
      row.push(new THREE.Vector3(cx + Math.cos(a) * profile[i].r, profile[i].y, cz + Math.sin(a) * profile[i].r));
    }
    grid.push(row);
  }
  const P = (i: number, j: number) => grid[clamp(i, 0, rows - 1)][((j % segs) + segs) % segs];
  const nrmAt = (i: number, j: number): THREE.Vector3 => {
    const a = P(i - 1 < 0 ? 0 : i - 1, j);
    const b = P(i + 1 >= rows ? rows - 1 : i + 1, j);
    const c = P(i, j - 1 < 0 ? 0 : j - 1);
    const d = P(i, j + 1 >= segs ? 0 : j + 1);
    const du = new THREE.Vector3().subVectors(d, c);
    const dv = new THREE.Vector3().subVectors(b, a);
    const n = new THREE.Vector3().crossVectors(dv, du);
    if (n.lengthSq() < 1e-12) n.set(0, 1, 0);
    return n.normalize();
  };
  const mk = (p: THREE.Vector3, n: THREE.Vector3): Vtx => {
    const c = _c.clone();
    colorFn(p.x, p.y, p.z, n.x, n.y, n.z, c);
    return [p.x, p.y, p.z, n.x, n.y, n.z, c.r, c.g, c.b, metal];
  };
  for (let i = 0; i < rows - 1; i++) {
    for (let j = 0; j < segs; j++) {
      const p00 = P(i, j);
      const p01 = P(i, j + 1);
      const p10 = P(i + 1, j);
      const p11 = P(i + 1, j + 1);
      const n00 = nrmAt(i, j);
      const n01 = nrmAt(i, j + 1);
      const n10 = nrmAt(i + 1, j);
      const n11 = nrmAt(i + 1, j + 1);
      const avg = new THREE.Vector3().add(n00).add(n11).normalize();
      part.quadFacing(mk(p00, n00), mk(p01, n01), mk(p11, n11), mk(p10, n10), avg);
    }
  }
}

/** 圆盘（可带同心凹槽）：从中心到边缘的径向网格。 */
function radialDisc(
  part: Part,
  cx: number,
  cz: number,
  rMax: number,
  yAt: (r: number) => number,
  segs: number,
  rings: number,
  colorFn: ColorFn,
  metal = 0,
): void {
  const pts: THREE.Vector3[] = [];
  for (let i = 0; i <= rings; i++) {
    const r = (i / rings) * rMax;
    const yy = yAt(r);
    for (let j = 0; j < segs; j++) {
      const a = (j / segs) * Math.PI * 2;
      pts.push(new THREE.Vector3(cx + Math.cos(a) * r, yy, cz + Math.sin(a) * r));
    }
  }
  const P = (i: number, j: number) => pts[clamp(i, 0, rings) * segs + (((j % segs) + segs) % segs)];
  const nrmAt = (i: number, j: number): THREE.Vector3 => {
    const r0 = Math.max(0, i - 1);
    const r1 = Math.min(rings, i + 1);
    const du = new THREE.Vector3().subVectors(P(r1, j), P(r0, j));
    const dv = new THREE.Vector3().subVectors(P(i, j + 1), P(i, j - 1 < 0 ? 0 : j - 1));
    const n = new THREE.Vector3().crossVectors(dv, du);
    if (n.lengthSq() < 1e-12) n.set(0, 1, 0);
    return n.normalize();
  };
  const mk = (p: THREE.Vector3, n: THREE.Vector3): Vtx => {
    const c = _c.clone();
    colorFn(p.x, p.y, p.z, n.x, n.y, n.z, c);
    return [p.x, p.y, p.z, n.x, n.y, n.z, c.r, c.g, c.b, metal];
  };
  // 中心扇面
  const center = new THREE.Vector3(cx, yAt(0), cz);
  const cn = new THREE.Vector3(0, 1, 0);
  for (let j = 0; j < segs; j++) {
    const p0 = P(0, j);
    const p1 = P(0, j + 1);
    part.triFacing(mk(center, cn), mk(p0, nrmAt(0, j)), mk(p1, nrmAt(0, j + 1)), cn);
  }
  for (let i = 0; i < rings; i++) {
    for (let j = 0; j < segs; j++) {
      const p00 = P(i, j);
      const p01 = P(i, j + 1);
      const p10 = P(i + 1, j);
      const p11 = P(i + 1, j + 1);
      const n00 = nrmAt(i, j);
      const n01 = nrmAt(i, j + 1);
      const n10 = nrmAt(i + 1, j);
      const n11 = nrmAt(i + 1, j + 1);
      const avg = new THREE.Vector3().add(n00).add(n11).normalize();
      part.quadFacing(mk(p00, n00), mk(p01, n01), mk(p11, n11), mk(p10, n10), avg);
    }
  }
}

/* ---- 倒角棱柱（楔形拱石、门板等） ---- */

/**
 * 把一个凸多边形沿 z 方向挤出，并在前后端做一圈倒角。
 * poly 为 [x,y] 数组，zb/zf 为前后端面位置。
 */
function bevelPrism(
  part: Part,
  poly: number[][],
  zb: number,
  zf: number,
  bevel: number,
  colorFn: ColorFn,
  metal = 0,
): void {
  const n = poly.length;
  // 保证逆时针
  let area = 0;
  for (let i = 0; i < n; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % n];
    area += a[0] * b[1] - b[0] * a[1];
  }
  const p = area < 0 ? poly.slice().reverse() : poly;
  const cx = p.reduce((s, q) => s + q[0], 0) / n;
  const cy = p.reduce((s, q) => s + q[1], 0) / n;
  const inset = p.map(([x, y]) => {
    const dx = x - cx;
    const dy = y - cy;
    const l = Math.hypot(dx, dy) || 1;
    return [x - (dx / l) * bevel, y - (dy / l) * bevel];
  });
  const mk = (x: number, y: number, z: number, nx: number, ny: number, nz: number): Vtx => {
    const c = _c.clone();
    colorFn(x, y, z, nx, ny, nz, c);
    return [x, y, z, nx, ny, nz, c.r, c.g, c.b, metal];
  };
  const nrm = new THREE.Vector3();

  // 前面：z = zf（内缩多边形）
  for (let i = 1; i < n - 1; i++) {
    const a = inset[0];
    const b = inset[i];
    const c2 = inset[i + 1];
    nrm.set(0, 0, 1);
    part.triFacing(mk(a[0], a[1], zf, 0, 0, 1), mk(b[0], b[1], zf, 0, 0, 1), mk(c2[0], c2[1], zf, 0, 0, 1), nrm);
  }
  // 后面：z = zb
  for (let i = 1; i < n - 1; i++) {
    const a = inset[0];
    const b = inset[i];
    const c2 = inset[i + 1];
    nrm.set(0, 0, -1);
    part.triFacing(mk(a[0], a[1], zb, 0, 0, -1), mk(b[0], b[1], zb, 0, 0, -1), mk(c2[0], c2[1], zb, 0, 0, -1), nrm);
  }
  // 前倒角环
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const ex = p[j][0] - p[i][0];
    const ey = p[j][1] - p[i][1];
    const l = Math.hypot(ex, ey) || 1;
    nrm.set(ey / l, -ex / l, 0.55).normalize();
    const q0 = mk(inset[i][0], inset[i][1], zf, nrm.x, nrm.y, nrm.z);
    const q1 = mk(inset[j][0], inset[j][1], zf, nrm.x, nrm.y, nrm.z);
    const q2 = mk(p[j][0], p[j][1], zf - bevel, nrm.x, nrm.y, nrm.z);
    const q3 = mk(p[i][0], p[i][1], zf - bevel, nrm.x, nrm.y, nrm.z);
    part.quadFacing(q0, q1, q2, q3, nrm);
  }
  // 后倒角环
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const ex = p[j][0] - p[i][0];
    const ey = p[j][1] - p[i][1];
    const l = Math.hypot(ex, ey) || 1;
    nrm.set(ey / l, -ex / l, -0.55).normalize();
    const q0 = mk(p[i][0], p[i][1], zb + bevel, nrm.x, nrm.y, nrm.z);
    const q1 = mk(p[j][0], p[j][1], zb + bevel, nrm.x, nrm.y, nrm.z);
    const q2 = mk(inset[j][0], inset[j][1], zb, nrm.x, nrm.y, nrm.z);
    const q3 = mk(inset[i][0], inset[i][1], zb, nrm.x, nrm.y, nrm.z);
    part.quadFacing(q0, q1, q2, q3, nrm);
  }
  // 侧面
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const ex = p[j][0] - p[i][0];
    const ey = p[j][1] - p[i][1];
    const l = Math.hypot(ex, ey) || 1;
    nrm.set(ey / l, -ex / l, 0);
    const q0 = mk(p[i][0], p[i][1], zb + bevel, nrm.x, nrm.y, nrm.z);
    const q1 = mk(p[j][0], p[j][1], zb + bevel, nrm.x, nrm.y, nrm.z);
    const q2 = mk(p[j][0], p[j][1], zf - bevel, nrm.x, nrm.y, nrm.z);
    const q3 = mk(p[i][0], p[i][1], zf - bevel, nrm.x, nrm.y, nrm.z);
    part.quadFacing(q0, q1, q2, q3, nrm);
  }
}

/* ---- 折线描边（符文） ---- */

type Path2 = Array<[number, number]>;

/** 把折线描成带状笔画，写入 part（位于 z = 0 的 xy 平面）。 */
function strokePath(part: Part, path: Path2, width: number, z: number, color: THREE.Color, metal = 0): void {
  if (path.length < 2) return;
  const half = width * 0.5;
  const mk = (x: number, y: number, nx: number, ny: number): Vtx => [
    x,
    y,
    z,
    nx,
    ny,
    0,
    color.r,
    color.g,
    color.b,
    metal,
  ];
  for (let i = 0; i < path.length - 1; i++) {
    const [x0, y0] = path[i];
    const [x1, y1] = path[i + 1];
    let dx = x1 - x0;
    let dy = y1 - y0;
    const l = Math.hypot(dx, dy) || 1;
    dx /= l;
    dy /= l;
    const nx = -dy;
    const ny = dx;
    const q0 = mk(x0 + nx * half, y0 + ny * half, nx, ny);
    const q1 = mk(x0 - nx * half, y0 - ny * half, -nx, -ny);
    const q2 = mk(x1 - nx * half, y1 - ny * half, -nx, -ny);
    const q3 = mk(x1 + nx * half, y1 + ny * half, nx, ny);
    const want = new THREE.Vector3(0, 0, 1);
    part.quadFacing(q0, q1, q2, q3, want);
  }
}

/** 填充一个凸多边形（点列用）。 */
function fillPoly(part: Part, poly: Path2, z: number, color: THREE.Color, metal = 0): void {
  const n = poly.length;
  if (n < 3) return;
  let area = 0;
  for (let i = 0; i < n; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % n];
    area += a[0] * b[1] - b[0] * a[1];
  }
  const p = area < 0 ? poly.slice().reverse() : poly;
  const mk = (x: number, y: number): Vtx => [x, y, z, 0, 0, 1, color.r, color.g, color.b, metal];
  for (let i = 1; i < n - 1; i++) {
    part.triFacing(mk(p[0][0], p[0][1]), mk(p[i][0], p[i][1]), mk(p[i + 1][0], p[i + 1][1]), new THREE.Vector3(0, 0, 1));
  }
}

/* ---- 符文语言：同心弧 / 风螺线 / 三角 / 点列 / 波纹 ---- */

function arcPath(cx: number, cy: number, r: number, a0: number, a1: number, steps = 24): Path2 {
  const out: Path2 = [];
  for (let i = 0; i <= steps; i++) {
    const a = lerp(a0, a1, i / steps);
    out.push([cx + Math.cos(a) * r, cy + Math.sin(a) * r]);
  }
  return out;
}

function spiralPath(cx: number, cy: number, r0: number, r1: number, a0: number, a1: number, steps = 42): Path2 {
  const out: Path2 = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const a = lerp(a0, a1, t);
    const r = lerp(r0, r1, t);
    out.push([cx + Math.cos(a) * r, cy + Math.sin(a) * r]);
  }
  return out;
}

function wavePath(x0: number, x1: number, y: number, amp: number, cycles: number, steps = 30): Path2 {
  const out: Path2 = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    out.push([lerp(x0, x1, t), y + Math.sin(t * cycles * Math.PI * 2) * amp]);
  }
  return out;
}

function circlePath(cx: number, cy: number, r: number, steps = 18): Path2 {
  const out: Path2 = [];
  for (let i = 0; i <= steps; i++) {
    const a = (i / steps) * Math.PI * 2;
    out.push([cx + Math.cos(a) * r, cy + Math.sin(a) * r]);
  }
  return out;
}

function trianglePath(cx: number, cy: number, r: number, rot = 0): Path2 {
  const out: Path2 = [];
  for (let i = 0; i < 3; i++) {
    const a = rot + (i / 3) * Math.PI * 2 - Math.PI / 2;
    out.push([cx + Math.cos(a) * r, cy + Math.sin(a) * r]);
  }
  return out;
}

/**
 * 一枚符文字形：0 = 同心弧，1 = 风螺线，2 = 三角叠层，3 = 点列，4 = 波纹。
 * 全部使用自创的几何语言，不模仿任何既有游戏。
 */
function glyphMark(kind: number, size: number): { paths: Path2[]; dots: Path2[] } {
  const paths: Path2[] = [];
  const dots: Path2[] = [];
  switch (kind % 5) {
    case 0: {
      paths.push(arcPath(0, 0, size * 0.86, -0.4, Math.PI + 0.4, 26));
      paths.push(arcPath(0, 0, size * 0.5, -0.2, Math.PI + 0.2, 20));
      paths.push(arcPath(0, 0, size * 0.17, 0, Math.PI * 2, 14));
      break;
    }
    case 1: {
      paths.push(spiralPath(0, 0, size * 0.08, size * 0.9, 0, Math.PI * 3.1, 44));
      break;
    }
    case 2: {
      paths.push(trianglePath(0, 0, size * 0.88, 0));
      paths.push(trianglePath(0, 0, size * 0.5, Math.PI));
      break;
    }
    case 3: {
      for (let i = 0; i < 4; i++) {
        const x = (i - 1.5) * size * 0.44;
        dots.push(circlePath(x, 0, size * 0.11, 10));
      }
      break;
    }
    default: {
      paths.push(wavePath(-size * 0.85, size * 0.85, 0, size * 0.28, 2, 26));
      paths.push(wavePath(-size * 0.85, size * 0.85, -size * 0.42, size * 0.2, 3, 26));
      break;
    }
  }
  return { paths, dots };
}

/** 把一枚符文字形写进 part（局部 xy 平面，z = 0）。 */
function writeGlyph(
  part: Part,
  kind: number,
  size: number,
  width: number,
  x: number,
  y: number,
  color: THREE.Color,
  metal = 0,
): void {
  const { paths, dots } = glyphMark(kind, size);
  const m = new THREE.Matrix4().makeTranslation(x, y, 0);
  const sub = new Part();
  for (const p of paths) {
    const shifted: Path2 = p.map(([px, py]) => [px, py] as [number, number]);
    strokePath(sub, shifted, width, 0, color, metal);
  }
  for (const d of dots) fillPoly(sub, d, 0, color, metal);
  transformPart(sub, m);
  part.append(sub);
}

/* ---- 碎石 ---- */

function rubbleChunk(part: Part, x: number, y: number, z: number, r: number, rng: () => number, colorFn: ColorFn): void {
  const segs = 6;
  const rings = 3;
  const pts: THREE.Vector3[] = [];
  const seed = Math.floor(rng() * 100000);
  for (let i = 0; i <= rings; i++) {
    const phi = (i / rings) * Math.PI;
    for (let j = 0; j < segs; j++) {
      const th = (j / segs) * Math.PI * 2;
      const nx = Math.sin(phi) * Math.cos(th);
      const ny = Math.cos(phi);
      const nz = Math.sin(phi) * Math.sin(th);
      const d = 0.66 + 0.5 * vnoise3(nx * 2.2 + 5, ny * 2.2 + 5, nz * 2.2 + 5, seed);
      pts.push(new THREE.Vector3(x + nx * r * d, y + ny * r * d * 0.72, z + nz * r * d));
    }
  }
  const P = (i: number, j: number) => pts[clamp(i, 0, rings) * segs + (((j % segs) + segs) % segs)];
  const mk = (p: THREE.Vector3): Vtx => {
    const c = _c.clone();
    colorFn(p.x, p.y, p.z, 0, 1, 0, c);
    return [p.x, p.y, p.z, 0, 1, 0, c.r, c.g, c.b, 0];
  };
  for (let i = 0; i < rings; i++) {
    for (let j = 0; j < segs; j++) {
      part.quadFacing(mk(P(i, j)), mk(P(i + 1, j)), mk(P(i + 1, j + 1)), mk(P(i, j + 1)), new THREE.Vector3(0, 1, 0));
    }
  }
}

/* =====================================================================
 * createRuinKit
 * ===================================================================== */

export function createRuinKit(): RuinKit {
  /* ---------------- 共享材质 ---------------- */

  const stoneUniforms = {
    uMossColor: { value: new THREE.Color('#77854f') },
  };

  const stoneMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    vertexColors: true,
    roughness: 0.92,
    metalness: 0,
  });
  stoneMat.customProgramCacheKey = () => 'wildlands-ruin-stone';
  stoneMat.onBeforeCompile = (shader) => {
    injectAtmo(shader);
    Object.assign(shader.uniforms, stoneUniforms);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\n${STONE_VERT_DECL}`)
      .replace('#include <begin_vertex>', `#include <begin_vertex>\n${STONE_VERT_BODY}`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\n${STONE_FRAG_DECL}`)
      .replace('#include <color_fragment>', `#include <color_fragment>\n${STONE_FRAG_ALBEDO}`)
      .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>\n${STONE_FRAG_ROUGH}`)
      .replace('#include <metalnessmap_fragment>', `#include <metalnessmap_fragment>\n${STONE_FRAG_METAL}`)
      .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>\n${STONE_FRAG_NORMAL}`);
  };

  /** 发光符文材质池：按亮度分级共享，避免每个构件都新建材质。 */
  const GLYPH_LEVELS = 12;
  const glyphMats: THREE.MeshBasicMaterial[] = [];
  for (let i = 0; i < GLYPH_LEVELS; i++) {
    const t = i / (GLYPH_LEVELS - 1);
    const s = 0.12 + 2.95 * Math.pow(t, 1.45);
    const m = new THREE.MeshBasicMaterial({
      color: new THREE.Color(s, s, s),
      vertexColors: true,
      fog: true,
    });
    glyphMats.push(m);
  }
  const glyphMatAt = (v: number): THREE.MeshBasicMaterial => {
    const i = clamp(Math.round(saturate(v) * (GLYPH_LEVELS - 1)), 0, GLYPH_LEVELS - 1);
    return glyphMats[i];
  };

  const barkMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.95, metalness: 0 });

  const foliageUniforms = {
    uTime: { value: 0 },
    uWindDir: { value: new THREE.Vector2(0.7, 0.7) },
    uWindAmp: { value: 2.4 },
    uWindPhase: { value: 0 },
  };
  const foliageMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.88, metalness: 0 });
  foliageMat.customProgramCacheKey = () => 'wildlands-ruin-foliage';
  foliageMat.onBeforeCompile = (shader) => {
    injectAtmo(shader);
    Object.assign(shader.uniforms, foliageUniforms);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\n${FOLIAGE_VERT_DECL}`)
      .replace('#include <begin_vertex>', `#include <begin_vertex>\n${FOLIAGE_VERT_BODY}`);
  };

  const crystalBodyMats: Record<CrystalId, THREE.MeshStandardMaterial> = {
    wind: new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.14,
      metalness: 0,
      transparent: true,
      opacity: 0.78,
      flatShading: true,
      emissive: CRYSTAL_COLORS.wind.clone().multiplyScalar(0.18),
    }),
    earth: new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.16,
      metalness: 0,
      transparent: true,
      opacity: 0.78,
      flatShading: true,
      emissive: CRYSTAL_COLORS.earth.clone().multiplyScalar(0.16),
    }),
    water: new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.12,
      metalness: 0,
      transparent: true,
      opacity: 0.8,
      flatShading: true,
      emissive: CRYSTAL_COLORS.water.clone().multiplyScalar(0.2),
    }),
  };

  /* ---------------- 生命周期登记 ---------------- */

  const geometries: THREE.BufferGeometry[] = [];
  const extraMaterials: THREE.Material[] = [];
  const roots: THREE.Object3D[] = [];

  const stoneMesh = (part: Part, name: string): THREE.Mesh => {
    const geo = partToGeometry([part]);
    geometries.push(geo);
    const mesh = new THREE.Mesh(geo, stoneMat);
    mesh.name = name;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    return mesh;
  };

  const glyphMesh = (part: Part, name: string, level: number): THREE.Mesh => {
    const geo = partToGeometry([part]);
    geometries.push(geo);
    const mesh = new THREE.Mesh(geo, glyphMatAt(level));
    mesh.name = name;
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    return mesh;
  };

  /* ---------------- 通用小工具 ---------------- */

  /** 随机石色：一块石头一个基调。 */
  const stoneBase = (rng: () => number): THREE.Color => {
    const c = C_STONE.clone();
    c.offsetHSL((rng() - 0.5) * 0.02, (rng() - 0.5) * 0.06, (rng() - 0.5) * 0.11);
    return c;
  };

  /** 统一的石头顶点着色（用于车削体等非块状几何）。 */
  const stoneSurface = (
    base: THREE.Color,
    rng: () => number,
    y0: number,
    y1: number,
    moss = 0.3,
  ): ColorFn => {
    const seed = Math.floor(rng() * 100000);
    return (x, y, z, _nx, ny, _nz, out) => {
      const t = clamp((y - y0) / Math.max(0.0001, y1 - y0), 0, 1);
      const grain = vnoise3(x * 6, y * 6, z * 6, seed);
      const blot = vnoise3(x * 1.6, y * 1.6, z * 1.6, seed + 9);
      out.copy(base);
      out.multiplyScalar(0.78 + 0.3 * smoothstep(0, 0.3, t));
      out.multiplyScalar(0.94 + 0.12 * grain);
      out.multiplyScalar(1 - 0.14 * blot);
      if (ny > 0.5) out.multiplyScalar(1.05);
      if (moss > 0) {
        const m = smoothstep(0.4, 0.9, ny) * smoothstep(0.44, 0.8, blot) * moss;
        out.lerp(C_MOSS_DARK, m * 0.8);
      }
      out.lerp(C_STONE_SHADE, (1 - smoothstep(0, 0.16, t)) * 0.42);
    };
  };

  /* ================= 石柱 ================= */

  function pillar(o: { height: number; radius?: number; broken?: boolean; seed?: number }): RuinPiece {
    const rng = makeRng((o.seed ?? 3) * 7919 + 11);
    const r = o.radius ?? 0.55;
    const H = o.height;
    const base = stoneBase(rng);
    const part = new Part();
    const cf: ColorFn = stoneSurface(base, rng, 0, H);

    // 柱础：方形基座 + 圆盘 + 收分
    const pw = r * 1.28;
    stoneBlock(part, 0, 0.1, 0, pw, 0.1, pw, 0.045, base, rng, { moss: 0.5, y0: 0, y1: H });
    stoneBlock(part, 0, 0.26, 0, pw * 0.86, 0.08, pw * 0.86, 0.035, base, rng, { moss: 0.35, y0: 0, y1: H });
    revolve(
      part,
      [
        { r: r * 1.02, y: 0.32 },
        { r: r * 1.06, y: 0.38 },
        { r: r * 0.98, y: 0.46 },
        { r: r * 0.94, y: 0.56 },
      ],
      18,
      cf,
    );

    const shaftBottom = 0.54;
    const broken = o.broken === true;
    const shaftTop = broken ? H * (0.5 + rng() * 0.28) : H - r * 0.75;
    const drumH = Math.max(0.6, r * 1.7);

    // 柱身：带凹槽的分节圆鼓
    const drums = Math.max(1, Math.round((shaftTop - shaftBottom) / drumH));
    const flutes = 14;
    const segs = flutes * 3;
    const rows: THREE.Vector3[][] = [];
    const rowY: number[] = [];
    for (let d = 0; d <= drums; d++) {
      const y = lerp(shaftBottom, shaftTop, d / drums);
      // 分节处略微内收，形成鼓缝
      const groove = d > 0 && d < drums ? 0.965 : 1;
      rowY.push(y);
      const row: THREE.Vector3[] = [];
      for (let j = 0; j < segs; j++) {
        const a = (j / segs) * Math.PI * 2;
        const rr = r * lerp(0.9, 0.74, d / drums) * groove;
        const flute = 1 - 0.105 * (0.5 + 0.5 * Math.cos(a * flutes));
        const rad = rr * flute;
        const yy = broken && d === drums ? y + (rng() - 0.5) * r * 0.5 : y;
        row.push(new THREE.Vector3(Math.cos(a) * rad, yy, Math.sin(a) * rad));
      }
      rows.push(row);
    }
    const P = (i: number, j: number) => rows[clamp(i, 0, drums)][((j % segs) + segs) % segs];
    const mkRow = (i: number, j: number): Vtx => {
      const p = P(i, j);
      const c = _c.clone();
      cf(p.x, p.y, p.z, p.x, 0, p.z, c);
      return [p.x, p.y, p.z, p.x, 0, p.z, c.r, c.g, c.b, 0];
    };
    for (let i = 0; i < drums; i++) {
      for (let j = 0; j < segs; j++) {
        const p00 = P(i, j);
        const p01 = P(i, j + 1);
        const p10 = P(i + 1, j);
        const e1 = new THREE.Vector3().subVectors(p10, p00);
        const e2 = new THREE.Vector3().subVectors(p01, p00);
        const n = new THREE.Vector3().crossVectors(e2, e1).normalize();
        if (n.lengthSq() < 1e-9) n.set(1, 0, 0);
        part.quadFacing(
          mkRow(i, j),
          mkRow(i, j + 1),
          mkRow(i + 1, j + 1),
          mkRow(i + 1, j),
          n,
        );
      }
    }
    // 柱身顶封（断裂时是不规则凹口）
    {
      const c = _c.clone();
      const topY = broken ? shaftTop - r * 0.12 : shaftTop;
      const cen = new THREE.Vector3(0, topY, 0);
      cf(0, topY, 0, 0, 1, 0, c);
      const cv: Vtx = [0, topY, 0, 0, 1, 0, c.r, c.g, c.b, 0];
      for (let j = 0; j < segs; j++) {
        const a = P(drums, j);
        const b = P(drums, j + 1);
        const cc = _c.clone();
        cf(a.x, a.y, a.z, 0, 1, 0, cc);
        const cvv: Vtx = [a.x, a.y, a.z, 0, 1, 0, cc.r, cc.g, cc.b, 0];
        const cb = _c.clone();
        cf(b.x, b.y, b.z, 0, 1, 0, cb);
        const cvb: Vtx = [b.x, b.y, b.z, 0, 1, 0, cb.r, cb.g, cb.b, 0];
        part.triFacing(cv, cvv, cvb, new THREE.Vector3(0, 1, 0));
      }
      void cen;
    }

    if (!broken) {
      // 柱头：收分托盘 + 顶板
      const capY = shaftTop;
      revolve(
        part,
        [
          { r: r * 0.74, y: capY },
          { r: r * 0.95, y: capY + r * 0.22 },
          { r: r * 1.02, y: capY + r * 0.34 },
          { r: r * 1.02, y: capY + r * 0.42 },
        ],
        18,
        cf,
      );
      stoneBlock(part, 0, capY + r * 0.5, 0, r * 1.16, r * 0.09, r * 1.16, 0.04, base, rng, { moss: 0.5, y0: 0, y1: H });
    } else {
      // 断口处散落的碎块
      for (let i = 0; i < 5; i++) {
        const a = rng() * Math.PI * 2;
        const d = r * (1.1 + rng() * 1.5);
        rubbleChunk(part, Math.cos(a) * d, r * 0.12, Math.sin(a) * d, r * (0.16 + rng() * 0.16), rng, cf);
      }
    }

    const group = new THREE.Group();
    group.name = 'ruin-pillar';
    group.add(stoneMesh(part, 'pillar'));
    roots.push(group);

    const boxes: ColliderBox[] = [
      { x: 0, y: 0.1, z: 0, hx: pw, hy: 0.1, hz: pw },
      { x: 0, y: 0.26, z: 0, hx: pw * 0.86, hy: 0.08, hz: pw * 0.86 },
    ];
    const cylinders: ColliderCylinder[] = [
      { x: 0, y: (shaftBottom + shaftTop) * 0.5, z: 0, halfH: (shaftTop - shaftBottom) * 0.5, r: r * 0.98 },
    ];
    if (!broken) {
      boxes.push({ x: 0, y: shaftTop + r * 0.47, z: 0, hx: r * 1.06, hy: r * 0.09, hz: r * 1.06 });
    }
    return { object: group, boxes, cylinders };
  }

  /* ================= 砌墙 ================= */

  function wall(o: { length: number; height: number; thickness?: number; ruin?: number; seed?: number }): RuinPiece {
    const rng = makeRng((o.seed ?? 5) * 6151 + 29);
    const L = o.length;
    const H = o.height;
    const T = o.thickness ?? 0.7;
    const ruin = clamp(o.ruin ?? 0, 0, 1);
    const courseH = 0.34;
    const courses = Math.max(1, Math.round(H / courseH));
    const nBins = Math.max(2, Math.round(L / 0.5));
    const binW = L / nBins;

    // 顶部轮廓：分段台阶
    const colTop = new Int32Array(nBins);
    const segs = 3 + Math.floor(rng() * 3);
    for (let s = 0; s < segs; s++) {
      const b0 = Math.floor((s * nBins) / segs);
      const b1 = Math.floor(((s + 1) * nBins) / segs);
      let f: number;
      if (ruin <= 0.03) f = 1;
      else f = clamp(1 - ruin * (0.28 + rng() * 0.72), 0.1, 1);
      for (let b = b0; b < b1; b++) {
        colTop[b] = clamp(Math.round(courses * clamp(f * (0.86 + rng() * 0.28), 0, 1)), 0, courses);
      }
    }
    // 砌块占位（层 × 列）
    const solid: boolean[][] = [];
    for (let c = 0; c < courses; c++) {
      const row: boolean[] = [];
      for (let b = 0; b < nBins; b++) row.push(c < colTop[b]);
      solid.push(row);
    }
    // 破洞：拆掉中段的一层或两层
    if (ruin > 0.22 && nBins > 5) {
      const w = 2 + Math.floor(rng() * 3);
      const b0 = 1 + Math.floor(rng() * Math.max(1, nBins - w - 2));
      const c0 = 1 + Math.floor(rng() * Math.max(1, courses - 3));
      const ch = 1 + Math.floor(rng() * 2);
      for (let c = c0; c < Math.min(courses, c0 + ch); c++) {
        for (let b = b0; b < Math.min(nBins, b0 + w); b++) solid[c][b] = false;
      }
    }
    // 高破败时随机抽掉零散砌块
    if (ruin > 0.45) {
      for (let c = 0; c < courses; c++) {
        for (let b = 0; b < nBins; b++) {
          if (solid[c][b] && rng() < ruin * 0.22 && c + 1 < courses) solid[c][b] = false;
        }
      }
    }

    const part = new Part();
    const cf: ColorFn = (x, y, z, _nx, ny, _nz, out) => {
      out.copy(C_STONE);
      out.offsetHSL(0, 0, (vnoise3(x * 4, y * 4, z * 4, 7) - 0.5) * 0.16);
      const t = (y % courseH) / courseH;
      out.multiplyScalar(0.74 + 0.3 * smoothstep(0, 0.28, t));
      if (ny > 0.5) {
        out.lerp(C_MOSS_DARK, 0.35 * smoothstep(0.45, 0.85, vnoise3(x * 2.1, y * 2.1, z * 2.1, 21)));
      }
      out.lerp(C_STONE_SHADE, 0.3 * (1 - smoothstep(0, 0.2, t)));
    };

    // 沿层铺砌块（块与列对齐，保证碰撞体和外观一致）
    const runs: Array<{ c: number; b0: number; b1: number }> = [];
    for (let c = 0; c < courses; c++) {
      let b = 0;
      while (b < nBins) {
        if (!solid[c][b]) {
          b++;
          continue;
        }
        let e = b;
        while (e + 1 < nBins && solid[c][e + 1]) e++;
        runs.push({ c, b0: b, b1: e + 1 });
        b = e + 1;
      }
    }
    for (const run of runs) {
      let b = run.b0;
      while (b < run.b1) {
        const span = 1 + Math.floor(rng() * 2);
        const e = Math.min(run.b1, b + span);
        const x0 = -L / 2 + b * binW;
        const x1 = -L / 2 + e * binW;
        const cx = (x0 + x1) * 0.5;
        const hx = (x1 - x0) * 0.5;
        const cy = run.c * courseH + courseH * 0.5;
        const gap = 0.006;
        const zOff = (rng() - 0.5) * 0.016;
        stoneBlock(part, cx, cy, zOff, Math.max(0.05, hx - gap), courseH * 0.5 - gap, T * 0.5 - 0.008, 0.013, C_STONE, rng, {
          moss: 0.3,
          y0: run.c * courseH,
          y1: run.c * courseH + courseH,
          seed: Math.floor(rng() * 100000),
        });
        b = e;
      }
    }

    // 地面碎石（两侧）
    const boxes: ColliderBox[] = [];
    const rubbleParts: Part[] = [];
    if (ruin > 0.08) {
      const n = 4 + Math.floor(ruin * 14);
      for (let i = 0; i < n; i++) {
        const side = rng() < 0.5 ? -1 : 1;
        const x = (rng() - 0.5) * L;
        const z = side * (T * 0.5 + 0.18 + rng() * 0.9);
        const r = 0.1 + rng() * 0.24;
        rubbleChunk(part, x, r * 0.6, z, r, rng, cf);
        rubbleParts.push(part);
      }
      // 碎石碰撞：低矮的阻挡盒（可跨过）
      boxes.push({ x: 0, y: 0.08, z: 0, hx: L * 0.5, hy: 0.08, hz: T * 0.5 + 1.0 });
    }

    // 碰撞：逐层的连续段，竖向相邻且同跨度的段合并
    const merged: Array<{ c0: number; c1: number; b0: number; b1: number }> = [];
    for (const run of runs) {
      const prev = merged[merged.length - 1];
      if (prev && prev.b0 === run.b0 && prev.b1 === run.b1 && prev.c1 === run.c) prev.c1 = run.c + 1;
      else merged.push({ c0: run.c, c1: run.c + 1, b0: run.b0, b1: run.b1 });
    }
    for (const m of merged) {
      const x0 = -L / 2 + m.b0 * binW;
      const x1 = -L / 2 + m.b1 * binW;
      boxes.push({
        x: (x0 + x1) * 0.5,
        y: (m.c0 * courseH + m.c1 * courseH) * 0.5,
        z: 0,
        hx: (x1 - x0) * 0.5,
        hy: (m.c1 - m.c0) * courseH * 0.5,
        hz: T * 0.5,
      });
    }

    const group = new THREE.Group();
    group.name = 'ruin-wall';
    group.add(stoneMesh(part, 'wall'));
    roots.push(group);
    return { object: group, boxes, cylinders: [] };
  }

  /* ================= 拱门 ================= */

  function arch(o: { width: number; height: number; depth?: number; broken?: boolean; seed?: number }): RuinPiece {
    const rng = makeRng((o.seed ?? 7) * 4093 + 71);
    const W = o.width;
    const H = o.height;
    const D = o.depth ?? 1.0;
    const broken = o.broken === true;
    const r = W * 0.5;
    const pierW = clamp(W * 0.3, 0.55, 1.5);
    const springY = Math.max(0.6, H - r);
    const part = new Part();
    const cf: ColorFn = stoneSurface(C_STONE, rng, 0, H, 0.35);

    const boxes: ColliderBox[] = [];
    const pierTops: number[] = [];

    // 两个桥墩
    for (const side of [-1, 1]) {
      const collapse = broken && side === 1;
      const courses = Math.max(1, Math.round(springY / 0.45));
      const top = collapse ? Math.max(1, Math.round(courses * (0.25 + rng() * 0.2))) : courses;
      pierTops.push(top);
      for (let c = 0; c < top; c++) {
        const y = c * 0.45 + 0.225;
        const zOff = (rng() - 0.5) * 0.03;
        // 每一层切成 2~3 块，交错竖缝，避免像一摞方盒子
        const nSeg = 2 + (c % 2);
        for (let s = 0; s < nSeg; s++) {
          const sx0 = -pierW * 0.5 + (pierW * s) / nSeg;
          const sx1 = -pierW * 0.5 + (pierW * (s + 1)) / nSeg;
          stoneBlock(part, side * (r + pierW * 0.5) + (sx0 + sx1) * 0.5, y, zOff, (sx1 - sx0) * 0.5 - 0.006, 0.45 * 0.5 - 0.006, D * 0.5 - 0.008, 0.014, C_STONE, rng, {
            moss: 0.22,
            y0: c * 0.45,
            y1: (c + 1) * 0.45,
            seed: Math.floor(rng() * 100000),
          });
        }
      }
      boxes.push({
        x: side * (r + pierW * 0.5),
        y: top * 0.45 * 0.5,
        z: 0,
        hx: pierW * 0.5,
        hy: top * 0.45 * 0.5,
        hz: D * 0.5,
      });
    }

    // 拱券：楔形石
    const nV = 9;
    const outer = r + 0.46;
    const arcH = springY;
    for (let i = 0; i < nV; i++) {
      const a0 = (i / nV) * Math.PI;
      const a1 = ((i + 1) / nV) * Math.PI;
      if (broken) {
        // 右侧塌落：靠 +x 的一半缺失
        const mid = (a0 + a1) * 0.5;
        if (mid < Math.PI * 0.52 && rng() < 0.85) continue;
      }
      const poly: number[][] = [];
      const gap = 0.004;
      for (const a of [a0 + gap / r, a1 - gap / r]) {
        poly.push([Math.cos(a) * r, arcH + Math.sin(a) * r]);
      }
      for (const a of [a1 - gap / r, a0 + gap / r]) {
        poly.push([Math.cos(a) * outer, arcH + Math.sin(a) * outer]);
      }
      bevelPrism(part, poly, -D * 0.5, D * 0.5, 0.014, cf);
      // 碰撞盒：把内侧推出弧线之外，避免在洞口形成隐形棱角
      const cs: number[] = [];
      for (const q of poly) cs.push(q[0], q[1]);
      const bx0 = Math.min(...poly.map((q) => q[0]));
      const bx1 = Math.max(...poly.map((q) => q[0]));
      const by0 = Math.min(...poly.map((q) => q[1]));
      const by1 = Math.max(...poly.map((q) => q[1]));
      void cs;
      const push = pushOutFromCircle(bx0, bx1, by0, by1, 0, arcH, r);
      boxes.push({ x: (push.x0 + push.x1) * 0.5, y: (push.y0 + push.y1) * 0.5, z: 0, hx: (push.x1 - push.x0) * 0.5, hy: (push.y1 - push.y0) * 0.5, hz: D * 0.5 });
    }

    if (broken) {
      // 塌落一侧的碎石
      for (let i = 0; i < 8; i++) {
        const a = rng() * Math.PI * 2;
        const d = r * (0.9 + rng() * 1.6);
        const rr = 0.14 + rng() * 0.24;
        rubbleChunk(part, r + Math.cos(a) * d * 0.5, rr * 0.6, Math.sin(a) * d * 0.5, rr, rng, cf);
      }
      boxes.push({ x: r * 1.15, y: 0.1, z: 0, hx: r * 0.7, hy: 0.1, hz: D * 0.9 });
    }

    const group = new THREE.Group();
    group.name = 'ruin-arch';
    group.add(stoneMesh(part, 'arch'));
    roots.push(group);
    return { object: group, boxes, cylinders: [] };
  }

  /** 把碰撞盒推到圆外，避免在拱洞里留下隐形棱角。 */
  function pushOutFromCircle(
    x0: number,
    x1: number,
    y0: number,
    y1: number,
    cx: number,
    cy: number,
    radius: number,
  ): { x0: number; x1: number; y0: number; y1: number } {
    const corners: Array<[number, number]> = [
      [x0, y0],
      [x0, y1],
      [x1, y0],
      [x1, y1],
    ];
    let best = Infinity;
    let bx0 = x0;
    let bx1 = x1;
    let by0 = y0;
    let by1 = y1;
    for (const [x, y] of corners) {
      const dx = x - cx;
      const dy = y - cy;
      const d = Math.hypot(dx, dy);
      if (d >= radius) continue;
      // 沿 x 或沿 y 推开，取位移小的一侧
      const sx = dx === 0 ? (rngSign()) : Math.sign(dx);
      const sy = dy === 0 ? (rngSign()) : Math.sign(dy);
      const needX = Math.sqrt(Math.max(0, radius * radius - dy * dy));
      const needY = Math.sqrt(Math.max(0, radius * radius - dx * dx));
      const candX = { x0, x1, y0, y1, amt: Math.abs(cx + sx * needX - x) };
      const candY = { x0, x1, y0, y1, amt: Math.abs(cy + sy * needY - y) };
      const useX = candX.amt <= candY.amt;
      const amt = useX ? candX.amt : candY.amt;
      if (amt >= best) continue;
      best = amt;
      if (useX) {
        const nx = cx + sx * needX;
        if (sx > 0) bx0 = Math.max(bx0, nx);
        else bx1 = Math.min(bx1, nx);
      } else {
        const ny = cy + sy * needY;
        if (sy > 0) by0 = Math.max(by0, ny);
        else by1 = Math.min(by1, ny);
      }
    }
    return { x0: bx0, x1: bx1, y0: by0, y1: by1 };
  }

  function rngSign(): number {
    return 1;
  }

  /* ================= 阶梯圆台 ================= */

  function dais(o: { radius: number; height: number; steps?: number; seed?: number }): RuinPiece {
    const rng = makeRng((o.seed ?? 11) * 3571 + 13);
    const R = o.radius;
    const H = o.height;
    const want = o.steps ?? 3;
    const nCourses = Math.max(2, Math.min(9, Math.max(want, Math.ceil(H / 0.21))));
    const rise = H / nCourses;
    const rTop = Math.max(0.95, R * 0.58);
    const inset = (R - rTop) / nCourses;

    const part = new Part();
    const cf: ColorFn = stoneSurface(C_STONE, rng, 0, H, 0.45);
    // 台阶是实心台基：碰撞体用一整个圆柱，避免玩家卡在窄踏面上
    const cylinders: ColliderCylinder[] = [{ x: 0, y: H * 0.5, z: 0, halfH: H * 0.5, r: R }];

    for (let i = 0; i < nCourses; i++) {
      const r0 = R - i * inset;
      const r1 = R - (i + 1) * inset;
      const y0 = i * rise;
      const y1 = (i + 1) * rise;
      // 踏面外缘倒角
      revolve(
        part,
        [
          { r: r0, y: y0 },
          { r: r0, y: y1 - 0.03 },
          { r: r0 - 0.035, y: y1 },
          { r: r1, y: y1 },
          { r: r1, y: y1 - 0.02 },
        ],
        40,
        cf,
      );
    }

    // 台面：同心刻槽
    const ringStep = 0.36;
    const topY = H;
    radialDisc(
      part,
      0,
      0,
      rTop,
      (r) => {
        const phase = (r % ringStep) / ringStep;
        const g = Math.min(phase, 1 - phase);
        return topY - 0.035 * smoothstep(0.16, 0.02, g);
      },
      44,
      Math.max(12, Math.ceil((rTop / ringStep) * 4)),
      cf,
    );

    const group = new THREE.Group();
    group.name = 'ruin-dais';
    group.add(stoneMesh(part, 'dais'));
    roots.push(group);
    return { object: group, boxes: [], cylinders };
  }

  /* ================= 台阶 ================= */

  function stairs(o: { width: number; rise: number; run: number; steps: number }): RuinPiece {
    const rng = makeRng(9173);
    const W = o.width;
    const rise = o.rise;
    const run = o.run;
    const n = Math.max(1, Math.round(o.steps));
    const part = new Part();

    for (let i = 0; i < n; i++) {
      const y0 = i * rise;
      const y1 = (i + 1) * rise;
      const z0 = i * run;
      const z1 = (i + 1) * run;
      // 踏步本体
      stoneBlock(part, 0, (y0 + y1) * 0.5, (z0 + z1) * 0.5, W * 0.5, rise * 0.5, run * 0.5 - 0.008, 0.022, C_STONE, rng, {
        moss: 0.28,
        y0,
        y1,
        seed: Math.floor(rng() * 100000),
      });
    }
    // 两侧挡墙（斜坡轮廓）
    for (const side of [-1, 1]) {
      const steps = 7;
      for (let i = 0; i < steps; i++) {
        const t0 = i / steps;
        const t1 = (i + 1) / steps;
        const z0 = t0 * n * run;
        const z1 = t1 * n * run;
        const y1 = n * rise * t1 + 0.16;
        const y0 = n * rise * t0;
        stoneBlock(part, side * (W * 0.5 + 0.13), (y0 + y1) * 0.5, (z0 + z1) * 0.5, 0.13, (y1 - y0) * 0.5 + 0.16, (z1 - z0) * 0.5, 0.03, C_STONE, rng, {
          moss: 0.45,
          y0: 0,
          y1: n * rise,
          seed: Math.floor(rng() * 100000),
        });
      }
    }

    const group = new THREE.Group();
    group.name = 'ruin-stairs';
    group.add(stoneMesh(part, 'stairs'));
    roots.push(group);

    const boxes: ColliderBox[] = [];
    for (let i = 0; i < n; i++) {
      boxes.push({
        x: 0,
        y: (i + 0.5) * rise,
        z: (i + 0.5) * run,
        hx: W * 0.5,
        hy: rise * 0.5,
        hz: run * 0.5,
      });
    }
    for (const side of [-1, 1]) {
      boxes.push({
        x: side * (W * 0.5 + 0.13),
        y: (n * rise + 0.16) * 0.5,
        z: (n * run) * 0.5,
        hx: 0.13,
        hy: (n * rise + 0.16) * 0.5,
        hz: (n * run) * 0.5,
      });
    }
    return { object: group, boxes, cylinders: [] };
  }

  /* ================= 祭坛 ================= */

  function altar(o?: { width?: number; height?: number }): RuinPiece & { anchor: THREE.Vector3 } {
    const rng = makeRng(4242);
    const W = o?.width ?? 1.25;
    const H = o?.height ?? 1.05;
    const part = new Part();
    const cf: ColorFn = stoneSurface(C_STONE, rng, 0, H, 0.4);

    // 基座
    stoneBlock(part, 0, 0.09, 0, W * 0.58, 0.09, W * 0.58, 0.035, C_STONE, rng, { moss: 0.5, y0: 0, y1: H });
    stoneBlock(part, 0, 0.24, 0, W * 0.48, 0.09, W * 0.48, 0.03, C_STONE, rng, { moss: 0.35, y0: 0, y1: H });
    // 柱身（微收分）
    revolve(
      part,
      [
        { r: W * 0.34, y: 0.3 },
        { r: W * 0.36, y: 0.36 },
        { r: W * 0.32, y: 0.44 },
        { r: W * 0.33, y: H - 0.24 },
        { r: W * 0.38, y: H - 0.16 },
      ],
      18,
      cf,
    );
    // 顶盘 + 凹碗
    const bowlY = H - 0.14;
    revolve(
      part,
      [
        { r: W * 0.5, y: bowlY },
        { r: W * 0.52, y: bowlY + 0.05 },
        { r: W * 0.44, y: bowlY + 0.09 },
        { r: W * 0.3, y: bowlY + 0.06 },
        { r: W * 0.12, y: bowlY + 0.02 },
        { r: 0.0, y: bowlY + 0.01 },
      ],
      24,
      cf,
    );
    // 铜绿镶圈
    revolve(
      part,
      [
        { r: W * 0.505, y: bowlY + 0.045 },
        { r: W * 0.525, y: bowlY + 0.055 },
      ],
      24,
      (x, y, z, _nx, _ny, _nz, out) => {
        out.copy(C_VERDIGRIS);
        out.multiplyScalar(0.85 + 0.3 * vnoise3(x * 8, y * 8, z * 8, 55));
      },
      1,
    );

    const group = new THREE.Group();
    group.name = 'ruin-altar';
    group.add(stoneMesh(part, 'altar'));
    roots.push(group);

    const anchor = new THREE.Vector3(0, H + 0.9, 0);
    return {
      object: group,
      boxes: [
        { x: 0, y: 0.09, z: 0, hx: W * 0.58, hy: 0.09, hz: W * 0.58 },
        { x: 0, y: (0.3 + H - 0.2) * 0.5, z: 0, hx: W * 0.4, hy: (H - 0.5) * 0.5, hz: W * 0.4 },
      ],
      cylinders: [],
      anchor,
    };
  }

  /* ================= 符文石碑 ================= */

  function runeStone(o: { height: number; seed?: number }): RuinPiece & { setGlow(v: number): void } {
    const rng = makeRng((o.seed ?? 17) * 2749 + 3);
    const H = o.height;
    const part = new Part();
    const glyph = new Part();

    const w = clamp(H * 0.26, 0.46, 1.0);
    const d = clamp(H * 0.19, 0.3, 0.62);
    // 略收分并带一点自然的歪斜
    const tilt = (rng() - 0.5) * 0.12;
    const lean = (rng() - 0.5) * 0.1;
    const stone = new Part();
    stoneBlock(stone, 0, H * 0.5, 0, w * 0.5, H * 0.5, d * 0.5, 0.022, C_STONE, rng, {
      moss: 0.3,
      y0: 0,
      y1: H,
      seed: Math.floor(rng() * 100000),
    });
    // 顶部收窄（把顶面顶点往中心收）
    {
      const p = stone.pos;
      for (let i = 0; i < p.length; i += 3) {
        const t = clamp(p[i + 1] / H, 0, 1);
        const k = lerp(1.0, 0.74, smoothstep(0.55, 1.0, t));
        p[i] *= k;
        p[i + 2] *= k;
      }
    }
    transformPart(stone, new THREE.Matrix4().makeRotationZ(tilt));
    transformPart(stone, new THREE.Matrix4().makeRotationX(lean));
    part.append(stone);

    // 碑面上的发光符文（自创几何语言：同心弧 + 螺线 + 点列）
    // 符文要浮在碑面之外，并跟着石碑一起倾斜，否则会被埋进石头里。
    const panelY = H * 0.62;
    writeGlyph(glyph, 0, w * 0.36, w * 0.06, 0, panelY, C_GLYPH);
    writeGlyph(glyph, 1, w * 0.28, w * 0.055, 0, panelY - w * 0.58, C_GLYPH);
    writeGlyph(glyph, 3, w * 0.22, w * 0.055, 0, H * 0.24, C_GLYPH);
    transformPart(glyph, new THREE.Matrix4().makeTranslation(0, 0, d * 0.5 + 0.018));
    transformPart(glyph, new THREE.Matrix4().makeRotationZ(tilt));
    transformPart(glyph, new THREE.Matrix4().makeRotationX(lean));
    // 顶部的铜绿镶边（宽度要跟着碑身的收分走，否则会悬在外面）
    const taperAt = (y: number): number => lerp(1.0, 0.74, smoothstep(0.55, 1.0, clamp(y / H, 0, 1)));
    const bandY = H * 0.76;
    const band = new Part();
    stoneBlock(
      band,
      0,
      bandY,
      0,
      w * 0.5 * taperAt(bandY) - 0.012,
      0.035,
      d * 0.5 * taperAt(bandY) + 0.012,
      0.012,
      C_VERDIGRIS,
      rng,
      { metal: 1, y0: 0, y1: H },
    );
    transformPart(band, new THREE.Matrix4().makeRotationZ(tilt));
    transformPart(band, new THREE.Matrix4().makeRotationX(lean));

    const group = new THREE.Group();
    group.name = 'ruin-rune-stone';
    const stoneMesh = new THREE.Mesh(partToGeometry([part]), stoneMat);
    stoneMesh.name = 'rune-stone';
    stoneMesh.castShadow = true;
    stoneMesh.receiveShadow = true;
    geometries.push(stoneMesh.geometry);
    const bandMesh = new THREE.Mesh(partToGeometry([band]), stoneMat);
    bandMesh.name = 'rune-stone-band';
    bandMesh.castShadow = true;
    geometries.push(bandMesh.geometry);
    const glow = glyphMesh(glyph, 'rune-stone-glyph', 0.25);
    group.add(stoneMesh, bandMesh, glow);
    roots.push(group);

    return {
      object: group,
      boxes: [{ x: 0, y: H * 0.5, z: 0, hx: w * 0.52, hy: H * 0.5, hz: d * 0.55 }],
      cylinders: [],
      setGlow(v: number): void {
        glow.material = glyphMatAt(v);
      },
    };
  }

  /* ================= 火盆 ================= */

  function brazier(o?: { height?: number }): RuinPiece & { anchor: THREE.Vector3 } {
    const rng = makeRng(8123);
    const H = o?.height ?? 1.25;
    const part = new Part();
    const cf: ColorFn = stoneSurface(C_STONE, rng, 0, H, 0.35);

    // 三足底座
    for (let i = 0; i < 3; i++) {
      const a = (i / 3) * Math.PI * 2 + 0.4;
      const x = Math.cos(a) * 0.22;
      const z = Math.sin(a) * 0.22;
      const leg = new Part();
      stoneBlock(leg, 0, 0.24, 0, 0.08, 0.24, 0.1, 0.025, C_STONE, rng, { moss: 0.4, y0: 0, y1: H });
      transformPart(leg, new THREE.Matrix4().makeRotationZ(0.16 * Math.cos(a)));
      transformPart(leg, new THREE.Matrix4().makeRotationX(-0.16 * Math.sin(a)));
      transformPart(leg, new THREE.Matrix4().makeTranslation(x, 0, z));
      part.append(leg);
    }
    // 盆柱
    revolve(
      part,
      [
        { r: 0.14, y: 0.34 },
        { r: 0.2, y: 0.42 },
        { r: 0.13, y: 0.55 },
        { r: 0.11, y: H - 0.34 },
        { r: 0.19, y: H - 0.26 },
      ],
      16,
      cf,
    );
    // 火盆（碗）
    const bowlY = H - 0.26;
    revolve(
      part,
      [
        { r: 0.19, y: bowlY },
        { r: 0.34, y: bowlY + 0.06 },
        { r: 0.42, y: bowlY + 0.22 },
        { r: 0.43, y: bowlY + 0.3 },
        { r: 0.38, y: bowlY + 0.31 },
        { r: 0.3, y: bowlY + 0.2 },
        { r: 0.16, y: bowlY + 0.08 },
        { r: 0.0, y: bowlY + 0.06 },
      ],
      24,
      cf,
    );
    // 铜绿盆口
    revolve(
      part,
      [
        { r: 0.425, y: bowlY + 0.29 },
        { r: 0.445, y: bowlY + 0.305 },
        { r: 0.425, y: bowlY + 0.32 },
      ],
      24,
      (x, y, z, _nx, _ny, _nz, out) => {
        out.copy(C_VERDIGRIS);
        out.multiplyScalar(0.85 + 0.35 * vnoise3(x * 10, y * 10, z * 10, 71));
      },
      1,
    );

    const group = new THREE.Group();
    group.name = 'ruin-brazier';
    group.add(stoneMesh(part, 'brazier'));
    roots.push(group);

    return {
      object: group,
      boxes: [{ x: 0, y: (H - 0.26) * 0.5, z: 0, hx: 0.2, hy: (H - 0.26) * 0.5, hz: 0.2 }],
      cylinders: [],
      anchor: new THREE.Vector3(0, bowlY + 0.3, 0),
    };
  }

  /* ================= 门框与门扇 ================= */

  function gateFrame(o: { width: number; height: number; depth?: number }): RuinPiece {
    const rng = makeRng(3311);
    const W = o.width;
    const H = o.height;
    const D = o.depth ?? 1.4;
    const part = new Part();
    const jambW = clamp(W * 0.16, 0.7, 1.8);

    // 门柱
    for (const side of [-1, 1]) {
      const courses = Math.max(2, Math.round((H - 0.9) / 0.5));
      for (let c = 0; c < courses; c++) {
        const y = 0.25 + c * 0.5;
        stoneBlock(part, side * (W * 0.5 + jambW * 0.5), y, 0, jambW * 0.5 - 0.008, 0.5 * 0.5 - 0.007, D * 0.5 - 0.008, 0.015, C_STONE, rng, {
          moss: 0.3,
          y0: c * 0.5,
          y1: (c + 1) * 0.5,
          seed: Math.floor(rng() * 100000),
        });
      }
    }
    // 过梁
    const lintelY = H - 0.55;
    stoneBlock(part, 0, lintelY, 0, W * 0.5 + jambW, 0.3, D * 0.5 - 0.01, 0.02, C_STONE, rng, { moss: 0.5, y0: 0, y1: H });
    // 檐口
    stoneBlock(part, 0, H - 0.13, 0, W * 0.5 + jambW * 1.25, 0.13, D * 0.62, 0.025, C_STONE, rng, { moss: 0.55, y0: 0, y1: H });
    // 拱心石
    stoneBlock(part, 0, lintelY - 0.44, D * 0.5 - 0.02, W * 0.13, 0.26, 0.12, 0.018, C_STONE, rng, { moss: 0.2, y0: 0, y1: H });

    // 过梁上的发光符文带
    const glyph = new Part();
    const marks = Math.max(3, Math.round(W / 0.9));
    for (let i = 0; i < marks; i++) {
      const x = (i - (marks - 1) / 2) * (W / marks) * 0.9;
      writeGlyph(glyph, i % 5, 0.26, 0.05, x, lintelY, C_GLYPH);
    }
    const gmesh = glyphMesh(glyph, 'gate-glyph', 0.2);
    gmesh.position.z = D * 0.5 - 0.015;

    const group = new THREE.Group();
    group.name = 'ruin-gate-frame';
    group.add(stoneMesh(part, 'gate-frame'), gmesh);
    roots.push(group);

    return {
      object: group,
      boxes: [
        { x: -(W * 0.5 + jambW * 0.5), y: (H - 0.55) * 0.5, z: 0, hx: jambW * 0.5, hy: (H - 0.55) * 0.5, hz: D * 0.5 },
        { x: W * 0.5 + jambW * 0.5, y: (H - 0.55) * 0.5, z: 0, hx: jambW * 0.5, hy: (H - 0.55) * 0.5, hz: D * 0.5 },
        { x: 0, y: lintelY, z: 0, hx: W * 0.5 + jambW, hy: 0.3, hz: D * 0.5 },
        { x: 0, y: H - 0.13, z: 0, hx: W * 0.5 + jambW * 1.25, hy: 0.13, hz: D * 0.62 },
      ],
      cylinders: [],
    };
  }

  function gateLeaves(o: { width: number; height: number; thickness?: number }): {
    object: THREE.Group;
    setOpen(v: number): void;
    boxes: ColliderBox[];
  } {
    const rng = makeRng(6622);
    const W = o.width;
    const H = o.height;
    const T = o.thickness ?? 0.42;
    const leafW = W * 0.5;
    const part = new Part();

    for (const side of [-1, 1]) {
      const cx = side * leafW * 0.5;
      // 门扇主体（多块竖向石板拼成，接缝可见）
      const slabs = 3;
      for (let i = 0; i < slabs; i++) {
        const w = leafW / slabs;
        const x = cx - leafW * 0.5 + (i + 0.5) * w;
        stoneBlock(part, x, H * 0.5, 0, w * 0.5 - 0.014, H * 0.5 - 0.02, T * 0.5, 0.03, C_STONE, rng, {
          moss: 0.18,
          y0: 0,
          y1: H,
          seed: Math.floor(rng() * 100000),
        });
      }
      // 横向加固带（铜绿）
      for (const y of [H * 0.22, H * 0.78]) {
        const band = new Part();
        stoneBlock(band, cx, y, 0, leafW * 0.5 - 0.02, 0.075, T * 0.5 + 0.022, 0.014, C_VERDIGRIS, rng, { metal: 1, y0: 0, y1: H });
        part.append(band);
      }
    }
    // 门缝
    const seam = new Part();
    stoneBlock(seam, 0, H * 0.5, 0, 0.022, H * 0.5 - 0.02, T * 0.5 + 0.006, 0.006, C_STONE_SHADE, rng, { moss: 0, y0: 0, y1: H });

    const group = new THREE.Group();
    group.name = 'ruin-gate-leaves';
    const mesh = stoneMesh(part, 'gate-leaves');
    group.add(mesh);
    roots.push(group);

    const boxes: ColliderBox[] = [
      { x: -leafW * 0.5, y: H * 0.5, z: 0, hx: leafW * 0.5, hy: H * 0.5, hz: T * 0.5 },
      { x: leafW * 0.5, y: H * 0.5, z: 0, hx: leafW * 0.5, hy: H * 0.5, hz: T * 0.5 },
    ];

    return {
      object: group,
      boxes,
      setOpen(v: number): void {
        // 古老的仪式感：门扇整体沉入地下
        const t = saturate(v);
        const eased = t * t * (3 - 2 * t);
        group.position.y = -eased * (H + 0.15);
      },
    };
  }

  /* ================= 压力板 ================= */

  function pressurePlate(o?: { radius?: number }): {
    object: THREE.Group;
    setPressed(v: number): void;
    box: ColliderBox;
  } {
    const rng = makeRng(9931);
    const R = o?.radius ?? 0.85;
    const part = new Part();

    // 八角石缘
    const rimOuter = R * 1.32;
    const rimInner = R * 1.02;
    for (let i = 0; i < 8; i++) {
      const a = (i / 8) * Math.PI * 2 + Math.PI / 8;
      const x = Math.cos(a) * (rimOuter + rimInner) * 0.5;
      const z = Math.sin(a) * (rimOuter + rimInner) * 0.5;
      const seg = new Part();
      stoneBlock(seg, 0, 0.08, 0, (rimOuter - rimInner) * 0.5 - 0.012, 0.08, rimOuter * 0.42, 0.022, C_STONE, rng, {
        moss: 0.5,
        y0: 0,
        y1: 0.2,
        seed: Math.floor(rng() * 100000),
      });
      transformPart(seg, new THREE.Matrix4().makeRotationY(-a));
      transformPart(seg, new THREE.Matrix4().makeTranslation(x, 0, z));
      part.append(seg);
    }

    const group = new THREE.Group();
    group.name = 'ruin-pressure-plate';
    group.add(stoneMesh(part, 'plate-rim'));

    // 可下沉的板体
    const platePart = new Part();
    const plateCf: ColorFn = stoneSurface(C_STONE, rng, 0, 0.12, 0.2);
    revolve(
      platePart,
      [
        { r: rimInner, y: 0 },
        { r: rimInner, y: 0.1 },
        { r: rimInner - 0.03, y: 0.12 },
        { r: 0.0, y: 0.12 },
      ],
      24,
      plateCf,
    );
    const plate = new THREE.Mesh(partToGeometry([platePart]), stoneMat);
    plate.name = 'plate';
    plate.castShadow = true;
    plate.receiveShadow = true;
    geometries.push(plate.geometry);

    // 板上的发光符环
    const glyph = new Part();
    for (let i = 0; i < 6; i++) {
      const a = (i / 6) * Math.PI * 2;
      writeGlyph(glyph, i % 5, R * 0.24, R * 0.05, Math.cos(a) * R * 0.66, Math.sin(a) * R * 0.66, C_GLYPH);
    }
    const gmesh = glyphMesh(glyph, 'plate-glyph', 0.1);
    gmesh.rotation.x = -Math.PI / 2;
    gmesh.position.y = 0.125;

    const moving = new THREE.Group();
    moving.name = 'plate-moving';
    moving.add(plate, gmesh);
    group.add(moving);
    roots.push(group);

    return {
      object: group,
      box: { x: 0, y: 0.08, z: 0, hx: rimOuter * 0.92, hy: 0.08, hz: rimOuter * 0.92 },
      setPressed(v: number): void {
        const t = saturate(v);
        moving.position.y = -t * 0.12;
        gmesh.material = glyphMatAt(0.1 + t * 0.9);
      },
    };
  }

  /* ================= 元素晶石 ================= */

  function crystal(kind: CrystalId): {
    object: THREE.Group;
    setGlow(v: number): void;
    setVisible(v: boolean): void;
  } {
    const rng = makeRng(kind === 'wind' ? 101 : kind === 'earth' ? 202 : 303);
    const tint = CRYSTAL_COLORS[kind];
    const body = new Part();
    const core = new Part();

    /** 一个双锥晶体。 */
    const bipyramid = (part: Part, cx: number, cy: number, cz: number, h: number, r: number, sides: number, col: THREE.Color, tilt: number) => {
      const top = new THREE.Vector3(cx + Math.sin(tilt) * h * 0.5, cy + h * 0.5, cz);
      const bot = new THREE.Vector3(cx - Math.sin(tilt) * h * 0.5, cy - h * 0.5, cz);
      const mid = new THREE.Vector3(cx, cy, cz);
      const ring: THREE.Vector3[] = [];
      for (let i = 0; i < sides; i++) {
        const a = (i / sides) * Math.PI * 2 + rng() * 0.2;
        const rr = r * (0.82 + rng() * 0.36);
        ring.push(new THREE.Vector3(cx + Math.cos(a) * rr, cy + (rng() - 0.5) * h * 0.06, cz + Math.sin(a) * rr));
      }
      const mk = (p: THREE.Vector3, n: THREE.Vector3): Vtx => {
        const c = _c.clone();
        c.copy(col).multiplyScalar(0.8 + 0.4 * clamp(p.y / (cy + h * 0.5), 0, 1));
        return [p.x, p.y, p.z, n.x, n.y, n.z, c.r, c.g, c.b, 0];
      };
      for (let i = 0; i < sides; i++) {
        const a = ring[i];
        const b = ring[(i + 1) % sides];
        const n1 = new THREE.Vector3().subVectors(a, mid).normalize();
        const n2 = new THREE.Vector3().subVectors(b, mid).normalize();
        const nt = new THREE.Vector3().subVectors(top, mid).normalize();
        const nb = new THREE.Vector3().subVectors(bot, mid).normalize();
        const nTop = new THREE.Vector3().add(n1).add(n2).normalize();
        const nBot = new THREE.Vector3().add(n1).add(n2).negate();
        part.triFacing(mk(a, nTop), mk(b, nTop), mk(top, nt), nTop);
        part.triFacing(mk(a, nBot), mk(b, nBot), mk(bot, nb), nBot);
      }
    };

    bipyramid(body, 0, 0, 0, 0.62, 0.13, 6, tint, (rng() - 0.5) * 0.25);
    bipyramid(body, 0.14, -0.05, 0.06, 0.3, 0.07, 5, tint, (rng() - 0.5) * 0.6);
    bipyramid(body, -0.12, 0.02, -0.08, 0.26, 0.06, 5, tint, (rng() - 0.5) * 0.7);
    bipyramid(core, 0, 0, 0, 0.4, 0.07, 6, tint.clone().multiplyScalar(1.6), 0);

    const group = new THREE.Group();
    group.name = 'ruin-crystal';
    const bodyGeo = partToGeometry([body]);
    geometries.push(bodyGeo);
    const bodyMesh = new THREE.Mesh(bodyGeo, crystalBodyMats[kind]);
    bodyMesh.name = 'crystal-body';
    bodyMesh.castShadow = false;
    const coreGeo = partToGeometry([core]);
    geometries.push(coreGeo);
    const coreMesh = new THREE.Mesh(coreGeo, glyphMatAt(1));
    coreMesh.name = 'crystal-core';
    group.add(bodyMesh, coreMesh);
    roots.push(group);

    let glow = 1;
    return {
      object: group,
      setGlow(v: number): void {
        glow = saturate(v);
        coreMesh.material = glyphMatAt(glow);
        const m = crystalBodyMats[kind];
        m.emissiveIntensity = 1;
      },
      setVisible(v: boolean): void {
        group.visible = v;
      },
    };
  }

  /* ================= 荆棘丛 ================= */

  function bramble(o: { radius: number; seed?: number }): {
    object: THREE.Group;
    setBurnt(v: number): void;
    box: ColliderBox;
  } {
    const rng = makeRng((o.seed ?? 23) * 2741 + 97);
    const R = o.radius;
    const H = 1.6 + rng() * 0.4;
    const vines = new Part();
    const thorns = new Part();

    const vineCf: ColorFn = (x, y, z, _nx, ny, _nz, out) => {
      const n = vnoise3(x * 2.4, y * 2.4, z * 2.4, 31);
      out.copy(C_VINE).lerp(C_VINE_LIGHT, n * 0.8);
      out.multiplyScalar(0.75 + 0.5 * n);
      if (ny > 0.4) out.multiplyScalar(1.08);
    };
    const thornCf: ColorFn = (x, y, z, _nx, _ny, _nz, out) => {
      out.copy(C_VINE).lerp(C_THORN, 0.55);
      out.multiplyScalar(0.75 + 0.45 * vnoise3(x * 9, y * 9, z * 9, 43));
    };

    // 藤蔓：绕着穹顶缠绕的管
    const strands = 26;
    for (let s = 0; s < strands; s++) {
      const a0 = rng() * Math.PI * 2;
      const lean = rng() * Math.PI * 2;
      const steps = 9;
      const pts: THREE.Vector3[] = [];
      const radii: number[] = [];
      for (let i = 0; i <= steps; i++) {
        const t = i / steps;
        const yy = t * H;
        const bulge = Math.sin(t * Math.PI * 0.9) * R;
        const wob = Math.sin(t * 5 + s) * R * 0.13;
        pts.push(
          new THREE.Vector3(
            Math.cos(a0 + t * 2.2 + lean * t) * (bulge + wob),
            yy,
            Math.sin(a0 + t * 2.2 + lean * t) * (bulge + wob),
          ),
        );
        radii.push((0.05 + rng() * 0.055) * (1.25 - t * 0.45));
      }
      // 管状网格
      const segs = 5;
      const grid: THREE.Vector3[][] = [];
      for (let i = 0; i <= steps; i++) {
        const row: THREE.Vector3[] = [];
        for (let j = 0; j < segs; j++) {
          const th = (j / segs) * Math.PI * 2;
          const dir = new THREE.Vector3().subVectors(pts[Math.min(i + 1, steps)], pts[Math.max(i - 1, 0)]).normalize();
          const up = new THREE.Vector3(0, 1, 0);
          let side = new THREE.Vector3().crossVectors(dir, up);
          if (side.lengthSq() < 1e-6) side.set(1, 0, 0);
          side.normalize();
          const nrm = new THREE.Vector3().crossVectors(side, dir).normalize();
          const p = pts[i]
            .clone()
            .addScaledVector(side, Math.cos(th) * radii[i])
            .addScaledVector(nrm, Math.sin(th) * radii[i]);
          row.push(p);
        }
        grid.push(row);
      }
      const P = (i: number, j: number) => grid[clamp(i, 0, steps)][((j % segs) + segs) % segs];
      const mk = (p: THREE.Vector3): Vtx => {
        const c = _c.clone();
        vineCf(p.x, p.y, p.z, p.x - 0, 0.4, p.z, c);
        return [p.x, p.y, p.z, p.x, 0.4, p.z, c.r, c.g, c.b, 0];
      };
      for (let i = 0; i < steps; i++) {
        for (let j = 0; j < segs; j++) {
          const p00 = P(i, j);
          const p01 = P(i, j + 1);
          const p10 = P(i + 1, j);
          const p11 = P(i + 1, j + 1);
          const e1 = new THREE.Vector3().subVectors(p10, p00);
          const e2 = new THREE.Vector3().subVectors(p01, p00);
          const n = new THREE.Vector3().crossVectors(e2, e1).normalize();
          if (n.lengthSq() < 1e-9) n.set(0, 1, 0);
          vines.quadFacing(mk(p00), mk(p01), mk(p11), mk(p10), n);
        }
      }
      // 荆棘
      for (let t = 0; t < 11; t++) {
        const i = 1 + Math.floor(rng() * (steps - 1));
        const th = rng() * Math.PI * 2;
        const base = P(i, Math.floor(rng() * segs));
        const dir = new THREE.Vector3(Math.cos(th), 0.4 + rng() * 0.5, Math.sin(th)).normalize();
        const tip = base.clone().addScaledVector(dir, 0.06 + rng() * 0.05);
        const side = new THREE.Vector3().crossVectors(dir, new THREE.Vector3(0, 1, 0)).normalize();
        const ringA = base.clone().addScaledVector(side, 0.016);
        const ringB = base.clone().addScaledVector(side, -0.016);
        const mkT = (p: THREE.Vector3, n: THREE.Vector3): Vtx => {
          const c = _c.clone();
          thornCf(p.x, p.y, p.z, n.x, n.y, n.z, c);
          return [p.x, p.y, p.z, n.x, n.y, n.z, c.r, c.g, c.b, 0];
        };
        const nSide = new THREE.Vector3().crossVectors(side, dir).normalize();
        thorns.triFacing(mkT(ringA, nSide), mkT(ringB, nSide), mkT(tip, dir), dir);
      }
    }

    // 几片干叶
    for (let i = 0; i < 7; i++) {
      const a = rng() * Math.PI * 2;
      const r = R * (0.35 + rng() * 0.5);
      const x = Math.cos(a) * r;
      const z = Math.sin(a) * r;
      const y = 0.4 + rng() * (H - 0.5);
      const leaf = new Part();
      const w = 0.09 + rng() * 0.06;
      const l = 0.16 + rng() * 0.1;
      const poly: Path2 = [
        [0, -l * 0.5],
        [w, 0],
        [0, l * 0.5],
        [-w, 0],
      ];
      const sub = new Part();
      fillPoly(sub, poly, 0, C_LEAF_DRY, 0);
      transformPart(sub, new THREE.Matrix4().makeRotationZ(rng() * 3));
      transformPart(sub, new THREE.Matrix4().makeRotationY(rng() * 3));
      transformPart(sub, new THREE.Matrix4().makeTranslation(x, y, z));
      leaf.append(sub);
      vines.append(leaf);
    }

    // 燃烧材质（每丛一份，便于单独烧焦）
    const burnUniforms = { uBurn: { value: 0 } };
    const brambleMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.9, metalness: 0 });
    brambleMat.customProgramCacheKey = () => 'wildlands-ruin-bramble';
    brambleMat.onBeforeCompile = (shader) => {
      injectAtmo(shader);
      Object.assign(shader.uniforms, burnUniforms);
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', `#include <common>\nvarying float vBurnMask;`)
        .replace('#include <begin_vertex>', `#include <begin_vertex>\n  vBurnMask = 1.0 - abs(position.y) * 0.2;`);
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', `#include <common>\n${BRAMBLE_FRAG_DECL}`)
        .replace('#include <color_fragment>', `#include <color_fragment>\n${BRAMBLE_FRAG_ALBEDO}`);
    };
    extraMaterials.push(brambleMat);

    const group = new THREE.Group();
    group.name = 'ruin-bramble';
    const vineGeo = partToGeometry([vines]);
    geometries.push(vineGeo);
    const vineMesh = new THREE.Mesh(vineGeo, brambleMat);
    vineMesh.name = 'bramble-vines';
    vineMesh.castShadow = true;
    vineMesh.receiveShadow = true;
    const thornGeo = partToGeometry([thorns]);
    geometries.push(thornGeo);
    const thornMesh = new THREE.Mesh(thornGeo, brambleMat);
    thornMesh.name = 'bramble-thorns';
    thornMesh.castShadow = true;
    group.add(vineMesh, thornMesh);
    roots.push(group);

    return {
      object: group,
      box: { x: 0, y: H * 0.45, z: 0, hx: R * 0.82, hy: H * 0.45, hz: R * 0.82 },
      setBurnt(v: number): void {
        const t = saturate(v);
        burnUniforms.uBurn.value = t;
        thornMesh.visible = t < 0.35;
        const s = 1 - t * 0.42;
        group.scale.set(s, s * (1 - t * 0.28), s);
      },
    };
  }

  /* ================= 岩石 ================= */

  function boulder(radius: number, seed: number): THREE.Object3D {
    const rng = makeRng(seed * 1543 + 17);
    const detail = radius > 1.6 ? 3 : 2;
    const geo = new THREE.IcosahedronGeometry(radius, detail);
    const p = geo.getAttribute('position') as THREE.BufferAttribute;
    const ns = Math.floor(rng() * 100000);
    let maxR = 0;
    const moved: number[] = [];
    for (let i = 0; i < p.count; i++) {
      const x = p.getX(i);
      const y = p.getY(i);
      const z = p.getZ(i);
      const l = Math.hypot(x, y, z) || 1;
      const n1 = vnoise3(x * 1.6 + 9, y * 1.6 + 9, z * 1.6 + 9, ns);
      const n2 = vnoise3(x * 4.4 + 3, y * 4.4 + 3, z * 4.4 + 3, ns + 5);
      const crack = Math.abs(vnoise3(x * 2.7, y * 2.7, z * 2.7, ns + 11) - 0.5);
      const k = 1 + (n1 - 0.5) * 0.3 + (n2 - 0.5) * 0.11 - (crack < 0.035 ? 0.06 : 0);
      const d = l * k;
      maxR = Math.max(maxR, d);
      moved.push((x / l) * d, (y / l) * d, (z / l) * d);
    }
    for (let i = 0; i < p.count; i++) p.setXYZ(i, moved[i * 3], moved[i * 3 + 1], moved[i * 3 + 2]);
    // 归一化到略小于半径，保证碰撞球足够贴合
    const k = (radius * 0.99) / (maxR || 1);
    for (let i = 0; i < p.count; i++) p.setXYZ(i, p.getX(i) * k, p.getY(i) * k, p.getZ(i) * k);
    p.needsUpdate = true;
    geo.computeVertexNormals();

    // 二十面体这类几何体本来就是非索引的，再调 toNonIndexed 会打印警告
    const flat = geo.index ? geo.toNonIndexed() : geo;
    flat.computeVertexNormals();
    const pos = flat.getAttribute('position') as THREE.BufferAttribute;
    const nor = flat.getAttribute('normal') as THREE.BufferAttribute;
    const colors = new Float32Array(pos.count * 3);
    const c = new THREE.Color();
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i);
      const y = pos.getY(i);
      const z = pos.getZ(i);
      const ny = nor.getY(i);
      const n = vnoise3(x * 1.9 + 4, y * 1.9 + 4, z * 1.9 + 4, ns + 21);
      const crack = Math.abs(vnoise3(x * 2.7, y * 2.7, z * 2.7, ns + 11) - 0.5);
      c.copy(C_STONE_LO).lerp(C_STONE_HI, 0.25 + n * 0.5);
      c.multiplyScalar(0.82 + 0.3 * n);
      if (crack < 0.035) c.multiplyScalar(0.55);
      if (ny > 0.35) {
        const m = smoothstep(0.35, 0.9, ny) * smoothstep(0.4, 0.8, n);
        c.lerp(C_MOSS_DARK, m * 0.85);
      }
      c.lerp(C_STONE_SHADE, 0.35 * (1 - smoothstep(-radius * 0.8, radius * 0.4, y)));
      colors[i * 3] = c.r;
      colors[i * 3 + 1] = c.g;
      colors[i * 3 + 2] = c.b;
    }
    flat.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    flat.setAttribute('metal', new THREE.BufferAttribute(new Float32Array(pos.count), 1));
    flat.deleteAttribute('uv');
    geo.dispose();
    geometries.push(flat);

    const mesh = new THREE.Mesh(flat, stoneMat);
    mesh.name = 'ruin-boulder';
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    roots.push(mesh);
    return mesh;
  }

  /* ================= 倒木 / 树桩 ================= */

  /** 树皮色：竖向纹理 + 随高度变亮。 */
  const barkFn = (base: THREE.Color, seed: number, y0: number, y1: number): ColorFn => {
    return (x, y, z, _nx, ny, _nz, out) => {
      const t = clamp((y - y0) / Math.max(0.0001, y1 - y0), 0, 1);
      const n = vnoise3(x * 5.5, y * 1.2, z * 5.5, seed);
      const n2 = vnoise3(x * 16, y * 3, z * 16, seed + 3);
      out.copy(base).lerp(C_BARK_LIGHT, n * 0.55);
      out.multiplyScalar(0.72 + 0.34 * t);
      out.multiplyScalar(0.9 + 0.2 * n2);
      if (Math.abs(ny) < 0.4) out.multiplyScalar(0.92);
    };
  };

  function trunk(halfLength: number, radius: number, seed: number): THREE.Object3D {
    const rng = makeRng(seed * 787 + 5);
    const part = new Part();
    const cf = barkFn(C_BARK, Math.floor(rng() * 100000), -halfLength, halfLength);

    // 带纵向脊的圆柱（沿局部 y 轴）
    const segs = 18;
    const rings = 8;
    const grid: THREE.Vector3[][] = [];
    for (let i = 0; i <= rings; i++) {
      const t = i / rings;
      const y = lerp(-halfLength, halfLength, t);
      const rr = radius * (1.0 - 0.1 * Math.abs(t - 0.45) * 2 * 0.4);
      const row: THREE.Vector3[] = [];
      for (let j = 0; j < segs; j++) {
        const a = (j / segs) * Math.PI * 2;
        const ridge = 1 + 0.055 * Math.sin(a * 9 + 0.6) + 0.03 * Math.sin(a * 17);
        const wobble = 1 + 0.05 * Math.sin(t * 7 + seed);
        // 下端是锯断的破口
        const broken = t < 0.06 ? (rng() - 0.5) * radius * 0.5 : 0;
        const yy = y + broken;
        row.push(new THREE.Vector3(Math.cos(a) * rr * ridge * wobble, yy, Math.sin(a) * rr * ridge * wobble));
      }
      grid.push(row);
    }
    const P = (i: number, j: number) => grid[clamp(i, 0, rings)][((j % segs) + segs) % segs];
    const mk = (p: THREE.Vector3): Vtx => {
      const c = _c.clone();
      cf(p.x, p.y, p.z, p.x, 0, p.z, c);
      return [p.x, p.y, p.z, p.x, 0, p.z, c.r, c.g, c.b, 0];
    };
    for (let i = 0; i < rings; i++) {
      for (let j = 0; j < segs; j++) {
        const p00 = P(i, j);
        const p01 = P(i, j + 1);
        const p10 = P(i + 1, j);
        const p11 = P(i + 1, j + 1);
        const e1 = new THREE.Vector3().subVectors(p10, p00);
        const e2 = new THREE.Vector3().subVectors(p01, p00);
        const n = new THREE.Vector3().crossVectors(e2, e1).normalize();
        if (n.lengthSq() < 1e-9) n.set(1, 0, 0);
        part.quadFacing(mk(p00), mk(p01), mk(p11), mk(p10), n);
      }
    }
    // 上端：锯断的破口（凹陷）
    {
      const yTop = halfLength;
      const cen = new THREE.Vector3(0, yTop - radius * 0.22, 0);
      const cc = _c.clone();
      cf(0, yTop, 0, 0, 1, 0, cc);
      const cv: Vtx = [0, yTop - radius * 0.22, 0, 0, 1, 0, cc.r, cc.g, cc.b, 0];
      for (let j = 0; j < segs; j++) {
        const a = P(rings, j);
        const b = P(rings, j + 1);
        const ca = _c.clone();
        cf(a.x, a.y, a.z, 0, 1, 0, ca);
        const cb = _c.clone();
        cf(b.x, b.y, b.z, 0, 1, 0, cb);
        part.triFacing(
          cv,
          [a.x, a.y, a.z, 0, 1, 0, ca.r, ca.g, ca.b, 0],
          [b.x, b.y, b.z, 0, 1, 0, cb.r, cb.g, cb.b, 0],
          new THREE.Vector3(0, 1, 0),
        );
      }
      void cen;
    }
    // 下端：平整锯口 + 年轮
    {
      const yBot = -halfLength;
      radialDisc(
        part,
        0,
        0,
        radius * 1.02,
        (r) => yBot + 0.012 * Math.sin(r * 42),
        24,
        14,
        (x, _y, z, _nx, _ny, _nz, out) => {
          const rr = Math.hypot(x, z);
          const ring = 0.5 + 0.5 * Math.sin(rr * 34);
          out.copy(C_WOOD_END).lerp(C_BARK_DARK, ring * 0.42);
          out.multiplyScalar(0.86 + 0.2 * ring);
        },
      );
    }
    // 断枝残桩
    for (let i = 0; i < 4; i++) {
      const t = 0.15 + rng() * 0.65;
      const a = rng() * Math.PI * 2;
      const y = lerp(-halfLength, halfLength, t);
      const len = radius * (0.5 + rng() * 0.7);
      const stub = new Part();
      const segs2 = 6;
      const ring0: THREE.Vector3[] = [];
      const ring1: THREE.Vector3[] = [];
      for (let j = 0; j < segs2; j++) {
        const th = (j / segs2) * Math.PI * 2;
        const rr = radius * (0.16 + rng() * 0.05);
        ring0.push(new THREE.Vector3(Math.cos(th) * rr, Math.sin(th) * rr, 0));
        ring1.push(new THREE.Vector3(Math.cos(th) * rr * 0.5, Math.sin(th) * rr * 0.5, len));
      }
      const mkS = (p: THREE.Vector3): Vtx => {
        const c = _c.clone();
        cf(p.x, p.y, p.z, p.x, p.y, p.z, c);
        return [p.x, p.y, p.z, p.x, p.y, p.z, c.r, c.g, c.b, 0];
      };
      for (let j = 0; j < segs2; j++) {
        const k = (j + 1) % segs2;
        const p00 = ring0[j];
        const p01 = ring0[k];
        const p10 = ring1[j];
        const p11 = ring1[k];
        const e1 = new THREE.Vector3().subVectors(p10, p00);
        const e2 = new THREE.Vector3().subVectors(p01, p00);
        const n = new THREE.Vector3().crossVectors(e2, e1).normalize();
        if (n.lengthSq() < 1e-9) n.set(1, 0, 0);
        stub.quadFacing(mkS(p00), mkS(p01), mkS(p11), mkS(p10), n);
        // 端面
        const endC = _c.clone();
        cf(p11.x, p11.y, p11.z, 0, 0, 1, endC);
        const e = [p11.x, p11.y, p11.z, 0, 0, 1, endC.r, endC.g, endC.b, 0];
        const e2v = [p10.x, p10.y, p10.z, 0, 0, 1, endC.r, endC.g, endC.b, 0];
        stub.triFacing(e, e2v, [p10.x, p10.y, p10.z, 0, 0, 1, endC.r, endC.g, endC.b, 0], new THREE.Vector3(0, 0, 1));
      }
      transformPart(stub, new THREE.Matrix4().makeTranslation(Math.cos(a) * radius * 0.85, y, Math.sin(a) * radius * 0.85));
      transformPart(stub, new THREE.Matrix4().makeRotationY(-a + Math.PI / 2));
      transformPart(stub, new THREE.Matrix4().makeRotationX(-0.5 - rng() * 0.6));
      part.append(stub);
    }

    const geo = partToGeometry([part]);
    geometries.push(geo);
    const mesh = new THREE.Mesh(geo, barkMat);
    mesh.name = 'ruin-trunk';
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    roots.push(mesh);
    return mesh;
  }

  function stump(radius: number, height: number, seed: number): THREE.Object3D {
    const rng = makeRng(seed * 977 + 13);
    const part = new Part();
    const cf = barkFn(C_BARK, Math.floor(rng() * 100000), 0, height);

    // 根盘
    const rootCount = 5 + Math.floor(rng() * 3);
    for (let i = 0; i < rootCount; i++) {
      const a = (i / rootCount) * Math.PI * 2 + rng() * 0.4;
      const flare = new Part();
      stoneBlock(flare, 0, height * 0.16, 0, radius * 0.34, height * 0.2, radius * 0.3, 0.03, C_BARK, rng, {
        moss: 0.5,
        y0: 0,
        y1: height,
        seed: Math.floor(rng() * 100000),
      });
      transformPart(flare, new THREE.Matrix4().makeRotationY(-a));
      transformPart(flare, new THREE.Matrix4().makeTranslation(Math.cos(a) * radius * 0.85, 0, Math.sin(a) * radius * 0.85));
      part.append(flare);
    }
    // 干体
    revolve(
      part,
      [
        { r: radius * 1.05, y: 0 },
        { r: radius * 0.96, y: height * 0.18 },
        { r: radius * 0.92, y: height * 0.7 },
        { r: radius * 0.9, y: height },
      ],
      16,
      cf,
    );
    // 切口年轮
    radialDisc(
      part,
      0,
      0,
      radius * 0.9,
      () => height,
      24,
      12,
      (x, _y, z, _nx, _ny, _nz, out) => {
        const rr = Math.hypot(x, z);
        const ring = 0.5 + 0.5 * Math.sin(rr * 30);
        out.copy(C_WOOD_END).lerp(C_BARK_DARK, ring * 0.45);
        out.multiplyScalar(0.85 + 0.22 * ring);
      },
    );

    const geo = partToGeometry([part]);
    geometries.push(geo);
    const mesh = new THREE.Mesh(geo, barkMat);
    mesh.name = 'ruin-stump';
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    roots.push(mesh);
    return mesh;
  }

  /* ================= 树 ================= */

  /** 一团位移过的球体（树冠）。 */
  function canopyBlob(
    part: Part,
    cx: number,
    cy: number,
    cz: number,
    r: number,
    squash: number,
    rng: () => number,
    tint: number,
  ): void {
    const detail = 2;
    const geo = new THREE.IcosahedronGeometry(r, detail);
    const p = geo.getAttribute('position') as THREE.BufferAttribute;
    const seed = Math.floor(rng() * 100000);
    for (let i = 0; i < p.count; i++) {
      const x = p.getX(i);
      const y = p.getY(i);
      const z = p.getZ(i);
      const l = Math.hypot(x, y, z) || 1;
      const n = vnoise3(x * 1.4 + 7, y * 1.4 + 7, z * 1.4 + 7, seed);
      const k = 1 + (n - 0.5) * 0.42;
      p.setXYZ(i, (x / l) * r * k, (y / l) * r * k * squash, (z / l) * r * k);
    }
    p.needsUpdate = true;
    const flat = geo.index ? geo.toNonIndexed() : geo;
    flat.computeVertexNormals();
    if (flat !== geo) geo.dispose();
    const pos = flat.getAttribute('position') as THREE.BufferAttribute;
    const nor = flat.getAttribute('normal') as THREE.BufferAttribute;
    const colors = new Float32Array(pos.count * 3);
    const c = new THREE.Color();
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i);
      const y = pos.getY(i);
      const z = pos.getZ(i);
      const ny = nor.getY(i);
      const n = vnoise3(x * 2.4 + 2, y * 2.4 + 2, z * 2.4 + 2, seed + 3);
      const t = clamp(ny * 0.5 + 0.5, 0, 1);
      c.copy(C_FOLIAGE_DARK).lerp(C_FOLIAGE_LIGHT, t * t * 0.95 + tint * 0.25);
      c.multiplyScalar(0.82 + 0.3 * n);
      colors[i * 3] = c.r;
      colors[i * 3 + 1] = c.g;
      colors[i * 3 + 2] = c.b;
    }
    flat.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    flat.deleteAttribute('uv');
    flat.translate(cx, cy, cz);
    // 顶点色在位移后依然正确（平移不影响）
    appendNumbers(part.pos, flat.getAttribute('position').array as Float32Array);
    appendNumbers(part.nor, flat.getAttribute('normal').array as Float32Array);
    appendNumbers(part.col, flat.getAttribute('color').array as Float32Array);
    for (let i = 0; i < flat.getAttribute('position').count; i++) part.met.push(0);
    flat.dispose();
  }

  function tree(o: { kind: 'giant' | 'oak' | 'pine'; height: number; seed: number }): {
    object: THREE.Group;
    trunkRadius: number;
    canopy: THREE.Object3D;
  } {
    const rng = makeRng(o.seed * 2749 + 101);
    const H = o.height;
    const group = new THREE.Group();
    group.name = 'ruin-tree';
    const bark = new Part();
    const leaves = new Part();

    const barkCf: ColorFn = barkFn(C_BARK, Math.floor(rng() * 100000), 0, H);
    const isGiant = o.kind === 'giant';
    const isPine = o.kind === 'pine';

    let trunkRadius: number;
    let trunkTop: number;
    if (isGiant) {
      trunkRadius = 1.5;
      trunkTop = H * 0.58;
    } else if (isPine) {
      trunkRadius = 0.34;
      trunkTop = H * 0.92;
    } else {
      trunkRadius = 0.46;
      trunkTop = H * 0.45;
    }

    // 树干（带轻微弯曲）
    const lean = (rng() - 0.5) * (isGiant ? 0.9 : 0.35);
    const bendX = lean;
    const bendZ = (rng() - 0.5) * (isGiant ? 0.9 : 0.35);
    const prof: LathePoint[] = [];
    const steps = 9;
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const y = t * trunkTop;
      // 胸高处的半径就是 trunkRadius；根部外扩形成板根
      const base = 1.55 * Math.pow(1 - t, 2.1);
      const target = lerp(trunkRadius * 1.18, trunkRadius * 0.44, smoothstep(0.08, 0.9, t));
      const rr = Math.max(target, target + trunkRadius * base);
      prof.push({ r: rr, y });
    }
    revolve(bark, prof, 14, barkCf);
    // 树干弯曲
    {
      const p = bark.pos;
      for (let i = 0; i < p.length; i += 3) {
        const t = clamp(p[i + 1] / Math.max(0.001, trunkTop), 0, 1);
        p[i] += bendX * t * t;
        p[i + 2] += bendZ * t * t;
      }
    }

    if (isGiant) {
      // 板根
      const nRoots = 7;
      for (let i = 0; i < nRoots; i++) {
        const a = (i / nRoots) * Math.PI * 2 + rng() * 0.35;
        const root = new Part();
        stoneBlock(root, 0, 0.9, 0, 0.42, 1.5, 0.34, 0.08, C_BARK, rng, {
          moss: 0.55,
          y0: 0,
          y1: H,
          seed: Math.floor(rng() * 100000),
        });
        transformPart(root, new THREE.Matrix4().makeRotationZ(0.42));
        transformPart(root, new THREE.Matrix4().makeRotationY(-a));
        transformPart(root, new THREE.Matrix4().makeTranslation(Math.cos(a) * trunkRadius * 1.05, 0, Math.sin(a) * trunkRadius * 1.05));
        bark.append(root);
      }
    }

    const canopy = new THREE.Group();
    canopy.name = 'tree-canopy';

    if (isPine) {
      // 针叶：层叠的锥形树冠
      const tiers = 6;
      for (let i = 0; i < tiers; i++) {
        const t = i / (tiers - 1);
        const y = H * (0.26 + t * 0.66);
        const r = lerp(H * 0.19, H * 0.045, Math.pow(t, 0.85));
        const tier = new Part();
        const c2 = _c.clone();
        const coneCf: ColorFn = (x, yy, z, _nx, _ny, _nz, out) => {
          const n = vnoise3(x * 1.6, yy * 1.6, z * 1.6, 61);
          const k = clamp((yy - y) / (r * 1.6), 0, 1);
          out.copy(C_FOLIAGE_DARK).lerp(C_FOLIAGE_MID, 0.35 + k * 0.5 + n * 0.25);
          out.multiplyScalar(0.8 + 0.35 * n);
        };
        revolve(
          tier,
          [
            { r: 0, y: r * 1.5 },
            { r: r * 0.55, y: r * 0.45 },
            { r: r, y: 0 },
          ],
          11,
          coneCf,
        );
        transformPart(tier, new THREE.Matrix4().makeTranslation(bendX * 0.8, y, bendZ * 0.8));
        leaves.append(tier);
        void c2;
      }
    } else {
      // 主枝 + 树冠团
      const limbs = isGiant ? 7 : 5;
      for (let i = 0; i < limbs; i++) {
        const a = (i / limbs) * Math.PI * 2 + rng() * 0.5;
        const y0 = trunkTop * (0.62 + rng() * 0.3);
        const len = isGiant ? trunkRadius * (3.4 + rng() * 1.6) : trunkRadius * (2.4 + rng() * 1.1);
        const y1 = y0 + len * (isGiant ? 0.62 : 0.9);
        const segs = 6;
        const ringR = (t: number) => (isGiant ? trunkRadius * 0.36 : trunkRadius * 0.3) * (1 - t * 0.72);
        const limb = new Part();
        const mkL = (p: THREE.Vector3): Vtx => {
          const c = _c.clone();
          barkCf(p.x, p.y, p.z, p.x, p.y, p.z, c);
          return [p.x, p.y, p.z, p.x, p.y, p.z, c.r, c.g, c.b, 0];
        };
        const rings: THREE.Vector3[][] = [];
        for (let s = 0; s <= segs; s++) {
          const t = s / segs;
          const cx = Math.cos(a) * len * t + bendX * 0.7;
          const cz = Math.sin(a) * len * t + bendZ * 0.7;
          const cy = y0 + (y1 - y0) * t - (isGiant ? len * 0.12 * t * t : 0);
          const rr = ringR(t);
          const row: THREE.Vector3[] = [];
          for (let j = 0; j < 7; j++) {
            const th = (j / 7) * Math.PI * 2;
            row.push(new THREE.Vector3(cx + Math.cos(th) * rr, cy + Math.sin(th) * rr, cz + Math.cos(th + 1.2) * rr));
          }
          rings.push(row);
        }
        const PL = (i: number, j: number) => rings[clamp(i, 0, segs)][((j % 7) + 7) % 7];
        for (let s = 0; s < segs; s++) {
          for (let j = 0; j < 7; j++) {
            const p00 = PL(s, j);
            const p01 = PL(s, j + 1);
            const p10 = PL(s + 1, j);
            const p11 = PL(s + 1, j + 1);
            const e1 = new THREE.Vector3().subVectors(p10, p00);
            const e2 = new THREE.Vector3().subVectors(p01, p00);
            const n = new THREE.Vector3().crossVectors(e2, e1).normalize();
            if (n.lengthSq() < 1e-9) n.set(1, 0, 0);
            limb.quadFacing(mkL(p00), mkL(p01), mkL(p11), mkL(p10), n);
          }
        }
        bark.append(limb);

        // 枝端树冠团
        const blobs = isGiant ? 3 : 2;
        for (let b = 0; b < blobs; b++) {
          const br = isGiant ? H * (0.055 + rng() * 0.035) : H * (0.075 + rng() * 0.045);
          canopyBlob(
            leaves,
            Math.cos(a) * len * (0.75 + b * 0.2) + (rng() - 0.5) * br,
            y1 + (b - 0.5) * br * 0.8 + (rng() - 0.5) * br * 0.4,
            Math.sin(a) * len * (0.75 + b * 0.2) + (rng() - 0.5) * br,
            br,
            0.82,
            rng,
            0.2,
          );
        }
      }
      // 顶部主冠
      const topR = isGiant ? H * 0.085 : H * 0.11;
      canopyBlob(leaves, bendX, trunkTop + topR * 0.6, bendZ, topR, 0.85, rng, 0.35);
      canopyBlob(leaves, bendX + topR * 0.5, trunkTop + topR * 1.1, bendZ - topR * 0.3, topR * 0.7, 0.85, rng, 0.25);
      canopyBlob(leaves, bendX - topR * 0.55, trunkTop + topR * 0.95, bendZ + topR * 0.35, topR * 0.66, 0.85, rng, 0.25);
    }

    const barkGeo = partToGeometry([bark]);
    geometries.push(barkGeo);
    const barkMesh = new THREE.Mesh(barkGeo, barkMat);
    barkMesh.name = 'tree-trunk';
    barkMesh.castShadow = true;
    barkMesh.receiveShadow = true;
    group.add(barkMesh);

    const leafGeo = partToGeometry([leaves]);
    geometries.push(leafGeo);
    const leafMesh = new THREE.Mesh(leafGeo, foliageMat);
    leafMesh.name = 'tree-leaves';
    leafMesh.castShadow = true;
    leafMesh.receiveShadow = true;
    canopy.add(leafMesh);
    group.add(canopy);
    roots.push(group);

    return { object: group, trunkRadius, canopy };
  }

  /* ================= 神庙 ================= */

  function temple(): RuinPiece & {
    sockets: THREE.Vector3[];
    door: THREE.Vector3;
    altar: THREE.Vector3;
    setDoorOpen(v: number): void;
    setAwake(v: number): void;
  } {
    const rng = makeRng(20240);
    const part = new Part();
    const glyph = new Part();
    const cf: ColorFn = stoneSurface(C_STONE, rng, 0, 30, 0.45);

    // ---- 尺寸 ----
    const HW = 9; // 外墙外表面
    const WALL = 3; // 墙厚
    const IH = 6; // 内墙半宽（内净宽 12 m）
    const FRONT_Z = 0; // 正立面外表面
    const HALL_BACK = -16; // 内殿后墙内表面
    const OUT_BACK = -20; // 外墙后表面
    const HALL_H = 9; // 内殿净高
    const FACADE_H = 17;
    const TOWER_TOP = 30.5;
    const DOOR_W = 5.4;
    const DOOR_H = 7;
    const PLAZA_Z = 18; // 广场前沿
    const PLAZA_HW = 12;

    const boxes: ColliderBox[] = [];

    /* ---- 广场铺地（+z 侧） ---- */
    {
      const plaza = new Part();
      // 分成大块铺石
      const cell = 2.4;
      for (let x = -PLAZA_HW; x < PLAZA_HW; x += cell) {
        for (let z = 0.5; z < PLAZA_Z; z += cell) {
          const w = Math.min(cell, PLAZA_HW - x);
          const d = Math.min(cell, PLAZA_Z - z);
          if (w <= 0.05 || d <= 0.05) continue;
          stoneBlock(plaza, x + w * 0.5, -0.14, z + d * 0.5, w * 0.5 - 0.03, 0.14, d * 0.5 - 0.03, 0.035, C_STONE, rng, {
            moss: 0.28,
            y0: -0.3,
            y1: 0,
            seed: Math.floor(rng() * 100000),
          });
        }
      }
      // 广场外缘的下沉台阶（通往低处）
      const nStep = 6;
      const run = 0.78;
      const rise = 0.2;
      for (let i = 0; i < nStep; i++) {
        const y = -rise * (i + 1);
        const z = PLAZA_Z + run * i + run * 0.5;
        stoneBlock(plaza, 0, y - rise * 0.5, z, PLAZA_HW - 0.2, rise * 0.5, run * 0.5, 0.03, C_STONE, rng, {
          moss: 0.35,
          y0: -1.4,
          y1: 0,
          seed: Math.floor(rng() * 100000),
        });
        boxes.push({ x: 0, y: y - rise * 0.5, z, hx: PLAZA_HW - 0.2, hy: rise * 0.5, hz: run * 0.5 });
      }
      // 侧向挡墙
      for (const side of [-1, 1]) {
        stoneBlock(plaza, side * (PLAZA_HW - 0.25), 0.06, PLAZA_Z * 0.5, 0.25, 0.24, PLAZA_Z * 0.5, 0.04, C_STONE, rng, {
          moss: 0.5,
          y0: -0.3,
          y1: 0.3,
          seed: Math.floor(rng() * 100000),
        });
        boxes.push({ x: side * (PLAZA_HW - 0.25), y: 0.06, z: PLAZA_Z * 0.5, hx: 0.25, hy: 0.24, hz: PLAZA_Z * 0.5 });
      }
      part.append(plaza);
    }

    /* ---- 正立面 ---- */
    {
      const facade = new Part();
      const courseH = 0.46;
      const courses = Math.round(FACADE_H / courseH);
      // 门洞两侧
      for (const side of [-1, 1]) {
        const x0 = side * (DOOR_W * 0.5);
        const x1 = side * HW;
        const lo = Math.min(x0, x1);
        const hi = Math.max(x0, x1);
        const span = hi - lo;
        const nBlocks = Math.max(1, Math.round(span / 1.15));
        for (let c = 0; c < courses; c++) {
          const y = c * courseH + courseH * 0.5;
          for (let b = 0; b < nBlocks; b++) {
            const bx0 = lo + (span * b) / nBlocks;
            const bx1 = lo + (span * (b + 1)) / nBlocks;
            stoneBlock(facade, (bx0 + bx1) * 0.5, y, -WALL * 0.5, (bx1 - bx0) * 0.5 - 0.007, courseH * 0.5 - 0.006, WALL * 0.5 - 0.01, 0.015, C_STONE, rng, {
              moss: 0.3,
              y0: c * courseH,
              y1: (c + 1) * courseH,
              seed: Math.floor(rng() * 100000),
            });
          }
        }
        boxes.push({
          x: side * (DOOR_W * 0.5 + HW) * 0.5,
          y: FACADE_H * 0.5,
          z: -WALL * 0.5,
          hx: (HW - DOOR_W * 0.5) * 0.5,
          hy: FACADE_H * 0.5,
          hz: WALL * 0.5,
        });
      }
      // 门洞上方的过梁
      const lintelY = DOOR_H;
      const nLintel = 4;
      for (let c = 0; c < nLintel; c++) {
        const y = lintelY + (FACADE_H - lintelY) * ((c + 0.5) / nLintel);
        const nB = 5;
        for (let b = 0; b < nB; b++) {
          const bw = DOOR_W / nB;
          stoneBlock(facade, -DOOR_W * 0.5 + (b + 0.5) * bw, y, -WALL * 0.5, bw * 0.5 - 0.007, (FACADE_H - lintelY) / nLintel / 2 - 0.006, WALL * 0.5 - 0.01, 0.015, C_STONE, rng, {
            moss: 0.3,
            y0: lintelY,
            y1: FACADE_H,
            seed: Math.floor(rng() * 100000),
          });
        }
      }
      boxes.push({ x: 0, y: (lintelY + FACADE_H) * 0.5, z: -WALL * 0.5, hx: DOOR_W * 0.5, hy: (FACADE_H - lintelY) * 0.5, hz: WALL * 0.5 });

      // 门框套（略微前凸，让门洞在立面上读得出来）
      for (const side of [-1, 1]) {
        stoneBlock(facade, side * (DOOR_W * 0.5 + 0.36), DOOR_H * 0.5, -0.12, 0.36, DOOR_H * 0.5, 0.46, 0.03, C_STONE, rng, {
          moss: 0.2,
          y0: 0,
          y1: DOOR_H,
          seed: Math.floor(rng() * 100000),
        });
      }
      stoneBlock(facade, 0, DOOR_H + 0.32, -0.12, DOOR_W * 0.5 + 0.54, 0.32, 0.46, 0.03, C_STONE, rng, {
        moss: 0.25,
        y0: 0,
        y1: DOOR_H,
        seed: Math.floor(rng() * 100000),
      });
      // 拱心石
      stoneBlock(facade, 0, DOOR_H + 0.98, 0.05, 0.48, 0.34, 0.6, 0.03, C_STONE, rng, {
        moss: 0.18,
        y0: 0,
        y1: DOOR_H,
        seed: Math.floor(rng() * 100000),
      });
      // 门廊壁柱：给立面一点竖向节奏
      for (const side of [-1, 1]) {
        for (let c = 0; c < 9; c++) {
          const y = c * 0.85 + 0.42;
          stoneBlock(facade, side * (DOOR_W * 0.5 + 1.25), y, 0.22, 0.42, 0.42 - 0.006, 0.3, 0.022, C_STONE, rng, {
            moss: 0.22,
            y0: c * 0.85,
            y1: (c + 1) * 0.85,
            seed: Math.floor(rng() * 100000),
          });
        }
        // 壁柱柱头
        stoneBlock(facade, side * (DOOR_W * 0.5 + 1.25), 7.7, 0.22, 0.55, 0.18, 0.4, 0.03, C_STONE, rng, {
          moss: 0.3,
          y0: 0,
          y1: DOOR_H,
          seed: Math.floor(rng() * 100000),
        });
      }

      // 两侧扶壁（扶壁向前凸出，形成纪念性轮廓）
      for (const side of [-1, 1]) {
        for (let c = 0; c < 15; c++) {
          const y = c * 1.1 + 0.55;
          const shrink = c / 15;
          const w = 2.1 * (1 - shrink * 0.55);
          const d = 2.4 * (1 - shrink * 0.75);
          stoneBlock(facade, side * (HW - 0.4), y, d * 0.5 - 0.1, w * 0.5, 0.55 - 0.008, d * 0.5, 0.02, C_STONE, rng, {
            moss: 0.25,
            y0: c * 1.1,
            y1: (c + 1) * 1.1,
            seed: Math.floor(rng() * 100000),
          });
        }
        boxes.push({ x: side * (HW - 0.4), y: 8.25, z: 1.0, hx: 1.05, hy: 8.25, hz: 1.2 });
      }

      // 正立面檐口
      stoneBlock(facade, 0, FACADE_H + 0.4, -0.4, HW + 0.7, 0.4, WALL * 0.72, 0.06, C_STONE, rng, {
        moss: 0.55,
        y0: 0,
        y1: FACADE_H,
        seed: Math.floor(rng() * 100000),
      });
      boxes.push({ x: 0, y: FACADE_H + 0.4, z: -0.4, hx: HW + 0.7, hy: 0.4, hz: WALL * 0.72 });

      part.append(facade);

      // 正立面符文带（贴在立面外表面之外，避免与墙面共面）
      const marks = 7;
      for (let i = 0; i < marks; i++) {
        const x = (i - (marks - 1) / 2) * 1.55;
        writeGlyph(glyph, i % 5, 0.62, 0.115, x, DOOR_H + 3.0, C_GLYPH);
      }
      transformPart(glyph, new THREE.Matrix4().makeTranslation(0, 0, 0.05));
    }

    /* ---- 侧墙与后墙 ---- */
    {
      const walls = new Part();
      const courseH = 0.46;
      const sideCourses = Math.round(13 / courseH);
      for (const side of [-1, 1]) {
        const zLen = FRONT_Z - OUT_BACK;
        const nBlocks = Math.max(2, Math.round(zLen / 1.25));
        for (let c = 0; c < sideCourses; c++) {
          const y = c * courseH + courseH * 0.5;
          for (let b = 0; b < nBlocks; b++) {
            const z0 = OUT_BACK + (zLen * b) / nBlocks;
            const z1 = OUT_BACK + (zLen * (b + 1)) / nBlocks;
            stoneBlock(walls, side * (HW - WALL * 0.5), y, (z0 + z1) * 0.5, WALL * 0.5 - 0.01, courseH * 0.5 - 0.006, (z1 - z0) * 0.5 - 0.007, 0.015, C_STONE, rng, {
              moss: 0.28,
              y0: c * courseH,
              y1: (c + 1) * courseH,
              seed: Math.floor(rng() * 100000),
            });
          }
        }
        boxes.push({
          x: side * (HW - WALL * 0.5),
          y: 6,
          z: (FRONT_Z + OUT_BACK) * 0.5,
          hx: WALL * 0.5,
          hy: 6,
          hz: zLen * 0.5,
        });
      }
      // 后墙
      const backCourses = Math.round(15 / courseH);
      for (let c = 0; c < backCourses; c++) {
        const y = c * courseH + courseH * 0.5;
        const nB = 8;
        for (let b = 0; b < nB; b++) {
          const bw = (HW * 2) / nB;
          stoneBlock(walls, -HW + (b + 0.5) * bw, y, OUT_BACK + WALL * 0.5, bw * 0.5 - 0.007, courseH * 0.5 - 0.006, WALL * 0.5 - 0.01, 0.015, C_STONE, rng, {
            moss: 0.25,
            y0: c * courseH,
            y1: (c + 1) * courseH,
            seed: Math.floor(rng() * 100000),
          });
        }
      }
      boxes.push({ x: 0, y: 7, z: OUT_BACK + WALL * 0.5, hx: HW, hy: 7, hz: WALL * 0.5 });

      // 内殿地面
      stoneBlock(walls, 0, -0.16, (FRONT_Z - WALL + HALL_BACK) * 0.5, IH, 0.16, (FRONT_Z - WALL - HALL_BACK) * 0.5, 0.04, C_STONE, rng, {
        moss: 0.1,
        y0: -0.32,
        y1: 0,
        seed: Math.floor(rng() * 100000),
      });

      // 内殿柱（内墙上的附柱）
      for (const side of [-1, 1]) {
        for (let i = 0; i < 4; i++) {
          const z = -3.5 - i * 3.4;
          for (let c = 0; c < 10; c++) {
            const y = c * 0.9 + 0.45;
            // 每层切成两块，交错竖缝
            for (let s = 0; s < 2; s++) {
              const sz0 = -0.42 + (0.84 * s) / 2;
              const sz1 = -0.42 + (0.84 * (s + 1)) / 2;
              stoneBlock(walls, side * (IH - 0.3), y, z + (sz0 + sz1) * 0.5, 0.3, 0.45 - 0.006, (sz1 - sz0) * 0.5 - 0.005, 0.014, C_STONE, rng, {
                moss: 0.16,
                y0: c * 0.9,
                y1: (c + 1) * 0.9,
                seed: Math.floor(rng() * 100000),
              });
            }
          }
        }
      }

      // 内殿顶板（留出天窗缝）
      {
        const z0 = FRONT_Z - WALL;
        const z1 = HALL_BACK;
        const mid = (z0 + z1) * 0.5;
        // 前后两段 + 两侧条
        const segs: Array<[number, number]> = [
          [z0, mid - 0.7],
          [mid + 0.7, z1],
        ];
        for (const [a, b] of segs) {
          stoneBlock(walls, 0, HALL_H + 0.35, (a + b) * 0.5, IH, 0.35, (b - a) * 0.5, 0.05, C_STONE, rng, {
            moss: 0.12,
            y0: HALL_H,
            y1: HALL_H + 0.7,
            seed: Math.floor(rng() * 100000),
          });
        }
        for (const side2 of [-1, 1]) {
          stoneBlock(walls, side2 * (IH - 0.7), HALL_H + 0.35, mid, 0.7, 0.35, 0.7, 0.05, C_STONE, rng, {
            moss: 0.12,
            y0: HALL_H,
            y1: HALL_H + 0.7,
            seed: Math.floor(rng() * 100000),
          });
        }
      }

      part.append(walls);

      // 内殿墙上的符文带
      for (const side of [-1, 1]) {
        for (let i = 0; i < 5; i++) {
          const z = -4.5 - i * 2.6;
          const sub = new Part();
          writeGlyph(sub, i % 5, 0.36, 0.07, 0, 0, C_GLYPH);
          transformPart(sub, new THREE.Matrix4().makeRotationY(side > 0 ? -Math.PI / 2 : Math.PI / 2));
          transformPart(sub, new THREE.Matrix4().makeTranslation(side * (IH - 0.06), 2.4, z));
          glyph.append(sub);
        }
      }
    }

    /* ---- 中央塔楼（收分石塔） ---- */
    {
      const tower = new Part();
      const towerCf: ColorFn = stoneSurface(C_STONE, rng, 0, TOWER_TOP, 0.4);
      const tz = (OUT_BACK + HALL_BACK) * 0.5;
      // 塔在平面上「窄而深」，只压在后墙上，不会挤进内殿
      const courseH = 0.8;
      const courses = Math.round(TOWER_TOP / courseH);
      const halfProf: Array<[number, number]> = [
        [0, 9.0],
        [7, 8.1],
        [12.8, 7.3],
        [14.0, 6.6],
        [15.4, 3.9],
        [20, 3.1],
        [25, 2.3],
        [28.4, 1.6],
      ];
      const depthProf: Array<[number, number]> = [
        [0, 2.0],
        [13.5, 1.95],
        [15.4, 1.4],
        [28.4, 0.9],
      ];
      const sample = (prof: Array<[number, number]>, y: number): number => {
        if (y <= prof[0][0]) return prof[0][1];
        for (let i = 0; i < prof.length - 1; i++) {
          if (y <= prof[i + 1][0]) {
            const t = (y - prof[i][0]) / Math.max(0.0001, prof[i + 1][0] - prof[i][0]);
            return lerp(prof[i][1], prof[i + 1][1], t);
          }
        }
        return prof[prof.length - 1][1];
      };
      const halfAt = (y: number): number => sample(halfProf, y);
      const depthAt = (y: number): number => sample(depthProf, y);
      const WT = 0.6; // 塔壁厚
      for (let c = 0; c < courses; c++) {
        const y0 = c * courseH;
        const y1 = (c + 1) * courseH;
        const hw = halfAt((y0 + y1) * 0.5);
        const hd = depthAt((y0 + y1) * 0.5);
        // 前后两面墙
        for (const sz of [-1, 1]) {
          stoneBlock(tower, 0, (y0 + y1) * 0.5, tz + sz * (hd - WT * 0.5), hw - 0.05, courseH * 0.5 - 0.005, WT * 0.5 - 0.02, 0.016, C_STONE, rng, {
            moss: 0.22,
            y0: y0,
            y1: y1,
            seed: Math.floor(rng() * 100000),
          });
        }
        // 左右两面墙
        for (const sx of [-1, 1]) {
          stoneBlock(tower, sx * (hw - WT * 0.5), (y0 + y1) * 0.5, tz, WT * 0.5 - 0.02, courseH * 0.5 - 0.005, hd - WT - 0.06, 0.016, C_STONE, rng, {
            moss: 0.22,
            y0: y0,
            y1: y1,
            seed: Math.floor(rng() * 100000),
          });
        }
      }
      // 两道外挑檐口
      for (const cy of [14.6, 23.4]) {
        stoneBlock(tower, 0, cy, tz, halfAt(cy) + 0.55, 0.32, depthAt(cy) + 0.55, 0.045, C_STONE, rng, {
          moss: 0.3,
          y0: cy - 0.4,
          y1: cy + 0.4,
          seed: Math.floor(rng() * 100000),
        });
      }
      // 塔顶平台 + 尖顶
      stoneBlock(tower, 0, 28.6, tz, halfAt(28.4) + 0.4, 0.45, depthAt(28.4) + 0.4, 0.045, C_STONE, rng, {
        moss: 0.35,
        y0: 27,
        y1: 29,
        seed: Math.floor(rng() * 100000),
      });
      {
        const apex = new THREE.Vector3(0, 30.6, tz);
        const baseR = halfAt(28.6);
        const sides = 4;
        const mk = (p: THREE.Vector3): Vtx => {
          const c = _c.clone();
          towerCf(p.x, p.y, p.z, 0, 1, 0, c);
          return [p.x, p.y, p.z, 0, 1, 0, c.r, c.g, c.b, 0];
        };
        for (let i = 0; i < sides; i++) {
          const a0 = (i / sides) * Math.PI * 2 + Math.PI / 4;
          const a1 = ((i + 1) / sides) * Math.PI * 2 + Math.PI / 4;
          const p0 = new THREE.Vector3(Math.cos(a0) * baseR, 29.0, tz + Math.sin(a0) * baseR * 0.4);
          const p1 = new THREE.Vector3(Math.cos(a1) * baseR, 29.0, tz + Math.sin(a1) * baseR * 0.4);
          const n = new THREE.Vector3()
            .subVectors(apex, p0)
            .cross(new THREE.Vector3().subVectors(p1, p0))
            .normalize();
          tower.triFacing(mk(p0), mk(p1), mk(apex), n);
        }
      }
      // 塔身正面的竖缝（内凹槽 + 符文）
      for (let c = 0; c < 8; c++) {
        const y = 16.4 + c * 1.4;
        const zf = tz + depthAt(y);
        for (const side of [-1, 1]) {
          stoneBlock(tower, side * 0.6, y, zf - 0.24, 0.26, 0.62, 0.26, 0.016, C_STONE, rng, {
            moss: 0.2,
            y0: 15,
            y1: 29,
            seed: Math.floor(rng() * 100000),
          });
        }
      }
      boxes.push({ x: 0, y: 13, z: tz, hx: 9.0, hy: 13, hz: 2.0 });

      part.append(tower);

      // 塔缝里的符文
      for (let i = 0; i < 7; i++) {
        const y = 17.2 + i * 1.45;
        const sub = new Part();
        writeGlyph(sub, i % 5, 0.3, 0.065, 0, 0, C_GLYPH);
        transformPart(sub, new THREE.Matrix4().makeTranslation(0, y, tz + depthAt(y) + 0.03));
        glyph.append(sub);
      }
    }

    /* ---- 广场上的三个晶石基座 ---- */
    const sockets: THREE.Vector3[] = [];
    const pedX = [-3.6, 0, 3.6];
    const pedZ = 8.2;
    const pedTop = 1.35;
    {
      const ped = new Part();
      for (const px of pedX) {
        stoneBlock(ped, px, 0.13, pedZ, 0.62, 0.13, 0.62, 0.028, C_STONE, rng, {
          moss: 0.3,
          y0: 0,
          y1: pedTop,
          seed: Math.floor(rng() * 100000),
        });
        stoneBlock(ped, px, 0.36, pedZ, 0.5, 0.11, 0.5, 0.024, C_STONE, rng, {
          moss: 0.24,
          y0: 0,
          y1: pedTop,
          seed: Math.floor(rng() * 100000),
        });
        revolve(
          ped,
          [
            { r: 0.36, y: 0.44 },
            { r: 0.4, y: 0.53 },
            { r: 0.31, y: 0.66 },
            { r: 0.3, y: pedTop - 0.2 },
            { r: 0.41, y: pedTop - 0.09 },
          ],
          16,
          cf,
        );
        // 顶部的凹槽
        revolve(
          ped,
          [
            { r: 0.41, y: pedTop - 0.09 },
            { r: 0.36, y: pedTop - 0.04 },
            { r: 0.19, y: pedTop - 0.09 },
            { r: 0.0, y: pedTop - 0.1 },
          ],
          16,
          cf,
        );
        // 铜绿镶圈
        revolve(
          ped,
          [
            { r: 0.415, y: pedTop - 0.11 },
            { r: 0.43, y: pedTop - 0.085 },
            { r: 0.415, y: pedTop - 0.06 },
          ],
          16,
          (x, y, z, _nx, _ny, _nz, out) => {
            out.copy(C_VERDIGRIS);
            out.multiplyScalar(0.85 + 0.3 * vnoise3(x * 9, y * 9, z * 9, 77));
          },
          1,
        );
        boxes.push({ x: px, y: pedTop * 0.5, z: pedZ, hx: 0.5, hy: pedTop * 0.5, hz: 0.5 });
        sockets.push(new THREE.Vector3(px, pedTop + 1.3, pedZ));
      }
      part.append(ped);
    }

    /* ---- 内殿中央祭坛 ---- */
    const altarPoint = new THREE.Vector3(0, 1.45, -9);
    {
      const alt = new Part();
      stoneBlock(alt, 0, 0.11, -9, 1.5, 0.11, 1.1, 0.04, C_STONE, rng, {
        moss: 0.2,
        y0: 0,
        y1: 1.45,
        seed: Math.floor(rng() * 100000),
      });
      stoneBlock(alt, 0, 0.28, -9, 1.15, 0.09, 0.85, 0.035, C_STONE, rng, {
        moss: 0.16,
        y0: 0,
        y1: 1.45,
        seed: Math.floor(rng() * 100000),
      });
      stoneBlock(alt, 0, 0.85, -9, 0.85, 0.48, 0.6, 0.05, C_STONE, rng, {
        moss: 0.12,
        y0: 0,
        y1: 1.45,
        seed: Math.floor(rng() * 100000),
      });
      // 顶盘 + 凹碗
      revolve(
        alt,
        [
          { r: 0.95, y: 1.33 },
          { r: 1.0, y: 1.4 },
          { r: 0.8, y: 1.45 },
          { r: 0.5, y: 1.4 },
          { r: 0.2, y: 1.36 },
          { r: 0.0, y: 1.35 },
        ],
        24,
        cf,
      );
      revolve(
        alt,
        [
          { r: 0.96, y: 1.38 },
          { r: 1.0, y: 1.41 },
          { r: 0.96, y: 1.44 },
        ],
        24,
        (x, y, z, _nx, _ny, _nz, out) => {
          out.copy(C_VERDIGRIS);
          out.multiplyScalar(0.85 + 0.3 * vnoise3(x * 8, y * 8, z * 8, 88));
        },
        1,
      );
      boxes.push({ x: 0, y: 0.72, z: -9, hx: 1.0, hy: 0.72, hz: 0.85 });
      part.append(alt);
    }

    /* ---- 门扇（会下沉，所以单独一个网格） ---- */
    const doorPart = new Part();
    {
      const leafW = DOOR_W * 0.5;
      const T = 0.45;
      for (const side of [-1, 1]) {
        const cx = side * leafW * 0.5;
        const slabs = 3;
        for (let i = 0; i < slabs; i++) {
          const w = leafW / slabs;
          const x = cx - leafW * 0.5 + (i + 0.5) * w;
          stoneBlock(doorPart, x, DOOR_H * 0.5, -WALL * 0.5, w * 0.5 - 0.014, DOOR_H * 0.5 - 0.02, T * 0.5, 0.03, C_STONE, rng, {
            moss: 0.15,
            y0: 0,
            y1: DOOR_H,
            seed: Math.floor(rng() * 100000),
          });
        }
        for (const y of [DOOR_H * 0.24, DOOR_H * 0.76]) {
          const band = new Part();
          stoneBlock(band, cx, y, -WALL * 0.5, leafW * 0.5 - 0.02, 0.08, T * 0.5 + 0.025, 0.014, C_VERDIGRIS, rng, { metal: 1, y0: 0, y1: DOOR_H });
          doorPart.append(band);
        }
      }
    }

    /* ---- 组装 ---- */
    const group = new THREE.Group();
    group.name = 'ruin-temple';
    const stone = stoneMesh(part, 'temple-stone');
    group.add(stone);

    const glyphMeshObj = glyphMesh(glyph, 'temple-glyph', 0.15);
    group.add(glyphMeshObj);

    const doorGeo = partToGeometry([doorPart]);
    geometries.push(doorGeo);
    const doorMesh = new THREE.Mesh(doorGeo, stoneMat);
    doorMesh.name = 'temple-door';
    doorMesh.castShadow = true;
    doorMesh.receiveShadow = true;
    group.add(doorMesh);

    /* ---- 光柱 ---- */
    const beamMat = new THREE.MeshBasicMaterial({
      vertexColors: true,
      transparent: true,
      opacity: 0,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      fog: false,
    });
    extraMaterials.push(beamMat);
    const beamPart = new Part();
    {
      const H0 = 1;
      const segs = 20;
      const rows = 10;
      const grid: THREE.Vector3[][] = [];
      for (let i = 0; i <= rows; i++) {
        const t = i / rows;
        const r = lerp(1.5, 0.55, t);
        const row: THREE.Vector3[] = [];
        for (let j = 0; j < segs; j++) {
          const a = (j / segs) * Math.PI * 2;
          row.push(new THREE.Vector3(Math.cos(a) * r, t * H0, Math.sin(a) * r));
        }
        grid.push(row);
      }
      const P = (i: number, j: number) => grid[clamp(i, 0, rows)][((j % segs) + segs) % segs];
      const mk = (p: THREE.Vector3): Vtx => {
        const t = clamp(p.y, 0, 1);
        const c = C_GLYPH.clone().multiplyScalar(0.9 * (1 - t * 0.85));
        return [p.x, p.y, p.z, 0, 0, 1, c.r, c.g, c.b, 0];
      };
      for (let i = 0; i < rows; i++) {
        for (let j = 0; j < segs; j++) {
          const p00 = P(i, j);
          const p01 = P(i, j + 1);
          const p10 = P(i + 1, j);
          const p11 = P(i + 1, j + 1);
          part.pos.length;
          beamPart.quadFacing(mk(p00), mk(p01), mk(p11), mk(p10), new THREE.Vector3(0, 0, 1));
        }
      }
    }
    const beamGeo = partToGeometry([beamPart]);
    geometries.push(beamGeo);
    const beam = new THREE.Mesh(beamGeo, beamMat);
    beam.name = 'temple-beam';
    beam.position.y = 30.4;
    beam.scale.y = 0.001;
    beam.visible = false;
    group.add(beam);

    roots.push(group);

    /* ---- 行为 ---- */
    let awake = 0;
    const applyAwake = (v: number): void => {
      awake = saturate(v);
      glyphMeshObj.material = glyphMatAt(0.12 + awake * 0.88);
      const h = 0.02 + awake * 80;
      beam.scale.y = h;
      beam.visible = awake > 0.02;
      beamMat.opacity = awake * 0.42;
      // 保留青色：过曝会被 ACES 压成白色
      beamMat.color.setRGB(1 + awake * 0.85, 1 + awake * 0.85, 1 + awake * 0.85);
    };
    applyAwake(0);

    return {
      object: group,
      boxes,
      cylinders: [],
      sockets,
      door: new THREE.Vector3(0, 0, 0),
      altar: altarPoint,
      setDoorOpen(v: number): void {
        const t = saturate(v);
        const eased = t * t * (3 - 2 * t);
        doorMesh.position.y = -eased * (DOOR_H + 0.2);
      },
      setAwake(v: number): void {
        applyAwake(v);
      },
      get awake(): number {
        return awake;
      },
    } as RuinPiece & {
      sockets: THREE.Vector3[];
      door: THREE.Vector3;
      altar: THREE.Vector3;
      setDoorOpen(v: number): void;
      setAwake(v: number): void;
    };
  }

  /* ================= 释放 ================= */

  function dispose(): void {
    for (const r of roots) r.removeFromParent();
    roots.length = 0;
    for (const g of geometries) g.dispose();
    geometries.length = 0;
    for (const m of extraMaterials) m.dispose();
    extraMaterials.length = 0;
    stoneMat.dispose();
    barkMat.dispose();
    foliageMat.dispose();
    for (const m of glyphMats) m.dispose();
    for (const k of ['wind', 'earth', 'water'] as CrystalId[]) crystalBodyMats[k].dispose();
  }

  return {
    pillar,
    wall,
    arch,
    dais,
    stairs,
    altar,
    runeStone,
    brazier,
    gateFrame,
    gateLeaves,
    pressurePlate,
    crystal,
    bramble,
    boulder,
    trunk,
    stump,
    tree,
    temple,
    dispose,
  };
}
