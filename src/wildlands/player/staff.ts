import * as THREE from 'three';
import { MeshBuilder, loft } from './geom';
import type { ToonMaterials } from './toon';
import { PAL, SHADE } from './palette';
import { clamp, smoothstep } from '../core/math';

/**
 * Aren Vale 的折叠式长杖（Foldable Blade-Staff）——探索者的野外武器。
 *
 * 四节套叠的杆身 + 一片可伸缩出鞘的叶形钢刃：
 *   握点外壳   固定不动，缠皮革的握柄，其余三节都收在它里面
 *   杖尾节     折叠时缩在外壳里，伸展时从尾端探出 0.2 m
 *   中节       从外壳顶端滑出
 *   杖尖节     最后滑出，端头是刃座，钢刃从刃座里伸出来
 *
 * 局部坐标：原点 = 握点，长轴 = +z，杖尖在 +z、杖尾在 −z。
 * 折叠态全长 ≈ 0.46 m（z −0.22…0.24），伸展态 ≈ 1.55 m（z −0.42…1.13）。
 * 握点（皮革缠绕处）始终落在原点上。
 */

/** 长杖接口。 */
export interface Staff {
  /** 长杖对象。局部坐标：原点 = 握点（手握在这里）；长轴 = 局部 +z；杖尖/刃端在 +z，杖尾在 −z。 */
  object: THREE.Group;
  /** 0 = 折叠收纳，1 = 完全伸展。连续变化（伸缩节依次滑出），任何中间值都是合法的连续状态。 */
  setFold(v: number): void;
  /** 0 = 杖形态，1 = 刃形态（杖尖伸出叶形钢刃）。连续变化。 */
  setBlade(v: number): void;
}

/* ---------------- 尺寸表（米） ---------------- */

/** 握点外壳（固定段）：整根杖的“中枢”，皮革握柄就在它身上。 */
const HUB = { z0: -0.22, z1: 0.22, r: 0.0215 };
/** 杖尾节：折叠时整根缩在外壳里，伸展时从尾端探出。 */
const BUTT = { z0: -0.42, z1: -0.16, r: 0.0188 };
/** 中节。 */
const MID = { z0: 0.215, z1: 0.67, r: 0.0172 };
/** 杖尖节（带刃座）。 */
const TIP = { z0: 0.665, z1: 1.125, r: 0.0145 };
/** 钢刃：刃座前伸出的叶形刃。 */
const BLADE = { len: 0.36, halfW: 0.03, halfT: 0.006 };

/** 各节折叠态相对伸展态的位移（正 = 往 +z 收，负 = 往 −z 收）。 */
const FOLD_OFFSET = { butt: 0.205, mid: -0.435, tip: -0.885 };

/* ---------------- 几何小工具 ---------------- */

interface Ring {
  /** 沿 z 的位置。 */
  z: number;
  /** 截面半宽（侧向 = x）。 */
  rx: number;
  /** 截面半厚（前向 = y）。 */
  rz?: number;
  /** 超椭圆指数：2 是椭圆，越大越接近圆角矩形。 */
  n?: number;
  /** 截面中心的 x 偏移。 */
  x?: number;
  /** 截面中心的 y 偏移。 */
  y?: number;
  /** 这一圈的颜色。 */
  color?: string;
}

/** 沿 z 轴放样一根管子（截面用超椭圆）。 */
function loftZ(rings: Ring[], sides: number, fallback?: string): THREE.BufferGeometry {
  return loft(
    rings.map((r) => ({
      p: new THREE.Vector3(r.x ?? 0, r.y ?? 0, r.z),
      rx: r.rx,
      rz: r.rz ?? r.rx,
      n: r.n,
      color: r.color,
    })),
    { sides, capStart: true, capEnd: true, color: fallback },
  );
}

/** 一段等径圆柱（z0 → z1）。 */
function cylinderZ(z0: number, z1: number, r: number, sides = 10): THREE.BufferGeometry {
  return loftZ([{ z: z0, rx: r }, { z: z1, rx: r }], sides);
}

/** 一圈黄铜箍：中间鼓、两侧收口，比杆身略粗。 */
function bandZ(z0: number, z1: number, r: number, swell = 0.0018, sides = 10): THREE.BufferGeometry {
  const zm = (z0 + z1) / 2;
  return loftZ(
    [
      { z: z0, rx: r },
      { z: z0 + (zm - z0) * 0.45, rx: r + swell },
      { z: zm + (z1 - zm) * 0.55, rx: r + swell },
      { z: z1, rx: r },
    ],
    sides,
  );
}

/**
 * 端帽：从杆身半径鼓到端面半径的一圈黄铜。
 * zOuter 是帽子最外端的 z，inward 是从外端往杆身方向走的符号。
 */
function capZ(zOuter: number, rInner: number, rOuter: number, len: number, inward: number, sides = 12): THREE.BufferGeometry {
  const s = inward;
  return loftZ(
    [
      { z: zOuter, rx: rOuter },
      { z: zOuter + s * len * 0.35, rx: rOuter * 0.99 },
      { z: zOuter + s * len * 0.75, rx: (rOuter + rInner) * 0.5 },
      { z: zOuter + s * len, rx: rInner },
    ],
    sides,
  );
}

/** 缠在杆身上的发光窗口：贴着圆柱面微微凸出的一小片。 */
function windowPatch(w: number, len: number, depth: number, sides = 8): THREE.BufferGeometry {
  // 扁平的圆角矩形薄片，埋在杆身里一点，只露出正面
  return loftZ(
    [
      { z: -len / 2, rx: depth, rz: w / 2, n: 5 },
      { z: len / 2, rx: depth, rz: w / 2, n: 5 },
    ],
    sides,
  );
}

/* ---------------- 各节零件 ---------------- */

/** 皮革握柄：一条皮绳螺旋缠在握柄上（外加一层包芯）。 */
function leatherGeo(z0: number, z1: number, r: number): THREE.BufferGeometry {
  const turns = 5;
  const steps = turns * 4;
  const rings: Ring[] = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const a = t * turns * Math.PI * 2;
    // 两头把皮绳收进皮芯里，不要翘在外面
    const end = Math.min(t, 1 - t) * steps;
    const tuck = 0.4 + 0.6 * Math.min(1, end / 1.5);
    const rad = 0.0024 * tuck;
    const rr = r - (1 - tuck) * 0.0016;
    rings.push({
      z: z0 + (z1 - z0) * t,
      x: Math.cos(a) * rr,
      y: Math.sin(a) * rr,
      rx: rad,
      rz: rad,
    });
  }
  return loftZ(rings, 5);
}

/** 握柄的皮芯（螺旋皮绳下面那层），让缠绕之间不透光。 */
function leatherCore(z0: number, z1: number, r: number): THREE.BufferGeometry {
  return cylinderZ(z0, z1, r, 12);
}

/** 杖尾节：粗黄铜尾帽 + 深色杆身 + 一道箍 + 一个能量窗口。 */
function buildButt(b: MeshBuilder): void {
  const r = BUTT.r;
  b.add(capZ(BUTT.z0, r, r * 1.26, 0.036, 1, 12), { color: PAL.brass, shading: SHADE.brass, bone: 'staff' });
  b.add(cylinderZ(BUTT.z0 + 0.03, BUTT.z1, r, 10), { color: PAL.staff, shading: SHADE.brass, bone: 'staff' });
  b.add(bandZ(-0.235, -0.215, r, 0.0016, 10), { color: PAL.brass, shading: SHADE.brass, bone: 'staff' });
  b.add(windowPatch(0.009, 0.05, 0.006, 8), {
    color: PAL.energy,
    shading: { ...SHADE.energy, emissive: 1.6 },
    bone: 'staff',
    matrix: new THREE.Matrix4().makeTranslation(r - 0.004, 0, -0.31),
  });
}

/** 握点外壳：皮革握柄 + 两道箍 + 两端黄铜帽 + 两个能量窗口。 */
function buildHub(b: MeshBuilder): void {
  const r = HUB.r;
  b.add(cylinderZ(HUB.z0 + 0.026, HUB.z1 - 0.026, r, 12), { color: PAL.staff, shading: SHADE.brass, bone: 'staff' });
  // 尾端帽与顶端插座（中间节从这里钻出来）
  b.add(capZ(HUB.z0, r, r * 1.14, 0.026, 1, 12), { color: PAL.brass, shading: SHADE.brass, bone: 'staff' });
  b.add(capZ(HUB.z1, r, r * 1.15, 0.026, -1, 12), { color: PAL.brass, shading: SHADE.brass, bone: 'staff' });
  // 两道箍
  b.add(bandZ(-0.158, -0.134, r, 0.0018, 12), { color: PAL.brass, shading: SHADE.brass, bone: 'staff' });
  b.add(bandZ(0.134, 0.158, r, 0.0018, 12), { color: PAL.brass, shading: SHADE.brass, bone: 'staff' });
  // 皮革握柄
  b.add(leatherCore(-0.083, 0.083, r * 1.04), { color: PAL.wrap, shading: SHADE.leather, bone: 'staff' });
  b.add(leatherGeo(-0.075, 0.075, r * 1.07), { color: PAL.wrap, shading: SHADE.leather, bone: 'staff' });
  // 能量窗口：先挖一圈深色的框，再嵌发光的片
  for (const z of [-0.116, 0.116]) {
    b.add(windowPatch(0.017, 0.058, 0.005, 8), {
      color: PAL.staff,
      shading: SHADE.brass,
      bone: 'staff',
      matrix: new THREE.Matrix4().makeTranslation(r - 0.004, 0, z),
    });
    b.add(windowPatch(0.01, 0.046, 0.006, 8), {
      color: PAL.energy,
      shading: { ...SHADE.energy, emissive: 1.6 },
      bone: 'staff',
      matrix: new THREE.Matrix4().makeTranslation(r - 0.0025, 0, z),
    });
  }
}

/** 中节：细长的深色杆身 + 两道箍 + 一个能量窗口。 */
function buildMid(b: MeshBuilder): void {
  const r = MID.r;
  b.add(cylinderZ(MID.z0, MID.z1 - 0.022, r, 10), { color: PAL.staffLight, shading: SHADE.brass, bone: 'staff' });
  b.add(bandZ(MID.z1 - 0.03, MID.z1, r, 0.0022, 10), { color: PAL.brass, shading: SHADE.brass, bone: 'staff' });
  b.add(bandZ(0.42, 0.44, r, 0.0016, 10), { color: PAL.brass, shading: SHADE.brass, bone: 'staff' });
  b.add(windowPatch(0.008, 0.042, 0.005, 8), {
    color: PAL.energy,
    shading: { ...SHADE.energy, emissive: 1.6 },
    bone: 'staff',
    matrix: new THREE.Matrix4().makeTranslation(r - 0.0035, 0, 0.545),
  });
}

/** 杖尖节：末梢细杆 + 箍 + 刃座（黄铜喇叭口 + 一圈能量窗口）。 */
function buildTip(b: MeshBuilder): void {
  const r = TIP.r;
  b.add(cylinderZ(TIP.z0, TIP.z1, r, 10), { color: PAL.staff, shading: SHADE.brass, bone: 'staff' });
  b.add(bandZ(TIP.z0, TIP.z0 + 0.024, r, 0.0024, 10), { color: PAL.brass, shading: SHADE.brass, bone: 'staff' });
  b.add(bandZ(0.9, 0.918, r, 0.0018, 10), { color: PAL.brass, shading: SHADE.brass, bone: 'staff' });
  // 刃座：向外张开的黄铜口
  b.add(
    loftZ(
      [
        { z: 1.048, rx: r },
        { z: 1.056, rx: 0.0196 },
        { z: 1.086, rx: 0.0205 },
        { z: 1.112, rx: 0.0198 },
        { z: TIP.z1, rx: 0.0172 },
      ],
      12,
    ),
    { color: PAL.brass, shading: SHADE.brass, bone: 'staff' },
  );
  // 刃座上的一圈能量窗口
  b.add(cylinderZ(1.062, 1.082, 0.0208, 12), {
    color: PAL.energy,
    shading: { ...SHADE.energy, emissive: 1.6 },
    bone: 'staff',
  });
}

/** 钢刃：双刃叶形，中脊是亮钢，脊心一条青绿能量芯。 */
function buildBlade(b: MeshBuilder): void {
  const L = BLADE.len;
  const w = BLADE.halfW;
  const t = BLADE.halfT;
  // 叶形轮廓：根部收窄，中段最宽，末端收成尖
  const profile: Array<[number, number]> = [
    [0.0, 0.34],
    [0.12, 0.68],
    [0.26, 0.88],
    [0.42, 1.0],
    [0.58, 0.99],
    [0.72, 0.88],
    [0.84, 0.65],
    [0.93, 0.38],
    [1.0, 0.05],
  ];
  const halfT = profile.map(([p]) => t * (0.6 + 0.4 * Math.sin(Math.PI * Math.min(1, p * 1.2))));
  // 刃面：深钢为主，场景光很强，浅色会被冲成一片白
  const rings: Ring[] = profile.map(([p, k], i) => ({
    z: p * L,
    rx: w * k,
    rz: halfT[i],
    n: 2.8,
    color: PAL.steelDark,
  }));
  b.add(loftZ(rings, 10, PAL.steel), { color: PAL.steel, shading: SHADE.steel, bone: 'staff', ao: 0.62 });
  // 中脊：两面各一条亮钢脊，脊心是青绿能量芯
  for (const side of [1, -1]) {
    const ridge: Ring[] = profile.map(([p, k], i) => ({
      z: p * L,
      rx: 0.005 * k,
      rz: 0.0016,
      n: 3,
      y: side * (halfT[i] + 0.0004),
      color: PAL.steel,
    }));
    b.add(loftZ(ridge, 5, PAL.steel), { color: PAL.steel, shading: SHADE.steel, bone: 'staff' });
    const core: Ring[] = profile.map(([p, k], i) => ({
      z: p * L,
      rx: 0.0022 * k,
      rz: 0.0012,
      n: 3,
      y: side * (halfT[i] + 0.0013),
      color: PAL.energy,
    }));
    b.add(loftZ(core, 5, PAL.energy), {
      color: PAL.energy,
      shading: { ...SHADE.energy, emissive: 1.6 },
      bone: 'staff',
    });
  }
  // 刃根的黄铜护圈
  b.add(cylinderZ(-0.006, 0.022, 0.0128, 10), { color: PAL.brass, shading: SHADE.brass, bone: 'staff' });
}

/* ---------------- 组装 ---------------- */

/** 把一份几何体做成“主体 + 描边”的一组（描边共用同一份几何体）。 */
function partGroup(b: MeshBuilder, mats: ToonMaterials): THREE.Group {
  const geo = b.build();
  const group = new THREE.Group();
  const body = new THREE.Mesh(geo, mats.body);
  body.castShadow = true;
  const outline = new THREE.Mesh(geo, mats.outline);
  group.add(body, outline);
  return group;
}

export function createStaff(mats: ToonMaterials): Staff {
  const object = new THREE.Group();

  // 每一节各自一份几何体：伸缩时只平移子节点，不重建
  const buttBuilder = new MeshBuilder(() => 0);
  const hubBuilder = new MeshBuilder(() => 0);
  const midBuilder = new MeshBuilder(() => 0);
  const tipBuilder = new MeshBuilder(() => 0);
  const bladeBuilder = new MeshBuilder(() => 0);

  buildButt(buttBuilder);
  buildHub(hubBuilder);
  buildMid(midBuilder);
  buildTip(tipBuilder);
  buildBlade(bladeBuilder);

  const butt = partGroup(buttBuilder, mats);
  const hub = partGroup(hubBuilder, mats);
  const mid = partGroup(midBuilder, mats);
  const tip = partGroup(tipBuilder, mats);

  // 钢刃挂在杖尖节下，刃座跟着杖尖节一起走
  const blade = partGroup(bladeBuilder, mats);
  tip.add(blade);

  object.add(butt, hub, mid, tip);

  const setFold = (v: number): void => {
    const t = clamp(v, 0, 1);
    // 各节依次滑出，时间上略有重叠；每一节的位移都是连续的
    const pButt = smoothstep(0.0, 0.3, t);
    const pMid = smoothstep(0.05, 0.62, t);
    const pTip = smoothstep(0.25, 1.0, t);
    butt.position.z = FOLD_OFFSET.butt * (1 - pButt);
    mid.position.z = FOLD_OFFSET.mid * (1 - pMid);
    tip.position.z = FOLD_OFFSET.tip * (1 - pTip);
  };

  const setBlade = (v: number): void => {
    const t = clamp(v, 0, 1);
    // 刃从刃座里滑出，同时长度展开
    blade.position.z = TIP.z1 - 0.05 + 0.05 * t;
    const w = 0.5 + 0.5 * t;
    blade.scale.set(w, w, 0.1 + 0.9 * t);
  };

  setFold(0);
  setBlade(0);

  return { object, setFold, setBlade };
}
