// Deformable snow layer: a world-anchored 1 cm grid holding a height offset
// (dents, cavities, pushed-up rims) and a disturbance mask (compaction and
// churn). The existing boot track is authored into it at start-up, and every
// new boot or axe contact stamps into it for the rest of the session.

import { sstep, clamp, lerp, makeRng } from './mathx.js';
import { noise2, hash2 } from './noise.js';
import { trackX, ROUTE, pads, wallLack, crestLip } from './terrain.js';

export const IMP = { x0: -5.12, z0: -36.96, cell: 0.01, nx: 1024, nz: 4096 };
IMP.x1 = IMP.x0 + IMP.nx * IMP.cell;
IMP.z1 = IMP.z0 + IMP.nz * IMP.cell;

// Built tracks, by terrain: see buildTrack().
const BUILT = new WeakMap();

// Right of the line lies the band where the axe goes in. The climber chooses each plant by the
// height of the snow at a handful of points there, so the stamped relief of that band is left
// as it is: what is added later (broken crust, changes to the crumbs) keeps clear of it.
const AXE_BAND = 0.56;

// The trench at the start: depth of the walked line along its right wall, depth of the wide
// shelf of old slabs left of it (shallow: the low sun comes in over the right wall onto it),
// and how much narrower than the groove elsewhere the deep line is on its left.
const TRENCH_DEPTH = 0.17, SHELF_DEPTH = 0.03, TRENCH_IN = 0.015;
// Up the bank: how far the back of a kicked tread lies below its front, and how much of the
// rounded bank right of the groove is built up to a clean edge.
const STAIR = 0.04, EDGE_LIFT = 0.5;
// The groove up the bank: its depth under the snow beside it before the stairs are cut, and
// how much further it reaches left of the line than right (the bank falls away to the left,
// and that is the side boots slide to).
const BAND_DEPTH = 0.05, BAND_LEFT = 0.125;
// How hard-packed the floor of that groove counts (the near snow draws packed snow with the
// scan of a trampled track, boot treads and all; the film's groove is smooth).
const BAND_PACK = 1;
// Along the crest the trodden line is no trench: prints a few fingers deep in a strip that is
// hardly below the snow beside it, with low clods between and beside them.
const CREST_DEPTH = 0.02, CREST_PACK = 0.3, CREST_SINK = 0.8, CREST_CLODS = 0.4;

// Crampon point positions under the boot: [across, along] in metres, toe at +along. Five down
// each rail, where the tips come out beyond the sole edge, and the two front points.
const POINTS = [
  [-0.054, 0.134], [0.054, 0.134], [-0.064, 0.078], [0.064, 0.078], [-0.06, 0.034], [0.06, 0.034],
  [-0.052, -0.072], [0.052, -0.072], [-0.042, -0.136], [0.042, -0.136], [-0.019, 0.186], [0.019, 0.186],
];

// Signed "distance" to the outline a boot leaves with its crampon on (negative inside), metres
// across: the sole and the steel frame round it, the front points ahead of the toe. Widest at
// the ball, 35 cm long, its middle a little ahead of the boot's.
export const SOLE = { half: 0.175, mid: 0.015, wide: 0.063 };
function soleSD(a, b) {
  a -= SOLE.mid;
  const w = SOLE.wide + 0.005 * Math.sin(a * 10.5 + 0.66);
  const e = Math.cbrt(Math.abs(a / SOLE.half) ** 3 + Math.abs(b / w) ** 3);
  return (e - 1) * w;
}

// Outline of a clod: a block with two corners knocked off, every corner
// rounded. 1 on the outline, less inside. (ap, aq: position in half-sizes.)
function roundE(ap, aq, k1, k2) {
  const a2 = ap * ap, q2 = aq * aq, c1 = (ap + aq) * k1, c2 = (aq - ap) * k2;
  let s = a2 * a2 + q2 * q2;
  if (c1 > 0) { const c = c1 * c1; s += c * c; }
  if (c2 > 0) { const c = c2 * c2; s += c * c; }
  return Math.sqrt(Math.sqrt(s));
}

// 2D cellular noise: returns F1 in out[0], F2 in out[1], cell hash in out[2].
function worley(x, z, out) {
  const xi = Math.floor(x), zi = Math.floor(z);
  let f1 = 9, f2 = 9, id = 0;
  for (let j = -1; j <= 1; j++) {
    for (let i = -1; i <= 1; i++) {
      const cx = xi + i, cz = zi + j;
      const px = cx + hash2(cx, cz), pz = cz + hash2(cx + 57, cz - 113);
      const d = Math.hypot(px - x, pz - z);
      if (d < f1) { f2 = f1; f1 = d; id = hash2(cx * 3 + 1, cz * 7 + 5); } else if (d < f2) f2 = d;
    }
  }
  out[0] = f1; out[1] = f2; out[2] = id;
}

// Sastrugi: the hard snow of the crest cut by the wind into wedges that lie along it in
// lanes a hand or two wide. Each has a blunt nose toward the wind and a tail that narrows
// and sinks away from it; its top is a sharp line. 0 .. 1.
function sastrugi(x, z) {
  const al = 0.8 * x - 0.6 * z, cr = 0.6 * x + 0.8 * z;
  const lane = cr * 5.2 + 0.9 * noise2(al * 0.5 + 9.1, cr * 0.9 - 3.3);
  const k0 = Math.floor(lane), g = lane - k0;
  const s = al * (1.0 + 1.1 * hash2(k0, 211)) + 13.7 * hash2(k0, 97) + 0.35 * noise2(al * 1.3 + k0 * 3.7, cr * 2.1);
  const m0 = Math.floor(s), f = s - m0;
  const hh = hash2(k0 * 13 + m0, 53);
  if (hh < 0.3) return 0; // a gap in the row
  const d = Math.abs(g - 0.38 - 0.24 * hash2(m0, k0 * 7 + 5)) / (0.38 * (1 - 0.75 * f));
  if (d >= 1) return 0;
  return ((hh - 0.3) / 0.7) * (f < 0.1 ? f / 0.1 : 1 - (f - 0.1) / 0.9) * (1 - d);
}

export class ImprintField {
  constructor(terrain) {
    this.terrain = terrain;
    this.h = new Float32Array(IMP.nx * IMP.nz);
    this.m = new Float32Array(IMP.nx * IMP.nz);
    this.prints = []; // {x, z, yaw, y, fresh}
    this.grid = new Map();
    this.dirty = []; // [i0, j0, i1, j1] texel rectangles changed since last flush
    this.debris = []; // loose fragments: {x, z, s, seed}
    this.version = 0;
  }

  inside(x, z) { return x >= IMP.x0 && x < IMP.x1 - IMP.cell && z >= IMP.z0 && z < IMP.z1 - IMP.cell; }

  _bil(arr, x, z) {
    let gx = (x - IMP.x0) / IMP.cell - 0.5, gz = (z - IMP.z0) / IMP.cell - 0.5;
    if (gx < 0 || gz < 0 || gx > IMP.nx - 1.001 || gz > IMP.nz - 1.001) return 0;
    const i = gx | 0, j = gz | 0, fx = gx - i, fz = gz - j, k = j * IMP.nx + i;
    const a = arr[k], b = arr[k + 1], c = arr[k + IMP.nx], d = arr[k + IMP.nx + 1];
    return a + (b - a) * fx + (c - a + (a - b - c + d) * fx) * fz;
  }
  offset(x, z) { return this._bil(this.h, x, z); }
  mask(x, z) { return this._bil(this.m, x, z); }
  surface(x, z) { return this.terrain.height(x, z) + this.offset(x, z); }

  _mark(i0, j0, i1, j1) {
    this.dirty.push([Math.max(0, i0), Math.max(0, j0), Math.min(IMP.nx - 1, i1), Math.min(IMP.nz - 1, j1)]);
    this.version++;
  }

  // ---------------------------------------------------------------- prints

  _key(x, z) { return (Math.floor(x * 4) + 4096) * 8192 + (Math.floor(z * 4) + 4096); }
  addPrint(p) {
    const k = this._key(p.x, p.z);
    let a = this.grid.get(k);
    if (!a) { a = []; this.grid.set(k, a); }
    a.push(p);
    this.prints.push(p);
    return p;
  }
  // Nearest print within radius r that passes the filter.
  findPrint(x, z, r, filter) {
    let best = null, bd = r * r;
    const c0 = Math.floor((x - r) * 4), c1 = Math.floor((x + r) * 4);
    const d0 = Math.floor((z - r) * 4), d1 = Math.floor((z + r) * 4);
    for (let cx = c0; cx <= c1; cx++) {
      for (let cz = d0; cz <= d1; cz++) {
        const a = this.grid.get((cx + 4096) * 8192 + (cz + 4096));
        if (!a) continue;
        for (let i = 0; i < a.length; i++) {
          const p = a[i];
          const d = (p.x - x) * (p.x - x) + (p.z - z) * (p.z - z);
          if (d < bd && (!filter || filter(p))) { bd = d; best = p; }
        }
      }
    }
    return best;
  }

  // ---------------------------------------------------------------- stamps

  // Press a boot into the snow so that the underside of its crampon frame rests at floorY.
  // yaw: heading of the toe. side: -1 left, +1 right. opts.rim scales the pushed-up edge,
  // opts.points adds the punctures of the crampon points, opts.pitch tips the sole (rise per
  // metre toward the toe: an old step kicked into a slope, worn down to the lie of it),
  // opts.wall is the half-width of the wall (wider: an old print with its edge worn round).
  stampBoot(x, z, yaw, side, floorY, opts = {}) {
    const rim = opts.rim ?? 1, points = opts.points ?? true, quiet = opts.quiet ?? false, pitch = opts.pitch ?? 0, wall = opts.wall ?? 0.006, pack = opts.pack ?? 1;
    const fx = -Math.sin(yaw), fz = -Math.cos(yaw), rx = Math.cos(yaw), rz = -Math.sin(yaw);
    const R = 0.27, c = IMP.cell;
    const i0 = Math.floor((x - R - IMP.x0) / c), i1 = Math.ceil((x + R - IMP.x0) / c);
    const j0 = Math.floor((z - R - IMP.z0) / c), j1 = Math.ceil((z + R - IMP.z0) / c);
    if (i0 < 1 || j0 < 1 || i1 >= IMP.nx - 1 || j1 >= IMP.nz - 1) return;
    const T = this.terrain;
    for (let j = j0; j <= j1; j++) {
      const pz = IMP.z0 + (j + 0.5) * c;
      for (let i = i0; i <= i1; i++) {
        const px = IMP.x0 + (i + 0.5) * c;
        const dx = px - x, dz = pz - z;
        const a = dx * fx + dz * fz, b = (dx * rx + dz * rz) * side;
        const sd = soleSD(a, b);
        if (sd > 0.07) continue;
        const k = j * IMP.nx + i;
        const cur = this.h[k];
        const target = floorY + pitch * a - T.height(px, pz);
        if (sd < wall) {
          // The wall of a fresh print is cut clean: a centimetre from floor to rim.
          const w = sstep(wall, -0.7 * wall, sd);
          let t = target + 0.003 * noise2(px * 90, pz * 90);
          if (points) {
            for (let n = 0; n < POINTS.length; n++) {
              const qx = b - POINTS[n][0], qz = a - POINTS[n][1];
              const q = qx * qx + qz * qz;
              if (q < 0.0005) t -= 0.026 * Math.exp(-q / 0.00011);
            }
          }
          if (t < cur) this.h[k] = lerp(cur, t, w);
          if (w * pack > this.m[k]) this.m[k] = w * pack;
        } else if (rim > 0 && cur > target + 0.025) {
          // Crumbs pushed up around a fresh hole in undisturbed snow.
          const g = Math.exp(-(((sd - 0.024) / 0.016) ** 2));
          const n = 0.5 + 0.5 * noise2(px * 55 + 3, pz * 55);
          this.h[k] = cur + rim * 0.016 * g * n * n;
          const mm = 0.55 * g;
          if (mm > this.m[k]) this.m[k] = mm;
        }
      }
    }
    if (!quiet) this._mark(i0, j0, i1, j1);
  }

  // Narrow puncture left by the axe spike.
  stampHole(x, z, radius, depth, quiet = false) {
    const c = IMP.cell, R = radius * 3.5 + 0.02;
    const i0 = Math.floor((x - R - IMP.x0) / c), i1 = Math.ceil((x + R - IMP.x0) / c);
    const j0 = Math.floor((z - R - IMP.z0) / c), j1 = Math.ceil((z + R - IMP.z0) / c);
    if (i0 < 1 || j0 < 1 || i1 >= IMP.nx - 1 || j1 >= IMP.nz - 1) return;
    for (let j = j0; j <= j1; j++) {
      const pz = IMP.z0 + (j + 0.5) * c;
      for (let i = i0; i <= i1; i++) {
        const px = IMP.x0 + (i + 0.5) * c;
        const d = Math.hypot(px - x, pz - z);
        const k = j * IMP.nx + i;
        const pit = -depth * Math.exp(-((d / radius) ** 2) * 0.9);
        const lip = 0.006 * Math.exp(-(((d - radius * 2.1) / (radius * 0.9)) ** 2));
        const v = this.h[k] + lip;
        this.h[k] = Math.min(v, Math.min(this.h[k], 0) + pit + lip);
        const mm = 0.8 * Math.exp(-((d / (radius * 2.4)) ** 2));
        if (mm > this.m[k]) this.m[k] = mm;
      }
    }
    if (!quiet) this._mark(i0, j0, i1, j1);
  }

  // Scrape left by a sliding boot or body.
  stampSmear(x0, z0, x1, z1, halfWidth, depth) {
    const c = IMP.cell, R = halfWidth + 0.04;
    const i0 = Math.floor((Math.min(x0, x1) - R - IMP.x0) / c), i1 = Math.ceil((Math.max(x0, x1) + R - IMP.x0) / c);
    const j0 = Math.floor((Math.min(z0, z1) - R - IMP.z0) / c), j1 = Math.ceil((Math.max(z0, z1) + R - IMP.z0) / c);
    if (i0 < 1 || j0 < 1 || i1 >= IMP.nx - 1 || j1 >= IMP.nz - 1) return;
    const ex = x1 - x0, ez = z1 - z0, el = ex * ex + ez * ez + 1e-9;
    for (let j = j0; j <= j1; j++) {
      const pz = IMP.z0 + (j + 0.5) * c;
      for (let i = i0; i <= i1; i++) {
        const px = IMP.x0 + (i + 0.5) * c;
        const t = clamp(((px - x0) * ex + (pz - z0) * ez) / el, 0, 1);
        const d = Math.hypot(px - (x0 + ex * t), pz - (z0 + ez * t));
        if (d > R) continue;
        const k = j * IMP.nx + i;
        const w = sstep(R, halfWidth * 0.5, d);
        const t2 = -depth * w * (0.7 + 0.3 * noise2(px * 40, pz * 40));
        if (t2 < this.h[k]) this.h[k] = t2;
        if (w * 0.8 > this.m[k]) this.m[k] = w * 0.8;
      }
    }
    this._mark(i0, j0, i1, j1);
  }

  // Slab of broken crust lying on the snow: a flat, tilted top with
  // steep sides, angular or (round) with its corners weathered off. a, b: half-sizes; ta, tb: tilt of the top along each axis;
  // edge: width of the sides (wider = a softer clod); base: the level it lies
  // on, by default the surface under its centre.
  stampBlock(x, z, a, b, yaw, h, ta, tb, seed = 0, edge = 0.016, base = this.offset(x, z), round = false) {
    const cs = Math.cos(yaw), sn = Math.sin(yaw), R = Math.hypot(a, b) + 0.03, c = IMP.cell;
    const i0 = Math.floor((x - R - IMP.x0) / c), i1 = Math.ceil((x + R - IMP.x0) / c);
    const j0 = Math.floor((z - R - IMP.z0) / c), j1 = Math.ceil((z + R - IMP.z0) / c);
    if (i0 < 1 || j0 < 1 || i1 >= IMP.nx - 1 || j1 >= IMP.nz - 1) return;
    const m = Math.min(a, b);
    // Two corners are knocked off, differently for every block.
    const k1 = 0.62 + 0.3 * hash2(seed * 977 + 3, 11), k2 = 0.62 + 0.3 * hash2(seed * 977 + 7, 23);
    for (let j = j0; j <= j1; j++) {
      const pz = IMP.z0 + (j + 0.5) * c;
      for (let i = i0; i <= i1; i++) {
        const px = IMP.x0 + (i + 0.5) * c;
        const dx = px - x, dz = pz - z;
        const p = dx * cs + dz * sn, q = -dx * sn + dz * cs;
        const ap = p / a, aq = q / b;
        // round: the outline of a block that has lain out a season, not a fresh break.
        const e = round ? roundE(ap, aq, k1, k2) : Math.max(Math.abs(ap), Math.abs(aq), (ap + aq) * k1, (aq - ap) * k2);
        if (e >= 1) continue;
        const w = sstep(0, edge, (1 - e) * m);
        const k = j * IMP.nx + i, cur = this.h[k];
        const top = base + h + ta * p + tb * q + 0.004 * noise2(px * 60 + seed, pz * 60);
        if (top > cur) this.h[k] = lerp(cur, top, w);
        if (0.3 * w > this.m[k]) this.m[k] = 0.3 * w;
      }
    }
  }

  // Rounded clod of soft snow added to the surface. r: radius across, asp: length / width.
  stampLump(x, z, r, h, asp = 1, yaw = 0, mk = 0.5) {
    const cs = Math.cos(yaw), sn = Math.sin(yaw), R = r * Math.max(1, asp), c = IMP.cell;
    const i0 = Math.floor((x - R - IMP.x0) / c), i1 = Math.ceil((x + R - IMP.x0) / c);
    const j0 = Math.floor((z - R - IMP.z0) / c), j1 = Math.ceil((z + R - IMP.z0) / c);
    if (i0 < 1 || j0 < 1 || i1 >= IMP.nx - 1 || j1 >= IMP.nz - 1) return;
    const ia = 1 / (r * asp), ib = 1 / r;
    for (let j = j0; j <= j1; j++) {
      const pz = IMP.z0 + (j + 0.5) * c;
      for (let i = i0; i <= i1; i++) {
        const px = IMP.x0 + (i + 0.5) * c;
        const dx = px - x, dz = pz - z;
        const p = (dx * cs + dz * sn) * ia, q = (-dx * sn + dz * cs) * ib;
        const t = 1 - p * p - q * q;
        if (t <= 0) continue;
        const k = j * IMP.nx + i;
        this.h[k] += h * t * t * (3 - 2 * t);
        const mm = mk * t;
        if (mm > this.m[k]) this.m[k] = mm;
      }
    }
  }

  // Weathering: rounds off everything stamped so far between rows j0 and j1,
  // by the amount weight(z) in 0..1. Old prints lose their outline; what is
  // stamped afterwards stays crisp.
  _soften(j0, j1, weight, passes = 1) {
    const nx = IMP.nx, c = IMP.cell, R = 2, half = 130;
    const tmp = new Float32Array(nx), col = new Float32Array(j1 - j0 + 1), wz = new Float32Array(j1 - j0 + 1);
    let iLo = nx, iHi = 0;
    for (let j = j0; j <= j1; j += 16) {
      const ic = Math.round((trackX(IMP.z0 + (j + 0.5) * c) - IMP.x0) / c);
      iLo = Math.min(iLo, ic - half); iHi = Math.max(iHi, ic + half);
    }
    iLo = Math.max(R, iLo); iHi = Math.min(nx - 1 - R, iHi);
    for (let pass = 0; pass < passes; pass++) {
      for (let j = j0; j <= j1; j++) {
        const z = IMP.z0 + (j + 0.5) * c, wgt = weight(z);
        if (wgt <= 0) continue;
        const ic = Math.round((trackX(z) - IMP.x0) / c), a = Math.max(R, ic - half), b = Math.min(nx - 1 - R, ic + half), o = j * nx;
        for (let i = a; i <= b; i++) tmp[i] = (this.h[o + i - 2] + this.h[o + i - 1] + this.h[o + i] + this.h[o + i + 1] + this.h[o + i + 2]) * 0.2;
        for (let i = a; i <= b; i++) this.h[o + i] = lerp(this.h[o + i], tmp[i], wgt);
      }
      for (let j = j0; j <= j1; j++) wz[j - j0] = weight(IMP.z0 + (j + 0.5) * c);
      for (let i = iLo; i <= iHi; i++) {
        for (let j = j0 + R; j <= j1 - R; j++) {
          const k = j * nx + i;
          col[j - j0] = (this.h[k - 2 * nx] + this.h[k - nx] + this.h[k] + this.h[k + nx] + this.h[k + 2 * nx]) * 0.2;
        }
        for (let j = j0 + R; j <= j1 - R; j++) if (wz[j - j0] > 0) this.h[j * nx + i] = lerp(this.h[j * nx + i], col[j - j0], wz[j - j0]);
      }
    }
  }

  // ----------------------------------------------------- existing boot track

  // The route as earlier parties left it. At the start a deep trench with
  // broken slabs on its floor and edges; up the bank a shallow groove with a
  // ragged left margin; on the crest a churned strip of soft lumps and old,
  // overlapping prints.
  buildTrack(seed = 77) {
    // The track is the same every time for one terrain and seed. It is built
    // once; a restart copies it back into the fresh field.
    const kept = BUILT.get(this.terrain);
    if (kept && kept.seed === seed && this.version === 0 && this.prints.length === 0) { this._restore(kept); return; }
    const fresh = this.version === 0 && this.prints.length === 0;
    const rng = makeRng(seed); // the prints the climber walks on: this sequence fixes the reference pass
    const deco = makeRng(seed * 7919 + 13); // everything that is only looked at
    const T = this.terrain;
    const c = IMP.cell;
    const w3 = [0, 0, 0];
    const zEnd = ROUTE.trackEndZ, zBeg = IMP.z1 - 0.2;
    const j0 = Math.floor((zEnd - 0.8 - IMP.z0) / c), j1 = IMP.nz - 2;
    const zone = (z) => { const s = sstep(-3.0, -1.9, z), k = sstep(-4.9, -5.9, z); return [s, 1 - s - k, k]; };
    // Half-width of the hollow. Up the bank it hardly changes; on the crest it swells and narrows.
    const halfWidth = (z, wStart, wBank, wCrest, wRest) => (wStart * 0.215 + wBank * 0.2 + wCrest * 0.24 + wRest * 0.5) * (1 + (0.2 - 0.14 * wBank - 0.08 * wStart) * noise2(z * 1.7, 3.3) + 0.15 * wCrest * noise2(z * 0.57, 9.4));
    for (let j = j0; j <= j1; j++) {
      const z = IMP.z0 + (j + 0.5) * c;
      const tx = trackX(z);
      const wStart = sstep(-3.0, -1.9, z);
      const wCrest = sstep(-4.9, -5.9, z);
      const wBank = 1 - wStart - wCrest;
      // The band keeps its width and its packed snow to the top of the bank, where its floor has
      // already come up to the strip's.
      const wBand = 1 - wStart - sstep(-5.6, -6.2, z);
      const wRest = sstep(ROUTE.restZ + 1.3, ROUTE.restZ + 0.3, z) * sstep(zEnd - 0.6, zEnd + 0.5, z);
      const endFade = sstep(zEnd - 0.5, zEnd + 0.6, z);
      const halfW = halfWidth(z, wStart, wBank, wCrest, wRest);
      // At the start the walked line is a deep slot along the right wall of a wide, shallow
      // trench. Up the bank the groove is a worn band two boots wide, a few fingers below
      // the snow beside it; on the crest a churned trough.
      const depth = wStart * TRENCH_DEPTH + wBank * BAND_DEPTH + wCrest * CREST_DEPTH * (1 + 0.3 * noise2(z * 0.9, 8.1));
      // Half-width of the walls: the right one is cut clean, the left one worn round.
      const softR = wStart * 0.02 + wBank * 0.015 + wCrest * 0.055, softL = wStart * 0.033 + wBank * 0.06 + wCrest * 0.065;
      // At the start (wT) the trench is trodden out to the left: beside the
      // deep line a shelf of old slabs a boot wide, where the low sun reaches,
      // with the line cutting into it in rounded bays.
      const wT = sstep(-2.6, -1.9, z);
      const bay = (wT > 0 ? wT * (0.1 * sstep(0.0, 0.55, noise2(z * 1.9 + 7.7, 3.1)) - TRENCH_IN) : 0) + wBand * (BAND_LEFT + 0.035 * noise2(z * 2.3 + 4.1, 7.7));
      const halfL = halfW + wT * (0.27 + 0.06 * noise2(z * 1.3 + 4.4, 2.2));
      // At the start whole slabs have broken out of the left edge: angular
      // bites of every size, open to the trench, deepest at the middle of each.
      let rowBite = 0, rowShift = 0, rowDeep = 0;
      if (wStart > 0.01) {
        worley((tx - 0.2) / 0.36 + 71, z / 0.31 + 13, w3);
        if (w3[2] > 0.45) {
          rowBite = wStart * (1 - wT) * sstep(0.0, 0.04, w3[1] - w3[0]);
          rowShift = (0.12 + 0.45 * (w3[2] - 0.45)) * Math.max(0.3, 1.15 - 0.9 * w3[0]);
          rowDeep = 0.35 + 0.65 * sstep(0.55, 0.8, w3[2]);
        }
      }
      const iA = Math.floor((tx - 1.1 - IMP.x0) / c), iB = Math.ceil((tx + 1.1 - IMP.x0) / c);
      for (let i = Math.max(1, iA); i <= Math.min(IMP.nx - 2, iB); i++) {
        const x = IMP.x0 + (i + 0.5) * c;
        const u = x - tx;
        let uu = u + (0.035 - (u > 0 ? 0.02 * wBank : 0)) * noise2(x * 7.1, z * 7.1) + 0.014 * noise2(x * 23, z * 23);
        // The left margin is ragged where the snow is soft; the right edge is cut clean.
        if (u < 0) uu -= (0.07 * wBank + 0.06 * wCrest) * Math.max(0, noise2(z * 3.3 + 2.2, x * 1.7 + 4.1) + 0.25);
        let bite = 0, nick = 0;
        if (rowBite > 0 && u < -0.1 && u > -0.6) { bite = rowBite; uu += bite * rowShift; }
        // The right wall of the trench at the start has pieces broken out of its top as well:
        // angular nicks a hand deep, each down to a ledge.
        // (Never as far out as the snow the axe goes into.)
        if (wStart > 0.01 && u > 0.1 && u < 0.3) {
          worley(x / 0.1 + 31 + 0.8 * noise2(z * 3.1, 4.4), z / 0.13 + 57, w3);
          if (w3[2] > 0.5) { nick = wStart * sstep(0.0, 0.12, w3[1] - w3[0]) * Math.min(0.02 + 0.08 * (w3[2] - 0.5), 0.285 - halfW); uu -= nick; }
        }
        const d = uu < 0 ? -uu - halfW - bay : uu - halfW;
        if (d > 0.3 + halfL - halfW) continue;
        const k = j * IMP.nx + i;
        const soft = uu < 0 ? softL : softR;
        const inside = sstep(soft, -soft + 0.003, d);
        let floor = 0, rim = 0;
        if (inside > 0) {
          floor = -depth * (1 + 0.28 * noise2(x * 5 + 9, z * 5));
          // A bite goes down through the wall to the level of the floor.
          // Some stop on a ledge half way down.
          if (bite > 0) floor -= bite * (0.2 - 0.13 * sstep(-2.1, -3.5, z)) * sstep(0.19, 0.33, -u) * rowDeep;
          // (So does a nick in the right wall.)
          if (nick > 0) floor *= 1 - 0.6 * sstep(halfW - 0.03, halfW + 0.02, u) * Math.min(1, nick / 0.03);
          if (wStart > 0.01) {
            // Cracked crust on the floor of the trench, under the loose slabs.
            worley(x / 0.25 + 40, z / 0.25 + 40, w3);
            const crack = sstep(0.0, 0.16, w3[1] - w3[0]);
            floor += wStart * ((w3[2] * 0.035 - 0.01) * crack + 0.03 * noise2(x * 7, z * 7) + 0.012 * noise2(x * 23, z * 23));
            // In the bays the floor rises to the left, paved like the shelf.
            if (wT > 0 && u < -0.2) { const o = sstep(0.2, 0.26, -u); floor = floor * (1 - wT * 0.45 * sstep(0.2, 0.4, -u)) + wT * o * (0.04 * pads(x, z, 0.2, 0.26, 31, 0.3) - 0.012); }
          }
          if (wBank > 0.01) {
            // The steps kicked up the bank have worn into a staircase the width of the groove:
            // each tread lies back from the slope and ends uphill in a riser. No two treads are
            // alike, none runs straight across, and the left boots' end of one is not level
            // with the right boots' end.
            const ph = -z / 0.335 + 0.55 * u + 0.3 * noise2(z * 0.9, 1.9) + 0.16 * noise2(x * 3.1 + 5.5, z * 3.1), ks = Math.floor(ph), f = ph - ks;
            floor -= wBank * STAIR * (0.55 + 0.45 * hash2(ks * 5, 61)) * (f < 0.76 ? f / 0.76 : sstep(1, 0.76, f));
            // Crushed snow: lumps a hand across pressed flat, crumbs between them.
            // Crushed smooth, with soft clods a hand across lying on it here and there.
            worley(x / 0.13 + 71, z / 0.16 + 23, w3);
            const clod = w3[2] > 0.62 ? Math.max(0, 1 - (w3[0] / 0.5) ** 2) : 0;
            floor += wBank * (0.022 * noise2(x * 6.1 + 1.7, z * 4.9) + 0.03 * (w3[2] - 0.5) * clod * clod);
          }
          if (wCrest > 0.01) {
            // Trodden clods: a rounded cap in each cell, drawn out along the line.
            worley(x / 0.15 + 11, z / 0.19 + 7, w3);
            const cap = Math.max(0, 1 - (w3[0] / 0.6) ** 2);
            floor += wCrest * (0.04 * Math.max(0, w3[2] - 0.3) * cap * cap + 0.02 * Math.abs(noise2(x * 5.5, z * 4.2)) + 0.006 * noise2(x * 21, z * 21));
          }
        }
        if (inside < 1) {
          const g = Math.exp(-(((d - 0.06) / (0.045 + 0.05 * wCrest)) ** 2));
          if (g > 0.004) {
            const lump = Math.max(0, noise2(x * 17, z * 17));
            // (Up the bank the spoil lies along the left margin; the right edge is a clean cut.)
            rim = g * (0.012 + 0.05 * lump * lump) * (wStart * (1 - 0.7 * wT) * (uu < 0 ? 1 : 0.3) + wBank * (uu < 0 ? 0.6 : 0.12) + wCrest * 0.5);
            if (wCrest > 0.01) {
              // Pushed-up lumps along the margins of the crest line, here and there.
              worley(x / 0.21 + 3, z / 0.24 + 19, w3);
              const cap = Math.max(0, 1 - (w3[0] / 0.56) ** 2);
              rim += g * wCrest * CREST_CLODS * (0.16 - 0.06 * sstep(-6.2, -7.0, z)) * Math.max(0, w3[2] - 0.45) * cap * cap;
            }
          }
        }
        // The right edge of the groove is a clean cut: the snow beside it stands up to the cut
        // instead of rolling down into it.
        if (inside < 1 && uu > 0) rim += (EDGE_LIFT + 0.35 * wStart) * wallLack(u, z) * sstep(0, 0.02, d);
        let shelf = 0;
        if (wT > 0 && inside < 1 && uu < 0) {
          // The shelf: old slabs trodden flat, each a hand or two across and a
          // little higher or lower than the next; its outer lip is worn round.
          shelf = sstep(0.09, -0.085, -uu - halfL);
          if (shelf > 0) rim = lerp(rim, -(SHELF_DEPTH + 0.015 * noise2(z * 1.1 + 8.8, x * 1.3)) + 0.05 * pads(x, z, 0.2, 0.26, 31, 0.3) - 0.014 + 0.006 * noise2(x * 9, z * 9), shelf * wT);
        }
        this.h[k] = endFade * (inside * floor + (1 - inside) * rim);
        // Trodden firm a boot's width beyond the hollow as well: a stray step there holds.
        // (Not right of the groove up the bank, where the firm snow ends at the cut.)
        const firm = 0.5 * (uu > 0 && wBank > 0 ? lerp(sstep(0.18, 0.12, d), sstep(0.08, 0.02, d), wBank) : sstep(0.18, 0.12, d));
        this.m[k] = endFade * Math.max(inside * (wStart * 0.62 + wBand * BAND_PACK + (1 - wStart - wBand) * CREST_PACK), shelf * wT * 0.62, Math.min(1, Math.max(0, rim) * 22) * 0.5, firm);
      }
    }

    // Broken slabs at the start, of every size: lying on the floor of the
    // trench, tipped in from its left edge, a few on the right edge.
    for (let z = zBeg - 0.1; z > -3.2; z -= deco.range(0.06, 0.2)) {
      const wS = sstep(-3.2, -2.0, z);
      if (deco() > 0.35 + 0.65 * wS) continue;
      const a = deco.range(0.07, 0.19), b = a * deco.range(0.5, 0.9);
      this.stampBlock(trackX(z) + deco.range(-0.2, 0.2), z, a, b, deco.range(-1.5, 1.5), deco.range(0.015, 0.06), deco.range(-0.3, 0.3), deco.range(-0.3, 0.3), deco() * 1000);
    }
    for (let z = zBeg - 0.15; z > -3.3; ) {
      const wS = sstep(-3.2, -2.0, z);
      const left = deco() < 0.72;
      const big = left && deco() < 0.5;
      const a = big ? deco.range(0.11, 0.22) : deco.range(0.05, 0.1), b = a * deco.range(0.5, 0.9);
      // On the right they hug the wall: the snow beyond it is where the axe goes.
      const off = left ? deco.range(0.14 + a * 0.6, 0.6) : deco.range(0.15, 0.3 - a);
      // Low: in this sun a plate throws a shadow three and a half times its height.
      const h = (big ? 0.6 * deco.range(0.06, 0.15) : deco.range(0.03, 0.08)) * (0.5 + 0.5 * wS);
      // The big plates lie nearly flat: tipped further they would stand in their own shade.
      const tip = big ? 0.45 : 1;
      // Those clear of the line have lain out a season: their corners are gone.
      const rd = left && off - Math.hypot(a, b) - 0.03 > 0.19;
      // They lie on the shelf, not across it from the lip.
      const sx = trackX(z) + (left ? -off : off);
      this.stampBlock(sx, z, a, b, deco.range(-1.5, 1.5), rd ? 0.5 * h : h, tip * deco.range(-0.45, 0.45), tip * deco.range(-0.5, 0.5), deco() * 1000, rd ? 0.03 : 0.016, rd ? Math.min(this.offset(sx, z), this.offset(sx + 0.8 * a, z), this.offset(sx + 0.4 * a, z)) : undefined, rd);
      z -= deco.range(0.04, 0.22) * (1 + 1.5 * (1 - wS));
    }
    // The shelf left of the line is a jumble of them: plates and blocks of crust of every
    // size, tilted, lying against and over each other, their tops in the sun.
    const jum = makeRng(seed * 5471 + 3);
    for (let z = zBeg - 0.05; z > -2.95; z -= jum.range(0.02, 0.075)) {
      const on = sstep(-2.95, -2.1, z), r1 = jum(), r2 = jum(), r3 = jum(), r4 = jum(), r5 = jum(), r6 = jum(), r7 = jum();
      if (r1 > on) continue;
      const big = r2 < 0.16, a = big ? 0.12 + 0.1 * r3 : 0.035 + 0.075 * r3 * r3 + 0.02 * r4, b = a * (0.5 + 0.45 * r4);
      // From the lip of the deep line out to the foot of the drift.
      // (Clear of the walked line: nothing here lies where the boots go.)
      const off = Math.max(0.13 + 0.4 * r5 + (big ? 0.05 : 0), Math.hypot(a, b) + 0.1);
      const tip = big ? 0.35 : 0.8;
      this.stampBlock(trackX(z) - off, z, a, b, (r6 - 0.5) * 3.1, (big ? 0.025 + 0.035 * r7 : 0.02 + 0.05 * r7) * (0.6 + 0.4 * on), tip * (r5 - 0.5), tip * (r7 - 0.5), r6 * 1000, r4 < 0.6 ? 0.035 : 0.014, undefined, r4 < 0.6);
    }
    // A few chunks along the ragged left margin of the bank.
    for (let z = -3.2; z > -5.4; z -= deco.range(0.15, 0.55)) {
      const a = deco.range(0.05, 0.13);
      this.stampBlock(trackX(z) - deco.range(0.3 + a, 0.6), z, a, a * deco.range(0.55, 0.9), deco.range(-1.5, 1.5), deco.range(0.035, 0.09), deco.range(-0.3, 0.3), deco.range(-0.3, 0.3), deco() * 1000, 0.03, undefined, true);
    }

    // A step kicked into the bank long ago is no level shelf any more: its floor has worn
    // down to most of the slope it was cut in. (Rise per metre toward the toe; 0 on easy ground.)
    const g2 = [0, 0];
    const worn = (x, z, yaw) => { T.gradient(x, z, 0.15, g2); const sl = -g2[0] * Math.sin(yaw) - g2[1] * Math.cos(yaw); return 0.86 * sl * sstep(0.25, 0.55, sl); };
    // (Where the bank is steep nothing is left of it but its tread in the staircase.)
    const STEEP = 0.86 * 0.6;
    // Older prints, half filled in: they overlap the line in no order.
    for (let pass = 0; pass < 3; pass++) {
      let z = -3.0 - deco.range(0, 0.4), side = pass % 2 === 0 ? -1 : 1;
      while (z > zEnd + 0.3) {
        const [, wBank, wCrest] = zone(z);
        const x = trackX(z) + deco.range(-1, 1) * (0.09 * wBank + 0.17 * wCrest);
        const sunk = deco.range(0.05, 0.1), yaw = deco.range(-0.4, 0.4), pitch = worn(x, z, yaw);
        // (In the groove up the bank: a dimple in its floor, no more.)
        const y = T.height(x, z) + lerp(-sunk, this.offset(x, z) - 0.25 * sunk, wBank);
        if (pitch < STEEP) this.stampBoot(x, z, yaw, side, y, { rim: 0.6 * (1 - wBank), points: false, quiet: true, pitch, wall: 0.02 + 0.015 * wBank });
        z -= deco.range(0.25, 0.6);
        side = -side;
      }
    }

    // Boot prints left by earlier parties: two overlapping passes.
    const offset = (x, z) => this._bil(this.h, x, z);
    const buried = [];
    for (let pass = 0; pass < 4; pass++) {
      let z = zBeg - rng.range(0, 0.3), side = pass % 2 === 0 ? -1 : 1;
      while (z > zEnd + 0.3) {
        const onBank = z < ROUTE.bankZ0 + 0.1 && z > ROUTE.bankZ1 - 0.1;
        const tx = trackX(z);
        const tan = (trackX(z - 0.2) - trackX(z + 0.2)) / 0.4; // dx per metre forward
        const yaw = -Math.atan(tan) + side * -0.1 + rng.range(-0.09, 0.09);
        const x = tx + side * rng.range(0.045, 0.085) + rng.range(-0.015, 0.015) + (pass > 1 ? rng.range(-0.05, 0.05) : 0);
        const base = T.height(x, z);
        const sink = onBank ? 0.5 * rng.range(0.075, 0.105) : z < -5.6 ? CREST_SINK * rng.range(0.085, 0.125) : rng.range(0.17, 0.215);
        const y = Math.min(base + offset(x, z) - 0.02, base - sink);
        const pitch = worn(x, z, yaw), dep = base + offset(x, z) - y;
        if (pitch < STEEP) this.stampBoot(x, z, yaw, side, y, { rim: onBank ? 0 : 0.3, points: !onBank, quiet: true, pitch, wall: onBank ? 0.03 : 0.013, pack: onBank ? BAND_PACK : 1 });
        this.addPrint({ x, z, yaw, y, fresh: false, pitch: pitch < STEEP ? pitch : -1, dep });
        if (Math.abs(z) > 0.55 && hash2(this.prints.length, 91) < 0.42) buried.push(x, z, offset(x + 0.13 * side, z + 0.05));
        z -= onBank ? rng.range(0.27, 0.32) : rng.range(0.35, 0.46);
        side = -side;
      }
    }
    // Some of them have since been buried again: a slab has slid over the
    // print, or the hole has filled with crumbs, up to the level beside it.
    for (let n = 0; n < buried.length; n += 3) {
      // (At the start the level beside it is the shelf, a hand above the walked line: there the
      // slab lies on the floor of the line, not across it.)
      const x = buried[n], z = buried[n + 1], lvl = Math.min(-0.02, buried[n + 2], -0.7 * TRENCH_DEPTH * sstep(-2.9, -2.3, z)) + deco.range(-0.01, 0.015);
      const [wStart] = zone(z);
      const a = deco.range(0.09, 0.17);
      if (wStart > 0.5) this.stampBlock(x + deco.range(-0.04, 0.04), z + deco.range(-0.06, 0.06), a, a * deco.range(0.55, 0.9), deco.range(-1.5, 1.5), 0, deco.range(-0.12, 0.12), deco.range(-0.12, 0.12), deco() * 1000, 0.016, lvl);
      // Up the bank and on the crest the fill is drifted crumbs, no higher than the floor of the groove.
      else this.stampBlock(x + deco.range(-0.04, 0.04), z + deco.range(-0.08, 0.08), a * 0.8, a * deco.range(0.5, 0.8), deco.range(-1.5, 1.5), 0, deco.range(-0.08, 0.08), deco.range(-0.08, 0.08), deco() * 1000, 0.05, Math.min(lvl, -0.07 * (1 - wStart) + 0.02 * sstep(-5.0, -5.9, z)));
    }
    // Trampled stopping place.
    for (let n = 0; n < 26; n++) {
      const z = ROUTE.restZ + rng.range(-0.85, 0.85), x = trackX(z) + rng.range(-0.5, 0.5);
      const side = rng() < 0.5 ? -1 : 1, yaw = rng.range(-2.6, 2.6);
      const y = T.height(x, z) - rng.range(0.07, 0.12);
      this.stampBoot(x, z, yaw, side, y, { rim: 0.8, points: true, quiet: true });
      this.addPrint({ x, z, yaw, y, fresh: false, pitch: 0, dep: 0.03 });
    }
    // Axe punctures beside the track, on the right.
    for (let z = zBeg - 0.4; z > zEnd + 0.5; z -= rng.range(0.6, 1.05)) {
      const x = trackX(z) + rng.range(0.34, 0.46);
      if (T.rockAt(x, z) < 0.3) this.stampHole(x, z, rng.range(0.012, 0.017), rng.range(0.05, 0.09), true);
    }

    // Crumbs kicked into the line on the bank and the crest, then the weather:
    // the old prints become soft hollows between lumps.
    for (let z = -3.2; z > zEnd; z -= deco.range(0.03, 0.14)) {
      const [, wBank, wCrest] = zone(z);
      if (deco() > 0.35 * wBank + wCrest) continue;
      const hw = halfWidth(z, 0, wBank, wCrest, 0);
      const r = deco.range(0.025, 0.06);
      this.stampLump(trackX(z) + deco.range(-1, 1) * (hw + 0.03), z, r, r * deco.range(0.3, 0.7), deco.range(1, 1.7), deco.range(0, 3.14));
    }
    const jS = Math.floor((-3.0 - IMP.z0) / c);
    this._soften(j0, jS, (z) => 0.7 * sstep(-3.4, -5.4, z) * sstep(zEnd - 0.6, zEnd + 0.6, z));
    this._collapse();

    // Clods kicked out of the line on the crest: chunks of every size, singly
    // and in heaps, along its sides and margins; more of them on the left.
    let heap = 0, hx = 0, hz = 0;
    for (let z = -5.0; z > zEnd; ) {
      const hw = halfWidth(z, 0, 0, 1, 0);
      const left = deco() < 0.62;
      const a = deco.range(0.035, 0.085) * (left && deco() < 0.25 ? 1.8 : 1);
      const off = left ? deco.range(0.12 + a, hw + 0.2) : deco.range(0.12 + a, 0.3);
      let x = trackX(z) + (left ? -off : off), zz = z;
      if (heap > 0) { x = hx + deco.range(-0.12, 0.12); zz = hz + deco.range(-0.14, 0.14); if (Math.abs(x - trackX(zz)) < 0.12 + a || x - trackX(zz) > 0.3) x = trackX(zz) - 0.12 - a - deco.range(0, 0.1); heap--; }
      else if (deco() < 0.3) { heap = 1 + Math.floor(deco() * 3); hx = x; hz = z; }
      // Past the step they lie flat: a knob in this sun throws a spike of shadow.
      this.stampBlock(x, zz, a, a * deco.range(0.6, 0.95), deco.range(-1.5, 1.5), a * deco.range(0.5, 1.1) * (1 - 0.45 * sstep(-6.2, -7.0, zz)), deco.range(-0.25, 0.25), deco.range(-0.25, 0.25), deco() * 1000, 0.03);
      if (heap === 0) z -= deco.range(0.08, 0.5);
    }

    // The churned strip on the crest, then everything the wind and the sun
    // have done to the snow beside the route.
    this._churn(seed, halfWidth);
    this._relief(seed, halfWidth);
    this._rw = null;

    // Loose fragments: few, of very mixed size, mostly along the margins.
    for (let z = zBeg; z > zEnd; z -= deco.range(0.02, 0.2)) {
      const [wStart, wBank, wCrest] = zone(z);
      if (deco() > 0.75 * wStart + 0.3 * wBank + 0.45 * wCrest) continue;
      const tx = trackX(z);
      const s = deco() < 0.62 ? -1 : 1;
      const off = deco() < 0.7 ? deco.range(0.18, 0.4) : deco.range(0.0, 0.75);
      const q = deco();
      const size = 0.008 + 0.018 * q * q + (deco() < 0.1 ? deco.range(0.006, 0.018) : 0);
      const d = { x: tx + s * off, z: z + deco.range(-0.02, 0.02), s: size, seed: deco() };
      // Only where the sun reaches: a free crumb in the shade reads as a dark speck.
      // None on the clean bench right of the trench at the start.
      if (!(s > 0 && wStart > 0.5) && T.sunlit(d.x, this.surface(d.x, d.z) + 0.03, d.z, 12)) this.debris.push(d);
    }
    if (fresh) BUILT.set(this.terrain, this._keep(seed));
    this._mark(0, 0, IMP.nx - 1, IMP.nz - 1);
  }

  // No old print is a clean hole any more. Its walls have crumbled into it and spindrift has
  // settled on its floor: what is left is a soft dent a finger or two above the floor the
  // boot once stood on. A boot set into it now goes through that to the old floor, and
  // leaves a print of its own.
  _collapse() {
    const T = this.terrain, c = IMP.cell, nx = IMP.nx, h = this.h, R = 0.27;
    for (let n = 0; n < this.prints.length; n++) {
      const p = this.prints[n];
      if (p.pitch < 0) continue;   // on the steep bank: never stamped
      // (Never up to the floor around it: it is still the hollow boots are set in.)
      const fill = Math.min(0.016 + 0.03 * hash2(n * 7.3, 51), 0.5 * p.dep), bank = Math.min(0.022, 0.35 * p.dep);
      const fx = -Math.sin(p.yaw), fz = -Math.cos(p.yaw);
      const i0 = Math.max(1, Math.floor((p.x - R - IMP.x0) / c)), i1 = Math.min(nx - 2, Math.ceil((p.x + R - IMP.x0) / c));
      const j0 = Math.max(1, Math.floor((p.z - R - IMP.z0) / c)), j1 = Math.min(IMP.nz - 2, Math.ceil((p.z + R - IMP.z0) / c));
      for (let j = j0; j <= j1; j++) {
        const pz = IMP.z0 + (j + 0.5) * c;
        for (let i = i0; i <= i1; i++) {
          const px = IMP.x0 + (i + 0.5) * c, dx = px - p.x, dz = pz - p.z;
          const a = dx * fx + dz * fz, sd = soleSD(a, dx * -fz + dz * fx);
          if (sd > 0.03) continue;
          // Deepest along the middle; banked up against the walls.
          const lvl = p.y + p.pitch * a + fill + 0.4 * fill * noise2(px * 37 + n, pz * 37) + bank * sstep(-0.05, 0.005, sd) - T.height(px, pz);
          const k = j * nx + i;
          if (lvl > h[k]) h[k] = lerp(h[k], lvl, sstep(0.03, -0.005, sd));
        }
      }
    }
  }

  // ------------------------------------------------------------ fine relief
  //
  // Both passes below only add to what buildTrack() has made, and neither
  // touches the walked line up to the top of the step: there the prints, the
  // floor between them and the walls stay exactly as they were stamped, so the
  // reference pass keeps its footing and its timing.

  // Per row: centre of the track and the half-width inside which nothing is
  // added. Past the step (z < -6.6) that is only the hollow itself.
  _rows(halfWidth) {
    if (this._rw) return this._rw;
    const c = IMP.cell, tx = new Float32Array(IMP.nz), keep = new Float32Array(IMP.nz), half = new Float32Array(IMP.nz);
    const zEnd = ROUTE.trackEndZ;
    for (let j = 0; j < IMP.nz; j++) {
      const z = IMP.z0 + (j + 0.5) * c;
      const wStart = sstep(-3.0, -1.9, z), wCrest = sstep(-4.9, -5.9, z);
      const wRest = sstep(ROUTE.restZ + 1.3, ROUTE.restZ + 0.3, z) * sstep(zEnd - 0.6, zEnd + 0.5, z);
      const hw = halfWidth(z, wStart, 1 - wStart - wCrest, wCrest, wRest);
      tx[j] = trackX(z); half[j] = hw;
      keep[j] = lerp(Math.max(hw + 0.08, 0.27), hw + 0.03, sstep(-6.6, -7.2, z)) * sstep(zEnd - 1.0, zEnd + 0.2, z);
    }
    return (this._rw = { tx, keep, half });
  }

  // The trodden strip on the crest: clods and crumbs between and beside the
  // old prints, so that the low sun finds lumps, and shadow only the hollows.
  _churn(seed, halfWidth) {
    const rnd = makeRng(seed * 15485863 + 29), c = IMP.cell, nx = IMP.nx, h = this.h, m = this.m;
    const { tx, half } = this._rows(halfWidth);
    const zEnd = ROUTE.trackEndZ, zTop = -6.6;
    const jA = Math.floor((zEnd - IMP.z0) / c), jB = Math.floor((zTop - IMP.z0) / c);
    // A clod: rounded block, flat-topped when big, lying on what is there.
    const clod = (x, z, a, b, yaw, hh, edge, sd) => {
      const cs = Math.cos(yaw), sn = Math.sin(yaw), R = Math.hypot(a, b) + 0.02;
      const i0 = Math.floor((x - R - IMP.x0) / c), i1 = Math.ceil((x + R - IMP.x0) / c);
      const j0 = Math.max(jA, Math.floor((z - R - IMP.z0) / c)), j1 = Math.min(jB, Math.ceil((z + R - IMP.z0) / c));
      const base = this.offset(x, z), mn = Math.min(a, b);
      const k1 = 0.62 + 0.3 * hash2(sd * 977 + 3, 11), k2 = 0.62 + 0.3 * hash2(sd * 977 + 7, 23);
      for (let j = j0; j <= j1; j++) {
        const pz = IMP.z0 + (j + 0.5) * c;
        for (let i = Math.max(1, i0); i <= Math.min(nx - 2, i1); i++) {
          const px = IMP.x0 + (i + 0.5) * c, dx = px - x, dz = pz - z;
          const p = dx * cs + dz * sn, q = -dx * sn + dz * cs, ap = p / a, aq = q / b;
          const e = roundE(ap, aq, k1, k2);
          if (e >= 1) continue;
          const w = sstep(0, edge, (1 - e) * mn), k = j * nx + i, cur = h[k];
          const top = base + hh * (0.8 + 0.2 * w) + 0.12 * p - 0.1 * q + 0.005 * noise2(px * 55 + sd, pz * 55);
          if (top > cur) h[k] = lerp(cur, top, w);
          if (0.35 * w > m[k]) m[k] = 0.35 * w;
        }
      }
    };
    for (let z = zTop; z > zEnd + 0.4; ) {
      const j = Math.floor((z - IMP.z0) / c), hw = half[j], t = tx[j];
      const on = sstep(zTop, zTop - 0.5, z) * sstep(zEnd + 0.4, zEnd + 1.2, z);
      const side = rnd() < 0.52 ? -1 : 1, q = rnd(), r5 = rnd(), r6 = rnd(), r7 = rnd(), r8 = rnd(), r9 = rnd();
      if (rnd() < on * CREST_CLODS) {
        if (q < 0.36) {
          // Along the margins: what each boot has shouldered aside.
          // Broken plates, wider than they are high: a knob in this sun throws a spike of shadow.
          const big = r5 < 0.4, a = big ? 0.085 + 0.075 * r6 : 0.05 + 0.04 * r6;
          clod(t + side * (hw + (r7 - 0.35) * 0.2 + a * 0.3), z, a, a * (0.6 + 0.35 * r8), (r9 - 0.5) * 3, 0.7 * a * (0.4 + 0.35 * r8), a * 0.75, r9 * 1000);
        } else {
          // Between the prints: crumbs and knobs, trodden half flat on the line itself.
          const r = 0.03 + 0.05 * r6 * r6, u = (r7 * 2 - 1) * (hw + 0.05);
          this.stampLump(t + u, z, r, r * (0.35 + 0.4 * r8) * (Math.abs(u) < 0.15 ? 0.6 : 1), 1 + 0.6 * r5, r9 * 3.14, 0.4);
        }
      }
      z -= 0.006 + 0.016 * rnd();
    }
  }

  // Relief of the snow beside the route, to 2.5 m either side: grain and
  // crust, low sastrugi drawn out along the wind, broken plates, pocks, crumbs
  // and clods, flutes on the steep faces of the drifts. All of it is height:
  // under the low sun every centimetre throws a shadow.
  _relief(seed, halfWidth) {
    const T = this.terrain, c = IMP.cell, nx = IMP.nx, h = this.h, m = this.m;
    const rnd = makeRng(seed * 104729 + 71);
    const { tx, keep, half } = this._rows(halfWidth);
    const zEnd = ROUTE.trackEndZ;
    const jA = Math.max(1, Math.floor((zEnd - 0.9 - IMP.z0) / c)), jB = IMP.nz - 2;
    const w3 = [0, 0, 0];
    // How much may be added at a cell: nothing on the walked line, in a hollow
    // or on rock.
    const guard = (i, j, x) => {
      const au = Math.abs(x - tx[j]), a = keep[j];
      if (au <= a || h[j * nx + i] < -0.004) return 0;
      return au >= a + 0.12 ? 1 : sstep(a, a + 0.12, au);
    };
    // flat: a crumb pressed level on top, with a steep rounded side, instead of a bell.
    const lump = (x, z, r, hh, asp, yaw, mk, flat = false) => {
      const cs = Math.cos(yaw), sn = Math.sin(yaw), R = r * Math.max(1, asp);
      const i0 = Math.max(1, Math.floor((x - R - IMP.x0) / c)), i1 = Math.min(nx - 2, Math.ceil((x + R - IMP.x0) / c));
      const j0 = Math.max(jA, Math.floor((z - R - IMP.z0) / c)), j1 = Math.min(jB, Math.ceil((z + R - IMP.z0) / c));
      const ia = 1 / (r * asp), ib = 1 / r;
      for (let j = j0; j <= j1; j++) {
        const pz = IMP.z0 + (j + 0.5) * c;
        for (let i = i0; i <= i1; i++) {
          const px = IMP.x0 + (i + 0.5) * c, dx = px - x, dz = pz - z;
          const p = (dx * cs + dz * sn) * ia, q = (-dx * sn + dz * cs) * ib, t = 1 - p * p - q * q;
          if (t <= 0) continue;
          const g = guard(i, j, px);
          if (g <= 0) continue;
          const k = j * nx + i;
          // A pock never goes deep enough to read as part of the groove.
          h[k] = Math.max(h[k] + g * hh * (flat ? sstep(0, 0.5, t) : t * t * (3 - 2 * t)), Math.min(h[k], -0.03));
          if (mk * t * g > m[k]) m[k] = mk * t * g;
        }
      }
    };
    // Rounded clod, steeper on one side, lying on the surface.
    const clod = (x, z, a, b, yaw, hh, sd) => {
      const cs = Math.cos(yaw), sn = Math.sin(yaw), R = Math.hypot(a, b) + 0.02;
      const i0 = Math.max(1, Math.floor((x - R - IMP.x0) / c)), i1 = Math.min(nx - 2, Math.ceil((x + R - IMP.x0) / c));
      const j0 = Math.max(jA, Math.floor((z - R - IMP.z0) / c)), j1 = Math.min(jB, Math.ceil((z + R - IMP.z0) / c));
      const base = this.offset(x, z), mn = Math.min(a, b);
      const k1 = 0.6 + 0.32 * hash2(sd * 977 + 3, 11), k2 = 0.6 + 0.32 * hash2(sd * 977 + 7, 23), edge = mn * (0.35 + 0.4 * hash2(sd * 31, 5));
      for (let j = j0; j <= j1; j++) {
        const pz = IMP.z0 + (j + 0.5) * c;
        for (let i = i0; i <= i1; i++) {
          const px = IMP.x0 + (i + 0.5) * c, dx = px - x, dz = pz - z;
          const p = dx * cs + dz * sn, q = -dx * sn + dz * cs, ap = p / a, aq = q / b;
          const e = roundE(ap, aq, k1, k2);
          if (e >= 1) continue;
          const g = guard(i, j, px);
          if (g <= 0) continue;
          const w = sstep(0, edge, (1 - e) * mn) * g, k = j * nx + i, cur = h[k];
          const top = base + hh * (0.75 + 0.25 * sstep(0, mn, (1 - e) * mn)) + 0.18 * hh * (ap - aq) + 0.004 * noise2(px * 60 + sd, pz * 60);
          if (top > cur) h[k] = lerp(cur, top, w);
          if (0.22 * w > m[k]) m[k] = 0.22 * w;
        }
      }
    };

    // --- what lies on the surface
    for (let z = IMP.z1 - 0.3; z > zEnd - 0.4; z -= 0.05) {
      const j = Math.floor((z - IMP.z0) / c), t = tx[j], a = keep[j] + 0.02;
      const wStart = sstep(-3.0, -1.9, z), wCrest = sstep(-4.9, -5.9, z), wBank = 1 - wStart - wCrest;
      // Crumbs thrown out of the line: thick beside it, thinning within a metre.
      // Past the step all of it lies in the trodden strip: the pillows beside it are clean.
      const past = wCrest * sstep(-6.2, -7.0, z);
      const nCr = 1.3 * wStart + 0.45 * wBank + 1.6 * wCrest;
      for (let n = rnd() < nCr % 1 ? Math.ceil(nCr) : Math.floor(nCr); n > 0; n--) {
        const side = rnd() < 0.58 ? -1 : 1, q = rnd(), r = 0.016 + 0.045 * q * q * q + (rnd() < 0.08 ? 0.03 : 0);
        const off = a + r + (side > 0 ? 0.55 - 0.25 * wCrest : 0.55 - 0.25 * past) * Math.pow(rnd(), 1.8);
        const hk = r * (0.3 + 0.35 * rnd()), asp = 1 + 0.7 * rnd(), yw = rnd() * 3.14;
        // At the start the snow right of the trench is clean: no crumbs on it.
        const zz = z + rnd() * 0.05;
        // On the crest they are chips of crust, lower than they are wide: a knob there throws a spike of shadow.
        const clear = side < 0 || off - r * asp > AXE_BAND;
        if ((past < 0.5 || rnd() < 0.5) && !(side > 0 && wStart > 0.5)) lump(t + side * off, zz, r, hk * (1 - (clear ? 0.6 : 0.4) * past), asp, yw, 0.25, clear && past > 0.5);
      }
      // Scattered further out, in drifts of their own.
      // None on the right shoulder of the crest: the wind keeps it clean.
      {
        const x = t + (rnd() * 2 - 1) * 2.3, zz = z + rnd() * 0.05, r = 0.02 + 0.05 * rnd() * rnd();
        if (noise2(x * 0.9 + 31.7, zz * 0.9 - 8.3) + 0.35 * rnd() > 0.28 && (x - t < 0.7 || wCrest < 0.5) && (past < 0.5 || Math.abs(x - t) < 0.6)) lump(x, zz, r * (1 + 0.8 * wStart), r * (0.18 + 0.25 * rnd()) * (1 - 0.5 * wStart), 1 + rnd(), rnd() * 3.14, 0); // at the start broad and low: part of the surface
        else { rnd(); rnd(); rnd(); }
      }
      // Clods: rounded lumps of old debris along the left margin of the bank,
      // chunks packed along both banks of the crest.
      // (Past the step the broken crust stamped below takes their place.)
      const nCl = 0.14 * wStart + 0.07 * wBank + 0.7 * wCrest * sstep(-6.2, -7.0, z);
      if (rnd() < nCl) {
        const left = rnd() < (wCrest > 0.5 ? 0.55 : 0.85), aa = 0.04 + (0.075 + 0.03 * past) * rnd() * rnd() + (rnd() < 0.12 ? 0.05 : 0);
        const off = a + aa + (wCrest > 0.5 ? (0.42 - 0.14 * past) * Math.pow(rnd(), 1.5) : 0.5 * rnd());
        const x = t + (left ? -off : off);
        // On the crest they are broken plates lying flat, not knobs.
        if (T.rockAt(x, z) < 0.2 && (left || wStart < 0.5)) {
          const bb = aa * (0.6 + 0.35 * rnd()), yw = (rnd() - 0.5) * 3, hh = aa * (0.55 - 0.33 * past + (0.5 - 0.25 * past) * rnd()) * (1 - 0.5 * wStart), sd = rnd() * 1000;
          if (past < 0.5 || (!left && off - aa - 0.02 < AXE_BAND)) clod(x, z, aa, bb, yw, hh, sd);
        } else { rnd(); rnd(); rnd(); rnd(); }
      }
      // Pocks: old holes of spike and pole, in groups beside the line on the right.
      // None at the start (the bench there has its boot dimples) or on the bank face.
      // They lie where the axe goes in, a hand or two from the line; further out the snow is clean.
      if (rnd() < 0.05) {
        const cx = t + a + 0.08 + 0.4 * rnd(), n = 3 + Math.floor(rnd() * 6);
        for (let q = 0; q < n; q++) { const r = 0.02 + 0.028 * rnd(), px = cx + (rnd() - 0.5) * 0.3, pz = z + (rnd() - 0.5) * 0.4, d = -r * (0.5 + 0.4 * rnd()); if (px - r - t < AXE_BAND) lump(px, pz, r, d, 1, 0, 0.3); }
      }
      // Mounds: low rounded heaps a foot or two across, old debris drifted over.
      // Up to the top of the step none within reach of the axe on the right.
      if (rnd() < 0.2 * wStart + 0.06 * wBank + 0.07 * wCrest) {
        const r = 0.07 + 0.1 * rnd(), left = rnd() < 0.5, lo = left ? a + r : (z > -6.6 ? Math.max(0.78, a + r) : a + r + 0.5);
        const x = t + (left ? -1 : 1) * (lo + (left ? 1.2 : 1.5) * rnd());
        // Hardly a swell on the wind-packed right, a heap on the left.
        // Nor past it: a heap on the lit margin of the strip stands in its own long shadow.
        if (T.rockAt(x, z) < 0.05 && z > -6.6) lump(x, z, r, r * (left ? 0.2 + 0.2 * rnd() : 0.1 + 0.1 * rnd()) * (1 - 0.5 * wStart), 1 + 0.8 * rnd(), rnd() * 3.14, 0);
        else { rnd(); rnd(); rnd(); }
      }
    }

    // Boot dimples on the bench right of the trench at the start: someone has stood here.
    for (let q = 0; q < 9; q++) {
      const z = 0.9 - 0.33 * q + 0.2 * (hash2(q * 7.1, 3.3) - 0.5);
      lump(trackX(z) + 0.55 + 0.6 * hash2(q * 3.7, 9.1), z, 0.065, -0.009, 1.9, 1.57 + (hash2(q, 5.5) - 0.5) * 0.8, 0.4);
    }

    // --- the surface itself
    // Worked out on every second cell each way and spread to the rest: nothing
    // in it is finer than that, and the crisp things above are stamped cell by cell.
    const half2 = nx >> 1;
    // The face of the bank between its foot and its lip: 1 on it, by row.
    const faceW = (z) => sstep(-3.0, -3.45, z) * sstep(-5.9, -5.5, z);
    const wFace = new Float32Array((IMP.nz >> 1) + 1);
    for (let j = 0; j < IMP.nz; j += 2) wFace[j >> 1] = faceW(IMP.z0 + (j + 0.5) * c);
    const relief = (j, R) => {
      R.fill(0);
      const z = IMP.z0 + (j + 0.5) * c, t = tx[j];
      const wStart = sstep(-3.0, -1.9, z), wCrest = sstep(-4.9, -5.9, z), wBank = 1 - wStart - wCrest;
      const endF = sstep(zEnd - 0.9, zEnd + 0.3, z) * sstep(IMP.z1 - 0.05, IMP.z1 - 0.5, z);
      if (endF <= 0) return;
      const IA = Math.max(1, Math.floor((t - 2.3 - IMP.x0) / c) >> 1), IB = Math.min(half2 - 2, (Math.ceil((t + 2.7 - IMP.x0) / c) >> 1) + 1);
      const rocky = (z < -0.6 && z > -6.2) || Math.abs(z - ROUTE.outcropZ) < 3.2;
      // Bold where the sun rakes the snow; light on the bank face, which is
      // climbed in shade with the camera close to it.
      const bold = wStart + wCrest + 0.3 * wBank;
      // Past the step the lumpy ground is the trodden strip alone: the pillows
      // either side of it are wind-packed and smooth.
      const past = wCrest * sstep(-6.2, -7.0, z);
      let p1 = 0, p2 = 0, pi = 0;
      for (let I = IA; I <= IB; I++) {
        const x = IMP.x0 + (2 * I + 0.5) * c, u = x - t, au = u < 0 ? -u : u;
        let g = endF * (u < 0 ? sstep(2.3, 1.7, au) : sstep(2.7, 2.0, au));
        if (g <= 0) continue;
        if (rocky && (u > 0.6 || u < -0.2)) { const rk = T.rockAt(x, z); if (rk > 0) g *= Math.max(0, 1 - rk * 3); }
        if (g <= 0) continue;
        // Wind frame: sastrugi lie along (0.8, -0.6), the sun strikes across them.
        const al = 0.8 * x - 0.6 * z, cr = 0.6 * x + 0.8 * z;
        // The right shoulder of the crest is wind-polished: less of everything.
        const smooth = 1 - 0.5 * wCrest * sstep(0.9, 1.5, u);
        // Patchiness changes slowly: one sample serves two.
        if (I >= pi) { p1 = noise2(x * 0.62 + 5.1, z * 0.62 - 2.3); p2 = noise2(x * 1.9 - 7.7, z * 1.9 + 4.2); pi = I + 2; }
        // Grain and crust, everywhere, heavier in patches: knobs with creases
        // between them, a hand across and smaller.
        const n1 = noise2(x * 12.3 + 1.7, z * 12.3), n2 = noise2(x * 17.1 - 3.1, z * 17.1 + 9.2);
        const off = past > 0 ? past * sstep(0.45, 0.85, au) : 0;
        let r = (0.55 + 0.5 * p2) * smooth * (0.5 + 0.5 * bold) * (1 - 0.4 * off) * (0.013 * ((n1 < 0 ? -n1 : n1) - 0.22) + 0.007 * ((n2 < 0 ? -n2 : n2) - 0.22));
        // Close to the line the snow is old debris drifted over: low mounds a
        // foot across, and on them rounded lumps the size of a fist, in patches.
        // At the start the drift on the left and the bench on the right are smooth.
        const wT = sstep(-2.6, -1.9, z);
        const nb = bold * (1 - 0.92 * wCrest * sstep(0.65, 1.15, u)) * (u < 0 ? sstep(1.9, 0.8, au) : sstep(2.3, 1.0, au)) * (1 - off) * (1 - (u < 0 ? 0.75 : 0.55) * wT);
        // The taller lumps lie within a pace of the line.
        const tall = (0.045 - 0.025 * past - 0.035 * wT) * sstep(1.3, 0.45, au);
        // Nothing below changes the band where the axe goes in (ch = 0 there).
        const ch = u < 0 ? 1 : sstep(AXE_BAND, AXE_BAND + 0.12, u);
        if (nb > 0.02) {
          // Mounds pressed together: rounded tops, creases between.
          const mo = noise2(x * 3.6 + 7.1, z * 3.6 - 1.9);
          r += nb * 0.05 * ((mo < 0 ? -mo : mo) - 0.2);
          const cov = sstep(-0.45, 0.2, p2 + 0.7 * p1 + 0.25);
          if (cov > 0) {
            // Two loose grids of lumps laid over each other; where two meet, the taller shows.
            let top = 0;
            for (let q = 0; q < 2; q++) {
              const gx = x / (q ? 0.14 : 0.11) + q * 13.37, gz = z / (q ? 0.12 : 0.13) - q * 5.21, cx = Math.floor(gx), cz = Math.floor(gz);
              const id = hash2(cx * 3 + 1 + q * 71, cz * 7 + 5);
              if (id < 0.22) continue;
              const rad = 0.2 + 0.26 * id, jit = 1 - 2 * rad;
              const dx = gx - (cx + rad + jit * hash2(cx + q * 19, cz)), dz = gz - (cz + rad + jit * hash2(cx + 57, cz - 113 - q * 7));
              const tt = 1 - (dx * dx + dz * dz) / (rad * rad);
              if (tt > 0) { const v = (0.009 + tall * (id - 0.22) * (id - 0.22)) * tt * (1.6 - 0.6 * tt); if (v > top) top = v; }
            }
            // Past the step the margins of the strip are broken crust (stamped below), not lumps.
            r += nb * cov * top * (1 - 0.7 * past * ch);
          }
        }
        if (past > 0) {
          // The margins of the strip on the crest: trodden debris frozen into
          // pads a foot across, each a little higher or lower than the next.
          const sz = past * sstep(0.24, 0.4, au) * sstep(1.05, 0.7, au);
          // (Level on top, with steep rounded edges: a cushion in this sun throws a pointed shadow.)
          if (sz > 0.02) r += sz * (ch < 1 ? (1 - ch) * (0.075 * pads(x, z, 0.27, 0.33, 23) - 0.03) : 0) + sz * (ch > 0 ? ch * (0.05 * pads(x, z, 0.27, 0.33, 23, 0.35) - 0.022) : 0);
          // The pillows beyond: wind-packed, with low swells a foot or two long.
          // Over them the wind crust lies in broad plates with curved edges, a finger thick.
          if (off > 0.02) { const sw = noise2(x * 3.1 + 2.7, z * 2.3 - 6.1); r += off * (0.012 * ((sw < 0 ? -sw : sw) - 0.25) + 0.014 * (pads(x, z, 0.5, 0.62, 41, 0.6) - 0.45)); }
        }
        // Up the steep bank the wind-packed snow shows its layers: faint
        // ledges along the slope, a hand apart.
        // (The bank itself is done cell by cell in face(); here the steep sides of the
        // drifts and of the crest, where the layers are further apart.)
        const steep = Math.hypot(T._bil(T.sx, x, z), T._bil(T.sz, x, z));
        const wL = (1 - wFace[j >> 1]) * sstep(0.32, 0.6, steep) * sstep(1.7, 1.1, steep) * ch;
        if (wL > 0.02) {
          let ph = T.height(x, z) / 0.105 + 0.7 * noise2(x * 0.8 + 3.1, z * 0.8 - 1.7);
          const k0 = Math.floor(ph);
          ph -= k0;
          r += wL * (0.004 + 0.009 * hash2(k0, 77)) * ((ph < 0.3 ? ph / 0.3 : (1 - ph) / 0.7) - 0.45);
        }
        // Sastrugi: long ridges a hand apart, each with a steep face away from the sun.
        // Only where the snow lies back: drawn down a steep face they read as scratches.
        const sa = sstep(-0.12, 0.3, p1 + 0.25 * p2) * (u > 0 ? 1 : 0.55 + 0.45 * wCrest) * (1 - ch * sstep(0.3, 0.55, steep));
        if (sa > 0) {
          let ph = cr * 12.5 + 2.1 * noise2(al * 0.7 + 3.3, cr * 1.9) + 0.35 * noise2(al * 2.9, cr * 5.3 + 7.7);
          ph -= Math.floor(ph);
          r += sa * (1 + 0.8 * wBank * (1 - ch)) * (0.0035 + 0.003 * (0.5 + 0.5 * p2)) * ((ph < 0.22 ? ph / 0.22 : (1 - ph) / 0.78) - 0.45);
        }
        // Broken wind crust: plates a hand or two across, tilted, with open joints.
        // (Hardly any on the smooth drift and bench at the start.)
        const pl = sstep(0.08, 0.4, -p1 + 0.3 * p2) * (u < 0 ? 1 : 0.45) * (0.4 + 0.6 * wStart + 0.3 * wBank) * (1 - 0.75 * wT);
        if (pl > 0) {
          worley(x / 0.17 + 9.5, z / 0.21 - 4.5, w3);
          const e = w3[1] - w3[0];
          r += pl * ((w3[2] - 0.5) * 0.03 * sstep(0, 0.1, e) - 0.008 * sstep(0.09, 0, e));
        }
        // Finer crust over it: scales a hand across, each a finger higher or
        // lower than the next, so that every edge throws a line of shadow.
        const cu = nb * sstep(-0.35, 0.15, p2 - 0.5 * p1);
        if (cu > 0.02) {
          worley(x / 0.095 - 2.5, z / 0.115 + 6.5, w3);
          r += cu * (w3[2] - 0.5) * 0.03 * sstep(0, 0.12, w3[1] - w3[0]);
        }
        R[I] = g * r;
      }
    };
    // Added only outside the walked line and never into a hollow.
    const lay = (j, Ra, Rb) => {
      const t = tx[j], a = keep[j], row = j * nx;
      const iA = Math.max(2, Math.floor((t - 2.32 - IMP.x0) / c)), iB = Math.min(nx - 3, Math.ceil((t + 2.72 - IMP.x0) / c));
      for (let i = iA; i <= iB; i++) {
        const u = IMP.x0 + (i + 0.5) * c - t, au = u < 0 ? -u : u;
        if (au <= a) continue;
        const cur = h[row + i];
        if (cur < -0.004) continue;
        const I = i >> 1;
        const r = i & 1 ? 0.25 * (Ra[I] + Ra[I + 1] + Rb[I] + Rb[I + 1]) : 0.5 * (Ra[I] + Rb[I]);
        if (r === 0) continue;
        const v = cur + (au >= a + 0.12 ? r : r * sstep(a, a + 0.12, au));
        h[row + i] = v < -0.03 && v < cur ? Math.min(cur, -0.03) : v;
      }
    };
    let Ra = new Float32Array(half2), Rb = new Float32Array(half2);
    relief(jA, Ra);
    for (let j = jA; j <= jB; j += 2) {
      relief(Math.min(j + 2, jB), Rb);
      lay(j, Ra, Ra);
      if (j < jB) lay(j + 1, Ra, Rb);
      const sw = Ra; Ra = Rb; Rb = sw;
    }

    // --- the face of the bank
    // It is climbed in shade with the eyes a metre from it, so it is worked out
    // cell by cell: wind-packed snow scoured into layers that follow the slope,
    // each ending downhill in a low scarp; windows where the top layer is gone;
    // a crust of scales a few fingers across.
    {
      // Where the snow lies in shade, from the approach to the lip (a coarse map,
      // softened): there the skin of the snow is worked out too, grain by grain.
      const SZ0 = -6.8, SZ1 = -1.0, SX = 2.6, sc = 0.08, snx = Math.ceil(2 * SX / sc) + 1, snz = Math.ceil((SZ1 - SZ0) / sc) + 1;
      let shd = new Float32Array(snx * snz);
      for (let q = 0; q < snz; q++) {
        const z = SZ0 + q * sc, t = trackX(z);
        for (let p = 0; p < snx; p++) { const x = t - SX + p * sc; shd[q * snx + p] = T.sunlit(x, T.height(x, z) + 0.03, z, 14) ? 0 : 1; }
      }
      for (let pass = 0; pass < 2; pass++) {
        const o = new Float32Array(shd.length);
        for (let q = 0; q < snz; q++) for (let p = 0; p < snx; p++) {
          let m = 1;
          for (let dq = -1; dq <= 1; dq++) for (let dp = -1; dp <= 1; dp++) {
            const qq = q + dq, pp = p + dp;
            m = Math.min(m, qq < 0 || qq >= snz || pp < 0 || pp >= snx ? 0 : shd[qq * snx + pp]);
          }
          o[q * snx + p] = pass ? 0.25 * shd[q * snx + p] + 0.75 * m : m; // only well inside the shade
        }
        shd = o;
      }
      const shade = (u, z) => {
        const fp = (u + SX) / sc, fq = (z - SZ0) / sc, p = Math.floor(fp), q = Math.floor(fq);
        if (p < 0 || q < 0 || p >= snx - 1 || q >= snz - 1) return 0;
        const a = fp - p, b = fq - q, k = q * snx + p;
        return (shd[k] * (1 - a) + shd[k + 1] * a) * (1 - b) + (shd[k + snx] * (1 - a) + shd[k + snx + 1] * a) * b;
      };
      const j0 = Math.max(jA, Math.floor((SZ0 + 0.1 - IMP.z0) / c)), j1 = Math.min(jB, Math.ceil((-1.6 - IMP.z0) / c));
      for (let j = j0; j <= j1; j++) {
        // (The lip above the face is nearly smooth: wind-packed, not scoured.)
        const z = IMP.z0 + (j + 0.5) * c, t = tx[j], a = keep[j], row = j * nx, top = 1 - 0.8 * sstep(-4.9, -5.4, z), wz = faceW(z) * top;
        const iA = Math.max(2, Math.floor((t - 2.3 - IMP.x0) / c)), iB = Math.min(nx - 3, Math.ceil((t + 2.5 - IMP.x0) / c));
        for (let i = iA; i <= iB; i++) {
          const x = IMP.x0 + (i + 0.5) * c, u = x - t, au = u < 0 ? -u : u;
          if (au <= a) continue;
          const cur = h[row + i];
          if (cur < -0.004 && au < a + 0.3) continue; // a print, an axe hole
          let side = (u < 0 ? sstep(2.3, 1.7, au) : sstep(2.5, 1.9, au)) * (au >= a + 0.12 ? 1 : sstep(a, a + 0.12, au));
          if (u > 0.6) { const rk = T.rockAt(x, z); if (rk > 0) side *= Math.max(0, 1 - rk * 3); }
          if (side <= 0) continue;
          // (Not on the approach, which is seen from a distance.)
          const ws = side * shade(u, z) * sstep(-1.6, -2.4, z) * top;
          if (ws > 0) {
            // The scales the crust breaks into, a few fingers across, with open joints.
            worley(x / 0.047 + 2.5, z / 0.058 - 6.5, w3);
            const jn = w3[1] - w3[0];
            h[row + i] = cur + ws * ((w3[2] - 0.5) * 0.011 * sstep(0, 0.2, jn) - 0.005 * sstep(0.14, 0, jn));
          }
          const g = wz * side;
          if (g <= 0) continue;
          const cur2 = h[row + i];
          // Layers: every one its own thickness, strong in places and faint in others.
          const ph = T.height(x, z) / 0.078 + 1.5 * noise2(x * 0.8 + 3.1, z * 0.8 - 1.7) + 0.3 * noise2(x * 2.9 + 1.3, z * 2.9 + 5.5);
          const k0 = Math.floor(ph), f = ph - k0, ak = hash2(k0, 77);
          const patch = 0.25 + 0.75 * sstep(-0.3, 0.3, noise2(x * 1.3 - 4.4, z * 1.3 + 8.1));
          let r = (0.004 + 0.02 * ak * ak) * patch * ((f < 0.2 ? sstep(0, 0.2, f) : 1 - (f - 0.2) / 0.8) - 0.45);
          // Thin sheets within each layer.
          // (They come and go, and wander: never a run of even lines.)
          let f2 = ph * 2.1 + 1.1 * noise2(x * 2.3 - 2.2, z * 2.3 + 0.7) + 0.35 * noise2(x * 7.1 + 5.2, z * 7.1 - 3.3);
          f2 -= Math.floor(f2);
          r += 0.008 * sstep(-0.35, 0.25, noise2(x * 1.7 + 31.3, z * 2.6 - 17.1)) * ((f2 < 0.25 ? f2 / 0.25 : (1 - f2) / 0.75) - 0.5);
          // Windows scoured through the top layer, and here and there through the next.
          const wn = noise2(x * 1.9 + 11.3, z * 1.5 - 4.9) + 0.3 * noise2(x * 5.3 - 2.2, z * 5.3 + 7.1);
          if (wn > 0.16) r -= 0.016 * sstep(0.16, 0.2, wn) + 0.013 * sstep(0.46, 0.5, wn);
          const v = cur2 + g * r;
          h[row + i] = v < -0.03 && v < cur2 ? Math.min(cur2, -0.03) : v;
        }
      }
    }

    // --- broken wind crust
    // Plates and blocks a hand to a forearm across, level on top, tilted, lying
    // over each other, each with a steep rounded edge. Under the low sun their
    // tops are lit and their edges throw short blunt shadows.
    const plate = (x, z, a, b, yaw, hh, ta, tb, edge, sd, mk, wob = 0.1, wf = 1.4 / a) => {
      const cs = Math.cos(yaw), sn = Math.sin(yaw), R = Math.hypot(a, b) * (1 + wob) + 0.02;
      const i0 = Math.max(1, Math.floor((x - R - IMP.x0) / c)), i1 = Math.min(nx - 2, Math.ceil((x + R - IMP.x0) / c));
      const j0 = Math.max(jA, Math.floor((z - R - IMP.z0) / c)), j1 = Math.min(jB, Math.ceil((z + R - IMP.z0) / c));
      // It lies on the snow as it was before any plate (where two overlap, the higher
      // shows), and on the lowest of it: not perched on a clod.
      const gAt = (qx, qz) => ground[(Math.floor((qz - IMP.z0) / c) - jG) * nx + Math.floor((qx - IMP.x0) / c)];
      const ex = 0.6 * a * cs, ez = 0.6 * a * sn, fx = -0.6 * b * sn, fz = 0.6 * b * cs;
      const base = Math.min(gAt(x, z), gAt(x + ex, z + ez), gAt(x - ex, z - ez), gAt(x + fx, z + fz), gAt(x - fx, z - fz)), mn = Math.min(a, b);
      const k1 = 0.55 + 0.4 * hash2(sd * 977 + 3, 11), k2 = 0.55 + 0.4 * hash2(sd * 977 + 7, 23);
      for (let j = j0; j <= j1; j++) {
        const pz = IMP.z0 + (j + 0.5) * c, t = tx[j], kp = keep[j];
        for (let i = i0; i <= i1; i++) {
          const px = IMP.x0 + (i + 0.5) * c, dx = px - x, dz = pz - z;
          const p = dx * cs + dz * sn, q = -dx * sn + dz * cs;
          // Its outline is bent: no edge of it is straight.
          const e = roundE(p / a, q / b, k1, k2) + wob * noise2(px * wf + sd, pz * wf - sd);
          if (e >= 1) continue;
          const u = px - t, au = u < 0 ? -u : u;
          if (au <= kp || (u > 0 && u < AXE_BAND)) continue;
          const k = j * nx + i, cur = h[k];
          if (cur < -0.004 && au < kp + 0.25) continue;
          const top = base + hh + ta * p + tb * q;
          if (top <= cur) continue;
          const w = sstep(0, edge, (1 - e) * mn) * (au >= kp + 0.06 ? 1 : sstep(kp, kp + 0.06, au));
          h[k] = lerp(cur, top, w);
          if (mk * w > m[k]) m[k] = mk * w;
        }
      }
    };
    const jG = Math.max(jA, Math.floor((zEnd - IMP.z0) / c));

    // --- wind crust on the crest
    // Past the step the wind has scoured the packed snow into sheets that lie
    // over each other like shingles: each ends in a scarp a finger or two high,
    // and the scarps wander. Those that face away from the sun throw a line of
    // shadow; the others catch the light.
    {
      // (Along the first paces of the crest only: further on they are too fine to be seen from the line.)
      const j0 = Math.max(jG, Math.floor((-14.6 - IMP.z0) / c)), j1 = Math.min(jB, Math.ceil((-6.2 - IMP.z0) / c));
      for (let j = j0; j <= j1; j++) {
        const z = IMP.z0 + (j + 0.5) * c, t = tx[j], a = keep[j], row = j * nx;
        const on = sstep(-6.2, -7.0, z) * sstep(zEnd + 0.2, zEnd + 1.2, z) * (1 - 0.65 * sstep(-9.5, -10.5, z)) * sstep(-14.5, -13.3, z);
        if (on <= 0) continue;
        const rocky = Math.abs(z - ROUTE.outcropZ) < 3.2;
        const iA = Math.max(2, Math.floor((t - 2.0 - IMP.x0) / c)), iB = Math.min(nx - 3, Math.ceil((t + 2.2 - IMP.x0) / c));
        for (let i = iA; i <= iB; i++) {
          const x = IMP.x0 + (i + 0.5) * c, u = x - t, au = u < 0 ? -u : u;
          if (au <= a || (u > 0 && u < AXE_BAND)) continue;
          const cur = h[row + i];
          if (cur < -0.004 && au < a + 0.25) continue;
          let g = on * (u < 0 ? sstep(1.35, 0.85, au) * (au >= a + 0.1 ? 1 : sstep(a, a + 0.1, au)) : sstep(2.2, 1.6, au) * sstep(AXE_BAND, AXE_BAND + 0.1, u));
          if (rocky && g > 0) { const rk = T.rockAt(x, z); if (rk > 0) g *= Math.max(0, 1 - rk * 3); }
          if (g <= 0) continue;
          const n = noise2(x * 1.7 + 21.3, z * 1.4 - 9.1), n2 = noise2(x * 4.9 - 3.3, z * 4.9 + 6.6);
          const tt = 5.5 * n + 1.5 * n2 + 1.6 * (0.906 * x + 0.423 * z);
          const k0 = Math.floor(tt), f = tt - k0;
          // Strong in places, faint in others; every sheet its own thickness.
          // Thicker beside the strip; on the open drifts hardly more than a line.
          const amp = (0.002 + (0.006 + 0.012 * sstep(0.95, 0.55, au)) * hash2(k0, 131)) * (0.45 + 0.55 * sstep(-0.3, 0.2, n2 - n));
          h[row + i] = cur + g * amp * ((f < 0.15 ? sstep(0, 0.15, f) : 1 - (f - 0.15) / 0.85) - 0.45);
        }
      }
    }
    const ground = h.slice(jG * nx, (Math.min(jB, Math.ceil((-3.0 - IMP.z0) / c)) + 1) * nx);
    const rc = makeRng(seed * 7477 + 5);
    // Beside the groove up the bank: what the boots have broken out of its edge,
    // mostly on the left.
    for (let z = -3.25; z > -5.75; z -= 0.02) {
      const j = Math.floor((z - IMP.z0) / c), t = tx[j], a = keep[j];
      const r1 = rc(), r2 = rc(), r3 = rc(), r4 = rc(), r5 = rc(), r6 = rc(), r7 = rc();
      const left = r2 < 0.8;
      if (r1 > (left ? 0.45 : 0.15) * (1 - 0.8 * sstep(-4.9, -5.4, z))) continue; // few on the lip
      const pa = 0.025 + 0.06 * r3 * r3 + (r4 < 0.1 ? 0.04 : 0), pb = pa * (0.55 + 0.4 * r5), R = Math.hypot(pa, pb);
      const off = (left ? a : Math.max(a, AXE_BAND)) + R + (left ? 0.45 : 0.35) * r6 * r6;
      const x = t + (left ? -off : off);
      if (T.rockAt(x, z) > 0.05) continue;
      plate(x, z, pa, pb, (r7 - 0.5) * 3.1, Math.min(0.05, 0.012 + pa * (0.25 + 0.4 * r4)), 0.3 * (r5 - 0.5), 0.3 * (r6 - 0.5), 0.01 + 0.006 * r1, r7 * 1000, 0.2);
    }
    // On the crest past the step.
    for (let z = -6.3; z > zEnd + 0.3; z -= 0.02) {
      const j = Math.floor((z - IMP.z0) / c), t = tx[j], a = keep[j];
      // (Most broken in the first paces past the step; further on a third of it.)
      const on = sstep(-6.3, -7.0, z) * sstep(zEnd + 0.3, zEnd + 1.2, z) * (1 - 0.65 * sstep(-9.5, -10.5, z));
      // The margins of the trodden strip: blocks of broken crust, thick, tilted, crowded.
      for (let side = -1; side <= 1; side += 2) {
        const r1 = rc(), r2 = rc(), r3 = rc(), r4 = rc(), r5 = rc(), r6 = rc(), r7 = rc();
        if (r1 > 0.55 * on) continue;
        const pa = r2 < 0.15 ? 0.1 + 0.05 * r3 : 0.035 + 0.05 * r3, pb = pa * (0.55 + 0.4 * r4), R = Math.hypot(pa, pb);
        // (Near the strip: alone on the open drift a plate is a disc with a hooked shadow.)
        const off = (side < 0 ? a : Math.max(a, AXE_BAND)) + 0.75 * R + 0.3 * Math.pow(r5, 1.5);
        const x = t + side * off;
        if (T.rockAt(x, z) > 0.05) continue;
        plate(x, z, pa, pb, (r6 - 0.5) * 3.1, Math.min(0.09, 0.02 + pa * (0.35 + 0.5 * r7)), 0.7 * (r4 - 0.5), 0.7 * (r7 - 0.5), 0.01 + 0.008 * r2, r6 * 1000, 0.3);
      }
    }
    this._windCut(seed);
  }

  // The crest past the step, clear of the line. There the snow is hard and the wind has
  // cut it: what the passes above have laid on it (pads, lumps, crumbs, round plates) is
  // all but swept off, and in its place lie sastrugi, a thin crust, and along the margins
  // of the trodden strip a few angular blocks of broken crust. Nothing changes within a
  // boot's length of the line, in the band right of it where the axe goes in, or on the
  // ground left of the line that the outcrop stands on.
  _windCut(seed) {
    const T = this.terrain, c = IMP.cell, nx = IMP.nx, h = this.h, m = this.m, half2 = nx >> 1;
    const zEnd = ROUTE.trackEndZ, Z0 = -6.05;
    const jA = Math.max(2, Math.floor((zEnd - 0.9 - IMP.z0) / c) & ~1), jB = Math.min(IMP.nz - 3, Math.ceil((Z0 - IMP.z0) / c));
    // 1 where the ground is the wind's, 0 where it is the line's.
    const clear = (u, z) => {
      const k = sstep(Z0, Z0 - 0.7, z) * sstep(zEnd - 0.9, zEnd + 0.3, z) * (u < 0 ? sstep(0.46, 0.58, -u) : sstep(0.58, 0.7, u));
      return u < 0 && z < -16.2 ? k * (1 - sstep(-16.2, -17.0, z) * sstep(-24.4, -23.6, z)) : k;
    };
    // On every second cell each way: [how much of what lies there is swept off, what the wind has cut].
    const row = (j, K, R) => {
      K.fill(0); R.fill(0);
      const z = IMP.z0 + (j + 0.5) * c, t = trackX(z), lp = crestLip(z);
      if (clear(-1, z) <= 0 && clear(1, z) <= 0) return;
      const rocky = Math.abs(z - ROUTE.outcropZ) < 3.6;
      const IA = Math.max(1, Math.floor((t - 2.3 - IMP.x0) / c) >> 1), IB = Math.min(half2 - 2, (Math.ceil((t + 2.7 - IMP.x0) / c) >> 1) + 1);
      for (let I = IA; I <= IB; I++) {
        const x = IMP.x0 + (2 * I + 0.5) * c, u = x - t;
        let cl = clear(u, z);
        if (cl <= 0) continue;
        if (rocky) { const rk = T.rockAt(x, z); if (rk > 0) cl *= Math.max(0, 1 - rk * 3); if (cl <= 0) continue; }
        // The smooth face below the right shoulder keeps its fine crust; so does the flank below the left lip.
        const top = u < 0 ? sstep(lp + 0.45, lp + 0.05, -u) : sstep(2.3, 1.6, u);
        K[I] = 0.85 * cl * top;
        // Sastrugi: none on the smooth snow right of the line where the step comes up,
        // lighter out on the shoulder, and in patches everywhere.
        const sg = cl * top * (u < 0 ? 1 : sstep(-7.4, -8.4, z) * (1 - 0.5 * sstep(1.1, 1.6, u))) * (0.3 + 0.7 * sstep(-0.35, 0.15, noise2(x * 0.62 + 5.1, z * 0.62 - 2.3)));
        const n1 = noise2(x * 12.3 + 1.7, z * 12.3);
        R[I] = (sg > 0.02 ? sg * 0.055 * (sastrugi(x, z) - 0.12) : 0) + cl * top * 0.006 * ((n1 < 0 ? -n1 : n1) - 0.22);
      }
    };
    const lay = (j, Ka, Kb, Ra, Rb) => {
      const z = IMP.z0 + (j + 0.5) * c, t = trackX(z), o = j * nx;
      const iA = Math.max(2, Math.floor((t - 2.32 - IMP.x0) / c)), iB = Math.min(nx - 3, Math.ceil((t + 2.72 - IMP.x0) / c));
      for (let i = iA; i <= iB; i++) {
        const I = i >> 1;
        const k = i & 1 ? 0.25 * (Ka[I] + Ka[I + 1] + Kb[I] + Kb[I + 1]) : 0.5 * (Ka[I] + Kb[I]);
        if (k <= 0) continue;
        // Exactly nothing where the line's ground begins, whatever the neighbours say.
        const u = IMP.x0 + (i + 0.5) * c - t;
        if (u < 0 ? u > -0.46 : u < 0.58) continue;
        h[o + i] = h[o + i] * (1 - k) + (i & 1 ? 0.25 * (Ra[I] + Ra[I + 1] + Rb[I] + Rb[I + 1]) : 0.5 * (Ra[I] + Rb[I]));
      }
    };
    let Ka = new Float32Array(half2), Kb = new Float32Array(half2), Ra = new Float32Array(half2), Rb = new Float32Array(half2);
    row(jA, Ka, Ra);
    for (let j = jA; j <= jB; j += 2) {
      row(Math.min(j + 2, jB), Kb, Rb);
      lay(j, Ka, Ka, Ra, Ra);
      if (j < jB) lay(j + 1, Ka, Kb, Ra, Rb);
      let sw = Ka; Ka = Kb; Kb = sw; sw = Ra; Ra = Rb; Rb = sw;
    }
    // Blocks of broken crust along the margins of the strip: angular, level on top, tilted.
    const rb = makeRng(seed * 9173 + 11);
    const N = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    for (let z = Z0 - 0.5; z > zEnd + 0.4; z -= 0.11) {
      const side = rb() < 0.55 ? -1 : 1, r1 = rb(), r2 = rb(), r3 = rb(), r4 = rb(), r5 = rb();
      if (r1 > 0.62) continue;
      const a = r2 < 0.2 ? 0.09 + 0.05 * r3 : 0.035 + 0.05 * r3, R = a * 1.15;
      const off = (side < 0 ? 0.47 : 0.59) + R + 0.34 * r4 * r4, x = trackX(z) + side * off;
      if (clear(side * (off - R), z) < 1 || T.rockAt(x, z) > 0.05) continue;
      if (side < 0 && off + R > crestLip(z) + 0.05) continue; // none out over the left lip
      // Five sides, no two alike.
      let ang = r5 * 6.283;
      for (let q = 0; q < 5; q++) { ang += 0.9 + 0.75 * hash2(q + 3.1, r5 * 977); N[2 * q] = Math.cos(ang) / (a * (0.6 + 0.4 * hash2(q + 9.7, r3 * 733))); N[2 * q + 1] = Math.sin(ang) / (a * (0.6 + 0.4 * hash2(q + 1.3, r4 * 577))); }
      const hh = Math.min(0.06, 0.02 + a * (0.25 + 0.45 * r1 / 0.62)), ta = 0.5 * (r2 - 0.5), tb = 0.5 * (r4 - 0.5);
      const i0 = Math.max(1, Math.floor((x - R - IMP.x0) / c)), i1 = Math.min(nx - 2, Math.ceil((x + R - IMP.x0) / c));
      const j0 = Math.max(jA, Math.floor((z - R - IMP.z0) / c)), j1 = Math.min(jB, Math.ceil((z + R - IMP.z0) / c));
      const base = Math.min(this.offset(x, z), this.offset(x + 0.5 * a, z), this.offset(x - 0.5 * a, z), this.offset(x, z + 0.5 * a), this.offset(x, z - 0.5 * a));
      for (let j = j0; j <= j1; j++) {
        const pz = IMP.z0 + (j + 0.5) * c - z;
        for (let i = i0; i <= i1; i++) {
          const px = IMP.x0 + (i + 0.5) * c - x;
          let e = 0;
          for (let q = 0; q < 5; q++) { const d = px * N[2 * q] + pz * N[2 * q + 1]; if (d > e) e = d; }
          if (e >= 1) continue;
          const k = j * nx + i, top = base + hh + ta * px + tb * pz;
          if (top > h[k]) { const w = sstep(0, 0.012, (1 - e) * a); h[k] += (top - h[k]) * w; if (0.2 * w > m[k]) m[k] = 0.2 * w; }
        }
      }
    }
  }

  // A compact copy of the built track: in each row only the span that is not zero.
  _keep(seed) {
    const nx = IMP.nx, nz = IMP.nz, lo = new Int32Array(nz), hi = new Int32Array(nz);
    // Compared as bits, so that the copy is exact down to the sign of a zero.
    const hb = new Uint32Array(this.h.buffer), mb = new Uint32Array(this.m.buffer);
    let n = 0;
    for (let j = 0; j < nz; j++) {
      let a = nx, b = -1;
      for (let i = 0, k = j * nx; i < nx; i++, k++) if (hb[k] | mb[k]) { if (i < a) a = i; b = i; }
      lo[j] = a; hi[j] = b;
      if (b >= a) n += b - a + 1;
    }
    const h = new Float32Array(n), m = new Float32Array(n);
    for (let j = 0, o = 0; j < nz; j++) {
      if (hi[j] < lo[j]) continue;
      const k = j * nx + lo[j], w = hi[j] - lo[j] + 1;
      h.set(this.h.subarray(k, k + w), o); m.set(this.m.subarray(k, k + w), o);
      o += w;
    }
    return { seed, lo, hi, h, m, prints: this.prints.map((q) => ({ ...q })), debris: this.debris.map((d) => ({ ...d })) };
  }
  _restore(c) {
    const nx = IMP.nx;
    for (let j = 0, o = 0; j < IMP.nz; j++) {
      if (c.hi[j] < c.lo[j]) continue;
      const k = j * nx + c.lo[j], w = c.hi[j] - c.lo[j] + 1;
      this.h.set(c.h.subarray(o, o + w), k); this.m.set(c.m.subarray(o, o + w), k);
      o += w;
    }
    for (const q of c.prints) this.addPrint({ ...q });
    this.debris = c.debris.map((d) => ({ ...d }));
    this._mark(0, 0, nx - 1, IMP.nz - 1);
  }
}
