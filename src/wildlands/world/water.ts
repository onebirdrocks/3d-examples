import * as THREE from 'three';
import { GRID_N, LANDMARK, RIVER_PATH, WATER_LEVEL, WORLD_SIZE } from '../config';
import { ATMO, ATMO_GLSL } from './atmosphere';
import { HEIGHT_GLSL, heightAt, heightTexture } from './terrain';
import { currentAt, waterSurfaceAt } from './hydrology';

/**
 * 水体：镜湖、河流、瀑布深潭与上潭的水面网格，以及瀑布水帘。
 * 水面着色器直接采样地形高度场，所以岸线、浅滩颜色、岸边泡沫都与真实地形一致，
 * 不需要深度纹理。涟漪来自游戏事件（落水、物体入水）与雨点。
 */

export interface WaterEnv {
  sunDir: THREE.Vector3;
  sunColor: THREE.Color;
  horizon: THREE.Color;
  zenith: THREE.Color;
  fogColor: THREE.Color;
  fogDensity: number;
  rain: number;
  night: number;
}

export interface WaterHandle {
  group: THREE.Group;
  update(dt: number, time: number, env: WaterEnv): void;
  /** 在水面上激起一圈涟漪（落水、入水）。 */
  addRipple(x: number, z: number, strength: number): void;
  dispose(): void;
}

const MAX_RIPPLES = 8;
// 顺序、半径与 waterSurfaceAt 的水体优先区一致；岸线仍由真实地面高度决定。
const BASINS = [
  new THREE.Vector3(LANDMARK.lake.x, LANDMARK.lake.z, LANDMARK.lake.radius * 1.06),
  new THREE.Vector3(LANDMARK.plunge.x, LANDMARK.plunge.z, LANDMARK.plunge.radius * 1.04),
  new THREE.Vector3(LANDMARK.tarn.x, LANDMARK.tarn.z, LANDMARK.tarn.radius * 1.04),
];

const WATER_VERT = /* glsl */ `
attribute vec3 aFlow;
varying vec3 vWPos;
varying vec3 vFlow;
varying float vSurfY;
void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vWPos = wp.xyz;
  vFlow = aFlow;
  vSurfY = wp.y;
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`;

const WATER_FRAG = /* glsl */ `
uniform float uTime;
uniform float uRain;
uniform float uNight;
uniform float uFogDensity;
uniform vec3 uShallow;
uniform vec3 uDeep;
uniform vec3 uHorizon;
uniform vec3 uZenith;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform vec3 uFogColor;
uniform vec4 uFallOutlet;
uniform vec3 uBasins[3];
uniform vec3 uRiverNodes[${RIVER_PATH.length}];
uniform vec4 uRipples[${MAX_RIPPLES}];
varying vec3 vWPos;
varying vec3 vFlow;
varying float vSurfY;
${HEIGHT_GLSL}
${ATMO_GLSL}

float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
// 同一次格点采样给出噪声及其解析斜率，反光不需要在邻近位置重复三层噪声。
vec3 waterNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 w = f * f * (3.0 - 2.0 * f);
  float a = hash12(i);
  float b = hash12(i + vec2(1.0, 0.0));
  float c = hash12(i + vec2(0.0, 1.0));
  float d = hash12(i + vec2(1.0));
  float crossTerm = a - b - c + d;
  vec2 gradient = 6.0 * f * (1.0 - f) * (vec2(b - a, c - a) + w.yx * crossTerm);
  return vec3(mix(mix(a, b, w.x), mix(c, d, w.x), w.y), gradient);
}

bool inBasin(vec2 p, vec3 basin) {
  vec2 delta = p - basin.xy;
  return dot(delta, delta) < basin.z * basin.z;
}

// 只在落水点近处求相邻气泡的边界，小于像素时整层消隐。
float bubbleEdges(vec2 p) {
  vec2 cell = floor(p), local = fract(p);
  float nearest = 10.0, second = 10.0;
  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      vec2 neighbor = vec2(float(x), float(y));
      vec2 seed = cell + neighbor;
      vec2 point = neighbor + 0.08 + 0.84 * vec2(hash12(seed), hash12(seed + 31.7)) - local;
      float d = dot(point, point);
      second = min(second, max(nearest, d));
      nearest = min(nearest, d);
    }
  }
  return 1.0 - smoothstep(0.035, 0.16, sqrt(second) - sqrt(nearest));
}

// 与 riverAt 一样先找最近的有限河段，再判断该处河宽。河弯两侧各自使用所在河段的真实纵坡。
bool ownsRiver(vec2 p, int segment) {
  float closest = 1e20, width = 0.0;
  int owner = 0;
  for (int i = 0; i < ${RIVER_PATH.length - 1}; i++) {
    vec3 a = uRiverNodes[i], b = uRiverNodes[i + 1];
    vec2 axis = b.xy - a.xy;
    float t = clamp(dot(p - a.xy, axis) / dot(axis, axis), 0.0, 1.0);
    vec2 delta = p - (a.xy + t * axis);
    float d2 = dot(delta, delta);
    if (d2 < closest) {
      closest = d2;
      owner = i;
      width = mix(a.z, b.z, t);
    }
  }
  return owner == segment && closest < width * width;
}

void main() {
  vec2 p = vWPos.xz;
  float depth = vSurfY - terrainHeight(p);
  float depthAA = max(0.008, 0.5 * fwidth(depth));
  float footprint = max(length(dFdx(p)), length(dFdy(p)));
  vec2 flow = vFlow.xy * uTime;
  if (depth <= 0.0) discard;
  if (vFlow.z < 2.5) {
    if (!inBasin(p, uBasins[int(vFlow.z + 0.5)])) discard;
  } else if (inBasin(p, uBasins[0]) || inBasin(p, uBasins[1]) || !ownsRiver(p, int(vFlow.z - 2.5))) {
    discard;
  }
  vec3 visible = 1.0 - smoothstep(vec3(0.25), vec3(0.7), footprint * vec3(0.22, 0.6, 1.5));
  vec3 swell = waterNoise((p - flow) * 0.22 + vec2(0.11, 0.07) * uTime);
  vec2 slope = swell.yz * (0.5 * 0.22) * visible.x;
  slope += waterNoise((p - 1.6 * flow) * 0.6 + vec2(-0.21, 0.13) * uTime).yz * (0.28 * 0.6) * visible.y;
  slope += waterNoise((p - 2.4 * flow) * 1.5 + vec2(-0.3, 0.27) * uTime).yz * (0.14 * 1.5) * visible.z;
  float speed = length(vFlow.xy);
  float amp = mix(0.10, 0.2, clamp(speed * 0.4, 0.0, 1.0));
  vec3 N = vec3(-slope.x * amp, 1.0, -slope.y * amp);

  for (int i = 0; i < ${MAX_RIPPLES}; i++) {
    vec4 r = uRipples[i];
    float age = uTime - r.z;
    if (r.w > 0.0 && age > 0.0 && age < 3.2) {
      vec2 dv = p - r.xy;
      float d = length(dv);
      float front = age * 2.4;
      float ring = sin((d - front) * 7.0) * (1.0 - smoothstep(front - 0.2, front + 0.6, d)) * smoothstep(front - 3.5, front - 0.5, d);
      ring *= 1.0 - smoothstep(0.2, 0.5, footprint * 1.11);
      N.xz += normalize(dv + 1e-4) * ring * exp(-age * 1.3) * r.w * 0.4;
    }
  }

  if (uRain > 0.01) {
    vec2 cell = floor(p * 1.3);
    vec2 cf = fract(p * 1.3) - 0.5;
    float rnd = hash12(cell);
    float ph = fract(uTime * (0.9 + rnd * 0.8) + rnd * 7.0);
    vec2 o = (vec2(hash12(cell + 3.3), hash12(cell + 9.1)) - 0.5) * 0.5;
    float d = length(cf - o);
    float ring = sin((d - ph * 0.45) * 40.0) * (1.0 - smoothstep(0.45 * ph - 0.05, 0.45 * ph + 0.05, d)) * (1.0 - ph);
    ring *= 1.0 - smoothstep(0.2, 0.5, footprint * 8.3);
    N.xz += normalize(cf - o + 1e-4) * ring * 0.25 * uRain;
  }
  N = normalize(N);

  vec3 V = normalize(cameraPosition - vWPos);
  float fres = pow(1.0 - max(dot(N, V), 0.0), 5.0);
  vec3 R = reflect(-V, N);
  vec3 sky = mix(uHorizon, uZenith, pow(clamp(R.y, 0.0, 1.0), 0.6));
  vec3 base = mix(uShallow, uDeep, smoothstep(0.0, 3.0, depth));
  base *= mix(1.0, 0.32, uNight);
  vec3 col = mix(base, sky, clamp(0.08 + fres * 0.9, 0.0, 1.0));
  float spec = pow(max(dot(R, uSunDir), 0.0), 220.0);
  col += uSunColor * spec * 2.4 * (1.0 - uRain * 0.7);

  float grain = waterNoise((p - 0.35 * flow) * 2.2 + vec2(0.25, -0.18) * uTime).x;
  float foamN = mix(grain, 0.5, smoothstep(0.25, 0.7, 2.2 * footprint));
  // 水沿地形缓坡进退：贴岸的泡沫随长波移动，在陆地和极浅处都能看到河床。
  float washDepth = 0.045 + 0.13 * swell.x + 0.035 * uRain;
  float washWidth = max(0.028, depthAA);
  float wash = 1.0 - smoothstep(washWidth, washWidth * 2.0, abs(depth - washDepth));
  wash *= 0.028 / washWidth;
  float foam = wash * smoothstep(0.34, 0.73, foamN) * 0.74;
  // 湍急处（河道中心）也带一点白沫
  foam += clamp(speed * 0.3, 0.0, 0.5) * smoothstep(0.62, 0.9, foamN) * 0.5;
  // 水帘入潭的横向冲击带，气泡沿实际落水方向散开。
  vec2 offset = p - uFallOutlet.xy;
  if (dot(offset, offset) < 144.0) {
    vec2 direction = uFallOutlet.zw;
    vec2 basin = vec2(dot(offset, vec2(-direction.y, direction.x)) / 5.1, (dot(offset, direction) - 1.1) / 3.8);
    float radius = length(basin);
    float boil = waterNoise(basin * vec2(3.4, 2.6) + 0.28 * swell.yz - vec2(0.0, 0.8 * uTime)).x;
    float churn = 1.0 - smoothstep(0.35, 1.35, radius + (boil - 0.5) * 0.48);
    float crests = cos(radius * 18.0 + boil * 6.0 - uTime * 4.8) * (1.0 - smoothstep(0.25, 0.7, footprint * 0.76));
    float resolved = 1.0 - smoothstep(0.25, 0.65, footprint * 9.0);
    float detail = 0.0;
    if (churn * resolved > 0.001) {
      vec2 cell = (p - direction * 0.55 * uTime) * 9.0 + vec2(boil, foamN) * 1.8;
      detail = (bubbleEdges(cell) - 0.25) * resolved;
    }
    foam += churn * (0.28 + 0.48 * foamN + 0.36 * boil + 0.12 * crests + 0.16 * detail);
  }
  col = mix(col, vec3(0.95, 0.98, 1.0) * mix(1.0, 0.42, uNight), clamp(foam, 0.0, 1.0) * 0.85);

  float path = depth / max(dot(N, V), 0.35);
  float alpha = clamp(0.12 + 0.82 * (1.0 - exp(-1.1 * path)) + fres * 0.45 + foam * 0.55, 0.0, 1.0);
  alpha *= smoothstep(0.0, depthAA, depth);

  float dist = length(cameraPosition - vWPos);
  // 水面主要映着天空，云影与岸边遮蔽只压一部分；雾与地形用同一条公式，岸线才不会出现色差
  col = mix(col, atmoShade(col, vWPos), 0.7);
  col = atmoFog(col, vWPos, cameraPosition, dist, uFogColor, uFogDensity);
  gl_FragColor = vec4(col, alpha);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

const FALL_VERT = /* glsl */ `
varying vec2 vUv;
varying vec3 vWPos;
void main() {
  vUv = uv;
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vWPos = wp.xyz;
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`;

const FALL_FRAG = /* glsl */ `
uniform float uTime;
uniform float uNight;
uniform float uFogDensity;
uniform vec3 uFogColor;
varying vec2 vUv;
varying vec3 vWPos;
${ATMO_GLSL}
float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
float vnoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash12(i), hash12(i + vec2(1.0, 0.0)), f.x), mix(hash12(i + vec2(0.0, 1.0)), hash12(i + vec2(1.0, 1.0)), f.x), f.y);
}
void main() {
  float streak = vnoise(vec2(vUv.x * 24.0, vUv.y * 5.0 - uTime * 2.6));
  float streak2 = vnoise(vec2(vUv.x * 62.0 + 3.0, vUv.y * 9.0 - uTime * 4.3));
  float a = smoothstep(0.15, 0.9, streak * 0.65 + streak2 * 0.45);
  float edge = smoothstep(0.0, 0.2, vUv.x) * (1.0 - smoothstep(0.8, 1.0, vUv.x));
  vec3 col = mix(vec3(0.6, 0.8, 0.93), vec3(1.0), a) * mix(1.0, 0.4, uNight);
  float landing = 1.0 - smoothstep(0.958 + 0.021 * streak2, 1.0, vUv.y);
  float alpha = (0.5 + 0.45 * a) * edge * smoothstep(0.0, 0.04, vUv.y) * landing;
  float dist = length(cameraPosition - vWPos);
  col = atmoFog(col, vWPos, cameraPosition, dist, uFogColor, uFogDensity);
  gl_FragColor = vec4(col, alpha);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

function flatQuad(basinId: number, y: number, flowX = 0, flowZ = 0): THREE.BufferGeometry {
  const { x: cx, y: cz, z: half } = BASINS[basinId];
  const pos = new Float32Array([cx - half, y, cz - half, cx + half, y, cz - half, cx - half, y, cz + half, cx + half, y, cz + half]);
  const flow = new Float32Array(12);
  for (let i = 0; i < 4; i++) {
    flow[i * 3] = flowX;
    flow[i * 3 + 1] = flowZ;
    flow[i * 3 + 2] = basinId;
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('aFlow', new THREE.BufferAttribute(flow, 3));
  geo.setIndex([0, 2, 1, 1, 2, 3]);
  geo.computeBoundingSphere();
  return geo;
}

function riverRibbon(): THREE.BufferGeometry {
  const pos: number[] = [];
  const flow: number[] = [];
  const idx: number[] = [];
  for (let i = 0; i < RIVER_PATH.length - 1; i++) {
    const a = RIVER_PATH[i];
    const b = RIVER_PATH[i + 1];
    const length = Math.hypot(b.x - a.x, b.z - a.z);
    const tx = (b.x - a.x) / length, tz = (b.z - a.z) / length;
    // 端帽水平延长；裁切到最近河段后形成弯道和圆头，整条河仍是一次绘制。
    const spans = [-a.w * 0.52, 0, length, length + b.w * 0.52];
    const first = pos.length / 3;
    for (const along of spans) {
      const t = THREE.MathUtils.clamp(along / length, 0, 1);
      const half = THREE.MathUtils.lerp(a.w, b.w, t) * 0.52;
      const y = THREE.MathUtils.lerp(a.y, b.y, t);
      const row = pos.length / 3;
      for (const side of [1, -1]) {
        const px = a.x + tx * along - side * tz * half;
        const pz = a.z + tz * along + side * tx * half;
        pos.push(px, y, pz);
        // 湖潭出口附近与静水连续，向河心逐渐加速。
        const pool = i === 0;
        const basin = BASINS[pool ? 1 : 0];
        const distance = Math.hypot(px - basin.x, pz - basin.y) - basin.z;
        const river = THREE.MathUtils.smoothstep(distance, 0, 5.5);
        flow.push(THREE.MathUtils.lerp(pool ? 0.25 : 0, tx * 1.6, river), THREE.MathUtils.lerp(pool ? 0.2 : 0, tz * 1.6, river), 3 + i);
      }
      if (row > first) idx.push(row - 2, row - 1, row, row, row - 1, row + 1);
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('aFlow', new THREE.Float32BufferAttribute(flow, 3));
  geo.setIndex(idx);
  geo.computeBoundingSphere();
  return geo;
}

function waterfallRibbon(): THREE.BufferGeometry {
  const F = LANDMARK.waterfall;
  const SEG = 18;
  const half = 3.6;
  const dx = F.bottomX - F.topX;
  const dz = F.bottomZ - F.topZ;
  const len = Math.hypot(dx, dz);
  const nx = -dz / len;
  const nz = dx / len;
  const pos: number[] = [];
  const uv: number[] = [];
  const idx: number[] = [];
  for (let i = 0; i <= SEG; i++) {
    const t = i / SEG;
    // 抛物线：先向外抛，再垂直下落
    const out = 1 - (1 - t) * (1 - t);
    const x = F.topX + dx * out;
    const z = F.topZ + dz * out;
    const y = F.topY + (F.bottomY - F.topY) * t * t * 0.35 + (F.bottomY - F.topY) * t * 0.65;
    const w = half * (1 + t * 0.35);
    pos.push(x + nx * w, y, z + nz * w, x - nx * w, y, z - nz * w);
    uv.push(0, t, 1, t);
    if (i > 0) {
      const b = (i - 1) * 2;
      idx.push(b, b + 1, b + 2, b + 2, b + 1, b + 3);
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  geo.setIndex(idx);
  geo.computeBoundingSphere();
  return geo;
}

/** 该处的水面高度；没有水返回 -Infinity。 */
export function waterHeightAt(x: number, z: number): number {
  const surf = waterSurfaceAt(x, z);
  if (surf === -Infinity) return -Infinity;
  return surf > heightAt(x, z) ? surf : -Infinity;
}

/** 水深（没有水返回 0）。 */
export function waterDepthAt(x: number, z: number): number {
  const w = waterHeightAt(x, z);
  return w === -Infinity ? 0 : w - heightAt(x, z);
}

export { currentAt };

export function createWater(scene: THREE.Scene): WaterHandle {
  const ripples: THREE.Vector4[] = [];
  for (let i = 0; i < MAX_RIPPLES; i++) ripples.push(new THREE.Vector4(0, 0, -100, 0));
  let rippleIndex = 0;
  let time = 0;
  const outlet = LANDMARK.waterfall;
  const fallDirection = new THREE.Vector2(outlet.bottomX - outlet.topX, outlet.bottomZ - outlet.topZ).normalize();

  const uniforms = {
    uTime: { value: 0 },
    uRain: { value: 0 },
    uNight: { value: 0 },
    uFogDensity: { value: 0.001 },
    uShallow: { value: new THREE.Color('#4fb5c4') },
    uDeep: { value: new THREE.Color('#0f4a6e') },
    uHorizon: { value: new THREE.Color('#a8cff0') },
    uZenith: { value: new THREE.Color('#2c6ccc') },
    uSunDir: { value: new THREE.Vector3(0, 1, 0) },
    uSunColor: { value: new THREE.Color('#ffffff') },
    uFogColor: { value: new THREE.Color('#a8cff0') },
    uFallOutlet: { value: new THREE.Vector4(outlet.bottomX, outlet.bottomZ, fallDirection.x, fallDirection.y) },
    uBasins: { value: BASINS },
    uRiverNodes: { value: RIVER_PATH.map(n => new THREE.Vector3(n.x, n.z, n.w * 0.51)) },
    uRipples: { value: ripples },
    uHeightTex: { value: heightTexture },
    uWorldSize: { value: WORLD_SIZE },
    uGridN: { value: GRID_N },
    ...ATMO,
  };

  const material = new THREE.ShaderMaterial({
    uniforms,
    vertexShader: WATER_VERT,
    fragmentShader: WATER_FRAG,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
  });

  const group = new THREE.Group();
  group.name = 'water';
  const geometries: THREE.BufferGeometry[] = [];
  const add = (geo: THREE.BufferGeometry, order: number): THREE.Mesh => {
    geometries.push(geo);
    const mesh = new THREE.Mesh(geo, material);
    mesh.renderOrder = order;
    mesh.matrixAutoUpdate = false;
    group.add(mesh);
    return mesh;
  };

  add(flatQuad(0, WATER_LEVEL), 2);
  add(flatQuad(1, LANDMARK.plunge.level, 0.25, 0.2), 2);
  add(flatQuad(2, LANDMARK.tarn.level, 0.3, 0.35), 2);
  add(riverRibbon(), 3);

  const fallUniforms = {
    uTime: uniforms.uTime,
    uNight: uniforms.uNight,
    uFogDensity: uniforms.uFogDensity,
    uFogColor: uniforms.uFogColor,
    ...ATMO,
  };
  const fallMaterial = new THREE.ShaderMaterial({
    uniforms: fallUniforms,
    vertexShader: FALL_VERT,
    fragmentShader: FALL_FRAG,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  const fallGeo = waterfallRibbon();
  geometries.push(fallGeo);
  const fall = new THREE.Mesh(fallGeo, fallMaterial);
  fall.renderOrder = 4;
  fall.matrixAutoUpdate = false;
  group.add(fall);

  scene.add(group);

  return {
    group,
    update(dt: number, _time: number, env: WaterEnv) {
      time += dt;
      uniforms.uTime.value = time;
      uniforms.uRain.value = env.rain;
      uniforms.uNight.value = env.night;
      uniforms.uFogDensity.value = env.fogDensity;
      uniforms.uHorizon.value.copy(env.horizon);
      uniforms.uZenith.value.copy(env.zenith);
      uniforms.uSunDir.value.copy(env.sunDir);
      uniforms.uSunColor.value.copy(env.sunColor);
      uniforms.uFogColor.value.copy(env.fogColor);
    },
    addRipple(x: number, z: number, strength: number) {
      ripples[rippleIndex].set(x, z, time, strength);
      rippleIndex = (rippleIndex + 1) % MAX_RIPPLES;
    },
    dispose() {
      scene.remove(group);
      for (const g of geometries) g.dispose();
      material.dispose();
      fallMaterial.dispose();
    },
  };
}
