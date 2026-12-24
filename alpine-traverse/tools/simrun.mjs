// Headless run of the reference replay through the simulation; prints a timeline.
import { World, makeInput, TICK_RATE } from '../src/sim/world.js';
import { compileScript, ReplayPlayer } from '../src/sim/replay.js';
import { referenceScript } from '../src/dev/referenceScript.js';
import { trackX } from '../src/sim/terrain.js';

let t0 = performance.now();
const w = new World();
console.log('world build ms', (performance.now() - t0).toFixed(0), 'prints', w.imprints.prints.length, 'debris', w.imprints.debris.length);
t0 = performance.now(); w.reset(); console.log('reset ms', (performance.now() - t0).toFixed(0));
const rp = new ReplayPlayer(compileScript(referenceScript, TICK_RATE));
const inp = makeInput();
const counts = {};
let steps = 0, lastLog = -1;
t0 = performance.now();
while (!rp.done) {
  rp.next(inp);
  w.step(inp);
  for (const e of w.events) {
    counts[e.type] = (counts[e.type] || 0) + 1;
    if (e.type !== 'foot' || process.argv.includes('-v')) { if (e.type !== 'foot') console.log(`  t=${w.time.toFixed(2)} ${e.type}`); }
    if (e.type === 'foot') steps++;
  }
  const s = Math.floor(w.time * 2);
  if (s !== lastLog) {
    lastLog = s;
    const p = w.player, T = w.terrain;
    const fy = Math.min(p.feet[0].y, p.feet[1].y);
    console.log(`t=${w.time.toFixed(1).padStart(4)} z=${p.pz.toFixed(2).padStart(6)} x=${p.px.toFixed(2).padStart(5)} off=${(p.px - trackX(p.pz)).toFixed(2).padStart(5)} eyeH=${(p.pose[10] - fy).toFixed(2)} yaw=${(p.headYaw * 57.3).toFixed(0).padStart(4)} pit=${(p.headPitch * 57.3).toFixed(0).padStart(4)} tyaw=${(p.torsoYaw * 57.3).toFixed(0).padStart(3)} axe=${p.axe.state.padEnd(11)} sun=${T.sunlit(p.px, w.terrain.height(p.px, p.pz) + 0.04, p.pz) ? 'SUN' : 'shd'} steps=${steps} ${p.g.phase}${p.axeBlocked ? ' AXE-BLOCK' : ''}`);
  }
}
console.log('sim ms', (performance.now() - t0).toFixed(0), 'events', JSON.stringify(counts), 'walked', w.player.walked.toFixed(2));
