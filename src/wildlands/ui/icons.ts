/**
 * 内联 SVG 图标与原创徽记。全部为矢量绘制，不引用任何外部图片。
 */
import type { CrystalId, EquipmentKind, MapMarker, WeatherKind } from '../types';
import { el, svgEl, uid } from './dom';

/* ------------------------------------------------------------------ */
/* 徽记：风旋涡 + 菱形晶石（原创设计）                                  */
/* ------------------------------------------------------------------ */

export function createEmblem(size = 104): SVGElement {
  const gid = uid('wlEmblemGrad');
  const root = svgEl('svg', {
    viewBox: '0 0 64 64',
    width: size,
    height: size,
    'aria-hidden': 'true',
    focusable: 'false',
  });

  const defs = svgEl('defs');
  const grad = svgEl('linearGradient', { id: gid, x1: '0.2', y1: '0', x2: '0.8', y2: '1' });
  grad.appendChild(svgEl('stop', { offset: '0', 'stop-color': '#c9f7ee' }));
  grad.appendChild(svgEl('stop', { offset: '0.55', 'stop-color': '#7fe0d0' }));
  grad.appendChild(svgEl('stop', { offset: '1', 'stop-color': '#3d8f92' }));
  defs.appendChild(grad);
  root.appendChild(defs);

  // 风旋涡：三条绕过晶石的弧线
  const wind = svgEl('g', { fill: 'none', 'stroke-linecap': 'round' });
  wind.appendChild(
    svgEl('path', {
      d: 'M7 24C16 8 40 4 55 13',
      stroke: 'rgba(127,224,208,0.72)',
      'stroke-width': '1.8',
    }),
  );
  wind.appendChild(
    svgEl('path', {
      d: 'M5 34C18 46 44 48 59 32',
      stroke: 'rgba(127,224,208,0.48)',
      'stroke-width': '1.5',
    }),
  );
  wind.appendChild(
    svgEl('path', {
      d: 'M10 46C23 55 42 55 53 48',
      stroke: 'rgba(127,224,208,0.26)',
      'stroke-width': '1.2',
    }),
  );
  root.appendChild(wind);

  // 菱形晶石
  root.appendChild(
    svgEl('path', { d: 'M32 13L43.5 28L32 51L20.5 28Z', fill: `url(#${gid})`, opacity: '0.94' }),
  );
  root.appendChild(svgEl('path', { d: 'M32 13L43.5 28L32 28Z', fill: 'rgba(255,255,255,0.28)' }));
  root.appendChild(svgEl('path', { d: 'M20.5 28L32 28L32 51Z', fill: 'rgba(4,18,24,0.32)' }));
  root.appendChild(
    svgEl('path', {
      d: 'M32 13L43.5 28L32 51L20.5 28Z',
      fill: 'none',
      stroke: 'rgba(226,255,251,0.55)',
      'stroke-width': '0.9',
    }),
  );
  root.appendChild(svgEl('circle', { cx: 32, cy: 28, r: 1.7, fill: 'rgba(255,255,255,0.65)' }));
  return root;
}

/* ------------------------------------------------------------------ */
/* 生命值：心形（支持半心）                                             */
/* ------------------------------------------------------------------ */

const HEART_PATH =
  'M12 20.7l-1.35-1.25C6 14.9 3 12.15 3 8.95 3 6.2 5.1 4 7.75 4c1.5 0 2.95.72 4.25 2.08C13.3 4.72 14.75 4 16.25 4 18.9 4 21 6.2 21 8.95c0 3.2-3 5.95-7.65 10.5L12 20.7z';

export interface HeartWidget {
  root: HTMLElement;
  /** ratio 0..1，0.5 为半心。 */
  setFill(ratio: number): void;
}

export function createHeart(): HeartWidget {
  const clipId = uid('wlHeartClip');
  const gradId = uid('wlHeartGrad');
  const root = el('span', 'wl-heart');
  const svg = svgEl('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true', focusable: 'false' });

  const defs = svgEl('defs');
  const clip = svgEl('clipPath', { id: clipId });
  const rect = svgEl('rect', { x: 0, y: 0, width: 24, height: 24 });
  clip.appendChild(rect);
  defs.appendChild(clip);
  const grad = svgEl('linearGradient', { id: gradId, x1: '0.15', y1: '0', x2: '0.85', y2: '1' });
  grad.appendChild(svgEl('stop', { offset: '0', 'stop-color': '#ffa08c' }));
  grad.appendChild(svgEl('stop', { offset: '0.5', 'stop-color': '#e8735f' }));
  grad.appendChild(svgEl('stop', { offset: '1', 'stop-color': '#a83c33' }));
  defs.appendChild(grad);
  svg.appendChild(defs);

  svg.appendChild(svgEl('path', { d: HEART_PATH, class: 'wl-heart__bg' }));
  svg.appendChild(
    svgEl('path', {
      d: HEART_PATH,
      class: 'wl-heart__fg',
      fill: `url(#${gradId})`,
      'clip-path': `url(#${clipId})`,
    }),
  );

  root.appendChild(svg);
  return {
    root,
    setFill(ratio: number): void {
      const r = ratio < 0 ? 0 : ratio > 1 ? 1 : ratio;
      rect.setAttribute('width', (24 * r).toFixed(2));
    },
  };
}

/* ------------------------------------------------------------------ */
/* 装备图标                                                            */
/* ------------------------------------------------------------------ */

export function createSwordIcon(): SVGElement {
  const gid = uid('wlSwordGrad');
  const svg = svgEl('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true', focusable: 'false' });
  const defs = svgEl('defs');
  const grad = svgEl('linearGradient', { id: gid, x1: '0', y1: '0', x2: '1', y2: '1' });
  grad.appendChild(svgEl('stop', { offset: '0', 'stop-color': '#f3f7f7' }));
  grad.appendChild(svgEl('stop', { offset: '1', 'stop-color': '#93b6bd' }));
  defs.appendChild(grad);
  svg.appendChild(defs);

  svg.appendChild(svgEl('path', { d: 'M12 1.6l2.5 3.6v9.2H9.5V5.2L12 1.6z', fill: `url(#${gid})` }));
  svg.appendChild(svgEl('path', { d: 'M12 1.6L9.5 5.2v9.2H12V1.6z', fill: 'rgba(255,255,255,0.16)' }));
  svg.appendChild(svgEl('path', { d: 'M6.4 14.4h11.2v2.1H6.4z', fill: '#f2c46d' }));
  svg.appendChild(svgEl('path', { d: 'M10.9 16.5h2.2v5.1h-2.2z', fill: '#8a6a3d' }));
  svg.appendChild(svgEl('circle', { cx: 12, cy: 22.3, r: 1.3, fill: '#f2c46d' }));
  return svg;
}

export function createTorchIcon(): SVGElement {
  const gid = uid('wlTorchGrad');
  const core = uid('wlTorchCore');
  const svg = svgEl('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true', focusable: 'false' });
  const defs = svgEl('defs');
  const grad = svgEl('linearGradient', { id: gid, x1: '0', y1: '0', x2: '0', y2: '1' });
  grad.appendChild(svgEl('stop', { offset: '0', 'stop-color': '#ffe6a8' }));
  grad.appendChild(svgEl('stop', { offset: '0.55', 'stop-color': '#f2a24d' }));
  grad.appendChild(svgEl('stop', { offset: '1', 'stop-color': '#d9603f' }));
  defs.appendChild(grad);
  const grad2 = svgEl('radialGradient', { id: core, cx: '0.5', cy: '0.62', r: '0.5' });
  grad2.appendChild(svgEl('stop', { offset: '0', 'stop-color': '#fff6dd' }));
  grad2.appendChild(svgEl('stop', { offset: '1', 'stop-color': 'rgba(255,240,200,0)' }));
  defs.appendChild(grad2);
  svg.appendChild(defs);

  svg.appendChild(
    svgEl('path', {
      d: 'M12 1.2c3.4 3.7 5.3 6.7 5.3 9.4A5.3 5.3 0 0 1 12 15.9a5.3 5.3 0 0 1-5.3-5.3c0-2.7 1.9-5.7 5.3-9.4z',
      fill: `url(#${gid})`,
    }),
  );
  svg.appendChild(
    svgEl('path', {
      d: 'M12 4.4c2.2 2.7 3.4 4.9 3.4 6.6A3.4 3.4 0 0 1 12 14.4a3.4 3.4 0 0 1-3.4-3.4c0-1.7 1.2-3.9 3.4-6.6z',
      fill: `url(#${core})`,
    }),
  );
  svg.appendChild(svgEl('path', { d: 'M10.2 14.6h3.6v8.2h-3.6z', fill: '#8a6a44' }));
  svg.appendChild(svgEl('path', { d: 'M9.4 13.1h5.2v1.9H9.4z', fill: '#c8a06a' }));
  return svg;
}

export function createEquipmentIcon(kind: EquipmentKind): SVGElement {
  return kind === 'torch' ? createTorchIcon() : createSwordIcon();
}

/* ------------------------------------------------------------------ */
/* 晶石图标                                                            */
/* ------------------------------------------------------------------ */

export const CRYSTAL_LABEL: Record<CrystalId, string> = {
  wind: '风之晶石',
  earth: '大地晶石',
  water: '水之晶石',
};

export const CRYSTAL_DESC: Record<CrystalId, string> = {
  wind: '能听见风的低语，借它可以攀上被风削平的崖壁。',
  earth: '沉眠于古岩之中，沉甸甸地搏动，像一颗不会冷的心。',
  water: '湖心之匣的最后一枚，冰凉，却始终没有融尽。',
};

export const CRYSTAL_COLOR: Record<CrystalId, string> = {
  wind: '#7fe0d0',
  earth: '#f2c46d',
  water: '#7fb6ff',
};

export function createCrystalIcon(kind: CrystalId): SVGElement {
  const base = CRYSTAL_COLOR[kind];
  const svg = svgEl('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true', focusable: 'false' });
  svg.style.setProperty('--wl-crystal-color', base);

  // 主体：未获得时由 CSS 切换为空心描边
  svg.appendChild(
    svgEl('path', {
      d: 'M12 1.6L20.4 8.4L12 22.4L3.6 8.4L12 1.6z',
      class: 'wl-crystal__body',
    }),
  );
  // 高光面 / 暗面 / 切面线（获得后才显示）
  svg.appendChild(
    svgEl('path', {
      d: 'M12 1.6L20.4 8.4L12 8.4Z',
      class: 'wl-crystal__facet',
      fill: 'rgba(255,255,255,0.3)',
    }),
  );
  svg.appendChild(
    svgEl('path', {
      d: 'M3.6 8.4L12 8.4L12 22.4Z',
      class: 'wl-crystal__facet',
      fill: 'rgba(4,18,24,0.3)',
    }),
  );
  svg.appendChild(
    svgEl('path', {
      d: 'M3.6 8.4H20.4',
      class: 'wl-crystal__facet',
      fill: 'none',
      stroke: 'rgba(8,16,22,0.45)',
      'stroke-width': '0.8',
    }),
  );
  svg.appendChild(
    svgEl('path', {
      d: 'M12 1.6V22.4',
      class: 'wl-crystal__facet',
      fill: 'none',
      stroke: 'rgba(8,16,22,0.3)',
      'stroke-width': '0.7',
    }),
  );
  if (kind === 'water') {
    // 水之晶石：内核带一点橙焰
    svg.appendChild(
      svgEl('path', { d: 'M12 10.6L15.4 14L12 18.4L8.6 14L12 10.6z', class: 'wl-crystal__core', fill: '#f2c46d' }),
    );
  }
  return svg;
}

/* ------------------------------------------------------------------ */
/* 天气图标                                                            */
/* ------------------------------------------------------------------ */

export function createWeatherIcon(kind: WeatherKind): SVGElement {
  const svg = svgEl('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true', focusable: 'false' });
  const sun = (cx: number, cy: number, r: number): void => {
    svg.appendChild(
      svgEl('circle', { cx, cy, r, fill: 'rgba(242,196,109,0.9)' }),
    );
    for (let i = 0; i < 8; i += 1) {
      const a = (i / 8) * Math.PI * 2;
      svg.appendChild(
        svgEl('line', {
          x1: cx + Math.cos(a) * (r + 1.7),
          y1: cy + Math.sin(a) * (r + 1.7),
          x2: cx + Math.cos(a) * (r + 4),
          y2: cy + Math.sin(a) * (r + 4),
          stroke: 'rgba(242,196,109,0.75)',
          'stroke-width': '1.1',
          'stroke-linecap': 'round',
        }),
      );
    }
  };
  const cloud = (): void => {
    svg.appendChild(
      svgEl('path', {
        d: 'M6.4 18.6h11.2a3.6 3.6 0 0 0 .3-7.2 5 5 0 0 0-9.5-1.2 3.9 3.9 0 0 0-2 8.4z',
        fill: 'rgba(228,238,244,0.82)',
      }),
    );
  };

  if (kind === 'clear') {
    sun(12, 12, 4.4);
  } else if (kind === 'cloudy') {
    sun(9, 8.6, 3.1);
    cloud();
  } else {
    cloud();
    for (let i = 0; i < 3; i += 1) {
      const x = 8 + i * 4;
      svg.appendChild(
        svgEl('line', {
          x1: x,
          y1: 19.4,
          x2: x - 1.6,
          y2: 22.4,
          stroke: 'rgba(127,182,255,0.9)',
          'stroke-width': '1.3',
          'stroke-linecap': 'round',
        }),
      );
    }
  }
  return svg;
}

/* ------------------------------------------------------------------ */
/* 地图 / 指南针标记                                                    */
/* ------------------------------------------------------------------ */

export const MARKER_COLOR: Record<MapMarker['kind'], string> = {
  crystal: '#7fe0d0',
  temple: '#f2c46d',
  trial: '#7fb6ff',
  landmark: '#efe6d2',
};

export const MARKER_LABEL: Record<MapMarker['kind'], string> = {
  crystal: '晶石',
  temple: '神庙',
  trial: '试炼',
  landmark: '地标',
};

export function createMarkerGlyph(kind: MapMarker['kind']): SVGElement {
  const svg = svgEl('svg', { viewBox: '0 0 16 16', 'aria-hidden': 'true', focusable: 'false' });
  const color = MARKER_COLOR[kind];
  if (kind === 'crystal') {
    svg.appendChild(svgEl('path', { d: 'M8 1.6L13.2 6.4L8 14.4L2.8 6.4L8 1.6z', fill: color }));
    svg.appendChild(svgEl('path', { d: 'M8 1.6L13.2 6.4L8 6.4Z', fill: 'rgba(255,255,255,0.4)' }));
  } else if (kind === 'temple') {
    svg.appendChild(svgEl('path', { d: 'M2 7.2L8 2.4L14 7.2H2z', fill: color }));
    svg.appendChild(svgEl('path', { d: 'M3.4 8h9.2v2H3.4zM5 10.6h6v3.2H5z', fill: color, opacity: '0.72' }));
  } else if (kind === 'trial') {
    svg.appendChild(
      svgEl('circle', { cx: 8, cy: 8, r: 5.6, fill: 'none', stroke: color, 'stroke-width': '1.6' }),
    );
    svg.appendChild(svgEl('circle', { cx: 8, cy: 8, r: 2.1, fill: color }));
  } else {
    svg.appendChild(svgEl('path', { d: 'M8 3.4L13.2 12.6H2.8L8 3.4z', fill: color, opacity: '0.85' }));
  }
  return svg;
}
