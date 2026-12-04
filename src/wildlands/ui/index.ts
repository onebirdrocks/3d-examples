/**
 * Wildlands UI 入口。
 *
 * 组合加载层、标题界面、HUD 与各类模态框，并维护模态框栈。
 */
import '../styles/wildlands.css';
import type {
  EndingStats,
  EquipmentKind,
  GameSettings,
  HudSnapshot,
  ModalKind,
  PerfSnapshot,
  Tone,
  UIApi,
  UIHandlers,
} from '../types';
import { el, focusables } from './dom';
import { createHud } from './hud';
import { createMapView } from './map';
import { createMenus } from './menus';

const MODAL_KINDS: ModalKind[] = [
  'title',
  'pause',
  'settings',
  'inventory',
  'map',
  'death',
  'ending',
];

export function createUI(handlers: UIHandlers, initialSettings: GameSettings): UIApi {
  const settings: GameSettings = { ...initialSettings };

  const hud = createHud();
  const map = createMapView();

  const menus = createMenus(
    {
      onStart: () => handlers.onStart(),
      onResume: () => closePause(),
      onRestart: () => handlers.onRestart(),
      onQuitToTitle: () => handlers.onQuitToTitle(),
      onSelectEquipment: (kind) => selectEquipment(kind),
      onOpenSettings: () => openSettings(),
      onCloseModal: () => {
        closeTopModal();
      },
      onSettingsChange: (next) => {
        Object.assign(settings, next);
        handlers.onSettingsChange({ ...settings });
      },
    },
    settings,
  );
  menus.registerPanel('map', map.panel);

  const root = el('div', 'wl-root');
  root.appendChild(menus.loadingRoot);
  root.appendChild(menus.titleRoot);
  root.appendChild(hud.root);
  root.appendChild(menus.modalLayer);

  /* ---------------- 模态框栈 ---------------- */

  const stack: ModalKind[] = [];
  let reportedModal: ModalKind | null | undefined;
  /** 最近一次收到的快照，用于背包等界面读取最新状态。 */
  let lastSnapshot: HudSnapshot | null = null;

  function topModal(): ModalKind | null {
    return stack.length > 0 ? stack[stack.length - 1] : null;
  }

  function panelOf(kind: ModalKind): HTMLElement | undefined {
    if (kind === 'title') return menus.titleRoot;
    return menus.panels.get(kind);
  }

  function syncStack(): void {
    const top = topModal();
    for (const kind of MODAL_KINDS) {
      if (kind === 'title') {
        menus.setTitleVisible(stack.includes('title'));
        continue;
      }
      menus.setPanelVisible(kind, kind === top);
    }
    menus.modalLayer.classList.toggle('is-open', stack.length > 0);
    if (reportedModal !== top) {
      reportedModal = top;
      handlers.onModalChange(top);
    }
    const active = top ? panelOf(top) : undefined;
    if (active) {
      const list = focusables(active);
      (list[0] ?? active).focus({ preventScroll: true });
    } else if (document.activeElement instanceof HTMLElement && menus.modalLayer.contains(document.activeElement)) {
      document.activeElement.blur();
    }
  }

  function pushModal(kind: ModalKind): void {
    const existing = stack.indexOf(kind);
    if (existing >= 0) stack.splice(existing, 1);
    stack.push(kind);
    syncStack();
  }

  function removeModal(kind: ModalKind): void {
    const index = stack.indexOf(kind);
    if (index < 0) return;
    stack.splice(index, 1);
    syncStack();
  }

  function closePause(): void {
    if (!stack.includes('pause')) return;
    removeModal('pause');
    handlers.onResume();
  }

  function openSettings(): void {
    menus.updateSettings(settings);
    pushModal('settings');
  }

  function selectEquipment(kind: EquipmentKind): void {
    handlers.onSelectEquipment(kind);
    if (lastSnapshot) menus.updateInventory(kind, lastSnapshot.crystals);
  }

  /** 关闭最上层模态框；返回是否真的关闭了东西。 */
  function closeTopModal(): boolean {
    const top = topModal();
    if (!top) return false;
    if (top === 'death') return false;
    if (top === 'pause') {
      closePause();
      return true;
    }
    removeModal(top);
    return true;
  }

  /* ---------------- 键盘 ---------------- */

  function onKeyDown(event: KeyboardEvent): void {
    const top = topModal();
    if (!top) return;

    if (top === 'inventory' && (event.key === '1' || event.key === '2')) {
      event.preventDefault();
      event.stopPropagation();
      selectEquipment(event.key === '1' ? 'sword' : 'torch');
      return;
    }

    if (
      event.key === 'ArrowDown' ||
      event.key === 'ArrowUp' ||
      event.key === 'ArrowLeft' ||
      event.key === 'ArrowRight'
    ) {
      const active = document.activeElement;
      if (active instanceof HTMLInputElement && active.type === 'radio') return;
      const panel = panelOf(top);
      if (!panel) return;
      const list = focusables(panel);
      if (list.length === 0) return;
      const index = list.indexOf(active as HTMLElement);
      const forward = event.key === 'ArrowDown' || event.key === 'ArrowRight';
      const next = list[(index + (forward ? 1 : -1) + list.length) % list.length];
      next.focus({ preventScroll: true });
      event.preventDefault();
    }
  }

  document.addEventListener('keydown', onKeyDown, true);

  /* ---------------- 公开接口 ---------------- */

  const api: UIApi = {
    mount(target: HTMLElement): void {
      // 覆盖层使用 absolute 定位；宿主若为 static 定位则改为 relative，避免错位。
      if (getComputedStyle(target).position === 'static') target.style.position = 'relative';
      target.appendChild(root);
    },

    setLoading(progress: number, label: string): void {
      menus.setLoading(progress, label);
    },

    finishLoading(): void {
      menus.finishLoading();
    },

    showTitle(): void {
      pushModal('title');
    },

    hideTitle(): void {
      removeModal('title');
    },

    setHudVisible(visible: boolean): void {
      hud.setVisible(visible);
    },

    update(dt: number, snapshot: HudSnapshot): void {
      lastSnapshot = snapshot;
      hud.update(dt, snapshot);
      if (topModal() === 'map') {
        map.render(snapshot.markers, snapshot.player);
      }
    },

    notify(text: string, tone: Tone = 'info'): void {
      hud.notify(text, tone);
    },

    setRegionBanner(name: string | null, subtitle?: string): void {
      hud.setRegionBanner(name, subtitle ?? '');
    },

    setTutorial(text: string | null): void {
      hud.setTutorial(text);
    },

    setCinematic(text: string | null): void {
      hud.setCinematic(text);
    },

    togglePause(): void {
      if (stack.includes('death') || stack.includes('ending')) return;
      if (stack.includes('pause')) {
        closePause();
      } else {
        pushModal('pause');
      }
    },

    toggleInventory(): void {
      if (stack.includes('title') || stack.includes('death') || stack.includes('ending')) return;
      if (stack.includes('inventory')) {
        removeModal('inventory');
      } else {
        if (lastSnapshot) menus.updateInventory(lastSnapshot.equipment, lastSnapshot.crystals);
        pushModal('inventory');
      }
    },

    toggleMap(): void {
      if (stack.includes('title') || stack.includes('death') || stack.includes('ending')) return;
      if (stack.includes('map')) {
        removeModal('map');
      } else {
        pushModal('map');
      }
    },

    openSettings(): void {
      openSettings();
    },

    closeTopModal(): boolean {
      return closeTopModal();
    },

    showDeath(reason: string): void {
      menus.setDeathReason(reason);
      pushModal('death');
    },

    hideDeath(): void {
      removeModal('death');
    },

    showEnding(stats: EndingStats): void {
      menus.setEndingStats(stats);
      pushModal('ending');
    },

    hideEnding(): void {
      removeModal('ending');
    },

    setMapImage(canvas: HTMLCanvasElement, mapWorldSize: number): void {
      map.setBaseImage(canvas, mapWorldSize);
    },

    setPerf(snapshot: PerfSnapshot | null): void {
      hud.setPerf(snapshot);
    },

    get modal(): ModalKind | null {
      return topModal();
    },

    get settings(): GameSettings {
      return settings;
    },

    dispose(): void {
      document.removeEventListener('keydown', onKeyDown, true);
      hud.dispose();
      menus.dispose();
      root.remove();
    },
  };

  return api;
}
