// Bakes per-texel lighting inputs for the far terrain from the height grids:
//   red   = sun visibility (cast shadows with a distance-dependent penumbra)
//   green = sky visibility (multi-scale concavity)
//   blue  = small-scale curvature, 0.5 = flat, above = hollow (holds snow)
// Run after tools/dem/build_dem.py or whenever the near terrain changes:
//   node tools/bake-maps.mjs
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadDemFiles, writePng } from './lib/png.mjs';
import { SUN, setDem, macroHeight } from '../src/sim/terrain.js';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public', 'dem');
const dem = loadDemFiles(dir);
setDem(dem);
const t0 = Date.now();

// Rendered heights: the elevation data with the climber's ridge blended in.
function finalHeights(g) {
  const H = Float32Array.from(g.h), n = g.n, r = Math.ceil(420 / g.cell) + 1;
  const ci = Math.round(-g.x0 / g.cell), cj = Math.round(-g.z0 / g.cell);
  for (let j = Math.max(0, cj - r); j <= Math.min(n - 1, cj + r); j++) for (let i = Math.max(0, ci - r); i <= Math.min(n - 1, ci + r); i++) H[j * n + i] = macroHeight(g.x0 + i * g.cell, g.z0 + j * g.cell);
  return H;
}

const bil = (A, n, gx, gz) => {
  gx = gx < 0 ? 0 : gx > n - 1.001 ? n - 1.001 : gx; gz = gz < 0 ? 0 : gz > n - 1.001 ? n - 1.001 : gz;
  const i = gx | 0, j = gz | 0, fx = gx - i, fz = gz - j, k = j * n + i;
  return (A[k] * (1 - fx) + A[k + 1] * fx) * (1 - fz) + (A[k + n] * (1 - fx) + A[k + n + 1] * fx) * fz;
};

// Height of the shadow volume above every texel, and the distance to the
// caster, by scanning lines parallel to the sun. `outside` supplies the shadow
// height where a line is beyond the grid (from a coarser grid).
function sunSweep(g, H, outside) {
  const n = g.n, c = g.cell, hl = Math.hypot(SUN[0], SUN[2]);
  const ax = -SUN[0] / hl, az = -SUN[2] / hl; // direction shadows travel
  const bx = -az, bz = ax, k = (SUN[1] / hl) * c;
  const M = Math.ceil(n * 1.4143) + 4, half = (M - 1) / 2;
  const cx = g.x0 + ((n - 1) * c) / 2, cz = g.z0 + ((n - 1) * c) / 2;
  const S = new Float32Array(M * M), D = new Float32Array(M * M);
  for (let t = 0; t < M; t++) {
    let s = -1e9, d = 0;
    for (let q = 0; q < M; q++) {
      const x = cx + (q - half) * c * ax + (t - half) * c * bx, z = cz + (q - half) * c * az + (t - half) * c * bz;
      const gx = (x - g.x0) / c, gz = (z - g.z0) / c;
      if (gx < 0 || gz < 0 || gx > n - 1 || gz > n - 1) { if (outside) { s = outside(x, z); d = 4000; } else { s -= k; d += c; } }
      else { const h = bil(H, n, gx, gz); if (h >= s - k) { s = h; d = 0; } else { s -= k; d += c; } }
      S[t * M + q] = s; D[t * M + q] = d;
    }
  }
  const So = new Float32Array(n * n), Do = new Float32Array(n * n);
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
    const dx = g.x0 + i * c - cx, dz = g.z0 + j * c - cz;
    const q = (dx * ax + dz * az) / c + half, t = (dx * bx + dz * bz) / c + half;
    So[j * n + i] = bil(S, M, q, t); Do[j * n + i] = bil(D, M, q, t);
  }
  return { S: So, D: Do };
}

function boxBlur(H, n, r) {
  const tmp = new Float32Array(n * n), out = new Float32Array(n * n), w = 2 * r + 1;
  for (let pass = 0; pass < 2; pass++) { // two passes approximate a tent filter
    const src = pass ? out : H;
    for (let j = 0; j < n; j++) { let a = 0; for (let i = -r; i <= r; i++) a += src[j * n + Math.min(n - 1, Math.max(0, i))]; for (let i = 0; i < n; i++) { tmp[j * n + i] = a / w; a += src[j * n + Math.min(n - 1, i + r + 1)] - src[j * n + Math.max(0, i - r)]; } }
    for (let i = 0; i < n; i++) { let a = 0; for (let j = -r; j <= r; j++) a += tmp[Math.min(n - 1, Math.max(0, j)) * n + i]; for (let j = 0; j < n; j++) { out[j * n + i] = a / w; a += tmp[Math.min(n - 1, j + r + 1) * n + i] - tmp[Math.max(0, j - r) * n + i]; } }
  }
  return out;
}

function bake(name, g, radii, curvR, pen0, outside) {
  const n = g.n, H = finalHeights(g);
  const { S, D } = sunSweep(g, H, outside);
  const occ = new Float32Array(n * n), cur = new Float32Array(n * n);
  radii.forEach((r) => { const B = boxBlur(H, n, r), s = 1.5 / (r * g.cell); for (let i = 0; i < occ.length; i++) { const o = (B[i] - H[i]) * s; occ[i] += o < 0 ? 0 : o > 1 ? 1 : o; } });
  curvR.forEach(([r, wgt]) => { const B = boxBlur(H, n, r), s = wgt / (r * g.cell); for (let i = 0; i < cur.length; i++) cur[i] += (B[i] - H[i]) * s; });
  const out = new Uint8Array(n * n * 3);
  let lit = 0;
  for (let i = 0; i < n * n; i++) {
    const pen = pen0 + 0.011 * D[i];
    const v = Math.min(1, Math.max(0, 1 + (H[i] + 0.25 * pen0 - S[i]) / pen));
    const ao = 1 - 0.8 * Math.min(1, occ[i] / radii.length * 1.25);
    out[i * 3] = Math.round(v * 255); out[i * 3 + 1] = Math.round(ao * 255);
    out[i * 3 + 2] = Math.round(255 * Math.min(1, Math.max(0, 0.5 + 0.9 * cur[i])));
    lit += v;
  }
  writePng(path.join(dir, `${name}_m.png`), n, n, out, 3);
  console.log(`${name}: ${(100 * lit / (n * n)).toFixed(1)} % sunlit, ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  return { S, H };
}

const O = dem.outer;
const outer = bake('outer', O, [1, 3, 7], [[1, 1]], 24, null);
const So = (x, z) => bil(outer.S, O.n, (x - O.x0) / O.cell, (z - O.z0) / O.cell);
const I = dem.inner;
const inner = bake('inner', I, [2, 5, 12, 30, 70], [[2, 1], [5, 0.5]], 3, So);
const ci = Math.round(-I.x0 / I.cell), cj = Math.round(-I.z0 / I.cell);
console.log('at the start: height', inner.H[cj * I.n + ci].toFixed(2), 'shadow height', inner.S[cj * I.n + ci].toFixed(2));
