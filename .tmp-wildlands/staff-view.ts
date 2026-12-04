// 临时工具：长杖单独查看页（开发用，不进构建）。交付前随 .tmp-wildlands 删除。
// 用法：http://localhost:5173/.tmp-wildlands/staff-view.html?fold=1&blade=0
// 截图：node .tmp-wildlands/staffshot.mjs <prefix> <view,view,...> <setJson>
import * as THREE from 'three';
import { installAtmosphere } from '/src/wildlands/world/atmosphere';
import { createToonMaterials } from '/src/wildlands/player/toon';
import { createStaff } from '/src/wildlands/player/staff';

installAtmosphere(true);

const params = new URLSearchParams(location.search);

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
sun.position.set(2.2, 4.2, 3.0);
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
ground.position.y = -0.9;
ground.receiveShadow = true;
scene.add(ground);

const camera = new THREE.PerspectiveCamera(28, window.innerWidth / window.innerHeight, 0.02, 200);

const mats = createToonMaterials();
const staff = createStaff(mats);
// 评测用：spin=1 时把长杖绕自身轴转 90°，方便正对着看刃面
if (params.get('spin')) staff.object.rotation.z = Math.PI / 2;
// 长杖沿世界 X 轴横放（局部 +z → 世界 −x），侧面的能量窗口朝向镜头
const rig = new THREE.Group();
rig.rotation.y = -Math.PI / 2;
rig.add(staff.object);
scene.add(rig);

const state = { fold: Number(params.get('fold') ?? 0), blade: Number(params.get('blade') ?? 0) };

/** 机位：yaw（方位角，0 = 侧面）、pitch（仰角）、dist、at（沿杖轴的目标位置，= 长杖局部 z）、zoom（画面放大倍率）。 */
const VIEWS: Record<string, { yaw: number; pitch: number; dist: number; at: number | 'auto' | 'tip'; zoom: number }> = {
  // 整根（自动取景）
  full: { yaw: 0, pitch: 3, dist: 0, at: 'auto', zoom: 1 },
  // 握点特写
  grip: { yaw: 0, pitch: 3, dist: 0.3, at: 0, zoom: 1 },
  // 杖尖 / 刃座特写
  tip: { yaw: 0, pitch: 3, dist: 0.42, at: 'tip', zoom: 1 },
  // 沿杖轴看（看刃的正面形状）
  blade: { yaw: 90, pitch: 3, dist: 0.75, at: 'tip', zoom: 1 },
  // 杖尾特写
  butt: { yaw: 0, pitch: 3, dist: 0.3, at: 'butt', zoom: 1 },
  // 四分之三视角
  q34: { yaw: 28, pitch: 18, dist: 0, at: 'auto', zoom: 1 },
  // 从上方看
  top: { yaw: 0, pitch: 74, dist: 0, at: 'auto', zoom: 1 },
};

const target = new THREE.Vector3();
const box = new THREE.Box3();

function orbit(yawDeg: number, pitchDeg: number, dist: number, at: number, zoom: number): void {
  const y = (yawDeg * Math.PI) / 180;
  const p = (pitchDeg * Math.PI) / 180;
  // 杖轴 = 世界 X；at 是沿杖轴的目标位置
  target.set(at, 0, 0);
  camera.position.set(
    target.x + Math.sin(y) * Math.cos(p) * dist,
    target.y + Math.sin(p) * dist,
    target.z + Math.cos(y) * Math.cos(p) * dist,
  );
  camera.lookAt(target);
  camera.fov = zoom > 0 ? 28 / zoom : 28;
  camera.updateProjectionMatrix();
}

/** 按当前姿态自动取景（整根可见）。 */
function frameAll(yawDeg: number, pitchDeg: number, zoom: number): void {
  scene.updateMatrixWorld(true);
  box.setFromObject(staff.object);
  const cx = (box.min.x + box.max.x) / 2;
  const len = box.max.x - box.min.x;
  const dist = (len / 2 / Math.tan((28 / zoom / 2) * (Math.PI / 180))) * 1.15;
  orbit(yawDeg, pitchDeg, dist, cx, zoom);
}

function apply(): void {
  staff.setFold(state.fold);
  staff.setBlade(state.blade);
}

function render(): void {
  renderer.render(scene, camera);
}

window.addEventListener('resize', () => {
  renderer.setSize(window.innerWidth, window.innerHeight, false);
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  render();
});

apply();
frameAll(0, 3, 1);
render();

Object.assign(window, {
  __staff: {
    ready: true,
    views: Object.keys(VIEWS),
    set(patch: Record<string, unknown>) {
      if ('fold' in patch) state.fold = Number(patch.fold);
      if ('blade' in patch) state.blade = Number(patch.blade);
      apply();
    },
    view(name: string) {
      const v = VIEWS[name];
      if (!v) throw new Error(`没有机位 ${name}`);
      scene.updateMatrixWorld(true);
      box.setFromObject(staff.object);
      if (v.at === 'auto') frameAll(v.yaw, v.pitch, v.zoom);
      else if (v.at === 'tip') orbit(v.yaw, v.pitch, v.dist, box.min.x + (name === 'blade' ? 0.18 : 0.24), v.zoom);
      else if (v.at === 'butt') orbit(v.yaw, v.pitch, v.dist, box.max.x, v.zoom);
      else orbit(v.yaw, v.pitch, v.dist, v.at, v.zoom);
      render();
    },
    orbit(yaw: number, pitch: number, dist: number, at: number, zoom = 1) {
      orbit(yaw, pitch, dist, at, zoom);
      render();
    },
    frame(yaw: number, pitch: number, zoom = 1) {
      frameAll(yaw, pitch, zoom);
      render();
    },
    /** 采样各节的世界区间，检查套叠关系（相邻两节必须保持重叠）。 */
    probe(folds: number[]) {
      const rows: Array<Record<string, number>> = [];
      for (const f of folds) {
        staff.setFold(f);
        scene.updateMatrixWorld(true);
        const row: Record<string, number> = { fold: f };
        staff.object.children.forEach((g, i) => {
          const box = new THREE.Box3().setFromObject(g);
          row[`s${i}a`] = -box.max.x; // 局部 z（世界 x 取反）
          row[`s${i}b`] = -box.min.x;
        });
        rows.push(row);
      }
      staff.setFold(state.fold);
      scene.updateMatrixWorld(true);
      return rows;
    },
    render,
    /** 包围盒与 draw call，用来核对尺寸。 */
    info() {
      scene.updateMatrixWorld(true);
      const b = new THREE.Box3().setFromObject(staff.object);
      const size = new THREE.Vector3();
      const c = new THREE.Vector3();
      b.getSize(size);
      b.getCenter(c);
      const kids: Record<string, number> = {};
      let verts = 0;
      let meshes = 0;
      staff.object.traverse((o) => {
        const m = o as THREE.Mesh;
        if (m.isMesh && m.geometry) {
          meshes++;
          verts += m.geometry.getAttribute('position').count;
        }
      });
      staff.object.children.forEach((g, i) => {
        g.updateWorldMatrix(true, true);
        kids[`${i}:${g.type}`] = g.position.z;
      });
      return {
        fold: state.fold,
        blade: state.blade,
        min: [b.min.x, b.min.y, b.min.z],
        max: [b.max.x, b.max.y, b.max.z],
        size: [size.x, size.y, size.z],
        kids,
        meshes,
        verts,
        calls: renderer.info.render.calls,
        triangles: renderer.info.render.triangles,
      };
    },
  },
});
