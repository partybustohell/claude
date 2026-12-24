// Deformable snow layer: a world-anchored 1 cm grid holding a height offset
// (dents, cavities, pushed-up rims) and a disturbance mask (compaction and
// churn). The existing boot track is authored into it at start-up, and every
// new boot or axe contact stamps into it for the rest of the session.

import { sstep, clamp, lerp, makeRng } from './mathx.js';
import { noise2, hash2 } from './noise.js';
import { trackX, ROUTE } from './terrain.js';

export const IMP = { x0: -5.12, z0: -36.96, cell: 0.01, nx: 1024, nz: 4096 };
IMP.x1 = IMP.x0 + IMP.nx * IMP.cell;
IMP.z1 = IMP.z0 + IMP.nz * IMP.cell;

// Built tracks, by terrain: see buildTrack().
const BUILT = new WeakMap();

// Crampon point positions on the sole: [across, along] in metres, toe at +along.
const POINTS = [
  [-0.03, -0.115], [0.03, -0.115], [-0.036, -0.055], [0.036, -0.055],
  [-0.042, 0.03], [0.042, 0.03], [-0.038, 0.09], [0.038, 0.09],
  [-0.017, 0.148], [0.017, 0.148],
];

// Signed "distance" to the boot sole outline (negative inside), metres across.
function soleSD(a, b) {
  const w = 0.049 + 0.006 * Math.sin(a * 10.5 + 0.5);
  const e = Math.cbrt(Math.abs(a / 0.156) ** 3 + Math.abs(b / w) ** 3);
  return (e - 1) * w;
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

  // Press a boot sole into the snow so its underside rests at floorY.
  // yaw: heading of the toe. side: -1 left, +1 right. opts.rim scales the
  // pushed-up edge, opts.points adds crampon punctures.
  stampBoot(x, z, yaw, side, floorY, opts = {}) {
    const rim = opts.rim ?? 1, points = opts.points ?? true, quiet = opts.quiet ?? false;
    const fx = -Math.sin(yaw), fz = -Math.cos(yaw), rx = Math.cos(yaw), rz = -Math.sin(yaw);
    const R = 0.24, c = IMP.cell;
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
        const target = floorY - T.height(px, pz);
        if (sd < 0.012) {
          const w = sstep(0.012, -0.01, sd);
          let t = target + 0.004 * noise2(px * 90, pz * 90);
          if (points) {
            for (let n = 0; n < POINTS.length; n++) {
              const qx = b - POINTS[n][0], qz = a - POINTS[n][1];
              const q = qx * qx + qz * qz;
              if (q < 0.0004) t -= 0.02 * Math.exp(-q / 0.00009);
            }
          }
          if (t < cur) this.h[k] = lerp(cur, t, w);
          if (w > this.m[k]) this.m[k] = w;
        } else if (rim > 0 && cur > target + 0.025) {
          // Crumbs pushed up around a fresh hole in undisturbed snow.
          const g = Math.exp(-(((sd - 0.026) / 0.018) ** 2));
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

  // Angular slab of broken crust lying on the snow: a flat, tilted top with
  // steep sides. a, b: half-sizes; ta, tb: tilt of the top along each axis;
  // edge: width of the sides (wider = a softer clod); base: the level it lies
  // on, by default the surface under its centre.
  stampBlock(x, z, a, b, yaw, h, ta, tb, seed = 0, edge = 0.016, base = this.offset(x, z)) {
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
        const e = Math.max(Math.abs(ap), Math.abs(aq), (ap + aq) * k1, (aq - ap) * k2);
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
  stampLump(x, z, r, h, asp = 1, yaw = 0) {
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
        const mm = 0.5 * t;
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
    const halfWidth = (z, wStart, wBank, wCrest, wRest) => (wStart * 0.215 + wBank * 0.2 + wCrest * 0.25 + wRest * 0.5) * (1 + 0.2 * noise2(z * 1.7, 3.3) + 0.2 * wCrest * noise2(z * 0.57, 9.4));
    for (let j = j0; j <= j1; j++) {
      const z = IMP.z0 + (j + 0.5) * c;
      const tx = trackX(z);
      const wStart = sstep(-3.0, -1.9, z);
      const wCrest = sstep(-4.9, -5.9, z);
      const wBank = 1 - wStart - wCrest;
      const wRest = sstep(ROUTE.restZ + 1.3, ROUTE.restZ + 0.3, z) * sstep(zEnd - 0.6, zEnd + 0.5, z);
      const endFade = sstep(zEnd - 0.5, zEnd + 0.6, z);
      const halfW = halfWidth(z, wStart, wBank, wCrest, wRest);
      const depth = wStart * 0.17 + wBank * 0.085 + wCrest * 0.05 * (1 + 0.35 * noise2(z * 0.9, 8.1));
      const soft = 0.033 + 0.035 * wCrest; // half-width of the wall
      // At the start whole slabs have broken out of the left edge: angular
      // bites of every size, open to the trench, deepest at the middle of each.
      let rowBite = 0, rowShift = 0, rowDeep = 0;
      if (wStart > 0.01) {
        worley((tx - 0.2) / 0.36 + 71, z / 0.31 + 13, w3);
        if (w3[2] > 0.45) {
          rowBite = wStart * sstep(0.0, 0.04, w3[1] - w3[0]);
          rowShift = (0.12 + 0.45 * (w3[2] - 0.45)) * Math.max(0.3, 1.15 - 0.9 * w3[0]);
          rowDeep = 0.35 + 0.65 * sstep(0.55, 0.8, w3[2]);
        }
      }
      const iA = Math.floor((tx - 1.1 - IMP.x0) / c), iB = Math.ceil((tx + 1.1 - IMP.x0) / c);
      for (let i = Math.max(1, iA); i <= Math.min(IMP.nx - 2, iB); i++) {
        const x = IMP.x0 + (i + 0.5) * c;
        const u = x - tx;
        let uu = u + 0.035 * noise2(x * 7.1, z * 7.1) + 0.014 * noise2(x * 23, z * 23);
        // The left margin is ragged where the snow is soft; the right edge is cut clean.
        if (u < 0) uu -= (0.07 * wBank + 0.06 * wCrest) * Math.max(0, noise2(z * 3.3 + 2.2, x * 1.7 + 4.1) + 0.25);
        let bite = 0;
        if (rowBite > 0 && u < -0.1 && u > -0.6) { bite = rowBite; uu += bite * rowShift; }
        const d = Math.abs(uu) - halfW;
        if (d > 0.3) continue;
        const k = j * IMP.nx + i;
        const inside = sstep(soft, -soft + 0.003, d);
        let floor = 0, rim = 0;
        if (inside > 0) {
          floor = -depth * (1 + 0.28 * noise2(x * 5 + 9, z * 5));
          // A bite goes down through the wall to the level of the floor.
          // Some stop on a ledge half way down.
          if (bite > 0) floor -= bite * (0.2 - 0.13 * sstep(-2.1, -3.5, z)) * sstep(0.19, 0.33, -u) * rowDeep;
          if (wStart > 0.01) {
            // Cracked crust on the floor of the trench, under the loose slabs.
            worley(x / 0.25 + 40, z / 0.25 + 40, w3);
            const crack = sstep(0.0, 0.16, w3[1] - w3[0]);
            floor += wStart * ((w3[2] * 0.035 - 0.01) * crack + 0.03 * noise2(x * 7, z * 7) + 0.012 * noise2(x * 23, z * 23));
          }
          if (wBank > 0.01) floor += wBank * (0.07 * Math.abs(noise2(x * 9, z * 6)) + 0.03 * Math.abs(noise2(x * 21, z * 17)) + 0.012 * noise2(x * 47, z * 47));
          if (wCrest > 0.01) {
            // Trodden clods: a rounded cap in each cell, drawn out along the line.
            worley(x / 0.15 + 11, z / 0.19 + 7, w3);
            const cap = Math.max(0, 1 - (w3[0] / 0.6) ** 2);
            floor += wCrest * (0.07 * Math.max(0, w3[2] - 0.3) * cap * cap + 0.04 * Math.abs(noise2(x * 5.5, z * 4.2)) + 0.012 * noise2(x * 21, z * 21));
          }
        }
        if (inside < 1) {
          const g = Math.exp(-(((d - 0.06) / (0.045 + 0.05 * wCrest)) ** 2));
          if (g > 0.004) {
            const lump = Math.max(0, noise2(x * 17, z * 17));
            rim = g * (0.012 + 0.05 * lump * lump) * (wStart * 1.0 + wBank * 0.45 + wCrest * 0.5);
            if (wCrest > 0.01) {
              // Pushed-up lumps along the margins of the crest line, here and there.
              worley(x / 0.21 + 3, z / 0.24 + 19, w3);
              const cap = Math.max(0, 1 - (w3[0] / 0.56) ** 2);
              rim += g * wCrest * 0.16 * Math.max(0, w3[2] - 0.45) * cap * cap;
            }
          }
        }
        this.h[k] = endFade * (inside * floor + (1 - inside) * rim);
        // Trodden firm a boot's width beyond the hollow as well: a stray step there holds.
        this.m[k] = endFade * Math.max(inside * 0.62, Math.min(1, rim * 22) * 0.5, 0.5 * sstep(0.18, 0.12, d));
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
      this.stampBlock(trackX(z) + (left ? -off : off), z, a, b, deco.range(-1.5, 1.5), h, tip * deco.range(-0.45, 0.45), tip * deco.range(-0.5, 0.5), deco() * 1000);
      z -= deco.range(0.04, 0.22) * (1 + 1.5 * (1 - wS));
    }
    // A few chunks along the ragged left margin of the bank.
    for (let z = -3.2; z > -5.4; z -= deco.range(0.15, 0.55)) {
      const a = deco.range(0.05, 0.13);
      this.stampBlock(trackX(z) - deco.range(0.16 + a, 0.5), z, a, a * deco.range(0.55, 0.9), deco.range(-1.5, 1.5), deco.range(0.035, 0.09), deco.range(-0.3, 0.3), deco.range(-0.3, 0.3), deco() * 1000, 0.022);
    }

    // Older prints, half filled in: they overlap the line in no order.
    for (let pass = 0; pass < 3; pass++) {
      let z = -3.0 - deco.range(0, 0.4), side = pass % 2 === 0 ? -1 : 1;
      while (z > zEnd + 0.3) {
        const [, wBank, wCrest] = zone(z);
        const x = trackX(z) + deco.range(-1, 1) * (0.09 * wBank + 0.17 * wCrest);
        const y = T.height(x, z) - deco.range(0.05, 0.1);
        this.stampBoot(x, z, deco.range(-0.4, 0.4), side, y, { rim: 0.6, points: false, quiet: true });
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
        const sink = onBank ? rng.range(0.075, 0.105) : z < -5.6 ? rng.range(0.085, 0.125) : rng.range(0.17, 0.215);
        const y = Math.min(base + offset(x, z) - 0.02, base - sink);
        this.stampBoot(x, z, yaw, side, y, { rim: 0.3, points: true, quiet: true });
        this.addPrint({ x, z, yaw, y, fresh: false });
        if (Math.abs(z) > 0.55 && hash2(this.prints.length, 91) < 0.42) buried.push(x, z, offset(x + 0.13 * side, z + 0.05));
        z -= onBank ? rng.range(0.27, 0.32) : rng.range(0.35, 0.46);
        side = -side;
      }
    }
    // Some of them have since been buried again: a slab has slid over the
    // print, or the hole has filled with crumbs, up to the level beside it.
    for (let n = 0; n < buried.length; n += 3) {
      const x = buried[n], z = buried[n + 1], lvl = Math.min(-0.02, buried[n + 2]) + deco.range(-0.01, 0.015);
      const [wStart] = zone(z);
      const a = deco.range(0.09, 0.17);
      if (wStart > 0.5) this.stampBlock(x + deco.range(-0.04, 0.04), z + deco.range(-0.06, 0.06), a, a * deco.range(0.55, 0.9), deco.range(-1.5, 1.5), 0, deco.range(-0.12, 0.12), deco.range(-0.12, 0.12), deco() * 1000, 0.016, lvl);
      else this.stampBlock(x + deco.range(-0.04, 0.04), z + deco.range(-0.08, 0.08), a * 0.8, a * deco.range(0.5, 0.8), deco.range(-1.5, 1.5), 0, deco.range(-0.08, 0.08), deco.range(-0.08, 0.08), deco() * 1000, 0.05, lvl);
    }
    // Trampled stopping place.
    for (let n = 0; n < 26; n++) {
      const z = ROUTE.restZ + rng.range(-0.85, 0.85), x = trackX(z) + rng.range(-0.5, 0.5);
      const side = rng() < 0.5 ? -1 : 1, yaw = rng.range(-2.6, 2.6);
      const y = T.height(x, z) - rng.range(0.07, 0.12);
      this.stampBoot(x, z, yaw, side, y, { rim: 0.8, points: true, quiet: true });
      this.addPrint({ x, z, yaw, y, fresh: false });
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
      this.stampBlock(x, zz, a, a * deco.range(0.6, 0.95), deco.range(-1.5, 1.5), a * deco.range(0.5, 1.1), deco.range(-0.25, 0.25), deco.range(-0.25, 0.25), deco() * 1000, 0.03);
      if (heap === 0) z -= deco.range(0.08, 0.5);
    }

    // Loose fragments: few, of very mixed size, mostly along the margins.
    for (let z = zBeg; z > zEnd; z -= deco.range(0.02, 0.2)) {
      const [wStart, wBank, wCrest] = zone(z);
      if (deco() > 0.75 * wStart + 0.3 * wBank + 0.45 * wCrest) continue;
      const tx = trackX(z);
      const s = deco() < 0.62 ? -1 : 1;
      const off = deco() < 0.7 ? deco.range(0.18, 0.4) : deco.range(0.0, 0.75);
      const q = deco();
      const size = 0.01 + 0.022 * q * q + (deco() < 0.1 ? deco.range(0.01, 0.025) : 0);
      this.debris.push({ x: tx + s * off, z: z + deco.range(-0.02, 0.02), s: size, seed: deco() });
    }
    if (fresh) BUILT.set(this.terrain, this._keep(seed));
    this._mark(0, 0, IMP.nx - 1, IMP.nz - 1);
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
