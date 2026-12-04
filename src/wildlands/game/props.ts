import type RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { EARTH_TRIAL, LANDMARK, PRESSURE_PLATES, WATER_TRIAL, WIND_TRIAL, WORLD_SIZE } from '../config';
import { clamp, moveToward } from '../core/math';
import type { DynamicBody, PhysicsHandle } from '../physics/physics';
import type { FireHandle } from '../systems/fire';
import type { CrystalId, ParticlesApi, RuinKit, RuinPiece } from '../types';
import type { AoStamp } from '../world/atmosphere';
import { heightAt } from '../world/terrain';
import { waterHeightAt } from '../world/water';

/**
 * 场景物件：遗迹、神庙、晶石、压力板、机关门、可砍伐的树、可推动的岩石，以及它们之间的机械联动。
 *
 * 这里只管「世界里的东西怎么动、怎么互相触发」；任务文字、提示与音效由 quest.ts 通过事件回调处理。
 */

export type PropsEventKind =
  | 'plate-on'
  | 'plate-off'
  | 'gate-open'
  | 'chop'
  | 'tree-fall'
  | 'tree-land'
  | 'bridge'
  | 'rock-impact'
  | 'rock-hit'
  | 'boulder-reset'
  | 'trunk-splash'
  | 'bramble-burnt'
  | 'ring-out'
  | 'sluice'
  | 'rune'
  | 'crystal-insert'
  | 'temple-door';

export type PropsEvent = (kind: PropsEventKind, x: number, y: number, z: number, value?: number) => void;

export interface PlateState {
  x: number;
  y: number;
  z: number;
  pressed: boolean;
  /** 0..1 下沉动画 */
  amount: number;
}

export interface TreeState {
  id: string;
  x: number;
  y: number;
  z: number;
  radius: number;
  height: number;
  giant: boolean;
  hp: number;
  hpMax: number;
  /** 已砍倒 */
  felled: boolean;
  /** 正在倒下 */
  falling: boolean;
}

export interface CrystalSite {
  id: CrystalId;
  /** 晶石悬浮点（世界坐标） */
  position: THREE.Vector3;
  taken: boolean;
}

export interface RuneSite {
  id: string;
  x: number;
  y: number;
  z: number;
  found: boolean;
}

export interface PropsHandle {
  group: THREE.Group;
  readonly plates: { earthA: PlateState; earthB: PlateState; sluice: PlateState };
  /** 大地试炼的机关门：0 关，1 开。 */
  readonly earthGate: { x: number; y: number; z: number; open: number };
  readonly crystals: Record<CrystalId, CrystalSite>;
  readonly trees: TreeState[];
  readonly bramble: { x: number; y: number; z: number; burn: number; gone: boolean };
  readonly fireRing: { x: number; y: number; z: number; radius: number; lit: boolean };
  readonly temple: {
    door: THREE.Vector3;
    altar: THREE.Vector3;
    sockets: THREE.Vector3[];
    inserted: Record<CrystalId, boolean>;
    open: number;
    awake: number;
    /** 是否已经可以唤醒祭坛（门已开） */
    readonly ready: boolean;
  };
  readonly runes: RuneSite[];
  /** 遗迹与可砍伐的树在地面上的接触遮蔽范围（烘焙进全局遮蔽贴图）。 */
  readonly stamps: ReadonlyArray<AoStamp>;
  /** 玩家挥剑时调用：砍中范围内最近的树。 */
  chopNear(px: number, py: number, pz: number, dirX: number, dirZ: number, reach: number): TreeState | null;
  /** 玩家挥剑时调用：是否砍到了岩石（用于火花与音效）。 */
  hitBoulder(px: number, py: number, pz: number, dirX: number, dirZ: number, reach: number): boolean;
  takeCrystal(id: CrystalId): void;
  /** 把晶石嵌进神庙插槽；返回是否成功。 */
  insertCrystal(id: CrystalId): boolean;
  /** 唤醒神庙。 */
  awakenTemple(): void;
  /** 读档：直接还原进度，不触发事件与特效。 */
  restore(crystals: Record<CrystalId, boolean>, inserted: Record<CrystalId, boolean>, runeIds: ReadonlyArray<string>, ended: boolean): void;
  /** 点亮一处符文石。 */
  lightRune(rune: RuneSite): void;
  update(dt: number, time: number, night: number, player?: { x: number; y: number; z: number }): void;
  reset(): void;
  dispose(): void;
}

export interface PropsDeps {
  physics: PhysicsHandle;
  kit: RuinKit;
  fire: FireHandle;
  particles: ParticlesApi;
  onEvent: PropsEvent;
}

interface TreeDef {
  id: string;
  kind: 'giant' | 'oak' | 'pine';
  height: number;
  x: number;
  z: number;
  seed: number;
}

interface TreeInner extends TreeState {
  def: TreeDef;
  object: THREE.Group;
  canopy: THREE.Object3D;
  baseQuat: THREE.Quaternion;
  collider: RAPIER.Collider | null;
  stumpCollider: RAPIER.Collider | null;
  logHalf: number;
  logRadius: number;
  mass: number;
  shake: number;
  fallT: number;
  fallX: number;
  fallZ: number;
  body: DynamicBody | null;
  stump: THREE.Object3D | null;
  landedAt: number;
  splashCooldown: number;
  /** 树干落稳（且不在水里）已持续多久；超过 1 秒就钉成固定的桥 */
  restT: number;
  settled: boolean;
}

interface BoulderDef {
  id: string;
  x: number;
  z: number;
  radius: number;
  mass: number;
  seed: number;
  /** 谜题用的滚石：滚出场外（落水、掉出世界、滚得太远）会自动回到原位，避免卡关。 */
  puzzle: boolean;
  /** 离出生点多远算「滚出场外」（米）。 */
  leash: number;
}

interface BoulderInner {
  def: BoulderDef;
  body: DynamicBody;
  mesh: THREE.Object3D;
  wasInWater: boolean;
  /** 已经「丢」了多久；超过 1.5 秒就复位。 */
  lostT: number;
}

const UP = new THREE.Vector3(0, 1, 0);

export function createProps(deps: PropsDeps): PropsHandle {
  const { physics, kit, fire, particles, onEvent } = deps;
  const group = new THREE.Group();
  group.name = 'props';
  const rng = (() => {
    let s = 1337;
    return () => {
      s = (s * 1664525 + 1013904223) >>> 0;
      return s / 4294967296;
    };
  })();

  const tmpV = new THREE.Vector3();
  const tmpQ = new THREE.Quaternion();
  const tmpA = new THREE.Vector3();
  const stamps: AoStamp[] = [];

  /* ------------------------------------------------------------------ */
  /* 摆放工具                                                            */
  /* ------------------------------------------------------------------ */

  function toWorld(px: number, py: number, pz: number, yaw: number, lx: number, ly: number, lz: number, out: THREE.Vector3): THREE.Vector3 {
    const c = Math.cos(yaw);
    const s = Math.sin(yaw);
    return out.set(px + lx * c + lz * s, py + ly, pz - lx * s + lz * c);
  }

  function addColliders(piece: RuinPiece, x: number, y: number, z: number, yaw: number, noClimb: boolean): RAPIER.Collider[] {
    const out: RAPIER.Collider[] = [];
    for (const b of piece.boxes) {
      const c = Math.cos(yaw);
      const s = Math.sin(yaw);
      const col = physics.addStaticBox(x + b.x * c + b.z * s, y + b.y, z - b.x * s + b.z * c, b.hx, b.hy, b.hz, yaw + (b.yaw ?? 0));
      if (noClimb) physics.setClimbable(col, false);
      out.push(col);
    }
    for (const cy of piece.cylinders) {
      const c = Math.cos(yaw);
      const s = Math.sin(yaw);
      const col = physics.addStaticCylinder(x + cy.x * c + cy.z * s, y + cy.y, z - cy.x * s + cy.z * c, cy.halfH, cy.r);
      if (noClimb) physics.setClimbable(col, false);
      out.push(col);
    }
    return out;
  }

  function place(piece: RuinPiece, x: number, z: number, yaw = 0, opts: { y?: number; sink?: number; noClimb?: boolean } = {}): THREE.Object3D {
    const y = (opts.y ?? heightAt(x, z)) - (opts.sink ?? 0.12);
    piece.object.position.set(x, y, z);
    piece.object.rotation.y = yaw;
    group.add(piece.object);
    addColliders(piece, x, y, z, yaw, opts.noClimb ?? false);
    // 接触遮蔽：只给落地的构件（柱身、墙脚、台基）留暗部；横梁、屋顶这类悬空的不算
    const c = Math.cos(yaw);
    const s = Math.sin(yaw);
    for (const b of piece.boxes) {
      if (b.y - b.hy > 2.5) continue;
      stamps.push({ shape: 'box', x: x + b.x * c + b.z * s, z: z - b.x * s + b.z * c, hx: b.hx, hz: b.hz, yaw: yaw + (b.yaw ?? 0), falloff: 1.3, k: 0.5 });
    }
    for (const cy of piece.cylinders) {
      if (cy.y - cy.halfH > 2.5) continue;
      stamps.push({ shape: 'circle', x: x + cy.x * c + cy.z * s, z: z - cy.x * s + cy.z * c, r: cy.r + 1.2, k: 0.5 });
    }
    return piece.object;
  }

  function ground(x: number, z: number): number {
    return heightAt(x, z);
  }

  /* ------------------------------------------------------------------ */
  /* 压力板                                                              */
  /* ------------------------------------------------------------------ */

  const plateDefs = {
    earthA: { ...PRESSURE_PLATES.earthA, radius: 1.7 },
    earthB: { ...PRESSURE_PLATES.earthB, radius: 1.6 },
    sluice: { ...PRESSURE_PLATES.sluice, radius: 1.5 },
  } as const;

  const plates = {} as Record<keyof typeof plateDefs, PlateState>;
  const plateViews = {} as Record<keyof typeof plateDefs, ReturnType<RuinKit['pressurePlate']>>;
  (Object.keys(plateDefs) as Array<keyof typeof plateDefs>).forEach((key) => {
    const d = plateDefs[key];
    const y = ground(d.x, d.z);
    plates[key] = { x: d.x, y, z: d.z, pressed: false, amount: 0 };
    const view = kit.pressurePlate({ radius: d.radius });
    view.object.position.set(d.x, y - 0.06, d.z);
    group.add(view.object);
    plateViews[key] = view;
  });

  function updatePlates(dt: number): void {
    const bodies = physics.bodies;
    (Object.keys(plates) as Array<keyof typeof plateDefs>).forEach((key) => {
      const p = plates[key];
      const r = plateDefs[key].radius;
      let pressed = false;
      for (let i = 0; i < bodies.length; i++) {
        const b = bodies[i];
        const t = b.body.translation();
        if (Math.abs(t.y - p.y) > b.radius + 1.4) continue;
        // 滚石进了压力板周围的浅坑：像进了碗底一样被吸向中心并减速，推到附近就能停稳，不会滚过头。
        // 吸力要够大：跑着推过来的石头（6 m/s 左右）也必须在碗里停住，否则会滚下坡、掉进湖里。
        if (b.kind === 'boulder') {
          const ax = p.x - t.x;
          const az = p.z - t.z;
          const ad = Math.hypot(ax, az);
          if (ad > 0.05 && ad < r + 2.2) {
            const v = b.body.linvel();
            const m = b.body.mass();
            b.body.applyImpulse({ x: m * (ax * 5 - v.x * 4) * dt, y: 0, z: m * (az * 5 - v.z * 4) * dt }, true);
          }
        }
        const reach = b.kind === 'trunk' ? b.halfLength * 0.55 : b.radius * 0.5;
        if (Math.hypot(t.x - p.x, t.z - p.z) < r + reach * 0.6) {
          pressed = true;
          break;
        }
      }
      if (pressed !== p.pressed) {
        p.pressed = pressed;
        onEvent(pressed ? 'plate-on' : 'plate-off', p.x, p.y, p.z);
      }
      p.amount = moveToward(p.amount, pressed ? 1 : 0, dt * 4);
      plateViews[key].setPressed(p.amount);
    });
  }

  /* ------------------------------------------------------------------ */
  /* 大地试炼：庭院、机关门、祭坛                                        */
  /* ------------------------------------------------------------------ */

  const E = LANDMARK.earth;
  const gatePos = EARTH_TRIAL.gate;
  const gateY = ground(gatePos.x, gatePos.z);
  const GATE_W = 4.2;
  const GATE_H = 5.2;
  place(kit.gateFrame({ width: GATE_W, height: GATE_H, depth: 1.7 }), gatePos.x, gatePos.z, 0, { y: gateY, sink: 0.05, noClimb: true });
  const gateLeaves = kit.gateLeaves({ width: GATE_W, height: GATE_H, thickness: 0.7 });
  gateLeaves.object.position.set(gatePos.x, gateY, gatePos.z);
  group.add(gateLeaves.object);
  let gateBody: ReturnType<PhysicsHandle['addKinematicBox']> | null = null;
  function createGateBody(): void {
    gateBody = physics.addKinematicBox(gatePos.x, gateY + GATE_H / 2, gatePos.z, GATE_W / 2 + 0.1, GATE_H / 2, 0.5);
    physics.setClimbable(gateBody.collider, false);
  }
  createGateBody();
  const earthGate = { x: gatePos.x, y: gateY, z: gatePos.z, open: 0 };
  let gateLatched = false;
  let gateAnnounced = false;

  // 庭院围墙（光滑不可攀爬，必须走机关门）
  const COURT_HALF = 7.4;
  const courtZ0 = gatePos.z;
  const courtZ1 = EARTH_TRIAL.altar.z - 6.6;
  const courtLen = courtZ0 - courtZ1;
  const wallH = 4.8;
  place(kit.wall({ length: courtLen + 1.2, height: wallH, thickness: 1.2, ruin: 0.3, seed: 11 }), gatePos.x - COURT_HALF, (courtZ0 + courtZ1) / 2, Math.PI / 2, { y: gateY, noClimb: true });
  place(kit.wall({ length: courtLen + 1.2, height: wallH, thickness: 1.2, ruin: 0.42, seed: 12 }), gatePos.x + COURT_HALF, (courtZ0 + courtZ1) / 2, Math.PI / 2, { y: gateY, noClimb: true });
  place(kit.wall({ length: COURT_HALF * 2 + 1.2, height: wallH, thickness: 1.2, ruin: 0.5, seed: 13 }), gatePos.x, courtZ1, 0, { y: gateY, noClimb: true });
  // 门两侧的短墙
  const jamb = 3.5;
  place(kit.wall({ length: COURT_HALF - jamb + 0.6, height: wallH, thickness: 1.2, ruin: 0.12, seed: 14 }), gatePos.x - (jamb + COURT_HALF) / 2, gatePos.z, 0, { y: gateY, noClimb: true });
  place(kit.wall({ length: COURT_HALF - jamb + 0.6, height: wallH, thickness: 1.2, ruin: 0.2, seed: 15 }), gatePos.x + (jamb + COURT_HALF) / 2, gatePos.z, 0, { y: gateY, noClimb: true });

  // 庭院内的祭坛与符文石
  const altarDefs: Record<CrystalId, { x: number; z: number; yaw: number }> = {
    earth: { x: EARTH_TRIAL.altar.x, z: EARTH_TRIAL.altar.z, yaw: 0 },
    wind: { x: LANDMARK.windMesa.x, z: LANDMARK.windMesa.z, yaw: 0 },
    water: { x: WATER_TRIAL.vault.x, z: WATER_TRIAL.vault.z, yaw: 0 },
  };
  const crystalSites = {} as Record<CrystalId, CrystalSite>;
  const crystalViews = {} as Record<CrystalId, ReturnType<RuinKit['crystal']>>;
  (Object.keys(altarDefs) as CrystalId[]).forEach((id) => {
    const d = altarDefs[id];
    const y = ground(d.x, d.z);
    const altar = kit.altar({ width: 1.7, height: 1.05 });
    place(altar, d.x, d.z, d.yaw, { y, sink: 0.02 });
    const pos = toWorld(d.x, y, d.z, d.yaw, altar.anchor.x, altar.anchor.y, altar.anchor.z, new THREE.Vector3());
    crystalSites[id] = { id, position: pos, taken: false };
    const view = kit.crystal(id);
    view.object.position.copy(pos);
    group.add(view.object);
    crystalViews[id] = view;
  });

  // 大地试炼的滚石斜槽：两侧的残柱标出滑道，压力板后面有矮墙拦住滚石
  for (let i = 0; i < 5; i++) {
    const x = E.x - 34 + i * 7;
    for (const side of [-1, 1]) {
      const z = E.z + side * 8.2;
      place(kit.pillar({ height: 3.4 + rng() * 1.6, radius: 0.5, broken: i % 2 === 0 || rng() < 0.4, seed: 100 + i * 2 + side }), x, z, rng() * 6.28);
    }
  }
  place(kit.wall({ length: 5.2, height: 1.7, thickness: 1.2, ruin: 0.55, seed: 31 }), plateDefs.earthA.x + 2.9, plateDefs.earthA.z, Math.PI / 2, { y: gateY });
  place(kit.pillar({ height: 2.6, radius: 0.55, broken: true, seed: 32 }), plateDefs.earthA.x + 0.4, plateDefs.earthA.z - 5.4, 1.1);
  place(kit.pillar({ height: 3.1, radius: 0.55, broken: false, seed: 33 }), plateDefs.earthA.x + 0.4, plateDefs.earthA.z + 5.4, 2.3);
  // 高台上的石门遗迹，提示「把石头推下斜槽」
  place(kit.arch({ width: 3.6, height: 4.2, depth: 1.2, broken: true, seed: 34 }), E.x - 40, E.z - 9, Math.PI / 2);
  place(kit.runeStone({ height: 2.6, seed: 35 }), E.x - 44, E.z + 6.5, 0.6);
  const earthRune = kit.runeStone({ height: 3.2, seed: 36 });
  place(earthRune, EARTH_TRIAL.altar.x - 4.2, EARTH_TRIAL.altar.z + 2.2, 0.4, { y: gateY, noClimb: true });
  const earthRune2 = kit.runeStone({ height: 3.2, seed: 37 });
  place(earthRune2, EARTH_TRIAL.altar.x + 4.2, EARTH_TRIAL.altar.z + 2.2, -0.4, { y: gateY, noClimb: true });
  const courtBraziers = [kit.brazier({ height: 1.3 }), kit.brazier({ height: 1.3 })];
  const courtBrazierPos: Array<[number, number]> = [
    [EARTH_TRIAL.altar.x - 4.6, EARTH_TRIAL.altar.z - 3.4],
    [EARTH_TRIAL.altar.x + 4.6, EARTH_TRIAL.altar.z - 3.4],
  ];
  const courtEmitters = courtBraziers.map((b, i) => {
    place(b, courtBrazierPos[i][0], courtBrazierPos[i][1], 0, { y: gateY });
    return fire.addEmitter(courtBrazierPos[i][0] + b.anchor.x, gateY + b.anchor.y, courtBrazierPos[i][1] + b.anchor.z, 1.1);
  });

  /* ------------------------------------------------------------------ */
  /* 风之试炼：风蚀台顶的神龛                                            */
  /* ------------------------------------------------------------------ */

  const W = LANDMARK.windMesa;
  const mesaY = ground(W.x, W.z);
  place(kit.dais({ radius: 6.6, height: 0.6, steps: 3, seed: 41 }), W.x, W.z, 0, { y: mesaY, sink: 0.05 });
  for (let i = 0; i < 6; i++) {
    const a = (i / 6) * Math.PI * 2 + 0.52;
    const broken = i === 1 || i === 4;
    place(kit.pillar({ height: broken ? 2.4 : 5.6, radius: 0.5, broken, seed: 50 + i }), W.x + Math.sin(a) * 5.4, W.z + Math.cos(a) * 5.4, a);
  }
  place(kit.arch({ width: 4.2, height: 5, depth: 1.3, seed: 42 }), W.x - 9.5, W.z + 1.5, Math.PI / 2, { y: mesaY });
  const windRune = kit.runeStone({ height: 3, seed: 43 });
  place(windRune, W.x + 4.6, W.z - 3.6, -0.8, { y: mesaY });

  /* ------------------------------------------------------------------ */
  /* 水与火试炼：湖心岛的沉眠之匣                                        */
  /* ------------------------------------------------------------------ */

  const V = WATER_TRIAL.vault;
  const vaultY = ground(V.x, V.z);
  const DAIS_H = 0.6;
  place(kit.dais({ radius: 7.2, height: DAIS_H, steps: 3, seed: 61 }), V.x, V.z, 0, { y: vaultY, sink: 0.05 });
  const VAULT_HALF = 7.9;
  const vaultFront = WATER_TRIAL.bramble.z - 0.4;
  const vaultBack = V.z - VAULT_HALF;
  place(kit.wall({ length: VAULT_HALF * 2 + 1.2, height: 4.6, thickness: 1.2, ruin: 0.45, seed: 62 }), V.x, vaultBack, 0, { y: vaultY, noClimb: true });
  place(kit.wall({ length: vaultFront - vaultBack + 0.6, height: 4.2, thickness: 1.2, ruin: 0.35, seed: 63 }), V.x - VAULT_HALF, (vaultFront + vaultBack) / 2, Math.PI / 2, { y: vaultY, noClimb: true });
  place(kit.wall({ length: vaultFront - vaultBack + 0.6, height: 4.2, thickness: 1.2, ruin: 0.55, seed: 64 }), V.x + VAULT_HALF, (vaultFront + vaultBack) / 2, Math.PI / 2, { y: vaultY, noClimb: true });
  place(kit.arch({ width: 4.6, height: 4.6, depth: 1.5, seed: 65 }), V.x, vaultFront, 0, { y: vaultY, noClimb: true });
  const vjamb = 3.7;
  place(kit.wall({ length: VAULT_HALF - vjamb + 0.5, height: 4, thickness: 1.2, ruin: 0.3, seed: 66 }), V.x - (vjamb + VAULT_HALF) / 2, vaultFront, 0, { y: vaultY, noClimb: true });
  place(kit.wall({ length: VAULT_HALF - vjamb + 0.5, height: 4, thickness: 1.2, ruin: 0.5, seed: 67 }), V.x + (vjamb + VAULT_HALF) / 2, vaultFront, 0, { y: vaultY, noClimb: true });

  // 火环：祭坛周围的一圈常驻火焰，烧着时任何人都进不去
  const fireRing = { x: V.x, y: vaultY + DAIS_H, z: V.z, radius: WATER_TRIAL.fireRing.radius, lit: true };
  const ringEmitters: number[] = [];
  const RING_N = 10;
  for (let i = 0; i < RING_N; i++) {
    const a = (i / RING_N) * Math.PI * 2;
    ringEmitters.push(fire.addEmitter(V.x + Math.sin(a) * fireRing.radius, fireRing.y + 0.05, V.z + Math.cos(a) * fireRing.radius, 1.15));
  }
  let ringCollider: RAPIER.Collider | null = null;
  for (const id of ringEmitters) fire.setEmitterLit(id, true);
  function createRingCollider(): void {
    ringCollider = physics.addStaticCylinder(V.x, fireRing.y + 1.2, V.z, 1.3, fireRing.radius + 0.1);
    physics.setClimbable(ringCollider, false);
  }
  createRingCollider();
  let ringOut = false;

  // 堵门的荆棘
  const bramble = { x: WATER_TRIAL.bramble.x, y: ground(WATER_TRIAL.bramble.x, WATER_TRIAL.bramble.z), z: WATER_TRIAL.bramble.z, burn: 0, gone: false };
  const brambleView = kit.bramble({ radius: 2.5, seed: 71 });
  brambleView.object.position.set(bramble.x, bramble.y - 0.1, bramble.z);
  group.add(brambleView.object);
  let brambleCollider: RAPIER.Collider | null = null;
  function createBrambleCollider(): void {
    brambleCollider = physics.addStaticBox(bramble.x, bramble.y + 1.1, bramble.z, 2.3, 1.2, 1.3);
    physics.setClimbable(brambleCollider, false);
  }
  function addBrambleFuel(): void {
    fire.addFuel(bramble.x, bramble.z, 2.6, 255, 16);
  }
  createBrambleCollider();
  addBrambleFuel();

  // 水闸：压力板被压住时，水从东墙内的石槽涌出浇灭火焰
  const sluice = plateDefs.sluice;
  const sluiceSpout = new THREE.Vector3(V.x + VAULT_HALF - 1.2, fireRing.y + 2.6, V.z + 1.2);
  let sluiceT = 0;
  let sluiceDone = false;

  // 风之试炼：崖脚的干草丛（点火后形成热气流）
  const brush = WIND_TRIAL.thermalBrush;
  fire.addFuel(brush.x, brush.z, brush.radius, 255, 17);
  fire.addThermal(brush.x, brush.z, brush.radius + 3, 104, 9.5);

  /* ------------------------------------------------------------------ */
  /* 神庙                                                                */
  /* ------------------------------------------------------------------ */

  const T = LANDMARK.temple;
  const templeYaw = Math.atan2(-0.786, 0.618);
  const templeDoor = new THREE.Vector3(T.x - 0.786 * 10, T.y, T.z + 0.618 * 10);
  const templePiece = kit.temple();
  // 构件原点不一定正好在门线上：按构件自己报告的门位置，把它对齐到世界里的神庙大门
  const tCos = Math.cos(templeYaw);
  const tSin = Math.sin(templeYaw);
  const templeOrigin = new THREE.Vector3(
    templeDoor.x - (templePiece.door.x * tCos + templePiece.door.z * tSin),
    T.y,
    templeDoor.z - (-templePiece.door.x * tSin + templePiece.door.z * tCos),
  );
  place(templePiece, templeOrigin.x, templeOrigin.z, templeYaw, { y: T.y, sink: 0, noClimb: true });
  const temple = {
    door: templeDoor.clone(),
    altar: toWorld(templeOrigin.x, T.y, templeOrigin.z, templeYaw, templePiece.altar.x, templePiece.altar.y, templePiece.altar.z, new THREE.Vector3()),
    sockets: templePiece.sockets.map((s) => toWorld(templeOrigin.x, T.y, templeOrigin.z, templeYaw, s.x, s.y, s.z, new THREE.Vector3())),
    inserted: { wind: false, earth: false, water: false } as Record<CrystalId, boolean>,
    open: 0,
    awake: 0,
    awakeTarget: 0,
    get ready() {
      return this.open > 0.9;
    },
  };
  const socketViews = (['wind', 'earth', 'water'] as CrystalId[]).map((id, i) => {
    const view = kit.crystal(id);
    view.object.position.copy(temple.sockets[i]);
    view.setVisible(false);
    group.add(view.object);
    return view;
  });
  // 神庙大门：晶石嵌齐之前是实心的
  const DOOR_W = 4.5;
  const DOOR_H = 6;
  const templeDoorBody = physics.addKinematicBox(templeDoor.x, T.y + DOOR_H / 2, templeDoor.z, DOOR_W / 2 + 0.15, DOOR_H / 2, 0.55, templeYaw);
  physics.setClimbable(templeDoorBody.collider, false);
  let templeDoorRemoved = false;
  // 庭前的两排石柱与火盆
  const templeBraziers: number[] = [];
  for (const side of [-1, 1]) {
    for (let i = 0; i < 3; i++) {
      const local = toWorld(templeOrigin.x, T.y, templeOrigin.z, templeYaw, side * 13.5, 0, 6 + i * 6, tmpV);
      place(kit.pillar({ height: 6.2 - i * 0.8, radius: 0.62, broken: i === 2 && side > 0, seed: 80 + i + side * 3 }), local.x, local.z, templeYaw, { y: T.y });
    }
    const b = kit.brazier({ height: 1.5 });
    const bp = toWorld(templeOrigin.x, T.y, templeOrigin.z, templeYaw, side * 5.4, 0, 2.4, tmpV);
    place(b, bp.x, bp.z, templeYaw, { y: T.y });
    templeBraziers.push(fire.addEmitter(bp.x, T.y + b.anchor.y, bp.z, 1.2));
  }

  /* ------------------------------------------------------------------ */
  /* 散落的遗迹与隐藏符文石                                              */
  /* ------------------------------------------------------------------ */

  const runes: RuneSite[] = [];
  const runeViews: Array<ReturnType<RuinKit['runeStone']>> = [];

  function addRune(id: string, x: number, z: number, yaw: number, height = 2.8, seed = 1): void {
    const y = ground(x, z);
    const view = kit.runeStone({ height, seed });
    place(view, x, z, yaw, { sink: 0.15 });
    runes.push({ id, x, y, z, found: false });
    runeViews.push(view);
  }

  // 草原山丘上的石环
  {
    const cx = 40;
    const cz = 60;
    for (let i = 0; i < 8; i++) {
      const a = (i / 8) * Math.PI * 2;
      place(kit.pillar({ height: 4.2 + rng() * 2.2, radius: 0.5, broken: i % 3 === 0, seed: 200 + i }), cx + Math.sin(a) * 9, cz + Math.cos(a) * 9, a);
    }
    place(kit.arch({ width: 3.8, height: 4.6, depth: 1.2, broken: false, seed: 210 }), cx, cz + 9.2, 0);
    addRune('meadow', cx, cz, 0.5, 3.2, 211);
  }
  // 镜湖东岸的断拱
  place(kit.arch({ width: 4, height: 4.8, depth: 1.3, broken: true, seed: 220 }), 50, -168, Math.PI / 2);
  place(kit.pillar({ height: 4.4, radius: 0.5, broken: true, seed: 221 }), 53, -160, 0.3);
  place(kit.pillar({ height: 5, radius: 0.5, seed: 222 }), 53, -176, 1.3);
  // 森林深处的隐秘石龛
  {
    const cx = 332;
    const cz = 232;
    place(kit.dais({ radius: 4.2, height: 0.4, steps: 2, seed: 230 }), cx, cz, 0);
    place(kit.pillar({ height: 4.6, radius: 0.45, seed: 231 }), cx - 3.4, cz - 2, 0.2);
    place(kit.pillar({ height: 3, radius: 0.45, broken: true, seed: 232 }), cx + 3.4, cz - 2, 1.2);
    place(kit.pillar({ height: 4.2, radius: 0.45, seed: 233 }), cx - 3.2, cz + 2.4, 2.2);
    addRune('forest', cx, cz, 0.9, 3, 234);
  }
  // 瀑布上潭边
  addRune('tarn', 244, -288, 2.2, 3, 240);
  place(kit.pillar({ height: 4, radius: 0.5, broken: true, seed: 241 }), 247, -294, 0.4);
  // 起飞山脊之巅
  addRune('ridge', 392, -34, 3.6, 3.2, 250);
  // 湖心岛北岸
  addRune('islet', -78, -166, 1.2, 2.8, 260);
  // 初始高地：醒来的地方。残柱不要放在出生点西南 6 米内——开场结束后镜头默认就在那里，
  // 柱顶会正好糊在镜头前。
  place(kit.wall({ length: 7, height: 2.6, thickness: 1, ruin: 0.7, seed: 270 }), -262, 263, 0.8);
  place(kit.pillar({ height: 3.6, radius: 0.5, broken: true, seed: 271 }), -264.5, 259.5, 0.2);
  place(kit.pillar({ height: 4.6, radius: 0.5, seed: 272 }), -266, 257, 1.4);
  // 草原上零星的残柱
  const stray: Array<[number, number, number]> = [
    [-150, 96, 3.8],
    [-146, 104, 2.2],
    [-20, 168, 4.4],
    [96, 118, 3.2],
    [100, 126, 4.8],
    [-180, -40, 4.2],
    [-176, -48, 2.4],
    [150, -150, 3.6],
    [60, -120, 4.4],
  ];
  stray.forEach(([x, z, h], i) => {
    place(kit.pillar({ height: h, radius: 0.5, broken: i % 2 === 0, seed: 300 + i }), x, z, rng() * 6.28);
  });
  place(kit.wall({ length: 6, height: 2.4, thickness: 1, ruin: 0.75, seed: 320 }), 96, 122, 0.5);

  /* ------------------------------------------------------------------ */
  /* 可推动的岩石                                                        */
  /* ------------------------------------------------------------------ */

  const boulderDefs: BoulderDef[] = [
    { id: 'earthA', x: EARTH_TRIAL.boulderA.x, z: EARTH_TRIAL.boulderA.z, radius: 1.35, mass: 620, seed: 1, puzzle: true, leash: 60 },
    { id: 'earthB', x: EARTH_TRIAL.boulderB.x, z: EARTH_TRIAL.boulderB.z, radius: 1.05, mass: 340, seed: 2, puzzle: true, leash: 60 },
    { id: 'islet', x: WATER_TRIAL.boulder.x, z: WATER_TRIAL.boulder.z, radius: 0.95, mass: 280, seed: 3, puzzle: true, leash: 60 },
    { id: 'meadow1', x: -116, z: 135, radius: 0.8, mass: 180, seed: 4, puzzle: false, leash: 0 },
    { id: 'meadow2', x: 21, z: 81, radius: 0.9, mass: 220, seed: 5, puzzle: false, leash: 0 },
  ];
  const boulders: BoulderInner[] = [];
  function spawnBoulder(def: BoulderDef): void {
    const mesh = kit.boulder(def.radius, def.seed);
    const y = ground(def.x, def.z) + def.radius + 0.05;
    group.add(mesh);
    const body = physics.addBoulder(def.x, y, def.z, def.radius, mesh, def.mass);
    const inner: BoulderInner = { def, body, mesh, wasInWater: false, lostT: 0 };
    body.onImpact = (speed) => {
      const t = body.body.translation();
      if (speed > 3.2) {
        onEvent('rock-impact', t.x, t.y, t.z, speed);
        particles.emit('dust', t.x, t.y - def.radius * 0.7, t.z, Math.min(10, 3 + Math.floor(speed)), { spread: def.radius, scale: def.radius });
      }
    };
    boulders.push(inner);
  }
  /** 把谜题滚石放回出生点并清掉速度。 */
  function resetBoulder(b: BoulderInner): void {
    const { def, body } = b;
    const y = ground(def.x, def.z) + def.radius + 0.05;
    body.body.setTranslation({ x: def.x, y, z: def.z }, true);
    body.body.setLinvel({ x: 0, y: 0, z: 0 }, true);
    body.body.setAngvel({ x: 0, y: 0, z: 0 }, true);
    b.wasInWater = false;
    b.lostT = 0;
    particles.emit('dust', def.x, y - def.radius * 0.7, def.z, 10, { spread: def.radius, scale: def.radius });
    onEvent('boulder-reset', def.x, y, def.z);
  }
  boulderDefs.forEach(spawnBoulder);

  /* ------------------------------------------------------------------ */
  /* 可砍伐的树                                                          */
  /* ------------------------------------------------------------------ */

  const treeDefs: TreeDef[] = [
    { id: 'bridge', kind: 'giant', height: WATER_TRIAL.bridgeTree.height, x: WATER_TRIAL.bridgeTree.x, z: WATER_TRIAL.bridgeTree.z, seed: 1 },
    { id: 'earth1', kind: 'oak', height: 10, x: -273.5, z: -38, seed: 2 },
    { id: 'earth2', kind: 'oak', height: 9.5, x: -261, z: -51, seed: 3 },
    { id: 'meadow1', kind: 'oak', height: 10.5, x: -62, z: 142, seed: 4 },
    { id: 'meadow2', kind: 'oak', height: 9.5, x: -8, z: 92, seed: 5 },
    { id: 'meadow3', kind: 'pine', height: 13, x: 32, z: 152, seed: 6 },
    { id: 'meadow4', kind: 'oak', height: 10, x: -102, z: 58, seed: 7 },
    { id: 'forest1', kind: 'pine', height: 14, x: 252, z: 152, seed: 8 },
    { id: 'forest2', kind: 'pine', height: 12.5, x: 272, z: 122, seed: 9 },
    // 岸边的树：就长在水边（离水位线约 4 米），砍倒后树干会倒进湖里漂起来
    { id: 'shore1', kind: 'oak', height: 10, x: -38, z: -80, seed: 10 },
  ];
  const trees: TreeInner[] = [];

  function buildTree(def: TreeDef): TreeInner {
    const built = kit.tree({ kind: def.kind, height: def.height, seed: def.seed });
    const y = ground(def.x, def.z);
    built.object.position.set(def.x, y - 0.15, def.z);
    const yaw = rng() * Math.PI * 2;
    built.object.rotation.y = yaw;
    group.add(built.object);
    const giant = def.kind === 'giant';
    stamps.push({ shape: 'circle', x: def.x, z: def.z, r: built.trunkRadius * 2 + 1.6, k: 0.55 });
    const t: TreeInner = {
      id: def.id,
      def,
      x: def.x,
      y,
      z: def.z,
      radius: built.trunkRadius,
      height: def.height,
      giant,
      hp: giant ? 5 : 2,
      hpMax: giant ? 5 : 2,
      felled: false,
      falling: false,
      object: built.object,
      canopy: built.canopy,
      baseQuat: new THREE.Quaternion().setFromAxisAngle(UP, yaw),
      collider: null,
      stumpCollider: null,
      logHalf: giant ? 20 : def.height * 0.42,
      logRadius: giant ? 0.72 : Math.max(0.3, built.trunkRadius * 0.8),
      mass: giant ? 9000 : 320,
      shake: 0,
      fallT: 0,
      fallX: 0,
      fallZ: -1,
      body: null,
      stump: null,
      landedAt: 0,
      splashCooldown: 0,
      restT: 0,
      settled: false,
    };
    return t;
  }

  function standTree(t: TreeInner): void {
    if (!t.object.parent) group.add(t.object);
    t.object.visible = true;
    t.object.position.set(t.x, t.y - 0.15, t.z);
    t.object.quaternion.copy(t.baseQuat);
    t.canopy.scale.setScalar(1);
    t.hp = t.hpMax;
    t.felled = false;
    t.falling = false;
    t.fallT = 0;
    t.shake = 0;
    t.splashCooldown = 0;
    t.restT = 0;
    t.settled = false;
    if (t.stumpCollider) {
      physics.removeCollider(t.stumpCollider);
      t.stumpCollider = null;
    }
    if (!t.collider) t.collider = physics.addStaticCylinder(t.x, t.y + Math.min(6, t.height * 0.3), t.z, Math.min(6, t.height * 0.3), t.radius);
  }

  treeDefs.forEach((def) => {
    const t = buildTree(def);
    trees.push(t);
    standTree(t);
  });

  function fell(t: TreeInner, fromX: number, fromZ: number): void {
    // 倒向：背对玩家；巨木若从南侧（湖岸一侧）被砍，则倒向湖心岛成为桥
    let dx = t.x - fromX;
    let dz = t.z - fromZ;
    const dl = Math.hypot(dx, dz) || 1;
    dx /= dl;
    dz /= dl;
    if (t.giant) {
      const towardIslet = WATER_TRIAL.vault.z - t.z;
      const along = (dx * 0 + dz * Math.sign(towardIslet));
      if (along > 0.2) {
        dx = 0;
        dz = Math.sign(towardIslet);
      }
    }
    t.fallX = dx;
    t.fallZ = dz;
    t.falling = true;
    t.fallT = 0;
    onEvent('tree-fall', t.x, t.y + 2, t.z);
  }

  function landTree(t: TreeInner): void {
    t.falling = false;
    t.felled = true;
    t.object.visible = false;
    if (t.collider) {
      physics.removeCollider(t.collider);
      t.collider = null;
    }
    const stump = kit.stump(t.radius, t.giant ? 1.5 : 0.55, t.def.seed);
    stump.position.set(t.x, t.y - 0.1, t.z);
    group.add(stump);
    t.stump = stump;
    const stumpHalf = t.giant ? 0.7 : 0.25;
    t.stumpCollider = physics.addStaticCylinder(t.x, t.y + stumpHalf, t.z, stumpHalf, t.radius * 0.9);
    t.landedAt = time;

    // 树干：沿倒下方向躺在树桩外侧
    const half = t.logHalf;
    const r = t.logRadius;
    const gap = t.radius + 0.5;
    const cx = t.x + t.fallX * (gap + half);
    const cz = t.z + t.fallZ * (gap + half);
    const baseX = t.x + t.fallX * gap;
    const baseZ = t.z + t.fallZ * gap;
    const floor = Math.max(heightAt(cx, cz), heightAt(baseX, baseZ), waterHeightAt(cx, cz));
    const log = kit.trunk(half, r, t.def.seed + 50);
    group.add(log);
    tmpA.set(t.fallZ, 0, -t.fallX).normalize();
    tmpQ.setFromAxisAngle(tmpA, Math.PI / 2);
    const body = physics.addTrunk(cx, floor + r + 0.3, cz, half, r, log, t.mass, tmpQ);
    t.body = body;
    t.restT = 0;
    t.settled = false;
    body.onImpact = (speed) => {
      const p = body.body.translation();
      if (speed > 2.5) onEvent('rock-impact', p.x, p.y, p.z, speed * 0.6);
    };
    // 落地：尘土、落叶
    for (let i = -1; i <= 1; i++) {
      const px = cx + t.fallX * half * 0.8 * i;
      const pz = cz + t.fallZ * half * 0.8 * i;
      particles.emit('dust', px, heightAt(px, pz) + 0.3, pz, t.giant ? 12 : 5, { spread: t.giant ? 3 : 1.2, scale: t.giant ? 2 : 1 });
      particles.emit('petal', px, heightAt(px, pz) + 1.5, pz, t.giant ? 14 : 6, { spread: t.giant ? 4 : 2, color: t.def.kind === 'pine' ? 0x4d7a3a : 0x7fae4a });
    }
    onEvent(t.giant ? 'bridge' : 'tree-land', cx, floor + r, cz);
  }

  /* ------------------------------------------------------------------ */
  /* 每帧更新                                                            */
  /* ------------------------------------------------------------------ */

  let time = 0;
  let runeGlowT = 0;

  function updateTrees(dt: number): void {
    for (let i = 0; i < trees.length; i++) {
      const t = trees[i];
      if (t.falling) {
        // 倒树：先慢后快，接近地面时略减速（树冠撑住）
        t.fallT = Math.min(1, t.fallT + dt / (t.giant ? 3.4 : 2.1));
        const e = t.fallT * t.fallT * (t.giant ? 1.0 : 0.9) + t.fallT * 0.1;
        const angle = Math.min(1.47, e * 1.5);
        tmpA.set(t.fallZ, 0, -t.fallX).normalize();
        tmpQ.setFromAxisAngle(tmpA, angle);
        t.object.quaternion.copy(tmpQ).multiply(t.baseQuat);
        const c = clamp((t.fallT - 0.55) / 0.45, 0, 1);
        t.canopy.scale.setScalar(1 - c * 0.75);
        if (t.fallT >= 1) landTree(t);
      } else if (t.shake > 0) {
        t.shake = Math.max(0, t.shake - dt * 2.4);
        const a = Math.sin(t.shake * 26) * 0.035 * t.shake;
        tmpA.set(1, 0, 0);
        tmpQ.setFromAxisAngle(tmpA, a);
        t.object.quaternion.copy(tmpQ).multiply(t.baseQuat);
      }
      // 树干落水
      if (t.body) {
        const b = t.body;
        const t2 = b.body.translation();
        const wy = waterHeightAt(t2.x, t2.z);
        const nowIn = wy > t2.y - b.radius * 0.4;
        if (nowIn && time - t.landedAt > 0.4 && t.splashCooldown <= 0 && Math.abs(b.body.linvel().y) > 0.8) {
          particles.emit('splash', t2.x, wy + 0.1, t2.z, 14, { spread: b.halfLength * 0.7, vy: 5, scale: 1.3 });
          onEvent('trunk-splash', t2.x, wy, t2.z);
          t.splashCooldown = 1.2;
        }
        if (t.splashCooldown > 0) t.splashCooldown -= dt;
        // 落稳在陆地上的树干钉成固定的桥：圆木搁在斜坡上会自己慢慢滚走，角色踩上去也容易被滚下来。
        // 泡在水里的树干保持动态（要能漂）。
        if (!t.settled && !b.inWater) {
          const v = b.body.linvel();
          const w = b.body.angvel();
          const speed = Math.hypot(v.x, v.y, v.z) + Math.hypot(w.x, w.y, w.z) * b.radius;
          if (speed < 0.35) {
            t.restT += dt;
            if (t.restT > 1) {
              b.body.setBodyType(physics.R.RigidBodyType.Fixed, false);
              t.settled = true;
            }
          } else {
            t.restT = 0;
          }
        }
      }
    }
  }

  function updateGate(dt: number): void {
    const want = gateLatched || (plates.earthA.pressed && plates.earthB.pressed) ? 1 : 0;
    if (want === 1) gateLatched = true;
    if (earthGate.open === want) return;
    earthGate.open = moveToward(earthGate.open, want, dt / 3.4);
    gateLeaves.setOpen(earthGate.open);
    if (gateBody) {
      gateBody.body.setNextKinematicTranslation({ x: gatePos.x, y: gateY + GATE_H / 2 - earthGate.open * (GATE_H + 0.6), z: gatePos.z });
    }
    if (earthGate.open >= 1 && gateBody) {
      physics.world.removeRigidBody(gateBody.body);
      gateBody = null;
    }
    if (earthGate.open > 0.02 && !gateAnnounced) {
      gateAnnounced = true;
      onEvent('gate-open', gatePos.x, gateY + 2, gatePos.z);
      particles.emit('dust', gatePos.x, gateY + 0.2, gatePos.z, 16, { spread: 2.4, scale: 1.6 });
    }
  }

  function updateBramble(dt: number): void {
    if (bramble.gone) return;
    const heat = fire.intensityAt(bramble.x, bramble.z);
    if (heat > 0.12) {
      bramble.burn = Math.min(1, bramble.burn + (dt / 9) * (0.5 + heat));
      brambleView.setBurnt(bramble.burn);
      if (rng() < dt * 14) particles.emit('ember', bramble.x, bramble.y + 1, bramble.z, 1, { spread: 1.8 });
    }
    if (bramble.burn >= 1) {
      bramble.gone = true;
      if (brambleCollider) {
        physics.removeCollider(brambleCollider);
        brambleCollider = null;
      }
      fire.removeFuel(bramble.x, bramble.z, 3);
      particles.emit('smoke', bramble.x, bramble.y + 0.6, bramble.z, 10, { spread: 1.8, scale: 1.5 });
      particles.emit('ember', bramble.x, bramble.y + 0.6, bramble.z, 24, { spread: 2 });
      onEvent('bramble-burnt', bramble.x, bramble.y + 1, bramble.z);
    }
  }

  function updateFireRing(dt: number): void {
    if (ringOut) return;
    // 水闸放水
    if (plates.sluice.pressed && !sluiceDone) {
      sluiceT += dt;
      if (sluiceT < 3.2) {
        // 水柱从石槽涌向火环
        const k = sluiceT / 3.2;
        particles.emit('splash', sluiceSpout.x, sluiceSpout.y, sluiceSpout.z, 5, { spread: 0.25, vx: -(sluiceSpout.x - V.x) * 0.9, vz: -(sluiceSpout.z - V.z) * 0.9, vy: 2.4, scale: 1.2 });
        if (k > 0.45) particles.emit('mist', V.x + 2, fireRing.y + 0.4, V.z, 2, { spread: 2.2, scale: 1.3 });
      }
      if (sluiceT > 1.6) {
        fire.extinguish(V.x, V.z, fireRing.radius + 1.2);
        for (const id of ringEmitters) fire.setEmitterLit(id, false);
        sluiceDone = true;
        onEvent('sluice', sluice.x, plates.sluice.y, sluice.z);
      }
    }
    let lit = false;
    for (const id of ringEmitters) if (fire.isEmitterLit(id)) lit = true;
    // 被雨浇灭也算解开
    if (lit !== fireRing.lit || !lit) {
      fireRing.lit = lit;
      if (!lit) {
        ringOut = true;
        if (ringCollider) {
          physics.removeCollider(ringCollider);
          ringCollider = null;
        }
        for (let i = 0; i < 14; i++) {
          const a = (i / 14) * Math.PI * 2;
          particles.emit('mist', V.x + Math.sin(a) * fireRing.radius, fireRing.y + 0.5, V.z + Math.cos(a) * fireRing.radius, 2, { spread: 0.6, scale: 1.6 });
        }
        onEvent('ring-out', V.x, fireRing.y + 1, V.z);
      }
    }
  }

  function updateTemple(dt: number): void {
    const all = temple.inserted.wind && temple.inserted.earth && temple.inserted.water;
    if (temple.open < (all ? 1 : 0)) {
      temple.open = moveToward(temple.open, all ? 1 : 0, dt / 4.2);
      templePiece.setDoorOpen(temple.open);
      templeDoorBody.body.setNextKinematicTranslation({ x: templeDoor.x, y: T.y + DOOR_H / 2 - temple.open * (DOOR_H + 0.8), z: templeDoor.z });
      if (temple.open >= 1 && !templeDoorRemoved) {
        templeDoorRemoved = true;
        physics.world.removeRigidBody(templeDoorBody.body);
        onEvent('temple-door', templeDoor.x, T.y + 3, templeDoor.z);
      }
    }
    temple.awake = moveToward(temple.awake, temple.awakeTarget, dt / 5);
    if (temple.awake > 0 || temple.awakeTarget > 0) templePiece.setAwake(temple.awake);
    for (let i = 0; i < socketViews.length; i++) {
      const id = (['wind', 'earth', 'water'] as CrystalId[])[i];
      const v = socketViews[i];
      if (!temple.inserted[id]) continue;
      v.object.rotation.y += dt * 0.7;
      v.object.position.y = temple.sockets[i].y + Math.sin(time * 1.3 + i * 2.1) * 0.08;
      v.setGlow(0.75 + 0.25 * Math.sin(time * 2 + i));
    }
  }

  function updateCrystals(dt: number): void {
    (Object.keys(crystalSites) as CrystalId[]).forEach((id, i) => {
      const site = crystalSites[id];
      if (site.taken) return;
      const v = crystalViews[id];
      v.object.rotation.y += dt * 0.6;
      v.object.position.y = site.position.y + Math.sin(time * 1.2 + i * 1.7) * 0.1;
      v.setGlow(0.8 + 0.2 * Math.sin(time * 2.3 + i));
    });
  }

  function updateRunes(dt: number): void {
    runeGlowT += dt;
    const pulse = 0.55 + 0.2 * Math.sin(runeGlowT * 1.7);
    for (let i = 0; i < runes.length; i++) {
      const r = runes[i];
      const target = r.found ? 1 : pulse;
      runeViews[i].setGlow(target);
      if (r.found && rng() < dt * 1.4) {
        particles.emit('glow', r.x, r.y + 1.6, r.z, 1, { spread: 0.9, color: 0x7ff0e0 });
      }
    }
    earthRune.setGlow(gateLatched ? 1 : pulse);
    earthRune2.setGlow(gateLatched ? 1 : pulse);
    windRune.setGlow(crystalSites.wind.taken ? 0.25 : pulse);
  }

  const handle: PropsHandle = {
    group,
    plates,
    earthGate,
    crystals: crystalSites,
    trees,
    bramble,
    fireRing,
    temple,
    runes,
    stamps,

    chopNear(px, py, pz, dirX, dirZ, reach) {
      let best: TreeInner | null = null;
      let bestD = Infinity;
      for (let i = 0; i < trees.length; i++) {
        const t = trees[i];
        if (t.felled || t.falling) continue;
        const dx = t.x - px;
        const dz = t.z - pz;
        const d = Math.hypot(dx, dz);
        if (d > reach + t.radius || Math.abs(py - t.y) > 3) continue;
        const dot = d > 0.01 ? (dx * dirX + dz * dirZ) / d : 1;
        if (dot < 0.35 && d > t.radius + 0.5) continue;
        if (d < bestD) {
          bestD = d;
          best = t;
        }
      }
      if (!best) return null;
      best.hp -= 1;
      best.shake = 1;
      const hx = px + dirX * Math.max(0, bestD - best.radius);
      const hz = pz + dirZ * Math.max(0, bestD - best.radius);
      particles.emit('chip', hx, py + 0.9, hz, 7, { spread: 0.15, vx: -dirX * 2, vz: -dirZ * 2, vy: 2.6, color: 0xb08a5a });
      onEvent('chop', hx, py + 0.9, hz);
      if (best.hp <= 0) fell(best, px, pz);
      return best;
    },

    hitBoulder(px, py, pz, dirX, dirZ, reach) {
      for (let i = 0; i < boulders.length; i++) {
        const t = boulders[i].body.body.translation();
        const r = boulders[i].def.radius;
        const dx = t.x - px;
        const dz = t.z - pz;
        const d = Math.hypot(dx, dz);
        if (d > reach + r || Math.abs(t.y - py - 0.9) > r + 1.2) continue;
        const dot = d > 0.01 ? (dx * dirX + dz * dirZ) / d : 1;
        if (dot < 0.35) continue;
        particles.emit('spark', t.x - (dx / (d || 1)) * r, py + 0.9, t.z - (dz / (d || 1)) * r, 10, { spread: 0.15 });
        onEvent('rock-hit', t.x, t.y, t.z);
        return true;
      }
      return false;
    },

    takeCrystal(id) {
      const site = crystalSites[id];
      if (site.taken) return;
      site.taken = true;
      crystalViews[id].setVisible(false);
      particles.emit('glow', site.position.x, site.position.y, site.position.z, 46, { spread: 0.8, scale: 1.4 });
      particles.emit('spark', site.position.x, site.position.y, site.position.z, 26, { spread: 0.4 });
    },

    insertCrystal(id) {
      if (temple.inserted[id]) return false;
      temple.inserted[id] = true;
      const i = (['wind', 'earth', 'water'] as CrystalId[]).indexOf(id);
      socketViews[i].setVisible(true);
      const p = temple.sockets[i];
      particles.emit('glow', p.x, p.y, p.z, 30, { spread: 0.6, scale: 1.3 });
      onEvent('crystal-insert', p.x, p.y, p.z);
      return true;
    },

    awakenTemple() {
      temple.awakeTarget = 1;
    },

    restore(crystals, inserted, runeIds, ended) {
      const ids: CrystalId[] = ['wind', 'earth', 'water'];
      ids.forEach((id, i) => {
        if (crystals[id]) {
          crystalSites[id].taken = true;
          crystalViews[id].setVisible(false);
        }
        if (inserted[id]) {
          temple.inserted[id] = true;
          socketViews[i].setVisible(true);
        }
      });
      for (let i = 0; i < runes.length; i++) if (runeIds.includes(runes[i].id)) runes[i].found = true;
      if (temple.inserted.wind && temple.inserted.earth && temple.inserted.water) {
        temple.open = 1;
        templePiece.setDoorOpen(1);
        if (!templeDoorRemoved) {
          templeDoorRemoved = true;
          physics.world.removeRigidBody(templeDoorBody.body);
        }
      }
      if (ended) {
        temple.awakeTarget = 1;
        temple.awake = 1;
        templePiece.setAwake(1);
      }
    },

    lightRune(rune) {
      if (rune.found) return;
      rune.found = true;
      particles.emit('glow', rune.x, rune.y + 1.6, rune.z, 30, { spread: 0.9, scale: 1.3, color: 0x7ff0e0 });
      onEvent('rune', rune.x, rune.y + 1.6, rune.z);
    },

    update(dt, t, night, player) {
      time = t;
      void night;
      updatePlates(dt);
      updateGate(dt);
      updateBramble(dt);
      updateFireRing(dt);
      updateTemple(dt);
      updateCrystals(dt);
      updateRunes(dt);
      updateTrees(dt);
      // 岩石落水；谜题用的滚石滚出场外就回到原位（落水、掉出世界、离出生点太远），避免卡关
      const edge = WORLD_SIZE * 0.5 - 8;
      for (let i = 0; i < boulders.length; i++) {
        const b = boulders[i];
        const p = b.body.body.translation();
        if (b.body.inWater && !b.wasInWater) {
          particles.emit('splash', p.x, waterHeightAt(p.x, p.z) + 0.1, p.z, 16, { spread: b.def.radius, vy: 5, scale: 1.3 });
          onEvent('trunk-splash', p.x, p.y, p.z);
        }
        b.wasInWater = b.body.inWater;
        if (!b.def.puzzle) continue;
        const lost = b.body.inWater || p.y < -10 || Math.abs(p.x) > edge || Math.abs(p.z) > edge || Math.hypot(p.x - b.def.x, p.z - b.def.z) > b.def.leash;
        if (!lost) {
          b.lostT = 0;
          continue;
        }
        b.lostT += dt;
        if (b.lostT < 1.5) continue;
        // 原位上站着人就再等等，别把石头砸到角色身上
        if (player && Math.hypot(player.x - b.def.x, player.z - b.def.z) < b.def.radius + 1.2 && Math.abs(player.y - ground(b.def.x, b.def.z)) < 4) continue;
        resetBoulder(b);
      }
      // 庭院内与神庙前的火盆：门开之后才点亮
      if (gateLatched) for (const id of courtEmitters) if (!fire.isEmitterLit(id)) fire.setEmitterLit(id, true);
      if (temple.inserted.wind || temple.inserted.earth || temple.inserted.water) {
        for (const id of templeBraziers) if (!fire.isEmitterLit(id)) fire.setEmitterLit(id, true);
      }
    },

    reset() {
      // 岩石
      for (const b of boulders) {
        physics.remove(b.body);
        group.remove(b.mesh);
      }
      boulders.length = 0;
      boulderDefs.forEach(spawnBoulder);
      // 树
      for (const t of trees) {
        if (t.body) {
          physics.remove(t.body);
          group.remove(t.body.mesh);
          t.body = null;
        }
        if (t.stump) {
          group.remove(t.stump);
          t.stump = null;
        }
        standTree(t);
      }
      // 机关门
      gateLatched = false;
      gateAnnounced = false;
      earthGate.open = 0;
      gateLeaves.setOpen(0);
      if (!gateBody) createGateBody();
      else gateBody.body.setNextKinematicTranslation({ x: gatePos.x, y: gateY + GATE_H / 2, z: gatePos.z });
      // 荆棘
      bramble.burn = 0;
      bramble.gone = false;
      brambleView.setBurnt(0);
      if (!brambleCollider) createBrambleCollider();
      addBrambleFuel();
      // 火环
      ringOut = false;
      sluiceDone = false;
      sluiceT = 0;
      fireRing.lit = true;
      for (const id of ringEmitters) fire.setEmitterLit(id, true);
      if (!ringCollider) createRingCollider();
      for (const id of courtEmitters) fire.setEmitterLit(id, false);
      for (const id of templeBraziers) fire.setEmitterLit(id, false);
      // 晶石与神庙
      (Object.keys(crystalSites) as CrystalId[]).forEach((id) => {
        crystalSites[id].taken = false;
        crystalViews[id].setVisible(true);
      });
      temple.inserted.wind = false;
      temple.inserted.earth = false;
      temple.inserted.water = false;
      socketViews.forEach((v) => v.setVisible(false));
      temple.open = 0;
      temple.awake = 0;
      temple.awakeTarget = 0;
      templePiece.setDoorOpen(0);
      templePiece.setAwake(0);
      if (templeDoorRemoved) {
        const body = physics.addKinematicBox(templeDoor.x, T.y + DOOR_H / 2, templeDoor.z, DOOR_W / 2 + 0.15, DOOR_H / 2, 0.55, templeYaw);
        physics.setClimbable(body.collider, false);
        templeDoorRemoved = false;
        templeDoorBody.body = body.body;
      }
      templeDoorBody.body.setNextKinematicTranslation({ x: templeDoor.x, y: T.y + DOOR_H / 2, z: templeDoor.z });
      for (const p of Object.values(plates)) {
        p.pressed = false;
        p.amount = 0;
      }
      for (const r of runes) r.found = false;
    },

    dispose() {
      group.removeFromParent();
    },
  };

  return handle;
}
