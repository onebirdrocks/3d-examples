// 临时工具：角色查看页（开发用，不进构建）。交付前随 .tmp-wildlands 删除。
// 用法：
//   http://localhost:5173/.tmp-wildlands/viewer.html?subject=character            游戏里的完整角色
//   http://localhost:5173/.tmp-wildlands/viewer.html?subject=parts&only=head,body  人台 + 指定模块（可单独看）
//   http://localhost:5173/.tmp-wildlands/viewer.html?subject=kernel               几何内核 / 布料 / 弹簧链的冒烟测试
// 截图：node .tmp-wildlands/vshot.mjs <subject> <prefix> <view,view,...> [setJson] [advanceSeconds] [extraQuery]
import * as THREE from 'three';
import { installAtmosphere } from '/src/wildlands/world/atmosphere';
import { U } from '/src/wildlands/world/shared';
import { createRig, type Rig } from '/src/wildlands/player/rig';
import { Animator } from '/src/wildlands/player/anim';
import { MeshBuilder, chainWeights, loft, ellipsoid, place } from '/src/wildlands/player/geom';
import { torsoBand, armBand, legBand } from '/src/wildlands/player/shape';
import { createToonMaterials, type ToonMaterials } from '/src/wildlands/player/toon';
import { BoneChain, Cloth, bodyCapsules, type Capsule } from '/src/wildlands/player/cloth';
import { PAL, SHADE } from '/src/wildlands/player/palette';

installAtmosphere(true);

const params = new URLSearchParams(location.search);
const subjectName = params.get('subject') ?? 'character';
const only = new Set((params.get('only') ?? '').split(',').filter(Boolean));

const canvas = document.querySelector<HTMLCanvasElement>('#c')!;
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
renderer.setSize(window.innerWidth, window.innerHeight, false);
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.0;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFShadowMap;

const scene = new THREE.Scene();
scene.background = new THREE.Color(params.get('bg') ?? '#b9c7d6');
// 与游戏白天同一套光：主光 + 半球环境光
const sun = new THREE.DirectionalLight('#fff0d2', 3.4);
sun.castShadow = true;
sun.shadow.mapSize.set(2048, 2048);
sun.shadow.camera.left = -5;
sun.shadow.camera.right = 5;
sun.shadow.camera.top = 5;
sun.shadow.camera.bottom = -5;
sun.shadow.camera.near = 0.5;
sun.shadow.camera.far = 24;
sun.shadow.bias = -0.0005;
scene.add(sun, sun.target);
scene.add(new THREE.HemisphereLight('#c3dcff', '#7c8a58', 2.5));
const ground = new THREE.Mesh(new THREE.CircleGeometry(60, 48).rotateX(-Math.PI / 2), new THREE.MeshStandardMaterial({ color: '#8f9c84', roughness: 1 }));
ground.receiveShadow = true;
scene.add(ground);

const camera = new THREE.PerspectiveCamera(28, window.innerWidth / window.innerHeight, 0.05, 200);

/* ---------------- 被查看的对象 ---------------- */

interface Subject {
  root: THREE.Object3D;
  update(dt: number, pose: Record<string, unknown>): void;
  setGlider?(v: number): void;
  setEquipment?(k: string): void;
  setTorchLit?(v: boolean): void;
}

/** 中性灰色的人台：给单独查看的模块提供身体上下文。 */
function buildMannequin(b: MeshBuilder, o: { head: boolean; limbs: boolean }): void {
  const torsoW = (p: THREE.Vector3): Array<[string, number]> => {
    const t1 = THREE.MathUtils.smoothstep(p.y, 1.0, 1.12);
    const t2 = THREE.MathUtils.smoothstep(p.y, 1.17, 1.3);
    const t3 = THREE.MathUtils.smoothstep(p.y, 1.44, 1.5);
    const out: Array<[string, number]> = [];
    if (1 - t1 > 0.002) out.push(['hips', 1 - t1]);
    if (t1 * (1 - t2) > 0.002) out.push(['spine', t1 * (1 - t2)]);
    if (t2 * (1 - t3) > 0.002) out.push(['chest', t2 * (1 - t3)]);
    if (t3 > 0.002) out.push(['neck', t3]);
    return out;
  };
  const ring = (y: number, rx: number, rz: number) => ({ p: new THREE.Vector3(0, y, 0), rx, rz });
  void ring;
  // 人台的外形与真实身体用同一张剖面表（shape.ts），所以单独查看的零件贴着的就是真实的身体表面
  b.add(torsoBand(0.86, 1.57, { sides: 22, capLow: true, capHigh: true }), { color: '#9aa0a6', weights: torsoW });
  if (o.head) b.add(ellipsoid(0.085, 0.12, 0.095, 20), { color: '#9aa0a6', bone: 'head', matrix: place(0, 1.64, 0.005) });
  if (!o.limbs) return;
  b.addSym(armBand(0.885, 1.462, { sides: 14, capLow: true, capHigh: true }), { color: '#9aa0a6', weights: chainWeights(['upperArmL', 'foreArmL', 'handL'], [1.145, 0.885], 1, 0.05) });
  b.addSym(ellipsoid(0.028, 0.085, 0.02, 10), { color: '#9aa0a6', bone: 'handL', matrix: place(0.185, 0.8, 0.005) });
  b.addSym(legBand(0.085, 0.96, { sides: 14, capLow: true, capHigh: true }), { color: '#9aa0a6', weights: chainWeights(['thighL', 'shinL', 'footL'], [0.5, 0.085], 1, 0.05) });
  b.addSym(ellipsoid(0.045, 0.04, 0.12, 10), { color: '#9aa0a6', bone: 'footL', matrix: place(0.092, 0.04, 0.05) });
}

function skinnedPair(rig: Rig, mats: ToonMaterials, geo: THREE.BufferGeometry): THREE.Group {
  const mesh = new THREE.SkinnedMesh(geo, mats.body);
  mesh.add(rig.root);
  mesh.bind(rig.skeleton);
  mesh.frustumCulled = false;
  mesh.castShadow = true;
  const outline = new THREE.SkinnedMesh(geo, mats.outline);
  outline.bind(rig.skeleton, mesh.bindMatrix);
  outline.frustumCulled = false;
  const g = new THREE.Group();
  g.add(mesh, outline);
  return g;
}

function kernelSubject(): Subject {
  // 冒烟测试：人台弯起关节（蒙皮）+ 一片布（Cloth）+ 一条弹簧链（BoneChain）+ 各种着色参数
  const rig = createRig();
  const mats = createToonMaterials();
  const b = new MeshBuilder(rig.indexOf);
  buildMannequin(b, { head: false, limbs: true });
  b.add(ellipsoid(0.085, 0.12, 0.095, 24), { color: PAL.skin, bone: 'head', matrix: place(0, 1.64, 0.005), shading: SHADE.skin });
  b.add(ellipsoid(0.006, 0.006, 0.004, 8), { color: '#ffffff', bone: 'head', matrix: place(0.03, 1.65, 0.09), shading: SHADE.glint });
  b.add(ellipsoid(0.012, 0.012, 0.006, 8), { color: PAL.energy, bone: 'chest', matrix: place(0, 1.32, 0.108), shading: SHADE.energy });
  b.add(ellipsoid(0.03, 0.03, 0.03, 10), { color: PAL.brass, bone: 'chest', matrix: place(0.1, 1.38, 0.06), shading: SHADE.brass });
  b.add(ellipsoid(0.03, 0.04, 0.03, 10), { color: PAL.lantern, bone: 'hips', matrix: place(0.15, 0.86, 0.06), shading: SHADE.lamp });
  b.add(new THREE.TorusGeometry(0.075, 0.03, 8, 18).rotateX(Math.PI / 2), { color: PAL.scarf, bone: 'neck', matrix: place(0, 1.49, 0), shading: SHADE.cloth });
  b.add(
    loft(
      [
        { p: new THREE.Vector3(0, 1.47, -0.09), rx: 0.045, rz: 0.008 },
        { p: new THREE.Vector3(0, 1.38, -0.13), rx: 0.05, rz: 0.008 },
        { p: new THREE.Vector3(0, 1.27, -0.15), rx: 0.052, rz: 0.008 },
        { p: new THREE.Vector3(0, 1.16, -0.16), rx: 0.045, rz: 0.008 },
        { p: new THREE.Vector3(0, 1.07, -0.17), rx: 0.02, rz: 0.006 },
      ],
      { sides: 8, capEnd: true },
    ),
    {
      color: PAL.scarf,
      shading: SHADE.cloth,
      weights: () => [['chest', 1]],
    },
  );
  const root = skinnedPair(rig, mats, b.build());
  const bone = (n: string): THREE.Bone => rig.bone(n);

  const ROWS = 10;
  const COLS = 8;
  const rest = new Float32Array(ROWS * COLS * 3);
  for (let r = 0; r < ROWS; r++) {
    for (let c = 0; c < COLS; c++) {
      const k = (r * COLS + c) * 3;
      rest[k] = -0.22 + (0.44 * c) / (COLS - 1);
      rest[k + 1] = 1.38 - (0.7 * r) / (ROWS - 1);
      rest[k + 2] = -0.2;
    }
  }
  const cloth = new Cloth({ rows: ROWS, cols: COLS, rest, damping: 0.97, gravity: 1, drag: 1.2, bend: 0.2 });
  for (let c = 0; c < COLS; c++) cloth.setPin(c, 1);
  const clothGeo = new THREE.BufferGeometry();
  const clothPos = new THREE.BufferAttribute(new Float32Array(ROWS * COLS * 3), 3);
  clothGeo.setAttribute('position', clothPos);
  const cc = new THREE.Color(PAL.cloak);
  const clothCol = new Float32Array(ROWS * COLS * 3);
  for (let i = 0; i < ROWS * COLS; i++) clothCol.set([cc.r, cc.g, cc.b], i * 3);
  clothGeo.setAttribute('color', new THREE.BufferAttribute(clothCol, 3));
  clothGeo.setAttribute('aMat', new THREE.BufferAttribute(new Float32Array(ROWS * COLS * 4), 4));
  const cidx: number[] = [];
  for (let r = 0; r < ROWS - 1; r++) for (let c = 0; c < COLS - 1; c++) cidx.push(r * COLS + c, (r + 1) * COLS + c, r * COLS + c + 1, r * COLS + c + 1, (r + 1) * COLS + c, (r + 1) * COLS + c + 1);
  clothGeo.setIndex(cidx);
  const clothMesh = new THREE.Mesh(clothGeo, mats.cloth);
  clothMesh.frustumCulled = false;
  clothMesh.castShadow = true;
  root.add(clothMesh);

  const chain = new BoneChain(rig, { bones: ['scarf1', 'scarf2'], tip: new THREE.Vector3(0, 1.428, -0.108), stiffness: 0.1, gravity: 1, drag: 1.2, damping: 0.9, radius: 0.006 });
  const capsules: Capsule[] = [];
  const windV = new THREE.Vector3();
  const tmp = new THREE.Vector3();
  return {
    root,
    update(dt: number) {
      const k = Number(params.get('bend') ?? 1);
      bone('upperArmL').rotation.set(-0.9 * k, 0, 0.5 * k);
      bone('foreArmL').rotation.x = -1.3 * k;
      bone('upperArmR').rotation.set(0.4 * k, 0, -1.2 * k);
      bone('foreArmR').rotation.x = -0.6 * k;
      bone('thighL').rotation.x = -1.1 * k;
      bone('shinL').rotation.x = 1.5 * k;
      bone('thighR').rotation.x = 0.3 * k;
      bone('shinR').rotation.x = 0.5 * k;
      bone('spine').rotation.set(0.15 * k, 0.3 * k, 0);
      bone('head').rotation.y = 0.5 * k;
      root.updateMatrixWorld(true);
      windV.set(windDir.x, 0, windDir.z).multiplyScalar(windSpeed);
      bodyCapsules(rig, capsules);
      chain.update(dt, windV, capsules);
      const chest = bone('chest');
      for (let c = 0; c < COLS; c++) {
        // rest 是模型空间；换到胸口骨骼的局部空间（静止旋转为单位四元数，所以只减静止位置）
        tmp.set(rest[c * 3], rest[c * 3 + 1] - 1.25, rest[c * 3 + 2]).applyMatrix4(chest.matrixWorld);
        cloth.setTarget(c, tmp.x, tmp.y, tmp.z);
      }
      cloth.step(dt, windV, capsules);
      clothPos.array.set(cloth.pos);
      clothPos.needsUpdate = true;
      clothGeo.computeVertexNormals();
    },
  };
}

/** 动态加载人物模块：路径写成变量并加 @vite-ignore，这样某个模块还没写出来时查看页本身仍然能加载。 */
async function loadModule(name: string): Promise<any> {
  try {
    return await import(/* @vite-ignore */ `/src/wildlands/player/${name}.ts`);
  } catch (e) {
    throw new Error(`模块 ${name}.ts 加载失败：${String(e)}`);
  }
}

/** 人台 + 指定模块。only 里没列出的模块不会加载。 */
async function partsSubject(): Promise<Subject> {
  const rig = createRig();
  const mats = createToonMaterials();
  const b = new MeshBuilder(rig.indexOf);
  const hasBody = only.has('body');
  buildMannequin(b, { head: !only.has('head'), limbs: !hasBody });
  if (only.has('head')) (await loadModule('head')).buildHead(b);
  if (hasBody) (await loadModule('body')).buildBody(b);
  if (only.has('cloak')) (await loadModule('cloak')).buildCloakMount(b);
  const root = skinnedPair(rig, mats, b.build());
  const bone = (n: string): THREE.Bone => rig.bone(n);

  let hem: { object: THREE.Object3D; update(dt: number, air: THREE.Vector3, capsules: readonly Capsule[]): void } | null = null;
  if (hasBody) {
    hem = (await loadModule('body')).createHem(rig, mats);
    root.add(hem.object);
  }
  let cloak: { group: THREE.Object3D; update(dt: number, s: Record<string, unknown>): void } | null = null;
  if (only.has('cloak')) {
    const mod = await loadModule('cloak');
    cloak = mod.createCloak(rig, mats);
    root.add(cloak.group);
    // 调试：扇面束的碰撞胶囊
    (window as unknown as { __cloakCaps?: unknown }).__cloakCaps = (cloak as unknown as { capsules: unknown }).capsules;
  }
  let staff: { object: THREE.Object3D; setFold(v: number): void; setBlade(v: number): void } | null = null;
  if (only.has('staff')) {
    const mod = await loadModule('staff');
    staff = mod.createStaff(mats);
    // 握在右手：长杖沿手的局部 +z 伸出
    const holder = new THREE.Group();
    holder.position.set(0, -0.06, 0.02);
    holder.add(staff.object);
    bone('handR').add(holder);
  }

  // 头发、围巾飘带、悬挂物：由弹簧链驱动（完整角色里也是这样驱动的）
  const chains = [
    new BoneChain(rig, { bones: ['pony1', 'pony2', 'pony3'], tip: new THREE.Vector3(0, 1.5, -0.27), stiffness: 0.1, gravity: 1, drag: 1.2, damping: 0.9 }),
    new BoneChain(rig, { bones: ['lockL1', 'lockL2'], tip: new THREE.Vector3(0.08, 1.49, 0.045), stiffness: 0.14, gravity: 1, drag: 1.2, damping: 0.9 }),
    new BoneChain(rig, { bones: ['lockR1', 'lockR2'], tip: new THREE.Vector3(-0.08, 1.49, 0.045), stiffness: 0.14, gravity: 1, drag: 1.2, damping: 0.9 }),
    new BoneChain(rig, { bones: ['scarf1', 'scarf2'], tip: new THREE.Vector3(0, 1.428, -0.108), stiffness: 0.1, gravity: 1, drag: 1.2, damping: 0.9, radius: 0.006 }),
    new BoneChain(rig, { bones: ['lantern'], tip: new THREE.Vector3(0.178, 0.8, 0.085), stiffness: 0, gravity: 1.2, drag: 0.4, damping: 0.96 }),
    new BoneChain(rig, { bones: ['pouchL'], tip: new THREE.Vector3(0.165, 0.83, -0.065), stiffness: 0.02, gravity: 1.2, drag: 0.4, damping: 0.94 }),
    new BoneChain(rig, { bones: ['pouchR'], tip: new THREE.Vector3(-0.172, 0.83, -0.03), stiffness: 0.02, gravity: 1.2, drag: 0.4, damping: 0.94 }),
  ];
  const capsules: Capsule[] = [];
  const windV = new THREE.Vector3();
  const air = new THREE.Vector3();
  const rootVel = new THREE.Vector3();

  return {
    root,
    update(dt: number, pose: Record<string, unknown>) {
      // 简单的姿势：A 字站姿，或按 pose.pose 摆几个检查用的姿势
      const poseName = String(pose.pose ?? 'rest');
      const out = Number(pose.armsOut ?? 0.2);
      bone('upperArmL').rotation.set(0, 0, out);
      bone('upperArmR').rotation.set(0, 0, -out);
      bone('foreArmL').rotation.set(0, 0, 0);
      bone('foreArmR').rotation.set(0, 0, 0);
      bone('spine').rotation.set(0, 0, 0);
      bone('chest').rotation.set(0, 0, 0);
      bone('neck').rotation.set(0, 0, 0);
      bone('head').rotation.set(0, 0, 0);
      bone('thighL').rotation.set(0, 0, 0.03);
      bone('thighR').rotation.set(0, 0, -0.03);
      bone('shinL').rotation.set(0, 0, 0);
      bone('shinR').rotation.set(0, 0, 0);
      bone('hips').rotation.set(0, 0, 0);
      if (poseName === 'run') {
        bone('upperArmL').rotation.set(-0.7, 0, 0.15);
        bone('foreArmL').rotation.x = -1.3;
        bone('upperArmR').rotation.set(0.7, 0, -0.15);
        bone('foreArmR').rotation.x = -1.3;
        bone('thighL').rotation.x = -0.9;
        bone('shinL').rotation.x = 1.2;
        bone('thighR').rotation.x = 0.4;
        bone('shinR').rotation.x = 0.5;
        bone('spine').rotation.x = 0.2;
      } else if (poseName === 'glide') {
        bone('spine').rotation.x = 0.55;
        bone('head').rotation.x = -0.4;
        bone('upperArmL').rotation.set(0, 0, 1.35);
        bone('upperArmR').rotation.set(0, 0, -1.35);
        bone('thighL').rotation.x = 0.25;
        bone('thighR').rotation.x = 0.35;
        bone('shinL').rotation.x = 0.3;
        bone('shinR').rotation.x = 0.5;
      } else if (poseName === 'prone') {
        // 滑翔时的俯卧姿势：整个人绕骨盆前倾，腿向后伸，双臂向两侧展开
        bone('hips').rotation.x = 1.15;
        bone('spine').rotation.x = 0.12;
        bone('chest').rotation.x = 0.08;
        bone('neck').rotation.x = -0.45;
        bone('head').rotation.x = -0.45;
        bone('upperArmL').rotation.set(0, 0, 1.3);
        bone('upperArmR').rotation.set(0, 0, -1.3);
        bone('foreArmL').rotation.z = 0.15;
        bone('foreArmR').rotation.z = -0.15;
        bone('thighL').rotation.x = 0.1;
        bone('thighR').rotation.x = 0.2;
        bone('shinL').rotation.x = 0.25;
        bone('shinR').rotation.x = 0.45;
      } else if (poseName === 'reach') {
        bone('upperArmL').rotation.set(0, 0, 1.5);
        bone('upperArmR').rotation.set(0, 0, -1.5);
      }
      // 眨眼与视线（头部模块的眼球 / 眼睑骨骼）
      const blink = Number(pose.blink ?? 0);
      const gaze = Number(pose.gaze ?? 0);
      bone('lidL').rotation.x = blink * 1.1;
      bone('lidR').rotation.x = blink * 1.1;
      bone('eyeL').rotation.set(0, gaze * 0.35, 0);
      bone('eyeR').rotation.set(0, gaze * 0.35, 0);

      // 根节点运动（检查布料惯性用）
      const rv = pose.rootVel as [number, number] | undefined;
      rootVel.set(rv ? rv[0] : 0, 0, rv ? rv[1] : 0);
      root.position.addScaledVector(rootVel, dt);
      sun.target.position.copy(root.position);
      sun.position.set(root.position.x + 2.2, root.position.y + 4.2, root.position.z + 3.0);
      ground.position.set(root.position.x, 0, root.position.z);
      root.updateMatrixWorld(true);

      windV.set(windDir.x, 0, windDir.z).multiplyScalar(windSpeed);
      air.copy(windV).sub(rootVel);
      bodyCapsules(rig, capsules);
      for (const c of chains) c.update(dt, air, capsules);
      hem?.update(dt, air, capsules);
      staff?.setFold(Number(pose.fold ?? 0));
      staff?.setBlade(Number(pose.blade ?? 0));
      cloak?.update(dt, {
        deploy: Number(pose.deploy ?? 0),
        bank: Number(pose.bank ?? 0),
        dive: Number(pose.dive ?? 0),
        spread: Number(pose.spread ?? 0),
        updraft: Number(pose.updraft ?? 0),
        air,
        time: Number(pose.time ?? 0),
      });
    },
  };
}

/**
 * 动画调试：人台头 + 身体 + 斗篷，直接用 Animator 驱动（不需要 head.ts）。
 * 用来在没有头部模块时检查姿势、步态与 IK。
 */
async function animSubject(): Promise<Subject> {
  const rig = createRig();
  const mats = createToonMaterials();
  const b = new MeshBuilder(rig.indexOf);
  buildMannequin(b, { head: true, limbs: false });
  const bodyMod = await loadModule('body');
  bodyMod.buildBody(b);
  const cloakMod = await loadModule('cloak');
  cloakMod.buildCloakMount(b);
  const root = skinnedPair(rig, mats, b.build());
  const hem = bodyMod.createHem(rig, mats);
  root.add(hem.object);
  const cloak = cloakMod.createCloak(rig, mats);
  root.add(cloak.group);
  const animator = new Animator(rig, root);
  const air = new THREE.Vector3();
  const capsules: Capsule[] = [];
  const cloakState = { deploy: 0, bank: 0, dive: 0, spread: 0, updraft: 0, air, time: 0 };
  return {
    root,
    update(dt, pose) {
      const p = pose as Record<string, unknown>;
      animator.update(dt, {
        state: String(p.state ?? 'idle'),
        grounded: p.grounded !== false,
        speed: Number(p.speed ?? 0),
        vy: Number(p.vy ?? 0),
        time: Number(p.time ?? 0),
        attackT: Number(p.attackT ?? 0),
        combo: Number(p.combo ?? 0),
        phase: Number(p.phase ?? 0),
        exhausted: Boolean(p.exhausted),
        mantle: Boolean(p.mantle),
        wallDist: p.wallDist === undefined ? undefined : Number(p.wallDist),
        wallNy: p.wallNy === undefined ? undefined : Number(p.wallNy),
        yaw: Number(p.yawRate ?? 0) * Number(p.time ?? 0),
        origin: root.position,
        equipment: p.equipment === 'torch' ? 'torch' : 'sword',
      });
      const s = animator.signals;
      root.rotation.y = s.yawLag;
      root.updateMatrixWorld(true);
      bodyCapsules(rig, capsules);
      hem.update(dt, air, capsules);
      cloakState.deploy = s.deploy;
      cloakState.bank = s.bank;
      cloakState.dive = s.dive;
      cloakState.spread = s.spread;
      cloakState.updraft = s.updraft;
      cloakState.time = Number(p.time ?? 0);
      cloak.update(dt, cloakState);
    },
  };
}

async function characterSubject(): Promise<Subject> {
  const mod = await loadModule('character');
  const ch = mod.createCharacter();
  return {
    root: ch.root,
    update: (dt, pose) => ch.update(dt, pose as never),
    setGlider: (v) => ch.setGlider(v),
    setEquipment: (k) => ch.setEquipment(k as never),
    setTorchLit: (v) => ch.setTorchLit(v),
  };
}

let subject: Subject;
if (subjectName === 'kernel') subject = kernelSubject();
else if (subjectName === 'parts') subject = await partsSubject();
else if (subjectName === 'anim') subject = await animSubject();
else subject = await characterSubject();
scene.add(subject.root);

/* ---------------- 机位 ---------------- */

const VIEWS: Record<string, { yaw: number; pitch: number; dist: number; ty: number; tz?: number }> = {
  front: { yaw: 0, pitch: 4, dist: 3.9, ty: 0.9 },
  back: { yaw: 180, pitch: 4, dist: 3.9, ty: 0.9 },
  left: { yaw: 90, pitch: 4, dist: 3.9, ty: 0.9 },
  right: { yaw: -90, pitch: 4, dist: 3.9, ty: 0.9 },
  q34f: { yaw: 35, pitch: 6, dist: 3.9, ty: 0.9 },
  q34b: { yaw: 145, pitch: 6, dist: 3.9, ty: 0.9 },
  face: { yaw: 14, pitch: 0, dist: 1.25, ty: 1.63 },
  faceL: { yaw: 55, pitch: 2, dist: 1.25, ty: 1.63 },
  faceR: { yaw: -55, pitch: 2, dist: 1.25, ty: 1.63 },
  profile: { yaw: 90, pitch: 0, dist: 1.3, ty: 1.63 },
  upper: { yaw: 30, pitch: 5, dist: 2.3, ty: 1.36 },
  upperB: { yaw: 150, pitch: 5, dist: 2.3, ty: 1.36 },
  gear: { yaw: 160, pitch: 12, dist: 2.0, ty: 1.05 },
  hip: { yaw: 40, pitch: 8, dist: 1.7, ty: 0.98 },
  feet: { yaw: 35, pitch: 14, dist: 1.6, ty: 0.28 },
  wide: { yaw: 20, pitch: 12, dist: 8.5, ty: 1.1 },
  wideB: { yaw: 160, pitch: 14, dist: 8.5, ty: 1.1 },
  top: { yaw: 20, pitch: 55, dist: 7.5, ty: 1.1 },
};

const target = new THREE.Vector3();
function orbit(yawDeg: number, pitchDeg: number, dist: number, ty: number, tz = 0, tx = 0): void {
  const y = (yawDeg * Math.PI) / 180;
  const p = (pitchDeg * Math.PI) / 180;
  const rx = subject.root.position.x;
  const rz = subject.root.position.z;
  target.set(rx + tx, ty, rz + tz);
  camera.position.set(target.x + Math.sin(y) * Math.cos(p) * dist, target.y + Math.sin(p) * dist, target.z + Math.cos(y) * Math.cos(p) * dist);
  camera.lookAt(target);
}

/* ---------------- 状态与推进 ---------------- */

const state: Record<string, unknown> = {
  state: 'idle',
  speed: 0,
  time: 0,
  attackT: 0,
  combo: 0,
  phase: 0,
  vy: 0,
  exhausted: false,
  mantle: false,
  grounded: true,
  /** 攻击状态时自动推进 attackT（0.44 秒一击，三连击循环）；设为 false 可以定格在某个进度。 */
  autoAttack: true,
};
let simTime = 0;
let windSpeed = 3.2;
const windDir = new THREE.Vector3(0.7, 0, -0.7).normalize();
let lastView: [number, number, number, number, number, number] = [0, 4, 5.2, 0.92, 0, 0];

function step(dt: number): void {
  simTime += dt;
  U.time.value = simTime;
  U.wind.value.set(windDir.x, windDir.z, windSpeed);
  U.windStrength.value = windSpeed;
  state.time = simTime;
  const st = String(state.state);
  if (st === 'walk' || st === 'run') {
    state.phase = simTime * (st === 'run' ? 11.5 : 8.2);
    // 人物朝 +z 走：根节点真的移动，步态与布料才跟得上
    subject.root.position.z += Number(state.speed) * dt;
  }
  if (st === 'climb' || st === 'swim') state.phase = simTime * 7;
  if (st === 'attack' && state.autoAttack !== false) {
    state.attackT = Number(state.attackT) + dt / 0.44;
    if (state.attackT >= 1) {
      state.attackT = 0;
      state.combo = (Number(state.combo) + 1) % 3;
    }
  }
  if (state.groundedAuto !== false) state.grounded = !(st === 'jump' || st === 'fall' || st === 'glide' || st === 'climb' || st === 'swim' || st === 'dead');
  sun.target.position.copy(subject.root.position);
  sun.position.set(subject.root.position.x + 2.2, subject.root.position.y + 4.2, subject.root.position.z + 3.0);
  ground.position.set(subject.root.position.x, 0, subject.root.position.z);
  subject.update(dt, state);
}

function render(): void {
  orbit(...lastView);
  renderer.render(scene, camera);
}

window.addEventListener('resize', () => {
  renderer.setSize(window.innerWidth, window.innerHeight, false);
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  render();
});

orbit(...lastView);
step(1 / 60);
render();

Object.assign(window, {
  /** 调试：给探针脚本用（射线命中分析等）。 */
  __THREE: THREE,
  __viewer: {
    ready: true,
    subject: subjectName,
    only: [...only],
    /** 调试：场景里的角色根节点。 */
    root: subject.root,
    views: Object.keys(VIEWS),
    view(name: string) {
      const v = VIEWS[name];
      if (!v) throw new Error(`没有机位 ${name}`);
      lastView = [v.yaw, v.pitch, v.dist, v.ty, v.tz ?? 0, 0];
      render();
    },
    orbit(yaw: number, pitch: number, dist: number, ty: number, tz = 0, tx = 0) {
      lastView = [yaw, pitch, dist, ty, tz, tx];
      render();
    },
    /** 设置动画状态与参数，例如 set({ state: 'run', speed: 6.6 })；parts 模式下用 pose / deploy / fold / blink 等。 */
    set(patch: Record<string, unknown>) {
      Object.assign(state, patch);
      if ('wind' in patch) windSpeed = Number(patch.wind);
      if ('glider' in patch) subject.setGlider?.(Number(patch.glider));
      if ('equipment' in patch) subject.setEquipment?.(String(patch.equipment));
      if ('torch' in patch) subject.setTorchLit?.(Boolean(patch.torch));
    },
    /** 以固定 1/60 步长推进若干秒后渲染一帧（截图可复现）。 */
    advance(seconds: number) {
      const n = Math.max(1, Math.round(seconds * 60));
      for (let i = 0; i < n; i++) step(1 / 60);
      render();
    },
    render,
    info() {
      return { triangles: renderer.info.render.triangles, calls: renderer.info.render.calls };
    },
    /** 调试：按名字取骨骼的世界坐标与局部欧拉角（度）。 */
    bones(names: string[]) {
      const out: Record<string, { p: number[]; r: number[] }> = {};
      for (const n of names) {
        let found: THREE.Object3D | null = null;
        subject.root.traverse((o) => {
          if (o.name === n) found = o;
        });
        if (!found) continue;
        const o = found as THREE.Object3D;
        const w = new THREE.Vector3();
        o.getWorldPosition(w);
        const wq = new THREE.Quaternion();
        o.getWorldQuaternion(wq);
        const wz = new THREE.Vector3(0, 0, 1).applyQuaternion(wq);
        out[n] = { p: [+w.x.toFixed(3), +w.y.toFixed(3), +w.z.toFixed(3)], r: [o.rotation.x, o.rotation.y, o.rotation.z].map((v) => +((v * 180) / Math.PI).toFixed(1)), z: [+wz.x.toFixed(2), +wz.y.toFixed(2), +wz.z.toFixed(2)] };
      }
      return out;
    },
    /** 调试：按骨骼名统计蒙皮顶点（主权重在该骨骼上）的世界坐标范围，以及三角形朝向相对骨骼枢轴的内外。 */
    skinProbe(boneName: string) {
      const r = (n: number): number => +n.toFixed(4);
      subject.root.updateMatrixWorld(true);
      const out: Array<Record<string, unknown>> = [];
      subject.root.traverse((o) => {
        const sm = o as THREE.SkinnedMesh;
        if (!sm.isSkinnedMesh) return;
        const bi = sm.skeleton.bones.findIndex((b) => b.name === boneName);
        if (bi < 0) return;
        const pos = sm.geometry.getAttribute('position');
        const si = sm.geometry.getAttribute('skinIndex');
        const sw = sm.geometry.getAttribute('skinWeight');
        const inSet = new Uint8Array(pos.count);
        const v = new THREE.Vector3();
        const box = new THREE.Box3();
        const pivot = new THREE.Vector3();
        sm.skeleton.bones[bi].getWorldPosition(pivot);
        let count = 0;
        const wp: THREE.Vector3[] = [];
        for (let i = 0; i < pos.count; i++) {
          let best = -1;
          let bw = 0;
          for (let k = 0; k < 4; k++) {
            const w = sw.getComponent(i, k);
            if (w > bw) {
              bw = w;
              best = si.getComponent(i, k);
            }
          }
          if (best !== bi) continue;
          inSet[i] = 1;
          count++;
          sm.getVertexPosition(i, v);
          v.applyMatrix4(sm.matrixWorld);
          wp[i] = v.clone();
          box.expandByPoint(v);
        }
        // 三角形朝向：法线 · (重心 - 枢轴) > 0 表示朝外
        const index = sm.geometry.getIndex();
        const a = new THREE.Vector3();
        const b2 = new THREE.Vector3();
        const c = new THREE.Vector3();
        let tris = 0;
        let outward = 0;
        let inward = 0;
        const n = index ? index.count / 3 : pos.count / 3;
        for (let t = 0; t < n; t++) {
          const i0 = index ? index.getX(t * 3) : t * 3;
          const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
          const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;
          if (!inSet[i0] || !inSet[i1] || !inSet[i2]) continue;
          a.copy(wp[i0]);
          b2.copy(wp[i1]);
          c.copy(wp[i2]);
          const nrm = b2.clone().sub(a).cross(c.clone().sub(a));
          const cen = a.clone().add(b2).add(c).divideScalar(3);
          tris++;
          if (nrm.dot(cen.sub(pivot)) > 0) outward++;
          else inward++;
        }
        out.push({ mesh: sm.name || sm.type, bone: boneName, count, tris, outward, inward, min: box.min.toArray().map(r), max: box.max.toArray().map(r), pivot: pivot.toArray().map(r) });
        // 原始几何体（未蒙皮）里的范围，以及权重不是 1 的顶点
        const raw = new THREE.Box3();
        let partial = 0;
        for (let i = 0; i < pos.count; i++) {
          if (!inSet[i]) continue;
          raw.expandByPoint(v.fromBufferAttribute(pos, i));
          let wsum = 0;
          for (let k = 0; k < 4; k++) wsum += sw.getComponent(i, k);
          if (Math.abs(wsum - 1) > 1e-3) partial++;
        }
        out.push({ rawMin: raw.min.toArray().map(r), rawMax: raw.max.toArray().map(r), partial, matrixWorld: sm.matrixWorld.elements.map(r), bindMatrix: sm.bindMatrix.elements.map(r) });
      });
      return out;
    },
    /** 调试：当前所有可见网格的世界包围盒（含蒙皮后的顶点），用来实测尺寸。 */
    measure() {
      const r = (n: number): number => +n.toFixed(3);
      const all = new THREE.Box3();
      const per: Array<{ name: string; size: number[]; min: number[]; max: number[] }> = [];
      const v = new THREE.Vector3();
      subject.root.updateMatrixWorld(true);
      subject.root.traverse((o) => {
        const m = o as THREE.Mesh;
        if (!m.isMesh || !m.visible) return;
        const b = new THREE.Box3();
        if ((m as THREE.SkinnedMesh).isSkinnedMesh) {
          const sm = m as THREE.SkinnedMesh;
          const pos = sm.geometry.getAttribute('position');
          for (let i = 0; i < pos.count; i++) {
            sm.getVertexPosition(i, v);
            b.expandByPoint(v);
          }
          b.applyMatrix4(m.matrixWorld);
        } else {
          if (!m.geometry.boundingBox) m.geometry.computeBoundingBox();
          b.copy(m.geometry.boundingBox!).applyMatrix4(m.matrixWorld);
        }
        all.union(b);
        per.push({ name: m.name || m.type, size: b.getSize(new THREE.Vector3()).toArray().map(r), min: b.min.toArray().map(r), max: b.max.toArray().map(r) });
      });
      return { size: all.getSize(new THREE.Vector3()).toArray().map(r), min: all.min.toArray().map(r), max: all.max.toArray().map(r), per };
    },
  },
});
