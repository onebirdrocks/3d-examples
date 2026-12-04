import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { GRID_N, WORLD_SIZE } from '../config';
import { faceNormalAt, heightAt, heights } from '../world/terrain';

/**
 * 物理世界（Rapier）：地形高度场、静态碰撞体、可推动的岩石与倒下的树干。
 * 玩家用运动学胶囊 + 角色控制器移动，所以能推得动岩石、踩得上树干。
 * 水对物体的作用（浮力、水流）在这里按浸没比例逐帧施加。
 */

export interface RayHit {
  toi: number;
  nx: number;
  ny: number;
  nz: number;
  collider: RAPIER.Collider;
}

export interface DynamicBody {
  body: RAPIER.RigidBody;
  mesh: THREE.Object3D;
  kind: 'boulder' | 'trunk';
  /** 包围半径（浮力与压力板检测用） */
  radius: number;
  /** 浮力系数：>1 漂浮，<1 下沉 */
  buoyancy: number;
  /** 树干沿本地 Y 轴的半长 */
  halfLength: number;
  inWater: boolean;
  /** 撞击回调（落地、撞到别的东西），参数是速度变化量 m/s */
  onImpact: ((speed: number) => void) | null;
  lastSpeed: number;
}

export interface FluidInfo {
  waterY: number;
  currentX: number;
  currentZ: number;
}

export interface KinematicBox {
  body: RAPIER.RigidBody;
  collider: RAPIER.Collider;
}

export interface PhysicsHandle {
  R: typeof RAPIER;
  world: RAPIER.World;
  bodies: DynamicBody[];
  /** 提供某点的水面与水流；返回 null 表示没有水。 */
  setFluid(fn: (x: number, z: number) => FluidInfo | null): void;
  step(dt: number): void;
  sync(): void;
  raycast(ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, maxDist: number, exclude?: RAPIER.Collider): RayHit | null;
  addBoulder(x: number, y: number, z: number, radius: number, mesh: THREE.Object3D, mass: number): DynamicBody;
  addTrunk(x: number, y: number, z: number, halfLength: number, radius: number, mesh: THREE.Object3D, mass: number, rotation: THREE.Quaternion): DynamicBody;
  addStaticBox(cx: number, cy: number, cz: number, hx: number, hy: number, hz: number, yaw?: number): RAPIER.Collider;
  addStaticCylinder(x: number, y: number, z: number, halfH: number, r: number): RAPIER.Collider;
  addKinematicBox(cx: number, cy: number, cz: number, hx: number, hy: number, hz: number, yaw?: number): KinematicBox;
  /** 移除一个静态碰撞体（机关门打开、荆棘烧尽后）。 */
  removeCollider(collider: RAPIER.Collider): void;
  /** 标记碰撞体是否可以被攀爬（光滑的神庙/遗迹围墙不可爬）。 */
  setClimbable(collider: RAPIER.Collider, climbable: boolean): void;
  isClimbable(collider: RAPIER.Collider): boolean;
  remove(b: DynamicBody): void;
  readonly bodyCount: number;
  readonly activeCount: number;
  /** 用射线核对高度场与 heightAt() 的最大偏差（米），并统计射线漏检的比例。 */
  verifyHeightfield(): { max: number; misses: number; samples: number };
  dispose(): void;
}

const GRAVITY = 20;

export async function createPhysics(): Promise<PhysicsHandle> {
  await RAPIER.init();
  const world = new RAPIER.World({ x: 0, y: -GRAVITY, z: 0 });
  world.timestep = 1 / 60;

  // 地形高度场：Rapier 需要列主序（行 = z，列 = x）
  const N = GRID_N;
  const hf = new Float32Array(N * N);
  for (let iz = 0; iz < N; iz++) {
    for (let ix = 0; ix < N; ix++) hf[ix * N + iz] = heights[iz * N + ix];
  }
  const terrainDesc = RAPIER.ColliderDesc.heightfield(N - 1, N - 1, hf, { x: WORLD_SIZE, y: 1, z: WORLD_SIZE }).setFriction(0.9);
  const terrainCollider = world.createCollider(terrainDesc);

  const bodies: DynamicBody[] = [];
  const noClimb = new Set<number>();
  let fluid: ((x: number, z: number) => FluidInfo | null) | null = null;
  let activeCount = 0;

  const ray = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: -1, z: 0 });
  const tmpV = new THREE.Vector3();
  const tmpQ = new THREE.Quaternion();
  const axis = new THREE.Vector3();
  const hitNormal = new THREE.Vector3();

  /**
   * 射线与地形的解析求交。
   *
   * Rapier 0.12 的高度场射线会漏格：射线贴近地面或接近轴对齐时，整格三角形会被跳过。
   * 离线实测（同一套高度数据）：出生点、草甸等位置的垂直射线完全打不到地形，
   * 而同一位置的形状投射（角色控制器用的就是它）全部正常。所以这里用 heightAt() 步进求交，
   * 命中点一定落在三角形表面上，法线取所在三角面的精确法线。
   */
  function terrainRay(ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, maxDist: number): RayHit | null {
    const len = Math.hypot(dx, dy, dz);
    if (len < 1e-9 || maxDist <= 0) return null;
    dx /= len;
    dy /= len;
    dz /= len;
    let d = oy - heightAt(ox, oz);
    if (d <= 0) return null; // 起点在地面以下：交给 Rapier
    let t = 0;
    while (t < maxDist) {
      // 离地越高步子越大；贴近地面时用 0.15 m 的小步，避免跨过窄山脊
      const t1 = Math.min(maxDist, t + Math.min(0.5, Math.max(0.15, d * 0.35)));
      const d1 = oy + dy * t1 - heightAt(ox + dx * t1, oz + dz * t1);
      if (d1 < 0) {
        // 在 [t, t1] 内二分出穿越点
        let lo = t;
        let hi = t1;
        for (let i = 0; i < 12; i++) {
          const mid = (lo + hi) * 0.5;
          if (oy + dy * mid - heightAt(ox + dx * mid, oz + dz * mid) < 0) hi = mid;
          else lo = mid;
        }
        faceNormalAt(ox + dx * hi, oz + dz * hi, hitNormal);
        return { toi: hi, nx: hitNormal.x, ny: hitNormal.y, nz: hitNormal.z, collider: terrainCollider };
      }
      t = t1;
      d = d1;
    }
    return null;
  }

  function applyFluid(b: DynamicBody, dt: number): void {
    const rb = b.body;
    const t = rb.translation();
    const samples = b.kind === 'trunk' ? [-0.36, 0, 0.36] : [0];
    const rot = rb.rotation();
    tmpQ.set(rot.x, rot.y, rot.z, rot.w);
    let any = false;
    for (let i = 0; i < samples.length; i++) {
      let px = t.x;
      let py = t.y;
      let pz = t.z;
      if (samples[i] !== 0) {
        axis.set(0, samples[i] * b.halfLength * 2, 0).applyQuaternion(tmpQ);
        px += axis.x;
        py += axis.y;
        pz += axis.z;
      }
      const f = fluid ? fluid(px, pz) : null;
      if (!f) continue;
      const sub = Math.max(0, Math.min(1, (f.waterY - py + b.radius) / (2 * b.radius)));
      if (sub <= 0) continue;
      any = true;
      const mass = rb.mass();
      const v = rb.linvel();
      const k = mass / samples.length;
      const up = k * GRAVITY * b.buoyancy * sub * dt;
      const drag = 1.6 * sub * dt;
      const ix = (f.currentX - v.x) * k * drag;
      const iz = (f.currentZ - v.z) * k * drag;
      const iy = up - v.y * k * drag * 1.4;
      if (samples[i] === 0) rb.applyImpulse({ x: ix, y: iy, z: iz }, true);
      else rb.applyImpulseAtPoint({ x: ix, y: iy, z: iz }, { x: px, y: py, z: pz }, true);
    }
    b.inWater = any;
  }

  function stepOnce(): void {
    const dt = world.timestep;
    for (let i = 0; i < bodies.length; i++) applyFluid(bodies[i], dt);
    world.step();
    for (let i = 0; i < bodies.length; i++) {
      const b = bodies[i];
      const v = b.body.linvel();
      const speed = Math.hypot(v.x, v.y, v.z);
      if (b.onImpact && b.lastSpeed - speed > 3.2) b.onImpact(b.lastSpeed - speed);
      b.lastSpeed = speed;
    }
  }

  return {
    R: RAPIER,
    world,
    bodies,
    setFluid(fn) {
      fluid = fn;
    },
    step(dt: number) {
      // 每帧至少推进一次（角色控制器依赖最新的查询结构），帧率低时拆成多个子步
      const clamped = Math.min(dt, 0.1);
      const sub = clamped > 1 / 28 ? 3 : clamped > 1 / 45 ? 2 : 1;
      const h = clamped / sub;
      world.timestep = h;
      for (let s = 0; s < sub; s++) stepOnce();
      let active = 0;
      for (let i = 0; i < bodies.length; i++) if (!bodies[i].body.isSleeping()) active++;
      activeCount = active;
    },
    sync() {
      for (let i = 0; i < bodies.length; i++) {
        const b = bodies[i];
        const t = b.body.translation();
        const r = b.body.rotation();
        b.mesh.position.set(t.x, t.y, t.z);
        b.mesh.quaternion.set(r.x, r.y, r.z, r.w);
      }
    },
    raycast(ox, oy, oz, dx, dy, dz, maxDist, exclude) {
      ray.origin.x = ox;
      ray.origin.y = oy;
      ray.origin.z = oz;
      ray.dir.x = dx;
      ray.dir.y = dy;
      ray.dir.z = dz;
      const hit = world.castRayAndGetNormal(ray, maxDist, true, undefined, undefined, exclude);
      // 地形用解析求交兜底（Rapier 的高度场射线会漏格），取两者中较近的命中
      const ground = terrainRay(ox, oy, oz, dx, dy, dz, hit ? Math.min(maxDist, hit.toi) : maxDist);
      if (ground) return ground;
      if (!hit) return null;
      return { toi: hit.toi, nx: hit.normal.x, ny: hit.normal.y, nz: hit.normal.z, collider: hit.collider };
    },
    addBoulder(x, y, z, radius, mesh, mass) {
      // 岩石出生时在休眠：放在坡上也不会自己滚走，被角色推动或被别的东西撞到才醒来
      const rb = world.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic().setTranslation(x, y, z).setLinearDamping(0.12).setAngularDamping(0.55).setCcdEnabled(true).setSleeping(true),
      );
      const volume = (4 / 3) * Math.PI * radius ** 3;
      const col = world.createCollider(RAPIER.ColliderDesc.ball(radius).setDensity(mass / volume).setFriction(0.85).setRestitution(0.08), rb);
      // 岩石不可攀爬：否则角色一撞上去就会贴上去往上爬、翻到石头顶上走过去，根本推不动
      noClimb.add(col.handle);
      const b: DynamicBody = { body: rb, mesh, kind: 'boulder', radius, buoyancy: 0.5, halfLength: 0, inWater: false, onImpact: null, lastSpeed: 0 };
      bodies.push(b);
      return b;
    },
    addTrunk(x, y, z, halfLength, radius, mesh, mass, rotation) {
      const q = rotation;
      const rb = world.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic()
          .setTranslation(x, y, z)
          .setRotation({ x: q.x, y: q.y, z: q.z, w: q.w })
          .setLinearDamping(0.2)
          // 树干要能当桥走：滚动阻尼给足，否则角色踩在圆木偏一侧时，重量会把圆木压得滚走
          .setAngularDamping(6)
          .setCcdEnabled(true),
      );
      const volume = Math.PI * radius * radius * halfLength * 2;
      world.createCollider(RAPIER.ColliderDesc.cylinder(halfLength, radius).setDensity(mass / volume).setFriction(1.3).setRestitution(0.02), rb);
      const b: DynamicBody = {
        body: rb,
        mesh,
        kind: 'trunk',
        radius,
        buoyancy: 1.75,
        halfLength,
        inWater: false,
        onImpact: null,
        lastSpeed: 0,
      };
      bodies.push(b);
      return b;
    },
    addStaticBox(cx, cy, cz, hx, hy, hz, yaw = 0) {
      const desc = RAPIER.ColliderDesc.cuboid(hx, hy, hz).setTranslation(cx, cy, cz).setFriction(0.8);
      if (yaw !== 0) {
        const q = new THREE.Quaternion().setFromAxisAngle(THREE.Object3D.DEFAULT_UP, yaw);
        desc.setRotation({ x: q.x, y: q.y, z: q.z, w: q.w });
      }
      return world.createCollider(desc);
    },
    addStaticCylinder(x, y, z, halfH, r) {
      return world.createCollider(RAPIER.ColliderDesc.cylinder(halfH, r).setTranslation(x, y, z).setFriction(0.8));
    },
    addKinematicBox(cx, cy, cz, hx, hy, hz, yaw = 0) {
      const desc = RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(cx, cy, cz);
      if (yaw !== 0) {
        desc.setRotation({ x: 0, y: Math.sin(yaw / 2), z: 0, w: Math.cos(yaw / 2) });
      }
      const body = world.createRigidBody(desc);
      const collider = world.createCollider(RAPIER.ColliderDesc.cuboid(hx, hy, hz).setFriction(0.8), body);
      return { body, collider };
    },
    removeCollider(collider) {
      noClimb.delete(collider.handle);
      world.removeCollider(collider, true);
    },
    setClimbable(collider, climbable) {
      if (climbable) noClimb.delete(collider.handle);
      else noClimb.add(collider.handle);
    },
    isClimbable(collider) {
      return !noClimb.has(collider.handle);
    },
    remove(b) {
      const i = bodies.indexOf(b);
      if (i >= 0) bodies.splice(i, 1);
      for (let c = 0; c < b.body.numColliders(); c++) noClimb.delete(b.body.collider(c).handle);
      world.removeRigidBody(b.body);
    },
    get bodyCount() {
      return world.bodies.len() + world.colliders.len();
    },
    get activeCount() {
      return activeCount;
    },
    verifyHeightfield() {
      // 只与地形碰撞体求交（树、墙、神庙都是另外的碰撞体）。
      // 高度场的射线会漏格，所以用三个略微倾斜的方向依次尝试，并如实统计漏检数。
      const onlyTerrain = (c: RAPIER.Collider): boolean => c.handle === terrainCollider.handle;
      const tilts = [0.021, -0.017, 0.013];
      let max = 0;
      let misses = 0;
      let worst = { x: 0, z: 0 };
      for (let i = 0; i < 4000; i++) {
        const x = -450 + ((i * 97) % 900) + ((i * 13) % 7) * 0.13;
        const z = -450 + ((i * 53) % 900) + ((i * 29) % 5) * 0.17;
        let found = false;
        for (let k = 0; k < tilts.length && !found; k++) {
          const inv = 1 / Math.hypot(tilts[k], 1, tilts[k] * 0.9);
          ray.origin.x = x;
          ray.origin.y = 600;
          ray.origin.z = z;
          ray.dir.x = tilts[k] * inv;
          ray.dir.y = -inv;
          ray.dir.z = tilts[k] * 0.9 * inv;
          const hit = world.castRay(ray, 1000, true, undefined, undefined, undefined, undefined, onlyTerrain);
          if (!hit) continue;
          found = true;
          const px = x + ray.dir.x * hit.toi;
          const pz = z + ray.dir.z * hit.toi;
          const dev = Math.abs(600 + ray.dir.y * hit.toi - heightAt(px, pz));
          if (dev > max) {
            max = dev;
            worst = { x: px, z: pz };
          }
        }
        if (!found) misses++;
      }
      void tmpV;
      if (max > 0.5) console.warn(`[wildlands] 物理高度场与 heightAt() 最大偏差 ${max.toFixed(2)} m @ (${worst.x.toFixed(1)}, ${worst.z.toFixed(1)})`);
      if (misses > 40) console.warn(`[wildlands] 高度场射线漏检 ${misses}/4000（Rapier 高度场射线的已知问题，运行时已用解析求交兜底）`);
      return { max, misses, samples: 4000 };
    },
    dispose() {
      world.free();
      bodies.length = 0;
    },
  };
}
