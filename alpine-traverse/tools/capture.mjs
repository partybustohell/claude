// Developer replay capture. Runs the recorded reference input through the same
// player controller the game uses, stepping the simulation deterministically,
// and saves stills at the comparison times.
//
//   node tools/capture.mjs [--out captures] [--w 1920] [--times 0.5,3.5,...]
//                          [--film path/to/reference.mp4]   side-by-side sheets (needs ffmpeg)
//                          [--sequence 10,11,30]            every frame from 10 s to 11 s at 30 fps
//                          [--crop x,y,w,h]                 draw and save only this region of the frame
//                                                           (pixels of the full frame, origin top left): about 4x faster
//                          [--replay name] [--q high] [--gpu] [--headed]
// Times must be in ascending order.
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { openGame, args, root } from './browser.mjs';

const A = args({ out: 'captures', w: 1920, times: '0.5,3.5,10,15,18.5,23.5,26,29.5', replay: 'reference', q: 'high' });
const W = +A.w, H = Math.round((W * 9) / 16);
const out = path.resolve(root, A.out);
fs.mkdirSync(out, { recursive: true });
let times = String(A.times).split(',').map(Number);
if (A.sequence) { const [a, b, fps] = String(A.sequence).split(',').map(Number); times = []; for (let t = a; t <= b + 1e-6; t += 1 / fps) times.push(+t.toFixed(4)); }

const { page, logs, close } = await openGame({ width: W, height: H, query: `manual&mute&scale=1&q=${A.q}&replay=${A.replay}`, gpu: !!A.gpu, headed: !!A.headed });
times.sort((x, y) => x - y);
const crop = A.crop ? String(A.crop).split(',').map(Number) : null;
if (crop) await page.evaluate(([x, y, w, h, fh]) => { const r = window.__alpine.gfx.renderer; r.setScissor(x, fh - y - h, w, h); r.setScissorTest(true); }, [...crop, H]);
const clip = crop ? { x: crop[0], y: crop[1], width: crop[2], height: crop[3] } : undefined;
let cur = 0;
const rows = [];
for (const t of times) {
  const st = await page.evaluate((dt) => { const a = window.__alpine; a.setManual(true); a.advance(dt); return a.state(); }, t - cur);
  cur = t;
  const file = path.join(out, `replay_${t}.png`);
  await page.screenshot({ path: file, clip });
  rows.push({ t, file });
  console.log(`t=${String(t).padEnd(5)} z=${st.z.toFixed(2)} yaw=${(st.yaw * 57.3).toFixed(0)} pitch=${(st.pitch * 57.3).toFixed(0)} axe=${st.axe} phase=${st.phase} -> ${path.relative(root, file)}`);
}
for (const l of logs) if (/ERROR|error/.test(l)) console.log('  [page]', l.slice(0, 300));
await close();

const ff = (a) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...a]);
if (A.film) {
  // The film is only read here, by this tool. It is never part of the game.
  for (const r of rows) {
    const film = path.join(out, `film_${r.t}.png`), cmp = path.join(out, `compare_${r.t}.png`);
    ff(['-ss', String(r.t), '-i', A.film, '-frames:v', '1', '-vf', `scale=${W}:${H}` + (crop ? `,crop=${crop[2]}:${crop[3]}:${crop[0]}:${crop[1]}` : ''), film]);
    ff(['-i', r.file, '-i', film, '-filter_complex', 'hstack', '-frames:v', '1', cmp]);
    console.log(`compare -> ${path.relative(root, cmp)}  (replay left, film right)`);
  }
}
if (A.sequence) {
  const list = path.join(out, 'sequence.txt');
  fs.writeFileSync(list, rows.map((r) => `file '${r.file}'\nduration 0.1`).join('\n'));
  try {
    const cols = Math.min(6, rows.length);
    ff(['-f', 'concat', '-safe', '0', '-i', list, '-vf', `scale=480:-1,tile=${cols}x${Math.ceil(rows.length / cols)}`, '-frames:v', '1', path.join(out, 'sequence_sheet.png')]);
    console.log(`contact sheet -> ${path.relative(root, path.join(out, 'sequence_sheet.png'))}`);
  } catch (e) { console.log('ffmpeg not available for the contact sheet; individual frames were saved'); }
}
