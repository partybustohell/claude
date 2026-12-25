// Loose snow crumbs along the track, as one instanced mesh. The lumps that
// matter for the look of the track are modelled in the snow imprint field;
// these are the few that lie free on top of it, in the sun.
import * as THREE from 'three';
import { makePropMaterials } from './climber.js';

export class Scatter {
  constructor(gfx, world) {
    // A crumb of snow: a ball pressed out of round, lumpy, flat underneath.
    // Smooth all over: the broken edges that matter are in the snow surface itself.
    const base = new THREE.IcosahedronGeometry(1, 2);
    const pos = base.attributes.position;
    const sum = new Map(), key = (i) => `${Math.round(pos.getX(i) * 1e4)},${Math.round(pos.getY(i) * 1e4)},${Math.round(pos.getZ(i) * 1e4)}`;
    const keys = [];
    for (let i = 0; i < pos.count; i++) {
      keys.push(key(i));
      const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
      const k = 0.86 + 0.16 * Math.sin(x * 2.3 + 1.1) * Math.cos(z * 2.9 - 0.4) + 0.1 * Math.sin(y * 3.7 + x * 1.9 + 2.0) + 0.07 * Math.cos(z * 4.3 + y * 2.1);
      const yy = y * k * 0.8;
      pos.setXYZ(i, x * k, yy < -0.22 ? -0.22 - 0.25 * (-0.22 - yy) : yy, z * k);
    }
    base.computeVertexNormals();
    // The faces share no vertices: average the normals of those that coincide.
    const nor = base.attributes.normal;
    for (let i = 0; i < pos.count; i++) { let a = sum.get(keys[i]); if (!a) sum.set(keys[i], (a = [0, 0, 0])); a[0] += nor.getX(i); a[1] += nor.getY(i); a[2] += nor.getZ(i); }
    for (let i = 0; i < pos.count; i++) { const a = sum.get(keys[i]), l = Math.hypot(a[0], a[1], a[2]) || 1; nor.setXYZ(i, a[0] / l, a[1] / l, a[2] / l); }
    const n = pos.count;
    const col = new Float32Array(n * 3), pbr = new Float32Array(n * 2);
    for (let i = 0; i < n; i++) { col[i * 3] = 0.86; col[i * 3 + 1] = 0.88; col[i * 3 + 2] = 0.92; pbr[i * 2] = 0.95; }
    base.setAttribute('color', new THREE.BufferAttribute(col, 3));
    base.setAttribute('pbr', new THREE.BufferAttribute(pbr, 2));
    const D = world.imprints.debris;
    const { mat, depth } = makePropMaterials(gfx.shared, 1);
    const mesh = new THREE.InstancedMesh(base, mat, D.length);
    mesh.frustumCulled = false;
    mesh.userData.depthMaterial = depth;
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), e = new THREE.Euler(), s = new THREE.Vector3(), p = new THREE.Vector3();
    for (let i = 0; i < D.length; i++) {
      const d = D[i], r = d.seed;
      // Turned any way round, tipped a little: they lie on their flat side.
      e.set(((r * 41.7) % 1 - 0.5) * 0.5, r * 6.2832 * 5, ((r * 17.3) % 1 - 0.5) * 0.5);
      q.setFromEuler(e);
      s.set(d.s * (0.8 + 0.6 * ((r * 7) % 1)), d.s * (0.5 + 0.4 * ((r * 13) % 1)), d.s * (0.8 + 0.6 * ((r * 29) % 1)));
      p.set(d.x, world.imprints.surface(d.x, d.z) + s.y * 0.2, d.z);
      mesh.setMatrixAt(i, m.compose(p, q, s));
    }
    mesh.instanceMatrix.needsUpdate = true;
    this.object = mesh;
  }
  update() {}
}
