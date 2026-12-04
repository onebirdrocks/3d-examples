import * as THREE from 'three';

/**
 * 各系统共享的全局 uniform：每帧由主循环更新一次，着色器直接引用。
 * 统一的时间与风场，是「草、树、粒子、火焰、滑翔都受同一阵风影响」的基础。
 */
export const U = {
  time: { value: 0 },
  /** x, z = 风吹向的方向（单位向量），z 分量之后的强度在 windStrength */
  wind: { value: new THREE.Vector3(0.7, -0.7, 3.2) },
  windStrength: { value: 3.2 },
  sunDir: { value: new THREE.Vector3(0, 1, 0) },
  sunColor: { value: new THREE.Color(1, 1, 1) },
  sunStrength: { value: 1 },
  ambient: { value: new THREE.Color(0.5, 0.6, 0.7) },
  fogColor: { value: new THREE.Color(0.6, 0.75, 0.9) },
  fogDensity: { value: 0.001 },
  night: { value: 0 },
  rain: { value: 0 },
  /** 玩家位置（用于草被踩开等交互）。 */
  player: { value: new THREE.Vector3() },
  /** 植被窗口中心（跟随相机目标点）。 */
  center: { value: new THREE.Vector2() },
};

/** 草地基色：地形与草叶共用，保证草根与地面颜色一致。 */
export const GRASS_COLORS = {
  a: new THREE.Color('#8dbb4e'),
  b: new THREE.Color('#4f8a3a'),
  dry: new THREE.Color('#b7b25c'),
};
