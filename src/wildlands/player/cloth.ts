import * as THREE from 'three';
import type { Rig } from './rig';

/**
 * 布料与辅助物理：Verlet 积分 + 基于位置的距离约束（PBD）。
 *
 * 三种用法：
 *  - Cloth：一张质点网格（斗篷披挂、外衣下摆、围巾飘带）。钉死的质点由外部每帧摆到骨骼上，
 *    其余质点受重力、风、惯性与碰撞影响。
 *  - BoneChain：一串骨骼（马尾、鬓发、围巾飘带、腰间的灯与工具包）。质点跟着骨骼走，
 *    模拟结果再写回骨骼旋转，所以这些部件仍然是主网格的一部分（一次 draw call）。
 *  - bodyCapsules：把骨骼位置换成人体的碰撞胶囊。
 *
 * 每种布料的重力、阻尼、空气阻力、形状记忆都单独给参数，所以不会所有布料同一个频率摆动。
 */

/** 碰撞胶囊（世界空间）：线段 a→b，半径 r。 */
export interface Capsule {
  ax: number;
  ay: number;
  az: number;
  bx: number;
  by: number;
  bz: number;
  r: number;
}

const GRAVITY = 9.8;
/** 单步最长 1/30 秒；再长就拆成几步，免得布料炸开。 */
const MAX_STEP = 1 / 30;

function collide(p: Float32Array, i3: number, capsules: readonly Capsule[] | undefined, radius: number): void {
  if (!capsules) return;
  // 逐个胶囊把质点推出去（推完一个接着看下一个）：只推第一个命中的胶囊时，
  // 贴着大胶囊的质点永远轮不到后面的小胶囊，会从它里面穿过去。
  let x = p[i3];
  let y = p[i3 + 1];
  let z = p[i3 + 2];
  for (let c = 0; c < capsules.length; c++) {
    const k = capsules[c];
    const dx = k.bx - k.ax;
    const dy = k.by - k.ay;
    const dz = k.bz - k.az;
    const l2 = dx * dx + dy * dy + dz * dz;
    let t = l2 > 1e-10 ? ((x - k.ax) * dx + (y - k.ay) * dy + (z - k.az) * dz) / l2 : 0;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const cx = k.ax + dx * t;
    const cy = k.ay + dy * t;
    const cz = k.az + dz * t;
    const ex = x - cx;
    const ey = y - cy;
    const ez = z - cz;
    const d2 = ex * ex + ey * ey + ez * ez;
    const r = k.r + radius;
    if (d2 < r * r && d2 > 1e-12) {
      const d = Math.sqrt(d2);
      const push = (r - d) / d;
      x += ex * push;
      y += ey * push;
      z += ez * push;
    }
  }
  p[i3] = x;
  p[i3 + 1] = y;
  p[i3 + 2] = z;
}

export interface ClothOptions {
  rows: number;
  cols: number;
  /** 质点的静止位置（只用来算约束长度与初始状态），长度 rows*cols*3。 */
  rest: ArrayLike<number>;
  /** 列方向首尾相接（裙摆、袖口）。 */
  wrap?: boolean;
  /** 约束迭代次数，默认 4。 */
  iterations?: number;
  /** 每 1/60 秒保留的速度比例，默认 0.975。 */
  damping?: number;
  /** 重力倍率，默认 1。 */
  gravity?: number;
  /** 空气阻力：越大越容易被风带走，默认 1。 */
  drag?: number;
  /** 结构约束刚度 0..1，默认 1。 */
  stretch?: number;
  /** 弯曲约束刚度 0..1，默认 0.25。 */
  bend?: number;
  /** 质点自身的碰撞半径（米），默认 0.012。 */
  radius?: number;
}

export class Cloth {
  readonly rows: number;
  readonly cols: number;
  readonly count: number;
  /** 当前位置（世界空间）。 */
  readonly pos: Float32Array;
  /** 锚点目标（世界空间）：pin > 0 的质点每步被拉向这里，pin = 1 时直接钉死。 */
  readonly target: Float32Array;
  /** 锚点强度：1 完全钉死，0 完全自由，中间值是软锚点（跟着目标走，但会滞后、摆动）。 */
  readonly pin: Float32Array;
  private readonly prev: Float32Array;
  private readonly linkA: Uint16Array;
  private readonly linkB: Uint16Array;
  private readonly linkLen: Float32Array;
  private readonly linkK: Float32Array;
  private scale = 1;
  /** 收纳形状下的约束长度（可选）；设定后用 blend 在它与展开形状之间插值。 */
  private linkStow: Float32Array | null = null;
  private blend = 1;
  private readonly o: Required<Omit<ClothOptions, 'rest' | 'rows' | 'cols'>>;

  constructor(o: ClothOptions) {
    const rows = o.rows;
    const cols = o.cols;
    const count = rows * cols;
    if (o.rest.length !== count * 3) throw new Error('Cloth: rest 的长度必须是 rows*cols*3');
    this.rows = rows;
    this.cols = cols;
    this.count = count;
    this.o = {
      wrap: o.wrap ?? false,
      iterations: o.iterations ?? 4,
      damping: o.damping ?? 0.975,
      gravity: o.gravity ?? 1,
      drag: o.drag ?? 1,
      stretch: o.stretch ?? 1,
      bend: o.bend ?? 0.25,
      radius: o.radius ?? 0.012,
    };
    this.pos = new Float32Array(o.rest);
    this.prev = new Float32Array(o.rest);
    this.target = new Float32Array(o.rest);
    this.pin = new Float32Array(count);
    const a: number[] = [];
    const b: number[] = [];
    const k: number[] = [];
    const link = (i: number, j: number, kk: number): void => {
      a.push(i);
      b.push(j);
      k.push(kk);
    };
    const id = (r: number, c: number): number => r * cols + c;
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        if (c + 1 < cols) link(id(r, c), id(r, c + 1), this.o.stretch);
        else if (this.o.wrap && cols > 2) link(id(r, c), id(r, 0), this.o.stretch);
        if (r + 1 < rows) {
          link(id(r, c), id(r + 1, c), this.o.stretch);
          if (c + 1 < cols) {
            link(id(r, c), id(r + 1, c + 1), this.o.stretch * 0.6);
            link(id(r, c + 1), id(r + 1, c), this.o.stretch * 0.6);
          } else if (this.o.wrap && cols > 2) {
            link(id(r, c), id(r + 1, 0), this.o.stretch * 0.6);
            link(id(r, 0), id(r + 1, c), this.o.stretch * 0.6);
          }
        }
        if (this.o.bend > 0) {
          if (c + 2 < cols) link(id(r, c), id(r, c + 2), this.o.bend);
          if (r + 2 < rows) link(id(r, c), id(r + 2, c), this.o.bend);
        }
      }
    }
    this.linkA = Uint16Array.from(a);
    this.linkB = Uint16Array.from(b);
    this.linkK = Float32Array.from(k);
    this.linkLen = new Float32Array(a.length);
    for (let i = 0; i < a.length; i++) this.linkLen[i] = this.dist(a[i], b[i], o.rest);
  }

  private dist(i: number, j: number, src: ArrayLike<number>): number {
    const dx = src[i * 3] - src[j * 3];
    const dy = src[i * 3 + 1] - src[j * 3 + 1];
    const dz = src[i * 3 + 2] - src[j * 3 + 2];
    return Math.sqrt(dx * dx + dy * dy + dz * dz);
  }

  /** 设定某个质点的锚点强度。 */
  setPin(i: number, v: number): void {
    this.pin[i] = v;
  }

  /** 设定某个质点的锚点目标（世界空间）。锚点每帧这样摆到骨骼或骨架上。 */
  setTarget(i: number, x: number, y: number, z: number): void {
    const k = i * 3;
    this.target[k] = x;
    this.target[k + 1] = y;
    this.target[k + 2] = z;
  }

  /** 把一个质点直接放到指定位置（初始化、传送）。 */
  setPos(i: number, x: number, y: number, z: number): void {
    const k = i * 3;
    this.pos[k] = this.prev[k] = this.target[k] = x;
    this.pos[k + 1] = this.prev[k + 1] = this.target[k + 1] = y;
    this.pos[k + 2] = this.prev[k + 2] = this.target[k + 2] = z;
  }

  /**
   * 整体缩放所有约束的静止长度（默认 1）。
   * 织风斗篷的织物收纳时是压缩的、展开时才恢复真实尺寸，约束长度要跟着展开程度变。
   */
  setScale(k: number): void {
    this.scale = k;
  }

  /**
   * 设定「收纳形状」的约束长度：按 rest2 里各质点的距离重新量一遍每根约束。
   * 展开形状里斜向（剪切）约束的长度与收纳形状不成比例——展开时相邻两列的连线大半沿着肋的方向，
   * 收纳时却是垂直于肋的锯齿——整体缩放做不到自洽，布面会被斜向约束扯乱；
   * 所以收纳形状单独量一套，再用 setBlend 插值。
   */
  setStowShape(rest: ArrayLike<number>): void {
    if (rest.length !== this.count * 3) throw new Error('Cloth: 收纳形状的长度必须是 rows*cols*3');
    const a = this.linkStow ?? (this.linkStow = new Float32Array(this.linkLen.length));
    for (let i = 0; i < a.length; i++) a[i] = this.dist(this.linkA[i], this.linkB[i], rest);
  }

  /** 约束长度在两套形状之间的插值：0 = 收纳形状，1 = 构造时的展开形状。 */
  setBlend(t: number): void {
    this.blend = t < 0 ? 0 : t > 1 ? 1 : t;
  }

  /** 推进模拟。wind 是世界空间的风速（m/s）。 */
  step(dt: number, wind: THREE.Vector3, capsules?: readonly Capsule[]): void {
    const n = Math.max(1, Math.ceil(dt / MAX_STEP));
    const h = dt / n;
    for (let s = 0; s < n; s++) this.stepOnce(h, wind, capsules);
  }

  private stepOnce(h: number, wind: THREE.Vector3, capsules: readonly Capsule[] | undefined): void {
    const { pos, prev, pin, target } = this;
    const damp = Math.pow(this.o.damping, h * 60);
    const gy = -GRAVITY * this.o.gravity * h * h;
    const kd = 1.6 * this.o.drag * h;
    for (let i = 0; i < this.count; i++) {
      const k = i * 3;
      const p = pin[i];
      if (p >= 0.999) {
        pos[k] = target[k];
        pos[k + 1] = target[k + 1];
        pos[k + 2] = target[k + 2];
        continue;
      }
      const vx = (pos[k] - prev[k]) * damp;
      const vy = (pos[k + 1] - prev[k + 1]) * damp;
      const vz = (pos[k + 2] - prev[k + 2]) * damp;
      prev[k] = pos[k];
      prev[k + 1] = pos[k + 1];
      prev[k + 2] = pos[k + 2];
      // 空气阻力：把质点速度拉向风速（风速 × h 才是每步的位移）
      pos[k] += vx + (wind.x * h - vx) * kd;
      pos[k + 1] += vy + gy + (wind.y * h - vy) * kd;
      pos[k + 2] += vz + (wind.z * h - vz) * kd;
      if (p > 0) {
        const ks = 1 - Math.pow(1 - p, h * 60);
        pos[k] += (target[k] - pos[k]) * ks;
        pos[k + 1] += (target[k + 1] - pos[k + 1]) * ks;
        pos[k + 2] += (target[k + 2] - pos[k + 2]) * ks;
      }
    }
    const { linkA, linkB, linkLen, linkK } = this;
    for (let it = 0; it < this.o.iterations; it++) {
      for (let l = 0; l < linkA.length; l++) {
        const i = linkA[l];
        const j = linkB[l];
        const wi = 1 - pin[i];
        const wj = 1 - pin[j];
        const w = wi + wj;
        if (w < 1e-5) continue;
        const ki = i * 3;
        const kj = j * 3;
        const dx = pos[kj] - pos[ki];
        const dy = pos[kj + 1] - pos[ki + 1];
        const dz = pos[kj + 2] - pos[ki + 2];
        const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
        if (d < 1e-7) continue;
        const stow = this.linkStow;
        const len = stow ? stow[l] + (linkLen[l] - stow[l]) * this.blend : linkLen[l] * this.scale;
        const f = ((d - len) / d) * linkK[l];
        pos[ki] += dx * f * (wi / w);
        pos[ki + 1] += dy * f * (wi / w);
        pos[ki + 2] += dz * f * (wi / w);
        pos[kj] -= dx * f * (wj / w);
        pos[kj + 1] -= dy * f * (wj / w);
        pos[kj + 2] -= dz * f * (wj / w);
      }
    }
    for (let i = 0; i < this.count; i++) if (pin[i] < 0.999) collide(pos, i * 3, capsules, this.o.radius);
  }
}

const _inv = new THREE.Matrix4();

/**
 * 把世界空间的质点位置写进网格的 position 属性（换算到 mesh 的局部空间）。
 * 布料网格是角色根节点的子节点，质点却在世界空间里模拟，所以每帧都要这样换算一次。
 * 调用后几何体的包围球不会更新——布料网格应当关掉视锥剔除（frustumCulled = false）。
 */
export function writeWorldPositions(mesh: THREE.Mesh, world: ArrayLike<number>, count = world.length / 3): void {
  const attr = mesh.geometry.getAttribute('position') as THREE.BufferAttribute;
  const arr = attr.array as Float32Array;
  mesh.updateWorldMatrix(true, false);
  _inv.copy(mesh.matrixWorld).invert();
  const e = _inv.elements;
  for (let i = 0; i < count; i++) {
    const k = i * 3;
    const x = world[k];
    const y = world[k + 1];
    const z = world[k + 2];
    arr[k] = e[0] * x + e[4] * y + e[8] * z + e[12];
    arr[k + 1] = e[1] * x + e[5] * y + e[9] * z + e[13];
    arr[k + 2] = e[2] * x + e[6] * y + e[10] * z + e[14];
  }
  attr.needsUpdate = true;
}

export interface ChainOptions {
  /** 从根到梢的骨骼名。 */
  bones: string[];
  /** 链梢的静止位置（模型空间）；不填则沿最后一节骨骼的方向外推一节。 */
  tip?: THREE.Vector3;
  /** 每 1/60 秒保留的速度比例，默认 0.92。 */
  damping?: number;
  /** 重力倍率，默认 1。 */
  gravity?: number;
  /** 空气阻力，默认 1。 */
  drag?: number;
  /** 形状记忆 0..1：越大越贴回静止造型（头发要明显，围巾飘带要小），默认 0.06。 */
  stiffness?: number;
  /** 约束迭代次数，默认 3。 */
  iterations?: number;
  /** 质点碰撞半径，默认 0.015。 */
  radius?: number;
}

const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _v = new THREE.Vector3();
const _d = new THREE.Vector3();
const _root = new THREE.Vector3();

/** 一串由模拟驱动的骨骼：马尾、鬓发、围巾飘带、腰间的灯与工具包。 */
export class BoneChain {
  private readonly bones: THREE.Bone[];
  private readonly restDir: THREE.Vector3[] = [];
  private readonly restLocal: THREE.Vector3[] = [];
  private readonly len: number[] = [];
  private readonly pos: Float32Array;
  private readonly prev: Float32Array;
  private readonly o: Required<Omit<ChainOptions, 'bones' | 'tip'>>;
  private started = false;

  constructor(
    rig: Rig,
    o: ChainOptions,
  ) {
    this.bones = o.bones.map((n) => rig.bone(n));
    this.o = {
      damping: o.damping ?? 0.92,
      gravity: o.gravity ?? 1,
      drag: o.drag ?? 1,
      stiffness: o.stiffness ?? 0.06,
      iterations: o.iterations ?? 3,
      radius: o.radius ?? 0.015,
    };
    const n = this.bones.length;
    const joints: THREE.Vector3[] = this.bones.map((b) => rig.rest[rig.indexOf(b.name)].clone());
    const tip = o.tip ? o.tip.clone() : joints[n - 1].clone().add(joints[n - 1].clone().sub(joints[Math.max(0, n - 2)]));
    // 质点 0 在第一根骨骼的位置，质点 i 在第 i 根骨骼的位置，最后一个质点是链梢
    const pts = [...joints, tip];
    for (let i = 0; i < n; i++) {
      const dir = pts[i + 1].clone().sub(pts[i]);
      this.len.push(dir.length());
      this.restDir.push(dir.clone().normalize());
      // 静止形状（相对第一根骨骼的父骨骼；所有骨骼静止旋转都是单位四元数）
      this.restLocal.push(pts[i + 1].clone().sub(pts[0]));
    }
    this.pos = new Float32Array((n + 1) * 3);
    this.prev = new Float32Array((n + 1) * 3);
  }

  /** 重新贴回静止造型（传送、复活之后调用）。 */
  reset(): void {
    this.started = false;
  }

  /** 推进模拟并把方向写回骨骼。调用前骨骼的父级世界矩阵必须已经是最新的。 */
  update(dt: number, wind: THREE.Vector3, capsules?: readonly Capsule[]): void {
    const { pos, prev, bones } = this;
    const n = bones.length;
    const parent = bones[0].parent;
    if (!parent) return;
    parent.updateWorldMatrix(true, false);
    parent.getWorldQuaternion(_q);
    bones[0].getWorldPosition(_root);
    if (!this.started) {
      for (let i = 0; i <= n; i++) {
        _v.copy(this.restLocal[Math.min(i, n - 1)]).applyQuaternion(_q).add(_root);
        pos[i * 3] = prev[i * 3] = _v.x;
        pos[i * 3 + 1] = prev[i * 3 + 1] = _v.y;
        pos[i * 3 + 2] = prev[i * 3 + 2] = _v.z;
      }
      this.started = true;
    }
    pos[0] = _root.x;
    pos[1] = _root.y;
    pos[2] = _root.z;

    const steps = Math.max(1, Math.ceil(dt / MAX_STEP));
    const h = dt / steps;
    for (let s = 0; s < steps; s++) {
      const damp = Math.pow(this.o.damping, h * 60);
      const gy = -GRAVITY * this.o.gravity * h * h;
      const kd = 1.6 * this.o.drag * h;
      const ks = 1 - Math.pow(1 - this.o.stiffness, h * 60);
      for (let i = 1; i <= n; i++) {
        const k = i * 3;
        const vx = (pos[k] - prev[k]) * damp;
        const vy = (pos[k + 1] - prev[k + 1]) * damp;
        const vz = (pos[k + 2] - prev[k + 2]) * damp;
        prev[k] = pos[k];
        prev[k + 1] = pos[k + 1];
        prev[k + 2] = pos[k + 2];
        pos[k] += vx + (wind.x * h - vx) * kd;
        pos[k + 1] += vy + gy + (wind.y * h - vy) * kd;
        pos[k + 2] += vz + (wind.z * h - vz) * kd;
        _v.copy(this.restLocal[i - 1]).applyQuaternion(_q).add(_root);
        pos[k] += (_v.x - pos[k]) * ks;
        pos[k + 1] += (_v.y - pos[k + 1]) * ks;
        pos[k + 2] += (_v.z - pos[k + 2]) * ks;
      }
      for (let it = 0; it < this.o.iterations; it++) {
        for (let i = 1; i <= n; i++) {
          const k = i * 3;
          const dx = pos[k] - pos[k - 3];
          const dy = pos[k + 1] - pos[k - 2];
          const dz = pos[k + 2] - pos[k - 1];
          const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
          if (d < 1e-7) continue;
          const f = (d - this.len[i - 1]) / d;
          pos[k] -= dx * f;
          pos[k + 1] -= dy * f;
          pos[k + 2] -= dz * f;
        }
      }
      for (let i = 1; i <= n; i++) collide(pos, i * 3, capsules, this.o.radius);
    }

    // 写回骨骼：每根骨骼转到「指向下一个质点」的方向（最短弧，不引入扭转）
    _q2.copy(_q);
    for (let i = 0; i < n; i++) {
      const k = (i + 1) * 3;
      _d.set(pos[k] - pos[i * 3], pos[k + 1] - pos[i * 3 + 1], pos[k + 2] - pos[i * 3 + 2]);
      if (_d.lengthSq() < 1e-10) _d.copy(this.restDir[i]).applyQuaternion(_q2);
      _d.normalize().applyQuaternion(_q2.invert());
      bones[i].quaternion.setFromUnitVectors(this.restDir[i], _d);
      _q2.copy(_q).multiply(bones[i].quaternion);
      _q.copy(_q2);
    }
    bones[0].updateMatrixWorld(true);  }
}

/** 骨骼名 → 碰撞胶囊的半径（躯干、头、四肢）。 */
const CAPSULE_DEFS: ReadonlyArray<readonly [string, string, number]> = [
  ['hips', 'chest', 0.125],
  ['chest', 'neck', 0.13],
  ['head', 'head', 0.1],
  ['thighL', 'shinL', 0.085],
  ['shinL', 'footL', 0.062],
  ['thighR', 'shinR', 0.085],
  ['shinR', 'footR', 0.062],
  ['upperArmL', 'foreArmL', 0.05],
  ['foreArmL', 'handL', 0.042],
  ['upperArmR', 'foreArmR', 0.05],
  ['foreArmR', 'handR', 0.042],
];

/**
 * 用当前骨骼的世界位置生成人体碰撞胶囊。头部用「头心」代替头骨底部：
 * 胶囊的两个端点都取头骨中心，半径取头半径。
 */
export function bodyCapsules(rig: Rig, out: Capsule[]): Capsule[] {
  const p = new THREE.Vector3();
  for (let i = 0; i < CAPSULE_DEFS.length; i++) {
    const [a, b, r] = CAPSULE_DEFS[i];
    const c = out[i] ?? (out[i] = { ax: 0, ay: 0, az: 0, bx: 0, by: 0, bz: 0, r });
    rig.bone(a).getWorldPosition(p);
    c.ax = p.x;
    c.ay = p.y;
    c.az = p.z;
    if (a === 'head') {
      p.y += 0.1;
      c.bx = p.x;
      c.by = p.y;
      c.bz = p.z;
    } else {
      rig.bone(b).getWorldPosition(p);
      c.bx = p.x;
      c.by = p.y;
      c.bz = p.z;
    }
    c.r = r;
  }
  out.length = CAPSULE_DEFS.length;
  return out;
}
