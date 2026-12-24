// Procedural prop geometry for the first-person climber: ice axe, gloves, boots, limbs,
// torso and head. Nothing is loaded: every mesh is generated from code at start-up.
//
// Every builder returns ONE merged, indexed THREE.BufferGeometry with
//   position (metres) · normal · color (linear RGB albedo) · pbr (roughness, metalness)
// Hard-surface parts (steel, shaft, crampons, straps) are explicit triangle soups with creased
// normals; soft parts (gloves, boot upper, torso, head) are signed-distance fields meshed with
// surface nets, so fingers / panels blend into each other instead of reading as primitives.
import * as THREE from 'three';

const DEG = Math.PI / 180;
const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);
const mix = (a, b, t) => a + (b - a) * t;
const sstep = (a, b, x) => {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};

// ───────────────────────────────────────────────────────────────── noise ──
function hash3(i, j, k) {
  let h = Math.imul(i, 374761393) ^ Math.imul(j, 668265263) ^ Math.imul(k, 1274126177);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}
function vnoise(x, y, z) {
  const i = Math.floor(x), j = Math.floor(y), k = Math.floor(z);
  let fx = x - i, fy = y - j, fz = z - k;
  fx = fx * fx * (3 - 2 * fx); fy = fy * fy * (3 - 2 * fy); fz = fz * fz * (3 - 2 * fz);
  const a = mix(mix(hash3(i, j, k), hash3(i + 1, j, k), fx), mix(hash3(i, j + 1, k), hash3(i + 1, j + 1, k), fx), fy);
  const b = mix(mix(hash3(i, j, k + 1), hash3(i + 1, j, k + 1), fx), mix(hash3(i, j + 1, k + 1), hash3(i + 1, j + 1, k + 1), fx), fy);
  return mix(a, b, fz);
}
function fbm(x, y, z) {
  return 0.5 * vnoise(x, y, z) + 0.3 * vnoise(x * 2.03 + 7.1, y * 2.03 + 3.3, z * 2.03 + 1.7)
    + 0.2 * vnoise(x * 4.1 + 2.2, y * 4.1 + 9.4, z * 4.1 + 5.5);
}

// ───────────────────────────────────────────────────── part bookkeeping ──
// A "part" is { pos, nrm, col, pbr, idx } (plain or typed arrays, indexed triangles).
function combineParts(parts) {
  let nv = 0, ni = 0;
  for (const p of parts) { nv += p.pos.length / 3; ni += p.idx.length; }
  const pos = new Float32Array(nv * 3), nrm = new Float32Array(nv * 3), col = new Float32Array(nv * 3);
  const pbr = new Float32Array(nv * 2);
  const idx = nv > 65535 ? new Uint32Array(ni) : new Uint16Array(ni);
  let vo = 0, io = 0;
  for (const p of parts) {
    const n = p.pos.length / 3;
    pos.set(p.pos, vo * 3); nrm.set(p.nrm, vo * 3); col.set(p.col, vo * 3); pbr.set(p.pbr, vo * 2);
    for (let i = 0; i < p.idx.length; i++) idx[io + i] = p.idx[i] + vo;
    vo += n; io += p.idx.length;
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  g.setAttribute('pbr', new THREE.BufferAttribute(pbr, 2));
  g.setIndex(new THREE.BufferAttribute(idx, 1));
  g.computeBoundingBox();
  g.computeBoundingSphere();
  return g;
}

// Apply p' = M·p + t (M row-major 3x3, orthonormal up to sign). Reflections flip the winding.
function transformPart(part, M, t) {
  const det = M[0] * (M[4] * M[8] - M[5] * M[7]) - M[1] * (M[3] * M[8] - M[5] * M[6]) + M[2] * (M[3] * M[7] - M[4] * M[6]);
  const { pos, nrm, idx } = part;
  for (let i = 0; i < pos.length; i += 3) {
    const x = pos[i], y = pos[i + 1], z = pos[i + 2];
    pos[i] = M[0] * x + M[1] * y + M[2] * z + t[0];
    pos[i + 1] = M[3] * x + M[4] * y + M[5] * z + t[1];
    pos[i + 2] = M[6] * x + M[7] * y + M[8] * z + t[2];
    const a = nrm[i], b = nrm[i + 1], c = nrm[i + 2];
    nrm[i] = M[0] * a + M[1] * b + M[2] * c;
    nrm[i + 1] = M[3] * a + M[4] * b + M[5] * c;
    nrm[i + 2] = M[6] * a + M[7] * b + M[8] * c;
  }
  if (det < 0) for (let i = 0; i < idx.length; i += 3) { const s = idx[i + 1]; idx[i + 1] = idx[i + 2]; idx[i + 2] = s; }
  return part;
}

const flatPaint = (c, rough, metal) => (x, y, z, nx, ny, nz, o) => {
  o[0] = c[0]; o[1] = c[1]; o[2] = c[2]; o[3] = rough; o[4] = metal;
};

// ──────────────────────────────────────────────── explicit triangle soup ──
function centroid(ring) {
  let x = 0, y = 0, z = 0;
  for (const p of ring) { x += p[0]; y += p[1]; z += p[2]; }
  const n = ring.length;
  return [x / n, y / n, z / n];
}

class Soup {
  constructor() { this.p = []; }
  tri(a, b, c) { this.p.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]); return this; }
  quad(a, b, c, d) { this.tri(a, b, c); this.tri(a, c, d); return this; }
  // Skin consecutive closed rings. closeLoop joins last→first (torus); otherwise ends get fan caps.
  // Winding is self-consistent; build() flips the whole soup outward by signed volume.
  loft(rings, o = {}) {
    const n = rings.length, m = rings[0].length;
    const last = o.closeLoop ? n : n - 1;
    for (let i = 0; i < last; i++) {
      const r0 = rings[i], r1 = rings[(i + 1) % n];
      for (let k = 0; k < m; k++) { const k1 = (k + 1) % m; this.quad(r0[k], r0[k1], r1[k1], r1[k]); }
    }
    if (!o.closeLoop) {
      if (o.capStart !== false) {
        const r = rings[0], c = centroid(r);
        for (let k = 0; k < m; k++) this.tri(c, r[(k + 1) % m], r[k]);
      }
      if (o.capEnd !== false) {
        const r = rings[n - 1], c = centroid(r);
        for (let k = 0; k < m; k++) this.tri(c, r[k], r[(k + 1) % m]);
      }
    }
    return this;
  }
  box(cx, cy, cz, hx, hy, hz) {
    const r = (y) => [[cx - hx, y, cz - hz], [cx + hx, y, cz - hz], [cx + hx, y, cz + hz], [cx - hx, y, cz + hz]];
    return this.loft([r(cy - hy), r(cy + hy)]);
  }
  // → part with creased normals (edges sharper than creaseDeg stay hard), welded where smooth.
  build(paint, creaseDeg = 35) {
    const p = this.p, nt = p.length / 9;
    let vol = 0;
    for (let i = 0; i < p.length; i += 9) {
      vol += p[i] * (p[i + 4] * p[i + 8] - p[i + 5] * p[i + 7]) + p[i + 1] * (p[i + 5] * p[i + 6] - p[i + 3] * p[i + 8])
        + p[i + 2] * (p[i + 3] * p[i + 7] - p[i + 4] * p[i + 6]);
    }
    const sgn = vol < 0 ? -1 : 1;
    const raw = new Float64Array(nt * 3), unit = new Float64Array(nt * 3), ok = new Uint8Array(nt);
    for (let t = 0; t < nt; t++) {
      const i = t * 9;
      const ux = p[i + 3] - p[i], uy = p[i + 4] - p[i + 1], uz = p[i + 5] - p[i + 2];
      const vx = p[i + 6] - p[i], vy = p[i + 7] - p[i + 1], vz = p[i + 8] - p[i + 2];
      const nx = (uy * vz - uz * vy) * sgn, ny = (uz * vx - ux * vz) * sgn, nz = (ux * vy - uy * vx) * sgn;
      const l = Math.hypot(nx, ny, nz);
      if (l < 1e-13) continue;
      ok[t] = 1;
      raw[t * 3] = nx; raw[t * 3 + 1] = ny; raw[t * 3 + 2] = nz;
      unit[t * 3] = nx / l; unit[t * 3 + 1] = ny / l; unit[t * 3 + 2] = nz / l;
    }
    const Q = 20000, map = new Map(), vid = new Int32Array(nt * 3), lists = [];
    for (let c = 0; c < nt * 3; c++) {
      const key = (Math.round(p[c * 3] * Q) + 32768) + (Math.round(p[c * 3 + 1] * Q) + 32768) * 65536
        + (Math.round(p[c * 3 + 2] * Q) + 32768) * 4294967296;
      let id = map.get(key);
      if (id === undefined) { id = lists.length; map.set(key, id); lists.push([]); }
      vid[c] = id;
      if (ok[(c / 3) | 0]) lists[id].push(c);
    }
    const creaseDot = Math.cos(creaseDeg * DEG);
    const pos = [], nrm = [], idx = [], clusters = new Array(lists.length).fill(null), tri = [0, 0, 0];
    for (let t = 0; t < nt; t++) {
      if (!ok[t]) continue;
      const ux = unit[t * 3], uy = unit[t * 3 + 1], uz = unit[t * 3 + 2];
      for (let k = 0; k < 3; k++) {
        const c = t * 3 + k, id = vid[c];
        let nx = 0, ny = 0, nz = 0;
        for (const c2 of lists[id]) {
          const t2 = ((c2 / 3) | 0) * 3;
          if (ux * unit[t2] + uy * unit[t2 + 1] + uz * unit[t2 + 2] >= creaseDot) { nx += raw[t2]; ny += raw[t2 + 1]; nz += raw[t2 + 2]; }
        }
        const l = Math.hypot(nx, ny, nz) || 1;
        nx /= l; ny /= l; nz /= l;
        let cl = clusters[id];
        if (!cl) cl = clusters[id] = [];
        let found = -1;
        for (let q = 0; q < cl.length; q += 4) if (cl[q + 1] * nx + cl[q + 2] * ny + cl[q + 3] * nz > 0.9995) { found = cl[q]; break; }
        if (found < 0) {
          found = pos.length / 3;
          pos.push(p[c * 3], p[c * 3 + 1], p[c * 3 + 2]); nrm.push(nx, ny, nz);
          cl.push(found, nx, ny, nz);
        }
        tri[k] = found;
      }
      if (sgn < 0) idx.push(tri[0], tri[2], tri[1]); else idx.push(tri[0], tri[1], tri[2]);
    }
    return paintPart({ pos, nrm, idx }, paint);
  }
}

function paintPart(part, paint) {
  const n = part.pos.length / 3, col = new Float32Array(n * 3), pbr = new Float32Array(n * 2), o = [0, 0, 0, 0.5, 0];
  const { pos, nrm } = part;
  for (let i = 0; i < n; i++) {
    paint(pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2], nrm[i * 3], nrm[i * 3 + 1], nrm[i * 3 + 2], o);
    col[i * 3] = Math.max(0, o[0]); col[i * 3 + 1] = Math.max(0, o[1]); col[i * 3 + 2] = Math.max(0, o[2]);
    pbr[i * 2] = clamp(o[3], 0.04, 1); pbr[i * 2 + 1] = clamp(o[4], 0, 1);
  }
  part.col = col; part.pbr = pbr;
  return part;
}

function uvSphere(soup, c, r, nu = 10, nv = 6) {
  const rings = [];
  for (let j = 1; j < nv; j++) {
    const a = Math.PI * j / nv, ring = [];
    for (let i = 0; i < nu; i++) {
      const b = 2 * Math.PI * i / nu;
      ring.push([c[0] + r * Math.sin(a) * Math.cos(b), c[1] + r * Math.cos(a), c[2] + r * Math.sin(a) * Math.sin(b)]);
    }
    rings.push(ring);
  }
  const top = [c[0], c[1] + r, c[2]], bot = [c[0], c[1] - r, c[2]], m = nu;
  for (let i = 0; i < rings.length - 1; i++) {
    for (let k = 0; k < m; k++) { const k1 = (k + 1) % m; soup.quad(rings[i][k], rings[i][k1], rings[i + 1][k1], rings[i + 1][k]); }
  }
  for (let k = 0; k < m; k++) {
    const k1 = (k + 1) % m;
    soup.tri(top, rings[0][k1], rings[0][k]);
    soup.tri(bot, rings[rings.length - 1][k], rings[rings.length - 1][k1]);
  }
}

// Straight tube between two points (n-gon section), closed with caps.
function rod(soup, a, b, r, n = 6) {
  const d = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], l = Math.hypot(d[0], d[1], d[2]);
  d[0] /= l; d[1] /= l; d[2] /= l;
  const up = Math.abs(d[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
  const u = [d[1] * up[2] - d[2] * up[1], d[2] * up[0] - d[0] * up[2], d[0] * up[1] - d[1] * up[0]];
  const ul = Math.hypot(u[0], u[1], u[2]); u[0] /= ul; u[1] /= ul; u[2] /= ul;
  const v = [d[1] * u[2] - d[2] * u[1], d[2] * u[0] - d[0] * u[2], d[0] * u[1] - d[1] * u[0]];
  const ring = (c) => {
    const out = [];
    for (let i = 0; i < n; i++) {
      const t = 2 * Math.PI * i / n, cs = Math.cos(t) * r, sn = Math.sin(t) * r;
      out.push([c[0] + u[0] * cs + v[0] * sn, c[1] + u[1] * cs + v[1] * sn, c[2] + u[2] * cs + v[2] * sn]);
    }
    return out;
  };
  soup.loft([ring(a), ring(b)]);
}

// ───────────────────────────────────────────────── signed distance kit ──
const smin = (a, b, k) => { const h = Math.max(k - Math.abs(a - b), 0) / k; return Math.min(a, b) - h * h * k * 0.25; };

// Round cone (two spheres + tangent hull), exact. After I. Quilez.
function makeRC(a, b, r1, r2) {
  const bax = b[0] - a[0], bay = b[1] - a[1], baz = b[2] - a[2];
  const l2 = Math.max(bax * bax + bay * bay + baz * baz, 1e-12), rr = r1 - r2;
  return { ax: a[0], ay: a[1], az: a[2], bax, bay, baz, l2, rr, a2: l2 - rr * rr, il2: 1 / l2, r1, r2 };
}
function rcd(o, x, y, z) {
  const pax = x - o.ax, pay = y - o.ay, paz = z - o.az;
  const yy = pax * o.bax + pay * o.bay + paz * o.baz, zz = yy - o.l2;
  const qx = pax * o.l2 - o.bax * yy, qy = pay * o.l2 - o.bay * yy, qz = paz * o.l2 - o.baz * yy;
  const x2 = qx * qx + qy * qy + qz * qz, y2 = yy * yy * o.l2, z2 = zz * zz * o.l2;
  const k = Math.sign(o.rr) * o.rr * o.rr * x2;
  if (Math.sign(zz) * o.a2 * z2 > k) return Math.sqrt(x2 + z2) * o.il2 - o.r2;
  if (Math.sign(yy) * o.a2 * y2 < k) return Math.sqrt(x2 + y2) * o.il2 - o.r1;
  return (Math.sqrt(x2 * o.a2 * o.il2) + yy * o.rr) * o.il2 - o.r1;
}
// Capped cone between a (radius ra) and b (radius rb), exact. After I. Quilez.
function makeCC(a, b, ra, rb) {
  const bax = b[0] - a[0], bay = b[1] - a[1], baz = b[2] - a[2];
  return { ax: a[0], ay: a[1], az: a[2], bax, bay, baz, baba: bax * bax + bay * bay + baz * baz, ra, rb };
}
function ccd(o, x, y, z) {
  const pax = x - o.ax, pay = y - o.ay, paz = z - o.az;
  const rba = o.rb - o.ra, papa = pax * pax + pay * pay + paz * paz;
  const paba = (pax * o.bax + pay * o.bay + paz * o.baz) / o.baba;
  const xx = Math.sqrt(Math.max(papa - paba * paba * o.baba, 0));
  const cax = Math.max(0, xx - (paba < 0.5 ? o.ra : o.rb)), cay = Math.abs(paba - 0.5) - 0.5;
  const k = rba * rba + o.baba, f = clamp((rba * (xx - o.ra) + paba * o.baba) / k, 0, 1);
  const cbx = xx - o.ra - f * rba, cby = paba - f;
  const s = (cbx < 0 && cay < 0) ? -1 : 1;
  return s * Math.sqrt(Math.min(cax * cax + cay * cay * o.baba, cbx * cbx + cby * cby * o.baba));
}
function rboxd(x, y, z, hx, hy, hz, r) {
  const qx = Math.abs(x) - hx + r, qy = Math.abs(y) - hy + r, qz = Math.abs(z) - hz + r;
  const ox = Math.max(qx, 0), oy = Math.max(qy, 0), oz = Math.max(qz, 0);
  return Math.sqrt(ox * ox + oy * oy + oz * oz) + Math.min(Math.max(qx, qy, qz), 0) - r;
}
function ellipsoidd(x, y, z, rx, ry, rz) {
  const k0 = Math.hypot(x / rx, y / ry, z / rz), k1 = Math.hypot(x / (rx * rx), y / (ry * ry), z / (rz * rz));
  return k1 < 1e-9 ? -Math.min(rx, ry, rz) : k0 * (k0 - 1) / k1;
}

// Surface nets mesher: one vertex per sign-changing cell, snapped onto the iso-surface with a
// couple of Newton steps, normals from the field gradient. Far blocks are skipped (the fields
// used here never over-estimate distance by much).
function meshSDF(sdf, bmin, bmax, cell, paint) {
  const nx = Math.ceil((bmax[0] - bmin[0]) / cell) + 2, ny = Math.ceil((bmax[1] - bmin[1]) / cell) + 2;
  const nz = Math.ceil((bmax[2] - bmin[2]) / cell) + 2;
  const ox = bmin[0], oy = bmin[1], oz = bmin[2];
  const sy = nx, sz = nx * ny, N = sz * nz;
  const val = new Float32Array(N);
  const B = 4, thresh = (B - 1) * 0.5 * cell * 1.7321 * 1.4 + cell;
  for (let bz = 0; bz < nz; bz += B) for (let by = 0; by < ny; by += B) for (let bx = 0; bx < nx; bx += B) {
    const x1 = Math.min(nx, bx + B), y1 = Math.min(ny, by + B), z1 = Math.min(nz, bz + B);
    const d = sdf(ox + (bx + 1.5) * cell, oy + (by + 1.5) * cell, oz + (bz + 1.5) * cell);
    const far = Math.abs(d) > thresh;
    for (let k = bz; k < z1; k++) for (let j = by; j < y1; j++) {
      let o = bx + j * sy + k * sz;
      for (let i = bx; i < x1; i++, o++) val[o] = far ? d : sdf(ox + i * cell, oy + j * cell, oz + k * cell);
    }
  }
  const cellIdx = new Int32Array(N).fill(-1), pos = [];
  const EA = [0, 2, 4, 6, 0, 1, 4, 5, 0, 1, 2, 3], EB = [1, 3, 5, 7, 2, 3, 6, 7, 4, 5, 6, 7], v = new Float64Array(8);
  for (let k = 0; k < nz - 1; k++) for (let j = 0; j < ny - 1; j++) for (let i = 0; i < nx - 1; i++) {
    const o = i + j * sy + k * sz;
    v[0] = val[o]; v[1] = val[o + 1]; v[2] = val[o + sy]; v[3] = val[o + sy + 1];
    v[4] = val[o + sz]; v[5] = val[o + sz + 1]; v[6] = val[o + sz + sy]; v[7] = val[o + sz + sy + 1];
    let neg = 0;
    for (let c = 0; c < 8; c++) if (v[c] < 0) neg++;
    if (neg === 0 || neg === 8) continue;
    let px = 0, py = 0, pz = 0, cnt = 0;
    for (let e = 0; e < 12; e++) {
      const a = EA[e], b = EB[e], va = v[a], vb = v[b];
      if ((va < 0) === (vb < 0)) continue;
      const t = va / (va - vb);
      px += (a & 1) + ((b & 1) - (a & 1)) * t;
      py += ((a >> 1) & 1) + (((b >> 1) & 1) - ((a >> 1) & 1)) * t;
      pz += ((a >> 2) & 1) + (((b >> 2) & 1) - ((a >> 2) & 1)) * t;
      cnt++;
    }
    cellIdx[o] = pos.length / 3;
    pos.push(ox + (i + px / cnt) * cell, oy + (j + py / cnt) * cell, oz + (k + pz / cnt) * cell);
  }
  // snap + normals
  const nv = pos.length / 3, nrm = new Float32Array(nv * 3), h = cell * 0.3, maxStep = cell * 0.6;
  for (let i = 0; i < nv; i++) {
    let x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2], gx = 0, gy = 1, gz = 0;
    for (let it = 0; it < 3; it++) {
      gx = sdf(x + h, y, z) - sdf(x - h, y, z); gy = sdf(x, y + h, z) - sdf(x, y - h, z); gz = sdf(x, y, z + h) - sdf(x, y, z - h);
      const gl = Math.hypot(gx, gy, gz) || 1;
      gx /= gl; gy /= gl; gz /= gl;
      if (it === 2) break;
      const d = clamp(sdf(x, y, z), -maxStep, maxStep);
      x -= gx * d; y -= gy * d; z -= gz * d;
    }
    pos[i * 3] = x; pos[i * 3 + 1] = y; pos[i * 3 + 2] = z;
    nrm[i * 3] = gx; nrm[i * 3 + 1] = gy; nrm[i * 3 + 2] = gz;
  }
  const idx = [];
  const quad = (a, b, c, d) => {
    if (a < 0 || b < 0 || c < 0 || d < 0) return;
    const d1 = (pos[a * 3] - pos[c * 3]) ** 2 + (pos[a * 3 + 1] - pos[c * 3 + 1]) ** 2 + (pos[a * 3 + 2] - pos[c * 3 + 2]) ** 2;
    const d2 = (pos[b * 3] - pos[d * 3]) ** 2 + (pos[b * 3 + 1] - pos[d * 3 + 1]) ** 2 + (pos[b * 3 + 2] - pos[d * 3 + 2]) ** 2;
    if (d1 <= d2) idx.push(a, b, c, a, c, d); else idx.push(a, b, d, b, c, d);
  };
  for (let k = 1; k < nz - 1; k++) for (let j = 1; j < ny - 1; j++) for (let i = 1; i < nx - 1; i++) {
    const o = i + j * sy + k * sz, v0 = val[o], in0 = v0 < 0;
    if (in0 !== (val[o + 1] < 0)) {
      const a = cellIdx[o - sy - sz], b = cellIdx[o - sz], c = cellIdx[o], d = cellIdx[o - sy];
      if (in0) quad(a, b, c, d); else quad(d, c, b, a);
    }
    if (in0 !== (val[o + sy] < 0)) {
      const a = cellIdx[o - 1 - sz], b = cellIdx[o - 1], c = cellIdx[o], d = cellIdx[o - sz];
      if (in0) quad(a, b, c, d); else quad(d, c, b, a);
    }
    if (in0 !== (val[o + sz] < 0)) {
      const a = cellIdx[o - 1 - sy], b = cellIdx[o - sy], c = cellIdx[o], d = cellIdx[o - 1];
      if (in0) quad(a, b, c, d); else quad(d, c, b, a);
    }
  }
  return paintPart({ pos, nrm, idx }, paint);
}

// ═══════════════════════════════════════════════════════════ ICE AXE ════
// Frame: origin at the spike tip, +Y up the shaft, head top at y = 0.75, pick → −Z, adze → +Z.
export const AXE = { length: 0.75 };

const AXE_L = AXE.length;
const SHAFT_RX = 0.011, SHAFT_RZ = 0.015;      // 22 × 30 mm oval, long axis along Z
const PICK_LEN = 0.17, PICK_DROOP = 0.052;
const GRIP_Y0 = 0.062, GRIP_Y1 = 0.262;

const STEEL = [0.62, 0.62, 0.635];
const TEAL = [0.02, 0.42, 0.40];
const INK = [0.012, 0.014, 0.016];
const LABEL_RED = [0.72, 0.07, 0.02];

function steelPaint(x, y, z, nx, ny, nz, o) {
  const n = fbm(x * 70, y * 70, z * 70) - 0.5, s = fbm(x * 9 + 3, y * 260, z * 9) - 0.5;
  const g = 1 + n * 0.16 + s * 0.06;
  o[0] = STEEL[0] * g; o[1] = STEEL[1] * g; o[2] = STEEL[2] * g; o[3] = 0.32 + n * 0.16; o[4] = 1;
}

function pickTopY(z) {
  if (z >= 0) return AXE_L;
  return AXE_L - PICK_DROOP * Math.pow(Math.min(1, -z / PICK_LEN), 1.8);
}
function pickDepth(t) {
  return Math.min(0.031 - 0.018 * sstep(0.05, 0.95, t), (1 - t) * PICK_LEN * 0.45 + 0.0004);
}
function headHalfT(z) {
  if (z > -0.015) return 0.0045;
  return mix(0.0042, 0.0015, Math.pow(clamp((-z - 0.015) / 0.155, 0, 1), 0.9));
}

// Head plate outline in the (z, y) plane, counter-clockwise (top edge runs toward the pick tip).
function headProfile() {
  const P = [[0.034, AXE_L], [0.017, AXE_L]];
  const NT = 30;
  for (let i = 0; i <= NT; i++) { const z = -PICK_LEN * i / NT; P.push([z, pickTopY(z)]); }
  const base = (z) => pickTopY(z) - pickDepth(-z / PICK_LEN);
  // teeth: ramp faces the tip, steep face looks back at the shaft
  const tA = 0.9, tB = 0.38, NTEETH = 10, pitch = (tA - tB) * PICK_LEN / NTEETH;
  let z = -tA * PICK_LEN;
  for (let j = 0; j < NTEETH; j++) {
    const nd = 0.0026 + 0.0008 * j / NTEETH;
    P.push([z, base(z)]);
    P.push([z + 0.16 * pitch, base(z + 0.16 * pitch) + nd]);
    z += pitch;
  }
  P.push([z, base(z)]);
  for (let i = 1; i <= 8; i++) { const zz = mix(z, -0.021, i / 8); P.push([zz, base(zz)]); }
  P.push([-0.0185, 0.7145], [-0.0165, 0.709], [0.0165, 0.709], [0.0195, 0.716], [0.034, 0.7385]);
  return P;
}

function insetPolygon(poly, d) {
  const n = poly.length, out = [];
  for (let i = 0; i < n; i++) {
    const a = poly[(i + n - 1) % n], b = poly[i], c = poly[(i + 1) % n];
    let e0x = b[0] - a[0], e0y = b[1] - a[1], e1x = c[0] - b[0], e1y = c[1] - b[1];
    const l0 = Math.hypot(e0x, e0y) || 1, l1 = Math.hypot(e1x, e1y) || 1;
    e0x /= l0; e0y /= l0; e1x /= l1; e1y /= l1;
    // outward normals of a CCW polygon: (dy, −dx)
    let mx = e0y + e1y, my = -e0x - e1x;
    const ml = Math.hypot(mx, my) || 1;
    mx /= ml; my /= ml;
    const s = d / Math.max(mx * e0y + my * -e0x, 0.4);
    out.push([b[0] - mx * s, b[1] - my * s]);
  }
  return out;
}

// Plate: outline in (z, y), thickness along X = 2·halfT(z), with a small chamfer on every edge.
function extrudePlate(soup, poly, halfT, bevel) {
  const ins = insetPolygon(poly, bevel), n = poly.length;
  const L = [[], [], [], []];
  for (let i = 0; i < n; i++) {
    const h = halfT(poly[i][0]), hb = Math.max(h - bevel, h * 0.35);
    L[0].push([-h, ins[i][1], ins[i][0]]);
    L[1].push([-hb, poly[i][1], poly[i][0]]);
    L[2].push([hb, poly[i][1], poly[i][0]]);
    L[3].push([h, ins[i][1], ins[i][0]]);
  }
  for (let l = 0; l < 3; l++) for (let k = 0; k < n; k++) {
    const k1 = (k + 1) % n;
    soup.quad(L[l][k], L[l + 1][k], L[l + 1][k1], L[l][k1]);
  }
  const tris = THREE.ShapeUtils.triangulateShape(ins.map((q) => new THREE.Vector2(q[0], q[1])), []);
  for (const t of tris) {
    let [i, j, k] = t;
    const ar = (ins[j][0] - ins[i][0]) * (ins[k][1] - ins[i][1]) - (ins[j][1] - ins[i][1]) * (ins[k][0] - ins[i][0]);
    if (ar < 0) { const s = j; j = k; k = s; }
    soup.tri(L[0][i], L[0][j], L[0][k]);
    soup.tri(L[3][i], L[3][k], L[3][j]);
  }
}

const ADZE_Z0 = 0.004, ADZE_LEN = 0.084;
function adzeTop(u) { return AXE_L - 0.028 * Math.pow(u, 1.7); }
function adzeHalfW(u) { return 0.0125 + 0.0185 * Math.pow(u, 1.25); }
function adzeThick(u) { return mix(0.0052, 0.0011, Math.pow(u, 1.2)); }
function adzePoint(u, v, bottom) {
  const uu = clamp(u * (1 - 0.07 * v * v), 0, 1);
  const y = adzeTop(uu), z = ADZE_Z0 + ADZE_LEN * uu;
  if (!bottom) return [v * adzeHalfW(uu), y, z];
  const dy = -0.028 * 1.7 * Math.pow(Math.max(uu, 1e-4), 0.7), dz = ADZE_LEN, l = Math.hypot(dy, dz), th = adzeThick(uu);
  return [v * adzeHalfW(uu), y - th * dz / l, z + th * dy / l];
}
function buildAdze(soup) {
  // polar grid around the oval hole so the hole edge is clean; each angular slice is a closed
  // ring (top out → bottom back) and the slices are lofted into a torus-like shell.
  const hole = { u: 0.6, au: 0.125, av: 0.30 };
  const outer = [];
  const side = (a, b, n) => { for (let i = 0; i < n; i++) outer.push([mix(a[0], b[0], i / n), mix(a[1], b[1], i / n)]); };
  side([0, 1], [0, -1], 6); side([0, -1], [1, -1], 13); side([1, -1], [1, 1], 10); side([1, 1], [0, 1], 13);
  const M = 5, rings = [];
  for (const q of outer) {
    const ang = Math.atan2(q[1] * 0.022, (q[0] - hole.u) * ADZE_LEN);
    const hu = hole.u + hole.au * Math.cos(ang), hv = hole.av * Math.sin(ang), ring = [];
    for (let j = 0; j <= M; j++) ring.push(adzePoint(mix(hu, q[0], j / M), mix(hv, q[1], j / M), false));
    for (let j = M; j >= 0; j--) ring.push(adzePoint(mix(hu, q[0], j / M), mix(hv, q[1], j / M), true));
    rings.push(ring);
  }
  soup.loft(rings, { closeLoop: true });
}

function ovalRing(y, rx, rz, angles, expo = 2) {
  const ring = [], e = 2 / expo;
  for (const a of angles) {
    const c = Math.cos(a), s = Math.sin(a);
    ring.push([rx * Math.sign(c) * Math.pow(Math.abs(c), e), y, rz * Math.sign(s) * Math.pow(Math.abs(s), e)]);
  }
  return ring;
}
const uniformAngles = (n) => Array.from({ length: n }, (_, i) => 2 * Math.PI * i / n);

// ── shaft markings ───────────────────────────────────────────────────────
// u = across the broad face (m, +u is "up" for the lettering), y = along the shaft.
const GLYPHS = {
  A: ['.##.', '#..#', '####', '#..#', '#..#'],
  L: ['#...', '#...', '#...', '#...', '####'],
  P: ['###.', '#..#', '###.', '#...', '#...'],
  I: ['###.', '.#..', '.#..', '.#..', '###.'],
  N: ['#..#', '##.#', '#.##', '#..#', '#..#'],
  E: ['####', '#...', '###.', '#...', '####'],
};
const WORD = 'ALPINE', PX = 0.0028, TEXT_Y1 = 0.618, TEXT_Y0 = TEXT_Y1 - WORD.length * 5 * PX;
function textInk(u, y) {
  const col = Math.floor((TEXT_Y1 - y) / PX), row = Math.floor((2.5 * PX - u) / PX);
  if (col < 0 || row < 0 || row > 4) return 0;
  const li = Math.floor(col / 5), c = col % 5;
  if (li >= WORD.length || c > 3) return 0;
  return GLYPHS[WORD[li]][row][c] === '#' ? 1 : 0;
}
function markInk(u, y) {
  let ink = textInk(u, y);
  // twin-peak icon above the word
  const peak = (uc, w, y0, hgt) => (y >= y0 && y <= y0 + hgt && Math.abs(u - uc) < w * (1 - (y - y0) / hgt) ? 1 : 0);
  if (y > 0.628) {
    ink = Math.max(ink, peak(-0.0018, 0.0068, 0.632, 0.021), peak(0.0042, 0.0042, 0.632, 0.013));
    if (y < 0.6345 && Math.abs(u) < 0.0086) ink = 1;
    if (Math.abs(u + 0.0018 - (y - 0.6395) * 0.33) < 0.0009 && y > 0.6375 && y < 0.6485) ink = 0;  // snow line
  }
  // three slanted speed bars below the word
  if (y > 0.470 && y < 0.512 && Math.abs(u) < 0.0075) {
    const s = y - 0.470 - (u + 0.0075) * 0.9;
    if (s > 0 && s < 0.0285 && (s % 0.0098) < 0.0058) ink = 1;
  }
  return ink;
}
function markInkAA(u, y) {
  const d = 0.00042;
  return (markInk(u - d, y - d) + markInk(u + d, y - d) + markInk(u - d, y + d) + markInk(u + d, y + d) + 2 * markInk(u, y)) / 6;
}
const BANDS = [[0.2685, 0.2725], [0.2765, 0.2780], [0.672, 0.680]];
const LABEL = [0.296, 0.313];

function shaftPaint(x, y, z, nx, ny, nz, o) {
  const side = x >= 0 ? 1 : -1, u = z * side;
  const face = sstep(0.0128, 0.0108, Math.abs(z));
  let ink = face * markInkAA(u, y);
  for (const b of BANDS) if (y > b[0] && y < b[1]) ink = 1;
  let red = 0;
  if (y > LABEL[0] && y < LABEL[1]) red = sstep(0.0072, 0.0058, Math.abs(u)) * face;
  const n = fbm(x * 40 + 11, y * 14, z * 40) - 0.5, scuff = Math.max(0, fbm(x * 300, y * 55 + 4, z * 300) - 0.62) * 2.2;
  const worn = sstep(0.30, 0.262, y) * 0.25 + scuff;
  let r = TEAL[0] * (1 + n * 0.25) + worn * 0.25, g = TEAL[1] * (1 + n * 0.25) + worn * 0.12, b = TEAL[2] * (1 + n * 0.25) + worn * 0.12;
  let rough = 0.38 + n * 0.1 + worn * 0.1, metal = 0.45;
  r = mix(r, LABEL_RED[0], red); g = mix(g, LABEL_RED[1], red); b = mix(b, LABEL_RED[2], red);
  if (red > 0.5) { rough = 0.5; metal = 0.1; }
  r = mix(r, INK[0], ink); g = mix(g, INK[1], ink); b = mix(b, INK[2], ink);
  rough = mix(rough, 0.55, ink); metal = mix(metal, 0.05, ink);
  o[0] = r; o[1] = g; o[2] = b; o[3] = rough; o[4] = metal;
}

function gripPaint(x, y, z, nx, ny, nz, o) {
  const rr = Math.hypot(x / SHAFT_RX, z / SHAFT_RZ);
  const top = sstep(1.085, 1.14, rr), n = fbm(x * 220, y * 220, z * 220) - 0.5;
  const c = mix(0.016, 0.042, top) * (1 + n * 0.5);
  o[0] = c * 0.75; o[1] = c * 1.25; o[2] = c * 1.3; o[3] = 0.9 - top * 0.12; o[4] = 0;
}

export function buildAxe() {
  const parts = [];
  // head plate with pick
  { const s = new Soup(); extrudePlate(s, headProfile(), headHalfT, 0.0006); parts.push(s.build(steelPaint, 38)); }
  // adze
  { const s = new Soup(); buildAdze(s); parts.push(s.build(steelPaint, 40)); }
  // socket collar under the head
  {
    const s = new Soup(), a = uniformAngles(24);
    s.loft([ovalRing(0.6865, SHAFT_RX + 0.0004, SHAFT_RZ + 0.0004, a), ovalRing(0.6885, SHAFT_RX + 0.0019, SHAFT_RZ + 0.0019, a),
      ovalRing(0.716, SHAFT_RX + 0.0019, SHAFT_RZ + 0.0019, a), ovalRing(0.7185, SHAFT_RX + 0.0004, SHAFT_RZ + 0.0004, a)]);
    parts.push(s.build(steelPaint, 30));
  }
  // anodised shaft, tessellated finely only where the markings need it
  {
    const ang = [];
    const half = 0.78, nA = 14, nB = 5;
    for (const c of [0, Math.PI]) {
      for (let i = 0; i < nA; i++) ang.push(c - half + 2 * half * i / nA);
      for (let i = 0; i < nB; i++) ang.push(c + half + (Math.PI - 2 * half) * i / nB);
    }
    const ys = [];
    for (let y = 0.25; y < 0.7201; y += 0.02) ys.push(y);
    for (let y = 0.468; y < 0.5141; y += 0.0016) ys.push(y);
    for (let y = TEXT_Y0 - 0.0014; y < TEXT_Y1 + 0.0015; y += 0.0014) ys.push(y);
    for (let y = 0.630; y < 0.6551; y += 0.0016) ys.push(y);
    for (const b of [...BANDS, LABEL]) ys.push(b[0] - 0.0002, b[0] + 0.0002, b[1] - 0.0002, b[1] + 0.0002);
    ys.push(0.7215);
    ys.sort((p, q) => p - q);
    const rings = [];
    let prev = -1;
    for (const y of ys) { if (y - prev < 0.00025) continue; prev = y; rings.push(ovalRing(y, SHAFT_RX, SHAFT_RZ, ang)); }
    const s = new Soup();
    s.loft(rings);
    parts.push(s.build(shaftPaint, 50));
  }
  // rubber grip with ribs on the lower 20 cm
  {
    const s = new Soup(), a = uniformAngles(20), rings = [];
    const pitch = 0.008, prof = [[0, 0], [0.22, 1], [0.55, 1], [0.77, 0]];
    rings.push(ovalRing(GRIP_Y0, SHAFT_RX + 0.0002, SHAFT_RZ + 0.0002, a));
    for (let y = GRIP_Y0 + 0.001; y < GRIP_Y1 - 0.004; y += pitch) {
      for (const [f, hgt] of prof) {
        const yy = y + f * pitch;
        if (yy > GRIP_Y1 - 0.003) break;
        const e = 0.0009 + 0.0010 * hgt;
        rings.push(ovalRing(yy, SHAFT_RX + e, SHAFT_RZ + e, a));
      }
    }
    rings.push(ovalRing(GRIP_Y1 - 0.0025, SHAFT_RX + 0.0022, SHAFT_RZ + 0.0022, a));
    rings.push(ovalRing(GRIP_Y1, SHAFT_RX + 0.0003, SHAFT_RZ + 0.0003, a));
    s.loft(rings);
    parts.push(s.build(gripPaint, 50));
  }
  // steel ferrule + spike
  {
    const s = new Soup(), a = uniformAngles(16).map((t) => t + Math.PI / 16 * 0);
    const e = 0.0013;
    s.loft([
      ovalRing(0.070, SHAFT_RX + 0.0002, SHAFT_RZ + 0.0002, a), ovalRing(0.0685, SHAFT_RX + e, SHAFT_RZ + e, a),
      ovalRing(0.044, SHAFT_RX + e, SHAFT_RZ + e, a), ovalRing(0.041, SHAFT_RX - 0.0004, SHAFT_RZ - 0.0004, a),
      ovalRing(0.032, 0.0088, 0.0135, a, 1.7), ovalRing(0.020, 0.0056, 0.0105, a, 1.35), ovalRing(0.009, 0.0027, 0.0058, a, 1.15),
      ovalRing(0.0, 0.00012, 0.0003, a, 1.1),
    ]);
    parts.push(s.build(steelPaint, 28));
    const r = new Soup();
    uvSphere(r, [SHAFT_RX + e - 0.0008, 0.056, 0], 0.0026, 8, 5);
    parts.push(r.build(steelPaint, 60));
    const r2 = new Soup();
    uvSphere(r2, [-(SHAFT_RX + e - 0.0008), 0.056, 0], 0.0026, 8, 5);
    parts.push(r2.build(steelPaint, 60));
  }
  return combineParts(parts);
}

// Conservative field of the axe head + upper shaft, used to carve the glove so it never
// interpenetrates the steel.
function axeClearance(x, y, z) {
  const k = Math.hypot(x / (SHAFT_RX + 0.0019), z / (SHAFT_RZ + 0.0019));
  let d = Math.max((k - 1) * (SHAFT_RX + 0.0019), y - 0.72);
  const zc = Math.min(z, 0), t = clamp(-zc / PICK_LEN, 0, 1), yt = pickTopY(zc);
  const yb = z > -0.021 ? 0.709 : yt - pickDepth(t);
  d = Math.min(d, Math.max(Math.abs(x) - headHalfT(z), y - yt, yb - y, z - 0.034, -PICK_LEN - z));
  const u = clamp((z - ADZE_Z0) / ADZE_LEN, 0, 1), ya = adzeTop(u);
  d = Math.min(d, Math.max(Math.abs(x) - adzeHalfW(u), y - ya, ya - adzeThick(u) * 1.2 - y, ADZE_Z0 - z, z - ADZE_Z0 - ADZE_LEN));
  return d;
}

// ═════════════════════════════════════════════════════════════ GLOVES ════
// Hand-local frame (right hand): origin at the anatomical wrist joint, +X toward the little
// finger, +Y out of the back of the hand, fingers along −Z.
const FINGER_DEF = [
  { mcp: [-0.031, 0.000, -0.092], len: [0.045, 0.027, 0.024], rad: [0.0130, 0.0122, 0.0115, 0.0106] },
  { mcp: [-0.0075, 0.002, -0.097], len: [0.049, 0.031, 0.025], rad: [0.0132, 0.0124, 0.0117, 0.0108] },
  { mcp: [0.016, 0.000, -0.093], len: [0.045, 0.029, 0.025], rad: [0.0128, 0.0120, 0.0113, 0.0104] },
  { mcp: [0.038, -0.004, -0.083], len: [0.036, 0.022, 0.022], rad: [0.0120, 0.0110, 0.0102, 0.0095] },
];
const LEATHER = [0.20, 0.11, 0.06];
const GLOVE_FABRIC = [0.042, 0.055, 0.082];
const GLOVE_CUFF = [0.032, 0.040, 0.058];
const WEBBING = [0.012, 0.012, 0.014];

function makeHand(pose) {
  const bb = [];
  const note = (p, r) => bb.push([p[0], p[1], p[2], r]);
  const fingers = [], meta = [];
  for (let i = 0; i < 4; i++) {
    const def = FINGER_DEF[i], ps = pose.fingers[i], sh = ps.shift || [0, 0, 0];
    const sp = (ps.splay || 0) * DEG, fw = [Math.sin(sp), 0, -Math.cos(sp)];
    let p = [def.mcp[0] + sh[0], def.mcp[1] + sh[1], def.mcp[2] + sh[2]];
    const pts = [p];
    let cum = 0;
    for (let k = 0; k < 3; k++) {
      cum += ps.curl[k] * DEG;
      const c = Math.cos(cum), s = Math.sin(cum);
      const dx = fw[0] * c + (ps.drift ? ps.drift[k] : 0), dy = -s, dz = fw[2] * c;
      const l = def.len[k] / Math.hypot(dx, dy, dz);
      p = [p[0] + dx * l, p[1] + dy * l, p[2] + dz * l];
      pts.push(p);
    }
    const segs = [];
    for (let k = 0; k < 3; k++) { segs.push(makeRC(pts[k], pts[k + 1], def.rad[k], def.rad[k + 1])); note(pts[k + 1], def.rad[k + 1]); }
    note(pts[0], def.rad[0] + 0.003);
    fingers.push(segs);
    meta.push(makeRC([pts[0][0] * 0.5 + 0.002, 0.001, -0.014], pts[0], 0.0155, def.rad[0] + 0.0014));
  }
  const tp = pose.thumb, tr = [0.0168, 0.0146, 0.0130, 0.0118], thumb = [];
  for (let k = 0; k < 3; k++) { thumb.push(makeRC(tp[k], tp[k + 1], tr[k], tr[k + 1])); note(tp[k + 1], tr[k + 1]); }
  note(tp[0], tr[0]);
  const web = makeRC([-0.022, -0.006, -0.050], [tp[1][0] * 0.6 - 0.008, tp[1][1] * 0.6 - 0.004, tp[1][2] * 0.6 - 0.02], 0.013, 0.011);
  // cuff
  const cd = pose.cuffDir, pre = pose.cuffPre, post = pose.cuffPost, RND = 0.003;
  const cuff = makeCC([-cd[0] * pre, -cd[1] * pre, -cd[2] * pre], [cd[0] * (post - RND), cd[1] * (post - RND), cd[2] * (post - RND)],
    pose.cuffR0 - RND, pose.cuffR1 - RND);
  note([cd[0] * post, cd[1] * post, cd[2] * post], pose.cuffR1 + 0.006);
  note([-cd[0] * pre, -cd[1] * pre, -cd[2] * pre], pose.cuffR0 + 0.004);
  note([0, 0, -0.05], 0.05);
  const o4 = [0, 0, 0, 0];

  function comps(x, y, z, o) {
    let dF = 1e9;
    for (let i = 0; i < 4; i++) {
      const f = fingers[i];
      let d = rcd(f[0], x, y, z);
      d = smin(d, rcd(f[1], x, y, z), 0.005);
      d = smin(d, rcd(f[2], x, y, z), 0.005);
      dF = smin(dF, d, 0.0036);
    }
    let dT = rcd(thumb[0], x, y, z);
    dT = smin(dT, rcd(thumb[1], x, y, z), 0.006);
    dT = smin(dT, rcd(thumb[2], x, y, z), 0.005);
    dT = smin(dT, rcd(web, x, y, z), 0.012);
    let dP = rboxd(x - 0.003, y + 0.002, z + 0.052, 0.041, 0.0135, 0.044, 0.012);
    for (let i = 0; i < 4; i++) dP = smin(dP, rcd(meta[i], x, y, z), 0.010);
    const s = x * cd[0] + y * cd[1] + z * cd[2];
    let dC = ccd(cuff, x, y, z) - RND;
    const strap = Math.max(dC - 0.0026, Math.abs(s - pose.strapAt) - 0.008);
    const hem = Math.max(dC - 0.0028, Math.abs(s - (post - 0.006)) - 0.0045);
    dC = smin(dC, Math.min(strap, hem), 0.002);
    o[0] = dF; o[1] = dT; o[2] = dP; o[3] = dC;
  }
  function sdf(x, y, z) {
    comps(x, y, z, o4);
    let d = smin(o4[2], o4[0], 0.009);
    d = smin(d, o4[1], 0.010);
    return smin(d, o4[3], 0.007);
  }
  const p5 = [0, 0, 0, 0];
  function paint(x, y, z, nx, ny, nz, o) {
    comps(x, y, z, p5);
    const dF = p5[0], dT = p5[1], dP = p5[2], dC = p5[3], dHand = Math.min(dF, dT, dP);
    const s = x * cd[0] + y * cd[1] + z * cd[2];
    const n1 = fbm(x * 55, y * 55, z * 55) - 0.5, n2 = fbm(x * 260 + 9, y * 260, z * 260) - 0.5;
    // leather
    let r = LEATHER[0] * (1 + n1 * 0.5 + n2 * 0.2), g = LEATHER[1] * (1 + n1 * 0.5 + n2 * 0.2), b = LEATHER[2] * (1 + n1 * 0.45 + n2 * 0.2);
    let rough = 0.6 + n1 * 0.16;
    // fabric panel across the back of the hand
    const qx = Math.abs(x - 0.004) - 0.036 + 0.014, qz = Math.abs(z + 0.036) - 0.040 + 0.014;
    const rr = Math.hypot(Math.max(qx, 0), Math.max(qz, 0)) + Math.min(Math.max(qx, qz), 0) - 0.014;
    const wPanel = sstep(-0.001, 0.003, y - 0.001) * sstep(0.0012, -0.0012, rr);
    const weave = 1 + n2 * 0.35;
    r = mix(r, GLOVE_FABRIC[0] * weave, wPanel); g = mix(g, GLOVE_FABRIC[1] * weave, wPanel); b = mix(b, GLOVE_FABRIC[2] * weave, wPanel);
    rough = mix(rough, 0.85, wPanel);
    // gauntlet cuff, cinch strap, hem
    const wCuff = sstep(0.0035, -0.0005, dC - dHand);
    let cr = GLOVE_CUFF[0] * weave, cg = GLOVE_CUFF[1] * weave, cb = GLOVE_CUFF[2] * weave, crough = 0.85;
    const wStrap = sstep(0.0092, 0.0078, Math.abs(s - pose.strapAt));
    cr = mix(cr, WEBBING[0], wStrap); cg = mix(cg, WEBBING[1], wStrap); cb = mix(cb, WEBBING[2], wStrap); crough = mix(crough, 0.7, wStrap);
    const wHem = sstep(post - 0.012, post - 0.0095, s);
    cr = mix(cr, LEATHER[0] * 0.55, wHem); cg = mix(cg, LEATHER[1] * 0.55, wHem); cb = mix(cb, LEATHER[2] * 0.55, wHem); crough = mix(crough, 0.65, wHem);
    r = mix(r, cr, wCuff); g = mix(g, cg, wCuff); b = mix(b, cb, wCuff); rough = mix(rough, crough, wCuff);
    // grime in the creases between fingers / at the seams
    const hc = 0.006, cav = 1 - clamp(sdf(x + nx * hc, y + ny * hc, z + nz * hc) / hc, 0, 1);
    const k = 1 - 0.55 * cav;
    o[0] = r * k; o[1] = g * k; o[2] = b * k; o[3] = rough; o[4] = 0;
  }
  const mn = [1e9, 1e9, 1e9], mx = [-1e9, -1e9, -1e9];
  for (const q of bb) for (let a = 0; a < 3; a++) { mn[a] = Math.min(mn[a], q[a] - q[3] - 0.006); mx[a] = Math.max(mx[a], q[a] + q[3] + 0.006); }
  return { sdf, paint, min: mn, max: mx, cuffEnd: [cd[0] * post, cd[1] * post, cd[2] * post], bb };
}

// ── right hand gripping the axe head ─────────────────────────────────────
// Rotation hand-local → axe frame (row-major), then translation.
function eulerYXZ(yaw, pitch, roll) {
  const m = new THREE.Matrix4().makeRotationFromEuler(new THREE.Euler(pitch, yaw, roll, 'YXZ')).elements;
  return [m[0], m[4], m[8], m[1], m[5], m[9], m[2], m[6], m[10]];
}
const mul3 = (M, v) => [M[0] * v[0] + M[1] * v[1] + M[2] * v[2], M[3] * v[0] + M[4] * v[1] + M[5] * v[2], M[6] * v[0] + M[7] * v[1] + M[8] * v[2]];
const mulT3 = (M, v) => [M[0] * v[0] + M[3] * v[1] + M[6] * v[2], M[1] * v[0] + M[4] * v[1] + M[7] * v[2], M[2] * v[0] + M[5] * v[1] + M[8] * v[2]];
const norm3 = (v) => { const l = Math.hypot(v[0], v[1], v[2]); return [v[0] / l, v[1] / l, v[2] / l]; };

const GRIP = (() => {
  const R = eulerYXZ(8 * DEG, -9 * DEG, -5 * DEG);
  // the gap between index and middle knuckles sits over the pick root
  const anchorLocal = [-0.0205, 0.001, -0.0945], anchorAxe = [0.0, 0.7615, -0.043];
  const ra = mul3(R, anchorLocal);
  const T = [anchorAxe[0] - ra[0], anchorAxe[1] - ra[1], anchorAxe[2] - ra[2]];
  const toLocal = (p) => mulT3(R, [p[0] - T[0], p[1] - T[1], p[2] - T[2]]);
  const forearmDir = norm3([0.20, 0.80, 0.56]);
  const cuffDir = mulT3(R, forearmDir);
  const pose = {
    fingers: [
      { splay: -7, shift: [-0.0045, 0, 0], curl: [78, 62, 28], drift: [-0.05, -0.10, -0.10] },
      { splay: 3, shift: [0.0025, 0, 0], curl: [80, 64, 28], drift: [0.05, 0.10, 0.08] },
      { splay: 6, shift: [0.0035, 0, 0.001], curl: [82, 68, 30], drift: [0.02, 0.0, -0.05] },
      { splay: 9, shift: [0.004, 0, 0.002], curl: [84, 70, 32], drift: [0.0, -0.05, -0.1] },
    ],
    thumb: [[-0.012, 0.770, 0.030], [-0.031, 0.750, 0.012], [-0.033, 0.727, -0.006], [-0.026, 0.708, -0.018]].map(toLocal),
    cuffDir, cuffPre: 0.022, cuffPost: 0.045, cuffR0: 0.033, cuffR1: 0.045, strapAt: -0.004,
  };
  const wrist = [T[0] + forearmDir[0] * pose.cuffPost, T[1] + forearmDir[1] * pose.cuffPost, T[2] + forearmDir[2] * pose.cuffPost];
  return { R, T, pose, wrist, forearmDir };
})();

const r4 = (v) => v.map((q) => Math.round(q * 1e4) / 1e4);
export const HAND = { wrist: r4(GRIP.wrist), forearmDir: r4(GRIP.forearmDir) };

export function buildGloveOnAxe() {
  const { R, T, pose } = GRIP, hand = makeHand(pose);
  const mn = [1e9, 1e9, 1e9], mx = [-1e9, -1e9, -1e9];
  for (const q of hand.bb) {
    const p = mul3(R, q);
    for (let a = 0; a < 3; a++) { mn[a] = Math.min(mn[a], p[a] + T[a] - q[3] - 0.006); mx[a] = Math.max(mx[a], p[a] + T[a] + q[3] + 0.006); }
  }
  const field = (x, y, z) => {
    const px = x - T[0], py = y - T[1], pz = z - T[2];
    const d = hand.sdf(R[0] * px + R[3] * py + R[6] * pz, R[1] * px + R[4] * py + R[7] * pz, R[2] * px + R[5] * py + R[8] * pz);
    return Math.max(d, 0.0012 - axeClearance(x, y, z));
  };
  const paint = (x, y, z, nx, ny, nz, o) => {
    const px = x - T[0], py = y - T[1], pz = z - T[2];
    hand.paint(R[0] * px + R[3] * py + R[6] * pz, R[1] * px + R[4] * py + R[7] * pz, R[2] * px + R[5] * py + R[8] * pz,
      R[0] * nx + R[3] * ny + R[6] * nz, R[1] * nx + R[4] * ny + R[7] * nz, R[2] * nx + R[5] * ny + R[8] * nz, o);
  };
  return combineParts([meshSDF(field, mn, mx, 0.0028, paint)]);
}

// Relaxed left glove. Frame: origin at the wrist (cuff end), fingers hang along −Y, palm → +X.
export function buildLeftGlove() {
  const pose = {
    fingers: [
      { splay: -4, curl: [24, 34, 18] },
      { splay: 0, curl: [30, 40, 22] },
      { splay: 3, curl: [36, 44, 24] },
      { splay: 7, curl: [42, 46, 26] },
    ],
    thumb: [[-0.026, -0.008, -0.022], [-0.048, -0.017, -0.052], [-0.054, -0.026, -0.081], [-0.050, -0.036, -0.104]],
    cuffDir: [0, 0, 1], cuffPre: 0.018, cuffPost: 0.055, cuffR0: 0.033, cuffR1: 0.045, strapAt: 0.004,
  };
  const hand = makeHand(pose);
  const part = meshSDF(hand.sdf, hand.min, hand.max, 0.003, hand.paint);
  // mirror to a left hand and stand it up: (x, y, z) → (−y, z − cuffPost, x)
  transformPart(part, [0, -1, 0, 0, 0, 1, 1, 0, 0], [0, -pose.cuffPost, 0]);
  return combineParts([part]);
}

// ══════════════════════════════════════════════════════════════ BOOT ════
// Frame: origin at the centre of the sole underside, +Y up, toe → −Z. Built as a right boot
// (big toe toward −X) and mirrored for the left.
export const BOOT = { ankle: [0, 0.10, 0.045], top: 0.30 };

const BOOT_ORANGE = [0.9, 0.25, 0.02];
const fpHeelMid = makeRC([0, 0, 0.114], [0.002, 0, 0.02], 0.041, 0.0435);
const fpMidBall = makeRC([0.002, 0, 0.02], [0, 0, -0.085], 0.0435, 0.055);
const fpBallToe = makeRC([0, 0, -0.085], [-0.007, 0, -0.112], 0.055, 0.043);
function footprint(x, z) {
  return Math.min(rcd(fpHeelMid, x, 0, z), rcd(fpMidBall, x, 0, z), rcd(fpBallToe, x, 0, z));
}
const soleLift = (z) => 0.012 * Math.pow(sstep(-0.07, -0.158, z), 1.4) + 0.004 * sstep(0.115, 0.158, z);
const domeH = (z) => mix(0.076, 0.114, sstep(-0.145, -0.02, z));
const randH = (z) => 0.05 + 0.02 * sstep(-0.095, -0.15, z) + 0.012 * sstep(0.10, 0.15, z);
const SHAFT_ZS = 1.2;
const bootShaft = makeRC([0, 0.06, 0.075 / SHAFT_ZS], [0, 0.34, 0.058 / SHAFT_ZS], 0.0465, 0.0505);

function bootComps(x, y, z, o) {
  const d2 = footprint(x, z), lift = soleLift(z), yy = y - lift;
  // sole slab
  const sx = d2 + 0.003, sY = Math.abs(yy - 0.014) - 0.014 + 0.003;
  const dSole = Math.hypot(Math.max(sx, 0), Math.max(sY, 0)) + Math.min(Math.max(sx, sY), 0) - 0.003;
  // foot dome with rounded top edge
  const rt = 0.036, H = domeH(z);
  const qx = d2 + 0.003 + rt, qy = yy - (H - rt);
  const dDome = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - rt;
  const dShaft = rcd(bootShaft, x, y, z / SHAFT_ZS);
  o[0] = dSole; o[1] = dDome; o[2] = dShaft; o[3] = d2;
}
const bo = [0, 0, 0, 0];
function bootUpper(x, y, z) {
  bootComps(x, y, z, bo);
  return smin(bo[1], bo[2], 0.034);
}
function bootSDF(x, y, z) {
  bootComps(x, y, z, bo);
  const dSole = bo[0], yy = y - soleLift(z);
  let d = smin(bo[1], bo[2], 0.034);
  // rubber rand: the lower upper, 1.6 mm proud
  const dRand = Math.max(d - 0.0016, yy - randH(z));
  d = smin(d, dRand, 0.0015);
  // padded collar at the top
  const dCol = Math.max(d - 0.003, Math.abs(y - 0.283) - 0.013);
  d = smin(d, dCol, 0.004);
  d = Math.min(d, dSole);
  return Math.max(d, y - BOOT.top);
}
function bootPaint(x, y, z, nx, ny, nz, o) {
  bootComps(x, y, z, bo);
  const dSole = bo[0], yy = y - soleLift(z);
  const up = smin(bo[1], bo[2], 0.034);
  const n1 = fbm(x * 45, y * 45, z * 45) - 0.5, n2 = fbm(x * 210, y * 210 + 5, z * 210) - 0.5;
  // upper: matte black softshell gaiter
  let c = 0.026 * (1 + n1 * 0.4 + n2 * 0.3), tintB = 1.08, rough = 0.78;
  // dark grey side panels: a band sweeping from the heel up to the front of the ankle
  const sweep = y - 0.075 - (0.07 - z) * 0.55;
  const wPanel = sstep(0.0, 0.006, sweep) * sstep(0.062, 0.054, sweep) * sstep(0.012, 0.02, Math.abs(x)) * sstep(0.262, 0.25, y);
  c = mix(c, 0.072 * (1 + n2 * 0.3), wPanel); rough = mix(rough, 0.62, wPanel);
  // zip flap down the front
  const front = sstep(0.011, 0.007, Math.abs(x)) * sstep(0.02, 0.0, z - (0.03 - (y - 0.1) * 0.12)) * sstep(0.085, 0.10, y);
  c = mix(c, 0.012, front); rough = mix(rough, 0.38, front);
  // collar
  const wCol = sstep(0.268, 0.272, y);
  c = mix(c, 0.06 * (1 + n2 * 0.3), wCol); rough = mix(rough, 0.8, wCol);
  // rand
  const wRand = sstep(0.003, -0.001, yy - randH(z));
  c = mix(c, 0.017 * (1 + n1 * 0.3), wRand); rough = mix(rough, 0.55, wRand);
  // sole
  const wSole = sstep(0.0015, -0.0005, dSole - up) * sstep(0.031, 0.028, yy);
  const mid = sstep(0.019, 0.021, yy) * sstep(0.03, 0.027, yy);
  c = mix(c, mix(0.011, 0.05, mid), wSole); rough = mix(rough, 0.9, wSole);
  const cav = 1 - clamp(bootSDF(x + nx * 0.008, y + ny * 0.008, z + nz * 0.008) / 0.008, 0, 1);
  c *= 1 - 0.4 * cav;
  o[0] = c; o[1] = c; o[2] = c * tintB; o[3] = rough; o[4] = 0;
}

function sdfGrad(sdf, p, h = 0.0015) {
  const g = [sdf(p[0] + h, p[1], p[2]) - sdf(p[0] - h, p[1], p[2]), sdf(p[0], p[1] + h, p[2]) - sdf(p[0], p[1] - h, p[2]),
    sdf(p[0], p[1], p[2] + h) - sdf(p[0], p[1], p[2] - h)];
  const l = Math.hypot(g[0], g[1], g[2]) || 1;
  return [g[0] / l, g[1] / l, g[2] / l];
}
function snapToSurface(sdf, p) {
  let q = [p[0], p[1], p[2]];
  for (let i = 0; i < 4; i++) {
    const g = sdfGrad(sdf, q), d = sdf(q[0], q[1], q[2]);
    q = [q[0] - g[0] * d, q[1] - g[1] * d, q[2] - g[2] * d];
  }
  return q;
}
function castToSurface(sdf, c, dir, tmax) {
  let t = tmax;
  for (let i = 0; i < 80; i++) {
    const d = sdf(c[0] + dir[0] * t, c[1] + dir[1] * t, c[2] + dir[2] * t);
    if (d < 1e-4) break;
    t -= d * 0.85;
    if (t < 0) { t = 0; break; }
  }
  return [c[0] + dir[0] * t, c[1] + dir[1] * t, c[2] + dir[2] * t];
}
// Webbing that hugs an SDF surface: guide points are snapped to the surface, the strap is
// width wide along `wdir` (projected into the surface) and stands `thick` proud.
function ribbon(soup, sdf, guides, wdir, width, thick, closed) {
  const rings = [];
  for (const g0 of guides) {
    const s = snapToSurface(sdf, g0), n = sdfGrad(sdf, s);
    const k = wdir[0] * n[0] + wdir[1] * n[1] + wdir[2] * n[2];
    const w = norm3([wdir[0] - n[0] * k, wdir[1] - n[1] * k, wdir[2] - n[2] * k]);
    const ring = [];
    const edges = [1, -1].map((sg) => {
      const e = snapToSurface(sdf, [s[0] + w[0] * sg * width * 0.5, s[1] + w[1] * sg * width * 0.5, s[2] + w[2] * sg * width * 0.5]);
      return { e, n: sdfGrad(sdf, e) };
    });
    const [A, B] = edges, inn = 0.002;
    ring.push([A.e[0] - A.n[0] * inn, A.e[1] - A.n[1] * inn, A.e[2] - A.n[2] * inn]);
    ring.push([A.e[0] + A.n[0] * thick, A.e[1] + A.n[1] * thick, A.e[2] + A.n[2] * thick]);
    ring.push([s[0] + n[0] * thick * 1.15, s[1] + n[1] * thick * 1.15, s[2] + n[2] * thick * 1.15]);
    ring.push([B.e[0] + B.n[0] * thick, B.e[1] + B.n[1] * thick, B.e[2] + B.n[2] * thick]);
    ring.push([B.e[0] - B.n[0] * inn, B.e[1] - B.n[1] * inn, B.e[2] - B.n[2] * inn]);
    rings.push(ring);
  }
  soup.loft(rings, { closeLoop: closed });
}
function planarGuides(sdf, c, e1, e2, a0, a1, n) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const a = mix(a0, a1, a1 - a0 >= 2 * Math.PI - 1e-6 ? i / n : i / (n - 1));
    const dir = [e1[0] * Math.cos(a) + e2[0] * Math.sin(a), e1[1] * Math.cos(a) + e2[1] * Math.sin(a), e1[2] * Math.cos(a) + e2[2] * Math.sin(a)];
    out.push(castToSurface(sdf, c, dir, 0.3));
  }
  return out;
}
function traceOutline(f2, cx, cz, n) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const a = 2 * Math.PI * i / n, dx = Math.cos(a), dz = Math.sin(a);
    let lo = 0, hi = 0.25;
    for (let it = 0; it < 26; it++) { const m = (lo + hi) * 0.5; if (f2(cx + dx * m, cz + dz * m) < 0) lo = m; else hi = m; }
    out.push([cx + dx * lo, cz + dz * lo]);
  }
  return out;
}

function strapPaint(x, y, z, nx, ny, nz, o) {
  const n = fbm(x * 400, y * 400, z * 400) - 0.5;
  const k = 1 + n * 0.35;
  o[0] = BOOT_ORANGE[0] * k; o[1] = BOOT_ORANGE[1] * k; o[2] = BOOT_ORANGE[2] * k; o[3] = 0.5 + n * 0.1; o[4] = 0;
}

let bootCache = null;
function buildRightBootParts() {
  const parts = [];
  parts.push(meshSDF(bootSDF, [-0.066, -0.006, -0.166], [0.066, 0.306, 0.166], 0.005, bootPaint));

  // ── crampon ──
  const frameY = (z) => soleLift(z);
  const plate = (z0, z1, zc, inset, holeInset) => {
    const outer = (x, z) => Math.max(footprint(x, z) + inset, z0 - z, z - z1);
    const inner = (x, z) => Math.max(footprint(x, z) + holeInset, z0 + 0.013 - z, z - z1 + 0.013);
    const N = 44, po = traceOutline(outer, 0, zc, N), pi = traceOutline(inner, 0, zc, N), rings = [];
    for (let i = 0; i < N; i++) {
      const yo = frameY(po[i][1]), yi = frameY(pi[i][1]);
      rings.push([[po[i][0], yo + 0.0012, po[i][1]], [po[i][0], yo - 0.0034, po[i][1]], [pi[i][0], yi - 0.0034, pi[i][1]], [pi[i][0], yi + 0.0012, pi[i][1]]]);
    }
    const s = new Soup();
    s.loft(rings, { closeLoop: true });
    parts.push(s.build(steelPaint, 40));
  };
  plate(-0.150, -0.022, -0.086, 0.004, 0.017);
  plate(0.058, 0.151, 0.105, 0.004, 0.017);
  { const s = new Soup(); s.box(0, -0.0012, 0.020, 0.0085, 0.0022, 0.05); parts.push(s.build(steelPaint, 40)); }

  // ten downward points
  const edgeX = (z, sg) => {
    let lo = 0, hi = 0.08;
    for (let it = 0; it < 24; it++) { const m = (lo + hi) * 0.5; if (footprint(sg * m, z) + 0.0045 < 0) lo = m; else hi = m; }
    return sg * lo;
  };
  const spike = (z, sg, rake) => {
    const x = edgeX(z, sg), y0 = frameY(z) - 0.001, hl = 0.0075, ht = 0.0015;
    const s = new Soup(), apex = [x + sg * 0.002, -0.028, z + rake];
    const base = [[x - ht, y0, z - hl], [x + ht, y0, z - hl], [x + ht, y0, z + hl], [x - ht, y0, z + hl]];
    const mid = base.map((q) => [mix(q[0], apex[0], 0.86), mix(q[1], apex[1], 0.86), mix(q[2], apex[2], 0.86)]);
    s.loft([base, mid, [apex, apex, apex, apex]], { capEnd: false });
    parts.push(s.build(steelPaint, 30));
  };
  for (const sg of [-1, 1]) {
    spike(-0.118, sg, -0.012); spike(-0.078, sg, 0); spike(-0.036, sg, 0.002);
    spike(0.074, sg, 0); spike(0.134, sg, 0.007);
  }
  // two horizontal front points
  for (const sg of [-1, 1]) {
    const xc = -0.007 + sg * 0.017, s = new Soup();
    const zb = -0.136, yb = frameY(zb) - 0.001, tip = [xc + sg * 0.001, -0.004, -0.186];
    const base = [[xc - 0.0065, yb + 0.0015, zb], [xc + 0.0065, yb + 0.0015, zb], [xc + 0.0065, yb - 0.002, zb], [xc - 0.0065, yb - 0.002, zb]];
    const zm = -0.158, ym = mix(yb, tip[1], 0.45);
    const mid = [[xc - 0.0052, ym + 0.0015, zm], [xc + 0.0052, ym + 0.0015, zm], [xc + 0.0052, ym - 0.002, zm], [xc - 0.0052, ym - 0.002, zm]];
    s.loft([base, mid, [tip, tip, tip, tip]], { capEnd: false });
    parts.push(s.build(steelPaint, 30));
  }

  // ── binding ──
  const up = bootSDF;
  // toe strap: over the toe box, down to the frame on both sides
  {
    const s = new Soup(), tilt = 0.32, e1 = [1, 0, 0], e2 = norm3([0, 1, -tilt]);
    const g = planarGuides(up, [0, 0.022, -0.105], e1, e2, -0.12, Math.PI + 0.12, 22);
    ribbon(s, up, g, [0, tilt, 1], 0.020, 0.0028, false);
    parts.push(s.build(strapPaint, 40));
  }
  // ankle strap: full loop from the heel lever round the front of the ankle
  const tiltA = 0.2;
  {
    const s = new Soup(), e1 = [1, 0, 0], e2 = norm3([0, tiltA, 1]);
    const g = planarGuides(up, [0, 0.112, 0.06], e1, e2, 0, 2 * Math.PI, 44);
    ribbon(s, up, g, [0, 1, -tiltA], 0.019, 0.0028, true);
    parts.push(s.build(strapPaint, 40));
  }
  // strap from the toe harness back to the ankle strap, along the top of the foot
  {
    const s = new Soup(), g = [];
    for (let i = 0; i <= 12; i++) { const z = mix(-0.118, 0.012, i / 12); g.push(castToSurface(up, [0, 0.02, z], norm3([0, 1, -0.25]), 0.3)); }
    ribbon(s, up, g, [1, 0, 0], 0.014, 0.0024, false);
    parts.push(s.build(strapPaint, 40));
  }
  // heel lever (orange) hugging the heel, with its steel bail down to the frame
  {
    const s = new Soup(), g = [];
    for (let i = 0; i <= 8; i++) { const y = mix(0.03, 0.092, i / 8); g.push(castToSurface(up, [0, y, 0.06], [0, 0, 1], 0.3)); }
    ribbon(s, up, g, [1, 0, 0], 0.027, 0.0085, false);
    parts.push(s.build(strapPaint, 40));
    const heelPt = castToSurface(up, [0, 0.034, 0.06], [0, 0, 1], 0.3);
    for (const sg of [-1, 1]) {
      const b = new Soup();
      rod(b, [sg * 0.036, 0.0, 0.118], [sg * 0.0135, 0.034, heelPt[2] + 0.006], 0.0017, 6);
      parts.push(b.build(steelPaint, 50));
    }
    const b = new Soup();
    rod(b, [-0.0135, 0.034, heelPt[2] + 0.006], [0.0135, 0.034, heelPt[2] + 0.006], 0.0017, 6);
    parts.push(b.build(steelPaint, 50));
  }
  // buckle on the outside of the ankle strap
  {
    const c = castToSurface(up, [0, 0.112, 0.045], norm3([1, 0.02, 0]), 0.3), s = new Soup();
    s.box(c[0] + 0.004, c[1], c[2], 0.003, 0.012, 0.011);
    parts.push(s.build(flatPaint([0.05, 0.05, 0.055], 0.45, 0.6), 40));
  }
  return parts;
}

export function buildBoot(side = 1) {
  if (!bootCache) bootCache = buildRightBootParts();
  const parts = bootCache.map((p) => ({ pos: Float32Array.from(p.pos), nrm: Float32Array.from(p.nrm), col: p.col, pbr: p.pbr, idx: Array.from(p.idx) }));
  if (side < 0) for (const p of parts) transformPart(p, [-1, 0, 0, 0, 1, 0, 0, 0, 1], [0, 0, 0]);
  return combineParts(parts);
}

// ══════════════════════════════════════════════════════════════ LIMB ════
// Clothed limb along +Y: radius r0 at the origin, r1 at (0, length, 0), closed beyond both ends.
// Local +X is the side the rig rolls toward the climber's right, +Z is the top of a forearm
// held forward and the front of a hanging upper arm, thigh or shin.
//
// With `wrinkle` (fold amplitude, m) the limb is modelled as a garment rather than a capsule:
//   · compression folds crowd toward the joint ends, long drape folds wind between them,
//   · bright limbs are a padded shell jacket: a colour-blocked panel over the top / outer side
//     with stitched seams, and (when `band` reaches the far end) a gathered sleeve that steps
//     down to a snug cuff with a tab and a dark opening where the glove goes in,
//   · dark limbs are softshell trousers: tighter folds, side seams.
// opts (all optional):
//   wrinkle         fold amplitude in metres; 0 = plain capsule
//   band            { from, to, color } along 0..1. On a shell sleeve with to > 0.85 this is the
//                   cuff (its colour also names the top panel); otherwise a plain colour band
//   kind            'shell' | 'softshell' (default: from the brightness of the colour)
//   panel           false | { color, top, under } (degrees around the limb, 90 = +Z)
//   cuff            false to keep a plain band;  cuffColor
//   mirror          true for the left-hand copy (the panel then sits on -X)
//   seed            fold pattern (default: differs for each limb built)
//   radialSegments, lengthSegments
// Besides position / normal / color / pbr the geometry carries
//   fab = (weave u, weave v, cloth class: 1 shell · 0.5 softshell or knit, exposure 1..0 in creases)
// which the prop shader uses for the weave, the fabric sheen and the shading of folds.
const WEAVE_PITCH = 0.0045;          // one ripstop square, metres
let limbSerial = 0;
export function buildLimb(length, r0, r1, colorLinear, rough, opts = {}) {
  const L = length, wr = opts.wrinkle || 0, band = opts.band || null, TAU = 2 * Math.PI;
  const lum = 0.2126 * colorLinear[0] + 0.7152 * colorLinear[1] + 0.0722 * colorLinear[2];
  const shell = (opts.kind || (lum < 0.08 ? 'softshell' : 'shell')) === 'shell';
  const cuffOn = !!(wr && shell && band && band.to > 0.85 && opts.cuff !== false);
  const sC = cuffOn ? Math.max(band.from, 1 - 0.048 / L) : 9, HEM = 0.009, sTop = cuffOn ? 1 + HEM / L : 1;
  const rm = (r0 + r1) / 2;
  const seed = ((L * 131.7 + r0 * 977.3 + r1 * 311.9) % 17) + (opts.seed !== undefined ? opts.seed : (limbSerial++) * 5.3);
  const NR = opts.radialSegments || (wr ? (shell ? 96 : 72) : 16);
  const NL = opts.lengthSegments || (wr ? clamp(Math.round(L / (shell ? 0.003 : 0.004)), 12, 160) : 10);
  const NC = wr ? 7 : 5;
  const NU = Math.max(8, Math.round(TAU * rm / WEAVE_PITCH));

  // ── colours ──
  const pan = (!wr || !shell || opts.panel === false) ? null : (opts.panel || {});
  const panelCol = pan && (pan.color || (band ? band.color : [colorLinear[0] * 0.47, colorLinear[1] * 0.31, colorLinear[2] * 0.5]));
  const bandCol = band ? band.color : colorLinear;
  const cuffCol = opts.cuffColor || [bandCol[0] * 0.30, bandCol[1] * 0.52, bandCol[2] * 1.25];
  const tabCol = [cuffCol[0] * 0.5, cuffCol[1] * 0.55, cuffCol[2] * 0.6];
  const DARK = [0.008, 0.007, 0.007];

  // ── columns: start on a seam so the weave wraps there ──
  const topA = (pan && pan.top !== undefined ? pan.top : 80) * DEG, underA = (pan && pan.under !== undefined ? pan.under : -75) * DEG;
  const phi0 = pan ? underA : 0;
  const iA = pan ? Math.round((topA - underA) / TAU * NR) : (wr ? NR >> 1 : -1);     // second seam
  const seamCol = (i) => wr > 0 && (i % NR === 0 || i === iA);
  const cols = [], eps = 0.0019 / rm;
  for (let i = 0; i <= NR; i++) {
    const phi = phi0 + TAU * i / NR, u = NU * i / NR, du = NU * eps / TAU;
    if (!seamCol(i)) { cols.push({ phi, u, panel: !!pan && i < iA, seam: 0 }); continue; }
    const lo = !!pan && (i === iA), hi = !!pan && (i % NR === 0);     // colour on the lower / higher side
    if (i > 0) cols.push({ phi: phi - eps, u: u - du, panel: lo, seam: 1 }, { phi, u, panel: lo, seam: 2 });
    if (i < NR) cols.push({ phi, u, panel: hi, seam: 2 }, { phi: phi + eps, u: u + du, panel: hi, seam: 1 });
  }
  const nCols = cols.length;
  // the sleeve twists a little toward the cuff, carrying the seam across the top of the forearm
  const twist = (s) => (cuffOn ? 42 * DEG * sstep(0.05, 0.95, s) : 0);

  // ── fold field ──
  let cph = 1, sph = 0;                 // cos / sin of the column being evaluated
  const nz = (y, fa, fy, o) => vnoise(cph * fa + o + seed, y * fy + o * 0.37, sph * fa + o * 1.7);
  const nEnds = cuffOn ? 1 : 2;       // ends that are joints: the start, and the far end unless it is a cuff
  const lam1 = shell ? 0.034 : 0.028, A1 = wr * (shell ? 1.3 : 1.5), A2 = wr * (shell ? 1.3 : 1.1);
  const k2 = shell ? 4 : 3, tw2 = (seed % 2 < 1 ? 1 : -1) / (shell ? 0.21 : 0.3);
  const ng = Math.max(6, Math.round(TAU * rm / 0.027));
  const o = { r: 0, vis: 1, tab: 0, dy: 0 };
  // fold profiles: cloth does not stretch, so folds are flat faces meeting in creases, not pillows
  const shingle = (q) => { const t = q - Math.floor(q); return (t < 0.3 ? t / 0.3 : (1 - t) / 0.7) - 0.5; };
  const pipe = (q) => { const d = q - Math.round(q); return Math.exp(-((d / 0.16) ** 2)) - 0.28; };
  const folds = (phi, y) => {
    let f = 0, wMax = 0;
    for (let e = 0; e < nEnds; e++) {
      // two crossing families of compression folds, each alive over part of the circumference
      const dj = e ? L - y : y, wj = Math.exp(-((dj / ((shell ? 0.45 : 0.28) * L)) ** 2));
      const warp = (nz(y, 0.9, 16, 3 + e * 11) - 0.5) * 2.6;
      for (let fam = 0; fam < 2; fam++) {
        const q = dj / (lam1 * (fam ? 1.27 : 1)) + (fam ? -1 : 1) * phi / TAU + warp + fam * 0.37;
        const gate = sstep(0.32, 0.62, nz(y, 1.5, 11, 21 + e * 5 + fam * 13));
        f += A1 * shingle(q) * wj * gate * (fam ? 0.7 : 1);
      }
      wMax = Math.max(wMax, wj);
    }
    // long pipe folds winding round the limb where the cloth hangs slack
    const q2 = k2 * phi / TAU + y * tw2 + (nz(y, 0.7, 6, 31) - 0.5) * 2.4;
    f += A2 * pipe(q2) * (1 - 0.5 * wMax) * sstep(0.2, 0.5, nz(y, 1.2, 9, 41));
    // a few sharp pinched creases
    const rdg = 1 - Math.abs(2 * nz(y, 2.1, 19, 61) - 1);
    f += wr * 0.3 * Math.pow(rdg, 6);
    return f;
  };
  // Surface point of the garment between the ends. side: which face of a doubled ring.
  const shape = (phi, s, side, seam) => {
    const y = s * L, base = mix(r0, r1, clamp(s, 0, 1));
    cph = Math.cos(phi); sph = Math.sin(phi);
    o.tab = 0; o.dy = 0;
    if (!wr) { o.r = base; o.vis = 1; return; }
    // the cuff seam wanders a little round the wrist
    if (cuffOn) o.dy = 0.005 * (nz(0, 1.6, 0, 71) - 0.5) * Math.exp(-(((s - sC) * L / 0.014) ** 2));
    if (s > sC || (s === sC && side > 0)) {
      // cuff band: snug, nearly smooth, with the closing tab on top
      const t = (s - sC) * L, th = phi + twist(s);
      let dth = (th - 112 * DEG) % TAU; if (dth > Math.PI) dth -= TAU; if (dth < -Math.PI) dth += TAU;
      const bl = (Math.min(band.to, 1) - sC) * L;
      const tab = sstep(0.030, 0.026, Math.abs(dth) * base) * sstep(0.22 * bl, 0.22 * bl + 0.003, t) * sstep(0.80 * bl + 0.003, 0.80 * bl, t);
      o.tab = tab;
      o.r = base - 0.001 + tab * 0.0014 + (0.0006 * Math.cos(phi * ng * 2 + 3 * nz(y, 1.3, 30, 81)) + 0.0012 * (nz(y, 1.1, 40, 91) - 0.5)) * (1 - tab);
      o.vis = 1 - 0.75 * Math.exp(-t / 0.004) - 0.25 * sstep(0.004, 0, (sTop - s) * L);
      return;
    }
    let f = folds(phi, y);
    let r = base + (shell ? 0.001 : 0.0005);
    r += wr * (shell ? 1.5 : 0.5) * (vnoise(cph * 0.9 + seed, y * 7, sph * 0.9 + 4) + 0.5 * vnoise(cph * 1.9 + seed, y * 15, sph * 1.9 + 9) - 0.75) * 1.3;
    r += (shell ? 0.005 : 0.002) * Math.pow(Math.max(0, -Math.sin(phi)), 1.5) * Math.pow(Math.sin(Math.PI * clamp(s, 0, 1)), 0.7);   // slack hangs on the -Z side
    let vis = 1;
    for (let e = 0; e < nEnds; e++) {
      const dj = e ? L - y : y;
      // fabric bunches over the joint at the far end; the start of a limb tucks in a little, so that
      // where two limbs meet (start of one on the end of the other) the lower one emerges cleanly
      r += e ? (shell ? 0.004 : 0.003) * Math.exp(-((dj / 0.06) ** 2)) : -0.002 * Math.exp(-((dj / 0.035) ** 2));
      vis -= 0.3 * Math.exp(-((dj / 0.012) ** 2));
    }
    if (cuffOn) {
      const ys = (sC - s) * L;                                               // distance before the cuff seam
      f *= 0.3 + 0.7 * sstep(0, 0.05, ys);
      r += 0.0045 * Math.exp(-(((ys - 0.028) / 0.021) ** 2));                 // billow above the cuff
      const g = Math.cos(phi * ng + 2.6 * nz(y, 0.9, 5, 51)) * Math.exp(-ys / 0.03);
      f += 0.0023 * (g - 0.15);                                              // gathers
      if (s === sC) { o.r = base - 0.001 + 0.0008; o.vis = 0.15; return; }   // stitched down onto the cuff
      vis -= 0.5 * Math.exp(-ys / 0.004);
    }
    if (seam === 2) { f -= 0.0011; vis -= 0.4; } else if (seam === 1) { f += 0.0003; vis -= 0.1; }
    o.r = r + f;
    o.vis = clamp(vis - clamp(-f / (wr * 0.8), 0, 1) * 0.7, 0, 1);
  };

  // ── rows ──
  // kinds: 0 start dome (a = angle from the equator) · 1 garment · 2 end dome · 3 cuff lip / opening
  const rows = [];
  for (let i = NC; i >= 1; i--) rows.push({ kind: 0, a: (i / NC) * Math.PI / 2 });
  const body = [];
  const nB = Math.round(NL * sTop);
  for (let j = 0; j <= nB; j++) body.push({ kind: 1, s: Math.min(sTop * j / nB, sTop), side: 0 });
  const breaks = [];
  if (cuffOn) breaks.push(sC); else if (band) for (const e of [band.from, band.to]) if (e > 0 && e < 1) breaks.push(e);
  for (const e of breaks) {
    for (let q = body.length - 1; q >= 0; q--) if (Math.abs(body[q].s - e) < (cuffOn ? 0.7 : 0.35) / NL) body.splice(q, 1);
    body.push({ kind: 1, s: e, side: -1 }, { kind: 1, s: e, side: 1 });
    if (cuffOn) body.push({ kind: 1, s: e - 0.0016 / L, side: 0 }, { kind: 1, s: e + 0.0016 / L, side: 0 });
  }
  body.sort((p, q) => (p.s - q.s) || (p.side - q.side));
  rows.push(...body);
  if (cuffOn) {
    const rc = r1 - 0.001, yT = L + HEM;
    rows.push({ kind: 3, y: yT + 0.0012, r: rc - 0.0012, vis: 0.45, dark: 0.3 }, { kind: 3, y: yT + 0.0012, r: rc - 0.0035, vis: 0.1, dark: 1 },
      { kind: 3, y: yT - 0.009, r: rc - 0.006, vis: 0, dark: 1 }, { kind: 3, y: yT - 0.012, r: 0, vis: 0, dark: 1 });
  } else for (let i = 1; i <= NC; i++) rows.push({ kind: 2, a: (i / NC) * Math.PI / 2 });
  const nRows = rows.length, nv = nRows * nCols;

  // ── vertices ──
  const pos = new Float32Array(nv * 3), nrm = new Float32Array(nv * 3), col = new Float32Array(nv * 3), pbr = new Float32Array(nv * 2);
  const fab = new Float32Array(nv * 4), idxAll = new Uint32Array((nRows - 1) * (nCols - 1) * 6);
  let ni = 0;
  for (let j = 0; j < nRows; j++) {
    const row = rows[j];
    for (let i = 0; i < nCols; i++) {
      const c = cols[i], k = j * nCols + i;
      let r, y, th = c.phi, vis = 1, cls = shell ? 1 : 0.5, base = colorLinear, rg = rough, shade = 1;
      if (row.kind === 1) {
        const s = row.s;
        shape(c.phi, s, row.side, c.seam);
        r = o.r; y = s * L + o.dy; vis = o.vis; th += twist(s);
        const cs = s + row.side * 1e-4;
        if (cuffOn && cs > sC) {
          base = cuffCol; cls = 0.5; rg = Math.min(1, rough + 0.08);
          if (o.tab > 0) { base = [mix(cuffCol[0], tabCol[0], o.tab), mix(cuffCol[1], tabCol[1], o.tab), mix(cuffCol[2], tabCol[2], o.tab)]; }
        } else if (band && !cuffOn && cs > band.from && cs < band.to) base = band.color;
        else if (c.panel) base = panelCol;
      } else if (row.kind === 3) {
        r = row.r; y = row.y; vis = row.vis; th += twist(1); cls = 0.5;
        base = [mix(cuffCol[0], DARK[0], row.dark), mix(cuffCol[1], DARK[1], row.dark), mix(cuffCol[2], DARK[2], row.dark)];
      } else {
        // end dome: the relief of the garment runs on over it (as if the limb continued) and dies at the pole
        const a = row.a, ca = Math.cos(a), far = row.kind === 2, rr = far ? r1 : r0;
        shape(c.phi, far ? 1 + rr * a / L : -rr * a / L, 0, c.seam);
        // the far dome is the taut cap over the joint, a touch proud; the start dome hides inside it
        const sc = 1 + (far ? 0.0025 : -0.002) / rr * sstep(0, 0.6, a);
        r = (rr + (o.r - rr) * ca * ca) * ca * sc; y = far ? L + rr * Math.sin(a) * sc : -rr * Math.sin(a) * sc;
        vis = o.vis * (1 - 0.5 * Math.sin(a)); th += twist(far ? 1 : 0);
        if (c.panel) base = panelCol;
        if (band && !cuffOn && far && band.to >= 1) base = band.color;
      }
      pos[k * 3] = r * Math.cos(th); pos[k * 3 + 1] = y; pos[k * 3 + 2] = r * Math.sin(th);
      if (wr) shade = 1 + (vnoise(pos[k * 3] * 38 + seed, y * 38, pos[k * 3 + 2] * 38) - 0.5) * 0.12;
      col[k * 3] = base[0] * shade; col[k * 3 + 1] = base[1] * shade; col[k * 3 + 2] = base[2] * shade;
      // roughness; the metal slot of a garment carries "on a seam" as a negative value (1 on the
      // seam line, half that 2 mm away) for the stitching in the prop shader
      pbr[k * 2] = rg; pbr[k * 2 + 1] = wr && cls === (shell ? 1 : 0.5) && row.kind !== 3 ? -0.5 * c.seam : 0;
      // weave coordinates follow the surface: over the end domes v runs on along the arc
      const vv = row.kind === 0 ? -r0 * row.a : row.kind === 2 ? L + r1 * row.a : y;
      fab[k * 4] = c.u; fab[k * 4 + 1] = vv / WEAVE_PITCH; fab[k * 4 + 2] = cls; fab[k * 4 + 3] = vis;
    }
  }
  // normals from the neighbouring rings and columns (doubled ones give a crease)
  for (let j = 0; j < nRows; j++) {
    const ja = Math.max(j - 1, 0) * nCols, jb = Math.min(j + 1, nRows - 1) * nCols;
    for (let i = 0; i < nCols; i++) {
      const k = j * nCols + i;
      // around: the first and last column are the same line of the surface
      let il = i - 1, ir = i + 1;
      if (il < 0) il = cols[0].seam ? 0 : nCols - 2;
      if (ir >= nCols) ir = cols[0].seam ? nCols - 1 : 1;
      const a3 = (ja + i) * 3, b3 = (jb + i) * 3, l3 = (j * nCols + il) * 3, r3 = (j * nCols + ir) * 3;
      const ux = pos[b3] - pos[a3], uy = pos[b3 + 1] - pos[a3 + 1], uz = pos[b3 + 2] - pos[a3 + 2];
      const vx = pos[r3] - pos[l3], vy = pos[r3 + 1] - pos[l3 + 1], vz = pos[r3 + 2] - pos[l3 + 2];
      let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nzz = ux * vy - uy * vx;
      const l = Math.hypot(nx, ny, nzz);
      if (l < 1e-12) { nx = 0; ny = j < nRows / 2 ? -1 : 1; nzz = 0; } else { nx /= l; ny /= l; nzz /= l; }
      nrm[k * 3] = nx; nrm[k * 3 + 1] = ny; nrm[k * 3 + 2] = nzz;
    }
  }
  const rad = new Float32Array(nv);
  for (let k = 0; k < nv; k++) rad[k] = Math.hypot(pos[k * 3], pos[k * 3 + 2]);
  for (let j = 0; j < nRows - 1; j++) {
    const ra = rows[j], rb = rows[j + 1];
    if (ra.kind === 1 && rb.kind === 1 && ra.s === rb.s && !cuffOn) continue;        // doubled colour ring: no surface between
    for (let i = 0; i < nCols - 1; i++) {
      if (cols[i].phi === cols[i + 1].phi) continue;                                   // doubled seam column
      const a = j * nCols + i, b = a + 1, c = a + nCols, d = c + 1;
      // split each quad along the diagonal that lies closer to the surface, so that a crease
      // crossing the grid at an angle keeps a clean edge instead of a sawtooth
      if (Math.abs(rad[a] - rad[d]) < Math.abs(rad[b] - rad[c])) {
        idxAll[ni++] = a; idxAll[ni++] = c; idxAll[ni++] = d; idxAll[ni++] = a; idxAll[ni++] = d; idxAll[ni++] = b;
      } else {
        idxAll[ni++] = a; idxAll[ni++] = c; idxAll[ni++] = b; idxAll[ni++] = b; idxAll[ni++] = c; idxAll[ni++] = d;
      }
    }
  }
  const idx = idxAll.subarray(0, ni);
  if (opts.mirror) {
    for (let k = 0; k < nv; k++) { pos[k * 3] = -pos[k * 3]; nrm[k * 3] = -nrm[k * 3]; }
    for (let t = 0; t < idx.length; t += 3) { const q = idx[t + 1]; idx[t + 1] = idx[t + 2]; idx[t + 2] = q; }
  }
  const g = combineParts([{ pos, nrm, col, pbr, idx }]);
  g.setAttribute('fab', new THREE.BufferAttribute(fab, 4));
  return g;
}

// ═════════════════════════════════════════════════════ TORSO & HEAD ════
const JACKET = [0.66, 0.175, 0.035];
// Cloth attribute for an SDF-meshed garment: weave coordinates wrapped round the Y axis (the
// wrap line runs down the back), cloth class from the painted colour, fully exposed.
function clothAttr(g, radius, cls) {
  const p = g.attributes.position.array, c = g.attributes.color.array, n = p.length / 3, fab = new Float32Array(n * 4);
  const nu = Math.round(2 * Math.PI * radius / WEAVE_PITCH);
  for (let i = 0; i < n; i++) {
    fab[i * 4] = (Math.atan2(p[i * 3], -p[i * 3 + 2]) / (2 * Math.PI) + 0.5) * nu;
    fab[i * 4 + 1] = p[i * 3 + 1] / WEAVE_PITCH;
    fab[i * 4 + 2] = cls(c[i * 3], c[i * 3 + 1], c[i * 3 + 2]);
    fab[i * 4 + 3] = 1;
  }
  g.setAttribute('fab', new THREE.BufferAttribute(fab, 4));
  return g;
}
// Torso frame: origin at the pelvis centre, +Y up, neck base at y = 0.56, front → −Z.
export function buildTorso() {
  const shoulders = makeRC([-0.148, 0.468, 0.005], [0.148, 0.468, 0.005], 0.042, 0.042);
  const spine = makeRC([0, 0.0, 0], [0, 0.40, 0], 0.118, 0.11);
  const neck = makeRC([0, 0.47, 0.01], [0, 0.545, 0.005], 0.062, 0.052);
  const comps = (x, y, z, o) => {
    const chest = ellipsoidd(x, y - 0.34, z, 0.172, 0.19, 0.12);
    const belly = ellipsoidd(x, y - 0.12, z + 0.004, 0.158, 0.2, 0.112);
    let d = smin(chest, belly, 0.05);
    d = smin(d, rcd(spine, x * 0.78, y, z * 1.05), 0.03);
    d = smin(d, rcd(shoulders, x, y, z), 0.045);
    d = smin(d, rcd(neck, x, y, z), 0.03);
    const hips = ellipsoidd(x, y + 0.03, z, 0.165, 0.11, 0.118);
    d = smin(d, hips, 0.04);
    const belt = Math.max(d - 0.006, Math.abs(y - 0.05) - 0.03);
    const pack = rboxd(x, y - 0.30, z - 0.155, 0.115, 0.165, 0.055, 0.045);
    o[0] = d; o[1] = belt; o[2] = pack;
  };
  const t = [0, 0, 0];
  const sdf = (x, y, z) => {
    comps(x, y, z, t);
    return Math.max(smin(smin(t[0], t[1], 0.006), t[2], 0.012), y - 0.56, -0.118 - y);
  };
  const paint = (x, y, z, nx, ny, nz, o) => {
    comps(x, y, z, t);
    const n = fbm(x * 30, y * 30, z * 30) - 0.5, f = fbm(x * 9 + 2, y * 16, z * 9) - 0.5;
    let r = JACKET[0] * (1 + n * 0.12 + f * 0.2), g = JACKET[1] * (1 + n * 0.12 + f * 0.2), b = JACKET[2] * (1 + n * 0.12), rough = 0.8;
    const dark = (w, c, rg) => { r = mix(r, c[0], w); g = mix(g, c[1], w); b = mix(b, c[2], w); rough = mix(rough, rg, w); };
    dark(sstep(0.003, -0.002, t[2] - t[0]), [0.03 * (1 + n), 0.035 * (1 + n), 0.045 * (1 + n)], 0.7);       // pack
    // pack shoulder straps over the chest
    const strapW = sstep(0.026, 0.021, Math.abs(Math.abs(x) - 0.093)) * sstep(0.03, -0.01, z) * sstep(0.17, 0.2, y);
    dark(strapW, [0.028, 0.03, 0.036], 0.7);
    dark(sstep(0.086, 0.08, y) * sstep(0.014, 0.02, y), [0.022, 0.022, 0.026], 0.65);                         // harness belt
    dark(sstep(0.012, 0.006, y), [0.03, 0.032, 0.04], 0.8);                                                  // trousers below
    dark(sstep(0.012, 0.007, Math.abs(x)) * sstep(0.0, -0.04, z) * sstep(0.09, 0.1, y) * 0.8, [0.2, 0.05, 0.01], 0.5); // zip
    o[0] = r; o[1] = g; o[2] = b; o[3] = rough; o[4] = 0;
  };
  // shell jacket where it is painted orange; pack, harness and trousers are matte woven cloth
  return clothAttr(combineParts([meshSDF(sdf, [-0.21, -0.13, -0.15], [0.21, 0.57, 0.24], 0.011, paint)]), 0.16,
    (r, g, b) => (r > 0.2 && r > 3 * b ? 1 : 0.5));
}

// Head frame: origin at the neck base, +Y up, facing −Z. Helmet top at y ≈ 0.26.
export function buildHead() {
  const neck = makeRC([0, -0.01, 0.012], [0, 0.085, 0.008], 0.052, 0.05);
  const comps = (x, y, z, o) => {
    const skull = ellipsoidd(x, y - 0.142, z, 0.079, 0.102, 0.094);
    const head = smin(skull, rcd(neck, x, y, z), 0.02);
    let shell = ellipsoidd(x, y - 0.158, z - 0.004, 0.105, 0.102, 0.126);
    shell = Math.max(shell, (0.118 + z * 0.16) - y);                 // brim, a little lower at the back
    const ridge = Math.max(ellipsoidd(x, y - 0.158, z - 0.004, 0.022, 0.106, 0.131), 0.15 - y);
    shell = smin(shell, ridge, 0.012);
    const lamp = rboxd(x, y - 0.176, z + 0.118, 0.024, 0.017, 0.016, 0.006);
    const goggles = rboxd(x, y - 0.118, z + 0.082, 0.064, 0.021, 0.018, 0.016);
    o[0] = head; o[1] = shell; o[2] = lamp; o[3] = goggles;
  };
  const t = [0, 0, 0, 0];
  const sdf = (x, y, z) => {
    comps(x, y, z, t);
    return Math.max(Math.min(smin(t[0], t[3], 0.006), t[1], t[2]), -0.012 - y);
  };
  const paint = (x, y, z, nx, ny, nz, o) => {
    comps(x, y, z, t);
    const n = fbm(x * 40, y * 40, z * 40) - 0.5;
    let r = 0.035, g = 0.04, b = 0.05, rough = 0.85, metal = 0;                          // balaclava / buff
    if (t[3] < t[0] + 0.002 && t[3] < 0.004) { r = 0.02; g = 0.016; b = 0.012; rough = 0.12; }   // goggle lens
    if (t[1] < Math.min(t[0], t[3]) + 0.002) {
      const vent = sstep(0.008, 0.005, Math.abs(Math.abs(x) - 0.05)) * sstep(0.03, 0.02, Math.abs(z - 0.01)) * sstep(0.2, 0.21, y);
      const k = 0.74 * (1 + n * 0.08) * (1 - 0.9 * vent);
      r = k; g = k; b = k * 1.02; rough = 0.42;
      if (Math.abs(y - (0.124 + z * 0.16)) < 0.006) { r = 0.03; g = 0.03; b = 0.035; rough = 0.7; }   // rim trim
    }
    if (t[2] < Math.min(t[0], t[1]) + 0.001 && t[2] < 0.003) { r = 0.02; g = 0.02; b = 0.022; rough = 0.35; }
    o[0] = r; o[1] = g; o[2] = b; o[3] = rough; o[4] = metal;
  };
  return combineParts([meshSDF(sdf, [-0.12, -0.02, -0.15], [0.12, 0.275, 0.14], 0.0075, paint)]);
}
