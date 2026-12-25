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

// Past the top of the step the crest is broad and wind-cut (see crestTop). 1 where the
// surface is that, 0 where it is as the trodden line was built: nothing changes within a
// boot's length of the line, nor in the band right of it where the axe goes in, and the
// outcrop stands on the ground it was set on.
let _asBuilt = false;
// (Right of the line the bank as built is kept to half a metre out; from twenty metres
// on, where the line widens to a stance, a hand further.)
const bankFrom = (z) => 0.5 + 0.08 * sstep(-19.5, -20.5, z);
function crestOut(z, au, side) {
  if (_asBuilt || z > -5.85 || au < 0.48) return 0;
  const u0 = side < 0 ? 0.48 : bankFrom(z);
  const k = sstep(-5.85, -6.3, z) * sstep(u0, u0 + (side < 0 ? 0.16 : 0.08), au);
  return side < 0 && z < -16.2 ? k * (1 - sstep(-16.2, -17.0, z) * sstep(-24.4, -23.6, z)) : k;
}
// Where the left edge of the top turns away from the sun, from the line. At the top of
// the step the ground a pace left of the line falls away (three steps off the line
// there are a slip); a pace further on the top is two paces wide on that side, a broad
// smooth shoulder in the sun, for two paces; and from nine metres on the line runs
// along the left edge of the top: the snow left of it falls away from the sun from the
// line itself.
const crestFar = (z) => sstep(-8.4, -9.2, z);
export const crestLip = (z) => 0.7 + 0.15 * sstep(-5.9, -6.3, z) + 0.75 * sstep(-6.9, -7.6, z) - 1.0 * crestFar(z) + 0.05 * noise2(z * 0.37, 4.4);
// The right bank is low for the first paces, so that the low sun lies on the trodden
// line between the mounds; from ten metres on it stands two hands above the line,
// uneven along its length, and shades it. (Higher, and the camera at head height sees
// little but the bank's shaded side on its right.)
const bankTop = (z) => { const f = sstep(-9.4, -10.4, z); return sstep(-5.9, -6.9, z) * (lerp(0.07, 0.22, f) + 0.03 * noise2(z * 0.6 + 3.1, 9.7) + 0.04 * f * noise2(z * 1.9 - 4.2, 2.6)); };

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

// The bank right of the trodden line, from the start to the top of the step: its height above
// the line. At the start (wt) it is worn down to a low lip: the trench there is cut into level
// snow, and its wall is the clean edge of that cut (see the imprint field).
const wallTop = (z, wb, wt) => 0.125 - 0.01 * wb - wt * (0.05 + 0.015 * sstep(0.05, 0.5, noise2(z * 1.45 - 3.3, 6.6)));
// How much of that bank is still missing at u metres right of the line (0 at its top): the
// imprint field builds the groove's clean right edge out of it.
export function wallLack(u, z) {
  if (u <= 0 || z > 3.6 || z < -6.4) return 0;
  const wb = sstep(-2.1, -3.5, z), wt = sstep(-2.6, -1.9, z);
  const sw = u + 0.045 * noise2(z * 1.7 - 7.3, 6.1) + 0.02 * noise2(z * 4.9, 1.4);
  return (1 - sstep(-4.0, -6.3, z)) * wallTop(z, wb, wt) * (1 - sstep(0.18, 0.3 + 0.04 * wb + 0.08 * wt, sw));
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
    // Clear of the line the top runs out to its lip (see crestLip) and rolls over there
    // into the face: slowly where the top is broad. From nine metres on the top falls
    // away from the line at once (g0: the low sun only grazes it) and breaks off at the
    // lip into a face too steep to be seen from the line, for a pace and a half down;
    // below that the face lies back and from four metres out is as it was.
    const ko = ut < 0 ? crestOut(z, -ut, -1) : 0;
    if (ko > 0) {
      const far = crestFar(z), wd = lerp(0.93, 1.35, sstep(-7.0, -7.8, z)) - 1.0 * far, a1 = crestLip(z) - lerp(0.235, 0.2, far) * wd, c1 = a1 + 1.4, g0 = 0.3 * far;
      hc = lerp(hc, -(0.1 * s + g0 * (sstepInt(0.48, 0.56, s) - sstepInt(0.9, 1.3, s)) + (1.5 + 0.5 * far) * sstepInt(a1, a1 + wd, s) - far * (sstepInt(c1, c1 + 1, s) - 0.5 * sstepInt(c1 + 2.1, c1 + 3.1, s))) + 0.98 * e1 + e2, ko);
    }
    hp = -(0.04 * s + 1.5 * sstepInt(1.4, 3.0, s)) + 0.92 * e1 + e2;
  } else {
    const s = u;
    const e = 0.6 * sstepInt(110, 300, s);
    // Right wall, then a low bench of hard snow that climbs gently toward the rock.
    const sw = s + 0.045 * noise2(z * 1.7 - 7.3, 6.1) + 0.02 * noise2(z * 4.9, 1.4);
    hs = wallTop(z, wb, wt) * sstep(0.18, 0.3 + 0.04 * wb + 0.08 * wt, sw) - 0.025 * (s > 0.34 ? Math.min(s, 4) - 0.34 : 0) + 0.3 * sstep(4.5, 9, s) - lerp(0.0, 0.85, wr) * sstepInt(1.8, 3.6, s) - (1 - wr) * 0.85 * sstepInt(9.5, 11, s) + e;
    // Past the step the right shoulder rolls over within a metre into a face
    // too steep to be seen from the crest; lower down it lies back again.
    const n = crestNew(z), a0 = 1.3 + lipOut(z, 1) * (1 - 0.5 * n) - 0.5 * n;
    hc = -(0.06 * s + (0.79 + 1.2 * n) * sstepInt(a0, a0 + 1.7 - 0.9 * n, s)) + 1.2 * n * sstepInt(3, 6, s) + e;
    // Clear of the line, once the crest has its form (n), the right shoulder is level
    // for a good pace (the bank on it is in snowForms) and rolls over within another
    // into the face; that lies back lower down, where it comes to the line it had.
    const ko = ut > 0 ? n * crestOut(z, ut, 1) : 0;
    if (ko > 0) {
      const a1 = 1.2 - 0.3 * sstep(-7.2, -7.9, z) + 0.2 * lipOut(z, 1), m0 = (1.7 * (a1 + 0.55) - 1.99 * (1.2 + 0.5 * lipOut(z, 1)) + 5.4) / 0.91 - 1.4;
      hc = lerp(hc, -(0.06 * s + 1.7 * sstepInt(a1, a1 + 1.1, s)) + 0.91 * sstepInt(m0, m0 + 2.8, s) + e, ko);
    }
    hp = -(0.03 * s + 0.82 * sstepInt(2.0, 4.2, s)) + e;
  }
  return lerp(lerp(hs, hc, wc), hp, wp);
}

// The right bank of the crest is no wall: between its humps it is cut down,
// along the sun's rays, so that the low sun comes through to the strip in
// bands. 0 where the bank stands, 1 in a gap.
const SUN_DZ = -Math.cos(SUN_AZ) / Math.sin(SUN_AZ); // dz per metre of x along a ray
const sunGap = (x, z) => sstep(-0.1, 0.25, noise2((z - SUN_DZ * x) * 1.25 + 7.7, 2.2));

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
  add(0.7, -0.7, 0.6, 0.4, 0.42, -8, 0.05, 0.85, 0.09);   // (a low swell: the snow the axe stands in lies in the sun, and no side of it is steep)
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
  // The small pillows of the right bank that stand in a gap of it (see sunGap)
  // are low: the sun passes over them.
  for (const f of L) {
    const u = f.x - trackX(f.z);
    if (f.kind === 2 && f.h < 0.49 && u > 0.7 && u < 1.2 && f.z < -8.3 && f.z > -20.5 && !HR.some((q) => Math.abs(f.z - q[0]) < q[2] + 0.15)) f.h *= 1 - 0.6 * sunGap(f.x, f.z) * sstep(-10.5, -9.5, f.z);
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
// (Lower clear of the line: there the broken crust in the imprint field lies on them.)
function crestStrip(x, z, au) {
  const k = sstep(1.0, 0.62, au);
  return k > 0 ? k * (0.075 - 0.03 * sstep(0.46, 0.6, au) * sstep(-10.5, -9.5, z)) * pads(x, z, 0.4, 0.48, 11) : 0;
}

// 0 .. 0.8 of the bank's height; nothing within reach of the line.
function bankGap(x, z, au) {
  const k = sstep(0.44, 0.6, au) * sstep(-7.5, -8.3, z) * sstep(-10.5, -9.5, z);
  return k > 0 ? 0.8 * k * sunGap(x, z) : 0;
}

// ------------------------------------------------- the crest past the step
//
// Clear of the trodden line the top of the crest is hard snow that the wind has cut,
// not built. Mounds a pace or two long and a foot high at most, each a low round back
// with one side cut off in a plane: a face that looks away from the sun, with a crisp
// edge along its top. Between and on them smaller pieces of the same make, and sastrugi
// a hand high drawn out along the wind. No side is steeper than the lattice carries.
const CREST = (() => {
  const rng = makeRng(4177);
  const L = [];
  // u, z: the middle. a: half-length along the edge of the cut. b: half-width behind the
  // cut, c: toward it. face: where the cut looks, in degrees from the left (-X) round
  // toward the route ahead (-Z). cut: how far out from the middle its foot lies (in c;
  // 1 or more = no cut), rising from there at slope k. top: 1 = a round back, less = level
  // on top. bend: how far the ends of the cut lie back from its middle.
  const add = (u, z, a, b, c, face, h, cut = 9, k = 1, top = 1, bend = 0, warp = 0.07) => {
    const th = face * DEG;
    L.push({ x: trackX(z) + u, z, ia: 1 / a, ib: 1 / b, ic: 1 / c, cs: -Math.cos(th), sn: -Math.sin(th), h, cut: cut * c, k, top, bend, warp, seed: 2.3 + L.length * 5.17, r: Math.max(a, b, c) + warp + 0.05 });
  };
  // Where the step comes up the snow is smooth. Two paces on, round-backed mounds a
  // pace long stand on both sides of the line: the ones on the right knee-high, so that
  // each lays its shadow across the line, with the sun on the line between them; the
  // one on the left in the sun.
  add(1.1, -8.15, 0.55, 0.9, 0.6, 0, 0.38);
  add(1.0, -7.7, 0.3, 0.55, 0.45, -20, 0.27);
  add(1.45, -8.55, 0.3, 0.4, 0.4, 30, 0.44, 0.75, 1.1, 0.8);
  add(1.15, -9.6, 0.52, 0.9, 0.62, 0, 0.4);
  add(1.32, -9.2, 0.32, 0.5, 0.42, 25, 0.31, 0.7, 1.0, 0.8);
  add(0.98, -10.0, 0.28, 0.4, 0.4, -15, 0.3);
  add(-1.2, -7.9, 0.55, 0.45, 0.5, 180, 0.2);
  add(-0.74, -10.7, 0.5, 0.26, 0.3, 180, 0.2);
  // Further on, a pace out on the right bank, a row of mounds with saddles between,
  // their cut faces toward the line and their backs running out into the shoulder.
  const right = (z, a, h, face) => {
    const u = rng.range(1.25, 1.6), c = rng.range(0.4, 0.5);
    add(u, z, a, rng.range(0.6, 0.9), c, face, h, rng.range(0.55, 0.85), rng.range(0.9, 1.2), rng.range(0.7, 1), rng.range(-0.15, 0.25) * a);
  };
  for (let z = -10.3; z > -35.5; ) {
    const a = rng.range(0.5, 0.95);
    right(z - a, a, rng.range(0.08, 0.16) + 0.12 * sstep(-14.5, -16.5, z), rng.range(-8, 40));
    z -= 2 * a * rng.range(0.75, 1.0) + (rng() < 0.3 ? rng.range(0.4, 1.0) : 0);
  }
  // Left of it they are lower, and most are cut at the lip, toward the basin.
  for (let z = -11.0; z > -35.5; ) {
    if (z < -16.4 && z > -23.6) { z = -23.6; continue; } // the outcrop
    const lip = crestLip(z), a = rng.range(0.35, 0.75), h = rng.range(0.05, 0.1);
    add(-(lip - rng.range(0.02, 0.14)), z - a, a, rng.range(0.3, 0.4), rng.range(0.3, 0.4), rng.range(-25, 25), h, rng() < 0.7 ? rng.range(0.5, 0.8) : 9, rng.range(0.8, 1.1), rng.range(0.6, 1), rng.range(-0.2, 0.2) * a);
    z -= 2 * a * rng.range(0.8, 1.1) + (rng() < 0.4 ? rng.range(0.3, 0.9) : 0);
  }
  // Smaller pieces on both banks: plates and wedges a foot or two across.
  for (let z = -8.0; z > -35.5; z -= rng.range(0.25, 0.7)) {
    const left = rng() < 0.5, a = rng.range(0.16, 0.34), h = rng.range(0.04, 0.09), fc = rng.range(-60, 60), u = left ? -rng.range(0.6, crestLip(z) - 0.05) : rng.range(0.78, 1.5);
    const c = a * rng.range(0.6, 1), ct = rng.range(0.1, 0.6), k = rng.range(0.7, 1.1), tp = rng.range(0.45, 0.8);
    if (!(left && z < -16.4 && z > -23.6)) add(u, z, a, a * rng.range(0.6, 1), c, fc, h, ct, k, tp, 0, 0.04);
  }
  const z1 = -5, n = 32, B = [];
  for (let i = 0; i < n; i++) B.push([]);
  for (const f of L) for (let i = Math.max(0, Math.floor(z1 - f.z - f.r)); i <= Math.min(n - 1, Math.floor(z1 - f.z + f.r)); i++) B[i].push(f);
  return { B, z1, n };
})();

// Height of the mounds at (x, z): where two meet, the taller shows, with a crease between.
// The small pieces (under a hand high) lie on whatever is there.
function crestFormsAt(x, z) {
  const i = Math.floor(CREST.z1 - z);
  if (i < 0 || i >= CREST.n) return 0;
  const B = CREST.B[i];
  let top = 0, small = 0;
  for (let k = 0; k < B.length; k++) {
    const f = B[k];
    let dx = x - f.x, dz = z - f.z;
    if (dx > f.r || dx < -f.r || dz > f.r || dz < -f.r) continue;
    dx += f.warp * noise2(x * 1.7 + f.seed, z * 1.7 - f.seed);
    dz += f.warp * noise2(x * 1.7 - f.seed + 5.3, z * 1.7 + 2.1);
    const p = (dx * f.sn - dz * f.cs) * f.ia; // along the edge of the cut
    const q = dx * f.cs + dz * f.sn; // across it, toward where the cut looks
    const qq = q * (q < 0 ? f.ib : f.ic);
    const t = 1 - p * p - qq * qq;
    if (t <= 0) continue;
    const tt = t >= f.top ? 1 : t / f.top;
    let v = f.h * tt * tt * (3 - 2 * tt);
    const w = f.k * (f.cut - q - f.bend * (p < 0 ? -p : p));
    if (w < v) v = w;
    if (f.h < 0.1) { if (v > small) small = v; } else if (v > top) top = v;
  }
  return top + small;
}

// Sastrugi: ridges drawn out along the wind, each with a long back toward the sun and a
// short scarp away from it. They begin and end, and no two lie the same distance apart.
// About -0.5 .. 0.5.
function windRidges(x, z) {
  const al = 0.8 * x - 0.6 * z, cr = 0.6 * x + 0.8 * z;
  const t = cr * 2.1 + 0.8 * noise2(al * 0.55 + 3.3, cr * 1.2) + 0.3 * noise2(al * 1.9, cr * 3.1 + 7.7);
  const k0 = Math.floor(t), f = t - k0;
  const on = sstep(-0.15, 0.35, noise2(al * 0.8 + k0 * 7.31, k0 * 3.17));
  return on > 0 ? on * (0.35 + 0.65 * hash2(k0, 57)) * ((f < 0.22 ? f / 0.22 : (1 - f) / 0.78) - 0.5) : 0;
}

// The bank of the trodden line where the wind-cut snow takes over from it, right of the
// line (bankFrom): as it was built there. The top beyond begins at that height (so the
// bank has no rim of its own) and comes to its own level within a foot.
const EDGE_Z = -5.8, EDGE_D = 0.04, EDGE_N = 810;
let EDGE = null;
function bankEdge(z) {
  if (!EDGE) {
    EDGE = new Float32Array(EDGE_N);
    _asBuilt = true;
    for (let i = 0; i < EDGE_N; i++) { const zi = EDGE_Z - i * EDGE_D, u0 = bankFrom(zi) + 0.04; EDGE[i] = snowForms(trackX(zi) + u0, zi, u0); }
    _asBuilt = false;
  }
  const f = Math.min(EDGE_N - 1.001, Math.max(0, (EDGE_Z - z) / EDGE_D)), i = Math.floor(f);
  return lerp(EDGE[i], EDGE[i + 1], f - i);
}

// What stands on the cross-section there (the right bank itself is added in snowForms).
function crestTop(x, z, ut) {
  const au = ut < 0 ? -ut : ut;
  let h = 0, rough;
  if (ut > 0) {
    // The first paces right of the line are smooth; so is the face below the shoulder.
    rough = sstep(-7.2, -7.7, z) * sstep(2.3, 1.5, au);
  } else {
    // A low rim out to the lip where the step comes up; further on the top falls away
    // from the line at once and lies dim. Nothing on the flank below the lip.
    const lip = crestLip(z);
    rough = sstep(lip + 0.3, lip, au);
    h = (0.05 + 0.03 * noise2(z * 0.9 - 5.2, 1.3)) * sstep(0.3, 0.7, au) * sstep(lip + 0.4, lip - 0.1, au) * sstep(-9.0, -8.3, z) * sstep(-7.0, -7.8, z);
  }
  if (rough > 0) h += rough * (crestFormsAt(x, z) + 0.085 * windRidges(x, z));
  // The snow rolls gently, a few degrees either way over a metre or less.
  return h + sstep(0.45, 0.8, au) * (0.03 * noise2(x * 1.3 + 5.5, z * 1.3 - 2.2) + 0.018 * noise2(x * 2.6 - 1.1, z * 2.6 + 7.3));
}

// Everything the wind has built on top of the cross-section.
function snowForms(x, z, ut) {
  const au = Math.abs(ut);
  if (au > 4.2 || z > 3.6 || z < -40) return 0;
  const side = ut < 0 ? -1 : 1;
  const rest = 1 - 0.65 * sstep(-21.6, -23.2, z) * sstep(-29.0, -26.6, z);
  // Past the step, clear of the line: the wind-cut top.
  const ko = crestOut(z, au, side);
  let cut = 0;
  if (ko > 0) {
    const k = rest * sstep(-37, -31, z);
    cut = k * crestTop(x, z, ut);
    if (side > 0 && au < 2.6) { const u0 = bankFrom(z) + 0.04; cut += lerp(bankEdge(z), k * bankTop(z), sstep(u0, u0 + 0.3, au)) * sstep(2.6, 1.4, au); }
  }
  if (ko >= 1) return cut;
  // On the crest the edges of the line swing in and out by a boot's width.
  // Past it the trodden strip is some three feet wide.
  const w = clearW(z, side) + 0.09 * sstep(-7.3, -8.4, z) * noise2(z * 0.47 + side * 31.3, 1.9) + crestNew(z) * (0.15 - 0.08 * sstep(-12.5, -16, z) + 0.08 * noise2(z * 1.7 + side * 5.9, 3.7));
  // Past the step the banks of the line rise over a foot or more: a trough, not a slot.
  // At the start the trench is wide to the left: the drift there stands back from it.
  const w0 = side < 0 ? w + 0.3 * sstep(-2.6, -1.9, z) : w;
  const open = sstep(w0, w0 + 0.2 + 0.07 * noise2(z * 1.4, side * 4.2) + crestNew(z) * (0.14 + 0.1 * noise2(z * 0.9 + side * 2.3, 6.1)), au);
  if (open <= 0) return ko * cut;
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
      // (Further on it is lower by a fifth, so that its shadow leaves the far margin of the strip.)
      const bank = wc * crestBanks(x, z, au, side, lo) * (side > 0 ? (1 - bankGap(x, z, au)) * (1 - 0.22 * sstep(0.44, 0.6, au) * sstep(-9.3, -10.3, z) * sstep(-21, -20, z)) : 1), h2 = h * h, b2 = bank * bank;
      now = (h > 0 ? Math.sqrt(Math.sqrt(h2 * h2 + b2 * b2)) : h + bank) + wc * crestStrip(x, z, au);
    }
    h = lerp(was, now, n);
  }
  // High on the bank the wind has scoured a shallow hollow into the top of the
  // left drift, a pace clear of the line: the drift's top lies back from the
  // sun there, and the shadow of the rock closes over it sooner.
  const scour = ut < -0.95 && z < -3.9 && z > -5.3 ? 0.16 * sstep(-0.95, -1.3, ut) * sstep(-2.5, -1.9, ut) * sstep(-3.9, -4.22, z) * sstep(-5.3, -4.8, z) : 0;
  return lerp(open * rest * h - scour, cut, ko);
}

// ------------------------------------------------------------------ rock
//
// Both rocks are height fields on the 4 cm lattice, so nothing can overhang:
// the surface is the top of everything that stands at a point. No face is
// steeper than the lattice can carry (a ramp a cell and a half wide), so
// faces may run in any direction without breaking into rows of teeth. The
// rock value written next to the height is 1 on bare rock and falls to
// ROCK_SNOW as snow lies thicker on it (still rock for the axe and the boots).

const ROCK_SNOW = 0.7;
const NONE = -1e9;

// ---- Bedding of the buttress, shared with the rock shader (glsl.js).
//
// The rock is cut by fracture planes that lie roughly level. With the bedding
// height of a point yb = y + bedDip(x, z), plane k lies at
// yb = y[k] + (two waves of its own), so no two planes are parallel and none
// is straight. A plane marked as a lens instead lies max(0, y[k] + waves)
// above the plane below it: the thin bed between them swells and pinches out.
// Bed k is the rock between planes k and k + 1; the beds differ in thickness
// by a factor of four and more. c[k] is the middle height of plane k, open[k]
// how strongly the fracture shows.
export const BED = (() => {
  const rng = makeRng(20430);
  const y = [], c = [], lens = [], open = [], u1 = [], u2 = [];
  const wave = (amp, l0, l1) => {
    const k = (2 * Math.PI) / rng.range(l0, l1), a = rng.range(0, 2 * Math.PI);
    return [amp, k * Math.cos(a), k * Math.sin(a), rng.range(0, 2 * Math.PI)];
  };
  let top = -4.2; // the highest the last plane reaches
  let thin = true;
  while (top < 8.4) {
    const r = rng();
    if (!thin && r < 0.3) {
      const t = rng.range(0.02, 0.10), w1 = wave(rng.range(0.10, 0.17), 1.6, 3.6), w2 = wave(rng.range(0.008, 0.02), 0.35, 0.8);
      c.push(c[c.length - 1] + t + 0.4 * w1[0]);
      y.push(t); lens.push(1); u1.push(w1); u2.push(w2); open.push(rng.range(0.45, 1));
      top += t + w1[0] + w2[0];
      thin = true;
    } else {
      const thick = rng() < 0.5;
      const t = thick ? rng.range(0.5, 0.95) : rng.range(0.22, 0.42);
      const w1 = wave(rng.range(0.02, 0.06), 1.2, 3.5), w2 = wave(rng.range(0.006, 0.016), 0.35, 0.8);
      const yk = top + t + w1[0] + w2[0]; // its lowest point is t above the highest of the last
      y.push(yk); c.push(yk); lens.push(0); u1.push(w1); u2.push(w2); open.push(thick ? rng.range(0.7, 1) : rng.range(0.35, 0.9));
      top = yk + w1[0] + w2[0];
      thin = !thick;
    }
  }
  return {
    n: y.length, y, c, lens, open, u1, u2,
    dz: 0.07, dx: 0.045, // regional dip
    warp: [[0.06, 0.9, 0.6, 0.0], [0.03, -1.1, 2.3, 1.0], [0.011, 3.1, 7.3, 2.0]], // amplitude, kx, kz, phase
    // Flexures: belts across which the whole bedding steps up or down by a
    // hand or two, so no fracture keeps its level along a face. Each is nx, nz
    // (its normal in plan), its place along the normal, and the step; given
    // here as the normal's bearing and a point on it.
    flex: [[100, 0.9, -3.92, 0.2], [68, 0.9, -2.8, -0.24], [18, 3.1, -3.0, 0.22], [152, 5.6, -2.0, -0.2], [84, 1.3, -1.9, 0.18], [40, 7.2, -1.0, 0.16]]
      .map(([deg, x, z, t]) => { const nx = Math.cos(deg * DEG), nz = Math.sin(deg * DEG); return [nx, nz, nx * x + nz * z, t]; }),
    flexW: 0.3, // half width of a belt
  };
})();
export function bedDip(x, z) {
  const W = BED.warp, F = BED.flex;
  let t = 0;
  for (let i = 0; i < F.length; i++) { const f = F[i], d = f[0] * x + f[1] * z - f[2]; t += d >= BED.flexW ? f[3] : d > -BED.flexW ? f[3] * sstep(-BED.flexW, BED.flexW, d) : 0; }
  return t + BED.dz * z + BED.dx * x + W[0][0] * Math.sin(W[0][1] * x + W[0][2] * z + W[0][3]) + W[1][0] * Math.sin(W[1][1] * x + W[1][2] * z + W[1][3]) + W[2][0] * Math.sin(W[2][1] * x + W[2][2] * z + W[2][3]);
}
const BED_WAVES = (() => { const a = new Float64Array(BED.n * 8); for (let k = 0; k < BED.n; k++) { a.set(BED.u1[k], k * 8); a.set(BED.u2[k], k * 8 + 4); } return a; })();
// Bedding heights of all planes at (x, z).
function bedPlanes(x, z, out) {
  let p = NONE;
  for (let k = 0, o = 0; k < BED.n; k++, o += 8) {
    const v = BED.y[k] + BED_WAVES[o] * Math.sin(BED_WAVES[o + 1] * x + BED_WAVES[o + 2] * z + BED_WAVES[o + 3]) + BED_WAVES[o + 4] * Math.sin(BED_WAVES[o + 5] * x + BED_WAVES[o + 6] * z + BED_WAVES[o + 7]);
    p = out[k] = BED.lens[k] ? p + (v > 0 ? v : 0) : v;
  }
}

// ---- The buttress beside the first part of the route.
//
// A low wall of bedded rock on the right of the bank, about a man's height
// above the snow where the bank is steepest and no higher than plane BT.kTop
// of the bedding anywhere. In plan it lies between two lines that run along
// the sun's ground direction (front: toward -z, back: toward +z), closed by
// the face toward the track (x = faceXL(z): a pace from the track beside the
// bank, standing back twice as far toward the start) and a far face at x = xr.
//
// Three surfaces bound it from above:
//  - the top: the bedding plane kTop;
//  - the front cap: the rock is worn down to a slope that rises from the snow
//    at the front line. Its shadow is the edge of the shade across the track
//    at the top of the bank;
//  - the back roof: toward the start the beds break off in steps under a
//    plane that holds the sun's direction, so the shade of the whole rock ends
//    on the ground along the line where that plane meets the snow. That line
//    leaves the right wall of the trench two paces from the start and crosses
//    the bank on the left of the track: the start and the drift on the left
//    lie in the sun, the track up the bank and the bank itself in shade.
//
// Every bed is a core set back behind its faces and, in front of the core, a
// skin of blocks of very different lengths. A block has its own setback (some
// are missing, a few stand proud), its own bulge, and edges rounded by its
// own radius; the top of the buttress at a point is the top of the highest
// bed that reaches it.
// zf, zb: where its front and back lines pass x0. The front cap rises from capY
// at zf, capM metres per metre. The roof passes through (roofX, roofY, roofZ)
// and rises roofM metres per metre square to the sun's ground direction.
export const BUTTRESS = { x0: 0.85, xl: 0.90, xr: 8.85, zf: -6.33, zb: -1.0, kTop: 12, capY: 1.70, capM: 1.2, roofX: 0.9, roofY: 0.40, roofZ: -2.0, roofM: 1.54 };
const BT = BUTTRESS;
const SUN_SH = SUN[2] / SUN[0], SUN_CS = 1 / Math.hypot(1, SUN_SH); // slope dz/dx of the sun's ground direction
// The sun's ground direction (unit), and how much a ray climbs per metre along it.
const SUN_HL = Math.hypot(SUN[0], SUN[2]), SUN_UX = SUN[0] / SUN_HL, SUN_UZ = SUN[2] / SUN_HL, SUN_RISE = SUN[1] / SUN_HL;
// The face toward the track, in plan, is a V with its point a pace from the
// track at the foot of the bank (xa, za). Toward the start the wall swings
// away, leaving a bench of snow twice as wide; up the bank it runs away at
// 43 degrees, so from the track one looks past its point at the far range.
// Between the wall and the track the bank's snow fills the angle. At the top
// of the bank the lowest beds run on under it as a ledge that barely clears
// the snow, its edge at xr.
const FACE = { xa: 0.97, za: -4.4, zj: -4.35, back: 2.35, v: 0.93, xr: 0.78, kLow: 10 };
const faceXL = (z) => (z < FACE.za ? FACE.xa + FACE.v * (FACE.za - z) : FACE.xa + (FACE.back - FACE.xa) * Math.max(sstep(-4.3, -2.8, z), sstep(-3.9, -3.3, z)));
const faceLow = (z) => { const v = faceXL(z); return z < -5.1 ? FACE.xr + (v - FACE.xr) * sstep(-5.4, -5.1, z) : v; };
// Where the sun's ray through (x0, sz) on the ground meets the wall up the bank.
const faceOnRay = (sz) => { const x = (FACE.xa + FACE.v * (FACE.za - sz + SUN_SH * BT.x0)) / (1 + FACE.v * SUN_SH); return x < FACE.xa ? FACE.xa : x > 2.4 ? 2.4 : x; };
// Height of the back roof, and its slope in plan.
const roofAt = (x, z) => { const dx = x - BT.roofX, dz = z - BT.roofZ; return BT.roofY + SUN_RISE * (dx * SUN_UX + dz * SUN_UZ) + BT.roofM * (dx * SUN_UZ - dz * SUN_UX); };
const ROOF_G = Math.hypot(SUN_RISE, BT.roofM);
// Unit vector along the roof's contours (the edges of its steps), in plan.
const ROOF_EX = (BT.roofM * SUN_UX - SUN_RISE * SUN_UZ) / ROOF_G, ROOF_EZ = (SUN_RISE * SUN_UX + BT.roofM * SUN_UZ) / ROOF_G;

const NB = BED.n - 1; // beds
const RAMP = 0.06; // least width of a face on the lattice
const CORE_R = 0.10; // rounding of the core's edges
// Per face (0 toward the track, 1 front, 2 back, 3 far side) and bed: setback
// of the bed, depth of its skin of blocks, typical length of a block.
const SET = new Float64Array(4 * NB), SKIN = new Float64Array(4 * NB), BLEN = new Float64Array(4 * NB);
const DEEP = new Float64Array(NB); // beyond this depth behind every face a bed is solid
const RUN0 = new Float64Array(NB + 1); // how far the face toward the track has drawn back at each plane
(() => {
  const rng = makeRng(5519);
  for (let f = 0; f < 4; f++) {
    let s = 0, flush = 0, ledge = false;
    for (let k = 0; k < NB; k++) {
      const yk = BED.c[k], t = BED.c[k + 1] - yk;
      const r = rng();
      let d = 0;
      if (yk > 0.2) {
        if (r < 0.42 && flush < 3) { d = rng.range(-0.03, 0.02); flush++; ledge = false; }
        else if (r < 0.8 || ledge) { d = rng.range(0.03, 0.08); flush = 0; ledge = false; }
        else { d = rng.range(0.10, 0.26); flush = 0; ledge = true; }
        // The front and the back stay close to their planes as far up as the
        // shadow on the bank and at the start depends on them.
        if ((f === 1 || f === 2) && yk < 3.4) d *= 0.3;
        // The face toward the track is a wall: it draws back half as much.
        if (f === 0) d *= 0.5;
        // Above that the rock draws in to a broken crest.
        if (yk > 4.4) d += 0.4 * t;
        if (yk > 5.9) d += 0.55 * t;
      }
      s = Math.max(0, s + d);
      if (f === 0) RUN0[k + 1] = s;
      // Its own setback on top of that: beds stand out and draw back in turn.
      SET[f * NB + k] = Math.max(0, s + (yk > 0.2 ? rng.range(-0.06, 0.1) * (f === 1 || f === 2 ? 0.3 : 1) : 0));
      SKIN[f * NB + k] = rng.range(0.08, 0.3) + (yk > 4.4 ? 0.25 : 0);
      BLEN[f * NB + k] = rng.range(0.8, 2.3);
      DEEP[k] = Math.max(DEEP[k], SKIN[f * NB + k] + CORE_R);
    }
  }
})();
// The face toward the track stands on its line where it leaves the snow,
// whatever the height of the snow there (a pace above the start at the top of
// the bank): this is how far the face has drawn back at bedding height yb.
function setAt(yb) {
  const c = BED.c;
  if (yb <= c[0]) return 0;
  for (let k = 0; k < NB; k++) if (yb < c[k + 1]) return RUN0[k] + (RUN0[k + 1] - RUN0[k]) * (yb - c[k]) / (c[k + 1] - c[k]);
  return RUN0[NB];
}
const jointAt = (n, k, f) => n + 0.36 * Math.sin(2.4 * n + 1.7 * k + 0.9 * f);
function jointCell(g, k, f) {
  let n = Math.floor(g);
  if (g < jointAt(n, k, f)) n--; else if (g >= jointAt(n + 1, k, f)) n++;
  return n;
}
// Height of a rounded edge, 0 at its foot to 1 on top: u = distance in from
// the foot over the rounding radius, uR = the same for the width of the
// straight riser, eta = share of the height that is rounded.
function edgeProfile(u, uR, eta) {
  if (u >= 1) return 1;
  const v = 1 - u;
  return (1 - eta) * (u >= uR ? 1 : u / uR) + eta * Math.sqrt(1 - v * v);
}

const _d = new Float64Array(4), _c = new Float64Array(4), _Y = new Float64Array(BED.n);
let _lodged = 0; // 0..1: how much snow lies on the rock top last returned
let _edge = NONE; // metres inside (+) or outside (-) the nearest rock face above the snow, where no rock stands
let _mLast = NONE; // the same for the bed last tried
let _over = 0; // how far the upper plane of the bed found stands above the snow
let _cov = 0; // how high in its bed the top found lies, 0..1
let _hull = false; // whether the point lies within the outline of the buttress
const RING = [-1, -1, 0, -1, 1, -1, -1, 0, 1, 0, -1, 1, 0, 1, 1, 1];
const RING_OPP = [0, 7, 1, 6, 2, 5, 3, 4]; // pairs of opposite neighbours in RING

// How high bed k stands at the point described by _d and _c: 0 (not at all)
// to 1 (to its upper plane).
function bedCover(k) {
  let best = 0;
  _mLast = NONE;
  {
    let q = 0;
    for (let f = 0; f < 4; f++) {
      const a = 1 - (_d[f] - SET[f * NB + k] - SKIN[f * NB + k]) / CORE_R;
      if (a > 0) q += a * a;
    }
    const u = 1 - Math.sqrt(q);
    if (u >= 1) return 1;
    if (u > 0) best = edgeProfile(u, RAMP / CORE_R, 0.25);
    _mLast = u * CORE_R;
  }
  const yk = BED.c[k];
  for (let f = 0; f < 4; f++) {
    const o = f * NB + k, base = _d[f] - SET[o];
    if (base < -0.13 || base > SKIN[o] + 0.5) continue;
    const c = _c[f], W = BLEN[o], n = jointCell(c / W, k, f);
    const c0 = W * jointAt(n, k, f), c1 = W * jointAt(n + 1, k, f);
    const ra = hash2(n * 7 + f * 131 + 3, k * 13 + 5), rb = hash2(n * 11 + f * 57 + 1, k * 29 + 2), rc = hash2(n * 5 + f * 89 + 7, k * 17 + 9);
    let off;
    if (ra < 0.13) continue; // a block that has fallen out: the core shows
    else if (ra < 0.52) off = 0.03 * rb;
    else if (ra < 0.86) off = 0.04 + 0.16 * rb;
    else off = f === 0 ? -0.03 - 0.04 * rb : 0;
    // Bulge of the face, and relief down to the size of a hand.
    let bulge = 0.12 * noise2(c * 0.6 + f * 7.13, yk * 0.9 + 3.3) + 0.045 * noise2(c * 1.7 + 11.1, yk * 2.1 + f * 3.7) + 0.018 * noise2(c * 5.3, yk * 7.1 + f) + 0.01 * noise2(c * 12.3, yk * 17.3 + f * 5.1);
    if (f === 1 || f === 2) bulge = Math.max(0, bulge + 0.1); // nothing stands out beyond the planes along the sun
    const s = Math.max(-0.045, off + bulge);
    const rx = 0.09 + 0.36 * rc, re = 0.07 + 0.25 * rb * rb, gap = 0.07 * ra * rc;
    const eta = 0.25 + 0.65 * hash2(n * 3 + f * 23 + 11, k * 7 + 3);
    let q = 0, a = 1 - (base - s) / rx;
    if (a > 0) q += a * a;
    a = 1 - (c - c0 - gap) / re; if (a > 0) q += a * a;
    a = 1 - (c1 - c - gap) / re; if (a > 0) q += a * a;
    for (let g = 0; g < 4; g++) {
      if (g === f) continue;
      a = 1 - (_d[g] - SET[g * NB + k]) / rx;
      if (a > 0) q += a * a;
    }
    const u = 1 - Math.sqrt(q);
    if (u > 0) { const v = edgeProfile(u, RAMP / rx, eta); if (v > best) best = v; }
    if (u * rx > _mLast) _mLast = u * rx;
  }
  return best;
}

// ---- A shelf low on the wall, either side of its point beside the bank:
// there the beds above bedding plane k stand back a hand's width behind the
// wall's line and the beds below stand out as far in front of it, and carry
// a level top a foot or so above the scoured snow, with a lens of drifted
// snow lying on it against the wall. (The wall stands in its own shade there:
// what is added lies under its shadow, and what is taken from it far below
// the top edge that casts that shadow.)
// w: depth of the shelf, of which `out` stands in front of the wall's line;
// full between z1 and z2, drawn in to nothing at z0 and z3; the top lies
// `lift` above bedding plane k.
const SHELF = { w: 0.24, out: 0.42, z0: -4.64, z1: -4.42, z2: -3.94, z3: -3.66, k: 8, lift: 0.1, snow: 0.13 };
const shelfW = (z) => (z <= SHELF.z0 || z >= SHELF.z3 ? 0 : SHELF.w * sstep(SHELF.z0, SHELF.z1, z) * sstep(SHELF.z3, SHELF.z2, z) * (0.84 + 0.32 * noise2(z * 2.7 + 1.7, 4.4)));
// Top of the beds of the buttress at (x, z) where they stand above the snow
// surface h, or NONE; sets _lodged, and _edge where no rock stands.
function buttressBeds(x, z, h) {
  _lodged = 0; _edge = NONE; _hull = false;
  if (x < FACE.xr - 0.2 || x > BT.xr + 0.16) return NONE;
  const sz = z - SUN_SH * (x - BT.x0);
  const d1 = (sz - BT.zf) * SUN_CS, d2 = (BT.zb - sz) * SUN_CS;
  if (d1 < -0.16 || d2 < -0.16) return NONE;
  // The back roof, uneven by a hand or two.
  const roof = roofAt(x, z) + 0.36 * (noise2(x * 0.62 + 3.1, z * 0.62 - 6.2) - 0.5) + 0.12 * (noise2(x * 2.1 - 1.3, z * 2.1 + 4.4) - 0.5);
  if (roof <= h + 0.02) return NONE;
  const dip = bedDip(x, z), hb = h + dip;
  const set = setAt(hb), dHi = x - faceXL(z) + set, dLo = z < -5.1 ? x - faceLow(z) + set : dHi;
  if (dLo < -0.16) return NONE;
  const sw = shelfW(z);
  _hull = true;
  _d[0] = dLo; _d[1] = d1; _d[2] = d2; _d[3] = BT.xr - x;
  _c[0] = _c[3] = z; _c[1] = _c[2] = (x + SUN_SH * z) * SUN_CS;
  // The rounded top of the front end: the rock is worn down to a slope that
  // rises from the front plane, level along the sun's rays. Its shadow is the
  // edge of the shade across the track, square to it and not along the rays.
  // capY and capM give the height a ray must be stopped at where it passes
  // x = xl; the wall stands further back, so the slope lies higher by what
  // the ray climbs on the way.
  const u = sz - BT.zf;
  const cap = u > 5 ? 1e9 : BT.capY + BT.capM * u + (SUN_RISE / SUN_UX) * (faceOnRay(sz) - BT.xl) + 0.16 * (noise2(x * 1.1 + 5.3, z * 1.1 - 2.7) - 0.5) + 0.06 * (noise2(x * 3.7, z * 3.7 + 9.1) - 0.5) + dip;
  if (cap <= hb + 0.02) return NONE;
  const roofB = roof + dip, ce = x * ROOF_EX + z * ROOF_EZ;
  bedPlanes(x, z, _Y);
  let riser = 9, edge = NONE;
  for (let k = BT.kTop - 1; k >= 0; k--) {
    const y1 = _Y[k + 1];
    if (y1 <= hb + 0.02) break;
    const y0 = _Y[k], T = y1 - y0;
    if (T < 0.012 || y0 >= cap) continue; // pinched out here, or worn away
    _d[0] = (k < FACE.kLow ? dLo : dHi) - (k >= SHELF.k ? (1 - SHELF.out) * sw : 0);
    let m = 1e9;
    for (let f = 0; f < 4; f++) { const v = _d[f] - SET[f * NB + k]; if (v < m) m = v; }
    if (m < -0.14) { riser = -m; if (m > edge) edge = m; continue; }
    // Under the roof the bed breaks off in steps a foot or so high: each
    // riser stands back from the roof by its block, with its own rounding.
    let step = 1;
    if (roofB < y1 + 0.9) {
      const ns = T > 0.42 ? Math.ceil(T / 0.34) : 1, W = BLEN[2 * NB + k];
      let e = 0;
      step = 0;
      for (let j = ns; j >= 1; j--) {
        const n = jointCell(ce / W + 0.37 * j, k + 3 * j, 4);
        const ra = hash2(n * 7 + 535 + j * 71, k * 13 + 5), rb = hash2(n * 11 + 229, k * 29 + 2 + j * 37);
        const back = ra < 0.5 ? 0.02 * rb : ra < 0.88 ? 0.03 + 0.12 * rb : 0.2 + 0.25 * rb;
        const wr = Math.max(RAMP, Math.min(0.16, (T / ns) * (0.14 + 0.2 * rb)));
        e = (roofB - (y0 + (T * j) / ns)) / ROOF_G - back; // how far inside the edge of this step
        if (e <= -wr) continue;
        step = (j - 1 + (e < 0 ? edgeProfile(1 + e / wr, RAMP / wr, 0.2 + 0.5 * ra) : 1)) / ns;
        break;
      }
      if (step <= 0) { riser = -e; if (e > edge) edge = e; continue; }
    }
    let cov = m > DEEP[k] ? 1 : bedCover(k);
    if (cov <= 0) {
      // Beside a block. One that barely clears the snow has no face to show.
      const e = _mLast - 0.12 * sstep(0.22, 0.08, Math.min(y1, cap) - hb);
      riser = -_mLast; if (e > edge) edge = e;
      continue;
    }
    if (step < cov) cov = step;
    let y = y0 + T * cov;
    if (y > cap) { _over = cap - hb; _cov = cov; return cap - dip; }
    _over = y1 - hb; _cov = cov;
    // Snow: drifted against the foot of the bed above, thinning out toward
    // the lip; thin sheets on broad level rock; more of both high up.
    const flat = sstep(0.82, 0.985, cov);
    if (flat > 0) {
      const high = sstep(4.6, 6.2, y - dip);
      let sd = 0;
      if (riser < 0.4) {
        // A lens of drift against the riser, in places.
        const w = sstep(0.4, 0.02, riser), on = sstep(0.28 - 0.5 * high, 0.62 - 0.3 * high, noise2(x * 1.1 + k * 7.3, z * 1.1 - k * 3.1));
        sd = (0.05 + 0.08 * hash2(k, 911)) * w * w * on * on * (0.7 + 0.3 * noise2(x * 6.1 + k, z * 6.1));
      }
      sd = Math.max(sd, (0.02 + 0.06 * high) * sstep(0.35 - 0.7 * high, 0.7 - 0.4 * high, noise2(x * 1.9 + 3.1, z * 1.9 - 7.7 + k)) * Math.min(1, riser / 0.2));
      sd *= flat;
      if (sd > 0.004) { _lodged = sstep(0.004, 0.035, sd); y += sd; }
    }
    return y - dip;
  }
  _edge = edge;
  return NONE;
}

function bedPlane(k, x, z) {
  let p = NONE;
  for (let i = BED.lens[k] ? k - 1 : k, o = i * 8; i <= k; i++, o += 8) {
    const v = BED.y[i] + BED_WAVES[o] * Math.sin(BED_WAVES[o + 1] * x + BED_WAVES[o + 2] * z + BED_WAVES[o + 3]) + BED_WAVES[o + 4] * Math.sin(BED_WAVES[o + 5] * x + BED_WAVES[o + 6] * z + BED_WAVES[o + 7]);
    p = BED.lens[i] ? p + (v > 0 ? v : 0) : v;
  }
  return p;
}
let _shelfIn = NONE; // metres behind the front of the shelf, where it stands above the snow
function shelfTop(x, z, h) {
  _shelfIn = NONE;
  const w = shelfW(z);
  if (w < 0.03) return NONE;
  const d = x - faceXL(z) + SHELF.out * w;
  if (d < -0.2 || d > w + 0.45) return NONE;
  // The front is a broken edge, not a ruled one.
  const e = d + 0.04 * (noise2(z * 7.3 + 2.2, x * 7.3) - 0.5);
  const top = bedPlane(SHELF.k, x, z) - bedDip(x, z) + SHELF.lift + 0.03 * (noise2(x * 3.3 + 7.1, z * 3.3) - 0.5);
  if (top <= h + 0.04) return NONE;
  _shelfIn = e;
  if (e <= 0) return NONE;
  const r = 0.085;
  let y = top - 0.7 * (1 - edgeProfile(e / r, RAMP / r, 0.28));
  if (y <= h + 0.02) return NONE;
  // The lens: thickest against the wall, thinning out to the lip and to both ends.
  // Its edge on the rock wanders by a hand, over lengths the lattice can draw.
  const el = d - 0.03 + 0.05 * (noise2(z * 3.1 + 0.7, 1.3) - 0.5);
  if (el > 0.02) {
    const a = sstep(SHELF.z1 - 0.02, SHELF.z1 + 0.2, z) * sstep(SHELF.z2 + 0.2, SHELF.z2 - 0.06, z);
    const sd = SHELF.snow * a * a * sstep(0.02, 0.2, el) * (0.8 + 0.4 * noise2(x * 2.3 + 1.1, z * 2.3));
    if (sd > 0.004) { _lodged = Math.max(_lodged, sstep(0.004, 0.06, sd)); y += sd; }
  }
  return y;
}
// ---- A slab at the top of the bank: the ledge that runs under the snow there
// shows again for a pace this side of it, a hand's breadth clear of the snow
// beside the track, scoured bare. It lies in the wall's shade and casts none.
const SLAB = { x0: 0.86, x1: 1.36, z0: -5.47, z1: -5.17, up: 0.06 };
function slabTop(x, z, h) {
  if (x < SLAB.x0 - 0.1 || x > SLAB.x1 || z < SLAB.z0 || z > SLAB.z1) return NONE;
  // Its edge toward the track wanders, and runs away from it at the near end.
  const xe = SLAB.x0 + 0.25 * sstep(SLAB.z1 - 0.14, SLAB.z1, z) + 0.06 * (noise2(z * 4.1 + 6.6, 2.9) - 0.5);
  const e = Math.min(x - xe, 1.2 * (SLAB.x1 - x), 2 * (z - SLAB.z0), 0.8 * (SLAB.z1 - z)) + 0.03 * (noise2(x * 8.3 + 1.9, z * 8.3) - 0.5);
  if (e <= 0) return NONE;
  return h + SLAB.up * sstep(0, 0.07, e) * (0.75 + 0.5 * noise2(x * 3.7 - 2.2, z * 3.7 + 8.1));
}
// Top of the buttress at (x, z) where it stands above the snow surface h, or
// NONE; sets _lodged, and _edge where no rock stands.
function buttressTop(x, z, h) {
  let y = buttressBeds(x, z, h);
  // Beside the track at the top of the bank the ledge is worn down to within
  // a hand's breadth of the snow, so that it lies in the wall's shade with it.
  if (z < SLAB.z0 + 0.12 && z > -6.1 && x < 1.5 && y > h + 0.05) {
    const lim = h + 0.05 + 0.04 * noise2(x * 3.7 - 2.2, z * 3.7 + 8.1) + 1.2 * Math.max(0, x - 1.12) + 1.5 * Math.max(0, -5.75 - z);
    if (y > lim) { const a = sstep(SLAB.z0 + 0.12, SLAB.z0 - 0.02, z); y = lerp(y, lim, a); _over = y - h; }
  }
  if (z > SLAB.z0 && z < SLAB.z1 && x < SLAB.x1) {
    const t = slabTop(x, z, h);
    if (t > NONE) { _hull = true; if (t > y) { _lodged = 0; _over = t - h; _cov = 1; y = t; } }
  }
  if (z <= SHELF.z0 || z >= SHELF.z3) return y;
  const lodged = _lodged, over = _over;
  _lodged = 0;
  const s = shelfTop(x, z, h);
  if (_shelfIn > NONE) {
    _hull = true;
    if (s <= NONE && y <= NONE && _shelfIn > _edge) _edge = _shelfIn;
  }
  if (s > y) { _over = s - h; _cov = 1; return s; }
  _lodged = lodged; _over = over;
  return y;
}

// ---- The outcrop on the crest: a low massif of broken rock, a row of
// upright slabs standing side by side along a line that runs from the left
// and behind to the right and in front, highest in the middle, so that from
// the approach it is a jagged pyramid. Its long face is turned toward the
// approach and to the left, away from the sun; the ends of the slabs on the
// right catch it. A horn stands apart on the right, and broken blocks lie low
// at the foot on the left with snow between them. Each block is a box with a
// tilted top, a narrow worn top edge and steep sides, bent out of true by noise.
const OUTCROP = (() => {
  const cz = ROUTE.outcropZ, cx = crestX(cz) - 0.62, y0 = crestY(cz);
  const blocks = [];
  // x, z: centre from (cx, cz); yaw: its long axis, degrees from +x toward +z;
  // a, b: half length and half width; top: height of the top above the crest;
  // ta, tb: tilt of the top along and across; r, e: the top edge rounds off
  // over r, falling by e; k: slope of the sides.
  const add = (x, z, yaw, a, b, top, ta, tb, r, e, k) => {
    blocks.push({ x: cx + x, z: cz + z, c: Math.cos(yaw * DEG), s: Math.sin(yaw * DEG), a, b, top: y0 + top, ta, tb, r, e, k, reach2: (Math.hypot(a, b) + 2.3) ** 2 });
  };
  // A slab of the row: s metres along the row from its middle, d metres out
  // of line toward the left and the approach; its long axis lies across the row.
  const YAW = 50, ca = Math.cos(YAW * DEG), sa = Math.sin(YAW * DEG), mx = -0.46, mz = -0.12;
  const slab = (s, d, w, len, top, ta, tb, skew = 0) => add(mx + s * ca - d * sa, mz + s * sa + d * ca, YAW + 90 + skew, len, w, top, ta, tb, 0.05, 0.05, 8);
  slab(-0.88, 0.04, 0.09, 0.15, 0.20, -0.5, 0.7, 8);
  slab(-0.67, 0.06, 0.09, 0.18, 0.34, -0.5, -0.6, -7);
  slab(-0.47, -0.02, 0.09, 0.21, 0.48, -0.3, 0.9, 6);
  slab(-0.28, 0.06, 0.09, 0.24, 0.52, -0.6, -0.8, -5);
  slab(-0.09, -0.03, 0.09, 0.26, 0.68, -0.4, 0.8, 4);
  slab(0.09, 0.05, 0.085, 0.25, 0.64, -0.7, -0.9, -7);
  slab(0.26, 0.00, 0.085, 0.22, 0.80, -0.6, 0.9, 5); // the top
  slab(0.42, 0.09, 0.075, 0.15, 0.68, -0.5, -0.9, -6);
  slab(0.56, 0.11, 0.065, 0.10, 0.48, -0.3, 1.0, 8);
  add(0.33, 0.30, 70, 0.075, 0.05, 0.56, -0.5, 0.6, 0.03, 0.03, 13); // the horn
  // Broken blocks behind, low.
  add(-0.30, -0.70, 15, 0.20, 0.13, 0.30, 0.3, -0.5, 0.05, 0.05, 6);
  add(-0.90, -0.74, 70, 0.17, 0.12, 0.18, -0.4, -0.3, 0.05, 0.05, 6);
  return { cx, cz, y0, blocks };
})();
export const OUTCROP_CENTER = { x: OUTCROP.cx, z: OUTCROP.cz };

let _near = 9; // distance to the nearest block of the outcrop, 0 inside one
let _apron = 0; // height of the snow drifted against the blocks
let _packed = NONE; // top of the snow packed against the blocks where the ground falls away from them
let _foot = 0; // 1 at the foot of a block that stands out of the snow, falling to 0 a hand's breadth off
// Top of the outcrop's rock at (x, z), where the snow without the drift lies at h.
function outcropRock(x, z, h) {
  let best = NONE;
  _near = 9; _apron = 0; _foot = 0; _packed = NONE;
  // Bent outlines.
  const w = 0.03 * noise2(x * 2.9 + 3.7, z * 2.9 - 1.3) + 0.016 * noise2(x * 7.1 - 5.5, z * 7.1 + 2.3) - 0.023;
  const B = OUTCROP.blocks;
  for (let i = 0; i < B.length; i++) {
    const b = B[i];
    const dx = x - b.x, dz = z - b.z;
    if (dx * dx + dz * dz > b.reach2) continue;
    const p = b.c * dx + b.s * dz, q = -b.s * dx + b.c * dz;
    const ep = Math.abs(p) - b.a + w, eq = Math.abs(q) - b.b + w;
    const pc = p < -b.a ? -b.a : p > b.a ? b.a : p, qc = q < -b.b ? -b.b : q > b.b ? b.b : q;
    const top = b.top + b.ta * pc + b.tb * qc;
    let v, out = 0;
    if (ep > 0 || eq > 0) {
      out = Math.hypot(ep > 0 ? ep : 0, eq > 0 ? eq : 0);
      v = top - b.e - b.k * out;
    } else {
      const ap = 1 + ep / b.r, aq = 1 + eq / b.r;
      const u = Math.hypot(ap > 0 ? ap : 0, aq > 0 ? aq : 0);
      v = top - b.e * (1 - Math.sqrt(1 - (u < 1 ? u * u : 1)));
    }
    if (out < _near) _near = out;
    if (v > best) best = v;
    // Snow is packed against a block to within a foot of the crest's height:
    // a shoulder a foot wide, then falling away more steeply than the flank
    // of the ridge so that it runs out on it. It drifts a third of the way up
    // what then still stands out.
    const pk = Math.min(top - b.e, OUTCROP.y0 + 0.3) - 0.3 - 0.5 * out - 2.5 * (out > 0.35 ? out - 0.35 : 0);
    if (pk > _packed) _packed = pk;
    const rise = top - b.e - (pk > h ? pk : h);
    if (rise > 0) {
      const a = 0.3 * (rise < 1.1 ? rise : 1.1) * Math.exp(-out / 0.34);
      if (a > _apron) _apron = a;
      if (out < 0.24) { const ft = sstep(0.24, 0.1, out) * sstep(0.15, 0.4, rise); if (ft > _foot) _foot = ft; }
    }
  }
  // Relief of the rock itself.
  return best + 0.035 * noise2(x * 4.3 + 1.1, z * 4.3) + 0.018 * noise2(x * 9.7, z * 9.7 + 5.5);
}

// Rock rising out of the snow surface h. Returns the new surface height and
// leaves the rock value of the point in _rock.
function rockOver(x, z, h) {
  if (z > -6.5) {
    // Wind scoop along the foot of the face toward the track, so that the
    // snow of the bank does not lean against the rock.
    const dl = x - faceLow(z) + 0.75 * SHELF.out * shelfW(z);
    let sc = sstep(-0.31, -0.17, dl) * sstep(0.45, 0.2, dl) * sstep(BT.zf + 0.3, BT.zf + 1.0, z) * sstep(-0.9, -1.25, z);
    // Only where a wall stands for the wind to scour along.
    if (sc > 0) sc *= sstep(0.15, 0.7, roofAt(faceLow(z) + 0.2, z) - h);
    if (sc > 0) h -= 0.2 * sc;
    const y = buttressTop(x, z, h);
    // Rock value before any snow lodged on it. Rock that lies just under the
    // snow, or barely clears it, counts as snow on rock; a face is bare to
    // its foot, and at the foot the value rises smoothly to the face, so the
    // line where snow meets rock follows the face and not the lattice.
    const above = y > h + 0.02, lodged = _lodged, m = above ? sstep(0.02, 0.09, y - h) : 0;
    let r = above ? lerp(ROCK_SNOW, 1, m) : y > NONE ? ROCK_SNOW * sstep(0.16, 0.03, h - y) * sstep(0.03, 0.14, _over) : 0;
    // Snow within a few centimetres of a block, if the block shows there.
    const beside = y <= NONE && _edge > -0.15 ? sstep(-0.15, -0.065, _edge) : 0;
    // A lattice point of snow next to one high on a face would be joined to
    // it by a triangle half white: it counts as the foot of the rock. So does
    // snow in a slot one cell wide, with rock standing out of it on both sides.
    if (_hull && r < 0.95) {
      let step = 0, top = NONE, out = 0;
      for (let i = 0; i < 8; i++) {
        const yn = buttressTop(x + NEAR.cell * RING[2 * i], z + NEAR.cell * RING[2 * i + 1], h), d = yn - y;
        if (d > step) step = d;
        if (yn > top) top = yn;
        if (yn > h + 0.06) out |= 1 << i;
      }
      r = Math.max(r, sstep(0.06, 0.2, above ? step : top - h), beside * sstep(0.03, 0.15, top - h));
      for (let i = 0; i < 4; i++) if ((out >> RING_OPP[2 * i]) & (out >> RING_OPP[2 * i + 1]) & 1) r = Math.max(r, 0.9);
    }
    _rock = r * lerp(1, ROCK_SNOW, lodged);
    if (_rock < 0.045 && z < -3.0) {
      // Chips fallen from the wall lie on the snow close against its foot,
      // in patches: a few hundredths of rock value mark where (render only).
      const dv = faceXL(z) - SHELF.out * shelfW(z) - x;
      if (dv > -0.25 && dv < 0.52) {
        const cz = 0.045 * sstep(0.52, 0.24, dv) * sstep(BT.zf + 0.5, BT.zf + 1.0, z - SUN_SH * (x - BT.x0)) * sstep(0.2, 0.7, roofAt(faceXL(z) + 0.2, z) - h) * (0.55 + 0.45 * sstep(0.2, 0.45, noise2(x * 2.3 + 3.7, z * 2.3 - 8.1))) * sstep(0.64, 0.76, x - trackX(z));
        if (cz > _rock) _rock = cz;
      }
    }
    return above ? lerp(h, y, m) : h;
  }
  if (Math.abs(z - OUTCROP.cz) < 3.4) {
    // Snow packed around the outcrop, up to the left rim of the track: a
    // mound under it, a hump on the crest in front of it (seen from the
    // approach it hides the foot of the rock), a bank against its flank, and
    // a drift that climbs the foot of every block.
    const rim = sstep(-0.3, -0.52, x - trackX(z));
    if (rim <= 0) return h;
    const dx = x - OUTCROP.cx, dz = z - OUTCROP.cz;
    const ex = (dx + 0.3) / 1.15, ez = dz / 1.75;
    h += rim * (0.26 * Math.exp(-1.6 * (ex * ex + ez * ez)) + 0.2 * Math.exp(-(((dx + 0.45) / 0.75) ** 2) - ((dz - 1.25) / 0.7) ** 2)
      + 0.65 * Math.exp(-(((dx + 1.6) / 0.8) ** 2) - ((dz - 0.5) / 1.3) ** 2) + 0.5 * Math.exp(-(((dx + 1.05) / 0.5) ** 2) - ((dz - 0.4) / 0.7) ** 2));
    if (dx < -4.6 || dx > 1.2 || Math.abs(dz) > 3.3) return h;
    const o = outcropRock(x, z, h);
    const pk = _packed + 0.12 * noise2(x * 1.3 + 4.1, z * 1.3);
    if (pk > h) h += rim * (pk - h);
    // The drift is uneven.
    h += rim * (0.72 - 0.28 * noise2(x * 0.9 + 2.2, z * 0.9)) * _apron;
    if (o < h - 0.25 && _foot <= 0) return h;
    // Thin snow on what lies nearly level, high on the rock.
    const cap = 0.04 * sstep(0.42, 0.62, noise2(x * 5.3 + 9.1, z * 5.3 - 4.4)) * sstep(OUTCROP.y0 + 0.25, OUTCROP.y0 + 0.45, o) * sstep(0.02, 0.0, _near);
    const y = h + (o + cap - h) * rim;
    // The rock value rises smoothly through the line where the rock comes out
    // of the snow, so that line follows the rock and not the lattice.
    // The coarse lattice levels that draw the outcrop from afar spread a face
    // over a cell, so the snow at its foot counts as rock for a hand's breadth.
    _rock = Math.max(sstep(-0.22, 0.1, o + cap - h), _foot) * sstep(0.0, 0.3, rim) * lerp(1, ROCK_SNOW, sstep(0.004, 0.035, cap));
    return y > h ? lerp(h, y, sstep(0.0, 0.07, y - h)) : h;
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

// The basin left of the route, reshaped where the data is read (the files in
// public/dem keep the surveyed heights). Two smooth cuts, neither of which
// touches anything within 300 m of the route or raises any ground:
//  - the cirque under the pyramid: ground between the basin floor and the top
//    of the wall's lower band is lowered, most where the wall's foot was, so
//    the floor runs further out as a snow apron and the wall above it stands
//    steeper; ground above CIRQUE.top keeps its height, so summits and the
//    skyline stay where they are;
//  - a trough from the basin out to the trunk glacier, toward 74 degrees left
//    of the route: the ridge that closed the basin on that side is cut down
//    to a floor that falls with distance, narrower on the pyramid's side so
//    that the pyramid's west flank and the range beyond it stand.
const CIRQUE = { floor: -800, foot: -240, top: 160, cut: 260, cx: -1050, cz: -1550, rx: 1900, rz: 1450 };
const TROUGH = { x: -600, z: -170, dx: -0.961262, dz: -0.275637, floor: -850, fall: 0.03 };
export function basinSculpt(x, z, h) {
  const guard = sstep(300, 750, Math.hypot(x, z + 30));
  if (guard <= 0) return h;
  const C = CIRQUE, ex = (x - C.cx) / C.rx, ez = (z - C.cz) / C.rz;
  const mc = (1 - sstep(0.55, 1, ex * ex + ez * ez)) * sstep(250, -350, x) * guard;
  if (mc > 0 && h > C.floor && h < C.top) h -= mc * C.cut * (h < C.foot ? Math.pow(sstep(C.floor, C.foot, h), 0.8) : 1 - sstep(C.foot, C.top, h));
  const R = TROUGH, rx = x - R.x, rz = z - R.z, s = rx * R.dx + rz * R.dz;
  if (s <= 200 || s >= 9000) return h;
  const c = rx * R.dz - rz * R.dx, north = c < 0; // the pyramid's side
  const q = north ? sstep(1500, 6000, s) : sstep(800, 5000, s);
  const r0 = north ? 250 + 350 * q : 350 + 550 * q, wd = north ? 550 + 350 * q : 700 + 500 * q;
  const w = (1 - sstep(r0, r0 + wd, Math.abs(c))) * sstep(200, 900, s) * (1 - sstep(7400, 9000, s)) * guard;
  if (w <= 0) return h;
  const t = Math.max(s - 500, 0), over = h - (R.floor - R.fall * t * t / (t + 800));
  // What stands above the floor, rounded where it meets it; a little of the
  // old relief is left on the floor.
  return h - 0.85 * w * 0.5 * (over + Math.sqrt(over * over + 3600));
}
// More changes to the shape, none within 300 m of the route. Each scales what
// stands above a base level, so ribs and gullies keep their form.
//  - The pyramid's summit is a level crest half a kilometre long in the data
//    and reads as a dome. Its west end is drawn up into a point and the crest
//    east of it down into a shoulder (HORN); the buttress that stands out
//    south-west of it is lowered (SHOULDER), so the skyline falls from the
//    summit to the basin in one line on that side.
//  - The crag right of the route is a rounded hill in the data: its top is
//    drawn up into a point (CRAGTOP).
//  - The ranges behind that crag stood higher in the view than the crag, and
//    the crest the route follows rises to a second top beyond it: they are
//    lowered to under half, from 8 to 65 degrees right of the route (BACK
//    from 500 m to 6 km, BACK2 the massif at 7 km).
//  - What the trough left standing on its north side, a buttress with a rock
//    needle behind it, is lowered into a foothill (FOOT).
const HORN = { x: -1400, z: -2468, base: 400, keepW: 1.0, keepE: 0.5, tip: 0.35, r: 450, r0: 600, r1: 1400 };
const SHOULDER = { x: -1850, z: -1850, r: 500, base: -300, cut: 0.2 };
const CRAGTOP = { x: 235, z: -325, base: 30, keep: 0.75, tip: 0.5, r: 100, r0: 110, r1: 190 };
const BACK = { a0: 8 * DEG, a1: 16 * DEG, a2: 63 * DEG, a3: 65.5 * DEG, d0: 480, d1: 700, d2: 4800, d3: 6000, base: 0, k: 0.42 };
const BACK2 = { a0: 50 * DEG, a1: 55 * DEG, a2: 63 * DEG, a3: 65.5 * DEG, d0: 5000, d1: 6000, d2: 9200, d3: 10200, base: 0, k: 0.4 };
const FOOT = { a0: -67 * DEG, a1: -64 * DEG, a2: -52 * DEG, a3: -49 * DEG, d0: 2800, d1: 3200, d2: 5700, d3: 6300, base: -700, k: 0.45 };
const horn = (H, h, r, keep) => { const out = sstep(H.r0, H.r1, r); return H.base + (h - H.base) * (lerp(keep, 1, out) + H.tip * Math.max(1 - r / H.r, 0) * (1 - out)); }; // a cone: straight sides
function peakSculpt(x, z, h) {
  const H = HORN, S = SHOULDER;
  if (h > S.base) {
    const q = Math.hypot(x - S.x, z - S.z) / S.r;
    if (q < 1) h = S.base + (h - S.base) * (1 - S.cut * (1 - sstep(0.3, 1, q)));
  }
  if (h <= H.base) return h;
  const r = Math.hypot(x - H.x, z - H.z);
  return r >= H.r1 ? h : horn(H, h, r, lerp(H.keepW, H.keepE, sstep(-150, 150, x - H.x)));
}
function cragSculpt(x, z, h) {
  const C = CRAGTOP;
  if (h <= C.base) return h;
  const r = Math.hypot(x - C.x, z - C.z);
  if (r >= C.r1) return h;
  const guard = sstep(300, 345, Math.hypot(x, z - clamp(z, -20, 0)));
  return guard <= 0 ? h : lerp(h, horn(C, h, r, C.keep), guard);
}
const wedge = (W, x, z) => { // 0..1 inside a sector of a ring about the route
  if (z >= 0) return 0;
  const t = x / -z;
  if (t <= W.t0 || t >= W.t3) return 0;
  const dd = x * x + z * z;
  if (dd <= W.d0 * W.d0 || dd >= W.d3 * W.d3) return 0;
  const d = Math.sqrt(dd), a = Math.atan(t);
  return sstep(W.a0, W.a1, a) * (1 - sstep(W.a2, W.a3, a)) * sstep(W.d0, W.d1, d) * (1 - sstep(W.d2, W.d3, d));
};
for (const W of [BACK, BACK2, FOOT]) { W.t0 = Math.tan(W.a0); W.t3 = Math.tan(W.a3); }
const lowered = (W, x, z, h) => { if (h <= W.base) return h; const m = wedge(W, x, z); return m <= 0 ? h : W.base + (h - W.base) * lerp(1, W.k, m); };
const backSculpt = (x, z, h) => lowered(BACK, x, z, h);
const back2Sculpt = (x, z, h) => lowered(BACK2, x, z, h);
const footSculpt = (x, z, h) => lowered(FOOT, x, z, h);
//  - Under this low sun the lower third of the pyramid stands in the shadow of
//    the mountain on the sun's side. The crest the route follows runs on
//    toward that side nearly level, and its shadow reaches only the
//    pyramid's foot. It is raised into a wall beyond the right edge of every
//    view of the pass (the reference pass never sees further right than 64
//    degrees from the route; the wall starts at WALL.az0 and its crest runs
//    out along WALL.az). The crest's height is set per sun ray (WALL_C: the
//    ray's offset across the sun's direction, WALL_H: the height there), so
//    the edge of the shadow has the outline wanted on the pyramid's face.
const WALL = { az: 70 * DEG, az0: 66 * DEG, t0: 600, t1: 3700, back: 1.1 };
const WALL_C = [-2600, -2300, -2000, -1750, -1575, -1445, -1360, -1165, -945, -860, -755, -600, -450];
const WALL_H = [-200, 600, 830, 740, 760, 820, 885, 800, 470, 220, 150, 0, -200];
const WALL_LX = Math.sin(WALL.az), WALL_LZ = -Math.cos(WALL.az), WALL_M0 = -Math.tan(WALL.az - WALL.az0), WALL_M1 = 0.18 * WALL_M0;
function wallSculpt(x, z, h) {
  const t = x * WALL_LX + z * WALL_LZ; // along the crest
  if (t <= WALL.t0 || t >= WALL.t1) return h;
  const u = z * WALL_LX - x * WALL_LZ; // across it, toward the sun
  const m = sstep(WALL_M0 * t, WALL_M1 * t, u);
  if (m <= 0) return h;
  const c = SUN_UX * z - SUN_UZ * x;
  if (c <= WALL_C[0] || c >= WALL_C[WALL_C.length - 1]) return h;
  let k = 1;
  while (c > WALL_C[k]) k++;
  const f = (c - WALL_C[k - 1]) / (WALL_C[k] - WALL_C[k - 1]);
  const top = lerp(WALL_H[k - 1], WALL_H[k], f * f * (3 - 2 * f)) + 22 * noise2(c / 70, 3.7) - WALL.back * Math.max(u, 0);
  return top > h ? h + m * (top - h) : h;
}
//  - The massif that closed the basin on the left stood where the trough now
//    runs. The film has such a range, snow-capped and in the sun, further off
//    and further right: beyond the pyramid's west flank. The surveyed massif
//    is set down there again, twice: turned about the route (rot) and s times
//    as far away and (but for hs) as high, so from the route each copy has
//    the outline the massif had, in thicker air; the second is its mirror
//    image (about the direction am), further off, lower, left of the first. A copy stands
//    only where it is higher than the ground it is set on.
const RANGE_SRC = { a0: -78 * DEG, a1: -75 * DEG, a2: -64 * DEG, a3: -61 * DEG, d0: 2700, d1: 3100, d2: 5200, d3: 5800 };
const RANGES = [{ rot: 19 * DEG, s: 1.45, hs: 1, am: 0 }, { rot: 18 * DEG, s: 1.6, hs: 0.85, am: -70 * DEG }];
function rangeLayer(g, R) {
  const S = RANGE_SRC, n = g.n, c = g.cell, H = g.h;
  // the sector the copy falls in
  const b0 = (R.am ? 2 * R.am - S.a3 : S.a0) + R.rot, b1 = (R.am ? 2 * R.am - S.a0 : S.a3) + R.rot;
  const i0 = Math.max(0, Math.floor((R.s * S.d3 * Math.sin(b0) - g.x0) / c)), i1 = Math.min(n - 1, Math.ceil((R.s * S.d0 * Math.sin(b1) - g.x0) / c));
  const j0 = Math.max(0, Math.floor((-R.s * S.d3 * Math.cos(b1) - g.z0) / c)), j1 = Math.min(n - 1, Math.ceil((-R.s * S.d0 * Math.cos(b0) - g.z0) / c));
  const w = i1 - i0 + 1, T = new Float32Array(w * Math.max(j1 - j0 + 1, 0)), M = new Float32Array(T.length);
  const t0 = Math.tan(b0), t1 = Math.tan(b1);
  const q0 = (R.s * S.d0) ** 2, q3 = (R.s * S.d3) ** 2;
  for (let j = j0; j <= j1; j++) {
    const z = g.z0 + j * c;
    if (z >= 0) continue;
    // only the cells of the row between the sector's two bearings
    const ia = Math.max(i0, Math.floor((-z * t0 - g.x0) / c)), ib = Math.min(i1, Math.ceil((-z * t1 - g.x0) / c));
    for (let i = ia; i <= ib; i++) {
    const x = g.x0 + i * c, t = x / -z, dd = x * x + z * z;
    if (t <= t0 || t >= t1 || dd <= q0 || dd >= q3) continue;
    const d = Math.sqrt(dd) / R.s;
    let a = Math.atan(t) - R.rot;
    if (R.am) a = 2 * R.am - a;
    const xs = d * Math.sin(a), zs = -d * Math.cos(a); // the same point of the surveyed massif
    const gx = (xs - g.x0) / c, gz = (zs - g.z0) / c, p = gx | 0, q = gz | 0, fx = gx - p, fz = gz - q, k = q * n + p;
    if (p < 0 || q < 0 || p > n - 2 || q > n - 2) continue;
    const o = (j - j0) * w + i - i0;
    T[o] = R.s * R.hs * ((H[k] * (1 - fx) + H[k + 1] * fx) * (1 - fz) + (H[k + n] * (1 - fx) + H[k + n + 1] * fx) * fz);
    M[o] = sstep(S.a0, S.a1, a) * (1 - sstep(S.a2, S.a3, a)) * sstep(S.d0, S.d1, d) * (1 - sstep(S.d2, S.d3, d));
    }
  }
  return () => {
    for (let j = j0; j <= j1; j++) for (let i = i0, k = j * n + i0, o = (j - j0) * w; i <= i1; i++, k++, o++) if (T[o] > H[k]) H[k] += M[o] * (T[o] - H[k]);
  };
}
function sculptGrid(g) {
  const H = g.h;
  const each = (x0, x1, z0, z1, fn) => {
    const i0 = Math.max(0, Math.floor((x0 - g.x0) / g.cell)), i1 = Math.min(g.n - 1, Math.ceil((x1 - g.x0) / g.cell));
    const j0 = Math.max(0, Math.floor((z0 - g.z0) / g.cell)), j1 = Math.min(g.n - 1, Math.ceil((z1 - g.z0) / g.cell));
    for (let j = j0; j <= j1; j++) for (let i = i0, k = j * g.n + i0; i <= i1; i++, k++) H[k] = fn(g.x0 + i * g.cell, g.z0 + j * g.cell, H[k]);
  };
  // The same over a sector of a ring about the route: of each row only the cells between its two bearings.
  const eachIn = (W, fn) => {
    const lo = Math.min(W.a0, 0) < 0 ? W.d3 : W.d0, hi = Math.max(W.a3, 0) > 0 ? W.d3 : W.d0;
    const x0 = lo * Math.sin(W.a0), x1 = hi * Math.sin(W.a3), z0 = -W.d3 * (W.a0 < 0 && W.a3 > 0 ? 1 : Math.max(Math.cos(W.a0), Math.cos(W.a3))), z1 = -W.d0 * Math.min(Math.cos(W.a0), Math.cos(W.a3));
    const j0 = Math.max(0, Math.floor((z0 - g.z0) / g.cell)), j1 = Math.min(g.n - 1, Math.ceil((z1 - g.z0) / g.cell));
    for (let j = j0; j <= j1; j++) {
      const z = g.z0 + j * g.cell;
      if (z >= 0) continue;
      const i0 = Math.max(0, Math.floor((Math.max(x0, -z * W.t0) - g.x0) / g.cell)), i1 = Math.min(g.n - 1, Math.ceil((Math.min(x1, -z * W.t3) - g.x0) / g.cell));
      for (let i = i0, k = j * g.n + i0; i <= i1; i++, k++) H[k] = fn(g.x0 + i * g.cell, z, H[k]);
    }
  };
  const setRanges = RANGES.map((R) => rangeLayer(g, R)); // they read the surveyed heights, before the trough is cut through them
  each(-10200, 900, -5400, 2400, basinSculpt);
  eachIn(FOOT, footSculpt);
  for (const set of setRanges) set();
  each(SHOULDER.x - SHOULDER.r, HORN.x + HORN.r1, HORN.z - HORN.r1, SHOULDER.z + SHOULDER.r, peakSculpt);
  each(CRAGTOP.x - CRAGTOP.r1, CRAGTOP.x + CRAGTOP.r1, CRAGTOP.z - CRAGTOP.r1, CRAGTOP.z + CRAGTOP.r1, cragSculpt);
  eachIn(BACK, backSculpt);
  eachIn(BACK2, back2Sculpt);
  each(WALL.t0 * WALL_LX - 100, WALL.t1 * WALL_LX + 900, WALL.t1 * WALL_LZ - 200, WALL.t0 * WALL_LZ + 1000, wallSculpt);
}
export function setDem(d) {
  if (d && !d.sculpted) { sculptGrid(d.inner); sculptGrid(d.outer); d.sculpted = true; }
  DEM = d;
}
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
