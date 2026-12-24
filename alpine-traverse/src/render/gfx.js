// Frame orchestration: shared lighting uniforms, sun shadow cascades, sky,
// far/near depth partition and the final tone-mapped output.
import * as THREE from 'three';
import { SUN, NEAR } from '../sim/terrain.js';
import { POSE } from '../sim/player.js';
import { COMMON } from './glsl.js';
import { TerrainRender } from './terrainRender.js';

const H_FOV = 85; // degrees, rectilinear

const SKY_FRAG = /* glsl */ `
${COMMON}
uniform float uFade;
varying vec3 vDir;
void main() {
  vec3 d = normalize(vDir);
  vec3 col = skyColor(d);
  // Thin cirrus streaks high in the sky.
  if (d.y > .015) {
    vec2 uv = d.xz / (d.y + .16);
    uv = mat2(.80, -.60, .60, .80) * uv;
    float warp = fbm(uv * .9 + 3.);
    float n = fbm(uv * vec2(.55, 3.4) + warp * 1.3);
    float cover = smoothstep(.40, .66, fbm(uv * .33 + 9.));
    float wisp = fbm(uv * vec2(2.2, 17.) + warp * 2.);
    float a = smoothstep(.50, .76, n) * cover * (.35 + .65 * wisp) * smoothstep(.015, .22, d.y) * .62;
    vec3 cc = mix(vec3(.95, .93, .92), vec3(1.25, 1.12, .98), max(dot(d, uSunDir), 0.) * .6 + .25);
    col = mix(col, cc, a);
  }
  gl_FragColor = vec4(finish(col) * uFade, 1.);
}
`;

class Shadows {
  constructor(shared, size) {
    this.shared = shared;
    this.size = size;
    const mk = () => {
      const rt = new THREE.WebGLRenderTarget(size, size, { depthBuffer: true, stencilBuffer: false, generateMipmaps: false });
      rt.depthTexture = new THREE.DepthTexture(size, size, THREE.UnsignedIntType);
      rt.depthTexture.compareFunction = THREE.LessEqualCompare;
      rt.depthTexture.minFilter = rt.depthTexture.magFilter = THREE.LinearFilter;
      return rt;
    };
    this.near = mk();
    this.far = mk();
    this.camNear = new THREE.OrthographicCamera(-7, 7, 5.5, -5.5, 1, 90);
    this.camFar = new THREE.OrthographicCamera(-1, 1, 1, -1, 1, 300);
    this.sun = new THREE.Vector3(SUN[0], SUN[1], SUN[2]);
    this.pv = new THREE.Matrix4();
    shared.uShNear.value = this.near.depthTexture;
    shared.uShFar.value = this.far.depthTexture;
    this.farDone = false;
    this.fitFar();
  }

  fitFar() {
    // Tight light-space box around the baked near region.
    const cam = this.camFar;
    const c = new THREE.Vector3((NEAR.x0 + NEAR.x1) / 2, 0, (NEAR.z0 + NEAR.z1) / 2);
    cam.position.copy(c).addScaledVector(this.sun, 160);
    cam.up.set(0, 1, 0);
    cam.lookAt(c);
    cam.updateMatrixWorld(true);
    const inv = cam.matrixWorldInverse.copy(cam.matrixWorld).invert();
    const b = new THREE.Box3();
    const v = new THREE.Vector3();
    for (const x of [NEAR.x0, NEAR.x1]) for (const z of [NEAR.z0, NEAR.z1]) for (const y of [-34, 12]) b.expandByPoint(v.set(x, y, z).applyMatrix4(inv));
    cam.left = b.min.x; cam.right = b.max.x; cam.bottom = b.min.y; cam.top = b.max.y;
    cam.near = -b.max.z - 2; cam.far = -b.min.z + 2;
    cam.updateProjectionMatrix();
    this.shared.uShFarM.value.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
    this.shared.uShInfo.value.y = 1 / this.size;
    this.biasFar = 0.03 / (cam.far - cam.near);
  }

  fitNear(x, y, z) {
    const cam = this.camNear;
    const c = new THREE.Vector3(x, y, z);
    cam.position.copy(c).addScaledVector(this.sun, 45);
    cam.up.set(0, 1, 0);
    cam.lookAt(c);
    cam.updateMatrixWorld(true);
    // Snap to shadow texels so the map does not shimmer as the player moves.
    const inv = new THREE.Matrix4().copy(cam.matrixWorld).invert();
    const o = new THREE.Vector3(0, 0, 0).applyMatrix4(inv);
    const tx = (cam.right - cam.left) / this.size, ty = (cam.top - cam.bottom) / this.size;
    const dx = o.x - Math.round(o.x / tx) * tx, dy = o.y - Math.round(o.y / ty) * ty;
    const right = new THREE.Vector3().setFromMatrixColumn(cam.matrixWorld, 0), up = new THREE.Vector3().setFromMatrixColumn(cam.matrixWorld, 1);
    cam.position.addScaledVector(right, dx).addScaledVector(up, dy);
    cam.updateMatrixWorld(true);
    cam.matrixWorldInverse.copy(cam.matrixWorld).invert();
    this.shared.uShNearM.value.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
    this.shared.uShInfo.value.x = 1 / this.size;
    this.biasNear = 0.004 / (cam.far - cam.near);
  }

  // Render every caster of the scene with its depth material.
  render(renderer, scene, cam, target) {
    const swapped = [];
    scene.traverse((o) => {
      if (!o.isMesh && !o.isInstancedMesh) return;
      const dm = o.userData.depthMaterial;
      if (dm && (o.visible || o.userData.shadowOnly)) { swapped.push([o, o.material, o.visible]); o.material = dm; o.visible = true; }
      else { swapped.push([o, o.material, o.visible]); o.visible = false; }
    });
    const prevBg = scene.background;
    renderer.setRenderTarget(target);
    renderer.clear();
    renderer.render(scene, cam);
    renderer.setRenderTarget(null);
    for (const [o, m, vis] of swapped) { o.material = m; o.visible = vis; }
    scene.background = prevBg;
  }
}

export class Gfx {
  constructor(canvas, world, opts = {}) {
    this.world = world;
    this.opts = opts;
    const r = this.renderer = new THREE.WebGLRenderer({ canvas, antialias: opts.msaa ?? true, powerPreference: 'high-performance', stencil: false });
    r.setPixelRatio(1);
    r.autoClear = false;
    r.toneMapping = THREE.NoToneMapping;
    r.outputColorSpace = THREE.SRGBColorSpace;
    r.info.autoReset = false;

    const U = (v) => ({ value: v });
    this.shared = {
      uSunDir: U(new THREE.Vector3(SUN[0], SUN[1], SUN[2])),
      uSunCol: U(new THREE.Vector3(1.0, 0.79, 0.53).multiplyScalar(3.1)),
      uSkyAmb: U(new THREE.Vector3(0.25, 0.47, 0.80).multiplyScalar(0.38)),
      uBounce: U(new THREE.Vector3(0.78, 0.70, 0.62).multiplyScalar(0.62)),
      uExposure: U(opts.exposure ?? 0.44),
      uRes: U(new THREE.Vector2(1920, 1080)),
      uShNear: U(null), uShFar: U(null),
      uShNearM: U(new THREE.Matrix4()), uShFarM: U(new THREE.Matrix4()),
      uShInfo: U(new THREE.Vector4(1 / 2048, 1 / 2048, 0, 1)),
      uShBias: U(new THREE.Vector2(0.0001, 0.0002)),
      uPx: U(0.001), uFade: U(1),
    };
    this.shadows = new Shadows(this.shared, opts.shadowSize ?? 2048);
    this.shared.uShBias.value.set(this.shadows.biasNear ?? 0.00005, this.shadows.biasFar);

    this.sceneFar = new THREE.Scene();
    this.sceneNear = new THREE.Scene();
    this.camNear = new THREE.PerspectiveCamera(55, 16 / 9, 0.04, 700);
    this.camFar = new THREE.PerspectiveCamera(55, 16 / 9, 60, 90000);

    const sky = new THREE.Mesh(
      new THREE.SphereGeometry(1, 24, 16),
      new THREE.ShaderMaterial({
        uniforms: this.shared,
        vertexShader: 'varying vec3 vDir; void main(){ vDir = position; gl_Position = projectionMatrix * viewMatrix * vec4(position * 40000. + cameraPosition, 1.); }',
        fragmentShader: SKY_FRAG, side: THREE.BackSide, depthTest: false, depthWrite: false,
      }),
    );
    sky.frustumCulled = false; sky.renderOrder = -10;
    this.sceneFar.add(sky);

    this.terrain = new TerrainRender(world, this.shared, opts);
    for (const m of this.terrain.staticFar) this.sceneFar.add(m);
    for (const m of this.terrain.staticNear) this.sceneNear.add(m);
    for (const L of this.terrain.clip) this.sceneNear.add(L.mesh);

    this.extras = []; // objects with update(pose, dt)
    this.pose = new Float64Array(POSE.SIZE);
    this.resize(canvas.clientWidth || 1920, canvas.clientHeight || 1080);
  }

  add(obj) { this.extras.push(obj); if (obj.object) this.sceneNear.add(obj.object); }

  resize(w, h) {
    this.renderer.setSize(w, h, false);
    const aspect = w / h;
    const vfov = 2 * Math.atan(Math.tan((H_FOV * Math.PI) / 360) / aspect);
    for (const c of [this.camNear, this.camFar]) { c.aspect = aspect; c.fov = (vfov * 180) / Math.PI; c.updateProjectionMatrix(); }
    this.shared.uPx.value = (2 * Math.tan(vfov / 2)) / h;
    this.shared.uRes.value.set(w, h);
    this.w = w; this.h = h;
  }

  _renderFarShadow() {
    const proxy = this.terrain.buildShadowProxy();
    const scene = new THREE.Scene();
    proxy.userData.depthMaterial = proxy.material;
    scene.add(proxy);
    for (const e of this.extras) if (e.staticShadowObject) scene.add(e.staticShadowObject());
    this.shadows.render(this.renderer, scene, this.shadows.camFar, this.shadows.far);
    proxy.geometry.dispose();
    for (const e of this.extras) if (e.staticShadowDone) e.staticShadowDone(this.sceneNear);
    this.shadows.farDone = true;
  }

  // pose: interpolated pose buffer for this frame.
  render(pose, dt) {
    const P = POSE, r = this.renderer;
    r.info.reset();
    const cx = pose[P.CAM], cy = pose[P.CAM + 1], cz = pose[P.CAM + 2];
    for (const c of [this.camNear, this.camFar]) {
      c.position.set(cx, cy, cz);
      c.rotation.set(pose[P.HPITCH], pose[P.HYAW], pose[P.HROLL], 'YXZ');
      c.updateMatrixWorld(true);
    }
    this.shared.uFade.value = 1 - pose[P.FADE];
    this.terrain.update(r, pose[P.PELVIS], pose[P.PELVIS + 2]);
    for (const e of this.extras) e.update(pose, dt, this);

    if (!this.shadows.farDone) this._renderFarShadow();
    this.shadows.fitNear(pose[P.PELVIS], pose[P.PELVIS + 1] - 0.9, pose[P.PELVIS + 2]);
    this.shared.uShBias.value.x = this.shadows.biasNear;
    this.shadows.render(r, this.sceneNear, this.shadows.camNear, this.shadows.near);

    r.setRenderTarget(null);
    r.setViewport(0, 0, this.w, this.h);
    r.clear();
    r.render(this.sceneFar, this.camFar);
    r.clearDepth();
    r.render(this.sceneNear, this.camNear);
  }
}
