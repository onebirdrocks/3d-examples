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

const WATER_VERT = /* glsl */ `
attribute vec2 aFlow;
varying vec3 vWPos;
varying vec2 vFlow;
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
uniform vec4 uRipples[${MAX_RIPPLES}];
varying vec3 vWPos;
varying vec2 vFlow;
varying float vSurfY;
${HEIGHT_GLSL}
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
float hgt(vec2 p, vec2 flow, float t) {
  float h = vnoise((p - flow) * 0.22 + vec2(t * 0.11, t * 0.07)) * 0.5;
  h += vnoise((p - flow * 1.6) * 0.6 - vec2(t * 0.21, -t * 0.13)) * 0.28;
  h += vnoise((p - flow * 2.4) * 1.5 + vec2(-t * 0.3, t * 0.27)) * 0.14;
  return h;
}

void main() {
  float depth = vSurfY - terrainHeight(vWPos.xz);
  if (depth <= 0.0) discard;
  vec2 p = vWPos.xz;
  vec2 flow = vFlow * uTime;
  float e = 0.25;
  float h0 = hgt(p, flow, uTime);
  float hx = hgt(p + vec2(e, 0.0), flow, uTime);
  float hz = hgt(p + vec2(0.0, e), flow, uTime);
  float amp = mix(0.06, 0.2, clamp(length(vFlow) * 0.4, 0.0, 1.0));
  vec3 N = vec3(-(hx - h0) / e * amp, 1.0, -(hz - h0) / e * amp);

  for (int i = 0; i < ${MAX_RIPPLES}; i++) {
    vec4 r = uRipples[i];
    float age = uTime - r.z;
    if (r.w > 0.0 && age > 0.0 && age < 3.2) {
      vec2 dv = p - r.xy;
      float d = length(dv);
      float front = age * 2.4;
      float ring = sin((d - front) * 7.0) * smoothstep(front + 0.6, front - 0.2, d) * smoothstep(front - 3.5, front - 0.5, d);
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
    float ring = sin((d - ph * 0.45) * 40.0) * smoothstep(0.45 * ph + 0.05, 0.45 * ph - 0.05, d) * (1.0 - ph);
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

  float foamN = vnoise(p * 2.2 + vec2(uTime * 0.25, -uTime * 0.18));
  float foam = smoothstep(0.3, 0.0, depth) * smoothstep(0.4, 0.8, foamN + 0.25 * sin(depth * 14.0 - uTime * 1.6));
  // 湍急处（河道中心）也带一点白沫
  foam += clamp(length(vFlow) * 0.3, 0.0, 0.5) * smoothstep(0.62, 0.9, foamN) * 0.5;
  col = mix(col, vec3(0.95, 0.98, 1.0) * mix(1.0, 0.42, uNight), clamp(foam, 0.0, 1.0) * 0.85);

  float alpha = mix(0.5, 0.94, smoothstep(0.0, 1.6, depth));
  alpha = clamp(alpha + fres * 0.5 + foam * 0.5, 0.0, 1.0);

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
  float edge = smoothstep(0.0, 0.2, vUv.x) * smoothstep(1.0, 0.8, vUv.x);
  vec3 col = mix(vec3(0.6, 0.8, 0.93), vec3(1.0), a) * mix(1.0, 0.4, uNight);
  float alpha = (0.5 + 0.45 * a) * edge * smoothstep(0.0, 0.04, vUv.y);
  float dist = length(cameraPosition - vWPos);
  col = atmoFog(col, vWPos, cameraPosition, dist, uFogColor, uFogDensity);
  gl_FragColor = vec4(col, alpha);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

function flatQuad(cx: number, cz: number, half: number, y: number, flowX = 0, flowZ = 0): THREE.BufferGeometry {
  const pos = new Float32Array([cx - half, y, cz - half, cx + half, y, cz - half, cx - half, y, cz + half, cx + half, y, cz + half]);
  const flow = new Float32Array(8);
  for (let i = 0; i < 4; i++) {
    flow[i * 2] = flowX;
    flow[i * 2 + 1] = flowZ;
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('aFlow', new THREE.BufferAttribute(flow, 2));
  geo.setIndex([0, 2, 1, 1, 2, 3]);
  geo.computeBoundingSphere();
  return geo;
}

function riverRibbon(): THREE.BufferGeometry {
  const SUB = 8;
  const pos: number[] = [];
  const flow: number[] = [];
  const idx: number[] = [];
  let v = 0;
  for (let i = 0; i < RIVER_PATH.length - 1; i++) {
    const a = RIVER_PATH[i];
    const b = RIVER_PATH[i + 1];
    const dx = b.x - a.x;
    const dz = b.z - a.z;
    const len = Math.hypot(dx, dz);
    const tx = dx / len;
    const tz = dz / len;
    // 法线（水平面内垂直于流向）
    const nx = -tz;
    const nz = tx;
    const steps = i === RIVER_PATH.length - 2 ? SUB + 1 : SUB;
    for (let s = 0; s < steps; s++) {
      const t = s / SUB;
      const x = a.x + dx * t;
      const z = a.z + dz * t;
      const y = a.y + (b.y - a.y) * t + 0.02;
      const half = (a.w + (b.w - a.w) * t) * 0.5 * 1.04;
      pos.push(x + nx * half, y, z + nz * half, x - nx * half, y, z - nz * half);
      flow.push(tx * 1.6, tz * 1.6, tx * 1.6, tz * 1.6);
      if (v > 0) idx.push(v - 2, v - 1, v, v, v - 1, v + 1);
      v += 2;
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('aFlow', new THREE.Float32BufferAttribute(flow, 2));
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

  const lake = LANDMARK.lake;
  add(flatQuad(lake.x, lake.z, lake.radius * 1.04, WATER_LEVEL), 2);
  const pool = LANDMARK.plunge;
  add(flatQuad(pool.x, pool.z, pool.radius * 1.06, pool.level, 0.25, 0.2), 2);
  const tarn = LANDMARK.tarn;
  add(flatQuad(tarn.x, tarn.z, tarn.radius * 1.06, tarn.level, 0.3, 0.35), 2);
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
