// Alpine Traverse — procedural audio.
//
// Everything heard is synthesised with the Web Audio API: no sample files, no music, no speech.
//
//   wind      looping pink noise through four independently moving bands (body, whoosh, helmet hiss,
//             low buffeting), driven by a gust signal made of drifting slow swells, two random walks
//             and discrete random gusts. `state.wind` lowers and darkens the whole bed.
//   breath    one short voice per inhale / exhale: noise through moving formant filters with its own
//             randomly drawn envelope. Rate and depth follow `state.exertion`.
//   contacts  footsteps, axe, scrapes, rustle and clinks are rendered sample by sample in JS at the moment
//             of the event (a few hundred random grains each, so no two are alike) and played once.
//
// Usage:
//   const audio = new AudioEngine();
//   addEventListener('pointerdown', () => audio.start());                  // needs a user gesture; safe to repeat
//   audio.update(dt, { wind, exertion, sliding, tense, fade, moving });    // every rendered frame
//   audio.event({ type: 'foot', side: 1, comp: 0.2, rock: 0, len: 0.55 }); // at the contact
//
// state:
//   wind      0..1  exposure: 1 on the open crest, about 0.3 in the lee of the buttress
//   exertion  0..1  breathing rate and depth: about 16 breaths/min near 0.12, 34 at 1
//   sliding   0..1  normalised speed of the body sliding on snow
//   tense     0..1  arm stretched on the planted axe: occasional creaks above about 0.55
//   fade      0..1  screen fade to black; the whole mix follows it down
//   moving    bool  a step is in progress: faint movement of clothing
//
// events:
//   { type: 'foot', side: -1|1, comp: 0..1, rock: 0..1, len: metres, kick?: bool }
//   { type: 'axePlant', depth: metres }   { type: 'axeWithdraw' }   { type: 'scrape', intensity: 0..1 }
//   { type: 'strain' }   { type: 'slip' }   { type: 'arrest', speed: m/s }   { type: 'fall' }
//   { type: 'recovered' }   { type: 'reset' }   { type: 'complete' }
//
// Measured by tools/audio-test.mjs; audio-test.html is a bench for listening to each part.

const TAU = Math.PI * 2;
const rnd = Math.random;
const rr = (a, b) => a + (b - a) * rnd();
const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);
const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);
const lerp = (a, b, t) => a + (b - a) * t;
const smooth = (a, b, x) => { const t = clamp01((x - a) / (b - a)); return t * t * (3 - 2 * t); };
const gauss = () => (rnd() + rnd() + rnd() + rnd() - 2) * 1.732;
const num = (v, d) => (typeof v === 'number' && isFinite(v) ? v : d);
// BiquadFilterNode reads Q in decibels for low-pass and high-pass and as a plain ratio for band-pass.
// Everything in this file is written as a plain ratio (0.707 = no resonance).
const setQ = (node, q) => { node.Q.value = node.type === 'lowpass' || node.type === 'highpass' ? 20 * Math.log10(q) : q; };

// ---------------------------------------------------------------------------------------------
// Mix constants (calibrated by offline renders against the film's soundtrack levels).

const NOISE_RMS = 0.25;      // level every looping noise buffer is normalised to
const CONTROL_DT = 1 / 30;   // how often slow parameters are pushed to the audio thread
const LOOKAHEAD = 0.16;      // breath scheduling horizon, seconds
const MAX_VOICES = 28;

const LEVEL = {
  master: 1.0,
  wind: 0.82, breath: 1.6, foley: 1.0, slide: 1.0,
  body: 0.43, whoosh: 0.1, hiss: 0.19, buffet: 0.19,
  foot: 1.3, rustle: 0.4, clink: 0.5, axe: 0.9, scrape: 0.8, creak: 0.3, thud: 0.8,
};

// ---------------------------------------------------------------------------------------------
// Offline DSP used to render one-shot contact sounds into a scratch buffer.

function bqCoefs(type, f, q, sr) {
  const w = (TAU * clamp(f, 10, sr * 0.47)) / sr, c = Math.cos(w), al = Math.sin(w) / (2 * q);
  let b0, b1, b2;
  if (type === 'lp') { b1 = 1 - c; b0 = b2 = b1 / 2; }
  else if (type === 'hp') { b1 = -(1 + c); b0 = b2 = (1 + c) / 2; }
  else { b0 = al; b1 = 0; b2 = -al; }
  const a0 = 1 + al;
  return [b0 / a0, b1 / a0, b2 / a0, (-2 * c) / a0, (1 - al) / a0];
}

function bqRun(x, from, to, k) {
  const b0 = k[0], b1 = k[1], b2 = k[2], a1 = k[3], a2 = k[4];
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = from; i < to; i++) {
    const v = x[i], y = b0 * v + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1; x1 = v; y2 = y1; y1 = y; x[i] = y;
  }
}

class ContactSynth {
  constructor(sr) {
    this.sr = sr;
    this.max = Math.ceil(sr * 0.9);
    this.out = new Float32Array(this.max + 256);
    this.tmp = new Float32Array(this.max + 256);
    this.n = 0;
  }

  begin(seconds) {
    this.n = Math.min(this.max, Math.ceil(seconds * this.sr));
    this.out.fill(0, 0, this.n + 256);
  }

  // Short fade at the tail, soft ceiling on the peak. Returns the sample count.
  finish(gain = 1, ceiling = 0.95) {
    const out = this.out, n = this.n, f = Math.min(n, Math.floor(this.sr * 0.004));
    for (let i = 0; i < f; i++) out[n - 1 - i] *= i / f;
    let pk = 0;
    for (let i = 0; i < n; i++) { const a = out[i] < 0 ? -out[i] : out[i]; if (a > pk) pk = a; }
    const k = pk * gain > ceiling ? ceiling / pk : gain;
    if (k !== 1) for (let i = 0; i < n; i++) out[i] *= k;
    return n;
  }

  filt(type, f, q = 0.707, from = 0, to = this.n) { bqRun(this.out, from, to, bqCoefs(type, f, q, this.sr)); }

  // Many tiny decaying sinusoids at random times, pitches and strengths: brittle micro-fractures.
  grains(o) {
    const sr = this.sr, out = this.out, N = this.n;
    const skew = o.skew || 1, tilt = o.tilt || 1, lr = Math.log(o.fHi / o.fLo);
    for (let g = 0; g < o.n; g++) {
      const u = Math.pow(rnd(), skew);
      const n0 = Math.floor((o.t0 + u * o.dur) * sr);
      if (n0 >= N || n0 < 0) continue;
      let a = o.amp * (o.env ? o.env(u) : 1) * (0.15 + 0.85 * Math.pow(rnd(), 2.5));
      if (rnd() < 0.5) a = -a;
      const w = (TAU * o.fLo * Math.exp(lr * Math.pow(rnd(), tilt))) / sr;
      const tau = rr(o.tauLo, o.tauHi) * sr, k = Math.exp(-1 / tau);
      const len = Math.min(N - n0, Math.ceil(tau * 6));
      let ph = rnd() * TAU;
      for (let j = 0; j < len; j++) { out[n0 + j] += a * Math.sin(ph); ph += w; a *= k; }
    }
  }

  // Shaped noise through one band filter. `rough` chops the envelope into irregular spikes.
  noiseBurst(o) {
    const sr = this.sr, tmp = this.tmp, out = this.out;
    const a = Math.max(0, Math.floor(o.t0 * sr)), len = Math.min(this.n - a, Math.floor(o.dur * sr));
    if (len < 8) return;
    const atkN = Math.max(1, (o.atk === undefined ? 0.003 : o.atk) * sr), curve = o.curve === undefined ? 2 : o.curve;
    const rough = o.rough || 0, seg = 1 / Math.max(2, sr / (o.roughHz || 800));
    const env = o.env;
    let m0 = rnd(), m1 = rnd(), mp = 0;
    for (let i = 0; i < len; i++) {
      const u = i / len;
      let e = env ? env(u) : Math.min(1, i / atkN) * Math.pow(1 - u, curve);
      if (rough > 0) {
        mp += seg * (0.6 + 0.8 * m1);
        if (mp >= 1) { mp -= 1; m0 = m1; m1 = rnd(); m1 = m1 * m1 * m1 * 2.4; }
        e *= 1 - rough + rough * (m0 + (m1 - m0) * mp);
      }
      tmp[i] = (rnd() * 2 - 1) * e * o.amp;
    }
    bqRun(tmp, 0, len, bqCoefs(o.type || 'bp', o.f, o.q || 0.8, sr));
    if (o.hp) bqRun(tmp, 0, len, bqCoefs('hp', o.hp, 0.707, sr));
    if (o.lp) bqRun(tmp, 0, len, bqCoefs('lp', o.lp, 0.707, sr));
    const f = Math.min(len, 48);
    for (let i = 0; i < f; i++) tmp[len - 1 - i] *= i / f;
    for (let i = 0; i < len; i++) out[a + i] += tmp[i];
  }

  // Stick-slip: a jittered pulse train ringing a moving resonance. Squeaks and creaks.
  squeak(o) {
    const sr = this.sr, out = this.out;
    const a = Math.max(0, Math.floor(o.t0 * sr)), len = Math.min(this.n - a, Math.floor(o.dur * sr));
    if (len < 8) return;
    const jit = o.jitter === undefined ? 0.25 : o.jitter, r1 = o.rate1 === undefined ? o.rate : o.rate1;
    let y1 = 0, y2 = 0, next = 0, c1 = 0, c2 = 0, gn = 0;
    for (let i = 0; i < len; i++) {
      const u = i / len;
      if ((i & 15) === 0) {
        const f = o.f0 + (o.f1 - o.f0) * u, w = (TAU * f) / sr, r = Math.exp((-Math.PI * (f / o.q)) / sr);
        c1 = 2 * r * Math.cos(w); c2 = r * r; gn = Math.sin(w);
      }
      let x = 0;
      if (i >= next) {
        x = 0.55 + 0.45 * rnd();
        next = i + (sr / (o.rate + (r1 - o.rate) * u)) * (1 + jit * (rnd() * 2 - 1));
      }
      const y = x + c1 * y1 - c2 * y2;
      y2 = y1; y1 = y;
      out[a + i] += o.amp * Math.pow(Math.sin(Math.PI * u), 0.7) * y * gn;
    }
  }

  // A handful of inharmonic decaying partials: small steel hardware.
  partials(o) {
    const sr = this.sr, out = this.out, n0 = Math.max(0, Math.floor(o.t0 * sr));
    for (let p = 0; p < o.freqs.length; p++) {
      if (o.freqs[p] > sr * 0.45) continue;
      const w = (TAU * o.freqs[p]) / sr, tau = o.taus[p] * sr, k = Math.exp(-1 / tau);
      const len = Math.min(this.n - n0, Math.ceil(tau * 7));
      let a = o.amp * (o.amps ? o.amps[p] : 1), ph = rnd() * TAU;
      for (let j = 0; j < len; j++) { out[n0 + j] += a * Math.sin(ph) * (j < 6 ? j / 6 : 1); ph += w; a *= k; }
    }
  }

  // Low body of an impact: a fast downward sine sweep.
  thump(o) {
    const sr = this.sr, out = this.out, n0 = Math.max(0, Math.floor(o.t0 * sr));
    const len = Math.min(this.n - n0, Math.ceil(o.tau * sr * 7));
    const atk = (o.atk || 0.002) * sr, sw = (o.sweep || 0.02) * sr, tau = o.tau * sr;
    let ph = rnd() * TAU;
    for (let j = 0; j < len; j++) {
      const f = o.f1 + (o.f0 - o.f1) * Math.exp(-j / sw);
      ph += (TAU * f) / sr;
      out[n0 + j] += o.amp * (1 - Math.exp(-j / atk)) * Math.exp(-j / tau) * Math.sin(ph);
    }
  }

  // One crampon point (or the adze) touching rock: a hard, very short bright tick.
  tick(t0, amp) {
    const f = rr(3100, 5200);
    this.partials({
      t0, amp,
      freqs: [f, f * rr(1.35, 1.6), f * rr(1.9, 2.4), rr(1300, 2100)],
      taus: [rr(0.003, 0.007), rr(0.002, 0.005), rr(0.0012, 0.003), rr(0.002, 0.004)],
      amps: [1, 0.7, 0.45, 0.5],
    });
    this.noiseBurst({ t0, dur: rr(0.004, 0.009), amp: amp * 1.3, atk: 0.0002, curve: 2, f: rr(4500, 7000), q: 0.6 });
  }

  // --- composite sounds -------------------------------------------------------------------

  // Crampon set-down. comp 0 = fresh firm snow (full crunch, crumbling tail), 1 = an existing
  // compacted print (short, squeaky, quieter). rock > 0.5 adds steel-on-rock ticks.
  foot(o) {
    const comp = clamp01(num(o.comp, 0.3)), rock = clamp01(num(o.rock, 0)), kick = !!o.kick;
    const len = clamp(num(o.len, 0.5), 0, 1.2);
    const snow = 1 - 0.7 * smooth(0.35, 0.95, rock);
    const e = (kick ? 1.75 : 0.8 + 0.38 * Math.min(1, len / 0.7)) * lerp(1, 0.58, comp) * rr(0.86, 1.1);
    const main = lerp(0.155, 0.082, comp) * rr(0.88, 1.12) * (kick ? 0.85 : 1);
    const tail = lerp(0.15, 0.02, comp) * rr(0.7, 1.3);
    this.begin(main + tail + 0.13);
    const es = e * snow;

    // Points biting through the crust.
    this.grains({ t0: 0, dur: rr(0.008, 0.014), n: kick ? 20 : 12, fLo: 2200, fHi: 7600, tauLo: 0.00025, tauHi: 0.0009, amp: 0.5 * es * (1 - 0.45 * comp) });
    // The crunch: grain density and strength fall away through the set-down.
    this.grains({
      t0: 0.004, dur: main, n: Math.round(lerp(120, 46, comp) * rr(0.85, 1.15)), skew: 1.5,
      fLo: lerp(1100, 1700, comp), fHi: lerp(6600, 5200, comp), tilt: 1.35, tauLo: 0.0003, tauHi: lerp(0.0022, 0.0011, comp),
      amp: 0.42 * es, env: (u) => Math.pow(1 - u, 1.2) * Math.min(1, 0.35 + u * 14),
    });
    // Compaction noise under the sole.
    this.noiseBurst({
      t0: 0.002, dur: main * 1.1, amp: 1.5 * es, atk: 0.005, curve: 2.2, rough: 0.8, roughHz: rr(500, 1100),
      f: lerp(2100, 2900, comp) * rr(0.85, 1.15), q: lerp(0.8, 1.3, comp),
    });
    // Weight rolling forward onto the front points.
    if (!kick && rnd() < 0.75) {
      const t2 = main * rr(0.55, 0.9), d2 = rr(0.03, 0.06), k2 = rr(0.3, 0.7) * (1 - 0.5 * comp);
      this.grains({ t0: t2, dur: d2, n: Math.round(26 * k2 + 6), skew: 1.3, fLo: 1300, fHi: 6200, tauLo: 0.0003, tauHi: 0.0016, amp: 0.4 * es * k2, env: (u) => 1 - 0.7 * u });
      this.noiseBurst({ t0: t2, dur: d2 * 1.3, amp: 1.1 * es * k2, atk: 0.004, curve: 2, rough: 0.8, roughHz: rr(600, 1200), f: rr(2300, 3300), q: 0.9 });
    }
    // Loose crust crumbling into the print afterwards.
    const nTail = Math.round(lerp(36, 3, comp) * rr(0.6, 1.3));
    if (nTail > 0) this.grains({ t0: main * 0.7, dur: tail + main * 0.3, n: nTail, skew: 1.3, fLo: 1300, fHi: 5600, tauLo: 0.0004, tauHi: 0.002, amp: 0.2 * es, env: (u) => 1 - 0.8 * u });
    // Packed snow squeaks under load.
    if (comp > 0.3) {
      const f0 = rr(1700, 2600);
      this.squeak({ t0: rr(0.01, 0.03), dur: rr(0.04, 0.08), f0, f1: f0 * rr(1.05, 1.3), rate: rr(230, 420), rate1: rr(260, 520), jitter: 0.22, q: rr(6, 11), amp: 0.55 * es * smooth(0.3, 1, comp) });
    }
    this.filt('hp', 850, 0.7);
    this.filt('lp', 7000, 0.7);

    // Body of the step: dull and short, the snow is hard.
    const body = e * (0.55 + 0.45 * (1 - comp)) * (kick ? 1.5 : 1);
    this.thump({ t0: 0.003, f0: rr(140, 205) * (kick ? 1.15 : 1), f1: rr(58, 90), sweep: rr(0.014, 0.026), tau: rr(0.018, 0.038), amp: 0.32 * body });
    this.noiseBurst({ t0: 0, dur: rr(0.04, 0.06), amp: 1.5 * body, atk: 0.002, curve: 2, rough: 0.3, f: rr(300, 520), q: 1.0 });

    if (rock > 0.5) {
      const k = (rock - 0.5) * 2, nT = 1 + (rnd() < 0.65 ? 1 : 0) + (rnd() < 0.35 * k ? 1 : 0);
      for (let i = 0; i < nT; i++) this.tick(i === 0 ? rr(0, 0.004) : rr(0.008, 0.07), (0.3 + 0.4 * k) * rr(0.5, 1) * (i === 0 ? 1 : 0.7));
      this.noiseBurst({ t0: rr(0.004, 0.02), dur: rr(0.02, 0.05), amp: 0.5 * k, atk: 0.002, curve: 1.5, rough: 0.9, roughHz: rr(300, 700), f: rr(4200, 6500), q: 1.6 });
    }
    return this.finish(0.42);
  }

  // Shell fabric moving: soft bumps of high, slightly gritty noise.
  rustle(k = 1, dur = rr(0.05, 0.11)) {
    this.begin(dur + 0.02);
    const bumps = 1 + (rnd() < 0.7 ? 1 : 0) + (rnd() < 0.3 ? 1 : 0);
    for (let b = 0; b < bumps; b++) {
      const d = dur * rr(0.4, 0.75), t0 = (dur - d) * rnd();
      this.noiseBurst({
        t0, dur: d, amp: k * rr(0.5, 1), rough: rr(0.35, 0.7), roughHz: rr(1400, 3200),
        env: (u) => Math.pow(Math.sin(Math.PI * u), 1.4), f: rr(3400, 5200), q: 0.45, hp: 2000, lp: 9000,
      });
    }
    return this.finish(0.6);
  }

  // Faint ring of loose hardware: a crampon strap ring, the axe leash clip.
  clink() {
    const f = rr(2600, 4300), d = rr(0.014, 0.04);
    this.begin(d * 5 + 0.03);
    this.partials({ t0: 0, amp: 0.5, freqs: [f, f * rr(1.46, 1.63), f * rr(2.25, 2.8), f * rr(3.3, 3.9)], taus: [d, d * 0.7, d * 0.45, d * 0.25], amps: [1, 0.75, 0.5, 0.3] });
    this.noiseBurst({ t0: 0, dur: 0.004, amp: 0.5, atk: 0.0002, curve: 2, f: rr(5000, 7500), q: 0.7 });
    if (rnd() < 0.4) this.partials({ t0: rr(0.012, 0.03), amp: 0.22, freqs: [f * rr(0.97, 1.03), f * 1.55], taus: [d * 0.6, d * 0.4], amps: [1, 0.6] });
    return this.finish(0.5);
  }

  // Spike driven into firm snow: "tchk", then the snow grips the shaft with a tiny squeak.
  axePlant(o) {
    const d = clamp01(num(o.depth, 0.1) / 0.22);
    const e = (0.55 + 0.6 * d) * rr(0.9, 1.1);
    const ch = 0.03 + 0.04 * d, sq = rr(0.07, 0.12);
    this.begin(sq + 0.13);
    this.noiseBurst({ t0: 0, dur: 0.004, amp: 1.4 * e, atk: 0.0002, curve: 1.5, f: 5200, q: 0.5 });
    this.grains({ t0: 0, dur: 0.006, n: 10, fLo: 2800, fHi: 8500, tauLo: 0.0002, tauHi: 0.0007, amp: 0.55 * e });
    this.grains({ t0: 0.003, dur: ch, n: Math.round(40 + 50 * d), skew: 1.4, fLo: 1900, fHi: 7600, tauLo: 0.00025, tauHi: 0.0011, amp: 0.4 * e, env: (u) => 1 - 0.85 * u });
    this.noiseBurst({ t0: 0.002, dur: ch * 1.25, amp: 1.5 * e, atk: 0.002, curve: 2.5, rough: 0.7, roughHz: 1400, f: rr(3300, 4300), q: 0.7 });
    this.filt('hp', 1200, 0.7);
    this.filt('lp', 7500, 0.7);
    this.thump({ t0: 0.002, f0: lerp(330, 260, d), f1: lerp(170, 120, d), sweep: 0.012, tau: 0.012 + 0.012 * d, amp: 0.32 * e * (0.5 + 0.5 * d) });
    this.partials({ t0: 0.001, amp: 0.035 * e, freqs: [rr(2900, 3400), rr(4700, 5600), rr(7000, 8200)], taus: [0.035, 0.022, 0.012], amps: [1, 0.6, 0.4] });
    const f0 = rr(1900, 2700);
    this.squeak({ t0: sq, dur: rr(0.035, 0.07), f0, f1: f0 * rr(0.85, 1.2), rate: rr(260, 480), rate1: rr(200, 420), jitter: 0.3, q: rr(5, 9), amp: 0.16 * e });
    return this.finish(0.42);
  }

  // Shaft drawn back out: a short soft squeak and a breath of loose snow.
  axeWithdraw() {
    const d = rr(0.06, 0.11);
    this.begin(d + 0.08);
    const f0 = rr(1500, 2200);
    this.squeak({ t0: 0.004, dur: d, f0, f1: f0 * rr(1.15, 1.5), rate: rr(180, 300), rate1: rr(320, 520), jitter: 0.3, q: rr(4, 7), amp: 0.3 });
    this.noiseBurst({ t0: d * 0.3, dur: d * 0.9 + 0.03, amp: 0.7, rough: 0.5, roughHz: 900, env: (u) => Math.pow(Math.sin(Math.PI * u), 1.2), f: rr(3200, 4600), q: 0.6 });
    this.grains({ t0: d * 0.5, dur: d * 0.6, n: 7, fLo: 2000, fHi: 6000, tauLo: 0.0003, tauHi: 0.001, amp: 0.1 });
    return this.finish(0.5);
  }

  // Steel dragged over rock: gritty chatter exciting the ringing modes of the head.
  scrape(o) {
    const k = clamp01(num(o.intensity, 0.6)), sr = this.sr, out = this.out, tmp = this.tmp;
    const dur = (0.1 + 0.28 * k) * rr(0.8, 1.2), ring = 0.1 + 0.13 * k;
    this.begin(dur + ring + 0.03);
    const N = this.n, len = Math.min(N, Math.floor(dur * sr));
    const chat = rr(90, 260), pkPos = rr(0.1, 0.35);
    let m0 = 0, m1 = rnd(), mp = 0;
    for (let i = 0; i < N; i++) {
      if (i >= len) { tmp[i] = 0; continue; }
      const u = i / len;
      mp += (chat / sr) * (0.5 + m1);
      if (mp >= 1) { mp -= 1; m0 = m1; m1 = Math.pow(rnd(), 2.2) * 1.8; }
      const e = (u < pkPos ? Math.pow(u / pkPos, 0.5) : Math.pow(1 - (u - pkPos) / (1 - pkPos), 0.8)) * (0.15 + 0.85 * (m0 + (m1 - m0) * mp));
      tmp[i] = (rnd() * 2 - 1) * e;
    }
    for (let i = 0; i < N; i++) out[i] = tmp[i] * 0.6;
    this.filt('hp', 2400, 0.7);
    const base = rr(1900, 2500), ratios = [1, rr(1.48, 1.72), rr(2.2, 2.6), rr(3.0, 3.5), rr(3.9, 4.5)];
    for (let m = 0; m < ratios.length; m++) {
      const f = base * ratios[m];
      if (f > sr * 0.45) continue;
      const w = (TAU * f) / sr, r = Math.exp(-1 / ((ring * rr(0.1, 0.26) / (1 + m * 0.5)) * sr));
      const c1 = 2 * r * Math.cos(w), c2 = r * r, g = 2 * Math.sin(w) * Math.sqrt(1 - r) * (0.7 / (1 + m * 0.35));
      let y1 = 0, y2 = 0;
      for (let i = 0; i < N; i++) { const y = tmp[i] + c1 * y1 - c2 * y2; y2 = y1; y1 = y; out[i] += y * g; }
    }
    this.filt('hp', 1000, 0.7);
    this.grains({ t0: 0, dur, n: Math.round(20 + 50 * k), skew: 1.2, fLo: 2600, fHi: 9500, tauLo: 0.0002, tauHi: 0.0009, amp: 0.5, env: (u) => 1 - 0.6 * u });
    this.tick(0, 0.5);
    return this.finish(0.45 * (0.2 + 0.8 * k));
  }

  // Shell fabric and leash webbing taking load: slow irregular stick-slip, low in level.
  creak() {
    const d = rr(0.12, 0.26);
    this.begin(d + 0.06);
    const f0 = rr(700, 1300);
    this.squeak({ t0: 0.005, dur: d, f0, f1: f0 * rr(0.9, 1.25), rate: rr(38, 70), rate1: rr(70, 140), jitter: 0.45, q: rr(2.5, 4), amp: 0.5 });
    this.noiseBurst({ t0: 0, dur: d, amp: 0.5, rough: 0.6, roughHz: 1800, env: (u) => Math.pow(Math.sin(Math.PI * u), 1.3), f: rr(3200, 4800), q: 0.5, hp: 1800 });
    return this.finish(0.8);
  }

  // Body and axe taking the weight at the end of a slide.
  thud(s) {
    this.begin(0.42);
    this.thump({ t0: 0, f0: rr(120, 150), f1: rr(44, 56), sweep: 0.03, tau: 0.05 + 0.03 * s, amp: 0.75, atk: 0.003 });
    this.noiseBurst({ t0: 0, dur: 0.13, amp: 2.2, atk: 0.003, curve: 2, rough: 0.3, f: rr(200, 300), q: 0.8 });
    this.grains({ t0: 0.002, dur: 0.14, n: 90, skew: 1.5, fLo: 1100, fHi: 6500, tauLo: 0.0003, tauHi: 0.002, amp: 0.36, env: (u) => Math.pow(1 - u, 1.1) });
    this.noiseBurst({ t0: 0, dur: 0.16, amp: 1.5, atk: 0.004, curve: 2, rough: 0.8, roughHz: 700, f: rr(2200, 3000), q: 0.8 });
    this.grains({ t0: 0.1, dur: 0.22, n: 26, skew: 1.3, fLo: 1300, fHi: 5600, tauLo: 0.0004, tauHi: 0.002, amp: 0.16, env: (u) => 1 - 0.8 * u });
    return this.finish(0.5);
  }

  // Points skating off the surface as the feet go.
  scrabble() {
    const d = rr(0.2, 0.3);
    this.begin(d + 0.05);
    this.noiseBurst({ t0: 0, dur: d, amp: 1.6, rough: 0.92, roughHz: rr(70, 140), env: (u) => Math.pow(Math.sin(Math.PI * Math.pow(u, 0.6)), 1.2), f: rr(2000, 2800), q: 0.6 });
    this.grains({ t0: 0, dur: d, n: 70, skew: 1.1, fLo: 1400, fHi: 7000, tauLo: 0.0003, tauHi: 0.0015, amp: 0.3, env: (u) => 1 - 0.6 * u });
    this.filt('hp', 900, 0.7);
    return this.finish(0.4);
  }
}

// ---------------------------------------------------------------------------------------------
// Looping noise sources.

function makeNoise(ctx, seconds, channels, pink) {
  const sr = ctx.sampleRate, n = Math.floor(seconds * sr), x = Math.floor(0.3 * sr);
  const buf = ctx.createBuffer(channels, n, sr), d = new Float32Array(n + x);
  for (let c = 0; c < channels; c++) {
    if (pink) {
      // Paul Kellet's pink filter.
      let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
      for (let i = -4096; i < n + x; i++) {
        const w = rnd() * 2 - 1;
        b0 = 0.99886 * b0 + w * 0.0555179; b1 = 0.99332 * b1 + w * 0.0750759; b2 = 0.969 * b2 + w * 0.153852;
        b3 = 0.8665 * b3 + w * 0.3104856; b4 = 0.55 * b4 + w * 0.5329522; b5 = -0.7616 * b5 - w * 0.016898;
        if (i >= 0) d[i] = b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362;
        b6 = w * 0.115926;
      }
    } else {
      for (let i = 0; i < n + x; i++) d[i] = rnd() * 2 - 1;
    }
    // Fold the overrun back into the head so the loop point is continuous.
    for (let i = 0; i < x; i++) { const t = (i / x) * Math.PI * 0.5; d[i] = d[i] * Math.sin(t) + d[n + i] * Math.cos(t); }
    let s = 0;
    for (let i = 0; i < n; i++) s += d[i] * d[i];
    const k = NOISE_RMS / Math.sqrt(s / n + 1e-12);
    for (let i = 0; i < n; i++) d[i] *= k;
    buf.copyToChannel(d.subarray(0, n), c);
  }
  return buf;
}

// Transparent below `knee`, then bending towards `ceil`. A full-scale input lands at 0.85 (-1.4 dBFS)
// and the node clamps anything beyond that, so nothing leaves the engine above it.
function softClipCurve(knee = 0.6, ceil = 0.88, n = 2049) {
  const c = new Float32Array(n), span = ceil - knee;
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * 2 - 1, a = Math.abs(x);
    c[i] = Math.sign(x) * (a <= knee ? a : knee + span * Math.tanh((a - knee) / span));
  }
  return c;
}

// Per-breath amplitude envelope. Starts and ends at zero.
function breathCurve(peak, pk, up, down, n = 48) {
  const c = new Float32Array(n);
  const k1 = rr(1.2, 2.6), k2 = rr(3, 5.5), p1 = rnd() * TAU, p2 = rnd() * TAU;
  for (let i = 1; i < n - 1; i++) {
    const u = i / (n - 1);
    const e = u < pk ? Math.pow(u / pk, up) : Math.pow((1 - u) / (1 - pk), down);
    c[i] = peak * e * (1 + 0.11 * Math.sin(TAU * k1 * u + p1) + 0.06 * Math.sin(TAU * k2 * u + p2));
  }
  return c;
}

// ---------------------------------------------------------------------------------------------

export class AudioEngine {
  /**
   * @param {object} [opts]
   * @param {BaseAudioContext} [opts.context]  use this context (e.g. an OfflineAudioContext) instead of creating one
   * @param {boolean} [opts.manualClock]       advance time by update(dt) instead of context.currentTime, so a whole
   *                                           timeline can be scheduled on an OfflineAudioContext before rendering
   * @param {number} [opts.volume=1]           master level
   * @param {object} [opts.mix]                per-bus multipliers { wind, breath, foley, slide }
   * @param {boolean} [opts.muted]
   * @param {boolean} [opts.debug]             keep a log of scheduled breaths in `debugLog`
   */
  constructor(opts = {}) {
    this.ctx = opts.context || null;
    this._ownCtx = false;
    this._offline = false;
    this._manual = !!opts.manualClock;
    this._simT = 0;
    this._built = false;
    this._muted = !!opts.muted;
    this._volume = num(opts.volume, 1);
    this._mix = Object.assign({ wind: 1, breath: 1, foley: 1, slide: 1 }, opts.mix);
    this._state = { wind: 1, exertion: 0.12, sliding: 0, tense: 0, fade: 0, moving: false };
    this.debugLog = opts.debug ? [] : null;
    this._warned = false;
    this._voices = 0;
    this._acc = 0;
  }

  /** Create or resume the AudioContext and build the graph. Idempotent; call it from any user gesture. */
  async start() {
    try {
      if (!this.ctx) {
        const AC = globalThis.AudioContext || globalThis.webkitAudioContext;
        if (!AC) return false;
        this.ctx = new AC({ latencyHint: 'interactive' });
        this._ownCtx = true;
      }
      if (!this._built) this._build();
      const ctx = this.ctx;
      if (!this._offline && ctx.state !== 'running' && ctx.state !== 'closed' && ctx.resume) {
        // Without a user gesture resume() can stay pending indefinitely; never hang the caller on it.
        await Promise.race([ctx.resume(), new Promise((r) => setTimeout(r, 250))]);
      }
    } catch (err) {
      this._warn('start failed', err);
    }
    return this.running;
  }

  /** True once the graph exists and the context is producing audio. */
  get running() {
    return this._built && (this._offline || this.ctx.state === 'running');
  }

  setMuted(m) {
    this._muted = !!m;
    if (this._built) this._mute.gain.setTargetAtTime(this._muted ? 0 : 1, this._now(), 0.015);
  }

  get muted() { return this._muted; }

  /** Master level, 1 = as mixed. Takes effect on the next update(). */
  setVolume(v) { this._volume = clamp(num(v, 1), 0, 4); }

  /** Number of one-shot voices currently alive (for leak checks). */
  get activeVoices() { return this._voices; }

  /** Stop everything and release the context if this engine created it. */
  dispose() {
    if (!this._built) return;
    this._built = false;
    for (const s of this._sources) { try { s.stop(); } catch (_) { /* already stopped */ } s.disconnect(); }
    try { this._mute.disconnect(); } catch (_) { /* ignore */ }
    if (this._ownCtx && this.ctx.close) this.ctx.close().catch(() => {});
    if (this._ownCtx) this.ctx = null;
  }

  // -------------------------------------------------------------------------------------------
  // Per-frame control.

  update(dt, state) {
    const s = this._state;
    if (state) {
      if (typeof state.wind === 'number') s.wind = clamp01(state.wind);
      if (typeof state.exertion === 'number') s.exertion = clamp01(state.exertion);
      if (typeof state.sliding === 'number') s.sliding = clamp01(state.sliding);
      if (typeof state.tense === 'number') s.tense = clamp01(state.tense);
      if (typeof state.fade === 'number') s.fade = clamp01(state.fade);
      if (state.moving !== undefined) s.moving = !!state.moving;
    }
    if (!this._built) return;
    if (!(dt > 0)) dt = 0;
    if (this._manual) this._simT += dt;
    else if (this.ctx.state !== 'running' && !this._offline) return;
    this._acc += dt;
    if (this._acc < CONTROL_DT) return;
    const cdt = Math.min(this._acc, 0.25);
    this._acc = 0;
    try { this._control(this._now(), cdt); } catch (err) { this._warn('update failed', err); }
  }

  _control(now, dt) {
    const s = this._state, k = (tau) => 1 - Math.exp(-dt / tau);

    // Smoothed game state.
    this._wExp += (s.wind - this._wExp) * k(0.55);
    const exT = now < this._settleUntil ? Math.min(s.exertion, 0.06) : s.exertion;
    this._ex += (exT - this._ex) * k(exT > this._ex ? 1.6 : 3.2);
    this._slide += (s.sliding - this._slide) * k(0.07);
    this._move += ((s.moving ? 1 : 0) - this._move) * k(0.14);

    // --- wind ---
    const w = this._wExp, g = this._gust(dt);
    const amp = w, dark = 0.3 + 0.7 * w;
    const P = this._wind, T = 0.11;
    P.bodyG.gain.setTargetAtTime(LEVEL.body * (0.42 + 0.58 * g) * amp, now, T);
    P.bodyLP.frequency.setTargetAtTime((420 + 900 * g) * dark, now, T);
    P.whG.gain.setTargetAtTime(LEVEL.whoosh * Math.pow(g, 1.6) * amp, now, T);
    P.whBP.frequency.setTargetAtTime((300 + 380 * g) * (0.55 + 0.45 * w), now, T);
    P.hsG.gain.setTargetAtTime(LEVEL.hiss * Math.pow(g, 1.7) * Math.pow(w, 2.2), now, T);
    P.bfG.gain.setTargetAtTime(LEVEL.buffet * (0.3 + 0.7 * Math.pow(g, 1.5)) * Math.pow(w, 1.4), now, T);
    const G = this._g;
    G.pan += -G.pan * dt / 2.5 + 0.22 * Math.sqrt(dt) * gauss();
    P.pan.pan.setTargetAtTime(clamp(G.pan, -0.45, 0.45), now, 0.3);

    // Fall: the swell peaks, then the world drops away to a muffled remnant.
    if (this._fallT >= 0 && now - this._fallT > 0.3) {
      this._fallT = -1;
      P.fx.gain.setTargetAtTime(0.1, now, 0.28);
      P.tone.frequency.setTargetAtTime(420, now, 0.22);
    }

    // --- sliding on snow ---
    const sl = this._slide;
    if (sl > 0.002 || this._slideOn) {
      const S = this._sl, on = (this._slideOn = sl > 0.002);
      S.g.gain.setTargetAtTime(on ? Math.pow(sl, 0.75) * 0.55 : 0, now, 0.04);
      S.bp.frequency.setTargetAtTime(850 + 2700 * sl, now, 0.05);
      S.low.gain.setTargetAtTime(on ? sl : 0, now, 0.05);
    }

    // --- clothing while a step is in progress ---
    const mv = this._move < 0.004 ? 0 : this._move;
    if (mv !== this._moveSent) { this._moveSent = mv; this._rustleG.gain.setTargetAtTime(mv * 0.03, now, 0.06); }

    // --- screen fade ---
    const fd = LEVEL.master * this._volume * Math.pow(Math.cos(s.fade * Math.PI * 0.5), 1.2);
    if (fd !== this._fadeSent) { this._fadeSent = fd; this._pre.gain.setTargetAtTime(fd, now, 0.045); }

    // --- arm at full stretch: the occasional creak of fabric and webbing ---
    if (s.tense > 0.55 && now >= this._nextCreak && !this._fallen) {
      this._nextCreak = now + rr(0.9, 2.6) / s.tense;
      this._shot(this._synth.creak(), now + 0.01, LEVEL.creak * rr(0.35, 0.7) * s.tense, rr(0.05, 0.4));
    }

    this._breathTick(now);
  }

  // Gust strength, roughly 0.06..1.5 with a mean near 0.5. Never periodic.
  _gust(dt) {
    const G = this._g;
    G.t += dt;
    const t = G.t, p = G.p, sq = Math.sqrt(dt);
    // Four slow swells whose phases drift, so their sum never settles into a pattern.
    p[0] += 0.446 * dt + 0.3 * sq * gauss(); p[1] += 0.71 * dt + 0.3 * sq * gauss();
    p[2] += 1.238 * dt + 0.3 * sq * gauss(); p[3] += 2.08 * dt + 0.3 * sq * gauss();
    const s = 0.13 * Math.sin(p[0]) + 0.11 * Math.sin(p[1]) + 0.08 * Math.sin(p[2]) + 0.06 * Math.sin(p[3]);
    G.ou += (-G.ou * dt) / 1.4 + 0.19 * sq * gauss();
    G.ou2 += (-G.ou2 * dt) / 6 + 0.075 * sq * gauss();
    if (t >= G.next) { G.amp = rr(0.2, 0.55); G.atk = rr(0.25, 0.8); G.dec = rr(0.9, 2.6); G.t0 = t; G.next = t + G.atk + rr(2.5, 9); }
    const gt = t - G.t0;
    let ev = 0;
    if (G.amp > 0) { const a = gt / G.atk; ev = gt < G.atk ? G.amp * a * a * (3 - 2 * a) : G.amp * Math.exp(-(gt - G.atk) / G.dec); }
    return clamp(0.48 + s + G.ou + G.ou2 + ev, 0.06, 1.5);
  }

  // -------------------------------------------------------------------------------------------
  // Breathing.

  _breathTick(now) {
    const br = this._br;
    if (br.hold || br.nextT - now > LOOKAHEAD) return;
    const t = Math.max(br.nextT, now + 0.004);
    const q = br.queue.shift();
    if (q) {
      this._breathVoice(q.kind, t, q.dur, q.peak, q);
      br.nextT = t + q.dur + q.gap;
      br.phase = q.next || 'in';
      return;
    }
    const ex = this._ex;
    if (br.phase === 'in') {
      // Rate wanders slowly around the exertion-driven mean, and every cycle differs again.
      br.drift += -br.drift * 0.25 + 0.035 * gauss();
      const bpm = (14.3 + 20.2 * ex) * (1 + clamp(br.drift, -0.15, 0.15));   // about 16 /min at rest, 34 working, once pauses are counted
      br.T = (60 / bpm) * clamp(1 + 0.13 * gauss(), 0.72, 1.4);
      br.depth = lerp(0.74, 1, Math.pow(ex, 0.8)) * clamp(1 + 0.16 * gauss(), 0.62, 1.4) * br.boost;
      br.boost = 1;
      const di = br.T * lerp(0.3, 0.4, ex) * rr(0.86, 1.14), gap = br.T * rr(0.02, 0.07);
      this._breathVoice('in', t, di, br.depth * 0.8);
      br.used = di + gap;
      br.nextT = t + di + gap;
      br.phase = 'ex';
    } else {
      let de = br.T * lerp(0.36, 0.45, ex) * rr(0.86, 1.14), pk = br.depth;
      const long = rnd() < 0.16;
      if (long) { de *= rr(1.3, 1.65); pk *= 1.12; }
      this._breathVoice('ex', t, de, pk);
      let pause = Math.max(0.04 + 0.12 * (1 - ex), br.T - br.used - de);
      if (long) pause += rr(0.05, 0.25) * (1 - ex);
      if (rnd() < 0.06) pause += rr(0.3, 0.7) * (1 - 0.6 * ex);   // a swallow, a held beat
      br.nextT = t + de + pause;
      br.phase = 'in';
    }
  }

  // One inhale or exhale: noise through moving formants with its own envelope.
  _breathVoice(kind, t, dur, peak, o = {}) {
    const ctx = this.ctx, open = o.open === undefined ? this._ex : o.open, inh = kind === 'in';
    const src = ctx.createBufferSource();
    src.buffer = this._white; src.loop = true;
    // Formants pass through a low-pass (the body of the breath); the air band joins after it.
    const env = ctx.createGain(), kill = ctx.createGain(), body = ctx.createBiquadFilter(), nodes = [src, env, kill, body];
    env.gain.value = 0;
    body.type = 'lowpass'; body.frequency.value = 2600; setQ(body, 0.5);
    body.connect(env);
    const band = (type, f0, f1, q, g, dest = body) => {
      const b = ctx.createBiquadFilter(), gn = ctx.createGain();
      b.type = type; setQ(b, q); b.frequency.value = f0;
      if (f1 !== f0) { b.frequency.setValueAtTime(f0, t); b.frequency.exponentialRampToValueAtTime(f1, t + dur); }
      gn.gain.value = g;
      src.connect(b); b.connect(gn); gn.connect(dest);
      nodes.push(b, gn);
    };
    let curve;
    if (inh) {
      const f1 = rr(720, 980) * (1 + 0.12 * open), f2 = rr(1500, 1950), gl = rr(1.08, 1.22);
      band('bandpass', f1, f1 * gl, rr(0.55, 0.85), 1);
      band('bandpass', f2, f2 * gl, rr(0.8, 1.2), 0.13 + 0.1 * open);
      band('bandpass', rr(3300, 4300), rr(3600, 4800), 0.6, 0.13 + 0.09 * open, env);   // air over lips and teeth
      curve = breathCurve(peak, o.pk || rr(0.48, 0.68), 1.4, rr(1.0, 1.5));
    } else {
      const f1 = rr(400, 580) * (1 + 0.25 * open), f2 = rr(950, 1300), gl = rr(0.72, 0.9);
      band('bandpass', f1, f1 * gl, rr(0.5, 0.75), 1.15);
      band('bandpass', f2, f2 * gl, rr(0.8, 1.2), 0.22 + 0.14 * open);
      band('bandpass', rr(2800, 3600), rr(2300, 3000), 0.6, 0.07 + 0.08 * open, env);
      band('lowpass', 190, 190, 0.7, 0.45);   // breath landing on the microphone
      curve = breathCurve(peak, o.pk || rr(0.12, 0.24), 0.8, o.down || rr(1.5, 2.3));
    }
    env.gain.setValueCurveAtTime(curve, t, dur);
    env.connect(kill); kill.connect(this._breathBus);
    src.start(t, rnd() * (this._white.duration - 0.2));
    src.stop(t + dur + 0.03);
    src.onended = () => { for (const n of nodes) n.disconnect(); };
    const br = this._br;
    br.cur = { kill, end: t + dur };
    if (this.debugLog) this.debugLog.push({ kind, t, dur, peak });
  }

  // Cut whatever breath is sounding (a gasp or a grunt takes over).
  _breathCut(now) {
    const c = this._br.cur;
    if (c && c.end > now) c.kill.gain.setTargetAtTime(0, now, 0.02);
    this._br.cur = null;
    this._br.queue.length = 0;
  }

  // -------------------------------------------------------------------------------------------
  // One-shot events.

  event(e) {
    if (!e || !this._built) return;
    try {
      const type = e.type;
      if (type === 'reset' || type === 'recovered') { this._restore(type === 'reset'); return; }
      if (!this.running && !this._manual) return;
      const now = this._now(), S = this._synth;
      switch (type) {
        case 'foot': {
          if (this._fallen) break;
          const side = e.side < 0 ? -1 : e.side > 0 ? 1 : 0, rock = clamp01(num(e.rock, 0));
          this._shot(S.foot(e), now, LEVEL.foot, side * 0.24 + rr(-0.05, 0.05));
          this._shot(S.rustle(), now + rr(0.06, 0.12), LEVEL.rustle * rr(0.5, 1) * (e.kick ? 1.3 : 1), -side * rr(0.05, 0.3));
          if (rnd() < 0.2 + 0.2 * rock) this._shot(S.clink(), now + rr(0.02, 0.17), LEVEL.clink * rr(0.25, 0.6), rr(-0.4, 0.4));
          break;
        }
        case 'axePlant': {
          const pan = num(e.side, 1) * 0.22;
          this._shot(S.axePlant(e), now, LEVEL.axe, pan);
          this._shot(S.rustle(1, rr(0.07, 0.13)), now + rr(0.04, 0.09), LEVEL.rustle * rr(0.6, 1.1), pan * 0.6);
          if (rnd() < 0.25) this._shot(S.clink(), now + rr(0.01, 0.06), LEVEL.clink * rr(0.2, 0.45), pan);
          break;
        }
        case 'axeWithdraw': {
          const pan = num(e.side, 1) * 0.22;
          this._shot(S.axeWithdraw(), now, LEVEL.axe * 0.55, pan);
          this._shot(S.rustle(1, rr(0.06, 0.12)), now + rr(0.05, 0.11), LEVEL.rustle * rr(0.5, 0.9), pan * 0.6);
          break;
        }
        case 'scrape':
          this._shot(S.scrape(e), now, LEVEL.scrape, rr(-0.1, 0.3));
          break;
        case 'strain':
          this._shot(S.creak(), now, LEVEL.creak, rr(0.1, 0.4));
          break;
        case 'slip': {
          this._shot(S.scrabble(), now, LEVEL.foot * 0.9, rr(-0.2, 0.2));
          this._shot(S.rustle(1.2, rr(0.12, 0.2)), now + 0.03, LEVEL.rustle * 1.6, 0);
          const d = rr(0.2, 0.27);
          this._breathCut(now);
          this._breathVoice('in', now + 0.02, d, 1.15, { open: 1, pk: rr(0.25, 0.4) });
          this._br.nextT = now + d + rr(0.5, 0.8);    // breath held while sliding
          this._br.phase = 'ex';
          this._br.boost = 1.2;
          break;
        }
        case 'arrest': {
          const s = 1 - Math.exp(-Math.max(0, num(e.speed, 3)) / 3);
          this._shot(S.thud(s), now, LEVEL.thud * (0.6 + 0.4 * s), 0);
          this._shot(S.axePlant({ depth: 0.2 }), now + 0.005, LEVEL.axe * (0.7 + 0.3 * s), 0.2);
          this._shot(S.rustle(1.3, rr(0.12, 0.2)), now + 0.04, LEVEL.rustle * 1.6, 0);
          const d = rr(0.26, 0.36);
          this._breathCut(now);
          this._breathVoice('ex', now + rr(0.03, 0.06), d, 1.1 + 0.4 * s, { open: 1, pk: rr(0.07, 0.12), down: rr(1.3, 1.8) });
          this._br.nextT = now + d + rr(0.16, 0.3);
          this._br.phase = 'in';
          this._br.boost = 1.3;
          break;
        }
        case 'fall':
          this._fall(now);
          break;
        case 'complete':
          this._complete(now);
          break;
        default:
          break;
      }
    } catch (err) {
      this._warn('event failed', err);
    }
  }

  _fall(now) {
    if (this._fallen) return;
    this._fallen = true;
    this._fallT = now;
    const ctx = this.ctx, P = this._wind;
    P.fx.gain.setTargetAtTime(3.2, now, 0.06);
    this._fxDuck.gain.setTargetAtTime(0, now, 0.11);
    // Air rushing past: a rising band of noise on top of the swell.
    const dur = 0.7, src = ctx.createBufferSource(), bp = ctx.createBiquadFilter(), g = ctx.createGain();
    src.buffer = this._white; src.loop = true;
    bp.type = 'bandpass'; setQ(bp, 0.9);
    bp.frequency.setValueAtTime(650, now); bp.frequency.exponentialRampToValueAtTime(2600, now + 0.3);
    g.gain.value = 0;
    g.gain.setValueCurveAtTime(breathCurve(0.9, 0.22, 1.2, 1.6, 32), now, dur);
    src.connect(bp); bp.connect(g); g.connect(this._windBus);
    src.start(now, rnd() * 2); src.stop(now + dur + 0.02);
    src.onended = () => { src.disconnect(); bp.disconnect(); g.disconnect(); };
    this._breathCut(now);
    this._br.hold = true;
  }

  _restore(full) {
    const now = this._now(), P = this._wind, br = this._br;
    if (this._fallen || full) {
      P.fx.gain.setTargetAtTime(1, now, 0.25);
      P.tone.frequency.setTargetAtTime(this._toneOpen, now, 0.2);
      this._fxDuck.gain.setTargetAtTime(1, now, 0.12);
    }
    this._fallen = false;
    this._fallT = -1;
    if (br.hold || full) {
      this._breathCut(now);
      br.hold = false;
      br.nextT = now + rr(0.3, 0.6);
      br.phase = 'in';
      br.boost = 1;
    }
    if (full) this._settleUntil = -1;
  }

  // The traverse is done: whatever breath is in progress finishes, then one long exhale and the
  // breathing settles towards rest.
  _complete(now) {
    if (now < this._settleUntil) return;
    this._settleUntil = now + 12;
    const br = this._br, q = br.queue;
    q.length = 0;
    const mid = br.cur && br.cur.end > now && br.phase === 'ex';   // an inhale is sounding or just scheduled
    if (!mid) q.push({ kind: 'in', dur: rr(0.85, 1.1), peak: 0.8, gap: rr(0.06, 0.12), open: 0.7 });
    q.push({ kind: 'ex', dur: rr(2.1, 2.7), peak: 1.0, gap: rr(0.7, 1.1), open: 0.5, pk: rr(0.1, 0.16), down: rr(1.9, 2.4), next: 'in' });
    if (!mid) br.nextT = Math.max(now + 0.05, br.cur ? Math.min(br.cur.end + 0.08, br.nextT) : br.nextT);
  }

  // Play the scratch buffer the synth just rendered.
  _shot(n, t, gain, pan) {
    if (this._voices >= MAX_VOICES) return;
    const ctx = this.ctx, sr = ctx.sampleRate;
    const buf = this._acquire(n, t + n / sr + 0.1);
    buf.copyToChannel(this._synth.out.subarray(0, Math.min(buf.length, n + 128)), 0);
    const src = ctx.createBufferSource(), g = ctx.createGain();
    src.buffer = buf;
    g.gain.value = gain;
    src.connect(g);
    let p = null;
    if (ctx.createStereoPanner) { p = ctx.createStereoPanner(); p.pan.value = clamp(pan || 0, -1, 1); g.connect(p); p.connect(this._foleyBus); }
    else g.connect(this._foleyBus);
    this._voices++;
    src.onended = () => { this._voices--; src.disconnect(); g.disconnect(); if (p) p.disconnect(); };
    src.start(Math.max(t, 0), 0, n / sr);
  }

  // Scratch AudioBuffers are recycled once the voice that used them has finished.
  _acquire(n, until) {
    const ctx = this.ctx;
    if (this._manual) return ctx.createBuffer(1, n + 128, ctx.sampleRate);   // everything is queued before rendering
    const now = ctx.currentTime, pool = this._pool;
    for (let i = 0; i < pool.length; i++) if (pool[i].free <= now) { pool[i].free = until; return pool[i].buf; }
    const buf = ctx.createBuffer(1, this._synth.max + 256, ctx.sampleRate);
    if (pool.length < 24) pool.push({ buf, free: until });
    return buf;
  }

  // -------------------------------------------------------------------------------------------
  // Graph construction.

  _now() { return this._manual ? this._simT : this.ctx.currentTime; }

  _warn(msg, err) {
    if (this._warned) return;
    this._warned = true;
    console.warn('[audio] ' + msg, err);
  }

  _build() {
    const ctx = this.ctx, sr = ctx.sampleRate;
    const Off = globalThis.OfflineAudioContext || globalThis.webkitOfflineAudioContext;
    this._offline = !!Off && ctx instanceof Off;
    this._synth = new ContactSynth(sr);
    this._pool = [];
    this._sources = [];
    this._white = makeNoise(ctx, 3.7, 1, false);
    this._pink = makeNoise(ctx, 7.3, 2, true);

    const gain = (v) => { const g = ctx.createGain(); g.gain.value = v; return g; };
    const filt = (type, f, q) => { const b = ctx.createBiquadFilter(); b.type = type; b.frequency.value = f; setQ(b, q); return b; };
    const loop = (buf, rate = 1) => {
      const s = ctx.createBufferSource();
      s.buffer = buf; s.loop = true; s.playbackRate.value = rate;
      s.start(0, rnd() * (buf.duration - 0.5));
      this._sources.push(s);
      return s;
    };
    const chain = (...nodes) => { for (let i = 1; i < nodes.length; i++) nodes[i - 1].connect(nodes[i]); return nodes[nodes.length - 1]; };
    // Slow random modulator: low-passed noise scaled to the given RMS, fed into an AudioParam.
    const mod = (hz, rms, param) => {
      const k = rms / (NOISE_RMS * Math.sqrt((Math.PI / 4) * hz * 2 / sr));
      chain(loop(this._white, rr(0.7, 1.1)), filt('lowpass', hz, 0.5), gain(k)).connect(param);
    };

    // --- master: fade -> compressor -> trim -> soft ceiling -> mute ---
    const pre = (this._pre = gain(0));
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -15; comp.knee.value = 9; comp.ratio.value = 4.5; comp.attack.value = 0.004; comp.release.value = 0.14;
    const trim = gain(0.72);
    const shaper = ctx.createWaveShaper();
    shaper.curve = softClipCurve();
    const mute = (this._mute = gain(this._muted ? 0 : 1));
    chain(pre, comp, trim, shaper, mute, ctx.destination);
    this._fadeSent = LEVEL.master * this._volume;
    pre.gain.setTargetAtTime(this._fadeSent, 0, 0.2);

    const mix = this._mix;
    const fxDuck = (this._fxDuck = gain(1));
    fxDuck.connect(pre);
    const windBus = (this._windBus = gain(LEVEL.wind * mix.wind));
    windBus.connect(pre);
    const breathBus = (this._breathBus = filt('highpass', 110, 0.7));
    chain(breathBus, filt('lowpass', 7000, 0.6), gain(LEVEL.breath * mix.breath), fxDuck);
    const foleyBus = (this._foleyBus = gain(LEVEL.foley * mix.foley));
    foleyBus.connect(fxDuck);
    const slideBus = gain(LEVEL.slide * mix.slide);
    slideBus.connect(fxDuck);

    // --- wind ---
    const P = (this._wind = {});
    const wsrc = loop(this._pink);
    const windMix = gain(1);
    P.bodyLP = filt('lowpass', 1100, 0.5);
    P.bodyG = gain(0);
    chain(wsrc, filt('highpass', 85, 0.6), P.bodyLP, P.bodyG, windMix);
    P.whBP = filt('bandpass', 620, 1.1);
    P.whG = gain(0);
    chain(wsrc, P.whBP, P.whG, windMix);
    // Hiss over the helmet: each ear flickers on its own.
    P.hsG = gain(0);
    const hs = chain(wsrc, filt('highpass', 1000, 0.6), filt('lowpass', 6500, 0.6));
    if (ctx.createChannelSplitter && ctx.createChannelMerger) {
      const split = ctx.createChannelSplitter(2), merge = ctx.createChannelMerger(2);
      hs.connect(split);
      for (let c = 0; c < 2; c++) {
        const g = gain(1);
        mod(rr(1.3, 2.3), 0.32, g.gain);
        split.connect(g, c); g.connect(merge, 0, c);
      }
      merge.connect(P.hsG);
    } else hs.connect(P.hsG);
    P.hsG.connect(windMix);
    // Low buffeting on the microphone.
    P.bfG = gain(0);
    const bfMod = gain(1);
    mod(6.5, 0.42, bfMod.gain);
    chain(loop(this._pink, 0.43), filt('lowpass', 95, 0.8), filt('highpass', 30, 0.7), bfMod, P.bfG, windMix);
    P.pan = ctx.createStereoPanner ? ctx.createStereoPanner() : gain(1);
    if (!P.pan.pan) P.pan.pan = gain(0).gain;
    this._toneOpen = Math.min(18000, sr * 0.45);
    P.tone = filt('lowpass', this._toneOpen, 0.6);
    P.fx = gain(1);
    chain(windMix, P.pan, P.tone, P.fx, windBus);

    // --- sliding on snow ---
    const S = (this._sl = {});
    const ssrc = loop(this._white, 0.9);
    S.bp = filt('bandpass', 1200, 0.7);
    S.g = gain(0);
    const slMod = gain(1);
    mod(26, 0.4, slMod.gain);
    chain(ssrc, S.bp, filt('highpass', 450, 0.7), slMod, S.g, slideBus);
    S.low = gain(0);
    chain(wsrc, filt('lowpass', 260, 0.7), S.low, slideBus);

    // --- clothing bed while moving ---
    const rMod = gain(1);
    mod(5, 0.45, rMod.gain);
    this._rustleG = gain(0);
    chain(ssrc, filt('bandpass', 4200, 0.55), filt('highpass', 1900, 0.7), rMod, this._rustleG, foleyBus);

    // --- control state ---
    this._wExp = this._state.wind;
    this._ex = this._state.exertion;
    this._slide = 0; this._slideOn = false;
    this._move = 0; this._moveSent = 0;
    this._settleUntil = -1; this._fallen = false; this._fallT = -1;
    this._nextCreak = 0;
    this._g = { t: rnd() * 100, p: [rnd() * TAU, rnd() * TAU, rnd() * TAU, rnd() * TAU], ou: 0, ou2: 0, pan: 0, amp: 0, atk: 1, dec: 1, t0: 0, next: 0 };
    this._g.next = this._g.t + rr(1, 5);
    this._br = { nextT: this._now() + rr(0.3, 0.8), phase: 'in', T: 3.6, depth: 0.4, used: 0, boost: 1, drift: 0, cur: null, queue: [], hold: false };
    this._built = true;
    this._control(this._now(), CONTROL_DT);
  }
}
