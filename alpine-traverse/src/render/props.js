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
const LEATHER = [0.35, 0.18, 0.088];
const LEATHER_SIDE = [0.165, 0.080, 0.039];
const LEATHER_PALM = [0.205, 0.120, 0.070];
const LEATHER_BACK = [0.105, 0.066, 0.045];
const GLOVE_FABRIC = [0.19, 0.205, 0.23];
const GLOVE_CUFF = [0.070, 0.056, 0.046];
const WEBBING = [0.016, 0.016, 0.019];
const THREAD = [0.50, 0.36, 0.21];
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

// Outline of the panel on the back of the hand, in (x, z). Angular, like a cut pattern piece.
const PANEL = [[-0.029, 0.012], [-0.034, -0.048], [-0.026, -0.078], [0.012, -0.081], [0.034, -0.068], [0.040, -0.046], [0.038, 0.012]];
const PANEL_EDGES = PANEL.map((a, i) => {
  const b = PANEL[(i + 1) % PANEL.length];
  let nx = b[1] - a[1], nz = -(b[0] - a[0]);
  const l = Math.hypot(nx, nz); nx /= l; nz /= l;
  if (nx * (0.003 - a[0]) + nz * (-0.03 - a[1]) > 0) { nx = -nx; nz = -nz; }   // outward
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
  const knuckle = [0, 1, 2, 3].map((i) => [digits[i].pts[0][0], digits[i].pts[0][1] + 0.0030, digits[i].pts[0][2] + 0.0035, FINGER_DEF[i].rad[0] + 0.0008]);
  const palmD = (x, y, z) => {
    let d = rboxd(x - 0.003, y + 0.002, z + 0.050, 0.040, 0.0130, 0.046, 0.012);
    for (let i = 0; i < 4; i++) {
      d = smin(d, rcd(meta[i], x, y, z), 0.010);
      const k = knuckle[i];
      d = smin(d, Math.hypot(x - k[0], y - k[1], z - k[2]) - k[3], 0.005);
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
const GRIP = (() => {
  const R = eulerYXZ(-20 * DEG, -12 * DEG, 10 * DEG);
  // the index knuckle rides the near top edge of the head just ahead of the shaft
  const anchorLocal = [-0.031, 0.0, -0.092], anchorAxe = [-0.0125, 0.7625, -0.036];
  const ra = mul3(R, anchorLocal);
  const T = [anchorAxe[0] - ra[0], anchorAxe[1] - ra[1], anchorAxe[2] - ra[2]];
  const toLocal = (p) => mulT3(R, [p[0] - T[0], p[1] - T[1], p[2] - T[2]]);
  const forearmDir = norm3([-0.10, 0.90, 0.36]);
  const cuffDir = mulT3(R, forearmDir);
  const pose = {
    fingers: [
      { splay: -24, curl: [26, 56, 36], drift: [-0.08, -0.02, 0.42] },
      { splay: 0, curl: [52, 58, 28], drift: [0.0, 0.0, 0.0] },
      { splay: 3, curl: [62, 88, 40], drift: [0.0, 0.0, 0.0] },
      { splay: 7, curl: [68, 88, 40], drift: [0.0, 0.0, 0.0] },
    ],
    thumb: [null, [-0.031, 0.744, 0.012], [-0.029, 0.720, -0.008], [-0.017, 0.702, -0.024]].map((p) => (p ? toLocal(p) : [-0.028, -0.010, -0.024])),
    cuffDir, cuffPre: 0.016, cuffPost: 0.070, cuffTuck: 0.012, cuffR0: 0.0305, cuffR1: 0.0355, strapAt: 0.012,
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
  return combineParts([part, ...sewGlove(hand, part, toLocal, 1), transformPart(hand.buckle(), R, T)]);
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
  return combineParts(parts);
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
