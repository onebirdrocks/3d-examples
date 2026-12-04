import * as THREE from 'three';

/**
 * 主角 Aren Vale 的骨骼。
 *
 * 坐标约定（模型空间，单位米）：脚底在 y = 0，头顶约 1.76（不含头发），面向 +z，左侧是 +x。
 * 所有骨骼的静止旋转都是单位四元数——也就是每根骨骼在静止姿态下的局部轴与模型轴对齐，
 * 动画里写的旋转角都相对这套轴。手臂与腿在静止姿态下自然下垂（沿 -y）。
 *
 * 身体、头发、五官、装备全部蒙皮到这一套骨骼上（每个顶点最多 4 根骨骼），
 * 所以整个人物是一次 draw call；只有斗篷、围巾飘带、外衣下摆这类每帧重算顶点的布料是独立网格。
 */

/** [名称, 父骨骼, x, y, z]（静止位置，模型空间）。左右成对：L 在 +x，R 在 -x。 */
const DEFS: ReadonlyArray<readonly [string, string | null, number, number, number]> = [
  ['root', null, 0, 0, 0],
  ['hips', 'root', 0, 0.98, 0],
  ['spine', 'hips', 0, 1.09, 0],
  ['chest', 'spine', 0, 1.25, 0],
  ['neck', 'chest', 0, 1.475, 0],
  ['head', 'neck', 0, 1.535, 0],

  ['clavL', 'chest', 0.07, 1.43, 0],
  ['upperArmL', 'clavL', 0.185, 1.425, 0],
  ['foreArmL', 'upperArmL', 0.185, 1.145, 0],
  ['handL', 'foreArmL', 0.185, 0.885, 0],
  ['fingersL', 'handL', 0.185, 0.805, 0.005],
  ['thumbL', 'handL', 0.158, 0.85, 0.03],
  ['clavR', 'chest', -0.07, 1.43, 0],
  ['upperArmR', 'clavR', -0.185, 1.425, 0],
  ['foreArmR', 'upperArmR', -0.185, 1.145, 0],
  ['handR', 'foreArmR', -0.185, 0.885, 0],
  ['fingersR', 'handR', -0.185, 0.805, 0.005],
  ['thumbR', 'handR', -0.158, 0.85, 0.03],

  ['thighL', 'hips', 0.092, 0.93, 0],
  ['shinL', 'thighL', 0.092, 0.5, 0],
  ['footL', 'shinL', 0.092, 0.085, 0],
  ['toeL', 'footL', 0.092, 0.03, 0.13],
  ['thighR', 'hips', -0.092, 0.93, 0],
  ['shinR', 'thighR', -0.092, 0.5, 0],
  ['footR', 'shinR', -0.092, 0.085, 0],
  ['toeR', 'footR', -0.092, 0.03, 0.13],

  // 五官：眼球（视线）、上眼睑（眨眼）、眉毛（表情）
  // 眼球半径 0.021；眼睑绕眼球中心转，rotation.x = +1.1 * 眨眼程度 时完全闭合。
  // 视线：eye 的 rotation.y = +θ 朝人物左侧看，rotation.x = -θ 向上看。
  ['eyeL', 'head', 0.032, 1.628, 0.057],
  ['eyeR', 'head', -0.032, 1.628, 0.057],
  ['lidL', 'head', 0.032, 1.628, 0.057],
  ['lidR', 'head', -0.032, 1.628, 0.057],
  ['browL', 'head', 0.032, 1.668, 0.075],
  ['browR', 'head', -0.032, 1.668, 0.075],

  // 头发：马尾三节、两侧鬓发各两节、刘海整体一节（轻微摆动）
  ['pony1', 'head', 0, 1.665, -0.105],
  ['pony2', 'pony1', 0, 1.615, -0.185],
  ['pony3', 'pony2', 0, 1.555, -0.235],
  ['lockL1', 'head', 0.072, 1.63, 0.035],
  ['lockL2', 'lockL1', 0.078, 1.555, 0.04],
  ['lockR1', 'head', -0.072, 1.63, 0.035],
  ['lockR2', 'lockR1', -0.078, 1.555, 0.04],
  ['fringe', 'head', 0, 1.695, 0.07],

  // 围巾：后领口的短垂片两节（根部在颈圈背面，受气流掀起）+ 胸前垂片三节（贴在胸前，随惯性摆动）。
  // 位置取自围巾网格的路径点（body.ts 的 buildScarf），改那边的路径要同步这里。
  ['scarf1', 'chest', 0, 1.492, -0.094],
  ['scarf2', 'scarf1', 0, 1.447, -0.107],
  ['scarfF1', 'chest', 0.0886, 1.4154, 0.1112],
  ['scarfF2', 'scarfF1', 0.0776, 1.3326, 0.1405],
  ['scarfF3', 'scarfF2', 0.0604, 1.2565, 0.13],

  // 腰间悬挂物（惯性摆动）。骨骼是挂点（铰链），物件垂在挂点下方：
  // 探索灯挂在左前胯，工具包一个在右胯、一个在左后胯，都贴着胯部表面外侧。
  ['lantern', 'hips', 0.178, 0.94, 0.085],
  ['pouchL', 'hips', 0.165, 0.945, -0.065],
  ['pouchR', 'hips', -0.172, 0.945, -0.03],

  // 斗篷背部的安装座（展开时抬起）
  ['cloakYoke', 'chest', 0, 1.4, -0.105],
];

export type BoneName = (typeof DEFS)[number][0];

export interface Rig {
  /** 按 DEFS 顺序排列的骨骼。 */
  readonly bones: THREE.Bone[];
  /** 名称 → 下标。 */
  readonly index: Readonly<Record<string, number>>;
  readonly skeleton: THREE.Skeleton;
  readonly root: THREE.Bone;
  /** 每根骨骼的静止位置（模型空间）。 */
  readonly rest: THREE.Vector3[];
  bone(name: string): THREE.Bone;
  /** 骨骼下标；名称不存在时抛错。 */
  indexOf(name: string): number;
}

export function createRig(): Rig {
  const bones: THREE.Bone[] = [];
  const index: Record<string, number> = {};
  const rest: THREE.Vector3[] = [];
  for (const [name, , x, y, z] of DEFS) {
    const b = new THREE.Bone();
    b.name = name;
    bones.push(b);
    index[name] = bones.length - 1;
    rest.push(new THREE.Vector3(x, y, z));
  }
  for (let i = 0; i < DEFS.length; i++) {
    const parent = DEFS[i][1];
    if (parent === null) continue;
    const p = index[parent];
    if (p === undefined) throw new Error(`骨骼 ${DEFS[i][0]} 的父骨骼 ${parent} 不存在`);
    bones[p].add(bones[i]);
    bones[i].position.copy(rest[i]).sub(rest[p]);
  }
  const skeleton = new THREE.Skeleton(bones);
  return {
    bones,
    index,
    skeleton,
    root: bones[0],
    rest,
    bone(name: string) {
      const b = bones[index[name]];
      if (!b) throw new Error(`没有名为 ${name} 的骨骼`);
      return b;
    },
    indexOf(name: string) {
      const i = index[name];
      if (i === undefined) throw new Error(`没有名为 ${name} 的骨骼`);
      return i;
    },
  };
}

/** 常用关节位置（模型空间，静止姿态）。建模时用来对齐截面与装备。 */
export const JOINT = {
  hipY: 0.93,
  hipX: 0.092,
  kneeY: 0.5,
  ankleY: 0.085,
  shoulderX: 0.185,
  shoulder: new THREE.Vector3(0.185, 1.425, 0),
  elbowY: 1.145,
  wristY: 0.885,
  knuckleY: 0.805,
  /** 头骨中心（眼睛高度略低于它）。 */
  headCenter: new THREE.Vector3(0, 1.64, 0.005),
  /** 眼球中心（眼球半径 0.021）。 */
  eye: new THREE.Vector3(0.032, 1.628, 0.057),
} as const;
