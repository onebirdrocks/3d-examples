import * as THREE from 'three';
import { clamp, lerp, smoothstep } from '../core/math';
import type { WeatherKind } from '../types';
import { ATMO, CLOUD_PERIOD } from './atmosphere';

/**
 * 天空、太阳/月亮、昼夜光照与雾。
 * 天空穹顶是一个程序化着色器：渐变天色、太阳与光晕、月亮、星空、两层流动的云。
 * 所有颜色随「太阳高度」在 昼 / 黄金时刻 / 暮色 / 夜 四套调色板之间连续插值，再按天气向阴天偏移。
 */

export interface SkyState {
  /** 0..24 */
  timeOfDay: number;
  /** 云量 0..1 */
  cloud: number;
  /** 雨量 0..1 */
  rain: number;
  /** 风的水平方向（单位向量）与强度，用于云层漂移 */
  windX: number;
  windZ: number;
  /** 闪电闪光 0..1（可选）。 */
  flash?: number;
}

export interface SkyHandle {
  dome: THREE.Mesh;
  sun: THREE.DirectionalLight;
  hemi: THREE.HemisphereLight;
  fog: THREE.FogExp2;
  /** 当前主光方向（指向光源）。 */
  readonly lightDir: THREE.Vector3;
  readonly sunDir: THREE.Vector3;
  /** 0..1，夜晚程度。 */
  readonly night: number;
  readonly sunElevation: number;
  /** 地平线颜色（供水面反射等使用）。 */
  readonly horizonColor: THREE.Color;
  readonly zenithColor: THREE.Color;
  update(dt: number, focus: THREE.Vector3, state: SkyState): void;
  setShadowQuality(size: number, range: number): void;
  dispose(): void;
}

interface Palette {
  zenith: THREE.Color;
  horizon: THREE.Color;
  /** 天色渐变的中段颜色（默认取地平线与天顶的 38% 混合，等同于两段渐变）。 */
  mid: THREE.Color;
  midAt: number;
  light: THREE.Color;
  lightIntensity: number;
  hemiSky: THREE.Color;
  hemiGround: THREE.Color;
  hemiIntensity: number;
  fog: number;
  cloudLight: THREE.Color;
  cloudDark: THREE.Color;
}

const pal = (
  zenith: string,
  horizon: string,
  light: string,
  lightIntensity: number,
  hemiSky: string,
  hemiGround: string,
  hemiIntensity: number,
  fog: number,
  cloudLight: string,
  cloudDark: string,
  mid?: string,
  midAt = 0.38,
): Palette => ({
  zenith: new THREE.Color(zenith),
  horizon: new THREE.Color(horizon),
  mid: mid ? new THREE.Color(mid) : new THREE.Color(horizon).lerp(new THREE.Color(zenith), midAt),
  midAt,
  light: new THREE.Color(light),
  lightIntensity,
  hemiSky: new THREE.Color(hemiSky),
  hemiGround: new THREE.Color(hemiGround),
  hemiIntensity,
  fog,
  cloudLight: new THREE.Color(cloudLight),
  cloudDark: new THREE.Color(cloudDark),
});

const DAY = pal('#2c6ccc', '#a8cff0', '#fff0d2', 3.4, '#c3dcff', '#7c8a58', 2.5, 0.00105, '#ffffff', '#9eacbd');
const GOLDEN = pal('#3c5cab', '#f5b06a', '#ffac6c', 2.7, '#f3caa2', '#6a6444', 1.9, 0.0013, '#ffd9b0', '#8b7f92');
// 暮色：地平线是偏橙的桃色而不是砖红，往上先过渡到淡紫蓝再到靛蓝（橙与靛蓝直接混合会整片发粉），
// 环境光偏冷——这样日落后地面不会一片暗红。
const TWILIGHT = pal('#26386f', '#eaa67c', '#ffb386', 0.9, '#9a9ccc', '#4a4650', 1.85, 0.0015, '#dcab98', '#47425f', '#8d93c4', 0.3);
// 夜：环境光与月光都比原来亮一档，暗部保留细节而不是死黑，整体仍是深蓝。
const NIGHT = pal('#060c22', '#17274c', '#8ea4e6', 1.15, '#3d528f', '#1b2134', 1.75, 0.0016, '#232e50', '#0c1122');
const OVERCAST_DAY = new THREE.Color('#8b96a3');
const OVERCAST_NIGHT = new THREE.Color('#131824');
const FLASH_COLOR = new THREE.Color('#cfdcff');
const MOON_TINT = new THREE.Color('#8198dc');
/** 云影在地面上的移动速度（米/秒）。 */
const CLOUD_SHADOW_SPEED = 5.5;

const VERT = /* glsl */ `
varying vec3 vDir;
void main() {
  vDir = position;
  vec4 p = modelViewMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * p;
  gl_Position.z = gl_Position.w;
}
`;

const FRAG = /* glsl */ `
uniform vec3 uZenith;
uniform vec3 uHorizon;
uniform vec3 uMid;
uniform float uMidAt;
uniform vec3 uGround;
uniform vec3 uSunDir;
uniform vec3 uMoonDir;
uniform vec3 uSunColor;
uniform vec3 uCloudLight;
uniform vec3 uCloudDark;
uniform vec2 uWind;
uniform float uTime;
uniform float uCloud;
uniform float uRain;
uniform float uNight;
uniform float uSunGlow;
uniform float uFlash;
varying vec3 vDir;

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
float fbm(vec2 p) {
  float a = 0.5;
  float s = 0.0;
  for (int i = 0; i < 5; i++) {
    s += a * vnoise(p);
    p = p * 2.03 + vec2(17.3, 9.1);
    a *= 0.5;
  }
  return s;
}

void main() {
  vec3 d = normalize(vDir);
  float h = d.y;
  float t = pow(clamp(h, 0.0, 1.0), 0.52);
  vec3 col = t < uMidAt ? mix(uHorizon, uMid, t / uMidAt) : mix(uMid, uZenith, (t - uMidAt) / (1.0 - uMidAt));
  col = mix(col, uGround, smoothstep(0.0, -0.22, h));

  float sd = max(dot(d, uSunDir), 0.0);
  col += uSunColor * (pow(sd, 420.0) * 7.0 + pow(sd, 26.0) * 0.4 + pow(sd, 4.0) * 0.14) * uSunGlow;

  float md = max(dot(d, uMoonDir), 0.0);
  col += vec3(0.78, 0.85, 1.0) * (smoothstep(0.9990, 0.9996, md) * 1.6 + pow(md, 48.0) * 0.16) * uNight;

  if (uNight > 0.01 && h > 0.0) {
    vec2 sp = d.xz / (0.35 + h) * 85.0;
    vec2 cell = floor(sp);
    vec2 f = fract(sp) - 0.5;
    float r = hash12(cell);
    vec2 jitter = (vec2(hash12(cell + 3.1), hash12(cell + 7.7)) - 0.5) * 0.6;
    float star = step(0.982, r) * smoothstep(0.2, 0.0, length(f + jitter));
    float tw = 0.65 + 0.35 * sin(uTime * (1.2 + r * 3.0) + r * 40.0);
    col += vec3(0.9, 0.95, 1.0) * star * tw * uNight * smoothstep(0.0, 0.3, h) * (1.0 - uCloud * 0.85);
  }

  if (h > 0.01) {
    vec2 cp = d.xz / (h + 0.13) * 0.5;
    vec2 w = uWind * uTime * 0.011;
    float n = fbm(cp + w) * 0.66 + fbm(cp * 2.15 - w * 1.7 + 4.0) * 0.34;
    float cov = mix(0.66, 0.16, uCloud);
    float a = smoothstep(cov, cov + 0.26, n);
    float shade = smoothstep(cov, cov + 0.55, n);
    vec3 ccol = mix(uCloudLight, uCloudDark, clamp(shade * 0.8 + uRain * 0.3, 0.0, 1.0));
    ccol += uSunColor * pow(sd, 6.0) * 0.3 * (1.0 - shade) * uSunGlow;
    float fade = smoothstep(0.02, 0.24, h);
    col = mix(col, ccol, a * fade * 0.94);
    // 闪电：整片云层被照亮
    col += vec3(0.72, 0.8, 1.0) * uFlash * (0.12 + 1.1 * a) * fade;
  }
  col += vec3(0.72, 0.8, 1.0) * uFlash * 0.06;

  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

function mixPalette(out: Palette, a: Palette, b: Palette, t: number): void {
  out.zenith.copy(a.zenith).lerp(b.zenith, t);
  out.horizon.copy(a.horizon).lerp(b.horizon, t);
  out.mid.copy(a.mid).lerp(b.mid, t);
  out.midAt = lerp(a.midAt, b.midAt, t);
  out.light.copy(a.light).lerp(b.light, t);
  out.lightIntensity = lerp(a.lightIntensity, b.lightIntensity, t);
  out.hemiSky.copy(a.hemiSky).lerp(b.hemiSky, t);
  out.hemiGround.copy(a.hemiGround).lerp(b.hemiGround, t);
  out.hemiIntensity = lerp(a.hemiIntensity, b.hemiIntensity, t);
  out.fog = lerp(a.fog, b.fog, t);
  out.cloudLight.copy(a.cloudLight).lerp(b.cloudLight, t);
  out.cloudDark.copy(a.cloudDark).lerp(b.cloudDark, t);
}

export function createSky(scene: THREE.Scene): SkyHandle {
  const uniforms = {
    uZenith: { value: new THREE.Color() },
    uHorizon: { value: new THREE.Color() },
    uMid: { value: new THREE.Color() },
    uMidAt: { value: 0.38 },
    uGround: { value: new THREE.Color() },
    uSunDir: { value: new THREE.Vector3(0, 1, 0) },
    uMoonDir: { value: new THREE.Vector3(0, -1, 0) },
    uSunColor: { value: new THREE.Color() },
    uCloudLight: { value: new THREE.Color() },
    uCloudDark: { value: new THREE.Color() },
    uWind: { value: new THREE.Vector2(1, 0) },
    uTime: { value: 0 },
    uCloud: { value: 0.25 },
    uRain: { value: 0 },
    uNight: { value: 0 },
    uSunGlow: { value: 1 },
    uFlash: { value: 0 },
  };
  const domeGeo = new THREE.SphereGeometry(1, 48, 24);
  const domeMat = new THREE.ShaderMaterial({
    uniforms,
    vertexShader: VERT,
    fragmentShader: FRAG,
    side: THREE.BackSide,
    depthWrite: false,
    fog: false,
  });
  const dome = new THREE.Mesh(domeGeo, domeMat);
  dome.name = 'sky';
  dome.frustumCulled = false;
  dome.renderOrder = -1000;
  dome.scale.setScalar(4200);
  scene.add(dome);

  const sun = new THREE.DirectionalLight(0xffffff, 2.5);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  sun.shadow.bias = -0.0005;
  sun.shadow.normalBias = 0.05;
  scene.add(sun);
  scene.add(sun.target);

  const hemi = new THREE.HemisphereLight(0xffffff, 0x445533, 0.9);
  scene.add(hemi);

  const fog = new THREE.FogExp2(0xa8cff0, 0.0011);
  scene.fog = fog;

  const cur: Palette = {
    zenith: new THREE.Color(),
    horizon: new THREE.Color(),
    mid: new THREE.Color(),
    midAt: 0.38,
    light: new THREE.Color(),
    lightIntensity: 1,
    hemiSky: new THREE.Color(),
    hemiGround: new THREE.Color(),
    hemiIntensity: 1,
    fog: 0.001,
    cloudLight: new THREE.Color(),
    cloudDark: new THREE.Color(),
  };
  const overcast = new THREE.Color();
  const lightDir = new THREE.Vector3(0, 1, 0);
  const sunDir = new THREE.Vector3(0, 1, 0);
  const moonDir = new THREE.Vector3(0, -1, 0);
  const horizonColor = new THREE.Color();
  const zenithColor = new THREE.Color();
  const right = new THREE.Vector3();
  const up = new THREE.Vector3();
  const snapped = new THREE.Vector3();
  let shadowRange = 62;
  let night = 0;
  let sunElevation = 1;
  const cloudOffset = new THREE.Vector2();
  const cloudOffsetB = new THREE.Vector2();
  const moonScatter = new THREE.Color();

  function setShadowQuality(size: number, range: number): void {
    shadowRange = range;
    sun.shadow.mapSize.set(size, size);
    const cam = sun.shadow.camera;
    cam.left = -range;
    cam.right = range;
    cam.top = range;
    cam.bottom = -range;
    cam.near = 1;
    cam.far = range * 4.2;
    cam.updateProjectionMatrix();
    if (sun.shadow.map) {
      sun.shadow.map.dispose();
      sun.shadow.map = null;
    }
  }
  setShadowQuality(2048, shadowRange);

  return {
    dome,
    sun,
    hemi,
    fog,
    lightDir,
    sunDir,
    get night() {
      return night;
    },
    get sunElevation() {
      return sunElevation;
    },
    horizonColor,
    zenithColor,
    setShadowQuality,
    update(_dt: number, focus: THREE.Vector3, state: SkyState) {
      uniforms.uTime.value += _dt;
      // 太阳轨迹：6 点从东方升起，18 点落向西方，正午略偏南
      const a = ((state.timeOfDay - 6) / 24) * Math.PI * 2;
      sunDir.set(Math.cos(a), Math.sin(a) * 0.92, Math.sin(a) * 0.38).normalize();
      moonDir.set(-Math.cos(a), -Math.sin(a) * 0.92, -Math.sin(a) * 0.38 + 0.2).normalize();
      sunElevation = sunDir.y;

      if (sunElevation > 0.35) mixPalette(cur, DAY, DAY, 0);
      else if (sunElevation > 0.08) mixPalette(cur, GOLDEN, DAY, smoothstep(0.08, 0.35, sunElevation));
      else if (sunElevation > -0.05) mixPalette(cur, TWILIGHT, GOLDEN, smoothstep(-0.05, 0.08, sunElevation));
      // 暮色多留一会儿：太阳落到地平线下约 20° 才完全入夜（原来约 12° 就全黑了）
      else mixPalette(cur, NIGHT, TWILIGHT, smoothstep(-0.34, -0.1, sunElevation));
      // 星星比天色晚一步：日落时天还亮着，星星要到太阳落到地平线下约 20° 才全部出来
      night = 1 - smoothstep(-0.34, -0.08, sunElevation);

      // 天气：向阴天灰偏移
      const cloud = clamp(state.cloud, 0, 1);
      const rain = clamp(state.rain, 0, 1);
      overcast.copy(OVERCAST_DAY).lerp(OVERCAST_NIGHT, night);
      const gray = cloud * 0.72;
      cur.zenith.lerp(overcast, gray);
      cur.horizon.lerp(overcast, gray * 0.85);
      cur.mid.lerp(overcast, gray * 0.85);
      cur.hemiSky.lerp(overcast, gray * 0.8);
      cur.cloudLight.lerp(overcast, cloud * 0.55);
      cur.cloudDark.lerp(overcast, cloud * 0.5);
      const lightK = (1 - 0.7 * cloud) * (1 - 0.25 * rain);
      const hemiK = 1 - 0.28 * cloud;

      // 主光：白天跟太阳，夜里跟月亮，交接时强度过零
      if (sunElevation > -0.02) {
        lightDir.copy(sunDir);
        sun.color.copy(cur.light);
        sun.intensity = cur.lightIntensity * lightK * smoothstep(-0.02, 0.1, sunElevation);
      } else {
        lightDir.copy(moonDir);
        sun.color.set('#8198dc');
        sun.intensity = cur.lightIntensity * (1 - 0.6 * cloud) * smoothstep(-0.02, -0.14, sunElevation);
      }
      hemi.color.copy(cur.hemiSky);
      hemi.groundColor.copy(cur.hemiGround);
      hemi.intensity = cur.hemiIntensity * hemiK;
      const flash = clamp(state.flash ?? 0, 0, 1);
      if (flash > 0.001) {
        hemi.color.lerp(FLASH_COLOR, flash * 0.75);
        hemi.intensity += flash * 5.5;
      }

      horizonColor.copy(cur.horizon);
      zenithColor.copy(cur.zenith);
      fog.color.copy(cur.horizon);
      fog.density = cur.fog * (1 + 1.2 * cloud + 2.4 * rain);

      // 大气层：高度雾的散射色、云影的偏移与强度（见 atmosphere.ts）
      ATMO.uAtmoSunDir.value.copy(lightDir);
      ATMO.uAtmoSunTint.value.copy(cur.light).multiplyScalar(0.5 * smoothstep(-0.08, 0.1, sunElevation) * (1 - 0.75 * cloud));
      moonScatter.copy(MOON_TINT).multiplyScalar(0.1 * night * (1 - 0.6 * cloud));
      ATMO.uAtmoSunTint.value.add(moonScatter);
      const drift = (CLOUD_SHADOW_SPEED * _dt) / CLOUD_PERIOD;
      cloudOffset.x = (((cloudOffset.x + state.windX * drift) % 1) + 1) % 1;
      cloudOffset.y = (((cloudOffset.y + state.windZ * drift) % 1) + 1) % 1;
      // 第二层：方向转 90°、快 37%，让斑块在移动中缓慢变形（同样按 1 回绕，回绕时不会跳变）
      const driftB = drift * 1.37;
      cloudOffsetB.x = (((cloudOffsetB.x + state.windZ * driftB) % 1) + 1) % 1;
      cloudOffsetB.y = (((cloudOffsetB.y - state.windX * driftB) % 1) + 1) % 1;
      ATMO.uAtmoCloud.value.set(1 / CLOUD_PERIOD, cloudOffset.x, cloudOffset.y, lerp(0.68, 0.08, cloud));
      ATMO.uAtmoCloudB.value.set(cloudOffsetB.x, cloudOffsetB.y);
      // 主光越弱（阴天、清晨、夜晚），云影的对比也越弱
      ATMO.uAtmoCloudK.value = 0.44 * clamp(sun.intensity / 3.4, 0, 1) * (1 - 0.55 * cloud);
      // 夜里几乎没有直射光，接触遮蔽与脚下暗斑按夜晚程度减弱，免得林下黑成一片
      ATMO.uAtmoAo.value.w = 0.65 * (1 - 0.45 * night);
      ATMO.uAtmoBlobK.value = 0.5 * (1 - 0.4 * night);

      uniforms.uZenith.value.copy(cur.zenith);
      uniforms.uHorizon.value.copy(cur.horizon);
      uniforms.uMid.value.copy(cur.mid);
      uniforms.uMidAt.value = cur.midAt;
      uniforms.uGround.value.copy(cur.horizon).multiplyScalar(0.55);
      uniforms.uSunDir.value.copy(sunDir);
      uniforms.uMoonDir.value.copy(moonDir);
      uniforms.uSunColor.value.copy(cur.light);
      uniforms.uCloudLight.value.copy(cur.cloudLight);
      uniforms.uCloudDark.value.copy(cur.cloudDark);
      uniforms.uWind.value.set(state.windX, state.windZ);
      uniforms.uCloud.value = cloud;
      uniforms.uRain.value = rain;
      uniforms.uNight.value = night;
      uniforms.uSunGlow.value = (1 - 0.75 * cloud) * smoothstep(-0.1, 0.06, sunElevation);
      uniforms.uFlash.value = flash;

      // 阴影相机跟随焦点，并按纹素对齐，避免移动时阴影边缘闪烁
      const texel = (shadowRange * 2) / sun.shadow.mapSize.x;
      right.crossVectors(lightDir, THREE.Object3D.DEFAULT_UP).normalize();
      up.crossVectors(right, lightDir).normalize();
      const r = Math.round(focus.dot(right) / texel) * texel;
      const u = Math.round(focus.dot(up) / texel) * texel;
      const f = focus.dot(lightDir);
      snapped.set(0, 0, 0).addScaledVector(right, r).addScaledVector(up, u).addScaledVector(lightDir, f);
      sun.target.position.copy(snapped);
      sun.position.copy(snapped).addScaledVector(lightDir, shadowRange * 2.1);
      sun.target.updateMatrixWorld();
      sun.updateMatrixWorld();

      dome.position.copy(focus);
    },
    dispose() {
      scene.remove(dome, sun, sun.target, hemi);
      domeGeo.dispose();
      domeMat.dispose();
      sun.shadow.map?.dispose();
      if (scene.fog === fog) scene.fog = null;
    },
  };
}

/** 天气名，用于 HUD。 */
export function weatherLabel(cloud: number, rain: number): WeatherKind {
  if (rain > 0.25) return 'rain';
  if (cloud > 0.55) return 'cloudy';
  return 'clear';
}
