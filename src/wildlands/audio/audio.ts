/**
 * 「荒野之境 · 风之回响」程序化音频引擎。
 *
 * 全部声音都由 Web Audio API 实时合成：没有任何音频文件、没有网络请求。
 *
 * 结构：
 * - 总线：master → (music, sfx)，sfx 总线再分出连续环境层与一次性音效。
 * - 连续环境层（风、雨、水、瀑布、火、夜虫）由 `update()` 平滑驱动，复用常驻节点。
 * - 一次性音效由 `play()` 触发，带坐标时走 `PannerNode`（HRTF）。
 * - 背景音乐是生成式的：缓慢和声 + 五声音阶拨弦 + 模式专属的低频持续音。
 */

import type { AudioApi, AudioEnv, GameSettings, MusicMode, SfxName } from '../types';
import {
  VoiceCollector,
  createImpulseResponse,
  createNoiseBuffer,
  midiToFreq,
  playNoise,
  playTone,
} from './synth';
import type { NoiseOptions, ToneOptions } from './synth';
import { makeRng } from '../core/math';

/* ------------------------------------------------------------------ *
 * 常量
 * ------------------------------------------------------------------ */

/** 同时发声的一次性音效上限，超出时丢弃最旧的。 */
const MAX_VOICES = 24;

/** 模式切换时的交叉淡变时长（秒）。 */
const MUSIC_FADE: Record<MusicMode, number> = {
  none: 2.0,
  title: 2.2,
  explore: 2.0,
  night: 2.4,
  temple: 2.4,
  ending: 2.0,
};

/** 空间音频的距离模型参数。 */
const REF_DISTANCE = 4;
const MAX_DISTANCE = 90;

/* ------------------------------------------------------------------ *
 * 工具
 * ------------------------------------------------------------------ */

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function getAudioContextConstructor(): typeof AudioContext | null {
  const scope = globalThis as unknown as {
    AudioContext?: typeof AudioContext;
    webkitAudioContext?: typeof AudioContext;
  };
  return scope.AudioContext ?? scope.webkitAudioContext ?? null;
}

/** 按 `pitch` 缩放振荡器与滤波频率。 */
function scaleTone(o: ToneOptions, pitch: number): ToneOptions {
  return {
    ...o,
    freq: o.freq * pitch,
    to: o.to === undefined ? undefined : o.to * pitch,
    filter: o.filter
      ? {
          ...o.filter,
          freq: o.filter.freq * pitch,
          to: o.filter.to === undefined ? undefined : o.filter.to * pitch,
        }
      : undefined,
  };
}

/** 按 `pitch` 缩放噪声播放速率。 */
function scaleNoise(o: NoiseOptions, pitch: number): NoiseOptions {
  return { ...o, rate: (o.rate ?? 1) * pitch };
}

/* ------------------------------------------------------------------ *
 * 音乐
 * ------------------------------------------------------------------ */

interface MusicProfile {
  /** 和弦（相对根音的半音数）。 */
  readonly chords: readonly (readonly number[])[];
  /** 根音 MIDI 音高。 */
  readonly baseMidi: number;
  /** 五声音阶（相对半音数）。 */
  readonly scale: readonly number[];
  /** 每个和弦持续的秒数。 */
  readonly chordSeconds: number;
  /** 拨弦之间的随机间隔区间（秒）。 */
  readonly noteGap: readonly [number, number];
  readonly padPeak: number;
  readonly notePeak: number;
  readonly padAttack: number;
  readonly padCutoff: number;
  readonly dronePeak: number;
  /** 钟音式泛音（神庙）。 */
  readonly bell: boolean;
  /** 偶尔拉出长音。 */
  readonly longTone: boolean;
  /** 双层加厚（结局）。 */
  readonly thick: boolean;
  /** 每个和弦的向上移调量（结局的上扬）。 */
  readonly ascend: number;
}

const MAJOR_PENTATONIC = [0, 2, 4, 7, 9];
const MINOR_PENTATONIC = [0, 3, 5, 7, 10];

const MUSIC_PROFILES: Record<Exclude<MusicMode, 'none'>, MusicProfile> = {
  title: {
    chords: [[0, 7, 12, 19], [-2, 5, 12, 16], [-4, 3, 10, 15], [0, 7, 14, 19]],
    baseMidi: 50,
    scale: MAJOR_PENTATONIC,
    chordSeconds: 9,
    noteGap: [2.0, 5.2],
    padPeak: 0.05,
    notePeak: 0.085,
    padAttack: 2.6,
    padCutoff: 1500,
    dronePeak: 0,
    bell: false,
    longTone: false,
    thick: false,
    ascend: 0,
  },
  explore: {
    chords: [[0, 7, 12, 16], [5, 12, 16, 19], [-3, 4, 9, 14], [2, 9, 14, 17]],
    baseMidi: 50,
    scale: MAJOR_PENTATONIC,
    chordSeconds: 7,
    noteGap: [0.9, 2.9],
    padPeak: 0.055,
    notePeak: 0.1,
    padAttack: 1.8,
    padCutoff: 2200,
    dronePeak: 0,
    bell: false,
    longTone: true,
    thick: false,
    ascend: 0,
  },
  night: {
    chords: [[0, 7, 12, 15], [-4, 3, 10, 14], [-2, 5, 10, 14], [-5, 2, 7, 12]],
    baseMidi: 45,
    scale: MINOR_PENTATONIC,
    chordSeconds: 12,
    noteGap: [2.8, 7.0],
    padPeak: 0.04,
    notePeak: 0.07,
    padAttack: 3.4,
    padCutoff: 1100,
    dronePeak: 0.03,
    bell: false,
    longTone: true,
    thick: false,
    ascend: 0,
  },
  temple: {
    chords: [[0, 7, 12, 19], [0, 6, 12, 18], [0, 5, 12, 17], [0, 7, 13, 20]],
    baseMidi: 43,
    scale: MINOR_PENTATONIC,
    chordSeconds: 12,
    noteGap: [3.2, 8.0],
    padPeak: 0.05,
    notePeak: 0.08,
    padAttack: 3.0,
    padCutoff: 950,
    dronePeak: 0.06,
    bell: true,
    longTone: false,
    thick: false,
    ascend: 0,
  },
  ending: {
    chords: [[0, 4, 7, 12], [5, 9, 12, 16], [7, 11, 14, 19], [9, 12, 16, 21]],
    baseMidi: 50,
    scale: MAJOR_PENTATONIC,
    chordSeconds: 6.5,
    noteGap: [0.8, 2.3],
    padPeak: 0.07,
    notePeak: 0.11,
    padAttack: 1.4,
    padCutoff: 2600,
    dronePeak: 0.045,
    bell: false,
    longTone: true,
    thick: true,
    ascend: 2,
  },
};

/**
 * 一段生成式音乐。
 *
 * 三个常驻分轨：铺底和弦、拨弦旋律、低频持续音。
 * 用 0.6 秒的预读调度器排期，音符之间是连续的慢速变化，不会出现固定循环。
 */
class MusicEngine {
  private readonly ctx: AudioContext;
  private readonly profile: MusicProfile;
  readonly out: GainNode;
  private readonly padBus: GainNode;
  private readonly noteBus: GainNode;
  private readonly droneBus: GainNode;
  private readonly rand: () => number;
  private readonly scheduled: AudioScheduledSourceNode[] = [];
  private timer = 0;
  private stopped = false;
  private chordIndex = 0;
  private nextChord = 0;
  private nextNote = 0;

  constructor(ctx: AudioContext, mode: Exclude<MusicMode, 'none'>, destination: AudioNode, seed: number) {
    this.ctx = ctx;
    this.profile = MUSIC_PROFILES[mode];
    this.rand = makeRng(seed);

    this.out = ctx.createGain();
    this.out.gain.value = 0.0001;
    this.out.connect(destination);

    this.padBus = ctx.createGain();
    const padFilter = ctx.createBiquadFilter();
    padFilter.type = 'lowpass';
    padFilter.frequency.value = this.profile.padCutoff;
    padFilter.Q.value = 0.5;
    this.padBus.connect(padFilter);
    padFilter.connect(this.out);

    this.noteBus = ctx.createGain();
    const noteFilter = ctx.createBiquadFilter();
    noteFilter.type = 'lowpass';
    noteFilter.frequency.value = 3400;
    this.noteBus.connect(noteFilter);
    noteFilter.connect(this.out);

    this.droneBus = ctx.createGain();
    this.droneBus.connect(this.out);

    if (this.profile.dronePeak > 0) this.startDrone();

    this.nextChord = ctx.currentTime + 0.12;
    this.nextNote = ctx.currentTime + 1.1;
    this.timer = window.setInterval(() => this.tick(), 160);
  }

  /** 低频持续音：根音 + 五度 + 八度，叠加极慢的振幅起伏。 */
  private startDrone(): void {
    const ctx = this.ctx;
    const base = midiToFreq(this.profile.baseMidi - 12);
    const amp = ctx.createGain();
    amp.gain.value = this.profile.dronePeak;
    const fade = ctx.createGain();
    fade.gain.setValueAtTime(0.0001, ctx.currentTime);
    fade.gain.linearRampToValueAtTime(1, ctx.currentTime + 4);
    amp.connect(fade);
    fade.connect(this.droneBus);

    const partials: readonly (readonly [number, number, number])[] = [
      [1, 0, 1],
      [1.5, 5, 0.45],
      [2, 0, 0.3],
    ];
    for (const [mult, detune, level] of partials) {
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.value = base * mult;
      osc.detune.value = detune;
      const gain = ctx.createGain();
      gain.gain.value = level;
      osc.connect(gain);
      gain.connect(amp);
      osc.start();
      this.scheduled.push(osc);
    }

    const lfo = ctx.createOscillator();
    lfo.type = 'sine';
    lfo.frequency.value = 0.07;
    const depth = ctx.createGain();
    depth.gain.value = this.profile.dronePeak * 0.55;
    lfo.connect(depth);
    depth.connect(amp.gain);
    lfo.start();
    this.scheduled.push(lfo);
  }

  /** 预读调度：把未来 0.6 秒内该发生的事件排好。 */
  private tick(): void {
    if (this.stopped) return;
    const now = this.ctx.currentTime;
    const horizon = now + 0.6;
    if (this.nextChord < now - 0.5) this.nextChord = now + 0.05;
    if (this.nextNote < now - 0.5) this.nextNote = now + 0.2;

    let guard = 0;
    while (this.nextChord < horizon && guard < 8) {
      this.scheduleChord(this.nextChord);
      this.nextChord += this.profile.chordSeconds;
      guard += 1;
    }
    guard = 0;
    while (this.nextNote < horizon && guard < 12) {
      this.scheduleNote(this.nextNote);
      const [lo, hi] = this.profile.noteGap;
      this.nextNote += lo + this.rand() * (hi - lo);
      guard += 1;
    }
  }

  /** 铺底和弦：两层微失谐振荡器 + 慢起慢落。 */
  private scheduleChord(t0: number): void {
    const ctx = this.ctx;
    const p = this.profile;
    const chord = p.chords[this.chordIndex % p.chords.length];
    const transpose = p.ascend * Math.min(3, Math.floor(this.chordIndex / 2));
    const dur = p.chordSeconds;
    const hold = Math.max(dur * 0.6, p.padAttack + 0.1);

    for (const semi of chord) {
      const freq = midiToFreq(p.baseMidi + semi + transpose);
      const gain = ctx.createGain();
      gain.gain.setValueAtTime(0.0001, t0);
      gain.gain.linearRampToValueAtTime(p.padPeak, t0 + p.padAttack);
      gain.gain.setValueAtTime(p.padPeak, t0 + hold);
      gain.gain.linearRampToValueAtTime(0.0001, t0 + dur);

      const a = ctx.createOscillator();
      a.type = 'triangle';
      a.frequency.value = freq;
      a.detune.value = -5;
      const b = ctx.createOscillator();
      b.type = 'sine';
      b.frequency.value = freq;
      b.detune.value = 6;
      a.connect(gain);
      b.connect(gain);
      gain.connect(this.padBus);
      a.start(t0);
      b.start(t0);
      a.stop(t0 + dur + 0.4);
      b.stop(t0 + dur + 0.4);
      this.scheduled.push(a, b);
    }
    this.chordIndex += 1;
  }

  /** 拨弦旋律：五声音阶随机选音，间隔与音高都不规则。 */
  private scheduleNote(t0: number): void {
    const p = this.profile;
    const degree = p.scale[Math.floor(this.rand() * p.scale.length)];
    const octave = this.rand() < 0.35 ? 12 : 0;
    const freq = midiToFreq(p.baseMidi + 12 + degree + octave);
    const dur = p.bell ? 3.0 : 1.1;

    this.playNoteVoice(freq, t0, dur, p.notePeak, p.bell ? 'sine' : 'triangle');
    if (p.thick) this.playNoteVoice(freq * 2, t0, dur * 0.8, p.notePeak * 0.35, 'sine');
    if (p.longTone && this.rand() < 0.22) {
      this.playNoteVoice(freq * 0.5, t0 + 0.2, 3.4, p.notePeak * 0.5, 'sine');
    }
  }

  private playNoteVoice(freq: number, t0: number, dur: number, peak: number, type: OscillatorType): void {
    if (peak <= 0) return;
    const ctx = this.ctx;
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.0001, t0);
    gain.gain.linearRampToValueAtTime(peak, t0 + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    const osc = ctx.createOscillator();
    osc.type = type;
    osc.frequency.value = freq;
    osc.connect(gain);
    gain.connect(this.noteBus);
    osc.start(t0);
    osc.stop(t0 + dur + 0.1);
    this.scheduled.push(osc);
  }

  dispose(): void {
    if (this.stopped) return;
    this.stopped = true;
    if (this.timer) {
      window.clearInterval(this.timer);
      this.timer = 0;
    }
    const now = this.ctx.currentTime;
    for (const source of this.scheduled) {
      try {
        source.stop(now + 0.05);
      } catch {
        /* 已经停止 */
      }
      try {
        source.disconnect();
      } catch {
        /* 已经断开 */
      }
    }
    this.scheduled.length = 0;
    try {
      this.out.disconnect();
    } catch {
      /* 已经断开 */
    }
  }
}

/* ------------------------------------------------------------------ *
 * 音效
 * ------------------------------------------------------------------ */

interface SfxOptions {
  x?: number;
  y?: number;
  z?: number;
  gain?: number;
  pitch?: number;
}

interface SfxOut {
  /** 音色接入点。 */
  readonly input: GainNode;
  /** 混响送出。 */
  readonly send: GainNode;
}

interface SfxVoice {
  readonly collector: VoiceCollector;
  endTime: number;
}

/* ------------------------------------------------------------------ *
 * 主实现
 * ------------------------------------------------------------------ */

class WildlandsAudio implements AudioApi {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private musicBus: GainNode | null = null;
  private sfxBus: GainNode | null = null;
  private reverbSend: GainNode | null = null;
  private ambientInput: GainNode | null = null;
  private ambientFilter: BiquadFilterNode | null = null;

  private readonly layers = new Map<string, GainNode>();
  private readonly filters = new Map<string, BiquadFilterNode>();

  private noise: { white: AudioBuffer; pink: AudioBuffer; brown: AudioBuffer } | null = null;

  private readonly voices: SfxVoice[] = [];
  private readonly ambientVoices: SfxVoice[] = [];

  private masterVolume = 0.8;
  private musicVolume = 0.6;
  private sfxVolume = 0.85;
  private muted = false;
  private paused = false;
  private envPaused = false;
  private silent = false;

  /** 逻辑时钟：与 AudioContext 无关，用于随机事件的排期。 */
  private clock = 0;
  private nextCrackle = 0;
  private nextChirp = 0;
  private nextOwl = 0;

  private music: MusicEngine | null = null;
  private musicMode: MusicMode = 'none';
  private musicSeed = 20240101;

  private listener = {
    px: 0,
    py: 0,
    pz: 0,
    fx: 0,
    fy: 0,
    fz: -1,
    ux: 0,
    uy: 1,
    uz: 0,
  };

  /* ---------------- 生命周期 ---------------- */

  async init(): Promise<void> {
    if (!this.ctx) {
      const Ctor = getAudioContextConstructor();
      if (!Ctor) return;
      try {
        this.ctx = new Ctor();
      } catch {
        this.ctx = null;
        return;
      }
      this.build();
    }
    const ctx = this.ctx;
    if (!ctx || ctx.state !== 'suspended') return;
    // 被自动播放策略挡住时 resume() 可能一直挂着，不能无限等它。
    await Promise.race([
      ctx.resume().catch(() => undefined),
      new Promise<void>((resolve) => {
        window.setTimeout(resolve, 250);
      }),
    ]);
  }

  /** 建立总线、混响、噪声缓冲与常驻环境层。 */
  private build(): void {
    const ctx = this.ctx!;

    const master = ctx.createGain();
    master.gain.value = 0.0001;
    master.connect(ctx.destination);
    this.master = master;

    const musicBus = ctx.createGain();
    musicBus.gain.value = 0.0001;
    musicBus.connect(master);
    this.musicBus = musicBus;

    const sfxBus = ctx.createGain();
    sfxBus.gain.value = 0.0001;
    sfxBus.connect(master);
    this.sfxBus = sfxBus;

    // 程序化混响：噪声尾 + 早期反射抽头。
    const convolver = ctx.createConvolver();
    convolver.buffer = createImpulseResponse(ctx, 2.6, 2.8);
    const wet = ctx.createGain();
    wet.gain.value = 0.55;
    convolver.connect(wet);
    wet.connect(master);
    const send = ctx.createGain();
    send.gain.value = 0.7;
    send.connect(convolver);
    this.reverbSend = send;

    this.noise = {
      white: createNoiseBuffer(ctx, 'white', 6, 1337),
      pink: createNoiseBuffer(ctx, 'pink', 6, 7331),
      brown: createNoiseBuffer(ctx, 'brown', 6, 4242),
    };

    this.buildAmbient();
    this.applyListener();
    this.applyVolumes();
    this.silent = false;
    this.syncMaster(true);
    if (this.musicMode !== 'none') this.startMusic(this.musicMode, 1.2);
  }

  /** 连续环境层：常驻噪声源 + 滤波器 + 增益，全部复用。 */
  private buildAmbient(): void {
    const ctx = this.ctx!;
    const noise = this.noise!;

    const input = ctx.createGain();
    input.gain.value = 1;
    const muffle = ctx.createBiquadFilter();
    muffle.type = 'lowpass';
    muffle.frequency.value = 18000;
    muffle.Q.value = 0.4;
    const out = ctx.createGain();
    out.gain.value = 1;
    input.connect(muffle);
    muffle.connect(out);
    out.connect(this.sfxBus!);
    this.ambientInput = input;
    this.ambientFilter = muffle;

    // 风：低频体量 + 高频嘶响。
    this.addLayer('windLow', noise.white, 1, 'bandpass', 340, 0.7, 0.05, 170);
    this.addLayer('windHigh', noise.white, 0.83, 'highpass', 1100, 0.6, 0.11, 430);
    // 滑翔：更亮的一层，风声随速度张开。
    this.addLayer('glide', noise.white, 1.13, 'bandpass', 2200, 1.1, 0.09, 520);
    // 雨：高频沙沙 + 低频底噪。
    this.addLayer('rainHi', noise.white, 0.97, 'highpass', 3200, 0.7, 0.09, 900);
    this.addLayer('rainLow', noise.pink, 1.05, 'lowpass', 700, 0.8, 0.12, 260);
    // 河流 / 湖岸。
    this.addLayer('water', noise.pink, 0.9, 'bandpass', 850, 0.8, 0.09, 300);
    // 瀑布：低频轰鸣 + 高频水花。
    this.addLayer('fallLow', noise.brown, 0.8, 'lowpass', 190, 0.9, 0.06, 70);
    this.addLayer('fallHigh', noise.white, 1.05, 'bandpass', 2600, 0.6, 0.09, 700);
    // 火：呼呼的燃烧声。
    this.addLayer('fire', noise.pink, 1.12, 'lowpass', 800, 0.7, 0.12, 320);
  }

  private addLayer(
    name: string,
    buffer: AudioBuffer,
    rate: number,
    filterType: BiquadFilterType,
    freq: number,
    q: number,
    lfoHz: number,
    lfoDepth: number,
  ): void {
    const ctx = this.ctx!;
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.loop = true;
    source.playbackRate.value = rate;

    const filter = ctx.createBiquadFilter();
    filter.type = filterType;
    filter.frequency.value = freq;
    filter.Q.value = q;

    const gain = ctx.createGain();
    gain.gain.value = 0.0001;

    source.connect(filter);
    filter.connect(gain);
    gain.connect(this.ambientInput!);
    source.start(0, Math.random() * Math.max(0.01, buffer.duration - 0.05));

    if (lfoHz > 0) {
      // 极慢的 LFO 让噪声层有呼吸感，避免听起来像固定的循环。
      const lfo = ctx.createOscillator();
      lfo.type = 'sine';
      lfo.frequency.value = lfoHz;
      const depth = ctx.createGain();
      depth.gain.value = lfoDepth;
      lfo.connect(depth);
      depth.connect(filter.frequency);
      lfo.start();
    }

    this.layers.set(name, gain);
    this.filters.set(name, filter);
  }

  dispose(): void {
    this.music?.dispose();
    this.music = null;
    this.musicMode = 'none';

    for (const voice of this.voices) voice.collector.dispose();
    this.voices.length = 0;
    for (const voice of this.ambientVoices) voice.collector.dispose();
    this.ambientVoices.length = 0;

    this.layers.clear();
    this.filters.clear();

    this.master?.disconnect();
    this.musicBus?.disconnect();
    this.sfxBus?.disconnect();
    this.reverbSend?.disconnect();
    this.ambientInput?.disconnect();
    this.ambientFilter?.disconnect();

    const ctx = this.ctx;
    this.ctx = null;
    this.master = null;
    this.musicBus = null;
    this.sfxBus = null;
    this.reverbSend = null;
    this.ambientInput = null;
    this.ambientFilter = null;
    this.noise = null;

    if (ctx && ctx.state !== 'closed') {
      void ctx.close().catch(() => undefined);
    }
  }

  /* ---------------- 设置 ---------------- */

  setSettings(settings: Pick<GameSettings, 'masterVolume' | 'musicVolume' | 'sfxVolume' | 'muted'>): void {
    this.masterVolume = clamp01(settings.masterVolume);
    this.musicVolume = clamp01(settings.musicVolume);
    this.sfxVolume = clamp01(settings.sfxVolume);
    this.muted = settings.muted;
    this.applyVolumes();
    this.syncMaster(true);
  }

  private applyVolumes(): void {
    const ctx = this.ctx;
    if (!ctx) return;
    const now = ctx.currentTime;
    this.musicBus?.gain.setTargetAtTime(Math.max(0.0001, this.musicVolume), now, 0.1);
    this.sfxBus?.gain.setTargetAtTime(Math.max(0.0001, this.sfxVolume), now, 0.1);
  }

  /** 主音量：静音/暂停用淡出淡入，普通音量变化用指数逼近。 */
  private syncMaster(force: boolean): void {
    const ctx = this.ctx;
    const master = this.master;
    if (!ctx || !master) return;
    const now = ctx.currentTime;
    const wantSilent = this.muted || this.paused || this.envPaused;
    const target = wantSilent ? 0.0001 : Math.max(0.0001, this.masterVolume);

    if (wantSilent !== this.silent) {
      this.silent = wantSilent;
      master.gain.cancelScheduledValues(now);
      master.gain.setValueAtTime(master.gain.value, now);
      master.gain.linearRampToValueAtTime(target, now + (wantSilent ? 0.35 : 0.25));
    } else if (force) {
      master.gain.setTargetAtTime(target, now, 0.08);
    }
  }

  setPaused(paused: boolean): void {
    this.paused = paused;
    this.syncMaster(true);
  }

  setListener(px: number, py: number, pz: number, fx: number, fy: number, fz: number): void {
    const len = Math.hypot(fx, fy, fz);
    const nx = len > 1e-6 ? fx / len : 0;
    const ny = len > 1e-6 ? fy / len : 0;
    const nz = len > 1e-6 ? fz / len : -1;

    // 由前向向量推导上方向（右手系）：right = forward × worldUp，up = right × forward。
    const h = Math.hypot(nx, nz);
    let ux = 0;
    let uy = 1;
    let uz = 0;
    if (h > 1e-4) {
      ux = (-nx * ny) / h;
      uy = (nx * nx + nz * nz) / h;
      uz = (-nz * ny) / h;
    }

    this.listener = { px, py, pz, fx: nx, fy: ny, fz: nz, ux, uy, uz };
    this.applyListener();
  }

  private applyListener(): void {
    const ctx = this.ctx;
    if (!ctx) return;
    const listener = ctx.listener;
    const s = this.listener;
    if (typeof listener.positionX === 'undefined') {
      listener.setPosition(s.px, s.py, s.pz);
      listener.setOrientation(s.fx, s.fy, s.fz, s.ux, s.uy, s.uz);
      return;
    }
    const t = ctx.currentTime;
    listener.positionX.setTargetAtTime(s.px, t, 0.015);
    listener.positionY.setTargetAtTime(s.py, t, 0.015);
    listener.positionZ.setTargetAtTime(s.pz, t, 0.015);
    listener.forwardX.setTargetAtTime(s.fx, t, 0.015);
    listener.forwardY.setTargetAtTime(s.fy, t, 0.015);
    listener.forwardZ.setTargetAtTime(s.fz, t, 0.015);
    listener.upX.setTargetAtTime(s.ux, t, 0.015);
    listener.upY.setTargetAtTime(s.uy, t, 0.015);
    listener.upZ.setTargetAtTime(s.uz, t, 0.015);
  }

  /* ---------------- 每帧更新 ---------------- */

  update(dt: number, env: AudioEnv): void {
    const ctx = this.ctx;
    if (!ctx) return;
    this.clock += Number.isFinite(dt) ? Math.max(0, dt) : 0;
    this.envPaused = env.paused;
    this.syncMaster(false);

    const wind = clamp01(env.windStrength);
    this.setLayer('windLow', 0.05 + 0.2 * wind);
    this.setLayer('windHigh', 0.012 + 0.12 * wind * wind);
    this.setFilter('windLow', 240 + 430 * wind);
    this.setFilter('windHigh', 950 + 2200 * wind);

    // 滑翔风声：更亮的一层，随滑翔速度打开。
    const glide = env.gliding ? clamp01(env.glideSpeed / 45) : 0;
    this.setLayer('glide', 0.02 + 0.15 * glide);
    this.setFilter('glide', 1200 + 2900 * glide);

    const rain = clamp01(env.rain);
    this.setLayer('rainHi', 0.008 + 0.24 * rain);
    this.setLayer('rainLow', 0.004 + 0.12 * rain * rain);
    this.setFilter('rainHi', 2900 + 2300 * rain);

    const water = clamp01(env.waterNear);
    this.setLayer('water', 0.012 + 0.22 * water);
    this.setFilter('water', 620 + 620 * water);

    const fall = clamp01(env.waterfallNear);
    this.setLayer('fallLow', 0.28 * fall);
    this.setLayer('fallHigh', 0.18 * fall);
    this.setFilter('fallHigh', 2200 + 1300 * fall);

    const fire = clamp01(env.fireNear);
    this.setLayer('fire', 0.008 + 0.18 * fire);
    this.setFilter('fire', 620 + 720 * fire);

    // 泡在水里整体闷一点。
    const muffle = env.swimming ? 1500 : env.inWater ? 2200 : 18000;
    this.ambientFilter?.frequency.setTargetAtTime(muffle, ctx.currentTime, 0.25);

    this.scheduleAmbientEvents(env);
    this.pruneVoices(ctx.currentTime);
  }

  private setLayer(name: string, value: number, tc = 0.3): void {
    const gain = this.layers.get(name);
    const ctx = this.ctx;
    if (!gain || !ctx) return;
    gain.gain.setTargetAtTime(Math.max(0.0001, value), ctx.currentTime, tc);
  }

  private setFilter(name: string, freq: number, tc = 0.3): void {
    const filter = this.filters.get(name);
    const ctx = this.ctx;
    if (!filter || !ctx) return;
    filter.frequency.setTargetAtTime(Math.max(20, freq), ctx.currentTime, tc);
  }

  /** 随机事件：火焰噼啪、夜间虫鸣与远处的猫头鹰。 */
  private scheduleAmbientEvents(env: AudioEnv): void {
    const ctx = this.ctx;
    if (!ctx || ctx.state !== 'running') return;
    const now = this.clock;

    const fire = clamp01(env.fireNear);
    if (fire > 0.04) {
      if (now >= this.nextCrackle) {
        this.fireCrackle(fire);
        this.nextCrackle = now + 0.04 + Math.random() * (0.5 / (0.25 + fire));
      }
    } else {
      this.nextCrackle = now + 0.3;
    }

    const night = clamp01(env.night);
    if (night > 0.05) {
      if (now >= this.nextChirp) {
        this.cricketChirp(night);
        this.nextChirp = now + 0.8 + Math.random() * (3.0 / (0.3 + night));
      }
      if (night > 0.25 && now >= this.nextOwl) {
        this.owlHoot(night);
        this.nextOwl = now + 10 + Math.random() * 20;
      }
    } else {
      this.nextChirp = now + 1.5;
      this.nextOwl = now + 14;
    }
  }

  private fireCrackle(fire: number): void {
    const ctx = this.ctx!;
    const c = new VoiceCollector();
    const out = this.ambientInput!;
    const count = 1 + Math.floor(Math.random() * 2);
    for (let i = 0; i < count; i += 1) {
      playNoise(c, ctx, out, {
        buffer: this.noise!.white,
        rate: 1.2 + Math.random() * 1.4,
        peak: 0.06 + 0.22 * fire * Math.random(),
        attack: 0.001,
        decay: 0.02 + Math.random() * 0.06,
        filter: { type: 'bandpass', freq: 1200 + Math.random() * 2800, q: 4 },
        delay: i * 0.02,
      });
    }
    this.ambientVoices.push({ collector: c, endTime: ctx.currentTime + 0.5 });
  }

  private cricketChirp(night: number): void {
    const ctx = this.ctx!;
    const c = new VoiceCollector();
    const out = this.ambientInput!;
    const pulses = 3 + Math.floor(Math.random() * 3);
    const freq = 4100 + Math.random() * 900;
    for (let i = 0; i < pulses; i += 1) {
      playTone(c, ctx, out, {
        type: 'sine',
        freq,
        peak: 0.018 + 0.05 * night,
        attack: 0.003,
        decay: 0.022,
        delay: i * 0.038,
      });
    }
    this.ambientVoices.push({ collector: c, endTime: ctx.currentTime + 0.6 });
  }

  private owlHoot(night: number): void {
    const ctx = this.ctx!;
    const c = new VoiceCollector();
    const panner = ctx.createPanner();
    panner.panningModel = 'HRTF';
    panner.distanceModel = 'inverse';
    panner.refDistance = REF_DISTANCE;
    panner.maxDistance = MAX_DISTANCE;
    panner.rolloffFactor = 1;
    const angle = Math.random() * Math.PI * 2;
    const dist = 18 + Math.random() * 22;
    panner.positionX.value = Math.sin(angle) * dist;
    panner.positionY.value = 5 + Math.random() * 4;
    panner.positionZ.value = Math.cos(angle) * dist;
    panner.connect(this.ambientInput!);
    c.node(panner);

    const base = 350 + Math.random() * 70;
    for (let i = 0; i < 2; i += 1) {
      playTone(c, ctx, panner, {
        type: 'sine',
        freq: base,
        to: base * 0.88,
        peak: 0.04 + 0.07 * night,
        attack: 0.09,
        decay: 0.4,
        filter: { type: 'bandpass', freq: 750, q: 2.4 },
        delay: i * 0.85,
      });
    }
    this.ambientVoices.push({ collector: c, endTime: ctx.currentTime + 2.4 });
  }

  private pruneVoices(now: number): void {
    for (let i = this.voices.length - 1; i >= 0; i -= 1) {
      const voice = this.voices[i];
      if (voice.endTime <= now) {
        voice.collector.dispose();
        this.voices.splice(i, 1);
      }
    }
    for (let i = this.ambientVoices.length - 1; i >= 0; i -= 1) {
      const voice = this.ambientVoices[i];
      if (voice.endTime <= now) {
        voice.collector.dispose();
        this.ambientVoices.splice(i, 1);
      }
    }
  }

  /* ---------------- 一次性音效 ---------------- */

  play(name: SfxName, opts: SfxOptions = {}): void {
    const ctx = this.ctx;
    if (!ctx || ctx.state === 'closed') return;

    this.pruneVoices(ctx.currentTime);
    if (this.voices.length >= MAX_VOICES) {
      // 超过同时发声上限时丢弃最旧的一个。
      const oldest = this.voices.shift();
      oldest?.collector.dispose();
    }

    const collector = new VoiceCollector();
    const out = this.createOutput(collector, opts);
    const pitch = Math.max(0.25, Math.min(4, opts.pitch ?? 1));
    const duration = this.renderSfx(name, collector, ctx, out, pitch);
    this.voices.push({ collector, endTime: ctx.currentTime + duration + 0.2 });
  }

  private createOutput(c: VoiceCollector, opts: SfxOptions): SfxOut {
    const ctx = this.ctx!;
    const input = ctx.createGain();
    input.gain.value = Math.max(0, opts.gain ?? 1);
    c.node(input);

    const send = ctx.createGain();
    send.gain.value = 0;
    input.connect(send);
    send.connect(this.reverbSend!);
    c.node(send);

    const { x, y, z } = opts;
    if (x !== undefined && y !== undefined && z !== undefined) {
      // 空间化：HRTF 声像 + 距离衰减。
      const panner = ctx.createPanner();
      panner.panningModel = 'HRTF';
      panner.distanceModel = 'inverse';
      panner.refDistance = REF_DISTANCE;
      panner.maxDistance = MAX_DISTANCE;
      panner.rolloffFactor = 1;
      panner.positionX.value = x;
      panner.positionY.value = y;
      panner.positionZ.value = z;
      input.connect(panner);
      panner.connect(this.sfxBus!);
      c.node(panner);
    } else {
      input.connect(this.sfxBus!);
    }
    return { input, send };
  }

  /** 渲染单个音效，返回时长（秒）。 */
  private renderSfx(
    name: SfxName,
    c: VoiceCollector,
    ctx: AudioContext,
    out: SfxOut,
    pitch: number,
  ): number {
    const white = this.noise!.white;
    const pink = this.noise!.pink;
    const brown = this.noise!.brown;
    const T = (o: ToneOptions): void => {
      playTone(c, ctx, out.input, scaleTone(o, pitch));
    };
    const N = (o: NoiseOptions): void => {
      playNoise(c, ctx, out.input, scaleNoise(o, pitch));
    };

    switch (name) {
      case 'step-grass': {
        // 草：柔和的高频沙沙 + 一点叶片脆响。
        N({ buffer: white, peak: 0.3, attack: 0.005, decay: 0.13, filter: { type: 'bandpass', freq: 2100, q: 0.7 } });
        N({ buffer: white, rate: 1.4, peak: 0.1, attack: 0.002, decay: 0.06, filter: { type: 'highpass', freq: 5200 } });
        return 0.18;
      }
      case 'step-stone': {
        // 石：干脆的敲击 + 一点低频。
        N({ buffer: white, peak: 0.28, attack: 0.001, decay: 0.05, filter: { type: 'bandpass', freq: 950, q: 1.8 } });
        T({ type: 'sine', freq: 160, to: 90, peak: 0.2, attack: 0.002, decay: 0.08 });
        return 0.14;
      }
      case 'step-sand': {
        // 沙：没有硬瞬态的软沙沙声。
        N({ buffer: pink, peak: 0.24, attack: 0.016, decay: 0.16, filter: { type: 'lowpass', freq: 1500 } });
        N({ buffer: white, peak: 0.07, attack: 0.02, decay: 0.12, filter: { type: 'bandpass', freq: 2600, q: 0.6 } });
        return 0.22;
      }
      case 'step-wood': {
        // 木板：谐振的叩击声。
        N({ buffer: white, peak: 0.32, attack: 0.001, decay: 0.14, filter: { type: 'bandpass', freq: 430, q: 8 } });
        T({ type: 'triangle', freq: 140, to: 82, peak: 0.18, attack: 0.002, decay: 0.12 });
        return 0.22;
      }
      case 'jump': {
        T({ type: 'sine', freq: 190, to: 430, peak: 0.24, attack: 0.012, decay: 0.24 });
        N({ buffer: white, peak: 0.09, attack: 0.012, decay: 0.1, filter: { type: 'bandpass', freq: 1300, q: 0.8 } });
        return 0.32;
      }
      case 'land': {
        T({ type: 'sine', freq: 115, to: 46, peak: 0.4, attack: 0.004, decay: 0.3 });
        N({ buffer: pink, peak: 0.2, attack: 0.002, decay: 0.16, filter: { type: 'lowpass', freq: 520 } });
        return 0.4;
      }
      case 'swing': {
        // 挥剑破风：低频掠过 + 高频哨音。
        N({ buffer: white, peak: 0.28, attack: 0.02, decay: 0.28, filter: { type: 'bandpass', freq: 520, q: 1.1, to: 2600, toAt: 0.12 } });
        N({ buffer: white, peak: 0.11, attack: 0.03, decay: 0.24, filter: { type: 'bandpass', freq: 2600, q: 1.4, to: 700, toAt: 0.3 } });
        return 0.36;
      }
      case 'hit': {
        N({ buffer: white, peak: 0.32, attack: 0.001, decay: 0.045, filter: { type: 'highpass', freq: 2100 } });
        T({ type: 'square', freq: 195, peak: 0.18, attack: 0.002, decay: 0.16, filter: { type: 'bandpass', freq: 1250, q: 2.6 } });
        T({ type: 'square', freq: 292, peak: 0.09, attack: 0.002, decay: 0.1, filter: { type: 'bandpass', freq: 1900, q: 3 } });
        return 0.24;
      }
      case 'hurt': {
        T({ type: 'sawtooth', freq: 155, to: 88, peak: 0.28, attack: 0.005, decay: 0.3, filter: { type: 'lowpass', freq: 950, q: 1.2 } });
        N({ buffer: pink, peak: 0.15, attack: 0.004, decay: 0.16, filter: { type: 'bandpass', freq: 420, q: 0.9 } });
        return 0.4;
      }
      case 'enemy-hit': {
        N({ buffer: white, peak: 0.22, attack: 0.001, decay: 0.035, filter: { type: 'highpass', freq: 3000 } });
        T({ type: 'square', freq: 330, to: 240, peak: 0.16, attack: 0.002, decay: 0.09, filter: { type: 'bandpass', freq: 1600, q: 2.2 } });
        return 0.18;
      }
      case 'enemy-alert': {
        T({ type: 'sawtooth', freq: 210, to: 350, peak: 0.24, attack: 0.02, decay: 0.42, filter: { type: 'lowpass', freq: 1700, q: 1.4 } });
        T({ type: 'sawtooth', freq: 265, to: 310, peak: 0.16, attack: 0.03, decay: 0.36, filter: { type: 'lowpass', freq: 1500 }, delay: 0.2 });
        return 0.7;
      }
      case 'enemy-die': {
        T({ type: 'sawtooth', freq: 250, to: 68, peak: 0.26, attack: 0.01, decay: 0.85, filter: { type: 'lowpass', freq: 780, q: 1.1 } });
        N({ buffer: brown, peak: 0.15, attack: 0.02, decay: 0.7, filter: { type: 'lowpass', freq: 800 } });
        return 1.0;
      }
      case 'pickup': {
        T({ type: 'triangle', freq: 760, to: 1180, peak: 0.18, attack: 0.006, decay: 0.16 });
        T({ type: 'triangle', freq: 1180, peak: 0.12, attack: 0.006, decay: 0.2, delay: 0.09 });
        return 0.36;
      }
      case 'crystal': {
        // 晶石：清亮的琶音，带泛音与混响。
        const notes = [1046.5, 1318.5, 1568, 2093];
        notes.forEach((freq, i) => {
          T({ type: 'sine', freq, peak: 0.15, attack: 0.004, decay: 0.9, delay: i * 0.085 });
          T({ type: 'sine', freq: freq * 2, peak: 0.045, attack: 0.004, decay: 0.6, delay: i * 0.085 });
        });
        out.send.gain.value = 0.85;
        return 1.4;
      }
      case 'puzzle': {
        // 解谜成功：上行琶音 + 铺开的主和弦。
        const notes = [392, 493.9, 587.3, 784];
        notes.forEach((freq, i) => {
          T({ type: 'triangle', freq, peak: 0.14, attack: 0.008, decay: 0.7, delay: i * 0.075 });
        });
        T({ type: 'triangle', freq: 523.3, peak: 0.11, attack: 0.05, decay: 1.3, delay: 0.32 });
        T({ type: 'sine', freq: 261.6, peak: 0.09, attack: 0.06, decay: 1.4, delay: 0.32 });
        out.send.gain.value = 0.7;
        return 1.8;
      }
      case 'glider-open': {
        N({ buffer: white, peak: 0.28, attack: 0.05, decay: 0.45, filter: { type: 'bandpass', freq: 320, q: 0.8, to: 1900, toAt: 0.4 } });
        T({ type: 'sine', freq: 95, to: 70, peak: 0.13, attack: 0.03, decay: 0.4 });
        return 0.6;
      }
      case 'glider-close': {
        N({ buffer: white, peak: 0.22, attack: 0.02, decay: 0.3, filter: { type: 'bandpass', freq: 900, q: 0.9, to: 320, toAt: 0.3 } });
        N({ buffer: white, peak: 0.13, attack: 0.001, decay: 0.04, filter: { type: 'highpass', freq: 2600 } });
        return 0.45;
      }
      case 'chop': {
        N({ buffer: white, peak: 0.4, attack: 0.001, decay: 0.1, filter: { type: 'bandpass', freq: 700, q: 3.2 } });
        N({ buffer: white, peak: 0.15, attack: 0.001, decay: 0.05, filter: { type: 'highpass', freq: 3200 } });
        T({ type: 'triangle', freq: 96, to: 58, peak: 0.32, attack: 0.003, decay: 0.26 });
        return 0.36;
      }
      case 'tree-fall': {
        N({ buffer: white, peak: 0.18, attack: 0.001, decay: 0.22, filter: { type: 'highpass', freq: 2400 } });
        N({ buffer: white, peak: 0.28, attack: 0.06, decay: 1.5, filter: { type: 'bandpass', freq: 1200, q: 0.7, to: 280, toAt: 1.4 } });
        T({ type: 'sawtooth', freq: 72, to: 38, peak: 0.24, attack: 0.08, decay: 1.5, filter: { type: 'lowpass', freq: 320 }, delay: 0.85 });
        return 2.0;
      }
      case 'rock-impact': {
        N({ buffer: white, peak: 0.32, attack: 0.001, decay: 0.08, filter: { type: 'bandpass', freq: 2200, q: 1.4 } });
        N({ buffer: brown, peak: 0.38, attack: 0.004, decay: 0.5, filter: { type: 'lowpass', freq: 420 } });
        T({ type: 'sine', freq: 74, to: 34, peak: 0.42, attack: 0.004, decay: 0.6 });
        return 0.7;
      }
      case 'ignite': {
        N({ buffer: white, peak: 0.28, attack: 0.02, decay: 0.65, filter: { type: 'bandpass', freq: 420, q: 0.9, to: 2500, toAt: 0.5 } });
        for (let i = 0; i < 5; i += 1) {
          N({
            buffer: white,
            rate: 1.2 + Math.random(),
            peak: 0.08,
            attack: 0.001,
            decay: 0.04,
            filter: { type: 'bandpass', freq: 1600 + Math.random() * 2200, q: 5 },
            delay: 0.08 + i * 0.1,
          });
        }
        return 1.0;
      }
      case 'extinguish': {
        N({ buffer: white, peak: 0.24, attack: 0.012, decay: 0.5, filter: { type: 'bandpass', freq: 2400, q: 0.9, to: 320, toAt: 0.45 } });
        T({ type: 'sine', freq: 88, to: 55, peak: 0.11, attack: 0.01, decay: 0.3, filter: { type: 'lowpass', freq: 260 } });
        return 0.7;
      }
      case 'splash': {
        N({ buffer: white, peak: 0.38, attack: 0.005, decay: 0.42, filter: { type: 'lowpass', freq: 3200, to: 800, toAt: 0.4 } });
        for (let i = 0; i < 3; i += 1) {
          T({
            type: 'sine',
            freq: 2200 + Math.random() * 1600,
            peak: 0.06,
            attack: 0.002,
            decay: 0.09,
            delay: 0.08 + i * 0.09,
          });
        }
        return 0.6;
      }
      case 'swim': {
        N({ buffer: pink, peak: 0.22, attack: 0.08, decay: 0.5, filter: { type: 'bandpass', freq: 700, q: 0.9, to: 1100, toAt: 0.5 } });
        return 0.65;
      }
      case 'gate-open': {
        // 石门摩擦：低频石头 + 高频刮擦。
        N({ buffer: white, peak: 0.32, attack: 0.25, decay: 1.9, filter: { type: 'bandpass', freq: 220, q: 2.6, to: 360, toAt: 1.8 } });
        T({ type: 'sawtooth', freq: 48, to: 62, peak: 0.22, attack: 0.4, decay: 1.9, filter: { type: 'lowpass', freq: 210 } });
        N({ buffer: white, peak: 0.11, attack: 0.3, decay: 1.5, filter: { type: 'bandpass', freq: 950, q: 6, to: 700, toAt: 1.5 } });
        out.send.gain.value = 0.5;
        return 2.4;
      }
      case 'plate-on': {
        // 石板共鸣：非谐泛音 + 敲击瞬态。
        const partials = [523, 784, 1180];
        partials.forEach((freq, i) => {
          T({ type: 'sine', freq, peak: 0.16 / (i + 1), attack: 0.004, decay: 1.5 - i * 0.25 });
        });
        N({ buffer: white, peak: 0.09, attack: 0.001, decay: 0.05, filter: { type: 'highpass', freq: 4200 } });
        out.send.gain.value = 0.6;
        return 1.8;
      }
      case 'plate-off': {
        const partials = [523, 784, 1180];
        partials.forEach((freq, i) => {
          T({ type: 'sine', freq, peak: 0.1 / (i + 1), attack: 0.004, decay: 0.45 - i * 0.08 });
        });
        T({ type: 'sine', freq: 125, to: 80, peak: 0.2, attack: 0.003, decay: 0.2 });
        N({ buffer: white, peak: 0.07, attack: 0.001, decay: 0.04, filter: { type: 'highpass', freq: 3800 } });
        return 0.7;
      }
      case 'thunder': {
        N({ buffer: brown, peak: 0.5, attack: 0.15, decay: 3.0, filter: { type: 'lowpass', freq: 420, to: 70, toAt: 2.6 } });
        N({ buffer: brown, peak: 0.3, attack: 0.25, decay: 2.2, filter: { type: 'lowpass', freq: 260, to: 55, toAt: 2.0 }, delay: 0.55 });
        N({ buffer: white, peak: 0.14, attack: 0.002, decay: 0.14, filter: { type: 'highpass', freq: 1400 } });
        out.send.gain.value = 0.7;
        return 3.6;
      }
      case 'ui-click': {
        N({ buffer: white, peak: 0.14, attack: 0.001, decay: 0.02, filter: { type: 'highpass', freq: 3000 } });
        T({ type: 'square', freq: 1500, peak: 0.06, attack: 0.001, decay: 0.025 });
        return 0.06;
      }
      case 'ui-open': {
        N({ buffer: white, peak: 0.09, attack: 0.02, decay: 0.22, filter: { type: 'bandpass', freq: 700, q: 1.2, to: 2400, toAt: 0.2 } });
        T({ type: 'sine', freq: 660, to: 990, peak: 0.08, attack: 0.006, decay: 0.28 });
        return 0.36;
      }
      case 'death': {
        T({ type: 'sawtooth', freq: 220, to: 55, peak: 0.28, attack: 0.02, decay: 2.1, filter: { type: 'lowpass', freq: 900, q: 1.1 } });
        T({ type: 'sine', freq: 110, to: 52, peak: 0.18, attack: 0.05, decay: 2.3, delay: 0.12 });
        N({ buffer: brown, peak: 0.11, attack: 0.05, decay: 1.7, filter: { type: 'lowpass', freq: 520 } });
        out.send.gain.value = 0.7;
        return 2.6;
      }
      case 'temple': {
        // 神庙激活：宏大的持续和声 + 低频根基 + 钟音。
        const stack = [55, 82.4, 110, 164.8, 246.9, 329.6];
        stack.forEach((freq, i) => {
          T({
            type: i % 2 === 0 ? 'sawtooth' : 'sine',
            freq,
            peak: 0.12 / (1 + i * 0.35),
            attack: 0.7 + i * 0.15,
            decay: 3.8 - i * 0.25,
            filter: { type: 'lowpass', freq: 1400 - i * 120, q: 0.8 },
          });
        });
        T({ type: 'sine', freq: 660, peak: 0.06, attack: 0.02, decay: 3.2, delay: 0.35 });
        T({ type: 'sine', freq: 990, peak: 0.04, attack: 0.02, decay: 2.6, delay: 0.35 });
        out.send.gain.value = 0.85;
        return 5.0;
      }
      default:
        return 0.2;
    }
  }

  /* ---------------- 音乐 ---------------- */

  setMusic(mode: MusicMode): void {
    if (mode === this.musicMode) return;
    this.musicMode = mode;
    const ctx = this.ctx;
    if (!ctx) return;

    const old = this.music;
    if (mode === 'none') {
      this.music = null;
      if (old) this.fadeOutMusic(old, MUSIC_FADE.none);
      return;
    }

    this.startMusic(mode, MUSIC_FADE[mode]);
    if (old) this.fadeOutMusic(old, MUSIC_FADE[mode]);
  }

  private startMusic(mode: Exclude<MusicMode, 'none'>, fade: number): void {
    const ctx = this.ctx;
    if (!ctx || !this.musicBus) return;
    this.musicSeed = (this.musicSeed * 1664525 + 1013904223) >>> 0;
    const engine = new MusicEngine(ctx, mode, this.musicBus, this.musicSeed);
    const now = ctx.currentTime;
    engine.out.gain.setValueAtTime(0.0001, now);
    engine.out.gain.linearRampToValueAtTime(1, now + fade);
    this.music = engine;
  }

  private fadeOutMusic(engine: MusicEngine, fade: number): void {
    const ctx = this.ctx;
    if (!ctx) return;
    const now = ctx.currentTime;
    engine.out.gain.cancelScheduledValues(now);
    engine.out.gain.setValueAtTime(engine.out.gain.value, now);
    engine.out.gain.linearRampToValueAtTime(0.0001, now + fade);
    window.setTimeout(() => engine.dispose(), (fade + 0.2) * 1000);
  }
}

/** 创建音频引擎。 */
export function createAudio(): AudioApi {
  return new WildlandsAudio();
}
