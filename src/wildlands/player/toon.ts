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
varying float vFab;
varying vec3 vObjPos;
uniform float uFlash;
uniform vec3 uEmissive;
uniform float uRim;
uniform vec3 uRimColor;
uniform float uFabric;
`;

const FRAG_COLOR = /* glsl */ `
#include <color_fragment>
{
  // 细织物纹理：只给布料（身体材质看顶点的 aFab，布料材质恒为 1），只在近处可见，纹距小于一个像素时淡出
  vec3 q = vObjPos * 420.0;
  float fw = max(fwidth(q.x), max(fwidth(q.y), fwidth(q.z)));
  float fade = saturate(1.0 - fw * 1.3);
  float weave = (sin(q.x) * sin(q.y) + sin(q.y) * sin(q.z) + sin(q.z) * sin(q.x)) / 3.0;
  diffuseColor.rgb *= 1.0 + uFabric * FABRIC_AMOUNT * weave * fade;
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
  // 边缘光按表面明度缩放：纯加性的边缘光会把深色材质（头发、深棕长裤、靴子）的轮廓冲成米白，
  // 亮材质（皮肤、沙色外衣）保持原样，深材质降到约三成。
  float lum = dot(diffuseColor.rgb, vec3(0.3333));
  float rimK = mix(0.3, 1.0, smoothstep(0.04, 0.3, lum));
  reflectedLight.directDiffuse += directionalLights[0].color * uRimColor * (fr * uRim * rimK * smoothstep(0.0, 0.5, lit));
}
#endif
// 自发光两条通道：aMat.z > 0 是能量（颜色由 uEmissive 给），aMat.z < 0 是部件自己的顶点色（眼睛高光、腰间的灯）
totalEmissiveRadiance += uEmissive * max(vMat.z, 0.0) + diffuseColor.rgb * max(-vMat.z, 0.0) * 1.5 + vec3(uFlash);
`;

function patchToon(mat: THREE.MeshToonMaterial, u: ToonUniforms, key: string, fabricAmount: 'vFab' | '1.0'): void {
  mat.onBeforeCompile = (shader) => {
    injectAtmo(shader);
    Object.assign(shader.uniforms, u);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute vec4 aMat;\nattribute float aFab;\nvarying vec4 vMat;\nvarying float vFab;\nvarying vec3 vObjPos;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvMat = aMat;\nvFab = aFab;\nvObjPos = position;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\n${FRAG_PARS}`)
      .replace('#include <color_fragment>', FRAG_COLOR.replace('FABRIC_AMOUNT', fabricAmount))
      .replace('#include <lights_fragment_end>', FRAG_LIGHTS);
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
  patchToon(body, uniforms, 'wildlands-toon-body', 'vFab');
  const cloth = new THREE.MeshToonMaterial({ color: '#ffffff', vertexColors: true, gradientMap: ramp, side: THREE.DoubleSide });
  patchToon(cloth, uniforms, 'wildlands-toon-cloth', '1.0');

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
