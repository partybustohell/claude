// Loose snow lumps along the track, as one instanced mesh. The lumps that
// matter for the look of the track are modelled in the snow imprint field;
// these are the few that lie free on top of it.
import * as THREE from 'three';
import { makePropMaterials } from './climber.js';

export class Scatter {
  constructor(gfx, world) {
    // A broken chunk: a coarse ball knocked out of round corner by corner, flat
    // underneath, with flat faces (the corners that meet keep meeting).
    const base = new THREE.IcosahedronGeometry(1, 1);
    const pos = base.attributes.position;
    const fr = (v) => v - Math.floor(v);
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
      const k = 0.62 + 0.62 * fr(Math.sin(x * 127.1 + y * 311.7 + z * 74.7) * 43758.5453);
      pos.setXYZ(i, x * k, Math.max(y * k * 0.8, -0.3), z * k);
    }
    base.computeVertexNormals();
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
      e.set(((r * 41.7) % 1 - 0.5) * 0.7, r * 6.2832 * 5, ((r * 17.3) % 1 - 0.5) * 0.7);
      q.setFromEuler(e);
      // Slabs and splinters more than balls.
      s.set(d.s * (0.7 + 0.9 * ((r * 7) % 1)), d.s * (0.35 + 0.5 * ((r * 13) % 1)), d.s * (0.7 + 0.9 * ((r * 29) % 1)));
      p.set(d.x, world.imprints.surface(d.x, d.z) + s.y * 0.22, d.z);
      mesh.setMatrixAt(i, m.compose(p, q, s));
    }
    mesh.instanceMatrix.needsUpdate = true;
    this.object = mesh;
  }
  update() {}
}
