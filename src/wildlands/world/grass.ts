import * as THREE from 'three';
import { GRID_N, WORLD_SIZE } from '../config';
import { makeRng } from '../core/math';
import type { QualityLevel } from '../types';
import { injectAtmo } from './atmosphere';
import { GRASS_COLORS, U } from './shared';
import { HEIGHT_GLSL, heightAt, heightTexture, type TerrainHandle } from './terrain';

/**
 * 草地、野花、三叶草与夜光植物。
 *
 * 草叶用「环绕窗口」技术：实例只有固定的随机偏移，着色器里按窗口中心取模，
 * 让草叶始终钉在世界的固定位置，又能在玩家移动时无缝环绕，不需要任何 CPU 更新。
 * 高度、地表类型、燃烧痕迹都从烘焙贴图里采样，所以草永远贴着地面、不会长进水里或岩石上。
 */

export interface GrassHandle {
  group: THREE.Group;
  /** 当前草叶数量（性能面板用）。 */
  readonly bladeCount: number;
  update(): void;
  dispose(): void;
}

const GRASS_VERT_DECL = /* glsl */ `
attribute vec2 aOffset;
attribute vec4 aRand;
uniform vec2 uCenter;
uniform float uTile;
uniform vec3 uPlayer;
uniform vec3 uWind;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform float uTime;
uniform sampler2D uBiomeTex;
uniform sampler2D uAuxTex;
uniform sampler2D uBurnTex;
uniform vec3 uGrassA;
uniform vec3 uGrassB;
uniform vec3 uGrassDry;
varying vec3 vGrassColor;
varying float vBladeX;
${HEIGHT_GLSL}
`;

const GRASS_VERT_BODY = /* glsl */ `
vec2 q = aOffset * uTile;
vec2 rel = mod(q - uCenter + uTile * 0.5, uTile) - uTile * 0.5;
vec2 wxz = uCenter + rel;
vec2 tuv = (wxz + uWorldSize * 0.5) / uWorldSize;
vec4 bio = texture2D(uBiomeTex, tuv);
vec4 aux = texture2D(uAuxTex, tuv);
float burn = texture2D(uBurnTex, tuv).r;
float dist = length(rel);
float fade = 1.0 - smoothstep(uTile * 0.34, uTile * 0.5, dist);
float keep = step(aRand.w * 0.9 + 0.1, bio.r) * (1.0 - smoothstep(0.2, 0.55, burn));
float scale = keep * fade;
float ground = terrainHeight(wxz);
float widen = 1.0 + smoothstep(14.0, 60.0, dist) * 2.0;
// 一成的草叶是抽了穗的高草：更高、更细、颜色偏黄
float tall = step(0.9, aRand.w);
float hgt = (0.26 + aRand.z * 0.34) * (0.7 + bio.r * 0.6) * scale * (1.0 + tall * 0.55);
float wid = (0.048 + aRand.x * 0.036) * widen * scale * (1.0 - tall * 0.3);
float ang = aRand.y * 6.2831853;
vec2 dir = vec2(cos(ang), sin(ang));
vec2 perp = vec2(-dir.y, dir.x);
vec3 transformed = vec3(wxz.x + dir.x * position.x * wid, ground + position.y * hgt, wxz.y + dir.y * position.x * wid);

float bend = position.y * position.y * hgt;
// 每片草叶自己有一个倒伏的方向（垂直于叶面），草丛才不是一片整齐的栅栏
float lean = (fract(aRand.x * 13.7 + aRand.z * 5.3) - 0.5) * 1.1;
transformed.xz += perp * lean * bend * 0.55;
transformed.y -= abs(lean) * bend * 0.18;
float gust = sin(dot(wxz, uWind.xy) * 0.16 - uTime * 1.5 + aRand.x * 2.0) * 0.5 + 0.5;
float sway = (0.2 + 0.8 * gust) * uWind.z * 0.075;
transformed.xz += uWind.xy * sway * bend * 1.5;
transformed.xz += vec2(sin(uTime * 2.3 + aRand.y * 20.0), cos(uTime * 1.9 + aRand.x * 20.0)) * 0.035 * bend;

vec2 away = wxz - uPlayer.xz;
float pd = length(away);
float push = (1.0 - smoothstep(0.25, 1.5, pd)) * step(abs(ground - uPlayer.y), 1.6);
transformed.xz += normalize(away + 1e-4) * push * 0.5 * position.y * hgt;
transformed.y -= push * 0.3 * position.y * hgt;

vNormal = normalize((viewMatrix * vec4(dir.x * 0.35 - perp.x * lean * 0.5, 1.0, dir.y * 0.35 - perp.y * lean * 0.5, 0.0)).xyz);
vec3 base = mix(uGrassB, uGrassA, aux.a);
base = mix(base, uGrassDry, smoothstep(0.55, 0.9, fract(aRand.x * 7.0 + aux.a)) * 0.35);
base = mix(base, uGrassDry * 1.05, tall * 0.5);
vGrassColor = mix(base * 0.66, base * 1.32, position.y) * (0.86 + 0.28 * aRand.z);
vGrassColor = mix(vGrassColor, vec3(0.05, 0.045, 0.04), smoothstep(0.2, 0.6, burn));
// 逆光时草叶透光：朝着太阳看过去，叶片会泛出一层暖色
vec3 mv = (viewMatrix * vec4(transformed, 1.0)).xyz;
float back = pow(max(0.0, dot(normalize(mv), normalize((viewMatrix * vec4(uSunDir, 0.0)).xyz))), 3.0);
vGrassColor += uSunColor * base * back * 0.5 * position.y;
// 叶片横向坐标（-0.5 ~ 0.5），片元里用它画中脉和左右两半的折痕明暗
vBladeX = position.x;
`;

const FLOWER_VERT_DECL = /* glsl */ `
attribute vec2 aOffset;
attribute vec4 aRand;
attribute vec3 aTint;
attribute float aMask;
uniform vec2 uCenter;
uniform float uTile;
uniform vec3 uPlayer;
uniform vec3 uWind;
uniform float uTime;
uniform sampler2D uBiomeTex;
uniform sampler2D uAuxTex;
uniform sampler2D uBurnTex;
uniform float uSpike;
uniform float uReach;
uniform vec4 uKeep;
uniform vec3 uTint;
varying vec3 vFlowerColor;
${HEIGHT_GLSL}
`;

const FLOWER_VERT_BODY = /* glsl */ `
vec2 q = aOffset * uTile;
vec2 rel = mod(q - uCenter + uTile * 0.5, uTile) - uTile * 0.5;
vec2 wxz = uCenter + rel;
vec2 tuv = (wxz + uWorldSize * 0.5) / uWorldSize;
vec4 bio = texture2D(uBiomeTex, tuv);
vec4 aux = texture2D(uAuxTex, tuv);
float burn = texture2D(uBurnTex, tuv).r;
float dist = length(rel);
float fade = 1.0 - smoothstep(uTile * 0.34, uTile * 0.5, dist);
float keep = step(aRand.w, smoothstep(uKeep.x, uKeep.y, aux.a) * smoothstep(uKeep.z, uKeep.w, bio.r)) * (1.0 - smoothstep(0.15, 0.5, burn));
float scale = keep * fade * (0.75 + aRand.z * 0.6);
float ground = terrainHeight(wxz);
float ang = aRand.y * 6.2831853;
float cs = cos(ang);
float sn = sin(ang);
// 三成的花是抽了苔的高花：茎更高、花冠更小
float spike = step(0.7, aRand.z) * uSpike;
vec3 lp = position * scale;
lp.xz *= mix(1.0, 0.6, spike);
lp.y *= mix(1.0, 1.45, spike);
// 每株略微歪向不同的方向
float leanA = aRand.x * 6.2831853;
float lean = (fract(aRand.y * 17.3 + aRand.x * 3.1) - 0.5) * 0.5;
lp.xz += vec2(cos(leanA), sin(leanA)) * lp.y * lean;
vec3 transformed = vec3(wxz.x + lp.x * cs - lp.z * sn, ground + lp.y, wxz.y + lp.x * sn + lp.z * cs);
float bend = (lp.y / 0.5) * (lp.y / 0.5) * scale;
float gust = sin(dot(wxz, uWind.xy) * 0.16 - uTime * 1.5 + aRand.x * 2.0) * 0.5 + 0.5;
transformed.xz += uWind.xy * (0.2 + 0.8 * gust) * uWind.z * 0.06 * bend;
vec2 away = wxz - uPlayer.xz;
float push = (1.0 - smoothstep(0.25, 1.4, length(away))) * step(abs(ground - uPlayer.y), 1.6);
transformed.xz += normalize(away + 1e-4) * push * 0.3 * bend;
vNormal = normalize((viewMatrix * vec4(0.0, 1.0, 0.0, 0.0)).xyz);
// 从植株中心向外的径向比例：花瓣根部更浓、尖端更亮，花心中间亮边缘深
float pr = clamp(length(position.xz) / uReach, 0.0, 1.0);
vec3 stemCol = mix(vec3(0.07, 0.2, 0.05), vec3(0.16, 0.4, 0.1), pr);
vec3 petalCol = mix(aTint * uTint.x, aTint * uTint.y + uTint.z, pr);
vec3 heartCol = mix(vec3(0.84, 0.56, 0.1), vec3(1.0, 0.85, 0.3), pr);
vFlowerColor = aMask < 0.5 ? stemCol : (aMask < 1.5 ? petalCol : heartCol);
`;

/**
 * 贴近镜头的草叶和花会糊满整个画面（镜头压低时一朵花就能挡住下半屏）。
 * vViewPosition 是片元指向相机的视图空间向量，长度即距离：
 * 0.5 米内直接丢弃，0.5–1.1 米用抖动淡出，避免硬切。草与野花 / 三叶草共用。
 */
const NEAR_FADE = /* glsl */ `
{
  float camDist = length(vViewPosition);
  if (camDist < 0.5) discard;
  float nearFade = smoothstep(0.5, 1.1, camDist);
  if (nearFade < 1.0) {
    float dither = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
    if (nearFade <= dither) discard;
  }
}`;

function buildGrass(terrain: TerrainHandle, count: number, tile: number, segments: 2 | 3): THREE.Mesh {
  const rng = makeRng(2024);
  const geo = new THREE.InstancedBufferGeometry();
  // 草叶轮廓：根部最宽，往上逐段收窄，尖端收成一点。segments = 3 时多一段，弧度更顺
  const verts: number[] = [-0.5, 0, 0, 0.5, 0, 0];
  const index: number[] = [];
  const rows = segments === 3 ? [0.36, 0.7] : [0.55];
  const widths = segments === 3 ? [0.42, 0.26] : [0.32];
  for (let i = 0; i < rows.length; i++) verts.push(-widths[i], rows[i], 0, widths[i], rows[i], 0);
  verts.push(0, 1, 0);
  for (let i = 0; i < rows.length; i++) {
    const a = i * 2;
    index.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
  }
  // 尖端三角形的顶点在 base(2) + rows*2 的位置
  const top = rows.length * 2 + 2;
  index.push(top - 2, top - 1, top);
  geo.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
  // 没有 normal 属性的几何体会被 three 自动切成平面着色，这里补一个占位法线
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(new Float32Array(verts.length).map((_, i) => (i % 3 === 1 ? 1 : 0)), 3));
  geo.setIndex(index);
  const offset = new Float32Array(count * 2);
  const rand = new Float32Array(count * 4);
  for (let i = 0; i < count; i++) {
    offset[i * 2] = rng();
    offset[i * 2 + 1] = rng();
    rand[i * 4] = rng();
    rand[i * 4 + 1] = rng();
    rand[i * 4 + 2] = rng();
    rand[i * 4 + 3] = rng();
  }
  geo.setAttribute('aOffset', new THREE.InstancedBufferAttribute(offset, 2));
  geo.setAttribute('aRand', new THREE.InstancedBufferAttribute(rand, 4));
  geo.instanceCount = count;

  const material = new THREE.MeshLambertMaterial({ color: 0xffffff, side: THREE.DoubleSide });
  material.customProgramCacheKey = () => 'wildlands-grass';
  const uniforms = {
    uCenter: U.center,
    uTile: { value: tile },
    uPlayer: U.player,
    uWind: U.wind,
    uSunDir: U.sunDir,
    uSunColor: U.sunColor,
    uTime: U.time,
    uBiomeTex: { value: terrain.biomeTexture },
    uAuxTex: { value: terrain.auxTexture },
    uBurnTex: { value: terrain.burnTexture },
    uGrassA: { value: GRASS_COLORS.a },
    uGrassB: { value: GRASS_COLORS.b },
    uGrassDry: { value: GRASS_COLORS.dry },
    uHeightTex: { value: heightTexture },
    uWorldSize: { value: WORLD_SIZE },
    uGridN: { value: GRID_N },
  };

  material.onBeforeCompile = (shader) => {
    injectAtmo(shader);
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\n${GRASS_VERT_DECL}`)
      .replace('#include <begin_vertex>', GRASS_VERT_BODY);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vGrassColor;\nvarying float vBladeX;')
      // 中脉略亮、左右两半一明一暗：平片草叶看起来像沿中脉折过
      .replace(
        '#include <color_fragment>',
        `${NEAR_FADE}
float midrib = 1.0 - smoothstep(0.015, 0.15, abs(vBladeX));
float fold = vBladeX > 0.0 ? 1.07 : 0.93;
diffuseColor.rgb = vGrassColor * fold * (1.0 + midrib * 0.2);`,
      )
      // 草叶是双面的薄片：背面不要把法线翻到朝下，否则一半的草会变成黑色
      .replace('#include <normal_fragment_begin>', '#include <normal_fragment_begin>\nnormal = normalize(vNormal);');
  };
  const mesh = new THREE.Mesh(geo, material);
  mesh.frustumCulled = false;
  mesh.receiveShadow = true;
  mesh.name = 'grass';
  return mesh;
}

/** 一株植物的三角形网格：顶点、部位标记（0 茎叶 / 1 花瓣或叶面 / 2 花心）、索引。 */
interface PlantMesh {
  pos: number[];
  mask: number[];
  idx: number[];
}

interface PlantBuilder {
  mesh: PlantMesh;
  quad(a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3, d: THREE.Vector3, m: number): void;
  tri(a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3, m: number): void;
}

const V = (x: number, y: number, z: number): THREE.Vector3 => new THREE.Vector3(x, y, z);

function plantBuilder(): PlantBuilder {
  const mesh: PlantMesh = { pos: [], mask: [], idx: [] };
  const push = (p: THREE.Vector3, m: number): number => {
    const i = mesh.pos.length / 3;
    mesh.pos.push(p.x, p.y, p.z);
    mesh.mask.push(m);
    return i;
  };
  return {
    mesh,
    quad(a, b, c, d, m) {
      const i0 = push(a, m);
      const i1 = push(b, m);
      const i2 = push(c, m);
      const i3 = push(d, m);
      mesh.idx.push(i0, i1, i2, i0, i2, i3);
    },
    tri(a, b, c, m) {
      const i0 = push(a, m);
      const i1 = push(b, m);
      const i2 = push(c, m);
      mesh.idx.push(i0, i1, i2);
    },
  };
}

/** 野花：四棱茎、两片基生叶、六片上翘的菱形花瓣、六边形花心。 */
function flowerGeometry(): PlantMesh {
  const { mesh, quad, tri } = plantBuilder();
  const STEM = 0.44;
  // 茎分两段，被风吹弯时才有弧度
  const ys = [0, STEM * 0.5, STEM];
  const rs = [0.016, 0.013, 0.011];
  for (let k = 0; k < 4; k++) {
    const a0 = (k * Math.PI) / 2;
    const a1 = ((k + 1) * Math.PI) / 2;
    for (let s = 0; s < 2; s++) {
      quad(
        V(Math.cos(a0) * rs[s], ys[s], Math.sin(a0) * rs[s]),
        V(Math.cos(a1) * rs[s], ys[s], Math.sin(a1) * rs[s]),
        V(Math.cos(a1) * rs[s + 1], ys[s + 1], Math.sin(a1) * rs[s + 1]),
        V(Math.cos(a0) * rs[s + 1], ys[s + 1], Math.sin(a0) * rs[s + 1]),
        0,
      );
    }
  }
  // 两片基生叶：[方位角, 高度, 长度]，叶尖向外上方翘起
  const leaves: Array<[number, number, number]> = [
    [0.6, 0.1, 0.17],
    [3.7, 0.19, 0.13],
  ];
  for (const [a, y, len] of leaves) {
    const dx = Math.cos(a);
    const dz = Math.sin(a);
    const w = len * 0.2;
    quad(
      V(dx * 0.012, y, dz * 0.012),
      V(dx * len * 0.55 - dz * w, y + len * 0.2, dz * len * 0.55 + dx * w),
      V(dx * len, y + len * 0.4, dz * len),
      V(dx * len * 0.55 + dz * w, y + len * 0.2, dz * len * 0.55 - dx * w),
      0,
    );
  }
  const HEAD = STEM + 0.004;
  // 六片花瓣：菱形，从花心向外略微上翘，相邻花瓣在中段刚好相接
  for (let k = 0; k < 6; k++) {
    const a = (k * Math.PI) / 3 + 0.2;
    const dx = Math.cos(a);
    const dz = Math.sin(a);
    const w = 0.036;
    quad(
      V(dx * 0.018, HEAD, dz * 0.018),
      V(dx * 0.066 - dz * w, HEAD + 0.012, dz * 0.066 + dx * w),
      V(dx * 0.108, HEAD + 0.034, dz * 0.108),
      V(dx * 0.066 + dz * w, HEAD + 0.012, dz * 0.066 - dx * w),
      1,
    );
  }
  // 花心：小圆丘
  const heart = V(0, HEAD + 0.016, 0);
  for (let k = 0; k < 6; k++) {
    const a0 = (k * Math.PI) / 3;
    const a1 = ((k + 1) * Math.PI) / 3;
    tri(heart, V(Math.cos(a0) * 0.03, HEAD + 0.005, Math.sin(a0) * 0.03), V(Math.cos(a1) * 0.03, HEAD + 0.005, Math.sin(a1) * 0.03), 2);
  }
  return mesh;
}

/** 三叶草：一根细叶柄顶着三片心形小叶，叶面中间略拱、叶尖微微下垂。 */
function cloverGeometry(): PlantMesh {
  const { mesh, quad, tri } = plantBuilder();
  const H = 0.07;
  // 叶柄：三棱细茎
  const r = 0.008;
  for (let k = 0; k < 3; k++) {
    const a0 = (k * Math.PI * 2) / 3;
    const a1 = ((k + 1) * Math.PI * 2) / 3;
    quad(
      V(Math.cos(a0) * r, 0, Math.sin(a0) * r),
      V(Math.cos(a1) * r, 0, Math.sin(a1) * r),
      V(Math.cos(a1) * r * 0.7, H, Math.sin(a1) * r * 0.7),
      V(Math.cos(a0) * r * 0.7, H, Math.sin(a0) * r * 0.7),
      0,
    );
  }
  // 三片心形小叶：最宽处在中后段，顶端有一个小缺刻
  const len = 0.085;
  const w = 0.036;
  for (let k = 0; k < 3; k++) {
    const a = (k * Math.PI * 2) / 3 + 0.5;
    const dx = Math.cos(a);
    const dz = Math.sin(a);
    const at = (along: number, side: number, y: number): THREE.Vector3 => V(dx * along - dz * side, y, dz * along + dx * side);
    const base = at(0.004, 0, H);
    const leftMid = at(len * 0.55, -w, H + 0.012);
    const rightMid = at(len * 0.55, w, H + 0.012);
    const leftTip = at(len, -w * 0.72, H + 0.004);
    const rightTip = at(len, w * 0.72, H + 0.004);
    const notch = at(len * 0.86, 0, H + 0.006);
    tri(base, rightMid, leftMid, 1);
    tri(leftMid, rightMid, notch, 1);
    tri(leftMid, notch, leftTip, 1);
    tri(rightMid, rightTip, notch, 1);
  }
  return mesh;
}

const FLOWER_PALETTE = ['#ffffff', '#ffe066', '#ff8fb1', '#c79bff', '#8fc7ff', '#ffb066', '#fff3c4'].map((c) => new THREE.Color(c));
const CLOVER_PALETTE = ['#3f7d32', '#4a8a3a', '#356f3a', '#5a9440'].map((c) => new THREE.Color(c));

interface PlantSpec {
  name: string;
  shape: PlantMesh;
  palette: THREE.Color[];
  seed: number;
  /** 径向渐变的归一化半径（米）：从植株中心到这个距离时颜色到达「尖端」一档。 */
  reach: number;
  /** 花瓣/叶面颜色：根部倍率、尖端倍率、尖端额外混入的白。 */
  tint: [number, number, number];
  /** 是否允许抽苔的高花（1 允许 / 0 不允许）。 */
  spike: number;
  /** 生长条件：aux.a 与 bio.r 各自的 smoothstep 区间。 */
  keep: [number, number, number, number];
}

/**
 * 野花与三叶草共用的一套环绕窗口实例网格。
 * keep 是生长条件：aux.a（草地润泽度）与 bio.r（草量）各自的下限与上限，
 * 花只长在茂盛的草里，三叶草可以长到稀疏一些的地方。
 */
function buildPlants(terrain: TerrainHandle, count: number, tile: number, spec: PlantSpec): THREE.Mesh {
  const { shape, palette, seed, name, reach, tint, spike, keep } = spec;
  const rng = makeRng(seed);
  const geo = new THREE.InstancedBufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(shape.pos, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(new Float32Array(shape.pos.length).fill(0).map((_, i) => (i % 3 === 1 ? 1 : 0)), 3));
  geo.setAttribute('aMask', new THREE.Float32BufferAttribute(shape.mask, 1));
  geo.setIndex(shape.idx);
  const offset = new Float32Array(count * 2);
  const rand = new Float32Array(count * 4);
  const tints = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    offset[i * 2] = rng();
    offset[i * 2 + 1] = rng();
    rand[i * 4] = rng();
    rand[i * 4 + 1] = rng();
    rand[i * 4 + 2] = rng();
    rand[i * 4 + 3] = rng();
    // 花色按簇分布：同一片区域颜色相近
    const cluster = Math.floor(rng() * 3 + offset[i * 2] * 0.5) % palette.length;
    const c = palette[cluster];
    tints[i * 3] = c.r;
    tints[i * 3 + 1] = c.g;
    tints[i * 3 + 2] = c.b;
  }
  geo.setAttribute('aOffset', new THREE.InstancedBufferAttribute(offset, 2));
  geo.setAttribute('aRand', new THREE.InstancedBufferAttribute(rand, 4));
  geo.setAttribute('aTint', new THREE.InstancedBufferAttribute(tints, 3));
  geo.instanceCount = count;

  const material = new THREE.MeshLambertMaterial({ color: 0xffffff, side: THREE.DoubleSide });
  material.customProgramCacheKey = () => 'wildlands-plants';
  const uniforms = {
    uCenter: U.center,
    uTile: { value: tile },
    uPlayer: U.player,
    uWind: U.wind,
    uTime: U.time,
    uBiomeTex: { value: terrain.biomeTexture },
    uAuxTex: { value: terrain.auxTexture },
    uBurnTex: { value: terrain.burnTexture },
    uSpike: { value: spike },
    uReach: { value: reach },
    uKeep: { value: new THREE.Vector4(keep[0], keep[1], keep[2], keep[3]) },
    uTint: { value: new THREE.Vector3(tint[0], tint[1], tint[2]) },
    uHeightTex: { value: heightTexture },
    uWorldSize: { value: WORLD_SIZE },
    uGridN: { value: GRID_N },
  };
  material.onBeforeCompile = (shader) => {
    injectAtmo(shader);
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\n${FLOWER_VERT_DECL}`)
      .replace('#include <begin_vertex>', FLOWER_VERT_BODY);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vFlowerColor;')
      .replace('#include <color_fragment>', `${NEAR_FADE}\ndiffuseColor.rgb = vFlowerColor;`)
      .replace('#include <normal_fragment_begin>', '#include <normal_fragment_begin>\nnormal = normalize(vNormal);');
  };
  const mesh = new THREE.Mesh(geo, material);
  mesh.frustumCulled = false;
  mesh.receiveShadow = true;
  mesh.name = name;
  return mesh;
}

/** 夜光植物：森林与遗迹附近的小簇蘑菇，夜里发光。 */
function buildGlowPlants(terrain: TerrainHandle): { mesh: THREE.InstancedMesh; material: THREE.MeshLambertMaterial } {
  const rng = makeRng(5150);
  const stem = new THREE.CylinderGeometry(0.035, 0.05, 0.3, 5, 1, true);
  stem.translate(0, 0.15, 0);
  const cap = new THREE.SphereGeometry(0.16, 7, 4, 0, Math.PI * 2, 0, Math.PI * 0.55);
  cap.translate(0, 0.28, 0);
  const pos: number[] = [];
  const idx: number[] = [];
  const append = (g: THREE.BufferGeometry): void => {
    const base = pos.length / 3;
    const p = g.getAttribute('position');
    for (let i = 0; i < p.count; i++) pos.push(p.getX(i), p.getY(i), p.getZ(i));
    const index = g.getIndex();
    if (index) for (let i = 0; i < index.count; i++) idx.push(base + index.getX(i));
    g.dispose();
  };
  append(stem);
  append(cap);
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setIndex(idx);
  geo.computeVertexNormals();

  const material = new THREE.MeshLambertMaterial({ color: '#cfe9df', emissive: '#6fffe0', emissiveIntensity: 0 });
  const spots: Array<[number, number]> = [];
  // 森林
  for (let i = 0; i < 900 && spots.length < 150; i++) {
    const a = rng() * Math.PI * 2;
    const r = Math.sqrt(rng()) * 150;
    spots.push([300 + Math.cos(a) * r, 190 + Math.sin(a) * r]);
  }
  // 遗迹附近
  for (let i = 0; i < 300 && spots.length < 210; i++) {
    const a = rng() * Math.PI * 2;
    const r = 30 + rng() * 40;
    const base = rng() < 0.5 ? [-290, -60] : [120, -40];
    spots.push([base[0] + Math.cos(a) * r, base[1] + Math.sin(a) * r]);
  }
  const valid = spots.filter(([x, z]) => heightAt(x, z) > 0.5);
  const mesh = new THREE.InstancedMesh(geo, material, valid.length);
  const m = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  const s = new THREE.Vector3();
  const p = new THREE.Vector3();
  valid.forEach(([x, z], i) => {
    p.set(x, heightAt(x, z) - 0.02, z);
    q.setFromAxisAngle(THREE.Object3D.DEFAULT_UP, rng() * Math.PI * 2);
    const k = 0.8 + rng() * 1.6;
    s.set(k, k * (0.8 + rng() * 0.6), k);
    m.compose(p, q, s);
    mesh.setMatrixAt(i, m);
  });
  mesh.instanceMatrix.needsUpdate = true;
  mesh.computeBoundingSphere();
  mesh.name = 'glow-plants';
  void terrain;
  return { mesh, material };
}

export function createGrass(terrain: TerrainHandle, quality: QualityLevel): GrassHandle {
  const blades = quality === 'high' ? 200000 : quality === 'medium' ? 105000 : 60000;
  const tile = quality === 'high' ? 112 : quality === 'medium' ? 92 : 70;
  const flowerCount = quality === 'high' ? 8000 : quality === 'medium' ? 4500 : 2200;
  const cloverCount = quality === 'high' ? 12000 : quality === 'medium' ? 6000 : 2600;
  const group = new THREE.Group();
  group.name = 'ground-cover';
  const grass = buildGrass(terrain, blades, tile, quality === 'low' ? 2 : 3);
  const flowers = buildPlants(terrain, flowerCount, 72, {
    name: 'flowers',
    shape: flowerGeometry(),
    palette: FLOWER_PALETTE,
    seed: 777,
    reach: 0.108,
    tint: [0.7, 0.78, 0.22],
    spike: 1,
    keep: [0.42, 0.78, 0.45, 0.8],
  });
  const clover = buildPlants(terrain, cloverCount, 64, {
    name: 'clover',
    shape: cloverGeometry(),
    palette: CLOVER_PALETTE,
    seed: 4242,
    reach: 0.089,
    tint: [0.62, 1.25, 0],
    spike: 0,
    keep: [0.2, 0.5, 0.3, 0.7],
  });
  const glow = buildGlowPlants(terrain);
  group.add(grass, flowers, clover, glow.mesh);
  return {
    group,
    bladeCount: blades,
    update() {
      glow.material.emissiveIntensity = U.night.value * 2.2;
    },
    dispose() {
      for (const child of [grass, flowers, clover, glow.mesh]) {
        child.geometry.dispose();
      }
      (grass.material as THREE.Material).dispose();
      (flowers.material as THREE.Material).dispose();
      (clover.material as THREE.Material).dispose();
      glow.material.dispose();
    },
  };
}
