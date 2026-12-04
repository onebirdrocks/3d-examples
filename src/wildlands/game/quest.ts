import type { InputState } from '../core/input';
import type { RegionId } from '../config';
import type { FireHandle } from '../systems/fire';
import type { AudioApi, CrystalId, EndingStats, MapMarker, ParticlesApi, SfxName, UIApi } from '../types';
import type { PlayerHandle } from '../player/player';
import { regionAt } from '../world/terrain';
import type { PropsEventKind, PropsHandle } from './props';

/**
 * 任务与引导：三颗晶石、神庙、通关，以及交互提示、区域横幅、教学提示与事件通知。
 * 这里不直接操作相机与输入：过场由游戏主循环通过 host.playCinematic 接管。
 */

export interface QuestHost {
  ui: UIApi;
  audio: AudioApi;
  props: PropsHandle;
  player: PlayerHandle;
  fire: FireHandle;
  particles: ParticlesApi;
  /** 当前雨量 0..1。 */
  rainNow(): number;
  regionName(id: RegionId): string;
  /** 播放一段过场；done 在镜头结束后调用。 */
  playCinematic(kind: 'ending', done: () => void): void;
  /** 当前统计（用于通关界面）。 */
  stats(): EndingStats;
  shake(amount: number): void;
}

export interface QuestHandle {
  readonly crystals: Record<CrystalId, boolean>;
  readonly prompt: string | null;
  readonly markers: MapMarker[];
  readonly tracked: MapMarker | null;
  track(id: string | null): MapMarker | null;
  readonly objective: string;
  readonly objectiveDetail: string;
  readonly ended: boolean;
  update(dt: number, time: number, input: InputState, active: boolean): void;
  onPropsEvent(kind: PropsEventKind, x: number, y: number, z: number, value?: number): void;
  /** 读档：还原已获得的晶石与通关状态。 */
  restore(crystals: Record<CrystalId, boolean>, ended: boolean, trackedId?: string | null): void;
  /** 重新开始时还原任务状态。 */
  reset(): void;
}

const CRYSTAL_IDS: CrystalId[] = ['wind', 'earth', 'water'];

const CRYSTAL_NAME: Record<CrystalId, string> = {
  wind: '风之晶石',
  earth: '大地晶石',
  water: '水之晶石',
};

const REGION_LINE: Record<RegionId, string> = {
  highland: '风把你带到了这里',
  meadow: '草浪一直涌向远方',
  forest: '树冠筛下细碎的光',
  lake: '水面盛着整片天空',
  canyon: '水声在岩壁间回荡',
  mountain: '云在脚下流动',
  ruins: '石头还记得古老的歌',
  temple: '沉睡已久的圣所',
};

interface Interactable {
  x: number;
  y: number;
  z: number;
  radius: number;
  enabled(): boolean;
  prompt(): string;
  act(): void;
}

interface Hint {
  id: string;
  text: string;
  seconds: number;
}

const HINTS: Record<string, Hint> = {
  move: { id: 'move', text: 'WASD 移动 · 鼠标转动视角 · Shift 奔跑 · 空格 跳跃 · M 任务地图', seconds: 9 },
  glide: { id: 'glide', text: '从高处跃下，空中再按 空格 展开滑翔伞', seconds: 8 },
  climb: { id: 'climb', text: '朝岩壁或石柱走过去就能攀爬 · 攀爬消耗体力', seconds: 8 },
  swim: { id: 'swim', text: '游泳会消耗体力 · 体力耗尽会溺水', seconds: 7 },
  torch: { id: 'torch', text: '左键挥动火把点燃草木 · Q 切换长杖与火把', seconds: 8 },
  chop: { id: 'chop', text: '左键挥动长杖可以砍倒树木 · 倒下的树干是真实的物体', seconds: 8 },
  exhausted: { id: 'exhausted', text: '体力耗尽了 · 停下来歇一会儿', seconds: 6 },
  rain: { id: 'rain', text: '下雨了：火焰会熄灭，岩壁会更滑', seconds: 7 },
  fire: { id: 'fire', text: '火焰会顺风蔓延 · 烧过的地方会留下焦痕', seconds: 7 },
};

export function createQuest(host: QuestHost): QuestHandle {
  const { ui, audio, props, player, fire } = host;

  const crystals: Record<CrystalId, boolean> = { wind: false, earth: false, water: false };
  let ended = false;
  let awakening = false;
  let prompt: string | null = null;
  let playTime = 0;
  let region = regionAt(player.position.x, player.position.z);
  let bannerT = 0;
  let bannerShown = false;
  const seenHints = new Set<string>();
  let hint: Hint | null = null;
  let hintT = 0;
  let hintGap = 0;
  let nearTreeT = 0;
  let torchT = 0;
  let fireHintShown = false;

  const markers: MapMarker[] = [];
  let tracked: MapMarker | null = null;

  function track(id: string | null): MapMarker | null {
    tracked = markers.find(m => m.id === id && m.task?.status === 'available') ?? null;
    return tracked;
  }

  function crystalCount(): number {
    return (crystals.wind ? 1 : 0) + (crystals.earth ? 1 : 0) + (crystals.water ? 1 : 0);
  }

  function showHint(id: string, delay = 0): void {
    if (seenHints.has(id)) return;
    seenHints.add(id);
    hint = HINTS[id];
    hintT = hint.seconds;
    hintGap = delay;
  }

  function refreshMarkers(): void {
    const previous = tracked?.id;
    markers.length = 0;
    CRYSTAL_IDS.forEach((id) => {
      const p = props.crystals[id].position;
      let target: { x: number; z: number } = p;
      let hint = '前往祭坛，按 E 取下晶石。';
      if (crystals[id]) {
        hint = '已取得晶石。';
      } else if (id === 'wind') {
        hint = '借东侧山脊的上升气流滑向台顶，也可以点燃台脚的干草起飞。';
      } else if (id === 'earth' && props.earthGate.open === 0) {
        target = props.plates.earthA.pressed ? props.plates.earthB : props.plates.earthA;
        hint = '把两块滚石分别推上压力板，让机关门开启。';
      } else if (id === 'water' && props.fireRing.lit) {
        target = props.plates.sluice;
        hint = '渡过镜湖，把岛上的滚石推上水闸压力板，浇灭火环。';
      } else if (id === 'water' && !props.bramble.gone) {
        target = props.bramble;
        hint = '用火把烧掉堵住入口的荆棘，再进入祭坛。';
      }
      markers.push({
        id: `crystal-${id}`, x: p.x, z: p.z,
        kind: 'crystal', label: CRYSTAL_NAME[id], collected: crystals[id],
        task: { status: crystals[id] ? 'done' : 'available', target, hint },
      });
    });
    const temple = props.temple;
    const socket = CRYSTAL_IDS.findIndex(id => crystals[id] && !temple.inserted[id]);
    const inserted = CRYSTAL_IDS.filter(id => temple.inserted[id]).length;
    let task: NonNullable<MapMarker['task']>;
    if (ended) {
      task = { status: 'done', target: temple.altar, hint: '中央祭坛已唤醒，可以继续探索荒野。' };
    } else if (inserted === 3) {
      task = { status: 'available', target: temple.altar, hint: '三颗晶石已归位。门开启后进入神庙，按 E 唤醒中央祭坛。' };
    } else if (socket >= 0) {
      task = { status: 'available', target: temple.sockets[socket],
        hint: `在庭前石座按 E 嵌入${CRYSTAL_NAME[CRYSTAL_IDS[socket]]}（已归位 ${inserted}/3）。` };
    } else {
      const hint = inserted ? `已有 ${inserted}/3 颗晶石归位，继续寻找剩余晶石。` : '先取一颗元素晶石，带到庭前对应的石座。';
      task = { status: 'locked', target: temple.door, hint };
    }
    markers.push({ id: 'temple', x: temple.door.x, z: temple.door.z, kind: 'temple', label: '风之神庙', task });
    for (const r of props.runes) {
      if (r.found) markers.push({ id: `rune-${r.id}`, x: r.x, z: r.z, kind: 'landmark', label: '符文石' });
    }
    if (previous && !track(previous)) {
      const next = markers.find(m => m.task?.status === 'available');
      track(next?.id ?? null);
    }
  }
  refreshMarkers();

  /* ---------------- 交互点 ---------------- */

  const interactables: Interactable[] = [];

  CRYSTAL_IDS.forEach((id) => {
    const site = props.crystals[id];
    interactables.push({
      x: site.position.x,
      y: site.position.y - 0.9,
      z: site.position.z,
      radius: 2.5,
      enabled: () => !crystals[id] && !(id === 'water' && props.fireRing.lit),
      prompt: () => `E 取下${CRYSTAL_NAME[id]}`,
      act: () => {
        player.playInteract();
        props.takeCrystal(id);
        crystals[id] = true;
        audio.play('crystal', { x: site.position.x, y: site.position.y, z: site.position.z });
        const n = crystalCount();
        ui.notify(n === 3 ? '三颗晶石都找到了 · 前往风之神庙' : `获得${CRYSTAL_NAME[id]}（${n}/3）`, 'good');
        host.shake(0.25);
        refreshMarkers();
      },
    });
  });

  CRYSTAL_IDS.forEach((id, i) => {
    const s = props.temple.sockets[i];
    interactables.push({
      x: s.x,
      y: s.y - 1.2,
      z: s.z,
      radius: 2.4,
      enabled: () => !props.temple.inserted[id],
      prompt: () => (crystals[id] ? `E 嵌入${CRYSTAL_NAME[id]}` : `石座上刻着风纹 · 需要${CRYSTAL_NAME[id]}`),
      act: () => {
        if (!crystals[id]) {
          audio.play('ui-click');
          return;
        }
        player.playInteract();
        props.insertCrystal(id);
        const left = CRYSTAL_IDS.filter((k) => !props.temple.inserted[k]).length;
        ui.notify(left === 0 ? '三颗晶石归位 · 神庙正在苏醒' : `${CRYSTAL_NAME[id]}已嵌入石座`, 'good');
      },
    });
  });

  interactables.push({
    x: props.temple.altar.x,
    y: props.temple.altar.y - 1,
    z: props.temple.altar.z,
    radius: 2.8,
    enabled: () => props.temple.ready && !ended && !awakening,
    prompt: () => 'E 唤醒神庙',
    act: () => {
      awakening = true;
      player.playInteract();
      props.awakenTemple();
      audio.play('temple', { x: props.temple.altar.x, y: props.temple.altar.y, z: props.temple.altar.z });
      host.shake(0.5);
      host.playCinematic('ending', () => {
        awakening = false;
        ended = true;
        refreshMarkers();
        ui.showEnding(host.stats());
      });
    },
  });

  for (const rune of props.runes) {
    interactables.push({
      x: rune.x,
      y: rune.y + 1.2,
      z: rune.z,
      radius: 2.5,
      enabled: () => !rune.found,
      prompt: () => 'E 触碰符文',
      act: () => {
        player.playInteract();
        props.lightRune(rune);
        const found = props.runes.filter((r) => r.found).length;
        ui.notify(`发现隐藏符文（${found}/${props.runes.length}）`, 'good');
        player.heal(20);
        refreshMarkers();
      },
    });
  }

  /* ---------------- 每帧 ---------------- */

  function updateInteract(input: InputState, active: boolean): void {
    let best: Interactable | null = null;
    let bestD = Infinity;
    const px = player.position.x;
    const py = player.position.y + 1;
    const pz = player.position.z;
    for (let i = 0; i < interactables.length; i++) {
      const it = interactables[i];
      if (!it.enabled()) continue;
      const d = Math.hypot(it.x - px, it.y - py, it.z - pz);
      if (d > it.radius || d >= bestD) continue;
      best = it;
      bestD = d;
    }
    prompt = best ? best.prompt() : null;
    if (best && active && input.interactPressed && player.state !== 'dead') best.act();
  }

  function updateHints(dt: number): void {
    // 触发条件
    if (playTime > 1.2) showHint('move');
    const ground = player.state === 'ground' || player.state === 'air';
    if (player.state === 'air' && player.velocity.y < -6) showHint('glide', 0.4);
    if (player.state === 'climb') showHint('climb', 0.6);
    if (player.state === 'swim') showHint('swim', 0.5);
    if (player.exhausted) showHint('exhausted', 0.2);
    if (player.equipment === 'torch') {
      torchT += dt;
      if (torchT > 0.6) showHint('torch', 0.2);
    } else {
      torchT = 0;
    }
    // 靠近可砍伐的树
    let nearTree = false;
    for (const t of props.trees) {
      if (!t.felled && Math.hypot(t.x - player.position.x, t.z - player.position.z) < t.radius + 5) nearTree = true;
    }
    if (nearTree && ground) {
      nearTreeT += dt;
      if (nearTreeT > 1.5) showHint('chop', 0.2);
    }
    if (host.rainNow() > 0.5) showHint('rain', 0.5);
    if (!fireHintShown && fire.burningCells > 6) {
      fireHintShown = true;
      showHint('fire', 0.3);
    }

    if (hint) {
      if (hintGap > 0) {
        hintGap -= dt;
        if (hintGap <= 0) ui.setTutorial(hint.text);
      } else {
        hintT -= dt;
        if (hintT <= 0) {
          hint = null;
          ui.setTutorial(null);
          hintGap = 0.6;
        }
      }
    }
  }

  function updateRegion(dt: number): void {
    const r = regionAt(player.position.x, player.position.z);
    if (r !== region) {
      region = r;
      ui.setRegionBanner(host.regionName(r), REGION_LINE[r] ?? '');
      bannerT = 4.2;
      bannerShown = true;
    }
    if (bannerShown) {
      bannerT -= dt;
      if (bannerT <= 0) {
        bannerShown = false;
        ui.setRegionBanner(null);
      }
    }
  }

  function objectiveText(): [string, string] {
    if (ended) return ['风已苏醒', '这片荒野仍属于你 · 继续自由探索吧'];
    const n = crystalCount();
    if (props.temple.ready) return ['进入神庙，唤醒中央祭坛', '风在门后等待'];
    const inserted = CRYSTAL_IDS.filter((k) => props.temple.inserted[k]).length;
    if (inserted === 3) return ['神庙的大门正在开启', ''];
    if (n === 3) return ['前往风之神庙，把晶石嵌入庭前的石座', `已嵌入 ${inserted}/3`];
    const left: string[] = [];
    if (!crystals.wind) left.push('风 · 东方的风蚀台顶');
    if (!crystals.earth) left.push('大地 · 西北的古代遗迹');
    if (!crystals.water) left.push('水 · 镜湖的湖心岛');
    return ['寻找三颗失落的元素晶石', left.join('　')];
  }

  const handle: QuestHandle = {
    get crystals() {
      return crystals;
    },
    get prompt() {
      return prompt;
    },
    get markers() {
      return markers;
    },
    get tracked() {
      return tracked;
    },
    track,
    get objective() {
      return objectiveText()[0];
    },
    get objectiveDetail() {
      return objectiveText()[1];
    },
    get ended() {
      return ended;
    },

    update(dt, _time, input, active) {
      playTime += dt;
      updateInteract(input, active);
      if (active) {
        updateHints(dt);
        updateRegion(dt);
      }
    },

    onPropsEvent(kind, x, y, z, value = 0) {
      if (['plate-on', 'plate-off', 'gate-open', 'ring-out', 'bramble-burnt', 'crystal-insert'].includes(kind)) refreshMarkers();
      const sfx = (name: SfxName, gain = 1): void => audio.play(name, { x, y, z, gain });
      switch (kind) {
        case 'plate-on':
          sfx('plate-on');
          ui.notify('压力板被压住了', 'info');
          break;
        case 'plate-off':
          sfx('plate-off');
          break;
        case 'gate-open':
          sfx('gate-open');
          host.shake(0.35);
          ui.notify('机关门缓缓开启', 'good');
          break;
        case 'chop':
          sfx('chop');
          host.shake(0.12);
          break;
        case 'tree-fall':
          sfx('tree-fall');
          break;
        case 'tree-land':
          sfx('rock-impact', 0.7);
          host.shake(0.25);
          break;
        case 'bridge':
          sfx('rock-impact', 1);
          host.shake(0.6);
          ui.notify('巨木倒下，成了通往湖心岛的桥', 'good');
          break;
        case 'rock-impact':
          sfx('rock-impact', Math.min(1, 0.3 + value * 0.08));
          if (value > 5) host.shake(Math.min(0.5, value * 0.04));
          break;
        case 'rock-hit':
          sfx('hit', 0.8);
          break;
        case 'boulder-reset':
          sfx('rock-impact', 0.5);
          ui.notify('滚石滚出了场外 · 已回到原位', 'info');
          break;
        case 'trunk-splash':
          sfx('splash');
          break;
        case 'bramble-burnt':
          sfx('extinguish');
          ui.notify('堵门的荆棘烧尽了', 'good');
          break;
        case 'sluice':
          sfx('gate-open', 0.7);
          ui.notify('水闸开启 · 湖水涌入石槽', 'info');
          break;
        case 'ring-out':
          sfx('extinguish');
          ui.notify('火环熄灭了 · 祭坛就在眼前', 'good');
          break;
        case 'rune':
          sfx('puzzle');
          break;
        case 'crystal-insert':
          sfx('crystal', 0.9);
          break;
        case 'temple-door':
          sfx('gate-open');
          host.shake(0.5);
          ui.notify('神庙的大门开启了', 'good');
          break;
      }
    },

    restore(saved, wasEnded, trackedId) {
      CRYSTAL_IDS.forEach((id) => {
        crystals[id] = saved[id] === true;
      });
      ended = wasEnded;
      refreshMarkers();
      track(trackedId ?? null);
    },

    reset() {
      crystals.wind = false;
      crystals.earth = false;
      crystals.water = false;
      ended = false;
      tracked = null;
      awakening = false;
      prompt = null;
      playTime = 0;
      region = regionAt(player.position.x, player.position.z);
      bannerShown = false;
      hint = null;
      hintGap = 0;
      nearTreeT = 0;
      torchT = 0;
      fireHintShown = false;
      seenHints.clear();
      ui.setTutorial(null);
      ui.setRegionBanner(null);
      refreshMarkers();
    },
  };

  return handle;
}
