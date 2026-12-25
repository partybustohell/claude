// What the audio engine is told about the simulation each frame.
//
// One function, used by the game loop (src/main.js) and by the offline renderer of the reference
// pass (tools/audio-pass.mjs), so that the tool measures exactly what the game plays. No DOM and no
// Web Audio here: it runs in Node.

const DEG = Math.PI / 180;

// The wind crosses the ridge from ahead and to the right: the way the sastrugi lie and the spindrift
// blows in the picture. Azimuth from forward (-Z) toward the right (+X).
export const WIND = {
  az: 72 * DEG,
  fan: [-18, -9, 0, 9, 18].map((a) => a * DEG),   // the stream is not one ray: it wraps round an obstacle
  weight: [1, 2, 3, 2, 1],
  reach: 12,          // metres upwind that can shelter the walker
  clear: -4 * DEG,    // terrain below this elevation, seen from the head, gives no shelter
  full: 11 * DEG,     // terrain above this one blocks that part of the stream
  head: 1.6,          // ear height above the snow under the walker
  lee: 0.3,           // state.wind in complete shelter (the engine reads 0 as still air)
  edge: [0.1, 0.5],   // wind at the ears is there or it is not: exposure below the first is heard
                      // as shelter, and with half the stream reaching the head it is open ground
};

/**
 * How exposed to the wind a point is, from the ground itself: 0 in the lee of whatever stands upwind
 * (the buttress beside the start and the bank), 1 on open ground (the crest). For each direction in
 * a narrow fan about the wind it finds how high the terrain stands above the walker's head, as an
 * angle, within `reach` metres upwind.
 */
export function windExposure(terrain, x, z, W = WIND) {
  const y = terrain.height(x, z) + W.head;
  let sum = 0, wsum = 0;
  for (let i = 0; i < W.fan.length; i++) {
    const a = W.az + W.fan[i], dx = Math.sin(a), dz = -Math.cos(a);
    let tan = -Infinity;
    for (let d = 0.5; d <= W.reach; d += 0.25) {
      const t = (terrain.height(x + dx * d, z + dz * d) - y) / d;
      if (t > tan) tan = t;
    }
    const u = Math.min(1, Math.max(0, (Math.atan(tan) - W.clear) / (W.full - W.clear)));
    sum += W.weight[i] * (1 - u * u * (3 - 2 * u));
    wsum += W.weight[i];
  }
  return sum / wsum;
}

// The walker moves a few centimetres a frame; the terrain is only searched again after 3 cm.
const memo = new WeakMap();
function exposureAt(world) {
  const p = world.player;
  let m = memo.get(world);
  if (!m) memo.set(world, (m = { x: NaN, z: NaN, e: 1 }));
  if (!(Math.hypot(p.px - m.x, p.pz - m.z) < 0.03)) { m.x = p.px; m.z = p.pz; m.e = windExposure(world.terrain, p.px, p.pz); }
  return m.e;
}

/** State for AudioEngine.update(), read from a World. */
export function audioState(world) {
  const p = world.player;
  const u = Math.min(1, Math.max(0, (exposureAt(world) - WIND.edge[0]) / (WIND.edge[1] - WIND.edge[0])));
  return {
    wind: WIND.lee + (1 - WIND.lee) * u * u * (3 - 2 * u), exertion: p.exertion, tense: p.tense, fade: p.fade,
    sliding: p.slide && p.slide.mode === 'slide' ? Math.min(1, Math.hypot(p.slide.vx, p.slide.vz) / 3) : 0,
    moving: p.g.phase === 'swing',
  };
}
