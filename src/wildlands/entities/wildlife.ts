/**
 * 野生生物系统 —— 飞鸟群 / 林间小鸟 / 蝴蝶 / 镜湖鱼群 / 萤火虫 / 绒团兽。
 *
 * 设计要点：
 * - 全部程序化建模。每个物种的身体（头、翅、耳、尾……）由若干变形球体与三角面片
 *   拼成一个 BufferGeometry，用顶点色区分部位，整群生物共用一个 InstancedMesh，
 *   因此整个系统只有 6 个 draw call。
 * - 动画写在顶点着色器里（onBeforeCompile 注入），CPU 每帧只写 instanceMatrix，
 *   不分配任何临时对象。
 * - 布局由 makeRng(固定种子) 决定，每次进入游戏完全一致；只落在有草/森林地表、
 *   不在水里、坡度平缓的位置。
 */

import * as THREE from 'three';

import { LANDMARK, WORLD_HALF } from '../config';
import { clamp, damp, dampAngle, makeRng, TAU } from '../core/math';
import { Noise2D } from '../core/noise';
import type { QualityLevel, WorldQuery } from '../types';
import { injectAtmo } from '../world/atmosphere';

/* ------------------------------------------------------------------ */
/* 公共接口                                                            */
/* ------------------------------------------------------------------ */

export interface WildlifeApi {
  /** 每帧调用。time 为累计秒数。 */
  update(dt: number, time: number, camera: THREE.Camera): void;
  /** 玩家奔跑、落地、挥剑时惊起附近的生物。 */
  startle(x: number, y: number, z: number, radius: number): void;
  dispose(): void;
}

/* ------------------------------------------------------------------ */
/* 常量                                                                */
/* ------------------------------------------------------------------ */

const SEED = 0x51d3a7;

/** 生物活动半径上限。 */
const LIMIT = WORLD_HALF - 40;

const QUALITY_SCALE: Record<QualityLevel, number> = { low: 0.5, medium: 0.75, high: 1 };

/** 各物种在 high 档位下的数量。 */
const BASE_COUNT = {
  flock: 14,
  perching: 10,
  butterfly: 30,
  fish: 14,
  firefly: 60,
  fluff: 8,
} as const;

/** 顶点动画类型。 */
const ANIM_NONE = 0;
const ANIM_WING = 1; // 振翅（绕前进轴 Z）
const ANIM_WAG_Y = 2; // 摆尾（绕 Y 轴）
const ANIM_EAR = 3; // 耳朵抖动（绕 X 轴）
const ANIM_POM = 4; // 尾球摇摆（绕 X 轴）
const ANIM_NOD = 5; // 点头（绕 X 轴）

/* ------------------------------------------------------------------ */
/* 建模工具                                                            */
/* ------------------------------------------------------------------ */

type V3 = readonly [number, number, number];

/** 顶点动画描述。 */
interface Anim {
  kind: number;
  /** 旋转方向符号（左 -1 / 右 +1）。 */
  side: number;
  /** 0 = 根部（不动），1 = 末端（摆幅最大）。 */
  weight: number;
  /** 旋转中心（局部坐标）。 */
  pivot: V3;
}

const NO_ANIM: Anim = { kind: ANIM_NONE, side: 0, weight: 0, pivot: [0, 0, 0] };

/**
 * 几何累加器：把变形球体、三角面片合并成一个带顶点色与动画属性的 BufferGeometry。
 */
class GeoBuilder {
  private readonly pos: number[] = [];
  private readonly nor: number[] = [];
  private readonly col: number[] = [];
  private readonly kind: number[] = [];
  private readonly side: number[] = [];
  private readonly weight: number[] = [];
  private readonly piv: number[] = [];

  /** 三角形（逆时针为正面；材质为双面，不依赖绕序）。 */
  addTri(
    a: V3,
    b: V3,
    c: V3,
    color: THREE.Color,
    ka: Anim,
    kb: Anim,
    kc: Anim,
  ): void {
    const ux = b[0] - a[0];
    const uy = b[1] - a[1];
    const uz = b[2] - a[2];
    const vx = c[0] - a[0];
    const vy = c[1] - a[1];
    const vz = c[2] - a[2];
    let nx = uy * vz - uz * vy;
    let ny = uz * vx - ux * vz;
    let nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz);
    if (len > 1e-8) {
      nx /= len;
      ny /= len;
      nz /= len;
    }
    this.pushVertex(a, nx, ny, nz, color, ka);
    this.pushVertex(b, nx, ny, nz, color, kb);
    this.pushVertex(c, nx, ny, nz, color, kc);
  }

  /** 四边形（拆成两个三角形）。 */
  addQuad(
    a: V3,
    b: V3,
    c: V3,
    d: V3,
    color: THREE.Color,
    ka: Anim,
    kb: Anim,
    kc: Anim,
    kd: Anim,
  ): void {
    this.addTri(a, b, c, color, ka, kb, kc);
    this.addTri(a, c, d, color, ka, kc, kd);
  }

  /**
   * 变形球体（椭球）。taper > 0 时朝 +Z 收窄，taper < 0 时朝 +Z 变粗。
   * squash < 1 时压扁底部（趴着的样子）。
   */
  addBlob(
    center: V3,
    radii: V3,
    color: THREE.Color,
    anim: Anim,
    opts: { seg?: number; rings?: number; taper?: number; squash?: number } = {},
  ): void {
    const seg = opts.seg ?? 14;
    const rings = opts.rings ?? 9;
    const taper = opts.taper ?? 0;
    const squash = opts.squash ?? 1;
    const geo = new THREE.SphereGeometry(1, seg, rings);
    const p = geo.getAttribute('position') as THREE.BufferAttribute;
    for (let i = 0; i < p.count; i++) {
      const x = p.getX(i);
      const y = p.getY(i);
      const z = p.getZ(i);
      const k = 1 - taper * (z * 0.5 + 0.5);
      let ny = y * radii[1] * k;
      if (squash !== 1 && ny < 0) ny *= squash;
      p.setXYZ(i, x * radii[0] * k + center[0], ny + center[1], z * radii[2] + center[2]);
    }
    p.needsUpdate = true;
    geo.computeVertexNormals();
    this.addGeometry(geo, color, anim);
    geo.dispose();
  }

  /** 锥体（用于鸟喙），axis 指向 +Z / -Z / +Y。 */
  addCone(
    center: V3,
    radius: number,
    height: number,
    dir: 'z' | '-z' | 'y',
    color: THREE.Color,
    anim: Anim,
  ): void {
    const geo = new THREE.ConeGeometry(radius, height, 7, 1);
    geo.translate(0, height * 0.5, 0);
    if (dir === 'z') geo.rotateX(Math.PI * 0.5);
    else if (dir === '-z') geo.rotateX(-Math.PI * 0.5);
    geo.translate(center[0], center[1], center[2]);
    geo.computeVertexNormals();
    this.addGeometry(geo, color, anim);
    geo.dispose();
  }

  /** 任意 BufferGeometry（法线已算好）并入。 */
  addGeometry(geo: THREE.BufferGeometry, color: THREE.Color, anim: Anim): void {
    const ng = geo.index ? geo.toNonIndexed() : geo;
    const p = ng.getAttribute('position');
    const n = ng.getAttribute('normal');
    for (let i = 0; i < p.count; i++) {
      this.pushVertex(
        [p.getX(i), p.getY(i), p.getZ(i)],
        n.getX(i),
        n.getY(i),
        n.getZ(i),
        color,
        anim,
      );
    }
    if (ng !== geo) ng.dispose();
  }

  private pushVertex(v: V3, nx: number, ny: number, nz: number, color: THREE.Color, anim: Anim): void {
    this.pos.push(v[0], v[1], v[2]);
    this.nor.push(nx, ny, nz);
    this.col.push(color.r, color.g, color.b);
    this.kind.push(anim.kind);
    this.side.push(anim.side);
    this.weight.push(anim.weight);
    this.piv.push(anim.pivot[0], anim.pivot[1], anim.pivot[2]);
  }

  build(): THREE.BufferGeometry {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    geo.setAttribute('normal', new THREE.Float32BufferAttribute(this.nor, 3));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    geo.setAttribute('aKind', new THREE.Float32BufferAttribute(this.kind, 1));
    geo.setAttribute('aSide', new THREE.Float32BufferAttribute(this.side, 1));
    geo.setAttribute('aWeight', new THREE.Float32BufferAttribute(this.weight, 1));
    geo.setAttribute('aPivot', new THREE.Float32BufferAttribute(this.piv, 3));
    geo.computeBoundingSphere();
    return geo;
  }
}

/* ------------------------------------------------------------------ */
/* 顶点动画着色器                                                      */
/* ------------------------------------------------------------------ */

const ANIM_GLSL = /* glsl */ `
attribute float aPhase;
attribute float aKind;
attribute float aSide;
attribute float aWeight;
attribute float aFold;
attribute vec3 aPivot;
attribute vec3 aTint;

uniform float uTime;
uniform float uFlapRate;
uniform float uFlapAmp;
uniform float uWagRate;
uniform float uWagAmp;
uniform float uEarRate;
uniform float uEarAmp;
uniform float uHeadRate;
uniform float uHeadAmp;

mat3 axisRot(float axis, float ang) {
	float c = cos(ang);
	float s = sin(ang);
	if (axis < 0.5) return mat3(1.0, 0.0, 0.0, 0.0, c, s, 0.0, -s, c);
	if (axis < 1.5) return mat3(c, 0.0, -s, 0.0, 1.0, 0.0, s, 0.0, c);
	return mat3(c, s, 0.0, -s, c, 0.0, 0.0, 0.0, 1.0);
}

void animRot(out mat3 R) {
	R = mat3(1.0);
	float kind = aKind;
	if (kind < 0.5) return;

	float rate = uFlapRate;
	float amp = uFlapAmp;
	float axis = 2.0;
	float sgn = aSide;

	if (kind < 1.5) {
		rate = uFlapRate; amp = uFlapAmp; axis = 2.0; sgn = aSide;
	} else if (kind < 2.5) {
		rate = uWagRate; amp = uWagAmp; axis = 1.0; sgn = 1.0;
	} else if (kind < 3.5) {
		rate = uEarRate; amp = uEarAmp; axis = 0.0; sgn = aSide;
	} else if (kind < 4.5) {
		rate = uWagRate; amp = uWagAmp; axis = 0.0; sgn = 1.0;
	} else {
		rate = uHeadRate; amp = uHeadAmp; axis = 0.0; sgn = 1.0;
	}

	float ang = sin(uTime * rate + aPhase) * amp * sgn;
	if (kind < 1.5) ang *= 0.30 + 0.95 * aWeight;   // 翼尖摆幅更大
	else ang *= aWeight;

	R = axisRot(axis, ang);

	// 收翅：先绕纵轴把翅膀向身后折叠（停在枝头时收起，飞起时张开）。
	if (kind < 1.5 && aFold > 0.001) R = R * axisRot(1.0, aFold * 1.3);
}
`;

interface AnimUniforms {
  uTime: { value: number };
  uFlapRate: { value: number };
  uFlapAmp: { value: number };
  uWagRate: { value: number };
  uWagAmp: { value: number };
  uEarRate: { value: number };
  uEarAmp: { value: number };
  uHeadRate: { value: number };
  uHeadAmp: { value: number };
}

interface AnimMaterialOptions {
  flapRate: number;
  flapAmp: number;
  wagRate: number;
  wagAmp: number;
  earRate: number;
  earAmp: number;
  headRate: number;
  headAmp: number;
}

/**
 * 顶点色 + 顶点动画的 Lambert 材质。保留 three 的光照、雾与色调映射管线，
 * 只替换顶点位置与法线。
 */
function createCreatureMaterial(opts: AnimMaterialOptions): {
  material: THREE.MeshLambertMaterial;
  uniforms: AnimUniforms;
} {
  const uniforms: AnimUniforms = {
    uTime: { value: 0 },
    uFlapRate: { value: opts.flapRate },
    uFlapAmp: { value: opts.flapAmp },
    uWagRate: { value: opts.wagRate },
    uWagAmp: { value: opts.wagAmp },
    uEarRate: { value: opts.earRate },
    uEarAmp: { value: opts.earAmp },
    uHeadRate: { value: opts.headRate },
    uHeadAmp: { value: opts.headAmp },
  };

  const material = new THREE.MeshLambertMaterial({
    color: 0xffffff,
    vertexColors: true,
    side: THREE.DoubleSide,
    fog: true,
  });

  material.onBeforeCompile = (shader) => {
    injectAtmo(shader);
    shader.uniforms.uTime = uniforms.uTime;
    shader.uniforms.uFlapRate = uniforms.uFlapRate;
    shader.uniforms.uFlapAmp = uniforms.uFlapAmp;
    shader.uniforms.uWagRate = uniforms.uWagRate;
    shader.uniforms.uWagAmp = uniforms.uWagAmp;
    shader.uniforms.uEarRate = uniforms.uEarRate;
    shader.uniforms.uEarAmp = uniforms.uEarAmp;
    shader.uniforms.uHeadRate = uniforms.uHeadRate;
    shader.uniforms.uHeadAmp = uniforms.uHeadAmp;

    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>\n${ANIM_GLSL}\nmat3 gAnimRot = mat3(1.0);\nvec3 gAnimPivot = vec3(0.0);`,
      )
      .replace(
        '#include <color_vertex>',
        '#include <color_vertex>\n\tvColor.rgb *= aTint;',
      )
      .replace(
        '#include <beginnormal_vertex>',
        `#include <beginnormal_vertex>
	gAnimRot = mat3(1.0);
	gAnimPivot = aPivot;
	animRot(gAnimRot);
	objectNormal = gAnimRot * objectNormal;`,
      )
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
	transformed = gAnimRot * (transformed - gAnimPivot) + gAnimPivot;`,
      );
  };
  // 注入代码相同的所有材质共用同一份编译结果。
  material.customProgramCacheKey = () => 'wildlife-anim-v1';

  return { material, uniforms };
}

/* ------------------------------------------------------------------ */
/* 各物种几何                                                          */
/* ------------------------------------------------------------------ */

/** 大鸟（盘旋的鹰形猛禽）。翼展约 3.6 米。 */
function buildFlockBirdGeometry(): THREE.BufferGeometry {
  const b = new GeoBuilder();
  const back = new THREE.Color(0x4c3b2c);
  const backDark = new THREE.Color(0x3a2c21);
  const belly = new THREE.Color(0xb58a63);
  const headCol = new THREE.Color(0x5d4835);
  const beak = new THREE.Color(0xd98b3a);
  const eye = new THREE.Color(0x140f0b);

  // 身体 + 腹部
  b.addBlob([0, 0, 0], [0.19, 0.17, 0.5], back, NO_ANIM, { taper: 0.34 });
  b.addBlob([0, -0.075, 0.03], [0.145, 0.1, 0.38], belly, NO_ANIM, { taper: 0.3 });

  // 头 + 喙 + 眼
  b.addBlob([0, 0.085, 0.47], [0.135, 0.125, 0.145], headCol, NO_ANIM);
  b.addCone([0, 0.055, 0.6], 0.045, 0.2, 'z', beak, NO_ANIM);
  b.addBlob([0.085, 0.115, 0.53], [0.033, 0.033, 0.033], eye, NO_ANIM, { seg: 8, rings: 6 });
  b.addBlob([-0.085, 0.115, 0.53], [0.033, 0.033, 0.033], eye, NO_ANIM, { seg: 8, rings: 6 });

  // 翅膀：根 → 中 → 尖 三段面片
  for (const s of [1, -1]) {
    const pivot: V3 = [0.16 * s, 0.06, 0.12];
    const rootLE: V3 = [0.16 * s, 0.07, 0.2];
    const rootTE: V3 = [0.16 * s, 0.03, -0.3];
    const midLE: V3 = [0.78 * s, 0.1, 0.02];
    const midTE: V3 = [0.78 * s, 0.03, -0.36];
    const tipLE: V3 = [1.78 * s, 0.02, -0.32];
    const tipTE: V3 = [1.78 * s, -0.02, -0.56];
    const a0: Anim = { kind: ANIM_WING, side: s, weight: 0, pivot };
    const a1: Anim = { kind: ANIM_WING, side: s, weight: 0.45, pivot };
    const a2: Anim = { kind: ANIM_WING, side: s, weight: 1, pivot };
    const inner = new THREE.Color(0x6b5140);
    const outer = new THREE.Color(0x3b2d22);
    b.addQuad(rootLE, midLE, midTE, rootTE, inner, a0, a1, a1, a0);
    b.addQuad(midLE, tipLE, tipTE, midTE, outer, a1, a2, a2, a1);
  }

  // 尾羽
  const tailPivot: V3 = [0, 0, -0.42];
  const t0: Anim = { kind: ANIM_WAG_Y, side: 0, weight: 0, pivot: tailPivot };
  const t1: Anim = { kind: ANIM_WAG_Y, side: 0, weight: 1, pivot: tailPivot };
  b.addQuad([0, 0.01, -0.42], [0.3, 0.0, -0.98], [0, 0.0, -1.05], [0, 0.01, -0.42], backDark, t0, t1, t1, t0);
  b.addQuad([0, 0.01, -0.42], [0, 0.0, -1.05], [-0.3, 0.0, -0.98], [0, 0.01, -0.42], backDark, t0, t1, t1, t0);

  return b.build();
}

/** 林间小鸟。体长约 0.24 米。 */
function buildPerchBirdGeometry(): THREE.BufferGeometry {
  const b = new GeoBuilder();
  const body = new THREE.Color(0x8a6a46);
  const belly = new THREE.Color(0xe6d2ae);
  const headCol = new THREE.Color(0xa8825c);
  const beak = new THREE.Color(0xd99b4a);
  const eye = new THREE.Color(0x140f0b);

  b.addBlob([0, 0, 0], [0.07, 0.062, 0.16], body, NO_ANIM, { taper: 0.3, seg: 12, rings: 8 });
  b.addBlob([0, -0.032, 0.01], [0.055, 0.04, 0.13], belly, NO_ANIM, { taper: 0.25, seg: 10, rings: 7 });

  // 头（可点头）
  const nodPivot: V3 = [0, 0.02, 0.12];
  const nod: Anim = { kind: ANIM_NOD, side: 0, weight: 1, pivot: nodPivot };
  b.addBlob([0, 0.035, 0.15], [0.055, 0.05, 0.055], headCol, nod, { seg: 10, rings: 7 });
  b.addCone([0, 0.028, 0.185], 0.015, 0.055, 'z', beak, nod);
  b.addBlob([0.038, 0.05, 0.175], [0.014, 0.014, 0.014], eye, nod, { seg: 6, rings: 5 });
  b.addBlob([-0.038, 0.05, 0.175], [0.014, 0.014, 0.014], eye, nod, { seg: 6, rings: 5 });

  // 翅膀（收拢时贴在后背，飞起时张开）
  for (const s of [1, -1]) {
    const pivot: V3 = [0.05 * s, 0.01, 0.03];
    const a0: Anim = { kind: ANIM_WING, side: s, weight: 0, pivot };
    const a1: Anim = { kind: ANIM_WING, side: s, weight: 0.5, pivot };
    const a2: Anim = { kind: ANIM_WING, side: s, weight: 1, pivot };
    b.addQuad(
      [0.05 * s, 0.012, 0.05],
      [0.17 * s, 0.015, -0.02],
      [0.17 * s, 0.003, -0.075],
      [0.05 * s, 0.0, -0.02],
      body,
      a0,
      a1,
      a1,
      a0,
    );
    b.addQuad(
      [0.17 * s, 0.015, -0.02],
      [0.28 * s, 0.008, -0.085],
      [0.28 * s, -0.002, -0.125],
      [0.17 * s, 0.003, -0.075],
      new THREE.Color(0x6f5336),
      a1,
      a2,
      a2,
      a1,
    );
  }

  // 尾
  const tp: V3 = [0, 0, -0.12];
  const t0: Anim = { kind: ANIM_WAG_Y, side: 0, weight: 0, pivot: tp };
  const t1: Anim = { kind: ANIM_WAG_Y, side: 0, weight: 1, pivot: tp };
  b.addQuad([0, 0.005, -0.12], [0.05, 0.0, -0.27], [0, 0.0, -0.3], [0, 0.005, -0.12], new THREE.Color(0x6f5336), t0, t1, t1, t0);
  b.addQuad([0, 0.005, -0.12], [0, 0.0, -0.3], [-0.05, 0.0, -0.27], [0, 0.005, -0.12], new THREE.Color(0x6f5336), t0, t1, t1, t0);

  return b.build();
}

/** 蝴蝶。翼展约 0.26 米。 */
function buildButterflyGeometry(): THREE.BufferGeometry {
  const b = new GeoBuilder();
  const bodyCol = new THREE.Color(0x3a2c22);
  const fore = new THREE.Color(0xe8763c);
  const foreEdge = new THREE.Color(0x8f3f22);
  const hind = new THREE.Color(0xf3d9a6);
  const hindEdge = new THREE.Color(0x3b2b22);

  // 身体 + 头 + 触角
  b.addBlob([0, 0, 0], [0.014, 0.013, 0.05], bodyCol, NO_ANIM, { taper: 0.35, seg: 8, rings: 6 });
  b.addBlob([0, 0.004, 0.048], [0.013, 0.012, 0.014], bodyCol, NO_ANIM, { seg: 8, rings: 6 });
  b.addTri([0.004, 0.008, 0.05], [0.014, 0.05, 0.075], [0.01, 0.008, 0.05], bodyCol, NO_ANIM, NO_ANIM, NO_ANIM);
  b.addTri([0.01, 0.008, 0.05], [-0.014, 0.05, 0.075], [-0.004, 0.008, 0.05], bodyCol, NO_ANIM, NO_ANIM, NO_ANIM);

  // 翅膀：前翅 + 后翅，用扇形三角面拼成圆弧轮廓，互不重叠。
  for (const s of [1, -1]) {
    const pivot: V3 = [0.008 * s, 0.008, 0.015];
    const mk = (w: number): Anim => ({ kind: ANIM_WING, side: s, weight: w, pivot });

    // 前翅
    const fA: V3 = [0.012 * s, 0.006, 0.014];
    const fPts: V3[] = [
      [0.060 * s, 0.005, 0.058],
      [0.118 * s, 0.002, 0.040],
      [0.152 * s, 0.0, 0.002],
      [0.126 * s, 0.0, -0.034],
      [0.056 * s, 0.003, -0.030],
    ];
    const fW = [0.45, 0.75, 1.0, 0.85, 0.45];
    for (let i = 0; i < fPts.length; i++) {
      const a = fPts[i];
      const c = fPts[(i + 1) % fPts.length];
      // 翼尖一圈用深色描边
      const col = i === 1 || i === 2 ? foreEdge : fore;
      b.addTri(fA, a, c, col, mk(0), mk(fW[i]), mk(fW[(i + 1) % fW.length]));
    }

    // 后翅
    const hA: V3 = [0.012 * s, 0.004, -0.020];
    const hPts: V3[] = [
      [0.070 * s, 0.002, -0.034],
      [0.088 * s, 0.0, -0.060],
      [0.052 * s, 0.0, -0.090],
      [0.018 * s, 0.002, -0.066],
    ];
    const hW = [0.5, 0.9, 1.0, 0.6];
    for (let i = 0; i < hPts.length; i++) {
      const a = hPts[i];
      const c = hPts[(i + 1) % hPts.length];
      const col = i === 1 ? hindEdge : hind;
      b.addTri(hA, a, c, col, mk(0), mk(hW[i]), mk(hW[(i + 1) % hW.length]));
    }
  }

  return b.build();
}

/** 镜湖鱼。体长约 0.55 米。 */
function buildFishGeometry(): THREE.BufferGeometry {
  const b = new GeoBuilder();
  const back = new THREE.Color(0x2f6f78);
  const side = new THREE.Color(0x6fb0b4);
  const belly = new THREE.Color(0xdfeef0);
  const finCol = new THREE.Color(0x9ad3d6);
  const eye = new THREE.Color(0x14181a);

  // 身体（头在 +Z，尾在 -Z）
  b.addBlob([0, 0, 0], [0.075, 0.095, 0.24], back, NO_ANIM, { taper: -0.5, seg: 12, rings: 8 });
  b.addBlob([0, -0.015, 0.02], [0.066, 0.07, 0.2], side, NO_ANIM, { taper: -0.45, seg: 10, rings: 7 });
  b.addBlob([0, -0.055, 0.01], [0.055, 0.045, 0.17], belly, NO_ANIM, { taper: -0.4, seg: 10, rings: 7 });

  // 眼
  b.addBlob([0.05, 0.03, 0.15], [0.02, 0.02, 0.02], eye, NO_ANIM, { seg: 6, rings: 5 });
  b.addBlob([-0.05, 0.03, 0.15], [0.02, 0.02, 0.02], eye, NO_ANIM, { seg: 6, rings: 5 });

  // 尾鳍（竖直的分叉尾，绕 Y 摆动）
  const tp: V3 = [0, 0, -0.2];
  const t0: Anim = { kind: ANIM_WAG_Y, side: 0, weight: 0, pivot: tp };
  const t1: Anim = { kind: ANIM_WAG_Y, side: 0, weight: 0.6, pivot: tp };
  const t2: Anim = { kind: ANIM_WAG_Y, side: 0, weight: 1, pivot: tp };
  b.addTri([0, 0.03, -0.2], [0, 0.185, -0.34], [0, 0.0, -0.44], finCol, t0, t1, t2);
  b.addTri([0, -0.03, -0.2], [0, 0.0, -0.44], [0, -0.185, -0.34], finCol, t0, t2, t1);

  // 背鳍
  b.addTri([0, 0.08, 0.08], [0, 0.16, -0.08], [0, 0.075, -0.14], finCol, NO_ANIM, NO_ANIM, NO_ANIM);

  // 胸鳍
  b.addTri([0.07, -0.02, 0.08], [0.17, -0.07, -0.02], [0.07, -0.05, -0.02], finCol, NO_ANIM, NO_ANIM, NO_ANIM);
  b.addTri([-0.07, -0.02, 0.08], [-0.07, -0.05, -0.02], [-0.17, -0.07, -0.02], finCol, NO_ANIM, NO_ANIM, NO_ANIM);

  return b.build();
}

/** 绒团兽：圆滚滚的毛绒小兽，体长约 1 米。 */
function buildFluffGeometry(): THREE.BufferGeometry {
  const b = new GeoBuilder();
  const fur = new THREE.Color(0xd9b183);
  const furLight = new THREE.Color(0xecd6b0);
  const headCol = new THREE.Color(0xe3c396);
  const muzzleCol = new THREE.Color(0xf4e3c6);
  const earOut = new THREE.Color(0xb3825a);
  const earIn = new THREE.Color(0xe8a5a0);
  const legCol = new THREE.Color(0xc39a6d);
  const noseCol = new THREE.Color(0xd98b8b);
  const eye = new THREE.Color(0x2b211c);
  const white = new THREE.Color(0xffffff);

  // 身体 + 胸毛
  b.addBlob([0, 0.32, -0.02], [0.33, 0.29, 0.36], fur, NO_ANIM, { squash: 0.82, seg: 16, rings: 11 });
  b.addBlob([0, 0.29, 0.19], [0.27, 0.25, 0.19], furLight, NO_ANIM, { seg: 12, rings: 9 });
  // 后臀毛球
  b.addBlob([0, 0.35, -0.25], [0.25, 0.23, 0.19], fur, NO_ANIM, { seg: 12, rings: 9 });

  // 头（可点头=低头吃草）
  const nodPivot: V3 = [0, 0.42, 0.24];
  const nod: Anim = { kind: ANIM_NOD, side: 0, weight: 1, pivot: nodPivot };
  b.addBlob([0, 0.47, 0.37], [0.225, 0.215, 0.215], headCol, nod, { seg: 14, rings: 10 });
  b.addBlob([0, 0.41, 0.545], [0.095, 0.085, 0.075], muzzleCol, nod, { seg: 10, rings: 7 });
  b.addBlob([0, 0.435, 0.605], [0.034, 0.03, 0.03], noseCol, nod, { seg: 8, rings: 6 });

  // 眼睛（带高光）——要略微凸出头部表面
  b.addBlob([0.105, 0.532, 0.545], [0.05, 0.055, 0.045], eye, nod, { seg: 10, rings: 7 });
  b.addBlob([-0.105, 0.532, 0.545], [0.05, 0.055, 0.045], eye, nod, { seg: 10, rings: 7 });
  b.addBlob([0.117, 0.556, 0.572], [0.019, 0.019, 0.019], white, nod, { seg: 6, rings: 5 });
  b.addBlob([-0.117, 0.556, 0.572], [0.019, 0.019, 0.019], white, nod, { seg: 6, rings: 5 });

  // 耳朵（可抖动）
  for (const s of [1, -1]) {
    const pivot: V3 = [0.13 * s, 0.55, 0.3];
    const a1: Anim = { kind: ANIM_EAR, side: s, weight: 1, pivot };
    b.addBlob([0.145 * s, 0.64, 0.29], [0.06, 0.13, 0.045], earOut, a1, { seg: 10, rings: 8 });
    b.addBlob([0.148 * s, 0.645, 0.325], [0.032, 0.085, 0.02], earIn, a1, { seg: 8, rings: 6 });
  }

  // 短腿 + 脚
  for (const sx of [1, -1]) {
    for (const sz of [1, -1]) {
      b.addBlob([0.17 * sx, 0.13, 0.19 * sz], [0.085, 0.11, 0.085], legCol, NO_ANIM, { seg: 8, rings: 6 });
      b.addBlob([0.17 * sx, 0.035, 0.24 * sz], [0.07, 0.04, 0.09], earOut, NO_ANIM, { seg: 8, rings: 6 });
    }
  }

  // 尾球（可摇摆）
  const pomPivot: V3 = [0, 0.46, -0.36];
  const p0: Anim = { kind: ANIM_POM, side: 0, weight: 0.2, pivot: pomPivot };
  const p1: Anim = { kind: ANIM_POM, side: 0, weight: 1, pivot: pomPivot };
  b.addBlob([0, 0.5, -0.45], [0.1, 0.1, 0.1], furLight, p1, { seg: 10, rings: 8 });
  b.addBlob([0, 0.47, -0.36], [0.05, 0.05, 0.05], fur, p0, { seg: 8, rings: 6 });

  return b.build();
}

/* ------------------------------------------------------------------ */
/* 生物状态                                                            */
/* ------------------------------------------------------------------ */

interface FlockBird {
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
  roll: number;
  yawRate: number;
  row: number;
  side: number;
  phase: number;
  alt: number;
  wob: number;
  scale: number;
  tint: THREE.Color;
}

interface PerchBird {
  x: number;
  y: number;
  z: number;
  yaw: number;
  phase: number;
  flying: boolean;
  /** 翅膀收拢程度 0..1 */
  fold: number;
  t: number;
  dur: number;
  sx: number;
  sy: number;
  sz: number;
  tx: number;
  ty: number;
  tz: number;
  arc: number;
  hop: number;
  hopT: number;
  tint: THREE.Color;
}

interface Butterfly {
  x: number;
  y: number;
  z: number;
  yaw: number;
  phase: number;
  speed: number;
  /** 离地高度 */
  alt: number;
  tx: number;
  tz: number;
  flee: number;
  tint: THREE.Color;
}

interface Fish {
  x: number;
  y: number;
  z: number;
  yaw: number;
  phase: number;
  speed: number;
  depth: number;
  tx: number;
  tz: number;
  flee: number;
  tint: THREE.Color;
}

interface Fluff {
  x: number;
  y: number;
  z: number;
  yaw: number;
  phase: number;
  /** 0 = 觅食，1 = 跳跃，2 = 逃跑 */
  mode: number;
  t: number;
  dur: number;
  sx: number;
  sz: number;
  tx: number;
  tz: number;
  hop: number;
  flee: number;
  tint: THREE.Color;
}

/* ------------------------------------------------------------------ */
/* 主入口                                                              */
/* ------------------------------------------------------------------ */

export function createWildlife(scene: THREE.Scene, world: WorldQuery, quality: QualityLevel): WildlifeApi {
  const rng = makeRng(SEED);
  const patchNoise = new Noise2D(SEED ^ 0x2f1b7d);
  const scale = QUALITY_SCALE[quality] ?? 1;

  const countOf = (n: number): number => Math.max(1, Math.round(n * scale));

  const nFlock = countOf(BASE_COUNT.flock);
  const nPerch = countOf(BASE_COUNT.perching);
  const nButter = countOf(BASE_COUNT.butterfly);
  const nFish = countOf(BASE_COUNT.fish);
  const nFire = countOf(BASE_COUNT.firefly);
  const nFluff = countOf(BASE_COUNT.fluff);

  /* ---------------- 复用的临时对象 ---------------- */
  const _pos = new THREE.Vector3();
  const _scaleV = new THREE.Vector3(1, 1, 1);
  const _quat = new THREE.Quaternion();
  const _euler = new THREE.Euler(0, 0, 0, 'YXZ');
  const _mat = new THREE.Matrix4();
  const _camPos = new THREE.Vector3();
  const _wind = new THREE.Vector3();

  /* ---------------- 材质 ---------------- */
  const flockMat = createCreatureMaterial({
    flapRate: 8.0,
    flapAmp: 0.55,
    wagRate: 1.6,
    wagAmp: 0.14,
    earRate: 0,
    earAmp: 0,
    headRate: 0,
    headAmp: 0,
  });
  const perchMat = createCreatureMaterial({
    flapRate: 17.0,
    flapAmp: 0.8,
    wagRate: 3.4,
    wagAmp: 0.16,
    earRate: 0,
    earAmp: 0,
    headRate: 2.3,
    headAmp: 0.42,
  });
  const butterMat = createCreatureMaterial({
    flapRate: 24.0,
    flapAmp: 0.52,
    wagRate: 0,
    wagAmp: 0,
    earRate: 0,
    earAmp: 0,
    headRate: 0,
    headAmp: 0,
  });
  const fishMat = createCreatureMaterial({
    flapRate: 0,
    flapAmp: 0,
    wagRate: 7.5,
    wagAmp: 0.42,
    earRate: 0,
    earAmp: 0,
    headRate: 0,
    headAmp: 0,
  });
  const fluffMat = createCreatureMaterial({
    flapRate: 0,
    flapAmp: 0,
    wagRate: 4.6,
    wagAmp: 0.4,
    earRate: 3.1,
    earAmp: 0.24,
    headRate: 1.05,
    headAmp: 0.5,
  });

  /* ---------------- 放置辅助 ---------------- */

  /** 坡度（每米高度差），用来避开陡坡。 */
  const slopeAt = (x: number, z: number): number => {
    const d = 1.6;
    const h = world.heightAt(x, z);
    const a = world.heightAt(x + d, z);
    const b = world.heightAt(x - d, z);
    const c = world.heightAt(x, z + d);
    const e = world.heightAt(x, z - d);
    return Math.max(Math.abs(a - h), Math.abs(b - h), Math.abs(c - h), Math.abs(e - h)) / d;
  };

  interface Spot {
    x: number;
    y: number;
    z: number;
  }

  /** 在草地/林地找一块平地。 */
  const sampleLand = (
    cx: number,
    cz: number,
    radius: number,
    flowers: boolean,
    relax: number,
  ): Spot | null => {
    for (let i = 0; i < 90; i++) {
      const a = rng() * TAU;
      const r = Math.sqrt(rng()) * radius;
      const x = cx + Math.cos(a) * r;
      const z = cz + Math.sin(a) * r;
      if (Math.abs(x) > LIMIT || Math.abs(z) > LIMIT) continue;
      if (world.waterHeightAt(x, z) !== -Infinity) continue;
      const b = world.biomeAt(x, z);
      if (b.grass < 0.12 - relax * 0.1 && b.forest < 0.12 - relax * 0.1) continue;
      if (flowers && patchNoise.fbm(x * 0.035, z * 0.035, 3) < 0.08 - relax * 0.06) continue;
      const y = world.heightAt(x, z);
      if (slopeAt(x, z) > 0.55 + relax * 0.5) continue;
      return { x, y, z };
    }
    return null;
  };

  /** 在水里找一点（鱼）。 */
  const sampleWater = (cx: number, cz: number, radius: number): Spot | null => {
    for (let i = 0; i < 90; i++) {
      const a = rng() * TAU;
      const r = Math.sqrt(rng()) * radius;
      const x = cx + Math.cos(a) * r;
      const z = cz + Math.sin(a) * r;
      if (Math.abs(x) > LIMIT || Math.abs(z) > LIMIT) continue;
      const w = world.waterHeightAt(x, z);
      if (w === -Infinity) continue;
      return { x, y: w, z };
    }
    return null;
  };

  /** 该点是否在水里。 */
  const inWater = (x: number, z: number): boolean => world.waterHeightAt(x, z) !== -Infinity;

  /** 地面参考高度：水面之上的地面（或水底）。 */
  const groundRef = (x: number, z: number): number => {
    const h = world.heightAt(x, z);
    const w = world.waterHeightAt(x, z);
    return w > h ? w : h;
  };

  /* ---------------- 飞鸟群 ---------------- */

  const flock: FlockBird[] = [];
  let flockMesh!: THREE.InstancedMesh;
  {
    const phases = new Float32Array(nFlock);
    const tints = new Float32Array(nFlock * 3);
    for (let i = 0; i < nFlock; i++) {
      const row = i === 0 ? 0 : Math.ceil(i / 2);
      const side = i === 0 ? 0 : i % 2 === 1 ? -1 : 1;
      const phase = rng() * TAU;
      phases[i] = phase;
      // 色调是「乘在顶点色上的微调」，保持接近白色，避免把配色整体染色。
      const tint = new THREE.Color().setHSL(0.09 + rng() * 0.05, 0.06 + rng() * 0.12, 0.86 + rng() * 0.16);
      tints[i * 3] = tint.r;
      tints[i * 3 + 1] = tint.g;
      tints[i * 3 + 2] = tint.b;
      flock.push({
        x: 0,
        y: 0,
        z: 0,
        yaw: 0,
        pitch: 0,
        roll: 0,
        yawRate: 0,
        row,
        side,
        phase,
        alt: 45 + rng() * 30,
        wob: rng() * TAU,
        scale: 0.85 + rng() * 0.35,
        tint,
      });
    }
    const geo = buildFlockBirdGeometry();
    geo.setAttribute('aPhase', new THREE.InstancedBufferAttribute(phases, 1));
    geo.setAttribute('aTint', new THREE.InstancedBufferAttribute(tints, 3));
    geo.setAttribute('aFold', new THREE.InstancedBufferAttribute(new Float32Array(nFlock), 1));
    flockMesh = new THREE.InstancedMesh(geo, flockMat.material, nFlock);
    flockMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    flockMesh.castShadow = false;
    flockMesh.receiveShadow = false;
    flockMesh.frustumCulled = false;
    flockMesh.name = 'flock';
    scene.add(flockMesh);
  }

  /* ---------------- 林间小鸟 ---------------- */

  const perchers: PerchBird[] = [];
  let perchMesh!: THREE.InstancedMesh;
  let perchFold!: THREE.InstancedBufferAttribute;
  {
    const phases = new Float32Array(nPerch);
    const tints = new Float32Array(nPerch * 3);
    for (let i = 0; i < nPerch; i++) {
      const inForest = i % 2 === 1;
      const spot =
        (inForest
          ? sampleLand(LANDMARK.forest.x, LANDMARK.forest.z, LANDMARK.forest.radius * 0.8, false, 0)
          : null) ?? sampleLand(LANDMARK.meadow.x, LANDMARK.meadow.z, LANDMARK.meadow.radius * 0.7, false, 0);
      const x = spot ? spot.x : LANDMARK.meadow.x;
      const z = spot ? spot.z : LANDMARK.meadow.z;
      const y = spot ? spot.y : world.heightAt(x, z);
      phases[i] = rng() * TAU;
      const tint = new THREE.Color().setHSL(0.08 + rng() * 0.06, 0.06 + rng() * 0.14, 0.86 + rng() * 0.16);
      tints[i * 3] = tint.r;
      tints[i * 3 + 1] = tint.g;
      tints[i * 3 + 2] = tint.b;
      perchers.push({
        x,
        y,
        z,
        yaw: rng() * TAU,
        phase: rng() * TAU,
        flying: false,
        fold: 1,
        t: 0,
        dur: 1,
        sx: x,
        sy: y,
        sz: z,
        tx: x,
        ty: y,
        tz: z,
        arc: 0,
        hop: 0,
        hopT: 0,
        tint,
      });
    }
    const geo = buildPerchBirdGeometry();
    geo.setAttribute('aPhase', new THREE.InstancedBufferAttribute(phases, 1));
    geo.setAttribute('aTint', new THREE.InstancedBufferAttribute(tints, 3));
    perchFold = new THREE.InstancedBufferAttribute(new Float32Array(nPerch).fill(1), 1);
    perchFold.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('aFold', perchFold);
    perchMesh = new THREE.InstancedMesh(geo, perchMat.material, nPerch);
    perchMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    perchMesh.castShadow = false;
    perchMesh.receiveShadow = true;
    perchMesh.frustumCulled = false;
    perchMesh.name = 'perching-birds';
    scene.add(perchMesh);
  }

  /* ---------------- 蝴蝶 ---------------- */

  const butterflies: Butterfly[] = [];
  let butterMesh!: THREE.InstancedMesh;
  {
    const phases = new Float32Array(nButter);
    const tints = new Float32Array(nButter * 3);
    for (let i = 0; i < nButter; i++) {
      const spot = sampleLand(LANDMARK.meadow.x, LANDMARK.meadow.z, LANDMARK.meadow.radius * 0.85, true, 0);
      const x = spot ? spot.x : LANDMARK.meadow.x;
      const z = spot ? spot.z : LANDMARK.meadow.z;
      const base = spot ? spot.y : world.heightAt(x, z);
      const phase = rng() * TAU;
      phases[i] = phase;
      const tint = new THREE.Color().setHSL(0.1 + rng() * 0.12, 0.08 + rng() * 0.18, 0.84 + rng() * 0.18);
      tints[i * 3] = tint.r;
      tints[i * 3 + 1] = tint.g;
      tints[i * 3 + 2] = tint.b;
      butterflies.push({
        x,
        y: base + 0.8 + rng() * 1.4,
        z,
        yaw: rng() * TAU,
        phase,
        speed: 0.9 + rng() * 0.9,
        alt: 0.6 + rng() * 1.6,
        tx: x,
        tz: z,
        flee: 0,
        tint,
      });
    }
    const geo = buildButterflyGeometry();
    geo.setAttribute('aPhase', new THREE.InstancedBufferAttribute(phases, 1));
    geo.setAttribute('aTint', new THREE.InstancedBufferAttribute(tints, 3));
    geo.setAttribute('aFold', new THREE.InstancedBufferAttribute(new Float32Array(nButter), 1));
    butterMesh = new THREE.InstancedMesh(geo, butterMat.material, nButter);
    butterMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    butterMesh.castShadow = false;
    butterMesh.receiveShadow = false;
    butterMesh.frustumCulled = false;
    butterMesh.name = 'butterflies';
    scene.add(butterMesh);
  }

  /* ---------------- 镜湖鱼 ---------------- */

  const fishes: Fish[] = [];
  let fishMesh!: THREE.InstancedMesh;
  {
    const phases = new Float32Array(nFish);
    const tints = new Float32Array(nFish * 3);
    for (let i = 0; i < nFish; i++) {
      const spot = sampleWater(LANDMARK.lake.x, LANDMARK.lake.z, LANDMARK.lake.radius * 0.85);
      const x = spot ? spot.x : LANDMARK.lake.x;
      const z = spot ? spot.z : LANDMARK.lake.z;
      const w = spot ? spot.y : world.waterHeightAt(x, z);
      phases[i] = rng() * TAU;
      const tint = new THREE.Color().setHSL(0.47 + rng() * 0.09, 0.1 + rng() * 0.2, 0.86 + rng() * 0.16);
      tints[i * 3] = tint.r;
      tints[i * 3 + 1] = tint.g;
      tints[i * 3 + 2] = tint.b;
      fishes.push({
        x,
        y: w - 0.7,
        z,
        yaw: rng() * TAU,
        phase: rng() * TAU,
        speed: 1.1 + rng() * 0.9,
        depth: 0.3 + rng() * 1.0,
        tx: x,
        tz: z,
        flee: 0,
        tint,
      });
    }
    const geo = buildFishGeometry();
    geo.setAttribute('aPhase', new THREE.InstancedBufferAttribute(phases, 1));
    geo.setAttribute('aTint', new THREE.InstancedBufferAttribute(tints, 3));
    geo.setAttribute('aFold', new THREE.InstancedBufferAttribute(new Float32Array(nFish), 1));
    fishMesh = new THREE.InstancedMesh(geo, fishMat.material, nFish);
    fishMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    fishMesh.castShadow = false;
    fishMesh.receiveShadow = false;
    fishMesh.frustumCulled = false;
    fishMesh.name = 'fish';
    scene.add(fishMesh);
  }

  /* ---------------- 萤火虫 ---------------- */

  const fireflyPos: number[] = [];
  const fireflyPhase: number[] = [];
  const fireflySpeed: number[] = [];
  let fireflyPoints!: THREE.Points;
  interface FireflyUniforms {
    uTime: { value: number };
    uNight: { value: number };
    uDrift: { value: THREE.Vector3 };
    uSize: { value: number };
    uColor: { value: THREE.Color };
  }
  let fireflyUniforms!: FireflyUniforms;
  {
    for (let i = 0; i < nFire; i++) {
      const inForest = i % 2 === 0;
      let spot: Spot | null = null;
      if (inForest) {
        spot = sampleLand(LANDMARK.forest.x, LANDMARK.forest.z, LANDMARK.forest.radius * 0.9, false, 0);
      } else {
        // 草原边缘：草原外圈
        for (let k = 0; k < 60 && !spot; k++) {
          const a = rng() * TAU;
          const r = LANDMARK.meadow.radius * (0.82 + rng() * 0.28);
          const x = LANDMARK.meadow.x + Math.cos(a) * r;
          const z = LANDMARK.meadow.z + Math.sin(a) * r;
          if (Math.abs(x) > LIMIT || Math.abs(z) > LIMIT) continue;
          if (world.waterHeightAt(x, z) !== -Infinity) continue;
          const b = world.biomeAt(x, z);
          if (b.grass < 0.1 && b.forest < 0.1) continue;
          spot = { x, y: world.heightAt(x, z), z };
        }
      }
      if (!spot) spot = sampleLand(LANDMARK.forest.x, LANDMARK.forest.z, LANDMARK.forest.radius, false, 1);
      if (!spot) continue;
      const y = spot.y + 0.5 + rng() * 2.2;
      fireflyPos.push(spot.x, y, spot.z);
      fireflyPhase.push(rng() * TAU);
      fireflySpeed.push(0.6 + rng() * 0.9);
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(fireflyPos, 3));
    geo.setAttribute('aPhase', new THREE.Float32BufferAttribute(fireflyPhase, 1));
    geo.setAttribute('aSpeed', new THREE.Float32BufferAttribute(fireflySpeed, 1));
    geo.computeBoundingSphere();

    fireflyUniforms = {
      uTime: { value: 0 },
      uNight: { value: 0 },
      uDrift: { value: new THREE.Vector3() },
      uSize: { value: 0.9 },
      uColor: { value: new THREE.Color(0xffe9a0) },
    };

    const material = new THREE.ShaderMaterial({
      uniforms: THREE.UniformsUtils.merge([
        THREE.UniformsLib.fog,
        {
          uTime: { value: 0 },
          uNight: { value: 0 },
          uDrift: { value: new THREE.Vector3() },
          uSize: { value: 0.9 },
          uColor: { value: new THREE.Color(0xffe9a0) },
        },
      ]),
      vertexShader: /* glsl */ `
        attribute float aPhase;
        attribute float aSpeed;
        uniform float uTime;
        uniform float uNight;
        uniform vec3 uDrift;
        uniform float uSize;
        varying float vAlpha;
        #include <fog_pars_vertex>
        void main() {
          vec3 p = position;
          p.x += sin(uTime * aSpeed * 0.55 + aPhase) * 1.5;
          p.z += cos(uTime * aSpeed * 0.47 + aPhase * 1.7) * 1.5;
          p.y += sin(uTime * aSpeed * 0.83 + aPhase * 0.6) * 0.6;
          p += uDrift;
          vec4 mvPosition = modelViewMatrix * vec4(p, 1.0);
          float blink = 0.25 + 0.75 * pow(0.5 + 0.5 * sin(uTime * (1.2 + aSpeed * 0.8) + aPhase * 6.2831853), 3.0);
          vAlpha = uNight * blink;
          gl_PointSize = clamp(uSize * (620.0 / max(0.001, -mvPosition.z)) * (0.55 + 0.9 * blink), 1.0, 64.0);
          gl_Position = projectionMatrix * mvPosition;
          #include <fog_vertex>
        }
      `,
      fragmentShader: /* glsl */ `
        uniform vec3 uColor;
        varying float vAlpha;
        #include <fog_pars_fragment>
        void main() {
          float d = length(gl_PointCoord - vec2(0.5));
          float a = smoothstep(0.5, 0.06, d) * vAlpha;
          if (a < 0.008) discard;
          gl_FragColor = vec4(uColor * (0.7 + 0.9 * vAlpha), a);
          #include <fog_fragment>
        }
      `,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      fog: true,
    });

    // UniformsUtils.merge 会克隆 uniform，这里改用原始对象，保证每帧更新生效。
    material.uniforms.uTime = fireflyUniforms.uTime;
    material.uniforms.uNight = fireflyUniforms.uNight;
    material.uniforms.uDrift = fireflyUniforms.uDrift;
    material.uniforms.uSize = fireflyUniforms.uSize;
    material.uniforms.uColor = fireflyUniforms.uColor;

    fireflyPoints = new THREE.Points(geo, material);
    fireflyPoints.castShadow = false;
    fireflyPoints.receiveShadow = false;
    fireflyPoints.frustumCulled = false;
    fireflyPoints.name = 'fireflies';
    scene.add(fireflyPoints);
  }

  /* ---------------- 绒团兽 ---------------- */

  const fluffs: Fluff[] = [];
  let fluffMesh!: THREE.InstancedMesh;
  {
    const phases = new Float32Array(nFluff);
    const tints = new Float32Array(nFluff * 3);
    for (let i = 0; i < nFluff; i++) {
      const spot = sampleLand(LANDMARK.meadow.x, LANDMARK.meadow.z, LANDMARK.meadow.radius * 0.8, false, 0);
      const x = spot ? spot.x : LANDMARK.meadow.x;
      const z = spot ? spot.z : LANDMARK.meadow.z;
      const y = spot ? spot.y : world.heightAt(x, z);
      phases[i] = rng() * TAU;
      const tint = new THREE.Color().setHSL(0.07 + rng() * 0.05, 0.08 + rng() * 0.16, 0.84 + rng() * 0.18);
      tints[i * 3] = tint.r;
      tints[i * 3 + 1] = tint.g;
      tints[i * 3 + 2] = tint.b;
      fluffs.push({
        x,
        y,
        z,
        yaw: rng() * TAU,
        phase: rng() * TAU,
        mode: 0,
        t: 0,
        dur: 1 + rng() * 3,
        sx: x,
        sz: z,
        tx: x,
        tz: z,
        hop: 0,
        flee: 0,
        tint,
      });
    }
    const geo = buildFluffGeometry();
    geo.setAttribute('aPhase', new THREE.InstancedBufferAttribute(phases, 1));
    geo.setAttribute('aTint', new THREE.InstancedBufferAttribute(tints, 3));
    geo.setAttribute('aFold', new THREE.InstancedBufferAttribute(new Float32Array(nFluff), 1));
    fluffMesh = new THREE.InstancedMesh(geo, fluffMat.material, nFluff);
    fluffMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    fluffMesh.castShadow = false;
    fluffMesh.receiveShadow = true;
    fluffMesh.frustumCulled = false;
    fluffMesh.name = 'fluff-beasts';
    scene.add(fluffMesh);
  }

  /* ---------------- 全局状态 ---------------- */

  let nightFactor = 0;
  let flockSpook = 0;
  const flockOrbit = rng() * TAU;
  let disposed = false;

  /* ---------------- 惊起逻辑 ---------------- */

  /** 小鸟起飞，飞到 30~60 米外再落下。 */
  const launchPerchBird = (b: PerchBird): void => {
    b.flying = true;
    b.t = 0;
    b.dur = 3.6 + rng() * 3.2;
    b.sx = b.x;
    b.sy = b.y;
    b.sz = b.z;
    for (let k = 0; k < 12; k++) {
      const a = rng() * TAU;
      const d = 30 + rng() * 30;
      const tx = b.sx + Math.cos(a) * d;
      const tz = b.sz + Math.sin(a) * d;
      if (Math.abs(tx) > LIMIT || Math.abs(tz) > LIMIT) continue;
      if (world.waterHeightAt(tx, tz) !== -Infinity) continue;
      b.tx = tx;
      b.tz = tz;
      b.ty = world.heightAt(tx, tz) + 0.05;
      b.arc = 5 + rng() * 7;
      b.yaw = Math.atan2(b.tx - b.sx, b.tz - b.sz);
      return;
    }
    // 找不到合适落点：原地起飞再落回。
    b.tx = b.sx;
    b.tz = b.sz;
    b.ty = b.sy;
    b.arc = 4 + rng() * 3;
  };

  const startle = (x: number, y: number, z: number, radius: number): void => {
    if (disposed) return;
    const r2 = radius * radius;
    const r2Wide = radius * radius * 9;

    for (const b of perchers) {
      const dx = b.x - x;
      const dz = b.z - z;
      const dy = b.y - y;
      if (dx * dx + dz * dz + dy * dy > r2) continue;
      if (b.flying) continue;
      launchPerchBird(b);
    }

    for (const b of butterflies) {
      const dx = b.x - x;
      const dz = b.z - z;
      if (dx * dx + dz * dz > r2) continue;
      b.flee = Math.max(b.flee, 2.6);
    }

    for (const f of fishes) {
      const dx = f.x - x;
      const dz = f.z - z;
      if (dx * dx + dz * dz > r2) continue;
      f.flee = Math.max(f.flee, 4.0);
    }

    for (const f of fluffs) {
      const dx = f.x - x;
      const dz = f.z - z;
      if (dx * dx + dz * dz > r2) continue;
      f.flee = Math.max(f.flee, 6.5);
      f.mode = 2;
      f.t = 0;
    }

    if (flock.length > 0) {
      const lead = flock[0];
      const dx = lead.x - x;
      const dz = lead.z - z;
      if (dx * dx + dz * dz < r2Wide) flockSpook = Math.min(14, flockSpook + 6);
    }
  };

  /* ---------------- 每帧更新 ---------------- */

  const update = (dtRaw: number, time: number, camera: THREE.Camera): void => {
    if (disposed) return;
    const dt = Math.min(Math.max(dtRaw, 0), 0.1);
    if (dt <= 0) return;

    camera.getWorldPosition(_camPos);
    const px = _camPos.x;
    const py = _camPos.y;
    const pz = _camPos.z;

    // 风的整体漂移（萤火虫用）：随风缓慢飘移，同时缓慢回拉，避免飘走。
    const w = world.wind();
    _wind.set(w.x * w.strength, 0, w.z * w.strength);
    const drift = fireflyUniforms.uDrift.value;
    drift.x += (_wind.x * 0.08 - drift.x * 0.12) * dt;
    drift.z += (_wind.z * 0.08 - drift.z * 0.12) * dt;
    drift.y = 0;

    // 夜晚淡入淡出
    const nightTarget = world.isNight() ? 1 : 0;
    nightFactor = damp(nightFactor, nightTarget, 1.15, dt);
    fireflyUniforms.uNight.value = nightFactor;
    fireflyUniforms.uTime.value = time;

    flockMat.uniforms.uTime.value = time;
    perchMat.uniforms.uTime.value = time;
    butterMat.uniforms.uTime.value = time;
    fishMat.uniforms.uTime.value = time;
    fluffMat.uniforms.uTime.value = time;

    /* ---- 飞鸟群：松散人字形盘旋 ---- */
    {
      const anchorX = -40 + Math.sin(time * 0.021) * 120;
      const anchorZ = -30 + Math.sin(time * 0.0165 + 1.2) * 150;
      const orbitR = 82;
      const theta = time * 0.072 + flockOrbit;
      const dirX = -Math.sin(theta);
      const dirZ = Math.cos(theta);
      const leadX = anchorX + Math.cos(theta) * orbitR;
      const leadZ = anchorZ + Math.sin(theta) * orbitR;
      flockSpook = Math.max(0, flockSpook - dt * 1.6);
      const spookLift = flockSpook;

      for (let i = 0; i < flock.length; i++) {
        const b = flock[i];
        const back = -b.row * 7;
        const lat = b.side * b.row * 4.2;
        const wobX = Math.sin(time * 0.7 + b.wob) * 2.4;
        const wobZ = Math.cos(time * 0.53 + b.wob * 1.7) * 2.4;
        const tx = leadX + dirX * back + dirZ * lat + wobX;
        const tz = leadZ + dirZ * back - dirX * lat + wobZ;
        const targetY = groundRef(tx, tz) + b.alt + spookLift + Math.sin(time * 0.6 + b.phase) * 1.6;

        b.x = damp(b.x, tx, 2.4, dt);
        b.z = damp(b.z, tz, 2.4, dt);
        b.y = damp(b.y, targetY, 1.6, dt);

        const wantYaw = Math.atan2(tx - b.x, tz - b.z);
        const prevYaw = b.yaw;
        b.yaw = dampAngle(b.yaw, wantYaw, 3.2, dt);
        const rate = dt > 0 ? (b.yaw - prevYaw) / dt : 0;
        b.yawRate = damp(b.yawRate, rate, 6, dt);
        b.roll = damp(b.roll, clamp(-b.yawRate * 0.9, -0.75, 0.75), 4, dt);
        b.pitch = damp(b.pitch, clamp((targetY - b.y) * 0.05, -0.3, 0.3), 3, dt);

        _pos.set(b.x, b.y, b.z);
        _euler.set(b.pitch, b.yaw, b.roll, 'YXZ');
        _quat.setFromEuler(_euler);
        _scaleV.set(b.scale, b.scale, b.scale);
        _mat.compose(_pos, _quat, _scaleV);
        flockMesh.setMatrixAt(i, _mat);
      }
      flockMesh.instanceMatrix.needsUpdate = true;
    }

    /* ---- 林间小鸟 ---- */
    {
      for (let i = 0; i < perchers.length; i++) {
        const b = perchers[i];
        // 停着时收翅，飞起时张开。
        b.fold = damp(b.fold, b.flying ? 0 : 1, 7, dt);
        perchFold.setX(i, b.fold);
        if (!b.flying) {
          const dx = b.x - px;
          const dz = b.z - pz;
          const dy = b.y - py;
          if (dx * dx + dz * dz + dy * dy < 81) launchPerchBird(b);
          else {
            // 站着不动，偶尔轻轻一跳
            b.hopT += dt;
            if (b.hopT > 3 + (i % 5)) {
              b.hopT = 0;
              b.hop = 0.18;
            }
            if (b.hop > 0) {
              b.hop = Math.max(0, b.hop - dt);
              b.y = world.heightAt(b.x, b.z) + 0.05 + Math.sin((1 - b.hop / 0.18) * Math.PI) * 0.12;
            } else {
              b.y = world.heightAt(b.x, b.z) + 0.05;
            }
            b.yaw += Math.sin(time * 0.35 + b.phase) * dt * 0.6;
          }
        } else {
          b.t += dt;
          const p = clamp(b.t / b.dur, 0, 1);
          const e = p * p * (3 - 2 * p);
          b.x = b.sx + (b.tx - b.sx) * e;
          b.z = b.sz + (b.tz - b.sz) * e;
          b.y = b.sy + (b.ty - b.sy) * e + Math.sin(p * Math.PI) * b.arc;
          b.yaw = dampAngle(b.yaw, Math.atan2(b.tx - b.sx, b.tz - b.sz), 4, dt);
          if (p >= 1) {
            b.flying = false;
            b.y = b.ty;
            b.hopT = 0;
          }
        }
        _pos.set(b.x, b.y, b.z);
        _euler.set(0, b.yaw, 0, 'YXZ');
        _quat.setFromEuler(_euler);
        _scaleV.set(1, 1, 1);
        _mat.compose(_pos, _quat, _scaleV);
        perchMesh.setMatrixAt(i, _mat);
      }
      perchMesh.instanceMatrix.needsUpdate = true;
      perchFold.needsUpdate = true;
    }

    /* ---- 蝴蝶 ---- */
    {
      for (let i = 0; i < butterflies.length; i++) {
        const b = butterflies[i];
        const dxp = b.x - px;
        const dzp = b.z - pz;
        if (dxp * dxp + dzp * dzp < 36) b.flee = Math.max(b.flee, 1.8);

        let dirX: number;
        let dirZ: number;
        let speed = b.speed;
        if (b.flee > 0) {
          b.flee -= dt;
          const d = Math.hypot(dxp, dzp) || 1;
          dirX = dxp / d;
          dirZ = dzp / d;
          speed = b.speed * 3.4;
        } else {
          const dx = b.tx - b.x;
          const dz = b.tz - b.z;
          if (dx * dx + dz * dz < 2.2) {
            // 换一个目标点：在附近游荡
            const a = rng() * TAU;
            const r = 3 + rng() * 9;
            b.tx = clamp(b.x + Math.cos(a) * r, -LIMIT, LIMIT);
            b.tz = clamp(b.z + Math.sin(a) * r, -LIMIT, LIMIT);
            b.alt = 0.6 + rng() * 1.6;
          }
          const base = Math.atan2(dz, dx);
          const erratic = Math.sin(time * (2.3 + b.speed) + b.phase) * 0.95 + Math.cos(time * 3.1 + b.phase * 2.1) * 0.45;
          const ang = base + erratic;
          dirX = Math.cos(ang);
          dirZ = Math.sin(ang);
        }
        b.x = clamp(b.x + dirX * speed * dt, -LIMIT, LIMIT);
        b.z = clamp(b.z + dirZ * speed * dt, -LIMIT, LIMIT);
        if (inWater(b.x, b.z)) {
          // 不往水里飞：退回并换个方向
          b.x = clamp(b.x - dirX * speed * dt * 1.2, -LIMIT, LIMIT);
          b.z = clamp(b.z - dirZ * speed * dt * 1.2, -LIMIT, LIMIT);
          b.tx = LANDMARK.meadow.x;
          b.tz = LANDMARK.meadow.z;
        }
        const groundY = world.heightAt(b.x, b.z);
        const wantY = groundY + b.alt + Math.sin(time * 1.6 + b.phase) * 0.25;
        b.y = damp(b.y, wantY, 2.5, dt);
        b.yaw = dampAngle(b.yaw, Math.atan2(dirZ, dirX) + Math.PI * 0.5, 6, dt);

        _pos.set(b.x, b.y, b.z);
        _euler.set(0, b.yaw, 0, 'YXZ');
        _quat.setFromEuler(_euler);
        _scaleV.set(1, 1, 1);
        _mat.compose(_pos, _quat, _scaleV);
        butterMesh.setMatrixAt(i, _mat);
      }
      butterMesh.instanceMatrix.needsUpdate = true;
    }

    /* ---- 鱼 ---- */
    {
      for (let i = 0; i < fishes.length; i++) {
        const f = fishes[i];
        const dxp = f.x - px;
        const dzp = f.z - pz;
        if (dxp * dxp + dzp * dzp < 64) f.flee = Math.max(f.flee, 3.0);

        let dirX: number;
        let dirZ: number;
        let speed = f.speed;
        if (f.flee > 0) {
          f.flee -= dt;
          const d = Math.hypot(dxp, dzp) || 1;
          dirX = dxp / d;
          dirZ = dzp / d;
          speed = f.speed * 4.2;
        } else {
          const dx = f.tx - f.x;
          const dz = f.tz - f.z;
          if (dx * dx + dz * dz < 4) {
            const a = rng() * TAU;
            const r = 8 + rng() * 20;
            const nx = f.x + Math.cos(a) * r;
            const nz = f.z + Math.sin(a) * r;
            const dc = Math.hypot(nx - LANDMARK.lake.x, nz - LANDMARK.lake.z);
            if (dc < LANDMARK.lake.radius - 8 && world.waterHeightAt(nx, nz) !== -Infinity) {
              f.tx = nx;
              f.tz = nz;
            } else {
              f.tx = LANDMARK.lake.x;
              f.tz = LANDMARK.lake.z;
            }
          }
          const base = Math.atan2(f.tz - f.z, f.tx - f.x);
          const ang = base + Math.sin(time * 0.55 + f.phase) * 0.5;
          dirX = Math.sin(ang);
          dirZ = Math.cos(ang);
        }
        const nx = f.x + dirX * speed * dt;
        const nz = f.z + dirZ * speed * dt;
        // 鱼只能待在镜湖里
        const inLakeSpot =
          inWater(nx, nz) && Math.hypot(nx - LANDMARK.lake.x, nz - LANDMARK.lake.z) < LANDMARK.lake.radius - 5;
        if (inLakeSpot) {
          f.x = nx;
          f.z = nz;
        } else {
          // 撞到岸边：转向湖心
          f.tx = LANDMARK.lake.x;
          f.tz = LANDMARK.lake.z;
          f.flee = Math.min(f.flee, 0.8);
        }
        const waterY = world.waterHeightAt(f.x, f.z);
        const surf = waterY === -Infinity ? world.heightAt(f.x, f.z) : waterY;
        f.y = damp(f.y, surf - f.depth, 3, dt);
        f.yaw = dampAngle(f.yaw, Math.atan2(dirX, dirZ), 3, dt);

        _pos.set(f.x, f.y, f.z);
        _euler.set(0, f.yaw, 0, 'YXZ');
        _quat.setFromEuler(_euler);
        _scaleV.set(1, 1, 1);
        _mat.compose(_pos, _quat, _scaleV);
        fishMesh.setMatrixAt(i, _mat);
      }
      fishMesh.instanceMatrix.needsUpdate = true;
    }

    /* ---- 绒团兽：蹦跳觅食 ---- */
    {
      for (let i = 0; i < fluffs.length; i++) {
        const f = fluffs[i];
        const dxp = f.x - px;
        const dzp = f.z - pz;
        if (dxp * dxp + dzp * dzp < 100) {
          f.flee = Math.max(f.flee, 5.0);
          f.mode = 2;
          f.t = 0;
        }

        f.t += dt;
        if (f.mode === 0) {
          // 觅食：慢慢挪动，偶尔换个方向
          f.yaw += Math.sin(time * 0.4 + f.phase) * dt * 0.5;
          const nx = clamp(f.x + Math.sin(f.yaw) * 0.22 * dt, -LIMIT, LIMIT);
          const nz = clamp(f.z + Math.cos(f.yaw) * 0.22 * dt, -LIMIT, LIMIT);
          if (!inWater(nx, nz)) {
            f.x = nx;
            f.z = nz;
          }
          f.y = world.heightAt(f.x, f.z);
          if (f.t > f.dur) {
            f.mode = 1;
            f.t = 0;
            f.dur = 0.55;
            f.sx = f.x;
            f.sz = f.z;
            const a = f.yaw + (rng() - 0.5) * 2.2;
            const d = 1.4 + rng() * 2.4;
            let hx = clamp(f.x + Math.sin(a) * d, -LIMIT, LIMIT);
            let hz = clamp(f.z + Math.cos(a) * d, -LIMIT, LIMIT);
            if (inWater(hx, hz)) {
              hx = clamp(f.x - Math.sin(a) * d, -LIMIT, LIMIT);
              hz = clamp(f.z - Math.cos(a) * d, -LIMIT, LIMIT);
            }
            f.tx = hx;
            f.tz = hz;
            f.hop = 0.8 + rng() * 0.5;
          }
        } else if (f.mode === 1) {
          // 起跳
          const p = clamp(f.t / f.dur, 0, 1);
          f.x = f.sx + (f.tx - f.sx) * p;
          f.z = f.sz + (f.tz - f.sz) * p;
          f.y = world.heightAt(f.x, f.z) + Math.sin(p * Math.PI) * f.hop;
          f.yaw = dampAngle(f.yaw, Math.atan2(f.tx - f.sx, f.tz - f.sz), 6, dt);
          if (p >= 1) {
            f.mode = 0;
            f.t = 0;
            f.dur = 1.5 + rng() * 4;
            f.y = world.heightAt(f.x, f.z);
          }
        } else {
          // 逃跑：连续小跳远离玩家
          const d = Math.hypot(dxp, dzp) || 1;
          const away = Math.atan2(dxp / d, dzp / d);
          f.yaw = dampAngle(f.yaw, away, 5, dt);
          const p = clamp(f.t / 0.42, 0, 1);
          const nx = clamp(f.x + Math.sin(f.yaw) * 3.4 * dt, -LIMIT, LIMIT);
          const nz = clamp(f.z + Math.cos(f.yaw) * 3.4 * dt, -LIMIT, LIMIT);
          if (!inWater(nx, nz)) {
            f.x = nx;
            f.z = nz;
          } else {
            // 前面是水：转身往草地跑
            f.yaw = dampAngle(f.yaw, away + Math.PI, 8, dt);
          }
          f.y = world.heightAt(f.x, f.z) + Math.sin(p * Math.PI) * 0.45;
          f.flee -= dt;
          if (f.flee <= 0) {
            f.mode = 0;
            f.t = 0;
            f.dur = 2 + rng() * 3;
          }
        }

        _pos.set(f.x, f.y, f.z);
        _euler.set(0, f.yaw, 0, 'YXZ');
        _quat.setFromEuler(_euler);
        _scaleV.set(1, 1, 1);
        _mat.compose(_pos, _quat, _scaleV);
        fluffMesh.setMatrixAt(i, _mat);
      }
      fluffMesh.instanceMatrix.needsUpdate = true;
    }
  };

  /* ---------------- 释放 ---------------- */

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    scene.remove(flockMesh);
    scene.remove(perchMesh);
    scene.remove(butterMesh);
    scene.remove(fishMesh);
    scene.remove(fluffMesh);
    scene.remove(fireflyPoints);

    flockMesh.geometry.dispose();
    perchMesh.geometry.dispose();
    butterMesh.geometry.dispose();
    fishMesh.geometry.dispose();
    fluffMesh.geometry.dispose();
    fireflyPoints.geometry.dispose();

    flockMat.material.dispose();
    perchMat.material.dispose();
    butterMat.material.dispose();
    fishMat.material.dispose();
    fluffMat.material.dispose();
    (fireflyPoints.material as THREE.Material).dispose();
  };

  return { update, startle, dispose };
}
