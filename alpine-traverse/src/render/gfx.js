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
    float cover = smoothstep(.34, .60, fbm(uv * .33 + 9.));
    float wisp = fbm(uv * vec2(2.2, 17.) + warp * 2.);
    float a = smoothstep(.50, .76, n) * cover * (.35 + .65 * wisp) * smoothstep(.015, .22, d.y) * .88;
    vec3 cc = mix(vec3(.95, .93, .92), vec3(1.25, 1.12, .98), max(dot(d, uSunDir), 0.) * .6 + .25);
    col = mix(col, cc, a);
  }
  gl_FragColor = vec4(finish(col) * uFade, 1.);
}
`;

// Sun shadows. Three depth maps share one fixed light frame:
//   c0    a tight box around the climber (about 2 mm texels), redrawn every frame;
//   near  the surrounding 18 m (under 1 cm texels), redrawn every frame;
//   far   the whole near region, drawn once.
// The two moving boxes are off-centre windows of one light camera that never
// moves or turns, snapped to whole texels: a world point always lands on the
// same texel with the same depth, so edges do not crawl as the player walks.
const SH = {
  plane: 60, zNear: 5, zFar: 125, // light camera plane (metres toward the sun from the origin) and its depth range
  near: { hw: 9, hh: 6, dy: 0 }, // half extents in the light frame, metres
  c0: { hw: 2.4, hh: 1.6, dy: 0.4 }, // dy: centred above the feet, so the box holds the ground around them and the head
  sunRadius: 0.00465, // tan of the sun's angular radius: penumbra radius per metre behind the caster
  maxPenumbra: 0.035, // widest filter radius, metres (casters about 7.5 m away)
  bias: 0.0003, // metres along the light. Terrain is drawn by its faces turned away from the sun, so lit ground needs none
};
// Appended to every caster's fragment shader: the depth also goes to the
// colour target in two bytes, which the shading reads to find how far the
// casters around a point are.
const SH_PACK = /* glsl */ `
void main() {
  shCasterMain();
  highp float z = gl_FragCoord.z * 255.;
  gl_FragColor = vec4(floor(z) / 255., fract(z), 0., 1.);
}
`;

class Shadows {
  constructor(shared, size) {
    this.shared = shared;
    this.size = size;
    this.farSize = Math.min(size * 2, 4096);
    const mk = (n, format) => {
      const rt = new THREE.WebGLRenderTarget(n, n, {
        depthBuffer: true, stencilBuffer: false, generateMipmaps: false,
        format, type: THREE.UnsignedByteType, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter,
      });
      rt.depthTexture = new THREE.DepthTexture(n, n, THREE.UnsignedIntType);
      rt.depthTexture.compareFunction = THREE.LessEqualCompare;
      rt.depthTexture.minFilter = rt.depthTexture.magFilter = THREE.LinearFilter;
      return rt;
    };
    this.c0 = mk(size, THREE.RedFormat);
    this.near = mk(size, THREE.RGFormat); // colour = packed depth for the caster search
    this.near.texture.minFilter = this.near.texture.magFilter = THREE.LinearFilter; // the two bytes decode linearly
    this.far = mk(this.farSize, THREE.RedFormat);
    this.sun = new THREE.Vector3(SUN[0], SUN[1], SUN[2]).normalize();
    const dyn = () => {
      const cam = new THREE.OrthographicCamera(-1, 1, 1, -1, SH.zNear, SH.zFar);
      cam.position.copy(this.sun).multiplyScalar(SH.plane);
      cam.up.set(0, 1, 0);
      cam.lookAt(0, 0, 0);
      cam.updateMatrixWorld(true);
      cam.matrixWorldInverse.copy(cam.matrixWorld).invert();
      return cam;
    };
    this.camNear = dyn();
    this.cam0 = dyn();
    this.right = new THREE.Vector3().setFromMatrixColumn(this.camNear.matrixWorld, 0);
    this.up = new THREE.Vector3().setFromMatrixColumn(this.camNear.matrixWorld, 1);
    this.camFar = new THREE.OrthographicCamera(-1, 1, 1, -1, 1, 300);
    const depth = SH.zFar - SH.zNear;
    this.biasNear = SH.bias / depth;
    const U = (v) => ({ value: v });
    shared.uShNear.value = this.near.depthTexture;
    shared.uShFar.value = this.far.depthTexture;
    shared.uShC0 = U(this.c0.depthTexture);
    shared.uShRaw = U(this.near.texture);
    shared.uShC0R = U(new THREE.Vector4(1, 1, 0, 0));
    shared.uShGeo = U(new THREE.Vector4(0.5 / SH.c0.hw, 0.5 / SH.c0.hh, 0.5 / SH.near.hw, 0.5 / SH.near.hh));
    shared.uShPen = U(new THREE.Vector4(depth, SH.sunRadius, SH.maxPenumbra, SH.maxPenumbra));
    shared.uShOfs = U(new THREE.Vector3(this._lift((2 * SH.c0.hw) / size), this._lift((2 * SH.near.hw) / size), 0));
    this.farDone = false;
    this.fitFar();
    this.fitNear(0, 0, 0);
  }

  // Receivers call with a point 4 mm off the surface; a map whose filter is
  // wider than that needs the rest of a texel (metres) added.
  _lift(texel) { return Math.max(0, 1.15 * texel - 0.004); }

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
    this.shared.uShInfo.value.y = 1 / this.farSize;
    this.shared.uShOfs.value.z = this._lift(Math.max(cam.right - cam.left, cam.top - cam.bottom) / this.farSize);
    this.biasFar = 0.03 / (cam.far - cam.near);
  }

  // Centre both moving boxes on a point at the climber's feet.
  fitNear(x, y, z) {
    const lx = x * this.right.x + y * this.right.y + z * this.right.z;
    const ly = x * this.up.x + y * this.up.y + z * this.up.z;
    const fit = (cam, box) => {
      // Whole texels only, so the map does not shimmer as the player moves.
      const tx = (2 * box.hw) / this.size, ty = (2 * box.hh) / this.size;
      const cx = Math.round(lx / tx) * tx, cy = Math.round((ly + box.dy) / ty) * ty;
      cam.left = cx - box.hw; cam.right = cx + box.hw; cam.bottom = cy - box.hh; cam.top = cy + box.hh;
      cam.updateProjectionMatrix();
    };
    fit(this.camNear, SH.near);
    fit(this.cam0, SH.c0);
    const n = this.camNear, c = this.cam0;
    this.shared.uShNearM.value.multiplyMatrices(n.projectionMatrix, n.matrixWorldInverse);
    this.shared.uShC0R.value.set(SH.near.hw / SH.c0.hw, SH.near.hh / SH.c0.hh, (n.left - c.left) / (2 * SH.c0.hw), (n.bottom - c.bottom) / (2 * SH.c0.hh));
    this.shared.uShInfo.value.x = 1 / this.size;
  }

  // Render every caster of the scene with its depth material. Asking for the
  // near map draws both moving boxes.
  render(renderer, scene, cam, target) {
    const swapped = [];
    scene.traverse((o) => {
      if (!o.isMesh && !o.isInstancedMesh) return;
      const dm = o.userData.depthMaterial;
      if (dm && (o.visible || o.userData.shadowOnly)) { swapped.push([o, o.material, o.visible]); o.material = this._caster(dm); o.visible = true; }
      else { swapped.push([o, o.material, o.visible]); o.visible = false; }
    });
    const prevBg = scene.background, prevAlpha = renderer.getClearAlpha();
    const prevCol = renderer.getClearColor(new THREE.Color());
    renderer.setClearColor(0xffffff, 1); // packed depth of "nothing here" = the far plane
    for (const [c, t] of target === this.near ? [[this.cam0, this.c0], [cam, target]] : [[cam, target]]) {
      renderer.setRenderTarget(t);
      renderer.clear();
      renderer.render(scene, c);
    }
    renderer.setRenderTarget(null);
    renderer.setClearColor(prevCol, prevAlpha);
    for (const [o, m, vis] of swapped) { o.material = m; o.visible = vis; }
    scene.background = prevBg;
  }

  // Depth materials come from the modules that own the meshes; here each one
  // gets the packed-depth output added, once.
  _caster(dm) {
    if (dm.userData.shCaster) return dm;
    dm.userData.shCaster = true;
    const re = /void\s+main\s*\(\s*(?:void)?\s*\)/;
    if (dm.isShaderMaterial && re.test(dm.fragmentShader)) {
      dm.fragmentShader = dm.fragmentShader.replace(re, 'void shCasterMain()') + SH_PACK;
      dm.needsUpdate = true;
    }
    return dm;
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
      uSkyAmb: U(new THREE.Vector3(0.078, 0.158, 0.315)),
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
