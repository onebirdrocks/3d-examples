import * as THREE from 'three';
import { MeshBuilder, loft, type LoftRing } from './geom';
import { PAL, SHADE } from './palette';
import { clamp, lerp, saturate, smoothstep } from '../core/math';

/**
 * Aren Vale 的头部。
 *
 * 结构：颅骨与脸的参数化曲面 → 耳朵 → 眼球/虹膜/瞳孔/高光 → 上下眼睑壳与睫毛线 →
 * 眉毛 → 嘴 → 头发（发顶、刘海、鬓发、后脑分层发束、短马尾与发圈）。
 *
 * 坐标：模型空间，脚底 y = 0，+y 向上，+z 是人物正面，+x 是人物左侧，单位米。
 * 关键尺寸（别的模块依赖，不要改）：
 *   颅顶 y = 1.762，下巴最低 y = 1.505，最宽半宽 0.072（y ≈ 1.66），
 *   眉弓正面 z ≈ 0.094，后脑 z ≈ −0.088，头心 (0, 1.64, 0.005)，含头发总高 ≈ 1.79。
 *
 * 骨骼：眼球/虹膜/瞳孔/高光绑到 eyeL/eyeR；上眼睑壳与睫毛线绑到 lidL/lidR；
 * 眉毛绑到 browL/browR；鬓发绑到 lockL1/lockL2；马尾绑到 pony1..pony3；
 * 刘海给 fringe 骨骼 20–50% 的权重；其余全部绑到 head。
 */

/* ---------------- 固定尺寸 ---------------- */

/** 头心。 */
const HEAD_C = new THREE.Vector3(0, 1.64, 0.005);
/** 眼球中心（左右对称，x 取 ±）。 */
const EYE_X = 0.032;
const EYE_Y = 1.628;
const EYE_Z = 0.057;
/** 眼球半径。 */
const EYE_R = 0.021;
/** 眼睑壳半径（略大于眼球）。取 0.0228 是算过的：上睑沿眼球转满 1.1 rad 后仍要盖过下睑（asin(HU/R)+asin(HL/R) ≤ 63°）。 */
const LID_R = 0.0228;
/** 虹膜半径（直径 0.0224，顶部约 15% 被上眼睑遮住）。 */
const IRIS_R = 0.0112;
/** 瞳孔半径。 */
const PUPIL_R = 0.0052;

/**
 * 调色：和 body.ts 一样在「sRGB → 线性 → 乘 k → 转回 sRGB」的空间里压暗。
 * 场景主光 3.4 + 半球光 2.5 会把浅色冲得很亮，身体模块已经压过一遍，
 * 头部必须用同一套系数，脸、脖子、手臂才是同一个肤色。
 */
function dim(hex: string, k: number): string {
  // getHexString 不带 '#'，而 THREE.Color 只认带 '#' 的写法
  return `#${new THREE.Color(hex).multiplyScalar(k).getHexString()}`;
}

/** 压暗后的肤色：与身体模块（body.ts）完全一致。 */
const SKIN = dim(PAL.skin, 0.58);
const SKIN_SHADE = dim(PAL.skinShade, 0.58);
const BLUSH = new THREE.Color(dim(PAL.blush, 0.58));
/** 眼睛：眼白别过曝成纯白，虹膜保持青绿但压一档。 */
const EYE_WHITE = dim(PAL.eyeWhite, 0.7);
const IRIS_C = dim(PAL.iris, 0.8);
const IRIS_DARK = dim(PAL.irisDark, 0.8);
const IRIS_LIGHT = dim(PAL.irisLight, 0.8);

/* ---------------- 颅骨剖面 ---------------- */

interface SkullRow {
  y: number;
  /** 侧向半宽。 */
  rx: number;
  /** 前后半厚。 */
  rz: number;
  /** 前后中心偏移。 */
  zc: number;
  /** 超椭圆指数（2 是椭圆）。 */
  n: number;
}

/**
 * 颅骨的横向剖面：y 从颅顶 1.762 到底部 1.505。
 * 正面（+z）是额头与鼻梁，后面是圆滑的后脑；下半段收成下颌与下巴。
 */
const SKULL: SkullRow[] = [
  // 下半段只收 rx（侧向半宽）：正面看下巴收成 V 形、下颌线斜着升到耳朵下面，
  // 侧面看额头—鼻—嘴—下巴的前后轮廓不变。脖子（body.ts 的 torsoBand）比下巴宽，
  // 所以下巴两侧会露出脖子，这是正常的下颌—颈部关系。
  { y: 1.505, rx: 0.019, rz: 0.0578, zc: 0.0014, n: 2.2 },
  { y: 1.51, rx: 0.026, rz: 0.0632, zc: 0.0018, n: 2.2 },
  { y: 1.521, rx: 0.034, rz: 0.0692, zc: 0.0022, n: 2.2 },
  { y: 1.537, rx: 0.043, rz: 0.0756, zc: 0.0028, n: 2.2 },
  { y: 1.555, rx: 0.051, rz: 0.0804, zc: 0.003, n: 2.2 },
  { y: 1.574, rx: 0.059, rz: 0.0846, zc: 0.003, n: 2.2 },
  { y: 1.594, rx: 0.066, rz: 0.0866, zc: 0.0026, n: 2.2 },
  { y: 1.614, rx: 0.0705, rz: 0.0872, zc: 0.0016, n: 2.2 },
  { y: 1.634, rx: 0.0725, rz: 0.0866, zc: 0.0006, n: 2.2 },
  { y: 1.654, rx: 0.0722, rz: 0.0856, zc: 0.0, n: 2.2 },
  { y: 1.674, rx: 0.071, rz: 0.0838, zc: 0.0, n: 2.2 },
  { y: 1.694, rx: 0.068, rz: 0.08, zc: 0.0008, n: 2.16 },
  { y: 1.713, rx: 0.0618, rz: 0.0725, zc: 0.0018, n: 2.12 },
  { y: 1.73, rx: 0.0512, rz: 0.0605, zc: 0.003, n: 2.08 },
  { y: 1.743, rx: 0.038, rz: 0.0445, zc: 0.0042, n: 2.05 },
  { y: 1.752, rx: 0.025, rz: 0.0285, zc: 0.0048, n: 2.02 },
  { y: 1.758, rx: 0.013, rz: 0.0145, zc: 0.005, n: 2.0 },
  { y: 1.762, rx: 0.0, rz: 0.0, zc: 0.005, n: 2.0 },
];

const KEYS = ['rx', 'rz', 'zc', 'n'] as const;

/** 各列的 PCHIP 斜率，保证剖面平滑且不过冲。 */
const SKULL_SLOPES: number[][] = (() => {
  const n = SKULL.length;
  const out: number[][] = [];
  for (let k = 0; k < 4; k++) {
    const h: number[] = [];
    const d: number[] = [];
    for (let i = 0; i < n - 1; i++) {
      h.push(SKULL[i + 1].y - SKULL[i].y);
      d.push((SKULL[i + 1][KEYS[k]] - SKULL[i][KEYS[k]]) / h[i]);
    }
    const m: number[] = new Array(n);
    m[0] = d[0];
    m[n - 1] = d[n - 2];
    for (let i = 1; i < n - 1; i++) {
      if (d[i - 1] * d[i] <= 0) m[i] = 0;
      else {
        const w1 = 2 * h[i] + h[i - 1];
        const w2 = h[i] + 2 * h[i - 1];
        m[i] = (w1 + w2) / (w1 / d[i - 1] + w2 / d[i]);
      }
    }
    out.push(m);
  }
  return out;
})();

/** 某个高度上的颅骨剖面。 */
function skullAt(y: number): SkullRow {
  const n = SKULL.length;
  if (y <= SKULL[0].y) return SKULL[0];
  if (y >= SKULL[n - 1].y) return SKULL[n - 1];
  let i = 0;
  while (i < n - 2 && y > SKULL[i + 1].y) i++;
  const h = SKULL[i + 1].y - SKULL[i].y;
  const t = (y - SKULL[i].y) / h;
  const t2 = t * t;
  const t3 = t2 * t;
  const row: SkullRow = { y, rx: 0, rz: 0, zc: 0, n: 2 };
  for (let k = 0; k < 4; k++) {
    const key = KEYS[k];
    const h00 = 2 * t3 - 3 * t2 + 1;
    const h10 = t3 - 2 * t2 + t;
    const h01 = -2 * t3 + 3 * t2;
    const h11 = t3 - t2;
    row[key] = h00 * SKULL[i][key] + h10 * h * SKULL_SLOPES[k][i] + h01 * SKULL[i + 1][key] + h11 * h * SKULL_SLOPES[k][i + 1];
  }
  return row;
}

/**
 * 剖面上的一点。角度 a：0 是人物左侧（+x），π/2 是正面（+z），π 是右侧，−π/2 是后脑。
 */
function skullPoint(y: number, a: number, out = new THREE.Vector3()): THREE.Vector3 {
  const s = skullAt(y);
  const c = Math.cos(a);
  const sn = Math.sin(a);
  const e = 2 / s.n;
  const x = s.rx * Math.sign(c) * Math.pow(Math.abs(c), e);
  const z = s.zc + s.rz * Math.sign(sn) * Math.pow(Math.abs(sn), e);
  return out.set(x, y, z);
}

/* ---------------- 面部特征 ---------------- */

/** 椭圆高斯凸起（面部特征用，dx/dy 是与中心的距离）。 */
function bump(dx: number, dy: number, rx: number, ry: number): number {
  const a = dx / rx;
  const b = dy / ry;
  return Math.exp(-(a * a + b * b));
}

/** 线段状的凸起（鼻梁用）：点到线段的距离。 */
function segBump(px: number, py: number, ax: number, ay: number, bx: number, by: number, r: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const l2 = dx * dx + dy * dy;
  const t = l2 > 1e-9 ? clamp(((px - ax) * dx + (py - ay) * dy) / l2, 0, 1) : 0;
  const d = Math.hypot(px - (ax + dx * t), py - (ay + dy * t));
  return Math.exp(-((d / r) * (d / r)));
}

/** 闭嘴时的唇缝，中央有轻微起伏，两端渐收。 */
const MOUTH_HW = 0.0156;
function mouthSeam(x: number): number {
  const t = Math.min(1, Math.abs(x) / MOUTH_HW);
  return 1.5672 + 0.0040 * t ** 1.8 + 0.0006 * Math.exp(-((t / 0.2) ** 2));
}

/**
 * 五官造成的正面起伏（沿 +z 方向，单位米）。
 * 眉弓、鼻梁、鼻尖、鼻翼、颧骨、嘴唇、下巴都在这里长出来。
 */
function faceOffset(x: number, y: number): number {
  const ax = Math.abs(x);
  let d = 0;
  // 眉弓（正面看是一道横向的隆起）
  d += 0.0148 * bump(ax - 0.0295, y - 1.6735, 0.032, 0.0125);
  // 鼻梁：从眉间到鼻尖上方的一道窄脊
  d += 0.0064 * segBump(x, y, 0, 1.6545, 0, 1.6065, 0.0092);
  // 鼻梁两侧的凹，把鼻子从脸上分出来
  d -= 0.0032 * bump(ax - 0.0175, y - 1.6255, 0.0085, 0.021);
  // 鼻尖
  d += 0.0142 * bump(x, y - 1.5985, 0.0084, 0.0084);
  // 鼻尖下面收一点，鼻尖看起来是翘的
  d -= 0.0026 * bump(x, y - 1.5875, 0.0088, 0.0055);
  // 鼻翼
  d += 0.0042 * bump(ax - 0.0112, y - 1.5925, 0.0068, 0.0062);
  // 鼻孔缩入鼻翼下方，外侧沟槽把鼻翼从面颊中分开。
  d -= 0.0025 * bump(ax - 0.0075, y - 1.5906, 0.0035, 0.0027);
  d -= 0.0017 * bump(ax - 0.015, y - 1.5935, 0.0032, 0.0055);
  // 颧骨
  d += 0.0048 * bump(ax - 0.047, y - 1.6175, 0.021, 0.0145);
  // 嘴部的平面（人中到下巴之间比鼻子凹）
  d -= 0.0046 * bump(x, y - 1.5685, 0.0238, 0.0142);
  // 上唇两处唇峰、下唇中央的凸面与二者间的唇缝。
  const lipY = y - mouthSeam(x);
  d += 0.0035 * bump(ax - 0.0055, lipY - 0.0032, 0.0074, 0.0034);
  d += 0.0048 * bump(x, lipY + 0.0038, 0.012, 0.0042);
  d -= 0.0012 * bump(x, lipY, 0.0135, 0.0016);
  // 下巴：宽一点的圆润隆起，不要一个尖下巴
  d += 0.0034 * bump(x, y - 1.5235, 0.0172, 0.0118);
  // 人中两侧的浅棱向上接到鼻底。
  d += 0.0012 * bump(ax - 0.004, y - 1.5808, 0.0028, 0.0062);
  d -= 0.0015 * bump(x, y - 1.5835, 0.005, 0.0055);
  return d;
}

/**
 * 杏形眼眶：整体略微倾斜（外眼角高、内眼角低），上下两条弧之间露出的就是眼白。
 * 用一个倾斜的坐标系描述：ξ 沿眼角连线，η 垂直于它。
 */
const ALMOND_HW = 0.0188;
/** 眼角连线的倾角（弧度）。 */
const ALMOND_TILT = 0.1868;
/** 上弧最高点相对轴线的高度。 */
const ALMOND_HU = 0.0076;
/** 下弧最低点相对轴线的深度。 */
const ALMOND_HL = 0.015;

/** 杏形边界上的一点（ξ 沿轴线，upper 取上弧还是下弧）。 */
function almondEdge(xi: number, upper: boolean): { u: number; v: number } {
  const a = Math.max(0, 1 - (xi / ALMOND_HW) * (xi / ALMOND_HW));
  const eta = upper ? ALMOND_HU * Math.pow(a, 0.62) : -ALMOND_HL * Math.sqrt(a);
  const c = Math.cos(ALMOND_TILT);
  const s = Math.sin(ALMOND_TILT);
  return { u: xi * c - eta * s, v: xi * s + eta * c };
}

// 用眼睑的两条弧测量到眼角的最短距离。弧端的斜率很大，只比较竖直距离会在这里形成台阶。
const RIM_SEGMENTS = [true, false].flatMap(upper => {
  const edge = Array.from({ length: 33 }, (_, i) => almondEdge(-ALMOND_HW * Math.cos(Math.PI * i / 32), upper));
  return edge.slice(1).map((p, i) => {
    const { u, v } = edge[i];
    const du = p.u - u, dv = p.v - v;
    return { u, v, du, dv, len2: du * du + dv * dv };
  });
});

/** 杏形眼裂外的最短距离，内部为零。 */
function rimDistance(u: number, v: number): number {
  const c = Math.cos(ALMOND_TILT);
  const s = Math.sin(ALMOND_TILT);
  const xi = u * c + v * s;
  const eta = -u * s + v * c;
  const a = 1 - (xi / ALMOND_HW) * (xi / ALMOND_HW);
  if (a >= 0 && eta <= ALMOND_HU * Math.pow(a, 0.62) && eta >= -ALMOND_HL * Math.sqrt(a)) return 0;
  let nearest = Infinity;
  for (const seg of RIM_SEGMENTS) {
    const dx = u - seg.u, dy = v - seg.v;
    const t = saturate((dx * seg.du + dy * seg.dv) / seg.len2);
    nearest = Math.min(nearest, (dx - t * seg.du) ** 2 + (dy - t * seg.dv) ** 2);
  }
  return Math.sqrt(nearest);
}
/**
 * 眼窝的凹陷：把脸的表面往眼球里压，让眼球从眼眶里露出来。
 * 深度受限，免得把鼻梁挖穿；杏形之外渐渐恢复。
 */
function eyeCarve(x: number, y: number, z: number, ex: number): number {
  // 与眼睑采用同一局部坐标：两只眼都是 u > 0 朝外眼角。
  const u = (x - ex) * Math.sign(ex);
  const v = y - EYE_Y;
  const r2 = u * u + v * v;
  const socketRadius = EYE_R + 0.004;
  if (r2 >= socketRadius * socketRadius) return 0;
  const zg = EYE_Z + Math.sqrt(Math.max(0, EYE_R * EYE_R - r2));
  // 需要挖多深才能让眼球露出来；不能挖到眼球中心以下
  const want = z - (zg - 0.0016);
  if (want <= 0) return 0;
  const depth = Math.min(want, Math.max(0, z - (EYE_Z + 0.0075)));
  if (depth <= 0) return 0;
  const s = rimDistance(u, v);
  // 眼角到鼻梁、太阳穴之间连续收浅，避免眼球投影边缘的一圈陡壁。
  const radialFade = 1 - smoothstep(EYE_R * EYE_R, socketRadius * socketRadius, r2);
  // 在眼睑下面留一点余量，斜看时脸皮也不会穿过下睑内缘。
  return depth * (1 - smoothstep(0.002, 0.007, s)) * radialFade;
}

/** 颅骨表面在 (x, y) 处的高度（不含五官起伏）。 */
function surfaceZ(x: number, y: number): number {
  const s = skullAt(y);
  const xc = clamp(x, -s.rx * 0.985, s.rx * 0.985);
  const t = Math.pow(Math.abs(xc) / s.rx, s.n / 2);
  const a = Math.acos(Math.sign(xc || 1) * t);
  return s.zc + s.rz * Math.pow(Math.sin(a), 2 / s.n);
}

/** 脸正面（x, y）处的高度（模型空间 z）。只对前脸有效。 */
function faceZ(x: number, y: number): number {
  const s = skullAt(y);
  const t = Math.pow(Math.min(1, Math.abs(x) / s.rx), s.n / 2);
  const a = Math.acos(Math.sign(x || 1) * t);
  let z = s.zc + s.rz * Math.pow(Math.sin(a), 2 / s.n);
  z += faceOffset(x, y) * smoothstep(-0.005, 0.05, z);
  z -= eyeCarve(x, y, z, EYE_X);
  z -= eyeCarve(x, y, z, -EYE_X);
  return z;
}

/** 唇色：比 PAL.lip 稍浅一点的暖粉，深过肤色但不刺眼。 */
const LIP_TINT = new THREE.Color(dim(PAL.lip, 0.58)).lerp(new THREE.Color(SKIN), 0.34);

/* ---------------- 网格工具 ---------------- */

/** 一条曲线上的点，用来画眉毛、睫毛、嘴线。 */
type Curve = Array<[x: number, y: number, z: number]>;

/**
 * 沿曲线扫出一条扁带（截面是扁的超椭圆）：宽的方向沿 +y，厚的方向沿 ±z。
 * 曲线必须按 x 递增排列，放样标架才不会翻转。
 */
function ribbon(pts: Curve, color: string, halfW: (t: number) => number, halfT: (t: number) => number, sides = 8): THREE.BufferGeometry {
  const rings: LoftRing[] = pts.map((p) => ({
    p: new THREE.Vector3(p[0], p[1], p[2]),
    rx: halfW(0),
    rz: halfT(0),
    n: 2.6,
    color,
  }));
  const n = pts.length;
  for (let i = 0; i < n; i++) {
    const t = i / (n - 1);
    rings[i].rx = halfW(t);
    rings[i].rz = halfT(t);
  }
  return loft(rings, { sides, side: new THREE.Vector3(0, 1, 0), color });
}

/** 以中心点为球心、以 dir 为轴的一个球冠（虹膜、瞳孔、高光用）。 */
function sphericalDisc(center: THREE.Vector3, radius: number, dir: THREE.Vector3, angRadius: number, rings: number, segs: number): THREE.BufferGeometry {
  const d = dir.clone().normalize();
  const up = Math.abs(d.y) > 0.9 ? new THREE.Vector3(1, 0, 0) : new THREE.Vector3(0, 1, 0);
  const e1 = new THREE.Vector3().crossVectors(up, d).normalize();
  const e2 = new THREE.Vector3().crossVectors(d, e1);
  const pos = [center.x + radius * d.x, center.y + radius * d.y, center.z + radius * d.z];
  const normals = [d.x, d.y, d.z];
  const idx: number[] = [];
  for (let r = 1; r <= rings; r++) {
    const th = (r / rings) * angRadius;
    const st = Math.sin(th);
    const ct = Math.cos(th);
    for (let s = 0; s < segs; s++) {
      const a = (s / segs) * Math.PI * 2;
      const x = st * Math.cos(a);
      const y = st * Math.sin(a);
      const nx = ct * d.x + x * e1.x + y * e2.x;
      const ny = ct * d.y + x * e1.y + y * e2.y;
      const nz = ct * d.z + x * e1.z + y * e2.z;
      pos.push(center.x + radius * nx, center.y + radius * ny, center.z + radius * nz);
      normals.push(nx, ny, nz);
    }
  }
  for (let s = 0; s < segs; s++) idx.push(0, 1 + s, 1 + (s + 1) % segs);
  for (let r = 0; r < rings - 1; r++) {
    for (let s = 0; s < segs; s++) {
      const a = 1 + r * segs + s;
      const b = 1 + r * segs + ((s + 1) % segs);
      idx.push(a, a + segs, b, b, a + segs, b + segs);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  g.setIndex(idx);
  return g;
}

/* ---------------- 权重 ---------------- */

/** 按高度在一串骨骼之间混合（马尾用）。ys 从大到小。 */
function chainByY(bones: string[], ys: number[], soft: number): (p: THREE.Vector3) => Array<[string, number]> {
  const mid: number[] = [];
  for (let i = 0; i < ys.length - 1; i++) mid.push((ys[i] + ys[i + 1]) / 2);
  return (p) => {
    const out: Array<[string, number]> = [];
    for (let i = 0; i < bones.length; i++) {
      let w: number;
      if (i === 0) w = smoothstep(mid[0] - soft, mid[0] + soft, p.y);
      else if (i === bones.length - 1) w = 1 - smoothstep(mid[mid.length - 1] - soft, mid[mid.length - 1] + soft, p.y);
      else w = smoothstep(mid[i] - soft, mid[i] + soft, p.y) * (1 - smoothstep(mid[i - 1] - soft, mid[i - 1] + soft, p.y));
      if (w > 0.002) out.push([bones[i], w]);
    }
    if (!out.length) out.push([bones[bones.length - 1], 1]);
    return out;
  };
}

/* ---------------- 颅骨与脸 ---------------- */

/** 网格的行（高度）：嘴部与眼睛一带加密。 */
function headRows(): number[] {
  const rows: number[] = [];
  const bands: Array<[number, number, number]> = [
    [1.505, 1.522, 0.0043],
    [1.522, 1.556, 0.0042],
    [1.556, 1.579, 0.0019],
    [1.579, 1.592, 0.0024],
    [1.592, 1.605, 0.0032],
    [1.605, 1.65, 0.0016],
    [1.65, 1.663, 0.0032],
    [1.663, 1.7, 0.0062],
    [1.7, 1.7605, 0.0105],
  ];
  for (const [y0, y1, step] of bands) {
    const n = Math.max(1, Math.round((y1 - y0) / step));
    for (let i = 0; i < n; i++) rows.push(y0 + ((y1 - y0) * i) / n);
  }
  rows.push(1.7605);
  return rows;
}

/** 从后脑中线绕过正面再回到后脑。左右采样对称，眼角之间约每 2 mm 一列。 */
function headCols(): number[] {
  const half: number[] = [];
  for (let i = 0; i < 30; i++) half.push(i * 1.8);
  for (let d = 54; d < 90; d += 6) half.push(d);
  for (let d = 90; d < 180; d += 9) half.push(d);
  const offsets = [-180, ...half.slice(1).reverse().map(d => -d), ...half];
  return offsets.map(d => ((90 + d) * Math.PI) / 180);
}

function buildSkull(b: MeshBuilder): void {
  const rows = headRows();
  const cols = headCols();
  const nR = rows.length;
  const nC = cols.length;
  const pos: number[] = [];
  const idx: number[] = [];
  const p = new THREE.Vector3();
  for (let r = 0; r < nR; r++) {
    const y = rows[r];
    for (let c = 0; c < nC; c++) {
      skullPoint(y, cols[c], p);
      const mask = smoothstep(-0.005, 0.05, p.z);
      let z = p.z + faceOffset(p.x, p.y) * mask;
      z -= eyeCarve(p.x, p.y, z, EYE_X);
      z -= eyeCarve(p.x, p.y, z, -EYE_X);
      pos.push(p.x, p.y, z);
    }
  }
  for (let r = 0; r < nR - 1; r++) {
    for (let c = 0; c < nC; c++) {
      const c2 = (c + 1) % nC;
      const a = r * nC + c;
      const d = r * nC + c2;
      // 对侧面片沿镜像对角线切分，两侧眼角插值后的轮廓才能重合。
      if (c < nC / 2) idx.push(a, a + nC, d, d, a + nC, d + nC);
      else idx.push(a, a + nC, d + nC, a, d + nC, d);
    }
  }
  // 颅顶封口
  const apex = pos.length / 3;
  pos.push(HEAD_C.x, 1.762, HEAD_C.z);
  const last = (nR - 1) * nC;
  for (let c = 0; c < nC; c++) {
    const c2 = (c + 1) % nC;
    idx.push(apex, last + c2, last + c);
  }
  // 颅底封口：下巴收窄以后，从下往上看得到下巴底面，不能留一个敞开的口。
  // 中心点比边缘高一点，底面微微内凹；大部分在脖子里，只有下巴底露在外面。
  const nadir = pos.length / 3;
  pos.push(0, 1.5095, SKULL[0].zc);
  for (let c = 0; c < nC; c++) {
    const c2 = (c + 1) % nC;
    idx.push(nadir, c, c2);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  g.computeVertexNormals();
  b.add(g, { color: SKIN, bone: 'head', shading: SHADE.skin, tint: faceTint });
}

/** 顶点色：腮红、唇色、鼻孔、眼窝与鼻侧的柔和暗部。 */
function faceTint(p: THREE.Vector3, c: THREE.Color): void {
  const ax = Math.abs(p.x);
  // 腮红：颧骨偏下、鼻翼两侧
  const blush = bump(ax - 0.04, p.y - 1.6015, 0.0245, 0.0185) * 0.75;
  if (blush > 0.01) c.lerp(BLUSH, blush * 0.38);
  // 唇色
  const lipY = p.y - mouthSeam(p.x);
  const upperLip = bump(ax - 0.0048, lipY - 0.0024, 0.0074, 0.0033);
  const lowerLip = bump(p.x, lipY + 0.0027, 0.0123, 0.0042);
  c.lerp(LIP_TINT, Math.max(upperLip * 0.78, lowerLip * 0.62));
  // 鼻孔
  const nostril = bump(ax - 0.0075, p.y - 1.5906, 0.0034, 0.0022);
  if (nostril > 0.05) c.multiplyScalar(1 - nostril * 0.55);
  // 眼窝与鼻侧的暗部
  const socket = bump(ax - EYE_X, p.y - EYE_Y, 0.026, 0.02);
  const noseSide = bump(ax - 0.0155, p.y - 1.617, 0.011, 0.019);
  const shade = saturate(socket * 0.55 + noseSide * 0.45);
  if (shade > 0.01) c.multiplyScalar(1 - shade * 0.13);
  // 刘海在额头上的投影
  const fore = smoothstep(1.7, 1.735, p.y) * smoothstep(-0.02, 0.05, p.z);
  if (fore > 0.01) c.multiplyScalar(1 - fore * 0.12);
}

/* ---------------- 耳朵 ---------------- */

function buildEar(b: MeshBuilder): void {
  const rings: LoftRing[] = [];
  const n = 7;
  for (let i = 0; i < n; i++) {
    const t = i / (n - 1);
    const y = lerp(1.6595, 1.6015, t);
    // 耳朵的上端略向后倾，中段最宽
    const w = 0.0155 * Math.sin(Math.PI * Math.pow(t, 0.82)) + 0.004;
    const th = 0.0072 * Math.sin(Math.PI * Math.pow(t, 0.7)) + 0.0016;
    const x = 0.0692 - 0.0035 * Math.sin(Math.PI * t) + 0.0022 * t;
    const z = -0.0105 + 0.005 * t;
    rings.push({ p: new THREE.Vector3(x, y, z), rx: th, rz: w, n: 2.3 });
  }
  b.addSym(loft(rings, { sides: 12, side: new THREE.Vector3(1, 0, 0), color: SKIN }), {
    color: SKIN,
    bone: 'head',
    shading: SHADE.skin,
    tint: (p, c) => {
      // 耳廓内侧偏暗
      const inner = bump(Math.abs(p.x) - 0.0705, p.y - 1.63, 0.005, 0.018);
      c.multiplyScalar(1 - inner * 0.3);
    },
  });
}

/* ---------------- 眼睛 ---------------- */

/** 一只眼睛：眼球、虹膜、瞳孔、两颗高光。全部绑到 eyeL/eyeR。 */
function buildEye(b: MeshBuilder, side: 1 | -1): void {
  const bone = side > 0 ? 'eyeL' : 'eyeR';
  const ex = side * EYE_X;
  const center = new THREE.Vector3(ex, EYE_Y, EYE_Z);

  // 巩膜
  b.add(new THREE.SphereGeometry(EYE_R, 28, 18).translate(ex, EYE_Y, EYE_Z), {
    color: EYE_WHITE,
    bone,
    shading: SHADE.detail,
    tint: (p, c) => {
      // 上眼睑在眼球上的投影
      const sh = smoothstep(EYE_Y + 0.002, EYE_Y + 0.014, p.y);
      c.multiplyScalar(1 - sh * 0.22);
    },
  });

  // 虹膜：球冠，颜色由外圈的深色圈与下缘的浅色渐变组成
  const irisAng = Math.asin(IRIS_R / EYE_R);
  const iris = sphericalDisc(center, EYE_R + 0.00012, new THREE.Vector3(0, 0, 1), irisAng, 6, 36);
  {
    const p = iris.getAttribute('position') as THREE.BufferAttribute;
    const col = new Float32Array(p.count * 3);
    const cIris = new THREE.Color(IRIS_C);
    const cDark = new THREE.Color(IRIS_DARK);
    const cLight = new THREE.Color(IRIS_LIGHT);
    const tmp = new THREE.Color();
    for (let i = 0; i < p.count; i++) {
      const dx = p.getX(i) - ex;
      const dy = p.getY(i) - EYE_Y;
      const r = Math.hypot(dx, dy) / IRIS_R;
      tmp.copy(cIris).lerp(cDark, smoothstep(0.52, 1.0, r));
      tmp.lerp(cLight, saturate(-dy / IRIS_R) * 0.45);
      // 色束沿虹膜半径延伸，在瞳孔和外缘渐隐；沿用球冠顶点，无需贴图。
      const angle = Math.atan2(dy, dx);
      const fibers = 0.085 * Math.cos(11 * angle + r) + 0.045 * Math.cos(5 * angle - 2 * r);
      tmp.multiplyScalar(1 + fibers * smoothstep(0.4, 0.57, r) * (1 - smoothstep(0.86, 1, r)));
      col[i * 3] = tmp.r;
      col[i * 3 + 1] = tmp.g;
      col[i * 3 + 2] = tmp.b;
    }
    iris.setAttribute('color', new THREE.BufferAttribute(col, 3));
  }
  b.add(iris, { bone, shading: SHADE.detail });

  // 瞳孔
  const pupilAng = Math.asin(PUPIL_R / EYE_R);
  b.add(sphericalDisc(center, EYE_R + 0.00024, new THREE.Vector3(0, 0, 1), pupilAng, 3, 28), {
    color: PAL.pupil,
    bone,
    shading: SHADE.detail,
  });

  // 高光：观众视角的左上大点、右下小点
  const glintDirs = [new THREE.Vector3(-0.42, 0.46, 0.78), new THREE.Vector3(0.36, -0.3, 0.88)];
  const glintSizes = [0.0019, 0.0011];
  for (let i = 0; i < 2; i++) {
    const ang = Math.asin(glintSizes[i] / EYE_R);
    b.add(sphericalDisc(center, EYE_R + 0.00036, glintDirs[i], ang, 2, 14), {
      color: '#ffffff',
      bone,
      shading: SHADE.glint,
    });
  }
}

/** 眼睑壳：半径略大于眼球的一层球壳，遮住眼球边缘；上睑随 lid 骨骼旋转。 */
function buildLid(b: MeshBuilder, side: 1 | -1, upper: boolean): void {
  const bone = upper ? (side > 0 ? 'lidL' : 'lidR') : 'head';
  const rings = upper ? 16 : 5;
  const pos: number[] = [];
  const idx: number[] = [];
  // 每一列是球面上的一段圆弧：从眼裂边缘（phi0）沿 y-z 平面转到 phiTop。
  // 上睑要转满 1.1 rad（63°）才闭合，所以壳必须越过球顶一直包到后上方，
  // 否则转下来以后壳的上缘会落在眼眶上沿下面，露出一条白眼球。
  const phiTop = upper ? (135 * Math.PI) / 180 : (-80 * Math.PI) / 180;
  // 杏形边缘上的一点。上下睑的错开量在眼角处收零，两片壳在眼角以外才能合拢。
  const edgeAt = (xi: number): { u: number; v: number } => {
    const e = almondEdge(xi, upper);
    const k = Math.sqrt(Math.max(0, 1 - (xi / ALMOND_HW) * (xi / ALMOND_HW)));
    return { u: e.u, v: e.v + (upper ? 0.0002 : -0.0002) * k };
  };
  const cols: Array<{ u: number; phi0: number }> = [];
  const pushCol = (u: number, v: number): void => {
    const rho = Math.sqrt(Math.max(0, LID_R * LID_R - u * u));
    cols.push({ u, phi0: Math.atan2(v, Math.sqrt(Math.max(0, rho * rho - v * v))) });
  };
  // 眼角以外：上下睑沿眼角连线合拢，一直包到眼球的左右两极。
  // 两极在脸皮里面，所以壳的侧边看不到（否则闭眼时内眼角会露出一级台阶）。
  const uMax = LID_R * 0.985;
  const inner = edgeAt(-ALMOND_HW);
  const outer = edgeAt(ALMOND_HW);
  const extra = 3;
  for (let i = 0; i < extra; i++) pushCol(lerp(-uMax, inner.u, i / extra), inner.v);
  const almond = 29;
  for (let c = 0; c < almond; c++) {
    const e = edgeAt(-ALMOND_HW * Math.cos(Math.PI * c / (almond - 1)));
    pushCol(e.u, e.v);
  }
  for (let i = 1; i <= extra; i++) pushCol(lerp(outer.u, uMax, i / extra), outer.v);
  for (let c = 0; c < cols.length; c++) {
    const { u, phi0 } = cols[c];
    // 这一列所在圆弧的半径（x 方向偏移 u 之后）
    const rho = Math.sqrt(Math.max(0, LID_R * LID_R - u * u));
    for (let r = 0; r < rings; r++) {
      const s = r / (rings - 1);
      const phi = lerp(phi0, phiTop, s);
      // 顶点直接落在半径 LID_R 的球面上：始终在眼球（EYE_R）前面，眼球不会从壳边上漏出来
      pos.push(side * (EYE_X + u), EYE_Y + rho * Math.sin(phi), EYE_Z + rho * Math.cos(phi));
    }
  }
  for (let c = 0; c < cols.length - 1; c++) {
    for (let r = 0; r < rings - 1; r++) {
      const a = c * rings + r;
      const d = (c + 1) * rings + r;
      // 绕序要跟着左右镜像翻，否则眼睑壳会被背面剔除掉。
      // 下睑的 r 是往下走的（phiTop 在 phi0 之下），绕序还要再翻一次：
      // 否则主通道把它当背面剔除，只剩描边通道在画，下眼睑线下面会多出一条暗带。
      if ((side > 0) === upper) idx.push(a, d, a + 1, d, d + 1, a + 1);
      else idx.push(a, a + 1, d, d, a + 1, d + 1);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  g.computeVertexNormals();
  // 用和脸皮同一套顶点色（眼窝暗部、腮红），闭眼时眼睑才不会比周围的脸浅一档
  b.add(g, { color: SKIN, bone, shading: SHADE.skin, tint: faceTint });
}

/** 上睫毛线：沿上眼睑下缘的一条深色粗线，绑到 lid 骨骼。 */
function buildLash(b: MeshBuilder, side: 1 | -1): void {
  const bone = side > 0 ? 'lidL' : 'lidR';
  const n = 16;
  const pts: Curve = [];
  // 曲线按 x 递增排列：左眼从内眼角到外眼角，右眼反过来
  for (let i = 0; i < n; i++) {
    const t = i / (n - 1);
    const xi = (t * 2 - 1) * ALMOND_HW * (side > 0 ? 1 : -1);
    const e = almondEdge(xi, true);
    const v = e.v + 0.0011;
    const w = Math.sqrt(Math.max(0, LID_R * LID_R - e.u * e.u - v * v));
    pts.push([side * (EYE_X + e.u), EYE_Y + v, EYE_Z + w + 0.0004]);
  }
  // 外眼角那端更粗
  const outer = side > 0 ? 1 : 0;
  const g = ribbon(
    pts,
    PAL.lash,
    (t) => 0.0018 * (0.45 + 0.55 * Math.sin(Math.PI * Math.pow(lerp(outer, 1 - outer, t), 0.7))),
    (t) => 0.0011 * (0.45 + 0.55 * Math.sin(Math.PI * Math.pow(lerp(outer, 1 - outer, t), 0.75))),
    6,
  );
  b.add(g, { color: PAL.lash, bone, shading: SHADE.detail });
}

/** 下眼睑线：贴着下眼睑上缘的一条细暗线。 */
function buildLowerLidLine(b: MeshBuilder, side: 1 | -1): void {
  const n = 14;
  const pts: Curve = [];
  for (let i = 0; i < n; i++) {
    const t = i / (n - 1);
    const xi = (t * 2 - 1) * ALMOND_HW * 0.94 * (side > 0 ? 1 : -1);
    const e = almondEdge(xi, false);
    const v = e.v - 0.0006;
    const w = Math.sqrt(Math.max(0, LID_R * LID_R - e.u * e.u - v * v));
    pts.push([side * (EYE_X + e.u), EYE_Y + v, EYE_Z + w + 0.0002]);
  }
  const g = ribbon(pts, SKIN_SHADE, () => 0.00045, () => 0.0004, 5);
  b.add(g, { color: SKIN_SHADE, bone: 'head', shading: SHADE.detail });
}

/* ---------------- 眉毛与嘴 ---------------- */

function buildBrow(b: MeshBuilder, side: 1 | -1): void {
  const bone = side > 0 ? 'browL' : 'browR';
  const n = 10;
  const pts: Curve = [];
  // 按 x 递增排列
  const x0 = side > 0 ? 0.0125 : -0.0555;
  const x1 = side > 0 ? 0.0555 : -0.0125;
  for (let i = 0; i < n; i++) {
    const t = i / (n - 1);
    const x = lerp(x0, x1, t);
    const inner = side > 0 ? 1 - t : t;
    // 内端略低、中间微拱、外端收尖
    const y = 1.6655 + 0.0072 * Math.sin(Math.PI * Math.pow(inner, 0.85)) - 0.0032 * inner;
    pts.push([x, y, faceZ(x, y) + 0.0007]);
  }
  const g = ribbon(
    pts,
    PAL.brow,
    (t) => {
      const inner = side > 0 ? 1 - t : t;
      return 0.0044 * (1 - inner * 0.72) * (0.5 + 0.5 * Math.sin(Math.PI * Math.pow(inner, 0.35))) + 0.0006;
    },
    () => 0.0009,
    8,
  );
  b.add(g, { color: PAL.brow, bone, shading: SHADE.detail });
}

function buildMouth(b: MeshBuilder): void {
  const n = 21;
  const pts: Curve = [];
  for (let i = 0; i < n; i++) {
    const t = i / (n - 1);
    const x = lerp(-MOUTH_HW, MOUTH_HW, t);
    const y = mouthSeam(x);
    pts.push([x, y, faceZ(x, y) + 0.00045]);
  }
  const color = dim(PAL.lipLine, 0.62);
  const taper = (t: number) => 0.16 + 0.84 * Math.sin(Math.PI * t);
  const g = ribbon(pts, color, t => 0.00085 * taper(t), t => 0.00065 * taper(t), 6);
  b.add(g, { color, bone: 'head', shading: SHADE.detail });
}

/* ---------------- 头发 ---------------- */

/**
 * 发色：设定图是深红棕。场景主光 3.4 + 半球光 2.5 会把浅色冲得很亮，
 * 这里和身体模块一样在 sRGB→线性→乘 k→转回 sRGB 的空间里压暗一档。
 */
const HAIR_BASE = dim(PAL.hair, 0.56);
const HAIR_DARK = dim(PAL.hairDark, 0.62);
const HAIR_TIP = dim(PAL.hairLight, 0.54);
const HAIR_HI = dim(PAL.hairShine, 0.4);

/** 两个颜色按比例混合（线性空间）。 */
function mixHex(a: string, b: string, t: number): string {
  return `#${new THREE.Color(a).lerp(new THREE.Color(b), t).getHexString()}`;
}

/** 发根：比发梢暗一档，但不像纯暗色那样在发束之间切出黑缝——发束之间要靠形状而不是黑缝来分。 */
const HAIR_ROOT = mixHex(HAIR_DARK, HAIR_BASE, 0.62);

/**
 * 高光收窄一点，免得大块高光把发色冲成一片亮橙；描边减半，发束之间靠形状而不是粗线来分。
 * emissive 取负值是「按顶点色自发光」：发束一层层翘起来，上层会在下层上投下一大片影子，
 * 暗部按顶点色补一点环境光，头发才不会在侧面看是一整块黑。
 */
const HAIR_SHADING = { ...SHADE.hair, spec: 0.1, gloss: 0.78, outline: 0.5, emissive: -0.16 };

/** 一圈头发截面。 */
interface HairRing {
  /** 截面中心。 */
  p: THREE.Vector3;
  /** 半宽。 */
  hw: number;
  /** 半厚。 */
  ht: number;
  /** 宽面的参考方向（默认沿 X）：宽面朝它展开，正面才看得到「宽」而不是「细肋」。 */
  sideRef?: THREE.Vector3;
  /** 扭转（弧度）。 */
  twist?: number;
  /** 这一圈的颜色。 */
  color?: string;
}

/**
 * 沿一串截面放样出一束头发。
 * 截面是带中脊的透镜形：中间厚、两边薄，顶面有一道脊——受光时是一条柔和高光带，
 * 而不是一条生硬的亮线。发束由宽变窄，最后收成尖角。
 */
function hairLoft(rings: HairRing[], sides = 8): THREE.BufferGeometry {
  const pos: number[] = [];
  const idx: number[] = [];
  const col: number[] = [];
  let anyColor = false;
  for (const r of rings) if (r.color !== undefined) anyColor = true;
  const tmp = new THREE.Color();
  const t = new THREE.Vector3();
  const s = new THREE.Vector3();
  const f = new THREE.Vector3();
  const ref = new THREE.Vector3(1, 0, 0);
  const n = rings.length;
  for (let i = 0; i < n; i++) {
    const r = rings[i];
    t.subVectors(rings[Math.min(n - 1, i + 1)].p, rings[Math.max(0, i - 1)].p);
    if (t.lengthSq() < 1e-12) t.set(0, 1, 0);
    t.normalize();
    ref.set(1, 0, 0);
    if (r.sideRef) ref.copy(r.sideRef);
    s.copy(ref).addScaledVector(t, -ref.dot(t));
    if (s.lengthSq() < 1e-8) {
      s.set(0, 0, 1).addScaledVector(t, -t.z);
      if (s.lengthSq() < 1e-8) s.set(0, 1, 0).addScaledVector(t, -t.y);
    }
    s.normalize();
    f.crossVectors(s, t).normalize();
    if (r.twist) {
      const c = Math.cos(r.twist);
      const sn = Math.sin(r.twist);
      const sx = s.x * c + f.x * sn;
      const sy = s.y * c + f.y * sn;
      const sz = s.z * c + f.z * sn;
      f.set(-s.x * sn + f.x * c, -s.y * sn + f.y * c, -s.z * sn + f.z * c);
      s.set(sx, sy, sz);
    }
    tmp.set(r.color ?? HAIR_BASE);
    for (let j = 0; j < sides; j++) {
      const q = (j / sides) * 2;
      const top = q <= 1;
      const u = top ? 2 * q - 1 : 3 - 2 * q;
      // 透镜形的厚度分布：中间厚、两侧薄
      const lens = Math.pow(Math.max(0, 1 - Math.pow(Math.abs(u), 1.6)), 0.5);
      // 发束的主脊略偏离中线，宽面上的第二条浅脊随长度弯曲。
      const drift = 0.12 * Math.sin(Math.PI * i / (n - 1));
      const mainRidge = Math.exp(-((u + 0.16 - drift) ** 2) / 0.12);
      const sideRidge = Math.exp(-((u - 0.51 - drift) ** 2) / 0.055);
      const ridge = 1 + 0.42 * mainRidge + 0.22 * sideRidge;
      const x = r.hw * u;
      const z = r.ht * lens * (top ? ridge : 0.8) * (top ? 1 : -1);
      pos.push(r.p.x + s.x * x + f.x * z, r.p.y + s.y * x + f.y * z, r.p.z + s.z * x + f.z * z);
      if (anyColor) {
        // 明度沿发束纵向延续，边缘和内层偏暗，转身时仍能分辨相叠的发片。
        const tone = top ? 0.94 - 0.10 * u * u + 0.14 * mainRidge + 0.085 * sideRidge : 0.89;
        col.push(tmp.r * tone, tmp.g * tone, tmp.b * tone);
      }
    }
  }
  for (let i = 0; i < n - 1; i++) {
    for (let j = 0; j < sides; j++) {
      const j2 = (j + 1) % sides;
      const a = i * sides + j;
      const b = i * sides + j2;
      idx.push(a, b, a + sides, b, b + sides, a + sides);
    }
  }
  // 发梢收口
  const capBase = pos.length / 3;
  const last = rings[n - 1];
  tmp.set(last.color ?? HAIR_BASE);
  for (let j = 0; j < sides; j++) {
    const k = ((n - 1) * sides + j) * 3;
    pos.push(pos[k], pos[k + 1], pos[k + 2]);
    if (anyColor) col.push(col[k], col[k + 1], col[k + 2]);
  }
  pos.push(last.p.x, last.p.y, last.p.z);
  if (anyColor) col.push(tmp.r, tmp.g, tmp.b);
  const center = capBase + sides;
  for (let j = 0; j < sides; j++) {
    const a = capBase + j;
    const b = capBase + ((j + 1) % sides);
    idx.push(center, a, b);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  if (anyColor) g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

/** 一束头发的定义。 */
interface HairStrand {
  /** 路径点（模型空间）。 */
  pts: THREE.Vector3[];
  /** 沿路径的半宽。 */
  hw: (t: number) => number;
  /** 沿路径的半厚。 */
  ht: (t: number) => number;
  /** 宽面的参考方向（按路径点给，逐段可换）。 */
  sideRef?: (p: THREE.Vector3, t: number) => THREE.Vector3;
  /** 发梢颜色（根部是暗色）。 */
  tipColor?: string;
  /** 扭转总量（弧度）。 */
  twist?: number;
  /** 权重。 */
  weights?: (p: THREE.Vector3) => Array<[string, number]>;
}

/** 沿折线取 n 个等距点（发束的路径点用来放样）。 */
function resamplePath(pts: THREE.Vector3[], n: number): THREE.Vector3[] {
  const out: THREE.Vector3[] = [];
  const seg = pts.length - 1;
  for (let i = 0; i < n; i++) {
    const t = (i / (n - 1)) * seg;
    const k = Math.min(seg - 1, Math.floor(t));
    const f = t - k;
    out.push(new THREE.Vector3().lerpVectors(pts[k], pts[k + 1], f));
  }
  return out;
}

/** 把一束头发加进几何体。 */
function buildStrand(b: MeshBuilder, s: HairStrand, rings = 7, sides = 8): void {
  const path = resamplePath(s.pts, rings);
  const out: HairRing[] = [];
  const cRoot = new THREE.Color(HAIR_ROOT);
  const cTip = new THREE.Color(s.tipColor ?? HAIR_BASE);
  const c = new THREE.Color();
  for (let i = 0; i < rings; i++) {
    const t = i / (rings - 1);
    c.copy(cRoot).lerp(cTip, Math.pow(t, 0.7));
    out.push({
      p: path[i],
      hw: s.hw(t),
      ht: s.ht(t),
      sideRef: s.sideRef ? s.sideRef(path[i], t).clone() : undefined,
      twist: s.twist ? s.twist * t : 0,
      color: `#${c.getHexString()}`,
    });
  }
  const g = hairLoft(out, sides);
  if (s.weights) b.add(g, { weights: s.weights, shading: HAIR_SHADING });
  else b.add(g, { bone: 'head', shading: HAIR_SHADING });
}

/** 头皮上的一点：沿水平径向外扩 off 米。 */
function scalpPoint(y: number, a: number, off: number, out = new THREE.Vector3()): THREE.Vector3 {
  skullPoint(y, a, out);
  const s = skullAt(y);
  const dx = out.x;
  const dz = out.z - s.zc;
  const r = Math.max(0.014, Math.hypot(dx, dz));
  const k = 1 + off / r;
  out.x = dx * k;
  out.z = s.zc + dz * k;
  return out;
}

/** 发际线：正面（刘海下）最高，后颈最低。 */
function hairLine(a: number): number {
  const front = Math.cos(a - Math.PI / 2); // 1 = 正面，−1 = 后脑
  // 发际线有高低层次，不是整齐的一条弧
  return 1.6905 - (1 - front) * 0.0805 + Math.sin(a * 7.0 + 0.6) * 0.0048;
}

/** 绕头一周的切向：发束的宽面朝它展开。 */
function tangentAt(p: THREE.Vector3, out = new THREE.Vector3()): THREE.Vector3 {
  const s = skullAt(p.y);
  const a = Math.atan2(p.z - s.zc, p.x);
  return out.set(-Math.sin(a), 0, Math.cos(a));
}

/** 发流沟槽：周向 10 道，尖谷平脊，让发帽表面切出一束束的明暗带。 */
function hairGroove(a: number): number {
  const u = (a * 11) / (Math.PI * 2);
  const f = u - Math.floor(u);
  return 1 - 4 * Math.abs(f - 0.5); // 三角波，−1…1
}

/**
 * 发帽：罩住颅顶的一层壳，任何角度都不露头皮。
 * 发际线处贴着头皮，往上鼓出发量（头顶约 1.4 cm），表面带发流沟槽。
 */
function buildHairCap(b: MeshBuilder): void {
  const cols = 64;
  const rings = 9;
  const pos: number[] = [];
  const idx: number[] = [];
  const p = new THREE.Vector3();
  for (let r = 0; r < rings; r++) {
    const t = r / (rings - 1);
    for (let c = 0; c < cols; c++) {
      const a = (c / cols) * Math.PI * 2;
      const g = hairGroove(a);
      const y = lerp(hairLine(a) - 0.004, 1.756, t) + g * 0.0042 * (0.25 + 0.75 * t);
      const off = 0.0022 + 0.0118 * smoothstep(0, 0.42, t) + 0.003 * (0.5 + 0.5 * g) * t;
      scalpPoint(y, a, off, p);
      pos.push(p.x, y, p.z);
    }
  }
  for (let r = 0; r < rings - 1; r++) {
    for (let c = 0; c < cols; c++) {
      const c2 = (c + 1) % cols;
      const a = r * cols + c;
      const d = r * cols + c2;
      idx.push(a, a + cols, d, d, a + cols, d + cols);
    }
  }
  // 颅顶封口
  const apex = pos.length / 3;
  pos.push(HEAD_C.x, 1.7755, HEAD_C.z);
  const last = (rings - 1) * cols;
  for (let c = 0; c < cols; c++) {
    const c2 = (c + 1) % cols;
    idx.push(apex, last + c2, last + c);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  g.computeVertexNormals();
  b.add(g, {
    color: mixHex(HAIR_ROOT, HAIR_BASE, 0.5),
    bone: 'head',
    shading: HAIR_SHADING,
    // 沟槽谷底略微压暗。发束翘起来以后会从发帽上露出底来，压得太暗就成了头发里的黑洞。
    ao: (q) => {
      const sk = skullAt(q.y);
      const a = Math.atan2(q.z - sk.zc, q.x);
      return 0.78 + 0.22 * (0.5 + 0.5 * hairGroove(a));
    },
  });
}

/** 发束的宽度曲线：前段保持宽度，后段收成尖角。p 越大收得越晚。 */
function taper(t: number, p: number): number {
  return Math.max(0.05, 1 - Math.pow(t, p));
}

/**
 * 头皮坐标系里的一点：高度 y、方位角 a（度：90 = 正面，0 = 人物左侧，270 = 后脑）、
 * 离头皮的距离 off。y 超过 1.75 时水平半径按 1.75 那一圈算，所以头顶上方的发梢可以往上、往外走。
 */
function hp(y: number, aDeg: number, off: number): THREE.Vector3 {
  const s = skullAt(Math.min(y, 1.75));
  const a = (aDeg * Math.PI) / 180;
  const c = Math.cos(a);
  const sn = Math.sin(a);
  const e = 2 / s.n;
  const x = s.rx * Math.sign(c) * Math.pow(Math.abs(c), e);
  const z = s.rz * Math.sign(sn) * Math.pow(Math.abs(sn), e);
  const r = Math.max(0.012, Math.hypot(x, z));
  const k = 1 + off / r;
  return new THREE.Vector3(x * k, y, s.zc + z * k);
}

/** 过控制点的平滑曲线（Catmull-Rom），取 n 个点。 */
function curve(ctrl: THREE.Vector3[], n: number): THREE.Vector3[] {
  return new THREE.CatmullRomCurve3(ctrl, false, 'catmullrom', 0.5).getPoints(n - 1);
}

interface LockOpts {
  /** 根部半宽。 */
  hw: number;
  /** 根部半厚。 */
  ht: number;
  /** 发梢颜色。 */
  tip?: string;
  /** 收尖指数：越大收得越晚。 */
  taper?: number;
  /** 扭转总量（弧度）。 */
  twist?: number;
  weights?: (p: THREE.Vector3) => Array<[string, number]>;
  rings?: number;
  sides?: number;
}

/** 一束尖发：过控制点的曲线放样，根部宽、梢头收成尖角。宽面贴着头的切向。 */
function lock(b: MeshBuilder, ctrl: THREE.Vector3[], o: LockOpts): void {
  const rings = o.rings ?? 7;
  const p = o.taper ?? 1.7;
  buildStrand(
    b,
    {
      pts: curve(ctrl, rings),
      hw: (t) => o.hw * taper(t, p),
      ht: (t) => o.ht * taper(t, p * 0.8),
      tipColor: o.tip ?? HAIR_BASE,
      sideRef: (q) => tangentAt(q),
      twist: o.twist,
      weights: o.weights,
    },
    rings,
    o.sides ?? 8,
  );
}

/**
 * 底层：从头顶旋涡流向发际的宽发片。互相重叠、盖住发帽，
 * 发梢收成尖角并略微翘离头皮，后脑那几片再往下垂到颈根。
 */
function buildBaseLocks(b: MeshBuilder): void {
  const count = 18;
  for (let i = 0; i < count; i++) {
    const a0 = (i / count) * 360 + 10;
    const front = Math.cos(((a0 - 90) * Math.PI) / 180);
    const hang = 0.022 * Math.max(0, -front);
    const y0 = 1.758 + 0.003 * Math.sin(i * 1.73);
    const drift = i % 2 === 0 ? 13 : -13;
    const yEnd = hairLine((a0 * Math.PI) / 180) - 0.002 - hang;
    const ctrl: THREE.Vector3[] = [];
    for (let k = 0; k < 4; k++) {
      const t = k / 3;
      ctrl.push(hp(lerp(y0, yEnd, Math.pow(t, 0.92)), a0 + drift * Math.pow(1 - t, 1.5), 0.0138 + 0.004 * Math.sin(Math.PI * t) + 0.009 * t * t));
    }
    lock(b, ctrl, { hw: 0.0215, ht: 0.0056, tip: i % 3 === 0 ? HAIR_TIP : HAIR_BASE, twist: 0.2 * (i % 2 === 0 ? 1 : -1), taper: 2.3 });
  }
}

/**
 * 顶层：从旋涡往外铺的尖发束。发梢离开头皮向上、向外翘，
 * 正面看是头顶两侧的碎尖，背面看是后脑上缘的碎尖。
 */
function buildTopLocks(b: MeshBuilder): void {
  const count = 15;
  for (let i = 0; i < count; i++) {
    const az = (i / count) * 360 + 22;
    const sweep = (i % 2 === 0 ? 1 : -1) * (16 + 6 * Math.sin(i * 1.9));
    // 正前方那几束少翘一点，免得在额头上方支出一片檐子
    const facing = Math.max(0, Math.cos(((az - 90) * Math.PI) / 180));
    const reach = (0.031 + 0.007 * Math.sin(i * 2.3 + 0.7)) * (1 - 0.35 * facing);
    const rise = 0.003 + 0.005 * Math.abs(Math.sin(i * 1.3));
    lock(
      b,
      // 根部从头顶正中起步（off 为负），发束在旋涡处互相叠住，中心不会露出缺口
      [hp(1.7735, az, -0.012), hp(1.764, az + sweep * 0.3, 0.016), hp(1.7485, az + sweep * 0.72, 0.0265), hp(1.741 + rise, az + sweep, reach)],
      { hw: 0.0185, ht: 0.0072, tip: i % 2 === 0 ? HAIR_TIP : HAIR_BASE, twist: 0.22 * (i % 2 === 0 ? 1 : -1), taper: 1.9, rings: 8 },
    );
  }
}

/** 头顶的几根翘发：往上、往外翘，把头顶的轮廓撑出碎尖。 */
function buildCrownSpikes(b: MeshBuilder): void {
  const defs: Array<[number, number, number]> = [
    [40, 1.786, 0.03],
    [105, 1.782, 0.034],
    [160, 1.788, 0.032],
    [215, 1.783, 0.036],
    [270, 1.787, 0.034],
    [325, 1.782, 0.032],
  ];
  defs.forEach(([az, yTip, off], i) => {
    // 根部在旋涡正中，往上、往外的同时绕着头顶转半个圈：是一撮带弯的翘发，不是一根直刺
    lock(b, [hp(1.764, az, -0.006), hp(1.774, az + 14, 0.014), hp(yTip - 0.006, az + 34, off - 0.008), hp(yTip, az + 52, off)], {
      hw: 0.0165,
      ht: 0.0078,
      tip: HAIR_TIP,
      twist: 0.35 * (i % 2 === 0 ? 1 : -1),
      taper: 1.75,
    });
  });
}

/**
 * 中层：两侧与后脑浮在底层之上的一层尖发束，把发量撑起来；
 * 发梢向外翘，侧面和背面看轮廓是一圈碎尖。
 */
function buildMidLocks(b: MeshBuilder): void {
  const count = 12;
  for (let i = 0; i < count; i++) {
    const a0 = 146 + i * (248 / (count - 1));
    const front = Math.cos(((a0 - 90) * Math.PI) / 180);
    const back = Math.max(0, -front);
    const yEnd = 1.672 - 0.05 * back + 0.006 * Math.sin(i * 2.4 + 1.1);
    const drift = (i % 2 === 0 ? -1 : 1) * (10 + 4 * Math.sin(i * 1.1));
    const reach = 0.03 + 0.008 * Math.abs(Math.sin(i * 1.7));
    const ctrl: THREE.Vector3[] = [];
    for (let k = 0; k < 4; k++) {
      const t = k / 3;
      ctrl.push(hp(lerp(1.748, yEnd, Math.pow(t, 0.9)), a0 + drift * Math.pow(t, 1.2), 0.0175 + 0.005 * Math.sin(Math.PI * t) + (reach - 0.0175) * t * t));
    }
    lock(b, ctrl, { hw: 0.0165, ht: 0.0066, tip: i % 3 === 0 ? HAIR_HI : HAIR_TIP, twist: 0.28 * (i % 2 === 0 ? 1 : -1), taper: 1.6 });
  }
}

/** 刘海的权重：下半截交给 fringe 骨骼，起风时轻轻摆动。 */
function fringeWeights(p: THREE.Vector3): Array<[string, number]> {
  const f = 0.45 * saturate((1.735 - p.y) / 0.075);
  return f > 0.01 ? [['head', 1 - f], ['fringe', f]] : [['head', 1]];
}

/**
 * 刘海：从额头上方垂下来的一排尖发束，盖住额头、梢头到眉上。
 * 大部分往人物左侧斜扫，最右边的两束反向；两鬓各有一束长的垂到颧骨。
 */
function buildFringe(b: MeshBuilder): void {
  const count = 9;
  for (let i = 0; i < count; i++) {
    const x0 = -0.054 + i * 0.0135;
    const dx = i < 2 ? -0.004 + 0.006 * i : 0.015 + 0.007 * Math.sin(i * 1.7);
    const y1 = 1.679 + (0.007 * ((i * 3) % 4)) / 3;
    fringeLock(b, x0, 1.744, x0 + dx, y1, 0.0135, 0.0058, i % 2 === 0 ? HAIR_BASE : HAIR_TIP);
  }
  // 两鬓的长束：垂到颧骨，把脸框起来；交给鬓发骨骼摆动
  fringeLock(b, -0.058, 1.738, -0.07, 1.634, 0.0125, 0.0058, HAIR_TIP, 0, sideLockWeights(-1));
  fringeLock(b, 0.058, 1.738, 0.071, 1.638, 0.0125, 0.0058, HAIR_TIP, 0, sideLockWeights(1));
  // 补缝的底发：靠后一点、宽而暗，填住发束之间的缝
  for (let i = 0; i < 6; i++) {
    const x0 = -0.04 + i * 0.016;
    fringeLock(b, x0, 1.74, x0 + 0.008, 1.688, 0.0125, 0.005, HAIR_ROOT, -0.003);
  }
}

/** 一束刘海：贴着额头往下滑，梢头收尖、略微翘离额头。 */
function fringeLock(
  b: MeshBuilder,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  hw: number,
  ht: number,
  tip: string,
  dz = 0,
  weights: (p: THREE.Vector3) => Array<[string, number]> = fringeWeights,
): void {
  const ctrl: THREE.Vector3[] = [];
  for (let k = 0; k < 4; k++) {
    const t = k / 3;
    const x = lerp(x0, x1, Math.pow(t, 1.2));
    const y = lerp(y0, y1, Math.pow(t, 0.82));
    const sz = surfaceZ(x, y);
    const lift = lerp(0.0135, 0.0065, t) + 0.004 * Math.sin(Math.PI * t);
    ctrl.push(new THREE.Vector3(x, y, sz + faceOffset(x, y) * smoothstep(-0.005, 0.05, sz) + lift + dz));
  }
  lock(b, ctrl, { hw, ht, tip, twist: 0.4 * (x0 > 0 ? 1 : -1), taper: 1.75, weights, rings: 9, sides: 12 });
}

/** 鬓发的权重：上半截绑 lockX1，下半截交给 lockX2（弹簧链驱动）。 */
function sideLockWeights(side: 1 | -1): (p: THREE.Vector3) => Array<[string, number]> {
  const upper = side > 0 ? 'lockL1' : 'lockR1';
  const lower = side > 0 ? 'lockL2' : 'lockR2';
  return (p) => {
    const t = smoothstep(1.615, 1.56, p.y);
    return t > 0.002 ? [[upper, 1 - t], [lower, t]] : [[upper, 1]];
  };
}

/**
 * 鬓发：每侧两束，贴在脸颊外侧垂到下颌，梢头收尖。
 * 路径按收窄后的脸型重新贴着颧骨与下颌走（离脸约 7 mm）。
 */
function buildSideLocks(b: MeshBuilder, side: 1 | -1): void {
  const defs: number[][] = [
    [0.066, 1.652, 0.012, 0.077, 1.622, 0.02, 0.0715, 1.592, 0.026, 0.062, 1.568, 0.03, 0.053, 1.548, 0.032],
    [0.07, 1.645, 0.022, 0.0765, 1.612, 0.029, 0.067, 1.583, 0.033, 0.058, 1.56, 0.036, 0.049, 1.54, 0.038],
  ];
  const weights = sideLockWeights(side);
  for (let i = 0; i < defs.length; i++) {
    const d = defs[i];
    const ctrl: THREE.Vector3[] = [];
    for (let k = 0; k < 5; k++) {
      const j = k * 3;
      ctrl.push(new THREE.Vector3(side * d[j], d[j + 1], d[j + 2]));
    }
    lock(b, ctrl, { hw: 0.0112, ht: 0.0072, tip: HAIR_TIP, twist: 0.26 * (i % 2 === 0 ? 1 : -1), taper: 1.6, weights });
  }
}

/** 后颈的碎发：发际线往下垂到颈根，梢头向外翘，让后颈的收边不是一条整齐的线。 */
function buildNapeLocks(b: MeshBuilder): void {
  const defs: Array<[number, number, number]> = [
    [236, 1.585, 0.05],
    [254, 1.572, 0.058],
    [270, 1.566, 0.062],
    [286, 1.572, 0.058],
    [304, 1.585, 0.05],
  ];
  defs.forEach(([az, y0, len], i) => {
    const ctrl: THREE.Vector3[] = [];
    for (let k = 0; k < 4; k++) {
      const t = k / 3;
      ctrl.push(hp(y0 - len * t, az + (i % 2 === 0 ? 6 : -6) * t, 0.013 + 0.004 * Math.sin(Math.PI * t) + 0.012 * t * t));
    }
    lock(b, ctrl, { hw: 0.0145, ht: 0.0058, tip: HAIR_TIP, twist: 0.2 * (i % 2 === 0 ? 1 : -1), taper: 1.6 });
  });
}

/** 马尾链上的位置（t = 0 是根部，1 是链梢）：先略微上翘再下垂。 */
function ponyPath(t: number, out = new THREE.Vector3()): THREE.Vector3 {
  // 根部扎在后脑，尾巴向下垂约 12 cm，整体挂在 pony1–pony3 的链上
  const p0 = new THREE.Vector3(0, 1.655, -0.106);
  const p1 = new THREE.Vector3(0, 1.636, -0.123);
  const p2 = new THREE.Vector3(0, 1.606, -0.13);
  const p3 = new THREE.Vector3(0, 1.575, -0.13);
  const p4 = new THREE.Vector3(0, 1.543, -0.125);
  if (t <= 0.24) return out.lerpVectors(p0, p1, saturate(t / 0.24));
  if (t <= 0.48) return out.lerpVectors(p1, p2, saturate((t - 0.24) / 0.24));
  if (t <= 0.74) return out.lerpVectors(p2, p3, saturate((t - 0.48) / 0.26));
  return out.lerpVectors(p3, p4, saturate((t - 0.74) / 0.26));
}

/**
 * 后脑的短马尾：中间一根实心的辫芯，外面再裹几缕发丝，
 * 根部粗（直径约 4 cm）、末端收细，用小发圈扎住。
 */
function buildPonytail(b: MeshBuilder): void {
  const weights = chainByY(['pony1', 'pony2', 'pony3'], [1.665, 1.615, 1.555], 0.03);
  // 辫芯：沿马尾链的实心锥管
  const core: HairRing[] = [];
  const p = new THREE.Vector3();
  for (let i = 0; i < 8; i++) {
    const t = i / 7;
    ponyPath(t, p);
    const r = 0.0216 * (1 - 0.86 * Math.pow(t, 0.72));
    core.push({ p: p.clone(), hw: r, ht: r, color: HAIR_BASE });
  }
  b.add(hairLoft(core, 8), { weights, shading: HAIR_SHADING });

  // 外层：几缕发丝裹在辫芯外面，做出层次和尖梢
  const bundle = 5;
  for (let s = 0; s < bundle; s++) {
    const a = (s / bundle) * Math.PI * 2 + 0.4;
    const pts: THREE.Vector3[] = [];
    for (let k = 0; k < 7; k++) {
      const t = k / 6;
      ponyPath(t, p);
      const twist = a + t * 0.12;
      const rad = 0.0186 * (1 - 0.7 * t) + 0.006 * t * t;
      pts.push(new THREE.Vector3(p.x + Math.cos(twist) * rad, p.y + Math.sin(twist) * rad * 0.78, p.z + Math.sin(twist) * rad * 0.55));
    }
    buildStrand(b, {
      pts,
      hw: (t) => 0.0205 * (1 - 0.92 * Math.pow(t, 1.35)),
      ht: (t) => 0.0066 * (1 - 0.86 * Math.pow(t, 1.25)),
      tipColor: s % 2 === 0 ? HAIR_BASE : HAIR_TIP,
      twist: 0.16 * (s % 2 === 0 ? 1 : -1),
      weights,
    });
  }
  // 发圈：扎在马尾根部的小环
  const tie = new THREE.TorusGeometry(0.0212, 0.0052, 7, 14);
  const dir = new THREE.Vector3(0, -0.97, -0.24).normalize();
  tie.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 0, 1), dir));
  tie.translate(0, 1.6515, -0.1105);
  b.add(tie, { color: PAL.leatherDark, bone: 'pony1', shading: SHADE.leather });
}

/* ---------------- 入口 ---------------- */

/**
 * 把 Aren Vale 的整个头部加进几何体。
 */
export function buildHead(b: MeshBuilder): void {
  buildSkull(b);
  buildEar(b);
  for (const side of [1, -1] as const) {
    buildEye(b, side);
    buildLid(b, side, true);
    buildLid(b, side, false);
    buildLash(b, side);
    buildLowerLidLine(b, side);
    buildBrow(b, side);
    buildSideLocks(b, side);
  }
  buildMouth(b);
  buildHairCap(b);
  buildBaseLocks(b);
  buildTopLocks(b);
  buildCrownSpikes(b);
  buildMidLocks(b);
  buildFringe(b);
  buildNapeLocks(b);
  buildPonytail(b);
}
