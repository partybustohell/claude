// First-person climber: head and torso, deliberate stepping with locked
// support feet, planted axe with arm reach limits, slips, arrests and falls.
// Everything advances on a fixed tick from an input frame, so recorded input
// reproduces a run exactly.

import { clamp, lerp, sstep, wrapPi, DEG, springStep } from './mathx.js';
import { trackX, ROUTE } from './terrain.js';

export const BODY = {
  pelvisH: 0.93, hipHalf: 0.085, thigh: 0.44, shin: 0.43, ankleH: 0.1,
  spine: 0.47, shoulderHalf: 0.19, neckUp: 0.56, camUp: 0.19, camFwd: 0.085,
  upperArm: 0.3, foreArm: 0.27, grip: 0.08,
  axeLen: 0.75,
};
const REACH = BODY.upperArm + BODY.foreArm + BODY.grip;
const AXE_TILT_MAX = 35 * DEG;
const NECK_COMFORT = 70 * DEG;
const SLIP_SLOPE = Math.tan(35 * DEG);
const FRICTION = 0.42;

// Layout of the pose buffer handed to the renderer (interpolated between ticks).
export const POSE = {
  PELVIS: 0, TYAW: 3, TPITCH: 4, TROLL: 5, HYAW: 6, HPITCH: 7, HROLL: 8, CAM: 9,
  FL: 12, FR: 18, TIP: 24, GRIP: 27, PICK: 30, LHAND: 33, FADE: 36, CROUCH: 37,
  TENSE: 38, SWING: 39, SIZE: 40,
};

const smooth = (t) => t * t * (3 - 2 * t);
// Looking down at the feet is a bow from the hips: they go back as the trunk comes forward,
// so the eye stays over the boots instead of swinging out ahead of them with the head
// (STOOP_FWD, metres along the trunk's heading, negative is back), and late in the bow the
// back rounds and the head sinks (STOOP_DROP). stoopOf is 0 upright and 1 looking straight
// down; it fades when the head is turned aside, because looking over a shoulder is done
// with the neck, not the back.
export const STOOP_FWD = -0.27, STOOP_DROP = 0.16;
export const stoopOf = (pitch, neckYaw = 0) => sstep(-58 * DEG, -76 * DEG, pitch) * sstep(75 * DEG, 35 * DEG, Math.abs(wrapPi(neckYaw)));
const lerpAngle = (a, b, t) => a + wrapPi(b - a) * t;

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

    this.torsoYaw = 0;
    this.headYaw = -14 * DEG;
    this.headPitch = -60 * DEG;
    this.px = (a.x + b.x) / 2; this.pz = (a.z + b.z) / 2;
    this.py = (a.y + b.y) / 2 + BODY.pelvisH;
    this.pvx = 0; this.pvz = 0; this.pvy = 0;
    this.g = { phase: 'stand', foot: -1, t: 0, dur: 0.55, from: null, to: null, lift: 0.08, settleDur: 0.2, pause: 0, last: 1, cool: 0 };
    this.slide = null;
    this.fall = null;
    this.fade = this.startFade;
    this.crouch = 0;
    this.reachDrop = 0;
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
    this.axe = { state: 'planted', t: 0, tip: [0, 0, 0], grip: [0, 0, 0], pick: [0, 0], latched: true, depth: 0.1, from: null, to: null, cool: 0, gv: [0, 0, 0] };
    this._frame();
    const tgt = this._choosePlant(true) || { x: this.px + 0.34, z: this.pz - 0.28 };
    const ty = I.surface(tgt.x, tgt.z);
    this.axe.tip = [tgt.x, ty - this.axe.depth, tgt.z];
    this.axe.grip = [tgt.x, ty - this.axe.depth + BODY.axeLen, tgt.z];
    this._setPick();
    I.stampHole(tgt.x, tgt.z, 0.015, this.axe.depth);
    this._solveGrip();
    // Left hand starts at its rest target (see update()).
    this.lhx = this.sLx - this.R[0] * 0.22 + this.F[0] * 0.075; this.lhy = this.sLy - 0.47; this.lhz = this.sLz - this.R[1] * 0.22 + this.F[1] * 0.075;
    this._writePose();
  }

  // ------------------------------------------------------------- body frame

  _frame() {
    const y = this.torsoYaw;
    const fx = -Math.sin(y), fz = -Math.cos(y), rx = Math.cos(y), rz = -Math.sin(y);
    // Forward lean: a little always, more when looking down or crouched.
    const look = clamp((-this.headPitch - 0.55) / 0.75, 0, 1);
    this.lean = 0.05 + 0.27 * look + 0.45 * this.crouch + 0.6 * this.reachDrop;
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
    this.tUp = [ux, uy, uz]; this.tRight = [tx, ty, tz];
    this.tFwd = [uy * tz - uz * ty, uz * tx - ux * tz, ux * ty - uy * tx];
    const s = BODY.spine, h = BODY.shoulderHalf;
    this.sRx = this.px + ux * s + tx * h; this.sRy = this.py + uy * s + ty * h; this.sRz = this.pz + uz * s + tz * h;
    this.sLx = this.px + ux * s - tx * h; this.sLy = this.py + uy * s - ty * h; this.sLz = this.pz + uz * s - tz * h;
  }
  get sway() { return 0; }

  // ------------------------------------------------------------------- axe

  _setPick() {
    const a = this.torsoYaw + 50 * DEG;
    this.axe.pick = [-Math.sin(a), -Math.cos(a)];
  }

  // Closest grip point the planted axe allows for shoulder (sx, sy, sz).
  _gripFor(sx, sy, sz, out) {
    const t = this.axe.tip, L = BODY.axeLen;
    let ax = sx - t[0], ay = sy - t[1], az = sz - t[2];
    const hl = Math.hypot(ax, az);
    let full = Math.atan2(hl, Math.max(ay, 0.01)) * 0.9;
    if (full > AXE_TILT_MAX) full = AXE_TILT_MAX;
    // Keep the shaft as upright as the arm allows: the smallest lean toward
    // the shoulder that brings the head within a comfortable reach.
    const want = REACH * 0.95;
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

  _solveGrip() {
    const d = this._gripFor(this.sRx, this.sRy, this.sRz, this.axe.grip);
    this.gripDist = d;
    return d;
  }

  // Reachable snow on the right for the spike. Returns {x, z} or null; sets
  // this._rockHit when the only thing in reach is rock.
  _choosePlant(initial = false) {
    const I = this.w.imprints, T = this.w.terrain;
    const C = initial ? [[0.40, 0.60], [0.42, 0.52], [0.42, 0.42], [0.4, 0.34], [0.36, 0.28], [0.33, 0.2]] : [[0.40, 0.58], [0.42, 0.50], [0.42, 0.44], [0.4, 0.36], [0.36, 0.32], [0.33, 0.3], [0.3, 0.2], [0.36, 0.1], [0.28, 0.42], [0.25, 0.05], [0.22, -0.08]];
    this._rockHit = false;
    for (let i = 0; i < C.length; i++) {
      const x = this.px + this.R[0] * C[i][0] + this.F[0] * C[i][1];
      const z = this.pz + this.R[1] * C[i][0] + this.F[1] * C[i][1];
      if (!I.inside(x, z)) continue;
      if (T.rockAt(x, z) > 0.4) { this._rockHit = true; continue; }
      if (I.offset(x, z) < -0.07) continue; // inside the trench: no purchase for a cane
      const gy = I.surface(x, z) - 0.1 + BODY.axeLen;
      const sy = this.sRy - 0.14;
      const d = Math.hypot(this.sRx - x, sy - gy, this.sRz - z);
      if (d > REACH * 0.98 || gy > this.sRy + 0.05) continue;
      return { x, z };
    }
    return null;
  }

  _updateAxe(dt, inp, ev) {
    const A = this.axe, I = this.w.imprints, L = BODY.axeLen;
    if (A.cool > 0) A.cool -= dt;
    if (inp.axe && A.latched && A.state === 'planted') A.latched = false;
    const want = inp.axe || A.latched;

    if (A.state === 'planted') {
      this._solveGrip();
      if (!want) { A.state = 'withdrawing'; A.t = 0; A.from = A.tip.slice(); ev.push({ type: 'axeWithdraw', x: A.tip[0], y: A.tip[1], z: A.tip[2] }); }
    } else if (A.state === 'withdrawing') {
      A.t += dt / 0.2;
      const k = smooth(clamp(A.t, 0, 1));
      const ux = A.grip[0] - A.tip[0], uy = A.grip[1] - A.tip[1], uz = A.grip[2] - A.tip[2];
      const ul = Math.hypot(ux, uy, uz) || 1;
      A.tip[0] = A.from[0] + (ux / ul) * 0.17 * k; A.tip[1] = A.from[1] + (uy / ul) * 0.17 * k; A.tip[2] = A.from[2] + (uz / ul) * 0.17 * k;
      A.grip[0] = A.tip[0] + (ux / ul) * L; A.grip[1] = A.tip[1] + (uy / ul) * L; A.grip[2] = A.tip[2] + (uz / ul) * L;
      if (A.t >= 1) { A.state = 'carried'; A.gv = [0, 0, 0]; }
    } else if (A.state === 'planting') {
      A.t += dt / A.dur;
      const t = clamp(A.t, 0, 1);
      const to = A.to;
      // Lift and carry over the target, then drive the spike down.
      const k1 = smooth(clamp(t / 0.55, 0, 1)), k2 = clamp((t - 0.55) / 0.45, 0, 1);
      const hoverY = to[1] + A.depth + 0.15;
      A.tip[0] = lerp(A.from[0], to[0], k1); A.tip[2] = lerp(A.from[2], to[2], k1);
      A.tip[1] = lerp(lerp(A.from[1], hoverY, k1) + 0.05 * Math.sin(Math.PI * k1), to[1], k2 * k2);
      const d = Math.hypot(A.grip[0] - A.tip[0], A.grip[1] - A.tip[1], A.grip[2] - A.tip[2]) || 1;
      // Keep the shaft near vertical while placing.
      const gx = lerp((A.grip[0] - A.tip[0]) / d, 0, 0.2), gz = lerp((A.grip[2] - A.tip[2]) / d, 0, 0.2);
      const gy = Math.sqrt(Math.max(0.2, 1 - gx * gx - gz * gz));
      A.grip[0] = A.tip[0] + gx * L; A.grip[1] = A.tip[1] + gy * L; A.grip[2] = A.tip[2] + gz * L;
      if (A.t >= 1) {
        A.state = 'planted';
        A.tip[0] = to[0]; A.tip[1] = to[1]; A.tip[2] = to[2];
        I.stampHole(to[0], to[2], 0.015, A.depth);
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
          A.state = 'planting'; A.t = 0; A.dur = this.slide ? 0.16 : 0.26; A.depth = 0.1;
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
    const need = A.state === 'planted' ? clamp(this.gripDist - 0.95 * REACH, -0.02, 0.03) : -0.03;
    this.reachDrop = clamp(this.reachDrop + need * dt * 9, 0, 0.14);
  }

  // Would the arm reach the planted axe with the pelvis at (px, py, pz)?
  _reachOK(px, py, pz) {
    const s = BODY.spine, h = BODY.shoulderHalf;
    const sx = px + this.R[0] * h, sz = pz + this.R[1] * h, sy = py + s - 0.14;
    const tmp = this._tmp3 || (this._tmp3 = [0, 0, 0]);
    return this._gripFor(sx, sy, sz, tmp) <= REACH * 0.985;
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
      L *= clamp(1 - 0.5 * Math.max(0, sd) - 0.25 * Math.max(0, -sd), 0.72, 1);
      let tx = U.x + dirx * L + R[0] * side * 0.13, tz = U.z + dirz * L + R[1] * side * 0.13;
      const lat = (tx - U.x) * R[0] + (tz - U.z) * R[1];
      if (side * lat < 0.09) { const fix = side * 0.09 - lat; tx += R[0] * fix; tz += R[1] * fix; }
      // Walking forward, lean toward the existing groove: find the centre of the
      // depression across the line of travel and shift the target a little
      // toward this foot's side of it. Steering input still wins.
      if (!realign && fwdness > 0.8) {
        const mx = (U.x + tx) * 0.5, mz = tz;
        let sw = 0, su = 0;
        for (let u = -0.45; u <= 0.451; u += 0.05) {
          const d = -I.offset(mx + R[0] * u, tz + R[1] * u) - 0.04;
          if (d > 0) { sw += d; su += d * u; }
        }
        if (sw > 0.25) {
          const want = (mx - tx) * R[0] + (mz - tz) * R[1] + su / sw + side * 0.065;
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
        print = I.findPrint(tx, tz, 0.14, (p) => {
          if (p === foot.print || p === U.print) return false;
          const ux = p.x - U.x, uz = p.z - U.z;
          if (ux * ux + uz * uz < 0.0289) return false;
          if ((ux * R[0] + uz * R[1]) * side < 0.03) return false;
          return (p.x - foot.x) * dirx + (p.z - foot.z) * dirz > 0.05;
        });
      }
      if (print) {
        tx = print.x; tz = print.z;
        yawT = lerpAngle(this.torsoYaw, print.yaw, 0.55);
        yT = print.y - (print.fresh ? 0.002 : 0.006);
        comp = 1;
      } else {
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
      if (rise > 0.52 || rise < -1.2 || (rockT > 0.5 && rise > 0.34)) continue;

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
        pitch = clamp(Math.atan(gg[0] * fx + gg[1] * fz), -0.3, 0.3) * (1 - comp * 0.6);
        roll = clamp(Math.atan(gg[0] * Math.cos(yawT) - gg[1] * Math.sin(yawT)), -0.2, 0.2) * (1 - comp * 0.6);
      }
      // Clearance over rims along the path.
      let maxS = -1e9;
      for (let k = 1; k <= 4; k++) {
        const q = k / 5;
        const sy = I.surface(lerp(from.x, tx, q), lerp(from.z, tz, q)) - lerp(from.y, yT, q);
        if (sy > maxS) maxS = sy;
      }
      g.lift = clamp(Math.max(0.07, maxS + 0.06), 0.07, 0.42);
      g.phase = 'swing'; g.foot = s; g.t = 0;
      g.dur = (0.5 + 0.1 * rng() + 0.06 * clamp(sd, 0, 1) + 0.2 * clamp(g.lift - 0.12, 0, 0.3)) * (realign ? 0.75 : 1);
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
    if (!onRock) I.stampBoot(to.x, to.z, to.yaw, side, to.y, { rim: g.comp < 0.5 ? 1 : 0.25, points: true });
    foot.print = g.print || (onRock ? null : I.addPrint({ x: to.x, z: to.z, yaw: to.yaw, y: to.y, fresh: true }));
    const stepLen = Math.hypot(to.x - g.from.x, to.z - g.from.z);
    this.walked += stepLen * 0.5;
    ev.push({ type: 'foot', side, x: to.x, y: to.y, z: to.z, comp: g.comp, rock: g.rock, len: stepLen, yaw: to.yaw });
    if (onRock) ev.push({ type: 'scrape', x: to.x, y: to.y, z: to.z, intensity: 0.5 });
    this.bobV -= 0.035 + 0.03 * (1 - g.comp);
    this.exertion = Math.min(1, this.exertion + 0.035 + 0.1 * Math.max(0, to.y - g.from.y));
    g.last = s; g.phase = 'settle'; g.t = 0;
    g.settleDur = 0.15 + 0.1 * rng();
    g.pause = rng() < 0.22 ? 0.1 + 0.22 * rng() : 0.015 + 0.07 * rng();

    // Purchase: compacted prints hold; an uncompacted step on the steep lip slides.
    if (!g.print && g.comp < 0.5 && !onRock && !g.realign) {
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
          I.stampBoot(f.x, f.z, f.yaw, side, f.y, { rim: 1, points: true });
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
      const t = clamp(g.t, 0, 1), e = smooth(t);
      const f = this.feet[g.foot], a = g.from, b = g.to;
      f.x = lerp(a.x, b.x, e); f.z = lerp(a.z, b.z, e);
      f.y = lerp(a.y, b.y, e) + g.lift * Math.pow(Math.sin(Math.PI * t), 0.9);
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
        else if (moving && g.cool <= 0) {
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

    // Pelvis follows the support, biased toward the weight-bearing leg.
    if (g.phase !== 'slide') {
      let tx, tz, ty, spread;
      const L = this.feet[0], Rf = this.feet[1];
      spread = Math.hypot(L.x - Rf.x, L.z - Rf.z);
      if (g.phase === 'swing') {
        const U = this.feet[1 - g.foot], S = this.feet[g.foot];
        const bias = 0.5 + 0.3 * Math.sin(Math.PI * clamp(g.t * 1.08, 0, 1));
        tx = U.x * bias + S.x * (1 - bias); tz = U.z * bias + S.z * (1 - bias);
        ty = U.y * bias + lerp(g.from.y, g.to.y, smooth(clamp(g.t, 0, 1))) * (1 - bias);
      } else {
        const wgt = g.phase === 'settle' ? 0.5 + 0.14 * (1 - g.t / g.settleDur) : 0.5;
        const A = this.feet[g.last], B = this.feet[1 - g.last];
        tx = A.x * wgt + B.x * (1 - wgt); tz = A.z * wgt + B.z * (1 - wgt);
        ty = A.y * wgt + B.y * (1 - wgt);
      }
      const o = this._o || (this._o = { x: 0, v: 0 });
      o.x = this.px; o.v = this.pvx; springStep(o, 'x', 'v', tx, 7.5, 1.0, dt); this.px = o.x; this.pvx = o.v;
      o.x = this.pz; o.v = this.pvz; springStep(o, 'x', 'v', tz, 7.5, 1.0, dt); this.pz = o.x; this.pvz = o.v;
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
    if (this.axe.state === 'planted') this._solveGrip();
    // Left arm hangs plumb from the shoulder, held a little out from the hip for balance,
    // and swings against the stride: looking down, the hand shows at the frame edge only
    // on its forward swing.
    const la = 0.075 - Math.sin(this.swing) * 0.075;
    const lx = this.sLx - this.R[0] * 0.22 + this.F[0] * la;
    const ly = this.sLy - 0.47;
    const lz = this.sLz - this.R[1] * 0.22 + this.F[1] * la;
    const kk = Math.min(1, dt * 12);
    this.lhx += (lx - this.lhx) * kk; this.lhy += (ly - this.lhy) * kk; this.lhz += (lz - this.lhz) * kk;
    this._writePose();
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
    // Camera: neck pivot plus an offset that swings forward as the head tips down.
    const nx = this.px + this.tUp[0] * BODY.neckUp, ny = this.py + this.tUp[1] * BODY.neckUp, nz = this.pz + this.tUp[2] * BODY.neckUp;
    const cy = Math.cos(this.headYaw), sy = Math.sin(this.headYaw), cp = Math.cos(this.headPitch), sp = Math.sin(this.headPitch);
    // Head-local offset (0, camUp, -camFwd) rotated by pitch then yaw.
    const oy = BODY.camUp * cp + BODY.camFwd * sp;
    const oz = BODY.camUp * sp - BODY.camFwd * cp;
    // The stoop (see STOOP_FWD): back along the trunk's heading, and down. View only;
    // reach is solved from the hips.
    const stoop = stoopOf(this.headPitch, this.headYaw - this.torsoYaw);
    p[P.CAM] = nx + sy * oz + this.F[0] * STOOP_FWD * stoop;
    p[P.CAM + 1] = ny + oy - STOOP_DROP * stoop * stoop + this.bob + 0.0035 * amp * br;
    p[P.CAM + 2] = nz + cy * oz + this.F[1] * STOOP_FWD * stoop;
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
