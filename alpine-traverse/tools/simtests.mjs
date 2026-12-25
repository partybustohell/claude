// Scenario tests for the simulation, run headless in Node: node tools/simtests.mjs
import { World, makeInput, TICK_RATE, TICK } from '../src/sim/world.js';
import { compileScript, ReplayPlayer } from '../src/sim/replay.js';
import { referenceScript } from '../src/dev/referenceScript.js';
import { trackX, ROUTE } from '../src/sim/terrain.js';
import { POSE } from '../src/sim/player.js';

let failed = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  (' + detail + ')' : ''}`); if (!ok) failed++; };

class Rig {
  constructor() { this.w = new World(); this.inp = makeInput(); this.events = []; this.maxPlantedDrift = 0; this._lock = [null, null]; }
  // Run for `sec` seconds; f(input, world) sets the controls each tick.
  run(sec, f = () => {}, until = null) {
    const n = Math.round(sec * TICK_RATE), w = this.w, i = this.inp;
    for (let k = 0; k < n; k++) {
      i.fwd = 0; i.strafe = 0; i.yaw = 0; i.pitch = 0; i.axe = false; i.restart = false;
      f(i, w);
      w.step(i);
      let reset = false;
      for (const e of w.events) { this.events.push({ t: w.time, ...e }); if (e.type === 'didReset') reset = true; }
      // Planted feet must not move between ticks (checked every tick).
      for (let s = 0; s < 2; s++) {
        const ft = w.player.feet[s];
        const sliding = !!w.player.slide;
        if (ft.planted && !sliding && !reset && this._lock[s] && this._lock[s].print === ft.print) {
          const d = Math.hypot(ft.x - this._lock[s].x, ft.y - this._lock[s].y, ft.z - this._lock[s].z);
          if (d > this.maxPlantedDrift) this.maxPlantedDrift = d;
        }
        this._lock[s] = ft.planted && !sliding && !reset ? { x: ft.x, y: ft.y, z: ft.z, print: ft.print } : null;
      }
      if (until && until(w)) return true;
    }
    return false;
  }
  has(type, since = 0) { return this.events.some((e) => e.type === type && e.t >= since); }
  count(type) { return this.events.filter((e) => e.type === type).length; }
}
const hash = (w) => { const p = w.player; return [p.px, p.py, p.pz, p.headYaw, p.headPitch, p.torsoYaw, p.walked, w.imprints.prints.length].map((v) => v.toFixed(6)).join(','); };

// 1. Reference replay: deterministic, and on the film's schedule.
{
  const runRef = () => {
    const r = new Rig(), rp = new ReplayPlayer(compileScript(referenceScript, TICK_RATE));
    const marks = {};
    // The film never shows the boots reaching the shade edge; it shows the edge sweeping down the
    // frame between 13 and 14 s as the head comes up. So the check follows the ground at the centre
    // of the view: shaded all the way up the bank, sunlit from about 13.4 s.
    let shadeExit = null, litOnBank = 0, tick = 0;
    const centreLit = (w) => {
      const q = w.player.pose, T = w.terrain;
      const cp = Math.cos(q[POSE.HPITCH]), sp = Math.sin(q[POSE.HPITCH]), cy = Math.cos(q[POSE.HYAW]), sy = Math.sin(q[POSE.HYAW]);
      const d = [-sy * cp, sp, -cy * cp];
      for (let t = 0.05; t < 40; t += 0.01) {
        const x = q[POSE.CAM] + d[0] * t, y = q[POSE.CAM + 1] + d[1] * t, z = q[POSE.CAM + 2] + d[2] * t;
        if (y < T.height(x, z)) return T.sunlit(x, y + 0.04, z);
      }
      return true;
    };
    r.run(30, (i, w) => {
      rp.next(i);
      const p = w.player;
      if (w.time > 9 && w.time < 14.5 && shadeExit === null && tick++ % 3 === 0 && centreLit(w)) { if (w.time < 12.6) litOnBank++; else shadeExit = w.time; }
      for (const t of [4, 15, 29.5]) if (marks[t] === undefined && w.time >= t) marks[t] = p.pz;
    });
    return { r, marks, shadeExit, litOnBank };
  };
  const a = runRef(), b = runRef();
  check('replay is deterministic', hash(a.r.w) === hash(b.r.w));
  const p = a.r.w.player;
  check('reference pass walks about 12 m', p.walked > 11 && p.walked < 14, `${p.walked.toFixed(2)} m`);
  check('the bank is in shade and the shade edge passes the centre of the view near 13.4 s', a.litOnBank === 0 && a.shadeExit > 13.1 && a.shadeExit < 13.8, `${a.shadeExit === null ? 'never' : a.shadeExit.toFixed(2) + ' s'}, lit samples on the bank ${a.litOnBank}`);
  check('top of the step reached by 15 s', a.marks[15] < -5.5, `z=${a.marks[15].toFixed(2)}`);
  check('still short of the outcrop at 29.5 s', a.marks[29.5] > ROUTE.outcropZ + 2, `z=${a.marks[29.5].toFixed(2)}`);
  check('stays in the track', Math.abs(p.px - trackX(p.pz)) < 0.15);
  check('planted feet never move during the reference pass', a.r.maxPlantedDrift < 1e-9, `max ${a.r.maxPlantedDrift.toExponential(1)} m`);
  check('no slip or fall during the reference pass', !a.r.has('slip') && !a.r.has('fall'));
  check('axe planted and withdrawn', a.r.count('axePlant') >= 4 && a.r.count('axeWithdraw') >= 4, `${a.r.count('axePlant')} plants`);
}

// 2. Stopping mid-route: the current weight transfer finishes, then the stance settles.
{
  const r = new Rig();
  r.run(9, (i) => { i.fwd = 1; });
  const z0 = r.w.player.pz, steps0 = r.count('foot');
  r.run(0.1, () => {});
  const midSwing = r.w.player.g.phase;
  r.run(2.0, () => {});
  const p = r.w.player;
  check('releasing movement settles to a stand', p.g.phase === 'stand', `was ${midSwing}, now ${p.g.phase}`);
  check('at most one more step after release', r.count('foot') - steps0 <= 1, `${r.count('foot') - steps0}`);
  check('both feet planted at rest', p.feet[0].planted && p.feet[1].planted);
  const z1 = p.pz;
  r.run(2.0, () => {});
  check('no drift while standing', Math.abs(r.w.player.pz - z1) < 0.01 && Math.abs(z1 - z0) < 0.6, `moved ${(z0 - z1).toFixed(2)} m after release`);
  check('planted feet never move (stop test)', r.maxPlantedDrift < 1e-9);
}

// 3. Looking sideways while walking: the head turns freely, the route is kept.
{
  const r = new Rig();
  r.run(15.5, (i) => { i.fwd = 1; });
  const z0 = r.w.player.pz, yawA = r.w.player.headYaw;
  let k = 0;
  r.run(5, (i) => { i.fwd = 1; if (k++ < 60) i.yaw = (60 * Math.PI / 180) / 60; });
  const p = r.w.player;
  check('head turns 60 degrees and holds it', Math.abs(p.headYaw - yawA - 60 * Math.PI / 180) < 0.02, `${((p.headYaw - yawA) * 57.3).toFixed(1)} deg`);
  check('walking continues while looking sideways', z0 - p.pz > 1.2, `${(z0 - p.pz).toFixed(2)} m`);
  check('torso keeps its heading inside the comfortable range', Math.abs(p.torsoYaw) < 0.2, `${(p.torsoYaw * 57.3).toFixed(1)} deg`);
  check('still on the track', Math.abs(p.px - trackX(p.pz)) < 0.2, `${(p.px - trackX(p.pz)).toFixed(2)} m`);
  // Past the comfortable range the torso follows gradually.
  k = 0;
  r.run(3, (i) => { if (k++ < 60) i.yaw = (60 * Math.PI / 180) / 60; });
  check('torso follows a 120 degree look', r.w.player.torsoYaw > 0.5, `${(r.w.player.torsoYaw * 57.3).toFixed(0)} deg`);
}

// 4. Slip on the steep lip, arrested with the axe.
{
  const r = new Rig();
  r.run(16, (i) => { i.fwd = 1; });
  const slipped = r.run(8, (i) => { i.strafe = -1; }, () => r.has('slip'));
  check('stepping onto the steep lip causes a slip', slipped);
  const t0 = r.w.time;
  r.run(4, (i) => { i.axe = true; });
  check('planted axe arrests the slip', r.has('arrest', t0), r.events.filter((e) => e.t >= t0 && e.type !== 'foot').map((e) => e.type).join(','));
  check('no fall after the arrest', !r.has('fall', t0));
  r.run(4, (i) => { i.axe = true; });
  check('climber recovers a stance', r.has('recovered', t0) && !r.w.player.slide, `phase ${r.w.player.g.phase}`);
  check('world was not reset', r.w.resets === 1);
}

// 5. Missed recovery: quick fade and reset to the start.
{
  const r = new Rig();
  r.run(16, (i) => { i.fwd = 1; });
  r.run(8, (i) => { i.strafe = -1; }, () => r.has('slip'));
  const t0 = r.w.time;
  let maxFade = 0;
  const done = r.run(6, (i, w) => { maxFade = Math.max(maxFade, w.player.fade); }, () => r.has('didReset'));
  check('unarrested slip becomes a fall', r.has('fall'));
  check('fall fades out and resets', done && maxFade > 0.9, `reset after ${(r.events.find((e) => e.type === 'fall').t - t0).toFixed(2)} s of sliding`);
  const p = r.w.player;
  check('reset returns to the start', Math.abs(p.pz) < 0.3 && r.w.resets === 2 && r.w.time < 0.1, `z=${p.pz.toFixed(2)}`);
  check('snow is restored on reset', r.w.imprints.prints.every((q) => !q.fresh));
}

// 6. Restart key.
{
  const r = new Rig();
  r.run(10, (i) => { i.fwd = 1; });
  const before = r.w.player.pz;
  let first = true;
  const done = r.run(3, (i) => { i.restart = first; first = false; }, () => r.has('didReset'));
  check('R restarts from the start', done && before < -2 && Math.abs(r.w.player.pz) < 0.3, `from z=${before.toFixed(2)}`);
}

// 7. Completing the traverse.
{
  const r = new Rig();
  const done = r.run(90, (i) => { i.fwd = 1; }, () => r.has('complete'));
  const p = r.w.player;
  check('reaching the outcrop completes the traverse', done, `at ${r.w.time.toFixed(1)} s, z=${p.pz.toFixed(2)}`);
  check('no slip on the way', !r.has('slip'));
  const yaw0 = p.headYaw;
  r.run(2, (i) => { i.yaw = 0.004; });
  check('free to look around after completing', Math.abs(r.w.player.headYaw - yaw0) > 0.5 && r.w.resets === 1);
  r.run(6, (i) => { i.fwd = 1; });
  check('safe stopping place beyond the outcrop', !r.has('slip') && !r.has('fall') && r.w.player.pz < ROUTE.finishZ, `z=${r.w.player.pz.toFixed(2)}`);
  check('planted feet never move (full traverse)', r.maxPlantedDrift < 1e-9);
}

// 8. Axe reach: a step that would overextend the arm waits for the axe.
{
  const r = new Rig();
  r.run(1.0, () => {});
  const z0 = r.w.player.pz;
  r.run(6, (i) => { i.fwd = 1; i.axe = true; });
  const held = r.w.player.pz;
  check('holding the planted axe limits how far the body can go', z0 - held < 1.3 && r.w.player.axe.state === 'planted', `${(z0 - held).toFixed(2)} m, strain events ${r.count('strain')}`);
  r.run(4, (i) => { i.fwd = 1; });
  check('lifting the axe lets the step continue', held - r.w.player.pz > 0.8, `${(held - r.w.player.pz).toFixed(2)} m`);
}

console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
