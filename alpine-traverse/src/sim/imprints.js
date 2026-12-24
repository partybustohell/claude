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

  // ----------------------------------------------------- existing boot track

  buildTrack(seed = 77) {
    const rng = makeRng(seed);
    const T = this.terrain;
    const c = IMP.cell;
    const w3 = [0, 0, 0];
    const zEnd = ROUTE.trackEndZ, zBeg = IMP.z1 - 0.2;
    const j0 = Math.floor((zEnd - 0.8 - IMP.z0) / c), j1 = IMP.nz - 2;
    for (let j = j0; j <= j1; j++) {
      const z = IMP.z0 + (j + 0.5) * c;
      const tx = trackX(z);
      const wStart = sstep(-3.0, -1.9, z);
      const wCrest = sstep(-4.9, -5.9, z);
      const wBank = 1 - wStart - wCrest;
      const wRest = sstep(ROUTE.restZ + 1.3, ROUTE.restZ + 0.3, z) * sstep(zEnd - 0.6, zEnd + 0.5, z);
      const endFade = sstep(zEnd - 0.5, zEnd + 0.6, z);
      const halfW = (wStart * 0.235 + wBank * 0.195 + wCrest * 0.37 + wRest * 0.5) * (1 + 0.2 * noise2(z * 1.7, 3.3));
      const depth = wStart * 0.17 + wBank * 0.09 + wCrest * 0.07 * (1 + 0.3 * noise2(z * 0.9, 8.1));
      const iA = Math.floor((tx - 1.1 - IMP.x0) / c), iB = Math.ceil((tx + 1.1 - IMP.x0) / c);
      for (let i = Math.max(1, iA); i <= Math.min(IMP.nx - 2, iB); i++) {
        const x = IMP.x0 + (i + 0.5) * c;
        const u = x - tx;
        const uu = u + 0.035 * noise2(x * 7.1, z * 7.1) + 0.014 * noise2(x * 23, z * 23);
        const d = Math.abs(uu) - halfW;
        if (d > 0.22) continue;
        const k = j * IMP.nx + i;
        const inside = sstep(0.035, -0.03, d);
        let floor = -depth * (1 + 0.28 * noise2(x * 5 + 9, z * 5));
        if (wStart > 0.01) {
          // Broken crust slabs lying in the trench.
          worley(x / 0.25 + 40, z / 0.25 + 40, w3);
          const crack = sstep(0.0, 0.16, w3[1] - w3[0]);
          const plate = (w3[2] * 0.09 - 0.01) * crack + 0.03 * noise2(x * 7, z * 7) + 0.012 * noise2(x * 23, z * 23);
          floor += wStart * plate;
        }
        if (wBank > 0.01) floor += wBank * (0.07 * Math.abs(noise2(x * 9, z * 6)) + 0.03 * Math.abs(noise2(x * 21, z * 17)) + 0.012 * noise2(x * 47, z * 47));
        if (wCrest > 0.01) {
          // Kicked-up blocks and clods between the prints.
          worley(x / 0.105 + 11, z / 0.105 + 7, w3);
          const edge = sstep(0.0, 0.42, w3[1] - w3[0]);
          floor += wCrest * (Math.max(0, w3[2] - 0.45) * 0.06 * edge + 0.05 * Math.abs(noise2(x * 5.5, z * 4.2)) + 0.025 * Math.abs(noise2(x * 13, z * 13)) + 0.01 * noise2(x * 31, z * 31));
        }
        const g = Math.exp(-(((d - 0.06) / (0.045 + 0.03 * wCrest)) ** 2));
        const lump = Math.max(0, noise2(x * 17, z * 17));
        const rim = g * (0.012 + 0.05 * lump * lump) * (wCrest * 2.3 + wStart * 1.0 + wBank * 0.45);
        this.h[k] = endFade * (inside * floor + (1 - inside) * rim);
        this.m[k] = endFade * Math.max(inside * 0.62, Math.min(1, rim * 22) * 0.5);
      }
    }

    // Boot prints left by earlier parties: two overlapping passes.
    const offset = (x, z) => this._bil(this.h, x, z);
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
        z -= onBank ? rng.range(0.27, 0.32) : rng.range(0.35, 0.46);
        side = -side;
      }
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
    // Loose fragments: thrown out along the rims, denser where the track is churned.
    for (let z = zBeg; z > zEnd; z -= 0.012) {
      const wStart = sstep(-3.0, -1.9, z), wCrest = sstep(-4.9, -5.9, z);
      const dens = 0.55 * wStart + 0.5 * wCrest + 0.22 * (1 - wStart - wCrest);
      if (rng() > dens) continue;
      const tx = trackX(z);
      const s = rng() < 0.5 ? -1 : 1;
      const r = rng();
      const off = r < 0.6 ? rng.range(0.16, 0.34) : rng.range(0.0, 0.62);
      const size = 0.006 + 0.02 * Math.pow(rng(), 2.6) + (wStart > 0.5 && rng() < 0.04 ? 0.025 : 0);
      this.debris.push({ x: tx + s * off, z: z + rng.range(-0.02, 0.02), s: size, seed: rng() });
    }
    this._mark(0, 0, IMP.nx - 1, IMP.nz - 1);
  }
}
