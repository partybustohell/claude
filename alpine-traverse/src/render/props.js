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

// What the climber sees of it from 1.4 m up is the forefoot: a scuffed rubber toe bumper, dark
// brown leather with a lace cover, the crampon's wire toe bail, the orange-red safety strap
// running back from the bail to the ankle, steel rails and points around the outline, and the
// trouser cuff over the boot top. Nothing is black, so the forms still separate in blue shade.
// The model stops inside that cuff, below BOOT.top; the shin of the rig covers the rest.
const BOOT_STRAP = [0.37, 0.088, 0.035];
const BOOT_SNOW = [0.86, 0.88, 0.92];
const fpHeelMid = makeRC([0, 0, 0.114], [0.002, 0, 0.02], 0.041, 0.0435);
const fpMidBall = makeRC([0.002, 0, 0.02], [0, 0, -0.085], 0.0435, 0.055);
const fpBallToe = makeRC([0, 0, -0.085], [-0.007, 0, -0.112], 0.055, 0.043);
function footprint(x, z) {
  return Math.min(rcd(fpHeelMid, x, 0, z), rcd(fpMidBall, x, 0, z), rcd(fpBallToe, x, 0, z));
}
const soleLift = (z) => 0.012 * Math.pow(sstep(-0.07, -0.158, z), 1.4) + 0.004 * sstep(0.115, 0.158, z);
// Heights below are measured from the lifted sole underside (yy = y − soleLift).
const soleH = (z) => mix(0.024, 0.035, sstep(-0.05, 0.10, z));
const upperInset = (z) => 0.0045 + 0.0045 * sstep(-0.112, -0.15, z) + 0.004 * sstep(0.118, 0.152, z);
const vampH = (z) => 0.066 + 0.058 * sstep(-0.152, 0.0, z) - 0.022 * sstep(0.04, 0.14, z);
const vampR = (z) => mix(0.024, 0.038, sstep(-0.14, -0.03, z));
const randTop = (z) => soleH(z) + 0.02 + 0.012 * sstep(-0.08, -0.13, z) + 0.016 * sstep(0.085, 0.14, z);
const toeCapZ = (x) => -0.122 + 9 * (x + 0.005) * (x + 0.005);
const SHAFT_ZS = 1.2, CUFF_ZS = 1.16;
const bootShaft = makeRC([0, 0.065, 0.064 / SHAFT_ZS], [0, 0.30, 0.040 / SHAFT_ZS], 0.041, 0.044);
// Trouser cuff: a flared hem over the boot top. It closes in toward the ankle joint (BOOT.ankle
// + 0.06 up, where the rig hangs the shin), so the end of the shin swallows its top at any lean.
const CUFF_TOP = 0.19;
const bootCuff = makeRC([0, 0.105, 0.058 / CUFF_ZS], [0, CUFF_TOP, 0.047 / CUFF_ZS], 0.0605, 0.029);
const cuffHem = (x, z) => 0.112 + 0.02 * sstep(0.035, -0.04, z - 0.058) + 0.0025 * Math.sin(x * 83 + 1.1) * Math.cos(z * 61 + 0.4);
const cuffFold = (x, y, z) => (vnoise(x * 36 + 2, y * 8, z * 36 + 5) - 0.5) * 1.4 + (vnoise(x * 80 + y * 40, y * 30, z * 80) - 0.5) * 0.6;
function cuffD(x, y, z) {
  const rc = rcd(bootCuff, x, y, z / CUFF_ZS), yh = cuffHem(x, z);
  let a = rc - 0.004 * sstep(0.035, 0, y - yh);                       // the hem bells out
  if (rc < 0.016 && rc > -0.016) a -= 0.0032 * cuffFold(x, y, z);
  const b = yh - y, r = 0.0035;
  return Math.min(Math.max(a + r, b + r), 0) + Math.hypot(Math.max(a + r, 0), Math.max(b + r, 0)) - r;
}

// o: [sole, upper, rand zone (< 0 inside), footprint distance, lace cover weight, yy]
function bootParts(x, y, z, o) {
  const d2 = footprint(x, z), yy = y - soleLift(z);
  // sole unit: thicker under the heel
  const h = soleH(z), sx = d2 + 0.0025, sY = Math.abs(yy - h * 0.5) - h * 0.5 + 0.0025;
  const dSole = Math.hypot(Math.max(sx, 0), Math.max(sY, 0)) + Math.min(Math.max(sx, sY), 0) - 0.0025;
  // vamp: the foot dome, set in from the sole edge so the welt shows, crowned across
  const rt = vampR(z), qx = d2 + upperInset(z) + rt, qy = yy - (vampH(z) - rt) + 1.5 * (x + 0.004) * (x + 0.004);
  const dVamp = Math.max(Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - rt, 0.008 - yy);
  const dShaft = Math.max(rcd(bootShaft, x, y, z / SHAFT_ZS), y - 0.15);
  const capZ = toeCapZ(x);
  const lace = sstep(0.018, 0.013, Math.abs(x + 0.003)) * sstep(0.004, 0.014, z - capZ) * sstep(0.06, 0.03, z);
  o[0] = dSole; o[1] = smin(dVamp, dShaft, 0.03) - 0.002 * lace;
  o[2] = Math.min(yy - randTop(z), z - capZ); o[3] = d2; o[4] = lace; o[5] = yy;
}
const bo = [0, 0, 0, 0, 0, 0];
// Rubber rand and toe cap: the lower upper, 2 mm proud.
const withRand = (up, zone) => smin(up, Math.max(up - 0.002, zone), 0.0015);
// The boot alone (no snow, no cuff): what the straps lie on.
function bootCore(x, y, z) {
  bootParts(x, y, z, bo);
  return Math.min(withRand(bo[1], bo[2]), bo[0]);
}
// Snow: packed into the welt corner here and there, and stuck on in patches low on the boot.
const weltSnow = (x, z) => sstep(0.5, 0.66, vnoise(x * 34 + 1.3, 3.3, z * 34 + 8.1) + 0.12 * sstep(-0.07, -0.14, z));
// Height of the snow bead in the corner between upper and welt (nothing on the sole's side wall).
function weltBead(up, dSole, x, z, yy) {
  const h = soleH(z);
  if (yy < h - 0.006 || Math.abs(up - dSole) > 0.015) return 0;
  return (Math.min(up, dSole) - smin(up, dSole, 0.003 + 0.012 * weltSnow(x, z))) * sstep(h - 0.006, h - 0.001, yy);
}
function patchSnow(x, y, z, yy) {
  if (yy > 0.125 || yy < 0.004) return 0;
  const n = 0.45 * vnoise(x * 46 + 3.1, y * 46 + 7.7, z * 46 + 1.3) + 0.35 * vnoise(x * 97 + 1.2, y * 97 + 4.5, z * 97) + 0.2 * vnoise(x * 190, y * 190 + 2, z * 190);
  const thr = 0.67 - 0.05 * sstep(0.09, 0.03, yy) - 0.05 * sstep(-0.07, -0.14, z);
  return sstep(thr, thr + 0.05, n) * sstep(0.125, 0.09, yy) * sstep(0.004, 0.012, yy);
}
function bootSDF(x, y, z) {
  bootParts(x, y, z, bo);
  const dSole = bo[0], yy = bo[5], up = withRand(bo[1], bo[2]);
  let d = Math.min(up, dSole);
  if (d < 0.016 && d > -0.016 && yy < 0.14) d -= weltBead(up, dSole, x, z, yy) + 0.003 * patchSnow(x, y, z, yy);
  d = Math.min(d, cuffD(x, y, z));
  return d;
}
function bootPaint(x, y, z, nx, ny, nz, o) {
  bootParts(x, y, z, bo);
  const dSole = bo[0], zone = bo[2], lace = bo[4], yy = bo[5], up = withRand(bo[1], bo[2]);
  const body = Math.min(up, dSole), dc = cuffD(x, y, z);
  const n1 = fbm(x * 45, y * 45, z * 45) - 0.5, n2 = fbm(x * 210, y * 210 + 5, z * 210) - 0.5;
  let r, g, b, rough;
  if (dc < body + 0.001) {
    // trouser cuff: dark grey softshell, folds lighter on the ridges, a stitched hem
    const k = (1 + cuffFold(x, y, z) * 0.22 + n2 * 0.25) * (1 - 0.2 * sstep(0.012, 0.008, y - cuffHem(x, z))) * (ny < -0.35 ? 0.3 : 1);
    r = 0.112 * k; g = 0.112 * k; b = 0.118 * k; rough = 0.86;
  } else if (dSole < up + 0.0006) {
    // black outsole, grey midsole, black welt on top
    const h = soleH(z), mid = sstep(0.010, 0.012, yy) * sstep(h - 0.002, h - 0.004, yy);
    const c = mix(0.03, 0.085, mid) * (1 + n1 * 0.3);
    r = c; g = c; b = c * 1.05; rough = 0.9;
  } else {
    const scuff = sstep(0.5, 0.72, fbm(x * 95 + 9, y * 60, z * 95 + 2));
    let c = 0.078 * (1 + n1 * 0.3 + n2 * 0.3), warm = 1;                        // leather upper, dark red-brown
    rough = 0.84;
    c = mix(c, 0.055, lace); rough = mix(rough, 0.5, lace); warm = 1 - lace;   // lace cover
    const wRand = sstep(0.0015, -0.0015, zone);
    c = mix(c, 0.042 * (1 + n1 * 0.3) + 0.06 * scuff, wRand); rough = mix(rough, 0.6, wRand); warm *= 1 - wRand;
    const wCap = sstep(0.002, -0.005, z - toeCapZ(x)) * sstep(soleH(z) + 0.004, soleH(z) + 0.012, yy);
    c = mix(c, 0.075 * (1 + n1 * 0.3) + 0.11 * scuff, wCap); rough = mix(rough, 0.72, wCap);   // scuffed toe cap
    r = c * (1 + 0.38 * warm); g = c; b = c * (1 - 0.24 * warm);
  }
  if (dc >= body + 0.001 && yy < 0.14) {
    // dusting on what faces up, thicker toward the toe
    const dust = sstep(0.5, 0.8, fbm(x * 150 + 5, y * 150, z * 150 + 3)) * sstep(0.25, 0.85, ny) * (0.1 + 0.3 * sstep(-0.05, -0.13, z));
    const sn = Math.max(sstep(0.0011, 0.002, weltBead(up, dSole, x, z, yy)), sstep(0.2, 0.5, patchSnow(x, y, z, yy)) * sstep(-0.5, 0.1, ny), dust);
    const k = 1 + n2 * 0.1;
    r = mix(r, BOOT_SNOW[0] * k, sn); g = mix(g, BOOT_SNOW[1] * k, sn); b = mix(b, BOOT_SNOW[2] * k, sn); rough = mix(rough, 0.93, sn);
  }
  const cav = 1 - clamp(bootSDF(x + nx * 0.008, y + ny * 0.008, z + nz * 0.008) / 0.008, 0, 1);
  const k = 1 - 0.45 * cav;
  o[0] = r * k; o[1] = g * k; o[2] = b * k; o[3] = rough; o[4] = 0;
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
// Round wire along a polyline (n-gon section); closed makes a ring.
function wire(soup, pts, r, n = 6, closed = false) {
  const m = pts.length, rings = [];
  for (let i = 0; i < m; i++) {
    const a = pts[closed ? (i + m - 1) % m : Math.max(i - 1, 0)], b = pts[closed ? (i + 1) % m : Math.min(i + 1, m - 1)];
    const t = norm3([b[0] - a[0], b[1] - a[1], b[2] - a[2]]);
    const ref = Math.abs(t[0]) < 0.8 ? [1, 0, 0] : [0, 1, 0], k = ref[0] * t[0] + ref[1] * t[1] + ref[2] * t[2];
    const u = norm3([ref[0] - t[0] * k, ref[1] - t[1] * k, ref[2] - t[2] * k]);
    const v = [t[1] * u[2] - t[2] * u[1], t[2] * u[0] - t[0] * u[2], t[0] * u[1] - t[1] * u[0]];
    const ring = [];
    for (let j = 0; j < n; j++) {
      const an = 2 * Math.PI * j / n, c = Math.cos(an) * r, s = Math.sin(an) * r;
      ring.push([pts[i][0] + u[0] * c + v[0] * s, pts[i][1] + u[1] * c + v[1] * s, pts[i][2] + u[2] * c + v[2] * s]);
    }
    rings.push(ring);
  }
  soup.loft(rings, { closeLoop: closed });
}
// Lump of snow: a noisy ellipsoid.
function snowClump(soup, c, r, seed, nu = 9, nv = 6) {
  const P = (j, i) => {
    const a = Math.PI * j / nv, b = 2 * Math.PI * i / nu, dx = Math.sin(a) * Math.cos(b), dy = Math.cos(a), dz = Math.sin(a) * Math.sin(b);
    const k = 0.7 + 0.6 * vnoise(dx * 1.9 + seed, dy * 1.9 + seed * 0.37, dz * 1.9 - seed);
    return [c[0] + r[0] * k * dx, c[1] + r[1] * k * dy, c[2] + r[2] * k * dz];
  };
  const top = P(0, 0), bot = P(nv, 0);
  for (let i = 0; i < nu; i++) {
    const i1 = (i + 1) % nu;
    soup.tri(top, P(1, i1), P(1, i));
    for (let j = 1; j < nv - 1; j++) soup.quad(P(j, i), P(j, i1), P(j + 1, i1), P(j + 1, i));
    soup.tri(bot, P(nv - 1, i), P(nv - 1, i1));
  }
}

function strapPaint(x, y, z, nx, ny, nz, o) {
  const n = fbm(x * 400, y * 400, z * 400) - 0.5, dirt = fbm(x * 30 + 4, y * 30, z * 30 + 9) - 0.5;
  const k = (1 + n * 0.3) * (1 + dirt * 0.5);
  o[0] = BOOT_STRAP[0] * k; o[1] = BOOT_STRAP[1] * k; o[2] = BOOT_STRAP[2] * k; o[3] = 0.62 + n * 0.1; o[4] = 0;
}
function bootSnowPaint(x, y, z, nx, ny, nz, o) {
  const k = 1 + (fbm(x * 160, y * 160, z * 160) - 0.5) * 0.14;
  o[0] = BOOT_SNOW[0] * k; o[1] = BOOT_SNOW[1] * k; o[2] = BOOT_SNOW[2] * k; o[3] = 0.93; o[4] = 0;
}

let bootCache = null;
function buildRightBootParts() {
  const parts = [];
  parts.push(meshSDF(bootSDF, [-0.074, -0.006, -0.166], [0.074, 0.24, 0.166], 0.004, bootPaint));

  // ── crampon: two steel frames 4.5 mm proud of the sole edge, joined by a bar under the arch ──
  const frameY = soleLift, PROUD = 0.0045;
  const frame = (z0, z1, zc) => {
    const outer = (x, z) => Math.max(footprint(x, z) - PROUD, z0 - z, z - z1);
    const inner = (x, z) => Math.max(footprint(x, z) + 0.0105, z0 + 0.013 - z, z - z1 + 0.013);
    const N = 56, po = traceOutline(outer, 0, zc, N), pi = traceOutline(inner, 0, zc, N), rings = [];
    for (let i = 0; i < N; i++) {
      const yo = frameY(po[i][1]), yi = frameY(pi[i][1]);
      rings.push([[po[i][0], yo + 0.0014, po[i][1]], [po[i][0], yo - 0.0036, po[i][1]], [pi[i][0], yi - 0.0036, pi[i][1]], [pi[i][0], yi + 0.0014, pi[i][1]]]);
    }
    const s = new Soup();
    s.loft(rings, { closeLoop: true });
    parts.push(s.build(steelPaint, 40));
  };
  frame(-0.175, -0.024, -0.086);
  frame(0.058, 0.175, 0.105);
  { const s = new Soup(); s.box(0, -0.0012, 0.018, 0.0085, 0.0022, 0.047); parts.push(s.build(steelPaint, 40)); }

  // x of the outline `off` outside the sole edge, and the outward direction there
  const edgeX = (z, sg, off) => {
    let lo = 0, hi = 0.09;
    for (let it = 0; it < 24; it++) { const m = (lo + hi) * 0.5; if (footprint(sg * m, z) < off) lo = m; else hi = m; }
    return sg * lo;
  };
  const outN = (x, z) => norm3([footprint(x + 0.001, z) - footprint(x - 0.001, z), 0, footprint(x, z + 0.001) - footprint(x, z - 0.001)]);
  // anti-balling plate lip, yellow, wrapped round the outside of the rails
  const lipPaint = (x, y, z, nx, ny, nz, o) => {
    const k = 1 + (fbm(x * 90, y * 90, z * 90) - 0.5) * 0.5;
    o[0] = 0.40 * k; o[1] = 0.34 * k; o[2] = 0.07 * k; o[3] = 0.6; o[4] = 0;
  };
  const lip = (z0, z1, sg) => {
    const s = new Soup(), rings = [], n = 14;
    for (let i = 0; i <= n; i++) {
      const z = mix(z0, z1, i / n), xi = edgeX(z, sg, PROUD - 0.0006), xo = edgeX(z, sg, PROUD + 0.0045), y = frameY(z);
      rings.push([[xi, y + 0.0006, z], [xo, y + 0.0002, z], [xo, y - 0.0048, z], [xi, y - 0.0048, z]]);
    }
    s.loft(rings);
    parts.push(s.build(lipPaint, 40));
  };
  // ten points, splayed outward so they show round the outline from above
  const tips = [];
  const point = (z, sg, rake, flare, len) => {
    const x = edgeX(z, sg, PROUD), n = outN(x, z), t = [-n[2], 0, n[0]];
    const y0 = frameY(z) - 0.001, hl = 0.0078, ht = 0.0014, cx = x - n[0] * ht, cz = z - n[2] * ht;
    const apex = [x + n[0] * flare, y0 - len, z + n[2] * flare + rake];
    const base = [[-ht, -hl], [ht, -hl], [ht, hl], [-ht, hl]].map(([a, b]) => [cx + n[0] * a + t[0] * b, y0, cz + n[2] * a + t[2] * b]);
    const mid = base.map((q) => [mix(q[0], apex[0], 0.86), mix(q[1], apex[1], 0.86), mix(q[2], apex[2], 0.86)]);
    const s = new Soup();
    s.loft([base, mid, [apex, apex, apex, apex]], { capEnd: false });
    parts.push(s.build(steelPaint, 30));
    tips.push([[x, y0, z], apex]);
  };
  for (const sg of [-1, 1]) {
    point(-0.120, sg, -0.017, 0.012, 0.027); point(-0.078, sg, 0, 0.0095, 0.029); point(-0.034, sg, 0.002, 0.0085, 0.029);
    point(0.072, sg, 0, 0.0085, 0.029); point(0.134, sg, 0.012, 0.0085, 0.029);
    lip(-0.128, -0.028, sg); lip(0.064, 0.14, sg);
  }
  // two horizontal front points, well clear of the toe
  const fronts = [];
  for (const sg of [-1, 1]) {
    const xc = -0.006 + sg * 0.0185, s = new Soup(), hw = 0.0078;
    const zb = -0.147, yb = frameY(zb) - 0.0012, tip = [xc + sg * 0.0025, -0.005, -0.194];
    const ring = (z, w, y) => [[xc - w, y + 0.0016, z], [xc + w, y + 0.0016, z], [xc + w, y - 0.0022, z], [xc - w, y - 0.0022, z]];
    s.loft([ring(zb, hw, yb), ring(-0.160, hw * 0.9, mix(yb, tip[1], 0.25)), ring(-0.176, hw * 0.6, mix(yb, tip[1], 0.6)), [tip, tip, tip, tip]], { capEnd: false });
    parts.push(s.build(steelPaint, 30));
    fronts.push([xc, mix(yb, tip[1], 0.3), -0.163]);
  }
  // posts on the rails that carry the toe bail and the heel bail
  const post = (z, sg, h) => {
    const x = edgeX(z, sg, PROUD), y = frameY(z), s = new Soup();
    s.box(x - sg * 0.0013, y + h * 0.5 - 0.002, z, 0.0013, h * 0.5, 0.0065);
    parts.push(s.build(steelPaint, 40));
    return [x - sg * 0.0026, y + h - 0.006, z];
  };
  const toePost = [post(-0.098, -1, 0.024), post(-0.098, 1, 0.024)], heelPost = [post(0.098, -1, 0.034), post(0.098, 1, 0.034)];
  // wire toe bail: up from the front posts and round the toe on top of the welt
  let bailFront;
  {
    const s = new Soup(), pts = [], f = (x, z) => footprint(x, z) + upperInset(z) - 0.0032, N = 20;
    for (let i = 0; i <= N; i++) {
      const a = mix(-1.75, 1.75, i / N), dx = Math.sin(a), dz = -Math.cos(a);
      let lo = 0, hi = 0.08;
      for (let it = 0; it < 22; it++) { const m = (lo + hi) * 0.5; if (f(-0.007 + dx * m, -0.112 + dz * m) < 0) lo = m; else hi = m; }
      const x = -0.007 + dx * lo, z = -0.112 + dz * lo;
      pts.push([x, soleLift(z) + soleH(z) + 0.0024, z]);
    }
    bailFront = pts[N / 2];
    wire(s, [toePost[0], ...pts, toePost[1]], 0.002, 6);
    parts.push(s.build(steelPaint, 50));
    // the loop at the front of the bail the strap runs through
    const c = [bailFront[0], bailFront[1] + 0.008, bailFront[2] + 0.001], ring = [], w = new Soup();
    for (let i = 0; i < 10; i++) { const a = 2 * Math.PI * i / 10; ring.push([c[0] + Math.cos(a) * 0.0095, c[1] + Math.sin(a) * 0.0065, c[2] + Math.sin(a) * 0.002]); }
    wire(w, ring, 0.0013, 5, true);
    parts.push(w.build(steelPaint, 50));
  }

  // ── binding: orange-red webbing over the boot itself ──
  const up = bootCore;
  // safety strap: from the loop on the toe bail back over the toe and along the instep, one run
  // to each side of the ankle
  for (const sg of [-1, 1]) {
    const s = new Soup(), g = [];
    for (let i = 0; i <= 24; i++) {
      const t = i / 24, lean = 0.12 + 1.05 * Math.pow(t, 1.6), fwd = -2.2 * Math.pow(1 - t, 4);
      g.push(castToSurface(up, [-0.006 * (1 - t), 0.035 + 0.03 * t, mix(-0.122, 0.05, t)], norm3([sg * lean, 1, fwd]), 0.3));
    }
    ribbon(s, up, g, norm3([1, 0, sg * 0.25]), 0.013, sg < 0 ? 0.0022 : 0.0032, false);
    parts.push(s.build(strapPaint, 40));
  }
  // ankle strap: from the heel lever round the front of the ankle, under the cuff
  {
    const s = new Soup(), sl = 0.3, e1 = [1, 0, 0], e2 = norm3([0, -sl, 1]);
    const g = planarGuides(up, [0, 0.105, 0.058], e1, e2, 0, 2 * Math.PI, 40);
    ribbon(s, up, g, [0, 1, sl], 0.018, 0.0028, true);
    parts.push(s.build(strapPaint, 40));
  }
  // heel lever hugging the heel, with its steel bail down to the rear posts
  {
    const s = new Soup(), g = [];
    for (let i = 0; i <= 8; i++) { const y = mix(0.036, 0.102, i / 8); g.push(castToSurface(up, [0, y, 0.06], [0, 0, 1], 0.3)); }
    ribbon(s, up, g, [1, 0, 0], 0.026, 0.008, false);
    parts.push(s.build((x, y, z, nx, ny, nz, o) => { strapPaint(x, y, z, nx, ny, nz, o); o[0] *= 0.8; o[1] *= 0.8; o[2] *= 0.8; o[3] = 0.4; }, 40));
    const heel = castToSurface(up, [0, 0.044, 0.06], [0, 0, 1], 0.3), zb = heel[2] + 0.006;
    for (const sg of [-1, 1]) {
      const b = new Soup();
      wire(b, [heelPost[sg < 0 ? 0 : 1], [sg * 0.031, 0.038, 0.13], [sg * 0.0145, 0.044, zb]], 0.0017, 6);
      parts.push(b.build(steelPaint, 50));
    }
    const b = new Soup();
    rod(b, [-0.0145, 0.044, zb], [0.0145, 0.044, zb], 0.0017, 6);
    parts.push(b.build(steelPaint, 50));
  }
  // buckle on the outside of the ankle strap
  {
    const c = castToSurface(up, [0, 0.108, 0.05], norm3([1, 0.05, -0.25]), 0.3), s = new Soup();
    s.box(c[0] + 0.0035, c[1], c[2], 0.0028, 0.011, 0.009);
    parts.push(s.build(flatPaint([0.3, 0.3, 0.31], 0.4, 1), 40));
  }
  // pale tab on the front of the cuff
  {
    const s = new Soup(), g = [];
    for (let i = 0; i <= 6; i++) g.push(castToSurface(cuffD, [mix(-0.013, 0.013, i / 6) - 0.004, 0.143, 0.05], [0, 0, -1], 0.3));
    ribbon(s, cuffD, g, [0, 1, 0], 0.01, 0.0012, false);
    parts.push(s.build(flatPaint([0.30, 0.27, 0.2], 0.7, 0), 40));
  }

  // ── snow carried on the crampon ──
  {
    const s = new Soup();
    let seed = 1;
    const lump = (c, r) => snowClump(s, c, r, seed++ * 3.71);
    tips.forEach(([root, apex], i) => {
      const h = hash3(i, 7, 3), k = 0.1 + 0.3 * hash3(i, 2, 9), q = 0.0035 + 0.004 * h;
      if (h > 0.3) lump([mix(root[0], apex[0], k), root[1] - 0.001, mix(root[2], apex[2], k)], [q, q * 0.7, q * 1.3]);
      if (h < 0.55) lump([root[0], root[1] + 0.002, root[2] + (h - 0.3) * 0.08], [0.004, 0.003, 0.012 + 0.012 * h]);   // smear along the rail
    });
    lump([fronts[0][0], fronts[0][1] + 0.002, fronts[0][2] + 0.008], [0.006, 0.0035, 0.011]);
    lump([-0.012, frameY(-0.156) + 0.003, -0.157], [0.011, 0.004, 0.005]);      // between the front points
    parts.push(s.build(bootSnowPaint, 70));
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
// Closed tapered capsule along +Y: radius r0 at the origin, r1 at (0, length, 0), hemispherical
// caps beyond both ends. opts: { wrinkle (m), band: { from, to, color }, radialSegments,
// lengthSegments }.
export function buildLimb(length, r0, r1, colorLinear, rough, opts = {}) {
  const wr = opts.wrinkle || 0, band = opts.band || null;
  const NR = opts.radialSegments || (wr ? 28 : 16);
  const NL = opts.lengthSegments || (wr ? clamp(Math.round(length / 0.008), 12, 56) : 10);
  const NC = 5;
  const seed = (length * 131.7 + r0 * 977.3 + r1 * 311.9) % 17;
  const disp = (th, s) => {
    if (!wr || s <= 0 || s >= 1) return 0;
    const y = s * length, c = Math.cos(th), sn = Math.sin(th);
    const a = vnoise(c * 0.9 + 5 + seed, y / 0.034, sn * 0.9 + 2);
    const b = vnoise(c * 1.7 + 1 + seed, y / 0.015 + th * 0.6, sn * 1.7 + 7);
    const w = (1 - Math.abs(2 * a - 1)) * 1.5 - 0.75 + (b - 0.5) * 0.7;
    return wr * w * sstep(0, 0.07, s) * sstep(1, 0.93, s);
  };
  const P = (th, s) => {
    let y, r;
    if (s < 0) { const a = -s * Math.PI / 2; y = -r0 * Math.sin(a); r = r0 * Math.cos(a); }
    else if (s > 1) { const a = (s - 1) * Math.PI / 2; y = length + r1 * Math.sin(a); r = r1 * Math.cos(a); }
    else { y = s * length; r = mix(r0, r1, s) + disp(th, s); }
    return [r * Math.cos(th), y, r * Math.sin(th)];
  };
  // rows: [s, colour sample s]
  const rows = [];
  for (let i = 0; i < NC; i++) rows.push([-1 + i / NC, 0]);
  const body = [];
  for (let j = 0; j <= NL; j++) body.push([j / NL, j / NL]);
  if (band) {
    for (const e of [band.from, band.to]) {
      if (e <= 0 || e >= 1) continue;
      for (let q = body.length - 1; q >= 0; q--) if (Math.abs(body[q][0] - e) < 0.35 / NL) body.splice(q, 1);
      body.push([e, e - 1e-4], [e, e + 1e-4]);
    }
    body.sort((p, q) => (p[0] - q[0]) || (p[1] - q[1]));
  }
  rows.push(...body);
  for (let i = 1; i <= NC; i++) rows.push([1 + i / NC, 1]);
  const nRows = rows.length, nv = nRows * (NR + 1);
  const pos = new Float32Array(nv * 3), nrm = new Float32Array(nv * 3), col = new Float32Array(nv * 3), pbr = new Float32Array(nv * 2);
  const idx = [];
  const es = 1e-3, et = 1e-3;
  for (let j = 0; j < nRows; j++) {
    const [s, sc] = rows[j];
    const inBand = band && sc > band.from && sc < band.to;
    const base = inBand ? band.color : colorLinear;
    for (let i = 0; i <= NR; i++) {
      const th = 2 * Math.PI * (i % NR) / NR, o = j * (NR + 1) + i, p = P(th, s);
      pos[o * 3] = p[0]; pos[o * 3 + 1] = p[1]; pos[o * 3 + 2] = p[2];
      let n;
      if (s <= -1 + 1e-9) n = [0, -1, 0];
      else if (s >= 2 - 1e-9) n = [0, 1, 0];
      else {
        const a = P(th, Math.max(-1, s - es)), b = P(th, Math.min(2, s + es)), c = P(th - et, s), d = P(th + et, s);
        const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2], vx = d[0] - c[0], vy = d[1] - c[1], vz = d[2] - c[2];
        n = norm3([uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx]);
      }
      nrm[o * 3] = n[0]; nrm[o * 3 + 1] = n[1]; nrm[o * 3 + 2] = n[2];
      const w = wr ? disp(th, clamp(s, 0, 1)) / wr : 0;
      const fine = wr ? (vnoise(p[0] * 300, p[1] * 300, p[2] * 300) - 0.5) * 0.08 : 0;
      const k = 1 + w * 0.16 + fine;
      col[o * 3] = base[0] * k; col[o * 3 + 1] = base[1] * k; col[o * 3 + 2] = base[2] * k;
      pbr[o * 2] = rough; pbr[o * 2 + 1] = 0;
    }
  }
  for (let j = 0; j < nRows - 1; j++) {
    if (rows[j][0] === rows[j + 1][0]) continue;          // doubled band ring: no surface between
    for (let i = 0; i < NR; i++) {
      const a = j * (NR + 1) + i, b = a + 1, c = a + NR + 1, d = c + 1;
      if (j > 0) idx.push(a, c, b);
      if (j < nRows - 2) idx.push(b, c, d);
    }
  }
  // outward check on one body vertex (normal is derivative-based, so make sure it points out)
  const probe = (NC + 1) * (NR + 1);
  if (nrm[probe * 3] * pos[probe * 3] + nrm[probe * 3 + 2] * pos[probe * 3 + 2] < 0) for (let i = 0; i < nrm.length; i++) nrm[i] = -nrm[i];
  nrm[1] = -1;
  return combineParts([{ pos, nrm, col, pbr, idx }]);
}

// ═════════════════════════════════════════════════════ TORSO & HEAD ════
const JACKET = [0.85, 0.22, 0.03];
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
  return combineParts([meshSDF(sdf, [-0.21, -0.13, -0.15], [0.21, 0.57, 0.24], 0.011, paint)]);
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
