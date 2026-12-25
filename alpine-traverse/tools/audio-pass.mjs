// Renders the soundtrack of the 30 s reference pass and measures it.
//
//   node tools/audio-pass.mjs [--out <dir>] [--ref <wav>] [--seed <n>] [--seeds <count>] [--tag <name>]
//                             [--url <http://host:port>] [--no-stems]
//
// 1. Runs the reference replay through the simulation in Node the way the game loop does (two 120 Hz
//    ticks, then one audio update, per 60 Hz frame) and records the events and the state the game
//    hands to the audio engine (src/audio/scene.js).
// 2. Plays that timeline into src/audio/audio.js on an OfflineAudioContext in headless Chromium with
//    a seeded random generator: the same seed gives the same schedule of breaths, gusts, lulls and
//    one-shots. The samples of two renders agree to within about one 16-bit step, not bit for bit
//    (Chromium's breath voices differ in their last bits from run to run).
// 3. Writes <out>/<tag>.wav (and the wind, breath and contact stems), <tag>.json, and prints:
//    band levels per second (wind 60-300 Hz, mid 300-2k, high 2k-8k), transients, octave spectrum,
//    breath period, the contact audit and the checks a listener would otherwise make (clipping, DC,
//    clicks, stereo, the first second, repeatability). With --ref the same measurements are taken
//    from that WAV (the film's soundtrack, which is only ever measured) and set beside ours.
//    --seeds <count> repeats the mix with further seeds: the game itself is never seeded, so this
//    shows how much of a result is chance.
//
// Nothing is written inside the repository unless --out points there (default: the system temp dir).
// Exits non-zero if a check fails.

import { createRequire } from 'module';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import path from 'path';
import os from 'os';
import fs from 'fs';
import { World, makeInput, TICK_RATE } from '../src/sim/world.js';
import { compileScript, ReplayPlayer } from '../src/sim/replay.js';
import { referenceScript } from '../src/dev/referenceScript.js';
import { audioState } from '../src/audio/scene.js';
import {
  dB, f1, fromB64, readWav, writeWav, rms, peak, mono, mean, sd, median, aWeight,
  bandZ, bandLevels, octaveLevels, transients, onsets, breathPeriod, correlation,
} from './lib/audio-dsp.mjs';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const opt = (name, d) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : d; };
const OUT = opt('out', path.join(os.tmpdir(), 'alpine-traverse-audio'));
const REF = opt('ref', '');
const SEED = +opt('seed', 1);
const SEEDS = +opt('seeds', 0);
const TAG = opt('tag', 'pass');
const URL_BASE = opt('url', '');
const STEMS = !args.includes('--no-stems');
const PORT = 5197, FPS = 60, DUR = referenceScript.duration;

// ---- the simulation's side -------------------------------------------------------------------

// frames[k]: what the game loop has seen by k / FPS seconds. Events carry the simulation time.
function simulate() {
  const w = new World(), rp = new ReplayPlayer(compileScript(referenceScript, TICK_RATE)), inp = makeInput();
  const per = TICK_RATE / FPS, frames = [], idle = makeInput();
  for (let k = 0; k < DUR * FPS; k++) {
    const e = [];
    if (k > 0) for (let i = 0; i < per; i++) {
      if (rp.done) Object.assign(inp, idle); else rp.next(inp);
      w.step(inp);
      for (const ev of w.events) e.push({ ...ev, simT: w.time });
    }
    frames.push({ e, s: audioState(w), z: w.player.pz });
  }
  return frames;
}

// ---- helpers -----------------------------------------------------------------------------------

const results = [];
function check(name, pass, detail) {
  results.push({ name, pass });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
}
const pad = (v, n = 6) => String(v).padStart(n);
const row = (label, a) => '      ' + label.padEnd(18) + a.map((v) => pad(typeof v === 'number' ? f1(v) : v)).join('');
const avgDb = (a) => 10 * Math.log10(mean(a.map((v) => 10 ** (v / 10))));

async function waitFor(url, ms = 20000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try { const r = await fetch(url); if (r.ok) return; } catch (_) { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('dev server did not start: ' + url);
}

// Isolated single-sample steps: a jump between two neighbouring samples that is large in itself
// and several times anything within a millisecond on either side. A crunch or a tick is a burst
// of such jumps and is not counted; a source cut off or started mid-wave is.
function clicks(x, sr, floor = 0.02, ratio = 5) {
  const w = Math.round(sr * 0.001), out = [];
  for (let n = w + 2; n < x.length - w - 2; n++) {
    const d = Math.abs(x[n] - x[n - 1]);
    if (d < floor) continue;
    let m = 0;
    for (let k = 2; k <= w; k++) { const a = Math.abs(x[n - k] - x[n - k - 1]), b = Math.abs(x[n + k] - x[n + k - 1]); if (a > m) m = a; if (b > m) m = b; }
    if (d > ratio * m) out.push({ t: n / sr, d });
  }
  return out;
}

function measure(x, sr) {
  const dur = x.length / sr;
  return {
    rms: dB(rms(x, sr)), peak: dB(peak(x)),
    wind: bandLevels(x, sr, 60, 300, 1, Math.floor(dur)), mid: bandLevels(x, sr, 300, 2000, 1, Math.floor(dur)), high: bandLevels(x, sr, 2000, 8000, 1, Math.floor(dur)),
    oct: octaveLevels(x, sr), trans: transients(x, sr), transMid: transients(x, sr, 1000, 3000), onsets: onsets(x, sr), breath: breathPeriod(x, sr),
  };
}

// The deepest stretch of at least `len` seconds in a per-second level series, against the rest.
function lull(levels, from, len = 3) {
  let best = null;
  for (let a = from; a + len <= levels.length; a++) {
    const inside = avgDb(levels.slice(a, a + len)), rest = avgDb(levels.slice(from).filter((_, i) => i + from < a || i + from >= a + len));
    if (!best || rest - inside > best.depth) best = { t0: a, t1: a + len, depth: rest - inside, level: inside, rest };
  }
  return best;
}

// ---- main --------------------------------------------------------------------------------------

async function main() {
  const { chromium } = require('playwright');
  const frames = simulate();
  const simEvents = frames.flatMap((f) => f.e);
  const count = {};
  for (const e of simEvents) count[e.type] = (count[e.type] || 0) + 1;
  console.log(`reference pass: ${DUR} s, ${frames.length} frames, simulation events ${JSON.stringify(count)}`);
  const wst = frames.map((f) => f.s.wind);
  console.log('      state.wind each second:     ' + Array.from({ length: DUR }, (_, s) => wst[s * FPS].toFixed(2)).join(' '));
  console.log('      state.exertion each second: ' + Array.from({ length: DUR }, (_, s) => frames[s * FPS].s.exertion.toFixed(2)).join(' '));

  let server = null, base = URL_BASE, browser = null;
  if (!base) {
    server = spawn(process.execPath, [path.join(ROOT, 'node_modules/vite/bin/vite.js'), '--port', String(PORT), '--strictPort'], { cwd: ROOT, stdio: 'ignore' });
    base = `http://localhost:${PORT}`;
  }
  const out = { tag: TAG, seed: SEED };
  try {
    const pageUrl = base + '/audio-test.html';
    await waitFor(pageUrl);
    browser = await chromium.launch();
    const page = await browser.newPage();
    const problems = [];
    page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') problems.push(`${m.type()}: ${m.text()}`); });
    page.on('pageerror', (e) => problems.push('pageerror: ' + e.message));
    await page.route('**/@vite/client', (route) => route.fulfill({ contentType: 'application/javascript', body: '' }));
    await page.goto(pageUrl);
    await page.waitForFunction(() => typeof window.renderTimeline === 'function');
    const timeline = frames.map((f) => ({ e: f.e, s: f.s }));
    const render = async (o = {}) => {
      const r = await page.evaluate((a) => window.renderTimeline(a), { dur: DUR, step: 1 / FPS, frames: timeline, seed: SEED, ...o });
      r.L = fromB64(r.L); r.R = fromB64(r.R); r.M = mono(r);
      return r;
    };

    const full = await render();
    const sr = full.sampleRate, file = path.join(OUT, TAG + '.wav');
    writeWav(file, [full.L, full.R], sr);
    console.log(`\n== ${file} (seed ${SEED}, rendered in ${Math.round(full.renderMs)} ms) ==`);
    // Chromium's own arithmetic differs in the last bit or two between runs (the wind bus), so
    // "the same" is: the same schedule, and samples equal to well below one 16-bit step.
    const again = await render();
    let worst = again.L.length === full.L.length ? 0 : 1, worstT = 0;
    for (let i = 0; i < full.L.length && worst < 1; i++) { const d = Math.max(Math.abs(again.L[i] - full.L[i]), Math.abs(again.R[i] - full.R[i])); if (d > worst) { worst = d; worstT = i / sr; } }
    const samePlan = JSON.stringify(again.shots) === JSON.stringify(full.shots) && JSON.stringify(again.breaths) === JSON.stringify(full.breaths);
    check('the same seed renders the same soundtrack', samePlan && worst < 1e-4, `same one-shots and breaths: ${samePlan}; largest sample difference between two renders ${worst === 0 ? 'none' : `${f1(dB(worst))} dBFS at ${worstT.toFixed(2)} s`} (one 16-bit step is -90.3 dBFS)`);
    if (process.env.AUDIO_PASS_DIFF) {
      const per = [];
      for (let k = 0; k < DUR * 4; k++) { let m = 0; for (let i = Math.floor((k * sr) / 4); i < Math.floor(((k + 1) * sr) / 4); i++) m = Math.max(m, Math.abs(again.L[i] - full.L[i]), Math.abs(again.R[i] - full.R[i])); per.push(m ? Math.round(dB(m)) : -999); }
      console.log('      largest difference per quarter second (dBFS): ' + per.join(' '));
    }


    const ours = measure(full.M, sr);
    const ref = REF && fs.existsSync(REF) ? readWav(REF) : null;
    const film = ref ? measure(ref.x, ref.sr) : null;
    out.ours = ours; out.film = film;

    // ---------------------------------------------------------------- levels
    console.log(`\n== levels ==`);
    console.log(`      ours: RMS ${f1(ours.rms)} dBFS, peak ${f1(dB(Math.max(peak(full.L), peak(full.R))))} dBFS` + (film ? `;  film: RMS ${f1(film.rms)} dBFS, peak ${f1(film.peak)} dBFS` : ''));
    const secs = Array.from({ length: DUR }, (_, s) => s);
    console.log(row('second', secs));
    for (const [key, label] of [['wind', 'wind 60-300 Hz'], ['mid', 'mid 300-2k'], ['high', 'high 2k-8k']]) {
      console.log(row(label + ' ours', ours[key]));
      if (film) { console.log(row(label + ' film', film[key].slice(0, DUR))); console.log(row('   ours - film', ours[key].map((v, i) => v - film[key][i]))); }
    }
    // Sheltered and exposed stretches as the simulation itself reports them.
    const lee = secs.filter((s) => Math.max(...wst.slice(s * FPS, (s + 1) * FPS)) < 0.45 && s >= 1), open = secs.filter((s) => Math.min(...wst.slice(s * FPS, (s + 1) * FPS)) > 0.9);
    const span = (a) => (a.length ? `${a[0]}-${a[a.length - 1] + 1} s` : 'none');
    const contrast = (m) => avgDb(open.map((s) => m.wind[s])) - avgDb(lee.map((s) => m.wind[s]));
    out.lee = lee; out.open = open;
    if (lee.length && open.length) {
      out.contrast = contrast(ours);
      console.log(`      wind band, exposed seconds (${span(open)}, ${open.length} s) against sheltered ones (${span(lee)}, ${lee.length} s): ours ${f1(avgDb(open.map((s) => ours.wind[s])))} / ${f1(avgDb(lee.map((s) => ours.wind[s])))} dB, contrast ${f1(out.contrast)} dB` + (film ? `;  film over the same seconds ${f1(avgDb(open.map((s) => film.wind[s])))} / ${f1(avgDb(lee.map((s) => film.wind[s])))} dB, contrast ${f1(contrast(film))} dB` : ''));
    }
    const crest0 = open.length ? open[0] : 15;
    const lo = lull(ours.wind, crest0), lf = film ? lull(film.wind.slice(0, DUR), crest0) : null;
    out.lull = lo;
    console.log(`      deepest 3 s on the crest (from ${crest0} s): ours ${lo.t0}-${lo.t1} s, ${f1(lo.depth)} dB under the rest` + (lf ? `;  film ${lf.t0}-${lf.t1} s, ${f1(lf.depth)} dB` : ''));
    if (film) {
      const d = ours.wind.map((v, i) => v - film.wind[i]);
      console.log(`      wind band, ours - film per second: mean ${f1(mean(d))} dB, RMS ${f1(Math.sqrt(mean(d.map((v) => v * v))))} dB, worst ${f1(Math.max(...d.map(Math.abs)))} dB`);
    }

    // ---------------------------------------------------------------- spectrum
    console.log('\n== long-term spectrum, octave bands (dBFS) ==');
    const bands = Object.keys(ours.oct);
    console.log(row('band (Hz)', bands));
    console.log(row('ours', bands.map((b) => ours.oct[b])));
    if (film) {
      const diff = bands.map((b) => ours.oct[b] - film.oct[b]);
      console.log(row('film', bands.map((b) => film.oct[b])));
      console.log(row('ours - film', diff));
      out.octDiff = Object.fromEntries(bands.map((b, i) => [b, diff[i]]));
      console.log(`      largest difference 125 Hz - 8 kHz: ${f1(Math.max(...diff.slice(1).map(Math.abs)))} dB; overall level ours - film ${f1(ours.rms - film.rms)} dB`);
    }

    // ---------------------------------------------------------------- transients and contacts
    console.log('\n== transients ==');
    const list = (t) => t.map((p) => `${p.t.toFixed(2)}(${p.dB.toFixed(0)})`).join(' ');
    const per10 = (n, d) => f1((n / d) * 10);
    console.log(`      3-9 kHz, 8 dB over the 2 s median: ours ${ours.trans.length} (${per10(ours.trans.length, DUR)} per 10 s)` + (film ? `;  film ${film.trans.length} (${per10(film.trans.length, ref.x.length / ref.sr)} per 10 s)` : ''));
    console.log('        ours: ' + list(ours.trans));
    if (film) console.log('        film: ' + list(film.trans));
    console.log(`      1-3 kHz, same detector: ours ${ours.transMid.length}` + (film ? `;  film ${film.transMid.length}` : ''));
    console.log(`      1.5-7 kHz onsets (2.8x the local median, as tools/audio-test.mjs counts them): ours ${ours.onsets.n} (${f1(ours.onsets.per10)} per 10 s, median +${f1(ours.onsets.med)} dB)` + (film ? `;  film ${film.onsets.n} (${f1(film.onsets.per10)} per 10 s, median +${f1(film.onsets.med)} dB)` : ''));
    for (const [a, b] of [[0, 15], [15, 30]]) {
      const n = (m) => m.trans.filter((p) => p.t >= a && p.t < b).length, o = (m) => m.onsets.list.filter((p) => p.t >= a && p.t < b).length;
      console.log(`        ${a}-${b} s: 3-9 kHz transients ours ${n(ours)}` + (film ? `, film ${n(film)}` : '') + `;  onsets ours ${o(ours)}` + (film ? `, film ${o(film)}` : ''));
    }

    console.log('\n== contacts: what the simulation raised and what was played ==');
    // (A creak can also come from the arm staying at full stretch, which is state, not an event: not audited.)
    const primary = { foot: 'foot', axePlant: 'axePlant', axeWithdraw: 'axeWithdraw', scrape: 'scrape' };
    const played = full.events.filter((e) => primary[e.type]);
    let unmatched = 0, late = 0, heard = 0;
    const used = new Set();
    for (const e of played) {
      const k = full.shots.findIndex((s, i) => !used.has(i) && s.kind === primary[e.type] && Math.abs(s.t - e.t) < 0.012);
      if (k < 0) { unmatched++; continue; }
      used.add(k);
      late = Math.max(late, Math.abs(e.t - e.simT), Math.abs(full.shots[k].t - e.simT));
      if (ours.trans.some((p) => p.t > e.t - 0.03 && p.t < e.t + 0.25) || ours.transMid.some((p) => p.t > e.t - 0.03 && p.t < e.t + 0.25)) heard++;
    }
    const extra = full.shots.filter((s, i) => !used.has(i) && Object.values(primary).includes(s.kind));
    const kinds = {};
    for (const s of full.shots) kinds[s.kind] = (kinds[s.kind] || 0) + 1;
    console.log(`      contact events ${played.length}, one-shots played ${JSON.stringify(kinds)}`);
    check('every contact event plays exactly one contact sound, on the event', unmatched === 0 && extra.length === 0 && late < 0.02, `${played.length - unmatched}/${played.length} matched, ${extra.length} contact sounds without an event, largest offset from the simulation's time ${(late * 1000).toFixed(1)} ms`);
    // Doubling: two contact sounds of one kind closer together than any two such contacts in the simulation.
    let closest = Infinity;
    for (const kind of Object.values(primary)) {
      const ts = full.shots.filter((s) => s.kind === kind).map((s) => s.t).sort((a, b) => a - b);
      for (let i = 1; i < ts.length; i++) closest = Math.min(closest, ts[i] - ts[i - 1]);
    }
    check('no contact sound is doubled', closest > 0.2, `closest pair of the same kind ${closest === Infinity ? 'none' : closest.toFixed(2) + ' s'} apart`);
    const feet = played.filter((e) => e.type === 'foot');
    const stray = ours.trans.filter((p) => !full.shots.some((s) => p.t > s.t - 0.03 && p.t < s.t + s.dur + 0.03));
    console.log(`      footfalls ${feet.length} (${per10(feet.length, DUR)} per 10 s), comp ${feet.map((e) => e.comp.toFixed(1)).join(' ')}`);
    console.log(`      contacts that register as a transient (3-9 kHz or 1-3 kHz): ${heard}/${played.length}; 3-9 kHz transients away from any one-shot: ${stray.length}${stray.length ? ' at ' + stray.map((p) => p.t.toFixed(2)).join(' ') : ''}`);

    // ---------------------------------------------------------------- breathing
    console.log('\n== breathing ==');
    const ac = (m) => m.breath.peaks.slice(0, 4).map((p) => `${p.lag.toFixed(2)} s (r ${p.r.toFixed(2)})`).join(', ') || 'none';
    console.log(`      700-2500 Hz envelope, autocorrelation peaks: ours ${ac(ours)}` + (film ? `;  film ${ac(film)}` : ''));
    console.log(`      swells of 3 dB or more: ours ${ours.breath.swells.length}` + (film ? `, film ${film.breath.swells.length}` : ''));
    const ins = full.breaths.filter((b) => b.kind === 'in').map((b) => b.t), cyc = ins.slice(1).map((t, i) => t - ins[i]);
    out.breathCycles = cyc;
    console.log(`      scheduled: ${ins.length} breaths, cycle ${mean(cyc).toFixed(2)} s mean (sd ${sd(cyc).toFixed(2)} s, ${f1((100 * sd(cyc)) / mean(cyc))} %), ${Math.min(...cyc).toFixed(2)}-${Math.max(...cyc).toFixed(2)} s`);
    console.log('      cycle lengths (s): ' + cyc.map((v) => v.toFixed(2)).join(' '));
    // Cycles begun once the walker is under way (the first ones are a standing start's).
    const walkCycles = (breaths) => { const t = breaths.filter((b) => b.kind === 'in').map((b) => b.t); return t.slice(1).map((v, i) => ({ t: t[i], d: v - t[i] })).filter((c) => c.t >= 5).map((c) => c.d); };
    const wc = walkCycles(full.breaths);
    out.breathWalk = { mean: mean(wc), sd: sd(wc), n: wc.length };
    console.log(`      of them begun after 5 s (walking): ${wc.length}, cycle ${mean(wc).toFixed(2)} s mean (sd ${sd(wc).toFixed(2)} s)`);

    // ---------------------------------------------------------------- stems
    let stems = null;
    if (STEMS) {
      console.log('\n== stems (same seed, other buses closed; the master compressor still acts on each) ==');
      stems = {
        wind: await render({ mix: { breath: 0, foley: 0, slide: 0 } }),
        breath: await render({ mix: { wind: 0, foley: 0, slide: 0 } }),
        foley: await render({ mix: { wind: 0, breath: 0 } }),
      };
      out.stems = {};
      for (const [name, r] of Object.entries(stems)) {
        writeWav(path.join(OUT, `${TAG}_${name}.wav`), [r.L, r.R], sr);
        const o = octaveLevels(r.M, sr), a = dB(rms(aWeight(r.M, sr), sr));
        out.stems[name] = { rms: dB(rms(r.M, sr)), a, corr: correlation(r.L, r.R), oct: o };
        console.log(`      ${name.padEnd(7)} RMS ${f1(dB(rms(r.M, sr))).padStart(6)} dBFS, A-weighted ${f1(a).padStart(6)} dB, L/R correlation ${correlation(r.L, r.R).toFixed(2)}, octaves ${Object.keys(o).map((b) => `${b}:${f1(o[b])}`).join(' ')}`);
      }
      const bw = bandLevels(stems.wind.M, sr, 60, 300, 1, DUR);
      console.log(row('wind stem 60-300', bw));
      const bl = lull(bw, crest0);
      out.windStem = { levels: bw, contrast: lee.length && open.length ? avgDb(open.map((s) => bw[s])) - avgDb(lee.map((s) => bw[s])) : null, lull: bl };
      if (out.windStem.contrast !== null) console.log(`      wind stem alone: exposed against sheltered ${f1(out.windStem.contrast)} dB in 60-300 Hz, ${f1(dB(rms(stems.wind.M, sr, open[0], open[open.length - 1] + 1)) - dB(rms(stems.wind.M, sr, lee[0], lee[lee.length - 1] + 1)))} dB full band; deepest 3 s on the crest ${bl.t0}-${bl.t1} s, ${f1(bl.depth)} dB under the rest`);
      // The lulls the gust model scheduled, measured in the wind stem: the hold against the 3 s before
      // the wind began to drop, then the 1.5 s after it has come back.
      out.lulls = [];
      const wb = bandZ(stems.wind.M, 60, 300, sr), lvl = (t0, t1) => dB(rms(wb, sr, Math.max(0, t0), Math.min(DUR, t1)));
      for (const l of stems.wind.lulls || []) {
        const h0 = l.t + l.fall, h1 = h0 + l.hold, back = h1 + l.rise;
        if (h1 > DUR) { console.log(`      lull beginning at ${l.t.toFixed(1)} s runs past the end of the pass`); continue; }
        const r = { t: l.t, fall: l.fall, hold: l.hold, rise: l.rise, before: lvl(l.t - 3, l.t), during: lvl(h0, h1), after: back + 0.5 < DUR ? lvl(back, back + 1.5) : null };
        out.lulls.push(r);
        console.log(`      lull: the wind eases from ${l.t.toFixed(1)} s over ${l.fall.toFixed(1)} s, stays down ${l.hold.toFixed(1)} s, is back ${l.rise.toFixed(1)} s later: 60-300 Hz ${f1(r.before)} dB before, ${f1(r.during)} dB in it (${f1(r.during - r.before)} dB)` + (r.after === null ? '' : `, ${f1(r.after)} dB after (+${f1(r.after - r.during)} dB)`));
      }
      const deep = out.lulls.filter((r) => r.hold >= 2 && r.before - r.during >= 3 && r.before - r.during <= 7.5);
      check('the wind lulls on the crest for a few seconds and gusts back', deep.length >= 1 && deep.some((r) => r.after === null || r.after - r.during >= 2.5), out.lulls.length ? `${out.lulls.length} lull(s) in the pass, ${deep.length} of 2 s or more and 3 to 7.5 dB down` : 'no lull was scheduled within the pass');
      const share = (name) => dB(rms(aWeight(stems[name].M, sr), sr)) - dB(rms(aWeight(full.M, sr), sr));
      console.log(`      A-weighted share of the mix: wind ${f1(share('wind'))} dB, breath ${f1(share('breath'))} dB, contacts ${f1(share('foley'))} dB`);
    }

    // ---------------------------------------------------------------- what a listener would check
    console.log('\n== listening checks ==');
    const pk = Math.max(peak(full.L), peak(full.R));
    check('peak below -1 dBFS', dB(pk) < -1, `${f1(dB(pk))} dBFS`);
    const dc = Math.max(Math.abs(mean(Array.from(full.L))), Math.abs(mean(Array.from(full.R))));
    let dcSec = 0;
    for (let s = 0; s < DUR; s++) for (const ch of [full.L, full.R]) { let m = 0; for (let i = s * sr; i < (s + 1) * sr; i++) m += ch[i]; dcSec = Math.max(dcSec, Math.abs(m / sr)); }
    check('no DC', dB(dc) < -70 && dB(dcSec) < -50, `mean of the whole render ${f1(dB(dc))} dBFS, largest one-second mean ${f1(dB(dcSec))} dBFS`);
    const cl = [...clicks(full.L, sr), ...clicks(full.R, sr)];
    check('no isolated single-sample steps in the mix', cl.length === 0, cl.length ? cl.slice(0, 6).map((c) => `${c.t.toFixed(3)} s (${f1(dB(c.d))} dB)`).join(', ') : 'none above -34 dBFS');
    if (stems) {
      // Wind and breath are noise: any isolated jump at all, down to -70 dBFS, would be a discontinuity.
      const cs = [...clicks(stems.wind.L, sr, 3e-4, 4), ...clicks(stems.wind.R, sr, 3e-4, 4), ...clicks(stems.breath.M, sr, 3e-4, 4)];
      check('wind and breath stems are free of discontinuities', cs.length === 0, cs.length ? cs.slice(0, 6).map((c) => `${c.t.toFixed(3)} s (${f1(dB(c.d))} dB)`).join(', ') : 'no isolated sample-to-sample jump above -70 dBFS');
      // One-shot boundaries: where a voice starts or stops there must be no jump that stands out from
      // the millisecond either side of it (the contact stem also carries the faint cloth bed, so "at
      // rest" is not the test).
      let edge = 0, edgeT = 0, edges = 0;
      const fm = stems.foley.M, w1 = Math.round(sr * 0.001);
      for (const s of full.shots) {
        for (const t of [s.t, s.t + s.dur]) {
          const i = Math.round(t * sr);
          for (let n = Math.max(w1 + 3, i - 2); n <= Math.min(fm.length - w1 - 3, i + 2); n++) {
            const d = Math.abs(fm[n] - fm[n - 1]);
            if (d < 1e-3) continue;
            let m = 0;
            for (let k = 2; k <= w1; k++) m = Math.max(m, Math.abs(fm[n - k] - fm[n - k - 1]), Math.abs(fm[n + k] - fm[n + k - 1]));
            if (d > 4 * m) { edges++; if (d > edge) { edge = d; edgeT = t; } }
          }
        }
      }
      check('contact sounds start and stop without a step', edges === 0, edges ? `${edges} isolated jumps at one-shot boundaries, largest ${f1(dB(edge))} dBFS (${edgeT.toFixed(2)} s)` : `${full.shots.length * 2} boundaries, no sample-to-sample jump above -60 dBFS that stands 4x clear of the millisecond around it`);
      const cw = correlation(stems.wind.L, stems.wind.R), cf = correlation(stems.foley.L, stems.foley.R), cb = correlation(stems.breath.L, stems.breath.R);
      const bal = dB(rms(full.L, sr)) - dB(rms(full.R, sr));
      check('stereo image: wind wide, contacts and breath near the centre', cw < 0.6 && cw > -0.2 && cf > 0.8 && cb > 0.95 && Math.abs(bal) < 1.5, `L/R correlation: wind ${cw.toFixed(2)}, contacts ${cf.toFixed(2)}, breath ${cb.toFixed(2)}, mix ${correlation(full.L, full.R).toFixed(2)}; L-R balance ${f1(bal)} dB`);
    }
    // First second: a rise from silence with no thump.
    const e10 = Array.from({ length: 100 }, (_, k) => dB(rms(full.M, sr, k * 0.01, (k + 1) * 0.01)));
    const first = Math.abs(full.M[0]), settled = dB(rms(full.M, sr, 1, 3));
    const lowIn = dB(rms(Float32Array.from(bandZ(full.M, 20, 120, sr)), sr, 0, 0.5)), lowAfter = dB(rms(Float32Array.from(bandZ(full.M, 20, 120, sr)), sr, 1, 4));
    const firstStep = full.shots.length ? Math.min(...full.shots.map((s) => s.t)) : Infinity;
    const quietHead = Math.max(...e10.slice(0, 5));
    check('the first second fades in without a thump', first < 1e-3 && quietHead < settled - 12 && lowIn < lowAfter + 1.5, `first sample ${first.toExponential(1)}, loudest 10 ms in the first 50 ms ${f1(quietHead)} dBFS, 1-3 s level ${f1(settled)} dBFS, below 120 Hz ${f1(lowIn)} dBFS in the first half second against ${f1(lowAfter)} dBFS later (first contact at ${firstStep.toFixed(2)} s)`);
    console.log('      10 ms RMS over the first 0.3 s (dBFS): ' + e10.slice(0, 30).map((v) => Math.round(v)).join(' '));
    check('page raised no console errors or warnings', problems.length === 0, problems.slice(0, 5).join(' | '));

    // ---------------------------------------------------------------- other seeds
    if (SEEDS > 0) {
      console.log(`\n== ${SEEDS} more seeds (the game is unseeded: this is the spread a player hears) ==`);
      out.seeds = [];
      const late = (list) => list.filter((p) => p.t >= 15).length;
      for (let k = 1; k <= SEEDS; k++) {
        const r = await render({ seed: SEED + k }), m = measure(r.M, sr);
        const l = lull(m.wind, crest0), c = lee.length && open.length ? contrast(m) : NaN;
        const d = film ? Object.keys(m.oct).slice(1).map((b) => m.oct[b] - film.oct[b]) : [];
        out.seeds.push({ seed: SEED + k, rms: m.rms, peak: m.peak, contrast: c, lull: l, trans: m.trans.length, transLate: late(m.trans), onsets: m.onsets.n, onsetsLate: late(m.onsets.list), wind: m.wind, octDiff: d, breath: m.breath.peaks.slice(0, 2), walkCycles: walkCycles(r.breaths) });
        console.log(`      seed ${String(SEED + k).padStart(3)}: RMS ${f1(m.rms)} dBFS, peak ${f1(dB(Math.max(peak(r.L), peak(r.R))))}, wind contrast ${f1(c)} dB, deepest 3 s on the crest ${l.t0}-${l.t1} s ${f1(l.depth)} dB, transients ${m.trans.length} (${late(m.trans)} after 15 s) / onsets ${m.onsets.n} (${late(m.onsets.list)})` + (film ? `, octaves ours - film ${d.map((v) => f1(v)).join(' ')}` : '') + `, breath ${m.breath.peaks.slice(0, 1).map((p) => `${p.lag.toFixed(2)} s (${p.r.toFixed(2)})`).join('') || 'no peak'}`);
      }
      const all = [{ walkCycles: wc, rms: ours.rms, contrast: out.contrast, lull: lo, trans: ours.trans.length, transLate: late(ours.trans), onsets: ours.onsets.n, onsetsLate: late(ours.onsets.list), octDiff: film ? Object.keys(ours.oct).slice(1).map((b) => ours.oct[b] - film.oct[b]) : [] }, ...out.seeds];
      const span = (key, get = (s) => s[key]) => { const v = all.map(get); return `${f1(mean(v))} (${f1(Math.min(...v))}..${f1(Math.max(...v))})`; };
      console.log(`      over ${all.length} seeds, mean (range): RMS ${span('rms')} dBFS, wind contrast ${span('contrast')} dB, deepest 3 s on the crest ${span('lull', (s) => s.lull.depth)} dB`);
      console.log(`        3-9 kHz transients ${span('trans')}, of them after 15 s ${span('transLate')};  onsets ${span('onsets')}, after 15 s ${span('onsetsLate')}` + (film ? `;  film ${film.trans.length} / ${late(film.trans)} and ${film.onsets.n} / ${late(film.onsets.list)}` : ''));
      if (film) console.log(`        octaves ours - film, mean over the seeds: ${all[0].octDiff.map((_, i) => f1(mean(all.map((s) => s.octDiff[i])))).join(' ')}  (125 Hz .. 8 kHz)`);
      const allCyc = all.flatMap((s) => s.walkCycles);
      console.log(`        breathing while walking, as scheduled: ${allCyc.length} cycles, ${mean(allCyc).toFixed(2)} s mean (sd ${sd(allCyc).toFixed(2)} s, ${Math.min(...allCyc).toFixed(2)}-${Math.max(...allCyc).toFixed(2)} s); mean per seed ${Math.min(...all.map((s) => mean(s.walkCycles))).toFixed(2)}-${Math.max(...all.map((s) => mean(s.walkCycles))).toFixed(2)} s`);
      out.seedMean = { breathWalk: mean(allCyc), breathWalkSd: sd(allCyc), rms: mean(all.map((s) => s.rms)), contrast: mean(all.map((s) => s.contrast)), lull: mean(all.map((s) => s.lull.depth)), trans: mean(all.map((s) => s.trans)), transLate: mean(all.map((s) => s.transLate)), onsets: mean(all.map((s) => s.onsets)), onsetsLate: mean(all.map((s) => s.onsetsLate)), octDiff: all[0].octDiff.map((_, i) => mean(all.map((s) => s.octDiff[i]))) };
    }

    out.events = full.events.map((e) => ({ t: e.t, type: e.type, comp: e.comp, depth: e.depth }));
    out.shots = full.shots; out.breaths = full.breaths; out.checks = results;
    fs.writeFileSync(path.join(OUT, TAG + '.json'), JSON.stringify(out, (k, v) => (typeof v === 'number' ? Math.round(v * 1000) / 1000 : v)));
    console.log(`\nwrote ${file}${STEMS ? ' (+ _wind, _breath, _foley)' : ''} and ${path.join(OUT, TAG + '.json')}`);
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (server) server.kill();
  }
  const failed = results.filter((r) => !r.pass);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed${failed.length ? ': FAILED ' + failed.map((r) => r.name).join('; ') : ''}`);
  process.exitCode = failed.length ? 1 : 0;
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
