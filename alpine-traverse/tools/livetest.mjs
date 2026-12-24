// Browser checks of the live game loop: replay start, live input taking over,
// audio start-up, walking, restart. Runs in real time: node tools/livetest.mjs [--gpu]
import { openGame, args } from './browser.mjs';

const A = args({ w: 640 });
const W = +A.w, H = Math.round((W * 9) / 16);
const { page, logs, close } = await openGame({ width: W, height: H, query: 'scale=1&q=low&replay=reference', gpu: !!A.gpu });
let failed = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  (' + detail + ')' : ''}`); if (!ok) failed++; };
const state = () => page.evaluate(() => ({ ...window.__alpine.state(), replaying: window.__alpine.replaying, frames: window.__alpine.stats.frames, audio: window.__alpineAudio ? window.__alpineAudio() : null }));
const untilSim = async (pred, maxMs = 90000) => { const t0 = Date.now(); let s; do { await page.waitForTimeout(250); s = await state(); } while (!pred(s) && Date.now() - t0 < maxMs); return s; };

let s = await untilSim((q) => q.time > 2.5);
check('reference replay starts on load and drives the controller', s.replaying && s.time > 2.5 && s.z < -0.5, `t=${s.time.toFixed(1)} z=${s.z.toFixed(2)}`);
const before = s;
await page.keyboard.down('KeyS');
await page.waitForTimeout(700);
s = await state();
check('live input takes over from the replay immediately', !s.replaying && s.resets === before.resets && s.time >= before.time, `replaying=${s.replaying} resets ${before.resets}->${s.resets} time ${before.time.toFixed(2)}->${s.time.toFixed(2)}`);
await page.keyboard.up('KeyS');

// Before the click that locks the pointer, the head follows the cursor over the canvas.
await page.mouse.move(W / 2 - 100, H / 2);
await page.waitForTimeout(400);
const yaw0 = (await state()).yaw;
await page.mouse.move(W / 2 + 100, H / 2 + 10, { steps: 8 });
await page.waitForTimeout(700);
s = await state();
check('mouse turns the head', Math.abs(s.yaw - yaw0) > 0.2, `${((s.yaw - yaw0) * 57.3).toFixed(1)} deg for 200 px`);

await page.mouse.click(W / 2, H / 2);
await page.waitForTimeout(600);
s = await state();
check('audio engine starts on the first gesture', s.audio && s.audio.running, JSON.stringify(s.audio));

const z0 = s.z, t0 = s.time;
await page.keyboard.down('KeyW');
// Four seconds of game time can take minutes of wall time under software rendering on a busy machine.
s = await untilSim((q) => q.time > t0 + 4, 240000);
await page.keyboard.up('KeyW');
check('holding W walks forward', z0 - s.z > 0.8, `${(z0 - s.z).toFixed(2)} m in ${(s.time - t0).toFixed(1)} s of game time`);

await page.keyboard.press('KeyR');
s = await untilSim((q) => q.resets > before.resets, 60000);
check('R restarts at the start of the route', s.resets === before.resets + 1 && Math.abs(s.z) < 0.4, `z=${s.z.toFixed(2)}`);

await page.keyboard.press('KeyP');
s = await untilSim((q) => q.replaying && q.time > 0.5, 30000);
check('P replays the reference pass', s.replaying);

const errs = logs.filter((l) => /PAGE ERROR|Uncaught|WebGL: INVALID|GL_INVALID/i.test(l));
check('no page or WebGL errors', errs.length === 0, errs.slice(0, 3).join(' | ').slice(0, 300));
console.log(`frames rendered: ${s.frames}`);
await close();
console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
