// The climber's visible body: axe with the gripping right hand, arms solved
// back from the grip, legs solved from the planted boots. Torso and head are
// drawn only into the shadow map, so the shadow on the snow is complete.
import * as THREE from 'three';
import { BODY, POSE, STOOP_FWD, STOOP_DROP, stoopOf } from '../sim/player.js';
import { COMMON, SURFACE } from './glsl.js';
import { buildAxe, buildGloveOnAxe, buildLeftGlove, buildBoot, buildLimb, buildTorso, buildHead, HAND, BOOT } from './props.js';

const PROP_VERT = /* glsl */ `
attribute vec3 color;
attribute vec2 pbr;
varying vec3 vWorld;
varying vec3 vNormal;
varying vec3 vColor;
varying vec2 vPbr;
void main() {
  mat4 m = modelMatrix;
  #ifdef USE_INSTANCING
  m = m * instanceMatrix;
  #endif
  vec4 wp = m * vec4(position, 1.);
  vWorld = wp.xyz;
  vNormal = mat3(m) * normal;
  vColor = color;
  vPbr = pbr;
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`;

const PROP_FRAG = /* glsl */ `
${COMMON}
${SURFACE}
uniform float uFade;
uniform float uSnowy;
varying vec3 vWorld;
varying vec3 vNormal;
varying vec3 vColor;
varying vec2 vPbr;
void main() {
  vec3 N = normalize(vNormal);
  vec3 V = normalize(cameraPosition - vWorld);
  float metal = vPbr.y;
  Surf s;
  s.alb = vColor * (1. - .55 * metal);
  s.N = N;
  s.gloss = 1. - vPbr.x;
  s.snow = uSnowy;
  s.soft = .62;
  s.ao = 1.;
  s.spark = 0.;
  float sh = dot(N, uSunDir) > -.05 ? sunShadow(vWorld + N * .006, uShBias.x * 2.5, uShBias.y) : 0.;
  vec3 col = shade(s, V, sh);
  // Steel mirrors the sky and the lit snow below.
  vec3 R = reflect(-V, N);
  vec3 env = R.y > 0. ? skyBase(R) : mix(vec3(.55, .56, .6), vec3(.95, .82, .66) * 1.6, sh * .6) * .5;
  float fr = pow(1. - max(dot(N, V), 0.), 5.);
  col += env * mix(vec3(.04) * s.gloss, vColor * .55, metal) * mix(fr, 1., metal);
  gl_FragColor = vec4(finish(col) * uFade, 1.);
}
`;

const DEPTH_VERT = /* glsl */ `
void main() {
  mat4 m = modelMatrix;
  #ifdef USE_INSTANCING
  m = m * instanceMatrix;
  #endif
  gl_Position = projectionMatrix * viewMatrix * m * vec4(position, 1.);
}
`;

export function makePropMaterials(shared, snowy = 0) {
  const mat = new THREE.ShaderMaterial({ uniforms: { ...shared, uSnowy: { value: snowy } }, vertexShader: PROP_VERT, fragmentShader: PROP_FRAG });
  const depth = new THREE.ShaderMaterial({ vertexShader: DEPTH_VERT, fragmentShader: 'void main(){ gl_FragColor = vec4(1.); }', side: THREE.DoubleSide });
  return { mat, depth };
}

const v = () => new THREE.Vector3();
const _a = v(), _b = v(), _c = v(), _x = v(), _y = v(), _z = v(), _m = new THREE.Matrix4();

// Place a mesh modelled along +Y so it runs from a to b, rolled so +X faces `side`.
function span(mesh, a, b, side, restLen) {
  _y.subVectors(b, a);
  const len = _y.length();
  _y.multiplyScalar(1 / len);
  _x.copy(side).addScaledVector(_y, -side.dot(_y));
  if (_x.lengthSq() < 1e-8) _x.set(1, 0, 0).addScaledVector(_y, -_y.x);
  _x.normalize();
  _z.crossVectors(_x, _y);
  const s = restLen ? len / restLen : 1;
  mesh.matrix.set(
    _x.x, _y.x * s, _z.x, a.x,
    _x.y, _y.y * s, _z.y, a.y,
    _x.z, _y.z * s, _z.z, a.z,
    0, 0, 0, 1);
}

// Two-bone IK: joint position between root and tip, bent toward `hint`.
function bend(root, tip, la, lb, hint, out) {
  _a.subVectors(tip, root);
  let d = _a.length();
  _a.multiplyScalar(1 / Math.max(d, 1e-6));
  d = Math.min(Math.max(d, Math.abs(la - lb) + 0.01), la + lb - 0.004);
  const x = (la * la - lb * lb + d * d) / (2 * d);
  const r = Math.sqrt(Math.max(la * la - x * x, 0));
  _b.subVectors(hint, root);
  _b.addScaledVector(_a, -_b.dot(_a));
  if (_b.lengthSq() < 1e-8) _b.set(0, -1, 0).addScaledVector(_a, _a.y);
  _b.normalize();
  return out.copy(root).addScaledVector(_a, x).addScaledVector(_b, r);
}

export class Climber {
  constructor(gfx) {
    const { mat, depth } = makePropMaterials(gfx.shared);
    this.object = new THREE.Group();
    const add = (geo, shadowOnly = false) => {
      const m = new THREE.Mesh(geo, mat);
      m.matrixAutoUpdate = false;
      m.frustumCulled = false;
      m.userData.depthMaterial = depth;
      if (shadowOnly) { m.userData.shadowOnly = true; m.visible = false; }
      this.object.add(m);
      return m;
    };
    const ORANGE = [0.66, 0.175, 0.035], RUST = [0.30, 0.055, 0.02], TROUSER = [0.034, 0.036, 0.044];
    this.axe = add(buildAxe());
    // Worn tan leather: keep the model's own shading variation, set the tone.
    const leather = (g) => {
      const c = g.attributes.color, T = [0.215, 0.115, 0.062];
      let n = 0, m = 0;
      for (let i = 0; i < c.count; i++) { const r = c.getX(i), b = c.getZ(i); if (r > b * 1.4) { m += r; n++; } }
      m = m / Math.max(n, 1) || 1;
      for (let i = 0; i < c.count; i++) { const r = c.getX(i), b = c.getZ(i); if (r > b * 1.4) { const k = 0.35 + 0.65 * (r / m); c.setXYZ(i, T[0] * k, T[1] * k, T[2] * k); } }
      return g;
    };
    this.glove = add(leather(buildGloveOnAxe()));
    this.lglove = add(leather(buildLeftGlove()));
    this.foreR = add(buildLimb(BODY.foreArm, 0.066, 0.050, ORANGE, 0.82, { wrinkle: 0.006, band: { from: 0.74, to: 0.93, color: RUST } }));
    this.upperR = add(buildLimb(BODY.upperArm, 0.076, 0.068, ORANGE, 0.82, { wrinkle: 0.006 }));
    this.foreL = add(buildLimb(BODY.foreArm, 0.052, 0.043, ORANGE, 0.82, { wrinkle: 0.004, band: { from: 0.74, to: 0.93, color: RUST } }));
    this.upperL = add(buildLimb(BODY.upperArm, 0.062, 0.054, ORANGE, 0.82, { wrinkle: 0.004 }));
    this.boots = [add(buildBoot(-1)), add(buildBoot(1))];
    this.thigh = [0, 1].map(() => add(buildLimb(BODY.thigh, 0.082, 0.064, TROUSER, 0.85, { wrinkle: 0.005 })));
    this.shin = [0, 1].map(() => add(buildLimb(BODY.shin, 0.064, 0.052, TROUSER, 0.85, { wrinkle: 0.005 })));
    this.torso = add(buildTorso(), true);
    this.head = add(buildHead(), true);
    this.wristL = new THREE.Vector3(...HAND.wrist);
    this.fdirL = new THREE.Vector3(...HAND.forearmDir);
  }

  update(p) {
    const P = POSE;
    // Torso frame, as the simulation builds it.
    const yaw = p[P.TYAW], sp = Math.tan(p[P.TPITCH]), sr = Math.tan(p[P.TROLL]);
    const f = v().set(-Math.sin(yaw), 0, -Math.cos(yaw)), r = v().set(Math.cos(yaw), 0, -Math.sin(yaw));
    const up = v().copy(f).multiplyScalar(sp).addScaledVector(r, sr); up.y = 1; up.normalize();
    const right = v().copy(r).addScaledVector(up, -r.dot(up)).normalize();
    const fwd = v().crossVectors(up, right);
    const pel = v().set(p[0], p[1], p[2]);
    const shR = v().copy(pel).addScaledVector(up, BODY.spine).addScaledVector(right, BODY.shoulderHalf);
    const shL = v().copy(pel).addScaledVector(up, BODY.spine).addScaledVector(right, -BODY.shoulderHalf);
    // The shoulders follow the head part of the way when the climber stoops to look down.
    const st = stoopOf(p[P.HPITCH]) * 0.6, hy = p[P.HYAW];
    for (const s of [shR, shL]) { s.x -= Math.sin(hy) * STOOP_FWD * st; s.z -= Math.cos(hy) * STOOP_FWD * st; s.y -= STOOP_DROP * st; }

    // Axe: spike at the tip, shaft toward the grip, pick along the stored heading.
    const tip = v().set(p[P.TIP], p[P.TIP + 1], p[P.TIP + 2]);
    const ay = v().set(p[P.GRIP] - tip.x, p[P.GRIP + 1] - tip.y, p[P.GRIP + 2] - tip.z).normalize();
    const az = v().set(-p[P.PICK], 0, -p[P.PICK + 2]);
    az.addScaledVector(ay, -az.dot(ay)).normalize();
    const ax = v().crossVectors(ay, az);
    this.axe.matrix.makeBasis(ax, ay, az).setPosition(tip);
    this.glove.matrix.copy(this.axe.matrix);

    // Right arm back from the wrist.
    const wrist = v().copy(this.wristL).applyMatrix4(this.axe.matrix);
    const fdir = v().copy(this.fdirL).transformDirection(this.axe.matrix);
    const hint = v().copy(wrist).addScaledVector(fdir, 0.3).addScaledVector(right, 0.12).addScaledVector(up, -0.05);
    const elbow = bend(shR, wrist, BODY.upperArm, BODY.foreArm, hint, v());
    span(this.upperR, shR, elbow, right, BODY.upperArm);
    span(this.foreR, elbow, wrist, right, BODY.foreArm);

    // Left arm hangs to its hand.
    const lh = v().set(p[P.LHAND], p[P.LHAND + 1], p[P.LHAND + 2]);
    const hintL = v().copy(shL).add(lh).multiplyScalar(0.5).addScaledVector(right, -0.25).addScaledVector(fwd, -0.3);
    const elbowL = bend(shL, lh, BODY.upperArm, BODY.foreArm, hintL, v());
    span(this.upperL, shL, elbowL, right, BODY.upperArm);
    span(this.foreL, elbowL, lh, right, BODY.foreArm);
    // Glove: fingers continue the forearm, palm toward the body.
    const gy = v().subVectors(elbowL, lh).normalize();
    const gx = v().copy(right).addScaledVector(gy, -right.dot(gy)).normalize();
    const gz = v().crossVectors(gx, gy);
    this.lglove.matrix.makeBasis(gx, gy, gz).setPosition(lh);

    // Legs from the boots.
    for (let s = 0; s < 2; s++) {
      const o = s === 0 ? P.FL : P.FR;
      const e = new THREE.Euler(p[o + 4], p[o + 3], p[o + 5], 'YXZ');
      const m = this.boots[s].matrix.makeRotationFromEuler(e);
      m.setPosition(p[o], p[o + 1], p[o + 2]);
      const ankle = v().set(BOOT.ankle[0], BOOT.ankle[1] + 0.06, BOOT.ankle[2]).applyMatrix4(m);
      const hip = v().copy(pel).addScaledVector(right, (s === 0 ? -1 : 1) * BODY.hipHalf);
      const kh = v().copy(hip).add(ankle).multiplyScalar(0.5).addScaledVector(fwd, 0.5).addScaledVector(right, (s === 0 ? -1 : 1) * 0.06);
      const knee = bend(hip, ankle, BODY.thigh, BODY.shin - 0.06, kh, v());
      span(this.thigh[s], hip, knee, right, BODY.thigh);
      span(this.shin[s], knee, ankle, right, BODY.shin - 0.06);
      this.shin[s].matrix.multiply(_m.makeScale(1, (BODY.shin - 0.06) / BODY.shin, 1));
    }

    this.torso.matrix.makeBasis(right, up, v().copy(fwd).negate()).setPosition(pel);
    const neck = v().copy(pel).addScaledVector(up, BODY.neckUp);
    const he = new THREE.Euler(p[P.HPITCH], p[P.HYAW], p[P.HROLL], 'YXZ');
    this.head.matrix.makeRotationFromEuler(he).setPosition(neck);
    for (const c of this.object.children) c.matrixWorldNeedsUpdate = true;
  }
}
