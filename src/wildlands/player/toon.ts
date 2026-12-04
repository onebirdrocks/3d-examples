import * as THREE from 'three';
import { smoothstep } from '../core/math';
import { injectAtmo } from '../world/atmosphere';

/**
 * 角色的风格化材质：卡通着色 + 边缘光 + 分材质高光 + 自发光 + 细织物纹理，外加反向外壳描边。
 *
 * 着色建立在 MeshToonMaterial 上（场景灯光、阴影、雾、大气层都照常生效，人物能融进环境光照），
 * 在它的着色器里补了三样东西：
 *  - 边缘光：只在受光一侧出现的菲涅尔亮边；
 *  - 高光：强度与锐度来自顶点属性 aMat（布料几乎没有，皮革有一点，黄铜很亮）；
 *  - 自发光：aMat.z × uEmissive，风能核心、能量纹路、腰间的灯用。
 * 描边是同一份几何体再画一遍背面，沿视空间法线外推，粗细随距离缩放（屏幕上基本恒定），
 * 颜色是顶点色压暗，所以是带色相的细线而不是粗黑线。
 */

export interface ToonUniforms {
  /** 受击闪白 0..1。 */
  uFlash: { value: number };
  /** 自发光颜色（乘以顶点的 aMat.z）。 */
  uEmissive: { value: THREE.Color };
  /** 边缘光强度。 */
  uRim: { value: number };
  uRimColor: { value: THREE.Color };
  /** 织物纹理强度。 */
  uFabric: { value: number };
  /** 描边粗细（米，5 米处）。 */
  uOutline: { value: number };
}

export interface ToonMaterials {
  /** 身体、头发、五官、装备（单面）。 */
  readonly body: THREE.MeshToonMaterial;
  /** 布料（双面）。 */
  readonly cloth: THREE.MeshToonMaterial;
  /** 反向外壳描边（背面）。 */
  readonly outline: THREE.MeshBasicMaterial;
  readonly uniforms: ToonUniforms;
  dispose(): void;
}

/** 按静止面片的实际边长（米）展开两层布料。包边和独立装饰保留 (0, 0)，没有织纹。 */
export function writeClothPanelUV(uv: Float32Array, rest: Float32Array, rows: number, cols: number, base = 0): void {
  const distance = (i: number, j: number): number => Math.hypot(
    rest[i * 3] - rest[j * 3], rest[i * 3 + 1] - rest[j * 3 + 1], rest[i * 3 + 2] - rest[j * 3 + 2],
  );
  const layer = rows * cols;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const i = r * cols + c;
      const k = (base + i) * 2;
      uv[k] = c === 0 ? 0 : uv[k - 2] + distance(i, i - 1);
      uv[k + 1] = r === 0 ? 0 : uv[k - cols * 2 + 1] + distance(i, i - cols);
      uv[k + layer * 2] = uv[k];
      uv[k + layer * 2 + 1] = uv[k + 1];
    }
  }
}

/** 三段明暗：暗部 → 中间调 → 亮部，交界处是柔和过渡而不是硬线。 */
function makeRamp(): THREE.DataTexture {
  const N = 64;
  const data = new Uint8Array(N);
  for (let i = 0; i < N; i++) {
    const ndl = ((i + 0.5) / N) * 2 - 1;
    const v = 0.5 + 0.28 * smoothstep(-0.14, 0.05, ndl) + 0.22 * smoothstep(0.36, 0.62, ndl);
    data[i] = Math.round(255 * v);
  }
  const tex = new THREE.DataTexture(data, N, 1, THREE.RedFormat);
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

const FRAG_PARS = /* glsl */ `
varying vec4 vMat;
varying vec3 vFabric;
uniform float uFlash;
uniform vec3 uEmissive;
uniform float uRim;
uniform vec3 uRimColor;
uniform float uFabric;

// 每种纱纹按自身的屏幕投影分别衰减，到半周期/像素之前完全淡出。
float yarn(float phase) {
  return sin(phase * 6.2831853) * (1.0 - smoothstep(0.16, 0.5, fwidth(phase)));
}
`;

const FRAG_COLOR = /* glsl */ `
#include <color_fragment>
{
  vec2 p = vFabric.xy;
  float twill = yarn(74.0 * p.x + 95.0 * p.y);
  float warp = yarn(185.0 * p.x);
  float weft = yarn(163.0 * p.y);
  diffuseColor.rgb *= 1.0 + uFabric * vFabric.z * (0.44 * twill + 0.26 * warp + 0.18 * weft);
}
`;

const FRAG_LIGHTS = /* glsl */ `
#include <lights_fragment_end>
// 点光（火把、腰间的灯）离人物自己的表面很近，平方反比衰减会把手、握柄、胯部照成纯白。
// 直射漫反射最多按「主光满照的 1.5 倍」封顶：火把仍然会把近处染暖，但不会过曝。
reflectedLight.directDiffuse = min(reflectedLight.directDiffuse, diffuseColor.rgb * 1.6);
#if NUM_DIR_LIGHTS > 0
{
  vec3 L = directionalLights[0].direction;
  vec3 V = normalize(vViewPosition);
  vec3 H = normalize(L + V);
  // 主光是否真的照到这一点（包含阴影与明暗分段）：背光处不该有高光和边缘光
  float lit = saturate(dot(reflectedLight.directDiffuse, vec3(0.3333)) / max(1e-4, dot(diffuseColor.rgb, vec3(0.3333)) * dot(directionalLights[0].color, vec3(0.3333)) * RECIPROCAL_PI));
  float ndl = saturate(dot(normal, L));
  float sp = pow(saturate(dot(normal, H)), mix(10.0, 110.0, vMat.y)) * vMat.x;
  reflectedLight.directSpecular += directionalLights[0].color * sp * ndl * smoothstep(0.1, 0.6, lit);
  float fr = pow(1.0 - saturate(dot(normal, V)), 3.0);
  // 染色的轮廓光只出现在真的迎光的一侧。暗部卡通色阶也有亮度，不能凭它判断眼窝是否受光。
  vec3 rimTint = mix(vec3(0.12), sqrt(diffuseColor.rgb), 0.8);
  reflectedLight.directDiffuse += directionalLights[0].color * uRimColor * rimTint
    * (fr * uRim * ndl * smoothstep(0.1, 0.6, lit));
}
#endif
// 自发光两条通道：aMat.z > 0 是能量（颜色由 uEmissive 给），aMat.z < 0 是部件自己的顶点色（眼睛高光、腰间的灯）
totalEmissiveRadiance += uEmissive * max(vMat.z, 0.0) + diffuseColor.rgb * max(-vMat.z, 0.0) * 1.5 + vec3(uFlash);
`;

function patchToon(mat: THREE.MeshToonMaterial, u: ToonUniforms, key: string, simulatedCloth: boolean): void {
  // 蒙皮衣服的 position 是绑定姿势；CPU 布料的 position 每帧变化，必须从裁片 UV 取样。
  const fabric = simulatedCloth ? 'vec3(uv, 1.0)' : 'vec3(position.xy + vec2(0.71, 0.32) * position.z, aFab)';
  mat.onBeforeCompile = (shader) => {
    injectAtmo(shader);
    Object.assign(shader.uniforms, u);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute vec4 aMat;\nattribute float aFab;\nvarying vec4 vMat;\nvarying vec3 vFabric;')
      .replace('#include <begin_vertex>', `#include <begin_vertex>\nvMat = aMat;\nvFabric = ${fabric};`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\n${FRAG_PARS}`)
      .replace('#include <color_fragment>', FRAG_COLOR)
      .replace('#include <lights_fragment_end>', FRAG_LIGHTS)
      // MeshToonMaterial 默认仅合成漫反射与自发光，额外求出的分材质高光也要进入最终颜色。
      .replace('#include <opaque_fragment>', 'outgoingLight += reflectedLight.directSpecular;\n#include <opaque_fragment>');
  };
  mat.customProgramCacheKey = () => key;
}

export function createToonMaterials(): ToonMaterials {
  const ramp = makeRamp();
  const uniforms: ToonUniforms = {
    uFlash: { value: 0 },
    uEmissive: { value: new THREE.Color('#3fe3cf') },
    uRim: { value: 0.5 },
    uRimColor: { value: new THREE.Color('#fff4e0') },
    uFabric: { value: 0.25 },
    uOutline: { value: 0.0042 },
  };
  const body = new THREE.MeshToonMaterial({ color: '#ffffff', vertexColors: true, gradientMap: ramp });
  patchToon(body, uniforms, 'wildlands-toon-body', false);
  const cloth = new THREE.MeshToonMaterial({ color: '#ffffff', vertexColors: true, gradientMap: ramp, side: THREE.DoubleSide });
  patchToon(cloth, uniforms, 'wildlands-toon-cloth', true);

  // 描边：顶点色压暗后的背面外壳
  const outline = new THREE.MeshBasicMaterial({ color: new THREE.Color(0.3, 0.24, 0.27), vertexColors: true, side: THREE.BackSide });
  outline.onBeforeCompile = (shader) => {
    injectAtmo(shader);
    shader.uniforms.uOutline = uniforms.uOutline;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute vec4 aMat;\nuniform float uOutline;')
      .replace(
        '#include <project_vertex>',
        /* glsl */ `#include <project_vertex>
        {
          #ifdef USE_SKINNING
            vec3 onrm = normalize(transformedNormal);
          #else
            vec3 onrm = normalize(normalMatrix * normal);
          #endif
          float w = uOutline * aMat.w * max(-mvPosition.z / 5.0, 0.22);
          mvPosition.xyz += onrm * w;
          gl_Position = projectionMatrix * mvPosition;
        }`,
      );
  };
  outline.customProgramCacheKey = () => 'wildlands-toon-outline';

  return {
    body,
    cloth,
    outline,
    uniforms,
    dispose() {
      body.dispose();
      cloth.dispose();
      outline.dispose();
      ramp.dispose();
    },
  };
}
