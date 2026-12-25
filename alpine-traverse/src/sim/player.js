// First-person climber: head and torso, deliberate stepping with locked
// support feet, planted axe with arm reach limits, slips, arrests and falls.
// Everything advances on a fixed tick from an input frame, so recorded input
// reproduces a run exactly.

import { clamp, lerp, sstep, wrapPi, DEG, springStep } from './mathx.js';
import { trackX, ROUTE } from './terrain.js';
import { noise2 } from './noise.js';

export const BODY = {
  pelvisH: 0.93, hipHalf: 0.085, thigh: 0.44, shin: 0.43, ankleH: 0.1,
  spine: 0.47, shoulderHalf: 0.19, neckUp: 0.56, camUp: 0.19, camFwd: 0.085,
  upperArm: 0.3, foreArm: 0.27, grip: 0.08,
  axeLen: 0.75,
};
const REACH = BODY.upperArm + BODY.foreArm + BODY.grip;
const AXE_TILT_MAX = 35 * DEG;
const FRAME_UNDER = 0.004;   // m the crampon frame lies below the sole: that is what presses the print
const HOLLOW_MIN = 0.02;     // m a trodden line has to lie below the snow beside it to be followed
const PRESS_TIME = 0.1;      // s before touchdown over which the snow gives under the sole, not all at once
const ARM_BACK = 0.2;   // m the free hand goes back when fully stooped
const PICK_YAW = 42;   // the pick's heading left of the way the trunk faces, degrees
const NECK_COMFORT = 70 * DEG;
const SLIP_SLOPE = Math.tan(35 * DEG);
const FRICTION = 0.42;

// Layout of the pose buffer handed to the renderer (interpolated between ticks).
export const POSE = {
  PELVIS: 0, TYAW: 3, TPITCH: 4, TROLL: 5, HYAW: 6, HPITCH: 7, HROLL: 8, CAM: 9,
  FL: 12, FR: 18, TIP: 24, GRIP: 27, PICK: 30, LHAND: 33, FADE: 36, CROUCH: 37,
  TENSE: 38, SWING: 39, HIP: 40, SIZE: 43,
};

const smooth = (t) => t * t * (3 - 2 * t);
// Looking down at the feet is a bow from the hips: they go back as the trunk comes forward,
// so the eye stays over the boots instead of swinging out ahead of them with the head
// (STOOP_FWD, metres along the trunk's heading, negative is back), and late in the bow the
// back rounds and the head sinks (STOOP_DROP). stoopOf is 0 upright and 1 looking straight
// down; it fades when the head is turned aside, because looking over a shoulder is done
// with the neck, not the back.
export const STOOP_FWD = -0.27, STOOP_DROP = 0.05;
const ST_A = -58, ST_B = -76;
export const stoopOf = (pitch, neckYaw = 0) => sstep(ST_A * DEG, ST_B * DEG, pitch) * sstep(75 * DEG, 35 * DEG, Math.abs(wrapPi(neckYaw)));
const lerpAngle = (a, b, t) => a + wrapPi(b - a) * t;
// The trunk as it is drawn runs from the hip centre to the neck. In a stoop the hips go back
// HIP_BACK, as far as the legs allow; the right shoulder that reaches for the axe is the one on
// that trunk. To reach an axe planted ahead the climber first brings the hips back under the
// trunk (lunge, 0..1), and where that is not enough bends down to it (bow, 0..1: neck down and
// forward, hips back and lower on bent knees).
const HIP_BACK = 0.55;
const LEG_MAX = (BODY.thigh + BODY.shin - 0.06) * 0.985;   // hip to the ankle point inside the boot shaft
const ANKLE_UP = 0.16, ANKLE_BACK = 0.045;
const BOW_DOWN = 0.30, BOW_FWD = 0.2, BOW_BACK = 0.22, BOW_DROP = 0.12;   // m: neck down and forward, hips back, hips down in a full bow
const BOW_SHOULDER = 0.10;    // m the reaching shoulder comes forward in a full bow
const BOW_CLEAR = 0.3;      // m the neck stays above the axe head
const COMFORT = 0.9;      // of full reach: beyond this the body moves rather than the arm
// m of shaft that goes into the snow. On firm level snow only the spike; up a bank it is driven in
// PLANT_FIRST and then sinks to PLANT_DEEP as weight comes onto it (SINK_RATE m/s once the hand has settled).
const PLANT_DEPTH = 0.06, PLANT_DEEP = 0.30, PLANT_FIRST = 0.18, SINK_RATE = 0.3;
const BANK_A = 0.4, BANK_B = 0.6;     // m the ground at the plant stands above the ground underfoot: where a plant counts as up a bank
const BANK_OUT = 0.06;                // m further out to the side a plant up a bank goes, clear of the knee
const LONG_REACH = 0.85;              // m ahead: plants beyond this are for easy ground only
export const START_PITCH = -65;   // the reference script's first look key must match
// Up a steep bank the climber takes high steps from one kicked print to the next: full
// length, leaning into the slope, each boot lifted high and round the standing leg, set in
// slowly, with a breath between.
const STEP_UP_MIN = 0.36;
const CLIMB_A = 0.6, CLIMB_B = 0.9;       // slope along the heading where that begins and is complete
const CLIMB_LEAN = 0.1, CLIMB_LIFT = 0.14, CLIMB_T = 0.2, CLIMB_REST = 0.18, SWING_OUT = 0.25;
// The steps are kicked in level, CLIMB_APART either side of the line with the toes turned out
// CLIMB_SPLAY, beside the old prints rather than in them (an old print is only used within
// CLIMB_SNAP); the boot comes up and forward early in the stride (CLIMB_EARLY < 1) and is set in slowly.
const CLIMB_APART = 0.30, CLIMB_SPLAY = 14 * DEG, CLIMB_EARLY = 0.6, CLIMB_SNAP = 0.05;
const WIDE = 0.2;             // m between the feet across the line: beyond this the stance is a wide one
const ONTO = 0.35;            // of the way to the leading foot the weight goes, reaching out to an axe planted well ahead
const ONTO_FAR = 0.65;        // m ahead of the pelvis the head of a planted axe has to be for that
// Looking down (pitch between FAR_A and FAR_B, degrees) the axe goes in at arm's length ahead,
// no higher than PLANT_HIGH above the shoulder, and takes PLANT_FAR_T to place; the hand then
// settles toward the shoulder as weight comes on.
const FAR_A = -26, FAR_B = -34, PLANT_HIGH = 0.3;
const SETTLE_RATE = 2.2, PLANT_FAR_T = 0.42;
const HOLD_NEAR = 0.9, HOLD_BANK = 0.8;   // of full reach: where the hand settles once the axe is in; on a shaft sunk into a bank
// Spike targets as (right, forward) of the pelvis, tried in order.
const START_PLANTS = [[0.33, 0.62], [0.36, 0.56], [0.40, 0.60], [0.42, 0.52], [0.42, 0.42], [0.4, 0.34], [0.36, 0.28], [0.33, 0.2]];
const FAR_PLANTS = [[0.36, 0.95], [0.36, 0.80], [0.36, 0.72], [0.36, 0.64], [0.36, 0.56], [0.38, 0.48], [0.38, 0.40], [0.36, 0.32], [0.33, 0.3], [0.3, 0.2], [0.36, 0.1], [0.28, 0.42], [0.25, 0.05], [0.22, -0.08]];
// Head carriage. Trunk and neck take up the stride: the head keeps to the body's even pace (the
// neck pivot's velocity averaged over HEAD_TAU s, drawn back over the pivot at HEAD_PULL per second,
// never further from it than HEAD_LEASH m). Of the pivot's departure from that even path the neck
// gives HEAD_GIVE m [level, vertical] and the eye carries the rest; the eyes hold the ground they
// rest on, so the head tips against what is left by HEAD_HOLD of the angle it subtends at that
// ground. Nothing is added to a level look at far ground.
const HEAD_TAU = 0.5, HEAD_PULL = 1.5, HEAD_GIVE = [0.02, 0.02], HEAD_LEASH = 0.1, HEAD_HOLD = 0.4;
// The head is never quite level: a slow irregular roll (rad at full size, about 0.3-0.6 Hz) from the
// world's seeded noise, most of it held back while walking straight with the eyes on the footing.
const ROLL_WANDER = 0.036, ROLL_FOOTING = 0.65;
const NEAR_PLANTS = [[0.40, 0.58], [0.42, 0.50], [0.42, 0.44], [0.4, 0.36], [0.36, 0.32], [0.33, 0.3], [0.3, 0.2], [0.36, 0.1], [0.28, 0.42], [0.25, 0.05], [0.22, -0.08]];

export class Player {
  // `faded`: start black and fade in (after a fall or a restart). The first start opens
  // directly on the picture.
  constructor(world, faded = false) {
    this.w = world;
    this.startFade = faded ? 1 : 0;
    this.pose = new Float64Array(POSE.SIZE);
    this.reset();
  }

  reset() {
    const I = this.w.imprints, T = this.w.terrain;
    const pick = (z, not) => I.findPrint(trackX(z), z, 0.6, (p) => p !== not && !p.fresh) || { x: trackX(z), z, yaw: 0, y: I.surface(trackX(z), z) };
    const pr = pick(0.16, null);
    const pl = pick(-0.14, pr);
    const mk = (p) => ({ x: p.x, y: p.y, z: p.z, yaw: p.yaw * 0.5, pitch: 0, roll: 0, print: p, planted: true });
    // Left foot leads slightly; which print is whose depends on their sides.
    const a = mk(pl), b = mk(pr);
    this.feet = a.x <= b.x ? [a, b] : [b, a];
    if (Math.abs(a.x - b.x) < 0.06) { this.feet[0].x -= 0.04; this.feet[1].x += 0.04; }
    for (let s = 0; s < 2; s++) { const f = this.feet[s]; I.stampBoot(f.x, f.z, f.yaw, s === 0 ? -1 : 1, f.y - FRAME_UNDER, { rim: 0 }); }

    this.torsoYaw = 0;
    this.headYaw = -14 * DEG;
    this.headPitch = START_PITCH * DEG;
    this.px = (a.x + b.x) / 2; this.pz = (a.z + b.z) / 2;
    this.py = (a.y + b.y) / 2 + BODY.pelvisH;
    this.pvx = 0; this.pvz = 0; this.pvy = 0;
    this.g = { phase: 'stand', foot: -1, t: 0, dur: 0.55, from: null, to: null, lift: 0.08, settleDur: 0.2, pause: 0, last: 1, cool: 0 };
    this.slide = null;
    this.fall = null;
    this.fade = this.startFade;
    this.crouch = 0;
    this.reachDrop = 0;
    this.lunge = 0; this.bow = 0; this.climb = 0;
    this.tense = 0;
    this.bob = 0; this.bobV = 0;
    this.breath = 0; this.exertion = 0.15;
    this.swing = 0;
    this.walked = 0;
    this.completed = false;
    this.axeBlocked = false;
    this.strainT = 0;
    this.time = 0;
    this.lhx = 0; this.lhy = 0; this.lhz = 0;

    // The axe starts planted in sunlit snow on the right, beside the track.
    this.axe = { state: 'planted', t: 0, tip: [0, 0, 0], grip: [0, 0, 0], pick: [0, 0], latched: true, depth: PLANT_DEPTH, deep: 0, sunk: 0, from: null, to: null, cool: 0, gv: [0, 0, 0], bowCap: 1, settle: 1 };
    this._frame();
    const tgt = this._choosePlant(true) || { x: this.px + 0.34, z: this.pz - 0.28 };
    this.axe.bowCap = 0;
    const ty = I.surface(tgt.x, tgt.z);
    this.axe.depth = this._plantDepth(tgt.x, tgt.z);
    this.axe.tip = [tgt.x, ty - this.axe.depth, tgt.z];
    this.axe.grip = [tgt.x, ty - this.axe.depth + BODY.axeLen, tgt.z];
    this._setPick();
    I.stampHole(tgt.x, tgt.z, 0.015, this.axe.depth);
    // Start already settled over the axe.
    for (let k = 0; k < 60; k++) this._solveReach(0.1);
    this._frame();
    this._solveGrip();
    this.hs = this.neck.slice(); this.hn = this.neck.slice(); this.hv = [0, 0, 0];
    // Left hand starts at its rest target (see update()).
    this.lhx = this.sLx - this.R[0] * 0.22 + this.F[0] * 0.075; this.lhy = this.sLy - 0.47; this.lhz = this.sLz - this.R[1] * 0.22 + this.F[1] * 0.075;
    this.onto = 0;
    this._writePose();
  }

  // ------------------------------------------------------------- body frame

  _frame() {
    const y = this.torsoYaw;
    const fx = -Math.sin(y), fz = -Math.cos(y), rx = Math.cos(y), rz = -Math.sin(y);
    // Forward lean: a little always, more when looking down or crouched.
    const look = clamp((-this.headPitch - 0.55) / 0.75, 0, 1);
    this.lean = 0.05 + 0.27 * look + 0.45 * this.crouch + 0.6 * this.reachDrop + CLIMB_LEAN * this.climb;
    this.roll = clamp(this.reachDrop * 1.6, 0, 0.22) + this.sway * 0.0;
    const sp = Math.tan(this.lean), sr = Math.tan(this.roll);
    let ux = fx * sp + rx * sr, uy = 1, uz = fz * sp + rz * sr;
    const ul = Math.hypot(ux, uy, uz);
    ux /= ul; uy /= ul; uz /= ul;
    const d = rx * ux + rz * uz;
    let tx = rx - ux * d, ty = -uy * d, tz = rz - uz * d;
    const tl = Math.hypot(tx, ty, tz);
    tx /= tl; ty /= tl; tz /= tl;
    this.F = [fx, fz]; this.R = [rx, rz];
    this.u0 = [ux, uy, uz];
    this.stoop = stoopOf(this.headPitch, this.headYaw - this.torsoYaw);
    // The unstooped shoulders: the left hand hangs from its one, and plants are judged from the right.
    const s = BODY.spine, h = BODY.shoulderHalf;
    this.s0x = this.px + ux * s + tx * h; this.s0y = this.py + uy * s + ty * h; this.s0z = this.pz + uz * s + tz * h;
    this.sLx = this.px + ux * s - tx * h; this.sLy = this.py + uy * s - ty * h; this.sLz = this.pz + uz * s - tz * h;
    // Ankle point of each boot (where the drawn shin ends).
    const A = this._ank || (this._ank = [[0, 0, 0], [0, 0, 0]]);
    for (let k = 0; k < 2; k++) {
      const f = this.feet[k], cr = Math.cos(f.roll), sn = Math.sin(f.roll), cp = Math.cos(f.pitch), spt = Math.sin(f.pitch), cy = Math.cos(f.yaw), sy = Math.sin(f.yaw);
      const x1 = -ANKLE_UP * sn, y1 = ANKLE_UP * cr;
      const y2 = y1 * cp - ANKLE_BACK * spt, z2 = y1 * spt + ANKLE_BACK * cp;
      A[k][0] = f.x + x1 * cy + z2 * sy; A[k][1] = f.y + y2; A[k][2] = f.z - x1 * sy + z2 * cy;
    }
    this._posture(this.lunge, this.bow);
  }

  // Neck, hip centre, trunk axes and right shoulder for a given lunge and bow.
  _posture(lam, bw) {
    const F = this.F, R = this.R, u0 = this.u0, st = this.stoop, NK = BODY.neckUp;
    const sf = STOOP_FWD * st * (1 - lam) + BOW_FWD * bw, sd = STOOP_DROP * st * st + BOW_DOWN * bw;
    const nx = this.px + u0[0] * NK + F[0] * sf, ny = this.py + u0[1] * NK - sd, nz = this.pz + u0[2] * NK + F[1] * sf;
    const hb = HIP_BACK * st * (1 - lam) + BOW_BACK * bw;
    let hx = this.px - F[0] * hb, hy = this.py - BOW_DROP * bw, hz = this.pz - F[1] * hb;
    const A = this._ank;
    for (let k = 0; k < 3; k++) for (let s = 0; s < 2; s++) {
      const side = (s === 0 ? -1 : 1) * BODY.hipHalf;
      const dx = hx + R[0] * side - A[s][0], dy = hy - A[s][1], dz = hz + R[1] * side - A[s][2];
      const dl = Math.hypot(dx, dy, dz);
      if (dl > LEG_MAX) { const q = (LEG_MAX - dl) / dl; hx += dx * q; hy += dy * q; hz += dz * q; }
    }
    let ux = nx - hx, uy = ny - hy, uz = nz - hz;
    const ul = Math.hypot(ux, uy, uz), K = ul / NK;
    ux /= ul; uy /= ul; uz /= ul;
    const d = R[0] * ux + R[1] * uz;
    let tx = R[0] - ux * d, ty = -uy * d, tz = R[1] - uz * d;
    const tl = Math.hypot(tx, ty, tz);
    tx /= tl; ty /= tl; tz /= tl;
    this.neck = [nx, ny, nz]; this.hip = [hx, hy, hz];
    this.tUp = [ux, uy, uz]; this.tRight = [tx, ty, tz];
    this.tFwd = [uy * tz - uz * ty, uz * tx - ux * tz, ux * ty - uy * tx];
    const s = BODY.spine * K, h = BODY.shoulderHalf;
    const g = BOW_SHOULDER * bw;
    this.sRx = hx + ux * s + tx * h + F[0] * g; this.sRy = hy + uy * s + ty * h; this.sRz = hz + uz * s + tz * h + F[1] * g;
  }

  // How far the body has to come to the planted axe: smallest lunge, then smallest bow, that
  // brings the shoulder within a comfortable reach of the head on an upright shaft.
  _solveReach(dt) {
    const A = this.axe;
    let lamT = 0, bowT = 0;
    const t = A.state === 'planted' ? A.tip : A.state === 'planting' ? A.to : null;
    if (t && !this.slide && !this.fall) {
      // The body comes to where the axe went in; as the shaft sinks under the hand the arm follows it down.
      const gx = t[0], gy = t[1] + BODY.axeLen + (A.state === 'planted' ? A.sunk : 0), gz = t[2], c = REACH * COMFORT;
      const dist = (l, b) => { this._posture(l, b); return Math.hypot(this.sRx - gx, this.sRy - gy, this.sRz - gz); };
      const d0 = dist(0, 0);
      if (d0 > c) {
        let dl = d0;
        if (this.stoop > 0.02) {
          const d1 = dist(1, 0);
          if (d1 < d0 - 0.004) {
            dl = d1;
            if (d1 <= c) { let lo = 0, hi = 1; for (let k = 0; k < 9; k++) { const m = 0.5 * (lo + hi); if (dist(m, 0) > c) lo = m; else hi = m; } lamT = hi; dl = c; }
            else lamT = 1;
          }
        }
        // No lower than keeps the head clear above the axe's.
        const cap = Math.min(A.bowCap, (this.py + this.u0[1] * BODY.neckUp - STOOP_DROP * this.stoop * this.stoop - gy - BOW_CLEAR) / BOW_DOWN);
        if (dl > c && cap > 0.01) {
          const db = dist(lamT, cap);
          if (db < dl - 0.004) {
            if (db <= c) { let lo = 0, hi = cap; for (let k = 0; k < 9; k++) { const m = 0.5 * (lo + hi); if (dist(lamT, m) > c) lo = m; else hi = m; } bowT = hi; }
            else bowT = cap;
          }
        }
      }
    }
    this.lunge += (lamT - this.lunge) * (1 - Math.exp(-(lamT > this.lunge ? 9 : 5) * dt));
    this.bow += (bowT - this.bow) * (1 - Math.exp(-(bowT > this.bow ? 9 : 4.5) * dt));
    this._posture(this.lunge, this.bow);
  }
  get sway() { return 0; }

  // ------------------------------------------------------------------- axe

  // How much of the shaft goes in at (x, z).
  _plantDepth(x, z) {
    const T = this.w.terrain, up = T.height(x, z) - T.height(this.px, this.pz);
    return lerp(PLANT_DEPTH, PLANT_DEEP, sstep(BANK_A, BANK_B, up));
  }

  _setPick() {
    const a = this.torsoYaw + PICK_YAW * DEG;
    this.axe.pick = [-Math.sin(a), -Math.cos(a)];
  }

  // Closest grip point the planted axe allows for shoulder (sx, sy, sz).
  _gripFor(sx, sy, sz, out, t = this.axe.tip, want = REACH * 0.95) {
    const L = BODY.axeLen;
    let ax = sx - t[0], ay = sy - t[1], az = sz - t[2];
    const hl = Math.hypot(ax, az);
    let full = Math.atan2(hl, Math.max(ay, 0.01)) * 0.9;
    if (full > AXE_TILT_MAX) full = AXE_TILT_MAX;
    // Keep the shaft as upright as the arm allows: the smallest lean toward
    // the shoulder that brings the head within a comfortable reach.
    const dist = (ang) => {
      const s = hl > 1e-6 ? Math.sin(ang) / hl : 0;
      return Math.hypot(sx - (t[0] + ax * s * L), sy - (t[1] + Math.cos(ang) * L), sz - (t[2] + az * s * L));
    };
    let ang = 0.07 < full ? 0.07 : full;
    if (dist(ang) > want) {
      let lo = ang, hi = full;
      if (dist(hi) > want) ang = hi;
      else { for (let k = 0; k < 14; k++) { const m = 0.5 * (lo + hi); if (dist(m) > want) lo = m; else hi = m; } ang = hi; }
    }
    const sh = hl > 1e-6 ? Math.sin(ang) / hl : 0;
    out[0] = t[0] + ax * sh * L; out[1] = t[1] + Math.cos(ang) * L; out[2] = t[2] + az * sh * L;
    return Math.hypot(sx - out[0], sy - out[1], sz - out[2]);
  }

  // Driven in at arm's length the shaft stands upright; as weight comes onto it the head is
  // drawn in toward the shoulder (settle, 0..1).
  _solveGrip() {
    const A = this.axe;
    const d = this._gripFor(this.sRx, this.sRy, this.sRz, A.grip, A.tip, REACH * lerp(0.95, A.deep > PLANT_DEPTH + 0.1 ? HOLD_BANK : HOLD_NEAR, A.settle));
    this.gripDist = d;
    return d;
  }

  // Reachable snow on the right for the spike. Returns {x, z, far} or null; sets
  // this._rockHit when the only thing in reach is rock. Looking down at the ground ahead the
  // climber places the axe well out in front and comes up to it (far, 0..1, is how much of a
  // bow that plant may ask of the body); looking up it goes in beside the hip without a bend.
  _choosePlant(initial = false) {
    const I = this.w.imprints, T = this.w.terrain;
    const far = initial ? 0 : sstep(FAR_A * DEG, FAR_B * DEG, this.headPitch) * sstep(-76 * DEG, -70 * DEG, this.headPitch);
    const C = initial ? START_PLANTS : far > 0.5 ? FAR_PLANTS : NEAR_PLANTS;
    const tip = this._tmpT || (this._tmpT = [0, 0, 0]), out = this._tmp3 || (this._tmp3 = [0, 0, 0]);
    const keepL = this.lunge, keepB = this.bow;
    this._rockHit = false;
    let res = null;
    for (let i = 0; i < C.length && !res; i++) {
      let x = this.px + this.R[0] * C[i][0] + this.F[0] * C[i][1];
      let z = this.pz + this.R[1] * C[i][0] + this.F[1] * C[i][1];
      if (C[i][1] > 0.5 && this._plantDepth(x, z) > PLANT_DEPTH + 0.05) { x += this.R[0] * BANK_OUT; z += this.R[1] * BANK_OUT; }
      if (!I.inside(x, z)) continue;
      if (T.rockAt(x, z) > 0.4) { this._rockHit = true; continue; }
      if (I.offset(x, z) < -0.07) continue; // inside the trench: no purchase for a cane
      const depth = this._plantDepth(x, z), d0 = Math.min(depth, PLANT_FIRST), sy = I.surface(x, z), gy = sy - d0 + BODY.axeLen;
      if (C[i][1] > LONG_REACH && depth > PLANT_DEPTH + 0.05) continue;
      if (gy > this.s0y + (C[i][1] > 0.5 ? PLANT_HIGH : 0.05)) continue;   // up a bank the far plant goes in above the shoulder
      tip[0] = x; tip[1] = sy - d0; tip[2] = z;
      // Within reach as the body stands, or as it could come to it.
      for (let k = 0; k < 4 && !res; k++) {
        if (k > 0 && !(C[i][1] > 0.5)) break;
        this._posture(k & 1 ? 1 : keepL, k & 2 ? far : keepB);
        if (k === 0 ? Math.hypot(this.sRx - x, this.sRy - 0.14 - gy, this.sRz - z) <= REACH * 0.98
          : this._gripFor(this.sRx, this.sRy, this.sRz, out, tip) <= REACH * 0.97) res = { x, z, depth, far: C[i][1] > 0.5 ? far : 0 };
      }
    }
    this._posture(keepL, keepB);
    return res;
  }

  _updateAxe(dt, inp, ev) {
    const A = this.axe, I = this.w.imprints, L = BODY.axeLen;
    if (A.cool > 0) A.cool -= dt;
    if (inp.axe && A.latched && A.state === 'planted') A.latched = false;
    const want = inp.axe || A.latched;

    if (A.state === 'planted') {
      A.settle += (1 - A.settle) * (1 - Math.exp(-SETTLE_RATE * dt));
      // Up a bank the shaft sinks further as the climber's weight comes onto it.
      if (A.deep > A.depth) {
        const d = Math.min(A.deep - A.depth, SINK_RATE * dt * sstep(0.55, 0.7, A.settle));
        A.depth += d; A.tip[1] -= d; A.sunk += d;
      }
      this._solveGrip();
      if (!want) { A.state = 'withdrawing'; A.t = 0; A.from = A.tip.slice(); ev.push({ type: 'axeWithdraw', x: A.tip[0], y: A.tip[1], z: A.tip[2] }); }
    } else if (A.state === 'withdrawing') {
      const pull = Math.max(0.17, A.depth - 0.01);   // all but the tip of the spike comes out along the shaft
      A.t += dt / 0.2;
      const k = smooth(clamp(A.t, 0, 1));
      const ux = A.grip[0] - A.tip[0], uy = A.grip[1] - A.tip[1], uz = A.grip[2] - A.tip[2];
      const ul = Math.hypot(ux, uy, uz) || 1;
      A.tip[0] = A.from[0] + (ux / ul) * pull * k; A.tip[1] = A.from[1] + (uy / ul) * pull * k; A.tip[2] = A.from[2] + (uz / ul) * pull * k;
      A.grip[0] = A.tip[0] + (ux / ul) * L; A.grip[1] = A.tip[1] + (uy / ul) * L; A.grip[2] = A.tip[2] + (uz / ul) * L;
      if (A.t >= 1) { A.state = 'carried'; A.gv = [0, 0, 0]; }
    } else if (A.state === 'planting') {
      A.t += dt / A.dur;
      const t = clamp(A.t, 0, 1);
      const to = A.to;
      // Lift and carry over the target, then drive the spike down.
      const k1 = smooth(clamp(t / 0.55, 0, 1)), k2 = clamp((t - 0.55) / 0.45, 0, 1);
      const hoverY = to[1] + A.depth + (A.dur > 0.3 ? 0.05 : 0.15);   // a far plant is carried low
      A.tip[0] = lerp(A.from[0], to[0], k1); A.tip[2] = lerp(A.from[2], to[2], k1);
      A.tip[1] = lerp(lerp(A.from[1], hoverY, k1) + 0.05 * Math.sin(Math.PI * k1), to[1], k2 * k2);
      // The shaft stays as upright as the arm allows while placing, and the axe is carried
      // no further out than the arm reaches: the body comes forward before the spike does.
      for (let k = 0; k < 3; k++) {
        const over = this._gripFor(this.sRx, this.sRy, this.sRz, A.grip, A.tip, REACH * 0.95) - REACH * 0.96;
        if (over <= 0 || k2 >= 1) break;
        const hx = this.sRx - A.tip[0], hz = this.sRz - A.tip[2], hl = Math.hypot(hx, hz) || 1, pull = Math.min(hl, over * 1.15) * (1 - k2 * k2);
        A.tip[0] += hx / hl * pull; A.tip[2] += hz / hl * pull;
      }
      if (A.t >= 1) {
        A.state = 'planted'; A.settle = 0;
        A.tip[0] = to[0]; A.tip[1] = to[1]; A.tip[2] = to[2];
        I.stampHole(to[0], to[2], 0.015, Math.max(A.depth, A.deep));
        this._solveGrip();
        this.bobV -= 0.05;
        ev.push({ type: 'axePlant', x: to[0], y: to[1], z: to[2], depth: A.depth });
      }
    } else {
      // Carried: hangs from the hand beside the right leg, lagging the body.
      const sw = Math.sin(this.swing) * 0.035;
      let gx = this.sRx + this.tRight[0] * 0.07 + this.tFwd[0] * (0.03 + sw) - this.tUp[0] * 0.6;
      let gy = this.sRy + this.tRight[1] * 0.07 + this.tFwd[1] * (0.03 + sw) - this.tUp[1] * 0.6;
      let gz = this.sRz + this.tRight[2] * 0.07 + this.tFwd[2] * (0.03 + sw) - this.tUp[2] * 0.6;
      const tipX = gx + this.F[0] * 0.06, tipZ = gz + this.F[1] * 0.06;
      const minY = I.surface(tipX, tipZ) + 0.05 + L;
      if (gy < minY) gy = minY;
      const o = { x: A.grip[0], v: A.gv[0] }; springStep(o, 'x', 'v', gx, 16, 0.9, dt); A.grip[0] = o.x; A.gv[0] = o.v;
      o.x = A.grip[1]; o.v = A.gv[1]; springStep(o, 'x', 'v', gy, 16, 0.9, dt); A.grip[1] = o.x; A.gv[1] = o.v;
      o.x = A.grip[2]; o.v = A.gv[2]; springStep(o, 'x', 'v', gz, 16, 0.9, dt); A.grip[2] = o.x; A.gv[2] = o.v;
      // Shaft hangs slightly spike-forward and trails the hand's motion.
      const lx = this.F[0] * 0.08 - A.gv[0] * 0.05, lz = this.F[1] * 0.08 - A.gv[2] * 0.05;
      const ly = -Math.sqrt(Math.max(0.5, 1 - lx * lx - lz * lz));
      A.tip[0] = A.grip[0] + lx * L; A.tip[1] = A.grip[1] + ly * L; A.tip[2] = A.grip[2] + lz * L;
      this._setPick();
      if (inp.axe && A.cool <= 0) {
        const tgt = this.slide ? this._arrestTarget() : this._choosePlant();
        if (tgt) {
          const sy = I.surface(tgt.x, tgt.z);
          A.state = 'planting'; A.t = 0; A.dur = this.slide ? 0.16 : tgt.far > 0.5 ? PLANT_FAR_T : 0.26; A.depth = this.slide ? 0.1 : Math.min(tgt.depth, PLANT_FIRST); A.deep = this.slide ? 0 : tgt.depth; A.sunk = 0;
          A.bowCap = tgt.far || 0;
          A.from = A.tip.slice(); A.to = [tgt.x, sy - A.depth, tgt.z];
        } else {
          A.cool = 0.55;
          if (this._rockHit) { ev.push({ type: 'scrape', x: this.sRx, y: this.sRy - 0.6, z: this.sRz, intensity: 0.8 }); this.bobV -= 0.03; }
        }
      }
    }
    // Arm tension: how close the reach is to its limit.
    const tn = A.state === 'planted' ? clamp((this.gripDist - 0.86 * REACH) / (0.12 * REACH), 0, 1) : 0;
    this.tense += (tn - this.tense) * Math.min(1, dt * 12);
    // An axe left beside or behind pulls the trunk down and over toward it; one out in front is
    // reached by bowing (_solveReach).
    const ahead = (A.tip[0] - this.px) * this.F[0] + (A.tip[2] - this.pz) * this.F[1];
    const need = A.state === 'planted' && ahead < 0.45 ? clamp(this.gripDist - 0.95 * REACH, -0.02, 0.03) : -0.03;
    this.reachDrop = clamp(this.reachDrop + need * dt * 9, 0, 0.14);
  }

  // Would the arm reach the planted axe with the pelvis at (px, py, pz)?
  _reachOK(px, py, pz) {
    const s = BODY.spine, h = BODY.shoulderHalf;
    const sx = px + this.R[0] * h, sz = pz + this.R[1] * h, sy = py + s - 0.14;
    const tmp = this._tmp3 || (this._tmp3 = [0, 0, 0]);
    if (this._gripFor(sx, sy, sz, tmp) <= REACH * 0.985) return true;
    // Out of an upright body's reach, but walking up to an axe set out in front is always allowed.
    const t = this.axe.tip;
    return Math.hypot(sx - t[0], sz - t[2]) < Math.hypot(this.px + this.R[0] * h - t[0], this.pz + this.R[1] * h - t[2]) - 0.01;
  }

  _arrestTarget() {
    // Uphill of the sliding body, within arm's length.
    const T = this.w.terrain, I = this.w.imprints;
    const g = T.gradient(this.px, this.pz, 0.3);
    const gl = Math.hypot(g[0], g[1]) || 1;
    const x = this.px + (g[0] / gl) * 0.42 + this.R[0] * 0.12, z = this.pz + (g[1] / gl) * 0.42 + this.R[1] * 0.12;
    if (!I.inside(x, z) || T.rockAt(x, z) > 0.4) return null;
    return { x, z };
  }

  // ---------------------------------------------------------------- stepping

  _tryStep(dirx, dirz, realign, ev) {
    const g = this.g, I = this.w.imprints, T = this.w.terrain, rng = this.w.rng;
    const F = this.F, R = this.R;
    const order = [1 - g.last, g.last];
    const fwdness = dirx * F[0] + dirz * F[1];
    for (let n = 0; n < 2; n++) {
      const s = order[n], foot = this.feet[s], U = this.feet[1 - s], side = s === 0 ? -1 : 1;
      const gr = T.gradient(U.x, U.z, 0.25);
      const sd = gr[0] * dirx + gr[1] * dirz;
      let L = realign ? 0 : fwdness > 0.5 ? 0.42 : fwdness < -0.5 ? 0.26 : 0.23;
      const steep = realign ? 0 : sstep(CLIMB_A, CLIMB_B, sd);
      L *= lerp(clamp(1 - 0.5 * Math.max(0, sd) - 0.25 * Math.max(0, -sd), 0.72, 1), 1, steep);
      // Feet a normal width apart; kicked in either side of the line up a bank; and coming off
      // a wide stance the foot goes back to the line the body is on, not out beside the other one.
      const wide = side * ((foot.x - U.x) * R[0] + (foot.z - U.z) * R[1]);
      const apart = lerp(wide > WIDE ? 0.5 * wide + 0.065 : 0.13, CLIMB_APART, steep);
      if (wide > WIDE) L *= lerp(0.9, 1, steep);   // and the stride is a little shorter
      let tx = U.x + dirx * L + R[0] * side * apart, tz = U.z + dirz * L + R[1] * side * apart;
      const lat = (tx - U.x) * R[0] + (tz - U.z) * R[1];
      if (side * lat < 0.09) { const fix = side * 0.09 - lat; tx += R[0] * fix; tz += R[1] * fix; }
      // Walking forward, lean toward the existing groove: find the centre of the
      // depression across the line of travel and shift the target a little
      // toward this foot's side of it. Steering input still wins.
      if (!realign && fwdness > 0.8) {
        const mx = (U.x + tx) * 0.5, mz = tz;
        let sw = 0, su = 0;
        for (let u = -0.45; u <= 0.451; u += 0.05) {
          const qx = mx + R[0] * u, qz = tz + R[1] * u;
          // (The groove up the bank is wide and shallow: it is followed all the same.)
          const d = Math.max(0, -I.offset(qx, qz) - HOLLOW_MIN);
          if (d > 0) { sw += d; su += d * u; }
        }
        if (sw > 0.25) {
          const want = (mx - tx) * R[0] + (mz - tz) * R[1] + su / sw + side * 0.5 * apart;
          const nudge = clamp(want, -0.05, 0.05);
          tx += R[0] * nudge; tz += R[1] * nudge;
          const lat2 = (tx - U.x) * R[0] + (tz - U.z) * R[1];
          if (side * lat2 < 0.09) { const fix = side * 0.09 - lat2; tx += R[0] * fix; tz += R[1] * fix; }
        }
      }
      const prog = (tx - foot.x) * dirx + (tz - foot.z) * dirz;
      if (!realign && prog < 0.05) continue;
      if (!I.inside(tx, tz)) continue;

      // Favour an existing depression close to where the player is steering.
      let yawT = this.torsoYaw, yT, comp, print = null;
      if (!realign) {
        print = I.findPrint(tx, tz, steep > 0.5 ? CLIMB_SNAP : 0.14, (p) => {
          if (p === foot.print || p === U.print) return false;
          const ux = p.x - U.x, uz = p.z - U.z;
          if (ux * ux + uz * uz < 0.0289) return false;
          if ((ux * R[0] + uz * R[1]) * side < 0.03) return false;
          if (steep > 0.5 && ux * dirx + uz * dirz < STEP_UP_MIN) return false;   // a full step up, not the next print
          return (p.x - foot.x) * dirx + (p.z - foot.z) * dirz > 0.05;
        });
      }
      if (print) {
        tx = print.x; tz = print.z;
        yawT = lerpAngle(this.torsoYaw, print.yaw, 0.55);
        yT = print.y - (print.fresh ? 0.002 : 0.006);
        comp = 1;
      } else {
        yawT -= side * CLIMB_SPLAY * steep;
        const fx = -Math.sin(yawT), fz = -Math.cos(yawT), rx = Math.cos(yawT), rz = -Math.sin(yawT);
        const s0 = I.surface(tx, tz), s1 = I.surface(tx + fx * 0.11, tz + fz * 0.11), s2 = I.surface(tx - fx * 0.11, tz - fz * 0.11);
        const s3 = I.surface(tx + rx * 0.04, tz + rz * 0.04), s4 = I.surface(tx - rx * 0.04, tz - rz * 0.04);
        const top = Math.max(s0, s1, s2, s3, s4);
        comp = clamp((I.mask(tx, tz) + I.mask(tx + fx * 0.08, tz + fz * 0.08) + I.mask(tx - fx * 0.08, tz - fz * 0.08)) * 0.45, 0, 1);
        const rock = T.rockAt(tx, tz);
        const sink = rock > 0.5 ? 0 : lerp(0.055, 0.008, comp);
        yT = Math.min(top - 0.012, (s0 + s1 + s2) / 3 + 0.02) - sink;
      }
      const rise = yT - U.y;
      const rockT = T.rockAt(tx, tz);
      if (rise > 0.62 || rise < -1.2 || (rockT > 0.5 && rise > 0.34)) continue;

      // Arm reach with the axe planted: pause until the player lifts it.
      if (!realign && (this.axe.state === 'planted' || this.axe.state === 'planting')) {
        const mx = (U.x + tx) / 2, mz = (U.z + tz) / 2, my = (U.y + yT) / 2 + BODY.pelvisH;
        if (this.axe.state === 'planted' && !this._reachOK(mx, my, mz)) {
          if (this.axe.latched) { this.axe.latched = false; this.axe.state = 'withdrawing'; this.axe.t = 0; this.axe.from = this.axe.tip.slice(); ev.push({ type: 'axeWithdraw', x: this.axe.tip[0], y: this.axe.tip[1], z: this.axe.tip[2] }); }
          else { this.axeBlocked = true; return false; }
        }
      }

      const from = { x: foot.x, y: foot.y, z: foot.z, yaw: foot.yaw, pitch: foot.pitch, roll: foot.roll };
      // Foot attitude follows the surface when it is not on a levelled print.
      let pitch = 0, roll = 0;
      if (!print) {
        const fx = -Math.sin(yawT), fz = -Math.cos(yawT);
        const gg = T.gradient(tx, tz, 0.12);
        pitch = clamp(Math.atan(gg[0] * fx + gg[1] * fz), -0.3, 0.3) * (1 - comp * 0.6) * (1 - steep);   // a kicked step is level
        roll = clamp(Math.atan(gg[0] * Math.cos(yawT) - gg[1] * Math.sin(yawT)), -0.2, 0.2) * (1 - comp * 0.6) * (1 - steep);
      }
      // Clearance over rims along the path.
      let maxS = -1e9;
      for (let k = 1; k <= 4; k++) {
        const q = k / 5;
        const sy = I.surface(lerp(from.x, tx, q), lerp(from.z, tz, q)) - lerp(from.y, yT, q);
        if (sy > maxS) maxS = sy;
      }
      g.steep = steep;
      g.lift = clamp(Math.max(0.07, maxS + 0.06) + CLIMB_LIFT * steep, 0.07, 0.42);
      g.out = SWING_OUT * g.lift * side;
      g.phase = 'swing'; g.foot = s; g.t = 0; g.press = undefined;
      g.dur = (0.5 + 0.1 * rng() + 0.06 * clamp(sd, 0, 1) + 0.2 * clamp(g.lift - 0.12, 0, 0.3) + CLIMB_T * steep) * (realign ? 0.75 : 1);
      g.from = from;
      g.to = { x: tx, y: yT, z: tz, yaw: yawT, pitch, roll };
      g.print = print; g.comp = comp; g.realign = realign; g.rock = rockT;
      foot.planted = false; foot.print = null;
      this.axeBlocked = false;
      return true;
    }
    return false;
  }

  _plant(ev) {
    const g = this.g, I = this.w.imprints, T = this.w.terrain, rng = this.w.rng;
    const s = g.foot, foot = this.feet[s], to = g.to, side = s === 0 ? -1 : 1;
    foot.x = to.x; foot.y = to.y; foot.z = to.z; foot.yaw = to.yaw; foot.pitch = to.pitch; foot.roll = to.roll;
    foot.planted = true;
    const onRock = g.rock > 0.5;
    // (No ring of crumbs on trodden snow, and a low one on loose snow.)
    if (!onRock) I.stampBoot(foot.x, foot.z, foot.yaw, side, foot.y - FRAME_UNDER, { rim: g.comp < 0.5 ? 0.3 : 0 });
    foot.print = g.print || (onRock ? null : I.addPrint({ x: to.x, z: to.z, yaw: to.yaw, y: to.y, fresh: true }));
    const stepLen = Math.hypot(to.x - g.from.x, to.z - g.from.z);
    this.walked += stepLen * 0.5;
    ev.push({ type: 'foot', side, x: to.x, y: to.y, z: to.z, comp: g.comp, rock: g.rock, len: stepLen, yaw: to.yaw });
    if (onRock) ev.push({ type: 'scrape', x: to.x, y: to.y, z: to.z, intensity: 0.5 });
    this.bobV -= 0.035 + 0.03 * (1 - g.comp);
    this.exertion = Math.min(1, this.exertion + 0.035 + 0.1 * Math.max(0, to.y - g.from.y));
    g.last = s; g.phase = 'settle'; g.t = 0;
    g.settleDur = 0.15 + 0.1 * rng();
    g.pause = (rng() < 0.22 ? 0.1 + 0.22 * rng() : 0.015 + 0.07 * rng()) + CLIMB_REST * (g.steep || 0);

    // Purchase: compacted prints hold; an uncompacted step on the steep lip slides.
    if (!g.print && g.comp < 0.5 && !onRock && !g.realign && !(g.steep > 0.5)) {   // a step kicked straight into a bank holds
      const gr = T.gradient(to.x, to.z, 0.3);
      const sl = Math.hypot(gr[0], gr[1]);
      if (sl > SLIP_SLOPE) this._startSlide(gr, sl, ev);
    }
  }

  _startSlide(gr, sl, ev) {
    const held = this.axe.state === 'planted';
    this.slide = { vx: (-gr[0] / sl) * 0.6, vz: (-gr[1] / sl) * 0.6, dist: 0, t: 0, mode: 'slide', held, lastSmear: [this.px, this.pz], rec: 0 };
    this.g.phase = 'slide';
    this.feet[0].planted = this.feet[1].planted = false;
    this.feet[0].print = this.feet[1].print = null;
    ev.push({ type: 'slip', x: this.px, z: this.pz });
  }

  _updateSlide(dt, ev) {
    const S = this.slide, T = this.w.terrain, I = this.w.imprints;
    S.t += dt;
    if (S.mode === 'slide') {
      this.crouch = Math.min(1, this.crouch + dt * 5);
      const g = T.gradient(this.px, this.pz, 0.3);
      const sl = Math.hypot(g[0], g[1]) + 1e-6;
      const th = Math.atan(sl);
      const acc = 9.81 * (Math.sin(th) - FRICTION * Math.cos(th));
      let v = Math.hypot(S.vx, S.vz);
      v = Math.max(0, v + acc * dt);
      const k = Math.min(1, dt * 5);
      let dx = lerp(S.vx / (v + 1e-6), -g[0] / sl, k), dz = lerp(S.vz / (v + 1e-6), -g[1] / sl, k);
      const dl = Math.hypot(dx, dz) || 1;
      S.vx = (dx / dl) * v; S.vz = (dz / dl) * v;
      let nx = this.px + S.vx * dt, nz = this.pz + S.vz * dt;
      S.dist += v * dt;
      // A planted axe holds the body at arm's length.
      if (this.axe.state === 'planted') {
        const ny = I.surface(nx, nz) + BODY.pelvisH * 0.55;
        if (!this._reachOK(nx, ny + 0.14 + 0.25, nz)) {
          nx = this.px; nz = this.pz;
          S.mode = 'arrested'; S.rec = 0;
          ev.push({ type: 'arrest', x: this.axe.tip[0], y: this.axe.tip[1], z: this.axe.tip[2], speed: v });
          this.bobV -= 0.25 * Math.min(1, v);
        }
      }
      this.px = nx; this.pz = nz; this.pvx = S.vx; this.pvz = S.vz;
      if (Math.hypot(nx - S.lastSmear[0], nz - S.lastSmear[1]) > 0.06) {
        I.stampSmear(S.lastSmear[0], S.lastSmear[1], nx, nz, 0.16, 0.035);
        S.lastSmear = [nx, nz];
      }
      const drop = this.startY - I.surface(nx, nz);
      if (S.mode === 'slide') {
        if (v < 0.2 && acc <= 0 && S.t > 0.25) { S.mode = 'arrested'; S.rec = 0; S.natural = true; }
        else if (S.dist > 3.2 || v > 5.5 || !I.inside(nx, nz) || S.t > 4) this._startFall(ev);
      }
      this._slideFeet(dt);
    } else {
      // Arrested: kick both feet in and stand back up.
      S.rec += dt;
      this.pvx = this.pvz = 0;
      if (S.rec > 0.35 && !S.kicked) {
        S.kicked = true;
        for (let s = 0; s < 2; s++) {
          const f = this.feet[s], side = s === 0 ? -1 : 1;
          f.yaw = this.torsoYaw; f.pitch = 0; f.roll = 0;
          f.x = this.px + this.R[0] * side * 0.1; f.z = this.pz + this.R[1] * side * 0.1;
          f.y = I.surface(f.x, f.z) - 0.09;
          I.stampBoot(f.x, f.z, f.yaw, side, f.y - FRAME_UNDER, { rim: 1 });
          f.print = I.addPrint({ x: f.x, z: f.z, yaw: f.yaw, y: f.y, fresh: true });
          f.planted = true;
          ev.push({ type: 'foot', side, x: f.x, y: f.y, z: f.z, comp: 0, rock: 0, len: 0.2, yaw: f.yaw, kick: true });
        }
      }
      if (S.rec > 0.4) this.crouch = Math.max(0, this.crouch - dt * 1.8);
      if (S.rec > 1.0 && this.crouch <= 0) {
        this.slide = null;
        this.g.phase = 'stand'; this.g.pause = 0.15;
        ev.push({ type: 'recovered' });
      }
    }
  }

  _slideFeet(dt) {
    const I = this.w.imprints, S = this.slide;
    const v = Math.hypot(S.vx, S.vz) + 1e-6;
    for (let s = 0; s < 2; s++) {
      const f = this.feet[s], side = s === 0 ? -1 : 1;
      const tx = this.px + this.R[0] * side * 0.11 + (S.vx / v) * 0.3, tz = this.pz + this.R[1] * side * 0.11 + (S.vz / v) * 0.3;
      const k = Math.min(1, dt * 10);
      f.x += (tx - f.x) * k; f.z += (tz - f.z) * k;
      f.y += (I.surface(f.x, f.z) - 0.02 - f.y) * Math.min(1, dt * 20);
      f.pitch += (0.25 - f.pitch) * k;
    }
  }

  _startFall(ev) {
    if (this.fall) return;
    this.fall = { t: 0 };
    ev.push({ type: 'fall' });
  }

  // ------------------------------------------------------------------ update

  update(dt, inp, ev) {
    const g = this.g, I = this.w.imprints;
    this.time += dt;

    // Head: free look. Torso: follows only past the neck's comfortable range.
    this.headYaw += inp.yaw;
    this.headPitch = clamp(this.headPitch + inp.pitch, -80 * DEG, 62 * DEG);
    const neck = this.headYaw - this.torsoYaw;
    if (Math.abs(neck) > NECK_COMFORT && !this.slide) {
      const ex = neck - Math.sign(neck) * NECK_COMFORT;
      this.torsoYaw += ex * (1 - Math.exp(-4.5 * dt));
      const n2 = this.headYaw - this.torsoYaw;
      if (Math.abs(n2) > 100 * DEG) this.torsoYaw = this.headYaw - Math.sign(n2) * 100 * DEG;
    }
    this._frame();

    if (this.fall) {
      this.fall.t += dt;
      this.fade = Math.min(1, this.fade + dt / 0.3);
      if (this.slide && this.slide.mode === 'slide') { this.px += this.slide.vx * dt; this.pz += this.slide.vz * dt; this._slideFeet(dt); }
      if (this.fall.t > 0.7) { ev.push({ type: 'reset', reason: 'fall' }); return; }
    } else {
      this.fade = Math.max(0, this.fade - dt / 0.45);
    }

    const moving = (inp.fwd !== 0 || inp.strafe !== 0) && !this.fall;
    if (g.cool > 0) g.cool -= dt;
    if (g.phase === 'slide') {
      this._updateSlide(dt, ev);
    } else if (g.phase === 'swing') {
      g.t += dt / g.dur;
      // The print opens under the descending boot: the floor goes down with the sole.
      if (!(g.rock > 0.5)) {
        const lead = Math.min(0.5, PRESS_TIME / g.dur);
        if (g.t > 1 - lead && g.t < 1) {
          const I = this.w.imprints, to = g.to, floor = to.y - FRAME_UNDER;
          if (g.press === undefined) {
            // From the highest snow under the sole: a step kicked into a slope starts at the toe.
            let top = floor;
            for (let q = -0.15; q < 0.19; q += 0.055) top = Math.max(top, I.surface(to.x - Math.sin(to.yaw) * q, to.z - Math.cos(to.yaw) * q));
            g.press = top - floor + 0.01;
          }
          I.stampBoot(to.x, to.z, to.yaw, g.foot === 0 ? -1 : 1, floor + g.press * (1 - (g.t - (1 - lead)) / lead), { rim: 0 });
        }
      }
      const t = clamp(g.t, 0, 1), e = smooth(Math.pow(t, lerp(1, CLIMB_EARLY, g.steep || 0)));
      const f = this.feet[g.foot], a = g.from, b = g.to;
      const arc = Math.sin(Math.PI * t), out = g.out * arc * arc;
      f.x = lerp(a.x, b.x, e) + this.R[0] * out; f.z = lerp(a.z, b.z, e) + this.R[1] * out;
      f.y = lerp(a.y, b.y, e) + g.lift * Math.pow(arc, 0.9);
      f.yaw = lerpAngle(a.yaw, b.yaw, e);
      // Heel leaves first; toe comes up before the boot is set down flat.
      f.pitch = lerp(a.pitch, b.pitch, e) - 0.34 * Math.sin(Math.PI * clamp(t * 1.7, 0, 1)) * (1 - t) + 0.1 * Math.sin(Math.PI * clamp((t - 0.45) * 1.8, 0, 1));
      f.roll = lerp(a.roll, b.roll, e);
      this.swing += dt * 5.5;
      if (g.t >= 1) this._plant(ev);
    } else {
      if (g.phase === 'settle') { g.t += dt; if (g.t >= g.settleDur) g.phase = 'stand'; }
      if (g.phase === 'stand') {
        if (g.pause > 0) g.pause -= dt;
        else if (moving && g.cool <= 0 && !(this.axe.state === 'planting' && this.axe.dur > 0.3)) {   // no step while reaching out to place the axe
          const F = this.F, R = this.R;
          let dx = F[0] * inp.fwd + R[0] * inp.strafe, dz = F[1] * inp.fwd + R[1] * inp.strafe;
          const dl = Math.hypot(dx, dz);
          if (!this._tryStep(dx / dl, dz / dl, false, ev)) g.cool = 0.12;
        } else if (!moving) {
          // Realign the feet under a turned torso, one at a time.
          const s = 1 - g.last;
          if (Math.abs(wrapPi(this.feet[s].yaw - this.torsoYaw)) > 32 * DEG) {
            if (!this._tryStep(this.F[0], this.F[1], true, ev)) g.cool = 0.3;
          } else if (Math.abs(wrapPi(this.feet[g.last].yaw - this.torsoYaw)) > 32 * DEG) {
            g.last = s;
          }
          this.axeBlocked = false;
        }
      }
    }
    if (!moving) this.axeBlocked = false;

    // Self-arrest: the axe can be planted while sliding.
    this._updateAxe(dt, inp, ev);
    if (this.axeBlocked) {
      this.strainT -= dt;
      if (this.strainT <= 0) { this.strainT = 0.9; ev.push({ type: 'strain' }); }
    } else this.strainT = 0;

    // Reaching out to an axe planted well ahead, the weight comes onto the leading foot.
    {
      const A = this.axe, far = A.state === 'planting' ? A.dur > 0.3 : A.state === 'planted' && (A.grip[0] - this.px) * this.F[0] + (A.grip[2] - this.pz) * this.F[1] > ONTO_FAR;
      this.onto += ((far ? 1 : 0) - this.onto) * (1 - Math.exp(-5 * dt));
    }
    // Pelvis follows the support, biased toward the weight-bearing leg.
    if (g.phase !== 'slide') {
      let tx, tz, ty, spread;
      const L = this.feet[0], Rf = this.feet[1];
      spread = Math.hypot(L.x - Rf.x, L.z - Rf.z);
      if (g.phase === 'swing') {
        const U = this.feet[1 - g.foot], S = this.feet[g.foot];
        let bias = 0.5 + 0.3 * Math.sin(Math.PI * clamp(g.t * 1.08, 0, 1));
        bias = Math.max(bias, 0.5 + ONTO * this.onto);
        tx = U.x * bias + S.x * (1 - bias); tz = U.z * bias + S.z * (1 - bias);
        ty = U.y * bias + lerp(g.from.y, g.to.y, smooth(clamp(g.t, 0, 1))) * (1 - bias);
      } else {
        const wgt = Math.max(g.phase === 'settle' ? 0.5 + 0.14 * (1 - g.t / g.settleDur) : 0.5, 0.5 + ONTO * this.onto);
        const A = this.feet[g.last], B = this.feet[1 - g.last];
        tx = A.x * wgt + B.x * (1 - wgt); tz = A.z * wgt + B.z * (1 - wgt);
        ty = A.y * wgt + B.y * (1 - wgt);
      }
      const o = this._o || (this._o = { x: 0, v: 0 });
      o.x = this.px; o.v = this.pvx; springStep(o, 'x', 'v', tx, 7.5, 1.0, dt); this.px = o.x; this.pvx = o.v;
      o.x = this.pz; o.v = this.pvz; springStep(o, 'x', 'v', tz, 7.5, 1.0, dt); this.pz = o.x; this.pvz = o.v;
      const gp = this.w.terrain.gradient(this.px, this.pz, 0.3);
      this.climb += (sstep(CLIMB_A, CLIMB_B, gp[0] * this.F[0] + gp[1] * this.F[1]) - this.climb) * (1 - Math.exp(-3 * dt));
      const hy = ty + BODY.pelvisH - 0.16 * spread * spread - this.reachDrop * 0.75 - this.crouch * 0.42;
      o.x = this.py; o.v = this.pvy; springStep(o, 'x', 'v', hy, 9, 0.9, dt); this.py = o.x; this.pvy = o.v;
      this.startY = ty;
    } else {
      const hy = I.surface(this.px, this.pz) + BODY.pelvisH - this.crouch * 0.5;
      const o = this._o || (this._o = { x: 0, v: 0 });
      o.x = this.py; o.v = this.pvy; springStep(o, 'x', 'v', hy, 12, 0.9, dt); this.py = o.x; this.pvy = o.v;
    }

    // Residual camera motion: damped step impacts and breathing.
    const b = this._b || (this._b = { x: 0, v: 0 });
    b.x = this.bob; b.v = this.bobV; springStep(b, 'x', 'v', 0, 17, 0.6, dt); this.bob = b.x; this.bobV = b.v;
    this.exertion = Math.max(0.12, this.exertion - dt * 0.035);
    this.breath += dt * (0.27 + 0.3 * this.exertion) * Math.PI * 2;

    if (!this.completed && this.pz < ROUTE.finishZ && !this.slide && !this.fall) {
      this.completed = true;
      ev.push({ type: 'complete' });
    }
    this._frame();
    this._solveReach(dt);
    this._carryHead(dt);
    if (this.axe.state === 'planted') this._solveGrip();
    // Left arm hangs plumb from the shoulder, held a little out from the hip for balance,
    // and swings against the stride. Bowed over to look at the feet it goes back as a
    // counterweight, out of the bottom of the view.
    const la = 0.075 - Math.sin(this.swing) * 0.075 - ARM_BACK * this.stoop;
    const lx = this.sLx - this.R[0] * 0.22 + this.F[0] * la;
    const ly = this.sLy - 0.47;
    const lz = this.sLz - this.R[1] * 0.22 + this.F[1] * la;
    const kk = Math.min(1, dt * 12);
    this.lhx += (lx - this.lhx) * kk; this.lhy += (ly - this.lhy) * kk; this.lhz += (lz - this.lhz) * kk;
    this._writePose();
  }

  // Where the head rides (hs) against where the neck pivot is: see HEAD_TAU.
  _carryHead(dt) {
    const n = this.neck, s = this.hs, v = this.hv, q = this.hn, kv = 1 - Math.exp(-dt / HEAD_TAU);
    for (let k = 0; k < 3; k++) {
      v[k] += ((n[k] - q[k]) / dt - v[k]) * kv; q[k] = n[k];
      s[k] += (v[k] + HEAD_PULL * (n[k] - s[k])) * dt;
      if (s[k] > n[k] + HEAD_LEASH) s[k] = n[k] + HEAD_LEASH; else if (s[k] < n[k] - HEAD_LEASH) s[k] = n[k] - HEAD_LEASH;
    }
  }

  _writePose() {
    const p = this.pose, P = POSE;
    p[0] = this.px; p[1] = this.py; p[2] = this.pz;
    p[P.TYAW] = this.torsoYaw; p[P.TPITCH] = this.lean; p[P.TROLL] = this.roll;
    const br = Math.sin(this.breath);
    const amp = 0.6 + 0.8 * this.exertion;
    p[P.HYAW] = this.headYaw;
    p[P.HPITCH] = this.headPitch + 0.0028 * amp * Math.sin(this.breath + 0.6) + this.bob * 0.25;
    const slideRoll = this.slide ? this.crouch * 0.12 : 0;
    p[P.HROLL] = this.roll * 0.35 + slideRoll - clamp((this.pvx * this.R[0] + this.pvz * this.R[1]) * 0.03, -0.012, 0.012);
    {
      const t = this.time, sd = (this.w.seed % 89) + 0.37;
      const footing = sstep(0.34, 0.77, -Math.sin(this.headPitch)) * clamp(Math.hypot(this.hv[0], this.hv[2]) / 0.4, 0, 1)
        * (1 - clamp(Math.abs(wrapPi(this.headYaw - this.torsoYaw)) / 0.6, 0, 1));
      p[P.HROLL] += ROLL_WANDER * (1 - ROLL_FOOTING * footing) * (noise2(t * 1.6, sd) + 0.6 * noise2(t * 0.9 + 11.3, sd + 7.1));
    }
    // Camera: neck pivot (which carries the stoop and the bow) plus an offset that swings
    // forward as the head tips down.
    const hs = this.hs, gh = HEAD_GIVE[0], gv = HEAD_GIVE[1];
    const nx = this.neck[0] + gh * Math.tanh((hs[0] - this.neck[0]) / gh), ny = this.neck[1] + gv * Math.tanh((hs[1] - this.neck[1]) / gv), nz = this.neck[2] + gh * Math.tanh((hs[2] - this.neck[2]) / gh);
    const cy = Math.cos(this.headYaw), sy = Math.sin(this.headYaw), cp = Math.cos(this.headPitch), sp = Math.sin(this.headPitch);
    // Head-local offset (0, camUp, -camFwd) rotated by pitch then yaw.
    const oy = BODY.camUp * cp + BODY.camFwd * sp;
    const oz = BODY.camUp * sp - BODY.camFwd * cp;
    const cx = nx + sy * oz, cyy = ny + oy + this.bob + 0.0035 * amp * br, cz = nz + cy * oz;
    p[P.CAM] = cx; p[P.CAM + 1] = cyy; p[P.CAM + 2] = cz;
    // Gaze hold (see HEAD_TAU): distance to the ground under the look, then the tip that keeps it in place.
    const dn = -sp;
    if (dn > 0.12) {
      const T = this.w.terrain, k = 1 / Math.max(dn, 0.25);
      let d = (cyy - T.height(cx, cz)) * k;
      d = clamp((cyy - T.height(cx - sy * cp * d, cz - cy * cp * d)) * k, 0.8, 25);
      const along = (nx - hs[0]) * sy * sp + (ny - hs[1]) * cp + (nz - hs[2]) * cy * sp;   // up the image
      p[P.HPITCH] -= HEAD_HOLD * sstep(0.12, 0.4, dn) * along / d;
    }
    p[P.HIP] = this.hip[0]; p[P.HIP + 1] = this.hip[1]; p[P.HIP + 2] = this.hip[2];
    for (let s = 0; s < 2; s++) {
      const f = this.feet[s], o = s === 0 ? P.FL : P.FR;
      p[o] = f.x; p[o + 1] = f.y; p[o + 2] = f.z; p[o + 3] = f.yaw; p[o + 4] = f.pitch; p[o + 5] = f.roll;
    }
    const A = this.axe;
    p[P.TIP] = A.tip[0]; p[P.TIP + 1] = A.tip[1]; p[P.TIP + 2] = A.tip[2];
    p[P.GRIP] = A.grip[0]; p[P.GRIP + 1] = A.grip[1]; p[P.GRIP + 2] = A.grip[2];
    p[P.PICK] = A.pick[0]; p[P.PICK + 1] = 0; p[P.PICK + 2] = A.pick[1];
    p[P.LHAND] = this.lhx; p[P.LHAND + 1] = this.lhy; p[P.LHAND + 2] = this.lhz;
    p[P.FADE] = this.fade; p[P.CROUCH] = this.crouch; p[P.TENSE] = this.tense; p[P.SWING] = this.swing;
  }
}
