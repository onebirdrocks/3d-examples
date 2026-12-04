import type RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import type { InputState } from '../core/input';
import { clamp, damp, smoothstep } from '../core/math';
import type { PhysicsHandle } from '../physics/physics';
import { heightAt } from '../world/terrain';
import type { PlayerState } from './player';

/**
 * 第三人称相机：鼠标环绕、平滑跟随、遮挡回避、距离控制，以及随状态变化的动态镜头。
 *
 * 朝向约定与玩家移动一致：yaw 是指南针角，0 = 朝北（-z），顺时针为正。
 * 相机位于目标的「后方 + 上方」，视线穿过目标点。
 */

export interface CameraView {
  position: THREE.Vector3;
  velocity: THREE.Vector3;
  state: PlayerState;
}

/** 过场镜头：在 duration 秒内沿给定函数运动。t 为 0..1（已做缓动）。 */
export interface CameraShot {
  duration: number;
  position(t: number, out: THREE.Vector3): THREE.Vector3;
  look(t: number, out: THREE.Vector3): THREE.Vector3;
  fov?(t: number): number;
  onDone?(): void;
}

export interface CameraHandle {
  readonly camera: THREE.PerspectiveCamera;
  readonly yaw: number;
  readonly pitch: number;
  /** 当前实际距离（遮挡时会小于设定值）。 */
  readonly distance: number;
  readonly inShot: boolean;
  /** 相机水平前向（单位向量）。 */
  readonly forward: THREE.Vector3;
  setAspect(aspect: number): void;
  setDistance(d: number): void;
  /** 直接设定环绕角（传送、自动化测试用）。 */
  setAngles(yaw: number, pitch: number): void;
  update(dt: number, view: CameraView, input: InputState, sensitivity: number, invertY: boolean): void;
  /** 冲击反馈：0..1。 */
  shake(amount: number): void;
  playShot(shot: CameraShot): void;
  endShot(): void;
  dispose(): void;
}

const BASE_FOV = 55;
const MIN_DIST = 1.35;
const MAX_DIST = 16;
const PITCH_MIN = -0.62;
const PITCH_MAX = 1.38;
const HEAD = 1.5;

export function createCamera(physics: PhysicsHandle, exclude: RAPIER.Collider): CameraHandle {
  const camera = new THREE.PerspectiveCamera(BASE_FOV, 1, 0.25, 6000);

  let yaw = Math.PI * 0.25;
  let pitch = 0.2;
  let wantDist = 6.4;
  let dist = 6.4;
  let fov = BASE_FOV;
  let distScale = 1;
  let trauma = 0;
  let shakeT = 0;
  let inited = false;

  const focus = new THREE.Vector3();
  const forward = new THREE.Vector3(Math.sin(yaw), 0, -Math.cos(yaw));
  const target = new THREE.Vector3();
  const dir = new THREE.Vector3();
  const right = new THREE.Vector3();
  const up = new THREE.Vector3();
  const lookAt = new THREE.Vector3();
  const posePos = new THREE.Vector3();
  const poseLook = new THREE.Vector3();
  const blendPos = new THREE.Vector3();
  const blendLook = new THREE.Vector3();

  let shot: CameraShot | null = null;
  let shotT = 0;
  let blend = 1;

  function orbitPose(view: CameraView, dt: number): void {
    // 目标点：头部高度 + 一点速度前瞻，垂直方向跟得慢一些，避免上下台阶时抖动
    const closeUp = view.state === 'ground' ? 1 - smoothstep(MIN_DIST, 2.4, wantDist) : 0;
    const head = view.state === 'swim' ? 1.25 : view.state === 'glide' ? 1.7 : HEAD + closeUp * 0.06;
    const lead = view.state === 'glide' ? 0.3 : 0.14;
    target.set(
      view.position.x + clamp(view.velocity.x * lead, -1.6, 1.6),
      view.position.y + head,
      view.position.z + clamp(view.velocity.z * lead, -1.6, 1.6),
    );
    if (!inited) {
      focus.copy(target);
      inited = true;
    } else {
      const kxz = 1 - Math.exp(-18 * dt);
      const ky = 1 - Math.exp(-(view.state === 'ground' ? 12 : 16) * dt);
      focus.x += (target.x - focus.x) * kxz;
      focus.z += (target.z - focus.z) * kxz;
      focus.y += (target.y - focus.y) * ky;
    }

    // 状态决定视野与距离：滑翔时拉远、变广；攀爬时贴近
    const speed = Math.hypot(view.velocity.x, view.velocity.z);
    let wantFov = BASE_FOV - 8 * closeUp;
    let wantScale = 1;
    if (view.state === 'glide') {
      wantFov = BASE_FOV + 13;
      wantScale = 1.75;
    } else if (view.state === 'climb') {
      wantFov = BASE_FOV - 3;
      wantScale = 0.92;
    } else if (view.state === 'swim') {
      wantFov = BASE_FOV + 2;
      wantScale = 1.18;
    } else if (view.state === 'dead') {
      wantFov = BASE_FOV - 2;
      wantScale = 1.55;
    } else if (view.state === 'ground' && speed > 4.6) {
      wantFov = BASE_FOV + 5;
      wantScale = 1.1;
    }
    fov = damp(fov, wantFov, 3.2, dt);
    distScale = damp(distScale, wantScale, 2.6, dt);

    const cp = Math.cos(pitch);
    const sp = Math.sin(pitch);
    forward.set(Math.sin(yaw), 0, -Math.cos(yaw));
    right.set(Math.cos(yaw), 0, Math.sin(yaw));
    up.crossVectors(right, forward).normalize(); // 相机上方向（随 pitch 变化）
    // 相机相对目标的方向：后方 + 上方
    dir.set(-forward.x * cp, sp, -forward.z * cp);
    up.set(-forward.x * -sp, cp, -forward.z * -sp);

    const full = wantDist * distScale;
    // 遮挡：中心射线 + 四条偏移射线，取最近命中
    let allowed = full;
    const offsets: ReadonlyArray<readonly [number, number]> = [
      [0, 0],
      [0.32, 0],
      [-0.32, 0],
      [0, 0.28],
      [0, -0.28],
    ];
    for (let i = 0; i < offsets.length; i++) {
      const ox = offsets[i][0];
      const oy = offsets[i][1];
      const sx = focus.x + right.x * ox + up.x * oy;
      const sy = focus.y + right.y * ox + up.y * oy;
      const sz = focus.z + right.z * ox + up.z * oy;
      const hit = physics.raycast(sx, sy, sz, dir.x, dir.y, dir.z, full + 0.45, exclude);
      if (hit) allowed = Math.min(allowed, hit.toi - 0.4);
    }
    allowed = Math.max(0.7, allowed);
    // 被挡住时迅速贴近，离开遮挡后缓慢拉回
    dist = allowed < dist ? damp(dist, allowed, 34, dt) : damp(dist, allowed, 4.5, dt);
    if (allowed < dist) dist = allowed;

    posePos.set(focus.x + dir.x * dist, focus.y + dir.y * dist, focus.z + dir.z * dist);
    // 不钻地
    const ground = heightAt(posePos.x, posePos.z) + 0.42;
    if (posePos.y < ground) posePos.y = ground;
    poseLook.copy(focus);
  }

  const handle: CameraHandle = {
    camera,
    get yaw() {
      return yaw;
    },
    get pitch() {
      return pitch;
    },
    get distance() {
      return dist;
    },
    get inShot() {
      return shot !== null;
    },
    get forward() {
      return forward;
    },

    setAspect(aspect: number) {
      camera.aspect = aspect;
      camera.updateProjectionMatrix();
    },

    setDistance(d: number) {
      wantDist = clamp(d, MIN_DIST, MAX_DIST);
    },

    setAngles(y: number, p: number) {
      yaw = y;
      pitch = clamp(p, PITCH_MIN, PITCH_MAX);
      forward.set(Math.sin(yaw), 0, -Math.cos(yaw));
    },

    update(dt: number, view: CameraView, input: InputState, sensitivity: number, invertY: boolean) {
      trauma = Math.max(0, trauma - dt * 1.9);
      shakeT += dt;

      if (shot) {
        shotT += dt;
        const raw = clamp(shotT / shot.duration, 0, 1);
        const t = raw * raw * (3 - 2 * raw);
        shot.position(t, posePos);
        shot.look(t, poseLook);
        const shotFov = shot.fov ? shot.fov(t) : BASE_FOV;
        fov = shotFov;
        camera.position.copy(posePos);
        camera.lookAt(poseLook);
        if (Math.abs(camera.fov - fov) > 0.01) {
          camera.fov = fov;
          camera.updateProjectionMatrix();
        }
        if (raw >= 1) {
          const done = shot.onDone;
          shot = null;
          blend = 0;
          blendPos.copy(posePos);
          blendLook.copy(poseLook);
          inited = false;
          if (done) done();
        }
        return;
      }

      // 鼠标环绕
      const k = 0.0023 * sensitivity;
      yaw += input.mouseDX * k;
      pitch = clamp(pitch + input.mouseDY * k * (invertY ? -1 : 1), PITCH_MIN, PITCH_MAX);
      if (input.wheel !== 0) wantDist = clamp(wantDist * Math.exp(input.wheel * 0.0021), MIN_DIST, MAX_DIST);
      if (view.state === 'dead') yaw += dt * 0.16;

      orbitPose(view, dt);

      // 冲击抖动
      if (trauma > 0.001) {
        const s = trauma * trauma * 0.35;
        const t = shakeT * 31;
        posePos.x += Math.sin(t * 1.3) * s;
        posePos.y += Math.sin(t * 1.7 + 1.3) * s;
        posePos.z += Math.sin(t * 1.1 + 2.1) * s;
      }

      if (blend < 1) {
        blend = Math.min(1, blend + dt / 0.9);
        const e = smoothstep(0, 1, blend);
        camera.position.lerpVectors(blendPos, posePos, e);
        lookAt.lerpVectors(blendLook, poseLook, e);
      } else {
        camera.position.copy(posePos);
        lookAt.copy(poseLook);
      }
      camera.lookAt(lookAt);
      if (Math.abs(camera.fov - fov) > 0.01) {
        camera.fov = fov;
        camera.updateProjectionMatrix();
      }
    },

    shake(amount: number) {
      trauma = Math.min(1, trauma + amount);
    },

    playShot(next: CameraShot) {
      shot = next;
      shotT = 0;
      blend = 1;
    },

    endShot() {
      if (!shot) return;
      const done = shot.onDone;
      shot = null;
      blend = 0;
      blendPos.copy(camera.position);
      camera.getWorldDirection(dir);
      blendLook.copy(camera.position).addScaledVector(dir, 12);
      inited = false;
      if (done) done();
    },

    dispose() {
      shot = null;
    },
  };

  return handle;
}
