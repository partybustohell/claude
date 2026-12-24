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

const clamp = (x, a, b) => Math.min(Math.max(x, a), b);
const smooth01 = (t) => { t = clamp(t, 0, 1); return t * t * (3 - 2 * t); };
const SHIN = BODY.shin - 0.06;                       // knee to the ankle point inside the boot shaft
const LEG_MAX = (BODY.thigh + SHIN) * 0.985;         // limbs stop short of dead straight, so joints never snap
const ARM_MAX = (BODY.upperArm + BODY.foreArm) * 0.985;
const HIP_BACK = 0.55;                               // m the hips go back in a full bow, as far as the legs allow
const SHOULDER_GIVE = 0.09;                          // m a reaching shoulder comes forward with the arm
const SHOULDER_CLEAR = 0.2;                          // m a shoulder keeps below a camera that is over it
const KNEE_OUT = 0.06;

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
    // Trousers are the same dark softshell grey as the hem modelled on the boots.
    const ORANGE = [0.66, 0.175, 0.035], RUST = [0.30, 0.055, 0.02], TROUSER = [0.10, 0.10, 0.105];
    this.axe = add(buildAxe());
    this.glove = add(buildGloveOnAxe());
    this.lglove = add(buildLeftGlove());
    this.foreR = add(buildLimb(BODY.foreArm, 0.066, 0.050, ORANGE, 0.82, { wrinkle: 0.006, band: { from: 0.74, to: 0.93, color: RUST } }));
    this.upperR = add(buildLimb(BODY.upperArm, 0.076, 0.068, ORANGE, 0.82, { wrinkle: 0.006 }));
    // Same sleeves on both arms: the left one shows at the frame edge when looking down.
    this.foreL = add(buildLimb(BODY.foreArm, 0.066, 0.050, ORANGE, 0.82, { wrinkle: 0.006, band: { from: 0.74, to: 0.93, color: RUST } }));
    this.upperL = add(buildLimb(BODY.upperArm, 0.076, 0.068, ORANGE, 0.82, { wrinkle: 0.006 }));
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
    const yaw = p[P.TYAW];
    const f = v().set(-Math.sin(yaw), 0, -Math.cos(yaw)), r = v().set(Math.cos(yaw), 0, -Math.sin(yaw));
    const pel = v().set(p[0], p[1], p[2]);
    const cam = v().set(p[P.CAM], p[P.CAM + 1], p[P.CAM + 2]);

    // The camera rides the head, so the neck is wherever the simulation put the camera
    // (trunk lean, roll and the look-down stoop are all in that position already).
    this.head.matrix.makeRotationFromEuler(new THREE.Euler(p[P.HPITCH], p[P.HYAW], p[P.HROLL], 'YXZ'));
    const neck = v().set(0, -BODY.camUp, BODY.camFwd).applyMatrix4(this.head.matrix).add(cam);
    this.head.matrix.setPosition(neck);

    // Boots, and the ankle point each shin ends at.
    const ankles = [v(), v()];
    for (let s = 0; s < 2; s++) {
      const o = s === 0 ? P.FL : P.FR;
      const m = this.boots[s].matrix.makeRotationFromEuler(new THREE.Euler(p[o + 4], p[o + 3], p[o + 5], 'YXZ'));
      m.setPosition(p[o], p[o + 1], p[o + 2]);
      ankles[s].set(BOOT.ankle[0], BOOT.ankle[1] + 0.06, BOOT.ankle[2]).applyMatrix4(m);
    }

    // Bowing to look at the feet, the hips go back under the leaning trunk until the
    // legs are straight: knees and thighs are then behind the eye, and what shows is
    // the shins running up from the bottom of the view to the boots. The hips never sit
    // further from an ankle than the leg is long.
    const st = stoopOf(p[P.HPITCH], p[P.HYAW] - yaw);
    const hipC = v().copy(pel).addScaledVector(f, -HIP_BACK * st);
    for (let k = 0; k < 3; k++) for (let s = 0; s < 2; s++) {
      _c.copy(hipC).addScaledVector(r, (s === 0 ? -1 : 1) * BODY.hipHalf).sub(ankles[s]);
      const d = _c.length();
      if (d > LEG_MAX) hipC.addScaledVector(_c, (LEG_MAX - d) / d);
    }
    // Spine from the hips to the neck; a bent back is a little shorter than a straight one.
    const up = v().subVectors(neck, hipC);
    const spineK = up.length() / BODY.neckUp;
    up.normalize();
    const right = v().copy(r).addScaledVector(up, -r.dot(up)).normalize();
    const fwd = v().crossVectors(up, right);
    const shC = v().copy(hipC).addScaledVector(up, BODY.spine * spineK);
    const shR = v().copy(shC).addScaledVector(right, BODY.shoulderHalf);
    const shL = v().copy(shC).addScaledVector(right, -BODY.shoulderHalf);
    // Where the simulation hangs the left hand from: its own upright shoulder.
    const sp = Math.tan(p[P.TPITCH]), sr = Math.tan(p[P.TROLL]);
    const up0 = v().copy(f).multiplyScalar(sp).addScaledVector(r, sr); up0.y = 1; up0.normalize();
    const shL0 = v().copy(r).addScaledVector(up0, -r.dot(up0)).normalize().multiplyScalar(-BODY.shoulderHalf)
      .addScaledVector(up0, BODY.spine).add(pel);
    // Looking down over a shoulder, that shoulder drops clear of the camera.
    for (const s of [shR, shL]) {
      const top = cam.y - SHOULDER_CLEAR * smooth01((0.32 - Math.hypot(s.x - cam.x, s.z - cam.z)) / 0.2);
      if (s.y > top) s.y = top;
    }

    // Axe: spike at the tip, shaft toward the grip, pick along the stored heading.
    const tip = v().set(p[P.TIP], p[P.TIP + 1], p[P.TIP + 2]);
    const ay = v().set(p[P.GRIP] - tip.x, p[P.GRIP + 1] - tip.y, p[P.GRIP + 2] - tip.z).normalize();
    const az = v().set(-p[P.PICK], 0, -p[P.PICK + 2]);
    az.addScaledVector(ay, -az.dot(ay)).normalize();
    const ax = v().crossVectors(ay, az);
    this.axe.matrix.makeBasis(ax, ay, az).setPosition(tip);
    this.glove.matrix.copy(this.axe.matrix);

    // Right arm back from the wrist. At full reach the shoulder comes forward with the
    // arm; past that both sleeves lengthen together rather than the forearm alone.
    const wrist = v().copy(this.wristL).applyMatrix4(this.axe.matrix);
    const fdir = v().copy(this.fdirL).transformDirection(this.axe.matrix);
    _c.subVectors(wrist, shR);
    const reach = _c.length(), pull = clamp(reach - ARM_MAX, 0, SHOULDER_GIVE);
    shR.addScaledVector(_c, pull / reach);
    const kR = Math.max(1, (reach - pull) / ARM_MAX);
    const hint = v().copy(wrist).addScaledVector(fdir, 0.3).addScaledVector(right, 0.12).addScaledVector(up, -0.05);
    // A folded arm right under the camera turns its elbow away from it.
    _c.copy(shR).add(wrist).multiplyScalar(0.5).sub(cam);
    const near = _c.length();
    hint.addScaledVector(_c, 0.8 * smooth01((0.34 - near) / 0.15) / near);
    const elbow = bend(shR, wrist, BODY.upperArm * kR, BODY.foreArm * kR, hint, v());
    span(this.upperR, shR, elbow, right, BODY.upperArm);
    span(this.foreR, elbow, wrist, right, BODY.foreArm);

    // Left arm: the hand keeps its place under the shoulder as the trunk stoops, and
    // stays within the arm's length. Elbow back and a little out.
    const lh = v().set(p[P.LHAND], p[P.LHAND + 1], p[P.LHAND + 2]).sub(shL0).add(shL);
    _c.subVectors(lh, shL);
    if (_c.length() > ARM_MAX) lh.copy(shL).addScaledVector(_c, ARM_MAX / _c.length());
    const hintL = v().copy(shL).add(lh).multiplyScalar(0.5).addScaledVector(right, -0.12).addScaledVector(fwd, -0.4);
    const elbowL = bend(shL, lh, BODY.upperArm, BODY.foreArm, hintL, v());
    span(this.upperL, shL, elbowL, right, BODY.upperArm);
    span(this.foreL, elbowL, lh, right, BODY.foreArm);
    // Glove: fingers continue the forearm, palm toward the body.
    const gy = v().subVectors(elbowL, lh).normalize();
    const gx = v().copy(right).addScaledVector(gy, -right.dot(gy)).normalize();
    const gz = v().crossVectors(gx, gy);
    this.lglove.matrix.makeBasis(gx, gy, gz).setPosition(lh);

    // Legs: the knee tracks between the way the body faces and the way the boot points,
    // a little outside the foot.
    const hips = [v(), v()], knees = [v(), v()];
    for (let s = 0; s < 2; s++) {
      const side = s === 0 ? -1 : 1, ankle = ankles[s];
      const hip = hips[s].copy(hipC).addScaledVector(r, side * BODY.hipHalf);
      const toe = _c.set(0, 0, -1).transformDirection(this.boots[s].matrix);
      toe.y = 0; toe.normalize().add(f).normalize();
      const kh = v().copy(hip).add(ankle).multiplyScalar(0.5).addScaledVector(toe, 0.5).addScaledVector(r, side * KNEE_OUT);
      const knee = bend(hip, ankle, BODY.thigh, SHIN, kh, knees[s]);
      span(this.thigh[s], hip, knee, right, BODY.thigh);
      span(this.shin[s], knee, ankle, right, BODY.shin);   // the mesh is cut to the boot top; the leg ends inside it
    }

    // Shadow-only trunk between the hips and the neck.
    this.torso.matrix.makeBasis(right, _c.copy(up).multiplyScalar(spineK), v().copy(fwd).negate()).setPosition(hipC);
    // Joint positions of this update, for tools and tests.
    this.rig = { neck, hipC, shR, shL, elbow, elbowL, wrist, lh, hips, knees, ankles, pull };
    for (const c of this.object.children) c.matrixWorldNeedsUpdate = true;
  }
}
