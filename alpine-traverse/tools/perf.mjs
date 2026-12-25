// Frame-time measurement of the reference replay in real time.
//   node tools/perf.mjs [--w 1920] [--seconds 30] [--q high] [--gpu] [--headed]
// Without --gpu the browser renders in software (SwiftShader); that number says
// nothing about a real GPU. On a machine with a GPU use --gpu --headed, or open
// the game with ?perf and read the tab title.
import { openGame, args } from './browser.mjs';

const A = args({ w: 1920, seconds: 30, q: 'high' });
const W = +A.w, H = Math.round((W * 9) / 16);
const { page, logs, close } = await openGame({ width: W, height: H, query: `mute&scale=1&q=${A.q}&replay=reference`, gpu: !!A.gpu, headed: !!A.headed });
const info = await page.evaluate(() => {
  const gl = window.__alpine.gfx.renderer.getContext();
  const ext = gl.getExtension('WEBGL_debug_renderer_info');
  return { renderer: ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER), size: [gl.drawingBufferWidth, gl.drawingBufferHeight] };
});
console.log('GL renderer:', info.renderer);
console.log('drawing buffer:', info.size.join('x'), 'quality:', A.q);
await page.evaluate(() => { const s = window.__alpine.stats; s.dt.length = 0; s.frameMs.length = 0; });
await page.waitForTimeout(+A.seconds * 1000);
const r = await page.evaluate(() => {
  const a = window.__alpine, s = a.stats, i = a.gfx.renderer.info;
  return { dt: s.dt.slice(), cpu: s.frameMs.slice(), calls: i.render.calls, tris: i.render.triangles, simTime: a.world.time, programs: i.programs.length, geometries: i.memory.geometries, textures: i.memory.textures };
});
const pct = (a, p) => { const b = a.slice().sort((x, y) => x - y); return b[Math.min(b.length - 1, Math.floor(b.length * p))]; };
const mean = (a) => a.reduce((x, y) => x + y, 0) / Math.max(1, a.length);
if (r.dt.length < 2) console.log('too few frames to measure');
else {
  const m = mean(r.dt);
  console.log(`frames: ${r.dt.length} in ${A.seconds} s`);
  console.log(`frame time: mean ${m.toFixed(2)} ms (${(1000 / m).toFixed(1)} fps), median ${pct(r.dt, 0.5).toFixed(2)} ms, 95th ${pct(r.dt, 0.95).toFixed(2)} ms, 99th ${pct(r.dt, 0.99).toFixed(2)} ms, worst ${Math.max(...r.dt).toFixed(1)} ms`);
  console.log(`frames over 16.7 ms: ${((100 * r.dt.filter((d) => d > 16.7).length) / r.dt.length).toFixed(1)} %`);
  console.log(`CPU time per frame (simulation excluded, draw submission): mean ${mean(r.cpu).toFixed(2)} ms, 95th ${pct(r.cpu, 0.95).toFixed(2)} ms`);
}
console.log(`per frame: ${r.calls} draw calls, ${(r.tris / 1e6).toFixed(2)} M triangles (all passes), ${r.programs} shader programs, ${r.textures} textures`);
for (const l of logs) if (/ERROR|error|warn/i.test(l)) console.log('  [page]', l.slice(0, 300));
await close();
