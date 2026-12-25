// Signal helpers shared by the audio tools (tools/audio-test.mjs, tools/audio-pass.mjs). Node only, no dependencies.
import path from 'path';
import fs from 'fs';

export const dB = (v) => 20 * Math.log10(v + 1e-12);
export const f1 = (v) => (Math.round(v * 10) / 10).toFixed(1);

export function fromB64(s) { const b = Buffer.from(s, 'base64'); return new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4).slice(); }

export function readWav(file) {
  const b = fs.readFileSync(file);
  let o = 12, fmt = null, data = null;
  while (o < b.length - 8) {
    const id = b.toString('ascii', o, o + 4), sz = b.readUInt32LE(o + 4);
    if (id === 'fmt ') fmt = { format: b.readUInt16LE(o + 8), ch: b.readUInt16LE(o + 10), sr: b.readUInt32LE(o + 12), bits: b.readUInt16LE(o + 22) };
    if (id === 'data') data = b.subarray(o + 8, Math.min(b.length, o + 8 + sz));
    o += 8 + sz + (sz & 1);
  }
  const bytes = fmt.bits / 8, n = Math.floor(data.length / bytes / fmt.ch), x = new Float32Array(n);
  const ch = Array.from({ length: fmt.ch }, () => new Float32Array(n));
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let c = 0; c < fmt.ch; c++) { const p = (i * fmt.ch + c) * bytes, v = fmt.bits === 16 ? data.readInt16LE(p) / 32768 : fmt.format === 3 ? data.readFloatLE(p) : data.readInt32LE(p) / 2147483648; ch[c][i] = v; s += v; }
    x[i] = s / fmt.ch;
  }
  return { sr: fmt.sr, x, ch };   // x: mono mix-down, ch: the separate channels
}

export function writeWav(file, chans, sr) {
  const n = chans[0].length, ch = chans.length, b = Buffer.alloc(44 + n * ch * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * ch * 2, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); b.writeUInt16LE(ch, 22); b.writeUInt32LE(sr, 24); b.writeUInt32LE(sr * ch * 2, 28);
  b.writeUInt16LE(ch * 2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * ch * 2, 40);
  for (let i = 0; i < n; i++) for (let c = 0; c < ch; c++) b.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(chans[c][i] * 32767))), 44 + (i * ch + c) * 2);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, b);
}

export function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) { let bit = n >> 1; for (; j & bit; bit >>= 1) j ^= bit; j ^= bit; if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len, wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k, b = i + k + len / 2, xr = re[b] * cr - im[b] * ci, xi = re[b] * ci + im[b] * cr;
        re[b] = re[a] - xr; im[b] = im[a] - xi; re[a] += xr; im[a] += xi;
        const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t;
      }
    }
  }
}

export const BANDS = [63, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];

// Welch power spectrum summed into octave bands, dB re full scale.
export function octaves(x, sr, t0 = 0, t1 = Infinity) {
  const N = 4096, hop = 2048, a = Math.max(0, Math.floor(t0 * sr)), b = Math.min(x.length, Math.floor(t1 * sr));
  const win = new Float64Array(N); let ws = 0;
  for (let i = 0; i < N; i++) { win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N); ws += win[i] * win[i]; }
  const psd = new Float64Array(N / 2); let frames = 0;
  for (let s = a; s + N <= b; s += hop) {
    const re = new Float64Array(N), im = new Float64Array(N);
    for (let i = 0; i < N; i++) re[i] = x[s + i] * win[i];
    fft(re, im);
    for (let k = 0; k < N / 2; k++) psd[k] += re[k] * re[k] + im[k] * im[k];
    frames++;
  }
  let cn = 0, cd = 0;
  for (let k = 1; k < N / 2; k++) { cn += psd[k] * k * sr / N; cd += psd[k]; }
  const out = { centroid: cn / (cd + 1e-30) };
  for (const fc of BANDS) {
    let p = 0;
    for (let k = 1; k < N / 2; k++) { const f = (k * sr) / N; if (f >= fc / Math.SQRT2 && f < fc * Math.SQRT2) p += psd[k]; }
    out[fc] = 10 * Math.log10((2 * p) / (frames * ws * N) + 1e-20);
  }
  return out;
}

export function rms(x, sr, t0 = 0, t1 = Infinity) {
  const a = Math.max(0, Math.floor(t0 * sr)), b = Math.min(x.length, Math.floor(t1 * sr));
  let s = 0;
  for (let i = a; i < b; i++) s += x[i] * x[i];
  return Math.sqrt(s / Math.max(1, b - a));
}

export function peak(x) { let p = 0; for (let i = 0; i < x.length; i++) { const v = Math.abs(x[i]); if (v > p) p = v; } return p; }

export function biquad(x, type, f, q, sr) {
  const w = (2 * Math.PI * f) / sr, c = Math.cos(w), al = Math.sin(w) / (2 * q);
  let b0, b1, b2;
  if (type === 'hp') { b0 = (1 + c) / 2; b1 = -(1 + c); b2 = b0; } else if (type === 'lp') { b0 = (1 - c) / 2; b1 = 1 - c; b2 = b0; } else { b0 = al; b1 = 0; b2 = -al; }
  const a0 = 1 + al, a1 = -2 * c, a2 = 1 - al, y = new Float32Array(x.length);
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < x.length; i++) { const v = (b0 * x[i] + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2) / a0; x2 = x1; x1 = x[i]; y2 = y1; y1 = v; y[i] = v; }
  return y;
}

// IEC 61672 A-weighting as six first-order sections (bilinear transform), normalised to 0 dB at 1 kHz.
export const aGain = {};
export function aWeight(x, sr, raw = false) {
  const y = Float32Array.from(x);
  const section = (fc, high) => {
    const k = Math.tan((Math.PI * fc) / sr), a1 = (k - 1) / (k + 1), b0 = high ? 1 / (k + 1) : k / (k + 1), b1 = high ? -b0 : b0;
    let x1 = 0, y1 = 0;
    for (let i = 0; i < y.length; i++) { const v = b0 * y[i] + b1 * x1 - a1 * y1; x1 = y[i]; y1 = v; y[i] = v; }
  };
  section(20.6, true); section(20.6, true); section(107.7, true); section(737.9, true); section(12194, false); section(12194, false);
  if (raw) return y;
  if (!aGain[sr]) {
    const tone = new Float32Array(sr);
    for (let i = 0; i < sr; i++) tone[i] = Math.sin((2 * Math.PI * 1000 * i) / sr);
    aGain[sr] = rms(tone, sr, 0.5, 1) / rms(aWeight(tone, sr, true), sr, 0.5, 1);
  }
  for (let i = 0; i < y.length; i++) y[i] *= aGain[sr];
  return y;
}

export const band = (x, lo, hi, sr) => biquad(biquad(biquad(biquad(x, 'hp', lo, 0.707, sr), 'hp', lo, 0.707, sr), 'lp', hi, 0.707, sr), 'lp', hi, 0.707, sr);

// RMS envelope with a hop of `ms` milliseconds.
export function envelope(x, sr, ms) {
  const w = Math.max(1, Math.floor((sr * ms) / 1000)), n = Math.floor(x.length / w), e = new Float32Array(n);
  for (let i = 0; i < n; i++) { let s = 0; for (let j = 0; j < w; j++) { const v = x[i * w + j]; s += v * v; } e[i] = Math.sqrt(s / w); }
  return e;
}

export const median = (a) => { const s = Array.from(a).sort((p, q) => p - q); return s.length ? s[Math.floor(s.length / 2)] : 0; };
export const mean = (a) => a.reduce((p, q) => p + q, 0) / Math.max(1, a.length);
export const sd = (a) => { const m = mean(a); return Math.sqrt(mean(a.map((v) => (v - m) * (v - m)))); };
export const mono = (r) => { const m = new Float32Array(r.L.length); for (let i = 0; i < m.length; i++) m[i] = 0.5 * (r.L[i] + r.R[i]); return m; };

// ---- measurements used on whole soundtracks (tools/audio-pass.mjs) ---------------------------
// The band filter, the transient detector and the breath-period estimate follow the independent
// reviewer's analysis (4th-order Butterworth band edges run forwards and backwards, 10 ms envelope
// against a 2 s running median, autocorrelation of the 700-2500 Hz envelope), so that numbers
// printed here can be set beside theirs.

const dBf = (v) => 20 * Math.log10(Math.max(v, 1e-9));

function sosRun(x, k) {
  const b0 = k[0], b1 = k[1], b2 = k[2], a1 = k[3], a2 = k[4];
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < x.length; i++) { const v = x[i], y = b0 * v + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2; x2 = x1; x1 = v; y2 = y1; y1 = y; x[i] = y; }
}

// Butterworth band-pass of the given prototype order as second-order sections [b0, b1, b2, a1, a2]
// (analogue prototype, low-pass to band-pass, bilinear transform with pre-warped edges).
function butterBand(lo, hi, sr, order = 4) {
  const fs2 = 2 * sr, wl = fs2 * Math.tan((Math.PI * lo) / sr), wh = fs2 * Math.tan((Math.PI * hi) / sr), B = wh - wl, w02 = wl * wh;
  const wc = 2 * Math.atan(Math.sqrt(w02) / fs2), cr = Math.cos(wc), ci = Math.sin(wc), secs = [];
  for (let k = 0; k < order / 2; k++) {
    const th = (Math.PI * (2 * k + order + 1)) / (2 * order), pr = B * Math.cos(th), pi = B * Math.sin(th);
    // s = (Bp +- sqrt((Bp)^2 - 4 w0^2)) / 2
    const dr = pr * pr - pi * pi - 4 * w02, di = 2 * pr * pi, dm = Math.hypot(dr, di);
    const qr = Math.sqrt((dm + dr) / 2), qi = Math.sign(di) * Math.sqrt((dm - dr) / 2);
    for (const sg of [1, -1]) {
      const sr_ = (pr + sg * qr) / 2, si = (pi + sg * qi) / 2;
      // z = (fs2 + s) / (fs2 - s)
      const nr = fs2 + sr_, ni = si, er = fs2 - sr_, ei = -si, em = er * er + ei * ei;
      const zr = (nr * er + ni * ei) / em, zi = (ni * er - nr * ei) / em;
      const a1 = -2 * zr, a2 = zr * zr + zi * zi;
      // unit gain at the centre of the band: |1 - e^-2jw| / |1 + a1 e^-jw + a2 e^-2jw|
      const c2r = cr * cr - ci * ci, c2i = 2 * cr * ci;
      const g = Math.hypot(1 + a1 * cr + a2 * c2r, -a1 * ci - a2 * c2i) / Math.hypot(1 - c2r, c2i);
      secs.push([g, 0, -g, a1, a2]);
    }
  }
  return secs;
}

// Zero-phase band-pass: 4th-order Butterworth, forwards then backwards.
export function bandZ(x, lo, hi, sr) {
  const y = Float64Array.from(x), secs = butterBand(lo, Math.min(hi, sr / 2 - 100), sr);
  for (let pass = 0; pass < 2; pass++) { for (const k of secs) sosRun(y, k); y.reverse(); }
  return y;
}

// Centred boxcar RMS over `ms` milliseconds at every sample.
export function boxEnv(x, sr, ms) {
  const n = Math.max(1, Math.floor((sr * ms) / 1000)), N = x.length, P = new Float64Array(N + 1), e = new Float64Array(N);
  for (let i = 0; i < N; i++) P[i + 1] = P[i] + x[i] * x[i];
  const a = Math.ceil((n - 1) / 2), b = Math.floor((n - 1) / 2);
  for (let i = 0; i < N; i++) e[i] = Math.sqrt(Math.max(0, P[Math.min(N, i + b + 1)] - P[Math.max(0, i - a)]) / n);
  return e;
}

export function decimate(x, hop) { const y = new Float64Array(Math.ceil(x.length / hop)); for (let i = 0; i < y.length; i++) y[i] = x[i * hop]; return y; }

// Running median over an odd window, zeros beyond the ends.
export function medfilt(x, k) {
  const h = k >> 1, N = x.length, y = new Float64Array(N), w = new Float64Array(k);
  for (let i = 0; i < N; i++) {
    for (let j = 0; j < k; j++) { const q = i - h + j; w[j] = q < 0 || q >= N ? 0 : x[q]; }
    y[i] = Float64Array.from(w).sort()[h];
  }
  return y;
}

// Local maxima with a minimum height, a minimum spacing (the higher peak wins) and a minimum
// prominence, applied in that order.
export function findPeaks(x, { height = -Infinity, distance = 1, prominence = 0 } = {}) {
  let pk = [];
  for (let i = 1; i < x.length - 1; i++) {
    if (x[i - 1] < x[i]) {
      let j = i;
      while (j < x.length - 1 && x[j + 1] === x[i]) j++;
      if (j < x.length - 1 && x[j + 1] < x[i]) pk.push((i + j) >> 1);
      i = j;
    }
  }
  pk = pk.filter((i) => x[i] >= height);
  if (distance > 1) {
    const keep = new Uint8Array(pk.length).fill(1), order = pk.map((_, k) => k).sort((a, b) => x[pk[a]] - x[pk[b]]);
    for (let o = order.length - 1; o >= 0; o--) {
      const j = order[o];
      if (!keep[j]) continue;
      for (let k = j - 1; k >= 0 && pk[j] - pk[k] < distance; k--) keep[k] = 0;
      for (let k = j + 1; k < pk.length && pk[k] - pk[j] < distance; k++) keep[k] = 0;
    }
    pk = pk.filter((_, k) => keep[k]);
  }
  const prom = (i) => {
    let l = x[i], r = x[i];
    for (let j = i - 1; j >= 0 && x[j] <= x[i]; j--) if (x[j] < l) l = x[j];
    for (let j = i + 1; j < x.length && x[j] <= x[i]; j++) if (x[j] < r) r = x[j];
    return x[i] - Math.max(l, r);
  };
  return pk.map((i) => ({ i, v: x[i], prom: prom(i) })).filter((p) => p.prom >= prominence);
}

// RMS level of a band in consecutive windows of `step` seconds, dBFS.
export function bandLevels(x, sr, lo, hi, step = 1, dur = x.length / sr) {
  const b = bandZ(x, lo, hi, sr), out = [];
  for (let t = 0; t + step <= dur + 1e-6; t += step) {
    const i0 = Math.floor(t * sr), i1 = Math.min(b.length, Math.floor((t + step) * sr));
    let s = 0;
    for (let i = i0; i < i1; i++) s += b[i] * b[i];
    out.push(dBf(Math.sqrt(s / Math.max(1, i1 - i0))));
  }
  return out;
}

// Octave-band levels by the same band filter, dBFS.
export function octaveLevels(x, sr, t0 = 0, t1 = Infinity, bands = [63, 125, 250, 500, 1000, 2000, 4000, 8000]) {
  const a = Math.max(0, Math.floor(t0 * sr)), b = Math.min(x.length, Math.floor(t1 * sr)), out = {};
  for (const fc of bands) {
    const y = bandZ(x, fc / 1.414, Math.min(fc * 1.414, sr / 2 - 100), sr);
    let s = 0;
    for (let i = a; i < b; i++) s += y[i] * y[i];
    out[fc] = dBf(Math.sqrt(s / Math.max(1, b - a)));
  }
  return out;
}

// Transients: peaks of the band's 10 ms envelope (5 ms hop) standing at least `height` dB over its
// own 2 s running median, at least 0.18 s apart, with `prominence` dB of prominence.
export function transients(x, sr, lo = 3000, hi = 9000, { height = 8, prominence = 6, gap = 0.18 } = {}) {
  const hop = Math.floor(sr * 0.005), hs = decimate(boxEnv(bandZ(x, lo, hi, sr), sr, 10), hop), med = medfilt(hs, 401);
  const ratio = hs.map((v, i) => dBf(v) - dBf(med[i]));
  return findPeaks(ratio, { height, distance: Math.ceil(gap / 0.005), prominence }).map((p) => ({ t: (p.i * hop) / sr, dB: p.v }));
}

// The onset count tools/audio-test.mjs has always printed for its walk scene: 10 ms envelope of
// 1.5-7 kHz, more than 2.8 times the median of the surrounding second, at least 0.3 s apart.
export function onsets(x, sr) {
  const e = envelope(band(x, 1500, 7000, sr), sr, 10), on = [];
  for (let i = 5; i < e.length - 5; i++) {
    const loc = median(e.subarray(Math.max(0, i - 50), Math.min(e.length, i + 50)));
    if (e[i] > loc * 2.8 && e[i] >= Math.max(...e.subarray(i - 5, i + 6)) && (!on.length || i - on[on.length - 1].i > 30)) on.push({ i, t: i * 0.01, r: dB(e[i] / loc) });
  }
  return { list: on, n: on.length, per10: (on.length / (x.length / sr)) * 10, med: median(on.map((o) => o.r)), bed: dB(median(e)) };
}

// Breath-like swells: autocorrelation of the 700-2500 Hz level envelope (150 ms, clicks removed),
// peaks between 1.2 and 6 s. Returns [{ lag, r }] in order of lag, and the swell times.
export function breathPeriod(x, sr, t0 = 0, t1 = Infinity) {
  const hop = Math.floor(sr * 0.005);
  let b = medfilt(decimate(boxEnv(bandZ(x, 700, 2500, sr), sr, 150), hop), 21);
  b = b.subarray(Math.max(0, Math.floor((t0 * sr) / hop)), Math.min(b.length, Math.floor((t1 * sr) / hop)));
  const lb = b.map((v) => dBf(v)), m = lb.reduce((p, q) => p + q, 0) / lb.length;
  for (let i = 0; i < lb.length; i++) lb[i] -= m;
  const N = lb.length, hi = Math.min(N - 1, Math.floor(6 / 0.005)), lo = Math.floor(1.2 / 0.005), ac = new Float64Array(hi + 1);
  for (let lag = 0; lag <= hi; lag++) { let s = 0; for (let i = 0; i + lag < N; i++) s += lb[i] * lb[i + lag]; ac[lag] = s; }
  const a0 = ac[0] || 1;
  for (let lag = 0; lag <= hi; lag++) ac[lag] /= a0;
  const peaks = findPeaks(ac.subarray(lo), { prominence: 0.05 }).map((p) => ({ lag: (p.i + lo) * 0.005, r: p.v }));
  const swells = findPeaks(lb, { prominence: 3, distance: Math.ceil(0.5 / 0.005) }).map((p) => t0 + (p.i * hop) / sr);
  return { peaks, swells };
}

export function correlation(a, b, i0 = 0, i1 = Math.min(a.length, b.length)) {
  let ab = 0, aa = 0, bb = 0;
  for (let i = i0; i < i1; i++) { ab += a[i] * b[i]; aa += a[i] * a[i]; bb += b[i] * b[i]; }
  return ab / Math.sqrt(aa * bb + 1e-30);
}
