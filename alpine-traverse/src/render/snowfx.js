// Snow in motion: grains and crumbs knocked loose by the boots and the axe,
// and wind-blown spindrift skimming the exposed crest. Both sit at the edge of
// visibility: real sizes, snow lighting, no sprites.
//
// Kicked snow is a fixed pool stepped on the simulation tick (onTick), so a
// replay throws exactly the same grains every time. Spindrift has no state at
// all: every particle's place is a function of the simulated time.
// Cost: two instanced draws in the near pass, nothing in the shadow pass.
//   ?snowfx=0 turns the whole thing off, ?snowfx=4 exaggerates it for inspection.
import * as THREE from 'three';
import { mergeVertices } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { TICK } from '../sim/world.js';
import { makeRng, sstep } from '../sim/mathx.js';
import { SUN } from '../sim/terrain.js';
import { COMMON, SURFACE } from './glsl.js';

// ------------------------------------------------------------------ wind
// The crest is exposed from about z = -6; beside the buttress the air is still.
const exposure = (z) => sstep(-5.0, -6.5, z);
// Gust factor of the wind speed and its integral ("distance blown" clock).
const gust = (t) => 1 + 0.35 * Math.sin(0.5 * t) + 0.2 * Math.sin(1.3 * t + 1);
const gustInt = (t) => t - 0.7 * Math.cos(0.5 * t) - (0.2 / 1.3) * Math.cos(1.3 * t + 1);

// ----------------------------------------------------------- kicked snow
const NG = 672, NC = 96, N = NG + NC; // grains, crumbs
const DEAD = 0, WAIT = 1, FLY = 2, ROLL = 3, REST = 4;
const GRAV = 9.81;
const KICK_WIND = 0.45; // m/s at boot height on the open crest, toward -X

const KICK_VERT = /* glsl */ `
uniform float uPx;
attribute vec3 iPos;
attribute vec4 iDat; // radius (m), seed, tumble angle, -
varying vec3 vWorld;
varying vec3 vNormal;
varying vec3 vInfo; // coverage, 1 for a fine grain .. 0 for a crumb, facet flash
float h1(float n) { return fract(sin(n * 127.1 + 1.7) * 43758.5453); }
mat3 rotAA(vec3 a, float t) {
  float c = cos(t), s = sin(t), k = 1. - c;
  return mat3(k * a.x * a.x + c, k * a.x * a.y + s * a.z, k * a.x * a.z - s * a.y,
              k * a.x * a.y - s * a.z, k * a.y * a.y + c, k * a.y * a.z + s * a.x,
              k * a.x * a.z + s * a.y, k * a.y * a.z - s * a.x, k * a.z * a.z + c);
}
void main() {
  float r = iDat.x, sd = iDat.y;
  vWorld = iPos; vNormal = vec3(0., 1., 0.); vInfo = vec3(0.);
  if (r <= 0.) { gl_Position = vec4(2., 2., 2., 1.); return; }
  vec3 ax = normalize(vec3(h1(sd) - .5, h1(sd + 1.7) - .5, h1(sd + 3.1) - .5) + 1e-4);
  mat3 R = rotAA(ax, iDat.z);
  vec3 sc = vec3(1., mix(.5, .9, h1(sd + 5.3)), mix(.7, 1.15, h1(sd + 7.9)));
  // A grain smaller than a pixel is drawn one pixel wide and proportionally
  // fainter, so it does not flicker. Loose snow scatters more light than its
  // outline alone would: it gets a little over twice its geometric share.
  float pr = r / (length(iPos - cameraPosition) * uPx);
  float k = max(1., .62 / pr);
  // A facet catches the sun for an instant as the grain turns.
  vInfo = vec3(min(1., 2.2 / (k * k)), smoothstep(.0045, .0025, r), pow(max(sin(iDat.z * 1.7 + sd * 31.), 0.), 10.));
  vWorld = iPos + R * (position * sc) * (r * k);
  vNormal = R * (normal / sc);
  gl_Position = projectionMatrix * viewMatrix * vec4(vWorld, 1.);
}
`;

const KICK_FRAG = /* glsl */ `
${COMMON}
${SURFACE}
uniform float uFade;
uniform float uGain;
varying vec3 vWorld;
varying vec3 vNormal;
varying vec3 vInfo;
void main() {
  vec3 N = normalize(vNormal);
  vec3 V = normalize(cameraPosition - vWorld);
  float grain = vInfo.y;
  Surf s;
  s.alb = vec3(.84, .86, .90);
  // A grain a millimetre across is lit right through; a crumb has a dark side.
  s.N = normalize(N + uSunDir * grain * .9);
  s.gloss = .05; s.snow = 1.; s.soft = .62; s.ao = 1.; s.spark = 0.;
  float sh = dot(s.N, uSunDir) > -.05 ? sunShadow(vWorld + N * .006 + uSunDir * (.012 * grain), uShBias.x * 2.5, uShBias.y) : 0.;
  vec3 col = shade(s, V, sh);
  // The flash is far brighter than white, so even a sub-pixel grain shows for that instant.
  float flash = vInfo.z * grain * sh;
  col += uSunCol * flash * 2.;
  gl_FragColor = vec4(finish(col) * uFade, min(1., vInfo.x * uGain * (1. + 9. * flash)));
}
`;

// ------------------------------------------------------------- spindrift
// Two kinds of instance share one draw: short soft wisps a hand wide that
// overlap into a faint haze low over the surface, and single crystals that
// flash in the sun. The wisps come in gusts, as patches a few metres across
// that drift with the wind, and are thickest where the air stream leaves a
// lip: nothing here lines up into bands across the view.
const ND = 12000;
// Baked field over the crest: surface height; in the lee of every bump, how far
// above the surface the air stream has separated; how deep the terrain's own
// shadow lies over the surface; and where the surface is bare rock.
const FIELD = { x0: -4.48, z0: -34.0, cell: 0.04, nx: 225, nz: 751, fall: 0.14, sunX1: 12.0, sunZ1: 4.0 };
const DRIFT = { xs: 2.9, xe: -3.5, za: -31.0, zb: -4.9, speck: 0.008 };
const g = (v) => (Number.isInteger(v) ? v.toFixed(1) : String(v));

const DRIFT_VERT = /* glsl */ `
uniform highp sampler2D uHgt; // r: surface, g: stream separation, b: shadow depth, a: rock
uniform vec4 uBox;   // x0, z0, 1/cell, -
uniform vec2 uGrid;  // nx, nz
uniform vec2 uRes;
uniform vec3 uSunDir;
uniform vec3 uSunCol;
uniform vec3 uSkyAmb;
uniform vec3 uBody;   // the climber's pelvis: the body throws a shadow the bake cannot know
uniform float uBlown; // gust-integrated time: how far the wind has carried things
uniform float uNow;
uniform float uPx;
uniform float uGain;
attribute vec4 iSeed;
varying vec4 vCol; // linear colour, opacity
varying vec3 vUv;  // along, across, 1 for a ribbon
const float XS = ${g(DRIFT.xs)}, XE = ${g(DRIFT.xe)}, ZA = ${g(DRIFT.za)}, ZB = ${g(DRIFT.zb)};
float h12(vec2 p) { vec3 p3 = fract(vec3(p.xyx) * .1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
float vn(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3. - 2. * f);
  return mix(mix(h12(i), h12(i + vec2(1, 0)), f.x), mix(h12(i + vec2(0, 1)), h12(i + vec2(1, 1)), f.x), f.y);
}
vec4 field(vec2 xz) {
  vec2 q = clamp((xz - uBox.xy) * uBox.z, vec2(0.), uGrid - 1.001);
  ivec2 i = ivec2(q); vec2 f = q - vec2(i);
  vec4 a = texelFetch(uHgt, i, 0), b = texelFetch(uHgt, i + ivec2(1, 0), 0);
  vec4 c = texelFetch(uHgt, i + ivec2(0, 1), 0), d = texelFetch(uHgt, i + ivec2(1, 1), 0);
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}
// The stream snakes: slow bends that travel downwind, shared by everything in
// a streamer, and a quicker waver of each strand's own, so that no two lie parallel.
float bend(float x, float zc) { return .11 * sin(x * 1.6 + zc * 1.1 + uNow * .6) + .05 * sin(x * 3.7 - zc * 2.3 + uNow * .9); }
// Where a grain is at phase ph of its crossing; fld is the baked field there.
vec3 pathAt(float ph, float z0, vec4 sd, vec4 se, float hops, out vec4 fld) {
  float x = mix(XS, XE, ph);
  float zc = z0 + (-.8 + 1.3 * (se.y - .5)) * (ph - .5);
  float z = zc + bend(x, zc) + .035 * sin(x * mix(5., 9., sd.z) + sd.w * 40. + uNow * 1.7) + hops * .05 * sin(ph * 11. + sd.w * 40.);
  fld = field(vec2(x, z));
  // Saltation: short hops a few centimetres high. The finest snow creeps along the surface.
  float hop = abs(sin(ph * mix(11., 26., se.x) * 3.14159 + sd.x * 50.));
  float h = mix(.004 + .016 * sd.z + .03 * sd.w * sd.w, .006 + .02 * sd.z + (.01 + .07 * sd.w * sd.w) * hop, hops);
  float ride = 1. - se.y * se.y * se.y; // most of it stays with the stream, some settles out
  return vec3(x, fld.x + fld.y * ride + h + fld.y * .22 * (se.z - .5), z);
}
// 1 in the sun: above the terrain's shadow and out of the climber's.
float sunAt(vec3 p, vec4 fld) {
  float lit = smoothstep(-.015, .03, p.y - fld.x - fld.z);
  vec3 a = uBody - vec3(0., .95, 0.), d = vec3(0., 1.75, 0.), q = p - a;
  vec3 qp = q - uSunDir * dot(q, uSunDir), dp = d - uSunDir * dot(d, uSunDir);
  float t = clamp(dot(qp, dp) / dot(dp, dp), 0., 1.);
  if (dot(a + d * t - p, uSunDir) > 0.) lit *= smoothstep(.12, .27, length(qp - dp * t));
  return lit;
}
void main() {
  vec4 sd = iSeed;
  vec4 se = vec4(h12(sd.xy * 91.7), h12(sd.zw * 57.3 + 3.), h12(sd.yz * 33.1 + 7.), h12(sd.wx * 71.9 + 11.));
  float rib = step(.3, se.w);
  float T = mix(3.0, 4.6, sd.y);
  float u = uBlown / T + sd.x * 31.;
  float cyc = floor(u), ph = u - cyc;
  float z0 = mix(ZA, ZB, h12(vec2(sd.z * 91.7, cyc + se.w * 13.)));
  float trail = mix(${g(DRIFT.speck)}, mix(.14, .38, se.x), rib); // metres
  vec4 fp, fq;
  vec3 p = pathAt(ph, z0, sd, se, 1. - rib, fp);
  vec3 q = pathAt(ph - trail / (XS - XE), z0, sd, se, 1. - rib, fq);
  vCol = vec4(0.); vUv = vec3(position.xy, rib);

  // Gusts carry the snow in loose patches a metre or two across that travel
  // with it. (Patches long with the wind and narrow across it stack into
  // parallel bands over the whole crest: nothing here is stretched.)
  float xa = p.x + uBlown * ${g((DRIFT.xs - DRIFT.xe) / 3.8)};
  float zc = z0 - .8 * (ph - .5); // across the wind, before the bends
  float n = vn(vec2(xa * .47 + zc * .21, zc * .62 - xa * .13)) * .6 + vn(vec2(xa * 1.25 + 7., zc * 1.7)) * .4;
  float mask = smoothstep(.50, .74, n);
  float sp = 1. + .35 * sin(.5 * uNow) + .2 * sin(1.3 * uNow + 1.);
  float gst = .3 + .7 * smoothstep(.6, 1.4, sp + .25 * sin(.41 * p.z + .6 * uNow));
  float expo = smoothstep(-5., -6.6, p.z);
  float life = smoothstep(0., .1, ph) * smoothstep(1., .8, ph);
  float d = length(p - cameraPosition);
  // Snow is picked up from snow. On open ground only a little is moving, close
  // to the surface. Where the ground falls away under the wind (the lip of a
  // lump or of the crest) what was creeping along it is thrown clear as a
  // short plume, which thins out as the stream leaves the surface behind.
  float plume = .3 * exp(-fp.y * 14.) + 1.5 * smoothstep(.005, .04, fp.y) * exp(-fp.y * 7.);
  float a = uGain * expo * mask * gst * life * plume * (1. - smoothstep(.2, .6, fp.w)) * smoothstep(.3, .9, d);
  // Half-width on screen; what is narrower than a pixel is drawn a pixel wide and fainter.
  float wpx = mix(.0009, mix(.028, .07, se.z), rib) / (d * uPx);
  float hw = max(mix(.75, 1., rib), wpx);
  // Crystals flash as they turn.
  float tw = h12(vec2(sd.x * 77.3, floor(uNow * 18. + sd.z * 13.) + sd.w * 5.));
  float glint = (1. - rib) * 3.5 * pow(tw, 14.);
  // A thin layer seen edge-on stacks up along the line of sight; most of that
  // is taken back out so the far crest keeps its faint haze and no more.
  float graz = pow(clamp((cameraPosition.y - p.y) / (d * .4), .1, 1.), .7) * smoothstep(34., 16., d);
  a *= mix(min(1., 6.25 / (d * d)) * (.5 + glint), .04 * min(1., wpx) * graz, rib);
  vec4 c0 = projectionMatrix * viewMatrix * vec4(p, 1.), c1 = projectionMatrix * viewMatrix * vec4(q, 1.);
  if (a < .003 || c0.w < .15 || c1.w < .15) { gl_Position = vec4(2., 2., 2., 1.); return; }
  bool head = position.x > 0.;
  float lit = head ? sunAt(p, fp) : sunAt(q, fq);
  vec2 dir = (c0.xy / c0.w - c1.xy / c1.w) * uRes;
  float len = length(dir);
  dir = len > 1e-3 ? dir / len : vec2(1., 0.);
  vec4 c = head ? c0 : c1;
  vec2 off = (dir * position.x + vec2(-dir.y, dir.x) * position.y) * hw / uRes * 2.;
  // Out of the sun the drift has nothing to show itself with.
  vCol = vec4(vec3(.90, .92, .96) * (uSunCol * lit * (.6 + .5 * glint) + uSkyAmb * 1.2), min(a, 1.) * (.12 + .88 * lit));
  gl_Position = vec4(c.xy + off * c.w, c.zw);
}
`;

const DRIFT_FRAG = /* glsl */ `
${COMMON}
uniform float uFade;
varying vec4 vCol;
varying vec3 vUv;
void main() {
  float ac = 1. - vUv.y * vUv.y, al = 1. - vUv.x * vUv.x;
  float a = vCol.a * mix(ac * (1. - vUv.x * vUv.x * vUv.x * vUv.x), ac * ac * al, vUv.z);
  if (a < .002) discard;
  gl_FragColor = vec4(finish(vCol.rgb) * uFade, a);
}
`;

export class SnowFx {
  constructor(gfx, world) {
    this.world = world;
    const q = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('snowfx') : null;
    this.gain = q === null || q === '' ? 1 : Math.max(0, +q || 0);
    this.on = this.gain > 0;
    this.object = new THREE.Group();
    this.object.visible = this.on;
    this.uGain = { value: this.gain };
    this._initKick(gfx.shared);
    if (this.on) this._initDrift(gfx.shared, world);
    this.onReset();
  }

  // ------------------------------------------------------------ set-up

  _initKick(shared) {
    this.st = new Uint8Array(N);
    this.bnc = new Uint8Array(N);
    this.pos = new Float32Array(N * 3); // instance attribute
    this.dat = new Float32Array(N * 4); // instance attribute: shown radius, seed, tumble, -
    this.vel = new Float32Array(N * 3);
    this.rad = new Float32Array(N); // full radius
    this.tim = new Float32Array(N); // seconds in the current state (WAIT: time to release)
    this.aux = new Float32Array(N); // FLY/ROLL: spin rate, REST: time before it sinks away
    this.leg = new Float64Array(8); // per foot: x, y, z, shedding time left
    this.legDown = new Uint8Array(2);
    this.rng = makeRng(90731);

    // An angular clod; at a grain's size only its glint matters.
    const base = mergeVertices(new THREE.IcosahedronGeometry(1, 1), 1e-4);
    const bp = base.attributes.position;
    const h = (x, y, z) => { const s = Math.sin(x * 12.9898 + y * 78.233 + z * 37.719) * 43758.5453; return s - Math.floor(s); };
    for (let i = 0; i < bp.count; i++) {
      const x = bp.getX(i), y = bp.getY(i), z = bp.getZ(i);
      const k = 0.72 + 0.44 * h(Math.round(x * 2.2), Math.round(y * 2.2), Math.round(z * 2.2));
      bp.setXYZ(i, x * k, y * k, z * k);
    }
    base.computeVertexNormals();
    const geo = new THREE.InstancedBufferGeometry();
    geo.index = base.index;
    geo.setAttribute('position', bp);
    geo.setAttribute('normal', base.attributes.normal);
    this.aPos = new THREE.InstancedBufferAttribute(this.pos, 3).setUsage(THREE.DynamicDrawUsage);
    this.aDat = new THREE.InstancedBufferAttribute(this.dat, 4).setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('iPos', this.aPos);
    geo.setAttribute('iDat', this.aDat);
    geo.instanceCount = N;
    const mat = new THREE.ShaderMaterial({
      uniforms: { ...shared, uGain: this.uGain }, vertexShader: KICK_VERT, fragmentShader: KICK_FRAG,
      transparent: true, depthWrite: false,
    });
    const mesh = new THREE.Mesh(geo, mat);
    // No depth material: at this size nothing here throws a shadow the map could hold,
    // so the shadow pass skips it.
    mesh.frustumCulled = false; mesh.matrixAutoUpdate = false; mesh.renderOrder = 2;
    this.kick = mesh;
    this.object.add(mesh);
  }

  _initDrift(shared, world) {
    const F = FIELD, I = world.imprints, rock = world.terrain;
    const data = new Float32Array(F.nx * F.nz * 4);
    // One sweep from the sunny, windward side (+x) to the lee. Along each row
    // the air stream follows rising ground and leaves falling ground at a
    // shallow angle. Along the sun's bearing the upper edge of the terrain's
    // shadow is carried from cell to cell, sinking at the sun's elevation.
    const cols = Math.round((F.sunX1 - F.x0) / F.cell) + 1, rows = Math.round((F.sunZ1 - F.z0) / F.cell) + 1;
    const skew = SUN[2] / SUN[0], sink = F.cell * Math.hypot(1, skew) * SUN[1] / Math.hypot(SUN[0], SUN[2]);
    const low = SUN[0] > 0.2 && skew >= 0 && skew < 1; // the sweep assumes the sun on the right, as it is
    let prev = new Float32Array(rows), cur = new Float32Array(rows);
    const env = new Float32Array(F.nz).fill(-1e9);
    for (let i = cols - 1; i >= 0; i--) {
      const x = F.x0 + i * F.cell;
      for (let j = 0; j < rows; j++) {
        const s = I.surface(x, F.z0 + j * F.cell);
        let top = s;
        if (low && i < cols - 1) {
          const zf = j + skew, j0 = zf | 0;
          if (j0 + 1 < rows) top = Math.max(s, prev[j0] + (prev[j0 + 1] - prev[j0]) * (zf - j0) - sink);
        }
        cur[j] = top;
        if (i < F.nx && j < F.nz) {
          env[j] = Math.max(s, env[j] - F.fall * F.cell);
          const k = (j * F.nx + i) * 4;
          data[k] = s; data[k + 1] = env[j] - s; data[k + 2] = top - s; data[k + 3] = rock.rockAt(x, F.z0 + j * F.cell);
        }
      }
      const t = prev; prev = cur; cur = t;
    }
    const tex = new THREE.DataTexture(data, F.nx, F.nz, THREE.RGBAFormat, THREE.FloatType);
    tex.minFilter = tex.magFilter = THREE.NearestFilter;
    tex.needsUpdate = true;

    const seeds = new Float32Array(ND * 4);
    const rng = makeRng(51977);
    for (let i = 0; i < seeds.length; i++) seeds[i] = rng();
    const geo = new THREE.InstancedBufferGeometry();
    geo.setIndex([0, 1, 2, 2, 1, 3]);
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 1, -1, 0, -1, 1, 0, 1, 1, 0]), 3));
    geo.setAttribute('iSeed', new THREE.InstancedBufferAttribute(seeds, 4));
    geo.instanceCount = ND;
    this.uBlown = { value: 0 };
    this.uNow = { value: 0 };
    this.uBody = { value: new THREE.Vector3() };
    const mat = new THREE.ShaderMaterial({
      uniforms: {
        ...shared, uGain: this.uGain, uBlown: this.uBlown, uNow: this.uNow, uBody: this.uBody, uHgt: { value: tex },
        uBox: { value: new THREE.Vector4(F.x0, F.z0, 1 / F.cell, 0) }, uGrid: { value: new THREE.Vector2(F.nx, F.nz) },
      },
      vertexShader: DRIFT_VERT, fragmentShader: DRIFT_FRAG, transparent: true, depthWrite: false, side: THREE.DoubleSide,
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.frustumCulled = false; mesh.matrixAutoUpdate = false; mesh.renderOrder = 1;
    this.drift = mesh;
    this.object.add(mesh);
  }

  // ----------------------------------------------------------- lifecycle

  onReset() {
    this.st.fill(DEAD);
    for (let i = 0; i < N; i++) this.dat[i * 4] = 0;
    this.gc = 0; this.cc = 0; this.live = 0;
    this.rng.setState(90731);
    const p = this.world.player;
    for (let s = 0; s < 2; s++) {
      const f = p.feet[s];
      this.leg[s * 4] = f.x; this.leg[s * 4 + 1] = f.y; this.leg[s * 4 + 2] = f.z; this.leg[s * 4 + 3] = 0;
      this.legDown[s] = f.planted ? 1 : 0;
    }
    this.tick = this.world.tick;
    this.time = this.world.time;
    this.dirty = true;
  }

  // One grain or crumb into the pool; delay (s) holds it back, invisible.
  _emit(crumb, x, y, z, vx, vy, vz, r, delay) {
    let i;
    if (crumb) { i = NG + this.cc; this.cc = (this.cc + 1) % NC; } else { i = this.gc; this.gc = (this.gc + 1) % NG; }
    if (this.st[i] === DEAD) this.live++;
    const k = i * 3, d = i * 4, rng = this.rng;
    this.pos[k] = x; this.pos[k + 1] = y; this.pos[k + 2] = z;
    this.vel[k] = vx; this.vel[k + 1] = vy; this.vel[k + 2] = vz;
    this.rad[i] = r;
    this.st[i] = delay > 0 ? WAIT : FLY;
    this.tim[i] = delay > 0 ? delay : 0;
    this.bnc[i] = 0;
    this.aux[i] = (rng() - 0.5) * (crumb ? 16 : 50);
    this.dat[d] = delay > 0 ? 0 : r; this.dat[d + 1] = rng(); this.dat[d + 2] = rng() * 6.283;
    this.dirty = true;
  }
  _grainR() { return 0.0005 + 0.0015 * Math.pow(this.rng(), 1.5); } // 1-4 mm across
  _crumbR() { return 0.005 + 0.010 * Math.pow(this.rng(), 2.2); } // 1-3 cm across

  // Snow knocked off the rim of the print as a boot comes down.
  _footPlant(e, I) {
    if (e.rock > 0.5) return;
    const rng = this.rng;
    const fx = -Math.sin(e.yaw), fz = -Math.cos(e.yaw), rx = Math.cos(e.yaw), rz = -Math.sin(e.yaw);
    this._jostle(e.x, e.z, fx, fz, I);
    const loose = e.kick ? 1 : 1 - 0.55 * e.comp; // a packed print gives up less
    const ng = Math.round(16 + 34 * loose), nc = (loose > 0.6 ? 3 : 2) + (rng() < 0.3 ? 1 : 0);
    for (let n = 0; n < ng + nc; n++) {
      const crumb = n >= ng;
      const th = rng() * 6.2832, ca = Math.cos(th), sa = Math.sin(th);
      // Outward normal of the sole outline at this point.
      let na = ca / 0.15, nb = sa / 0.052;
      const nl = Math.hypot(na, nb); na /= nl; nb /= nl;
      const a = ca * 0.15 + na * 0.028, b = sa * 0.052 + nb * 0.028;
      const x = e.x + fx * a + rx * b, z = e.z + fz * a + rz * b;
      const y = Math.min(I.surface(x, z), e.y + 0.16) + 0.004;
      const u = rng(), w = rng();
      const sp = crumb ? 0.1 + 0.4 * u * u : 0.12 + 0.8 * Math.pow(u, 1.7);
      const toe = Math.max(0, na) * 0.22; // the boot arrives moving forward
      const va = na * sp + toe, vb = nb * sp;
      const vy = crumb ? 0.2 + 0.55 * w : 0.2 + 0.95 * Math.pow(w, 1.5);
      this._emit(crumb, x, y, z, fx * va + rx * vb, vy, fz * va + rz * vb, crumb ? this._crumbR() * 0.8 : this._grainR(), rng() * 0.03);
    }
  }

  // Loose snow around the spike: pushed out as it goes in, dragged up as it comes out.
  _axe(e, I, out, strength) {
    const rng = this.rng;
    if (!out) this._jostle(e.x, e.z, 0, 0, I);
    // Cold, wind-packed snow in shade lets go of little: a few grains, not a spray.
    const cold = !this.world.terrain.sunlit(e.x, I.surface(e.x, e.z) + 0.05, e.z);
    if (cold) strength *= 0.3;
    const ng = Math.round((out ? 14 : 22) * strength), nc = cold ? 0 : (out ? 0 : 1) + (rng() < 0.6 ? 1 : 0);
    for (let n = 0; n < ng + nc; n++) {
      const crumb = n >= ng;
      const th = rng() * 6.2832, c = Math.cos(th), s = Math.sin(th);
      const rr = 0.016 + 0.016 * rng();
      const x = e.x + c * rr, z = e.z + s * rr;
      const y = I.surface(x, z) + 0.003;
      const u = rng(), w = rng();
      const sp = (out ? 0.04 + 0.3 * u * u : 0.1 + 0.55 * Math.pow(u, 1.6)) * (crumb ? 0.6 : 1) * strength;
      const vy = (out ? 0.45 + 0.9 * w : 0.3 + 1.0 * Math.pow(w, 1.4)) * (crumb ? 0.6 : 1);
      // The spike clears the surface a little over a tenth of a second after the pull starts.
      const delay = out ? 0.09 + 0.08 * rng() : rng() * 0.02;
      this._emit(crumb, x, y, z, c * sp, vy, s * sp, crumb ? this._crumbR() * 0.6 : this._grainR(), delay);
    }
  }

  // A boot or spike landing shakes what lies around it and buries what lies under it.
  _jostle(x, z, fx, fz, I) {
    const rng = this.rng, st = this.st, pos = this.pos;
    const boot = fx !== 0 || fz !== 0, R = boot ? 0.24 : 0.07;
    for (let i = 0; i < N; i++) {
      if (st[i] !== REST && st[i] !== ROLL) continue;
      const k = i * 3, dx = pos[k] - x, dz = pos[k + 2] - z, dd = Math.hypot(dx, dz);
      if (dd > R) continue;
      if (boot && Math.abs(dx * fx + dz * fz) < 0.165 && Math.abs(dx * -fz + dz * fx) < 0.058) { st[i] = DEAD; this.dat[i * 4] = 0; this.live--; continue; }
      const w = 1 - dd / R, o = 0.25 * rng() * w / (dd + 0.01);
      this.rad[i] = this.dat[i * 4];
      st[i] = FLY; this.bnc[i] = 1; this.tim[i] = 0;
      this.vel[k] = dx * o; this.vel[k + 1] = (0.15 + 0.5 * rng()) * w; this.vel[k + 2] = dz * o;
      this.aux[i] = (rng() - 0.5) * 20;
    }
    this.dirty = true;
  }

  onEvent(e, world) {
    if (!this.on) return;
    const I = world.imprints;
    if (e.type === 'foot') this._footPlant(e, I);
    else if (e.type === 'axePlant') this._axe(e, I, false, 1);
    else if (e.type === 'axeWithdraw') this._axe(e, I, true, 1);
    else if (e.type === 'arrest') this._axe(e, I, false, 1.8);
  }

  // Called once per simulation tick, after the tick's events.
  onTick(world) {
    if (!this.on) return;
    const p = world.player, I = world.imprints, rng = this.rng;
    if (world.tick !== this.tick + 1) { this.onReset(); return; }
    this.tick = world.tick;
    if (this.live > 0) this._step(I, world.time);

    const sliding = p.slide && p.slide.mode === 'slide';
    for (let s = 0; s < 2; s++) {
      const f = p.feet[s], L = s * 4, leg = this.leg;
      const vx = (f.x - leg[L]) / TICK, vy = (f.y - leg[L + 1]) / TICK, vz = (f.z - leg[L + 2]) / TICK;
      const fx = -Math.sin(f.yaw), fz = -Math.cos(f.yaw), rx = -fz, rz = fx;
      if (this.legDown[s] && !f.planted && p.g.phase === 'swing') {
        // Push-off: the toe flicks a little snow back, then the sole sheds what it carried.
        leg[L + 3] = 0.34;
        for (let n = 0; n < 7; n++) {
          const b = (rng() - 0.5) * 0.08, back = 0.15 + 0.5 * rng();
          const x = f.x + fx * 0.12 + rx * b, z = f.z + fz * 0.12 + rz * b;
          this._emit(false, x, Math.max(f.y, I.surface(x, z) - 0.03) + 0.006, z, -fx * back + rx * (rng() - 0.5) * 0.3, 0.15 + 0.5 * rng(), -fz * back + rz * (rng() - 0.5) * 0.3, this._grainR(), rng() * 0.05);
        }
      }
      let rate = 0;
      if (leg[L + 3] > 0) { rate = 420 * leg[L + 3]; leg[L + 3] -= TICK; } // about two dozen grains, most of them early
      if (sliding) rate = 90 * Math.min(2, Math.hypot(vx, vz));
      if (rate > 0) {
        for (let c = rate * TICK; c > 0; c -= 1) {
          if (c < 1 && rng() > c) break;
          const a = -0.13 + 0.28 * rng(), b = (rng() - 0.5) * 0.09;
          const crumb = rng() < (sliding ? 0.05 : 0.045);
          const k = sliding ? 0.6 : 0.55;
          this._emit(crumb, f.x + fx * a + rx * b, f.y + 0.004, f.z + fz * a + rz * b,
            vx * k + (rng() - 0.5) * 0.3, vy * k + (sliding ? 0.2 + 0.8 * rng() : -0.1 + 0.3 * rng()), vz * k + (rng() - 0.5) * 0.3,
            crumb ? this._crumbR() * 0.7 : this._grainR(), 0);
        }
      }
      leg[L] = f.x; leg[L + 1] = f.y; leg[L + 2] = f.z;
      this.legDown[s] = f.planted ? 1 : 0;
    }
  }

  // One simulation tick of every live grain.
  _step(I, time) {
    const dt = TICK, st = this.st, pos = this.pos, vel = this.vel, dat = this.dat, rad = this.rad, tim = this.tim, aux = this.aux, rng = this.rng;
    const blow = -KICK_WIND * gust(time);
    let moved = false;
    for (let i = 0; i < N; i++) {
      const s = st[i];
      if (s === DEAD) continue;
      const k = i * 3, d = i * 4, crumb = i >= NG;
      if (s === REST) {
        // Lies where it stopped, then settles into the surface.
        tim[i] += dt;
        if (tim[i] > aux[i]) {
          const u = (tim[i] - aux[i]) / (crumb ? 2.5 : 0.8);
          if (u >= 1) { st[i] = DEAD; dat[d] = 0; this.live--; } else { dat[d] = rad[i] * (1 - u * u); pos[k + 1] -= rad[i] * 0.6 * dt / (crumb ? 2.5 : 0.8); }
          moved = true;
        }
        continue;
      }
      if (s === WAIT) {
        tim[i] -= dt;
        if (tim[i] <= 0) { st[i] = FLY; tim[i] = 0; dat[d] = rad[i]; moved = true; }
        continue;
      }
      moved = true;
      const r = rad[i];
      let x = pos[k], y = pos[k + 1], z = pos[k + 2], vx = vel[k], vy = vel[k + 1], vz = vel[k + 2];
      if (!I.inside(x, z)) { st[i] = DEAD; dat[d] = 0; this.live--; continue; }
      const e = crumb ? 0.02 : 0.012;
      if (s === FLY) {
        // Air drag: a grain reaches its fall speed within centimetres, a crumb hardly notices.
        const drag = crumb ? 0.6 : 1.5 + 0.004 / r;
        const wx = crumb ? 0 : blow * exposure(z);
        vx += (wx - vx) * drag * dt; vy += (-GRAV - vy * drag) * dt; vz -= vz * drag * dt;
        x += vx * dt; y += vy * dt; z += vz * dt;
        dat[d + 2] += aux[i] * dt;
        tim[i] += dt;
        const sy = I.surface(x, z);
        if (y - r * 0.5 < sy) {
          const gx = (I.surface(x + e, z) - I.surface(x - e, z)) / (2 * e), gz = (I.surface(x, z + e) - I.surface(x, z - e)) / (2 * e);
          const inv = 1 / Math.sqrt(1 + gx * gx + gz * gz), nx = -gx * inv, nz = -gz * inv;
          const vn = vx * nx + vy * inv + vz * nz;
          y = sy + r * 0.5;
          const tx = vx - vn * nx, tz = vz - vn * nz, ty = vy - vn * inv;
          if (vn < -0.35 && this.bnc[i] < (crumb ? 2 : 1)) {
            // Snow on snow: a dead bounce.
            const rest = (crumb ? 0.2 : 0.1) + 0.1 * rng();
            vx = tx * 0.55 - vn * rest * nx; vy = ty * 0.55 - vn * rest * inv; vz = tz * 0.55 - vn * rest * nz;
            this.bnc[i]++; aux[i] *= 0.5;
          } else {
            const slope = Math.hypot(gx, gz), mu = crumb ? 0.5 : 0.8;
            vx = tx * 0.6; vz = tz * 0.6; vy = 0;
            if (slope > mu + 0.05 || (crumb && Math.hypot(vx, vz) > 0.12)) { st[i] = ROLL; tim[i] = 0; }
            else { st[i] = REST; tim[i] = 0; aux[i] = crumb ? 12 + 4 * rng() : 1.2 + 2 * rng(); y = sy + r * 0.35; }
          }
        } else if (tim[i] > 4) { st[i] = DEAD; dat[d] = 0; this.live--; continue; }
      } else {
        // ROLL: follows the surface downhill against friction.
        const gx = (I.surface(x + e, z) - I.surface(x - e, z)) / (2 * e), gz = (I.surface(x, z + e) - I.surface(x, z - e)) / (2 * e);
        const g2 = gx * gx + gz * gz, cosT = 1 / Math.sqrt(1 + g2), mu = crumb ? 0.5 : 0.8;
        vx -= (GRAV * gx / (1 + g2)) * dt; vz -= (GRAV * gz / (1 + g2)) * dt;
        const sp = Math.hypot(vx, vz), dec = mu * GRAV * cosT * cosT * dt;
        tim[i] += dt;
        if (sp <= dec || tim[i] > 3) {
          st[i] = REST; tim[i] = 0; aux[i] = crumb ? 12 + 4 * rng() : 1.2 + 2 * rng();
          vx = vz = 0;
        } else {
          const q = (sp - dec) / sp;
          vx *= q; vz *= q;
          x += vx * dt; z += vz * dt;
          dat[d + 2] += Math.min(sp / r, 60) * dt * (aux[i] < 0 ? -1 : 1);
        }
        y = I.surface(x, z) + r * (st[i] === REST ? 0.35 : 0.5);
      }
      pos[k] = x; pos[k + 1] = y; pos[k + 2] = z; vel[k] = vx; vel[k + 1] = vy; vel[k + 2] = vz;
    }
    if (moved) this.dirty = true;
  }

  // dt: simulated seconds covered by this frame.
  update(pose, dt) {
    if (!this.on) return;
    // A frame clock that advances by the time step it is given and never
    // strays from the simulation's own clock.
    this.time += dt;
    const wt = this.world.time;
    if (!(Math.abs(this.time - wt) < 0.05)) this.time = wt;
    if (this.drift) { this.uNow.value = this.time; this.uBlown.value = gustInt(this.time); this.uBody.value.set(pose[0], pose[1], pose[2]); }
    if (this.dirty) { this.aPos.needsUpdate = true; this.aDat.needsUpdate = true; this.dirty = false; }
    this.kick.visible = this.live > 0;
  }
}
