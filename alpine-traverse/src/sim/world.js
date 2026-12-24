// Simulation container: terrain, snow imprints and the player on a fixed tick.
import { Terrain } from './terrain.js';
import { ImprintField } from './imprints.js';
import { Player } from './player.js';
import { makeRng } from './mathx.js';

export const TICK_RATE = 120;
export const TICK = 1 / TICK_RATE;

export const makeInput = () => ({ fwd: 0, strafe: 0, yaw: 0, pitch: 0, axe: false, restart: false });

export class World {
  constructor(seed = 20260) {
    this.seed = seed;
    this.terrain = new Terrain();
    this.resets = 0;
    this.events = [];
    this.reset();
  }

  reset(faded = false) {
    this.rng = makeRng(this.seed);
    this.imprints = new ImprintField(this.terrain);
    this.imprints.buildTrack(77);
    this.player = new Player(this, faded);
    this.tick = 0;
    this.time = 0;
    this.resets++;
  }

  // Advance one tick. Events raised during the tick stay in this.events until the next call.
  step(inp) {
    const ev = this.events;
    ev.length = 0;
    const p = this.player;
    if (inp.restart && !p.fall) { p.fall = { t: 0.35 }; ev.push({ type: 'restart' }); }
    p.update(TICK, inp, ev);
    this.tick++;
    this.time = this.tick * TICK;
    for (let i = 0; i < ev.length; i++) {
      if (ev[i].type === 'reset') { this.reset(true); ev.push({ type: 'didReset' }); break; }
    }
  }

  // Wind exposure for audio: sheltered beside the buttress.
  windExposure() {
    const z = this.player.pz;
    const lee = Math.max(0, Math.min(1, (-0.8 - z) / 1.2)) * Math.max(0, Math.min(1, (z + 5.6) / 1.0));
    return 1 - 0.7 * lee;
  }
}
