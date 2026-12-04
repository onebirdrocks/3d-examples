/**
 * 游戏内 HUD：生命、体力、晶石、时钟天气、指南针、目标、提示、敌人条、
 * 区域横幅、教学提示、电影字幕、通知与性能面板。
 *
 * 原则：HUD 根节点 pointer-events: none，只在数值真正变化时写 DOM。
 */
import type {
  CrystalId,
  EnemyTargetInfo,
  EquipmentKind,
  HudSnapshot,
  MapMarker,
  PerfSnapshot,
  Tone,
  WeatherKind,
} from '../types';
import { clamp, formatClock } from '../core/math';
import { clear, el, svgEl } from './dom';
import {
  createCrystalIcon,
  createHeart,
  createMarkerGlyph,
  createEquipmentIcon,
  createWeatherIcon,
  type HeartWidget,
} from './icons';

const HEART_COUNT = 5;
const CRYSTAL_ORDER: CrystalId[] = ['wind', 'earth', 'water'];
const COMPASS_PX_PER_DEG = 4;
const COMPASS_COPY_W = 360 * COMPASS_PX_PER_DEG;
const COMPASS_MAX_W = 560;
const COMPASS_HALF_FOV = 62;
const TOAST_MAX = 4;
const TOAST_LIFE = 3600;

const QUALITY_LABEL: Record<PerfSnapshot['quality'], string> = {
  low: '低',
  medium: '中',
  high: '高',
};

export interface HudController {
  root: HTMLElement;
  setVisible(visible: boolean): void;
  update(dt: number, snapshot: HudSnapshot): void;
  notify(text: string, tone?: Tone): void;
  setRegionBanner(name: string | null, subtitle?: string): void;
  setTutorial(text: string | null): void;
  setPerf(snapshot: PerfSnapshot | null): void;
  dispose(): void;
}

interface MarkerEntry {
  node: HTMLElement;
  lastX: number;
  /** 0 = 视野内，-1 = 贴左边缘，1 = 贴右边缘 */
  lastEdge: number;
  lastVisible: boolean;
}

export function createHud(): HudController {
  const root = el('div', 'wl-hud');
  root.setAttribute('aria-live', 'off');

  /* ---------------- 左上：生命与体力兜底 ---------------- */

  const vitals = el('div', 'wl-vitals');
  const heartRow = el('div', 'wl-vitals__hearts');
  const hearts: HeartWidget[] = [];
  for (let i = 0; i < HEART_COUNT; i += 1) {
    const heart = createHeart();
    hearts.push(heart);
    heartRow.appendChild(heart.root);
  }
  vitals.appendChild(heartRow);

  const staminaFallback = el('div', 'wl-vitals__stamina');
  staminaFallback.setAttribute('role', 'img');
  staminaFallback.setAttribute('aria-label', '体力');
  const staminaFallbackFill = el('span', 'wl-vitals__stamina-fill');
  staminaFallback.appendChild(staminaFallbackFill);
  vitals.appendChild(staminaFallback);
  root.appendChild(vitals);

  /* ---------------- 体力环（锚定在角色旁） ---------------- */

  const staminaRing = el('div', 'wl-stamina');
  staminaRing.classList.add('is-hidden');
  const staminaSvg = svgEl('svg', { viewBox: '0 0 44 44', 'aria-hidden': 'true', focusable: 'false' });
  const RING_R = 17;
  const RING_C = 2 * Math.PI * RING_R;
  staminaSvg.appendChild(
    svgEl('circle', { cx: 22, cy: 22, r: RING_R, class: 'wl-stamina__track' }),
  );
  const staminaArc = svgEl('circle', {
    cx: 22,
    cy: 22,
    r: RING_R,
    class: 'wl-stamina__arc',
    'stroke-dasharray': RING_C.toFixed(2),
    'stroke-dashoffset': RING_C.toFixed(2),
  });
  staminaSvg.appendChild(staminaArc);
  staminaRing.appendChild(staminaSvg);
  root.appendChild(staminaRing);

  /* ---------------- 右上：晶石、时钟天气、性能 ---------------- */

  const rail = el('div', 'wl-rail');
  const crystalRow = el('div', 'wl-crystals');
  const crystalSlots: Record<CrystalId, { node: HTMLElement; owned: boolean }> = {
    wind: { node: el('span', 'wl-crystal'), owned: false },
    earth: { node: el('span', 'wl-crystal'), owned: false },
    water: { node: el('span', 'wl-crystal'), owned: false },
  };
  for (const id of CRYSTAL_ORDER) {
    const slot = crystalSlots[id];
    slot.node.appendChild(createCrystalIcon(id));
    slot.node.setAttribute('aria-hidden', 'true');
    crystalRow.appendChild(slot.node);
  }
  rail.appendChild(crystalRow);

  const clockRow = el('div', 'wl-clock');
  const clockText = el('span', 'wl-clock__time', '00:00');
  const weatherSlot = el('span', 'wl-clock__weather');
  clockRow.appendChild(clockText);
  clockRow.appendChild(weatherSlot);
  rail.appendChild(clockRow);

  const perfPanel = el('div', 'wl-perf');
  perfPanel.hidden = true;
  rail.appendChild(perfPanel);

  /* ---------------- 通知（挂在右上纵列末尾，避免与性能面板重叠） ---------------- */

  const toastStack = el('div', 'wl-toasts');
  rail.appendChild(toastStack);

  root.appendChild(rail);

  /* ---------------- 顶部居中：指南针与目标 ---------------- */

  const compass = el('div', 'wl-compass');
  const compassWindow = el('div', 'wl-compass__window');
  compassWindow.setAttribute('aria-hidden', 'true');
  let compassWidth = 0;
  /** 指南针宽度随视口变化，与刻度比例保持同步。 */
  function measureCompass(): number {
    const w = Math.round(Math.min(COMPASS_MAX_W, Math.max(300, window.innerWidth * 0.38)));
    if (w !== compassWidth) {
      compassWidth = w;
      compass.style.width = `${w}px`;
    }
    return compassWidth;
  }
  const tape = el('div', 'wl-compass__tape');
  const cardinals: Array<[number, string, boolean]> = [
    [0, 'N', true],
    [45, 'NE', false],
    [90, 'E', true],
    [135, 'SE', false],
    [180, 'S', true],
    [225, 'SW', false],
    [270, 'W', true],
    [315, 'NW', false],
  ];
  for (let copy = 0; copy < 3; copy += 1) {
    const block = el('div', 'wl-compass__copy');
    block.style.left = `${copy * COMPASS_COPY_W}px`;
    for (let deg = 0; deg < 360; deg += 10) {
      const tick = el('span', deg % 45 === 0 ? 'wl-compass__tick is-major' : 'wl-compass__tick');
      tick.style.left = `${deg * COMPASS_PX_PER_DEG}px`;
      block.appendChild(tick);
    }
    for (const [deg, label, major] of cardinals) {
      const node = el('span', major ? 'wl-compass__label is-major' : 'wl-compass__label', label);
      node.style.left = `${deg * COMPASS_PX_PER_DEG}px`;
      block.appendChild(node);
    }
    tape.appendChild(block);
  }
  compassWindow.appendChild(tape);

  const markerLayer = el('div', 'wl-compass__markers');
  compassWindow.appendChild(markerLayer);
  compassWindow.appendChild(el('span', 'wl-compass__needle'));
  compass.appendChild(compassWindow);

  const objectiveBox = el('div', 'wl-objective');
  const objectiveText = el('p', 'wl-objective__main');
  const objectiveDetail = el('p', 'wl-objective__detail');
  objectiveBox.appendChild(objectiveText);
  objectiveBox.appendChild(objectiveDetail);
  compass.appendChild(objectiveBox);
  measureCompass();
  root.appendChild(compass);

  /* ---------------- 底部：提示、敌人条、装备、教学、字幕 ---------------- */

  const enemyBox = el('div', 'wl-enemy');
  enemyBox.hidden = true;
  const enemyName = el('span', 'wl-enemy__name');
  const enemyTrack = el('span', 'wl-enemy__track');
  const enemyFill = el('span', 'wl-enemy__fill');
  enemyTrack.appendChild(enemyFill);
  enemyBox.appendChild(enemyName);
  enemyBox.appendChild(enemyTrack);
  root.appendChild(enemyBox);

  const promptBox = el('div', 'wl-prompt');
  root.appendChild(promptBox);

  const equipmentBox = el('div', 'wl-equipment');
  const equipmentIcon = el('span', 'wl-equipment__icon');
  const equipmentName = el('span', 'wl-equipment__name');
  const equipmentKey = el('span', 'wl-equipment__key');
  equipmentKey.appendChild(el('kbd', undefined, 'Q'));
  equipmentBox.appendChild(equipmentIcon);
  equipmentBox.appendChild(equipmentName);
  equipmentBox.appendChild(equipmentKey);
  root.appendChild(equipmentBox);

  const tutorialBox = el('div', 'wl-tutorial');
  tutorialBox.hidden = true;
  root.appendChild(tutorialBox);

  /* ---------------- 区域横幅 ---------------- */

  const banner = el('div', 'wl-banner');
  banner.hidden = true;
  const bannerName = el('p', 'wl-banner__name');
  const bannerSub = el('p', 'wl-banner__sub');
  banner.appendChild(bannerName);
  banner.appendChild(bannerSub);
  root.appendChild(banner);

  /* ---------------- 状态（用于变化检测） ---------------- */

  let lastHp = Number.NaN;
  let lastHpMax = Number.NaN;
  let lastStaminaRatio = -1;
  let lastStaminaExhausted = false;
  let lastAnchorVisible = false;
  let lastAnchorX = Number.NaN;
  let lastAnchorY = Number.NaN;
  let lastEquipment: EquipmentKind | '' = '';
  let lastObjective = '';
  let lastObjectiveDetail = '';
  let lastClock = '';
  let lastWeather: WeatherKind | '' = '';
  let lastPrompt: string | null = null;
  let lastEnemy: EnemyTargetInfo | null = null;
  let letEnemyDisplay = 1;
  const lastCrystals: Record<CrystalId, boolean> = { wind: false, earth: false, water: false };
  let lastHeading = -1;
  const markerEntries = new Map<string, MarkerEntry>();

  let toastTimers: number[] = [];
  let bannerTimer = 0;
  let bloomTimers: number[] = [];

  function writeObjective(text: string, detail: string): void {
    if (text !== lastObjective) {
      objectiveText.textContent = text;
      lastObjective = text;
    }
    if (detail !== lastObjectiveDetail) {
      objectiveDetail.textContent = detail;
      lastObjectiveDetail = detail;
    }
  }

  function updateCompass(yaw: number, markers: MapMarker[], player: { x: number; z: number }, tracked: MapMarker | null): void {
    const width = measureCompass();
    let heading = ((yaw * 180) / Math.PI) % 360;
    if (heading < 0) heading += 360;
    if (Math.abs(heading - lastHeading) > 0.02) {
      const tx = width / 2 - (COMPASS_COPY_W + heading * COMPASS_PX_PER_DEG);
      tape.style.transform = `translate3d(${tx.toFixed(2)}px,0,0)`;
      lastHeading = heading;
    }

    // 标记集合变化时增删节点
    const seen = new Set<string>();
    for (const marker of markers) {
      seen.add(marker.id);
      let entry = markerEntries.get(marker.id);
      if (!entry) {
        const node = el('span', 'wl-cmark');
        node.appendChild(createMarkerGlyph(marker.kind));
        const cap = el('span', 'wl-cmark__label');
        node.appendChild(cap);
        markerLayer.appendChild(node);
        entry = { node, lastX: Number.NaN, lastEdge: 0, lastVisible: true };
        markerEntries.set(marker.id, entry);
      }
      const selected = marker === tracked;
      const target = selected && marker.task ? marker.task.target : marker;
      const dx = target.x - player.x;
      const dz = target.z - player.z;
      entry.node.classList.toggle('is-tracked', selected);
      const bearing = Math.atan2(dx, -dz);
      let delta = (bearing * 180) / Math.PI - heading;
      while (delta > 180) delta -= 360;
      while (delta < -180) delta += 360;

      const outOfRange = Math.abs(delta) > COMPASS_HALF_FOV;
      let x = width / 2 + delta * COMPASS_PX_PER_DEG;
      let edge = 0;
      if (outOfRange) {
        edge = delta > 0 ? 1 : -1;
        x = delta > 0 ? width - 12 : 12;
      }
      if (Number.isNaN(entry.lastX) || Math.abs(x - entry.lastX) > 0.4) {
        entry.node.style.left = `${x.toFixed(1)}px`;
        entry.lastX = x;
      }
      if (edge !== entry.lastEdge) {
        entry.node.classList.toggle('is-edge', edge !== 0);
        entry.node.classList.toggle('is-edge-left', edge < 0);
        entry.node.classList.toggle('is-edge-right', edge > 0);
        entry.node.classList.toggle('is-off', outOfRange);
        entry.lastEdge = edge;
      }
      const visible = selected || !outOfRange;
      if (visible !== entry.lastVisible) {
        entry.node.classList.toggle('is-hidden', !visible);
        entry.lastVisible = visible;
      }
      const cap = entry.node.lastElementChild as HTMLElement | null;
      if (cap && cap.textContent !== marker.label) cap.textContent = marker.label;
    }
    for (const [id, entry] of markerEntries) {
      if (!seen.has(id)) {
        entry.node.remove();
        markerEntries.delete(id);
      }
    }
  }

  function updateEnemy(target: EnemyTargetInfo | null, dt: number): void {
    if (!target) {
      if (lastEnemy !== null) {
        enemyBox.hidden = true;
        enemyBox.classList.remove('is-on');
        lastEnemy = null;
      }
      return;
    }
    if (lastEnemy === null) {
      enemyBox.hidden = false;
      enemyBox.classList.add('is-on');
      enemyName.textContent = target.name;
      lastEnemy = { name: target.name, hp: 0, hpMax: 1 };
      letEnemyDisplay = clamp(target.hp / Math.max(target.hpMax, 1), 0, 1);
    }
    if (target.name !== lastEnemy.name) {
      enemyName.textContent = target.name;
      lastEnemy.name = target.name;
    }
    const want = clamp(target.hp / Math.max(target.hpMax, 1), 0, 1);
    const k = 1 - Math.exp(-14 * Math.max(dt, 0));
    letEnemyDisplay += (want - letEnemyDisplay) * k;
    if (Math.abs(want - letEnemyDisplay) < 0.002) letEnemyDisplay = want;
    enemyFill.style.transform = `scaleX(${letEnemyDisplay.toFixed(4)})`;
  }

  const controller: HudController = {
    root,

    setVisible(visible: boolean): void {
      root.classList.toggle('is-hidden', !visible);
    },

    update(dt: number, snapshot: HudSnapshot): void {
      // 生命
      if (snapshot.hp !== lastHp || snapshot.hpMax !== lastHpMax) {
        const per = snapshot.hpMax > 0 ? snapshot.hpMax / HEART_COUNT : 20;
        for (let i = 0; i < hearts.length; i += 1) {
          const ratio = clamp((snapshot.hp - i * per) / per, 0, 1);
          hearts[i].setFill(ratio);
          hearts[i].root.classList.toggle('is-empty', ratio <= 0.001);
          hearts[i].root.classList.toggle('is-half', ratio > 0.001 && ratio < 0.999);
        }
        lastHp = snapshot.hp;
        lastHpMax = snapshot.hpMax;
      }

      // 体力
      const sMax = snapshot.staminaMax > 0 ? snapshot.staminaMax : 1;
      const sRatio = clamp(snapshot.stamina / sMax, 0, 1);
      if (Math.abs(sRatio - lastStaminaRatio) > 0.004) {
        const c = 2 * Math.PI * 17;
        staminaArc.setAttribute('stroke-dashoffset', (c * (1 - sRatio)).toFixed(2));
        staminaFallbackFill.style.transform = `scaleX(${sRatio.toFixed(4)})`;
        lastStaminaRatio = sRatio;
      }
      if (snapshot.staminaExhausted !== lastStaminaExhausted) {
        staminaRing.classList.toggle('is-exhausted', snapshot.staminaExhausted);
        staminaFallback.classList.toggle('is-exhausted', snapshot.staminaExhausted);
        lastStaminaExhausted = snapshot.staminaExhausted;
      }

      // 体力环锚点
      const anchor = snapshot.staminaAnchor;
      if (anchor.visible !== lastAnchorVisible) {
        staminaRing.classList.toggle('is-hidden', !anchor.visible);
        staminaFallback.classList.toggle('is-hidden', anchor.visible);
        lastAnchorVisible = anchor.visible;
      }
      if (anchor.visible) {
        if (anchor.x !== lastAnchorX || anchor.y !== lastAnchorY) {
          staminaRing.style.transform = `translate3d(${anchor.x.toFixed(1)}px, ${anchor.y.toFixed(1)}px, 0)`;
          lastAnchorX = anchor.x;
          lastAnchorY = anchor.y;
        }
      }

      // 装备
      if (snapshot.equipment !== lastEquipment) {
        clear(equipmentIcon);
        equipmentIcon.appendChild(createEquipmentIcon(snapshot.equipment));
        equipmentName.textContent = snapshot.equipment === 'torch' ? '火把' : '长杖 · 风痕';
        lastEquipment = snapshot.equipment;
      }

      // 晶石
      for (const id of CRYSTAL_ORDER) {
        const owned = !!snapshot.crystals[id];
        if (owned !== lastCrystals[id]) {
          const slot = crystalSlots[id];
          slot.node.classList.toggle('is-owned', owned);
          if (owned) {
            slot.node.classList.remove('is-blooming');
            // 强制重排以便重复触发绽放动画
            void slot.node.offsetWidth;
            slot.node.classList.add('is-blooming');
            const timer = window.setTimeout(() => slot.node.classList.remove('is-blooming'), 1200);
            bloomTimers.push(timer);
          }
          lastCrystals[id] = owned;
        }
      }

      // 目标
      const tracked = snapshot.tracked;
      if (tracked?.task) {
        const meters = Math.round(Math.hypot(tracked.task.target.x - snapshot.player.x, tracked.task.target.z - snapshot.player.z));
        writeObjective(`${tracked.label} · ${meters} m`, tracked.task.hint);
      } else {
        writeObjective(snapshot.objective, snapshot.objectiveDetail);
      }

      // 指南针
      updateCompass(snapshot.compassYaw, snapshot.markers, snapshot.player, tracked);

      // 交互提示
      const prompt = snapshot.prompt ?? (snapshot.freeLookHint ? '点击画面恢复鼠标视角，或按住右键拖动' : null);
      if (prompt !== lastPrompt) {
        if (prompt) {
          promptBox.textContent = prompt;
          promptBox.classList.add('is-on');
        } else {
          promptBox.classList.remove('is-on');
        }
        lastPrompt = prompt;
      }

      // 时钟与天气
      const clock = formatClock(snapshot.clock);
      if (clock !== lastClock) {
        clockText.textContent = clock;
        lastClock = clock;
      }
      if (snapshot.weather !== lastWeather) {
        clear(weatherSlot);
        weatherSlot.appendChild(createWeatherIcon(snapshot.weather));
        lastWeather = snapshot.weather;
      }

      // 敌人
      updateEnemy(snapshot.enemyTarget, dt);
    },

    notify(text: string, tone: Tone = 'info'): void {
      const toast = el('div', `wl-toast is-${tone}`);
      toast.textContent = text;
      toastStack.appendChild(toast);
      while (toastStack.children.length > TOAST_MAX) {
        const first = toastStack.firstElementChild as HTMLElement | null;
        if (!first) break;
        first.remove();
      }
      const timer = window.setTimeout(() => {
        toast.classList.add('is-leaving');
        window.setTimeout(() => toast.remove(), 420);
      }, TOAST_LIFE);
      toastTimers.push(timer);
    },

    setRegionBanner(name: string | null, subtitle = ''): void {
      if (bannerTimer) {
        window.clearTimeout(bannerTimer);
        bannerTimer = 0;
      }
      if (!name) {
        banner.hidden = true;
        banner.classList.remove('is-on');
        return;
      }
      bannerName.textContent = name;
      bannerSub.textContent = subtitle;
      banner.hidden = false;
      banner.classList.remove('is-on');
      void banner.offsetWidth;
      banner.classList.add('is-on');
      bannerTimer = window.setTimeout(() => {
        banner.classList.remove('is-on');
        bannerTimer = window.setTimeout(() => {
          banner.hidden = true;
        }, 900);
      }, 2500);
    },

    setTutorial(text: string | null): void {
      if (!text) {
        tutorialBox.hidden = true;
        tutorialBox.classList.remove('is-on');
        return;
      }
      if (tutorialBox.innerHTML !== text) {
        tutorialBox.innerHTML = text;
      }
      tutorialBox.hidden = false;
      tutorialBox.classList.add('is-on');
    },

    setPerf(snapshot: PerfSnapshot | null): void {
      if (!snapshot) {
        perfPanel.hidden = true;
        return;
      }
      perfPanel.hidden = false;
      const tri = snapshot.triangles >= 1000 ? `${(snapshot.triangles / 1000).toFixed(1)}k` : `${snapshot.triangles}`;
      const rows: Array<[string, string]> = [
        ['FPS', snapshot.fps.toFixed(0)],
        ['Frame', `${snapshot.frameMs.toFixed(1)}ms`],
        ['Draw', `${snapshot.drawCalls}`],
        ['Tris', tri],
        ['Phys', `${snapshot.activeBodies}/${snapshot.physicsBodies}`],
        ['Qual', QUALITY_LABEL[snapshot.quality]],
        ['DPR', snapshot.pixelRatio.toFixed(2)],
      ];
      const html = rows
        .map(([k, v]) => `<span class="wl-perf__k">${k}</span><span class="wl-perf__v">${v}</span>`)
        .join('');
      if (perfPanel.innerHTML !== html) perfPanel.innerHTML = html;
    },

    dispose(): void {
      for (const t of toastTimers) window.clearTimeout(t);
      for (const t of bloomTimers) window.clearTimeout(t);
      if (bannerTimer) window.clearTimeout(bannerTimer);
      toastTimers = [];
      bloomTimers = [];
      root.remove();
    },
  };

  return controller;
}
