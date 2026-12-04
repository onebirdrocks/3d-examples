import * as THREE from 'three';
import type RAPIER from '@dimforge/rapier3d-compat';
import { LANDMARK, PLAYER, PLAY_RADIUS } from '../config';
import type { InputState } from '../core/input';
import { clamp, damp, dampAngle, moveToward } from '../core/math';
import type { PhysicsHandle } from '../physics/physics';
import type { EquipmentKind } from '../types';
import { currentAt, waterHeightAt } from '../world/water';
import { U } from '../world/shared';
import { biomeAt, heightAt } from '../world/terrain';
import type { WindHandle } from '../world/wind';
import { createCharacter, type AnimState, type CharacterHandle } from './character';

/**
 * 玩家控制器：行走、奔跑、跳跃、攀爬、滑翔、游泳、攻击，以及体力与生命。
 *
 * 地面与空中移动都通过 Rapier 的角色控制器完成，所以会被岩石、树干、遗迹墙体挡住，
 * 也能推得动岩石、踩得上倒下的树干。攀爬靠对岩壁的射线检测定位并沿壁面移动，
 * 滑翔是带升阻与风场的速度积分，游泳靠水面高度与浮力。
 */

export type PlayerState = 'ground' | 'air' | 'glide' | 'climb' | 'swim' | 'dead';

export type PlayerEvent =
  | 'step'
  | 'jump'
  | 'land'
  | 'glider-open'
  | 'glider-close'
  | 'splash'
  | 'swing'
  | 'hurt'
  | 'death'
  | 'drown'
  | 'exhausted'
  | 'climb-start'
  | 'mantle'
  | 'torch'
  | 'swim-stroke'
  | 'fall';

export type Surface = 'grass' | 'stone' | 'sand' | 'wood' | 'water';

export interface PlayerHandle {
  readonly position: THREE.Vector3;
  readonly velocity: THREE.Vector3;
  readonly yaw: number;
  readonly state: PlayerState;
  readonly anim: AnimState;
  readonly hp: number;
  readonly stamina: number;
  /** 体力耗尽后的锁定状态：恢复到阈值前不能再奔跑/攀爬/滑翔。 */
  readonly exhausted: boolean;
  readonly equipment: EquipmentKind;
  /** 攻击是否处在判定窗口内 */
  readonly attackActive: boolean;
  /** 挥击（剑或火把）是否处在判定窗口内 */
  readonly swingActive: boolean;
  /** 每次挥击递增，用于让同一刀只命中一次 */
  readonly swingId: number;
  readonly attackCombo: number;
  /** 攻击方向（单位向量，水平） */
  readonly attackDir: THREE.Vector3;
  readonly character: CharacterHandle;
  /** 玩家胶囊碰撞体（相机的遮挡射线要排除它）。 */
  readonly collider: RAPIER.Collider;
  readonly surface: Surface;
  /** 累计行走距离 */
  distance: number;
  update(dt: number, input: InputState, camYaw: number, rain: number): void;
  teleport(x: number, y: number, z: number, yaw?: number): void;
  damage(amount: number, cause: string, knockX?: number, knockZ?: number): void;
  heal(amount: number): void;
  revive(): void;
  setEquipment(kind: EquipmentKind): void;
  clearQueuedAttack(): void;
  /** 由外部（试炼、背包）驱动的交互动作 */
  playInteract(): void;
  /** 冻结输入（过场动画） */
  setFrozen(frozen: boolean): void;
  /** 最近一次受伤的原因 */
  readonly lastCause: string;
  dispose(): void;
}

const CENTER_OFFSET = PLAYER.height / 2;
const ATTACK_TIME = 0.44;
const COMBO_WINDOW = 0.3;
/** 落地判定允许的最大坡度（与角色控制器的最大爬坡角一致）。 */
const GROUND_COS = Math.cos((50 * Math.PI) / 180);

export function createPlayer(physics: PhysicsHandle, wind: WindHandle, onEvent: (e: PlayerEvent, x: number, y: number, z: number, v: number) => void): PlayerHandle {
  const R = physics.R;
  const world = physics.world;
  const S = LANDMARK.start;

  const body = world.createRigidBody(R.RigidBodyDesc.kinematicPositionBased().setTranslation(S.spawnX, heightAt(S.spawnX, S.spawnZ) + CENTER_OFFSET + 0.1, S.spawnZ));
  const collider = world.createCollider(R.ColliderDesc.capsule(CENTER_OFFSET - PLAYER.radius, PLAYER.radius), body);
  const kcc = world.createCharacterController(0.03);
  kcc.setUp({ x: 0, y: 1, z: 0 });
  kcc.setMaxSlopeClimbAngle((50 * Math.PI) / 180);
  kcc.setMinSlopeSlideAngle((46 * Math.PI) / 180);
  kcc.enableAutostep(0.45, 0.25, false);
  kcc.enableSnapToGround(0.35);
  kcc.setApplyImpulsesToDynamicBodies(true);
  kcc.setCharacterMass(75);

  const character = createCharacter();
  const position = new THREE.Vector3(S.spawnX, heightAt(S.spawnX, S.spawnZ), S.spawnZ);
  const velocity = new THREE.Vector3();
  const attackDir = new THREE.Vector3(0, 0, 1);
  let yaw = Math.PI * 0.25; // 面向东北
  let state: PlayerState = 'ground';
  let anim: AnimState = 'idle';
  let hp: number = PLAYER.hpMax;
  let stamina: number = PLAYER.staminaMax;
  let exhausted = false;
  let staminaDelay = 0;
  let equipment: EquipmentKind = 'sword';
  let grounded = true;
  let airTime = 0;
  let coyote = 0;
  let jumpBuffer = 0;
  let jumpHeldLast = false;
  let attackT = -1;
  let attackQueued = false;
  let swingId = 0;
  let combo = 0;
  let comboTimer = 0;
  let invuln = 0;
  let sinceHurt = 99;
  let stepDist = 0;
  let climbPhase = 0;
  let swimPhase = 0;
  let climbNormal = new THREE.Vector3(0, 0, 1);
  let slipTimer = 3;
  let frozen = false;
  let interactT = 0;
  let lastCause = '';
  let torchCooldown = 0;
  /** 翻上平台后的短时间内不再重新贴壁，否则会被还没翻过去的那段岩壁吸回去。 */
  let mantleCd = 0;
  /** 翻上平台动作的剩余时间：这段时间里空中姿势用「撑起、跨过边缘」而不是普通腾空。 */
  let mantleT = 0;
  /** 攀爬时根节点到壁面的水平距离（胸口高度处）与壁面法线的竖直分量：手和脚的 IK 目标按它贴到壁面上。 */
  let wallDist = PLAYER.radius + 0.12;
  let wallNy = 0;
  let wasInWater = false;
  let peakFall = 0;
  let deathCause = '';

  const desired = { x: 0, y: 0, z: 0 };
  /** 上一步 move() 里实际发生的竖直位移（米），用来区分「落地」与「被上坡顶起来」。 */
  let lastMoveY = 0;
  // 落地探测：一个小球，完全包在胶囊底部的球冠里（球心比胶囊底球心低 0.25 m，半径 0.15 m，
  // 最远点 0.40 m < 胶囊半径 0.42 m），所以起点不会和任何东西相交
  const PROBE_RADIUS = 0.15;
  const probeBall = new R.Ball(PROBE_RADIUS);
  const probePos = { x: 0, y: 0, z: 0 };
  const probeRot = { x: 0, y: 0, z: 0, w: 1 };
  const probeVel = { x: 0, y: -1, z: 0 };
  const tmp = new THREE.Vector3();
  const windSample = { x: 0, z: 0, strength: 0 };

  function emit(e: PlayerEvent, v = 0): void {
    onEvent(e, position.x, position.y, position.z, v);
  }

  function move(dt: number): void {
    desired.x = velocity.x * dt;
    desired.y = velocity.y * dt;
    desired.z = velocity.z * dt;
    // 空中下落时保证一个最小的向下位移：下落速度被收敛之后位移太小，角色控制器不会再「碰到」地面，
    // 角色会悬在坡面/树干上空、状态一直停在 air。
    if (state === 'air' && velocity.y <= 0 && desired.y > -1.5 * dt) desired.y = -1.5 * dt;
    kcc.computeColliderMovement(collider, desired);
    const m = kcc.computedMovement();
    position.x += m.x;
    position.y += m.y;
    position.z += m.z;
    // 这一步实际发生的竖直位移：> 0 说明角色是被地形顶着往上走（贴着上坡滑行），而不是往下落
    lastMoveY = m.y;
    // 被东西顶住时把下落速度收敛到实际位移。否则贴着树干、斜坡「悬着」时重力会一直累积到 -42 m/s，
    // 一落地就被判成几十米的高空坠落（在倒下的树干上走一步会扣 48 点血）。
    // 收敛值不允许为正：角色控制器把角色从穿插里往上推的那点位移不能变成向上的速度，
    // 否则站在坡上会被判成「正在上升」，状态在 ground / air 之间来回跳。
    if (dt > 1e-5 && desired.y < -1e-4 && m.y > desired.y * 0.5) {
      velocity.y = Math.max(velocity.y, Math.min(0, m.y / dt));
    }
    grounded = probeGround();
    body.setNextKinematicTranslation({ x: position.x, y: position.y + CENTER_OFFSET, z: position.z });
  }

  /**
   * 落地判定。
   *
   * Rapier 的 computedGrounded() 把 89° 以内的任何接触都算作地面，贴着崖壁下滑时角色会被当成
   * 「站着」；而高度场的射线在贴近地面时会漏格（见 physics.ts 的 terrainRay）。
   * 所以两者结合：先要求角色控制器这一步确实碰到了东西，再用向下的小球形状投射
   * （和角色控制器用的是同一种查询，对高度场可靠）检查脚下接触面的法线是否足够朝上。
   */
  function probeGround(): boolean {
    probePos.x = position.x;
    probePos.y = position.y + PLAYER.radius - 0.25;
    probePos.z = position.z;
    const hit = world.castShape(probePos, probeRot, probeVel, probeBall, 0.3, false, undefined, undefined, collider);
    if (!hit || hit.normal1.y <= GROUND_COS) return false;
    // 角色控制器只有在这一步真的往下撞到东西时才会报告 grounded；站着不动（竖直位移为 0）时它什么都不撞，
    // 报告 false——那不代表角色悬空。所以只有在这一步确实往下推、它却说没撞到东西时，才判定为悬空。
    return kcc.computedGrounded() || desired.y > -1e-4;
  }

  function surfaceNow(): Surface {
    if (waterHeightAt(position.x, position.z) > position.y + 0.05) return 'water';
    const n = kcc.numComputedCollisions();
    for (let i = 0; i < n; i++) {
      const c = kcc.computedCollision(i);
      if (c && c.normal1.y > 0.7) {
        const parent = c.collider?.parent();
        if (parent && parent.isDynamic()) return 'wood';
      }
    }
    const b = biomeAt(position.x, position.z);
    if (b.rock > 0.5) return 'stone';
    if (b.sand > 0.5) return 'sand';
    return 'grass';
  }

  function useStamina(amount: number): boolean {
    if (exhausted) return false;
    stamina -= amount;
    staminaDelay = PLAYER.staminaRegenDelay;
    if (stamina <= 0) {
      stamina = 0;
      exhausted = true;
      emit('exhausted');
      return false;
    }
    return true;
  }

  function startAttack(): void {
    attackT = 0;
    swingId++;
    if (comboTimer <= 0) combo = 0;
    attackDir.set(Math.sin(yaw), 0, Math.cos(yaw));
    if (equipment === 'torch') torchCooldown = 0.55;
    emit('swing');
  }

  function tryClimb(fx: number, fz: number): boolean {
    if (exhausted || stamina < 6 || mantleCd > 0) return false;
    const oy = position.y + 1.0;
    const hit = physics.raycast(position.x, oy, position.z, fx, 0, fz, 0.85, collider);
    if (!hit) return false;
    if (Math.abs(hit.ny) > 0.42) return false;
    if (!physics.isClimbable(hit.collider)) return false;
    const px = position.x + fx * hit.toi;
    const pz = position.z + fz * hit.toi;
    // 水平射线打到的若正好是地形高度场，就是岩壁：受「可攀爬」标记约束；建筑与树干一律可爬
    const onTerrain = Math.abs(heightAt(px, pz) - oy) < 0.7;
    if (onTerrain && biomeAt(px, pz).climbable < 0.5) return false;
    climbNormal.set(hit.nx, 0, hit.nz).normalize();
    wallDist = hit.toi;
    wallNy = hit.ny;
    state = 'climb';
    velocity.set(0, 0, 0);
    yaw = Math.atan2(-climbNormal.x, -climbNormal.z);
    slipTimer = 2 + Math.random() * 2;
    emit('climb-start');
    return true;
  }

  /**
   * 翻上平台。胸口高度的射线已经打不到岩壁时调用：往前上方探一条竖直射线找平台面，
   * 按平台实际高出脚底的高度给一个刚好够得着的上抛速度。
   * （固定速度翻不上去：胸口射线在脚底上方 1.0 m，而 6.2 m/s 只能把脚底抬高 0.8 m。）
   */
  function tryMantle(nx: number, nz: number): boolean {
    const ahead = PLAYER.radius + 0.5;
    const oy = position.y + 1.75;
    const top = physics.raycast(position.x - nx * ahead, oy, position.z - nz * ahead, 0, -1, 0, 1.75, collider);
    if (!top || top.ny < 0.7) return false;
    const rise = oy - top.toi - position.y;
    if (rise > 1.55) return false;
    state = 'air';
    velocity.set(-nx * 3.4, Math.sqrt(2 * PLAYER.gravity * (Math.max(0.2, rise) + 0.4)), -nz * 3.4);
    airTime = 0.2;
    peakFall = 0;
    mantleCd = 0.5;
    mantleT = 0.75;
    emit('mantle');
    return true;
  }

  const handle: PlayerHandle = {
    position,
    velocity,
    get yaw() {
      return yaw;
    },
    get state() {
      return state;
    },
    get anim() {
      return anim;
    },
    get hp() {
      return hp;
    },
    get stamina() {
      return stamina;
    },
    get exhausted() {
      return exhausted;
    },
    get equipment() {
      return equipment;
    },
    get attackActive() {
      return attackT >= 0 && equipment === 'sword' && attackT / ATTACK_TIME > 0.24 && attackT / ATTACK_TIME < 0.56;
    },
    get swingActive() {
      return attackT >= 0 && attackT / ATTACK_TIME > 0.24 && attackT / ATTACK_TIME < 0.6;
    },
    get swingId() {
      return swingId;
    },
    get attackCombo() {
      return combo;
    },
    attackDir,
    character,
    collider,
    get surface() {
      return surfaceNow();
    },
    distance: 0,
    get lastCause() {
      return lastCause;
    },

    update(dt: number, input: InputState, camYaw: number, rain: number) {
      const active = !frozen && state !== 'dead';
      const mx = active ? input.moveX : 0;
      const mz = active ? input.moveZ : 0;
      const moving = mx !== 0 || mz !== 0;
      // 相机朝向 → 水平前方（指南针约定：0 = 朝北 -z，顺时针为正）
      const fwdX = Math.sin(camYaw);
      const fwdZ = -Math.cos(camYaw);
      const rightX = Math.cos(camYaw);
      const rightZ = Math.sin(camYaw);
      let dirX = fwdX * mz + rightX * mx;
      let dirZ = fwdZ * mz + rightZ * mx;
      const dl = Math.hypot(dirX, dirZ);
      if (dl > 1e-4) {
        dirX /= dl;
        dirZ /= dl;
      }
      const jumpPressed = active && input.jumpPressed;
      const jumpHeld = active && input.jumpHeld;
      if (jumpPressed) jumpBuffer = 0.14;
      else jumpBuffer -= dt;
      if (active && input.equipPressed) handle.setEquipment(equipment === 'sword' ? 'torch' : 'sword');
      torchCooldown -= dt;
      if (!active || (state !== 'ground' && state !== 'air')) {
        attackQueued = false;
      } else {
        if (input.attackPressed) attackQueued = true;
        if (attackQueued && attackT < 0 && torchCooldown <= 0) {
          attackQueued = false;
          startAttack();
        }
      }

      invuln -= dt;
      mantleCd -= dt;
      if (mantleT > 0) mantleT -= dt;
      sinceHurt += dt;
      if (sinceHurt > 7 && hp < PLAYER.hpMax && state !== 'dead') hp = Math.min(PLAYER.hpMax, hp + 1.6 * dt);
      if (interactT > 0) interactT -= dt;

      // 攻击计时
      if (attackT >= 0) {
        attackT += dt;
        if (attackT >= ATTACK_TIME) {
          attackT = -1;
          comboTimer = COMBO_WINDOW;
          combo = (combo + 1) % 3;
        }
      } else if (comboTimer > 0) {
        comboTimer -= dt;
        if (comboTimer <= 0) combo = 0;
      }

      const waterY = waterHeightAt(position.x, position.z);
      const depth = waterY === -Infinity ? 0 : waterY - position.y;

      switch (state) {
        case 'ground':
        case 'air': {
          // 进入游泳
          if (depth > 1.15) {
            state = 'swim';
            velocity.y *= 0.3;
            emit('splash', Math.min(1, Math.abs(velocity.y) / 8 + 0.3));
            break;
          }
          const onGround = state === 'ground';
          const wading = depth > 0.35;
          let speed: number = PLAYER.walkSpeed;
          let sprinting = false;
          if (moving && input.sprint && !exhausted && !wading && attackT < 0) {
            speed = PLAYER.runSpeed;
            sprinting = true;
            useStamina(PLAYER.sprintDrain * dt);
          }
          if (wading) speed *= 0.62;
          if (attackT >= 0) speed *= 0.35;
          const targetVX = dirX * speed * (moving ? 1 : 0);
          const targetVZ = dirZ * speed * (moving ? 1 : 0);
          const accel = onGround ? (moving ? 30 : 36) : 9;
          velocity.x = moveToward(velocity.x, targetVX, accel * dt);
          velocity.z = moveToward(velocity.z, targetVZ, accel * dt);
          if (moving) yaw = dampAngle(yaw, Math.atan2(dirX, dirZ), onGround ? 14 : 6, dt);

          // 跳跃：土狼时间 + 输入缓冲 + 可变高度
          if (onGround) {
            coyote = 0.12;
            if (velocity.y < 0) velocity.y = -2;
          } else {
            coyote -= dt;
            velocity.y -= PLAYER.gravity * dt;
            if (velocity.y < -42) velocity.y = -42;
            if (!jumpHeld && jumpHeldLast && velocity.y > 3) velocity.y *= 0.55;
          }
          if (jumpBuffer > 0 && coyote > 0) {
            velocity.y = PLAYER.jumpSpeed;
            state = 'air';
            coyote = 0;
            jumpBuffer = 0;
            airTime = 0;
            peakFall = 0;
            emit('jump');
          } else if (jumpPressed && !onGround && airTime > 0.12) {
            // 空中再按跳跃：展开滑翔伞
            if (!exhausted && stamina > 3) {
              state = 'glide';
              velocity.y = Math.max(velocity.y, -3.5);
              emit('glider-open');
            }
          } else if (moving && !onGround && tryClimb(dirX, dirZ)) {
            break;
          } else if (onGround && moving && input.sprint === false && mz > 0 && tryClimb(dirX, dirZ)) {
            break;
          }

          kcc.enableSnapToGround(onGround && velocity.y <= 0 ? 0.35 : 0);
          move(dt);

          if (grounded && velocity.y <= 0.01) {
            if (state === 'air') {
              const impact = peakFall;
              if (impact > 5) emit('land', impact);
              if (impact > 27 && depth < 0.4) handle.damage((impact - 27) * 3.2, '从高处坠落');
            }
            state = 'ground';
            airTime = 0;
            peakFall = 0;
            if (moving) {
              const d = Math.hypot(velocity.x, velocity.z) * dt;
              handle.distance += d;
              stepDist += d;
              const stride = sprinting ? 2.5 : 1.9;
              if (stepDist > stride) {
                stepDist = 0;
                emit('step');
              }
            }
          } else {
            if (state === 'ground') {
              state = 'air';
              airTime = 0;
              peakFall = 0;
            }
            airTime += dt;
            if (-velocity.y > peakFall) peakFall = -velocity.y;
            if (peakFall > 24 && airTime > 0.3 && Math.floor(airTime * 2) !== Math.floor((airTime - dt) * 2)) emit('fall', peakFall);
          }
          break;
        }

        case 'glide': {
          // 转向：朝输入方向缓慢转弯；无输入时保持航向
          if (moving) yaw = dampAngle(yaw, Math.atan2(dirX, dirZ), 2.2, dt);
          const fx = Math.sin(yaw);
          const fz = Math.cos(yaw);
          const air = moving ? PLAYER.glideSpeed : PLAYER.glideSpeed * 0.72;
          wind.sample(position.x, position.z, windSample);
          const targetVX = fx * air + windSample.x * windSample.strength * 0.85;
          const targetVZ = fz * air + windSample.z * windSample.strength * 0.85;
          velocity.x = damp(velocity.x, targetVX, 2.4, dt);
          velocity.z = damp(velocity.z, targetVZ, 2.4, dt);
          const lift = wind.updraftAt(position.x, position.y, position.z);
          velocity.y = damp(velocity.y, -PLAYER.glideSink + lift, lift > 0.5 ? 2.2 : 3.2, dt);
          if (!useStamina(PLAYER.glideDrain * dt) || jumpPressed) {
            state = 'air';
            airTime = 0.2;
            peakFall = 0;
            emit('glider-close');
            break;
          }
          if (depth > 1.15) {
            state = 'swim';
            emit('glider-close');
            emit('splash', 0.6);
            break;
          }
          kcc.enableSnapToGround(0);
          move(dt);
          // 只有真的往下落、踩到地面上才算落地。贴着上坡滑行时角色是被地形顶着往上走的
          // （lastMoveY > 0），这时收伞会让「跑上坡起跳开伞」立刻失效——风之试炼的热气流
          // 就在崖脚的上坡上，必须能贴着坡面把伞撑开。
          if (grounded && lastMoveY <= 0.0005) {
            state = 'ground';
            emit('glider-close');
            emit('land', 3);
          } else if (moving && tryClimb(dirX, dirZ)) {
            emit('glider-close');
          }
          break;
        }

        case 'climb': {
          const up = mz;
          const side = mx;
          // 壁面坐标系：法线 n，向上切线 u，横向切线 r
          const nx = climbNormal.x;
          const nz = climbNormal.z;
          const rx = -nz;
          const rz = nx;
          const speed = PLAYER.climbSpeed * (rain > 0.4 ? 0.8 : 1);
          velocity.x = rx * side * speed * 0.85 - nx * 0.6;
          velocity.z = rz * side * speed * 0.85 - nz * 0.6;
          velocity.y = up * speed;
          if (up !== 0 || side !== 0) climbPhase += dt * 7;
          // 只有在移动时才消耗体力：挂在墙上不动不耗体力，但也不会恢复（要回到地面或平台上才能恢复）
          if ((up !== 0 || side !== 0) && !useStamina((rain > 0.4 ? PLAYER.climbWetDrain : PLAYER.climbDrain) * dt)) {
            state = 'air';
            velocity.set(nx * 1.5, 0, nz * 1.5);
            airTime = 0.2;
            peakFall = 0;
            break;
          }
          // 雨天打滑
          if (rain > 0.5) {
            slipTimer -= dt;
            if (slipTimer <= 0) {
              slipTimer = 2 + Math.random() * 2.5;
              position.y -= 0.7;
              emit('fall', 2);
            }
          }
          if (jumpPressed) {
            state = 'air';
            velocity.set(nx * 4.2, 6.4, nz * 4.2);
            yaw = Math.atan2(nx, nz);
            airTime = 0.2;
            peakFall = 0;
            emit('jump');
            break;
          }
          kcc.enableSnapToGround(0);
          move(dt);
          // 重新贴合岩壁
          const hit = physics.raycast(position.x, position.y + 1.0, position.z, -nx, 0, -nz, 1.5, collider);
          if (hit && Math.abs(hit.ny) < 0.5) {
            climbNormal.set(hit.nx, 0, hit.nz).normalize();
            const dist = hit.toi;
            wallDist = dist;
            wallNy = hit.ny;
            const want = PLAYER.radius + 0.12;
            position.x += -nx * (dist - want);
            position.z += -nz * (dist - want);
            yaw = dampAngle(yaw, Math.atan2(-climbNormal.x, -climbNormal.z), 12, dt);
            body.setNextKinematicTranslation({ x: position.x, y: position.y + CENTER_OFFSET, z: position.z });
          } else if (up > 0 && tryMantle(nx, nz)) {
            // 爬到顶：翻上平台（速度与状态已经在 tryMantle 里设好）
          } else {
            state = 'air';
            airTime = 0.2;
            peakFall = 0;
          }
          if (grounded && up < 0) {
            state = 'ground';
            emit('land', 2);
          }
          if (depth > 1.15) state = 'swim';
          break;
        }

        case 'swim': {
          const speed = PLAYER.swimSpeed;
          velocity.x = damp(velocity.x, dirX * speed * (moving ? 1 : 0), 4, dt);
          velocity.z = damp(velocity.z, dirZ * speed * (moving ? 1 : 0), 4, dt);
          const cur = currentAt(position.x, position.z);
          if (cur) {
            velocity.x += cur.x * dt * 1.6;
            velocity.z += cur.z * dt * 1.6;
          }
          if (moving) yaw = dampAngle(yaw, Math.atan2(dirX, dirZ), 6, dt);
          swimPhase += dt * (moving ? 4.6 : 2.2);
          // 浮力：把身体稳定在水面下
          const targetY = waterY - 1.08 + Math.sin(swimPhase * 0.5) * 0.04;
          velocity.y = damp(velocity.y, (targetY - position.y) * 6, 8, dt);
          const drain = (moving ? PLAYER.swimDrain : 3) * dt;
          if (!useStamina(drain)) {
            hp -= 13 * dt;
            sinceHurt = 0;
            if (hp <= 0) {
              hp = 0;
              deathCause = '在水中力竭';
              lastCause = deathCause;
              state = 'dead';
              emit('death');
              break;
            }
            if (Math.floor(swimPhase * 0.5) !== Math.floor((swimPhase - dt * 4.6) * 0.5)) emit('drown');
          }
          if (moving && Math.floor(swimPhase / Math.PI) !== Math.floor((swimPhase - dt * 4.6) / Math.PI)) emit('swim-stroke');
          kcc.enableSnapToGround(0);
          move(dt);
          if (depth < 0.95) {
            state = 'ground';
            velocity.y = 0;
          }
          break;
        }

        case 'dead': {
          velocity.x = damp(velocity.x, 0, 6, dt);
          velocity.z = damp(velocity.z, 0, 6, dt);
          velocity.y -= PLAYER.gravity * dt;
          if (velocity.y < -30) velocity.y = -30;
          kcc.enableSnapToGround(0.3);
          move(dt);
          if (grounded) velocity.y = -1;
          break;
        }
      }

      // 体力恢复
      if (staminaDelay > 0) staminaDelay -= dt;
      else if (stamina < PLAYER.staminaMax) {
        const rate = state === 'swim' ? 0 : state === 'climb' || state === 'glide' ? 0 : PLAYER.staminaRegen;
        stamina = Math.min(PLAYER.staminaMax, stamina + rate * dt);
      }
      if (exhausted && stamina > 28) exhausted = false;

      // 世界边界
      const lim = PLAY_RADIUS;
      if (Math.abs(position.x) > lim) {
        position.x = clamp(position.x, -lim, lim);
        velocity.x = 0;
      }
      if (Math.abs(position.z) > lim) {
        position.z = clamp(position.z, -lim, lim);
        velocity.z = 0;
      }
      if (position.y < -40) {
        position.y = heightAt(position.x, position.z) + 1;
        velocity.set(0, 0, 0);
      }

      // 动画状态
      if (state === 'dead') anim = 'dead';
      else if (attackT >= 0) anim = 'attack';
      else if (interactT > 0) anim = 'interact';
      else if (state === 'climb') anim = 'climb';
      else if (state === 'swim') anim = 'swim';
      else if (state === 'glide') anim = 'glide';
      else if (state === 'air') anim = velocity.y > 1.5 ? 'jump' : 'fall';
      else {
        const sp = Math.hypot(velocity.x, velocity.z);
        anim = sp < 0.4 ? 'idle' : sp > PLAYER.walkSpeed + 0.9 ? 'run' : 'walk';
      }

      // 入水水花
      const inWater = depth > 0.25;
      if (inWater && !wasInWater && state !== 'swim') emit('splash', Math.min(1, 0.3 + Math.abs(velocity.y) / 10));
      wasInWater = inWater;

      // 同步角色模型
      const swim = state === 'swim';
      character.root.position.set(position.x, position.y + (swim ? 1.05 : 0), position.z);
      character.root.rotation.y = yaw;
      character.setGlider(state === 'glide' ? 1 : 0);
      character.update(dt, {
        state: anim,
        grounded: state === 'ground',
        speed: Math.hypot(velocity.x, velocity.z),
        time: U.time.value,
        attackT: attackT >= 0 ? attackT / ATTACK_TIME : 0,
        combo,
        phase: state === 'climb' ? climbPhase : swimPhase,
        vy: velocity.y,
        exhausted: exhausted && state !== 'glide',
        mantle: mantleT > 0,
        wallDist: state === 'climb' ? wallDist : undefined,
        wallNy: state === 'climb' ? wallNy : undefined,
        groundAt: heightAt,
      });
      jumpHeldLast = jumpHeld;
      void tmp;
    },

    teleport(x: number, y: number, z: number, newYaw?: number) {
      position.set(x, y, z);
      velocity.set(0, 0, 0);
      if (newYaw !== undefined) yaw = newYaw;
      state = 'air';
      airTime = 0;
      peakFall = 0;
      body.setTranslation({ x, y: y + CENTER_OFFSET, z }, true);
      body.setNextKinematicTranslation({ x, y: y + CENTER_OFFSET, z });
    },

    damage(amount: number, cause: string, knockX = 0, knockZ = 0) {
      if (state === 'dead' || invuln > 0 || frozen) return;
      hp -= amount;
      sinceHurt = 0;
      invuln = 0.85;
      lastCause = cause;
      character.setFlash(1);
      // 只有被敌人打中（带击退）才把角色从墙上/伞上打下来并挑起。
      // 火焰、坠落这类环境伤害不该让人在火里一跳一跳的，也不该打断滑翔——
      // 站在火里被顶起来的话，「点着草→跑过去→起跳开伞」就永远做不出来。
      const knocked = knockX !== 0 || knockZ !== 0;
      if (knocked && (state === 'climb' || state === 'glide')) state = 'air';
      velocity.x += knockX;
      velocity.z += knockZ;
      if (knocked && state !== 'swim') velocity.y = Math.max(velocity.y, 3.2);
      emit('hurt', amount);
      if (hp <= 0) {
        hp = 0;
        deathCause = cause;
        state = 'dead';
        emit('death');
      }
    },

    heal(amount: number) {
      hp = Math.min(PLAYER.hpMax, hp + amount);
    },

    revive() {
      hp = PLAYER.hpMax;
      stamina = PLAYER.staminaMax;
      exhausted = false;
      invuln = 1.5;
      attackT = -1;
      attackQueued = false;
      torchCooldown = 0;
      combo = 0;
      comboTimer = 0;
    },

    setEquipment(kind: EquipmentKind) {
      if (equipment !== kind) attackQueued = false;
      equipment = kind;
      character.setEquipment(kind);
    },

    clearQueuedAttack() {
      attackQueued = false;
    },

    playInteract() {
      interactT = 0.45;
    },

    setFrozen(v: boolean) {
      frozen = v;
    },

    dispose() {
      character.dispose();
      world.removeCharacterController(kcc);
      world.removeRigidBody(body);
    },
  };

  handle.setEquipment('sword');
  character.setTorchLit(true);
  return handle;
}
