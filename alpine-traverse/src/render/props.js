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
// The gripping glove is carved around the head (axeClearance, below). Within HEAD_KEEP of the
// shaft axis the head's outline, top line and thickness are that contract: the formulas of the
// gripped part are frozen there, and the pick and the adze take their own shape outside it.
const HEAD_KEEP = 0.05;
const PICK_LEN = 0.146;                         // shaft axis → pick tip: a short, curved pick
const PICK_L0 = 0.17, PICK_DROOP = 0.052;       // top-line curve of the gripped part
const PICK_CURVE = 2.7;                         // how fast the top line bends down past the hand (1/m)
const GRIP_Y0 = 0.200, GRIP_Y1 = 0.262;         // rubber grip band, low on the shaft
const FERRULE_Y0 = 0.074, FERRULE_Y1 = 0.098;   // steel sleeve that holds the spike

const STEEL = [0.40, 0.39, 0.385];
const TEAL = [0.045, 0.215, 0.180];
const ALU = [0.74, 0.75, 0.74];
const INK = [0.012, 0.014, 0.016];

// Plain dull steel, scratched and a little tarnished (crampons and other small hardware).
function steelPaint(x, y, z, nx, ny, nz, o) {
  const n = fbm(x * 70, y * 70, z * 70) - 0.5, s = fbm(x * 9 + 3, y * 260, z * 9) - 0.5;
  const g = 1 + n * 0.30 + s * 0.08;
  o[0] = STEEL[0] * g; o[1] = STEEL[1] * g; o[2] = STEEL[2] * g; o[3] = 0.52 + n * 0.16; o[4] = 0.9;
}

// ── worn, brushed tool steel ─────────────────────────────────────────────
// Albedo sits well below white and a little warm, so the head takes its colour from the low sun
// and the sky instead of reading as white plastic; bright values are kept for worn edges, the
// ground bevels and scratches.
const STEEL_BODY = [0.54, 0.50, 0.43], STEEL_WORN = [0.93, 0.89, 0.81], STEEL_GRIME = [0.16, 0.135, 0.11];
// The head is dark forged steel, duller than the bright hardware: its faces take a fraction of the
// body tone, the worn edges and scratches come up less bright, and the finish is a little rougher.
const HEAD_TONE = 0.45, HEAD_WORN = 0.60, HEAD_ROUGH = 0.10;
// The cut edge walls of the plate are not polished: a thin warm oxide sits on them.
const STEEL_OXIDE = [0.80, 0.58, 0.40];
function oxidise(o, k, level) {
  for (let i = 0; i < 3; i++) o[i] = mix(o[i], STEEL_OXIDE[i] * level, k);
  o[3] = mix(o[3], 0.55, k);
}

// Sparse straight scratches, mostly along u (metres). Returns 0..1.
function scratches(u, v, seed) {
  let s = 0;
  for (let f = 0; f < 3; f++) {
    const ang = (f - 1) * 0.16 + (hash3(f, 7, seed) - 0.5) * 0.12, c = Math.cos(ang), sn = Math.sin(ang);
    const a = u * c + v * sn, b = -u * sn + v * c;
    const pitch = 0.0046 + 0.0017 * f, id = Math.floor(b / pitch), fr = b / pitch - id;
    const h1 = hash3(id, f * 17 + 3, seed);
    if (h1 > 0.42) continue;
    const h2 = hash3(id, f * 17 + 5, seed), h3 = hash3(id, f * 17 + 9, seed);
    const a0 = (h2 - 0.5) * 0.36, len = 0.018 + 0.10 * h3;
    const along = sstep(0, 0.005, a - a0) * sstep(0, 0.005, a0 + len - a);
    const w = Math.abs(fr - 0.5) * pitch;
    s = Math.max(s, along * sstep(0.0012, 0.00025, w) * (0.45 + 0.55 * h3));
  }
  return s;
}

// u along the brushing direction, v across it, w a third coordinate that separates faces.
// edge 0..1 = polished by wear, grime 0..1 = dirt and oxide in recesses, tone scales the body,
// worn scales how bright the polished edges and scratches come up.
function wornSteel(u, v, w, seed, edge, grime, tone, o, worn = 1) {
  const streak = vnoise(u * 16 + seed * 3.7, v * 430 + seed * 1.3, w * 40 + seed) - 0.5;
  const fine = vnoise(u * 90 + 5.1, v * 900 + seed * 9.1, w * 200) - 0.5;
  const cloud = fbm(u * 22 + seed * 2.3, v * 58 + 7.7, w * 30 + 1.9) - 0.5;
  const sc = scratches(u, v, seed);
  const stain = sstep(0.10, 0.30, cloud) * 0.42 + grime;
  let k = tone * (1 + streak * 0.36 + fine * 0.14 + cloud * 0.26);
  k *= 1 - 0.55 * clamp(stain, 0, 1);
  const bright = clamp(edge + sc * 0.75, 0, 1) * Math.min(1, worn * 1.3);
  for (let i = 0; i < 3; i++) o[i] = mix(mix(STEEL_BODY[i] * k, STEEL_GRIME[i], clamp(stain, 0, 1) * 0.5), STEEL_WORN[i] * worn * (0.86 + streak * 0.2), bright);
  o[3] = clamp(0.46 + streak * 0.16 + cloud * 0.10 + stain * 0.22 - bright * 0.22, 0.2, 0.8);
  o[4] = 1 - 0.35 * clamp(stain, 0, 1);
}

// ── head plate: socket, pick ─────────────────────────────────────────────
const PICK_Y5 = AXE_L - PICK_DROOP * Math.pow(HEAD_KEEP / PICK_L0, 1.8);
const PICK_M5 = 1.8 * PICK_DROOP / PICK_L0 * Math.pow(HEAD_KEEP / PICK_L0, 0.8);
function pickTopY(z) {
  if (z >= 0) return AXE_L;
  if (z >= -HEAD_KEEP) return AXE_L - PICK_DROOP * Math.pow(Math.min(1, -z / PICK_L0), 1.8);
  const d = -z - HEAD_KEEP;                     // beyond the hand the curve tightens toward the point
  return PICK_Y5 - PICK_M5 * d - PICK_CURVE * d * d;
}
const pickDepth0 = (t) => Math.min(0.031 - 0.018 * sstep(0.05, 0.95, t), (1 - t) * PICK_L0 * 0.45 + 0.0004);
const PICK_D5 = pickDepth0(HEAD_KEEP / PICK_L0), PICK_DM5 = (pickDepth0((HEAD_KEEP - 1e-5) / PICK_L0) - PICK_D5) / 1e-5;
const PICK_DEEP = 0.0205;
// Depth of the blade below its top line (to the tooth tips), s = distance from the shaft axis.
// Past the hand the blade slims to PICK_DEEP, then closes quickly to a blunt point.
function pickDepthAt(s) {
  if (s <= HEAD_KEEP) return pickDepth0(s / PICK_L0);
  const e = s - HEAD_KEEP, tau = 0.012, dip = PICK_DM5 * tau;
  const blade = PICK_D5 - dip * (1 - Math.exp(-e / tau)) + (PICK_DEEP - PICK_D5 + dip) * sstep(0, 0.032, e);
  return smin(blade, (PICK_LEN - s) * 0.80 + 0.0012, 0.006);
}
function pickDepth(t) { return pickDepthAt(t * PICK_LEN); }
const headHalfT0 = (z) => (z > -0.015 ? 0.0045 : mix(0.0042, 0.0015, Math.pow(clamp((-z - 0.015) / 0.155, 0, 1), 0.9)));
const HEAD_T5 = headHalfT0(-HEAD_KEEP);
function headHalfT(z) {
  if (z >= -HEAD_KEEP) return headHalfT0(z);
  // the forged head steps down to a 4 mm blade just past the hand
  return mix(HEAD_T5, 0.0023, sstep(HEAD_KEEP, 0.080, -z)) * (1 - 0.30 * sstep(PICK_LEN - 0.04, PICK_LEN, -z));
}

// Teeth: coarse saw notches cut up into the underside from the hand to the point; ramps face the tip,
// steep faces look back at the shaft.
const TOOTH_S0 = 0.0535, TOOTH_S1 = PICK_LEN - 0.0085, TOOTH_N = 10, TOOTH_PITCH = (TOOTH_S1 - TOOTH_S0) / TOOTH_N, TOOTH_STEEP = 0.24;
function toothDepth(s) {
  if (s < TOOTH_S0 - 1e-9 || s > TOOTH_S1 + 1e-9) return 0;
  return Math.min(mix(0.0062, 0.0052, (s - TOOTH_S0) / (TOOTH_S1 - TOOTH_S0)), 0.46 * pickDepthAt(s));
}
function toothCut(s) {
  const nd = toothDepth(s);
  if (nd <= 0) return 0;
  const q = (TOOTH_S1 - s) / TOOTH_PITCH, f = Math.max(q - Math.floor(q + 1e-7), 0);
  return nd * (f < TOOTH_STEEP ? f / TOOTH_STEEP : (1 - f) / (1 - TOOTH_STEEP));
}
const SOCKET = [[-0.021, pickTopY(-0.021) - pickDepthAt(0.021)], [-0.0185, 0.7145], [-0.0165, 0.709], [0.0165, 0.709], [0.0195, 0.716], [0.034, 0.7385]];
function headBottomY(z) {
  if (z <= -0.021) return pickTopY(z) - pickDepthAt(-z) + toothCut(-z);
  for (let i = 1; i < SOCKET.length; i++) if (z <= SOCKET[i][0]) return mix(SOCKET[i - 1][1], SOCKET[i][1], (z - SOCKET[i - 1][0]) / (SOCKET[i][0] - SOCKET[i - 1][0]));
  return SOCKET[SOCKET.length - 1][1];
}
// The lower half of the blade is ground thinner toward the teeth (a visible grind line).
const GRIND_W0 = 0.5;
function headHalfAt(z, y) {
  let h = headHalfT(z);
  if (z < -HEAD_KEEP) {
    const w = (pickTopY(z) - y) / pickDepthAt(-z);
    h *= 1 - 0.62 * sstep(HEAD_KEEP, 0.078, -z) * clamp((w - GRIND_W0) / (1 - GRIND_W0), 0, 1);
  }
  return h;
}

function fillSteps(marks, step) {
  marks = [...marks].sort((a, b) => a - b);
  const out = [marks[0]];
  for (let i = 1; i < marks.length; i++) {
    const a = out[out.length - 1], b = marks[i];
    if (b - a < 0.00035) continue;
    const st = typeof step === 'function' ? step((a + b) / 2) : step, n = Math.max(1, Math.ceil((b - a) / st - 1e-6));
    for (let k = 1; k <= n; k++) out.push(a + (b - a) * k / n);
  }
  return out;
}

// One structured sheet per side (columns along the pick, rows from the top line to the underside) so
// the faces carry enough vertices for the finish; a 0.6 mm chamfer and the edge wall run all round.
function buildHeadPlate(soup) {
  const C = 0.0006, marks = [0.034, 0.034 - C, 0.0195, 0.0165, -0.0165, -0.0185, -0.021, -PICK_LEN, -PICK_LEN + C];
  for (let k = 0; k <= TOOTH_N; k++) {
    const st = TOOTH_S1 - k * TOOTH_PITCH;
    marks.push(-st);
    if (k < TOOTH_N) marks.push(-(st - TOOTH_STEEP * TOOTH_PITCH));
  }
  const zs = fillSteps(marks, (z) => (z > -0.046 ? 0.0034 : 0.0021));
  const U1 = 8, U2 = 8, LW = 4, nc = zs.length, cols = [];
  for (let i = 0; i < nc; i++) {
    const z = zs[i], yT = pickTopY(z), yB = headBottomY(z), D = yT - yB, c = Math.min(C, 0.3 * D);
    const env = z < -0.021 ? pickDepthAt(-z) : D;
    const rootH = Math.min(Math.max(toothDepth(-z) + 0.0007, 0.0024), 0.6 * env);
    const yR = Math.max(yT - env + rootH, yB + c * 1.5), yG = Math.max(yT - GRIND_W0 * env, yR + (yT - c - yR) * 0.15);
    const ys = [yT];
    for (let k = 0; k <= U1; k++) ys.push(mix(yT - c, yG, k / U1));
    for (let k = 1; k <= U2; k++) ys.push(mix(yG, yR, k / U2));
    for (let k = 1; k <= LW; k++) ys.push(mix(yR, yB + c, k / LW));
    ys.push(yB);
    cols.push(ys);
  }
  const nr = cols[0].length;
  const P = (i, j, sd) => {
    const z = zs[i], y = cols[i][j], h = headHalfAt(z, y);
    const rim = i === 0 || i === nc - 1 || j === 0 || j === nr - 1;
    return [sd * (rim ? Math.max(h - C, h * 0.35) : h), y, z];
  };
  for (let i = 0; i < nc - 1; i++) for (let j = 0; j < nr - 1; j++) {
    soup.quad(P(i, j, 1), P(i + 1, j, 1), P(i + 1, j + 1, 1), P(i, j + 1, 1));
    soup.quad(P(i, j, -1), P(i, j + 1, -1), P(i + 1, j + 1, -1), P(i + 1, j, -1));
  }
  const loop = [];
  for (let i = 0; i < nc - 1; i++) loop.push([i, 0]);
  for (let j = 0; j < nr - 1; j++) loop.push([nc - 1, j]);
  for (let i = nc - 1; i > 0; i--) loop.push([i, nr - 1]);
  for (let j = nr - 1; j > 0; j--) loop.push([0, j]);
  for (let k = 0; k < loop.length; k++) {
    const a = loop[k], b = loop[(k + 1) % loop.length];
    soup.quad(P(a[0], a[1], 1), P(a[0], a[1], -1), P(b[0], b[1], -1), P(b[0], b[1], 1));
  }
}

const paintTmp = [0, 0, 0, 0, 0];
function headPaint(x, y, z, nx, ny, nz, o) {
  const s = -z, yT = pickTopY(z), yB = headBottomY(z), env = z < -0.021 ? pickDepthAt(s) : yT - yB;
  const w = (yT - y) / env, face = sstep(0.75, 0.97, Math.abs(nx)), wall = 1 - sstep(0.2, 0.5, Math.abs(nx));
  // wear: the chamfers, the top edge, the tooth tips and the point; the cut edge walls stay dull
  const lowEdge = sstep(0.0022, 0.0002, y - yB) * sstep(0.055, 0.075, s);
  let edge = (1 - face) * (1 - wall) * 0.8 + wall * 0.7 * lowEdge + face * (0.5 * sstep(0.0014, 0.0001, yT - y) + 0.7 * lowEdge) + 0.5 * sstep(PICK_LEN - 0.022, PICK_LEN, s);
  // the ground band below the grind line is cleaner, with cross-grain from the wheel
  const ground = face * sstep(HEAD_KEEP, 0.078, s) * sstep(GRIND_W0 - 0.012, GRIND_W0 + 0.012, w);
  const cross = vnoise(z * 520, y * 30, x * 60) - 0.5;
  // dirt sits in the tooth notches, along the grind line and around the socket
  const notch = sstep(0.0005, 0.0030, toothCut(s)) * sstep(0.0045, 0.0008, y - yB);
  const grime = 0.55 * notch + 0.25 * sstep(0.03, 0.0, Math.abs(w - GRIND_W0 + 0.03)) * sstep(HEAD_KEEP, 0.078, s) * face
    + 0.35 * sstep(0.03, 0.012, s) * sstep(0.722, 0.712, y);
  wornSteel(z, y - yT, x, 11 + (x > 0 ? 0 : 5), clamp(edge, 0, 1), grime, HEAD_TONE * (1 + ground * (0.22 + cross * 0.22)), paintTmp, HEAD_WORN);
  oxidise(paintTmp, wall * 0.85 * (1 - 0.6 * lowEdge), (0.86 + cross * 0.3) * HEAD_TONE);
  o[0] = paintTmp[0]; o[1] = paintTmp[1]; o[2] = paintTmp[2];
  o[3] = paintTmp[3] + HEAD_ROUGH - ground * 0.08; o[4] = paintTmp[4];
}

// ── adze ─────────────────────────────────────────────────────────────────
// d = z − ADZE_Z0 runs along the adze; u (as axeClearance uses it) is d / ADZE_LEN.
// A short plate: a narrow neck at the head flaring to the cutting edge, with an oval hole.
const ADZE_Z0 = 0.004, ADZE_L0 = 0.084, ADZE_LEN = 0.096, ADZE_SAG = 0.0035, ADZE_BEVEL = 0.0048;
const ADZE_D5 = HEAD_KEEP - ADZE_Z0, ADZE_DS = ADZE_LEN - ADZE_SAG, ADZE_WEND = 0.0275;
const ADZE_W5 = 0.0125 + 0.0185 * Math.pow(ADZE_D5 / ADZE_L0, 1.25);
const ADZE_M5 = 0.0185 * 1.25 * Math.pow(ADZE_D5 / ADZE_L0, 0.25) / ADZE_L0;
const ADZE_FLARE = ADZE_WEND - ADZE_W5 - ADZE_M5 * (ADZE_DS - ADZE_D5) * 0.5;
const ADZE_T5 = mix(0.0052, 0.0011, Math.pow(ADZE_D5 / ADZE_L0, 1.2));
const adzeTopAt = (d) => AXE_L - 0.028 * Math.pow(d / ADZE_L0, 1.7);
const adzeSlopeAt = (d) => -0.028 * 1.7 * Math.pow(Math.max(d, 1e-4 * ADZE_L0) / ADZE_L0, 0.7) / ADZE_L0;
function adzeHalfWAt(d) {
  if (d <= ADZE_D5) return 0.0125 + 0.0185 * Math.pow(d / ADZE_L0, 1.25);
  const e = Math.min(d, ADZE_DS) - ADZE_D5, f = e / (ADZE_DS - ADZE_D5);   // straightens, then flares wide
  return ADZE_W5 + ADZE_M5 * e * (1 - 0.5 * f) + ADZE_FLARE * f * f * f * f;
}
function adzeThickAt(d) {
  if (d <= ADZE_D5) return mix(0.0052, 0.0011, Math.pow(d / ADZE_L0, 1.2));
  return mix(ADZE_T5, 0.0024, sstep(ADZE_D5, ADZE_LEN, d));
}
function adzeTop(u) { return adzeTopAt(u * ADZE_LEN); }
function adzeHalfW(u) { return adzeHalfWAt(u * ADZE_LEN); }
function adzeThick(u) { return adzeThickAt(u * ADZE_LEN); }
const ADZE_TONE = 0.62;
const adzeEdgeD = (x) => ADZE_LEN - ADZE_SAG * (x / ADZE_WEND) * (x / ADZE_WEND);   // the cutting edge, gently convex
const ADZE_HOLE = { c: [0.0590, 0], ra: 0.0170, rb: 0.0082 };                         // oval lightening hole (d, x)

// Plate with one elliptical hole, meshed as rays from the hole rim out to the outline (plan
// coordinates p, q). Each ray is a closed section — top rows out, bottom rows back — and the
// sections are lofted round the hole, which gives the hole wall and the outer edge for free.
function rayPlate(soup, outline, hole, nRays, pins, rowsTop, rowsBottom, place) {
  // resample the outline evenly in a blend of arc length and angle about the hole
  const n = outline.length, acc = [0];
  let ang = 0, prev = Math.atan2(outline[0][1] - hole.c[1], outline[0][0] - hole.c[0]);
  for (let i = 1; i <= n; i++) {
    const a = outline[i - 1], b = outline[i % n];
    const t = Math.atan2(b[1] - hole.c[1], b[0] - hole.c[0]);
    let dt = t - prev; if (dt > Math.PI) dt -= 2 * Math.PI; if (dt < -Math.PI) dt += 2 * Math.PI;
    ang += Math.abs(dt); prev = t;
    acc.push([Math.hypot(b[0] - a[0], b[1] - a[1]), ang]);
  }
  let len = 0;
  for (let i = 1; i <= n; i++) len += acc[i][0];
  const par = [0];
  { let l = 0; for (let i = 1; i <= n; i++) { l += acc[i][0]; par.push(0.5 * l / len + 0.5 * acc[i][1] / ang); } }
  const pts = [];
  for (let k = 0, i = 1; k < nRays; k++) {
    const t = k / nRays;
    while (i < n && par[i] < t) i++;
    const f = (t - par[i - 1]) / Math.max(par[i] - par[i - 1], 1e-12), a = outline[i - 1], b = outline[i % n];
    pts.push([mix(a[0], b[0], f), mix(a[1], b[1], f)]);
  }
  for (const pin of pins) {
    let best = 0, bd = 1e9;
    for (let k = 0; k < nRays; k++) { const d = Math.hypot(pts[k][0] - pin[0], pts[k][1] - pin[1]); if (d < bd) { bd = d; best = k; } }
    pts[best] = pin;
  }
  const rings = [];
  for (const O of pts) {
    const dx = O[0] - hole.c[0], dy = O[1] - hole.c[1], dl = Math.hypot(dx, dy);
    const rh = 1 / Math.hypot(dx / dl / hole.ra, dy / dl / hole.rb);
    const H = [hole.c[0] + dx / dl * rh, hole.c[1] + dy / dl * rh], L = dl - rh, ring = [];
    const at = (r) => [mix(H[0], O[0], r), mix(H[1], O[1], r)];
    for (const r of rowsTop(H, O, L)) { const q = at(r[0]); ring.push(place(q[0], q[1], 1, r[1])); }
    const rb = rowsBottom(H, O, L);
    for (let k = rb.length - 1; k >= 0; k--) { const q = at(rb[k][0]); ring.push(place(q[0], q[1], -1, rb[k][1])); }
    rings.push(ring);
  }
  soup.loft(rings, { closeLoop: true });
}

function buildAdze(soup) {
  // outline (d, x), counter-clockwise seen from above, with rounded corners at the cutting edge
  const out = [], NS = 40, NE = 36, R = 0.0034;
  const corner = (a, c, b) => { for (let k = 1; k < 6; k++) { const t = k / 6, u = 1 - t; out.push([u * u * a[0] + 2 * u * t * c[0] + t * t * b[0], u * u * a[1] + 2 * u * t * c[1] + t * t * b[1]]); } };
  const dS = ADZE_DS - R;
  for (let i = 0; i <= NS; i++) { const d = dS * i / NS; out.push([d, adzeHalfWAt(d)]); }
  const xe = ADZE_WEND - R * 1.2;
  corner([dS, adzeHalfWAt(dS)], [ADZE_DS, ADZE_WEND], [adzeEdgeD(xe), xe]);
  for (let i = 0; i <= NE; i++) { const x = xe * (1 - 2 * i / NE); out.push([adzeEdgeD(x), x]); }
  corner([adzeEdgeD(-xe), -xe], [ADZE_DS, -ADZE_WEND], [dS, -adzeHalfWAt(dS)]);
  for (let i = NS; i >= 0; i--) { const d = dS * i / NS; out.push([d, -adzeHalfWAt(d)]); }
  const CH = 0.0006, CO = 0.0004;
  const edgeDist = (d, x) => (adzeEdgeD(clamp(x, -ADZE_WEND, ADZE_WEND)) - d) * Math.hypot(1, adzeSlopeAt(d));
  const rowsTop = (H, O, L) => {
    const r0 = CH / L, r1 = 1 - CO / L;
    // put one row exactly on the start of the cutting bevel where this ray crosses it
    let rb = r1;
    if (edgeDist(mix(H[0], O[0], r1), mix(H[1], O[1], r1)) < ADZE_BEVEL) {
      let a = r0, b = r1;
      for (let it = 0; it < 22; it++) { const m = (a + b) / 2; if (edgeDist(mix(H[0], O[0], m), mix(H[1], O[1], m)) > ADZE_BEVEL) a = m; else b = m; }
      rb = Math.max((a + b) / 2, r0);
    }
    const rows = [[0, 1]], N1 = 14, N2 = 5;
    for (let k = 0; k <= N1; k++) rows.push([mix(r0, rb, k / N1), 0]);
    for (let k = 1; k <= N2; k++) rows.push([mix(rb, r1, k / N2), 0]);
    rows.push([1, 1]);
    return rows;
  };
  const rowsBottom = (H, O, L) => {
    const rows = [[0, 1], [CH / L, 0]];
    for (let k = 1; k < 8; k++) rows.push([k / 8, 0]);
    rows.push([1 - CO / L, 0], [1, 1]);
    return rows;
  };
  const place = (d, x, side, rim) => {
    const yy = adzeTopAt(d), sl = adzeSlopeAt(d), l = Math.hypot(1, sl), ny = 1 / l, nz = -sl / l;
    const th = adzeThickAt(d), bev = clamp(1 - edgeDist(d, x) / ADZE_BEVEL, 0, 1) * (th - 0.0006);
    const c = rim ? Math.min(0.0005, 0.3 * (th - bev)) : 0;
    const off = side > 0 ? bev + c : th - c;
    return [x, yy - ny * off, ADZE_Z0 + d - nz * off];
  };
  rayPlate(soup, out, ADZE_HOLE, 144, [[0, 0.0125], [0, -0.0125]], rowsTop, rowsBottom, place);
}

function adzePaint(x, y, z, nx, ny, nz, o) {
  const d = z - ADZE_Z0, sl = adzeSlopeAt(clamp(d, 0, ADZE_LEN)), l = Math.hypot(1, sl);
  const up = ny / l - nz * sl / l;                                   // +1 on the top face, −1 underneath
  const top = sstep(0.55, 0.9, up), flat = sstep(0.55, 0.9, Math.abs(up)), wall = 1 - sstep(0.2, 0.5, Math.abs(up));
  const eD = (adzeEdgeD(clamp(x, -ADZE_WEND, ADZE_WEND)) - d) * l, side = adzeHalfWAt(clamp(d, 0, ADZE_DS)) - Math.abs(x);
  const hr = Math.hypot((d - ADZE_HOLE.c[0]) / ADZE_HOLE.ra, x / ADZE_HOLE.rb);
  const hd = (hr - 1) * ADZE_HOLE.rb;                                // ≈ distance outside the hole rim
  const bevel = top * sstep(ADZE_BEVEL + 0.0004, ADZE_BEVEL - 0.0004, eD);
  // wear: chamfers, the rim of the hole and the cutting edge; the cut walls stay dull
  const edge = (1 - flat) * (1 - wall) * 0.8 + flat * (0.5 * sstep(0.0016, 0.0002, side) + 0.6 * sstep(0.0016, 0.0002, hd) + 0.85 * sstep(0.0013, 0.0001, eD));
  const cross = vnoise(x * 60, d * 700, 3.3) - 0.5;
  const grime = 0.30 * sstep(0.0035, 0.0008, hd) * flat * (0.4 + 0.6 * vnoise(x * 300, d * 300, 1.7))
    + 0.30 * top * sstep(0.0012, 0.0, Math.abs(eD - ADZE_BEVEL - 0.0006)) + 0.4 * sstep(0.03, 0.012, d);
  wornSteel(d, x, up > 0 ? 0 : 0.4, 23, clamp(edge, 0, 1), grime, ADZE_TONE * (1 + bevel * (0.24 + cross * 0.22)), paintTmp, HEAD_WORN);
  oxidise(paintTmp, wall * 0.9, (0.42 + cross * 0.2) * HEAD_TONE);
  o[0] = paintTmp[0]; o[1] = paintTmp[1]; o[2] = paintTmp[2];
  o[3] = paintTmp[3] + HEAD_ROUGH - bevel * 0.12; o[4] = paintTmp[4];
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
// Printed on both broad faces: a long black panel with the marks left out of it, so the dye
// shows through. u = across the face (m, +u is the top of the lettering), y = along the shaft;
// the lettering reads from the spike toward the head.
const GLYPHS = {
  A: ['.##.', '#..#', '####', '#..#', '#..#'],
  L: ['#...', '#...', '#...', '#...', '####'],
  P: ['###.', '#..#', '###.', '#...', '#...'],
  I: ['###.', '.#..', '.#..', '.#..', '###.'],
  N: ['#..#', '##.#', '#.##', '#..#', '#..#'],
  E: ['####', '#...', '###.', '#...', '####'],
};
const PANEL_Y0 = 0.322, PANEL_Y1 = 0.552, PANEL_HW = 0.0119, PANEL_LEAN = 0.6;
const WORD = 'ALPINE', PX = 0.0031, TEXT_Y0 = 0.392;
const ICON_Y0 = 0.497, BARS_Y0 = 0.334;
function textMark(u, y) {
  const col = Math.floor((y - TEXT_Y0) / PX), row = Math.floor((2.5 * PX - u) / PX);
  if (col < 0 || row < 0 || row > 4) return 0;
  const li = Math.floor(col / 5), c = col % 5;
  if (li >= WORD.length || c > 3) return 0;
  return GLYPHS[WORD[li]][row][c] === '#' ? 1 : 0;
}
// 1 where the panel is left unprinted: the word, a twin-peak block after it, three slanted bars before it.
function markAt(u, y) {
  if (textMark(u, y)) return 1;
  const a = y - ICON_Y0, h = u + 0.0088;
  if (a > 0 && a < 0.036 && h >= 0) {
    const peak = (ac, hw, hgt) => h <= hgt && Math.abs(a - ac) < hw * (1 - h / hgt);
    const snow = Math.abs(h - 0.0098 - (a - 0.013) * 0.35) < 0.0009 && h < 0.0150;   // snow line across the big peak
    if ((peak(0.013, 0.0125, 0.0176) && !snow) || peak(0.0262, 0.0088, 0.0112)) return 1;
  }
  if (Math.abs(u) < 0.0088) {
    const s = y - BARS_Y0 - (u + 0.0088) * 0.9;
    if (s > 0 && s < 0.0335 && (s % 0.0115) < 0.0068) return 1;
  }
  return 0;
}
function printInk(u, y) {
  if (y < PANEL_Y0 + (u + PANEL_HW) * PANEL_LEAN || y > PANEL_Y1 + (u - PANEL_HW) * PANEL_LEAN) return 0;
  return 1 - markAt(u, y);
}
function printInkAA(u, y) {
  const d = 0.00042;
  return (printInk(u - d, y - d) + printInk(u + d, y - d) + printInk(u - d, y + d) + printInk(u + d, y + d) + 2 * printInk(u, y)) / 6;
}
const BANDS = [[0.2685, 0.2725], [0.2765, 0.2780], [0.672, 0.680]];

// Anodised aluminium: turquoise dye, printed black marks, and the wear of a used axe — bare metal
// along the two narrow edges and in long scratches, scuffed print, grime toward the spike.
function shaftPaint(x, y, z, nx, ny, nz, o) {
  const side = x >= 0 ? 1 : -1, u = z * side;
  const face = sstep(0.0125, 0.0113, Math.abs(z));
  const ca = x / SHAFT_RX, sa = z / SHAFT_RZ;                        // position round the section
  const n = fbm(x * 40 + 11, y * 14, z * 40) - 0.5, patch = fbm(ca * 1.3 + 7, y * 9 + 1.3, sa * 1.3 + 5.5) - 0.5;
  const low = sstep(0.36, 0.10, y), ridge = sstep(0.0116, 0.0146, Math.abs(z));
  // rubbed streaks and scratches run along the shaft: noise stretched in y
  const st = 0.65 * vnoise(ca * 2.3 + 3.1, sa * 2.3 + 1.7, y * 7.5) + 0.35 * vnoise(ca * 4.6 + 8.3, sa * 4.6, y * 17 + 2.2);
  const rub = sstep(0.70 - 0.12 * low - 0.22 * ridge, 0.92 - 0.08 * low, st);
  const scr = sstep(0.76 - 0.08 * low, 0.87, vnoise(ca * 15 + 0.7, sa * 15 + 4.1, y * 5.5 + 9.9));
  const bare = clamp(rub * (0.30 + 0.5 * ridge + 0.25 * low) + scr * 0.5, 0, 1);
  let ink = face * printInkAA(u, y);
  for (const b of BANDS) if (y > b[0] && y < b[1]) ink = 1;
  ink = clamp(ink * (1 - 0.55 * rub - 0.5 * scr - 0.12 * sstep(0.05, 0.25, patch)), 0, 1);   // print rubs off
  const tone = 1 + n * 0.20 + patch * 0.22 - 0.20 * low * (0.6 + patch);
  let r = TEAL[0] * tone, g = TEAL[1] * tone, b = TEAL[2] * tone, rough = 0.60 + n * 0.1, metal = 0.10;
  r = mix(r, INK[0], ink); g = mix(g, INK[1], ink); b = mix(b, INK[2], ink);
  rough = mix(rough, 0.6, ink); metal = mix(metal, 0.05, ink);
  const al = 0.80 + (st - 0.5) * 0.3;
  r = mix(r, ALU[0] * al, bare); g = mix(g, ALU[1] * al, bare); b = mix(b, ALU[2] * al, bare);
  rough = mix(rough, 0.36, bare); metal = mix(metal, 0.95, bare);
  o[0] = r; o[1] = g; o[2] = b; o[3] = rough; o[4] = metal;
}

function gripPaint(x, y, z, nx, ny, nz, o) {
  const rr = Math.hypot(x / SHAFT_RX, z / SHAFT_RZ), e = Math.hypot(x, z) * (1 - 1 / rr);   // height above the shaft
  const top = sstep(0.0014, 0.0021, e), n = fbm(x * 220, y * 220, z * 220) - 0.5, m = fbm(x * 50 + 3, y * 30, z * 50) - 0.5;
  const c = mix(0.022, 0.052, top) * (1 + n * 0.5 + m * 0.5);          // ribs scuff paler than the grooves
  o[0] = c * 1.12; o[1] = c; o[2] = c * 0.86; o[3] = 0.88 - top * 0.14; o[4] = 0;
}

// ── spike ────────────────────────────────────────────────────────────────
// A flat forged blade in the plane of the head, with a clip-in hole; plan coordinates (z, y).
const SPIKE_HOLE = { c: [0, 0.039], ra: 0.0046, rb: 0.0046 }, SPIKE_TOP = 0.066;
const spikeHalfW = (y) => 0.0135 * Math.pow(clamp(y / 0.058, 0, 1), 0.74);
const spikeHalfT = (y) => mix(0.0009, 0.0030, sstep(0, 0.05, y));
function buildSpike(soup) {
  const out = [], NS = 26;
  const yAt = (i) => SPIKE_TOP * Math.pow(i / NS, 1.5);              // closer stations toward the point
  for (let i = 0; i <= NS; i++) out.push([spikeHalfW(yAt(i)), yAt(i)]);
  for (let i = NS; i >= 1; i--) out.push([-spikeHalfW(yAt(i)), yAt(i)]);
  const C = 0.0005;
  const rows = (H, O, L) => {
    const r0 = C / L, r1 = 1 - C / L, rw = [[0, 1]], N = 7;
    for (let k = 0; k <= N; k++) rw.push([mix(r0, r1, k / N), 0]);
    rw.push([1, 1]);
    return rw;
  };
  const place = (z, y, sd, rim) => { const h = spikeHalfT(y); return [sd * (rim ? Math.max(h - C, h * 0.4) : h), y, z]; };
  rayPlate(soup, out, SPIKE_HOLE, 64, [[0, 0], [spikeHalfW(SPIKE_TOP), SPIKE_TOP], [-spikeHalfW(SPIKE_TOP), SPIKE_TOP]], rows, rows, place);
}
function spikePaint(x, y, z, nx, ny, nz, o) {
  const face = sstep(0.75, 0.97, Math.abs(nx)), hd = Math.hypot(z - SPIKE_HOLE.c[0], y - SPIKE_HOLE.c[1]) - SPIKE_HOLE.ra;
  const side = spikeHalfW(y) - Math.abs(z);
  const edge = y > SPIKE_TOP + 0.001 ? 0.25 * (1 - sstep(0.4, 0.9, Math.abs(ny)))
    : (1 - face) * 0.7 + face * (0.6 * sstep(0.0016, 0.0002, side) + 0.5 * sstep(0.0014, 0.0002, hd)) + 0.6 * sstep(0.02, 0.0, y);
  const grime = 0.3 * sstep(0.003, 0.0008, hd) + 0.35 * sstep(0.058, 0.070, y) * sstep(0.080, 0.070, y);
  wornSteel(y, z, x, 37 + (x > 0 ? 0 : 3), clamp(edge, 0, 1), grime, 0.92, o);
}

export function buildAxe() {
  const parts = [];
  // head plate with pick
  { const s = new Soup(); buildHeadPlate(s); parts.push(s.build(headPaint, 38)); }
  // adze
  { const s = new Soup(); buildAdze(s); parts.push(s.build(adzePaint, 30)); }
  // socket collar under the head
  {
    const s = new Soup(), a = uniformAngles(24);
    s.loft([ovalRing(0.6865, SHAFT_RX + 0.0004, SHAFT_RZ + 0.0004, a), ovalRing(0.6885, SHAFT_RX + 0.0019, SHAFT_RZ + 0.0019, a),
      ovalRing(0.716, SHAFT_RX + 0.0019, SHAFT_RZ + 0.0019, a), ovalRing(0.7185, SHAFT_RX + 0.0004, SHAFT_RZ + 0.0004, a)]);
    parts.push(s.build((x, y, z, nx, ny, nz, o) => wornSteel(Math.atan2(z, x) * 0.013, y, 0, 5, 0.2, 0.2, 0.95 * HEAD_TONE, o, HEAD_WORN), 30));
  }
  // anodised shaft, tessellated finely only where the markings need it
  {
    const ang = [];
    const half = 0.92, nA = 16, nB = 4;
    for (const c of [0, Math.PI]) {
      for (let i = 0; i < nA; i++) ang.push(c - half + 2 * half * i / nA);
      for (let i = 0; i < nB; i++) ang.push(c + half + (Math.PI - 2 * half) * i / nB);
    }
    const marks = [FERRULE_Y1 - 0.004, PANEL_Y0 - 0.002, PANEL_Y1 + 0.002, 0.7215];
    for (const b of BANDS) marks.push(b[0] - 0.0002, b[0] + 0.0002, b[1] - 0.0002, b[1] + 0.0002);
    const ys = fillSteps(marks, (y) => (y > PANEL_Y0 - 0.002 && y < PANEL_Y1 + 0.002 ? 0.0017 : 0.0052));
    const s = new Soup();
    s.loft(ys.map((y) => ovalRing(y, SHAFT_RX, SHAFT_RZ, ang)));
    parts.push(s.build(shaftPaint, 50));
  }
  // rubber grip band with ribs
  {
    const s = new Soup(), a = uniformAngles(22), rings = [];
    const pitch = 0.0068, prof = [[0, 0], [0.22, 1], [0.58, 1], [0.80, 0]];
    rings.push(ovalRing(GRIP_Y0, SHAFT_RX + 0.0002, SHAFT_RZ + 0.0002, a));
    rings.push(ovalRing(GRIP_Y0 + 0.0022, SHAFT_RX + 0.0024, SHAFT_RZ + 0.0024, a));
    for (let y = GRIP_Y0 + 0.0045; y < GRIP_Y1 - 0.006; y += pitch) {
      for (const [f, hgt] of prof) {
        const yy = y + f * pitch;
        if (yy > GRIP_Y1 - 0.0045) break;
        const e = 0.0012 + 0.0011 * hgt;
        rings.push(ovalRing(yy, SHAFT_RX + e, SHAFT_RZ + e, a));
      }
    }
    rings.push(ovalRing(GRIP_Y1 - 0.0025, SHAFT_RX + 0.0024, SHAFT_RZ + 0.0024, a));
    rings.push(ovalRing(GRIP_Y1, SHAFT_RX + 0.0003, SHAFT_RZ + 0.0003, a));
    s.loft(rings);
    parts.push(s.build(gripPaint, 50));
  }
  // steel ferrule, its shoulder down to the blade, the rivet, and the spike
  {
    const s = new Soup(), a = uniformAngles(24), e = 0.0014;
    s.loft([
      ovalRing(FERRULE_Y1, SHAFT_RX + 0.0002, SHAFT_RZ + 0.0002, a), ovalRing(FERRULE_Y1 - 0.0014, SHAFT_RX + e, SHAFT_RZ + e, a),
      ovalRing(FERRULE_Y0 + 0.002, SHAFT_RX + e, SHAFT_RZ + e, a), ovalRing(FERRULE_Y0, SHAFT_RX + 0.0003, SHAFT_RZ + 0.0003, a),
      ovalRing(0.068, 0.0072, 0.0146, a, 2.6), ovalRing(0.062, 0.0040, 0.0138, a, 3.4), ovalRing(0.057, 0.0026, 0.0128, a, 4),
    ]);
    parts.push(s.build(spikePaint, 28));
    for (const sd of [1, -1]) {
      const r = new Soup();
      uvSphere(r, [sd * (SHAFT_RX + e - 0.0012), 0.087, 0], 0.0033, 10, 6);
      parts.push(r.build(spikePaint, 60));
    }
    const b = new Soup();
    buildSpike(b);
    parts.push(b.build(spikePaint, 34));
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
//
// A leather work glove: chestnut cowhide fingers, thumb and palm with darker side strips
// (fourchettes) between the fingers, a near-black leather panel over the back of the hand, a
// slate soft-shell pad over the knuckles, and a snug dark cuff with a webbing strap and buckle.
// The soft shape is one signed-distance field. Sewn detail finer than that field's mesh (seam
// welts, binding, rows of stitches, creases) is laid on afterwards as thin explicit strips that
// follow iso-lines of per-vertex pattern coordinates.
const FINGER_DEF = [
  { mcp: [-0.031, 0.000, -0.092], len: [0.045, 0.027, 0.024], rad: [0.0131, 0.0124, 0.0117, 0.0108] },
  { mcp: [-0.0075, 0.002, -0.097], len: [0.049, 0.031, 0.025], rad: [0.0133, 0.0126, 0.0119, 0.0110] },
  { mcp: [0.016, 0.000, -0.093], len: [0.045, 0.029, 0.025], rad: [0.0129, 0.0122, 0.0115, 0.0106] },
  { mcp: [0.038, -0.004, -0.083], len: [0.036, 0.022, 0.022], rad: [0.0120, 0.0111, 0.0103, 0.0096] },
];
const LEATHER = [0.18, 0.086, 0.043];
const LEATHER_SIDE = [0.085, 0.042, 0.022];
const LEATHER_PALM = [0.17, 0.097, 0.056];
const LEATHER_BACK = [0.052, 0.062, 0.078];
const GLOVE_FABRIC = [0.068, 0.081, 0.10];
const GLOVE_CUFF = [0.045, 0.034, 0.028];
const WEBBING = [0.016, 0.016, 0.019];
const THREAD = [0.22, 0.145, 0.085];
const WELT = [0.115, 0.052, 0.024];

function eulerYXZ(yaw, pitch, roll) {
  const m = new THREE.Matrix4().makeRotationFromEuler(new THREE.Euler(pitch, yaw, roll, 'YXZ')).elements;
  return [m[0], m[4], m[8], m[1], m[5], m[9], m[2], m[6], m[10]];
}
const mul3 = (M, v) => [M[0] * v[0] + M[1] * v[1] + M[2] * v[2], M[3] * v[0] + M[4] * v[1] + M[5] * v[2], M[6] * v[0] + M[7] * v[1] + M[8] * v[2]];
const mulT3 = (M, v) => [M[0] * v[0] + M[3] * v[1] + M[6] * v[2], M[1] * v[0] + M[4] * v[1] + M[7] * v[2], M[2] * v[0] + M[5] * v[1] + M[8] * v[2]];
const norm3 = (v) => { const l = Math.hypot(v[0], v[1], v[2]); return [v[0] / l, v[1] / l, v[2] / l]; };
const cross3 = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
// unit vector, or `alt` when v is too short to have a direction
const unit3 = (v, alt) => { const l = Math.hypot(v[0], v[1], v[2]); return l > 1e-9 ? [v[0] / l, v[1] / l, v[2] / l] : alt; };

// Outline of the panel on the back of the hand, in (x, z): the knuckle half only, the wrist half and
// the thumb side are plain leather. Angular, like a cut pattern piece.
const PANEL = [[-0.031, -0.034], [-0.034, -0.055], [-0.026, -0.078], [0.012, -0.081], [0.034, -0.068], [0.040, -0.046], [0.036, -0.028], [0.0, -0.024]];
const PANEL_EDGES = PANEL.map((a, i) => {
  const b = PANEL[(i + 1) % PANEL.length];
  let nx = b[1] - a[1], nz = -(b[0] - a[0]);
  const l = Math.hypot(nx, nz); nx /= l; nz /= l;
  if (nx * (0.003 - a[0]) + nz * (-0.055 - a[1]) > 0) { nx = -nx; nz = -nz; }   // outward
  return [nx, nz, nx * a[0] + nz * a[1]];
});
function panelD(x, z) {
  let d = -1;
  for (const e of PANEL_EDGES) d = Math.max(d, e[0] * x + e[1] * z - e[2]);
  return d;
}

function makeHand(pose) {
  const bb = [];
  const note = (p, r) => bb.push([p[0], p[1], p[2], r]);
  const ball = (pts, rad) => {
    const c = [0, 0, 0];
    for (const p of pts) { c[0] += p[0] / pts.length; c[1] += p[1] / pts.length; c[2] += p[2] / pts.length; }
    let R = 0;
    pts.forEach((p, i) => { R = Math.max(R, Math.hypot(p[0] - c[0], p[1] - c[1], p[2] - c[2]) + rad[i]); });
    return [c[0], c[1], c[2], R + 0.003];
  };
  // A digit = three round cones, with the frame of every phalanx kept for the pattern:
  // d along the bone, e out of the back of the digit, a = d × e across it.
  const digit = (pts, rad, dirs, backs) => {
    const seg = [];
    let s0 = 0;
    for (let k = 0; k < 3; k++) {
      const L = Math.hypot(pts[k + 1][0] - pts[k][0], pts[k + 1][1] - pts[k][1], pts[k + 1][2] - pts[k][2]);
      seg.push({ rc: makeRC(pts[k], pts[k + 1], rad[k], rad[k + 1]), p: pts[k], d: dirs[k], e: backs[k], a: cross3(dirs[k], backs[k]), L, s0, r0: rad[k], r1: rad[k + 1] });
      s0 += L;
    }
    // the leather stands a little proud over the two joints
    const kn = [1, 2].map((k) => {
      const e = norm3([backs[k - 1][0] + backs[k][0], backs[k - 1][1] + backs[k][1], backs[k - 1][2] + backs[k][2]]);
      return [pts[k][0] + e[0] * 0.0017, pts[k][1] + e[1] * 0.0017, pts[k][2] + e[2] * 0.0017, rad[k] + 0.0005];
    });
    for (let k = 0; k < 4; k++) note(pts[k], rad[k] + 0.002);
    // flex = how far each of the two joints is bent (radians)
    const flex = [1, 2].map((k) => Math.acos(clamp(dirs[k - 1][0] * dirs[k][0] + dirs[k - 1][1] * dirs[k][1] + dirs[k - 1][2] * dirs[k][2], -1, 1)));
    return { seg, kn, pts, ball: ball(pts, rad), flex };
  };
  const digits = [];
  for (let i = 0; i < 4; i++) {
    const def = FINGER_DEF[i], ps = pose.fingers[i], sh = ps.shift || [0, 0, 0];
    const sp = (ps.splay || 0) * DEG, fw = [Math.sin(sp), 0, -Math.cos(sp)], side = [Math.cos(sp), 0, Math.sin(sp)];
    const pts = [[def.mcp[0] + sh[0], def.mcp[1] + sh[1], def.mcp[2] + sh[2]]], dirs = [], backs = [];
    let cum = 0;
    for (let k = 0; k < 3; k++) {
      cum += ps.curl[k] * DEG;
      const c = Math.cos(cum), s = Math.sin(cum), dr = ps.drift ? ps.drift[k] : 0;
      const d = norm3([fw[0] * c + side[0] * dr, -s, fw[2] * c + side[2] * dr]), e = [fw[0] * s, c, fw[2] * s];
      const ed = e[0] * d[0] + e[1] * d[1] + e[2] * d[2], p0 = pts[k], L = def.len[k];
      dirs.push(d); backs.push(norm3([e[0] - d[0] * ed, e[1] - d[1] * ed, e[2] - d[2] * ed]));
      pts.push([p0[0] + d[0] * L, p0[1] + d[1] * L, p0[2] + d[2] * L]);
    }
    digits.push(digit(pts, def.rad, dirs, backs));
  }
  {
    // thumb: joints come straight from the pose; its back faces away from the inside of its curl
    const tp = pose.thumb, sub = (p, q) => [p[0] - q[0], p[1] - q[1], p[2] - q[2]];
    const dirs = [0, 1, 2].map((k) => norm3(sub(tp[k + 1], tp[k])));
    const inside = [tp[0][0] + tp[3][0] - tp[1][0] - tp[2][0], tp[0][1] + tp[3][1] - tp[1][1] - tp[2][1], tp[0][2] + tp[3][2] - tp[1][2] - tp[2][2]];
    const backs = dirs.map((d) => {
      const k = inside[0] * d[0] + inside[1] * d[1] + inside[2] * d[2];
      return unit3([d[0] * k - inside[0], d[1] * k - inside[1], d[2] * k - inside[2]], unit3(cross3(d, [1, 0, 0]), [0, 1, 0]));
    });
    digits.push(digit(tp, [0.0160, 0.0140, 0.0126, 0.0113], dirs, backs));
  }
  const digitD = (f, x, y, z) => {
    const s = f.seg, k = f.kn;
    let d = smin(rcd(s[0].rc, x, y, z), rcd(s[1].rc, x, y, z), 0.004);
    d = smin(d, rcd(s[2].rc, x, y, z), 0.004);
    d = smin(d, Math.hypot(x - k[0][0], y - k[0][1], z - k[0][2]) - k[0][3], 0.004);
    return smin(d, Math.hypot(x - k[1][0], y - k[1][1], z - k[1][2]) - k[1][3], 0.004);
  };
  // ball of the thumb
  const tp1 = pose.thumb[1], THENAR = [-0.020, -0.007, -0.050];
  const web = makeRC(THENAR, [tp1[0] * 0.6 - 0.008, tp1[1] * 0.6 - 0.004, tp1[2] * 0.6 - 0.02], 0.013, 0.011);
  const tBall = ball([...pose.thumb, THENAR], [0.016, 0.014, 0.0126, 0.0113, 0.013]);
  const thumbD = (x, y, z) => smin(digitD(digits[4], x, y, z), rcd(web, x, y, z), 0.012);
  // ── palm block, metacarpals, knuckle row ──
  const meta = [0, 1, 2, 3].map((i) => makeRC([digits[i].pts[0][0] * 0.5 + 0.002, 0.001, -0.014], digits[i].pts[0], 0.0150, FINGER_DEF[i].rad[0] + 0.0012));
  const knuckle = [0, 1, 2, 3].map((i) => [digits[i].pts[0][0], digits[i].pts[0][1] + 0.0012, digits[i].pts[0][2] + 0.0030, FINGER_DEF[i].rad[0] + 0.0002]);
  const palmD = (x, y, z) => {
    let d = rboxd(x - 0.003, y + 0.002, z + 0.050, 0.040, 0.0130, 0.046, 0.012);
    for (let i = 0; i < 4; i++) {
      d = smin(d, rcd(meta[i], x, y, z), 0.010);
      const k = knuckle[i];
      d = smin(d, Math.hypot(x - k[0], y - k[1], z - k[2]) - k[3], 0.008);
    }
    return d;
  };
  const pBall = [0.003, 0, -0.056, 0.064];
  note([0.003, -0.002, -0.050], 0.066);
  // ── cuff: runs on past the point where the sleeve takes over, so the sleeve always swallows its end ──
  const cd = pose.cuffDir, pre = pose.cuffPre, post = pose.cuffPost, tuck = pose.cuffTuck || 0, RND = 0.003, end = post + tuck;
  const cuffR = (s) => mix(pose.cuffR0, pose.cuffR1, (s + pre) / (post + pre));
  const cuff = makeCC([-cd[0] * pre, -cd[1] * pre, -cd[2] * pre], [cd[0] * (end - RND), cd[1] * (end - RND), cd[2] * (end - RND)], pose.cuffR0 - RND, cuffR(end) - RND);
  const strapAt = pose.strapAt, STRAP_HW = 0.0074, STRAP_T = 0.0017;
  const cBall = [cd[0] * (end - pre) / 2, cd[1] * (end - pre) / 2, cd[2] * (end - pre) / 2, Math.hypot((end + pre) / 2, pose.cuffR1 + 0.004) + 0.003];
  note([cd[0] * end, cd[1] * end, cd[2] * end], pose.cuffR1 + 0.008);
  note([-cd[0] * pre, -cd[1] * pre, -cd[2] * pre], pose.cuffR0 + 0.004);
  const cuffD = (x, y, z) => {
    const d = ccd(cuff, x, y, z) - RND;
    return smin(d, Math.max(d - STRAP_T, Math.abs(x * cd[0] + y * cd[1] + z * cd[2] - strapAt) - STRAP_HW + 0.0002), 0.0016);
  };
  // the hand folds back at the wrist: the inside of that bend is where the leather rucks up
  const bendV = [cd[0], cd[1], cd[2] - 1], bend = unit3(bendV, [0, 1, 0]), bendAmt = clamp(Math.hypot(bendV[0], bendV[1], bendV[2]) * 1.6, 0, 1);

  const CUT = 0.012;
  const far = (b, x, y, z) => Math.hypot(x - b[0], y - b[1], z - b[2]) - b[3];
  // component distances → o = [fingers, thumb, palm, cuff]; exact near the surface, a lower bound far away
  function comps(x, y, z, o) {
    let dF = 1e9;
    for (let i = 0; i < 4; i++) {
      const f = digits[i], b = far(f.ball, x, y, z);
      dF = smin(dF, b > CUT ? b : digitD(f, x, y, z), 0.0022);
    }
    const bt = far(tBall, x, y, z), bp = far(pBall, x, y, z), bc = far(cBall, x, y, z);
    o[0] = dF; o[1] = bt > CUT ? bt : thumbD(x, y, z); o[2] = bp > CUT ? bp : palmD(x, y, z); o[3] = bc > CUT ? bc : cuffD(x, y, z);
  }
  const o4 = [0, 0, 0, 0];
  function sdf(x, y, z) {
    comps(x, y, z, o4);
    let d = smin(o4[2], o4[0], 0.008);
    d = smin(d, o4[1], 0.010);
    const dH = d, dC = o4[3];
    d = smin(dH, dC, 0.0065);
    if (bendAmt > 0 && d < 0.004 && d > -0.006) {
      const u = dC - dH;
      if (u > -0.017 && u < 0.017) {
        const w = 1 - (u / 0.017) * (u / 0.017), m = sstep(0.004, 0.02, x * bend[0] + y * bend[1] + z * bend[2]);
        const wob = 0.0016 * Math.sin(x * 150 + z * 90);
        d += 0.0007 * bendAmt * w * w * m * Math.cos((u + wob) * (2 * Math.PI / 0.0062));
      }
    }
    return d;
  }

  // Everything the pattern needs to know about a surface point: which digit owns it (iD, 4 =
  // thumb) and where on that digit it is — fs along it (m), fq across it and fh toward its
  // back (both in radii).
  const Q = { dF: 0, dT: 0, dP: 0, dC: 0, iD: 0, fs: 0, fq: 0, fh: 0, s: 0, wear: 0 };
  function probe(x, y, z) {
    let dF = 1e9, iD = 0;
    for (let i = 0; i < 4; i++) { const d = digitD(digits[i], x, y, z); if (d < dF) { dF = d; iD = i; } }
    Q.dF = dF; Q.dT = thumbD(x, y, z); Q.dP = palmD(x, y, z); Q.dC = cuffD(x, y, z);
    if (Q.dT < dF) iD = 4;
    Q.iD = iD;
    Q.s = x * cd[0] + y * cd[1] + z * cd[2];
    const f = digits[iD];
    let best = 1e9, sg = f.seg[0];
    for (let k = 0; k < 3; k++) { const d = rcd(f.seg[k].rc, x, y, z); if (d < best) { best = d; sg = f.seg[k]; } }
    const px = x - sg.p[0], py = y - sg.p[1], pz = z - sg.p[2];
    const ax = px * sg.d[0] + py * sg.d[1] + pz * sg.d[2], r = mix(sg.r0, sg.r1, clamp(ax / sg.L, 0, 1));
    Q.fs = sg.s0 + clamp(ax, 0, sg.L);
    Q.fq = (px * sg.a[0] + py * sg.a[1] + pz * sg.a[2]) / r;
    Q.fh = (px * sg.e[0] + py * sg.e[1] + pz * sg.e[2]) / r;
    // scuffed, paler leather where the hide is stretched over the knuckles
    let w = 0;
    for (let k = 0; k < 2; k++) { const c = f.kn[k]; w = Math.max(w, 1 - Math.hypot(x - c[0], y - c[1], z - c[2]) / (c[3] + 0.004)); }
    for (let i = 0; i < 4; i++) { const c = knuckle[i]; w = Math.max(w, 1 - Math.hypot(x - c[0], y - c[1] - 0.004, z - c[2]) / (c[3] + 0.006)); }
    Q.wear = clamp(w * 3.2, 0, 1);
    return Q;
  }
  // where a digit's own pattern starts (m along it): past the web for fingers, past the ball for the thumb
  const ROOT = [0.010, 0.010, 0.010, 0.010, 0.026];
  // how far the knuckle pad runs down the back of each finger (m along it)
  const PAD_STOP = 0.016;

  function paint(x, y, z, nx, ny, nz, o) {
    const q = probe(x, y, z), dHand = Math.min(q.dF, q.dT, q.dP);
    const n1 = fbm(x * 34 + 3, y * 34, z * 34) - 0.5, n2 = fbm(x * 150 + 9, y * 150, z * 150) - 0.5;
    const onDigit = sstep(0.0015, -0.0015, Math.min(q.dF, q.dT) - q.dP) * sstep(ROOT[q.iD] - 0.006, ROOT[q.iD] + 0.002, q.fs);
    // hide: blotchy, paler where worn, darker on the palm side
    const tone = 1 + n1 * 0.95 + n2 * 0.36;
    let r = LEATHER[0] * tone, g = LEATHER[1] * tone, b = LEATHER[2] * (tone - n1 * 0.1), rough = 0.56 + n1 * 0.2 - n2 * 0.1;
    const under = sstep(0.15, -0.35, mix(ny, q.fh, onDigit));
    r = mix(r, LEATHER_PALM[0] * tone, under); g = mix(g, LEATHER_PALM[1] * tone, under); b = mix(b, LEATHER_PALM[2] * tone, under);
    // side strips of the digits
    const sideW = onDigit * sstep(0.70, 0.84, Math.abs(q.fq));
    r = mix(r, LEATHER_SIDE[0] * tone, sideW); g = mix(g, LEATHER_SIDE[1] * tone, sideW); b = mix(b, LEATHER_SIDE[2] * tone, sideW);
    // slate soft-shell pad over the knuckle row, running a little way down the back of each finger
    const pd = panelD(x, z), weave = 1 + n2 * 0.5 + n1 * 0.2;
    const padF = q.iD < 4 ? sstep(0.30, 0.46, q.fh) * sstep(0.66, 0.56, Math.abs(q.fq)) * sstep(PAD_STOP + 0.0012, PAD_STOP - 0.0012, q.fs) : 0;
    const padK = sstep(0.0015, 0.0032, pd) * sstep(-0.060, -0.066, z) * sstep(0.25, 0.45, ny) * sstep(0.002, 0.005, y);
    const wPad = mix(padK, padF, onDigit);
    r = mix(r, GLOVE_FABRIC[0] * weave, wPad); g = mix(g, GLOVE_FABRIC[1] * weave, wPad); b = mix(b, GLOVE_FABRIC[2] * weave, wPad);
    rough = mix(rough, 0.88, wPad);
    const wear = q.wear * (1 - sideW) * (1 - wPad) * (0.6 + n2);
    r += 0.10 * wear; g += 0.065 * wear; b += 0.04 * wear; rough -= 0.12 * wear;
    // near-black leather panel over the back of the hand
    const wPanel = (1 - onDigit) * sstep(0.0008, -0.0008, pd) * sstep(0.10, 0.30, ny) * sstep(0.001, 0.004, y);
    r = mix(r, LEATHER_BACK[0] * tone, wPanel); g = mix(g, LEATHER_BACK[1] * tone, wPanel); b = mix(b, LEATHER_BACK[2] * tone, wPanel);
    rough = mix(rough, 0.62, wPanel);
    // cuff and its strap
    const wCuff = sstep(0.003, -0.0005, q.dC - dHand);
    let cr = GLOVE_CUFF[0] * weave, cg = GLOVE_CUFF[1] * weave, cb = GLOVE_CUFF[2] * weave, crough = 0.9;
    const wStrap = sstep(STRAP_HW + 0.0012, STRAP_HW - 0.0004, Math.abs(q.s - strapAt));
    cr = mix(cr, WEBBING[0] * (1 + n2), wStrap); cg = mix(cg, WEBBING[1] * (1 + n2), wStrap); cb = mix(cb, WEBBING[2] * (1 + n2), wStrap); crough = mix(crough, 0.62, wStrap);
    r = mix(r, cr, wCuff); g = mix(g, cg, wCuff); b = mix(b, cb, wCuff); rough = mix(rough, crough, wCuff);
    // occlusion baked into the creases: between the fingers, in the wrist folds, under the strap edge
    const hc = 0.005, cav = 1 - clamp(sdf(x + nx * hc, y + ny * hc, z + nz * hc) / hc, 0, 1);
    const hf = 0.0016, fine = 1 - clamp(sdf(x + nx * hf, y + ny * hf, z + nz * hf) / hf, 0, 1);
    const k = (1 - 0.6 * cav) * (1 - 0.45 * fine);
    o[0] = r * k; o[1] = g * k; o[2] = b * k; o[3] = rough; o[4] = 0;
  }

  // Per-vertex pattern coordinates for the sewn detail. NaN = this seam does not pass here.
  function pattern(part, toLocal) {
    const nv = part.pos.length / 3, blank = () => new Float32Array(nv).fill(NaN);
    const fq = [0, 1, 2, 3, 4].map(blank), fqPalm = [0, 1, 2, 3, 4].map(blank), crease = blank(), pan = blank(), rim = blank(), cs = blank(), join = blank();
    const l = [0, 0, 0], ln = [0, 0, 0];
    for (let i = 0; i < nv; i++) {
      toLocal(part.pos[i * 3], part.pos[i * 3 + 1], part.pos[i * 3 + 2], l, false);
      toLocal(part.nrm[i * 3], part.nrm[i * 3 + 1], part.nrm[i * 3 + 2], ln, true);
      const q = probe(l[0], l[1], l[2]), dHand = Math.min(q.dF, q.dT, q.dP);
      join[i] = q.dC - dHand;
      if (q.dC < dHand - 0.0005) cs[i] = q.s;
      else if (Math.min(q.dF, q.dT) < q.dP - 0.0004 && q.fs > ROOT[q.iD]) {
        if (q.fh > -0.2) fq[q.iD][i] = q.fq;
        if (q.fh < 0.2) fqPalm[q.iD][i] = q.fq;
        if (q.fh > 0.5 && Math.abs(q.fq) < 0.6) crease[i] = q.iD + q.fs;
      } else if (ln[1] > 0.12 && l[1] > 0.001 && q.dC > dHand + 0.002) pan[i] = panelD(l[0], l[2]);
      else if (l[0] > 0.022 && q.dP < Math.min(q.dF, q.dT)) rim[i] = l[1] + 0.003;
    }
    return { fq, fqPalm, crease, pan, rim, cs, join };
  }

  // Ladder buckle on the strap, on the back of the wrist toward the thumb. Hard-surface part in
  // the hand frame.
  function buckle() {
    const k = cd[1], back = unit3([-cd[0] * k, 1 - cd[1] * k, -cd[2] * k], [0, 1, 0]), round = cross3(cd, back);
    const ang = 24 * DEG, w = [back[0] * Math.cos(ang) + round[0] * Math.sin(ang), back[1] * Math.cos(ang) + round[1] * Math.sin(ang), back[2] * Math.cos(ang) + round[2] * Math.sin(ang)];
    const u = cross3(cd, w), rr = cuffR(strapAt) + STRAP_T - 0.0002;
    const s = new Soup();
    // frame bars across the strap, side rails, and the raised middle bar the webbing runs over
    s.box(0, -0.0058, 0.0012, 0.0102, 0.0011, 0.0013); s.box(0, 0.0058, 0.0012, 0.0102, 0.0011, 0.0013);
    s.box(-0.0092, 0, 0.0010, 0.0011, 0.0058, 0.0012); s.box(0.0092, 0, 0.0010, 0.0011, 0.0058, 0.0012);
    s.box(0, 0.0004, 0.0019, 0.0092, 0.0010, 0.0010);
    const part = s.build(flatPaint([0.05, 0.05, 0.055], 0.5, 0), 30);
    return transformPart(part, [u[0], cd[0], w[0], u[1], cd[1], w[1], u[2], cd[2], w[2]], [cd[0] * strapAt + w[0] * rr, cd[1] * strapAt + w[1] * rr, cd[2] * strapAt + w[2] * rr]);
  }

  const mn = [1e9, 1e9, 1e9], mx = [-1e9, -1e9, -1e9];
  for (const q of bb) for (let a = 0; a < 3; a++) { mn[a] = Math.min(mn[a], q[a] - q[3] - 0.006); mx[a] = Math.max(mx[a], q[a] + q[3] + 0.006); }
  return { sdf, paint, pattern, buckle, min: mn, max: mx, bb, digits, padStop: PAD_STOP, strapAt, strapHW: STRAP_HW };
}

// ── sewn detail ──────────────────────────────────────────────────────────
// The iso-line F = level over a meshed part, as chains of surface points [x, y, z, nx, ny, nz].
// F holds one value per vertex (NaN = the line does not exist there). Every chain runs with
// F > level on its left when seen from outside; a closed loop repeats its first point.
function isoChains(part, F, level) {
  const { pos, nrm, idx } = part, nv = pos.length / 3;
  const ids = new Map(), P = [], next = [], prev = [];
  const cross = (a, b) => {
    const key = a < b ? a * nv + b : b * nv + a;
    let id = ids.get(key);
    if (id === undefined) {
      const fa = F[a] - level, fb = F[b] - level, t = fa / (fa - fb), o = [0, 0, 0, 0, 0, 0];
      for (let c = 0; c < 3; c++) { o[c] = pos[a * 3 + c] + (pos[b * 3 + c] - pos[a * 3 + c]) * t; o[3 + c] = nrm[a * 3 + c] + (nrm[b * 3 + c] - nrm[a * 3 + c]) * t; }
      id = P.length; ids.set(key, id); P.push(o); next.push(-1); prev.push(-1);
    }
    return id;
  };
  for (let i = 0; i < idx.length; i += 3) {
    const a = idx[i], b = idx[i + 1], c = idx[i + 2];
    const fa = F[a] - level, fb = F[b] - level, fc = F[c] - level;
    if (fa !== fa || fb !== fb || fc !== fc) continue;
    const sa = fa < 0, sb = fb < 0, sc = fc < 0;
    if (sa === sb && sb === sc) continue;
    // o = the corner alone on its side of the line; the line crosses its two edges
    let o, u, v, so;
    if (sa !== sb && sa !== sc) { o = a; u = b; v = c; so = sa; } else if (sb !== sa && sb !== sc) { o = b; u = c; v = a; so = sb; } else { o = c; u = a; v = b; so = sc; }
    const p = cross(o, u), q = cross(o, v), from = so ? q : p, to = so ? p : q;
    if (next[from] < 0 && prev[to] < 0) { next[from] = to; prev[to] = from; }
  }
  const chains = [], seen = new Uint8Array(P.length);
  for (let pass = 0; pass < 2; pass++) {
    for (let i = 0; i < P.length; i++) {
      if (seen[i] || next[i] < 0 || (pass === 0 && prev[i] >= 0)) continue;
      const ch = [];
      let j = i;
      while (j >= 0 && !seen[j]) { seen[j] = 1; ch.push(P[j]); j = next[j]; }
      if (j === i) ch.push(P[i]);
      if (ch.length > 1) chains.push(ch);
    }
  }
  return chains;
}

// Evenly spaced samples along a chain: [x, y, z, nx, ny, nz, tx, ty, tz] with unit normal and tangent.
function walkChain(ch, spacing, start) {
  const acc = [0];
  for (let i = 1; i < ch.length; i++) acc.push(acc[i - 1] + Math.hypot(ch[i][0] - ch[i - 1][0], ch[i][1] - ch[i - 1][1], ch[i][2] - ch[i - 1][2]));
  const len = acc[ch.length - 1], out = [];
  if (len < spacing * 0.5) return out;
  const n = start === undefined ? Math.max(1, Math.round(len / spacing)) : Math.floor((len - start) / spacing), step = start === undefined ? len / n : spacing;
  let k = 1;
  for (let i = 0; i <= n; i++) {
    const s = Math.min(len, (start || 0) + i * step);
    while (k < ch.length - 1 && acc[k] < s) k++;
    const a = ch[k - 1], b = ch[k], u = (s - acc[k - 1]) / Math.max(acc[k] - acc[k - 1], 1e-9), o = new Array(9);
    for (let c = 0; c < 6; c++) o[c] = a[c] + (b[c] - a[c]) * u;
    const nn = unit3([o[3], o[4], o[5]], [0, 1, 0]);
    o[3] = nn[0]; o[4] = nn[1]; o[5] = nn[2];
    out.push(o);
  }
  for (let i = 0; i < out.length; i++) {
    const a = out[Math.max(i - 1, 0)], b = out[Math.min(i + 1, out.length - 1)], o = out[i];
    let t = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    if (out.length < 2 || (t[0] === 0 && t[1] === 0 && t[2] === 0)) t = [ch[ch.length - 1][0] - ch[0][0], ch[ch.length - 1][1] - ch[0][1], ch[ch.length - 1][2] - ch[0][2]];
    const k2 = t[0] * o[3] + t[1] * o[4] + t[2] * o[5];
    t = unit3([t[0] - o[3] * k2, t[1] - o[4] * k2, t[2] - o[5] * k2], [1, 0, 0]);
    o[6] = t[0]; o[7] = t[1]; o[8] = t[2];
  }
  return out;
}

// A narrow raised strip along chains: a welt, a binding tape, the edge of a strap, a crease.
// profile = [[offset across (m, + = left of the chain), height (m)], …] from right to left.
function stripAlong(chains, profile, spacing, out) {
  const m = profile.length, { pos, nrm, idx } = out;
  for (const ch of chains) {
    const W = walkChain(ch, spacing);
    if (W.length < 2) continue;
    const base = pos.length / 3;
    for (const o of W) {
      const n = [o[3], o[4], o[5]], b = cross3(n, [o[6], o[7], o[8]]);
      for (let j = 0; j < m; j++) {
        const [u, h] = profile[j];
        pos.push(o[0] + b[0] * u + n[0] * h, o[1] + b[1] * u + n[1] * h, o[2] + b[2] * u + n[2] * h);
        // lean the normal outward on the flanks so the strip shades as a rounded bead
        const lean = m < 3 ? 0 : j === 0 ? -0.9 : j === m - 1 ? 0.9 : 0;
        const v = norm3([n[0] + b[0] * lean, n[1] + b[1] * lean, n[2] + b[2] * lean]);
        nrm.push(v[0], v[1], v[2]);
      }
    }
    for (let i = 0; i < W.length - 1; i++) {
      const a = base + i * m, b = a + m;
      for (let j = 0; j < m - 1; j++) idx.push(a + j, b + j, b + j + 1, a + j, b + j + 1, a + j + 1);
    }
  }
}

// A row of stitches along chains, `side` metres to the left of them.
function stitchAlong(chains, o, side, out) {
  const { pos, nrm, idx } = out, { pitch, len, hw, h } = o;
  // a thread lying on the leather: sunk at both ends, proud in the middle
  const V = [[-len / 2, -hw, -0.00012, -0.5, -0.6], [-len / 2, hw, -0.00012, -0.5, 0.6], [len / 2, hw, -0.00012, 0.5, 0.6], [len / 2, -hw, -0.00012, 0.5, -0.6],
    [-len * 0.28, 0, h, -0.15, 0], [len * 0.28, 0, h, 0.15, 0]];
  for (const ch of chains) {
    for (const w of walkChain(ch, pitch, pitch * 0.5)) {
      const n = [w[3], w[4], w[5]], t = [w[6], w[7], w[8]], b = cross3(n, t), base = pos.length / 3;
      for (const [a, s, e, lt, lb] of V) {
        const q = s + side;
        pos.push(w[0] + t[0] * a + b[0] * q + n[0] * e, w[1] + t[1] * a + b[1] * q + n[1] * e, w[2] + t[2] * a + b[2] * q + n[2] * e);
        const v = norm3([n[0] + t[0] * lt + b[0] * lb, n[1] + t[1] * lt + b[1] * lb, n[2] + t[2] * lt + b[2] * lb]);
        nrm.push(v[0], v[1], v[2]);
      }
      idx.push(base, base + 4, base + 1, base + 1, base + 4, base + 5, base + 1, base + 5, base + 2, base + 2, base + 5, base + 3,
        base + 3, base + 5, base + 4, base + 3, base + 4, base);
    }
  }
}

// Welts and stitching along the digit seams, crease lines over the straighter joints, binding
// and stitching round the back panel, the seam where the cuff is set in, the strap's edges.
// Returns extra parts in the same frame as `part`. lod 0 leaves out the stitching.
function sewGlove(hand, part, toLocal, lod) {
  const f = hand.pattern(part, toLocal);
  const tinted = (c, rough, amp) => (x, y, z, nx, ny, nz, o) => {
    const n = 1 + (vnoise(x * 420, y * 420, z * 420) - 0.5) * amp;
    o[0] = c[0] * n; o[1] = c[1] * n; o[2] = c[2] * n; o[3] = rough; o[4] = 0;
  };
  const blank = () => ({ pos: [], nrm: [], idx: [] });
  const welts = blank(), threads = blank(), lines = blank(), tapes = blank(), lips = blank();
  const welt = [[-0.0009, -0.00025], [0, 0.00048], [0.0009, -0.00025]];
  const stitch = { pitch: 0.0034, len: 0.0023, hw: 0.00042, h: 0.00034 };
  const line = [[-0.00034, 0.00012], [0.00034, 0.00012]];
  for (let i = 0; i < 5; i++) {
    for (const lv of [-0.77, 0.77]) {
      const ch = isoChains(part, f.fq[i], lv);
      stripAlong(ch, welt, 0.0026, welts);
      // the stitch row sits on the back of the digit, inboard of the welt
      if (lod > 0) stitchAlong(ch, stitch, lv > 0 ? -0.0021 : 0.0021, threads);
      stripAlong(isoChains(part, f.fqPalm[i], lv), welt, 0.0026, welts);
    }
    // the seam that closes the knuckle pad across the back of the finger
    if (i < 4) stripAlong(isoChains(part, f.crease, i + hand.padStop), welt, 0.0026, welts);
    // creases across the back of the joints that are not bent tight
    const d = hand.digits[i];
    for (let k = 0; k < 2; k++) {
      if (d.flex[k] > 0.9) continue;
      for (const off of [-0.0034, -0.0012, 0.0012, 0.0034]) stripAlong(isoChains(part, f.crease, i + d.seg[k + 1].s0 + off), line, 0.002, lines);
    }
  }
  // back panel: leather binding tape with a stitch row on it
  const edge = isoChains(part, f.pan, 0.0004);
  stripAlong(edge, [[-0.0017, -0.0002], [-0.0013, 0.0005], [0.0013, 0.0005], [0.0017, -0.0002]], 0.003, tapes);
  if (lod > 0) stitchAlong(edge, { ...stitch, h: 0.0005 + stitch.h }, 0, threads);
  // the seam down the outer edge of the hand, where back and palm meet
  const outer = isoChains(part, f.rim, 0);
  stripAlong(outer, welt, 0.003, welts);
  if (lod > 0) stitchAlong(outer, stitch, 0.0021, threads);
  // cuff: the seam that sets it into the hand, and the edges of the strap
  stripAlong(isoChains(part, f.join, 0.0012), welt, 0.003, welts);
  const lip = [[-0.0006, -0.0003], [0, 0.0004], [0.0006, -0.0003]];
  for (const sg of [-1, 1]) stripAlong(isoChains(part, f.cs, hand.strapAt + sg * hand.strapHW), lip, 0.003, lips);
  return [paintPart(welts, tinted(WELT, 0.6, 0.5)), paintPart(threads, tinted(THREAD, 0.7, 0.3)), paintPart(lines, tinted([LEATHER[0] * 0.42, LEATHER[1] * 0.42, LEATHER[2] * 0.42], 0.7, 0.4)),
    paintPart(tapes, tinted([LEATHER_SIDE[0] * 1.15, LEATHER_SIDE[1] * 1.15, LEATHER_SIDE[2] * 1.15], 0.55, 0.5)), paintPart(lips, tinted([0.05, 0.05, 0.055], 0.7, 0.3))]
    .filter((p) => p.idx.length > 0);
}

// ── right hand gripping the axe head ─────────────────────────────────────
// Cane grip: palm on top of the head, index finger down the near side of the pick and hooked
// under it, the other three over the top and down the far side, thumb round the shaft under
// the head.
// R = rotation hand-local → axe frame (row-major), then translation T.
// The head sits turned under the hand: HEAD_TURN clockwise seen from above, about the shaft, from the
// heading the simulation gives the pick. The rig turns the axe by that much (HAND.turn) and the glove is
// modelled in the turned frame, so the wrist, the forearm and the spike stay exactly where they were:
// only the head (and the print on the shaft) comes round, the adze clear of the wrist on the thumb side.
const HEAD_TURN = 24 * DEG;
const GRIP = (() => {
  const cT = Math.cos(HEAD_TURN), sT = Math.sin(HEAD_TURN), turn = [cT, 0, sT, 0, 1, 0, -sT, 0, cT];
  const R0 = eulerYXZ(-20 * DEG, -12 * DEG, 10 * DEG), R = [];
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) R.push(turn[i * 3] * R0[j] + turn[i * 3 + 1] * R0[3 + j] + turn[i * 3 + 2] * R0[6 + j]);
  // the index knuckle rides just above the top edge of the head, ahead of the shaft
  const anchorLocal = [-0.031, 0.0, -0.092], anchorAxe = mul3(turn, [-0.0125, 0.7625, -0.036]);
  const ra = mul3(R, anchorLocal);
  const T = [anchorAxe[0] - ra[0], anchorAxe[1] - ra[1], anchorAxe[2] - ra[2]];
  const toLocal = (p) => mulT3(R, [p[0] - T[0], p[1] - T[1], p[2] - T[2]]);
  // The glove itself ends in a short stub at the wrist; the gauntlet is a separate piece that
  // runs up the forearm wherever the arm comes from (buildGauntlet). forearmDir is the way the
  // forearm leaves the wrist when the hand rests on a planted axe, in the axe frame.
  const forearmDir = mul3(turn, norm3([-0.35, 0.91, 0.23]));
  const cuffDir = mulT3(R, forearmDir);
  const pose = {
    // a closed fist: the blade passes between the middle and ring fingers, two fingers curl down each
    // face of the head and their tips come back under the pick against the collar
    fingers: [
      { splay: 2, curl: [54, 88, 46], drift: [-0.10, 0.0, 0.10], shift: [-0.004, 0, 0] },
      { splay: 2, curl: [56, 90, 48], drift: [-0.12, -0.04, 0.0], shift: [-0.008, 0, 0] },
      { splay: 0, curl: [58, 90, 48], drift: [0.10, 0.04, 0.0], shift: [0.003, 0, 0] },
      { splay: 2, curl: [62, 88, 46], drift: [0.06, 0.0, -0.08], shift: [0.002, 0, 0] },
    ],
    // thumb: out round the edge of the adze, then forward down the near face to close on the index finger
    thumb: [null, [-0.037, 0.751, 0.031], [-0.041, 0.729, 0.013], [-0.037, 0.713, -0.005]].map((p) => (p ? toLocal(p) : [-0.028, -0.010, -0.024])),
    cuffDir, cuffPre: 0.016, cuffPost: 0.022, cuffTuck: 0.004, cuffR0: 0.0305, cuffR1: 0.0318, strapAt: 0.012,
  };
  return { R, T, pose, forearmDir };
})();

const r4 = (v) => v.map((q) => Math.round(q * 1e4) / 1e4);
// Wrist joint and resting forearm direction in the axe frame; length of gauntlet that shows between
// the wrist and the end of the sleeve, and how far it runs on inside the sleeve.
export const HAND = { joint: r4(GRIP.T), forearmDir: r4(GRIP.forearmDir), gauntlet: 0.052, tuck: 0.014, turn: HEAD_TURN };

// The glove's gauntlet: modelled along +Y from inside the sleeve (y = 0) down to the wrist.
export function buildGauntlet() {
  return buildLimb(HAND.gauntlet + HAND.tuck, 0.0362, 0.0312, GLOVE_CUFF, 0.66, { kind: 'leather', wrinkle: 0.0016 });
}

// Marks a glove for the prop shader (fab.z = HIDE: worn leather, not cloth).
const HIDE = 0.2;
function hideAttr(g) {
  const n = g.attributes.position.count, fab = new Float32Array(n * 4);
  for (let i = 0; i < n; i++) { fab[i * 4 + 2] = HIDE; fab[i * 4 + 3] = 1; }
  g.setAttribute('fab', new THREE.BufferAttribute(fab, 4));
  return g;
}

export function buildGloveOnAxe() {
  const { R, T, pose } = GRIP, hand = makeHand(pose);
  const mn = [1e9, 1e9, 1e9], mx = [-1e9, -1e9, -1e9];
  for (const q of hand.bb) {
    const p = mul3(R, q);
    for (let a = 0; a < 3; a++) { mn[a] = Math.min(mn[a], p[a] + T[a] - q[3] - 0.006); mx[a] = Math.max(mx[a], p[a] + T[a] + q[3] + 0.006); }
  }
  const toLocal = (x, y, z, o, dir) => {
    const px = dir ? x : x - T[0], py = dir ? y : y - T[1], pz = dir ? z : z - T[2];
    o[0] = R[0] * px + R[3] * py + R[6] * pz; o[1] = R[1] * px + R[4] * py + R[7] * pz; o[2] = R[2] * px + R[5] * py + R[8] * pz;
  };
  const l = [0, 0, 0], ln = [0, 0, 0];
  const field = (x, y, z) => {
    toLocal(x, y, z, l, false);
    const d = hand.sdf(l[0], l[1], l[2]);
    return d > 0.006 ? d : Math.max(d, 0.0012 - axeClearance(x, y, z));
  };
  const paint = (x, y, z, nx, ny, nz, o) => {
    toLocal(x, y, z, l, false); toLocal(nx, ny, nz, ln, true);
    hand.paint(l[0], l[1], l[2], ln[0], ln[1], ln[2], o);
    // contact shadow where the leather closes on the steel
    const k = 0.45 + 0.55 * sstep(0.0012, 0.008, axeClearance(x, y, z));
    o[0] *= k; o[1] *= k; o[2] *= k;
  };
  const part = meshSDF(field, mn, mx, 0.0027, paint);
  return hideAttr(combineParts([part, ...sewGlove(hand, part, toLocal, 1), transformPart(hand.buckle(), R, T)]));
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
    cuffDir: [0, 0, 1], cuffPre: 0.016, cuffPost: 0.070, cuffTuck: 0.012, cuffR0: 0.0305, cuffR1: 0.0355, strapAt: 0.014,
  };
  const hand = makeHand(pose);
  const part = meshSDF(hand.sdf, hand.min, hand.max, 0.003, hand.paint);
  const parts = [part, ...sewGlove(hand, part, (x, y, z, o) => { o[0] = x; o[1] = y; o[2] = z; }, 0), hand.buckle()];
  // mirror to a left hand and stand it up: (x, y, z) → (−y, z − cuffPost, x)
  for (const p of parts) transformPart(p, [0, -1, 0, 0, 0, 1, 1, 0, 0], [0, -pose.cuffPost, 0]);
  return hideAttr(combineParts(parts));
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
// The webbing is old and dirty: a dull rust that all but disappears against the boot in shade. What snow
// sticks to a boot is a thin wet film and a few crumbs, greyer than the drift it came from.
const BOOT_STRAP = [0.105, 0.036, 0.021];
const BOOT_SNOW = [0.50, 0.52, 0.56];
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
  const thr = 0.75 - 0.05 * sstep(0.09, 0.03, yy) - 0.05 * sstep(-0.07, -0.14, z);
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
    // trouser cuff: dark brown-grey softshell (the legs' TROUSER in climber.js), folds lighter on the ridges, a stitched hem
    const k = (1 + cuffFold(x, y, z) * 0.22 + n2 * 0.25) * (1 - 0.2 * sstep(0.012, 0.008, y - cuffHem(x, z))) * (ny < -0.35 ? 0.3 : 1);
    r = 0.090 * k; g = 0.077 * k; b = 0.065 * k; rough = 0.86;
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
    const dust = sstep(0.5, 0.8, fbm(x * 150 + 5, y * 150, z * 150 + 3)) * sstep(0.25, 0.85, ny) * (0.04 + 0.12 * sstep(-0.05, -0.13, z));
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
  // anti-balling plate lip, a grimy yellow, wrapped round the outside of the rails
  const lipPaint = (x, y, z, nx, ny, nz, o) => {
    const k = 1 + (fbm(x * 90, y * 90, z * 90) - 0.5) * 0.5;
    o[0] = 0.15 * k; o[1] = 0.13 * k; o[2] = 0.045 * k; o[3] = 0.7; o[4] = 0;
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
    parts.push(s.build(flatPaint([0.13, 0.12, 0.10], 0.7, 0), 40));
  }

  // ── snow carried on the crampon ──
  {
    const s = new Soup();
    let seed = 1;
    const lump = (c, r) => snowClump(s, c, r, seed++ * 3.71);
    tips.forEach(([root, apex], i) => {
      const h = hash3(i, 7, 3), k = 0.1 + 0.3 * hash3(i, 2, 9), q = 0.0035 + 0.004 * h;
      if (h > 0.55) lump([mix(root[0], apex[0], k), root[1] - 0.001, mix(root[2], apex[2], k)], [q, q * 0.7, q * 1.3]);
      if (h < 0.3) lump([root[0], root[1] + 0.002, root[2] + (h - 0.3) * 0.08], [0.004, 0.003, 0.012 + 0.012 * h]);   // smear along the rail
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
//   stiff           amplitude (m) of the broad, flat-faced folds of a stiff shell: a few along the
//                   limb, winding obliquely round it, their faces catching the light one by one
//   band            { from, to, color } along 0..1. On a shell sleeve with to > 0.85 this is the
//                   cuff (its colour also names the top panel); otherwise a plain colour band
//   kind            'shell' | 'softshell' (default: from the brightness of the colour)
//   panel           false | { color, top, under } (degrees around the limb, 90 = +Z)
//   cuff            false to keep a plain band;  cuffColor
//   mirror          true for the left-hand copy (the panel then sits on -X)
//   slack           how far the loose cloth wanders off the limb, as a multiple of the usual
//   lobes           amplitude (m) of the bulges round the limb where cloth bunches over the far joint:
//                   seen end-on, a bent knee then has a broken outline instead of a circle
//   taut            'far' | 'start': the end where the cloth is drawn tight over the outside of a bent
//                   joint (+Z, the kneecap side). Its compression folds fade there and over the cap, which
//                   keeps only the broad bulges: cloth over a knee, neither a ball nor a quilted one
//   seed            fold pattern (default: differs for each limb built)
//   radialSegments, lengthSegments
// Besides position / normal / color / pbr the geometry carries
//   fab = (weave u, weave v, cloth class: 1 shell · 0.5 softshell or knit, exposure 1..0 in creases)
// which the prop shader uses for the weave, the fabric sheen and the shading of folds. On a stiff shell
// the class also carries how far a fold stands off the limb: 1 lying on it … 2 a crest standing clear.
const WEAVE_PITCH = 0.0045;          // one ripstop square, metres
let limbSerial = 0;
export function buildLimb(length, r0, r1, colorLinear, rough, opts = {}) {
  const L = length, wr = opts.wrinkle || 0, band = opts.band || null, TAU = 2 * Math.PI;
  const lum = 0.2126 * colorLinear[0] + 0.7152 * colorLinear[1] + 0.0722 * colorLinear[2];
  const shell = (opts.kind || (lum < 0.08 ? 'softshell' : 'shell')) === 'shell';
  // cloth class for the shader: 1 shell · 0.5 softshell or knit · HIDE glove leather (no weave, a leather grain instead)
  const CLS = opts.kind === 'leather' ? HIDE : shell ? 1 : 0.5, cuffCls = opts.cuffKind === 'shell' ? 1 : 0.5;
  const cuffOn = !!(wr && shell && band && band.to > 0.85 && opts.cuff !== false);
  const sC = cuffOn ? Math.max(band.from, 1 - (opts.cuffLen || 0.048) / L) : 9, HEM = 0.009, sTop = cuffOn ? 1 + HEM / L : 1;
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
  const o = { r: 0, f: 0, vis: 1, tab: 0, dy: 0, loft: 0 };
  const taut = wr ? (opts.taut === 'far' ? 1 : opts.taut === 'start' ? -1 : 0) : 0;
  const stiff = wr && shell ? (opts.stiff || 0) : 0, lam3 = 0.088, s3 = seed % 2 < 1 ? -1 : 1;
  // fold profiles: cloth does not stretch, so folds are flat faces meeting in creases, not pillows
  const shingle = (q) => { const t = q - Math.floor(q); return (t < 0.3 ? t / 0.3 : (1 - t) / 0.7) - 0.5; };
  const pipe = (q) => { const d = q - Math.round(q); return Math.exp(-((d / 0.16) ** 2)) - 0.28; };
  const facet = (q) => { const t = q - Math.floor(q); return (t < 0.44 ? t / 0.44 : (1 - t) / 0.56) - 0.5; };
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
    f += A2 * (stiff ? 0.5 : 1) * pipe(q2) * (1 - 0.5 * wMax) * sstep(0.2, 0.5, nz(y, 1.2, 9, 41));
    // a few sharp pinched creases
    const rdg = 1 - Math.abs(2 * nz(y, 2.1, 19, 61) - 1);
    f += wr * 0.3 * Math.pow(rdg, 6);
    if (stiff) {
      // stiff shell: broad faces a few centimetres wide meeting in creases, one set winding each way.
      // The faces that look back up the limb are the wider ones: they are what a low sun behind the
      // shoulder lights, one fold after another, while the rest of the sleeve lies in its own shade.
      const q3 = y / lam3 + s3 * 2 * phi / TAU + (nz(y, 0.8, 5, 101) - 0.5) * 1.6;
      f += stiff * facet(q3) * (0.3 + 0.7 * sstep(0.28, 0.58, nz(y, 1.0, 6, 111)));
      const q4 = y / (lam3 * 0.55) - s3 * 3 * phi / TAU + (nz(y, 1.3, 9, 121) - 0.5) * 2.2;
      f += stiff * 0.32 * facet(q4) * sstep(0.42, 0.72, nz(y, 1.6, 8, 131));
    }
    return f;
  };
  // Surface point of the garment between the ends. side: which face of a doubled ring.
  const shape = (phi, s, side, seam) => {
    const y = s * L, base = mix(r0, r1, clamp(s, 0, 1));
    cph = Math.cos(phi); sph = Math.sin(phi);
    o.tab = 0; o.dy = 0; o.loft = 0; o.f = 0;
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
    r += wr * (shell ? 1.5 : 0.5) * (opts.slack || 1) * (vnoise(cph * 0.9 + seed, y * 7, sph * 0.9 + 4) + 0.5 * vnoise(cph * 1.9 + seed, y * 15, sph * 1.9 + 9) - 0.75) * 1.3;
    r += (shell ? 0.005 : 0.002) * Math.pow(Math.max(0, -Math.sin(phi)), 1.5) * Math.pow(Math.sin(Math.PI * clamp(s, 0, 1)), 0.7);   // slack hangs on the -Z side
    if (opts.lobes) r += opts.lobes * 2 * (nz(y, 2.9, 5, 141) - 0.5 + 0.5 * (nz(y, 5.3, 9, 151) - 0.5)) * (0.35 + 0.65 * Math.exp(-(((L - y) / 0.13) ** 2)));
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
    if (taut) f *= 1 - 0.85 * sstep(0.10, 0.02, taut > 0 ? L - y : y) * sstep(-0.35, 0.45, sph);
    if (seam === 2) { f -= 0.0011; vis -= 0.4; } else if (seam === 1) { f += 0.0003; vis -= 0.1; }
    o.r = r + f; o.f = f;
    o.vis = clamp(vis - clamp(-f / (wr * 0.8), 0, 1) * 0.7, 0, 1);
    if (stiff) o.loft = sstep(0.0015, 0.0075, f);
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
      let r, y, th = c.phi, vis = 1, cls = CLS, base = colorLinear, rg = rough, shade = 1, garment = true;
      if (row.kind === 1) {
        const s = row.s;
        shape(c.phi, s, row.side, c.seam);
        r = o.r; y = s * L + o.dy; vis = o.vis; th += twist(s);
        if (CLS === 1) cls = 1 + o.loft;
        const cs = s + row.side * 1e-4;
        if (cuffOn && cs > sC) {
          base = cuffCol; cls = cuffCls; garment = false; rg = Math.min(1, rough + 0.08);
          if (o.tab > 0) { base = [mix(cuffCol[0], tabCol[0], o.tab), mix(cuffCol[1], tabCol[1], o.tab), mix(cuffCol[2], tabCol[2], o.tab)]; }
        } else if (band && !cuffOn && cs > band.from && cs < band.to) base = band.color;
        else if (c.panel) base = panelCol;
      } else if (row.kind === 3) {
        r = row.r; y = row.y; vis = row.vis; th += twist(1); cls = 0.5;
        base = [mix(cuffCol[0], DARK[0], row.dark), mix(cuffCol[1], DARK[1], row.dark), mix(cuffCol[2], DARK[2], row.dark)];
      } else {
        // end dome: the relief of the garment runs on over it (as if the limb continued) and dies only close
        // to the pole, so a bent joint shows as bunched cloth with a broken outline, not as a ball
        const a = row.a, ca = Math.cos(a), far = row.kind === 2, rr = far ? r1 : r0;
        shape(c.phi, far ? 1 + rr * a / L : -rr * a / L, 0, c.seam);
        // the far dome is the taut cap over the joint, a touch proud; the start dome hides inside it
        const sc = 1 + (far ? 0.0025 : -0.002) / rr * sstep(0, 0.6, a);
        // broad bulges last almost to the pole; folds die sooner, and sooner still on a taut cap
        const fk = ca * ca * ((far ? taut > 0 : taut < 0) ? ca * ca : 1);
        r = (rr + (o.r - o.f - rr) * (wr ? Math.sqrt(ca) : ca * ca) + o.f * fk) * ca * sc; y = far ? L + rr * Math.sin(a) * sc : -rr * Math.sin(a) * sc;
        vis = o.vis * (1 - 0.5 * Math.sin(a)); th += twist(far ? 1 : 0);
        if (c.panel) base = panelCol;
        if (band && !cuffOn && far && band.to >= 1) base = band.color;
      }
      pos[k * 3] = r * Math.cos(th); pos[k * 3 + 1] = y; pos[k * 3 + 2] = r * Math.sin(th);
      if (wr) shade = 1 + (vnoise(pos[k * 3] * 38 + seed, y * 38, pos[k * 3 + 2] * 38) - 0.5) * 0.12;
      col[k * 3] = base[0] * shade; col[k * 3 + 1] = base[1] * shade; col[k * 3 + 2] = base[2] * shade;
      // roughness; the metal slot of a garment carries "on a seam" as a negative value (1 on the
      // seam line, half that 2 mm away) for the stitching in the prop shader
      pbr[k * 2] = rg; pbr[k * 2 + 1] = wr && garment && CLS >= 0.5 && row.kind !== 3 ? -0.5 * c.seam : 0;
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
    // a soft pack, fuller low down, rounding into the back
    const pack = smin(ellipsoidd(x, y - 0.25, z - 0.16, 0.13, 0.15, 0.085), ellipsoidd(x, y - 0.40, z - 0.145, 0.115, 0.12, 0.07), 0.05);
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
