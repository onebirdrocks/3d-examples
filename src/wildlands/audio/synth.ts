/**
 * 程序化合成辅助。
 *
 * 这里只负责「原料」：噪声缓冲、卷积脉冲响应、包络曲线与一次性音色模板。
 * 不加载任何音频文件，全部由 Web Audio API 实时生成。
 */

import { makeRng } from '../core/math';

/** 噪声类型。 */
export type NoiseKind = 'white' | 'pink' | 'brown';

/** MIDI 音高转频率（Hz）。 */
export function midiToFreq(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

/** 生成可循环复用的噪声缓冲，左右声道互不相关。 */
export function createNoiseBuffer(ctx: BaseAudioContext, kind: NoiseKind, seconds = 6, seed = 1337): AudioBuffer {
  const rate = ctx.sampleRate;
  const length = Math.max(1, Math.floor(rate * seconds));
  const buffer = ctx.createBuffer(2, length, rate);
  const rng = makeRng(seed);

  for (let channel = 0; channel < 2; channel += 1) {
    const data = buffer.getChannelData(channel);
    if (kind === 'white') {
      for (let i = 0; i < length; i += 1) data[i] = rng() * 2 - 1;
    } else if (kind === 'pink') {
      // Paul Kellet 的粉噪声近似：白噪声经多级一阶滤波后 -3dB/oct。
      let b0 = 0;
      let b1 = 0;
      let b2 = 0;
      let b3 = 0;
      let b4 = 0;
      let b5 = 0;
      let b6 = 0;
      for (let i = 0; i < length; i += 1) {
        const w = rng() * 2 - 1;
        b0 = 0.99886 * b0 + w * 0.0555179;
        b1 = 0.99332 * b1 + w * 0.0750759;
        b2 = 0.969 * b2 + w * 0.153852;
        b3 = 0.8665 * b3 + w * 0.3104856;
        b4 = 0.55 * b4 + w * 0.5329522;
        b5 = -0.7616 * b5 - w * 0.016898;
        data[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362) * 0.11;
        b6 = w * 0.115926;
      }
    } else {
      // 布朗（红）噪声：低频更重，用于轰鸣与低频底噪。
      let last = 0;
      for (let i = 0; i < length; i += 1) {
        const w = rng() * 2 - 1;
        last = (last + 0.02 * w) / 1.02;
        data[i] = last * 3.4;
      }
    }
  }
  return buffer;
}

/**
 * 生成卷积混响用的脉冲响应：早期反射抽头 + 指数衰减的噪声尾。
 * 左右声道抽头错开，避免立体声相位完全重合。
 */
export function createImpulseResponse(ctx: BaseAudioContext, seconds = 2.4, decay = 2.8): AudioBuffer {
  const rate = ctx.sampleRate;
  const length = Math.max(1, Math.floor(rate * seconds));
  const buffer = ctx.createBuffer(2, length, rate);
  const rng = makeRng(90210);
  const taps: readonly (readonly [number, number])[] = [
    [13, 0.5],
    [29, 0.38],
    [47, 0.28],
    [71, 0.2],
    [103, 0.13],
  ];

  for (let channel = 0; channel < 2; channel += 1) {
    const data = buffer.getChannelData(channel);
    for (let i = 0; i < length; i += 1) {
      const t = i / length;
      data[i] = (rng() * 2 - 1) * Math.pow(1 - t, decay) * 0.45;
    }
    for (const [delayMs, amp] of taps) {
      const index = Math.floor((delayMs / 1000) * rate) + channel * 19;
      if (index < length) data[index] += amp * (channel === 0 ? 1 : -1);
    }
  }
  return buffer;
}

/** 收集一次性音源用到的节点，便于统一停止与断开。 */
export class VoiceCollector {
  readonly sources: AudioScheduledSourceNode[] = [];
  readonly nodes: AudioNode[] = [];

  source(node: AudioScheduledSourceNode): void {
    this.sources.push(node);
  }

  node(node: AudioNode): void {
    this.nodes.push(node);
  }

  /** 停止所有音源并断开节点。 */
  dispose(): void {
    for (const source of this.sources) {
      try {
        source.stop();
      } catch {
        /* 已经停止 */
      }
      try {
        source.disconnect();
      } catch {
        /* 已经断开 */
      }
    }
    for (const node of this.nodes) {
      try {
        node.disconnect();
      } catch {
        /* 已经断开 */
      }
    }
    this.sources.length = 0;
    this.nodes.length = 0;
  }
}

/** 淡入淡出包络：快起、指数衰减。 */
export function envelope(
  param: AudioParam,
  t0: number,
  peak: number,
  attack: number,
  decay: number,
  floor = 0.0001,
): void {
  if (peak <= 0) {
    param.setValueAtTime(floor, t0);
    return;
  }
  const a = Math.max(0.0005, attack);
  const d = Math.max(0.001, decay);
  param.cancelScheduledValues(t0);
  param.setValueAtTime(floor, t0);
  param.linearRampToValueAtTime(peak, t0 + a);
  param.exponentialRampToValueAtTime(floor, t0 + a + d);
}

/** 振荡器音色参数。 */
export interface ToneOptions {
  type?: OscillatorType;
  freq: number;
  /** 频率滑移终点（Hz）。 */
  to?: number;
  attack?: number;
  decay?: number;
  peak: number;
  detune?: number;
  filter?: {
    type: BiquadFilterType;
    freq: number;
    q?: number;
    /** 滤波频率滑移终点（Hz）。 */
    to?: number;
    /** 滤波滑移完成时间（秒，相对起点）。 */
    toAt?: number;
  };
  /** 延迟多少秒再开始（相对当前时间）。 */
  delay?: number;
}

/** 噪声音色参数。 */
export interface NoiseOptions {
  buffer: AudioBuffer;
  /** 播放速率，>1 更快更亮。 */
  rate?: number;
  attack?: number;
  decay?: number;
  peak: number;
  filter?: {
    type: BiquadFilterType;
    freq: number;
    q?: number;
    to?: number;
    toAt?: number;
  };
  delay?: number;
}

/** 播放一个带包络的振荡器音色。 */
export function playTone(c: VoiceCollector, ctx: AudioContext, out: AudioNode, o: ToneOptions): void {
  const t0 = ctx.currentTime + (o.delay ?? 0);
  const attack = o.attack ?? 0.005;
  const decay = o.decay ?? 0.2;

  const osc = ctx.createOscillator();
  osc.type = o.type ?? 'sine';
  osc.frequency.setValueAtTime(Math.max(1, o.freq), t0);
  if (o.to !== undefined) {
    osc.frequency.exponentialRampToValueAtTime(Math.max(1, o.to), t0 + attack + decay);
  }
  if (o.detune) osc.detune.value = o.detune;

  const gain = ctx.createGain();
  envelope(gain.gain, t0, o.peak, attack, decay);

  let tail: AudioNode = osc;
  if (o.filter) {
    const filter = ctx.createBiquadFilter();
    filter.type = o.filter.type;
    filter.frequency.setValueAtTime(Math.max(20, o.filter.freq), t0);
    if (o.filter.q !== undefined) filter.Q.value = o.filter.q;
    if (o.filter.to !== undefined) {
      filter.frequency.exponentialRampToValueAtTime(
        Math.max(20, o.filter.to),
        t0 + (o.filter.toAt ?? attack + decay),
      );
    }
    osc.connect(filter);
    tail = filter;
    c.node(filter);
  }
  tail.connect(gain);
  gain.connect(out);
  c.source(osc);
  c.node(gain);

  osc.start(t0);
  osc.stop(t0 + attack + decay + 0.05);
}

/** 播放一段带包络的噪声（可选滤波扫频）。 */
export function playNoise(c: VoiceCollector, ctx: AudioContext, out: AudioNode, o: NoiseOptions): void {
  const t0 = ctx.currentTime + (o.delay ?? 0);
  const attack = o.attack ?? 0.004;
  const decay = o.decay ?? 0.15;

  const source = ctx.createBufferSource();
  source.buffer = o.buffer;
  source.loop = true;
  source.playbackRate.value = o.rate ?? 1;

  const gain = ctx.createGain();
  envelope(gain.gain, t0, o.peak, attack, decay);

  let tail: AudioNode = source;
  if (o.filter) {
    const filter = ctx.createBiquadFilter();
    filter.type = o.filter.type;
    filter.frequency.setValueAtTime(Math.max(20, o.filter.freq), t0);
    if (o.filter.q !== undefined) filter.Q.value = o.filter.q;
    if (o.filter.to !== undefined) {
      filter.frequency.exponentialRampToValueAtTime(
        Math.max(20, o.filter.to),
        t0 + (o.filter.toAt ?? attack + decay),
      );
    }
    source.connect(filter);
    tail = filter;
    c.node(filter);
  }
  tail.connect(gain);
  gain.connect(out);
  c.source(source);
  c.node(gain);

  // 随机起点让同一个噪声缓冲的多次触发不完全相同。
  const offset = Math.random() * Math.max(0.01, source.buffer.duration - 0.02);
  source.start(t0, offset);
  source.stop(t0 + attack + decay + 0.05);
}
