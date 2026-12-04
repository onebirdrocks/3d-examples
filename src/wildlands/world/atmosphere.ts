import * as THREE from 'three';
import { WORLD_HALF, WORLD_SIZE } from '../config';

/**
 * 大气与接触遮蔽（全局着色器片段）。
 *
 * 这一层解决三件「让东西落在地上、让远处有层次」的事：
 *  - 接触遮蔽：树、灌木、岩石、遗迹在地面留下一圈柔和的暗部（启动时烘焙进一张世界贴图），
 *    角色、敌人、滚石脚下是解析计算的暗斑（uAtmoBlobs）；
 *  - 云影：与天空同一套云量阈值的噪声贴图，沿光线方向投到地面，随风移动；
 *  - 大气透视：雾随高度变薄，朝太阳方向带一层暖色散射。
 *
 * 实现方式是改写 three 的雾片段（fog_*）。所有内置材质，以及包含这些片段的自定义
 * ShaderMaterial 都会一次性生效；共享 uniform 通过 Material.prototype.onBeforeCompile
 * 注入，自带 onBeforeCompile 的材质需要在自己的钩子里调用 injectAtmo()。
 * 不需要雾的材质（fog: false）不受影响。
 */

/** 动态暗斑（角色、敌人、滚石）的最大数量。 */
export const MAX_BLOBS = 8;
/** 云影贴图一个周期对应的世界长度（米）。斑块尺度是这个的四分之一左右。 */
export const CLOUD_PERIOD = 320;

export const ATMO = {
  /** 指向主光（白天是太阳，夜里是月亮）。 */
  uAtmoSunDir: { value: new THREE.Vector3(0, 1, 0) },
  /** 朝主光方向的雾色散射。 */
  uAtmoSunTint: { value: new THREE.Color(0, 0, 0) },
  /** x 高度衰减(1/m)  y 基准高度  z 低地浓度倍率  w 散射强度 */
  uAtmoFog: { value: new THREE.Vector4(1 / 55, 24, 1.12, 1) },
  /** R 遮蔽量，G 地面高度（烘焙）。 */
  uAtmoAoMap: { value: null as THREE.Texture | null },
  /** x 1/世界边长  y 高度量程  z 高度下限  w 遮蔽强度 */
  uAtmoAo: { value: new THREE.Vector4(1 / WORLD_SIZE, 200, -30, 0.65) },
  /** xyz 暗斑中心（y 为脚下地面高度），w 半径；w=0 表示空位。 */
  uAtmoBlobs: { value: Array.from({ length: MAX_BLOBS }, () => new THREE.Vector4(0, -9999, 0, 0)) },
  uAtmoBlobK: { value: 0.5 },
  uAtmoCloudTex: { value: null as THREE.Texture | null },
  /** x 1/周期  yz 随风累积的偏移  w 覆盖阈值（与天空同一公式） */
  uAtmoCloud: { value: new THREE.Vector4(1 / CLOUD_PERIOD, 0, 0, 0.6) },
  /** 第二层云影的偏移（方向旋转 90°、速度略快；与第一层一样按 1 回绕）。 */
  uAtmoCloudB: { value: new THREE.Vector2() },
  uAtmoCloudK: { value: 0 },
};

/** 片段着色器函数库：内置材质通过雾片段自动带上，水面与粒子手动包含。 */
export const ATMO_GLSL = /* glsl */ `
uniform vec3 uAtmoSunDir;
uniform vec3 uAtmoSunTint;
uniform vec4 uAtmoFog;
uniform sampler2D uAtmoAoMap;
uniform vec4 uAtmoAo;
uniform vec4 uAtmoBlobs[${MAX_BLOBS}];
uniform float uAtmoBlobK;
uniform sampler2D uAtmoCloudTex;
uniform vec4 uAtmoCloud;
uniform vec2 uAtmoCloudB;
uniform float uAtmoCloudK;

// 云影：沿光线方向把世界坐标推到云层高度，再查噪声。两次不同尺度、互相旋转 90° 的采样打散平铺感，
// 两层各自随风漂移（速度不同），斑块在移动中会缓慢变形。过渡带收得很窄，斑块才有清楚的边缘。
float atmoCloud( vec3 wpos ) {
	vec2 p = wpos.xz + uAtmoSunDir.xz * ( max( 260.0 - wpos.y, 0.0 ) / max( uAtmoSunDir.y, 0.22 ) );
	float n = texture2D( uAtmoCloudTex, p * uAtmoCloud.x - uAtmoCloud.yz ).r * 0.62
		+ texture2D( uAtmoCloudTex, vec2( p.y, - p.x ) * uAtmoCloud.x * 1.73 - uAtmoCloudB ).r * 0.38;
	// 两层平均后起伏会变窄，拉开一点，斑块才有实心
	n = ( n - 0.5 ) * 1.7 + 0.5;
	return smoothstep( uAtmoCloud.w, uAtmoCloud.w + 0.06, n );
}

// 接触遮蔽：烘焙贴图只影响贴近地面的片元（树冠、墙顶不该被树根的暗部染到），再叠加动态暗斑。
// 暗斑只压地面与草：高于脚下 0.8 米以上不压；中心 0.2 米内不压（站在上面的人或石头自己不该变黑），
// 0.4 米到 0.45 倍半径之间是满强度，再向外淡出。
float atmoGroundAo( vec3 wpos ) {
	vec4 t = texture2D( uAtmoAoMap, wpos.xz * uAtmoAo.x + 0.5 );
	float above = wpos.y - ( t.g * uAtmoAo.y + uAtmoAo.z );
	float ao = t.r * ( 1.0 - smoothstep( 0.25, 1.8, above ) );
	for ( int i = 0; i < ${MAX_BLOBS}; i ++ ) {
		vec4 b = uAtmoBlobs[ i ];
		float d = length( wpos.xz - b.xz );
		float k = smoothstep( 0.2, 0.4, d ) * ( 1.0 - smoothstep( 0.45, 1.0, d / max( b.w, 0.001 ) ) ) * ( 1.0 - smoothstep( 0.3, 0.8, wpos.y - b.y ) );
		ao = max( ao, k * step( 0.001, b.w ) );
	}
	return ao;
}

vec3 atmoShade( vec3 col, vec3 wpos ) {
	return col * ( 1.0 - uAtmoAo.w * atmoGroundAo( wpos ) ) * ( 1.0 - uAtmoCloudK * atmoCloud( wpos ) );
}

// 高度雾的浓度：低地更浓（雾沉在谷里），越往高处越薄，但不会比原来少——山顶的远景层次不能丢。
// depth 是视空间深度（与 three 的 vFogDepth 一致）。
float atmoFogAmount( vec3 wpos, float depth, float fogDensity ) {
	float hf = 0.86 + ( uAtmoFog.z - 0.86 ) * exp( - max( wpos.y - uAtmoFog.y, 0.0 ) * uAtmoFog.x );
	return 1.0 - exp( - fogDensity * fogDensity * depth * depth * hf * hf );
}

// 高度雾 + 朝太阳方向的散射。
vec3 atmoFog( vec3 col, vec3 wpos, vec3 camPos, float depth, vec3 fogColor, float fogDensity ) {
	float f = atmoFogAmount( wpos, depth, fogDensity );
	vec3 dir = normalize( wpos - camPos + vec3( 0.0, 1e-4, 0.0 ) );
	float s = max( dot( dir, uAtmoSunDir ), 0.0 );
	vec3 fc = fogColor + uAtmoSunTint * ( pow( s, 6.0 ) * 0.45 + pow( s, 40.0 ) * 0.5 ) * uAtmoFog.w;
	return mix( col, fc, f );
}
`;

const FOG_PARS_VERTEX = /* glsl */ `
#ifdef USE_FOG
	varying float vFogDepth;
	varying vec3 vFogWorld;
#endif
`;

const FOG_VERTEX = /* glsl */ `
#ifdef USE_FOG
	vFogDepth = - mvPosition.z;
	// 视图矩阵是刚体变换（world = R^T (view - t)）：转置它的旋转部分就能把视空间坐标换回世界空间，
	// 实例化与蒙皮都不需要特判；只依赖 viewMatrix，它对所有程序都会上传。
	vFogWorld = ( mvPosition.xyz - viewMatrix[3].xyz ) * mat3( viewMatrix );
#endif
`;

const FOG_PARS_FRAGMENT = /* glsl */ `
#ifdef USE_FOG
	uniform vec3 fogColor;
	varying float vFogDepth;
	varying vec3 vFogWorld;
	#ifdef FOG_EXP2
		uniform float fogDensity;
	#else
		uniform float fogNear;
		uniform float fogFar;
	#endif
	${ATMO_GLSL}
#endif
`;

const FOG_FRAGMENT = /* glsl */ `
#ifdef USE_FOG
	// 相机世界坐标 = -R^T t
	vec3 atmoCam = - viewMatrix[3].xyz * mat3( viewMatrix );
	gl_FragColor.rgb = atmoShade( gl_FragColor.rgb, vFogWorld );
	#ifdef FOG_EXP2
		gl_FragColor.rgb = atmoFog( gl_FragColor.rgb, vFogWorld, atmoCam, vFogDepth, fogColor, fogDensity );
	#else
		gl_FragColor.rgb = mix( gl_FragColor.rgb, fogColor, smoothstep( fogNear, fogFar, vFogDepth ) );
	#endif
#endif
`;

/** 把共享 uniform 挂到某个材质的着色器参数上（引用同一个对象，每帧改一次全体生效）。 */
export function injectAtmo(shader: { uniforms: Record<string, THREE.IUniform> }): void {
  Object.assign(shader.uniforms, ATMO);
}

let installed = false;

/**
 * 必须在任何材质编译之前调用一次。
 * enabled = false 时保留 three 原有的雾片段（不加遮蔽、云影与高度雾），只用于调试时做性能对比。
 */
export function installAtmosphere(enabled = true): void {
  if (installed) return;
  installed = true;

  if (!ATMO.uAtmoCloudTex.value) ATMO.uAtmoCloudTex.value = createCloudTexture();

  if (enabled) {
    const chunk = THREE.ShaderChunk as Record<string, string>;
    chunk.fog_pars_vertex = FOG_PARS_VERTEX;
    chunk.fog_vertex = FOG_VERTEX;
    chunk.fog_pars_fragment = FOG_PARS_FRAGMENT;
    chunk.fog_fragment = FOG_FRAGMENT;
  }

  const proto = THREE.Material.prototype;
  const base = proto.onBeforeCompile;
  proto.onBeforeCompile = function (this: THREE.Material, shader, renderer) {
    base.call(this, shader, renderer);
    injectAtmo(shader);
  };
}

/**
 * 可平铺的 fbm 噪声（5 个倍频，分布与天空着色器里的 fbm 一致），
 * 云影与天空用同一条覆盖阈值，所以天上的云量和地上的阴影比例对得上。
 */
export function createCloudTexture(size = 256): THREE.DataTexture {
  const acc = new Float32Array(size * size);
  let seed = 0x51ed270b;
  const rnd = (): number => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  let amp = 0.5;
  let period = 4;
  let total = 0;
  for (let o = 0; o < 5; o++) {
    const lat = new Float32Array(period * period);
    for (let i = 0; i < lat.length; i++) lat[i] = rnd();
    const cell = size / period;
    for (let y = 0; y < size; y++) {
      const fy = y / cell;
      const y0 = Math.floor(fy);
      const ty = fy - y0;
      const sy = ty * ty * (3 - 2 * ty);
      const ya = (y0 % period) * period;
      const yb = ((y0 + 1) % period) * period;
      for (let x = 0; x < size; x++) {
        const fx = x / cell;
        const x0 = Math.floor(fx);
        const tx = fx - x0;
        const sx = tx * tx * (3 - 2 * tx);
        const xa = x0 % period;
        const xb = (x0 + 1) % period;
        const top = lat[ya + xa] + (lat[ya + xb] - lat[ya + xa]) * sx;
        const bottom = lat[yb + xa] + (lat[yb + xb] - lat[yb + xa]) * sx;
        acc[y * size + x] += amp * (top + (bottom - top) * sy);
      }
    }
    total += amp;
    amp *= 0.5;
    period *= 2;
  }
  const data = new Uint8Array(size * size);
  for (let i = 0; i < data.length; i++) data[i] = Math.max(0, Math.min(255, Math.round((acc[i] / total) * 255)));
  const tex = new THREE.DataTexture(data, size, size, THREE.RedFormat, THREE.UnsignedByteType);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.needsUpdate = true;
  return tex;
}

export type AoStamp =
  | { shape: 'circle'; x: number; z: number; r: number; k: number }
  | { shape: 'box'; x: number; z: number; hx: number; hz: number; yaw: number; falloff: number; k: number };

/**
 * 地面遮蔽贴图：R 通道是遮蔽量，G 通道是地面高度。
 * 高度通道让着色器知道「这个片元离地面多高」，只有贴近地面的片元才会被遮蔽。
 */
export class GroundAoMap {
  static readonly SIZE = 2048;
  private static readonly COARSE = 1024;

  readonly texture: THREE.DataTexture;
  private readonly ao = new Float32Array(GroundAoMap.SIZE * GroundAoMap.SIZE);
  private readonly data = new Uint8Array(GroundAoMap.SIZE * GroundAoMap.SIZE * 2);

  constructor(heightAt: (x: number, z: number) => number) {
    const N = GroundAoMap.SIZE;
    const C = GroundAoMap.COARSE;
    const coarse = new Float32Array((C + 1) * (C + 1));
    let lo = Infinity;
    let hi = -Infinity;
    for (let j = 0; j <= C; j++) {
      const z = -WORLD_HALF + (j / C) * WORLD_SIZE;
      for (let i = 0; i <= C; i++) {
        const h = heightAt(-WORLD_HALF + (i / C) * WORLD_SIZE, z);
        coarse[j * (C + 1) + i] = h;
        if (h < lo) lo = h;
        if (h > hi) hi = h;
      }
    }
    const hMin = Math.floor(lo) - 1;
    const hRange = Math.ceil(hi) + 1 - hMin;
    const inv = 255 / hRange;
    for (let j = 0; j < N; j++) {
      const fj = Math.min(C - 1e-4, Math.max(0, ((j + 0.5) / N) * C - 0.5));
      const j0 = Math.floor(fj);
      const tj = fj - j0;
      for (let i = 0; i < N; i++) {
        const fi = Math.min(C - 1e-4, Math.max(0, ((i + 0.5) / N) * C - 0.5));
        const i0 = Math.floor(fi);
        const ti = fi - i0;
        const a = coarse[j0 * (C + 1) + i0];
        const b = coarse[j0 * (C + 1) + i0 + 1];
        const c = coarse[(j0 + 1) * (C + 1) + i0];
        const d = coarse[(j0 + 1) * (C + 1) + i0 + 1];
        const top = a + (b - a) * ti;
        const bottom = c + (d - c) * ti;
        this.data[(j * N + i) * 2 + 1] = Math.round((top + (bottom - top) * tj - hMin) * inv);
      }
    }
    ATMO.uAtmoAo.value.set(1 / WORLD_SIZE, hRange, hMin, ATMO.uAtmoAo.value.w);

    const tex = new THREE.DataTexture(this.data, N, N, THREE.RGFormat, THREE.UnsignedByteType);
    tex.magFilter = THREE.LinearFilter;
    tex.minFilter = THREE.LinearMipmapLinearFilter;
    tex.generateMipmaps = true;
    tex.wrapS = THREE.ClampToEdgeWrapping;
    tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.needsUpdate = true;
    this.texture = tex;
    ATMO.uAtmoAoMap.value = tex;
  }

  clear(): void {
    this.ao.fill(0);
  }

  /** 圆形暗部：中心最暗，向外平滑淡出。 */
  circle(x: number, z: number, radius: number, strength: number): void {
    const N = GroundAoMap.SIZE;
    const s = N / WORLD_SIZE;
    const cx = (x + WORLD_HALF) * s;
    const cz = (z + WORLD_HALF) * s;
    const r = Math.max(radius * s, 1.5);
    const x0 = Math.max(0, Math.floor(cx - r));
    const x1 = Math.min(N - 1, Math.ceil(cx + r));
    const z0 = Math.max(0, Math.floor(cz - r));
    const z1 = Math.min(N - 1, Math.ceil(cz + r));
    const inv = 1 / r;
    for (let j = z0; j <= z1; j++) {
      const dz = j + 0.5 - cz;
      for (let i = x0; i <= x1; i++) {
        const dx = i + 0.5 - cx;
        const d = Math.sqrt(dx * dx + dz * dz) * inv;
        if (d >= 1) continue;
        const f = 1 - d;
        const k = strength * f * f * (3 - 2 * f);
        const idx = j * N + i;
        this.ao[idx] = 1 - (1 - this.ao[idx]) * (1 - k);
      }
    }
  }

  /** 矩形暗部：贴着占地范围最暗，向外淡出 falloff 米。yaw 与 Object3D.rotation.y 同义。 */
  box(x: number, z: number, hx: number, hz: number, yaw: number, falloff: number, strength: number): void {
    const N = GroundAoMap.SIZE;
    const s = N / WORLD_SIZE;
    const cx = (x + WORLD_HALF) * s;
    const cz = (z + WORLD_HALF) * s;
    const ex = hx * s;
    const ez = hz * s;
    const fo = Math.max(falloff * s, 1.5);
    const ext = Math.hypot(ex, ez) + fo;
    const x0 = Math.max(0, Math.floor(cx - ext));
    const x1 = Math.min(N - 1, Math.ceil(cx + ext));
    const z0 = Math.max(0, Math.floor(cz - ext));
    const z1 = Math.min(N - 1, Math.ceil(cz + ext));
    const c = Math.cos(yaw);
    const sn = Math.sin(yaw);
    const inv = 1 / fo;
    for (let j = z0; j <= z1; j++) {
      const dz = j + 0.5 - cz;
      for (let i = x0; i <= x1; i++) {
        const dx = i + 0.5 - cx;
        const lx = dx * c - dz * sn;
        const lz = dx * sn + dz * c;
        const qx = Math.max(Math.abs(lx) - ex, 0);
        const qz = Math.max(Math.abs(lz) - ez, 0);
        const d = Math.sqrt(qx * qx + qz * qz) * inv;
        if (d >= 1) continue;
        const f = 1 - d;
        const k = strength * f * f * (3 - 2 * f);
        const idx = j * N + i;
        this.ao[idx] = 1 - (1 - this.ao[idx]) * (1 - k);
      }
    }
  }

  /** 把累积的遮蔽量写进贴图。 */
  commit(): void {
    const n = GroundAoMap.SIZE * GroundAoMap.SIZE;
    for (let i = 0; i < n; i++) this.data[i * 2] = Math.round(Math.min(1, this.ao[i]) * 255);
    this.texture.needsUpdate = true;
  }
}

export function applyAoStamps(map: GroundAoMap, stamps: readonly AoStamp[]): void {
  for (const s of stamps) {
    if (s.shape === 'circle') map.circle(s.x, s.z, s.r, s.k);
    else map.box(s.x, s.z, s.hx, s.hz, s.yaw, s.falloff, s.k);
  }
}
