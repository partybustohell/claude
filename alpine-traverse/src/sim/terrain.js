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

// Bedding of the rock, mirrored in the rock shader (glsl.js). With
// q = (y + bedDip) / t, the bed planes are where bedWarp(q) is an integer, so
// beds vary in thickness. Each bed is cut into bricks by two sets of joints:
// set 0 across x, set 1 across z. Joint n of bed j lies at w * (n + jj0 sin(jj1
// n + jj2 j + jj3 set)) with spacing w = ja0 + ja1 sin(ja2 j + ja3) (jb for
// set 1). sh is the slope of the sun's ground direction, dz/dx.
export const BED = {
  t: 0.40, dz: 0.07, dx: 0.045, wa: 0.05, wx: 0.9, wz: 0.6,
  a1: 0.2, f1: 1.7, a2: 0.1, f2: 3.7,
  ja: [0.80, 0.30, 2.39, 0.5], jb: [1.05, 0.40, 1.93, 2.1], jj: [0.3, 2.4, 1.7, 0.9],
  sh: SUN[2] / SUN[0], wm: 1.15, mx: 0.90, // master joints run through all beds: spacing, and x of the first
};
export const bedDip = (x, z) => BED.dz * z + BED.dx * x + BED.wa * Math.sin(BED.wx * x + BED.wz * z);
export const bedWarp = (q) => q + BED.a1 * Math.sin(BED.f1 * q) + BED.a2 * Math.sin(BED.f2 * q + 1);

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

// The bank between the start ledge and the crest, as distances from the start: where the
// slope eases in at the foot and out at the lip.
const BANK = { slope: 0.84, foot0: 3.135, foot1: 3.535, lip1: 5.45 };
BANK.lip0 = 2 * (0.5 * (BANK.foot0 + BANK.foot1) + 1.651 / BANK.slope) - BANK.lip1;

// Height of the snow surface along the crest line.
export function crestY(z) {
  const d = -z;
  let y = -0.03 * clamp(z, ROUTE.bankZ0, 40);
  // The short steep bank: level to its foot, then 1.65 m up at 40 degrees to a lip. The total
  // rise is what it always was, so the crest beyond keeps its height.
  y += BANK.slope * (sstepInt(BANK.foot0, BANK.foot1, d) - sstepInt(BANK.lip0, BANK.lip1, d));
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
// Past the step the crest is a whaleback: on the left its top runs out about a
// metre from the trodden line before the flank breaks over. Near the outcrop
// the left lip keeps close to the track (the rock stands on that ground).
function lipOut(z, side) {
  const n = crestNew(z);
  if (side < 0) {
    const was = n < 1 ? 0.6 * sstep(-7.0, -8.1, z) * sstep(-9.9, -8.8, z) + 0.5 * sstep(-10.5, -12.5, z) * Math.max(0, 0.15 + noise2(z * 0.23, 4.4)) : 0;
    if (n <= 0) return was;
    const close = -0.2 + 0.07 * (1 + noise2(z * 0.31, 4.4));
    const wide = sstep(-18.4, -16.4, z);
    return lerp(was, wide > 0 ? lerp(close, -0.06 + 0.5 * sstep(-9.0, -7.6, z) + 0.1 * noise2(z * 0.31, 4.4) + 0.06 * noise2(z * 0.83, 1.7), wide) : close, n);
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
  const wt = sstep(-2.6, -1.9, z); // the wide trench at the start
  let hs, hc, hp;
  if (u < 0) {
    const s = -u;
    const e1 = sstepInt(40, 260, s), e2 = 0.3 * sstepInt(260, 700, s);
    // Left wall of the trench (its line wanders), a rounded bank, then the roll-off into the basin.
    const sw = s + 0.05 * noise2(z * 1.9 + 4.1, 2.7) + 0.022 * noise2(z * 5.3, 9.2);
    // At the start it stands back half a metre and is low and round: the
    // trench there is trodden wide, and the sun lies on its left half.
    hs = (0.2 - 0.13 * wb - 0.07 * wt) * sstep(0.19 + 0.3 * wt, 0.33 + 0.04 * wb + 0.4 * wt, sw) + 0.14 * (Math.exp(-(((s - 0.9) / 0.5) ** 2)) - 0.0392) - 0.03 * s - 1.45 * sstepInt(1.15, 2.4, s) + 0.86 * e1 + e2;
    // Past the step the left flank rolls over slowly: in shade a pace from
    // the strip, steep only well beyond. (Near the outcrop it keeps its old line.)
    const a0 = 0.62 + lipOut(z, -1), nl = crestNew(z) * sstep(-18.4, -16.4, z);
    hc = -(0.1 * s + 1.5 * sstepInt(a0, a0 + 0.93 + 0.8 * nl, s)) + 0.98 * e1 + e2;
    hp = -(0.04 * s + 1.5 * sstepInt(1.4, 3.0, s)) + 0.92 * e1 + e2;
  } else {
    const s = u;
    const e = 0.6 * sstepInt(110, 300, s);
    // Right wall, then a low bench of hard snow that climbs gently toward the rock.
    const sw = s + 0.045 * noise2(z * 1.7 - 7.3, 6.1) + 0.02 * noise2(z * 4.9, 1.4);
    // At the start the wall is worn low, lower still in places where the sun comes in over it.
    hs = (0.125 - 0.01 * wb - wt * (0.035 + 0.045 * sstep(0.05, 0.5, noise2(z * 1.45 - 3.3, 6.6)))) * sstep(0.18, 0.3 + 0.04 * wb + 0.08 * wt, sw) - 0.025 * (s > 0.34 ? Math.min(s, 4) - 0.34 : 0) + 0.3 * sstep(4.5, 9, s) - lerp(0.0, 0.85, wr) * sstepInt(1.8, 3.6, s) - (1 - wr) * 0.85 * sstepInt(9.5, 11, s) + e;
    // Past the step the right shoulder rolls over within a metre into a face
    // too steep to be seen from the crest; lower down it lies back again.
    const n = crestNew(z), a0 = 1.3 + lipOut(z, 1) * (1 - 0.5 * n) - 0.5 * n;
    hc = -(0.06 * s + (0.79 + 1.2 * n) * sstepInt(a0, a0 + 1.7 - 0.9 * n, s)) + 1.2 * n * sstepInt(3, 6, s) + e;
    hp = -(0.03 * s + 0.82 * sstepInt(2.0, 4.2, s)) + e;
  }
  return lerp(lerp(hs, hc, wc), hp, wp);
}

// Wind-built forms beside the route: drifts and pillows (h > 0) and scoops
// (h < 0). Each is a rounded whaleback in its own frame: long axis turned `yaw`
// from the route toward the right, half-length a, half-width b on its left and
// c on its right (a short side reads as a rolled edge), plateau `top` (1 = bell,
// 0.5 = flat-topped pillow). Sizes 0.15 to 1 m.
// kind 2 is a wind-packed pillow: the same rounded outline, a fuller top and
// sides that meet the snow around it in a crease instead of fading out.
const FORMS = (() => {
  const rng = makeRng(9051);
  const L = [];
  const add = (u, z, a, b, c, yawDeg, h, top = 0.8, warp = 0.1, kind = 0) => {
    const yaw = yawDeg * DEG;
    L.push({ x: trackX(z) + u, z, ia: 1 / a, ib: 1 / b, ic: 1 / c, sn: Math.sin(yaw), cs: Math.cos(yaw), h, top, warp, kind, seed: 1.7 + L.length * 3.31, r: Math.max(a, b, c) + warp + 0.05 });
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
  // Start, left of the trench: one long rounded drift, lit on top, with a
  // lobe pressed against each end of it.
  add(-1.22, -0.45, 1.5, 0.62, 0.6, 6, 0.25, 0.9, 0.1, 2);
  add(-0.92, -1.75, 0.55, 0.32, 0.32, -10, 0.15, 0.85, 0.08, 2);
  add(-0.95, 0.95, 0.5, 0.34, 0.3, 20, 0.13, 0.85, 0.08, 2);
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
  // Past the top of the step the crest is a whaleback two to three metres
  // across. The trodden strip runs down it in a shallow trough; either side
  // the wind has packed the snow into pillows, each a metre or so long with a
  // smaller lobe or two pressed against it. Those on the right stand high
  // enough that their shadows lie across the strip, with gaps where the low
  // sun comes through; beyond them the shoulder is smooth. Those on the left
  // are lit on top and fall away into the shaded flank.
  const lobed = (u, z, a, b, c, yaw, h, top, lobes) => {
    add(u, z, a, b, c, yaw, h, top, 0.08, 2);
    for (let i = 0; i < lobes; i++) {
      const ang = rng.range(0, 6.283), k = rng.range(0.5, 0.72), ca = Math.cos(ang);
      add(u + ca * (ca > 0 ? c : b) * 0.62, z + Math.sin(ang) * a * 0.62, a * k, b * k, c * k, yaw + rng.range(-35, 35), h * k * rng.range(0.85, 1.1), top, 0.06, 2);
    }
  };
  // Those the film shows close: z, u, a, b, c, yaw, h, top, lobes.
  const HR = [[-7.15, 1.0, 0.85, 0.44, 0.8, -10, 0.5, 1, 0], [-8.8, 0.98, 0.75, 0.4, 0.7, 8, 0.7, 0.8, 1], [-11.05, 0.95, 0.62, 0.38, 0.6, -6, 0.46, 0.8, 1], [-14.2, 1.0, 0.8, 0.42, 0.78, -12, 0.5, 0.85, 1]];
  const HL = [[-7.3, -1.1, 0.9, 0.7, 0.62, 12, 0.3, 0.95, 0], [-8.25, -0.8, 0.42, 0.42, 0.34, -8, 0.22, 0.8, 0], [-10.05, -0.8, 0.6, 0.38, 0.38, 6, 0.4, 0.8, 1], [-12.1, -0.78, 0.5, 0.34, 0.34, -10, 0.32, 0.8, 0], [-13.4, -0.76, 0.4, 0.3, 0.3, 14, 0.24, 0.85, 0]];
  for (const f of HR) lobed(f[1], f[0], f[2], f[3], f[4], f[5], f[6], f[7], f[8]);
  for (const f of HL) lobed(f[1], f[0], f[2], f[3], f[4], f[5], f[6], f[7], f[8]);
  for (let z = -7.75, big = -16.4; z > -35.5; ) {
    const hero = HR.find((f) => z < f[0] + f[2] + 0.2 && z > f[0] - f[2] - 0.2);
    if (hero) { z = hero[0] - hero[2] - rng.range(0.25, 0.6); continue; }
    if (z < big) {
      const a = rng.range(0.55, 0.8);
      lobed(rng.range(0.92, 1.08), z - a, a, rng.range(0.36, 0.44), rng.range(0.55, 0.75), rng.range(-15, 15), rng.range(0.5, 0.7), rng.range(0.75, 0.9), rng() < 0.6 ? 1 : 0);
      z -= 2 * a + rng.range(0.3, 0.7);
      big = z - rng.range(1.6, 2.6);
      continue;
    }
    const a = rng.range(0.32, 0.5);
    if (rng() < 0.7) add(rng.range(0.78, 0.98), z - a, a, rng.range(0.26, 0.32), rng.range(0.3, 0.5), rng.range(-25, 25), rng.range(0.3, 0.48), rng.range(0.7, 1), 0.07, 2);
    // Out on the shoulder only low swells: it is wind-polished.
    if (rng() < 0.4) add(rng.range(1.7, 2.3), z + rng.range(-0.3, 0.3), rng.range(0.5, 0.8), rng.range(0.3, 0.45), rng.range(0.4, 0.6), rng.range(-40, 35), rng.range(0.03, 0.06), 1, 0.1);
    z -= 2 * a * rng.range(0.8, 1.0) + (rng() < 0.4 ? rng.range(0.3, 0.8) : 0);
  }
  for (let z = -10.9; z > -35.5; ) {
    const hero = HL.find((f) => f[1] > -1.0 && z < f[0] + f[2] + 0.15 && z > f[0] - f[2] - 0.15);
    if (hero) { z = hero[0] - hero[2] - rng.range(0.1, 0.4); continue; }
    const big = rng() < 0.3, a = big ? rng.range(0.48, 0.65) : rng.range(0.32, 0.46);
    // Near the outcrop the top is narrow again: only small ones there.
    const narrow = z < -16.6;
    if (narrow) add(-rng.range(0.62, 0.7), z - a * 0.7, a * 0.7, rng.range(0.24, 0.3), rng.range(0.22, 0.26), rng.range(-25, 25), rng.range(0.08, 0.16), rng.range(0.7, 0.95), 0.06, 2);
    else if (big) lobed(-rng.range(0.74, 0.86), z - a, a, rng.range(0.32, 0.4), rng.range(0.32, 0.38), rng.range(-15, 15), rng.range(0.28, 0.4), rng.range(0.75, 0.9), rng() < 0.6 ? 1 : 0);
    else if (rng() < 0.7) add(-rng.range(0.68, 0.82), z - a, a, rng.range(0.3, 0.4), rng.range(0.26, 0.33), rng.range(-30, 30), rng.range(0.12, 0.22), rng.range(0.7, 1), 0.07, 2);
    z -= 2 * a * (narrow ? 0.7 : rng.range(0.8, 1.0)) + (rng() < 0.3 ? rng.range(0.2, 0.6) : 0);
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
    const qq = q * (q < 0 ? f.ib : f.ic);
    const t = 1 - p * p - qq * qq;
    if (t <= 0) continue;
    let v;
    if (f.kind === 2) {
      const tt = t >= f.top ? 1 : t / f.top;
      v = f.h * tt * 0.5 * (tt * (3 - 2 * tt) + 2 - tt) * (1 + 0.15 * noise2(x * 2.2 + f.seed, z * 2.2));
    } else v = f.h * sstep(0, f.top, t) * (1 + 0.22 * noise2(x * 2.6 + f.seed, z * 2.6));
    if (v > 0) { const v2 = v * v; pos += v2 * v2; } else neg += v;
  }
  return Math.sqrt(Math.sqrt(pos)) + neg;
}

// Low rounded swells on the banks at the top of the step. About -0.5 .. 0.6.
const swell = (x, z, side) => 0.6 * noise2(x * 1.1 + side * 9.1, z * 0.9 + 4.4) + 0.3 * noise2(x * 2.3 + 1.7, z * 1.9 - side * 6.3);

// Snow trodden and drifted over: rounded pads pressed against each other,
// each with its own height and a little tilt, creases between. 0 .. 1.
export function pads(x, z, cx, cz, seed, flat = 0) {
  const gx = x / cx, gz = z / cz, ix = Math.floor(gx), iz = Math.floor(gz);
  let s = 0;
  for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) {
    const ax = ix + i, az = iz + j;
    const dx = gx - (ax + 0.2 + 0.6 * hash2(ax + seed, az)), dz = gz - (az + 0.2 + 0.6 * hash2(ax, az + 31 + seed));
    const r3 = hash2(ax - 17, az + 5 * seed), rad = 0.5 + 0.4 * r3;
    const t = 1 - (dx * dx + dz * dz) / (rad * rad);
    if (t <= 0) continue;
    const r4 = hash2(ax + 3 * seed, az - 29);
    // flat: plates with level tops and steep rounded edges instead of cushions.
    const v = (0.3 + 0.7 * r4) * (flat > 0 ? sstep(0, flat, t) : t * (2 - t)) * (1 + 0.5 * (dx * (2 * r3 - 1) + dz * (2 * r4 - 1)));
    const v2 = v * v;
    s += v2 * v2;
  }
  return Math.sqrt(Math.sqrt(s));
}

// Half-width of the clear trodden line. It wanders, so the line never reads as a slot.
const clearW = (z, side) => 0.17 + 0.07 * noise2(z * 0.83 + side * 11.7, 5.3) + 0.04 * noise2(z * 2.3 - side * 3.1, 8.9);

// Ground between the pillows on the crest past the step. Left: a low bank
// out to the lip. Right: the bank stands a foot above the strip, so that the
// strip lies in its shade, and runs out into the shoulder.
function crestBanks(x, z, au, side, lo) {
  if (side < 0) {
    const edge = 0.85 + lo;
    const outer = sstep(edge + 0.3, edge - 0.25, au);
    return outer > 0 ? outer * Math.max(0.02, 0.065 + 0.045 * noise2(z * 0.9 - 5.2, 1.3) + 0.025 * noise2(x * 1.7, z * 1.7 + 2.7)) : 0;
  }
  const outer = sstep(1.7 + lo, 0.8 + 0.4 * lo, au);
  if (outer <= 0) return 0;
  // Knee high, more or less: the sun is 16 degrees up and the strip a metre wide.
  // Its crest rises and falls in scallops a metre long.
  // Further along it is lower, and the sun reaches the left half of the strip.
  return outer * (1 - 0.3 * sstep(-10.2, -12, z)) * Math.max(0.16, 0.3 + 0.14 * noise2(z * 1.05 + 3.1, 9.7) + 0.03 * noise2(x * 1.7 + 1.9, z * 1.7));
}

// The trodden strip on the crest, either side of the line itself: old debris
// trodden down and drifted over, pads a foot or two across.
function crestStrip(x, z, au) {
  const k = sstep(1.0, 0.62, au);
  return k > 0 ? k * 0.075 * pads(x, z, 0.4, 0.48, 11) : 0;
}

// Everything the wind has built on top of the cross-section.
function snowForms(x, z, ut) {
  const au = Math.abs(ut);
  if (au > 4.2 || z > 3.6 || z < -40) return 0;
  const side = ut < 0 ? -1 : 1;
  // On the crest the edges of the line swing in and out by a boot's width.
  // Past it the trodden strip is some three feet wide.
  const w = clearW(z, side) + 0.09 * sstep(-7.3, -8.4, z) * noise2(z * 0.47 + side * 31.3, 1.9) + crestNew(z) * (0.15 - 0.08 * sstep(-12.5, -16, z) + 0.08 * noise2(z * 1.7 + side * 5.9, 3.7));
  // Past the step the banks of the line rise over a foot or more: a trough, not a slot.
  // At the start the trench is wide to the left: the drift there stands back from it.
  const w0 = side < 0 ? w + 0.3 * sstep(-2.6, -1.9, z) : w;
  const open = sstep(w0, w0 + 0.2 + 0.07 * noise2(z * 1.4, side * 4.2) + crestNew(z) * (0.14 + 0.1 * noise2(z * 0.9 + side * 2.3, 6.1)), au);
  if (open <= 0) return 0;
  const rest = 1 - 0.65 * sstep(-21.6, -23.2, z) * sstep(-29.0, -26.6, z);
  let h = formsAt(x, z);
  // Away from the line the snow rolls gently, a few degrees either way over
  // a metre or less: under a sun this low that alone models it.
  if (au > 0.45) h += sstep(0.45, 0.8, au) * (0.03 * noise2(x * 1.3 + 5.5, z * 1.3 - 2.2) + 0.018 * noise2(x * 2.6 - 1.1, z * 2.6 + 7.3));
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
        const sw = swell(x, z, side);
        was = (h + wc * outer * bank) * (1 + 0.25 * sw) + 0.1 * wc * outer * patch * sw;
      }
    }
    if (n > 0) {
      // The pillows stand in the bank, not on it.
      const bank = wc * crestBanks(x, z, au, side, lo), h2 = h * h, b2 = bank * bank;
      now = (h > 0 ? Math.sqrt(Math.sqrt(h2 * h2 + b2 * b2)) : h + bank) + wc * crestStrip(x, z, au);
    }
    h = lerp(was, now, n);
  }
  return open * rest * h;
}

// ------------------------------------------------------------------ rock
//
// Both rocks are height fields on the 4 cm lattice, so nothing can overhang.
// Their broken look comes from stepped geometry: the buttress is a stack of
// beds, every bed a row of bricks set back by its own amount, with snow
// wedged on the treads; the outcrop is a cluster of tilted slabs standing on
// edge. The rock value written next to the height is 1 on bare rock and
// ROCK_SNOW where snow lies on rock (still rock for the axe and the boots).

const ROCK_SNOW = 0.7;

// Dip-free height of bed plane j, for j = BED_J0 .. BED_J0 + BED_N.
const BED_J0 = -12, BED_N = 46;
const BEDY = new Float64Array(BED_N + 1);
for (let i = 0; i <= BED_N; i++) {
  let lo = BED_J0 + i - 0.4, hi = BED_J0 + i + 0.4;
  for (let k = 0; k < 48; k++) { const m = 0.5 * (lo + hi); if (bedWarp(m) < BED_J0 + i) lo = m; else hi = m; }
  BEDY[i] = BED.t * 0.5 * (lo + hi);
}
const jointW = (j, set) => (set ? BED.jb[0] + BED.jb[1] * Math.sin(BED.jb[2] * j + BED.jb[3]) : BED.ja[0] + BED.ja[1] * Math.sin(BED.ja[2] * j + BED.ja[3]));
const jointAt = (n, j, set) => n + BED.jj[0] * Math.sin(BED.jj[1] * n + BED.jj[2] * j + BED.jj[3] * set);
function jointCell(g, j, set) {
  let n = Math.floor(g);
  if (g < jointAt(n, j, set)) n--; else if (g >= jointAt(n + 1, j, set)) n++;
  return n;
}

// The buttress stands beside the first part of the route. All its faces run
// along the lattice: the left face (x = xl) at arm's length from the track,
// and front/back faces (toward -z / +z) that step back brick by brick so that
// the front-right corners of the bricks lie on one line along the sun's ground
// direction (z = zf + sh (x - x0)), the back-left corners on another. The
// shadow of the front therefore crosses the track as one clean line (the
// film's shadow boundary), and nothing of the rock can shade the start.
export const BUTTRESS = { cx: 4.85, cz: -3.25, a: 4.0, b: 1.7, h: 6.5, x0: 0.85, xl: BED.mx, xr: 8.85, zf: -4.84, zb: -1.55, top: 7.4 };

const RISER = 0.045; // width of a riser on the lattice
// Setback of every bed of the face toward the track: some beds stand flush on
// the one below (never more than two in a row), the others leave a ledge one
// to five cells wide.
const BED_SET = new Float64Array(BED_N + 1);
for (let i = 0, s = 0, flush = 0; i <= BED_N; i++) {
  const j = BED_J0 + i, r = hash2(j, 71);
  let d = j < 2 ? 0 : r < 0.42 ? 0 : r < 0.8 ? 0.05 + 0.1 * (r - 0.42) : 0.10 + 0.5 * (r - 0.8);
  if (d > 0) flush = 0; else if (j >= 2 && ++flush > 2) { d = 0.05 + 0.1 * r; flush = 0; }
  BED_SET[i] = s += d;
}
// Setback of a bed whose top is `rel` above the snow at the foot of a face: a
// wall that leans back a little up to `wall`, stepping back faster above it.
const lean = (rel, wall, k0, k1) => k0 * clamp(rel, 0, wall) + (rel > wall ? k1 * (rel - wall) : 0);
// Setback of one brick: most of it belongs to the whole bed (a ledge that runs
// along the face), the rest to the brick (flush, set back, or missing).
// Bricks at and below the snow sit on the base line.
function brickOff(rBed, rBrick, rel) {
  if (rel < 0.1) return 0;
  return (rBed < 0.35 || rBed >= 1 ? 0 : 0.30 * (rBed - 0.35)) + (rBrick < 0.62 ? 0 : rBrick < 0.92 ? 0.4 * (rBrick - 0.62) : 0.12 + 2.6 * (rBrick - 0.92));
}

let _lodged = 0; // 1 when the last rock top returned is snow lying on the rock

// How far (x, z) lies inside the outline of the buttress's lowest beds
// (negative outside). Master joints run through all beds and carry the steps
// of the front and the back; the faces of this point's step are left in _zF
// and _zB. The lowest beds stand 0.17 proud behind (see sB below).
let _zF = 0, _zB = 0;
function buttressOutline(x, z) {
  const B = BUTTRESS;
  const cM = jointCell((x - BED.mx) / BED.wm, 50, 0);
  const xm0 = BED.mx + BED.wm * jointAt(cM, 50, 0), xm1 = BED.mx + BED.wm * jointAt(cM + 1, 50, 0);
  _zF = B.zf + BED.sh * (xm1 - B.x0);
  _zB = B.zb + BED.sh * (xm0 - B.x0) + 0.32 * sstep(3.4, 2.2, xm0);
  return Math.min(x - B.xl, B.xr - x, z - _zF, _zB + 0.17 - z);
}

function buttressTop(x, z, h) {
  const B = BUTTRESS;
  _lodged = 0;
  if (x < B.xl - 0.1 || x > B.xr + 0.1) return -1e9;
  const zs = z - BED.sh * (x - B.x0);
  if (zs < B.zf - 0.7 || zs > B.zb + 1.2) return -1e9;
  const m0 = buttressOutline(x, z), zF = _zF, zB = _zB;
  if (m0 < -0.1) return -1e9;
  const baseF = crestY(zF) + 0.36, baseB = crestY(zB) + 0.36;
  // Beds far below the snow all reach this outline: start just under the snow.
  let jLo = -9;
  if (m0 > 0.3) {
    jLo = Math.max(jLo, Math.floor((h + bedDip(x, z) - 0.9) / BED.t) - 2);
    while (jLo > -9 && BEDY[jLo + 1 - BED_J0] > h + bedDip(x, z) - 0.9) jLo--;
  }
  const capY = B.top - 1.3 * hash2(Math.floor(x / 1.7 + 0.3), Math.floor(z / 1.1) + 40);
  let y = BEDY[jLo - BED_J0], mc = 1e9, snowY = -1e9;
  for (let j = jLo; j < BED_J0 + BED_N; j++) {
    const y0 = BEDY[j - BED_J0], y1 = BEDY[j + 1 - BED_J0];
    const wA = jointW(j, 0), wB = jointW(j, 1);
    const cA = jointCell(x / wA, j, 0), cB = jointCell(z / wB, j, 1);
    const zc = 0.5 * wB * (jointAt(cB, j, 1) + jointAt(cB + 1, j, 1));
    // Height of this bed above the snow at the foot of each face.
    const relL = y1 - (crestY(zc) + 0.36), relF = y1 - baseF, relB = y1 - baseB;
    // The lowest beds form a plinth behind. The front stays plane and steep
    // for the shadow line.
    const sL = BED_SET[j - BED_J0] + (relL > 2.6 ? 0.4 * (relL - 2.6) : 0) + brickOff(1, hash2(cB + 131, j * 17 + 5), relL);
    const sR = lean(relL, 2.6, 0.12, 0.5) + brickOff(hash2(j, 3), hash2(cB + 523, j * 17 + 3), relL);
    const sF = lean(relF, 2.6, 0.04, 0.19) + (relF < 2.6 ? 0.35 : 1) * brickOff(hash2(j, 9), hash2(cA + 257, j * 17 + 9), relF);
    const sB = lean(relB, 1.2, 0.10, 0.19) + brickOff(hash2(j, 11), hash2(cA + 389, j * 17 + 11), relB) - 0.17 * sstep(0.9, 0.2, relB);
    let marg = Math.min(x - B.xl - sL, B.xr - x - sR, z - zF - sF, zB - z - sB);
    // Skyline: blocks of the top beds are missing here and there.
    const capped = y1 > capY;
    if (capped) marg = -1;
    if (marg < RISER && snowY < -1e8) {
      // First bed that does not cover this point: we are on the tread of the
      // bed below, or on this bed's riser. Snow lodges against the riser and
      // thins out toward the lip of the tread.
      const r = hash2(cA * 3 + cB * 7 + 11, j * 5 + 1);
      let d;
      if (capped) d = (0.05 + 0.08 * hash2(cA + 9, cB + j)) * clamp(mc / 0.14, 0, 1) * sstep(0.2, 0.5, r + 0.25);
      else {
        const amt = sstep(0.3, 0.7, r) * Math.min(0.04 + 0.09 * hash2(cB * 5 + 3, cA + j * 3), 0.6 * (y1 - y0));
        d = amt * clamp(1 + Math.min(marg, 0) / (0.09 + 0.7 * amt), 0, 1) * clamp((mc - 0.03) / 0.08, 0, 1);
      }
      snowY = y0 + d;
    }
    if (marg < mc) mc = marg;
    if (mc <= 0) break;
    y += (mc >= RISER ? 1 : mc / RISER) * (y1 - y0);
  }
  if (snowY > y + 0.012) { _lodged = sstep(0.012, 0.03, snowY - y); y = snowY; }
  return y - bedDip(x, z);
}

// The outcrop on the crest: a low massif of thick slabs standing on edge,
// striking diagonally across the crest so that their broad faces turn away
// from the sun and only their ends and edges are lit. Each is a rotated box
// under two tilted planes (a corner broken off). The slabs on the flank stand
// lower than those on the crest, so the massif follows the ground.
const OUTCROP = (() => {
  const rng = makeRng(4242);
  const cz = ROUTE.outcropZ;
  const cx = crestX(cz) - 0.62;
  const blocks = [];
  const add = (x, z, yaw, ha, hb, h, ta, tb) => {
    const k = rng.range(0, Math.PI * 2), ks = rng.range(0.5, 1.5);
    // Foot of the block: between the level of the crest and the snow under it.
    const snow = crestY(z) + profile(x - crestX(z), z, x - trackX(z));
    const y0 = lerp(crestY(cz) + 0.12, snow, 0.72);
    blocks.push({
      x, z, c: Math.cos(yaw), s: Math.sin(yaw), ha, hb, y0, h, ta, tb,
      ca: Math.cos(k) * ks, cb: Math.sin(k) * ks, ch: h + rng.range(0.02, 0.16),
      // side slopes: one broad face nearly vertical, the other leaning
      s0: rng.range(4.5, 7), s1: rng.range(2.0, 3.2), s2: rng.range(3.5, 6),
      lh: rng.range(0.26, 0.44), l0: rng(), // height and phase of the ledges of the leaning face
      cap: rng() < 0.5 && Math.abs(ta) + Math.abs(tb) < 0.6 ? rng.range(0.04, 0.09) : 0,
      r2: (Math.hypot(ha, hb) + 0.07) ** 2, // reach, with the neighbouring lattice points
    });
  };
  // main slabs
  for (let i = 0; i < 9; i++) {
    const t = (i + rng.range(-0.3, 0.3)) / 8 - 0.5; // along the strike
    const yaw = -0.85 + rng.range(-0.35, 0.35);
    const px = cx - 0.42 + t * 1.9 + rng.range(-0.2, 0.2);
    const pz = cz + t * 1.1 + rng.range(-0.45, 0.45);
    const big = 1 - 1.8 * t * t;
    add(px, pz, yaw, rng.range(0.2, 0.4), rng.range(0.35, 0.7), rng.range(0.42, 0.78) * big + 0.15, rng.range(-0.4, 0.4), rng.range(-0.6, 0.6));
  }
  // teeth on top of them and broken blocks around their feet
  for (let i = 0; i < 18; i++) {
    const ang = rng() * Math.PI * 2, rad = (i < 9 ? 0.1 : 0.4) + 0.6 * Math.sqrt(rng());
    const top = i < 9 ? 0.36 : 0;
    add(cx - 0.42 + Math.cos(ang) * rad * 1.15, cz + Math.sin(ang) * rad * 1.0, rng.range(-1.6, -0.6), rng.range(0.08, 0.16), rng.range(0.12, 0.3), top + rng.range(0.18, 0.42), rng.range(-0.6, 0.6), rng.range(-0.8, 0.8));
  }
  return { cx, cz, blocks };
})();
export const OUTCROP_CENTER = { x: OUTCROP.cx, z: OUTCROP.cz };

// Top of the outcrop's rock at one point, or far below where no slab stands.
function outcropRaw(x, z) {
  _lodged = 0;
  let best = -1e9, cap = 0, led = 0;
  const B = OUTCROP.blocks;
  for (let i = 0; i < B.length; i++) {
    const b = B[i];
    const dx = x - b.x, dz = z - b.z;
    const a = b.c * dx + b.s * dz;
    const c = -b.s * dx + b.c * dz;
    const ea = b.ha - Math.abs(a), eb = b.hb - Math.abs(c);
    if (ea <= 0 || eb <= 0) continue;
    const top = Math.min(b.h + b.ta * a + b.tb * c, b.ch + b.ca * a + b.cb * c);
    // The face toward the approach leans and is broken into ledges: risers
    // two and a half times as steep, treads level, snow lying on the treads.
    let sa = ea * b.s0, tread = 0;
    if (a < 0) {
      const f = ea * b.s1 / b.lh + b.l0, i = Math.floor(f);
      sa = Math.max(0, i + Math.min(1, (f - i) * 2.5) - b.l0) * b.lh;
      tread = i >= 1 ? sstep(0.45, 0.6, f - i) : 0;
    }
    const sb = eb * b.s2;
    const side = Math.min(sa, sb) - 0.05;
    const v = b.y0 + Math.min(top, side);
    if (v > best) {
      best = v;
      cap = side > top + 0.05 ? b.cap * clamp((side - top) / 0.5, 0, 1) : 0;
      led = sa < sb && side < top ? tread : 0;
    }
  }
  if (cap > 0.012) { best += cap; _lodged = sstep(0.012, 0.03, cap); }
  else if (led > 0) { best += 0.03 * led; _lodged = led; }
  return best;
}

// Top of the rock at (x, z) where it stands above the snow surface h, or far
// below; _lodged as above. The slabs cross the lattice diagonally, so their
// height is averaged over the lattice cell (a 3 x 3 tent): sampled at points,
// every steep face would come out as a row of teeth.
function outcropTop(x, z, h) {
  if (Math.abs(z - OUTCROP.cz) > 2.4 || Math.abs(x - OUTCROP.cx + 0.5) > 2.2) return -1e9;
  // The rock stops at the left rim of the track.
  const fade = sstep(-0.3, -0.52, x - trackX(z));
  if (fade <= 0) return -1e9;
  let near = false;
  for (let i = 0, B = OUTCROP.blocks; i < B.length && !near; i++) near = (x - B[i].x) ** 2 + (z - B[i].z) ** 2 < B[i].r2;
  if (!near) return -1e9;
  const o0 = outcropRaw(x, z), lodged = o0 > h ? _lodged : 0, e = 0.5 * NEAR.cell;
  let o = 4 * Math.max(o0, h);
  for (let k = 0; k < 9; k++) {
    if (k === 4) continue;
    const i = (k % 3) - 1, j = ((k / 3) | 0) - 1;
    o += (i && j ? 1 : 2) * Math.max(outcropRaw(x + i * e, z + j * e), h);
  }
  o /= 16;
  _lodged = lodged;
  return o > h + 1e-4 ? h + (o - h) * fade : -1e7;
}

// Rock rising out of the snow surface h. Returns the new surface height and
// leaves the rock value of the point in _rock.
function rockOver(x, z, h) {
  let top;
  if (z > -6.5) {
    top = buttressTop;
    // Wind scoop along the foot of the face toward the track. The snow must
    // not lean against the rock at the height of the bank: the shadow pass
    // draws only faces turned away from the sun, so the bank is shaded by the
    // rock only where the sun's rays reach that face through the air.
    const B = BUTTRESS;
    const sc = sstep(B.xl - 0.31, B.xl - 0.17, x) * sstep(B.xl + 0.45, B.xl + 0.2, x) * sstep(B.zf + 0.2, B.zf + 0.45, z) * sstep(-1.0, -1.3, z);
    if (sc > 0) h -= 0.2 * sc;
  } else if (Math.abs(z - OUTCROP.cz) < 3.3) {
    top = outcropTop;
    // Snow packed around the outcrop, up to the left rim of the track: a
    // mound under it, a hump on the crest in front of it (seen from the
    // approach it hides the foot of the rock) and a bank against its flank.
    const rim = sstep(-0.3, -0.52, x - trackX(z));
    if (rim > 0) {
      const dx = x - OUTCROP.cx, dz = z - OUTCROP.cz;
      const ex = (dx + 0.3) / 1.15, ez = dz / 1.75;
      h += rim * (0.26 * Math.exp(-1.6 * (ex * ex + ez * ez)) + 0.2 * Math.exp(-(((dx + 0.45) / 0.75) ** 2) - ((dz - 1.25) / 0.7) ** 2)
        + 0.65 * Math.exp(-(((dx + 1.6) / 0.8) ** 2) - ((dz - 0.5) / 1.3) ** 2));
    }
  } else return h;
  const y = top(x, z, h);
  if (y > h + 0.02) {
    const m = sstep(0.02, 0.09, y - h);
    _rock = m * lerp(1, ROCK_SNOW, _lodged);
    return lerp(h, y, m);
  }
  if (y > -1e8) {
    // Foot of a wall. A lattice cell that climbs a face must be rock from its
    // lower edge, or the interpolated rock value would paint snow up the face.
    const e = NEAR.cell;
    if (Math.max(top(x - e, z, h), top(x + e, z, h), top(x, z - e, h), top(x, z + e, h), top(x - e, z - e, h), top(x + e, z - e, h), top(x - e, z + e, h), top(x + e, z + e, h)) > h + 0.12) _rock = 1;
  }
  return h;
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
  h = rockOver(x, z, h); // buttress and outcrop; sets _rock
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

// The data resolves 10 m and reads as smooth cones. Closer than RELIEF_R the
// steep ground is broken into crags: planar facets on jittered lattices at
// several scales, each scale fading out where the terrain mesh gets too
// coarse to carry it. Everything is driven by the data's own slope.
export const RELIEF_R = 5200;
let _relief = 0;
export const lastRelief = () => _relief; // 0..1: how much relief was applied

// Facet size (m), distance where the scale ends, distance where it is at
// full strength, amplitude, and how far the scale goes from tilted planes
// (0) to broken crag (1): treads that lie level, risers that stand, blocks
// set above and below their neighbours, all meeting in narrow creases. The
// big scales shape whole faces and keep the planes; the small ones make the
// crags beside the ridge. The mesh cell at distance d is about d / 256.
const CRAG = [
  [130, 5200, 4100, 0.55, 0],
  [58, 2600, 2000, 0.7, 0.3],
  [26, 1300, 1000, 0.8, 1],
  [11.5, 650, 500, 0.85, 1],
  [5, 320, 240, 0.85, 1],
];
// Nothing changes on the climber's ridge: broken crag starts CRAG_OUT metres
// outside the near region and is complete CRAG_RAMP metres further on.
const CRAG_OUT = 40, CRAG_RAMP = 100;
const outsideNear = (x, z) => Math.hypot(Math.max(0, NEAR.x0 - x, x - NEAR.x1), Math.max(0, NEAR.z0 - z, z - NEAR.z1));
// Facets are made on demand and kept per scale in a table around the
// origin: FS numbers per lattice cell, NaN where not made yet.
const FS = 9;
const _facets = CRAG.map((C, k) => {
  const r = Math.ceil((C[1] + 15) / C[0]) + Math.ceil((3 + 7 * k) * 0.61) + 2;
  return { r, dim: 2 * r + 1, f: null };
});
const _spare = new Float64Array(FS);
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
// rest stand steeper, and all of them tilt sideways. In broken crag more of
// them are treads, levelled almost flat so that snow lies on them, the
// risers between stand steeper still, and whole blocks are set up or down.
function facetAt(k, cx, cz) {
  const F = _facets[k], i = cx + F.r, j = cz + F.r;
  let o = 0;
  if (i >= 0 && j >= 0 && i < F.dim && j < F.dim) {
    _fa = F.f; o = (j * F.dim + i) * FS;
    if (_fa[o] === _fa[o]) return o;
  } else _fa = _spare;
  const C = CRAG[k], cell = C[0], seed = 3 + 7 * k;
  const px = cx + 0.1 + 0.8 * hash2(cx + seed, cz), pz = cz + 0.1 + 0.8 * hash2(cx, cz + 57 + seed);
  const wx = (px - seed * 0.37) * cell, wz = (pz + seed * 0.61) * cell;
  const sf = slopeFall(wx, wz, Math.max(8, 0.25 * cell));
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
  c[o + 8] = 7;
  // A facet reaches 1.1 cells from its centre, so one that close to the
  // unchanged ground stays as it was.
  const g = C[4] * sstep(CRAG_OUT + 1.1 * cell + 2, CRAG_OUT + 1.1 * cell + 2 + CRAG_RAMP, outsideNear(wx, wz));
  if (g > 0) {
    const s = Math.min(sf[0], 2.2) / C[3]; // a slope of the plane, in cells, that cancels the ground's
    c[o + 4] = lerp(c[o + 4], r3 < 0.4 ? -(0.45 + 0.9 * r3) * s : (0.12 + 0.5 * (r3 - 0.4)) * s, g);
    c[o + 5] = lerp(c[o + 5], 0.6 * (2 * r4 - 1) * sc, g);
    c[o + 6] = lerp(c[o + 6], 0.55 * (r5 - 0.5) * sc, g);
    c[o + 8] = lerp(7, 18, g);
  }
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
      const wgt = Math.exp(-c[o + 8] * d) * (1 - d / 1.2) ** 2;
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
  // Planes break only the steep faces; crag takes in the rougher ground
  // around them as well.
  const s = slopeFall(x, z, 12)[0];
  const steep = sstep(0.75, 1.45, s) * w;
  const gc = sstep(CRAG_OUT, CRAG_OUT + CRAG_RAMP, outsideNear(x, z));
  const rough = gc > 0 ? sstep(0.5, 1.05, s) * w : steep;
  if (rough <= 0) return 0;
  if (_facetsDem !== DEM) { _facetsDem = DEM; for (const F of _facets) F.f = new Float64Array(F.dim * F.dim * FS).fill(NaN); }
  let h = 0, any = 0;
  for (let k = 0; k < CRAG.length; k++) {
    const C = CRAG[k];
    if (d >= C[1]) break;
    const f = sstep(C[1], C[2], d) * (gc > 0 ? lerp(steep, rough, gc * C[4]) : 1);
    if (f <= 0) continue;
    h += f * C[3] * C[0] * cragFacets(k, x, z);
    if (f > any) any = f;
  }
  if (gc > 0) { _relief = any; return h; }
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
