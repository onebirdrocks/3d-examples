import * as THREE from 'three';
import { smoothstep } from '../core/math';

/**
 * 角色建模的几何内核。
 *
 * 整个人物（身体、头发、五官、衣服、装备）最终合并成一个带蒙皮权重的 BufferGeometry：
 * 每个顶点有 position / normal / color（线性空间）/ aMat（高光、锐度、自发光、描边倍率）/ skinIndex / skinWeight。
 * 各模块只负责往 MeshBuilder 里添加零件，权重与着色参数在这里统一落盘。
 *
 * 约定：模型空间里脚底 y = 0，面向 +z，左侧是 +x，单位米。
 */

/** 逐零件的着色参数，写进顶点的 aMat。 */
export interface Shading {
  /** 高光强度 0..1：布料 ~0，皮肤 ~0.06，皮革 ~0.3，黄铜 ~0.9。 */
  spec?: number;
  /** 高光锐度 0..1：越大高光越集中。 */
  gloss?: number;
  /**
   * 自发光强度。正值走「能量通道」：颜色 = 材质的 uEmissive × 这个值（风能核心、能量纹路）；
   * 负值是「自发光本来的顶点色」：亮度 = 顶点色 × |值|（眼睛高光、腰间的灯）。默认 0。
   */
  emissive?: number;
  /** 描边粗细倍率：0 不描边（眼睛、眉毛这类细节），1 标准。 */
  outline?: number;
  /** 织物纹理强度 0..1：只有布料（探险服、裤子、围巾、斗篷）需要，皮肤和皮革不要给。 */
  fabric?: number;
}

const DEFAULT_SHADING: Required<Shading> = { spec: 0, gloss: 0.3, emissive: 0, outline: 1, fabric: 0 };

/** 按顶点位置给出骨骼权重：[骨骼名, 权重] 列表，最多 4 项。 */
export type WeightFn = (p: THREE.Vector3) => Array<[string, number]>;

export interface AddOptions {
  /** 默认颜色（sRGB）。几何体自带 color 属性时以几何体为准。 */
  color?: string;
  shading?: Shading;
  /** 整体绑定到一根骨骼。 */
  bone?: string;
  /** 或者按位置计算权重。 */
  weights?: WeightFn;
  /** 局部 → 模型空间的变换。 */
  matrix?: THREE.Matrix4;
  /** 环境光遮蔽：乘到顶点色上（0..1），可以是常数或按位置计算。 */
  ao?: number | ((p: THREE.Vector3) => number);
  /** 逐顶点调色（在默认色之上），用来画腮红、渐变、缝线阴影。 */
  tint?: (p: THREE.Vector3, c: THREE.Color) => void;
}

/** 把 L / R 骨骼名互换（lockL1 ↔ lockR1、upperArmL ↔ upperArmR）。 */
export function swapLR(name: string): string {
  const last = name[name.length - 1];
  if (last === 'L') return name.slice(0, -1) + 'R';
  if (last === 'R') return name.slice(0, -1) + 'L';
  return name;
}

const MIRROR_X = new THREE.Matrix4().makeScale(-1, 1, 1);

/** 收集零件并合并成一个带蒙皮属性的几何体。 */
export class MeshBuilder {
  private readonly pos: number[] = [];
  private readonly nrm: number[] = [];
  private readonly col: number[] = [];
  private readonly mat: number[] = [];
  private readonly fab: number[] = [];
  private readonly si: number[] = [];
  private readonly sw: number[] = [];
  private readonly idx: number[] = [];
  private readonly v = new THREE.Vector3();
  private readonly n = new THREE.Vector3();
  private readonly c = new THREE.Color();
  private readonly nm = new THREE.Matrix3();

  constructor(private readonly indexOf: (name: string) => number) {}

  get vertexCount(): number {
    return this.pos.length / 3;
  }

  /** 添加一个零件。几何体不会被修改。 */
  add(geo: THREE.BufferGeometry, o: AddOptions): void {
    if (!o.bone && !o.weights) throw new Error('add() 需要 bone 或 weights');
    const p = geo.getAttribute('position') as THREE.BufferAttribute;
    let n = geo.getAttribute('normal') as THREE.BufferAttribute | undefined;
    if (!n) {
      geo.computeVertexNormals();
      n = geo.getAttribute('normal') as THREE.BufferAttribute;
    }
    const gc = geo.getAttribute('color') as THREE.BufferAttribute | undefined;
    const base = this.pos.length / 3;
    const m = o.matrix;
    let flip = false;
    if (m) {
      this.nm.getNormalMatrix(m);
      flip = m.determinant() < 0;
    }
    const sh = { ...DEFAULT_SHADING, ...o.shading };
    const def = new THREE.Color(o.color ?? '#ffffff');
    for (let i = 0; i < p.count; i++) {
      this.v.fromBufferAttribute(p, i);
      this.n.fromBufferAttribute(n, i);
      if (m) {
        this.v.applyMatrix4(m);
        this.n.applyMatrix3(this.nm).normalize();
      }
      if (gc) this.c.fromBufferAttribute(gc, i);
      else this.c.copy(def);
      const ao = typeof o.ao === 'function' ? o.ao(this.v) : (o.ao ?? 1);
      this.c.multiplyScalar(ao);
      if (o.tint) o.tint(this.v, this.c);

      const ws: Array<[number, number]> = [];
      let sum = 0;
      const list: Array<[string, number]> = o.weights ? o.weights(this.v) : [[o.bone as string, 1]];
      for (const [name, w] of list) {
        if (w <= 1e-4) continue;
        ws.push([this.indexOf(name), w]);
        sum += w;
      }
      if (ws.length === 0) throw new Error('顶点没有骨骼权重');
      ws.sort((a, b) => b[1] - a[1]);
      if (ws.length > 4) ws.length = 4;
      sum = ws.reduce((s, w) => s + w[1], 0);

      this.pos.push(this.v.x, this.v.y, this.v.z);
      this.nrm.push(this.n.x, this.n.y, this.n.z);
      this.col.push(this.c.r, this.c.g, this.c.b);
      this.mat.push(sh.spec, sh.gloss, sh.emissive, sh.outline);
      this.fab.push(sh.fabric);
      for (let k = 0; k < 4; k++) {
        this.si.push(ws[k] ? ws[k][0] : 0);
        this.sw.push(ws[k] ? ws[k][1] / sum : 0);
      }
    }
    const index = geo.getIndex();
    const count = index ? index.count : p.count;
    for (let i = 0; i + 2 < count; i += 3) {
      const a = base + (index ? index.getX(i) : i);
      const b = base + (index ? index.getX(i + 1) : i + 1);
      const d = base + (index ? index.getX(i + 2) : i + 2);
      if (flip) this.idx.push(a, d, b);
      else this.idx.push(a, b, d);
    }
  }

  /** 添加一个零件和它关于 x = 0 的镜像（左右骨骼名自动互换）。 */
  addSym(geo: THREE.BufferGeometry, o: AddOptions): void {
    this.add(geo, o);
    const local = o.matrix;
    const matrix = local ? MIRROR_X.clone().multiply(local) : MIRROR_X;
    const weights = o.weights
      ? (p: THREE.Vector3): Array<[string, number]> => {
          const q = new THREE.Vector3(-p.x, p.y, p.z);
          return o.weights!(q).map(([name, w]) => [swapLR(name), w] as [string, number]);
        }
      : undefined;
    this.add(geo, { ...o, matrix, weights, bone: o.bone ? swapLR(o.bone) : undefined });
  }

  build(): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.nrm, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    g.setAttribute('aMat', new THREE.Float32BufferAttribute(this.mat, 4));
    g.setAttribute('aFab', new THREE.Float32BufferAttribute(this.fab, 1));
    g.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(this.si, 4));
    g.setAttribute('skinWeight', new THREE.Float32BufferAttribute(this.sw, 4));
    g.setIndex(this.idx);
    g.computeBoundingBox();
    g.computeBoundingSphere();
    return g;
  }
}

/* ---------------- 权重 ---------------- */

/** 整体绑定到一根骨骼。 */
export const rigid = (bone: string): WeightFn => () => [[bone, 1]];

/**
 * 两节肢体的权重：关节坐标 `joint` 的一侧是 `upper`，另一侧是 `lower`，在 ±soft 的范围内平滑过渡。
 * down = true 表示肢体沿坐标减小方向延伸（手臂、腿都沿 -y）。
 */
export function limbWeights(upper: string, lower: string, joint: number, axis: 0 | 1 | 2 = 1, soft = 0.045, down = true): WeightFn {
  return (p) => {
    const v = p.getComponent(axis);
    const t = down ? smoothstep(joint + soft, joint - soft, v) : smoothstep(joint - soft, joint + soft, v);
    if (t <= 0.002) return [[upper, 1]];
    if (t >= 0.998) return [[lower, 1]];
    return [
      [upper, 1 - t],
      [lower, t],
    ];
  };
}

/** 三节链式权重（例如 大腿 → 小腿 → 脚，或 上臂 → 前臂 → 手）。joints 是两个关节的坐标，down 含义同 limbWeights。 */
export function chainWeights(bones: [string, string, string], joints: [number, number], axis: 0 | 1 | 2 = 1, soft = 0.045, down = true): WeightFn {
  const step = (joint: number, v: number): number => (down ? smoothstep(joint + soft, joint - soft, v) : smoothstep(joint - soft, joint + soft, v));
  return (p) => {
    const v = p.getComponent(axis);
    const t0 = step(joints[0], v);
    const t1 = step(joints[1], v);
    const out: Array<[string, number]> = [];
    if (1 - t0 > 0.002) out.push([bones[0], 1 - t0]);
    if (t0 * (1 - t1) > 0.002) out.push([bones[1], t0 * (1 - t1)]);
    if (t1 > 0.002) out.push([bones[2], t1]);
    return out;
  };
}

/* ---------------- 基础几何体 ---------------- */

export interface LoftRing {
  /** 截面中心。 */
  p: THREE.Vector3;
  /** 沿截面「侧向」轴的半宽。 */
  rx: number;
  /** 沿截面「前向」轴的半厚。 */
  rz: number;
  /** 超椭圆指数：2 是椭圆，越大越接近圆角矩形。 */
  n?: number;
  /** 绕路径切线的扭转（弧度）。 */
  twist?: number;
  /** 这一圈的颜色（sRGB 十六进制）；不填就用 LoftOptions.color。 */
  color?: string;
}

export interface LoftOptions {
  /** 截面分段数，默认 14。 */
  sides?: number;
  /** 截面「侧向」轴的参考方向，默认 +x；会被投影到与切线垂直的平面上。 */
  side?: THREE.Vector3;
  /** 起点封口（硬边）。 */
  capStart?: boolean;
  /** 终点封口（硬边）。 */
  capEnd?: boolean;
  /** 默认颜色（sRGB）。 */
  color?: string;
}

/**
 * 沿一串截面放样成一根管子：躯干、四肢、靴子、手指、发束、皮带、围巾都可以用它。
 * 截面是超椭圆（rx 侧向半宽、rz 前向半厚），沿路径用平行移动的标架保持朝向稳定。
 * 法线是平滑的；需要硬边时用 capStart / capEnd，或者把零件拆成几段。
 */
export function loft(rings: LoftRing[], o: LoftOptions = {}): THREE.BufferGeometry {
  const sides = o.sides ?? 14;
  const sideRef = (o.side ?? new THREE.Vector3(1, 0, 0)).clone().normalize();
  const count = rings.length;
  const pos: number[] = [];
  const col: number[] = [];
  const idx: number[] = [];
  const t = new THREE.Vector3();
  const s = new THREE.Vector3();
  const f = new THREE.Vector3();
  const tmpC = new THREE.Color();
  let anyColor = false;
  for (const r of rings) if (r.color !== undefined) anyColor = true;
  // 几何体自带颜色时 add() 会忽略它的 color 参数，所以这里必须把默认色写进每一圈，否则没标颜色的截面会变成白色
  if (anyColor && o.color === undefined) throw new Error('loft: 部分截面带颜色时，必须给 LoftOptions.color 作为默认色');

  for (let i = 0; i < count; i++) {
    const r = rings[i];
    t.subVectors(rings[Math.min(count - 1, i + 1)].p, rings[Math.max(0, i - 1)].p);
    if (t.lengthSq() < 1e-12) t.set(0, 1, 0);
    t.normalize();
    s.copy(sideRef).addScaledVector(t, -sideRef.dot(t));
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
    const e = 2 / (r.n ?? 2);
    tmpC.set(r.color ?? o.color ?? '#ffffff');
    for (let j = 0; j < sides; j++) {
      const a = (j / sides) * Math.PI * 2;
      const ca = Math.cos(a);
      const sa = Math.sin(a);
      const x = Math.sign(ca) * Math.pow(Math.abs(ca), e) * r.rx;
      const z = Math.sign(sa) * Math.pow(Math.abs(sa), e) * r.rz;
      pos.push(r.p.x + s.x * x + f.x * z, r.p.y + s.y * x + f.y * z, r.p.z + s.z * x + f.z * z);
      if (anyColor) col.push(tmpC.r, tmpC.g, tmpC.b);
    }
  }
  for (let i = 0; i < count - 1; i++) {
    for (let j = 0; j < sides; j++) {
      const a = i * sides + j;
      const b = i * sides + ((j + 1) % sides);
      idx.push(a, a + sides, b, b, a + sides, b + sides);
    }
  }
  const cap = (ringIndex: number, start: boolean): void => {
    const r = rings[ringIndex];
    const base = pos.length / 3;
    tmpC.set(r.color ?? o.color ?? '#ffffff');
    // 单独复制一圈顶点，封口才是硬边
    for (let j = 0; j < sides; j++) {
      const k = (ringIndex * sides + j) * 3;
      pos.push(pos[k], pos[k + 1], pos[k + 2]);
      if (anyColor) col.push(tmpC.r, tmpC.g, tmpC.b);
    }
    pos.push(r.p.x, r.p.y, r.p.z);
    if (anyColor) col.push(tmpC.r, tmpC.g, tmpC.b);
    const center = base + sides;
    for (let j = 0; j < sides; j++) {
      const a = base + j;
      const b = base + ((j + 1) % sides);
      if (start) idx.push(center, a, b);
      else idx.push(center, b, a);
    }
  };
  if (o.capStart) cap(0, true);
  if (o.capEnd) cap(count - 1, false);

  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  if (anyColor) g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

/** 沿一串点的圆管（半径可沿长度变化）。 */
export function tube(points: THREE.Vector3[], radius: number | ((t: number) => number), sides = 6, o: LoftOptions = {}): THREE.BufferGeometry {
  const n = points.length;
  return loft(
    points.map((p, i) => {
      const r = typeof radius === 'function' ? radius(n > 1 ? i / (n - 1) : 0) : radius;
      return { p, rx: r, rz: r };
    }),
    { ...o, sides },
  );
}

/** 椭球（缩放已经烘进几何体）。 */
export function ellipsoid(rx: number, ry: number, rz: number, seg = 14): THREE.BufferGeometry {
  return new THREE.SphereGeometry(1, seg, Math.max(6, Math.round(seg * 0.7))).scale(rx, ry, rz);
}

/** 旋转体：profile 是 [半径, 高度] 列表，绕 y 轴旋转。 */
export function lathe(profile: Array<[number, number]>, sides = 12): THREE.BufferGeometry {
  const g = new THREE.LatheGeometry(
    profile.map(([r, y]) => new THREE.Vector2(Math.max(r, 1e-4), y)),
    sides,
  );
  g.deleteAttribute('uv');
  return g;
}

/** 硬边（平面着色）。 */
export function flat(geo: THREE.BufferGeometry): THREE.BufferGeometry {
  const g = geo.index ? geo.toNonIndexed() : geo;
  g.computeVertexNormals();
  return g;
}

/** 圆角盒：宽 x、高 y、深 z，bevel 是圆角占短边的比例。 */
export function rbox(w: number, h: number, d: number, bevel = 0.25, sides = 12): THREE.BufferGeometry {
  const b = Math.min(w, h, d) * bevel;
  const ring = (y: number, k: number): LoftRing => ({ p: new THREE.Vector3(0, y, 0), rx: (w / 2) * k, rz: (d / 2) * k, n: 5 });
  return loft([ring(-h / 2, 0.8), ring(-h / 2 + b, 1), ring(h / 2 - b, 1), ring(h / 2, 0.8)], { sides, capStart: true, capEnd: true });
}

/** 在局部坐标系里摆位的小工具：平移 + XYZ 欧拉角。 */
export function place(x: number, y: number, z: number, rx = 0, ry = 0, rz = 0): THREE.Matrix4 {
  return new THREE.Matrix4().compose(new THREE.Vector3(x, y, z), new THREE.Quaternion().setFromEuler(new THREE.Euler(rx, ry, rz)), new THREE.Vector3(1, 1, 1));
}
