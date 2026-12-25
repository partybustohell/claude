// Input recording and playback. A replay is a list of per-tick input frames
// [fwd, strafe, yaw, pitch, axe] fed to the same controller as live input.
import { DEG } from './mathx.js';
import { noise2 } from './noise.js';

// Monotone cubic interpolation (Fritsch-Carlson) through [t, v] keys.
function pchip(keys) {
  const n = keys.length;
  const t = keys.map((k) => k[0]), v = keys.map((k) => k[1]);
  const d = new Array(n - 1), m = new Array(n);
  for (let i = 0; i < n - 1; i++) d[i] = (v[i + 1] - v[i]) / (t[i + 1] - t[i]);
  m[0] = 0; m[n - 1] = 0;
  for (let i = 1; i < n - 1; i++) m[i] = d[i - 1] * d[i] <= 0 ? 0 : (2 * d[i - 1] * d[i]) / (d[i - 1] + d[i]);
  return (x) => {
    if (x <= t[0]) return v[0];
    if (x >= t[n - 1]) return v[n - 1];
    let i = 0;
    while (x > t[i + 1]) i++;
    const h = t[i + 1] - t[i], s = (x - t[i]) / h;
    const s2 = s * s, s3 = s2 * s;
    return (2 * s3 - 3 * s2 + 1) * v[i] + (s3 - 2 * s2 + s) * h * m[i] + (-2 * s3 + 3 * s2) * v[i + 1] + (s3 - s2) * h * m[i + 1];
  };
}

// Compile a keyframed script into per-tick input frames.
// script: { duration, look: [[t, yawDeg, pitchDeg]...], move: [[t0, t1, fwd, strafe]...], axe: [[t0, t1]...] }
export function compileScript(script, tickRate) {
  const yawF = pchip(script.look.map((k) => [k[0], k[1]]));
  const pitF = pchip(script.look.map((k) => [k[0], k[2]]));
  const jitter = script.jitter ?? 1;
  const Y = (t) => (yawF(t) + jitter * 0.35 * noise2(t * 0.83, 3.7)) * DEG;
  const P = (t) => (pitF(t) + jitter * 0.28 * noise2(t * 0.97, 11.2)) * DEG;
  const n = Math.round(script.duration * tickRate);
  const frames = new Array(n);
  let py = Y(0), pp = P(0);
  for (let i = 0; i < n; i++) {
    const t0 = i / tickRate, t1 = (i + 1) / tickRate;
    let fwd = 0, strafe = 0, axe = 0;
    for (const m of script.move) if (t0 >= m[0] && t0 < m[1]) { fwd = m[2]; strafe = m[3] || 0; }
    for (const a of script.axe) if (t0 >= a[0] && t0 < a[1]) axe = 1;
    const ny = Y(t1), np = P(t1);
    frames[i] = [fwd, strafe, +(ny - py).toFixed(7), +(np - pp).toFixed(7), axe];
    py += frames[i][2]; pp += frames[i][3];
  }
  return { version: 1, tickRate, name: script.name || 'replay', frames };
}

export class ReplayPlayer {
  constructor(data) { this.data = data; this.i = 0; }
  get done() { return this.i >= this.data.frames.length; }
  next(inp) {
    const f = this.data.frames[this.i++];
    inp.fwd = f[0]; inp.strafe = f[1]; inp.yaw = f[2]; inp.pitch = f[3]; inp.axe = !!f[4]; inp.restart = false;
    return inp;
  }
}

export class Recorder {
  constructor(tickRate) { this.tickRate = tickRate; this.frames = []; }
  push(inp) { this.frames.push([inp.fwd, inp.strafe, +inp.yaw.toFixed(7), +inp.pitch.toFixed(7), inp.axe ? 1 : 0]); }
  toJSON() { return { version: 1, tickRate: this.tickRate, name: 'recording', frames: this.frames }; }
}
