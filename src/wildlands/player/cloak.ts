import * as THREE from 'three';
import type { Rig } from './rig';
import type { MeshBuilder } from './geom';
import { lathe, place, tube } from './geom';
import { TORSO, ARM, sectionAt, surfacePoint, type Section } from './shape';
import { Cloth, bodyCapsules, writeWorldPositions, type Capsule } from './cloth';
import { PAL, SHADE } from './palette';
import { writeClothPanelUV, type ToonMaterials } from './toon';
import { clamp, lerp, smoothstep } from '../core/math';

/**
 * 织风斗篷（Windweave Cloak）。
 *
 * 一件穿在背上、能展开成滑翔翼的斗篷——不是手持滑翔伞，也不是独立的机械飞行器。
 * 收纳与展开是同一套网格的连续变形，任何时刻斗篷都不会凭空消失：
 *  - 静态部分（披肩、背板横梁、风能核心的金属座）由 buildCloakMount 合并进身体主网格，
 *    蒙皮到 chest / clav / upperArm / neck / cloakYoke。
 *  - 动态部分放在 group 里（与 SkinnedMesh 平级）：
 *      · 五对黄铜支撑肋：刚性，绕「背平面」（脊柱方向 × 左右方向）内的扇形角度转动，可伸缩；
 *      · 两张质点膜：布料模拟，质点被解析目标软钉住，目标随展开进度、侧倾、俯冲、
 *        上升气流与相对气流速度实时变化；
 *      · 背部中央的风能核心宝石：跟随 cloakYoke 骨骼，自发光强度随展开进度变化。
 *      · 背部的垂片（drape）：上沿钉在披肩下缘，往下垂成盾形的一块布，
 *        用 Cloth 模拟（有重力、风、惯性、阻尼，与人体胶囊碰撞），展开时收向背部。
 *
 * 坐标：模型空间脚底 y = 0，+y 向上，+z 是人物正面，+x 是人物左侧，单位米。
 * 肋的角度从「−y（朝下）」转向「+x（左侧）」计量：0° = 朝下，90° = 朝左，180° = 朝上。
 */

export interface CloakState {
  /** 展开进度 0..1（由外部线性推进，约 0.8 秒走完；收回时反向）。 */
  deploy: number;
  /** 倾斜 −1..1：+1 左转（左侧翼面降低、右侧抬高），−1 右转。 */
  bank: number;
  /** 俯冲 0..1：翼面向后收拢。 */
  dive: number;
  /** 拉升 0..1：翼面进一步展开。 */
  spread: number;
  /** 上升气流 0..1：翼面明显但自然的鼓起与起伏。 */
  updraft: number;
  /** 相对气流速度（世界空间，= 风速 − 人物速度）。 */
  air: THREE.Vector3;
  time: number;
}

export interface Cloak {
  /** 加到角色根节点下的组（与 SkinnedMesh 平级）。 */
  group: THREE.Group;
  /**
   * 收拢的扇面束占位用的碰撞胶囊（世界空间，每帧在 update 里更新；展开后半径归零）。
   * 外衣下摆这类同样挂在背后的布料用它避免穿进收拢的翼面。
   */
  readonly capsules: readonly Capsule[];
  /** extra：垂片额外要避开的胶囊（世界空间），例如斜绑在背上的长杖。 */
  update(dt: number, s: CloakState, extra?: readonly Capsule[]): void;
  /** 传送/复活后把布料贴回目标形状。 */
  reset(): void;
}

/* ---------------- 常量 ---------------- */

/** 每侧的支撑肋数量。 */
const RIB_COUNT = 5;
/** 能量纹路：每条肋带中间一条（设定图里收纳时露出的下层翼面上，青绿条纹走在金色肋线之间）。 */
const VEIN_COUNT = RIB_COUNT - 1;
/** 每条肋带（两根肋之间）里的中间列数。 */
const RIB_SUB = 3;
/** 每条肋带占的列数（肋本身 + 中间列）。 */
const BAND = RIB_SUB + 1;
/** 能量纹路所在的列：肋带正中间那一列（它两侧的列是锯齿褶皱的谷底）。 */
const VEIN_COL = BAND >> 1;
/** 能量纹路的半宽（米）：展开时约 1.8 cm 宽的一条亮线；收纳时受相邻列距离限制，根部自然收尖。 */
const VEIN_HALF = 0.009;
/** 沿肋长的布料行数。 */
const ROWS = 9;
/** 每侧的布料列数：5 根肋 + 4 条肋带 × 3 个中间列。 */
const COLS = RIB_COUNT + (RIB_COUNT - 1) * RIB_SUB;
/** 肋的采样点数。 */
const RIB_SEG = 7;
/** 肋的截面分段数。 */
const RIB_SIDES = 6;
/** 膜面两层之间的厚度（米）。 */
const LAYER = 0.003;
/** 支撑肋在某个位置的半径（米）：根部粗、梢部细。 */
function ribRadius(t: number): number {
  return lerp(0.0062, 0.0028, t);
}
/**
 * 锯齿褶皱的深度：与相邻两根肋的间距成正比（折扇收拢时，肋间距越大的地方褶越深）。
 * 0.4 时最外侧肋尖的褶深约 3 cm，整束扇面约 4.5 cm 厚，垂片盖得住、长杖也还贴得上来。
 */
const PLEAT_K = 0.4;
/** 后缘扇贝形的深度（相对肋长的比例）。 */
const SCALLOP = 0.15;
/** 翼面弧面的最大鼓起（米）。 */
const CAMBER = 0.125;
/**
 * 收纳时扇面的聚拢量（张角只剩展开时的四成）。
 * 布料的约束长度不靠整体缩放：收纳形状与展开形状各量一套（见 Cloth.setStowShape），
 * 展开时在两套之间插值——展开形状里斜向约束的长度与收纳形状不成比例，整体缩放会把布面扯乱。
 */
const STOW_GATHER = 0.4;

/** cloakYoke 骨骼在模型空间的 z（背板所在）。 */
const YOKE_Z = -0.105;
/** cloakYoke 骨骼在模型空间的 y（肋根所在的横梁）。 */
const YOKE_Y = 1.4;

/* --- 背部垂片 --- */

/** 垂片的横向列数。 */
const DRAPE_COLS = 13;
/** 垂片的纵向行数（上沿 → 下缘）。 */
const DRAPE_ROWS = 10;
/** 垂片上沿覆盖的水平半角（弧度）：从脊柱往两侧铺开，上沿落在 x ≈ ±0.15。 */
const DRAPE_HALF = 1.334;
/** 垂片上沿的高度（模型空间）：钉在披肩下缘，中心比两侧略高。 */
const DRAPE_TOP_Y = 1.34;
/** 上沿的拱起量：中心比两侧高多少。 */
const DRAPE_TOP_ARC = 0.01;
/** 垂片下缘中心（尖角）的高度。 */
const DRAPE_TIP_Y = 1.0;
/** 下缘两侧比中心高多少（盾形：设定图里披风在手臂处约 1.2、中间垂成尖角）。 */
const DRAPE_SIDE_RISE = 0.17;
/** 向下外展的宽度（米）：上沿 ±0.15 → 下缘 ±0.18。 */
const DRAPE_FLARE = 0.03;
/** 离躯干背面的距离（米）：要在披肩外表面（off 0.009）与背带（off 0.014）之外。 */
const DRAPE_OFF = 0.026;
/**
 * 收纳时垂片要盖在收拢的扇面束外面：它离扇面束最外表面（褶脊上的黄铜肋）留这么多余量（米）。
 * 余量太小肋会从垂片前面透出来，太大垂片会像鼓出一块硬壳。
 */
const FAN_MARGIN = 0.011;
/**
 * 垂片超出扇面束外沿多远之后落回贴身（米）：扇面束是斜着收在背上的，
 * 垂片两侧的列在扇面束外沿之外，要顺着外沿斜着垂回后背。
 */
const FAN_OUTER_SLOPE = 0.045;
/** 收纳扇面束外包络表：高度范围与步长（模型空间）。 */
const ENV_Y0 = 0.8;
const ENV_DY = 0.01;
const ENV_N = 61;
/** 展开时垂片被翼根压向背板：纵向压缩到剩多少。 */
const DRAPE_TUCK = 0.45;

/**
 * 收纳时扇面束的中心角（弧度，从 −y 转向 +x）：略微朝外撇，
 * 这样左右两把扇面各自待在自己那一侧、不会在脊背中线互相穿插，
 * 收拢的翼尖从垂片下摆的尖角两侧露出来。
 */
const STOW_CENTER = 0.165;
/** 收纳时扇面束的倾角：每往下一米往外（−z）让开多少米，给外衣下摆留出位置。 */
const STOW_TILT = 0.05;
/** 扇面束碰撞胶囊沿肋长分的段数，以及各段的起止（占肋长的比例）。 */
const FAN_SEG = 4;
const FAN_V0: readonly number[] = [0.1, 0.32, 0.55, 0.78];
const FAN_V1: readonly number[] = [0.32, 0.55, 0.78, 1];

/** 一根肋的定义：根部位置、收纳/展开时的角度与长度。 */
interface RibDef {
  /** 展开时根部在横梁上的 x。 */
  openX: number;
  /** 收纳时根部聚拢到的 x（像折扇收拢）。 */
  stowX: number;
  /** 收纳角度（弧度，从 −y 转向 +x）。等于 STOW_CENTER + (openAngle − 平均展开角) × STOW_GATHER。 */
  stowAngle: number;
  /** 展开角度（弧度）。 */
  openAngle: number;
  /** 收纳长度（米）：内侧最长、尖端最低。等于 openLen × 0.284。 */
  stowLen: number;
  /** 展开长度（米）：前缘最长。 */
  openLen: number;
}

const RIBS: readonly RibDef[] = [
  { openX: 0.028, stowX: 0.008, stowAngle: 0.388, openAngle: 1.745, stowLen: 0.581, openLen: 2.05 },
  { openX: 0.054, stowX: 0.011, stowAngle: 0.277, openAngle: 1.466, stowLen: 0.525, openLen: 1.85 },
  { openX: 0.08, stowX: 0.014, stowAngle: 0.165, openAngle: 1.187, stowLen: 0.459, openLen: 1.62 },
  { openX: 0.106, stowX: 0.017, stowAngle: 0.053, openAngle: 0.908, stowLen: 0.402, openLen: 1.42 },
  { openX: 0.132, stowX: 0.02, stowAngle: -0.058, openAngle: 0.628, stowLen: 0.355, openLen: 1.25 },
];

/* ---------------- 通用小工具 ---------------- */

/**
 * 躯干背面在给定 x、y 处的表面点（沿法线外推 off，off 为负表示向体内）。
 * 用来把背板、横梁、肋根对齐到真正的身体表面（躯干剖面是超椭圆，边缘处不是平的）。
 */
function backPoint(x: number, y: number, off: number, out: THREE.Vector3): THREE.Vector3 {
  const s = sectionAt(TORSO, y);
  const ca = Math.pow(Math.min(1, Math.abs(x) / s.rx), s.n / 2);
  const a = -Math.acos(clamp(ca, 0, 1));
  return surfacePoint(TORSO, 0, y, a, off, out);
}

/* --- 收纳扇面束的外包络（createCloak 初始化时实测一次，垂片搭在它外面） --- */

const envXIn = new Float32Array(ENV_N);
const envXOut = new Float32Array(ENV_N);
const envZ = new Float32Array(ENV_N);
let envReady = false;
const _env = { xIn: 0, xOut: 0, z: 0 };

/**
 * 查某个高度上扇面束的外包络：横向范围 [xIn, xOut]（取 |x|）与最靠外的表面 z（模型空间）。
 * 扇面束没到的高度返回 false。
 */
function fanEnvelopeAt(y: number): boolean {
  if (!envReady) return false;
  const t = (y - ENV_Y0) / ENV_DY;
  if (t < 0 || t > ENV_N - 1) return false;
  const i = Math.min(ENV_N - 2, Math.floor(t));
  const z0 = envZ[i];
  const z1 = envZ[i + 1];
  if (z0 > 1 || z1 > 1) return false;
  const k = t - i;
  _env.z = z0 + (z1 - z0) * k;
  _env.xIn = envXIn[i] + (envXIn[i + 1] - envXIn[i]) * k;
  _env.xOut = envXOut[i] + (envXOut[i + 1] - envXOut[i]) * k;
  return true;
}

/**
 * 背部垂片的解析目标（模型空间）。
 *
 * u ∈ [−1,1] 横向（脊柱 → 两侧），v ∈ [0,1] 纵向（上沿 → 下缘）。
 * 上沿钉在披肩下缘：它沿着披肩的下摆绕背铺开，所以 z 跟着躯干背面走，
 * 不会被身体「挡」在半空里；垂下去时再往外展到 x ≈ ±0.21，下缘中间低（尖角）、两侧高，是盾形。
 * tuck ∈ [0,1] 是展开进度带来的收拢：垂片被翼根压向背板，纵向压缩、横向收窄，上沿不动。
 */
function drapePoint(u: number, v: number, tuck: number, out: THREE.Vector3): THREE.Vector3 {
  const vv = v * (1 - DRAPE_TUCK * tuck);
  const narrow = 1 - DRAPE_TUCK * tuck * v;
  const sn = Math.sin(u * DRAPE_HALF);
  const y = lerp(DRAPE_TOP_Y - DRAPE_TOP_ARC * u * u, DRAPE_TIP_Y + DRAPE_SIDE_RISE * u * u, vv);
  const s = sectionAt(TORSO, y);
  // 水平位置：先落在躯干背面，再往下外展一点
  const xSurf = s.rx * Math.pow(Math.abs(sn), 2 / s.n) * Math.sign(sn);
  const x = (xSurf + DRAPE_FLARE * vv * vv) * narrow;
  // 深度：贴着躯干背面（超出躯干宽度时按侧缘算），再往外让开一段
  backPoint(clamp(x, -0.95 * s.rx, 0.95 * s.rx), y, 0, out);
  out.z -= DRAPE_OFF;
  // 收纳时下半段要盖在收拢的扇面束外面：目标直接取「搭在扇面束外包络上」与「贴身」里更靠外的那个。
  // 碰撞胶囊只能沿径向推：质点若落在胶囊轴线内侧会被推向身体，挡不住黄铜肋从垂片前面透出来。
  // 展开时扇面转出背部，这个撑起随之消失；最上面两行不撑，免得垂片上沿与披肩之间出现台阶。
  const fanK = (1 - smoothstep(0, 0.3, tuck)) * smoothstep(0, 0.2, v);
  if (fanK > 0.001 && fanEnvelopeAt(y)) {
    const lateral = 1 - smoothstep(_env.xOut, _env.xOut + FAN_OUTER_SLOPE, Math.abs(x));
    if (lateral > 0) out.z = Math.min(out.z, lerp(out.z, _env.z - FAN_MARGIN - LAYER, lateral * fanK));
  }
  out.x = x;
  out.y = y;
  return out;
}

/* ---------------- 静态部分：披肩 / 背板 / 核心座 ---------------- */

/** 一块贴着剖面的壳（披肩、滚边）。上下缘可以随角度变化，做成波浪的裙摆。 */
interface ShellSpec {
  /** 剖面表。 */
  table: Section[];
  /** 剖面所在的轴心 x（躯干 0，左臂 JOINT.shoulderX）。 */
  axisX: number;
  /** 角度列表（从正面一侧绕到另一侧，可以递减）。 */
  angles: number[];
  /** 下缘高度（随角度变化）。 */
  hem: (a: number) => number;
  /** 上缘高度。 */
  top: (a: number) => number;
  /** 外表面相对剖面的外推量。 */
  off: number;
  /** 厚度。 */
  thick: number;
  /** 高度方向的分段数。 */
  ny: number;
  outerColor: string;
  innerColor: string;
}

function shell(spec: ShellSpec): THREE.BufferGeometry {
  const { angles, hem, top, ny } = spec;
  const cols = angles.length;
  const rows = ny + 1;
  const outerPos: number[] = [];
  const innerPos: number[] = [];
  const v = new THREE.Vector3();
  for (let i = 0; i < rows; i++) {
    for (let j = 0; j < cols; j++) {
      const a = angles[j];
      const y = lerp(hem(a), top(a), i / ny);
      surfacePoint(spec.table, spec.axisX, y, a, spec.off, v);
      outerPos.push(v.x, v.y, v.z);
      surfacePoint(spec.table, spec.axisX, y, a, spec.off - spec.thick, v);
      innerPos.push(v.x, v.y, v.z);
    }
  }
  const outerCol = new THREE.Color(spec.outerColor);
  const innerCol = new THREE.Color(spec.innerColor);
  const pos: number[] = [];
  const col: number[] = [];
  const idx: number[] = [];
  const push = (p: number[], c: THREE.Color): void => {
    for (let i = 0; i < p.length; i += 3) {
      pos.push(p[i], p[i + 1], p[i + 2]);
      col.push(c.r, c.g, c.b);
    }
  };
  push(outerPos, outerCol);
  push(innerPos, innerCol);
  const innerBase = (rows * cols);
  for (let i = 0; i < ny; i++) {
    for (let j = 0; j < cols - 1; j++) {
      const p = i * cols + j;
      idx.push(p, p + cols, p + 1, p + 1, p + cols, p + cols + 1);
      const q = innerBase + p;
      idx.push(q, q + 1, q + cols, q + 1, q + cols + 1, q + cols);
    }
  }
  // 四条侧壁各自复制顶点，边缘是硬边
  const wall = (ids: number[]): void => {
    const b = pos.length / 3;
    for (const p of ids) {
      pos.push(outerPos[p * 3], outerPos[p * 3 + 1], outerPos[p * 3 + 2]);
      col.push(outerCol.r, outerCol.g, outerCol.b);
      pos.push(innerPos[p * 3], innerPos[p * 3 + 1], innerPos[p * 3 + 2]);
      col.push(innerCol.r, innerCol.g, innerCol.b);
    }
    for (let k = 0; k < ids.length; k++) {
      const k2 = (k + 1) % ids.length;
      const o0 = b + k * 2;
      const i0 = o0 + 1;
      const o1 = b + k2 * 2;
      const i1 = o1 + 1;
      idx.push(o0, i0, o1, o1, i0, i1);
    }
  };
  const bottom: number[] = [];
  const topIds: number[] = [];
  for (let j = 0; j < cols; j++) {
    bottom.push(j);
    topIds.push(ny * cols + j);
  }
  const low: number[] = [];
  const high: number[] = [];
  for (let i = 0; i < rows; i++) {
    low.push(i * cols);
    high.push(i * cols + (cols - 1));
  }
  wall(bottom);
  wall(topIds);
  wall(low);
  wall(high);

  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

/** 披肩的角度列表：从正面右侧绕过右肩、背影、左肩到正面左侧（角度必须递增）。 */
function mantleAngles(): number[] {
  const out: number[] = [];
  const front = 0.82;
  const a0 = front - (Math.PI * 2 - front * 2);
  const a1 = front;
  const n = 40;
  for (let i = 0; i <= n; i++) out.push(a0 + ((a1 - a0) * i) / n);
  return out;
}

/** 披肩下缘：背面略低，正面较高，带一点波浪。 */
function mantleHem(a: number): number {
  const back = (1 - Math.sin(a)) * 0.5;
  return 1.338 - 0.024 * back + 0.005 * Math.cos(a * 9);
}

/** 披肩上缘：背面高一些，正面到锁骨。 */
function mantleTop(a: number): number {
  const back = (1 - Math.sin(a)) * 0.5;
  return 1.441 + 0.028 * back;
}

/** 披肩的骨骼权重：躯干部分跟 chest / clav / upperArm / neck。 */
function mantleWeights(p: THREE.Vector3): Array<[string, number]> {
  const ax = Math.abs(p.x);
  const side = p.x >= 0 ? 'L' : 'R';
  const out: Array<[string, number]> = [];
  const armT = smoothstep(0.118, 0.17, ax) * (1 - smoothstep(1.385, 1.45, p.y));
  const clavT = smoothstep(0.05, 0.118, ax) * (1 - armT);
  const neckT = smoothstep(1.442, 1.468, p.y) * (1 - smoothstep(0.07, 0.115, ax));
  const chestT = (1 - clavT) * (1 - neckT);
  if (chestT > 0.003) out.push(['chest', chestT]);
  const clavW = clavT * (1 - neckT);
  if (clavW > 0.003) out.push(['clav' + side, clavW]);
  const armW = armT * (1 - neckT);
  if (armW > 0.003) out.push(['upperArm' + side, armW]);
  if (neckT > 0.003) out.push(['neck', neckT]);
  return out.length ? out : [['chest', 1]];
}

/**
 * 披肩盖在上臂上的部分：跟 clav / upperArm。
 *
 * 过渡曲线必须与袖子（body.ts 的 armWeights）完全一致——1.40 以下全跟上臂，肩顶混入一半锁骨。
 * 两层布只差 7 mm，任何一处权重不同，手臂一抬袖子就会从披片里顶出来。
 */
function shoulderWeights(p: THREE.Vector3): Array<[string, number]> {
  const side = p.x >= 0 ? 'L' : 'R';
  const t = smoothstep(1.4, 1.462, p.y) * 0.5;
  if (t <= 0.002) return [['upperArm' + side, 1]];
  return [
    ['upperArm' + side, 1 - t],
    ['clav' + side, t],
  ];
}

/** 背板：下缘跟 chest，上缘跟 cloakYoke（展开时中央结构抬起）。 */
function plateWeights(p: THREE.Vector3): Array<[string, number]> {
  const t = smoothstep(1.29, 1.4, p.y);
  if (t <= 0.003) return [['chest', 1]];
  if (t >= 0.997) return [['cloakYoke', 1]];
  return [
    ['chest', 1 - t],
    ['cloakYoke', t],
  ];
}

/** 静态部分，合并进身体主网格：披肩、背部安装座与风能核心的金属座。 */
export function buildCloakMount(b: MeshBuilder): void {
  const angles = mantleAngles();

  const light = new THREE.Color(PAL.cloakLight);
  // 披肩（躯干）：外表面 off = +0.009、厚 0.004
  b.add(
    shell({
      table: TORSO,
      axisX: 0,
      angles,
      hem: mantleHem,
      top: mantleTop,
      off: 0.009,
      thick: 0.004,
      ny: 12,
      outerColor: PAL.cloak,
      innerColor: PAL.lining,
    }),
    {
      weights: mantleWeights,
      shading: { ...SHADE.cloth, outline: 0 },
      // 背面常年背光，整体提亮一档、下摆压暗一点，免得黑成一片
      tint: (p, c) => {
        c.lerp(light, 0.5);
        c.multiplyScalar(0.9 + 0.2 * smoothstep(1.31, 1.45, p.y));
      },
    },
  );

  // 披肩的滚边（沿着波浪下缘的一圈金色）
  b.add(
    shell({
      table: TORSO,
      axisX: 0,
      angles,
      hem: (a) => mantleHem(a) - 0.004,
      top: (a) => mantleHem(a) + 0.014,
      off: 0.0105,
      thick: 0.0025,
      ny: 2,
      outerColor: PAL.trim,
      innerColor: PAL.trim,
    }),
    { weights: mantleWeights, shading: { spec: 0.25, gloss: 0.5, outline: 0 } },
  );

  // 披肩盖在上臂上的部分（肩部披片）+ 袖口滚边
  const armAngles: number[] = [];
  for (let i = 0; i <= 20; i++) armAngles.push(-1.72 + (3.44 * i) / 20);
  // 肩部披片外推 0.016：袖子在外推 0.004 的位置，披片内表面（0.011）与它之间留 7 mm，
  // 袖子多边形的弦才不会切穿披片；过肩背带也藏在这层空隙里。
  b.addSym(
    shell({
      table: ARM,
      axisX: 0.185,
      angles: armAngles,
      hem: () => 1.292,
      top: () => 1.462,
      off: 0.016,
      thick: 0.005,
      ny: 8,
      outerColor: PAL.cloak,
      innerColor: PAL.lining,
    }),
    { weights: shoulderWeights, shading: { ...SHADE.cloth, outline: 0 } },
  );
  b.addSym(
    shell({
      table: ARM,
      axisX: 0.185,
      angles: armAngles,
      hem: () => 1.288,
      top: () => 1.306,
      off: 0.0175,
      thick: 0.0025,
      ny: 1,
      outerColor: PAL.trim,
      innerColor: PAL.trim,
    }),
    { weights: shoulderWeights, shading: { spec: 0.25, gloss: 0.5, outline: 0 } },
  );

  // 背板：脊背中央的安装座（前表面 off = +0.013 让开披肩，厚 0.012），边缘收成圆角
  const plateAngles: number[] = [];
  for (let i = 0; i <= 14; i++) plateAngles.push(-Math.PI / 2 - 0.3 + (0.6 * i) / 14);
  const plateT = (a: number): number => Math.abs(a + Math.PI / 2) / 0.3;
  b.add(
    shell({
      table: TORSO,
      axisX: 0,
      angles: plateAngles,
      hem: (a) => 1.276 + 0.062 * plateT(a) * plateT(a),
      top: (a) => 1.44 - 0.038 * plateT(a) * plateT(a),
      off: 0.003,
      thick: 0.012,
      ny: 8,
      outerColor: PAL.cloak,
      innerColor: PAL.cloakDark,
    }),
    { weights: plateWeights, shading: { ...SHADE.cloth, outline: 0 } },
  );
  // 核心下方的金色箭头纹章（贴着背板，在垂片上沿之上）
  {
    const chevron: THREE.Vector3[] = [];
    for (let i = 0; i <= 6; i++) {
      const t = i / 6;
      chevron.push(backPoint(-0.036 + 0.036 * t, 1.366 - 0.026 * t, 0.032, new THREE.Vector3()));
    }
    for (let i = 1; i <= 6; i++) {
      const t = i / 6;
      chevron.push(backPoint(0.036 * t, 1.340 + 0.026 * t, 0.032, new THREE.Vector3()));
    }
    b.add(tube(chevron, 0.005, 6), { color: PAL.trim, weights: mantleWeights, shading: { spec: 0.3, gloss: 0.55 } });
  }

  // 背板横梁（黄铜）：肋根所在的那根梁，中间让给风能核心的座
  const beam: THREE.Vector3[] = [];
  const p = new THREE.Vector3();
  for (let i = 0; i <= 8; i++) {
    const x = 0.028 + (0.072 * i) / 8;
    backPoint(x, 1.4, 0.012, p);
    beam.push(p.clone());
  }
  b.add(
    new THREE.TubeGeometry(new THREE.CatmullRomCurve3(beam), 12, 0.005, 6, false),
    { color: PAL.brass, bone: 'cloakYoke', shading: SHADE.brass },
  );
  b.add(
    new THREE.TubeGeometry(new THREE.CatmullRomCurve3(beam.map((q) => new THREE.Vector3(-q.x, q.y, q.z))), 12, 0.005, 6, false),
    { color: PAL.brass, bone: 'cloakYoke', shading: SHADE.brass },
  );

  // 横梁离背板有一段距离（要让开垂片），用两根黄铜撑杆从背板背面连过去
  for (const sx of [1, -1]) {
    const strut: THREE.Vector3[] = [];
    for (let i = 0; i <= 4; i++) {
      const t = i / 4;
      strut.push(backPoint(sx * lerp(0.042, 0.054, t), lerp(1.368, 1.399, t), lerp(0.003, 0.012, t), new THREE.Vector3()));
    }
    b.add(tube(strut, 0.0035, 6), { color: PAL.brass, bone: 'cloakYoke', shading: SHADE.brass });
  }

  // 风能核心的金属座：黄铜环 + 底托
  const ring = new THREE.TorusGeometry(0.021, 0.0055, 8, 18);
  b.add(ring, { color: PAL.brass, bone: 'cloakYoke', matrix: place(0, 1.4, -0.108), shading: SHADE.brass });
  const socket = lathe(
    [
      [0.004, 0],
      [0.019, 0],
      [0.021, 0.004],
      [0.019, 0.009],
      [0.004, 0.009],
    ],
    12,
  );
  socket.rotateX(Math.PI / 2);
  b.add(socket, { color: PAL.brass, bone: 'cloakYoke', matrix: place(0, 1.4, -0.102), shading: SHADE.brass });
}

/* ---------------- 动态部分 ---------------- */

/** 每帧的参数（肋的角度、长度、褶皱、波动……）。 */
interface Frame {
  angle: Float32Array;
  len: Float32Array;
  rootX: Float32Array;
  rootZ: Float32Array;
  /** 弧面鼓起。 */
  camber: number;
  /** 后缘扇贝形的深度。 */
  scallop: number;
  /** 锯齿褶皱幅度。 */
  pleat: number;
  /** 行波幅度。 */
  wave: number;
  /** 行波相位。 */
  phase: number;
  /** 翼尖颤动幅度。 */
  tip: number;
  /** 侧倾（绕局部 z 轴）。 */
  bank: number;
  /** 扇面沿肋长方向往外（−z）倾出的斜率：收纳时 0.05，展开时 0。 */
  tilt: number;
  /** 布料约束长度在「收纳形状 ↔ 展开形状」之间的插值（= 第 4 步的 tFan）。 */
  blend: number;
  /** 中央结构抬起的程度（= 第 2 步的 tYoke）。 */
  yokeLift: number;
}

export function createCloak(rig: Rig, mats: ToonMaterials): Cloak {
  const yoke = rig.bone('cloakYoke');
  const chest = rig.bone('chest');
  const group = new THREE.Group();
  group.name = 'windweave-cloak';

  /** 胸骨在模型空间的位置：垂片挂在它上面，模型空间 → 世界空间要减掉它再乘骨骼矩阵。 */
  const CHEST_ORIGIN = new THREE.Vector3(0, 1.25, 0);

  const frame: Frame = {
    angle: new Float32Array(RIB_COUNT),
    len: new Float32Array(RIB_COUNT),
    rootX: new Float32Array(RIB_COUNT),
    rootZ: new Float32Array(RIB_COUNT),
    camber: 0,
    scallop: 0,
    pleat: 0,
    wave: 0,
    phase: 0,
    tip: 0,
    bank: 0,
    tilt: 0,
    blend: 1,
    yokeLift: 0,
  };

  /* --- 每帧用的临时量 --- */

  const tmpLocal = new THREE.Vector3();
  const tmpWorld = new THREE.Vector3();
  const tmpA = new THREE.Vector3();
  const tmpB = new THREE.Vector3();
  const zAxis = new THREE.Vector3();
  const invGroup = new THREE.Matrix4();
  const ribPts: THREE.Vector3[] = [];
  for (let i = 0; i < RIB_SEG; i++) ribPts.push(new THREE.Vector3());
  const tan = new THREE.Vector3();
  const side = new THREE.Vector3();
  const up = new THREE.Vector3();
  const dir = new THREE.Vector3();

  /* --- 布料模拟 --- */

  // 两侧各一张质点网格：行沿肋长，列跨肋间。
  const cloths: Cloth[] = [];
  const wingRest = [new Float32Array(ROWS * COLS * 3), new Float32Array(ROWS * COLS * 3)];
  {
    // 静止形状 = 完全展开的形状（约束长度按它建）。左右两侧各算一份，
    // 共用一份的话右侧的质点会从左翼的位置横穿身体过去，膜面会被翻过来。
    const f = deployedFrame();
    const fStow = stowedFrame();
    // 先把展开形状算完：收纳形状的褶皱深度要靠展开形状里相邻两列的距离（restColDist）反推，
    // 两套形状必须分两遍算，否则第一遍算收纳形状时 restColDist 还是空的。
    for (let s = 0; s < 2; s++) {
      for (let r = 0; r < ROWS; r++) {
        for (let c = 0; c < COLS; c++) {
          membranePoint(f, s === 0 ? 1 : -1, c / BAND, r / (ROWS - 1), tmpLocal);
          const k = (r * COLS + c) * 3;
          wingRest[s][k] = tmpLocal.x;
          wingRest[s][k + 1] = tmpLocal.y;
          wingRest[s][k + 2] = tmpLocal.z;
        }
      }
    }
    for (let s = 0; s < 2; s++) {
      const stowLocal = new Float32Array(ROWS * COLS * 3);
      for (let r = 0; r < ROWS; r++) {
        for (let c = 0; c < COLS; c++) {
          membranePoint(fStow, s === 0 ? 1 : -1, c / BAND, r / (ROWS - 1), tmpLocal);
          const k = (r * COLS + c) * 3;
          stowLocal[k] = tmpLocal.x;
          stowLocal[k + 1] = tmpLocal.y;
          stowLocal[k + 2] = tmpLocal.z;
        }
      }
      const cloth = new Cloth({
        rows: ROWS,
        cols: COLS,
        rest: wingRest[s],
        damping: 0.965,
        gravity: 0.32,
        drag: 1.5,
        bend: 0.02,
        stretch: 1,
        iterations: 5,
        radius: 0.01,
      });
      // 收纳形状单独量一套约束长度（锯齿褶皱正好把多出来的布量折进去），展开时与展开形状插值
      cloth.setStowShape(stowLocal);
      cloths.push(cloth);
    }
  }

  /**
   * 实测收纳扇面束的外包络（模型空间）：每个高度上扇面束占的横向范围与最靠外的表面。
   * 膜面外层与褶脊上的黄铜肋都算进去。垂片的解析目标搭在它外面（见 drapePoint）。
   */
  function buildFanEnvelope(): void {
    const f = stowedFrame();
    const p = new THREE.Vector3();
    for (let i = 0; i < ENV_N; i++) {
      envXIn[i] = 1e9;
      envXOut[i] = -1e9;
      envZ[i] = 1e9;
    }
    const put = (x: number, y: number, z: number): void => {
      const k = Math.round((y - ENV_Y0) / ENV_DY);
      if (k < 0 || k >= ENV_N) return;
      const ax = Math.abs(x);
      if (ax < envXIn[k]) envXIn[k] = ax;
      if (ax > envXOut[k]) envXOut[k] = ax;
      if (z < envZ[k]) envZ[k] = z;
    };
    for (const sgn of [1, -1]) {
      for (let iu = 0; iu <= 100; iu++) {
        const u = (iu / 100) * (RIB_COUNT - 1);
        for (let iv = 0; iv <= 100; iv++) {
          membranePoint(f, sgn, u, iv / 100, p);
          put(p.x, p.y + YOKE_Y, p.z + YOKE_Z - LAYER);
        }
      }
      for (let i = 0; i < RIB_COUNT; i++) {
        for (let iv = 0; iv <= 100; iv++) {
          const v = iv / 100;
          membranePoint(f, sgn, i, v, p);
          put(p.x, p.y + YOKE_Y, p.z + YOKE_Z - LAYER - 0.005 - ribRadius(v));
        }
      }
    }
    envReady = true;
  }

  /* --- 背部垂片：一张独立的布料 + 双层网格 --- */

  buildFanEnvelope();
  // 静止形状 = 搭在扇面束上的样子（约束长度按它建），展开时靠 setScale 收拢。
  const drapeRest = new Float32Array(DRAPE_ROWS * DRAPE_COLS * 3);
  for (let r = 0; r < DRAPE_ROWS; r++) {
    for (let c = 0; c < DRAPE_COLS; c++) {
      drapePoint((c / (DRAPE_COLS - 1)) * 2 - 1, r / (DRAPE_ROWS - 1), 0, tmpLocal);
      const k = (r * DRAPE_COLS + c) * 3;
      drapeRest[k] = tmpLocal.x;
      drapeRest[k + 1] = tmpLocal.y;
      drapeRest[k + 2] = tmpLocal.z;
    }
  }
  const drapeCloth = new Cloth({
    rows: DRAPE_ROWS,
    cols: DRAPE_COLS,
    rest: drapeRest,
    damping: 0.94,
    gravity: 0.95,
    drag: 1.3,
    bend: 0.3,
    stretch: 1,
    iterations: 6,
    radius: 0.005,
  });
  /** 人体碰撞胶囊：垂片不能穿进后背和臀部。 */
  const drapeCaps: Capsule[] = [];
  /**
   * 收拢扇面束的碰撞胶囊：每根肋两段（根部细、尖端粗），沿「褶脊与谷底的中线」。
   * 胶囊刚好包住这一段扇面束的厚度（两层布 + 褶皱 + 黄铜肋），
   * 垂片搭在它外面、外衣下摆被挡在它里面，谁也不会从收拢的翼面里穿过去。
   */
  const fanCaps: Capsule[] = [];
  for (let i = 0; i < RIB_COUNT * 2 * FAN_SEG; i++) fanCaps.push({ ax: 0, ay: 0, az: 0, bx: 0, by: 0, bz: 0, r: 0 });
  const fanActive: Capsule[] = [];
  // membranePoint 内部会把 tmpA / tmpB 当草稿用，量胶囊的两端必须用独立的向量
  const capRidge = new THREE.Vector3();
  const capValley = new THREE.Vector3();

  function updateFanCapsules(deploy: number): void {
    const k = 1 - smoothstep(0.02, 0.3, deploy);
    fanActive.length = 0;
    for (let s = 0; s < 2; s++) {
      const sgn = s === 0 ? 1 : -1;
      for (let i = 0; i < RIB_COUNT; i++) {
        // 肋在褶脊上，紧挨着的四分之一列在谷底
        const uu = i === RIB_COUNT - 1 ? i - 0.25 : i + 0.25;
        for (let k2 = 0; k2 < FAN_SEG; k2++) {
          const c = fanCaps[(s * RIB_COUNT + i) * FAN_SEG + k2];
          const v0 = FAN_V0[k2];
          const v1 = FAN_V1[k2];
          membranePoint(frame, sgn, i, v0, capRidge);
          membranePoint(frame, sgn, uu, v0, capValley);
          const thick0 = capRidge.distanceTo(capValley) * 0.5;
          capRidge.add(capValley).multiplyScalar(0.5);
          capRidge.z -= 0.0055;
          capRidge.applyMatrix4(yoke.matrixWorld);
          c.ax = capRidge.x;
          c.ay = capRidge.y;
          c.az = capRidge.z;
          membranePoint(frame, sgn, i, v1, capRidge);
          membranePoint(frame, sgn, uu, v1, capValley);
          const thick1 = capRidge.distanceTo(capValley) * 0.5;
          capRidge.add(capValley).multiplyScalar(0.5);
          capRidge.z -= 0.0055;
          capRidge.applyMatrix4(yoke.matrixWorld);
          c.bx = capRidge.x;
          c.by = capRidge.y;
          c.bz = capRidge.z;
          c.r = (Math.max(thick0, thick1) + 0.009) * k;
          if (c.r > 0.001) fanActive.push(c);
        }
      }
    }
  }

  /* --- 膜面网格（双层 + 边缘封口 + 能量纹路） --- */

  const perim: number[] = [];
  for (let c = 0; c < COLS; c++) perim.push(c);
  for (let r = 1; r < ROWS; r++) perim.push(r * COLS + (COLS - 1));
  for (let c = COLS - 2; c >= 0; c--) perim.push((ROWS - 1) * COLS + c);
  for (let r = ROWS - 2; r >= 1; r--) perim.push(r * COLS);
  const capVerts = perim.length * 4;
  const veinVerts = VEIN_COUNT * ROWS * 2;
  const sideVerts = ROWS * COLS * 2 + capVerts + veinVerts;
  const totalVerts = sideVerts * 2;

  const mPos = new Float32Array(totalVerts * 3);
  const mWorld = new Float32Array(totalVerts * 3);
  const mCol = new Float32Array(totalVerts * 3);
  const mMat = new Float32Array(totalVerts * 4);
  const mUV = new Float32Array(totalVerts * 2);
  const mIdx: number[] = [];
  const clothShade = { ...SHADE.cloth, outline: 0 };
  const trimCol = new THREE.Color(PAL.trim);
  const cloakCol = new THREE.Color(PAL.cloak).lerp(new THREE.Color(PAL.cloakLight), 0.35);
  const liningCol = new THREE.Color(PAL.lining);
  // 纹路的底色取深一点的青绿：收纳时它只是布面上的一道青色条纹，展开后靠自发光亮起来
  const energyCol = new THREE.Color(PAL.energyDeep).lerp(new THREE.Color(PAL.energy), 0.5);

  for (let s = 0; s < 2; s++) {
    const base = s * sideVerts;
    writeClothPanelUV(mUV, wingRest[s], ROWS, COLS, base);
    const outerBase = base;
    const innerBase = base + ROWS * COLS;
    const capBase = innerBase + ROWS * COLS;
    const veinBase = capBase + capVerts;
    // 外层（森林绿；首尾两列是金色滚边）
    for (let r = 0; r < ROWS; r++) {
      for (let c = 0; c < COLS; c++) {
        const v = outerBase + r * COLS + c;
        const edge = c === 0 || c === COLS - 1;
        const col = edge ? trimCol : cloakCol;
        mCol[v * 3] = col.r;
        mCol[v * 3 + 1] = col.g;
        mCol[v * 3 + 2] = col.b;
        mMat[v * 4] = clothShade.spec ?? 0;
        mMat[v * 4 + 1] = clothShade.gloss ?? 0.3;
        mMat[v * 4 + 2] = 0;
        mMat[v * 4 + 3] = 0;
      }
    }
    // 内层（浅金内衬；首尾两列与外层一样是金色滚边，收纳时从侧面看不到一条突兀的米黄）
    for (let r = 0; r < ROWS; r++) {
      for (let c = 0; c < COLS; c++) {
        const v = innerBase + r * COLS + c;
        const col = c === 0 || c === COLS - 1 ? trimCol : liningCol;
        mCol[v * 3] = col.r;
        mCol[v * 3 + 1] = col.g;
        mCol[v * 3 + 2] = col.b;
        mMat[v * 4] = clothShade.spec ?? 0;
        mMat[v * 4 + 1] = clothShade.gloss ?? 0.3;
        mMat[v * 4 + 2] = 0;
        mMat[v * 4 + 3] = 0;
      }
    }
    // 面片
    for (let r = 0; r < ROWS - 1; r++) {
      for (let c = 0; c < COLS - 1; c++) {
        const p = outerBase + r * COLS + c;
        mIdx.push(p, p + COLS, p + 1, p + 1, p + COLS, p + COLS + 1);
        const q = innerBase + r * COLS + c;
        mIdx.push(q, q + 1, q + COLS, q + 1, q + COLS + 1, q + COLS);
      }
    }
    // 边缘封口（外层 ↔ 内层），金色滚边
    for (let k = 0; k < perim.length; k++) {
      const b = capBase + k * 4;
      const dst = [b, b + 1, b + 2, b + 3];
      for (let n = 0; n < 4; n++) {
        const v = dst[n];
        mCol[v * 3] = trimCol.r;
        mCol[v * 3 + 1] = trimCol.g;
        mCol[v * 3 + 2] = trimCol.b;
        mMat[v * 4] = 0.25;
        mMat[v * 4 + 1] = 0.5;
        mMat[v * 4 + 2] = 0;
        mMat[v * 4 + 3] = 0;
      }
      mIdx.push(b, b + 1, b + 2, b + 2, b + 1, b + 3);
    }
    // 沿肋的能量纹路（自发光，强度每帧更新）
    for (let i = 0; i < VEIN_COUNT; i++) {
      for (let r = 0; r < ROWS; r++) {
        const v = veinBase + (i * ROWS + r) * 2;
        for (let n = 0; n < 2; n++) {
          mCol[(v + n) * 3] = energyCol.r;
          mCol[(v + n) * 3 + 1] = energyCol.g;
          mCol[(v + n) * 3 + 2] = energyCol.b;
          mMat[(v + n) * 4] = 0.1;
          mMat[(v + n) * 4 + 1] = 0.6;
          mMat[(v + n) * 4 + 2] = 0;
          mMat[(v + n) * 4 + 3] = 0;
        }
      }
      // 与膜面同一格的两个三角形沿同一条对角线切开：条带正好与膜面共面（只高出 0.9 mm），
      // 褶皱陡的地方膜面才不会把条带盖住
      for (let r = 0; r < ROWS - 1; r++) {
        const a = veinBase + (i * ROWS + r) * 2;
        const b = veinBase + (i * ROWS + r + 1) * 2;
        // 左半（朝 c−1 一侧）：沿 a–(b+1) 切
        mIdx.push(a, a + 1, b + 1, a, b + 1, b);
        // 右半（朝 c+1 一侧）：沿 b–(a+1) 切
        mIdx.push(a, b, a + 1, b, b + 1, a + 1);
      }
    }
  }

  const membraneGeo = new THREE.BufferGeometry();
  membraneGeo.setAttribute('position', new THREE.BufferAttribute(mPos, 3));
  membraneGeo.setAttribute('color', new THREE.BufferAttribute(mCol, 3));
  membraneGeo.setAttribute('aMat', new THREE.BufferAttribute(mMat, 4));
  membraneGeo.setAttribute('uv', new THREE.BufferAttribute(mUV, 2));
  membraneGeo.setIndex(mIdx);
  const membrane = new THREE.Mesh(membraneGeo, mats.cloth);
  membrane.frustumCulled = false;
  membrane.castShadow = true;
  group.add(membrane);

  /* --- 支撑肋（合并成一个动态几何体） --- */

  const ribVerts = RIB_COUNT * 2 * (RIB_SEG * RIB_SIDES + 1);
  const rPos = new Float32Array(ribVerts * 3);
  const rWorld = new Float32Array(ribVerts * 3);
  const rCol = new Float32Array(ribVerts * 3);
  const rMat = new Float32Array(ribVerts * 4);
  const rIdx: number[] = [];
  const brassCol = new THREE.Color(PAL.brass);
  const brassLight = new THREE.Color(PAL.brassLight);
  for (let s = 0; s < 2; s++) {
    for (let i = 0; i < RIB_COUNT; i++) {
      const base = (s * RIB_COUNT + i) * (RIB_SEG * RIB_SIDES + 1);
      for (let k = 0; k < RIB_SEG; k++) {
        for (let j = 0; j < RIB_SIDES; j++) {
          const v = base + k * RIB_SIDES + j;
          const t = k / (RIB_SEG - 1);
          const c = brassCol.clone().lerp(brassLight, t * 0.5);
          rCol[v * 3] = c.r;
          rCol[v * 3 + 1] = c.g;
          rCol[v * 3 + 2] = c.b;
          rMat[v * 4] = SHADE.brass.spec ?? 0.9;
          rMat[v * 4 + 1] = SHADE.brass.gloss ?? 0.8;
          rMat[v * 4 + 2] = 0;
          rMat[v * 4 + 3] = 1;
        }
      }
      const tipV = base + RIB_SEG * RIB_SIDES;
      rCol[tipV * 3] = brassLight.r;
      rCol[tipV * 3 + 1] = brassLight.g;
      rCol[tipV * 3 + 2] = brassLight.b;
      rMat[tipV * 4] = SHADE.brass.spec ?? 0.9;
      rMat[tipV * 4 + 1] = SHADE.brass.gloss ?? 0.8;
      rMat[tipV * 4 + 2] = 0;
      rMat[tipV * 4 + 3] = 1;
      for (let k = 0; k < RIB_SEG - 1; k++) {
        for (let j = 0; j < RIB_SIDES; j++) {
          const a = base + k * RIB_SIDES + j;
          const a2 = base + k * RIB_SIDES + ((j + 1) % RIB_SIDES);
          const b = a + RIB_SIDES;
          const b2 = a2 + RIB_SIDES;
          rIdx.push(a, b, a2, a2, b, b2);
        }
      }
      for (let j = 0; j < RIB_SIDES; j++) {
        const a = base + (RIB_SEG - 1) * RIB_SIDES + j;
        const a2 = base + (RIB_SEG - 1) * RIB_SIDES + ((j + 1) % RIB_SIDES);
        rIdx.push(tipV, a, a2);
      }
    }
  }
  const ribGeo = new THREE.BufferGeometry();
  ribGeo.setAttribute('position', new THREE.BufferAttribute(rPos, 3));
  ribGeo.setAttribute('color', new THREE.BufferAttribute(rCol, 3));
  ribGeo.setAttribute('aMat', new THREE.BufferAttribute(rMat, 4));
  ribGeo.setIndex(rIdx);
  const ribMesh = new THREE.Mesh(ribGeo, mats.body);
  ribMesh.frustumCulled = false;
  ribMesh.castShadow = true;
  group.add(ribMesh);

  /* --- 背部垂片（双层 + 边缘封口） --- */

  // 垂片的外圈：上沿（藏在披肩下摆后面）、右側、下缘（带尖角）、左側
  const dPerim: number[] = [];
  const dTop: number[] = [];
  for (let c = 0; c < DRAPE_COLS; c++) {
    dPerim.push(c);
    dTop.push(1);
  }
  for (let r = 1; r < DRAPE_ROWS; r++) {
    dPerim.push(r * DRAPE_COLS + (DRAPE_COLS - 1));
    dTop.push(0);
  }
  for (let c = DRAPE_COLS - 2; c >= 0; c--) {
    dPerim.push((DRAPE_ROWS - 1) * DRAPE_COLS + c);
    dTop.push(0);
  }
  for (let r = DRAPE_ROWS - 2; r >= 1; r--) {
    dPerim.push(r * DRAPE_COLS);
    dTop.push(0);
  }
  const dCapVerts = dPerim.length * 4;
  const dLayer = DRAPE_ROWS * DRAPE_COLS;
  const dTotal = dLayer * 2 + dCapVerts;

  const dPos = new Float32Array(dTotal * 3);
  const dWorld = new Float32Array(dTotal * 3);
  const dCol = new Float32Array(dTotal * 3);
  const dMat = new Float32Array(dTotal * 4);
  const dIdx: number[] = [];
  const drapeGreen = new THREE.Color(PAL.cloak).lerp(new THREE.Color(PAL.cloakLight), 0.5);
  const drapeLining = new THREE.Color(PAL.lining);
  const drapeTrim = new THREE.Color(PAL.trim);
  const darkCol = new THREE.Color(PAL.cloakDark);
  const setCol = (v: number, c: THREE.Color): void => {
    dCol[v * 3] = c.r;
    dCol[v * 3 + 1] = c.g;
    dCol[v * 3 + 2] = c.b;
    dMat[v * 4] = clothShade.spec ?? 0;
    dMat[v * 4 + 1] = clothShade.gloss ?? 0.3;
    dMat[v * 4 + 2] = 0;
    dMat[v * 4 + 3] = 0;
  };
  for (let r = 0; r < DRAPE_ROWS; r++) {
    for (let c = 0; c < DRAPE_COLS; c++) {
      const i = r * DRAPE_COLS + c;
      // 外层：森林绿，下缘与两侧换成金色滚边；越往下越暗一点
      const edge = r === DRAPE_ROWS - 1 || c === 0 || c === DRAPE_COLS - 1;
      const shade = 0.86 + 0.1 * (r / (DRAPE_ROWS - 1));
      setCol(i, edge ? drapeTrim : drapeGreen.clone().multiplyScalar(shade));
      // 内层：浅金内衬
      setCol(dLayer + i, c === 0 || c === DRAPE_COLS - 1 ? drapeTrim : drapeLining);
    }
  }
  for (let r = 0; r < DRAPE_ROWS - 1; r++) {
    for (let c = 0; c < DRAPE_COLS - 1; c++) {
      const p = r * DRAPE_COLS + c;
      dIdx.push(p, p + DRAPE_COLS, p + 1, p + 1, p + DRAPE_COLS, p + DRAPE_COLS + 1);
      const q = dLayer + p;
      dIdx.push(q, q + 1, q + DRAPE_COLS, q + 1, q + DRAPE_COLS + 1, q + DRAPE_COLS);
    }
  }
  // 边缘封口：外层 ↔ 内层的一条窄面（下缘与两侧是金色，上沿是深绿）
  for (let k = 0; k < dPerim.length; k++) {
    const b = dLayer * 2 + k * 4;
    const col = dTop[k] ? darkCol : drapeTrim;
    setCol(b, col);
    setCol(b + 1, col);
    setCol(b + 2, col);
    setCol(b + 3, col);
    dIdx.push(b, b + 1, b + 2, b + 2, b + 1, b + 3);
  }
  const drapeGeo = new THREE.BufferGeometry();
  const dUV = new Float32Array(dTotal * 2);
  writeClothPanelUV(dUV, drapeRest, DRAPE_ROWS, DRAPE_COLS);
  drapeGeo.setAttribute('uv', new THREE.BufferAttribute(dUV, 2));
  drapeGeo.setAttribute('position', new THREE.BufferAttribute(dPos, 3));
  drapeGeo.setAttribute('color', new THREE.BufferAttribute(dCol, 3));
  drapeGeo.setAttribute('aMat', new THREE.BufferAttribute(dMat, 4));
  drapeGeo.setIndex(dIdx);
  const drapeMesh = new THREE.Mesh(drapeGeo, mats.cloth);
  drapeMesh.frustumCulled = false;
  drapeMesh.castShadow = true;
  group.add(drapeMesh);

  /* --- 垂片上的金色麦穗纹章（设定图背面中央） --- */

  /**
   * 纹章的顶点用垂片的（列, 行）坐标存：每帧按布料质点双线性插值，再朝背后抬起 1.2 mm。
   * 它跟着垂片一起摆动、收拢，不会浮在布面上，也不会在垂片被压向背板时穿出去。
   */
  const EMBLEM_H = 0.15;
  /** 纹章上端（穗尖）与下端（箭头）对应的 v。 */
  const EMBLEM_V0 = 0.4;
  const EMBLEM_V1 = 0.84;
  const emblemUV: number[] = [];
  const emblemIdx: number[] = [];
  {
    // 局部坐标（米）：ex 朝人物左侧，ey 向上；纹章高 0.15、宽约 0.09
    const polys: number[][][] = [
      // 茎
      [[-0.005, 0.018], [0.005, 0.018], [0.005, 0.092], [-0.005, 0.092]],
      // 顶端的穗尖
      [[0, 0.15], [-0.011, 0.114], [0, 0.088], [0.011, 0.114]],
      // 上层一对叶
      [[0.005, 0.054], [0.034, 0.088], [0.034, 0.104], [0.005, 0.07]],
      [[-0.005, 0.054], [-0.034, 0.088], [-0.034, 0.104], [-0.005, 0.07]],
      // 下层一对叶
      [[0.005, 0.024], [0.045, 0.066], [0.045, 0.084], [0.005, 0.042]],
      [[-0.005, 0.024], [-0.045, 0.066], [-0.045, 0.084], [-0.005, 0.042]],
      // 底部的箭头
      [[-0.018, 0.032], [0.018, 0.032], [0, 0]],
    ];
    // 把 (ex, ey) 换成垂片的（列, 行）：横向按静止形状的实际宽度反解 u（中心附近 x 对 u 不是线性的）
    const map = (ex: number, ey: number): void => {
      const v = EMBLEM_V1 - (ey / EMBLEM_H) * (EMBLEM_V1 - EMBLEM_V0);
      let lo = 0;
      let hi = 1;
      for (let n = 0; n < 24; n++) {
        const mid = (lo + hi) * 0.5;
        drapePoint(mid, v, 0, tmpLocal);
        if (tmpLocal.x < Math.abs(ex)) lo = mid;
        else hi = mid;
      }
      const u = (ex < 0 ? -1 : 1) * (lo + hi) * 0.5;
      emblemUV.push((u + 1) * 0.5 * (DRAPE_COLS - 1), v * (DRAPE_ROWS - 1));
    };
    for (const poly of polys) {
      const base = emblemUV.length / 2;
      for (const [ex, ey] of poly) map(ex, ey);
      for (let i = 1; i < poly.length - 1; i++) {
        const a = poly[0];
        const b = poly[i];
        const c = poly[i + 1];
        const area = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
        // 顺时针：法线朝 −z（背对人物）
        if (area > 0) emblemIdx.push(base, base + i + 1, base + i);
        else emblemIdx.push(base, base + i, base + i + 1);
      }
    }
  }
  const emblemCount = emblemUV.length / 2;
  const eWorld = new Float32Array(emblemCount * 3);
  const eCol = new Float32Array(emblemCount * 3);
  const eMat = new Float32Array(emblemCount * 4);
  const emblemCol = new THREE.Color(PAL.trim).lerp(new THREE.Color(PAL.trimLight), 0.35);
  for (let i = 0; i < emblemCount; i++) {
    eCol[i * 3] = emblemCol.r;
    eCol[i * 3 + 1] = emblemCol.g;
    eCol[i * 3 + 2] = emblemCol.b;
    eMat[i * 4] = 0.3;
    eMat[i * 4 + 1] = 0.55;
    eMat[i * 4 + 2] = 0;
    eMat[i * 4 + 3] = 0;
  }
  const emblemGeo = new THREE.BufferGeometry();
  emblemGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(emblemCount * 3), 3));
  emblemGeo.setAttribute('color', new THREE.BufferAttribute(eCol, 3));
  emblemGeo.setAttribute('aMat', new THREE.BufferAttribute(eMat, 4));
  emblemGeo.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(emblemCount * 2), 2));
  emblemGeo.setIndex(emblemIdx);
  const emblem = new THREE.Mesh(emblemGeo, mats.cloth);
  emblem.frustumCulled = false;
  group.add(emblem);

  /* --- 风能核心（宝石） --- */

  const gemGeo = lathe(
    [
      [0.001, -0.026],
      [0.017, -0.009],
      [0.018, 0.007],
      [0.001, 0.026],
    ],
    6,
  );
  const gemMat = new Float32Array(gemGeo.getAttribute('position').count * 4);
  const gemCol = new Float32Array(gemGeo.getAttribute('position').count * 3);
  const ec = new THREE.Color(PAL.energy);
  for (let i = 0; i < gemGeo.getAttribute('position').count; i++) {
    gemCol[i * 3] = ec.r;
    gemCol[i * 3 + 1] = ec.g;
    gemCol[i * 3 + 2] = ec.b;
    gemMat[i * 4] = 0.1;
    gemMat[i * 4 + 1] = 0.6;
    gemMat[i * 4 + 2] = 0;
    gemMat[i * 4 + 3] = 0;
  }
  gemGeo.setAttribute('color', new THREE.BufferAttribute(gemCol, 3));
  gemGeo.setAttribute('aMat', new THREE.BufferAttribute(gemMat, 4));
  const gem = new THREE.Mesh(gemGeo, mats.body);
  gem.matrixAutoUpdate = false;
  gem.frustumCulled = false;
  group.add(gem);
  const gemLocal = new THREE.Matrix4().makeTranslation(0, 0, -0.008);

  /* --- 每帧用的临时量 --- */

  let lastState: CloakState = {
    deploy: 0,
    bank: 0,
    dive: 0,
    spread: 0,
    updraft: 0,
    air: new THREE.Vector3(),
    time: 0,
  };

  /** 完全展开时的参数（用来算布料约束长度）。 */
  function deployedFrame(): Frame {
    const f: Frame = {
      angle: new Float32Array(RIB_COUNT),
      len: new Float32Array(RIB_COUNT),
      rootX: new Float32Array(RIB_COUNT),
      rootZ: new Float32Array(RIB_COUNT),
      camber: 0,
      scallop: 0,
      pleat: 0,
      wave: 0,
      phase: 0,
      tip: 0,
      bank: 0,
      tilt: 0,
      blend: 1,
      yokeLift: 0,
    };
    for (let i = 0; i < RIB_COUNT; i++) {
      f.angle[i] = RIBS[i].openAngle;
      f.len[i] = RIBS[i].openLen;
      f.rootX[i] = RIBS[i].openX;
      f.rootZ[i] = rootZAt(RIBS[i].openX);
    }
    f.camber = CAMBER;
    f.scallop = SCALLOP;
    return f;
  }

  /** 完全收纳时的参数（用来量收纳形状的约束长度）。 */
  function stowedFrame(): Frame {
    const f: Frame = {
      angle: new Float32Array(RIB_COUNT),
      len: new Float32Array(RIB_COUNT),
      rootX: new Float32Array(RIB_COUNT),
      rootZ: new Float32Array(RIB_COUNT),
      camber: 0,
      scallop: 0,
      pleat: 0,
      wave: 0,
      phase: 0,
      tip: 0,
      bank: 0,
      tilt: 0,
      blend: 0,
      yokeLift: 0,
    };
    const still: CloakState = { deploy: 0, bank: 0, dive: 0, spread: 0, updraft: 0, air: new THREE.Vector3(), time: 0 };
    paramsOf(still, f);
    return f;
  }

  /**
   * 肋根在局部坐标里的 z（跟着背板背面的弧度走）。
   *
   * 肋根只比躯干背面外推 0.012 m，而垂片盖在收拢的扇面束外包络之外（见 drapePoint），
   * 所以黄铜肋不会被画到垂片前面；它离斜绑在更外层的长杖也还有余量。
   */
  function rootZAt(x: number): number {
    backPoint(x, 1.4, 0.012, tmpWorld);
    return tmpWorld.z - YOKE_Z;
  }

  /**
   * 膜面解析目标：u ∈ [0, RIB_COUNT−1] 跨肋，v ∈ [0, 1] 沿肋。
   * 结果是 cloakYoke 的局部坐标。
   */
  function membranePoint(f: Frame, sgn: number, u: number, v: number, out: THREE.Vector3): void {
    const i = Math.min(RIB_COUNT - 2, Math.max(0, Math.floor(u)));
    const t = u - i;
    framePos(f, sgn, u, v, out);
    // 弧面（翼面绷紧后的自然曲面）+ 收纳时的锯齿褶皱 + 行波
    const camber = f.camber * Math.sin(Math.PI * t) * (0.25 + 0.75 * Math.sin(Math.PI * v));
    // 锯齿褶皱：收拢时肋与肋靠得很近，布面折成锯齿。肋列与肋间的中列鼓在后面
    // （黄铜肋骑在褶皱的脊上，从背面看得见），四分之一列折回底面。褶皱一律朝后，
    // 折叠的扇面整体待在垂片后面，不会从垂片前面穿出来。
    // 布料的约束长度是按这个解析形状量的（Cloth.setStowShape），所以褶皱不会被约束拉平。
    let pleat = 0;
    if (f.pleat > 0) {
      framePos(f, sgn, i, v, tmpA);
      framePos(f, sgn, i + 1, v, tmpB);
      const spacing = Math.hypot(tmpA.x - tmpB.x, tmpA.y - tmpB.y);
      const w = Math.sin(Math.PI * t * BAND * 0.5);
      pleat = PLEAT_K * spacing * f.pleat * (1 - w * w);
    }
    const wave = f.wave * (Math.sin(f.phase - u * 2.6) * v * v + f.tip * Math.sin(f.phase * 1.73 - u * 1.4 + 1.7) * v * v * v * v);
    out.z -= camber + pleat + wave;
  }

  /** 膜面的骨架形状（不含褶皱、弧面与行波）：肋的角度、长度、根部位置与后缘的扇贝形。 */
  function framePos(f: Frame, sgn: number, u: number, v: number, out: THREE.Vector3): void {
    const i = Math.min(RIB_COUNT - 2, Math.max(0, Math.floor(u)));
    const t = u - i;
    const ang = lerp(f.angle[i], f.angle[i + 1], t);
    const len = lerp(f.len[i], f.len[i + 1], t);
    const rx = lerp(f.rootX[i], f.rootX[i + 1], t);
    const rz = lerp(f.rootZ[i], f.rootZ[i + 1], t);
    // 后缘在肋尖之间呈扇贝形：肋与肋之间向内收
    const scal = -f.scallop * Math.sin(Math.PI * t) * smoothstep(0.66, 1, v);
    const L = len * (v + scal);
    // 侧倾：绕局部 z 轴（人物的前后轴）
    const ca = Math.cos(f.bank);
    const sa = Math.sin(f.bank);
    const dx = Math.sin(ang);
    const dy = -Math.cos(ang);
    const bx = dx * ca - dy * sa;
    const by = dx * sa + dy * ca;
    out.set(sgn * (rx + bx * L), by * L, rz - f.tilt * L);
  }

  /** 由状态推出某一帧的参数（只写 f，不碰骨骼）。 */
  function paramsOf(s: CloakState, f: Frame): void {
    const deploy = clamp(s.deploy, 0, 1);
    // 七个阶段（互相重叠）：核心 0.00–0.25 / 中央结构 0.10–0.45 /
    // 支撑展开 + 织物延展 0.28–0.85 / 绷紧 0.50–1.00
    const tYoke = smoothstep(0.1, 0.45, deploy);
    // 第 3 步（0.25–0.62）：两侧支撑结构先连续展开——黄铜肋转正并把伸缩长度伸长，
    // 此时扇面张角还小，织物仍旧是收拢的一束（肋从布套里抽出来）。
    const tLen = smoothstep(0.25, 0.62, deploy);
    // 第 4 步（0.45–0.88）：扇面张角与织物随后向左右延展，比肋长晚 0.2 deploy，
    // 约束长度也跟着从收纳形状过渡到展开形状（宽度方向的布料释放晚于肋长）。
    const tFan = smoothstep(0.45, 0.88, deploy);
    // 第 5 步（0.60–1.00）：翼面绷紧成自然曲面
    const tTaut = smoothstep(0.6, 1, deploy);

    const dive = clamp(s.dive, 0, 1);
    const spread = clamp(s.spread, 0, 1);
    const updraft = clamp(s.updraft, 0, 1);
    // 俯冲：扇面向后收拢（角度向平均角压缩并整体后掠）
    const narrow = 1 - 0.32 * dive;
    const sweep = 0.2 * dive;
    const openMean = (RIBS[0].openAngle + RIBS[RIB_COUNT - 1].openAngle) * 0.5;
    // 收纳时整把扇面是倒扣在背上的（绕 z 轴转过去，中心线朝外撇 STOW_CENTER），展开时转正——跟着肋长一起走（第 3 步）
    const rot = lerp(STOW_CENTER - openMean, 0, tLen);
    const lenScale = lerp(RIBS[0].stowLen / RIBS[0].openLen, 1, tLen);
    // 扇面张角与织物约束长度一起走（第 4 步），比肋长晚
    const gather = lerp(STOW_GATHER, 1, tFan);
    for (let i = 0; i < RIB_COUNT; i++) {
      const r = RIBS[i];
      let ang = openMean + rot + (r.openAngle - openMean) * gather;
      // 拉升：扇面再张开一点（前缘更平、后缘更垂）
      ang -= spread * 0.06 * ((i / (RIB_COUNT - 1)) * 2 - 1);
      ang = openMean + rot + (ang - (openMean + rot)) * narrow - sweep * tFan;
      f.angle[i] = ang;
      f.len[i] = r.openLen * lenScale * (1 + 0.05 * spread);
      f.rootX[i] = lerp(r.stowX, r.openX, tFan);
      f.rootZ[i] = rootZAt(f.rootX[i]);
    }
    f.blend = tFan;
    f.tilt = STOW_TILT * (1 - tLen);
    f.scallop = SCALLOP * smoothstep(0.42, 0.92, deploy);
    f.camber = CAMBER * smoothstep(0.5, 1, deploy) * (1 + 0.45 * updraft) * (1 - 0.25 * spread);
    f.pleat = 1 - smoothstep(0.3, 0.82, deploy);
    const airSpeed = s.air.length();
    f.wave = (0.004 + 0.016 * Math.min(1, airSpeed / 12)) * deploy * (0.35 + 0.65 * tTaut) + 0.012 * updraft;
    f.tip = 0.55 + 0.45 * Math.min(1, airSpeed / 10);
    f.phase = s.time * 5.4;
    f.bank = -clamp(s.bank, -1, 1) * 0.3;
    // 第 2 步（0.10–0.45）：中央结构向上抬起（绕胸骨的 x 轴后仰）
    f.yokeLift = tYoke;
  }

  /** 由状态推出这一帧的参数，同时驱动 cloakYoke 骨骼。 */
  function computeFrame(s: CloakState): void {
    paramsOf(s, frame);
    yoke.rotation.set(-0.14 * frame.yokeLift, 0, 0);
    yoke.updateMatrixWorld(true);
  }

  function pinOf(r: number, c: number, deploy: number): number {
    const isRib = c % BAND === 0;
    if (r === 0) return 1;
    if (isRib) return 1;
    const open = 0.62;
    const stow = r <= 1 ? 1 : 0.78;
    return lerp(stow, open, smoothstep(0.35, 0.78, deploy));
  }

  function writeMembrane(): void {
    const m = yoke.matrixWorld;
    zAxis.set(m.elements[8], m.elements[9], m.elements[10]).normalize();
    for (let s = 0; s < 2; s++) {
      const cloth = cloths[s];
      const base = s * sideVerts;
      const outerBase = base;
      const innerBase = base + ROWS * COLS;
      const capBase = innerBase + ROWS * COLS;
      const veinBase = capBase + capVerts;
      const pos = cloth.pos;
      // 外层 / 内层
      for (let r = 0; r < ROWS; r++) {
        for (let c = 0; c < COLS; c++) {
          const i = r * COLS + c;
          const k = i * 3;
          const x = pos[k];
          const y = pos[k + 1];
          const z = pos[k + 2];
          const vo = (outerBase + i) * 3;
          const vi = (innerBase + i) * 3;
          mWorld[vo] = x - zAxis.x * LAYER;
          mWorld[vo + 1] = y - zAxis.y * LAYER;
          mWorld[vo + 2] = z - zAxis.z * LAYER;
          mWorld[vi] = x + zAxis.x * LAYER;
          mWorld[vi + 1] = y + zAxis.y * LAYER;
          mWorld[vi + 2] = z + zAxis.z * LAYER;
        }
      }
      // 边缘封口
      for (let k = 0; k < perim.length; k++) {
        const k2 = (k + 1) % perim.length;
        const p = perim[k];
        const q = perim[k2];
        const b = capBase + k * 4;
        const po = (outerBase + p) * 3;
        const pi = (innerBase + p) * 3;
        const qo = (outerBase + q) * 3;
        const qi = (innerBase + q) * 3;
        const set = (v: number, src: number): void => {
          mWorld[v * 3] = mWorld[src];
          mWorld[v * 3 + 1] = mWorld[src + 1];
          mWorld[v * 3 + 2] = mWorld[src + 2];
        };
        set(b, po);
        set(b + 1, pi);
        set(b + 2, qo);
        set(b + 3, qi);
      }
      // 肋带中间的能量纹路：贴着膜面外表面的一条窄带。两侧的顶点从中间列朝相邻的谷底列
      // 走半个宽度——展开时膜面是平的，它就是一条平带；收纳时它顺着锯齿褶皱的斜面走，
      // 不会悬在褶皱脊上。根部扇面收得很紧，宽度被相邻列的距离限制住，自然收尖。
      for (let i = 0; i < VEIN_COUNT; i++) {
        const c = i * BAND + VEIN_COL;
        for (let r = 0; r < ROWS; r++) {
          const k = (r * COLS + c) * 3;
          const v = veinBase + (i * ROWS + r) * 2;
          const lift = LAYER + 0.0009;
          for (let n = 0; n < 2; n++) {
            const kn = n === 0 ? k - 3 : k + 3;
            const dx = pos[kn] - pos[k];
            const dy = pos[kn + 1] - pos[k + 1];
            const dz = pos[kn + 2] - pos[k + 2];
            const d = Math.hypot(dx, dy, dz);
            const w = d > 1e-6 ? Math.min(1, VEIN_HALF / d) : 0;
            mWorld[(v + n) * 3] = pos[k] + dx * w - zAxis.x * lift;
            mWorld[(v + n) * 3 + 1] = pos[k + 1] + dy * w - zAxis.y * lift;
            mWorld[(v + n) * 3 + 2] = pos[k + 2] + dz * w - zAxis.z * lift;
          }
        }
      }
    }
    writeWorldPositions(membrane, mWorld);
    membraneGeo.computeVertexNormals();
  }

  /** 把垂片的质点写进网格：外层朝外（−z），内层贴身（+z），边缘封口连起来。 */
  function writeDrape(): void {
    const m = chest.matrixWorld;
    zAxis.set(m.elements[8], m.elements[9], m.elements[10]).normalize();
    const pos = drapeCloth.pos;
    for (let i = 0; i < dLayer; i++) {
      const k = i * 3;
      const x = pos[k];
      const y = pos[k + 1];
      const z = pos[k + 2];
      const vo = i * 3;
      const vi = (dLayer + i) * 3;
      dWorld[vo] = x - zAxis.x * LAYER;
      dWorld[vo + 1] = y - zAxis.y * LAYER;
      dWorld[vo + 2] = z - zAxis.z * LAYER;
      dWorld[vi] = x + zAxis.x * LAYER;
      dWorld[vi + 1] = y + zAxis.y * LAYER;
      dWorld[vi + 2] = z + zAxis.z * LAYER;
    }
    // 边缘封口
    for (let k = 0; k < dPerim.length; k++) {
      const k2 = (k + 1) % dPerim.length;
      const p = dPerim[k];
      const q = dPerim[k2];
      const b = dLayer * 2 + k * 4;
      const po = p * 3;
      const pi = (dLayer + p) * 3;
      const qo = q * 3;
      const qi = (dLayer + q) * 3;
      const set = (v: number, src: number): void => {
        dWorld[v * 3] = dWorld[src];
        dWorld[v * 3 + 1] = dWorld[src + 1];
        dWorld[v * 3 + 2] = dWorld[src + 2];
      };
      set(b, po);
      set(b + 1, pi);
      set(b + 2, qo);
      set(b + 3, qi);
    }
    writeWorldPositions(drapeMesh, dWorld);
    drapeGeo.computeVertexNormals();
  }

  /** 把纹章的顶点按垂片质点插值写进网格（zAxis 必须是刚算过的胸骨 z 轴）。 */
  function writeEmblem(): void {
    const pos = drapeCloth.pos;
    const lift = LAYER + 0.0012;
    for (let i = 0; i < emblemCount; i++) {
      const c = emblemUV[i * 2];
      const r = emblemUV[i * 2 + 1];
      const c0 = Math.min(DRAPE_COLS - 2, Math.max(0, Math.floor(c)));
      const r0 = Math.min(DRAPE_ROWS - 2, Math.max(0, Math.floor(r)));
      const fc = c - c0;
      const fr = r - r0;
      const a = (r0 * DRAPE_COLS + c0) * 3;
      const b = a + 3;
      const d = a + DRAPE_COLS * 3;
      const e = d + 3;
      const w00 = (1 - fc) * (1 - fr);
      const w10 = fc * (1 - fr);
      const w01 = (1 - fc) * fr;
      const w11 = fc * fr;
      const k = i * 3;
      eWorld[k] = pos[a] * w00 + pos[b] * w10 + pos[d] * w01 + pos[e] * w11 - zAxis.x * lift;
      eWorld[k + 1] = pos[a + 1] * w00 + pos[b + 1] * w10 + pos[d + 1] * w01 + pos[e + 1] * w11 - zAxis.y * lift;
      eWorld[k + 2] = pos[a + 2] * w00 + pos[b + 2] * w10 + pos[d + 2] * w01 + pos[e + 2] * w11 - zAxis.z * lift;
    }
    writeWorldPositions(emblem, eWorld);
    emblemGeo.computeVertexNormals();
  }

  function writeRibs(): void {
    const m = yoke.matrixWorld;
    zAxis.set(m.elements[8], m.elements[9], m.elements[10]).normalize();
    for (let s = 0; s < 2; s++) {
      const sgn = s === 0 ? 1 : -1;
      for (let i = 0; i < RIB_COUNT; i++) {
        const base = (s * RIB_COUNT + i) * (RIB_SEG * RIB_SIDES + 1);
        // 折线：沿肋的解析形状，并向外（局部 −z）让开膜面；
        // 收纳时褶皱鼓在后面，肋要骑在褶皱外侧才看得见
        for (let k = 0; k < RIB_SEG; k++) {
          const v = k / (RIB_SEG - 1);
          membranePoint(frame, sgn, i, v, tmpLocal);
          ribPts[k].copy(tmpLocal).applyMatrix4(m).addScaledVector(zAxis, -(LAYER + 0.005));
        }
        for (let k = 0; k < RIB_SEG; k++) {
          const a = ribPts[Math.max(0, k - 1)];
          const b = ribPts[Math.min(RIB_SEG - 1, k + 1)];
          tan.subVectors(b, a);
          if (tan.lengthSq() < 1e-10) tan.set(0, 1, 0);
          tan.normalize();
          side.crossVectors(tan, zAxis);
          if (side.lengthSq() < 1e-8) side.set(1, 0, 0);
          side.normalize();
          up.crossVectors(side, tan).normalize();
          const t = k / (RIB_SEG - 1);
          const radius = ribRadius(t);
          for (let j = 0; j < RIB_SIDES; j++) {
            const ang = (j / RIB_SIDES) * Math.PI * 2;
            dir.copy(side).multiplyScalar(Math.cos(ang)).addScaledVector(up, Math.sin(ang));
            const v = base + k * RIB_SIDES + j;
            rWorld[v * 3] = ribPts[k].x + dir.x * radius;
            rWorld[v * 3 + 1] = ribPts[k].y + dir.y * radius;
            rWorld[v * 3 + 2] = ribPts[k].z + dir.z * radius;
          }
        }
        // 尖端收口
        const tipV = base + RIB_SEG * RIB_SIDES;
        const last = ribPts[RIB_SEG - 1];
        const prev = ribPts[RIB_SEG - 2];
        tan.subVectors(last, prev).normalize();
        rWorld[tipV * 3] = last.x + tan.x * 0.003;
        rWorld[tipV * 3 + 1] = last.y + tan.y * 0.003;
        rWorld[tipV * 3 + 2] = last.z + tan.z * 0.003;
      }
    }
    writeWorldPositions(ribMesh, rWorld);
    ribGeo.computeVertexNormals();
  }

  function updateGem(deploy: number): void {
    group.updateWorldMatrix(true, false);
    invGroup.copy(group.matrixWorld).invert();
    gem.matrix.copy(invGroup).multiply(yoke.matrixWorld).multiply(gemLocal);
    gem.matrixWorldNeedsUpdate = true;
    const glow = 0.15 + 3.1 * smoothstep(0, 0.25, deploy);
    const attr = gemGeo.getAttribute('aMat') as THREE.BufferAttribute;
    const arr = attr.array as Float32Array;
    for (let i = 0; i < arr.length; i += 4) arr[i + 2] = glow;
    attr.needsUpdate = true;
  }

  function updateVeins(deploy: number, s: CloakState): void {
    const flying = smoothstep(0.35, 0.9, deploy);
    const glow = 0.25 + 0.85 * flying + 0.2 * clamp(s.updraft, 0, 1) + 0.15 * Math.min(1, s.air.length() / 12) * flying;
    const attr = membraneGeo.getAttribute('aMat') as THREE.BufferAttribute;
    const arr = attr.array as Float32Array;
    for (let sIdx = 0; sIdx < 2; sIdx++) {
      const veinBase = sIdx * sideVerts + ROWS * COLS * 2 + capVerts;
      for (let i = 0; i < VEIN_COUNT * ROWS * 2; i++) {
        arr[(veinBase + i) * 4 + 2] = glow;
      }
    }
    attr.needsUpdate = true;
  }

  /**
   * 垂片：上沿钉死在披肩下摆上，其余只靠重力、风、惯性与阻尼摆动，
   * 展开时被翼根压向背板（纵向压缩、横向收窄）。
   */
  function updateDrape(dt: number, s: CloakState, deploy: number, extra?: readonly Capsule[]): void {
    const tuck = smoothstep(0.2, 0.8, deploy);
    drapeCloth.setScale(lerp(1, 1 - DRAPE_TUCK, tuck));
    for (let r = 0; r < DRAPE_ROWS; r++) {
      for (let c = 0; c < DRAPE_COLS; c++) {
        const i = r * DRAPE_COLS + c;
        drapePoint((c / (DRAPE_COLS - 1)) * 2 - 1, r / (DRAPE_ROWS - 1), tuck, tmpLocal);
        tmpWorld.copy(tmpLocal).sub(CHEST_ORIGIN).applyMatrix4(chest.matrixWorld);
        drapeCloth.setTarget(i, tmpWorld.x, tmpWorld.y, tmpWorld.z);
        drapeCloth.setPin(i, r === 0 ? 1 : 0.1);
      }
    }
    bodyCapsules(rig, drapeCaps);
    for (const c of fanActive) drapeCaps.push(c);
    if (extra) for (const c of extra) drapeCaps.push(c);
    drapeCloth.step(dt, s.air, drapeCaps);
  }

  function update(dt: number, s: CloakState, extra?: readonly Capsule[]): void {
    lastState = s;
    computeFrame(s);
    const deploy = clamp(s.deploy, 0, 1);
    updateFanCapsules(deploy);
    // 布料约束长度随展开程度恢复
    for (let sIdx = 0; sIdx < 2; sIdx++) {
      const cloth = cloths[sIdx];
      const sgn = sIdx === 0 ? 1 : -1;
      cloth.setBlend(frame.blend);
      for (let r = 0; r < ROWS; r++) {
        for (let c = 0; c < COLS; c++) {
          const i = r * COLS + c;
          membranePoint(frame, sgn, c / BAND, r / (ROWS - 1), tmpLocal);
          tmpWorld.copy(tmpLocal).applyMatrix4(yoke.matrixWorld);
          cloth.setTarget(i, tmpWorld.x, tmpWorld.y, tmpWorld.z);
          cloth.setPin(i, pinOf(r, c, deploy));
        }
      }
      cloth.step(dt, s.air);
    }
    updateDrape(dt, s, deploy, extra);
    writeMembrane();
    writeRibs();
    writeDrape();
    writeEmblem();
    updateGem(deploy);
    updateVeins(deploy, s);
  }

  function reset(): void {
    computeFrame(lastState);
    updateFanCapsules(clamp(lastState.deploy, 0, 1));
    for (let sIdx = 0; sIdx < 2; sIdx++) {
      const cloth = cloths[sIdx];
      const sgn = sIdx === 0 ? 1 : -1;
      for (let r = 0; r < ROWS; r++) {
        for (let c = 0; c < COLS; c++) {
          const i = r * COLS + c;
          membranePoint(frame, sgn, c / BAND, r / (ROWS - 1), tmpLocal);
          tmpWorld.copy(tmpLocal).applyMatrix4(yoke.matrixWorld);
          cloth.setPos(i, tmpWorld.x, tmpWorld.y, tmpWorld.z);
          cloth.setTarget(i, tmpWorld.x, tmpWorld.y, tmpWorld.z);
        }
      }
    }
    // 垂片也贴回目标形状
    {
      const tuck = smoothstep(0.2, 0.8, clamp(lastState.deploy, 0, 1));
      drapeCloth.setScale(lerp(1, 1 - DRAPE_TUCK, tuck));
      for (let r = 0; r < DRAPE_ROWS; r++) {
        for (let c = 0; c < DRAPE_COLS; c++) {
          const i = r * DRAPE_COLS + c;
          drapePoint((c / (DRAPE_COLS - 1)) * 2 - 1, r / (DRAPE_ROWS - 1), tuck, tmpLocal);
          tmpWorld.copy(tmpLocal).sub(CHEST_ORIGIN).applyMatrix4(chest.matrixWorld);
          drapeCloth.setPos(i, tmpWorld.x, tmpWorld.y, tmpWorld.z);
          drapeCloth.setTarget(i, tmpWorld.x, tmpWorld.y, tmpWorld.z);
          drapeCloth.setPin(i, r === 0 ? 1 : 0.1);
        }
      }
    }
    writeMembrane();
    writeRibs();
    writeDrape();
    writeEmblem();
    updateGem(clamp(lastState.deploy, 0, 1));
    updateVeins(clamp(lastState.deploy, 0, 1), lastState);
  }

  // 初始化：把布料贴到收纳形状
  rig.root.updateMatrixWorld(true);
  computeFrame(lastState);
  reset();

  return {
    group,
    capsules: fanActive,
    update,
    reset,
  };
}
