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
    color: HAIR_ROOT,
    bone: 'head',
    shading: HAIR_SHADING,
    // 沟槽谷底压暗：toon 的边缘光只会加在受光的凸起上，谷底压暗后明暗才切得开
    ao: (q) => {
      const sk = skullAt(q.y);
      const a = Math.atan2(q.z - sk.zc, q.x);
      return 0.5 + 0.5 * (0.5 + 0.5 * hairGroove(a));
    },
  });
}

/** 发束的宽度曲线：前段保持宽度，后段收成尖角。p 越大收得越晚。 */
function taper(t: number, p: number): number {
  return Math.max(0.035, 1 - Math.pow(t, p));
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
    8,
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
  const count = 13;
  for (let i = 0; i < count; i++) {
    const az = (i / count) * 360 + 22;
    const sweep = (i % 2 === 0 ? 1 : -1) * (16 + 6 * Math.sin(i * 1.9));
    // 正前方那几束少翘一点，免得在额头上方支出一片檐子
    const facing = Math.max(0, Math.cos(((az - 90) * Math.PI) / 180));
    const reach = (0.036 + 0.008 * Math.sin(i * 2.3 + 0.7)) * (1 - 0.35 * facing);
    const rise = 0.004 + 0.006 * Math.abs(Math.sin(i * 1.3));
    lock(
      b,
      [hp(1.768, az, 0.0145), hp(1.7585, az + sweep * 0.4, 0.0215), hp(1.7445, az + sweep * 0.78, 0.0295), hp(1.7395 + rise, az + sweep, reach)],
      { hw: 0.0165, ht: 0.0068, tip: i % 2 === 0 ? HAIR_TIP : HAIR_BASE, twist: 0.22 * (i % 2 === 0 ? 1 : -1), taper: 1.55, rings: 8 },
    );
  }
}

/** 头顶的几根翘发：往上、往外翘，把头顶的轮廓撑出碎尖。 */
function buildCrownSpikes(b: MeshBuilder): void {
  const defs: Array<[number, number, number]> = [
    [55, 1.795, 0.03],
    [128, 1.789, 0.034],
    [205, 1.797, 0.03],
    [268, 1.791, 0.036],
    [335, 1.794, 0.032],
  ];
  defs.forEach(([az, yTip, off], i) => {
    lock(b, [hp(1.757, az, 0.015), hp(1.772, az + 8, 0.02), hp(yTip - 0.008, az + 18, off - 0.006), hp(yTip, az + 26, off)], {
      hw: 0.0125,
      ht: 0.006,
      tip: HAIR_TIP,
      twist: 0.3 * (i % 2 === 0 ? 1 : -1),
      taper: 1.45,
    });
  });
}

/**
 * 中层：两侧与后脑浮在底层之上的一层尖发束，把发量撑起来；
 * 发梢向外翘，侧面和背面看轮廓是一圈碎尖。
 */
function buildMidLocks(b: MeshBuilder): void {
  const count = 10;
  for (let i = 0; i < count; i++) {
    const a0 = 148 + i * (244 / (count - 1));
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
  lock(b, ctrl, { hw, ht, tip, twist: 0.4 * (x0 > 0 ? 1 : -1), taper: 1.75, weights });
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
  const p0 = new THREE.Vector3(0, 1.6605, -0.1085);
  const p1 = new THREE.Vector3(0, 1.6415, -0.1285);
  const p2 = new THREE.Vector3(0, 1.6125, -0.1395);
  const p3 = new THREE.Vector3(0, 1.5805, -0.1465);
  const p4 = new THREE.Vector3(0, 1.5475, -0.1515);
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
  tie.translate(0, 1.6565, -0.1125);
  b.add(tie, { color: PAL.leatherDark, bone: 'pony1', shading: SHADE.leather });
}

