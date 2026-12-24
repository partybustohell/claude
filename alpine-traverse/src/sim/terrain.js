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

// 0 up to the top of the step, 1 on the crest beyond it: there the banks of the
// trodden line are shaped by crestBanks() and the forms that follow the step.
const crestNew = (z) => sstep(-6.3, -7.3, z);

// How far the edge of the crest top stands out beyond its narrowest: the top
// is broad where the step comes up onto it and keeps changing width after.
// The left lip stays close to the track just past the step.
function lipOut(z, side) {
  const n = crestNew(z);
  if (side < 0) {
    const was = n < 1 ? 0.6 * sstep(-7.0, -8.1, z) * sstep(-9.9, -8.8, z) + 0.5 * sstep(-10.5, -12.5, z) * Math.max(0, 0.15 + noise2(z * 0.23, 4.4)) : 0;
    // Past the step the left flank breaks over close beside the trodden line.
    return n > 0 ? lerp(was, -0.2 + 0.07 * (1 + noise2(z * 0.31, 4.4)), n) : was;
  }
  return 0.35 * sstep(-6.0, -7.4, z) * (0.6 + noise2(z * 0.21, 7.7));
}

// Cross-section relative to the crest line; u < 0 is the left (basin) side.
// The crest is a broad rounded top: the forms that stand on it are added by
// snowForms(). At the start the route lies in a trench with broken walls.
function profile(u, z, ut) {
  const wc = sstep(-4.0, -6.3, z); // 0: start ledge, 1: crest
  const wp = sstep(-21.6, -23.2, z) * sstep(-29.0, -26.6, z); // stopping place
  const wr = sstep(-1.4, 0.4, z); // right flank opens behind the buttress
  const wb = sstep(-2.1, -3.5, z); // up the bank the trench walls die out
  let hs, hc, hp;
  if (u < 0) {
    const s = -u;
    const e1 = sstepInt(40, 260, s), e2 = 0.3 * sstepInt(260, 700, s);
    // Left wall of the trench (its line wanders), a rounded bank, then the roll-off into the basin.
    const sw = s + 0.05 * noise2(z * 1.9 + 4.1, 2.7) + 0.022 * noise2(z * 5.3, 9.2);
    hs = (0.2 - 0.13 * wb) * sstep(0.19, 0.33 + 0.04 * wb, sw) + 0.14 * (Math.exp(-(((s - 0.9) / 0.5) ** 2)) - 0.0392) - 0.03 * s - 1.45 * sstepInt(1.15, 2.4, s) + 0.86 * e1 + e2;
    const a0 = 0.62 + lipOut(z, -1);
    hc = -(0.1 * s + 1.5 * sstepInt(a0, a0 + 0.93, s)) + 0.98 * e1 + e2;
    hp = -(0.04 * s + 1.5 * sstepInt(1.4, 3.0, s)) + 0.92 * e1 + e2;
  } else {
    const s = u;
    const e = 0.6 * sstepInt(110, 300, s);
    // Right wall, then a low bench of hard snow that climbs gently toward the rock.
    const sw = s + 0.045 * noise2(z * 1.7 - 7.3, 6.1) + 0.02 * noise2(z * 4.9, 1.4);
    hs = (0.125 - 0.01 * wb) * sstep(0.18, 0.3 + 0.04 * wb, sw) - 0.025 * (s > 0.34 ? Math.min(s, 4) - 0.34 : 0) + 0.3 * sstep(4.5, 9, s) - lerp(0.0, 0.85, wr) * sstepInt(1.8, 3.6, s) - (1 - wr) * 0.85 * sstepInt(9.5, 11, s) + e;
    const a0 = 1.3 + lipOut(z, 1);
    hc = -(0.06 * s + 0.79 * sstepInt(a0, a0 + 1.7, s)) + e;
    hp = -(0.03 * s + 0.82 * sstepInt(2.0, 4.2, s)) + e;
  }
  return lerp(lerp(hs, hc, wc), hp, wp);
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

// Wind-built forms beside the route: drifts and pillows (h > 0) and scoops
// (h < 0). Each is a rounded whaleback in its own frame: long axis turned `yaw`
// from the route toward the right, half-length a, half-width b on its left and
// c on its right (a short side reads as a rolled edge), plateau `top` (1 = bell,
// 0.5 = flat-topped pillow). Sizes 0.15 to 1 m.
// kind 1 is a wind-carved wave instead: a sharp crest line along the long axis,
// bowed by `bow` metres toward its short side at the ends, a scooped lee face
// on the short side and a long windward ramp on the other.
const FORMS = (() => {
  const rng = makeRng(9051);
  const L = [];
  const add = (u, z, a, b, c, yawDeg, h, top = 0.8, warp = 0.1, kind = 0, bow = 0) => {
    const yaw = yawDeg * DEG;
    L.push({ x: trackX(z) + u, z, ia: 1 / a, ib: 1 / b, ic: 1 / c, sn: Math.sin(yaw), cs: Math.cos(yaw), h, top, warp, kind, bow: b < c ? -bow : bow, seed: 1.7 + L.length * 3.31, r: Math.max(a, b, c) + warp + 0.05 + Math.abs(bow) });
  };
  // Start, right of the trench: the pillow the axe stands in, the scoop below
  // it, and low dunes on the bench.
  add(0.7, -0.7, 0.6, 0.4, 0.42, -8, 0.1, 0.5, 0.09);
  add(0.8, 0.16, 0.22, 0.36, 0.3, 78, -0.065, 0.7, 0.1);
  add(0.82, 0.9, 0.46, 0.4, 0.3, 24, 0.08, 0.75, 0.14);
  add(0.66, -1.85, 0.36, 0.3, 0.26, 18, 0.05, 0.8, 0.14);
  add(1.55, -1.35, 0.9, 0.5, 0.2, -36, 0.06, 0.85, 0.2);
  add(1.7, 0.3, 0.8, 0.2, 0.5, -22, 0.06, 0.85, 0.2);
  add(1.25, -0.1, 0.3, 0.3, 0.2, 55, -0.045, 0.9, 0.12);
  add(2.5, -0.6, 0.9, 0.5, 0.25, -44, 0.07, 0.85, 0.2);
  add(2.5, 1.3, 0.8, 0.3, 0.5, -16, 0.07, 0.85, 0.2);
  // Start, left of the trench: lumpy bank of old debris.
  add(-0.72, -0.42, 0.46, 0.3, 0.34, 12, 0.11, 0.6);
  add(-0.7, -1.5, 0.52, 0.3, 0.3, -10, 0.12, 0.65);
  add(-0.74, 0.62, 0.45, 0.3, 0.3, 20, 0.1, 0.6);
  add(-1.3, -0.95, 0.6, 0.3, 0.4, 35, 0.09, 0.8, 0.14);
  add(-1.25, 0.25, 0.55, 0.35, 0.3, -25, 0.08, 0.8, 0.14);
  add(-0.98, -0.18, 0.22, 0.2, 0.25, 70, -0.05, 0.9);
  // The bank: a smooth dome right of the track, rounded lumps to its left.
  add(0.6, -3.5, 1.25, 0.42, 0.4, 0, 0.07, 1.0, 0.05);
  add(-0.62, -2.75, 0.5, 0.3, 0.3, 8, 0.1, 0.7);
  add(-0.74, -3.8, 0.55, 0.32, 0.36, -14, 0.13, 0.7);
  add(-0.66, -4.85, 0.5, 0.36, 0.3, 16, 0.12, 0.75);
  add(-1.3, -3.3, 0.6, 0.4, 0.3, 30, 0.1, 0.85, 0.14);
  // Top of the step. Nothing tall on the right here: this is where the track
  // comes out of the buttress shadow into the sun.
  add(-0.74, -5.9, 0.62, 0.38, 0.4, 24, 0.2, 0.7, 0.12);
  add(0.9, -5.7, 0.7, 0.45, 0.5, -20, 0.06, 1.0);
  // Past the top of the step the crest is narrow. On the right, between the
  // trodden line and the smooth shoulder, stands a broken row of wind-carved
  // waves, their scooped faces toward the line: tall enough that their shadows
  // lie across it, with gaps where the low sun comes through.
  add(0.86, -8.0, 0.72, 0.36, 0.8, 8, 0.44, 1, 0.08, 1, 0.16);
  for (let z = -6.95; z > -35.5; ) {
    const a = rng.range(0.34, 0.78);
    const tall = rng() < 0.72;
    const h = tall ? rng.range(0.34, 0.5) : rng.range(0.16, 0.28);
    const lee = tall ? rng.range(0.26, 0.44) : rng.range(0.14, 0.26);
    const u = 0.34 + lee + rng.range(0, 0.2);
    if (Math.abs(z + 8.0) > 1.05) add(u, z, a, lee, rng.range(0.5, 0.95), rng.range(-24, 14), h, 1, rng.range(0.04, 0.09), 1, rng.range(0.05, 0.22));
    else { rng(); rng(); rng(); rng(); }
    // Often a lower crest outside the first, up on the shoulder.
    if (rng() < 0.55) add(u + rng.range(0.55, 1.0), z + rng.range(-0.4, 0.4), rng.range(0.3, 0.65), rng.range(0.14, 0.26), rng.range(0.35, 0.7), rng.range(-35, 30), rng.range(0.1, 0.22), 1, 0.1, 1, rng.range(0, 0.14));
    z -= a * rng.range(1.4, 1.85) + (rng() < 0.24 ? rng.range(0.3, 0.75) : 0);
  }
  // On the left a narrow bank of lumps packed along the line, steep toward it,
  // and here and there a pillow; beyond them the flank drops away into shade.
  add(-0.62, -7.55, 0.52, 0.36, 0.2, -12, 0.26, 0.75, 0.1);
  for (let z = -6.85; z > -35.5; ) {
    const pillow = rng() < 0.14;
    const a = pillow ? rng.range(0.38, 0.58) : rng.range(0.14, 0.32);
    if (Math.abs(z + 7.55) < 0.75) { z -= a * 1.6; continue; }
    if (pillow) add(-rng.range(0.54, 0.66), z, a, rng.range(0.3, 0.42), rng.range(0.16, 0.24), rng.range(-25, 25), rng.range(0.2, 0.3), rng.range(0.6, 0.85), 0.1);
    else add(-rng.range(0.36, 0.56), z, a, rng.range(0.14, 0.26), rng.range(0.07, 0.13), rng.range(-35, 35), rng.range(0.09, 0.22), rng.range(0.5, 0.9), 0.05, rng() < 0.35 ? 1 : 0, rng.range(0, 0.08));
    z -= a * rng.range(1.3, 2.1) + (rng() < 0.2 ? rng.range(0.15, 0.5) : 0);
  }
  // Buckets of 1 m along the route.
  const z1 = 4, n = 46, B = [];
  for (let i = 0; i < n; i++) B.push([]);
  for (const f of L) for (let i = Math.max(0, Math.floor(z1 - f.z - f.r)); i <= Math.min(n - 1, Math.floor(z1 - f.z + f.r)); i++) B[i].push(f);
  return { B, z1, n };
})();

function formsAt(x, z) {
  const i = Math.floor(FORMS.z1 - z);
  if (i < 0 || i >= FORMS.n) return 0;
  const B = FORMS.B[i];
  let pos = 0, neg = 0;
  for (let k = 0; k < B.length; k++) {
    const f = B[k];
    let dx = x - f.x, dz = z - f.z;
    if (dx > f.r || dx < -f.r || dz > f.r || dz < -f.r) continue;
    // Bent outline: no two forms share a shape.
    dx += f.warp * noise2(x * 1.9 + f.seed, z * 1.9 - f.seed);
    dz += f.warp * noise2(x * 1.9 - f.seed + 5.3, z * 1.9 + 2.1);
    const p = (dx * f.sn - dz * f.cs) * f.ia;
    const q = dx * f.cs + dz * f.sn;
    let v;
    if (f.kind === 1) {
      const pe = 1 - p * p;
      if (pe <= 0) continue;
      const qc = q - f.bow * p * p;
      const lee = qc < 0 ? f.ib > f.ic : f.ic > f.ib;
      const s = qc < 0 ? -qc * f.ib : qc * f.ic;
      if (s >= 1) continue;
      // Lee face: steepest right under the crest, scooped out below. Windward: a long ramp.
      const t = 1 - s;
      // The crest runs level for most of its length and rounds off at the ends.
      const env = pe > 0.42 ? 1 : Math.sqrt(pe * (0.84 - pe)) / 0.42;
      v = f.h * (lee ? t * t * t : s < 0.2 ? 1 : 1 - sstep(0.2, 1, s)) * env * (1 + 0.2 * noise2(x * 2.6 + f.seed, z * 2.6));
    } else {
      const qq = q * (q < 0 ? f.ib : f.ic);
      const t = 1 - p * p - qq * qq;
      if (t <= 0) continue;
      v = f.h * sstep(0, f.top, t) * (1 + 0.22 * noise2(x * 2.6 + f.seed, z * 2.6));
    }
    if (v > 0) { const v2 = v * v; pos += v2 * v2; } else neg += v;
  }
  return Math.sqrt(Math.sqrt(pos)) + neg;
}

// Wind-cut fins on the banks of the crest: crisp crests a few decimetres
// apart with scooped hollows between, running outward and forward from the
// trodden line. About -0.3 .. 1.
function creases(x, z, side) {
  const a = 0.64 * side * x - 0.77 * z, b = 0.77 * x + 0.64 * side * z;
  const wa = a + 0.35 * noise2(x * 0.7 + 3.1, z * 0.7 - 1.3), wb = b + 0.25 * noise2(x * 0.9 - 5.7, z * 0.9 + 2.2);
  const r1 = 1 - 2.6 * Math.abs(noise2(wa * 0.75 + side * 9.1, wb * 2.1 + 4.4));
  const r2 = 1 - 2.6 * Math.abs(noise2(wa * 0.5 + 1.7, wb * 1.1 - side * 6.3));
  return (r1 > 0 ? 0.7 * r1 * r1 : 0) + (r2 > 0 ? 0.6 * r2 * r2 : 0) - 0.3;
}

// Half-width of the clear trodden line. It wanders, so the line never reads as a slot.
const clearW = (z, side) => 0.17 + 0.07 * noise2(z * 0.83 + side * 11.7, 5.3) + 0.04 * noise2(z * 2.3 - side * 3.1, 8.9);

// Low ground between the forms on the crest past the step. Left: a narrow
// bank that ends where the flank breaks over, 0.6 to 0.8 m from the line.
// Right: a shelf of wind-packed snow that runs out into the shoulder, cut by
// fins where the wind has scoured it.
function crestBanks(x, z, au, side, lo) {
  if (side < 0) {
    const edge = 0.62 + 0.5 * lo + 0.08 * noise2(z * 1.3, 6.6);
    const outer = sstep(edge + 0.16, edge - 0.14, au);
    return outer > 0 ? outer * Math.max(0.015, 0.075 + 0.07 * noise2(z * 1.7 - 5.2, 1.3) + 0.035 * noise2(x * 4.1, z * 4.1 + 2.7)) : 0;
  }
  const outer = sstep(1.7 + lo, 0.8 + 0.4 * lo, au);
  if (outer <= 0) return 0;
  const shelf = Math.max(0.02, 0.085 + 0.07 * noise2(z * 1.1 + 3.1, 9.7) + 0.03 * noise2(x * 3.3 + 1.9, z * 3.3));
  const patch = 0.35 + 0.65 * sstep(-0.3, 0.25, noise2(x * 0.5 + 17.3, z * 0.42 + side * 3.3));
  return outer * (shelf + 0.05 * patch * creases(x, z, side));
}

// Everything the wind has built on top of the cross-section.
function snowForms(x, z, ut) {
  const au = Math.abs(ut);
  if (au > 4.2 || z > 3.6 || z < -40) return 0;
  const side = ut < 0 ? -1 : 1;
  // On the crest the edges of the line swing in and out by a boot's width.
  const w = clearW(z, side) + 0.09 * sstep(-7.3, -8.4, z) * noise2(z * 0.47 + side * 31.3, 1.9);
  const open = sstep(w, w + 0.2 + 0.07 * noise2(z * 1.4, side * 4.2), au);
  if (open <= 0) return 0;
  const rest = 1 - 0.65 * sstep(-21.6, -23.2, z) * sstep(-29.0, -26.6, z);
  let h = formsAt(x, z);
  // On the crest the trodden line lies between broken banks of uneven height,
  // which run out into the smooth right shoulder and stop at the left lip.
  const wc = sstep(-5.5, -6.7, z) * sstep(-37, -31, z);
  if (wc > 0) {
    const lo = lipOut(z, side), n = crestNew(z);
    let was = h, now = h;
    if (n < 1) {
      // Up to the top of the step.
      const outer = side < 0 ? sstep(1.45 + lo, 0.85 + 0.6 * lo, au) : sstep(1.75 + lo, 0.9 + 0.5 * lo, au);
      if (outer > 0) {
        const g = side < 0 ? sstep(-7.3, -8.4, z) : 1;
        const bank = Math.max(0.02 * (1 - g), (side < 0 ? 0.17 - 0.06 * g : 0.035) + (side < 0 ? 0.1 + 0.3 * g : 0.13) * noise2(z * 0.8 + side * 13.1, 2.2) + (0.05 + 0.05 * g) * noise2(z * 2.1, side * 7.7));
        const patch = 0.45 + 0.55 * sstep(-0.3, 0.25, noise2(x * 0.5 + 17.3, z * 0.42 + side * 3.3));
        was = (h + wc * outer * bank) * (1 + 0.25 * creases(x, z, side)) + 0.1 * wc * outer * patch * creases(x, z, side);
      }
    }
    if (n > 0) now = h + wc * crestBanks(x, z, au, side, lo);
    h = lerp(was, now, n);
  }
  // Broken slab along the left edge of the trench at the start.
  const ws = sstep(-2.6, -1.6, z) * sstep(2.6, 1.4, z);
  if (ws > 0 && side < 0 && au < 1.7) h += ws * sstep(1.7, 1.0, au) * (0.05 * plates(x, z, 0.52, 3) + 0.02 * plates(x - 2.2, z + 9.4, 0.23, 5));
  return open * rest * h;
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
// coarser terrain levels never have to represent it: broad undulation and low
// sastrugi drawn out along the wind.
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
  if (_rock < 1) h += (1 - _rock) * (snowRelief(x, z) + snowForms(x, z, x - trackX(z)));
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

// The data resolves 10 m. Closer than RELIEF_R the steep ground gets broken
// rock relief so that nearby crags do not read as smooth cones.
export const RELIEF_R = 700;
let _relief = 0;
export const lastRelief = () => _relief; // 0..1: how much relief was applied
function rockRelief(x, z, w) {
  _relief = 0;
  const d = Math.hypot(x, z + 15);
  if (d >= RELIEF_R) return 0;
  const fade = sstep(RELIEF_R, RELIEF_R * 0.55, d) * w;
  if (fade <= 0) return 0;
  const e = 6;
  const gx = (demHeight(x + e, z) - demHeight(x - e, z)) / (2 * e), gz = (demHeight(x, z + e) - demHeight(x, z - e)) / (2 * e);
  const steep = sstep(0.85, 1.45, Math.hypot(gx, gz));
  if (steep <= 0) return 0;
  _relief = fade * steep;
  const r1 = ridged2(x / 31 + 4.1, z / 31 - 2.7, 4, 2.2, 0.5);
  const r2 = ridged2(x / 9.5 - 7.3, z / 9.5 + 1.9, 3, 2.3, 0.5);
  const d0 = 11 * (r1 - 0.5) + 3.2 * (r2 - 0.5);
  // Bedded rock: flat treads and steep risers every few metres of height.
  const h = demHeight(x, z) + d0;
  const T = 13, dip = 0.21 * x + 0.12 * z + 5 * Math.sin(x * 0.031 + z * 0.017) + 3 * Math.sin(z * 0.043 - x * 0.012 + 1.7);
  const q = (h + dip) / T, qi = Math.floor(q), f = q - qi;
  const bh = (qi * 0.618034) % 1, a = 0.22 + 0.36 * (bh < 0 ? bh + 1 : bh);
  const step = T * (qi + sstep(a, 0.96, f)) - dip - h;
  return _relief * (d0 + 0.85 * step);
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
