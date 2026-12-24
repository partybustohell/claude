// Small scalar helpers shared by the simulation and the renderer.
export const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);
export const lerp = (a, b, t) => a + (b - a) * t;
export const DEG = Math.PI / 180;

export function sstep(a, b, x) {
  let t = (x - a) / (b - a);
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  return t * t * (3 - 2 * t);
}

// Integral of smoothstep(a, b, s) ds from 0 to s, for 0 <= a < b.
export function sstepInt(a, b, s) {
  if (s <= a) return 0;
  const w = b - a;
  if (s >= b) return w * 0.5 + (s - b);
  const t = (s - a) / w;
  return w * (t * t * t - 0.5 * t * t * t * t);
}

export function wrapPi(a) {
  a = (a + Math.PI) % (2 * Math.PI);
  if (a < 0) a += 2 * Math.PI;
  return a - Math.PI;
}

// Frame-rate independent exponential approach.
export const damp = (cur, target, lambda, dt) => target + (cur - target) * Math.exp(-lambda * dt);

// Smooth maximum with blend radius k (metres).
export const smax = (a, b, k) => 0.5 * (a + b + Math.sqrt((a - b) * (a - b) + k * k));

// Deterministic PRNG (mulberry32).
export function makeRng(seed) {
  let s = seed >>> 0;
  const rng = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  rng.range = (a, b) => a + (b - a) * rng();
  rng.getState = () => s;
  rng.setState = (v) => { s = v >>> 0; };
  return rng;
}

// Critically damped spring integrator (semi-implicit), returns nothing; mutates obj[key], obj[vkey].
export function springStep(obj, key, vkey, target, omega, zeta, dt) {
  const x = obj[key];
  const v = obj[vkey];
  const a = -2 * zeta * omega * v - omega * omega * (x - target);
  const nv = v + a * dt;
  obj[vkey] = nv;
  obj[key] = x + nv * dt;
}
