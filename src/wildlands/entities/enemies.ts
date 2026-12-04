/**
 * 敌人系统 —— 岩灵（rockling）与遗迹守卫（sentinel）。
 *
 * 设计要点：
 * - 两种原创物种，全部程序化建模：身体由变形球体 / 削角石块拼成，用顶点色区分
 *   部位与磨损，同物种共用同一份几何与材质（每个实例只有一个 Group + 少量子网格）。
 * - 状态机：idle → patrol → alert → chase → attack → hurt → dead。
 *   每个敌人独立持有感知、巡逻点、攻击时间轴与受击反馈。
 * - 地形约束：贴地行走、不入水、不攀 46° 以上的陡坡、不越出可活动圆盘、
 *   与同伴保持间距、与玩家保持距离。
 * - 本模块不碰物理与玩家对象：攻击通过 events.onAttackPlayer 上报，
 *   受伤通过 strike() / damageAt() 接收。
 */

import * as THREE from 'three';

import { clamp, damp, dampAngle, makeRng, TAU } from '../core/math';
import type {
  EnemyEvents,
  EnemyKind,
  EnemyPlayerView,
  EnemySpawn,
  EnemyStrike,
  EnemiesApi,
  QualityLevel,
  WorldQuery,
} from '../types';

/* ------------------------------------------------------------------ */
/* 常量                                                                */
/* ------------------------------------------------------------------ */

/** 可活动圆盘半径（米）。 */
const PLAY_RADIUS = 450;
/** 超过该距离的敌人隐藏并降频模拟。 */
const VISIBLE_DIST = 140;
/** 远距离敌人的模拟间隔（秒）。 */
const FAR_UPDATE_INTERVAL = 0.25;
/** 可攀爬的最大坡度（度）。 */
const MAX_SLOPE_DEG = 46;
const MAX_SLOPE = Math.tan((MAX_SLOPE_DEG * Math.PI) / 180);
/** 死亡动画时长（秒）。 */
const DEATH_DURATION = 1.6;
/** 交战锁定时长（秒）。 */
const ENGAGE_DURATION = 6;
/** 玩家近战垂直容差。 */
const STRIKE_HEIGHT_TOLERANCE = 2.2;

/* ------------------------------------------------------------------ */
/* 物种定义                                                            */
/* ------------------------------------------------------------------ */

interface EnemySpec {
  kind: EnemyKind;
  /** HUD 目标名。 */
  name: string;
  hpMax: number;
  /** 碰撞半径（用于玩家近战判定与同伴分离）。 */
  radius: number;
  /** 身体中心离地高度（近战判定、环境伤害判定都用它）。 */
  centerY: number;
  /** 基础视距（米）。 */
  sight: number;
  /** 进入攻击状态的距离。 */
  attackRange: number;
  /** 追击时保持的距离。 */
  preferred: number;
  attackDamage: number;
  attackCause: string;
  /** 攻击命中玩家时的击退速度（m/s）。 */
  playerKnockback: number;
  /** 被玩家击中时的击退速度（m/s）。 */
  hitKnockback: number;
  speedWalk: number;
  speedChase: number;
  /** 蓄力时间。 */
  windup: number;
  /** 出招时间。 */
  active: number;
  /** 收招时间。 */
  recover: number;
  /** 冷却。 */
  cooldown: number;
  /** 受击硬直时长。 */
  stagger: number;
  /** 扑击速度（岩灵）。 */
  lungeSpeed: number;
}

const SPECS: Record<EnemyKind, EnemySpec> = {
  rockling: {
    kind: 'rockling',
    name: '岩灵',
    hpMax: 40,
    radius: 0.46,
    centerY: 0.5,
    sight: 14,
    attackRange: 3.2,
    preferred: 2.6,
    attackDamage: 12,
    attackCause: '被岩灵扑倒',
    playerKnockback: 6,
    hitKnockback: 7,
    speedWalk: 1.9,
    speedChase: 5.2,
    windup: 0.35,
    active: 0.36,
    recover: 0.5,
    cooldown: 1.4,
    stagger: 0.25,
    lungeSpeed: 11,
  },
  sentinel: {
    kind: 'sentinel',
    name: '遗迹守卫',
    hpMax: 140,
    radius: 0.92,
    centerY: 1.55,
    sight: 18,
    attackRange: 3.0,
    preferred: 2.4,
    attackDamage: 22,
    attackCause: '被遗迹守卫震击',
    playerKnockback: 4.5,
    hitKnockback: 2,
    speedWalk: 2.4,
    speedChase: 3.4,
    windup: 0.7,
    active: 0.22,
    recover: 0.65,
    cooldown: 2.6,
    stagger: 0.12,
    lungeSpeed: 0,
  },
};

/* ------------------------------------------------------------------ */
/* 敌人状态                                                            */
/* ------------------------------------------------------------------ */

type EnemyState = 'idle' | 'patrol' | 'alert' | 'chase' | 'attack' | 'hurt' | 'dead';

/** 攻击子阶段。 */
const ATK_WINDUP = 0;
const ATK_ACTIVE = 1;
const ATK_RECOVER = 2;

interface Enemy {
  id: string;
  kind: EnemyKind;
  spec: EnemySpec;

  group: THREE.Group;
  /** 身体枢轴（岩灵本体 / 遗迹守卫躯干）。 */
  bodyPivot: THREE.Group;
  /** 头部枢轴（遗迹守卫）。 */
  headPivot: THREE.Group | null;
  /** 需要闪白反馈的网格。 */
  flashMeshes: THREE.Mesh[];
  /** 恢复闪白时用回的原材质。 */
  stoneMaterial: THREE.Material;
  /** 发光网格（眼睛 / 核心 / 眼缝）。 */
  glowMeshes: THREE.Mesh[];
  /** 岩灵的腿与手臂。 */
  legL: THREE.Mesh | null;
  legR: THREE.Mesh | null;
  armL: THREE.Mesh | null;
  armR: THREE.Mesh | null;
  legBaseY: number;
  armBaseY: number;
  /** 环绕碎片（InstancedMesh）。 */
  shards: THREE.InstancedMesh | null;
  /** 地面冲击波环。 */
  wave: THREE.Mesh | null;
  /** 死亡碎块（InstancedMesh）。 */
  rubble: THREE.InstancedMesh | null;
  rubbleCount: number;
  /** 碎块运动状态。 */
  rubblePos: Float32Array;
  rubbleVel: Float32Array;
  rubbleSpin: Float32Array;
  /** 是否正处在闪白状态。 */
  flashed: boolean;

  /* --- 出生点 --- */
  spawnX: number;
  spawnZ: number;
  spawnYaw: number;

  /* --- 变换 --- */
  x: number;
  y: number;
  z: number;
  yaw: number;
  /** 击退速度。 */
  vx: number;
  vz: number;
  /** 分离力累加。 */
  pushX: number;
  pushZ: number;

  /* --- 状态 --- */
  state: EnemyState;
  stateT: number;
  hp: number;
  attackCd: number;
  lostTimer: number;
  farAccum: number;

  /* --- 巡逻 --- */
  patrolRadius: number;
  waypointX: number;
  waypointZ: number;
  hasWaypoint: boolean;
  patrolWait: number;

  /* --- 攻击 --- */
  attackPhase: number;
  attackT: number;
  lungeX: number;
  lungeZ: number;
  lungeHit: boolean;
  slamDone: boolean;
  waveT: number;

  /* --- 反馈 --- */
  flashT: number;
  deadT: number;
  removed: boolean;

  /* --- 动画 --- */
  hopPhase: number;
  hoverPhase: number;

  /* --- 记账 --- */
  lastSwingId: number;
  /** 最近一次环境伤害的原因（仅作记录）。 */
  lastCause: string;
}

/* ------------------------------------------------------------------ */
/* 建模工具                                                            */
/* ------------------------------------------------------------------ */

type V3 = readonly [number, number, number];

/** 确定性哈希噪声（0..1）。 */
function hash3(x: number, y: number, z: number, seed: number): number {
  const s = Math.sin(x * 12.9898 + y * 78.233 + z * 37.719 + seed * 4.317) * 43758.5453;
  return s - Math.floor(s);
}

/**
 * 几何累加器：把若干 BufferGeometry 合并成一份带顶点色的几何。
 * 静态部件合进去，只把需要单独动画的部件留成独立网格。
 */
class PartBuilder {
  private readonly pos: number[] = [];
  private readonly nor: number[] = [];
  private readonly col: number[] = [];

  /** 合并一份几何；vary 可以在写入前修改顶点色。 */
  addGeometry(
    geo: THREE.BufferGeometry,
    base: THREE.Color,
    vary?: (x: number, y: number, z: number, c: THREE.Color) => void,
  ): void {
    const ng = geo.index ? geo.toNonIndexed() : geo;
    const p = ng.getAttribute('position');
    const n = ng.getAttribute('normal');
    const c = new THREE.Color();
    for (let i = 0; i < p.count; i++) {
      const x = p.getX(i);
      const y = p.getY(i);
      const z = p.getZ(i);
      c.copy(base);
      if (vary) vary(x, y, z, c);
      this.pos.push(x, y, z);
      this.nor.push(n.getX(i), n.getY(i), n.getZ(i));
      this.col.push(c.r, c.g, c.b);
    }
    if (ng !== geo) ng.dispose();
  }

  /** 合并一份已经带顶点色的几何（颜色直接沿用）。 */
  private addColored(geo: THREE.BufferGeometry): void {
    const ng = geo.index ? geo.toNonIndexed() : geo;
    const p = ng.getAttribute('position');
    const n = ng.getAttribute('normal');
    const c = ng.getAttribute('color');
    for (let i = 0; i < p.count; i++) {
      this.pos.push(p.getX(i), p.getY(i), p.getZ(i));
      this.nor.push(n.getX(i), n.getY(i), n.getZ(i));
      this.col.push(c.getX(i), c.getY(i), c.getZ(i));
    }
    if (ng !== geo) ng.dispose();
  }

  /** 追加一份已经构建好的带色几何。 */
  append(built: THREE.BufferGeometry): void {
    this.addColored(built);
    built.dispose();
  }

  build(): THREE.BufferGeometry {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    geo.setAttribute('normal', new THREE.Float32BufferAttribute(this.nor, 3));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    geo.computeBoundingSphere();
    return geo;
  }
}

/** 变形球体（椭球），带顶点噪声起伏。 */
function blobGeometry(radii: V3, detail: number, seed: number, jitter: number): THREE.BufferGeometry {
  const geo = new THREE.IcosahedronGeometry(1, detail);
  const p = geo.getAttribute('position') as THREE.BufferAttribute;
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i);
    const y = p.getY(i);
    const z = p.getZ(i);
    const n = hash3(x * 2.4, y * 2.4, z * 2.4, seed);
    const k = 1 + (n - 0.5) * jitter;
    p.setXYZ(i, x * radii[0] * k, y * radii[1] * k, z * radii[2] * k);
  }
  geo.computeVertexNormals();
  return geo;
}

/** 削角石块：八棱柱，用来拼遗迹守卫的雕刻感躯干。 */
function blockGeometry(
  rTop: number,
  rBottom: number,
  height: number,
  y: number,
  yaw: number,
  sides = 8,
): THREE.BufferGeometry {
  const geo = new THREE.CylinderGeometry(rTop, rBottom, height, sides, 1, false);
  if (yaw !== 0) geo.rotateY(yaw);
  geo.translate(0, y, 0);
  geo.computeVertexNormals();
  return geo;
}

/* ------------------------------------------------------------------ */
/* 岩灵几何                                                            */
/* ------------------------------------------------------------------ */

/** 岩灵本体：圆石身 + 苔帽 + 苔斑 + 眉脊，全部合并成一份几何。 */
function buildRocklingBody(detail: number): THREE.BufferGeometry {
  const b = new PartBuilder();
  const stone = new THREE.Color(0x8a8074);
  const crackCol = new THREE.Color(0x2a2622);
  const moss = new THREE.Color(0x4f7138);
  const mossDark = new THREE.Color(0x365426);

  // 主体：不规则圆石
  const body = blobGeometry([0.34, 0.29, 0.35], detail, 3.1, 0.2);
  b.addGeometry(body, stone, (x, y, z, c) => {
    const n = hash3(x * 3.7, y * 3.7, z * 3.7, 8.3);
    c.multiplyScalar(0.8 + n * 0.4);
    // 裂纹：细窄的暗色缝
    const s = Math.abs(Math.sin((x * 5.1 + z * 3.7) * 2.6 + y * 4.3));
    const t = 1 - clamp(s / 0.17, 0, 1);
    if (t > 0) c.lerp(crackCol, t * 0.8);
  });
  body.dispose();

  // 苔帽：半球，边缘塞进石身里
  const cap = new THREE.SphereGeometry(0.215, 16, 9, 0, TAU, 0, Math.PI * 0.52);
  const cp = cap.getAttribute('position') as THREE.BufferAttribute;
  for (let i = 0; i < cp.count; i++) {
    const x = cp.getX(i);
    const y = cp.getY(i);
    const z = cp.getZ(i);
    const n = hash3(x * 5.1, y * 5.1, z * 5.1, 12.7);
    const k = 1 + (n - 0.5) * 0.44;
    cp.setXYZ(i, x * k, y * k * 0.6, z * k);
  }
  cap.translate(0, 0.205, 0);
  cap.computeVertexNormals();
  b.addGeometry(cap, moss, (x, y, z, c) => {
    const n = hash3(x * 6.3, y * 6.3, z * 6.3, 21.1);
    c.lerp(mossDark, n * 0.55);
    c.multiplyScalar(0.85 + n * 0.3);
  });
  cap.dispose();

  // 苔斑：散落在石身上的小苔堆
  const tufts: V3[] = [
    [0.2, 0.1, 0.16],
    [-0.22, 0.02, 0.13],
    [0.05, 0.19, -0.24],
    [-0.14, 0.16, -0.2],
  ];
  for (let i = 0; i < tufts.length; i++) {
    const t = tufts[i];
    const g = blobGeometry([0.075, 0.035, 0.075], 1, 31 + i, 0.3);
    g.translate(t[0], t[1], t[2]);
    b.addGeometry(g, moss, (x, y, z, c) => {
      const n = hash3(x * 8.1, y * 8.1, z * 8.1, 41 + i);
      c.lerp(mossDark, n * 0.6);
    });
    g.dispose();
  }

  // 眉脊：两块压在眼睛上方的石片
  for (const s of [1, -1]) {
    const brow = new THREE.BoxGeometry(0.15, 0.05, 0.1);
    brow.rotateZ(-0.22 * s);
    brow.rotateX(-0.3);
    brow.translate(0.105 * s, 0.11, 0.255);
    b.addGeometry(brow, stone, (_x, _y, _z, c) => {
      c.multiplyScalar(0.72);
    });
    brow.dispose();
  }

  // 眼窝：眼睛周围的一圈暗色凹面，让发光的眼球像嵌在石缝里
  for (const s of [1, -1]) {
    const socket = new THREE.SphereGeometry(1, 10, 8);
    socket.scale(0.085, 0.095, 0.075);
    socket.translate(0.095 * s, 0.05, 0.262);
    b.addGeometry(socket, crackCol, (_x, _y, _z, c) => {
      c.multiplyScalar(1.25);
    });
    socket.dispose();
  }

  // 嘴：一道凿出的短横缝
  const mouth = new THREE.BoxGeometry(0.11, 0.022, 0.06);
  mouth.rotateX(0.25);
  mouth.translate(0, -0.055, 0.3);
  b.addGeometry(mouth, crackCol, (_x, _y, _z, c) => {
    c.multiplyScalar(1.1);
  });
  mouth.dispose();

  return b.build();
}

/** 岩灵的一条腿：枢轴在胯部，向下延伸的小石柱 + 石脚。 */
function buildRocklingLeg(detail: number): THREE.BufferGeometry {
  const b = new PartBuilder();
  const stone = new THREE.Color(0x6f675d);
  const dark = new THREE.Color(0x2a2622);

  const shin = new THREE.CylinderGeometry(0.075, 0.1, 0.17, 7, 1, false);
  shin.translate(0, -0.085, 0);
  shin.computeVertexNormals();
  b.addGeometry(shin, stone, (x, y, z, c) => {
    const n = hash3(x * 5.5, y * 5.5, z * 5.5, 61.7);
    c.multiplyScalar(0.82 + n * 0.36);
  });
  shin.dispose();

  const foot = blobGeometry([0.115, 0.075, 0.135], detail, 17.3, 0.16);
  foot.translate(0, -0.2, 0.02);
  b.addGeometry(foot, stone, (x, y, z, c) => {
    const n = hash3(x * 6.7, y * 6.7, z * 6.7, 71.9);
    c.multiplyScalar(0.78 + n * 0.36);
    const s = Math.abs(Math.sin(z * 22.0 + x * 9.0));
    const t = 1 - clamp(s / 0.2, 0, 1);
    if (t > 0) c.lerp(dark, t * 0.7);
  });
  foot.dispose();

  return b.build();
}

/** 岩灵的一条手臂：短石臂 + 小拳头（向外前方伸出）。side = ±1 决定朝向。 */
function buildRocklingArm(detail: number, side: number): THREE.BufferGeometry {
  const b = new PartBuilder();
  const stone = new THREE.Color(0x7d7367);

  const upper = new THREE.CylinderGeometry(0.05, 0.068, 0.17, 6, 1, false);
  upper.rotateX(0.25);
  upper.rotateZ(0.62);
  upper.translate(0.055 * side, -0.06, 0.02);
  upper.computeVertexNormals();
  b.addGeometry(upper, stone, (_x, _y, _z, c) => {
    c.multiplyScalar(0.88);
  });
  upper.dispose();

  const fist = blobGeometry([0.068, 0.06, 0.068], detail, 23.9, 0.2);
  fist.translate(0.115 * side, -0.15, 0.05);
  b.addGeometry(fist, stone, (x, y, z, c) => {
    const n = hash3(x * 7.3, y * 7.3, z * 7.3, 83.1);
    c.multiplyScalar(0.82 + n * 0.36);
  });
  fist.dispose();

  return b.build();
}

/** 岩灵的眼睛：两颗发光小球合并（略微前凸，像嵌在石缝里）。 */
function buildRocklingEyes(): THREE.BufferGeometry {
  const b = new PartBuilder();
  const glow = new THREE.Color(0xffffff);
  for (const s of [1, -1]) {
    const eye = new THREE.SphereGeometry(1, 12, 9);
    eye.scale(0.05, 0.062, 0.078);
    eye.translate(0.095 * s, 0.05, 0.285);
    b.addGeometry(eye, glow);
    eye.dispose();
  }
  return b.build();
}

/* ------------------------------------------------------------------ */
/* 遗迹守卫几何                                                        */
/* ------------------------------------------------------------------ */

/** 遗迹守卫的躯干：叠起的雕石块（块与块之间有明显的台阶）。 */
function buildSentinelTorso(): THREE.BufferGeometry {
  const b = new PartBuilder();
  const stoneDark = new THREE.Color(0x3c3934);
  const moss = new THREE.Color(0x4c6b3c);

  // 每块石头单独配色，明暗交替才有"一块块砌起来"的感觉
  const pieces: Array<{
    geo: THREE.BufferGeometry;
    color: THREE.Color;
    band: number;
  }> = [
    { geo: blockGeometry(0.36, 0.42, 0.26, 0.13, 0.18), color: new THREE.Color(0x8b8276), band: 0.2 },
    { geo: blockGeometry(0.31, 0.35, 0.08, 0.3, -0.1), color: new THREE.Color(0x736c62), band: 0.5 },
    { geo: blockGeometry(0.29, 0.33, 0.34, 0.51, -0.24), color: new THREE.Color(0x93897b), band: 0.25 },
    { geo: blockGeometry(0.25, 0.28, 0.07, 0.71, 0.12), color: new THREE.Color(0x6d665d), band: 0.5 },
    { geo: blockGeometry(0.24, 0.28, 0.36, 0.92, 0.26), color: new THREE.Color(0x8d8375), band: 0.25 },
    { geo: blockGeometry(0.2, 0.24, 0.07, 1.13, -0.14), color: new THREE.Color(0x6d665d), band: 0.5 },
    { geo: blockGeometry(0.19, 0.23, 0.3, 1.31, 0.2), color: new THREE.Color(0x958b7d), band: 0.25 },
    { geo: blockGeometry(0.12, 0.16, 0.22, 1.55, 0.1), color: new THREE.Color(0x7d766c), band: 0.4 },
  ];
  for (const p of pieces) {
    b.addGeometry(p.geo, p.color, (x, y, z, c) => {
      const n = hash3(x * 4.1, y * 4.1, z * 4.1, 5.9);
      c.multiplyScalar(0.82 + n * 0.34);
      // 横向刻纹
      const band = Math.abs(((y * 7.0) % 1) - 0.5);
      if (band > 0.44) c.lerp(stoneDark, p.band);
    });
    p.geo.dispose();
  }

  // 肩块：贴着躯干，与主体有重叠
  for (const s of [1, -1]) {
    const sh = new THREE.BoxGeometry(0.24, 0.3, 0.3);
    sh.rotateY(0.3 * s);
    sh.rotateZ(-0.14 * s);
    sh.translate(0.26 * s, 1.24, -0.01);
    b.addGeometry(sh, new THREE.Color(0x847b6e), (x, y, z, c) => {
      const n = hash3(x * 5.3, y * 5.3, z * 5.3, 6.7);
      c.multiplyScalar(0.8 + n * 0.36);
    });
    sh.dispose();
  }

  // 核心凹槽：围绕胸口核心的四块护片
  const socket: V3[] = [
    [0.17, 1.16, 0.16],
    [-0.17, 1.16, 0.16],
    [0.0, 1.27, 0.17],
    [0.0, 0.98, 0.17],
  ];
  for (let i = 0; i < socket.length; i++) {
    const t = socket[i];
    const g = new THREE.BoxGeometry(0.11, 0.11, 0.12);
    g.rotateZ(i < 2 ? (i === 0 ? 0.5 : -0.5) : 0);
    g.rotateX(i >= 2 ? (i === 2 ? -0.5 : 0.5) : 0);
    g.translate(t[0], t[1], t[2]);
    b.addGeometry(g, stoneDark, (_x, _y, _z, c) => {
      c.multiplyScalar(1.05);
    });
    g.dispose();
  }

  // 底座上的苔痕
  for (let i = 0; i < 4; i++) {
    const a = i * 1.7;
    const g = blobGeometry([0.1, 0.035, 0.1], 1, 91 + i, 0.3);
    g.translate(Math.cos(a) * 0.31, 0.08 + (i % 2) * 0.05, Math.sin(a) * 0.31);
    b.addGeometry(g, moss, (x, y, z, c) => {
      const n = hash3(x * 6.1, y * 6.1, z * 6.1, 101 + i);
      c.multiplyScalar(0.8 + n * 0.4);
    });
    g.dispose();
  }

  return b.build();
}

/** 遗迹守卫的头：面具 + 冠饰。 */
function buildSentinelHead(): THREE.BufferGeometry {
  const b = new PartBuilder();
  const stoneDark = new THREE.Color(0x3a3733);

  const mask = blockGeometry(0.21, 0.27, 0.58, 0.29, 0.0, 6);
  b.addGeometry(mask, new THREE.Color(0x968c7e), (x, y, z, c) => {
    const n = hash3(x * 4.7, y * 4.7, z * 4.7, 13.3);
    c.multiplyScalar(0.82 + n * 0.34);
  });
  mask.dispose();

  // 眉檐
  const brow = new THREE.BoxGeometry(0.42, 0.08, 0.16);
  brow.rotateX(-0.24);
  brow.translate(0, 0.4, 0.13);
  b.addGeometry(brow, stoneDark, (_x, _y, _z, c) => {
    c.multiplyScalar(1.15);
  });
  brow.dispose();

  // 眼窝：眼缝两侧的暗色凹面
  const socket = new THREE.BoxGeometry(0.34, 0.11, 0.1);
  socket.translate(0, 0.24, 0.16);
  b.addGeometry(socket, stoneDark, (_x, _y, _z, c) => {
    c.multiplyScalar(0.85);
  });
  socket.dispose();

  // 冠饰：三片上翘的石鳍
  for (let i = 0; i < 3; i++) {
    const t = (i - 1) * 0.12;
    const fin = new THREE.BoxGeometry(0.08, 0.44 - Math.abs(t) * 0.9, 0.13);
    fin.rotateZ(t * 1.6);
    fin.translate(t * 1.1, 0.76, -0.02);
    b.addGeometry(fin, new THREE.Color(0x8b8275), (x, y, z, c) => {
      const n = hash3(x * 6.9, y * 6.9, z * 6.9, 23.7);
      c.multiplyScalar(0.84 + n * 0.32);
    });
    fin.dispose();
  }

  // 下颌
  const jaw = blockGeometry(0.14, 0.21, 0.16, -0.06, 0.4, 6);
  b.addGeometry(jaw, stoneDark, (_x, _y, _z, c) => {
    c.multiplyScalar(1.05);
  });
  jaw.dispose();

  return b.build();
}

/** 遗迹守卫的眼缝。 */
function buildSentinelSlit(): THREE.BufferGeometry {
  const geo = new THREE.BoxGeometry(0.28, 0.055, 0.1);
  geo.translate(0, 0.24, 0.2);
  geo.computeVertexNormals();
  const b = new PartBuilder();
  b.addGeometry(geo, new THREE.Color(0xffffff));
  geo.dispose();
  return b.build();
}

/** 遗迹守卫胸口的核心。 */
function buildSentinelCore(): THREE.BufferGeometry {
  const b = new PartBuilder();
  const core = blobGeometry([0.125, 0.125, 0.125], 1, 33.1, 0.16);
  core.translate(0, 1.07, 0.23);
  b.addGeometry(core, new THREE.Color(0xffffff));
  core.dispose();
  return b.build();
}

/** 漂浮碎片：沿 +Z 指向的四棱尖石。 */
function buildShardGeometry(): THREE.BufferGeometry {
  const geo = new THREE.ConeGeometry(0.075, 0.3, 4, 1);
  const p = geo.getAttribute('position') as THREE.BufferAttribute;
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i);
    const y = p.getY(i);
    const z = p.getZ(i);
    const n = hash3(x * 6.1, y * 6.1, z * 6.1, 47.3);
    const k = 1 + (n - 0.5) * 0.34;
    p.setXYZ(i, x * k, y * k, z * k);
  }
  geo.rotateX(Math.PI * 0.5);
  geo.computeVertexNormals();
  const b = new PartBuilder();
  b.addGeometry(geo, new THREE.Color(0x8d867a), (x, y, z, c) => {
    const n = hash3(x * 5.3, y * 5.3, z * 5.3, 57.7);
    c.multiplyScalar(0.76 + n * 0.44);
  });
  geo.dispose();
  return b.build();
}

/** 死亡碎块。 */
function buildRubbleGeometry(): THREE.BufferGeometry {
  const geo = blobGeometry([0.1, 0.085, 0.11], 0, 67.3, 0.42);
  const b = new PartBuilder();
  b.addGeometry(geo, new THREE.Color(0x7a7368), (x, y, z, c) => {
    const n = hash3(x * 7.3, y * 7.3, z * 7.3, 77.9);
    c.multiplyScalar(0.74 + n * 0.46);
  });
  geo.dispose();
  return b.build();
}

/* ------------------------------------------------------------------ */
/* 主入口                                                              */
/* ------------------------------------------------------------------ */

export function createEnemies(
  scene: THREE.Scene,
  world: WorldQuery,
  quality: QualityLevel,
  spawns: readonly EnemySpawn[],
): EnemiesApi {
  const rng = makeRng(0x2f19c3);
  const detail = quality === 'low' ? 1 : quality === 'medium' ? 2 : 3;
  const shardCount = quality === 'low' ? 4 : quality === 'medium' ? 5 : 6;
  const castShadow = quality !== 'low';

  /* ---------------- 共用几何 ---------------- */

  const geoRocklingBody = buildRocklingBody(detail);
  const geoRocklingLeg = buildRocklingLeg(detail);
  const geoRocklingArmL = buildRocklingArm(detail, -1);
  const geoRocklingArmR = buildRocklingArm(detail, 1);
  const geoRocklingEyes = buildRocklingEyes();
  const geoSentinelTorso = buildSentinelTorso();
  const geoSentinelHead = buildSentinelHead();
  const geoSentinelSlit = buildSentinelSlit();
  const geoSentinelCore = buildSentinelCore();
  const geoShard = buildShardGeometry();
  const geoRubble = buildRubbleGeometry();

  /* ---------------- 共用材质 ---------------- */

  const stoneRockling = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    vertexColors: true,
    roughness: 0.96,
    metalness: 0.02,
    fog: true,
  });
  const stoneSentinel = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    vertexColors: true,
    roughness: 0.9,
    metalness: 0.06,
    fog: true,
  });
  const shardMaterial = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    vertexColors: true,
    roughness: 0.72,
    metalness: 0.1,
    fog: true,
  });
  const rubbleMaterial = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    vertexColors: true,
    roughness: 0.95,
    metalness: 0.02,
    fog: true,
  });
  const flashMaterial = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    emissive: 0xffd8cc,
    emissiveIntensity: 0.7,
    roughness: 0.55,
    metalness: 0,
    fog: true,
  });
  const rocklingEyeIdle = new THREE.MeshStandardMaterial({
    color: 0x1a1208,
    emissive: 0xff8c1e,
    emissiveIntensity: 1.15,
    roughness: 0.35,
    metalness: 0,
    fog: true,
  });
  const rocklingEyeAlert = new THREE.MeshStandardMaterial({
    color: 0x240803,
    emissive: 0xff2a08,
    emissiveIntensity: 1.9,
    roughness: 0.35,
    metalness: 0,
    fog: true,
  });
  const coreIdle = new THREE.MeshStandardMaterial({
    color: 0x0d2830,
    emissive: 0x63dcff,
    emissiveIntensity: 1.25,
    roughness: 0.3,
    metalness: 0,
    fog: true,
  });
  const coreAlert = new THREE.MeshStandardMaterial({
    color: 0x2a0a06,
    emissive: 0xff3416,
    emissiveIntensity: 1.9,
    roughness: 0.3,
    metalness: 0,
    fog: true,
  });
  const coreCharged = new THREE.MeshStandardMaterial({
    color: 0x183038,
    emissive: 0xd6fbff,
    emissiveIntensity: 2.2,
    roughness: 0.25,
    metalness: 0,
    fog: true,
  });
  const slitIdle = new THREE.MeshStandardMaterial({
    color: 0x0c1c28,
    emissive: 0x8fd2ff,
    emissiveIntensity: 1.1,
    roughness: 0.3,
    metalness: 0,
    fog: true,
  });
  const slitAlert = new THREE.MeshStandardMaterial({
    color: 0x280b06,
    emissive: 0xff2c12,
    emissiveIntensity: 2.0,
    roughness: 0.3,
    metalness: 0,
    fog: true,
  });
  const waveMaterial = new THREE.MeshBasicMaterial({
    color: 0x9fe0ff,
    transparent: true,
    opacity: 0.32,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    side: THREE.DoubleSide,
    fog: true,
  });

  const allMaterials: THREE.Material[] = [
    stoneRockling,
    stoneSentinel,
    shardMaterial,
    rubbleMaterial,
    flashMaterial,
    rocklingEyeIdle,
    rocklingEyeAlert,
    coreIdle,
    coreAlert,
    coreCharged,
    slitIdle,
    slitAlert,
    waveMaterial,
  ];
  const allGeometries: THREE.BufferGeometry[] = [
    geoRocklingBody,
    geoRocklingLeg,
    geoRocklingArmL,
    geoRocklingArmR,
    geoRocklingEyes,
    geoSentinelTorso,
    geoSentinelHead,
    geoSentinelSlit,
    geoSentinelCore,
    geoShard,
    geoRubble,
  ];

  /* ---------------- 敌人实例 ---------------- */

  const enemies: Enemy[] = [];
  let aliveCount = 0;
  let disposed = false;

  /** 交战目标（玩家最近一次交战的敌人）。 */
  let engaged: Enemy | null = null;
  let engageTimer = 0;

  const mesh = (
    geo: THREE.BufferGeometry,
    mat: THREE.Material,
    parent: THREE.Object3D,
    x = 0,
    y = 0,
    z = 0,
    name = '',
  ): THREE.Mesh => {
    const m = new THREE.Mesh(geo, mat);
    m.position.set(x, y, z);
    m.castShadow = castShadow;
    m.receiveShadow = true;
    if (name) m.name = name;
    parent.add(m);
    return m;
  };

  /** 找一个不淹水、且在活动范围内的出生点。 */
  const validSpot = (x: number, z: number): boolean => {
    if (x * x + z * z > PLAY_RADIUS * PLAY_RADIUS) return false;
    const h = world.heightAt(x, z);
    const w = world.waterHeightAt(x, z);
    if (w > h - 0.15) return false;
    return true;
  };

  const findSpawn = (x: number, z: number): { x: number; z: number } => {
    if (validSpot(x, z)) return { x, z };
    for (let ring = 1; ring <= 5; ring++) {
      const r = ring * 3.2;
      for (let i = 0; i < 8; i++) {
        const a = (i / 8) * TAU + ring * 0.4;
        const nx = x + Math.cos(a) * r;
        const nz = z + Math.sin(a) * r;
        if (validSpot(nx, nz)) return { x: nx, z: nz };
      }
    }
    return { x, z };
  };

  /** 巡逻航点：在出生点周围的环上取一个合法点。 */
  const pickWaypoint = (e: Enemy): void => {
    const r = e.patrolRadius;
    for (let i = 0; i < 8; i++) {
      const a = rng() * TAU;
      const rad = r * (0.35 + rng() * 0.65);
      const nx = e.spawnX + Math.cos(a) * rad;
      const nz = e.spawnZ + Math.sin(a) * rad;
      if (validSpot(nx, nz)) {
        e.waypointX = nx;
        e.waypointZ = nz;
        e.hasWaypoint = true;
        return;
      }
    }
    e.hasWaypoint = false;
  };

  const createEnemy = (spawn: EnemySpawn): void => {
    const spec = SPECS[spawn.kind];
    const spot = findSpawn(spawn.x, spawn.z);
    const groundY = world.heightAt(spot.x, spot.z);
    const group = new THREE.Group();
    group.name = `enemy-${spawn.id}`;
    group.position.set(spot.x, groundY, spot.z);
    group.rotation.y = spawn.yaw ?? 0;
    scene.add(group);

    const e: Enemy = {
      id: spawn.id,
      kind: spawn.kind,
      spec,
      group,
      bodyPivot: new THREE.Group(),
      headPivot: null,
      flashMeshes: [],
      stoneMaterial: spec.kind === 'rockling' ? stoneRockling : stoneSentinel,
      glowMeshes: [],
      legL: null,
      legR: null,
      armL: null,
      armR: null,
      legBaseY: 0.3,
      armBaseY: 0.52,
      shards: null,
      wave: null,
      rubble: null,
      rubbleCount: 0,
      rubblePos: new Float32Array(8 * 3),
      rubbleVel: new Float32Array(8 * 3),
      rubbleSpin: new Float32Array(8 * 3),
      flashed: false,
      spawnX: spot.x,
      spawnZ: spot.z,
      spawnYaw: spawn.yaw ?? 0,
      x: spot.x,
      y: groundY,
      z: spot.z,
      yaw: spawn.yaw ?? 0,
      vx: 0,
      vz: 0,
      pushX: 0,
      pushZ: 0,
      state: 'idle',
      stateT: 0,
      hp: spec.hpMax,
      attackCd: 0,
      lostTimer: 0,
      farAccum: 0,
      patrolRadius: Math.max(0, spawn.patrol ?? 0),
      waypointX: spot.x,
      waypointZ: spot.z,
      hasWaypoint: false,
      patrolWait: 0,
      attackPhase: ATK_WINDUP,
      attackT: 0,
      lungeX: 0,
      lungeZ: 1,
      lungeHit: false,
      slamDone: false,
      waveT: 0,
      flashT: 0,
      deadT: 0,
      removed: false,
      hopPhase: rng() * TAU,
      hoverPhase: rng() * TAU,
      lastSwingId: Number.NaN,
      lastCause: '',
    };

    if (spec.kind === 'rockling') {
      const bodyPivot = e.bodyPivot;
      bodyPivot.position.set(0, 0.5, 0);
      group.add(bodyPivot);
      const body = mesh(geoRocklingBody, stoneRockling, bodyPivot, 0, 0, 0, 'body');
      e.flashMeshes.push(body);
      const eyes = mesh(geoRocklingEyes, rocklingEyeIdle, bodyPivot, 0, 0, 0, 'eyes');
      e.glowMeshes.push(eyes);
      e.legL = mesh(geoRocklingLeg, stoneRockling, group, -0.15, 0.3, 0, 'legL');
      e.legR = mesh(geoRocklingLeg, stoneRockling, group, 0.15, 0.3, 0, 'legR');
      e.armL = mesh(geoRocklingArmL, stoneRockling, group, -0.3, 0.52, 0.04, 'armL');
      e.armR = mesh(geoRocklingArmR, stoneRockling, group, 0.3, 0.52, 0.04, 'armR');
      e.flashMeshes.push(e.legL, e.legR, e.armL, e.armR);
      e.legBaseY = 0.3;
      e.armBaseY = 0.52;
    } else {
      const bodyPivot = e.bodyPivot;
      bodyPivot.position.set(0, 0, 0);
      group.add(bodyPivot);
      const torso = mesh(geoSentinelTorso, stoneSentinel, bodyPivot, 0, 0, 0, 'torso');
      e.flashMeshes.push(torso);
      const core = mesh(geoSentinelCore, coreIdle, bodyPivot, 0, 0, 0, 'core');
      e.glowMeshes.push(core);
      const headPivot = new THREE.Group();
      headPivot.position.set(0, 1.62, 0);
      group.add(headPivot);
      e.headPivot = headPivot;
      const head = mesh(geoSentinelHead, stoneSentinel, headPivot, 0, 0, 0, 'head');
      e.flashMeshes.push(head);
      const slit = mesh(geoSentinelSlit, slitIdle, headPivot, 0, 0, 0, 'slit');
      e.glowMeshes.push(slit);

      const shards = new THREE.InstancedMesh(geoShard, shardMaterial, shardCount);
      shards.name = 'shards';
      shards.frustumCulled = false;
      shards.castShadow = castShadow;
      shards.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      bodyPivot.add(shards);
      e.shards = shards;

      const wave = new THREE.Mesh(
        new THREE.CylinderGeometry(1, 1, 1, 44, 1, true),
        waveMaterial,
      );
      wave.visible = false;
      wave.name = 'wave';
      wave.frustumCulled = false;
      group.add(wave);
      e.wave = wave;
      allGeometries.push(wave.geometry);
    }

    // 死亡碎块：直接挂在场景里，这样塌陷时碎块不会被身体一起拖动
    const rubbleCount = spec.kind === 'rockling' ? 5 : 7;
    const rubble = new THREE.InstancedMesh(geoRubble, rubbleMaterial, rubbleCount);
    rubble.name = 'rubble';
    rubble.frustumCulled = false;
    rubble.visible = false;
    rubble.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    scene.add(rubble);
    e.rubble = rubble;
    e.rubbleCount = rubbleCount;

    enemies.push(e);
    aliveCount++;
  };

  for (const spawn of spawns) createEnemy(spawn);

  /* ---------------- 地形与移动 ---------------- */

  /** 目标点是否可以落脚（不淹水、不出界、不爬陡坡）。 */
  const canStand = (x: number, z: number, fromX: number, fromZ: number): boolean => {
    if (x * x + z * z > PLAY_RADIUS * PLAY_RADIUS) return false;
    const h = world.heightAt(x, z);
    const w = world.waterHeightAt(x, z);
    if (w > h - 0.15) return false;
    // 上坡坡度限制
    const d = Math.hypot(x - fromX, z - fromZ);
    if (d > 1e-4) {
      const h0 = world.heightAt(fromX, fromZ);
      const slope = (h - h0) / Math.max(d, 1);
      if (slope > MAX_SLOPE) return false;
    }
    return true;
  };

  /** 无视坡度的位移（击退用），但仍然不淹水、不出界。 */
  const pushFree = (e: Enemy, dx: number, dz: number, dist: number): void => {
    if (dist <= 0) return;
    const nx = e.x + dx * dist;
    const nz = e.z + dz * dist;
    if (nx * nx + nz * nz > PLAY_RADIUS * PLAY_RADIUS) return;
    const h = world.heightAt(nx, nz);
    const w = world.waterHeightAt(nx, nz);
    if (w > h - 0.15) return;
    e.x = nx;
    e.z = nz;
    e.y = h;
  };

  /** 沿期望方向走一步；受阻时尝试绕行。 */
  const STEER_OFFSETS = [0, 0.55, -0.55, 1.15, -1.15, 1.85, -1.85, Math.PI];
  const steer = (e: Enemy, dirX: number, dirZ: number, dist: number, dt: number): boolean => {
    for (let i = 0; i < STEER_OFFSETS.length; i++) {
      const a = STEER_OFFSETS[i];
      const ca = Math.cos(a);
      const sa = Math.sin(a);
      const nx = dirX * ca - dirZ * sa;
      const nz = dirX * sa + dirZ * ca;
      const tx = e.x + nx * dist;
      const tz = e.z + nz * dist;
      if (!canStand(tx, tz, e.x, e.z)) continue;
      e.x = tx;
      e.z = tz;
      e.y = world.heightAt(tx, tz);
      e.yaw = dampAngle(e.yaw, Math.atan2(nx, nz), 7, dt);
      return true;
    }
    return false;
  };

  const faceToward = (e: Enemy, tx: number, tz: number, dt: number, rate: number): void => {
    const want = Math.atan2(tx - e.x, tz - e.z);
    e.yaw = dampAngle(e.yaw, want, rate, dt);
  };

  /* ---------------- 战斗 ---------------- */

  const enterAlert = (e: Enemy, events: EnemyEvents): void => {
    e.state = 'alert';
    e.stateT = 0.5;
    e.lostTimer = 0;
    events.onSound('enemy-alert', e.x, e.y + e.spec.centerY, e.z);
  };

  const toPatrol = (e: Enemy): void => {
    e.state = 'patrol';
    e.stateT = 0;
    e.lostTimer = 0;
    e.attackPhase = ATK_WINDUP;
    e.hasWaypoint = false;
    e.patrolWait = 0;
  };

  const killEnemy = (e: Enemy, events: EnemyEvents): void => {
    if (e.state === 'dead') return;
    e.state = 'dead';
    e.stateT = 0;
    e.deadT = 0;
    e.hp = 0;
    e.vx = 0;
    e.vz = 0;
    if (e.wave) e.wave.visible = false;
    if (e.shards) e.shards.visible = false;
    aliveCount = Math.max(0, aliveCount - 1);
    const cy = e.y + e.spec.centerY;
    events.onSound('enemy-die', e.x, cy, e.z);
    events.onDefeated(e.id, e.kind, e.x, cy, e.z);
    if (engaged === e) {
      engaged = null;
      engageTimer = 0;
    }
    // 撒出碎块
    if (e.rubble) {
      e.rubble.visible = true;
      const n = e.rubbleCount;
      for (let i = 0; i < n; i++) {
        const a = (i / n) * TAU + rng();
        const rr = 0.1 + rng() * 0.25;
        e.rubblePos[i * 3] = Math.cos(a) * rr;
        e.rubblePos[i * 3 + 1] = e.spec.centerY * (0.35 + rng() * 0.55);
        e.rubblePos[i * 3 + 2] = Math.sin(a) * rr;
        e.rubbleVel[i * 3] = Math.cos(a) * (1.8 + rng() * 3);
        e.rubbleVel[i * 3 + 1] = 2.2 + rng() * 3.2;
        e.rubbleVel[i * 3 + 2] = Math.sin(a) * (1.8 + rng() * 3);
        e.rubbleSpin[i * 3] = (rng() - 0.5) * 9;
        e.rubbleSpin[i * 3 + 1] = (rng() - 0.5) * 9;
        e.rubbleSpin[i * 3 + 2] = (rng() - 0.5) * 9;
      }
    }
  };

  const startAttack = (e: Enemy): void => {
    e.state = 'attack';
    e.attackPhase = ATK_WINDUP;
    e.attackT = e.spec.windup;
    e.lungeHit = false;
    e.slamDone = false;
  };

  const attackPlayer = (e: Enemy, player: EnemyPlayerView, events: EnemyEvents): void => {
    const dx = player.x - e.x;
    const dz = player.z - e.z;
    const d = Math.hypot(dx, dz) || 1;
    const kn = e.spec.playerKnockback;
    events.onAttackPlayer(
      e.spec.attackDamage,
      e.spec.attackCause,
      (dx / d) * kn,
      (dz / d) * kn,
      e.x,
      e.y + e.spec.centerY,
      e.z,
    );
    engaged = e;
    engageTimer = ENGAGE_DURATION;
  };

  /* ---------------- 状态推进 ---------------- */

  const updateAttack = (e: Enemy, dt: number, player: EnemyPlayerView, events: EnemyEvents): void => {
    const spec = e.spec;
    if (e.attackPhase === ATK_WINDUP) {
      e.attackT -= dt;
      if (player.alive) faceToward(e, player.x, player.z, dt, 9);
      if (e.attackT <= 0) {
        e.attackPhase = ATK_ACTIVE;
        e.attackT = spec.active;
        const dx = player.x - e.x;
        const dz = player.z - e.z;
        const d = Math.hypot(dx, dz) || 1;
        e.lungeX = dx / d;
        e.lungeZ = dz / d;
      }
      return;
    }
    if (e.attackPhase === ATK_ACTIVE) {
      e.attackT -= dt;
      if (spec.kind === 'rockling') {
        // 扑击：沿锁定方向突进约 4 米；一旦咬住玩家就停下，不会穿过玩家
        if (!e.lungeHit && player.alive) {
          const dx = player.x - e.x;
          const dz = player.z - e.z;
          const dy = Math.abs(player.y - (e.y + spec.centerY));
          if (Math.hypot(dx, dz) <= 1.3 && dy <= 1.6) {
            e.lungeHit = true;
            attackPlayer(e, player, events);
          }
        }
        if (!e.lungeHit) pushFree(e, e.lungeX, e.lungeZ, spec.lungeSpeed * dt);
      } else if (!e.slamDone) {
        // 震地：核心砸向地面，冲击波扩散
        e.slamDone = true;
        e.waveT = 0;
        if (e.wave) e.wave.visible = true;
        if (player.alive) {
          const dx = player.x - e.x;
          const dz = player.z - e.z;
          const dy = Math.abs(player.y - e.y);
          if (Math.hypot(dx, dz) <= 3.4 && dy <= 2.5) {
            attackPlayer(e, player, events);
          }
        }
      }
      if (e.attackT <= 0) {
        e.attackPhase = ATK_RECOVER;
        e.attackT = spec.recover;
        e.attackCd = spec.cooldown;
      }
      return;
    }
    // 收招
    e.attackT -= dt;
    if (e.attackT <= 0) {
      e.state = 'chase';
      e.lostTimer = 0;
    }
  };

  const updateEnemy = (
    e: Enemy,
    dt: number,
    time: number,
    player: EnemyPlayerView,
    events: EnemyEvents,
    night: boolean,
  ): void => {
    const spec = e.spec;

    e.flashT = Math.max(0, e.flashT - dt);
    e.attackCd = Math.max(0, e.attackCd - dt);

    if (e.state === 'dead') {
      updateDeath(e, dt);
      return;
    }

    const dxp = player.x - e.x;
    const dzp = player.z - e.z;
    const dist = Math.hypot(dxp, dzp);

    let sight = spec.sight;
    if (player.stealth) sight *= 0.5;
    if (night) sight *= 0.75;
    const canSee = player.alive && dist <= sight;

    switch (e.state) {
      case 'idle': {
        if (canSee) {
          enterAlert(e, events);
          break;
        }
        e.stateT += dt;
        if (e.patrolRadius > 0.01 && e.stateT > 1.2) toPatrol(e);
        break;
      }
      case 'patrol': {
        if (canSee) {
          enterAlert(e, events);
          break;
        }
        if (!player.alive) break;
        if (e.patrolWait > 0) {
          e.patrolWait -= dt;
          if (e.patrolWait <= 0) pickWaypoint(e);
          break;
        }
        if (!e.hasWaypoint) {
          pickWaypoint(e);
          break;
        }
        const dxw = e.waypointX - e.x;
        const dzw = e.waypointZ - e.z;
        const dw = Math.hypot(dxw, dzw);
        if (dw < 0.75) {
          e.patrolWait = 1 + rng() * 2;
          e.hasWaypoint = false;
          break;
        }
        steer(e, dxw / dw, dzw / dw, spec.speedWalk * dt, dt);
        break;
      }
      case 'alert': {
        e.stateT -= dt;
        if (player.alive) faceToward(e, player.x, player.z, dt, 10);
        if (!player.alive) {
          toPatrol(e);
          break;
        }
        if (e.stateT <= 0) {
          e.state = 'chase';
          e.lostTimer = 0;
        }
        break;
      }
      case 'chase': {
        if (!player.alive) {
          toPatrol(e);
          break;
        }
        if (player.stealth && dist > 8) {
          toPatrol(e);
          break;
        }
        if (dist > 32) {
          e.lostTimer += dt;
          if (e.lostTimer >= 4) {
            toPatrol(e);
            break;
          }
        } else {
          e.lostTimer = Math.max(0, e.lostTimer - dt * 1.5);
        }
        faceToward(e, player.x, player.z, dt, 5);
        if (e.attackCd <= 0 && dist <= spec.attackRange) {
          startAttack(e);
          break;
        }
        if (dist > spec.preferred) {
          steer(e, dxp / dist, dzp / dist, spec.speedChase * dt, dt);
        }
        break;
      }
      case 'attack': {
        updateAttack(e, dt, player, events);
        break;
      }
      case 'hurt': {
        e.stateT -= dt;
        if (e.stateT <= 0) {
          if (player.alive) {
            e.state = 'chase';
            e.lostTimer = 0;
          } else {
            toPatrol(e);
          }
        }
        break;
      }
      default:
        break;
    }

    // 击退速度
    if (e.vx !== 0 || e.vz !== 0) {
      const sp = Math.hypot(e.vx, e.vz);
      if (sp > 0.01) pushFree(e, e.vx / sp, e.vz / sp, sp * dt);
      const decay = Math.exp(-5.5 * dt);
      e.vx *= decay;
      e.vz *= decay;
      if (Math.abs(e.vx) < 0.02) e.vx = 0;
      if (Math.abs(e.vz) < 0.02) e.vz = 0;
    }

    // 同伴分离
    if (e.pushX !== 0 || e.pushZ !== 0) {
      const sp = Math.hypot(e.pushX, e.pushZ);
      if (sp > 1e-4) {
        const step = Math.min(sp, 2.2 * dt);
        pushFree(e, e.pushX / sp, e.pushZ / sp, step);
      }
    }

    // 不穿过玩家
    if (e.state !== 'attack' || e.attackPhase !== ATK_ACTIVE || spec.kind !== 'rockling') {
      const ddx = e.x - player.x;
      const ddz = e.z - player.z;
      const d = Math.hypot(ddx, ddz);
      if (d < 0.9 && d > 1e-4) {
        // 完整推出 0.9 米的安全距离
        pushFree(e, ddx / d, ddz / d, 0.9 - d);
      }
    }

    applyPose(e, dt, time);
  };

  /* ---------------- 死亡动画 ---------------- */

  const updateDeath = (e: Enemy, dt: number): void => {
    e.deadT += dt;
    const t = clamp(e.deadT / DEATH_DURATION, 0, 1);

    if (e.rubble && e.rubble.visible) {
      const n = e.rubbleCount;
      e.rubble.position.set(e.x, e.y, e.z);
      e.rubble.rotation.y = e.yaw;
      for (let i = 0; i < n; i++) {
        const i3 = i * 3;
        e.rubbleVel[i3 + 1] -= 14 * dt;
        e.rubblePos[i3] += e.rubbleVel[i3] * dt;
        e.rubblePos[i3 + 1] += e.rubbleVel[i3 + 1] * dt;
        e.rubblePos[i3 + 2] += e.rubbleVel[i3 + 2] * dt;
        if (e.rubblePos[i3 + 1] < 0.07) {
          e.rubblePos[i3 + 1] = 0.07;
          e.rubbleVel[i3 + 1] *= -0.32;
          e.rubbleVel[i3] *= 0.6;
          e.rubbleVel[i3 + 2] *= 0.6;
          e.rubbleSpin[i3] *= 0.5;
          e.rubbleSpin[i3 + 2] *= 0.5;
        }
        _pos.set(e.rubblePos[i3], e.rubblePos[i3 + 1], e.rubblePos[i3 + 2]);
        _euler.set(
          e.rubbleSpin[i3] * e.deadT,
          e.rubbleSpin[i3 + 1] * e.deadT,
          e.rubbleSpin[i3 + 2] * e.deadT,
          'YXZ',
        );
        _quat.setFromEuler(_euler);
        _scale.set(1, 1, 1);
        _mat.compose(_pos, _quat, _scale);
        e.rubble.setMatrixAt(i, _mat);
      }
      e.rubble.instanceMatrix.needsUpdate = true;
    }

    // 塌陷：前倾 + 下沉 + 碎裂缩小（Group 本身不缩放，碎块才是独立抛洒的）
    const s = Math.max(0.04, 1 - t * 0.92);
    e.bodyPivot.scale.set(s, s, s);
    if (e.legL) e.legL.scale.setScalar(s);
    if (e.legR) e.legR.scale.setScalar(s);
    if (e.armL) e.armL.scale.setScalar(s);
    if (e.armR) e.armR.scale.setScalar(s);
    // 眼睛与核心熄灭
    for (let gi = 0; gi < e.glowMeshes.length; gi++) {
      e.glowMeshes[gi].scale.setScalar(Math.max(0.02, 1 - t * 1.7));
    }

    e.group.rotation.x = t * 1.55;
    e.group.rotation.z = t * 0.3;
    e.group.position.y = e.y - t * 0.65;

    if (t >= 1) {
      e.removed = true;
      e.group.visible = false;
      if (e.group.parent === scene) scene.remove(e.group);
    }
  };

  /* ---------------- 姿态 ---------------- */

  const _pos = new THREE.Vector3();
  const _quat = new THREE.Quaternion();
  const _euler = new THREE.Euler();
  const _scale = new THREE.Vector3(1, 1, 1);
  const _mat = new THREE.Matrix4();

  const applyPose = (e: Enemy, dt: number, time: number): void => {
    if (e.state === 'dead') return;
    if (e.kind === 'rockling') poseRockling(e, dt);
    else poseSentinel(e, dt, time);

    // 闪白
    const wantFlash = e.flashT > 0;
    if (wantFlash !== e.flashed) {
      e.flashed = wantFlash;
      for (const m of e.flashMeshes) m.material = wantFlash ? flashMaterial : e.stoneMaterial;
    }
  };

  const poseRockling = (e: Enemy, dt: number): void => {
    const hopping = e.state === 'patrol' || e.state === 'chase';
    let bob = 0;
    let crouch = 0;
    let lean = 0;
    let scaleY = 1;
    let scaleXZ = 1;
    let legSwing = 0;
    let armSwing = 0;

    if (hopping) {
      const rate = e.state === 'chase' ? 9.2 : 5.4;
      e.hopPhase += dt * rate;
      const ph = (e.hopPhase % TAU) / TAU;
      const hop = Math.sin(ph * Math.PI);
      bob = hop * (e.state === 'chase' ? 0.2 : 0.11);
      crouch = (1 - hop) * 0.05;
      legSwing = Math.sin(ph * TAU);
      armSwing = -Math.sin(ph * TAU) * 0.8;
    } else {
      e.hopPhase += dt * 1.1;
      const breathe = Math.sin(e.hopPhase * 1.7);
      bob = breathe * 0.012;
      scaleY = 1 + breathe * 0.035;
      armSwing = breathe * 0.12;
    }

    if (e.state === 'alert') {
      crouch += 0.05;
      armSwing = -1.1;
    } else if (e.state === 'attack') {
      const prog = e.attackPhase === ATK_WINDUP ? 1 - clamp(e.attackT / e.spec.windup, 0, 1) : 0;
      if (e.attackPhase === ATK_WINDUP) {
        crouch += 0.17 * (0.4 + prog * 0.6);
        scaleY = 1 - 0.16 * (0.4 + prog * 0.6);
        scaleXZ = 1 + 0.1 * (0.4 + prog * 0.6);
        armSwing = -0.6 - prog * 0.7;
      } else if (e.attackPhase === ATK_ACTIVE) {
        lean = 0.38;
        scaleY = 0.9;
        scaleXZ = 1.22;
        armSwing = 0.9;
      } else {
        crouch += 0.06;
        armSwing = -0.4;
      }
    } else if (e.state === 'hurt') {
      lean = -0.5;
      scaleY = 0.88;
      scaleXZ = 1.08;
    }

    const body = e.bodyPivot;
    body.position.y = 0.5 - crouch + bob;
    body.rotation.x = lean;
    body.scale.set(scaleXZ, scaleY, scaleXZ);

    const legY = e.legBaseY - crouch * 0.45;
    if (e.legL) {
      e.legL.rotation.x = legSwing * 0.62;
      e.legL.position.y = legY;
    }
    if (e.legR) {
      e.legR.rotation.x = -legSwing * 0.62;
      e.legR.position.y = legY;
    }
    if (e.armL) {
      e.armL.rotation.x = armSwing * 0.7;
      e.armL.position.y = e.armBaseY - crouch * 0.5;
    }
    if (e.armR) {
      e.armR.rotation.x = armSwing * 0.7;
      e.armR.position.y = e.armBaseY - crouch * 0.5;
    }

    // 眼睛：警戒时变红
    const alert = e.state === 'alert' || e.state === 'chase' || e.state === 'attack';
    const wantMat = alert ? rocklingEyeAlert : rocklingEyeIdle;
    if (e.glowMeshes[0].material !== wantMat) e.glowMeshes[0].material = wantMat;

    e.group.position.set(e.x, e.y, e.z);
    e.group.rotation.set(0, e.yaw, 0);
    e.group.scale.set(1, 1, 1);
  };

  const poseSentinel = (e: Enemy, dt: number, time: number): void => {
    const spec = e.spec;
    e.hoverPhase += dt;
    const hover = Math.sin(e.hoverPhase * 1.5) * 0.09;
    let tilt = 0;
    let bodyY = 0.4 + hover;

    if (e.state === 'alert') {
      bodyY += 0.12;
      tilt = -0.06;
    } else if (e.state === 'chase') {
      tilt = 0.1;
      bodyY += 0.04;
    } else if (e.state === 'attack') {
      if (e.attackPhase === ATK_WINDUP) {
        const prog = 1 - clamp(e.attackT / spec.windup, 0, 1);
        bodyY += 0.1 + prog * 0.35;
        tilt = -0.12 * prog;
      } else if (e.attackPhase === ATK_ACTIVE) {
        bodyY -= 0.34;
        tilt = 0.22;
      } else {
        bodyY -= 0.08;
        tilt = 0.08;
      }
    } else if (e.state === 'hurt') {
      tilt = -0.16;
    }

    e.group.position.set(e.x, e.y + bodyY, e.z);
    e.group.rotation.set(0, e.yaw, 0);
    e.group.scale.set(1, 1, 1);
    e.bodyPivot.rotation.x = tilt;

    // 头部
    if (e.headPivot) {
      const nod = e.state === 'chase' ? 0.08 : e.state === 'alert' ? -0.14 : 0;
      e.headPivot.rotation.x = damp(e.headPivot.rotation.x, nod, 8, dt);
      e.headPivot.rotation.z = Math.sin(e.hoverPhase * 0.7) * 0.02;
    }

    // 碎片环绕
    if (e.shards) {
      const count = e.shards.count;
      let orbitSpeed = 0.55;
      let radius = 1.32;
      let shardY = 1.25;
      let spin = 1;
      if (e.state === 'chase') {
        orbitSpeed = 1.1;
        radius = 1.18;
        shardY = 1.2;
      } else if (e.state === 'alert') {
        orbitSpeed = 1.6;
        radius = 1.6;
        shardY = 1.5;
      } else if (e.state === 'attack') {
        if (e.attackPhase === ATK_WINDUP) {
          const prog = 1 - clamp(e.attackT / spec.windup, 0, 1);
          orbitSpeed = 2.6;
          radius = 1.32 - prog * 0.6;
          shardY = 1.25 + prog * 0.75;
          spin = 2.4;
        } else if (e.attackPhase === ATK_ACTIVE) {
          orbitSpeed = 0.4;
          radius = 1.95;
          shardY = 0.35;
          spin = 0.6;
        } else {
          orbitSpeed = 0.9;
          radius = 1.45;
          shardY = 1.0;
        }
      }
      for (let i = 0; i < count; i++) {
        const a = time * orbitSpeed * spin + (i / count) * TAU;
        const wob = Math.sin(time * 1.3 + i * 1.9) * 0.12;
        const r = radius + wob;
        _pos.set(Math.sin(a) * r, shardY + Math.sin(time * 1.1 + i * 1.7) * 0.28, Math.cos(a) * r);
        _euler.set(-0.28 + Math.sin(time * 0.9 + i) * 0.2, a, 0, 'YXZ');
        _quat.setFromEuler(_euler);
        _scale.set(1, 1, 1);
        _mat.compose(_pos, _quat, _scale);
        e.shards.setMatrixAt(i, _mat);
      }
      e.shards.instanceMatrix.needsUpdate = true;
    }

    // 冲击波
    if (e.wave) {
      if (e.wave.visible) {
        e.waveT += dt;
        const t = clamp(e.waveT / 0.45, 0, 1);
        const r = 0.4 + (3.4 - 0.4) * (1 - (1 - t) * (1 - t));
        const h = 0.75 * Math.sin(t * Math.PI);
        e.wave.scale.set(r, Math.max(0.001, h), r);
        e.wave.position.set(0, -bodyY + h * 0.5, 0);
        if (t >= 1) e.wave.visible = false;
      } else {
        e.wave.scale.set(0.001, 0.001, 0.001);
      }
    }

    // 核心 / 眼缝材质
    const alert = e.state === 'alert' || e.state === 'chase' || e.state === 'attack';
    let coreMat = coreIdle;
    if (e.state === 'attack' && e.attackPhase === ATK_WINDUP) coreMat = coreCharged;
    else if (alert) coreMat = coreAlert;
    if (e.glowMeshes[0].material !== coreMat) e.glowMeshes[0].material = coreMat;
    const slitMat = alert ? slitAlert : slitIdle;
    if (e.glowMeshes[1].material !== slitMat) e.glowMeshes[1].material = slitMat;
  };

  /* ---------------- 每帧更新 ---------------- */

  const update = (
    dtRaw: number,
    time: number,
    player: EnemyPlayerView,
    events: EnemyEvents,
  ): void => {
    if (disposed) return;
    const baseDt = Math.min(Math.max(dtRaw, 0), 0.1);
    if (baseDt <= 0) return;

    if (engageTimer > 0) {
      engageTimer -= baseDt;
      if (engageTimer <= 0) {
        engageTimer = 0;
        engaged = null;
      }
    }

    const night = world.isNight();

    // 分离力
    for (let i = 0; i < enemies.length; i++) {
      const a = enemies[i];
      a.pushX = 0;
      a.pushZ = 0;
    }
    for (let i = 0; i < enemies.length; i++) {
      const a = enemies[i];
      if (a.removed) continue;
      for (let j = i + 1; j < enemies.length; j++) {
        const b = enemies[j];
        if (b.removed) continue;
        const dx = b.x - a.x;
        const dz = b.z - a.z;
        const d = Math.hypot(dx, dz);
        const min = a.spec.radius + b.spec.radius;
        if (d >= min || d < 1e-4) continue;
        const push = (min - d) * 0.5;
        const nx = dx / d;
        const nz = dz / d;
        a.pushX -= nx * push;
        a.pushZ -= nz * push;
        b.pushX += nx * push;
        b.pushZ += nz * push;
      }
    }

    for (let i = 0; i < enemies.length; i++) {
      const e = enemies[i];
      if (e.removed) continue;

      // 远距离：隐藏 + 降频模拟
      const distP = Math.hypot(player.x - e.x, player.z - e.z);
      if (distP > VISIBLE_DIST) {
        e.group.visible = false;
        e.farAccum += baseDt;
        if (e.farAccum < FAR_UPDATE_INTERVAL) continue;
        const step = Math.min(e.farAccum, 0.5);
        e.farAccum = 0;
        updateEnemy(e, step, time, player, events, night);
        continue;
      }
      e.group.visible = true;
      updateEnemy(e, baseDt, time, player, events, night);
    }
  };

  /* ---------------- 近战判定 ---------------- */

  const strike = (
    swingId: number,
    px: number,
    py: number,
    pz: number,
    dirX: number,
    dirZ: number,
    reach: number,
    arcCos: number,
    damage: number,
    events: EnemyEvents,
  ): EnemyStrike[] => {
    const result: EnemyStrike[] = [];
    if (disposed) return result;

    let dx = dirX;
    let dz = dirZ;
    const len = Math.hypot(dx, dz);
    if (len > 1e-5) {
      dx /= len;
      dz /= len;
    } else {
      dx = 0;
      dz = 1;
    }

    for (let i = 0; i < enemies.length; i++) {
      const e = enemies[i];
      if (e.removed || e.state === 'dead') continue;
      if (e.lastSwingId === swingId) continue;

      const ex = e.x - px;
      const ez = e.z - pz;
      const dist = Math.hypot(ex, ez);
      if (dist > reach + e.spec.radius) continue;

      const cy = e.y + e.spec.centerY;
      if (Math.abs(cy - py) > STRIKE_HEIGHT_TOLERANCE) continue;

      if (dist >= 0.8) {
        const dot = (ex / dist) * dx + (ez / dist) * dz;
        if (dot < arcCos) continue;
      }

      e.lastSwingId = swingId;

      const killed = damageEnemy(e, damage, ex, ez, dist, events);
      result.push({ hit: true, killed, x: e.x, y: cy, z: e.z });
    }
    return result;
  };

  /** 扣血 + 击退 + 硬直 + 反馈；返回是否致死。 */
  const damageEnemy = (
    e: Enemy,
    damage: number,
    dirX: number,
    dirZ: number,
    dist: number,
    events: EnemyEvents,
  ): boolean => {
    e.hp -= damage;
    const cy = e.y + e.spec.centerY;

    // 击退
    const d = dist > 1e-4 ? dist : 1;
    e.vx = (-dirX / d) * e.spec.hitKnockback;
    e.vz = (-dirZ / d) * e.spec.hitKnockback;

    // 硬直
    e.state = 'hurt';
    e.stateT = e.spec.stagger;
    e.flashT = 0.14;

    events.onHit(e.x, cy, e.z, e.hp <= 0);
    events.onSound('enemy-hit', e.x, cy, e.z);

    engaged = e;
    engageTimer = ENGAGE_DURATION;

    if (e.hp <= 0) {
      killEnemy(e, events);
      return true;
    }
    return false;
  };

  /* ---------------- 环境伤害 ---------------- */

  const damageAt = (
    x: number,
    y: number,
    z: number,
    radius: number,
    amount: number,
    cause: string,
    events: EnemyEvents,
  ): number => {
    if (disposed) return 0;
    let count = 0;
    const r2 = radius * radius;
    for (let i = 0; i < enemies.length; i++) {
      const e = enemies[i];
      if (e.removed || e.state === 'dead') continue;
      const cy = e.y + e.spec.centerY;
      const dx = e.x - x;
      const dy = cy - y;
      const dz = e.z - z;
      if (dx * dx + dy * dy + dz * dz > r2) continue;
      count++;
      e.hp -= amount;
      e.lastCause = cause;
      if (amount >= 8) {
        // 重击：完整受击反馈
        e.state = 'hurt';
        e.stateT = e.spec.stagger;
        e.flashT = 0.14;
        events.onHit(e.x, cy, e.z, e.hp <= 0);
        events.onSound('enemy-hit', e.x, cy, e.z);
      } else {
        // 小伤害（火焰灼烧）：只掉血 + 闪一下
        e.flashT = 0.07;
      }
      if (e.hp <= 0) killEnemy(e, events);
    }
    return count;
  };

  /* ---------------- 目标 / 重置 / 释放 ---------------- */

  const target = (): { name: string; hp: number; hpMax: number } | null => {
    if (disposed) return null;
    if (!engaged || engageTimer <= 0) return null;
    if (engaged.removed || engaged.state === 'dead') return null;
    return { name: engaged.spec.name, hp: Math.max(0, engaged.hp), hpMax: engaged.spec.hpMax };
  };

  const reset = (): void => {
    if (disposed) return;
    for (let i = 0; i < enemies.length; i++) {
      const e = enemies[i];
      e.hp = e.spec.hpMax;
      e.x = e.spawnX;
      e.z = e.spawnZ;
      e.y = world.heightAt(e.spawnX, e.spawnZ);
      e.yaw = e.spawnYaw;
      e.vx = 0;
      e.vz = 0;
      e.pushX = 0;
      e.pushZ = 0;
      e.state = 'idle';
      e.stateT = 0;
      e.attackCd = 0;
      e.lostTimer = 0;
      e.farAccum = 0;
      e.hasWaypoint = false;
      e.patrolWait = 0;
      e.attackPhase = ATK_WINDUP;
      e.attackT = 0;
      e.lungeHit = false;
      e.slamDone = false;
      e.waveT = 0;
      e.flashT = 0;
      e.deadT = 0;
      e.removed = false;
      e.flashed = false;
      e.lastSwingId = Number.NaN;
      e.group.visible = true;
      e.group.scale.set(1, 1, 1);
      e.group.rotation.set(0, e.yaw, 0);
      e.group.position.set(e.x, e.y, e.z);
      if (e.group.parent !== scene) scene.add(e.group);
      e.bodyPivot.scale.set(1, 1, 1);
      e.bodyPivot.rotation.set(0, 0, 0);
      if (e.legL) e.legL.scale.set(1, 1, 1);
      if (e.legR) e.legR.scale.set(1, 1, 1);
      if (e.armL) e.armL.scale.set(1, 1, 1);
      if (e.armR) e.armR.scale.set(1, 1, 1);
      for (const m of e.glowMeshes) m.scale.set(1, 1, 1);
      if (e.rubble) {
        e.rubble.visible = false;
        e.rubble.position.set(e.x, e.y, e.z);
      }
      if (e.wave) e.wave.visible = false;
      for (const m of e.flashMeshes) m.material = e.stoneMaterial;
      if (e.kind === 'rockling' && e.glowMeshes[0]) e.glowMeshes[0].material = rocklingEyeIdle;
      if (e.kind === 'sentinel') {
        if (e.glowMeshes[0]) e.glowMeshes[0].material = coreIdle;
        if (e.glowMeshes[1]) e.glowMeshes[1].material = slitIdle;
      }
    }
    aliveCount = enemies.length;
    engaged = null;
    engageTimer = 0;
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    for (let i = 0; i < enemies.length; i++) {
      const e = enemies[i];
      if (e.group.parent) e.group.parent.remove(e.group);
      if (e.rubble && e.rubble.parent) e.rubble.parent.remove(e.rubble);
    }
    enemies.length = 0;
    aliveCount = 0;
    engaged = null;
    engageTimer = 0;
    for (const g of allGeometries) g.dispose();
    for (const m of allMaterials) m.dispose();
  };

  return {
    update,
    strike,
    damageAt,
    target,
    snapshot() {
      return enemies.map((e) => ({ id: e.id, kind: e.kind, x: e.x, y: e.y, z: e.z, hp: e.hp, alive: e.state !== 'dead', state: e.state }));
    },
    reset,
    get aliveCount() {
      return aliveCount;
    },
    dispose,
  };
}
