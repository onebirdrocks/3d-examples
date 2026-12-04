import * as THREE from 'three';
import { damp, smoothstep } from '../core/math';
import type { EquipmentKind } from '../types';
import { U } from '../world/shared';
import { Animator, type AnimInput, type AnimState } from './anim';
import { buildBody, createHem } from './body';
import { buildCloakMount, createCloak } from './cloak';
import { BoneChain, bodyCapsules, type Capsule } from './cloth';
import { MeshBuilder, ellipsoid, loft } from './geom';
import { buildHead } from './head';
import { PAL, SHADE } from './palette';
import { createRig } from './rig';
import { createStaff } from './staff';
import { createToonMaterials } from './toon';

/**
 * 主角 Aren Vale（原创设计）：程序化建模、蒙皮骨骼、布料物理与动画的组装。
 *
 * 身体、头发、五官、衣服与随身装备合并成一个 SkinnedMesh（再加一个描边外壳），
 * 全部蒙皮到 rig.ts 的骨骼上——整个人物两次 draw call。
 * 每帧重算顶点的布料是独立网格：外衣下摆（body.ts）、织风斗篷（cloak.ts）。
 * 动画由 anim.ts 的 Animator 驱动；马尾、鬓发、围巾飘带、腰间的灯与工具包由弹簧链（cloth.ts）驱动骨骼。
 *
 * 对外接口与旧角色保持一致（root / update / setEquipment / setGlider / setTorchLit / setFlash / handWorld / dispose），
 * 玩法代码只需要多传一个「是否站在地面」和可选的地面高度查询。
 */

export type { AnimState } from './anim';

export interface CharacterPose {
  state: AnimState;
  /** 是否站在地面上（攻击、交互时决定下半身用步态还是空中姿势）。缺省按状态推断。 */
  grounded?: boolean;
  /** 水平速度 m/s */
  speed: number;
  /** 累计时间（秒） */
  time: number;
  /** 攻击进度 0..1（仅 attack 状态使用） */
  attackT: number;
  /** 连击序号 0..2 */
  combo: number;
  /** 攀爬/游泳的周期相位 */
  phase: number;
  /** 垂直速度，用于跳跃与下落姿态 */
  vy: number;
  /** 是否精疲力竭（体力耗尽） */
  exhausted: boolean;
  /** 是否正在翻上平台（攀爬到顶后的撑起动作）。 */
  mantle?: boolean;
  /** 攀爬时根节点到壁面的水平距离（胸口高度处，米）与壁面法线的竖直分量（>0 后仰、<0 前倾）。 */
  wallDist?: number;
  wallNy?: number;
  /** 地面高度查询（世界空间），用来把脚贴合到坡地。 */
  groundAt?: (x: number, z: number) => number;
}

export interface CharacterHandle {
  root: THREE.Group;
  update(dt: number, pose: CharacterPose): void;
  setEquipment(kind: EquipmentKind): void;
  /** 0..1 滑翔伞展开程度（现在是织风斗篷的展开目标） */
  setGlider(open: number): void;
  /** 火把是否点燃 */
  setTorchLit(lit: boolean): void;
  /** 受击闪白 0..1 */
  setFlash(v: number): void;
  /** 右手世界坐标（火把火焰用） */
  handWorld(out: THREE.Vector3): THREE.Vector3;
  dispose(): void;
}

const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();
const _v4 = new THREE.Vector3();
const _vy = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _q3 = new THREE.Quaternion();
const _qb = new THREE.Quaternion();
const _zAxis = new THREE.Vector3(0, 0, 1);
const _stowDir = new THREE.Vector3(0.5, 0.866, 0.09).normalize();
/** 长杖收纳时握点相对胸骨的位置（胸骨局部坐标）：斜绑在背上，贴着垂片外表面。 */
const STAFF_STOW = new THREE.Vector3(0.085, 0.16, -0.178);
const _emissive = new THREE.Color(PAL.energy);

export function createCharacter(): CharacterHandle {
  const rig = createRig();
  const mats = createToonMaterials();

  // 身体、头发、五官、衣服、装备、斗篷披肩：合并成一个蒙皮网格
  const b = new MeshBuilder(rig.indexOf);
  buildHead(b);
  buildBody(b);
  buildCloakMount(b);
  const geo = b.build();
  const mesh = new THREE.SkinnedMesh(geo, mats.body);
  mesh.add(rig.root);
  mesh.bind(rig.skeleton);
  mesh.frustumCulled = false;
  mesh.castShadow = true;
  const outline = new THREE.SkinnedMesh(geo, mats.outline);
  outline.bind(rig.skeleton, mesh.bindMatrix);
  outline.frustumCulled = false;
  // body：承载视觉朝向的滞后；root：由玩法代码摆位置与朝向
  const body = new THREE.Group();
  body.add(mesh, outline);
  const root = new THREE.Group();
  root.add(body);

  const hem = createHem(rig, mats);
  body.add(hem.object);
  const cloak = createCloak(rig, mats);
  body.add(cloak.group);
  const staff = createStaff(mats);
  body.add(staff.object);

  const chest = rig.bone('chest');
  const handR = rig.bone('handR');
  const lantern = rig.bone('lantern');

  // 火把（保留点火玩法）：握在右手，沿手的局部 +z 伸出
  const tb = new MeshBuilder(() => 0);
  tb.add(
    loft(
      [
        { p: new THREE.Vector3(0, 0, -0.12), rx: 0.014, rz: 0.014 },
        { p: new THREE.Vector3(0, 0, 0.2), rx: 0.016, rz: 0.016 },
        { p: new THREE.Vector3(0, 0, 0.25), rx: 0.02, rz: 0.02 },
      ],
      { sides: 8, capStart: true },
    ),
    { bone: 'x', color: PAL.wrap, shading: SHADE.leather },
  );
  tb.add(
    loft(
      [
        { p: new THREE.Vector3(0, 0, 0.17), rx: 0.019, rz: 0.019 },
        { p: new THREE.Vector3(0, 0, 0.2), rx: 0.021, rz: 0.021 },
      ],
      { sides: 8 },
    ),
    { bone: 'x', color: PAL.brass, shading: SHADE.brass },
  );
  tb.add(
    loft(
      [
        { p: new THREE.Vector3(0, 0, 0.21), rx: 0.026, rz: 0.026 },
        { p: new THREE.Vector3(0, 0, 0.3), rx: 0.031, rz: 0.031 },
        { p: new THREE.Vector3(0, 0, 0.34), rx: 0.022, rz: 0.022 },
      ],
      { sides: 10, capEnd: true },
    ),
    { bone: 'x', color: PAL.leatherDark, shading: SHADE.cloth },
  );
  const torchGeo = tb.build();
  const torch = new THREE.Group();
  torch.position.set(0, -0.06, 0.02);
  torch.add(new THREE.Mesh(torchGeo, mats.body), new THREE.Mesh(torchGeo, mats.outline));
  handR.add(torch);
  // 火焰始终竖直：位置跟着火把头，朝向不跟手转。自发光取顶点色（aMat.z 为负）。
  const fb = new MeshBuilder(() => 0);
  fb.add(ellipsoid(0.034, 0.07, 0.034, 10).translate(0, 0.055, 0), { bone: 'x', color: '#ff8a2a', shading: { outline: 0, emissive: -0.85 } });
  const flameGeo = fb.build();
  const cb = new MeshBuilder(() => 0);
  cb.add(ellipsoid(0.018, 0.04, 0.018, 8).translate(0, 0.035, 0), { bone: 'x', color: '#fff3c4', shading: { outline: 0, emissive: -2.0 } });
  const coreGeo = cb.build();
  const flame = new THREE.Mesh(flameGeo, mats.body);
  const flameCore = new THREE.Mesh(coreGeo, mats.body);
  flame.frustumCulled = false;
  flameCore.frustumCulled = false;
  body.add(flame, flameCore);
  // 场景里唯一的一盏点光：持火把时是火把的光，否则是腰间探索灯的微光
  const light = new THREE.PointLight('#ffa64d', 0, 14, 1.6);
  body.add(light);

  // 弹簧链：马尾、鬓发、围巾的两段布、腰间的灯与工具包
  const chains = [
    new BoneChain(rig, { bones: ['pony1', 'pony2', 'pony3'], tip: new THREE.Vector3(0, 1.5, -0.27), stiffness: 0.1, gravity: 1, drag: 1.2, damping: 0.9 }),
    new BoneChain(rig, { bones: ['lockL1', 'lockL2'], tip: new THREE.Vector3(0.08, 1.49, 0.045), stiffness: 0.14, gravity: 1, drag: 1.2, damping: 0.9 }),
    new BoneChain(rig, { bones: ['lockR1', 'lockR2'], tip: new THREE.Vector3(-0.08, 1.49, 0.045), stiffness: 0.14, gravity: 1, drag: 1.2, damping: 0.9 }),
    // 围巾前片的下半段：贴在胸前，受重力、惯性与气流摆动
    new BoneChain(rig, { bones: ['scarfF1', 'scarfF2', 'scarfF3'], tip: new THREE.Vector3(0.0551, 1.224, 0.126), stiffness: 0.06, gravity: 1, drag: 1.2, damping: 0.93, radius: 0.008 }),
    // 围巾后领口的短垂片：根部压在颈圈背面，跑动时向后掀起、下落时上扬
    new BoneChain(rig, { bones: ['scarf1', 'scarf2'], tip: new THREE.Vector3(0, 1.428, -0.108), stiffness: 0.1, gravity: 1, drag: 1.2, damping: 0.9, radius: 0.006 }),
    new BoneChain(rig, { bones: ['lantern'], tip: new THREE.Vector3(0.178, 0.8, 0.085), stiffness: 0, gravity: 1.2, drag: 0.4, damping: 0.96, radius: 0.035 }),
    new BoneChain(rig, { bones: ['pouchL'], tip: new THREE.Vector3(0.165, 0.83, -0.065), stiffness: 0.02, gravity: 1.2, drag: 0.4, damping: 0.94, radius: 0.03 }),
    new BoneChain(rig, { bones: ['pouchR'], tip: new THREE.Vector3(-0.172, 0.83, -0.03), stiffness: 0.02, gravity: 1.2, drag: 0.4, damping: 0.94, radius: 0.03 }),
  ];
  const capsules: Capsule[] = [];
  // 围巾前片贴着的胸口是「平」的：圆的胶囊挡不住被风压在胸前的布——它会沿着曲面滑到肩侧去。
  // 所以用两只横跨胸前的胶囊（表面贴着背带外表面），上下各一只；手臂胶囊不要（摆臂会把布挤飞）。
  const chestCapsA: Capsule = { ax: 0, ay: 0, az: 0, bx: 0, by: 0, bz: 0, r: 0.094 };
  const chestCapsB: Capsule = { ax: 0, ay: 0, az: 0, bx: 0, by: 0, bz: 0, r: 0.094 };
  // 后领口的垂片搭在斗篷披肩的上沿上：人体胶囊在颈根处比实际躯干粗得多，会把它顶在半空里，
  // 所以给它一只横在上背的胶囊（表面贴着披肩外表面）
  const collarCaps: Capsule = { ax: 0, ay: 0, az: 0, bx: 0, by: 0, bz: 0, r: 0.026 };
  const scarfFrontCaps: Capsule[] = [];
  const scarfBackCaps: Capsule[] = [];
  // 收纳在背上的长杖：垂片不能从它里面穿过去
  const staffCaps: Capsule = { ax: 0, ay: 0, az: 0, bx: 0, by: 0, bz: 0, r: 0.027 };
  const extraCaps: Capsule[] = [];
  // 外衣下摆：人体胶囊 + 收拢的扇面束
  const hemCaps: Capsule[] = [];

  const animator = new Animator(rig, body);
  const input: AnimInput = {
    state: 'idle',
    grounded: true,
    speed: 0,
    vy: 0,
    time: 0,
    attackT: 0,
    combo: 0,
    phase: 0,
    exhausted: false,
    yaw: 0,
    origin: root.position,
    equipment: 'sword',
  };
  const vel = new THREE.Vector3();
  const prevPos = new THREE.Vector3();
  const air = new THREE.Vector3();
  const cloakState = { deploy: 0, bank: 0, dive: 0, spread: 0, updraft: 0, air, time: 0 };
  let equipment: EquipmentKind = 'sword';
  let torchLit = false;
  let flash = 0;
  let first = true;

  return {
    root,

    update(dt: number, pose: CharacterPose): void {
      const airborne = pose.state === 'jump' || pose.state === 'fall' || pose.state === 'glide' || pose.state === 'climb' || pose.state === 'swim' || pose.state === 'dead';
      input.state = pose.state;
      input.grounded = pose.grounded ?? !airborne;
      input.speed = pose.speed;
      input.vy = pose.vy;
      input.time = pose.time;
      input.attackT = pose.attackT;
      input.combo = pose.combo;
      input.phase = pose.phase;
      input.exhausted = pose.exhausted;
      input.mantle = pose.mantle ?? false;
      input.wallDist = pose.wallDist;
      input.wallNy = pose.wallNy;
      input.yaw = root.rotation.y;
      input.equipment = equipment;
      input.groundAt = pose.groundAt;
      const step = clampDt(dt);

      animator.update(step, input);
      const sig = animator.signals;
      body.rotation.y = sig.yawLag;
      root.updateMatrixWorld(true);

      // 相对气流 = 风 − 人物速度（世界空间）
      if (first || sig.teleported) {
        vel.set(0, 0, 0);
        prevPos.copy(root.position);
        for (const c of chains) c.reset();
        hem.reset();
        cloak.reset();
        first = false;
      } else {
        _v.subVectors(root.position, prevPos).divideScalar(step);
        vel.lerp(_v, 1 - Math.exp(-20 * step));
        prevPos.copy(root.position);
      }
      // U.wind.value 的约定是 (方向 x, 方向 z, 强度)，风速在 U.windStrength（与粒子系统、game.ts 一致）
      const w = U.windStrength.value;
      air.set(U.wind.value.x * w - vel.x, -vel.y, U.wind.value.y * w - vel.z);

      // 布料与弹簧链
      bodyCapsules(rig, capsules);
      // 胸前的两只横胶囊（胸骨局部：y = 1.34 / 1.27，轴线 z = 0.028，横跨 x = −0.13…0.13）
      for (let k = 0; k < 2; k++) {
        const c = k === 0 ? chestCapsA : chestCapsB;
        _v.set(-0.13, 0.09 - 0.07 * k, 0.028).applyMatrix4(chest.matrixWorld);
        c.ax = _v.x;
        c.ay = _v.y;
        c.az = _v.z;
        _v.set(0.13, 0.09 - 0.07 * k, 0.028).applyMatrix4(chest.matrixWorld);
        c.bx = _v.x;
        c.by = _v.y;
        c.bz = _v.z;
      }
      _v.set(-0.07, 0.19, -0.07).applyMatrix4(chest.matrixWorld);
      collarCaps.ax = _v.x;
      collarCaps.ay = _v.y;
      collarCaps.az = _v.z;
      _v.set(0.07, 0.19, -0.07).applyMatrix4(chest.matrixWorld);
      collarCaps.bx = _v.x;
      collarCaps.by = _v.y;
      collarCaps.bz = _v.z;
      // 前片：两只胸前胶囊 + 躯干与头部胶囊（人体胶囊的顺序见 cloth.ts 的 CAPSULE_DEFS），不要手臂
      scarfFrontCaps.length = 0;
      scarfFrontCaps.push(chestCapsA, chestCapsB, capsules[0], capsules[1], capsules[2]);
      scarfBackCaps.length = 0;
      scarfBackCaps.push(collarCaps);
      for (let i = 0; i < chains.length; i++) chains[i].update(step, air, i === 3 ? scarfFrontCaps : i === 4 ? scarfBackCaps : capsules);
      root.updateMatrixWorld(true);
      cloakState.deploy = sig.deploy;
      cloakState.bank = sig.bank;
      cloakState.dive = sig.dive;
      cloakState.spread = sig.spread;
      cloakState.updraft = sig.updraft;
      cloakState.time = pose.time;
      // 斗篷先算：它会把收拢扇面束的占位胶囊刷新出来，下摆要靠它们避开收拢的翼面
      extraCaps.length = 0;
      const stowK = 1 - smoothstep(0, 0.5, sig.staffIn);
      if (stowK > 0.01) {
        _v.copy(STAFF_STOW).applyMatrix4(chest.matrixWorld);
        _v2.copy(_stowDir).transformDirection(chest.matrixWorld);
        staffCaps.ax = _v.x - _v2.x * 0.2;
        staffCaps.ay = _v.y - _v2.y * 0.2;
        staffCaps.az = _v.z - _v2.z * 0.2;
        staffCaps.bx = _v.x + _v2.x * 0.22;
        staffCaps.by = _v.y + _v2.y * 0.22;
        staffCaps.bz = _v.z + _v2.z * 0.22;
        staffCaps.r = 0.027 * stowK;
        extraCaps.push(staffCaps);
      }
      cloak.update(step, cloakState, extraCaps);
      hemCaps.length = 0;
      for (const c of capsules) hemCaps.push(c);
      for (const c of cloak.capsules) hemCaps.push(c);
      hem.update(step, air, hemCaps);

      // 长杖：在背上（斜绑在左肩上方）与握在手里之间连续过渡
      const t = smoothstep(0, 1, sig.staffIn);
      staff.setFold(sig.staffFold);
      staff.setBlade(sig.staffBlade);
      _v.copy(STAFF_STOW).applyMatrix4(chest.matrixWorld);
      chest.getWorldQuaternion(_q).multiply(_q2.setFromUnitVectors(_zAxis, _stowDir));
      _v2.set(0, -0.06, 0.02).applyMatrix4(handR.matrixWorld);
      handR.getWorldQuaternion(_q2);
      _v.lerp(_v2, t);
      _v.y += 0.16 * Math.sin(Math.PI * t);
      _q.slerp(_q2, t);
      body.getWorldQuaternion(_qb);
      // 挥击时由动作接管长杖的指向：杖身沿 staffDir，刃宽沿 staffEdge
      if (sig.staffAim > 0.001) {
        _v3.copy(sig.staffDir).applyQuaternion(_qb);
        _v4.copy(sig.staffEdge).applyQuaternion(_qb);
        _vy.crossVectors(_v3, _v4).normalize();
        _v4.crossVectors(_vy, _v3).normalize();
        _q3.setFromRotationMatrix(_m.makeBasis(_v4, _vy, _v3));
        _q.slerp(_q3, sig.staffAim);
      }
      _qb.invert();
      staff.object.position.copy(body.worldToLocal(_v));
      staff.object.quaternion.copy(_qb).multiply(_q);

      // 火把与灯光
      const stow = pose.state === 'climb' || pose.state === 'swim' || pose.state === 'glide';
      const torchOn = equipment === 'torch' && !stow && sig.staffIn < 0.5;
      torch.visible = torchOn;
      flame.visible = torchOn && torchLit;
      flameCore.visible = torchOn && torchLit;
      if (torchOn) {
        _v.set(0, 0, 0.35).applyMatrix4(torch.matrixWorld);
        body.worldToLocal(_v);
        const flicker = 0.85 + Math.sin(pose.time * 17) * 0.08 + Math.sin(pose.time * 31.7) * 0.07;
        flame.position.copy(_v);
        flameCore.position.copy(_v);
        flame.scale.set(flicker, 0.9 + flicker * 0.3, flicker);
        flameCore.scale.set(flicker, 0.9 + flicker * 0.3, flicker);
        light.color.set('#ffa64d');
        light.intensity = torchLit ? 2.4 * flicker : 0;
        light.distance = 14;
        light.position.copy(_v);
      } else {
        lantern.getWorldPosition(_v);
        _v.y -= 0.105;
        body.worldToLocal(_v);
        light.color.set(PAL.lantern);
        light.intensity = 0.7 + 0.06 * Math.sin(pose.time * 9.1);
        light.distance = 6;
        light.position.copy(_v);
      }

      // 受击闪白、能量脉动
      flash = damp(flash, 0, 12, step);
      mats.uniforms.uFlash.value = flash;
      mats.uniforms.uEmissive.value.copy(_emissive).multiplyScalar(0.9 + 0.08 * Math.sin(pose.time * 2.3) + 0.45 * sig.deploy);
    },

    setEquipment(kind: EquipmentKind): void {
      equipment = kind;
    },

    setGlider(open: number): void {
      animator.setGlider(open);
    },

    setTorchLit(lit: boolean): void {
      torchLit = lit;
    },

    setFlash(v: number): void {
      flash = v;
    },

    handWorld(out: THREE.Vector3): THREE.Vector3 {
      if (torch.visible) return out.copy(flame.position).applyMatrix4(body.matrixWorld);
      return handR.getWorldPosition(out);
    },

    dispose(): void {
      geo.dispose();
      torchGeo.dispose();
      flameGeo.dispose();
      coreGeo.dispose();
      mats.dispose();
      for (const e of [hem, cloak, staff] as Array<unknown>) (e as { dispose?: () => void }).dispose?.();
    },
  };
}

function clampDt(dt: number): number {
  return dt > 0.05 ? 0.05 : dt < 1e-4 ? 1e-4 : dt;
}
