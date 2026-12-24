// Boot and main loop: fixed-tick simulation, interpolated rendering, replay
// and developer hooks.
import { World, makeInput, TICK, TICK_RATE } from './sim/world.js';
import { POSE } from './sim/player.js';
import { ReplayPlayer, Recorder, compileScript } from './sim/replay.js';
import { referenceScript } from './dev/referenceScript.js';
import { Gfx } from './render/gfx.js';
import { Input } from './input.js';
import { loadAssets } from './render/assets.js';
import { setDem } from './sim/terrain.js';

const params = new URLSearchParams(location.search);
const canvas = document.getElementById('view');
const quality = params.get('q') || 'high';
// post: the camera pass (lens, exposure blur, sensor, response) that develops the frame; without it every material does its own.
const Q = {
  low: { clipN: 128, staticN: 192, farN: 256, shadowSize: 1024, msaa: false, post: false },
  medium: { clipN: 160, staticN: 256, farN: 384, shadowSize: 2048, msaa: true, post: true },
  high: { clipN: 192, staticN: 256, farN: 512, shadowSize: 2048, msaa: true, post: true },
}[quality] || {};

function fit() {
  // Letterbox to 16:9 inside the window.
  const fw = params.has('w') ? +params.get('w') : innerWidth, fh = params.has('h') ? +params.get('h') : innerHeight;
  let w = fw, h = Math.round((fw * 9) / 16);
  if (h > fh) { h = fh; w = Math.round((fh * 16) / 9); }
  const scale = params.has('scale') ? +params.get('scale') : Math.min(devicePixelRatio || 1, 2);
  canvas.style.width = w + 'px'; canvas.style.height = h + 'px';
  return [Math.max(2, Math.round(w * scale)), Math.max(2, Math.round(h * scale))];
}

const t0 = performance.now();
const assets = await loadAssets();
setDem(assets.dem);
const world = new World();
const gfx = new Gfx(canvas, world, { ...Q, assets, mblur: params.get('mblur') !== '0' }); // ?mblur=0: no exposure blur
const input = new Input(canvas);
const inp = makeInput();
let [cw, ch] = fit();
gfx.resize(cw, ch);
addEventListener('resize', () => { [cw, ch] = fit(); gfx.resize(cw, ch); });

const extras = [];
let audio = null;
const loadExtras = async () => {
  if (!params.has('nobody')) {
    try { const m = await import('./render/climber.js'); const c = new m.Climber(gfx); gfx.add(c); extras.push(c); } catch (e) { console.warn('climber unavailable', e); }
    try { const m = await import('./render/scatter.js'); const s = new m.Scatter(gfx, world); gfx.add(s); extras.push(s); } catch (e) { console.warn('scatter unavailable', e); }
  }
  try { const m = await import('./render/snowfx.js'); const s = new m.SnowFx(gfx, world); gfx.add(s); extras.push(s); } catch (e) { console.warn('snowfx unavailable', e); } // snowfx
  if (!params.has('mute')) {
    try { const m = await import('./audio/audio.js'); audio = new m.AudioEngine(); input.onGesture = () => audio.start(); } catch (e) { console.warn('audio unavailable', e); }
  }
};

const prev = new Float64Array(POSE.SIZE), cur = new Float64Array(POSE.SIZE), mix = new Float64Array(POSE.SIZE);
// Exposure blur (gfx.js) needs the pose one film frame, 1/60 s, before the one
// drawn, in simulation time: a frame then looks the same whatever was drawn
// before it and however fast the display runs. past[k]: the pose k + 1 ticks before prev.
const LAG = Math.max(1, Math.round(TICK_RATE / 60));
const past = Array.from({ length: LAG }, () => new Float64Array(POSE.SIZE)), mixE = new Float64Array(POSE.SIZE);
// After a jump (start, reset) nothing has moved yet.
const settle = () => { cur.set(world.player.pose); prev.set(cur); for (const p of past) p.set(cur); };
settle();

let replay = null, recorder = null, manual = false, acc = 0, last = performance.now();
const stats = { frames: 0, frameMs: [], dt: [], simTicks: 0 };
const perf = params.has('perf');

function startReplay(data) {
  world.reset();
  settle();
  for (const e of extras) if (e.onReset) e.onReset();
  replay = new ReplayPlayer(data);
  input.activity = false;
  acc = 0;
}
async function loadReplay(name) {
  if (name === 'reference') return compileScript(referenceScript, TICK_RATE);
  const res = await fetch(name.includes('/') ? name : `./replays/${name}.json`);
  return res.json();
}

function tick() {
  if (replay) {
    // Live input takes over immediately.
    if (input.activity || replay.done) { replay = null; input.sample(inp); } else replay.next(inp);
  }
  if (!replay) input.sample(inp);
  input.activity = false;
  if (recorder) recorder.push(inp);
  for (let k = LAG - 1; k > 0; k--) past[k].set(past[k - 1]);
  past[0].set(prev);
  prev.set(cur);
  world.step(inp);
  cur.set(world.player.pose);
  stats.simTicks++;
  let didReset = false;
  for (const e of world.events) {
    if (e.type === 'didReset') didReset = true;
    if (audio) audio.event(e);
    for (const x of extras) if (x.onEvent) x.onEvent(e, world);
  }
  if (didReset) { settle(); for (const x of extras) if (x.onReset) x.onReset(); }
  for (const x of extras) if (x.onTick) x.onTick(world); // snowfx
}

function draw(alpha, dt) {
  const e0 = past[LAG - 1], e1 = LAG > 1 ? past[LAG - 2] : prev; // LAG ticks before prev and cur
  for (let i = 0; i < POSE.SIZE; i++) { mix[i] = prev[i] + (cur[i] - prev[i]) * alpha; mixE[i] = e0[i] + (e1[i] - e0[i]) * alpha; }
  gfx.render(mix, dt, mixE);
  if (audio && audio.running) {
    const p = world.player;
    audio.update(dt, {
      wind: world.windExposure(), exertion: p.exertion, tense: p.tense, fade: p.fade,
      sliding: p.slide && p.slide.mode === 'slide' ? Math.min(1, Math.hypot(p.slide.vx, p.slide.vz) / 3) : 0,
      moving: p.g.phase === 'swing',
    });
  }
}

function frame(now) {
  requestAnimationFrame(frame);
  if (manual) return;
  const raw = now - last;
  const dt = Math.min(0.1, raw / 1000);
  last = now;
  acc += dt;
  while (acc >= TICK) { tick(); acc -= TICK; }
  const tA = performance.now();
  draw(acc / TICK, dt);
  stats.frames++;
  stats.frameMs.push(performance.now() - tA);
  stats.dt.push(raw);
  if (stats.frameMs.length > 3600) { stats.frameMs.shift(); stats.dt.shift(); }
  // ?perf shows the frame rate in the tab title (there is no HUD).
  if (perf && stats.frames % 30 === 0) {
    const n = Math.min(120, stats.dt.length), a = stats.dt.slice(-n).reduce((x, y) => x + y, 0) / n;
    document.title = `${(1000 / a).toFixed(0)} fps | ${a.toFixed(1)} ms | ${cw}x${ch}`;
  }
}

input.onKey = (e) => {
  if (e.code === 'KeyP') loadReplay('reference').then(startReplay);
  else if (e.code === 'F9') {
    if (!recorder) { world.reset(); settle(); recorder = new Recorder(TICK_RATE); document.title = 'Alpine Traverse (recording)'; }
    else {
      const blob = new Blob([JSON.stringify(recorder.toJSON())], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob); a.download = 'recording.json'; a.click();
      recorder = null; document.title = 'Alpine Traverse';
    }
    e.preventDefault();
  }
};

// Developer hooks used by the capture, performance and test scripts.
window.__alpine = {
  world, gfx, stats, POSE,
  get replaying() { return !!replay; },
  ready: null,
  setManual(v) { manual = v; last = performance.now(); acc = 0; },
  startReplay: async (name = 'reference') => startReplay(await loadReplay(name)),
  // Advance the simulation by whole ticks (manual mode) and draw one frame.
  advance(seconds) {
    const n = Math.round(seconds * TICK_RATE);
    for (let i = 0; i < n; i++) tick();
    draw(1, n * TICK);
    return world.time;
  },
  redraw() { draw(1, 0); },
  key(code, down) { if (down) input.keys.add(code); else input.keys.delete(code); if (down) input.activity = true; },
  look(dxPixels, dyPixels) { input.dx += dxPixels; input.dy += dyPixels; },
  axe(down) { input.axe = down; input.activity = true; },
  restart() { input.restart = true; },
  state() {
    const p = world.player;
    return { time: world.time, x: p.px, y: p.py, z: p.pz, yaw: p.headYaw, pitch: p.headPitch, torsoYaw: p.torsoYaw, phase: p.g.phase, axe: p.axe.state, walked: p.walked, completed: p.completed, fade: p.fade, resets: world.resets, slide: p.slide ? p.slide.mode : null, feet: p.feet.map((f) => [f.x, f.y, f.z, f.planted]) };
  },
};

window.__alpineAudio = () => (audio ? { running: audio.running, voices: audio.activeVoices } : null);
window.__alpine.ready = loadExtras().then(async () => {
  if (params.has('replay')) startReplay(await loadReplay(params.get('replay') || 'reference'));
  if (params.has('manual')) manual = true;
  console.log(`alpine: ready in ${(performance.now() - t0).toFixed(0)} ms`);
  requestAnimationFrame(frame);
  return true;
});
