// 临时工具（cloak 专用前缀）：只加载 cloak 模块的独立查看页，
// 额外暴露度量接口（翼展、顶点数量、膜面包围盒），方便对着设定图调形。
import * as THREE from 'three';
import { installAtmosphere } from '/src/wildlands/world/atmosphere';
import { createRig } from '/src/wildlands/player/rig';
import { MeshBuilder, chainWeights, ellipsoid, place } from '/src/wildlands/player/geom';
import { torsoBand, armBand, legBand } from '/src/wildlands/player/shape';
import { createToonMaterials } from '/src/wildlands/player/toon';
import { buildCloakMount, createCloak } from '/src/wildlands/player/cloak';

installAtmosphere(true);

const canvas = document.querySelector<HTMLCanvasElement>('#c')!;
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
renderer.setSize(window.innerWidth, window.innerHeight, false);
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFShadowMap;

const scene = new THREE.Scene();
scene.background = new THREE.Color('#b9c7d6');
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

const rig = createRig();
const mats = createToonMaterials();
const b = new MeshBuilder(rig.indexOf);
// 人台（与共享查看页同一张剖面表）
{
  const w = (p: THREE.Vector3): Array<[string, number]> => {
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
  b.add(torsoBand(0.86, 1.57, { sides: 22, capLow: true, capHigh: true }), { color: '#9aa0a6', weights: w });
  b.add(ellipsoid(0.085, 0.12, 0.095, 20), { color: '#9aa0a6', bone: 'head', matrix: place(0, 1.64, 0.005) });
  b.addSym(armBand(0.885, 1.462, { sides: 14, capLow: true, capHigh: true }), { color: '#9aa0a6', weights: chainWeights(['upperArmL', 'foreArmL', 'handL'], [1.145, 0.885], 1, 0.05) });
  b.addSym(ellipsoid(0.028, 0.085, 0.02, 10), { color: '#9aa0a6', bone: 'handL', matrix: place(0.185, 0.8, 0.005) });
  b.addSym(legBand(0.085, 0.96, { sides: 14, capLow: true, capHigh: true }), { color: '#9aa0a6', weights: chainWeights(['thighL', 'shinL', 'footL'], [0.5, 0.085], 1, 0.05) });
  b.addSym(ellipsoid(0.045, 0.04, 0.12, 10), { color: '#9aa0a6', bone: 'footL', matrix: place(0.092, 0.04, 0.05) });
}
buildCloakMount(b);
const geo = b.build();
const mesh = new THREE.SkinnedMesh(geo, mats.body);
mesh.add(rig.root);
mesh.bind(rig.skeleton);
mesh.frustumCulled = false;
scene.add(mesh);

const cloak = createCloak(rig, mats);
scene.add(cloak.group);

const state = {
  deploy: 0,
  bank: 0,
  dive: 0,
  spread: 0,
  updraft: 0,
  time: 0,
  rootVel: [0, 0] as [number, number],
  wind: 3.2,
};
const air = new THREE.Vector3(0, 0, -3);
const rootVel = new THREE.Vector3();

function pose(name: string): void {
  const bone = (n: string): THREE.Bone => rig.bone(n);
  bone('upperArmL').rotation.set(0, 0, 0.2);
  bone('upperArmR').rotation.set(0, 0, -0.2);
  bone('hips').rotation.set(0, 0, 0);
  bone('spine').rotation.set(0, 0, 0);
  bone('chest').rotation.set(0, 0, 0);
  if (name === 'prone') {
    bone('hips').rotation.x = 1.15;
    bone('spine').rotation.x = 0.12;
    bone('chest').rotation.x = 0.08;
    bone('neck').rotation.x = -0.45;
    bone('upperArmL').rotation.set(0, 0, 1.3);
    bone('upperArmR').rotation.set(0, 0, -1.3);
  }
}

function step(dt: number): void {
  state.time += dt;
  rootVel.set(state.rootVel[0], 0, state.rootVel[1]);
  air.set(-rootVel.x, 0, -rootVel.z);
  rig.root.position.addScaledVector(rootVel, dt);
  rig.root.updateMatrixWorld(true);
  cloak.update(dt, {
    deploy: state.deploy,
    bank: state.bank,
    dive: state.dive,
    spread: state.spread,
    updraft: state.updraft,
    air,
    time: state.time,
  });
}

const target = new THREE.Vector3();
function orbit(yawDeg: number, pitchDeg: number, dist: number, ty: number): void {
  const y = (yawDeg * Math.PI) / 180;
  const p = (pitchDeg * Math.PI) / 180;
  target.set(rig.root.position.x, ty, rig.root.position.z);
  camera.position.set(target.x + Math.sin(y) * Math.cos(p) * dist, ty + Math.sin(p) * dist, target.z + Math.cos(y) * Math.cos(p) * dist);
  camera.lookAt(target);
  sun.position.set(rig.root.position.x + 2.2, 4.2, rig.root.position.z + 3.0);
  sun.target.position.copy(rig.root.position);
  ground.position.set(rig.root.position.x, 0, rig.root.position.z);
}

function render(): void {
  renderer.render(scene, camera);
}

const membrane = cloak.group.children[0] as THREE.Mesh;
const ribs = cloak.group.children[1] as THREE.Mesh;
const drape = cloak.group.children[2] as THREE.Mesh;

/** 膜面与肋在世界空间的包围盒 / 顶点数量。 */
function measure(): Record<string, unknown> {
  const box = new THREE.Box3();
  const v = new THREE.Vector3();
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  const attr = membrane.geometry.getAttribute('position');
  membrane.updateWorldMatrix(true, false);
  for (let i = 0; i < attr.count; i++) {
    v.fromBufferAttribute(attr, i).applyMatrix4(membrane.matrixWorld);
    box.expandByPoint(v);
    if (v.x < minX) minX = v.x;
    if (v.x > maxX) maxX = v.x;
    if (v.y < minY) minY = v.y;
    if (v.y > maxY) maxY = v.y;
    if (v.z < minZ) minZ = v.z;
    if (v.z > maxZ) maxZ = v.z;
  }
  // 垂片与肋的包围盒
  const boxOf = (mesh: THREE.Mesh): { min: number[]; max: number[] } => {
    const b = new THREE.Box3();
    const a = mesh.geometry.getAttribute('position');
    mesh.updateWorldMatrix(true, false);
    for (let i = 0; i < a.count; i++) b.expandByPoint(v.fromBufferAttribute(a, i).applyMatrix4(mesh.matrixWorld));
    return { min: b.min.toArray().map((n) => +n.toFixed(3)), max: b.max.toArray().map((n) => +n.toFixed(3)) };
  };
  const drapeBox = boxOf(drape);
  const ribBox = boxOf(ribs);
  // 最前 / 最后的一点（带 y），用来判断折叠扇面和垂片在深度上谁在前
  const extreme = (mesh: THREE.Mesh, dir: 1 | -1): number[] => {
    const a = mesh.geometry.getAttribute('position');
    mesh.updateWorldMatrix(true, false);
    let best = -Infinity;
    let bp: number[] = [0, 0, 0];
    for (let i = 0; i < a.count; i++) {
      v.fromBufferAttribute(a, i).applyMatrix4(mesh.matrixWorld);
      if (dir * v.z > best) {
        best = dir * v.z;
        bp = [+v.x.toFixed(3), +v.y.toFixed(3), +v.z.toFixed(3)];
      }
    }
    return bp;
  };
  return {
    diag: {
      rootPos: rig.root.position.toArray().map((n) => +n.toFixed(3)),
      rootVelState: state.rootVel,
      air: air.toArray().map((n) => +n.toFixed(3)),
      chestWorldZ: +rig.bone('chest').matrixWorld.elements[14].toFixed(3),
    },
    verts: {
      membrane: attr.count,
      ribs: ribs.geometry.getAttribute('position').count,
      drape: drape.geometry.getAttribute('position').count,
      total:
        attr.count +
        ribs.geometry.getAttribute('position').count +
        drape.geometry.getAttribute('position').count,
    },
    membraneBox: { min: box.min.toArray().map((n) => +n.toFixed(3)), max: box.max.toArray().map((n) => +n.toFixed(3)) },
    ribBox,
    drapeBox,
    membraneFront: extreme(membrane, 1),
    membraneBack: extreme(membrane, -1),
    drapeFront: extreme(drape, 1),
    drapeBack: extreme(drape, -1),
    // 诊断：外层 / 内层各自的 z 范围（应当对称地夹住布料质点的 z）
    layerZ: (() => {
      const a = membrane.geometry.getAttribute('position');
      const n = 9 * 17;
      const rz = (from: number, to: number): number[] => {
        let lo = Infinity;
        let hi = -Infinity;
        for (let i = from; i < to; i++) {
          const z = a.getZ(i);
          if (z < lo) lo = z;
          if (z > hi) hi = z;
        }
        return [+lo.toFixed(3), +hi.toFixed(3)];
      };
      return { outer: rz(0, n), inner: rz(n, n * 2), yokeZ: +rig.bone('cloakYoke').getWorldPosition(new THREE.Vector3()).z.toFixed(3) };
    })(),
    // 诊断：垂片外层第 3 行（y≈1.2）每一列的 z
    drapeRow3: (() => {
      const a = drape.geometry.getAttribute('position');
      const out: number[] = [];
      for (let c = 0; c < 9; c++) out.push(+a.getZ(2 * 9 + c).toFixed(3));
      return out;
    })(),
    // 诊断：从相机中心打射线，看谁在前
    rayHit: (() => {
      const rc = new THREE.Raycaster();
      rc.setFromCamera(new THREE.Vector2(0, 0.12), camera);
      const hitRib = rc.intersectObject(ribs, false);
      const hitDrape = rc.intersectObject(drape, false);
      const hitMem = rc.intersectObject(membrane, false);
      const fmt = (h: THREE.Intersection[]): unknown =>
        h.slice(0, 3).map((x) => ({ d: +x.distance.toFixed(4), z: +x.point.z.toFixed(4), y: +x.point.y.toFixed(3) }));
      return { rib: fmt(hitRib), drape: fmt(hitDrape), membrane: fmt(hitMem) };
    })(),
    // 诊断：膜面外层同一行同一位置（中心列）的 z
    membraneCenterRow3: (() => {
      const a = membrane.geometry.getAttribute('position');
      const out: number[] = [];
      for (const c of [7, 8, 9]) out.push(+a.getZ(2 * 17 + c).toFixed(3));
      return out;
    })(),
    spanX: +(maxX - minX).toFixed(3),
    halfSpanX: +((maxX - minX) / 2).toFixed(3),
    y: [+minY.toFixed(3), +maxY.toFixed(3)],
    z: [+minZ.toFixed(3), +maxZ.toFixed(3)],
    tris: renderer.info.render.triangles,
    calls: renderer.info.render.calls,
  };
}

Object.assign(window, {
  __cloak: {
    ready: true,
    set(patch: Record<string, unknown>) {
      Object.assign(state, patch);
    },
    pose(name: string) {
      pose(name);
    },
    advance(seconds: number) {
      const n = Math.max(1, Math.round(seconds * 60));
      for (let i = 0; i < n; i++) step(1 / 60);
      render();
    },
    view(name: string) {
      const V: Record<string, [number, number, number, number]> = {
        front: [0, 4, 3.9, 0.9],
        back: [180, 4, 3.9, 0.9],
        left: [90, 4, 3.9, 0.9],
        right: [-90, 4, 3.9, 0.9],
        q34b: [145, 6, 3.9, 0.9],
        upperB: [150, 5, 2.3, 1.36],
        gear: [160, 12, 2.0, 1.05],
        wide: [20, 12, 8.5, 1.1],
        wideB: [160, 14, 8.5, 1.1],
        top: [20, 55, 7.5, 1.1],
      };
      const v = V[name] ?? V.front;
      orbit(v[0], v[1], v[2], v[3]);
      render();
    },
    orbit(y: number, p: number, d: number, ty: number) {
      orbit(y, p, d, ty);
      render();
    },
    measure,
  },
});
