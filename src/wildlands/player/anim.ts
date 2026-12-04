import * as THREE from 'three';
import { TAU, angleDelta, clamp, damp, lerp, smoothstep } from '../core/math';
import type { EquipmentKind } from '../types';
import type { Rig } from './rig';

/**
 * 主角 Aren Vale 的动画系统。
 *
 * 一套统一的状态机：每个状态算出一个目标姿势（Pose），当前姿势按指数阻尼向它靠拢，
 * 所以状态切换是连续的混合而不是硬切；攻击、交互、持火把这些叠加在基础姿势之上。
 *
 * 腿全程走两节 IK：目标脚踝位置在骨盆局部空间里给出，站立与步态时由「落脚点」反算，
 * 所以脚掌钉得住、不打滑；地面高度查询再把脚贴合到坡地，够不着时压低骨盆。
 * 步态的步幅由「速度 × 支撑时间」决定，支撑脚相对身体以恒定速度后移，脚底不会滑。
 * 斗篷展开程度、倾斜、俯冲、拉升、上升气流，以及长杖的抽出 / 伸展 / 出刃，也都是这里推导出来的信号。
 */

export type AnimState = 'idle' | 'walk' | 'run' | 'jump' | 'fall' | 'climb' | 'swim' | 'glide' | 'attack' | 'dead' | 'interact';

export interface AnimInput {
  state: AnimState;
  /** 是否站在地面上（攻击、交互时决定下半身用步态还是空中姿势）。 */
  grounded: boolean;
  /** 水平速度 m/s。 */
  speed: number;
  /** 垂直速度 m/s。 */
  vy: number;
  time: number;
  /** 攻击进度 0..1。 */
  attackT: number;
  /** 连击序号 0..2。 */
  combo: number;
  /** 攀爬 / 游泳的周期相位。 */
  phase: number;
  exhausted: boolean;
  /** 是否正在翻上平台（攀爬到顶后的撑起动作）。 */
  mantle?: boolean;
  /** 攀爬时根节点到壁面的水平距离（胸口高度处，米）与壁面法线的竖直分量（>0 后仰、<0 前倾）。 */
  wallDist?: number;
  wallNy?: number;
  /** 根节点朝向（弧度）。 */
  yaw: number;
  /** 根节点世界坐标。 */
  origin: THREE.Vector3;
  equipment: EquipmentKind;
  /** 地面高度查询（世界空间）；不给就不做脚部地形贴合。 */
  groundAt?: (x: number, z: number) => number;
}

export interface AnimSignals {
  /** 斗篷展开进度 0..1（线性，斗篷模块自己分阶段）。 */
  deploy: number;
  /** 倾斜 −1..1（+ 左转）。 */
  bank: number;
  /** 俯冲 0..1。 */
  dive: number;
  /** 拉升 0..1。 */
  spread: number;
  /** 上升气流 0..1。 */
  updraft: number;
  /** 长杖：0 在背上，1 在手里。 */
  staffIn: number;
  /** 长杖：0 折叠，1 伸展。 */
  staffFold: number;
  /** 长杖：0 杖形态，1 出刃。 */
  staffBlade: number;
  /** 挥击时长杖的指向（身体空间单位向量，+z 为前、+x 为左、+y 为上）。 */
  staffDir: V3;
  /** 挥击时长杖刃宽的方向（身体空间单位向量，与 staffDir 垂直）。 */
  staffEdge: V3;
  /** 长杖指向由挥击动作接管的程度 0..1（0 = 跟随手的朝向）。 */
  staffAim: number;
  /** 视觉朝向相对逻辑朝向的滞后（弧度），加到角色内层节点上。 */
  yawLag: number;
  /** 发生传送之后的第一帧为 true：布料要重置。 */
  teleported: boolean;
}

type Mode = 'ground' | 'air' | 'glide' | 'climb' | 'swim' | 'dead';
type V3 = THREE.Vector3;

const HIP_Y = 0.98;
const ANKLE_Y = 0.085;
const THIGH = 0.43;
const SHIN = 0.415;
const UPPER_ARM = 0.28;
const FORE_ARM = 0.26;
const MAX_REACH = THIGH + SHIN - 0.008;
const HIP_OFFSET_Y = -0.05;

/* ---------------- 姿势 ---------------- */

export interface Pose {
  /** 骨盆相对静止位置的偏移（米）。 */
  hip: V3;
  /** 骨盆旋转：x 前倾、y 左转、z 右倾。 */
  hipR: V3;
  spine: V3;
  chest: V3;
  neck: V3;
  head: V3;
  clavL: V3;
  clavR: V3;
  /** 上臂：x 前摆为负、后摆为正；y 扭转；z 外展（左正右负）。 */
  armL: V3;
  armR: V3;
  /** 前臂：x 屈肘（负）。 */
  foreL: V3;
  foreR: V3;
  handL: V3;
  handR: V3;
  curlL: number;
  curlR: number;
  /** 脚踝目标（骨盆局部空间）。 */
  footL: V3;
  footR: V3;
  /** 脚掌俯仰（正 = 脚尖向下）。 */
  pitchL: number;
  pitchR: number;
  /** 脚尖朝向（相对身体）。 */
  yawL: number;
  yawR: number;
  /** 脚趾弯曲。 */
  toeL: number;
  toeR: number;
  /** 膝盖朝向偏移。 */
  kneeL: number;
  kneeR: number;
  /** 手部 IK 权重（攀爬时手贴墙面），以及目标（身体空间）。 */
  armIK: number;
  reachL: V3;
  reachR: V3;
}

const VEC_KEYS = ['hip', 'hipR', 'spine', 'chest', 'neck', 'head', 'clavL', 'clavR', 'armL', 'armR', 'foreL', 'foreR', 'handL', 'handR', 'footL', 'footR', 'reachL', 'reachR'] as const;
const NUM_KEYS = ['curlL', 'curlR', 'pitchL', 'pitchR', 'yawL', 'yawR', 'toeL', 'toeR', 'kneeL', 'kneeR', 'armIK'] as const;

const v3 = (x = 0, y = 0, z = 0): V3 => new THREE.Vector3(x, y, z);

function makePose(): Pose {
  const p: Pose = {
    hip: v3(),
    hipR: v3(),
    spine: v3(),
    chest: v3(),
    neck: v3(),
    head: v3(),
    clavL: v3(),
    clavR: v3(),
    armL: v3(),
    armR: v3(),
    foreL: v3(),
    foreR: v3(),
    handL: v3(),
    handR: v3(),
    curlL: 0.3,
    curlR: 0.3,
    footL: v3(0.092, ANKLE_Y - HIP_Y, 0),
    footR: v3(-0.092, ANKLE_Y - HIP_Y, 0),
    pitchL: 0,
    pitchR: 0,
    yawL: 0,
    yawR: 0,
    toeL: 0,
    toeR: 0,
    kneeL: 0,
    kneeR: 0,
    armIK: 0,
    reachL: v3(0.2, 1.6, 0.36),
    reachR: v3(-0.2, 1.6, 0.36),
  };
  return p;
}

function zeroPose(p: Pose): void {
  p.hip.set(0, 0, 0);
  p.hipR.set(0, 0, 0);
  p.spine.set(0, 0, 0);
  p.chest.set(0, 0, 0);
  p.neck.set(0, 0, 0);
  p.head.set(0, 0, 0);
  p.clavL.set(0, 0, 0);
  p.clavR.set(0, 0, 0);
  // 放松的手臂：略外张、肘微屈
  p.armL.set(0.05, 0, 0.13);
  p.armR.set(0.05, 0, -0.13);
  p.foreL.set(-0.2, 0, 0);
  p.foreR.set(-0.2, 0, 0);
  p.handL.set(0, 0, 0);
  p.handR.set(0, 0, 0);
  p.curlL = 0.3;
  p.curlR = 0.3;
  p.footL.set(0.092, ANKLE_Y - HIP_Y, 0);
  p.footR.set(-0.092, ANKLE_Y - HIP_Y, 0);
  p.pitchL = p.pitchR = 0;
  p.yawL = p.yawR = 0;
  p.toeL = p.toeR = 0;
  p.kneeL = p.kneeR = 0;
  p.armIK = 0;
  p.reachL.set(0.2, 1.6, 0.36);
  p.reachR.set(-0.2, 1.6, 0.36);
}

/** dst = lerp(dst, src, t) */
function lerpPose(dst: Pose, src: Pose, t: number): void {
  for (const k of VEC_KEYS) dst[k].lerp(src[k], t);
  for (const k of NUM_KEYS) dst[k] = lerp(dst[k], src[k], t);
}

/** 把 src 的上半身（躯干、手臂、手指）按权重混入 dst；腿不动。 */
function lerpUpper(dst: Pose, src: Pose, t: number): void {
  dst.hip.lerp(src.hip, t);
  dst.hipR.lerp(src.hipR, t);
  dst.spine.lerp(src.spine, t);
  dst.chest.lerp(src.chest, t);
  dst.clavL.lerp(src.clavL, t);
  dst.clavR.lerp(src.clavR, t);
  dst.armL.lerp(src.armL, t);
  dst.armR.lerp(src.armR, t);
  dst.foreL.lerp(src.foreL, t);
  dst.foreR.lerp(src.foreR, t);
  dst.handL.lerp(src.handL, t);
  dst.handR.lerp(src.handR, t);
  dst.curlL = lerp(dst.curlL, src.curlL, t);
  dst.curlR = lerp(dst.curlR, src.curlR, t);
}

/** 把 src 的上半身（躯干、手臂、手指）复制到 dst。 */
function copyUpper(dst: Pose, src: Pose): void {
  dst.hip.copy(src.hip);
  dst.hipR.copy(src.hipR);
  dst.spine.copy(src.spine);
  dst.chest.copy(src.chest);
  dst.clavL.copy(src.clavL);
  dst.clavR.copy(src.clavR);
  dst.armL.copy(src.armL);
  dst.armR.copy(src.armR);
  dst.foreL.copy(src.foreL);
  dst.foreR.copy(src.foreR);
  dst.handL.copy(src.handL);
  dst.handR.copy(src.handR);
  dst.curlL = src.curlL;
  dst.curlR = src.curlR;
}

/* ---------------- 步态参数 ---------------- */

function table(v: number, pts: ReadonlyArray<readonly [number, number]>): number {
  if (v <= pts[0][0]) return pts[0][1];
  for (let i = 1; i < pts.length; i++) {
    if (v <= pts[i][0]) {
      const a = pts[i - 1];
      const b = pts[i];
      return lerp(a[1], b[1], (v - a[0]) / (b[0] - a[0]));
    }
  }
  return pts[pts.length - 1][1];
}

/** 一个完整步态周期（两步）的时长（秒）。 */
const T_CYCLE: ReadonlyArray<readonly [number, number]> = [[0.5, 1.05], [2.0, 0.88], [3.4, 0.66], [5.0, 0.64], [6.6, 0.62]];
/** 单脚支撑（触地）时长（秒）。支撑距离 = 速度 × 这个时间，所以脚底不打滑。 */
const CONTACT: ReadonlyArray<readonly [number, number]> = [[0.5, 0.75], [2.0, 0.42], [3.4, 0.26], [5.0, 0.17], [6.6, 0.13]];
/** 落地瞬间脚在身体前方的比例（其余在身后）。 */
const AHEAD: ReadonlyArray<readonly [number, number]> = [[0.5, 0.5], [2.0, 0.45], [3.4, 0.42], [6.6, 0.36]];
/**
 * 走 → 跑的混合系数。游戏的步行速度是 3.4 m/s（已经很快），所以「跑」的姿势必须从步行速度之上才开始混入，
 * 否则走路时手臂与躯干会带上跑姿。
 */
const runBlend = (v: number): number => smoothstep(3.7, 5.4, v);

/** 站立时两脚的落脚点（身体空间）与脚尖朝向。 */
const STANCE: ReadonlyArray<{ x: number; z: number; yaw: number }> = [
  { x: 0.105, z: 0.025, yaw: 0.14 },
  { x: -0.105, z: -0.02, yaw: -0.16 },
];

interface Foot {
  x: number;
  y: number;
  z: number;
  pitch: number;
  toe: number;
  yaw: number;
  stance: boolean;
  /** 地形相对根节点的高度差。 */
  dy: number;
  /** 沿前进方向的地形坡度（换算成脚掌俯仰）。 */
  slope: number;
  /** 承重程度（0..1）：支撑前中段为 1，蹬离阶段渐减到 0，摆动期为 0。骨盆下沉只按承重的脚计算。 */
  load: number;
}

const makeFoot = (): Foot => ({ x: 0, y: ANKLE_Y, z: 0, pitch: 0, toe: 0, yaw: 0, stance: true, dy: 0, slope: 0, load: 1 });

/** 踝关节到脚跟、到前脚掌的偏移（脚掌局部）。 */
const HEEL_Z = -0.055;
const BALL_Y = 0.03;
const BALL_Z = 0.13;

/**
 * 步态中一只脚在一个周期里的轨迹（身体空间，原点 = 根节点在地面的投影）。
 * 支撑期：接触点以身体速度匀速后移；脚跟着地 → 全脚掌 → 脚跟抬起（绕前脚掌转）→ 蹬离。
 * 摆动期：脚跟先向上收起，再向前摆出，最后脚跟着地。
 */
function gaitFoot(out: Foot, side: 1 | -1, ph: number, v: number): void {
  const T = table(v, T_CYCLE);
  const tau = table(v, CONTACT);
  const d = clamp(tau / T, 0.15, 0.85);
  const S = v * tau;
  const ahead = table(v, AHEAD);
  const run = runBlend(v);
  const sprint = smoothstep(5.6, 6.6, v);
  const pStrike = lerp(-0.3, -0.12, run);
  const pOff = lerp(0.7, 0.95, run);
  const lift = lerp(0.09, 0.2, run) + sprint * 0.07;
  out.x = side * lerp(0.098, 0.072, run);
  out.yaw = 0;
  out.dy = 0;
  out.slope = 0;
  const f = ph - Math.floor(ph);
  if (f < d) {
    const u = f / d;
    const zc = S * (ahead - u);
    let pitch = 0;
    if (u < 0.2) pitch = pStrike * (1 - u / 0.2);
    else if (u > 0.45) pitch = pOff * Math.pow(smoothstep(0.45, 1, u), 1.25);
    const c = Math.cos(pitch);
    const s = Math.sin(pitch);
    out.stance = true;
    out.load = 1 - smoothstep(0.7, 1, u);
    out.pitch = pitch;
    out.toe = -Math.max(0, pitch) * 0.9;
    if (pitch < 0) {
      // 绕脚跟转：脚尖抬起时踝关节升高（力臂是踝到脚跟的水平距离）
      out.y = ANKLE_Y * c + HEEL_Z * s;
      out.z = zc + HEEL_Z + (ANKLE_Y * s - HEEL_Z * c);
    } else {
      // 绕前脚掌转：脚跟抬起时踝关节升高
      out.y = BALL_Y + (ANKLE_Y - BALL_Y) * c + BALL_Z * s;
      out.z = zc + BALL_Z + ((ANKLE_Y - BALL_Y) * s - BALL_Z * c);
    }
  } else {
    const s = (f - d) / (1 - d);
    const c0 = Math.cos(pOff);
    const s0 = Math.sin(pOff);
    const y0 = BALL_Y + (ANKLE_Y - BALL_Y) * c0 + BALL_Z * s0;
    const z0 = S * (ahead - 1) + BALL_Z + ((ANKLE_Y - BALL_Y) * s0 - BALL_Z * c0);
    const c1 = Math.cos(pStrike);
    const s1 = Math.sin(pStrike);
    const y1 = ANKLE_Y * c1 + HEEL_Z * s1;
    const z1 = S * ahead + HEEL_Z + (ANKLE_Y * s1 - HEEL_Z * c1);
    const e = s * s * (3 - 2 * s);
    out.stance = false;
    out.load = 0;
    out.z = lerp(z0, z1, e);
    out.y = lerp(y0, y1, s) + lift * Math.sin(Math.PI * Math.pow(s, 0.8));
    const pMid = lerp(0.7, 1.25, run);
    out.pitch = s < 0.35 ? lerp(pOff, pMid, smoothstep(0, 0.35, s)) : lerp(pMid, pStrike, smoothstep(0.35, 1, s));
    out.toe = s < 0.3 ? -out.pitch * 0.6 * (1 - s / 0.3) : 0;
  }
}

/* ---------------- 两节 IK ---------------- */

const _d = v3();
const _p = v3();
const _k = v3();
const _y = v3();
const _x = v3();
const _z = v3();
const _t2 = v3();
const _m = new THREE.Matrix4();

/** 由「骨骼 +y 轴」和参考方向构造朝向：静止姿态下骨骼沿 -y 指向子关节，+z 是正面。 */
function basisQuat(out: THREE.Quaternion, yAxis: V3, ref: V3, front: 1 | -1): void {
  _z.copy(ref).addScaledVector(yAxis, -ref.dot(yAxis));
  if (_z.lengthSq() < 1e-8) {
    _z.set(0, 0, 1).addScaledVector(yAxis, -yAxis.z);
    if (_z.lengthSq() < 1e-8) _z.set(1, 0, 0);
  }
  _z.normalize().multiplyScalar(front);
  _x.crossVectors(yAxis, _z).normalize();
  _m.makeBasis(_x, yAxis, _z);
  out.setFromRotationMatrix(_m);
}

/**
 * 两节 IK。a 根关节、t 目标、pole 关节弯向的一侧；q1 / q2 输出上节与下节的朝向。
 * front = 1：骨骼正面朝向极向量一侧（腿，膝盖朝前）；-1：背面朝向极向量（手臂，手肘朝后）。
 * 目标够不着时沿连线截断，不会把骨骼拉长。
 */
function solveTwoBone(a: V3, t: V3, l1: number, l2: number, pole: V3, front: 1 | -1, q1: THREE.Quaternion, q2: THREE.Quaternion): void {
  _d.subVectors(t, a);
  let dist = _d.length();
  if (dist < 1e-5) {
    _d.set(0, -1, 0);
    dist = 1e-5;
  } else _d.divideScalar(dist);
  dist = clamp(dist, Math.abs(l1 - l2) + 0.01, l1 + l2 - 0.002);
  const cosA = clamp((l1 * l1 + dist * dist - l2 * l2) / (2 * l1 * dist), -1, 1);
  const sinA = Math.sqrt(1 - cosA * cosA);
  _p.copy(pole).addScaledVector(_d, -pole.dot(_d));
  if (_p.lengthSq() < 1e-8) {
    _p.set(0, 0, 1).addScaledVector(_d, -_d.z);
    if (_p.lengthSq() < 1e-8) _p.set(1, 0, 0);
  }
  _p.normalize();
  _k.copy(a).addScaledVector(_d, l1 * cosA).addScaledVector(_p, l1 * sinA);
  basisQuat(q1, _y.subVectors(a, _k).normalize(), _p, front);
  _t2.copy(a).addScaledVector(_d, dist);
  basisQuat(q2, _y.subVectors(_k, _t2).normalize(), _p, front);
}

/* ---------------- 动画器 ---------------- */

interface Plant {
  x: number;
  z: number;
  yaw: number;
  stepping: boolean;
  t: number;
  dur: number;
  h: number;
  fx: number;
  fz: number;
  fyaw: number;
  lift: number;
}

const _a = v3();
const _b = v3();
const _pole = v3();
const _hp = v3();
const _hq = new THREE.Quaternion();
const _hqInv = new THREE.Quaternion();
const _q1 = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _q3 = new THREE.Quaternion();
const _pq = new THREE.Quaternion();
const _e = new THREE.Euler();

export class Animator {
  readonly signals: AnimSignals = { deploy: 0, bank: 0, dive: 0, spread: 0, updraft: 0, staffIn: 0, staffFold: 0, staffBlade: 0, staffDir: v3(0, 0, 1), staffEdge: v3(1, 0, 0), staffAim: 0, yawLag: 0, teleported: false };

  private readonly cur = makePose();
  private readonly tgt = makePose();
  private readonly alt = makePose();
  private readonly over = makePose();
  private readonly fL = makeFoot();
  private readonly fR = makeFoot();
  private readonly plants: Plant[] = [0, 1].map(() => ({ x: 0, z: 0, yaw: 0, stepping: false, t: 0, dur: 0.2, h: 0.05, fx: 0, fz: 0, fyaw: 0, lift: 0 }));
  private readonly b: Record<string, THREE.Bone>;
  private mode: Mode = 'ground';
  private modeTime = 0;
  private started = false;
  private forceGlider = false;

  private gaitPhase = 0;
  private move = 0;
  private speedS = 0;
  private accel = 0;
  private airTime = 0;
  private prevVy = 0;
  private planted = true;
  private landT = 9;
  private landDur = 0.3;
  private landDepth = 0.05;
  private mantleT = 9;
  /** 翻上平台动作的权重（0..1）。 */
  private mantleW = 0;
  /** 攀爬时手掌随壁面坡度的俯仰（弧度）。 */
  private wallTilt = 0;
  private idleT = 0;
  private fidget: 0 | 1 | 2 = 0;
  private fidgetT = 0;
  private nextFidget = 9;
  private lookYaw = 0;
  private lookTarget = 0;
  private lookTimer = 2;
  private lookPitch = 0;
  private blinkT = 9;
  private nextBlink = 2;
  private blinkDur = 0.16;
  private visYaw = 0;
  private prevYaw = 0;
  private yawRate = 0;
  /** 大角度转身的权重（0..1）：转身时屈膝压低重心、躯干略前倾，转过去后回弹。 */
  private turnW = 0;
  private readonly prevOrigin = v3();
  private attackActive = false;
  private sinceAttack = 9;
  private lastCombo = 0;
  private readyW = 0;
  private interactT = 9;
  private exhausted = false;

  constructor(
    private readonly rig: Rig,
    private readonly body: THREE.Object3D,
  ) {
    const names = ['hips', 'spine', 'chest', 'neck', 'head', 'clavL', 'clavR', 'upperArmL', 'foreArmL', 'handL', 'fingersL', 'thumbL', 'upperArmR', 'foreArmR', 'handR', 'fingersR', 'thumbR', 'thighL', 'shinL', 'footL', 'toeL', 'thighR', 'shinR', 'footR', 'toeR', 'eyeL', 'eyeR', 'lidL', 'lidR', 'browL', 'browR'];
    this.b = {};
    for (const n of names) this.b[n] = rig.bone(n);
  }

  /** 滑翔伞展开（保留旧接口）：强制展开或收拢。 */
  setGlider(open: number): void {
    this.forceGlider = open > 0.5;
  }

  /** 把所有平滑量贴回当前输入（传送、复活之后）。 */
  reset(): void {
    this.started = false;
  }

  private modeOf(i: AnimInput): Mode {
    switch (i.state) {
      case 'idle':
      case 'walk':
      case 'run':
        return 'ground';
      case 'jump':
      case 'fall':
        return 'air';
      case 'glide':
        return 'glide';
      case 'climb':
        return 'climb';
      case 'swim':
        return 'swim';
      case 'dead':
        return 'dead';
      case 'attack':
      case 'interact':
        return i.grounded ? 'ground' : 'air';
    }
  }

  update(dtRaw: number, input: AnimInput): void {
    const dt = clamp(dtRaw, 1e-4, 0.05);
    const s = this.signals;
    const mode = this.modeOf(input);
    const jumped = input.origin.distanceToSquared(this.prevOrigin) > 9;
    if (!this.started || jumped) {
      this.started = true;
      this.visYaw = input.yaw;
      this.prevYaw = input.yaw;
      this.yawRate = 0;
      this.speedS = input.speed;
      this.accel = 0;
      this.move = mode === 'ground' && input.speed > 0.3 ? 1 : 0;
      this.planted = true;
      this.landT = 9;
      s.teleported = true;
      if (mode === 'ground') this.syncPlants(input.origin, this.visYaw);
    } else s.teleported = false;
    this.prevOrigin.copy(input.origin);

    if (mode !== this.mode) {
      const from = this.mode;
      this.mode = mode;
      this.modeTime = 0;
      if (mode === 'ground' && (from === 'air' || from === 'glide')) {
        const impact = Math.max(0, -this.prevVy);
        const k = clamp((impact - 2) / 14, 0, 1);
        this.landT = 0;
        this.landDur = lerp(0.24, 0.62, k);
        this.landDepth = lerp(0.05, 0.34, k);
      } else if (mode === 'air') {
        this.airTime = 0;
      } else if (mode === 'ground' && from === 'climb') {
        this.mantleT = 0;
      }
    }
    this.modeTime += dt;
    this.prevVy = input.vy;
    this.exhausted = input.exhausted;
    if (mode === 'air' || mode === 'glide') this.airTime += dt;

    // 速度、加速度
    const rawAcc = (input.speed - this.speedS) / dt;
    this.accel = damp(this.accel, clamp(rawAcc, -30, 30), 8, dt);
    this.speedS = damp(this.speedS, input.speed, 30, dt);

    // 朝向：视觉朝向滞后于逻辑朝向（地面上更明显），头部先行
    this.yawRate = damp(this.yawRate, clamp(angleDelta(this.prevYaw, input.yaw) / dt, -12, 12), 14, dt);
    this.prevYaw = input.yaw;
    // 大角度转身放慢跟随：先减速、落脚、转移重心，再把身体转过去（避免原地瞬间旋转）
    const lag0 = angleDelta(this.visYaw, input.yaw);
    const follow = mode === 'ground' ? lerp(11, 5.2, smoothstep(0.45, 2.1, Math.abs(lag0))) : mode === 'climb' ? 16 : 40;
    this.visYaw += lag0 * (1 - Math.exp(-follow * dt));
    s.yawLag = angleDelta(input.yaw, this.visYaw);
    this.turnW = damp(this.turnW, mode === 'ground' ? smoothstep(0.35, 1.9, Math.abs(s.yawLag)) : 0, this.turnW < 0.05 ? 14 : 9, dt);

    // 步态相位与站立/步态的混合
    const moving = mode === 'ground' && input.speed > 0.3;
    this.move = damp(this.move, moving ? 1 : 0, moving ? 14 : 9, dt);
    if (mode === 'ground') this.gaitPhase = (this.gaitPhase + dt / table(this.speedS, T_CYCLE)) % 1;

    // 待机计时、眨眼、视线
    if (mode === 'ground' && !moving) this.idleT += dt;
    else this.idleT = 0;
    this.updateLook(dt, mode === 'ground' && !moving, mode);

    // 斗篷与飞行信号
    const wantDeploy = mode === 'glide' || this.forceGlider;
    const dp = wantDeploy ? dt / 0.8 : -dt / 0.65;
    const deploy = clamp(s.deploy + dp, 0, 1);
    s.deploy = deploy;
    const gliding = mode === 'glide';
    s.bank = damp(s.bank, gliding ? clamp(this.yawRate / 1.1, -1, 1) : 0, gliding ? 4.5 : 6, dt);
    // 俯冲：从快速下落中展开斗篷的那一刻最明显（玩法把下落速度限制在 -3.5 m/s），稳定滑翔时为 0
    s.dive = damp(s.dive, gliding ? clamp((-input.vy - 1.9) / 1.5, 0, 1) : 0, 5, dt);
    s.spread = damp(s.spread, gliding ? clamp((input.vy + 1.55) / 2, 0, 1) * (1 - s.dive) : 0, 4, dt);
    s.updraft = damp(s.updraft, gliding ? clamp((input.vy - 0.3) / 2.5, 0, 1) : 0, 3, dt);

    // 长杖
    const staff = input.equipment === 'sword';
    const attacking = input.state === 'attack';
    if (attacking && !this.attackActive) this.lastCombo = input.combo;
    this.attackActive = attacking;
    this.sinceAttack = attacking ? 0 : this.sinceAttack + dt;
    if (staff && this.sinceAttack < 0.55) {
      s.staffIn = Math.min(1, s.staffIn + dt / 0.1);
      if (s.staffIn > 0.6) s.staffFold = Math.min(1, s.staffFold + dt / 0.16);
      s.staffBlade = clamp(s.staffBlade + (this.lastCombo === 2 && this.sinceAttack < 0.4 ? dt / 0.12 : -dt / 0.12), 0, 1);
    } else {
      s.staffBlade = Math.max(0, s.staffBlade - dt / 0.12);
      s.staffFold = Math.max(0, s.staffFold - dt / 0.2);
      if (s.staffFold < 0.05) s.staffIn = Math.max(0, s.staffIn - dt / 0.28);
    }
    // 挥击时由动作直接规定长杖的指向（手的朝向只决定握点位置）
    const at = clamp(input.attackT, 0, 1);
    const aimW = attacking ? smoothstep(0, 0.06, at) * (1 - smoothstep(0.86, 1, at)) : 0;
    s.staffAim = damp(s.staffAim, aimW, aimW > s.staffAim ? 40 : 14, dt);
    if (attacking) this.staffAim(s, at, input.combo);
    const ready = !attacking && input.state !== 'interact' && mode !== 'dead' && (input.equipment === 'torch' || s.staffIn > 0.05);
    this.readyW = damp(this.readyW, ready ? 1 : 0, 12, dt);
    this.interactT = input.state === 'interact' ? this.interactT + dt : 9;
    this.mantleW = damp(this.mantleW, mode === 'air' && input.mantle ? 1 : 0, mode === 'air' && input.mantle ? 18 : 9, dt);

    // 目标姿势
    const tgt = this.tgt;
    const glideW = smoothstep(0.12, 0.9, deploy);
    if (mode === 'ground') {
      this.poseGround(tgt, dt, input);
    } else if (mode === 'air' || mode === 'glide') {
      this.poseAir(this.alt, dt, input);
      if (glideW > 0.001) {
        this.poseGlide(tgt, input);
        lerpPose(this.alt, tgt, glideW);
      }
      lerpPose(tgt, this.alt, 1);
    } else if (mode === 'climb') {
      this.poseClimb(tgt, input);
    } else if (mode === 'swim') {
      this.poseSwim(tgt, input);
    } else {
      this.poseDead(tgt);
    }
    this.overlay(tgt, dt, input);

    // 混合：上身按指数阻尼跟随；腿在步态里直接取目标（否则脚会滞后打滑）
    const cur = this.cur;
    const k = mode === 'ground' ? 16 : mode === 'dead' ? 5 : 12;
    const a = 1 - Math.exp(-k * dt);
    for (const key of VEC_KEYS) {
      if ((key === 'footL' || key === 'footR') && mode === 'ground' && this.move > 0.98) cur[key].copy(tgt[key]);
      else cur[key].lerp(tgt[key], key === 'footL' || key === 'footR' ? 1 - Math.exp(-18 * dt) : a);
    }
    for (const key of NUM_KEYS) {
      if ((key === 'pitchL' || key === 'pitchR' || key === 'toeL' || key === 'toeR' || key === 'yawL' || key === 'yawR') && mode === 'ground' && this.move > 0.98) cur[key] = tgt[key];
      else cur[key] = lerp(cur[key], tgt[key], a);
    }
    if (mode === 'ground' && this.move < 0.05 && !this.planted) {
      this.plantFromFeet(input.origin);
      this.planted = true;
    } else if (this.move >= 0.05) this.planted = false;

    this.apply(mode);
  }

  /* ---------------- 待机的小动作与视线 ---------------- */

  private updateLook(dt: number, idle: boolean, mode: Mode): void {
    this.lookTimer -= dt;
    if (this.lookTimer <= 0) {
      this.lookTimer = 2.2 + Math.random() * 3.8;
      const r = Math.random();
      this.lookTarget = idle && mode === 'ground' ? (r < 0.3 ? 0 : r < 0.65 ? 0.5 : r < 0.85 ? -0.45 : 0.25) : 0;
      this.lookPitch = idle && Math.random() < 0.2 ? -0.12 : 0;
    }
    this.lookYaw = damp(this.lookYaw, this.lookTarget, 3.2, dt);
    this.blinkT += dt;
    if (this.blinkT > this.nextBlink) {
      this.blinkT = 0;
      this.nextBlink = 1.6 + Math.random() * 3.8;
      this.blinkDur = 0.14 + Math.random() * 0.07;
    }
    // 久站时偶尔整理背带、检查腰间的灯
    if (idle && mode === 'ground') {
      if (this.fidget === 0) {
        this.nextFidget -= dt;
        if (this.nextFidget <= 0) {
          this.fidget = Math.random() < 0.5 ? 1 : 2;
          this.fidgetT = 0;
        }
      } else {
        this.fidgetT += dt;
        if (this.fidgetT > 2.6) {
          this.fidget = 0;
          this.nextFidget = 11 + Math.random() * 9;
        }
      }
    } else this.fidget = 0;
  }

  /* ---------------- 地面：待机 / 行走 / 奔跑 / 冲刺 / 落地 ---------------- */

  private poseGround(p: Pose, dt: number, input: AnimInput): void {
    zeroPose(p);
    const t = input.time;
    const v = this.speedS;
    const m = this.move;
    const idle = 1 - m;
    const run = runBlend(v);
    const sprint = smoothstep(5.6, 6.6, v);
    const ph = this.gaitPhase;
    const T = table(v, T_CYCLE);
    const d = clamp(table(v, CONTACT) / T, 0.15, 0.85);
    const c1 = Math.cos(TAU * ph);
    const s1 = Math.sin(TAU * ph);
    const cLag = Math.cos(TAU * ph - 0.25);

    const breathe = Math.sin(t * (this.exhausted ? 3.4 : 1.6));
    const brAmp = this.exhausted ? 0.028 : 0.011;
    const sway = 0.016 * Math.sin(t * 0.43) + 0.007 * Math.sin(t * 0.17 + 1.3);

    // 骨盆：走与跑的起伏相反（走是支撑中期最高，跑是支撑中期最低）
    const walkish = smoothstep(0.42, 0.56, d);
    const bob = Math.cos(TAU * 2 * (ph - d / 2));
    // 大角度转身：屈膝压低重心（原地转身时也有），躯干略前倾
    const turnDrop = 0.042 * this.turnW;
    const drop = (lerp(0.012, 0.045, run) + sprint * 0.012) * m + turnDrop;
    // 起伏幅度：快步走约 2 cm，跑约 4.5 cm；慢走（双支撑期长）时相位反过来、幅度更小
    const bobAmp = lerp(lerp(0.02, 0.045, run), 0.018, walkish) * (walkish * 2 - 1);
    const lean = (lerp(0.03, 0.13, run) + sprint * 0.1) * m + clamp(this.accel * 0.012, -0.1, 0.14) * m + 0.07 * this.turnW;
    const yawA = lerp(0.07, 0.15, run) * m;
    const turnLean = clamp(-this.yawRate * v * 0.011, -0.28, 0.28) * m;
    p.hip.set(sway * idle + 0.014 * Math.cos(TAU * (ph - d / 2)) * (1 - run * 0.6) * m, -drop + bobAmp * bob * m - 0.004 * idle, 0);
    p.hipR.set(lean, -yawA * c1, -0.04 * s1 * (1 - run * 0.5) * m - sway * 1.2 * idle + turnLean);
    p.spine.set(lerp(0.02, 0.07, run) * m + brAmp * 0.5, yawA * 0.6 * c1, 0.035 * s1 * (1 - run * 0.5) * m + sway * 1.6 * idle - turnLean * 0.4);
    p.chest.set(brAmp, yawA * c1, 0.02 * s1 * (1 - run * 0.5) * m + sway * 0.6 * idle - turnLean * 0.2);
    p.clavL.set(0, 0.07 * cLag * run * m, 0.018 * breathe * (this.exhausted ? 2 : 1));
    p.clavR.set(0, 0.07 * cLag * run * m, -0.018 * breathe * (this.exhausted ? 2 : 1));

    // 手臂：与腿反相；跑起来肘部弯曲加大。走路时前摆小、后摆大，肘部只略微弯曲
    const sw = (lerp(0.26, 0.62, run) + sprint * 0.2) * m;
    const fwdL = (1 - cLag) * 0.5;
    const fwdR = (1 + cLag) * 0.5;
    const elbow = lerp(0.38, 1.35, run);
    // 跑动时躯干前倾会把垂下的手臂整体带向身后，所以摆动中心要前移，前摆才明显
    p.armL.set(0.08 - 0.12 * run * m + sw * cLag, -0.3 * run * fwdL, 0.13 + 0.05 * run * m);
    p.armR.set(0.08 - 0.12 * run * m - sw * cLag, 0.3 * run * fwdR, -0.13 - 0.05 * run * m);
    p.foreL.set(-(elbow + 0.35 * run * fwdL), 0, 0);
    p.foreR.set(-(elbow + 0.35 * run * fwdR), 0, 0);
    p.curlL = p.curlR = lerp(0.3, 0.8, run);

    // 头：抵消躯干的转动与前倾，视线领先于身体
    const pitchSum = lean + p.spine.x + p.chest.x;
    const yawSum = p.hipR.y + p.spine.y + p.chest.y;
    const lead = clamp(angleDelta(this.visYaw, input.yaw) * 0.6, -0.6, 0.6);
    p.neck.set(-pitchSum * 0.3 + this.lookPitch * 0.4, -yawSum * 0.35 + this.lookYaw * 0.4 + lead * 0.5, 0);
    p.head.set(-pitchSum * 0.45 + this.lookPitch * 0.6, -yawSum * 0.5 + this.lookYaw * 0.6 + lead * 0.5, -p.hipR.z * 0.3);

    // 精疲力竭：弯腰喘气
    if (this.exhausted && idle > 0.01) {
      const e = idle;
      p.hipR.x += 0.2 * e;
      p.hip.y -= 0.025 * e;
      p.spine.x += 0.18 * e;
      p.head.x += 0.1 * e;
      p.armL.x -= 0.2 * e;
      p.armR.x -= 0.2 * e;
    }

    // 久站的小动作：整理背带 / 低头看腰间的灯
    if (this.fidget !== 0 && idle > 0.5) {
      const w = smoothstep(0, 0.5, this.fidgetT) * (1 - smoothstep(1.9, 2.6, this.fidgetT)) * idle;
      const base = this.alt;
      copyUpper(base, p);
      if (this.fidget === 1) {
        p.armR.set(-0.95, 0.5, 0.28);
        p.foreR.set(-1.95, 0, 0);
        p.curlR = 0.55;
        p.head.set(0.32, 0.22, 0);
        p.neck.set(0.1, 0.1, 0);
        p.chest.y += 0.1;
      } else {
        p.armL.set(-0.35, -0.1, 0.3);
        p.foreL.set(-0.9, 0, 0);
        p.curlL = 0.5;
        p.head.set(0.42, 0.5, 0);
        p.neck.set(0.12, 0.2, 0);
        p.spine.x += 0.08;
      }
      lerpUpper(p, base, 1 - w);
    }

    // 落地缓冲：屈膝、躯干前倾、手臂张开保持平衡
    if (this.landT < this.landDur) {
      const e = 1 - this.landT / this.landDur;
      const k = e * e * (3 - 2 * e);
      const hard = smoothstep(0.12, 0.3, this.landDepth);
      p.hip.y -= this.landDepth * k;
      p.hipR.x += this.landDepth * 0.9 * k;
      p.spine.x += this.landDepth * 0.5 * k;
      p.head.x -= this.landDepth * 0.7 * k;
      p.armL.set(lerp(p.armL.x, -0.75 - 0.3 * hard, k), 0, lerp(p.armL.z, 0.5 + 0.5 * hard, k));
      p.armR.set(lerp(p.armR.x, -0.75 - 0.3 * hard, k), 0, lerp(p.armR.z, -0.5 - 0.5 * hard, k));
      p.foreL.x = lerp(p.foreL.x, -0.5, k);
      p.foreR.x = lerp(p.foreR.x, -0.5, k);
    }
    this.landT += dt;

    // 攀爬翻上边缘：撑起身体、跨上来
    if (this.mantleT < 0.5) {
      const k = 1 - smoothstep(0, 0.5, this.mantleT);
      p.hip.y -= 0.3 * k;
      p.hipR.x += 0.45 * k;
      p.spine.x += 0.25 * k;
      p.armL.set(lerp(p.armL.x, 0.5, k), 0, lerp(p.armL.z, 0.35, k));
      p.armR.set(lerp(p.armR.x, 0.5, k), 0, lerp(p.armR.z, -0.35, k));
      p.foreL.x = lerp(p.foreL.x, -0.3, k);
      p.foreR.x = lerp(p.foreR.x, -0.3, k);
      p.footL.lerp(_a.set(0.14, -0.5, 0.2), k);
      p.footR.lerp(_a.set(-0.12, -0.72, -0.05), k);
      p.kneeL = 0.3 * k;
    }
    this.mantleT += dt;

    this.groundFeet(p, dt, input);
  }

  /** 站立时的落脚点（世界空间）：身体转过去之后脚才一步步跟上。 */
  private syncPlants(o: V3, V: number): void {
    const c = Math.cos(V);
    const s = Math.sin(V);
    for (let i = 0; i < 2; i++) {
      const pl = this.plants[i];
      const st = STANCE[i];
      pl.x = o.x + st.x * c + st.z * s;
      pl.z = o.z - st.x * s + st.z * c;
      pl.yaw = V + st.yaw;
      pl.stepping = false;
      pl.lift = 0;
    }
  }

  /** 步态停下时，把当前脚的位置钉成新的落脚点。 */
  private plantFromFeet(o: V3): void {
    const V = this.visYaw;
    const c = Math.cos(V);
    const s = Math.sin(V);
    for (let i = 0; i < 2; i++) {
      const pl = this.plants[i];
      const f = i === 0 ? this.fL : this.fR;
      pl.x = o.x + f.x * c + f.z * s;
      pl.z = o.z - f.x * s + f.z * c;
      pl.yaw = V + f.yaw;
      pl.stepping = false;
      pl.lift = 0;
    }
  }

  private updatePlants(dt: number, o: V3, V: number): void {
    const c = Math.cos(V);
    const s = Math.sin(V);
    const err = [0, 0];
    const yerr = [0, 0];
    for (let i = 0; i < 2; i++) {
      const pl = this.plants[i];
      const st = STANCE[i];
      const hx = o.x + st.x * c + st.z * s;
      const hz = o.z - st.x * s + st.z * c;
      if (pl.stepping) {
        pl.t += dt / pl.dur;
        const e = smoothstep(0, 1, pl.t);
        pl.x = lerp(pl.fx, hx, e);
        pl.z = lerp(pl.fz, hz, e);
        pl.yaw = pl.fyaw + angleDelta(pl.fyaw, V + st.yaw) * e;
        pl.lift = Math.sin(Math.PI * clamp(pl.t, 0, 1)) * pl.h;
        if (pl.t >= 1) {
          pl.stepping = false;
          pl.lift = 0;
          pl.x = hx;
          pl.z = hz;
          pl.yaw = V + st.yaw;
        }
      } else {
        err[i] = Math.hypot(pl.x - hx, pl.z - hz);
        yerr[i] = Math.abs(angleDelta(pl.yaw, V + st.yaw));
      }
    }
    if (this.plants[0].stepping || this.plants[1].stepping) return;
    const i = err[0] + yerr[0] * 0.3 > err[1] + yerr[1] * 0.3 ? 0 : 1;
    const e = err[i];
    const y = yerr[i];
    if (e > 0.14 || y > 0.42) {
      const pl = this.plants[i];
      pl.stepping = true;
      pl.t = 0;
      pl.fx = pl.x;
      pl.fz = pl.z;
      pl.fyaw = pl.yaw;
      pl.dur = clamp(0.24 - e * 0.12, 0.14, 0.24);
      pl.h = clamp(0.04 + e * 0.12, 0.04, 0.1);
    }
  }

  /** 把步态 / 落脚点换算成骨盆局部的脚踝目标，并处理地形贴合与骨盆下沉。 */
  private groundFeet(p: Pose, dt: number, input: AnimInput): void {
    const v = this.speedS;
    const m = this.move;
    const V = this.visYaw;
    const o = input.origin;
    const fL = this.fL;
    const fR = this.fR;
    gaitFoot(fL, 1, this.gaitPhase, v);
    gaitFoot(fR, -1, this.gaitPhase + 0.5, v);
    this.updatePlants(dt, o, V);
    const c = Math.cos(V);
    const s = Math.sin(V);
    const g = input.groundAt;
    for (let i = 0; i < 2; i++) {
      const pl = this.plants[i];
      const f = i === 0 ? fL : fR;
      const dx = pl.x - o.x;
      const dz = pl.z - o.z;
      const planted = m < 0.5;
      // 落脚点（身体空间）与步态轨迹混合
      _a.set(dx * c - dz * s, ANKLE_Y + pl.lift, dx * s + dz * c);
      _b.set(f.x, f.y, f.z);
      _a.lerp(_b, m);
      f.x = _a.x;
      f.y = _a.y;
      f.z = _a.z;
      f.pitch = lerp(pl.lift * 2.5, f.pitch, m);
      f.load = lerp(1, f.load, m);
      f.toe *= m;
      f.yaw = lerp(angleDelta(V, pl.yaw), 0, m);
      if (planted) f.stance = true;
      // 地形
      let dy = 0;
      let slope = 0;
      if (g) {
        const wx = o.x + f.x * c + f.z * s;
        const wz = o.z - f.x * s + f.z * c;
        dy = g(wx, wz) - o.y;
        if (Math.abs(dy) > 0.5) dy = 0;
        else {
          dy = clamp(dy, -0.35, 0.35);
          const dh = g(wx + s * 0.1, wz + c * 0.1) - g(wx - s * 0.1, wz - c * 0.1);
          slope = f.stance ? clamp(-Math.atan(dh / 0.2), -0.45, 0.45) : 0;
        }
      }
      f.dy = damp(f.dy, dy, 16, dt);
      f.slope = damp(f.slope, slope, 12, dt);
    }

    // 骨盆位置与朝向
    _hp.set(p.hip.x, HIP_Y + p.hip.y, p.hip.z);
    _hq.setFromEuler(_e.set(p.hipR.x, p.hipR.y, p.hipR.z));
    _hqInv.copy(_hq).invert();
    // 支撑腿够不着就压低骨盆
    let drop = 0;
    for (let i = 0; i < 2; i++) {
      const f = i === 0 ? fL : fR;
      if (f.load <= 0) continue;
      _a.set(i === 0 ? 0.092 : -0.092, HIP_OFFSET_Y, 0).applyQuaternion(_hq).add(_hp);
      const h = Math.hypot(f.x - _a.x, f.z - _a.z);
      const need = f.y + f.dy + Math.sqrt(Math.max(0.01, MAX_REACH * MAX_REACH - h * h));
      drop = Math.max(drop, (_a.y - need) * f.load);
    }
    if (drop > 0) {
      const d = Math.min(drop, 0.3);
      p.hip.y -= d;
      _hp.y -= d;
    }
    _a.set(fL.x, fL.y + fL.dy, fL.z).sub(_hp).applyQuaternion(_hqInv);
    _b.set(fR.x, fR.y + fR.dy, fR.z).sub(_hp).applyQuaternion(_hqInv);
    p.footL.copy(_a);
    p.footR.copy(_b);
    p.pitchL = fL.pitch + fL.slope;
    p.pitchR = fR.pitch + fR.slope;
    p.yawL = fL.yaw;
    p.yawR = fR.yaw;
    p.toeL = fL.toe;
    p.toeR = fR.toe;
  }

  /* ---------------- 空中：起跳 / 最高点 / 下落 / 高速坠落 ---------------- */

  private poseAir(p: Pose, _dt: number, input: AnimInput): void {
    zeroPose(p);
    const vy = input.vy;
    const t = input.time;
    const rise = smoothstep(-1, 4, vy);
    const fall = smoothstep(1, -5, vy);
    const apex = Math.max(0, 1 - rise - fall);
    const fast = smoothstep(-8, -17, vy);
    const br = Math.sin(t * 2.2);
    p.hip.set(0, 0, 0);
    p.hipR.set(lerp(0.14, 0.1, fall) * (1 - fast) + fast * 0.95 + rise * 0.06, 0, 0);
    p.spine.set(0.06 * rise - 0.05 * fall - 0.1 * fast, 0, 0);
    p.chest.set(0.02 * br, 0, 0);
    p.neck.set(-0.1 * fall - 0.25 * fast, 0, 0);
    p.head.set(-0.12 * rise - 0.1 * fall - 0.3 * fast, 0, 0);
    // 手臂：上升时前上摆，最高点张开；普通下落只张开到四十五度左右并屈肘保持平衡（不是僵直的 T 字），
    // 高速坠落时才张成大字。小跳（跑过坡坎时的一小段腾空）不张手臂
    const big = smoothstep(0.1, 0.45, this.airTime);
    const ax = -1.0 * rise - 0.25 * apex + 0.1 * fall - 0.3 * fast;
    const az = (0.35 * rise + 0.85 * apex + 0.72 * fall + 0.75 * fast) * lerp(0.3, 1, big);
    p.armL.set(ax, 0.2 * fall, az);
    p.armR.set(ax, -0.2 * fall, -az);
    const fx = -(0.75 * rise + 0.45 * apex + 0.75 * fall - 0.35 * fast) * lerp(0.45, 1, big);
    p.foreL.set(fx, 0, 0);
    p.foreR.set(fx, 0, 0);
    p.curlL = p.curlR = 0.25;
    // 腿（骨盆局部）：上升时一腿提膝、一腿后蹬；最高点收腿；下落时伸腿找地
    p.footL.set(0.095, -0.6, 0.3).lerp(_a.set(0.11, -0.64, 0.2), apex).lerp(_a.set(0.13, -0.74, 0.14), fall).lerp(_a.set(0.15, -0.6, -0.25), fast);
    p.footR.set(-0.095, -0.8, -0.2).lerp(_a.set(-0.11, -0.74, -0.06), apex).lerp(_a.set(-0.13, -0.8, -0.07), fall).lerp(_a.set(-0.15, -0.66, -0.12), fast);
    p.pitchL = lerp(0.5, 0.3, fall) + 0.4 * fast;
    p.pitchR = lerp(0.85, 0.3, fall) + 0.4 * fast;
    // 起跳瞬间：屈膝蹬伸
    if (this.modeTime < 0.16 && this.mode === 'air') {
      const w = 1 - this.modeTime / 0.16;
      p.footL.lerp(_a.set(0.1, -0.66, 0.05), w * 0.85);
      p.footR.lerp(_a.set(-0.1, -0.68, 0.0), w * 0.85);
      p.pitchL = lerp(p.pitchL, 0.2, w);
      p.pitchR = lerp(p.pitchR, 0.2, w);
      p.hipR.x += 0.22 * w;
      p.armL.x = lerp(p.armL.x, 0.55, w * 0.8);
      p.armR.x = lerp(p.armR.x, 0.55, w * 0.8);
    }
    // 翻上平台：双手撑在身后的边缘上，左腿跨上来，右腿还挂在下面
    if (this.mantleW > 0.01) {
      const w = this.mantleW;
      p.hipR.x = lerp(p.hipR.x, 0.4, w);
      p.spine.x = lerp(p.spine.x, 0.22, w);
      p.chest.x = lerp(p.chest.x, 0.1, w);
      p.neck.x = lerp(p.neck.x, -0.25, w);
      p.head.x = lerp(p.head.x, -0.2, w);
      p.armL.set(lerp(p.armL.x, 0.75, w), 0, lerp(p.armL.z, 0.3, w));
      p.armR.set(lerp(p.armR.x, 0.75, w), 0, lerp(p.armR.z, -0.3, w));
      p.foreL.x = lerp(p.foreL.x, -0.3, w);
      p.foreR.x = lerp(p.foreR.x, -0.3, w);
      p.footL.lerp(_a.set(0.14, -0.42, 0.34), w);
      p.footR.lerp(_a.set(-0.12, -0.78, -0.08), w);
      p.kneeL = lerp(p.kneeL, 0.25, w);
      p.kneeR = lerp(p.kneeR, -0.1, w);
      p.pitchL = lerp(p.pitchL, 0.2, w);
      p.pitchR = lerp(p.pitchR, 0.6, w);
      p.curlL = p.curlR = lerp(p.curlL, 0.7, w);
    }
  }

  /* ---------------- 滑翔：正常 / 倾斜 / 俯冲 / 拉升 ---------------- */

  private poseGlide(p: Pose, input: AnimInput): void {
    zeroPose(p);
    const s = this.signals;
    const t = input.time;
    const bank = s.bank;
    const dive = s.dive;
    const spread = s.spread;
    const up = s.updraft;
    const wob = Math.sin(t * 1.3) * 0.02 + Math.sin(t * 2.9 + 1) * 0.012 + Math.sin(t * 6.1) * 0.006 * up;
    p.hip.set(0, 0.02 * up + wob * 0.5, 0);
    p.hipR.set(1.16 + 0.3 * dive - 0.2 * spread + wob - 0.06 * up, 0.06 * bank, -0.42 * bank);
    p.spine.set(0.1 + 0.05 * dive, 0.08 * bank, 0.1 * bank);
    p.chest.set(0.08 + 0.04 * spread, 0.1 * bank, 0.08 * bank);
    p.neck.set(-0.5 + 0.1 * dive, 0.1 * bank, 0);
    p.head.set(-0.45 + 0.1 * dive, 0.18 * bank, -0.15 * bank);
    // 手臂：向两侧伸展；左转时左臂降低、右臂抬高
    const out = 1.22 + 0.14 * spread - 0.3 * dive;
    const back = 0.22 + 0.45 * dive - 0.1 * spread;
    p.armL.set(0.1, back, out - 0.28 * bank + wob);
    p.armR.set(0.1, -back, -(out + 0.22 * bank - wob));
    const el = -(0.22 + 0.35 * dive - 0.1 * spread);
    p.foreL.set(el, 0, 0.12);
    p.foreR.set(el, 0, -0.12);
    p.curlL = p.curlR = 0.15;
    // 腿：向后伸展并略微弯曲；拉升时收得更明显
    p.footL.set(0.1, -0.8 + 0.05 * dive, -0.06 - 0.02 * dive).lerp(_a.set(0.13, -0.68, 0.04), spread * 0.8);
    p.footR.set(-0.1, -0.75, -0.12).lerp(_a.set(-0.13, -0.64, -0.04), spread * 0.8);
    p.pitchL = p.pitchR = 0.85;
    p.kneeL = 0.12;
    p.kneeR = -0.12;
  }

  /* ---------------- 攀爬 ---------------- */

  private poseClimb(p: Pose, input: AnimInput): void {
    zeroPose(p);
    const c = Math.sin(input.phase);
    const c2 = Math.sin(input.phase * 2);
    // 壁面：根节点到壁面的水平距离（胸口高度处）与坡度。ny > 0 是后仰的坡面（越往上越远），ny < 0 是前倾的岩壁。
    const d = clamp(input.wallDist ?? 0.54, 0.3, 1.0);
    const ny = clamp(input.wallNy ?? 0, -0.45, 0.45);
    const slope = ny / Math.sqrt(1 - ny * ny);
    const surf = (h: number) => d + slope * (h - 1.0);
    this.wallTilt = Math.atan(slope);
    // 身体贴近壁面：骨盆前移；后仰的坡面上身更往前倾，前倾的岩壁则收回来
    const lean = 0.14 + (slope > 0 ? 0.9 : 0.6) * slope;
    p.hip.set(0.03 * c, -0.06 + 0.015 * c2, 0.08 + Math.min(0, slope) * 0.15);
    p.hipR.set(lean, 0.12 * c, -0.07 * c);
    p.spine.set(-0.06, -0.06 * c, 0.05 * c);
    p.chest.set(-0.08, -0.08 * c, 0.03 * c);
    p.neck.set(-0.3 - lean * 0.5, 0, 0);
    p.head.set(-0.3 - lean * 0.4, 0.1 * c, 0);
    // 手脚交替：左手高时右脚高。目标在模型空间里按壁面位置算出
    const handY = 1.56 - Math.max(0, slope) * 0.35;
    p.armL.set(-2.5, 0, 0.25);
    p.armR.set(-2.5, 0, -0.25);
    p.foreL.set(-0.5, 0, 0);
    p.foreR.set(-0.5, 0, 0);
    p.armIK = 1;
    const hL = handY + 0.13 * c;
    const hR = handY - 0.13 * c;
    // 掌心贴墙：腕关节在壁面前约 3 cm
    p.reachL.set(0.2, hL, surf(hL) - 0.03);
    p.reachR.set(-0.2, hR, surf(hR) - 0.03);
    // 脚：脚尖踩在壁面上，踝关节在脚尖后方约 0.19 m（脚掌朝上翘）
    _hq.setFromEuler(_e.set(p.hipR.x, p.hipR.y, p.hipR.z, 'XYZ'));
    _hqInv.copy(_hq).invert();
    _hp.set(p.hip.x, HIP_Y + p.hip.y, p.hip.z);
    const fL = 0.36 - 0.12 * c;
    const fR = 0.36 + 0.12 * c;
    p.footL.set(0.17, fL, surf(fL + 0.08) - 0.19).sub(_hp).applyQuaternion(_hqInv);
    p.footR.set(-0.17, fR, surf(fR + 0.08) - 0.19).sub(_hp).applyQuaternion(_hqInv);
    p.kneeL = 0.6;
    p.kneeR = -0.6;
    p.pitchL = p.pitchR = -0.25;
    p.curlL = p.curlR = 0.2;
  }

  /* ---------------- 游泳 ---------------- */

  private poseSwim(p: Pose, input: AnimInput): void {
    zeroPose(p);
    const moving = smoothstep(0.3, 1.5, input.speed);
    const ph = input.phase;
    const s = 0.5 + 0.5 * Math.sin(ph);
    const k = Math.sin(ph * 2);
    p.hipR.set(lerp(0.18, 1.2, moving), 0, 0);
    p.spine.set(lerp(0.05, 0.08, moving), 0, 0);
    p.neck.set(lerp(-0.1, -0.5, moving), 0, 0);
    p.head.set(lerp(-0.1, -0.45, moving), 0, 0);
    const ax = lerp(0.25 * Math.sin(ph), -lerp(2.7, 0.5, s), moving);
    const az = lerp(0.85, lerp(0.2, 1.15, s), moving);
    const el = -lerp(0.5, lerp(0.15, 0.55, s), moving);
    p.armL.set(ax, 0, az);
    p.armR.set(ax, 0, -az);
    p.foreL.set(el, 0, 0);
    p.foreR.set(el, 0, 0);
    p.footL.set(lerp(0.13, 0.1, moving), lerp(-0.7, -0.8, moving), lerp(0.16 * Math.sin(ph), 0.1 * k, moving));
    p.footR.set(lerp(-0.13, -0.1, moving), lerp(-0.7, -0.8, moving), lerp(-0.16 * Math.sin(ph), -0.1 * k, moving));
    p.pitchL = p.pitchR = 0.8;
    p.kneeL = 0.2;
    p.kneeR = -0.2;
  }

  /* ---------------- 倒地 ---------------- */

  private poseDead(p: Pose): void {
    zeroPose(p);
    p.hip.set(0, -0.82, -0.1);
    p.hipR.set(1.42, 0, 0.12);
    p.spine.set(0.06, 0, 0);
    p.chest.set(0.04, 0.1, 0);
    p.neck.set(-0.1, 0.5, 0);
    p.head.set(-0.15, 0.5, 0);
    p.armL.set(-2.5, 0, 0.55);
    p.foreL.set(-0.7, 0, 0);
    p.armR.set(0.25, 0, -0.7);
    p.foreR.set(-0.4, 0, 0);
    p.footL.set(0.12, -0.83, -0.015);
    p.footR.set(-0.14, -0.8, 0.02);
    p.pitchL = p.pitchR = 0.9;
  }

  /* ---------------- 叠加层：长杖挥击 / 交互 / 持火把 ---------------- */

  private overlay(p: Pose, _dt: number, input: AnimInput): void {
    const o = this.over;
    // 待命：右手持杖或持火把
    if (this.readyW > 0.01) {
      zeroPose(o);
      if (input.equipment === 'torch') {
        o.armR.set(-0.55, 0.2, -0.25);
        o.foreR.set(-1.25, 0, 0);
        o.handR.set(0.15, 0, 0);
      } else {
        o.armR.set(-0.3, 0.3, -0.3);
        o.foreR.set(-1.0, 0, 0);
        o.handR.set(0.35, 0, 0);
      }
      o.curlR = 0.95;
      lerpUpper(p, o, this.readyW);
    }
    if (input.state === 'interact') {
      const w = smoothstep(0, 0.12, this.interactT) * (1 - smoothstep(0.3, 0.5, this.interactT));
      zeroPose(o);
      o.armR.set(-1.25, 0, -0.1);
      o.foreR.set(-0.35, 0, 0);
      o.chest.y = 0.2;
      o.spine.x = 0.08;
      o.curlR = 0.4;
      lerpUpper(p, o, w);
    } else if (input.state === 'attack') {
      const t = clamp(input.attackT, 0, 1);
      this.attackPose(o, t, input.combo);
      const w = smoothstep(0, 0.06, t) * (1 - smoothstep(0.86, 1, t));
      lerpUpper(p, o, w);
    }
  }

  /**
   * 挥击时长杖的指向。偏航角从正前方（+z）量起、向人物右侧为正；俯仰角向上为正。
   * 横扫时刃宽保持水平（刃口沿挥动方向），下劈时刃宽在竖直面内。
   */
  private staffAim(s: AnimSignals, t: number, combo: number): void {
    const strike = smoothstep(0.22, 0.58, t);
    const rec = smoothstep(0.6, 1, t);
    const D = Math.PI / 180;
    let yaw = 0;
    let pitch = 0;
    let nx = 0;
    let ny = 1;
    let nz = 0;
    if (combo === 0) {
      // 右 → 左横扫
      yaw = lerp(100, -35, strike) * D;
      pitch = (lerp(12, -6, strike) + 8 * Math.sin(Math.PI * strike) - 10 * rec) * D;
    } else if (combo === 1) {
      // 左 → 右反手
      yaw = lerp(-50, 95, strike) * D;
      pitch = (lerp(18, -4, strike) + 8 * Math.sin(Math.PI * strike) - 10 * rec) * D;
    } else {
      // 举过头顶下劈：挥动面是竖直面
      pitch = lerp(115, -22, strike) * D;
      yaw = lerp(0, -8, strike) * D;
      nx = 1;
      ny = 0;
    }
    const cp = Math.cos(pitch);
    // yaw 为正 = 朝右（-x）
    s.staffDir.set(-Math.sin(yaw) * cp, Math.sin(pitch), Math.cos(yaw) * cp);
    // 刃宽方向 = 挥动面法线 × 杖指向
    s.staffEdge.set(ny * s.staffDir.z - nz * s.staffDir.y, nz * s.staffDir.x - nx * s.staffDir.z, nx * s.staffDir.y - ny * s.staffDir.x).normalize();
  }

  /** 长杖三连击：右→左横扫、左→右反手、举过头顶下劈（第三击出刃）。 */
  private attackPose(o: Pose, t: number, combo: number): void {
    zeroPose(o);
    const ready = this.alt;
    zeroPose(ready);
    ready.armR.set(-0.3, 0.3, -0.3);
    ready.foreR.set(-1.0, 0, 0);
    ready.handR.set(0.35, 0, 0);
    ready.curlR = 0.95;
    // 蓄势 → 挥出 → 收招
    const wu = smoothstep(0, 0.2, t);
    const strike = smoothstep(0.22, 0.58, t);
    const rec = smoothstep(0.6, 1, t);
    if (combo === 0) {
      o.armR.set(0.1, lerp(-0.55, 1.5, strike), -1.25);
      o.foreR.set(lerp(-0.4, -0.2, strike), 0, 0);
      o.handR.set(lerp(0.75, 0.95, strike), 0, 0);
      o.chest.set(0.08, lerp(-0.55, 0.6, strike), 0);
      o.spine.set(0.06, lerp(-0.25, 0.3, strike), 0);
      o.hipR.set(0.06, lerp(-0.2, 0.25, strike), 0);
      o.hip.set(0, lerp(-0.07, -0.09, strike), lerp(-0.03, 0.08, strike));
      o.armL.set(lerp(-0.5, 0.4, strike), 0, lerp(0.5, 0.7, strike));
      o.foreL.set(lerp(-0.9, -0.6, strike), 0, 0);
    } else if (combo === 1) {
      o.armR.set(0, lerp(1.75, -0.3, strike), -1.15);
      o.foreR.set(lerp(-0.5, -0.25, strike), 0, 0);
      o.handR.set(lerp(0.8, 0.95, strike), 0, 0);
      o.chest.set(0.08, lerp(0.6, -0.5, strike), 0);
      o.spine.set(0.06, lerp(0.3, -0.25, strike), 0);
      o.hipR.set(0.06, lerp(0.25, -0.2, strike), 0);
      o.hip.set(0, lerp(-0.08, -0.07, strike), lerp(0.05, 0.0, strike));
      o.armL.set(lerp(0.3, -0.4, strike), 0, lerp(0.7, 0.5, strike));
      o.foreL.set(-0.7, 0, 0);
    } else {
      o.armR.set(lerp(-3.3, -1.15, strike), 0, lerp(-0.3, -0.2, strike));
      o.foreR.set(lerp(-0.9, -0.15, strike), 0, 0);
      o.handR.set(lerp(1.0, 1.2, strike), 0, 0);
      o.chest.set(lerp(-0.2, 0.35, strike), 0, 0);
      o.spine.set(lerp(-0.1, 0.2, strike), 0, 0);
      o.hipR.set(lerp(0, 0.12, strike), 0, 0);
      o.hip.set(0, lerp(-0.03, -0.14, strike), lerp(-0.02, 0.1, strike));
      o.armL.set(lerp(-0.3, 0.3, strike), 0, lerp(0.5, 0.8, strike));
      o.foreL.set(-0.5, 0, 0);
    }
    o.curlR = 0.95;
    o.curlL = 0.6;
    if (t < 0.22) lerpUpper(o, ready, 1 - wu);
    else if (t > 0.6) lerpUpper(o, ready, rec * 0.7);
  }

  /* ---------------- 写回骨骼 ---------------- */

  private apply(mode: Mode): void {
    const p = this.cur;
    const b = this.b;
    b.hips.position.set(p.hip.x, HIP_Y + p.hip.y, p.hip.z);
    b.hips.rotation.set(p.hipR.x, p.hipR.y, p.hipR.z);
    b.spine.rotation.set(p.spine.x, p.spine.y, p.spine.z);
    b.chest.rotation.set(p.chest.x, p.chest.y, p.chest.z);
    b.neck.rotation.set(p.neck.x, p.neck.y, p.neck.z);
    b.head.rotation.set(p.head.x, p.head.y, p.head.z);
    b.clavL.rotation.set(p.clavL.x, p.clavL.y, p.clavL.z);
    b.clavR.rotation.set(p.clavR.x, p.clavR.y, p.clavR.z);
    b.upperArmL.rotation.set(p.armL.x, p.armL.y, p.armL.z);
    b.upperArmR.rotation.set(p.armR.x, p.armR.y, p.armR.z);
    b.foreArmL.rotation.set(p.foreL.x, p.foreL.y, p.foreL.z);
    b.foreArmR.rotation.set(p.foreR.x, p.foreR.y, p.foreR.z);
    b.handL.rotation.set(p.handL.x, p.handL.y, p.handL.z);
    b.handR.rotation.set(p.handR.x, p.handR.y, p.handR.z);
    // 手指：左手掌心朝内（-x），向掌心弯曲是绕 z 的负向旋转
    b.fingersL.rotation.set(0, 0, -p.curlL * 1.25);
    b.fingersR.rotation.set(0, 0, p.curlR * 1.25);
    b.thumbL.rotation.set(-p.curlL * 0.35, 0, -p.curlL * 0.6);
    b.thumbR.rotation.set(-p.curlR * 0.35, 0, p.curlR * 0.6);

    // 眼睛与眼睑
    const bt = this.blinkT / this.blinkDur;
    let blink = bt < 1 ? Math.pow(Math.sin(Math.PI * bt), 0.6) : 0;
    if (mode === 'dead') blink = 1;
    b.lidL.rotation.x = 1.1 * blink;
    b.lidR.rotation.x = 1.1 * blink;
    const gaze = clamp(this.lookYaw * 0.3, -0.3, 0.3);
    b.eyeL.rotation.set(-this.lookPitch * 0.5, gaze, 0);
    b.eyeR.rotation.set(-this.lookPitch * 0.5, gaze, 0);

    // 腿：两节 IK（在身体空间里解，再换算成局部朝向）
    _hp.set(p.hip.x, HIP_Y + p.hip.y, p.hip.z);
    _hq.setFromEuler(_e.set(p.hipR.x, p.hipR.y, p.hipR.z, 'XYZ'));
    _hqInv.copy(_hq).invert();
    this.solveLeg(p.footL, 1, p.pitchL, p.yawL, p.toeL, p.kneeL);
    this.solveLeg(p.footR, -1, p.pitchR, p.yawR, p.toeR, p.kneeR);

    // 手：攀爬时贴墙面
    if (p.armIK > 0.01) {
      this.rig.root.updateWorldMatrix(true, true);
      this.solveArm(1, p.reachL, p.armIK);
      this.solveArm(-1, p.reachR, p.armIK);
    }
    this.rig.root.updateWorldMatrix(true, true);
  }

  private solveLeg(target: V3, side: 1 | -1, pitch: number, yaw: number, toe: number, knee: number): void {
    const b = this.b;
    _a.set(side * 0.092, HIP_OFFSET_Y, 0).applyQuaternion(_hq).add(_hp);
    _b.copy(target).applyQuaternion(_hq).add(_hp);
    // 膝盖朝向：身体前方（可向两侧偏），略微朝上，腿水平时膝盖仍朝前
    _pole.set(Math.sin(knee + yaw * 0.5), 0.12, Math.cos(knee + yaw * 0.5)).applyQuaternion(_hq);
    solveTwoBone(_a, _b, THIGH, SHIN, _pole, 1, _q1, _q2);
    // 脚掌：身体空间里绝对水平（只受脚尖朝向与俯仰影响）
    _q3.setFromEuler(_e.set(pitch, yaw, 0, 'YXZ'));
    const thigh = side === 1 ? b.thighL : b.thighR;
    const shin = side === 1 ? b.shinL : b.shinR;
    const foot = side === 1 ? b.footL : b.footR;
    const toeB = side === 1 ? b.toeL : b.toeR;
    thigh.quaternion.copy(_hqInv).multiply(_q1);
    shin.quaternion.copy(_q1).invert().multiply(_q2);
    foot.quaternion.copy(_q2).invert().multiply(_q3);
    toeB.rotation.set(toe, 0, 0);
  }

  private solveArm(side: 1 | -1, reach: V3, w: number): void {
    const b = this.b;
    const upper = side === 1 ? b.upperArmL : b.upperArmR;
    const fore = side === 1 ? b.foreArmL : b.foreArmR;
    const hand = side === 1 ? b.handL : b.handR;
    const clav = side === 1 ? b.clavL : b.clavR;
    upper.getWorldPosition(_a);
    _b.copy(reach);
    this.body.localToWorld(_b);
    // 手肘朝外、朝下
    _pole.set(side * 0.7, -0.6, -0.35).transformDirection(this.body.matrixWorld);
    solveTwoBone(_a, _b, UPPER_ARM, FORE_ARM, _pole, -1, _q1, _q2);
    clav.getWorldQuaternion(_pq);
    _q3.copy(_pq).invert().multiply(_q1);
    upper.quaternion.slerp(_q3, w);
    _q3.copy(_q1).invert().multiply(_q2);
    fore.quaternion.slerp(_q3, w);
    // 手掌贴墙：手指朝上、掌心朝墙，并随壁面坡度俯仰
    _q3.setFromEuler(_e.set(this.wallTilt, -side * (Math.PI / 2), Math.PI, 'YXZ'));
    this.body.getWorldQuaternion(_pq);
    _pq.multiply(_q3);
    _q3.copy(_q2).invert().multiply(_pq);
    hand.quaternion.slerp(_q3, w);
  }
}
