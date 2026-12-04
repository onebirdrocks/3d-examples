/**
 * 菜单类界面：加载层、标题界面、暂停、设置、背包、死亡、通关。
 */
import type {
  CrystalId,
  EndingStats,
  EquipmentKind,
  GameSettings,
  ModalKind,
  QualityLevel,
} from '../types';
import { GAME_SUBTITLE, GAME_TITLE } from '../config';
import { clamp } from '../core/math';
import { el } from './dom';
import {
  CRYSTAL_COLOR,
  CRYSTAL_DESC,
  CRYSTAL_LABEL,
  createCrystalIcon,
  createEmblem,
  createEquipmentIcon,
} from './icons';

export interface MenuActions {
  onStart(): void;
  onResume(): void;
  onRestart(): void;
  onQuitToTitle(): void;
  onSelectEquipment(kind: EquipmentKind): void;
  onOpenSettings(): void;
  onOpenMap(): void;
  onCloseModal(): void;
  onSettingsChange(settings: GameSettings): void;
}

export interface MenusController {
  loadingRoot: HTMLElement;
  titleRoot: HTMLElement;
  modalLayer: HTMLElement;
  /** 各模态框面板，键为 ModalKind。 */
  panels: Map<ModalKind, HTMLElement>;
  registerPanel(kind: ModalKind, panel: HTMLElement): void;
  setLoading(progress: number, label: string): void;
  finishLoading(): void;
  setTitleVisible(visible: boolean): void;
  setPanelVisible(kind: ModalKind, visible: boolean): void;
  updateInventory(equipment: EquipmentKind, crystals: Record<CrystalId, boolean>): void;
  updateSettings(settings: GameSettings): void;
  setDeathReason(reason: string): void;
  setEndingStats(stats: EndingStats): void;
  dispose(): void;
}

const KEY_ROWS: Array<[string, string]> = [
  ['WASD', '移动'],
  ['鼠标', '点击画面后移动鼠标转向。指针自由时可按住右键拖动。'],
  ['Shift', '奔跑'],
  ['Space', '跳跃（空中再按展开／收起滑翔伞）'],
  ['E', '交互 / 拾取'],
  ['鼠标左键', '攻击或使用当前装备'],
  ['Q', '切换装备'],
  ['1 / 2', '在背包中选择装备'],
  ['Tab / I', '打开或关闭背包'],
  ['M', '任务地图'],
  ['P', '暂停或继续'],
  ['Esc', '释放鼠标或关闭菜单'],
  ['滚轮', '调整镜头距离，拉近可查看人物细节。触控板可双指滚动。'],
];

const QUALITY_OPTIONS: Array<[QualityLevel, string]> = [
  ['low', '低'],
  ['medium', '中'],
  ['high', '高'],
];

function createKeyList(): HTMLElement {
  const list = el('dl', 'wl-keys');
  for (const [key, desc] of KEY_ROWS) {
    const row = el('div', 'wl-keys__row');
    const dt = el('dt');
    for (const part of key.split(' / ')) {
      dt.appendChild(el('kbd', undefined, part));
    }
    row.appendChild(dt);
    row.appendChild(el('dd', undefined, desc));
    list.appendChild(row);
  }
  return list;
}

function createButton(label: string, variant: 'primary' | 'ghost' | 'danger' = 'ghost'): HTMLButtonElement {
  const btn = el('button', `wl-btn wl-btn--${variant}`);
  btn.type = 'button';
  btn.textContent = label;
  btn.setAttribute('aria-label', label);
  return btn;
}

function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

export function createMenus(actions: MenuActions, settings: GameSettings): MenusController {
  const timers: number[] = [];
  const panels = new Map<ModalKind, HTMLElement>();

  /* ---------------- 加载层 ---------------- */

  const loadingRoot = el('div', 'wl-loading');
  const loadingInner = el('div', 'wl-loading__inner');
  loadingInner.appendChild(el('div', 'wl-loading__emblem', ''));
  const emblemHolder = loadingInner.firstElementChild as HTMLElement;
  emblemHolder.appendChild(createEmblem(92));
  const loadingLabel = el('p', 'wl-loading__label', '正在铺开荒野…');
  loadingInner.appendChild(loadingLabel);
  const loadingBar = el('div', 'wl-loading__bar');
  loadingBar.setAttribute('role', 'progressbar');
  loadingBar.setAttribute('aria-valuemin', '0');
  loadingBar.setAttribute('aria-valuemax', '100');
  loadingBar.setAttribute('aria-label', '加载进度');
  const loadingFill = el('span', 'wl-loading__fill');
  loadingBar.appendChild(loadingFill);
  loadingInner.appendChild(loadingBar);
  const loadingPercent = el('p', 'wl-loading__percent', '0%');
  loadingInner.appendChild(loadingPercent);
  loadingRoot.appendChild(loadingInner);

  /* ---------------- 标题界面 ---------------- */

  const titleRoot = el('div', 'wl-title');
  titleRoot.hidden = true;
  titleRoot.setAttribute('tabindex', '-1');
  const vignette = el('div', 'wl-title__vignette');
  titleRoot.appendChild(vignette);

  const titleContent = el('div', 'wl-title__content');
  const titleEmblem = el('div', 'wl-title__emblem');
  titleEmblem.appendChild(createEmblem(112));
  titleContent.appendChild(titleEmblem);
  const titleName = el('h1', 'wl-title__name', GAME_TITLE);
  titleContent.appendChild(titleName);
  const titleSub = el('p', 'wl-title__sub', GAME_SUBTITLE);
  titleContent.appendChild(titleSub);
  titleContent.appendChild(el('span', 'wl-title__rule'));

  const titleActions = el('div', 'wl-title__actions');
  const startBtn = createButton('开始旅程', 'primary');
  const keysBtn = createButton('操作说明');
  const titleSettingsBtn = createButton('设置');
  titleActions.appendChild(startBtn);
  titleActions.appendChild(keysBtn);
  titleActions.appendChild(titleSettingsBtn);
  titleContent.appendChild(titleActions);

  const keyPanel = el('div', 'wl-title__keys');
  keyPanel.hidden = true;
  keyPanel.appendChild(createKeyList());
  titleContent.appendChild(keyPanel);
  titleRoot.appendChild(titleContent);

  startBtn.addEventListener('click', () => actions.onStart());
  keysBtn.addEventListener('click', () => {
    const open = keyPanel.hidden;
    keyPanel.hidden = !open;
    keysBtn.classList.toggle('is-active', open);
    keysBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
  });
  keysBtn.setAttribute('aria-expanded', 'false');
  titleSettingsBtn.addEventListener('click', () => actions.onOpenSettings());

  /* ---------------- 模态框容器 ---------------- */

  const modalLayer = el('div', 'wl-modal-layer');
  const scrim = el('div', 'wl-modal-layer__scrim');
  scrim.addEventListener('click', () => actions.onCloseModal());
  modalLayer.appendChild(scrim);

  function registerPanel(kind: ModalKind, panel: HTMLElement): void {
    panel.hidden = true;
    panel.setAttribute('tabindex', '-1');
    panels.set(kind, panel);
    modalLayer.appendChild(panel);
  }

  /* ---------------- 暂停 ---------------- */

  const pausePanel = el('section', 'wl-modal wl-modal--pause');
  pausePanel.setAttribute('role', 'dialog');
  pausePanel.setAttribute('aria-modal', 'true');
  pausePanel.setAttribute('aria-label', '暂停');
  const pauseHead = el('header', 'wl-modal__head');
  pauseHead.appendChild(el('h2', 'wl-modal__title', '暂停'));
  pauseHead.appendChild(el('p', 'wl-modal__hint', '风还在吹，不必着急'));
  pausePanel.appendChild(pauseHead);
  const pauseActions = el('div', 'wl-modal__actions');
  const resumeBtn = createButton('继续', 'primary');
  const pauseSettingsBtn = createButton('设置');
  const restartBtn = createButton('重新开始');
  const quitBtn = createButton('回到标题', 'danger');
  pauseActions.appendChild(resumeBtn);
  const mapBtn = createButton('任务地图');
  mapBtn.addEventListener('click', () => actions.onOpenMap());
  pauseActions.appendChild(mapBtn);
  pauseActions.appendChild(pauseSettingsBtn);
  pauseActions.appendChild(restartBtn);
  pauseActions.appendChild(quitBtn);
  pausePanel.appendChild(pauseActions);
  const pauseKeys = el('div', 'wl-modal__keys');
  pauseKeys.appendChild(createKeyList());
  pausePanel.appendChild(pauseKeys);
  registerPanel('pause', pausePanel);

  resumeBtn.addEventListener('click', () => actions.onResume());
  pauseSettingsBtn.addEventListener('click', () => actions.onOpenSettings());
  restartBtn.addEventListener('click', () => actions.onRestart());
  quitBtn.addEventListener('click', () => actions.onQuitToTitle());

  /* ---------------- 设置 ---------------- */

  const settingsPanel = el('section', 'wl-modal wl-modal--settings');
  settingsPanel.setAttribute('role', 'dialog');
  settingsPanel.setAttribute('aria-modal', 'true');
  settingsPanel.setAttribute('aria-label', '设置');
  const setHead = el('header', 'wl-modal__head');
  setHead.appendChild(el('h2', 'wl-modal__title', '设置'));
  setHead.appendChild(el('p', 'wl-modal__hint', '调整后立即生效'));
  settingsPanel.appendChild(setHead);

  const setList = el('div', 'wl-settings');
  settingsPanel.appendChild(setList);

  function makeRow(label: string, hint: string): { row: HTMLElement; value: HTMLElement } {
    const row = el('div', 'wl-setting');
    const text = el('div', 'wl-setting__text');
    text.appendChild(el('span', 'wl-setting__label', label));
    text.appendChild(el('span', 'wl-setting__hint', hint));
    row.appendChild(text);
    const value = el('div', 'wl-setting__control');
    row.appendChild(value);
    setList.appendChild(row);
    return { row, value };
  }

  function makeSlider(
    label: string,
    hint: string,
    min: number,
    max: number,
    step: number,
    get: () => number,
    set: (v: number) => void,
    format: (v: number) => string,
  ): { input: HTMLInputElement; readout: HTMLElement } {
    const { value } = makeRow(label, hint);
    const wrap = el('div', 'wl-slider');
    const input = el('input', 'wl-slider__input');
    input.type = 'range';
    input.min = String(min);
    input.max = String(max);
    input.step = String(step);
    input.value = String(get());
    input.setAttribute('aria-label', label);
    const readout = el('span', 'wl-slider__value', format(get()));
    wrap.appendChild(input);
    wrap.appendChild(readout);
    value.appendChild(wrap);
    input.addEventListener('input', () => {
      const v = clamp(Number(input.value), min, max);
      input.value = String(v);
      readout.textContent = format(v);
      set(v);
      actions.onSettingsChange({ ...settings });
    });
    return { input, readout };
  }

  function makeSwitch(
    label: string,
    hint: string,
    get: () => boolean,
    set: (v: boolean) => void,
  ): HTMLButtonElement {
    const { value } = makeRow(label, hint);
    const button = el('button', 'wl-switch');
    button.type = 'button';
    button.setAttribute('role', 'switch');
    button.setAttribute('aria-label', label);
    button.setAttribute('aria-checked', get() ? 'true' : 'false');
    button.classList.toggle('is-on', get());
    button.appendChild(el('span', 'wl-switch__track'));
    button.appendChild(el('span', 'wl-switch__text', get() ? '开' : '关'));
    value.appendChild(button);
    button.addEventListener('click', () => {
      const next = !get();
      set(next);
      button.setAttribute('aria-checked', next ? 'true' : 'false');
      button.classList.toggle('is-on', next);
      const text = button.querySelector('.wl-switch__text');
      if (text) text.textContent = next ? '开' : '关';
      actions.onSettingsChange({ ...settings });
    });
    return button;
  }

  // 音量
  const master = makeSlider(
    '主音量',
    '所有声音',
    0,
    1,
    0.01,
    () => settings.masterVolume,
    (v) => {
      settings.masterVolume = v;
    },
    (v) => `${Math.round(v * 100)}%`,
  );
  const music = makeSlider(
    '音乐',
    '环境与旋律',
    0,
    1,
    0.01,
    () => settings.musicVolume,
    (v) => {
      settings.musicVolume = v;
    },
    (v) => `${Math.round(v * 100)}%`,
  );
  const sfx = makeSlider(
    '音效',
    '脚步与战斗',
    0,
    1,
    0.01,
    () => settings.sfxVolume,
    (v) => {
      settings.sfxVolume = v;
    },
    (v) => `${Math.round(v * 100)}%`,
  );

  // 静音
  const mutedBtn = makeSwitch(
    '静音',
    '一键关闭全部声音',
    () => settings.muted,
    (v) => {
      settings.muted = v;
    },
  );

  // 灵敏度
  makeSlider(
    '鼠标灵敏度',
    '0.2 – 2.5',
    0.2,
    2.5,
    0.05,
    () => settings.mouseSensitivity,
    (v) => {
      settings.mouseSensitivity = v;
    },
    (v) => `×${v.toFixed(2)}`,
  );

  // 反转 Y
  const invertBtn = makeSwitch(
    '反转 Y 轴',
    '上下视角方向',
    () => settings.invertY,
    (v) => {
      settings.invertY = v;
    },
  );

  // 画质
  const qualityRow = makeRow('画质', '影响阴影与植被密度');
  const seg = el('div', 'wl-segmented');
  seg.setAttribute('role', 'radiogroup');
  seg.setAttribute('aria-label', '画质');
  const qualityInputs: HTMLInputElement[] = [];
  for (const [value, label] of QUALITY_OPTIONS) {
    const wrap = el('label', 'wl-segmented__item');
    const input = el('input', 'wl-segmented__input');
    input.type = 'radio';
    input.name = 'wl-quality';
    input.value = value;
    input.checked = settings.quality === value;
    const span = el('span', 'wl-segmented__label', label);
    wrap.appendChild(input);
    wrap.appendChild(span);
    seg.appendChild(wrap);
    qualityInputs.push(input);
    input.addEventListener('change', () => {
      if (!input.checked) return;
      settings.quality = value;
      actions.onSettingsChange({ ...settings });
    });
  }
  qualityRow.value.appendChild(seg);

  // 自适应分辨率 / 性能面板
  const adaptiveBtn = makeSwitch(
    '自适应分辨率',
    '掉帧时自动降采样',
    () => settings.adaptiveResolution,
    (v) => {
      settings.adaptiveResolution = v;
    },
  );

  const perfBtn = makeSwitch(
    '性能面板',
    '显示帧率与绘制统计',
    () => settings.showPerf,
    (v) => {
      settings.showPerf = v;
    },
  );

  const setActions = el('div', 'wl-modal__actions');
  const closeSettingsBtn = createButton('返回', 'primary');
  setActions.appendChild(closeSettingsBtn);
  settingsPanel.appendChild(setActions);
  registerPanel('settings', settingsPanel);
  closeSettingsBtn.addEventListener('click', () => actions.onCloseModal());

  function syncSwitch(button: HTMLButtonElement, on: boolean): void {
    button.setAttribute('aria-checked', on ? 'true' : 'false');
    button.classList.toggle('is-on', on);
    const text = button.querySelector('.wl-switch__text');
    if (text) text.textContent = on ? '开' : '关';
  }

  /* ---------------- 背包 ---------------- */

  const invPanel = el('section', 'wl-modal wl-modal--inventory');
  invPanel.setAttribute('role', 'dialog');
  invPanel.setAttribute('aria-modal', 'true');
  invPanel.setAttribute('aria-label', '背包');
  const invHead = el('header', 'wl-modal__head');
  invHead.appendChild(el('h2', 'wl-modal__title', '背包'));
  invHead.appendChild(el('p', 'wl-modal__hint', '按 1 / 2 选择装备，Tab 关闭'));
  invPanel.appendChild(invHead);

  const invBody = el('div', 'wl-inv');
  const equipSection = el('section', 'wl-inv__section');
  equipSection.appendChild(el('h3', 'wl-inv__heading', '装备'));
  const equipRow = el('div', 'wl-inv__equip');
  const equipCards: Record<EquipmentKind, HTMLButtonElement> = {
    sword: el('button', 'wl-card wl-card--equip'),
    torch: el('button', 'wl-card wl-card--equip'),
  };
  const EQUIP_META: Array<[EquipmentKind, string, string]> = [
    ['sword', '长杖 · 风痕', '从背后抽出折叠长杖，杖尖划过之处留下一道青色的痕迹，可劈开枯木与藤蔓。'],
    ['torch', '火把', '温热的火焰，能点燃枯草，也能在寒夜里照亮一小片路。'],
  ];
  for (const [kind, name, desc] of EQUIP_META) {
    const card = equipCards[kind];
    card.type = 'button';
    card.setAttribute('aria-label', `选择装备 ${name}`);
    const icon = el('span', 'wl-card__icon');
    icon.appendChild(createEquipmentIcon(kind));
    card.appendChild(icon);
    card.appendChild(el('span', 'wl-card__name', name));
    card.appendChild(el('span', 'wl-card__desc', desc));
    const keyTag = el('span', 'wl-card__key');
    keyTag.appendChild(el('kbd', undefined, kind === 'sword' ? '1' : '2'));
    card.appendChild(keyTag);
    const state = el('span', 'wl-card__state', '使用中');
    card.appendChild(state);
    card.addEventListener('click', () => actions.onSelectEquipment(kind));
    equipRow.appendChild(card);
  }
  equipSection.appendChild(equipRow);
  invBody.appendChild(equipSection);

  const crystalSection = el('section', 'wl-inv__section');
  crystalSection.appendChild(el('h3', 'wl-inv__heading', '晶石'));
  const crystalRow = el('div', 'wl-inv__crystals');
  const crystalCards: Record<CrystalId, { card: HTMLElement; desc: HTMLElement }> = {
    wind: { card: el('div', 'wl-card wl-card--crystal'), desc: el('p', 'wl-card__desc') },
    earth: { card: el('div', 'wl-card wl-card--crystal'), desc: el('p', 'wl-card__desc') },
    water: { card: el('div', 'wl-card wl-card--crystal'), desc: el('p', 'wl-card__desc') },
  };
  for (const id of ['wind', 'earth', 'water'] as CrystalId[]) {
    const entry = crystalCards[id];
    const icon = el('span', 'wl-card__icon');
    icon.appendChild(createCrystalIcon(id));
    entry.card.appendChild(icon);
    entry.card.appendChild(el('span', 'wl-card__name', CRYSTAL_LABEL[id]));
    entry.card.appendChild(entry.desc);
    entry.card.style.setProperty('--wl-accent', CRYSTAL_COLOR[id]);
    crystalRow.appendChild(entry.card);
  }
  crystalSection.appendChild(crystalRow);
  invBody.appendChild(crystalSection);
  invPanel.appendChild(invBody);
  registerPanel('inventory', invPanel);

  /* ---------------- 死亡 ---------------- */

  const deathPanel = el('section', 'wl-modal wl-modal--death');
  deathPanel.setAttribute('role', 'dialog');
  deathPanel.setAttribute('aria-modal', 'true');
  deathPanel.setAttribute('aria-label', '你倒下了');
  const deathInner = el('div', 'wl-death');
  deathInner.appendChild(el('h2', 'wl-death__title', '你倒下了'));
  const deathReason = el('p', 'wl-death__reason', '风停了一瞬。');
  deathInner.appendChild(deathReason);
  const deathActions = el('div', 'wl-modal__actions');
  const deathRestart = createButton('重新开始', 'primary');
  const deathQuit = createButton('回到标题', 'ghost');
  deathActions.appendChild(deathRestart);
  deathActions.appendChild(deathQuit);
  deathInner.appendChild(deathActions);
  deathPanel.appendChild(deathInner);
  registerPanel('death', deathPanel);
  deathRestart.addEventListener('click', () => actions.onRestart());
  deathQuit.addEventListener('click', () => actions.onQuitToTitle());

  /* ---------------- 通关 ---------------- */

  const endingPanel = el('section', 'wl-modal wl-modal--ending');
  endingPanel.setAttribute('role', 'dialog');
  endingPanel.setAttribute('aria-modal', 'true');
  endingPanel.setAttribute('aria-label', '风之回响');
  const endingInner = el('div', 'wl-ending');
  endingInner.appendChild(el('p', 'wl-ending__eyebrow', GAME_SUBTITLE));
  endingInner.appendChild(el('h2', 'wl-ending__title', '风之回响'));
  endingInner.appendChild(
    el('p', 'wl-ending__lead', '三块晶石在你掌心同时亮起，风穿过荒野，带走了最后一声回响。'),
  );
  const statsList = el('dl', 'wl-stats');
  endingInner.appendChild(statsList);
  const endingActions = el('div', 'wl-modal__actions');
  const continueBtn = createButton('继续探索', 'primary');
  const endingQuit = createButton('回到标题', 'ghost');
  endingActions.appendChild(continueBtn);
  endingActions.appendChild(endingQuit);
  endingInner.appendChild(endingActions);
  endingPanel.appendChild(endingInner);
  registerPanel('ending', endingPanel);
  continueBtn.addEventListener('click', () => actions.onCloseModal());
  endingQuit.addEventListener('click', () => actions.onQuitToTitle());

  function statRow(label: string, value: string): HTMLElement {
    const row = el('div', 'wl-stats__row');
    row.appendChild(el('dt', undefined, label));
    row.appendChild(el('dd', undefined, value));
    return row;
  }

  /* ---------------- 对外接口 ---------------- */

  let loadingDone = false;
  let titleVisible = false;

  const controller: MenusController = {
    loadingRoot,
    titleRoot,
    modalLayer,
    panels,
    registerPanel,

    setLoading(progress: number, label: string): void {
      if (loadingDone) return;
      const p = progress > 1 ? progress / 100 : progress;
      const v = clamp(p, 0, 1);
      loadingFill.style.transform = `scaleX(${v.toFixed(4)})`;
      loadingBar.setAttribute('aria-valuenow', String(Math.round(v * 100)));
      loadingPercent.textContent = `${Math.round(v * 100)}%`;
      if (label) loadingLabel.textContent = label;
    },

    finishLoading(): void {
      if (loadingDone) return;
      loadingDone = true;
      loadingRoot.classList.add('is-done');
      timers.push(
        window.setTimeout(() => {
          loadingRoot.hidden = true;
          loadingRoot.remove();
        }, 900),
      );
    },

    setTitleVisible(visible: boolean): void {
      if (visible === titleVisible) return;
      titleVisible = visible;
      titleRoot.inert = !visible;
      if (visible) {
        titleRoot.hidden = false;
        window.requestAnimationFrame(() => titleRoot.classList.add('is-on'));
      } else {
        titleRoot.classList.remove('is-on');
        timers.push(
          window.setTimeout(() => {
            if (!titleVisible) titleRoot.hidden = true;
          }, 520),
        );
      }
    },

    setPanelVisible(kind: ModalKind, visible: boolean): void {
      const panel = panels.get(kind);
      if (!panel) return;
      panel.hidden = !visible;
      if (visible) {
        // 强制回流，保证淡入动画能够触发
        void panel.offsetWidth;
        panel.classList.add('is-on');
      } else {
        panel.classList.remove('is-on');
      }
    },

    updateInventory(equipment: EquipmentKind, crystals: Record<CrystalId, boolean>): void {
      for (const kind of ['sword', 'torch'] as EquipmentKind[]) {
        const card = equipCards[kind];
        const active = equipment === kind;
        card.classList.toggle('is-active', active);
        card.setAttribute('aria-pressed', active ? 'true' : 'false');
        const state = card.querySelector('.wl-card__state');
        if (state) state.textContent = active ? '使用中' : '点击装备';
      }
      for (const id of ['wind', 'earth', 'water'] as CrystalId[]) {
        const entry = crystalCards[id];
        const owned = !!crystals[id];
        entry.card.classList.toggle('is-owned', owned);
        entry.desc.textContent = owned ? CRYSTAL_DESC[id] : '尚未寻得';
        entry.card.classList.toggle('is-locked', !owned);
      }
    },

    updateSettings(next: GameSettings): void {
      settings.masterVolume = next.masterVolume;
      settings.musicVolume = next.musicVolume;
      settings.sfxVolume = next.sfxVolume;
      settings.muted = next.muted;
      settings.mouseSensitivity = next.mouseSensitivity;
      settings.invertY = next.invertY;
      settings.quality = next.quality;
      settings.adaptiveResolution = next.adaptiveResolution;
      settings.showPerf = next.showPerf;

      const setSlider = (input: HTMLInputElement, v: number, fmt: (n: number) => string): void => {
        input.value = String(v);
        const readout = input.parentElement?.querySelector('.wl-slider__value');
        if (readout) readout.textContent = fmt(v);
      };
      setSlider(master.input, settings.masterVolume, (v) => `${Math.round(v * 100)}%`);
      setSlider(music.input, settings.musicVolume, (v) => `${Math.round(v * 100)}%`);
      setSlider(sfx.input, settings.sfxVolume, (v) => `${Math.round(v * 100)}%`);
      syncSwitch(mutedBtn, settings.muted);
      syncSwitch(invertBtn, settings.invertY);
      syncSwitch(adaptiveBtn, settings.adaptiveResolution);
      syncSwitch(perfBtn, settings.showPerf);
      for (const input of qualityInputs) input.checked = input.value === settings.quality;
    },

    setDeathReason(reason: string): void {
      deathReason.textContent = reason || '风停了一瞬。';
    },

    setEndingStats(stats: EndingStats): void {
      const distance =
        stats.distance >= 1000 ? `${(stats.distance / 1000).toFixed(2)} km` : `${Math.round(stats.distance)} m`;
      statsList.replaceChildren(
        statRow('用时', formatDuration(stats.playTime)),
        statRow('晶石', `${stats.crystals} / 3`),
        statRow('击败敌人', `${stats.defeated}`),
        statRow('砍倒树木', `${stats.treesFelled}`),
        statRow('点燃火焰', `${stats.firesLit}`),
        statRow('行走距离', distance),
      );
    },

    dispose(): void {
      for (const t of timers) window.clearTimeout(t);
      timers.length = 0;
      loadingRoot.remove();
      titleRoot.remove();
      modalLayer.remove();
    },
  };

  return controller;
}
