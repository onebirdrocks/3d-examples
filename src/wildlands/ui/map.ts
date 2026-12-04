/**
 * 全图模态框：绘制俯视底图 + 地标标记 + 玩家箭头。
 */
import type { MapMarker } from '../types';
import { el } from './dom';
import { MARKER_COLOR, MARKER_LABEL } from './icons';

const CANVAS_SIZE = 640;

export interface MapView {
  panel: HTMLElement;
  canvas: HTMLCanvasElement;
  setBaseImage(source: HTMLCanvasElement, worldSize: number): void;
  render(markers: MapMarker[], player: { x: number; z: number; yaw: number }): void;
}

export function createMapView(): MapView {
  const panel = el('section', 'wl-modal wl-modal--map');
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-modal', 'true');
  panel.setAttribute('aria-label', '荒野全图');
  panel.hidden = true;

  const head = el('header', 'wl-modal__head');
  const title = el('h2', 'wl-modal__title', '荒野全图');
  const hint = el('p', 'wl-modal__hint', '按 M 或 Esc 关闭');
  head.appendChild(title);
  head.appendChild(hint);
  panel.appendChild(head);

  const stage = el('div', 'wl-map__stage');
  const canvas = el('canvas', 'wl-map__canvas');
  canvas.width = CANVAS_SIZE;
  canvas.height = CANVAS_SIZE;
  stage.appendChild(canvas);
  panel.appendChild(stage);

  const legend = el('ul', 'wl-map__legend');
  const legendItems: Array<[MapMarker['kind'], string]> = [
    ['crystal', '晶石'],
    ['temple', '神庙'],
    ['trial', '试炼'],
    ['landmark', '地标'],
  ];
  for (const [kind, label] of legendItems) {
    const item = el('li', 'wl-map__legend-item');
    const dot = el('span', 'wl-map__legend-dot');
    dot.style.background = MARKER_COLOR[kind];
    item.appendChild(dot);
    item.appendChild(el('span', undefined, label));
    legend.appendChild(item);
  }
  const playerItem = el('li', 'wl-map__legend-item');
  const playerDot = el('span', 'wl-map__legend-dot is-player');
  playerItem.appendChild(playerDot);
  playerItem.appendChild(el('span', undefined, '你'));
  legend.appendChild(playerItem);
  panel.appendChild(legend);

  const ctx = canvas.getContext('2d');
  let base: HTMLCanvasElement | null = null;
  let worldSize = 1000;
  let lastKey = '';

  function worldToMap(x: number, z: number): { x: number; y: number } {
    const half = worldSize / 2;
    return {
      x: ((x + half) / worldSize) * CANVAS_SIZE,
      y: ((z + half) / worldSize) * CANVAS_SIZE,
    };
  }

  function drawMarker(c: CanvasRenderingContext2D, marker: MapMarker): void {
    const p = worldToMap(marker.x, marker.z);
    const color = MARKER_COLOR[marker.kind];
    const dim = marker.kind === 'crystal' && marker.collected;
    const alpha = dim ? 0.32 : 1;

    c.save();
    c.globalAlpha = alpha;
    c.translate(p.x, p.y);
    c.fillStyle = color;
    c.strokeStyle = 'rgba(8,12,18,0.75)';
    c.lineWidth = 1.6;

    if (marker.kind === 'crystal') {
      c.beginPath();
      c.moveTo(0, -8);
      c.lineTo(6, 0);
      c.lineTo(0, 9);
      c.lineTo(-6, 0);
      c.closePath();
      c.fill();
      c.stroke();
    } else if (marker.kind === 'temple') {
      c.beginPath();
      c.moveTo(-7, -2);
      c.lineTo(0, -8);
      c.lineTo(7, -2);
      c.closePath();
      c.fill();
      c.stroke();
      c.fillRect(-5, -1, 10, 8);
      c.strokeRect(-5, -1, 10, 8);
    } else if (marker.kind === 'trial') {
      c.beginPath();
      c.arc(0, 0, 6.5, 0, Math.PI * 2);
      c.strokeStyle = color;
      c.lineWidth = 2.2;
      c.stroke();
      c.beginPath();
      c.arc(0, 0, 2.2, 0, Math.PI * 2);
      c.fillStyle = color;
      c.fill();
    } else {
      c.beginPath();
      c.moveTo(0, -6.5);
      c.lineTo(6, 6);
      c.lineTo(-6, 6);
      c.closePath();
      c.fill();
      c.stroke();
    }

    // 标签
    const label = marker.label || MARKER_LABEL[marker.kind];
    if (label) {
      c.globalAlpha = alpha * 0.92;
      c.font = '500 12px "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif';
      c.textAlign = 'center';
      c.textBaseline = 'top';
      c.lineWidth = 3;
      c.strokeStyle = 'rgba(6,10,15,0.85)';
      c.strokeText(label, 0, 11);
      c.fillStyle = 'rgba(242,238,226,0.92)';
      c.fillText(label, 0, 11);
    }
    c.restore();
  }

  function drawPlayer(c: CanvasRenderingContext2D, player: { x: number; z: number; yaw: number }): void {
    const p = worldToMap(player.x, player.z);
    c.save();
    c.translate(p.x, p.y);
    c.rotate(player.yaw);
    c.beginPath();
    c.moveTo(0, -10);
    c.lineTo(6.5, 8);
    c.lineTo(0, 4.6);
    c.lineTo(-6.5, 8);
    c.closePath();
    c.fillStyle = '#f4efe1';
    c.strokeStyle = 'rgba(8,12,18,0.8)';
    c.lineWidth = 1.6;
    c.fill();
    c.stroke();
    c.restore();

    c.save();
    c.beginPath();
    c.arc(p.x, p.y, 13, 0, Math.PI * 2);
    c.strokeStyle = 'rgba(127,224,208,0.5)';
    c.lineWidth = 1.4;
    c.stroke();
    c.restore();
  }

  function render(markers: MapMarker[], player: { x: number; z: number; yaw: number }): void {
    if (!ctx) return;
    const key = [
      markers.length,
      player.x.toFixed(2),
      player.z.toFixed(2),
      player.yaw.toFixed(3),
      markers.map((m) => `${m.id}:${m.collected ? 1 : 0}:${m.x.toFixed(1)}:${m.z.toFixed(1)}`).join('|'),
    ].join('#');
    if (key === lastKey) return;
    lastKey = key;

    ctx.clearRect(0, 0, CANVAS_SIZE, CANVAS_SIZE);
    ctx.fillStyle = '#0c1219';
    ctx.fillRect(0, 0, CANVAS_SIZE, CANVAS_SIZE);

    if (base) {
      ctx.save();
      ctx.globalAlpha = 0.92;
      ctx.drawImage(base, 0, 0, CANVAS_SIZE, CANVAS_SIZE);
      ctx.restore();
      // 轻微的墨色调，统一到 UI 配色
      ctx.save();
      ctx.globalAlpha = 0.28;
      ctx.fillStyle = '#0a1018';
      ctx.fillRect(0, 0, CANVAS_SIZE, CANVAS_SIZE);
      ctx.restore();
    } else {
      ctx.save();
      ctx.strokeStyle = 'rgba(127,224,208,0.10)';
      ctx.lineWidth = 1;
      const step = CANVAS_SIZE / 16;
      for (let i = 1; i < 16; i += 1) {
        ctx.beginPath();
        ctx.moveTo(i * step, 0);
        ctx.lineTo(i * step, CANVAS_SIZE);
        ctx.moveTo(0, i * step);
        ctx.lineTo(CANVAS_SIZE, i * step);
        ctx.stroke();
      }
      ctx.restore();
    }

    for (const marker of markers) drawMarker(ctx, marker);
    drawPlayer(ctx, player);

    // 边框
    ctx.save();
    ctx.strokeStyle = 'rgba(242,238,226,0.18)';
    ctx.lineWidth = 2;
    ctx.strokeRect(1, 1, CANVAS_SIZE - 2, CANVAS_SIZE - 2);
    ctx.restore();
  }

  return {
    panel,
    canvas,
    setBaseImage(source: HTMLCanvasElement, size: number): void {
      base = source;
      worldSize = Math.max(size, 1);
      lastKey = '';
      render([], { x: 0, z: 0, yaw: 0 });
    },
    render,
  };
}
