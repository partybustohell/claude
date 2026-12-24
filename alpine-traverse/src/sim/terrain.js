// Terrain model. One height function defines everything the player can see or
// stand on. Inside the NEAR region it is baked on a 4 cm lattice that is shared
// by the physics (contact tests) and the renderer (vertex displacement).
//
// Frame: +Y up, the route runs toward -Z, the climber's right is +X.
// Layout measured from the reference film: low sun from behind the right
// shoulder, glacier valley running away to the left, pyramidal peak about 30
// degrees left of the crest, dark summit about 45 degrees right.

import { sstep, sstepInt, clamp, lerp, DEG, makeRng } from './mathx.js';
import { noise2, hash2, ridged2 } from './noise.js';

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
function profile(u, z, ut) {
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
    hs = 0.36 * sstep(0.17, 0.64, s) - lerp(0.0, 0.85, wr) * sstepInt(1.8, 3.6, s) - (1 - wr) * 0.85 * sstepInt(9.5, 11, s) + e;
    hc = -(0.06 * s + 0.79 * sstepInt(0.5, 2.4, s)) + e;
    hp = -(0.03 * s + 0.82 * sstepInt(2.0, 4.2, s)) + e;
  }
  // Shoulders of wind-packed snow either side of the trodden line on the crest.
  const berm = ut > 0 ? 0.27 * Math.exp(-(((ut - 0.80) / 0.42) ** 2)) : 0.20 * Math.exp(-(((-ut - 0.74) / 0.40) ** 2));
  return lerp(lerp(hs, hc + berm, wc), hp, wp);
}

// Wind slab: tilted plates with broken joints. Roughly -1.4 .. 1.4.
function plates(x, z, cell, seed) {
  const gx = x / cell, gz = z / cell, ix = Math.floor(gx), iz = Math.floor(gz);
  let d1 = 9, d2 = 9, v1 = 0, v2 = 0;
  for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) {
    const cx = ix + i, cz = iz + j;
    const r1 = hash2(cx + seed, cz), r2 = hash2(cx, cz + 31 + seed);
    const dx = gx - (cx + 0.15 + 0.7 * r1), dz = gz - (cz + 0.15 + 0.7 * r2), d = dx * dx + dz * dz;
    if (d >= d2) continue;
    const r3 = hash2(cx - 17, cz + 5 * seed), r4 = hash2(cx + 3 * seed, cz - 29);
    const v = (r3 - 0.5) * 2 + (dx * (r4 - 0.5) + dz * (r1 - 0.5)) * 1.7;
    if (d < d1) { d2 = d1; v2 = v1; d1 = d; v1 = v; } else { d2 = d; v2 = v; }
  }
  const e = Math.sqrt(d2) - Math.sqrt(d1); // 0 on a joint
  return lerp(0.5 * (v1 + v2), v1, sstep(0, 0.14, e)) - 0.4 * sstep(0.09, 0, e);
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
export const BUTTRESS = { cx: 4.85, cz: -3.25, a: 4.0, b: 1.7, h: 6.5, x0: 0.85 };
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
  let h = 0.022 * noise2(wx * 0.55, wz * 1.7) + 0.008 * noise2(wx * 1.6, wz * 5.0 + 3.3) + 0.035 * noise2(x * 0.35 + 1.0, z * 0.35);
  // Broken wind slab near the route; the trodden line itself is packed flat.
  const near = sstep(9.0, 5.0, Math.abs(x));
  if (near > 0) {
    const ut = Math.abs(x - trackX(z));
    const open = 0.25 + 0.75 * sstep(0.2, 0.5, ut);
    h += near * open * (0.046 * plates(x, z, 0.47, 3) + 0.10 * sstep(0.4, 0.95, ut) * plates(x + 7.7, z - 3.1, 1.15, 11) + 0.018 * plates(x - 2.2, z + 9.4, 0.19, 5));
  }
  return fade * h;
}

let _rock = 0;
export const lastRock = () => _rock;

// The climber's mountain: ridge profile plus buttress, outcrop and relief.
export function localHeight(x, z) {
  const u = (x - crestX(z)) * crestCos(z);
  let h = crestY(z) + profile(u, z, x - trackX(z));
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
//
// Everything beyond the climber's ridge comes from real elevation data (see
// tools/dem/build_dem.py): an inner grid at 10 m and an outer grid at 100 m,
// already rotated into this frame. The data is only needed for rendering; the
// simulation never leaves the baked near region.

let DEM = null;
export function setDem(d) { DEM = d; }
export const getDem = () => DEM;
export const DEM_BLEND = 130; // metres outside the near region over which the data takes over

function gridCubic(g, x, z) {
  let gx = (x - g.x0) / g.cell, gz = (z - g.z0) / g.cell;
  const n = g.n;
  gx = gx < 1 ? 1 : gx > n - 2.001 ? n - 2.001 : gx;
  gz = gz < 1 ? 1 : gz > n - 2.001 ? n - 2.001 : gz;
  const i = gx | 0, j = gz | 0, fx = gx - i, fz = gz - j;
  // Catmull-Rom weights
  const wx0 = ((-0.5 * fx + 1) * fx - 0.5) * fx, wx1 = (1.5 * fx - 2.5) * fx * fx + 1, wx2 = ((-1.5 * fx + 2) * fx + 0.5) * fx, wx3 = (0.5 * fx - 0.5) * fx * fx;
  const wz0 = ((-0.5 * fz + 1) * fz - 0.5) * fz, wz1 = (1.5 * fz - 2.5) * fz * fz + 1, wz2 = ((-1.5 * fz + 2) * fz + 0.5) * fz, wz3 = (0.5 * fz - 0.5) * fz * fz;
  const h = g.h;
  let k = (j - 1) * n + i - 1;
  const r0 = h[k] * wx0 + h[k + 1] * wx1 + h[k + 2] * wx2 + h[k + 3] * wx3; k += n;
  const r1 = h[k] * wx0 + h[k + 1] * wx1 + h[k + 2] * wx2 + h[k + 3] * wx3; k += n;
  const r2 = h[k] * wx0 + h[k + 1] * wx1 + h[k + 2] * wx2 + h[k + 3] * wx3; k += n;
  const r3 = h[k] * wx0 + h[k + 1] * wx1 + h[k + 2] * wx2 + h[k + 3] * wx3;
  return r0 * wz0 + r1 * wz1 + r2 * wz2 + r3 * wz3;
}

// 1 well inside the inner grid, 0 at and beyond its border.
export function demInnerWeight(x, z) {
  const I = DEM.inner, e = (I.n - 1) * I.cell;
  const m = Math.min(x - I.x0, I.x0 + e - x, z - I.z0, I.z0 + e - z);
  return sstep(60, 460, m);
}

export function demHeight(x, z) {
  const w = demInnerWeight(x, z);
  if (w >= 1) return gridCubic(DEM.inner, x, z);
  const ho = gridCubic(DEM.outer, x, z);
  return w <= 0 ? ho : lerp(ho, gridCubic(DEM.inner, x, z), w);
}

// 0 inside the baked near region, rising to 1 where the elevation data rules.
export function demWeight(x, z) {
  const out = Math.hypot(Math.max(0, NEAR.x0 - x, x - NEAR.x1), Math.max(0, NEAR.z0 - z, z - NEAR.z1));
  return sstep(0, DEM_BLEND, out);
}

// The data resolves 10 m and reads as smooth cones. Closer than RELIEF_R the
// steep ground is broken into crags: planar facets on jittered lattices at
// several scales, each scale fading out where the terrain mesh gets too
// coarse to carry it. Everything is driven by the data's own slope.
export const RELIEF_R = 5200;
let _relief = 0;
export const lastRelief = () => _relief; // 0..1: how much relief was applied

// Facet size (m), distance where the scale ends, distance where it is at
// full strength, amplitude. The mesh cell at distance d is about d / 256.
const CRAG = [
  [130, 5200, 4100, 0.55],
  [58, 2600, 2000, 0.7],
  [26, 1300, 1000, 0.8],
  [11.5, 650, 500, 0.85],
  [5, 320, 240, 0.85],
];
// Facets are made on demand and kept per scale in a table around the
// origin: 8 numbers per lattice cell, NaN where not made yet.
const _facets = CRAG.map((C, k) => {
  const r = Math.ceil((C[1] + 15) / C[0]) + Math.ceil((3 + 7 * k) * 0.61) + 2;
  return { r, dim: 2 * r + 1, f: null };
});
const _spare = new Float64Array(8);
let _facetsDem = _spare; // the data the tables were made for (none yet)
let _fa = _spare; // the table the last facetAt() answered from

// Steepness that does not cancel on crests (so aretes and summits break up
// too) and the fall line, uphill, at most unit length. out = [s, fx, fz].
const _sf = [0, 0, 0];
function slopeFall(x, z, e) {
  const h0 = demHeight(x, z);
  const hE = demHeight(x + e, z), hW = demHeight(x - e, z), hS = demHeight(x, z + e), hN = demHeight(x, z - e);
  const s = Math.sqrt(((hE - h0) ** 2 + (hW - h0) ** 2 + (hS - h0) ** 2 + (hN - h0) ** 2) * 0.5) / e;
  const gx = (hE - hW) / (2 * e), gz = (hS - hN) / (2 * e);
  const q = 1 / Math.max(Math.hypot(gx, gz), 0.5 * s, 1e-6);
  _sf[0] = s; _sf[1] = gx * q; _sf[2] = gz * q;
  return _sf;
}

// One facet of scale k: a plane through a jittered lattice point, set out
// along the fall line there. A third of the facets lie back as benches, the
// rest stand steeper, and all of them tilt sideways.
function facetAt(k, cx, cz) {
  const F = _facets[k], i = cx + F.r, j = cz + F.r;
  let o = 0;
  if (i >= 0 && j >= 0 && i < F.dim && j < F.dim) {
    _fa = F.f; o = (j * F.dim + i) * 8;
    if (_fa[o] === _fa[o]) return o;
  } else _fa = _spare;
  const cell = CRAG[k][0], seed = 3 + 7 * k;
  const px = cx + 0.1 + 0.8 * hash2(cx + seed, cz), pz = cz + 0.1 + 0.8 * hash2(cx, cz + 57 + seed);
  const sf = slopeFall((px - seed * 0.37) * cell, (pz + seed * 0.61) * cell, Math.max(8, 0.25 * cell));
  const sc = Math.min(sf[0], 1.6);
  const r3 = hash2(cx - 17, cz + 5 * seed), r4 = hash2(cx + 3 * seed, cz - 29), r5 = hash2(cx + 11 * seed, cz + 43);
  const c = _fa;
  c[o] = px; c[o + 1] = pz; c[o + 2] = sf[1]; c[o + 3] = sf[2];
  c[o + 4] = (r3 < 0.34 ? -0.25 - r3 : 0.08 + 0.3 * (r3 - 0.34)) * sc;
  c[o + 5] = 0.4 * (2 * r4 - 1) * sc;
  c[o + 6] = 0.25 * (r5 - 0.5) * sc;
  // Seen in plan a steep face is foreshortened down the fall line: this
  // squeezes the facet the same way, so it keeps its shape on the face.
  c[o + 7] = Math.min(sf[0] * sf[0], 1);
  return o;
}

// Height of scale k in cells: neighbouring facets meet across a narrow
// blended crease.
function cragFacets(k, x, z) {
  const cell = CRAG[k][0], seed = 3 + 7 * k;
  const gx = x / cell + seed * 0.37, gz = z / cell - seed * 0.61;
  const ix = Math.floor(gx), iz = Math.floor(gz), fx = gx - ix, fz = gz - iz;
  let sw = 0, sh = 0, reach = 1.2;
  for (let j = -1; j <= 1; j++) {
    // Facet centres keep 0.1 cell clear of their cell's edges: skip the
    // cells that are out of reach whatever their jitter.
    const mz = j < 0 ? fz + 0.1 : j > 0 ? 1.1 - fz : 0;
    for (let i = -1; i <= 1; i++) {
      const mx = i < 0 ? fx + 0.1 : i > 0 ? 1.1 - fx : 0;
      if (mx * mx + mz * mz >= 1.2) continue;
      const o = facetAt(k, ix + i, iz + j), c = _fa;
      const dx = gx - c[o], dz = gz - c[o + 1];
      const a = dx * c[o + 2] + dz * c[o + 3], b = dz * c[o + 2] - dx * c[o + 3];
      // No facet reaches a lattice cell that is not searched here, so the sum
      // is continuous; the few points out of every facet's reach keep the data.
      const d = dx * dx + dz * dz + c[o + 7] * a * a;
      if (d >= 1.2) continue;
      if (d < reach) reach = d;
      const wgt = Math.exp(-7 * d) * (1 - d / 1.2) ** 2;
      // A plane near the facet's own centre that levels off beyond it.
      const ac = a < -0.5 ? -0.5 : a > 0.5 ? 0.5 : a, bc = b < -0.5 ? -0.5 : b > 0.5 ? 0.5 : b;
      sh += wgt * (c[o + 6] + c[o + 4] * ac + c[o + 5] * bc);
      sw += wgt;
    }
  }
  return (sh / (sw + 1e-9)) * sstep(1.2, 0.85, reach);
}

function rockRelief(x, z, w) {
  _relief = 0;
  const d = Math.hypot(x, z + 15);
  if (d >= RELIEF_R) return 0;
  const steep = sstep(0.75, 1.45, slopeFall(x, z, 12)[0]) * w;
  if (steep <= 0) return 0;
  if (_facetsDem !== DEM) { _facetsDem = DEM; for (const F of _facets) F.f = new Float64Array(F.dim * F.dim * 8).fill(NaN); }
  let h = 0, any = 0;
  for (let k = 0; k < CRAG.length; k++) {
    const C = CRAG[k];
    if (d >= C[1]) break;
    const f = sstep(C[1], C[2], d);
    h += f * C[3] * C[0] * cragFacets(k, x, z);
    if (f > any) any = f;
  }
  _relief = steep * any;
  return steep * h;
}

// Height of the rendered terrain anywhere.
export function macroHeight(x, z) {
  const w = DEM ? demWeight(x, z) : 0;
  _relief = 0;
  if (w >= 1) { _rock = 0; return demHeight(x, z) + rockRelief(x, z, 1); }
  const local = localHeight(x, z);
  return w <= 0 ? local : lerp(local, demHeight(x, z) + rockRelief(x, z, w), w);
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
