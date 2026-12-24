// Terrain model. One height function defines everything the player can see or
// stand on. Inside the NEAR region it is baked on a 4 cm lattice that is shared
// by the physics (contact tests) and the renderer (vertex displacement).
//
// Frame: +Y up, the route runs toward -Z, the climber's right is +X.
// Layout measured from the reference film: low sun from behind the right
// shoulder, glacier valley running away to the left, pyramidal peak about 30
// degrees left of the crest, dark summit about 45 degrees right.

import { sstep, sstepInt, clamp, lerp, DEG, makeRng } from './mathx.js';
import { noise2, fbm2, ridged2, hash2 } from './noise.js';

export const SUN_AZ = 115 * DEG; // from forward (-Z) toward the right (+X)
export const SUN_EL = 16 * DEG;
export const SUN = [
  Math.sin(SUN_AZ) * Math.cos(SUN_EL),
  Math.sin(SUN_EL),
  -Math.cos(SUN_AZ) * Math.cos(SUN_EL),
];

// Baked near region: lattice points x0 + i*cell, z0 + j*cell.
export const NEAR = { x0: -20.48, z0: -56.32, cell: 0.04, nx: 1025, nz: 2049 };
NEAR.x1 = NEAR.x0 + (NEAR.nx - 1) * NEAR.cell;
NEAR.z1 = NEAR.z0 + (NEAR.nz - 1) * NEAR.cell;

export const ROUTE = {
  startZ: 0.0,
  bankZ0: -2.4,
  bankZ1: -5.6,
  outcropZ: -20.0,
  finishZ: -21.8, // passing the outcrop completes the traverse
  restZ: -24.4, // centre of the safe stopping place
  trackEndZ: -26.0,
};

// Bedding of the rock: strata thickness and dip. Mirrored in the rock shader.
export const BED = { t: 0.36, dz: 0.07, dx: 0.045, wa: 0.05, wx: 0.9, wz: 0.6 };
export const bedDip = (x, z) => BED.dz * z + BED.dx * x + BED.wa * Math.sin(BED.wx * x + BED.wz * z);

// ---------------------------------------------------------------- route lines

// Crest reference line: straight through the start, a gentle meander on the
// crest, and a long bend to the left far behind the start.
export function crestX(z) {
  const w = sstep(-8, -13, z) * sstep(-60, -40, z);
  let x = w * (0.25 * Math.sin(0.21 * z + 0.4) + 0.1 * Math.sin(0.55 * z + 1.7));
  if (z > 20) x -= 0.0011 * (z - 20) * (z - 20);
  return x;
}
function crestCos(z) {
  if (z <= 20) return 1;
  const k = 0.0022 * (z - 20);
  return 1 / Math.sqrt(1 + k * k);
}

// Centre of the boot track. Follows the crest and passes the outcrop on its right.
export function trackX(z) {
  return crestX(z) + 0.36 * Math.exp(-(((z - ROUTE.outcropZ) / 4.2) ** 2));
}

// Height of the snow surface along the crest line.
export function crestY(z) {
  const d = -z;
  let y = -0.03 * clamp(z, ROUTE.bankZ0, 40);
  y += 0.635 * (sstepInt(2.4, 3.0, d) - sstepInt(5.0, 5.6, d)); // the short uphill step
  y += 0.2 * (sstepInt(5.5, 7.2, d) - sstepInt(18, 21, d)); // rising crest
  y -= 0.12 * (sstepInt(21.4, 23, d) - sstepInt(24.6, 26.6, d)); // stopping place
  y -= 0.3 * (sstepInt(28, 38, d) - sstepInt(75, 95, d)); // down to the col
  y -= 0.45 * sstepInt(190, 250, d);
  if (z > 6) {
    const b = z - 6;
    y -= 0.05 * b + 0.0003 * b * b;
  }
  return y;
}

// Cross-section relative to the crest line; u < 0 is the left (basin) side.
function profile(u, z) {
  const wc = sstep(-4.0, -6.3, z); // 0: start ledge, 1: crest
  const wp = sstep(-21.6, -23.2, z) * sstep(-29.0, -26.6, z); // stopping place
  const wr = sstep(-1.4, 0.4, z); // right flank opens behind the buttress
  let hs, hc, hp;
  if (u < 0) {
    const s = -u;
    const e1 = sstepInt(40, 260, s), e2 = 0.3 * sstepInt(260, 700, s);
    // Rounded snow bulge beside the trench, then the roll-off into the basin.
    hs = 0.36 * (Math.exp(-(((s - 0.85) / 0.5) ** 2)) - 0.0556) - 0.03 * s - 1.45 * sstepInt(1.15, 2.4, s) + 0.86 * e1 + e2;
    hc = -(0.1 * s + 1.5 * sstepInt(0.45, 1.5, s)) + 0.98 * e1 + e2;
    hp = -(0.04 * s + 1.5 * sstepInt(1.4, 3.0, s)) + 0.92 * e1 + e2;
  } else {
    const s = u;
    const e = 0.6 * sstepInt(110, 300, s);
    hs = 0.22 * sstep(0.15, 0.9, s) - lerp(0.0, 0.85, wr) * sstepInt(1.8, 3.6, s) - (1 - wr) * 0.85 * sstepInt(9.5, 11, s) + e;
    hc = -(0.06 * s + 0.79 * sstepInt(0.5, 2.4, s)) + e;
    hp = -(0.03 * s + 0.82 * sstepInt(2.0, 4.2, s)) + e;
  }
  return lerp(lerp(hs, hc, wc), hp, wp);
}

// Rounded mounds: one parabolic cap per jittered cell, largest wins.
function blobs(x, z, cell, seed) {
  const ix = Math.floor(x / cell), iz = Math.floor(z / cell);
  let h = 0;
  for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) {
    const cx = ix + i, cz = iz + j;
    const r1 = hash2(cx + seed, cz), r2 = hash2(cx, cz + 57 + seed), r3 = hash2(cx - 91, cz + 3 * seed);
    const R = cell * (0.4 + 0.32 * r3);
    const dx = x - (cx + 0.2 + 0.6 * r1) * cell, dz = z - (cz + 0.2 + 0.6 * r2) * cell;
    const d2 = (dx * dx + dz * dz) / (R * R);
    if (d2 < 1) { const v = R * 0.6 * (0.45 + 0.55 * r1) * (1 - d2) * (1 + 0.35 * d2); if (v > h) h = v; }
  }
  return h;
}

// Wind-sculpted lumps and cornice bulges flanking the track on the crest.
function crestLumps(x, z, u) {
  const au = Math.abs(u);
  if (au > 2.0 || z > -3.4 || z < -40) return 0;
  const A = sstep(0.34, 0.74, au) * sstep(1.95, 1.05, au) * (u < 0 ? 1.0 : 0.8) * sstep(-3.8, -6.4, z) * sstep(-34, -27, z);
  if (A <= 0) return 0;
  const n1 = Math.max(0, noise2(x * 1.25 + 11.3, z * 0.95 + 3.1));
  const n2 = Math.max(0, noise2(x * 2.7 + 5.2, z * 2.3 - 7.4));
  return A * (blobs(x, z, 0.92, 7) + 0.6 * blobs(x + 3.3, z - 1.7, 0.47, 23) + 0.2 * Math.pow(n1, 1.2) + 0.08 * n2);
}

// ------------------------------------------------------------------ rock

// The footprint is sheared along the sun's ground direction so the shadow of
// its far end crosses the track as one clean line (the film's shadow boundary).
export const BUTTRESS = { cx: 4.85, cz: -2.7, a: 4.0, b: 2.0, h: 6.5, x0: 0.85 };
const SHEAR = SUN[2] / SUN[0];

function buttressRaw(x, z) {
  const dx = Math.abs(x - BUTTRESS.cx) / BUTTRESS.a;
  const dz = Math.abs(z - SHEAR * (x - BUTTRESS.x0) - BUTTRESS.cz) / BUTTRESS.b;
  if (dx > 1.35 || dz > 1.35) return 0;
  let r = Math.pow(dx ** 10 + dz ** 10, 0.1);
  r += 0.012 * noise2(x * 0.7 + 3.1, z * 0.7 - 1.2) + 0.008 * noise2(x * 2.3, z * 2.3 + 5.0);
  // A steep lower wall, then the face leans back.
  const t = 0.42 * sstep(1.0, 0.925, r) + 0.58 * sstep(0.94, 0.45, r);
  return BUTTRESS.h * t * (0.9 + 0.14 * noise2(x * 0.45 + 9.0, z * 0.45));
}

const OUTCROP = (() => {
  const rng = makeRng(4242);
  const cz = ROUTE.outcropZ;
  const cx = crestX(cz) - 0.62;
  const blocks = [];
  for (let i = 0; i < 24; i++) {
    const ang = rng() * Math.PI * 2;
    const rad = Math.sqrt(rng());
    const yaw = rng.range(-0.9, 0.9);
    blocks.push({
      x: cx + Math.cos(ang) * rad * 0.52 - 0.12,
      z: cz + Math.sin(ang) * rad * 1.3,
      c: Math.cos(yaw), s: Math.sin(yaw),
      ha: rng.range(0.15, 0.33), hb: rng.range(0.2, 0.46),
      h: rng.range(0.4, 1.35) * (1 - 0.55 * rad * rad),
      ta: rng.range(-0.35, 0.35), tb: rng.range(-0.3, 0.3),
    });
  }
  return { cx, cz, blocks };
})();
export const OUTCROP_CENTER = { x: OUTCROP.cx, z: OUTCROP.cz };

function outcropRaw(x, z) {
  if (Math.abs(z - OUTCROP.cz) > 2.6 || Math.abs(x - OUTCROP.cx) > 1.7) return 0;
  let best = 0;
  const B = OUTCROP.blocks;
  for (let i = 0; i < B.length; i++) {
    const b = B[i];
    const dx = x - b.x, dz = z - b.z;
    const a = b.c * dx + b.s * dz;
    const c = -b.s * dx + b.c * dz;
    const ea = b.ha - Math.abs(a), eb = b.hb - Math.abs(c);
    if (ea <= 0 || eb <= 0) continue;
    const v = Math.min(b.h + b.ta * a + b.tb * c, Math.min(ea, eb) * 5.5 + 0.04);
    if (v > best) best = v;
  }
  return best;
}

function terrace(y, x, z) {
  const dip = bedDip(x, z);
  let q = (y + dip) / BED.t;
  q += 0.3 * Math.sin(q * 1.7);
  const f = q - Math.floor(q);
  const qt = Math.floor(q) + sstep(0.5, 0.95, f);
  return (qt - 0.3 * Math.sin(qt * 1.7)) * BED.t - dip;
}

// Wind-worked surface relief, faded out away from the route corridor so the
// coarser terrain levels never have to represent it.
function snowRelief(x, z) {
  const fade = sstep(19.0, 13.0, Math.abs(x)) * sstep(NEAR.z0 + 1.5, NEAR.z0 + 8, z) * sstep(NEAR.z1 - 1.5, NEAR.z1 - 8, z);
  if (fade <= 0) return 0;
  const wx = 0.8 * x - 0.6 * z, wz = 0.6 * x + 0.8 * z;
  return fade * (0.022 * noise2(wx * 0.55, wz * 1.7) + 0.008 * noise2(wx * 1.6, wz * 5.0 + 3.3) + 0.035 * noise2(x * 0.35 + 1.0, z * 0.35));
}

let _rock = 0;
export const lastRock = () => _rock;

// The climber's mountain: ridge profile plus buttress, outcrop and relief.
export function localHeight(x, z) {
  const u = (x - crestX(z)) * crestCos(z);
  let h = crestY(z) + profile(u, z);
  _rock = 0;
  const b = buttressRaw(x, z);
  // The rock stops at the left rim of the track.
  let o = outcropRaw(x, z);
  if (o > 0) o *= sstep(-0.3, -0.52, x - trackX(z));
  if (b > 0.0 || o > 0.0) {
    const rb = sstep(0.1, 0.3, b);
    const ro = sstep(0.01, 0.05, o);
    let hr = h + b + o * (0.85 + 0.3 * noise2(x * 3.1, z * 3.1)) + ro * 0.06 * noise2(x * 9, z * 9);
    const rr = Math.max(rb, ro * 0.8);
    if (rr > 0) hr = lerp(hr, terrace(hr, x, z), rr);
    h = hr;
    _rock = Math.max(rb, ro);
  }
  if (_rock < 1) h += (1 - _rock) * (snowRelief(x, z) + crestLumps(x, z, u));
  return h;
}

// ------------------------------------------------------------- far terrain

const pmax = (a, b, k) => {
  const d = Math.max(k - Math.abs(a - b), 0) / k;
  return Math.max(a, b) + d * d * k * 0.25;
};

export const PEAK = { x: -1830, z: -3170, h: 1175, c: Math.cos(0.78), s: Math.sin(0.78) };
export const SUMMIT = { x: 380, z: -400, h: 215, c: Math.cos(0.3), s: Math.sin(0.3) };

// Ridge lines as [x, z, height] polylines with a shared flank slope.
const RIDGES = [
  // Col beyond the outcrop up to the dark summit, then down toward the sun side.
  { slope: 1.15, ease: 0.45, pts: [[10, -80, -12], [35, -200, 5], [150, -340, 80], [380, -400, 170], [650, -250, 95], [950, 0, 30], [1250, 500, -70], [1500, 1300, -130]] },
  // Spur running back from the summit beside the climber's ridge: its west
  // face is what the climber sees on the right, in shade.
  { slope: 1.1, ease: 0.4, pts: [[450, 320, 5], [415, 0, 55], [388, -200, 125], [380, -400, 170]] },
  // Summit massif continuing ahead and round to the pyramidal peak.
  { slope: 0.95, ease: 0.4, pts: [[380, -400, 170], [700, -1300, 290], [520, -2500, 250], [-400, -3600, 300], [-1100, -3500, 520], [-1830, -3170, 900]] },
  // North wall of the glacier valley, west of the peak.
  { slope: 0.9, ease: 0.4, pts: [[-3300, -3350, 330], [-4300, -2900, 600], [-5600, -2300, 700], [-7600, -2500, 480], [-10500, -2000, 560]] },
  // South wall of the glacier valley, joined to the ridge behind the start.
  { slope: 0.95, ease: 0.42, pts: [[-300, 620, 20], [-1000, 950, 250], [-1900, 900, 520], [-3300, 1150, 430], [-5000, 1450, 540], [-7200, 1300, 380], [-10000, 1800, 470]] },
];

function pyramid(x, z, P, slope, e0, e1, ease) {
  const dx = x - P.x, dz = z - P.z;
  const pa = Math.abs(P.c * dx + P.s * dz), pb = Math.abs(-P.s * dx + P.c * dz);
  const dp = 0.62 * Math.max(pa, pb) + 0.27 * (pa + pb);
  return P.h - (slope * dp - ease * sstepInt(e0, e1, dp));
}

function ridgeHeight(x, z) {
  let best = -1e9;
  for (let r = 0; r < RIDGES.length; r++) {
    const R = RIDGES[r], P = R.pts;
    for (let i = 0; i < P.length - 1; i++) {
      const a = P[i], b = P[i + 1];
      const ex = b[0] - a[0], ez = b[1] - a[1];
      const t = clamp(((x - a[0]) * ex + (z - a[1]) * ez) / (ex * ex + ez * ez), 0, 1);
      const d = Math.hypot(x - (a[0] + ex * t), z - (a[1] + ez * t));
      const hh = lerp(a[2], b[2], t * t * (3 - 2 * t)) - (R.slope * d - R.ease * sstepInt(250, 900, d));
      if (hh > best) best = hh;
    }
  }
  best = pmax(best, pyramid(x, z, PEAK, 0.92, 500, 1700, 0.42), 150);
  best = pmax(best, pyramid(x, z, SUMMIT, 1.45, 60, 330, 0.75), 40);
  return best;
}

// 1 near the climber's ridge (kept snow-covered), 0 elsewhere.
export function snowBias(x, z) {
  return sstep(150, 45, Math.abs(x - crestX(z))) * sstep(-170, -70, z) * sstep(260, 120, z);
}

export const GLACIER_Y = -400;
export const glacierY = (x) => GLACIER_Y + 0.03 * clamp(x + 900, -9000, 0);

let _glacier = 0;
export const lastGlacier = () => _glacier;

export function macroHeight(x, z) {
  const local = localHeight(x, z);
  const rockLocal = _rock;
  const u = (x - crestX(z)) * crestCos(z);
  const au = Math.abs(u);
  const along = Math.max(0, z - 30, -60 - z);

  const gl = glacierY(x);
  const floor = x < 0 ? gl : lerp(gl, -260 - 0.02 * x, sstep(0, 250, x));
  let h = pmax(local, floor, 60);

  // Far features fade in well outside the baked near region, so the bake of
  // localHeight() alone is exact there.
  const out = Math.hypot(Math.max(0, NEAR.x0 - x, x - NEAR.x1), Math.max(0, NEAR.z0 - z, z - NEAR.z1));
  const farW = sstep(60, 125, out);
  const R = Math.hypot(x + 1500, z + 600);
  if (farW > 0) h = lerp(h, pmax(h, ridgeHeight(x, z), 110), farW);
  const rangeMask = sstep(7000, 15000, R) * (1 - 0.85 * sstep(2600, 900, Math.abs(z + 500)) * sstep(-2000, -7000, x) * sstep(-17500, -12500, x));
  if (rangeMask > 0) {
    const ranges = -1500 + rangeMask * 1000 + rangeMask * 1500 * Math.pow(ridged2((x + 51000) / 12500, (z + 47000) / 12500, 6, 2.1, 0.52), 1.35);
    h = pmax(h, ranges, 200);
  }

  const aboveFloor = sstep(0, 200, h - floor);
  _glacier = 1 - sstep(3, 45, h - floor);
  const amp = clamp(sstep(40, 300, au) + 0.45 * sstep(0, 220, along), 0, 1);
  if (amp > 0) {
    const farAmp = 1 + 1.4 * sstep(1500, 6000, R);
    const rel = 80 * farAmp * (ridged2(x / 290 + 3.3, z / 290 - 1.7, 6, 2.05, 0.5) - 0.42)
      + 150 * sstep(500, 1600, Math.hypot(x, z)) * (ridged2(x / 1100 - 7.1, z / 1100 + 4.9, 4, 2.1, 0.5) - 0.5)
      + 10 * fbm2(x / 47, z / 47, 3)
      + 2.4 * fbm2(x / 9.5 + 7, z / 9.5, 3);
    h += amp * rel * (0.08 + 0.92 * aboveFloor);
  }
  _rock = rockLocal;
  return h;
}

// --------------------------------------------------------------- near bake

export class Terrain {
  constructor() {
    const { nx, nz, x0, z0, cell } = NEAR;
    this.h = new Float32Array(nx * nz);
    this.rock = new Float32Array(nx * nz);
    this.sx = new Float32Array(nx * nz); // dH/dx
    this.sz = new Float32Array(nx * nz); // dH/dz
    for (let j = 0; j < nz; j++) {
      const z = z0 + j * cell;
      for (let i = 0; i < nx; i++) {
        const k = j * nx + i;
        this.h[k] = localHeight(x0 + i * cell, z);
        this.rock[k] = _rock;
      }
    }
    const inv = 1 / cell;
    for (let j = 0; j < nz; j++) {
      const jm = j > 0 ? j - 1 : j, jp = j < nz - 1 ? j + 1 : j;
      for (let i = 0; i < nx; i++) {
        const im = i > 0 ? i - 1 : i, ip = i < nx - 1 ? i + 1 : i;
        const k = j * nx + i;
        this.sx[k] = ((this.h[j * nx + ip] - this.h[j * nx + im]) * inv) / (ip - im);
        this.sz[k] = ((this.h[jp * nx + i] - this.h[jm * nx + i]) * inv) / (jp - jm);
      }
    }
  }

  _bil(arr, x, z) {
    const { nx, nz, x0, z0, cell } = NEAR;
    let gx = (x - x0) / cell, gz = (z - z0) / cell;
    gx = gx < 0 ? 0 : gx > nx - 1.001 ? nx - 1.001 : gx;
    gz = gz < 0 ? 0 : gz > nz - 1.001 ? nz - 1.001 : gz;
    const i = gx | 0, j = gz | 0;
    const fx = gx - i, fz = gz - j;
    const k = j * nx + i;
    const a = arr[k], b = arr[k + 1], c = arr[k + nx], d = arr[k + nx + 1];
    return a + (b - a) * fx + (c - a + (a - b - c + d) * fx) * fz;
  }

  inside(x, z, margin = 0) {
    return x > NEAR.x0 + margin && x < NEAR.x1 - margin && z > NEAR.z0 + margin && z < NEAR.z1 - margin;
  }
  height(x, z) { return this._bil(this.h, x, z); }
  rockAt(x, z) { return this._bil(this.rock, x, z); }

  // Mean gradient over a boot-sized baseline. Returns [dH/dx, dH/dz].
  gradient(x, z, base = 0.14, out = [0, 0]) {
    out[0] = (this.height(x + base, z) - this.height(x - base, z)) / (2 * base);
    out[1] = (this.height(x, z + base) - this.height(x, z - base)) / (2 * base);
    return out;
  }

  // True when the point is in direct sun, testing only the near terrain.
  sunlit(x, y, z, maxDist = 45) {
    const hl = Math.hypot(SUN[0], SUN[2]);
    const ux = SUN[0] / hl, uz = SUN[2] / hl, uy = SUN[1] / hl;
    for (let t = 0.06; t < maxDist; t += 0.04 + t * 0.03) {
      const px = x + ux * t, pz = z + uz * t;
      if (!this.inside(px, pz)) return true;
      if (this.height(px, pz) > y + uy * t) return false;
    }
    return true;
  }
}
