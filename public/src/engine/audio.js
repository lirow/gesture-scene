// ---------------- 音效（引擎层，WebAudio 现场合成） ----------------
// 不依赖任何音频素材：全部用振荡器 + 噪声 + 包络合成，避免多几个 MP3 拖大首屏。
//
// 浏览器自动播放策略：AudioContext 必须在**用户手势**之后才能出声，
// 所以调用方要在一次 click / keydown 里 unlock()，否则一直静音。
//
// 这一版加了三样东西（借自桌面那份 christmas-tree.html 的音频写法）：
//   1. 一条真的混响总线：噪声生成的脉冲响应（IR）送进 ConvolverNode。
//      只调 reverb 参数是「数字感」的根源，噪声 IR + 一阶低通才像房间。
//   2. 毡锤钢琴音色：三角波基音 + 正弦二次谐波 + 半频 sub，低通指数下坠。
//      比一颗正弦「叮」暖得多，颗粒感也更接近粒子本身。
//   3. 数据驱动的谱面 + rubato：音高/时值/力度写成表，演奏时加 ±26ms 的人为偏差。
//      机械等分的音符听起来像节拍器，偏一点才像有人在弹。

export class Sfx {
  constructor(opts = {}) {
    this.enabled = opts.enabled !== false;
    this.volume = opts.volume ?? 0.22;
    this.ctx = null;
    this.master = null;
    this._noise = null;
    this._bus = null;
  }

  /** 已经能出声了吗 */
  get ready() {
    return !!this.ctx && this.ctx.state === 'running';
  }

  /** 必须在一次用户交互里调用（浏览器策略），重复调用安全 */
  unlock() {
    if (!this.enabled) return;
    if (!this.ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) { this.enabled = false; return; }
      this.ctx = new AC();
      this.master = this.ctx.createGain();
      this.master.gain.value = this.volume;
      this.master.connect(this.ctx.destination);
      this._buildBus();
    }
    if (this.ctx.state === 'suspended') this.ctx.resume();
  }

  setEnabled(on) {
    this.enabled = !!on;
    if (this.master) this.master.gain.value = this.enabled ? this.volume : 0;
    if (this.enabled) this.unlock();
    return this.enabled;
  }

  /**
   * 干/湿两条支路：所有声音先进 _bus，再分到直达声和混响。
   * IR 用指数衰减的噪声，逐样本一阶低通（lp = lp*0.78 + n*0.22）——
   * 高频先被吸掉，尾音才是「房间」而不是「白噪声拖尾」。
   */
  _buildBus() {
    const ctx = this.ctx;
    const dur = 2.6;
    const len = Math.floor(ctx.sampleRate * dur);
    const ir = ctx.createBuffer(2, len, ctx.sampleRate);
    for (let c = 0; c < 2; c++) {
      const d = ir.getChannelData(c);
      let lp = 0;
      for (let i = 0; i < len; i++) {
        const t = i / len;
        const n = Math.random() * 2 - 1;
        lp = lp * 0.78 + n * 0.22;
        d[i] = lp * Math.pow(1 - t, 2.4);
      }
    }
    const conv = ctx.createConvolver();
    conv.buffer = ir;

    const wet = ctx.createGain();
    wet.gain.value = 0.40;
    const dry = ctx.createGain();
    dry.gain.value = 0.85;

    const bus = ctx.createGain();
    bus.connect(dry).connect(this.master);
    bus.connect(conv).connect(wet).connect(this.master);
    this._bus = bus;
  }

  /** 所有声音的入口：有总线走总线，没有（未初始化）就直连 master */
  get _in() {
    return this._bus || this.master;
  }

  _noiseBuffer() {
    if (this._noise) return this._noise;
    const ctx = this.ctx;
    const len = Math.floor(ctx.sampleRate * 2);
    const buf = ctx.createBuffer(1, len, ctx.sampleRate);
    const d = buf.getChannelData(0);
    for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
    this._noise = buf;
    return buf;
  }

  /** 正弦音，可做扫频。指数包络，短促不刺耳。 */
  _tone({ f0, f1 = f0, type = 'sine', dur = 0.35, peak = 0.3, delay = 0 }) {
    if (!this.ready) return;
    const ctx = this.ctx;
    const t = ctx.currentTime + delay;
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(f0, t);
    if (f1 !== f0) osc.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t + dur);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(peak, t + 0.012);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    osc.connect(g).connect(this._in);
    osc.start(t);
    osc.stop(t + dur + 0.03);
  }

  /** 噪声带通扫频，做"呼/咻"这类气声 */
  _noiseSweep({ f0, f1, q = 1.2, dur = 0.3, peak = 0.16, delay = 0 }) {
    if (!this.ready) return;
    const ctx = this.ctx;
    const t = ctx.currentTime + delay;
    const src = ctx.createBufferSource();
    src.buffer = this._noiseBuffer();
    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.Q.value = q;
    bp.frequency.setValueAtTime(f0, t);
    bp.frequency.exponentialRampToValueAtTime(Math.max(40, f1), t + dur);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(peak, t + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    src.connect(bp).connect(g).connect(this._in);
    src.start(t);
    src.stop(t + dur + 0.03);
  }

  /**
   * 毡锤（felt）音色：不是一颗纯音，是「基音 + 二次谐波 + 半频 sub」三条振荡叠出来的。
   * 关键在于那条低通：起始 2.4kHz、指数落到 500Hz，锤击的「毛毡感」全在这个下坠里。
   */
  _felt({ f, dur = 1.5, peak = 0.22, delay = 0 }) {
    if (!this.ready) return;
    const ctx = this.ctx;
    const t = ctx.currentTime + delay;

    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(peak, t + 0.010);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);

    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.Q.value = 0.6;
    lp.frequency.setValueAtTime(2400, t);
    lp.frequency.exponentialRampToValueAtTime(500, t + dur * 0.85);

    lp.connect(g).connect(this._in);

    const voices = [
      { type: 'triangle', mul: 1, gain: 1.00 },
      { type: 'sine', mul: 2, gain: 0.26 },
      { type: 'sine', mul: 0.5, gain: 0.30 },
    ];
    for (const v of voices) {
      const osc = ctx.createOscillator();
      const vg = ctx.createGain();
      vg.gain.value = v.gain;
      osc.type = v.type;
      // 极轻的失谐：完全整数倍会听起来像电子琴
      osc.frequency.setValueAtTime(f * v.mul * (1 + (Math.random() - 0.5) * 0.003), t);
      osc.connect(vg).connect(lp);
      osc.start(t);
      osc.stop(t + dur + 0.05);
    }
  }

  /** 抽到一张：一颗毡锤音 + 一颗高八度点缀，比原来的三颗正弦「叮」暖 */
  chime() {
    const base = 440 * Math.pow(2, (Math.random() < 0.5 ? 0 : 3) / 12);
    this._felt({ f: base, dur: 1.6, peak: 0.26 });
    this._felt({ f: base * 2, dur: 1.1, peak: 0.10, delay: 0.035 });
  }

  /** 展开(1) / 收拢(-1) */
  whoosh(dir = 1) {
    if (dir > 0) this._noiseSweep({ f0: 220, f1: 1500, q: 0.9, dur: 0.45, peak: 0.15 });
    else this._noiseSweep({ f0: 1300, f1: 170, q: 0.9, dur: 0.40, peak: 0.13 });
  }

  /** 甩出：短促的"咻" */
  swish() {
    this._noiseSweep({ f0: 1700, f1: 300, q: 2.4, dur: 0.22, peak: 0.20 });
  }

  /**
   * 一小段谱面（数据驱动 + rubato）。
   * notes: [半音偏移, 时值(拍)]，以 A4 为 0。
   * 每个音的落点加 ±26ms 的随机偏差、力度 ±12%，整体再按 0.94~1.06 的速率伸缩 ——
   * 这就是「像有人在弹」和「节拍器」的区别。
   */
  phrase(notes, { root = 440, bpm = 64, peak = 0.18 } = {}) {
    if (!this.ready || !notes?.length) return;
    const beat = 60 / bpm;
    const rubato = 0.94 + Math.random() * 0.12;
    let acc = 0;
    for (const [semi, beats] of notes) {
      const when = acc * beat * rubato + (Math.random() - 0.5) * 0.026;
      const vel = peak * (0.88 + Math.random() * 0.24);
      this._felt({
        f: root * Math.pow(2, semi / 12),
        dur: 1.1 + beats * beat * 0.6,
        peak: vel,
        delay: Math.max(0, when),
      });
      acc += beats;
    }
  }

  /** 展开时用：一句短小的上行，落在五声音阶上，不会跑调 */
  bloom() {
    this.phrase([[0, 0.5], [4, 0.5], [7, 0.5], [11, 1.0], [12, 1.6]], { peak: 0.15 });
  }
}
