// Measures the procedural audio engine, since nobody in CI can listen to it.
//
//   node tools/audio-test.mjs [--out <dir>] [--ref <wav>] [--url <http://host:port>] [--quick]
//
// Renders scripted timelines through src/audio/audio.js on an OfflineAudioContext in headless
// Chromium, pulls the samples back into Node and checks levels, wind exposure response, footstep
// transients, breathing cadence and (optionally) the long-term spectrum against a reference WAV.
// Then drives a real AudioContext for a few seconds to confirm the live path is clean.
// Exits non-zero if any check fails.

import { createRequire } from 'module';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import path from 'path';
import fs from 'fs';
import { dB, f1, fromB64, readWav, writeWav, fft, BANDS, octaves, rms, peak, biquad, aWeight, band, envelope, median, mean, sd, mono } from './lib/audio-dsp.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const opt = (name, d) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : d; };
const OUT = opt('out', path.join(ROOT, 'captures'));
const REF = opt('ref', '');
const PORT = 5198;
const URL_BASE = opt('url', '');
const QUICK = args.includes('--quick');

// ---- harness -------------------------------------------------------------------------------

const results = [];
function check(name, pass, detail) {
  results.push({ name, pass });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
}

async function waitFor(url, ms = 20000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try { const r = await fetch(url); if (r.ok) return; } catch (_) { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('dev server did not start: ' + url);
}

// The dev server reloads every open page when any project file changes. A render must not be cut short
// by someone else saving a file, so the page gets an empty stand-in for Vite's reload client.
const noReload = (page) => page.route('**/@vite/client', (route) => route.fulfill({ contentType: 'application/javascript', body: '' }));

async function main() {
  let server = null, base = URL_BASE;
  if (!base) {
    server = spawn(process.execPath, [path.join(ROOT, 'node_modules/vite/bin/vite.js'), '--port', String(PORT), '--strictPort'], { cwd: ROOT, stdio: 'ignore' });
    base = `http://localhost:${PORT}`;
  }
  const pageUrl = base + '/audio-test.html';
  let browser = null, live = null;
  try {
    await waitFor(pageUrl);
    browser = await chromium.launch();
    const page = await browser.newPage();
    const problems = [];
    page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') problems.push(`${m.type()}: ${m.text()}`); });
    page.on('pageerror', (e) => problems.push('pageerror: ' + e.message));
    await noReload(page);
    await page.goto(pageUrl);
    await page.waitForFunction(() => typeof window.renderOffline === 'function');

    const render = async (o) => {
      const r = await page.evaluate((a) => window.renderOffline(a), o);
      r.L = fromB64(r.L); r.R = fromB64(r.R); r.M = mono(r);
      return r;
    };

    // ---------------------------------------------------------------- full scripted scene
    console.log('\n== scripted scene (24 s: wind 1 -> 0.3 -> 1, steps, axe, scrape, slip/arrest, fall/reset) ==');
    const full = await render({ script: 'full' });
    const sr = full.sampleRate;
    let bad = 0;
    for (const ch of [full.L, full.R]) for (let i = 0; i < ch.length; i++) if (!Number.isFinite(ch[i])) bad++;
    check('no NaN / Inf in output', bad === 0, `${full.length} frames x 2, rendered in ${Math.round(full.renderMs)} ms`);
    const pk = Math.max(peak(full.L), peak(full.R));
    check('peak below -1 dBFS', dB(pk) < -1, `peak ${f1(dB(pk))} dBFS, overall RMS ${f1(dB(rms(full.M, sr)))} dBFS`);
    console.log('      RMS per second (dBFS): ' + Array.from({ length: 24 }, (_, s) => f1(dB(rms(full.M, sr, s, s + 1)))).join(' '));
    writeWav(path.join(OUT, 'audio_render.wav'), [full.L, full.R], sr);
    console.log('      wrote ' + path.join(OUT, 'audio_render.wav'));

    // Footstep transients in the crunch band (1-7 kHz), two ways:
    //  floor: against the wind bed at that point of the scene (median 5 ms envelope over +-1.5 s of the
    //         same scene rendered with only the wind bus open);
    //  prior: against whatever was sounding in the 250 ms before it (usually a breath), in whichever
    //         of four sub-bands shows the step best.
    const wst = await render({ script: 'full', mix: { breath: 0, foley: 0, slide: 0 } });
    const hf = envelope(band(full.M, 1000, 7000, sr), sr, 5), hfWind = envelope(band(wst.M, 1000, 7000, sr), sr, 5);
    const subs = [[1000, 1600], [1600, 2500], [2500, 4000], [4000, 7000]].map(([a, b]) => envelope(band(full.M, a, b, sr), sr, 5));
    const feet = full.events.filter((e) => e.type === 'foot');
    const contacts = full.events.filter((e) => ['foot', 'axePlant', 'axeWithdraw', 'scrape', 'slip', 'arrest', 'strain'].includes(e.type));
    const rows = [];
    for (const e of feet) {
      const i0 = Math.floor(e.t / 0.005), pkIn = (env) => Math.max(...env.subarray(i0, i0 + 30));
      const floor = median(hfWind.subarray(Math.max(0, i0 - 300), Math.min(hfWind.length, i0 + 300)));
      const prior = Math.max(...subs.map((env) => dB(pkIn(env)) - dB(median(env.subarray(Math.max(0, i0 - 54), i0 - 4)))));
      const crowded = contacts.some((c) => c !== e && c.t < e.t && c.t > e.t - 0.65);
      rows.push({ t: e.t, comp: e.comp, rock: e.rock, kick: !!e.kick, floor: dB(pkIn(hf)) - dB(floor), prior, crowded, lvl: dB(pkIn(hf)) });
    }
    for (const r of rows) console.log(`      step ${r.t.toFixed(2).padStart(5)} s  comp ${r.comp.toFixed(2)}${r.rock > 0.5 ? ' rock' : r.kick ? ' kick' : '     '}  5 ms crunch-band peak ${f1(r.lvl).padStart(6)} dBFS  +${f1(r.floor).padStart(4)} dB over the wind bed, +${f1(r.prior).padStart(4)} dB over the preceding 250 ms${r.crowded ? ' (another contact still sounding)' : ''}`);
    // The wind bed now carries the film's level and spectrum (it used to be some 10 dB quieter above
    // 1 kHz), and in the film footfalls stand clear of it beside the buttress and sink towards it on
    // the open crest. So: every step in shelter (the scene holds wind = 0.3 from 8.2 to 13 s) must
    // stand more than 8 dB clear, as before; in the open the steps must stay above the bed, most of
    // them clearly. (This check used to ask for 8 dB from every step, wherever it fell.)
    const inLee = (r) => r.t >= 8.2 && r.t <= 13, inOpen = (r) => r.t < 7 || r.t > 14.2;
    const lee = rows.filter(inLee).map((r) => r.floor), open = rows.filter(inOpen).map((r) => r.floor);
    const pr = rows.filter((r) => !r.crowded).map((r) => r.prior), prLee = rows.filter((r) => !r.crowded && inLee(r)).map((r) => r.prior), prOpen = rows.filter((r) => !r.crowded && inOpen(r)).map((r) => r.prior);
    check('footsteps stand clear of the wind in shelter and stay above it in the open', Math.min(...lee) > 8 && median(open) > 7 && Math.min(...open) > 2,
      `crunch-band transient over the wind bed: in shelter +${f1(Math.min(...lee))}..+${f1(Math.max(...lee))} dB (${lee.length} steps); in the open +${f1(Math.min(...open))}..+${f1(Math.max(...open))} dB, median +${f1(median(open))} dB (${open.length} steps)`);
    // Same split as above (it used to ask 6 dB of every step): 6 dB from every step in shelter; in
    // the open, where the wind itself is what precedes a step, 8 dB from the typical step and none lost.
    check('every footstep cuts through what precedes it', Math.min(...prLee) > 6 && median(prOpen) > 8 && Math.min(...prOpen) > 3,
      `over the 250 ms before: in shelter +${f1(Math.min(...prLee))}..+${f1(Math.max(...prLee))} dB; in the open +${f1(Math.min(...prOpen))}..+${f1(Math.max(...prOpen))} dB, median +${f1(median(prOpen))} dB (${pr.length} steps with no other contact in the previous 0.65 s)`);

    // Fall inside the scene: the game fades to black over 0.3 s, so the whole mix must be gone with it.
    const fallT = full.events.find((e) => e.type === 'fall').t;
    console.log(`      around the fall (${fallT} s), 100 ms RMS dBFS: ` + Array.from({ length: 12 }, (_, k) => f1(dB(rms(full.M, sr, fallT - 0.2 + k * 0.1, fallT - 0.1 + k * 0.1)))).join(' '));
    check('mix is silent under full fade', dB(rms(full.M, sr, fallT + 0.45, fallT + 0.68)) < -55, `${f1(dB(rms(full.M, sr, fallT + 0.45, fallT + 0.68)))} dBFS at fade = 1`);
    check('mix returns after reset', dB(rms(full.M, sr, 22.6, 23.9)) > -40, `${f1(dB(rms(full.M, sr, 22.6, 23.9)))} dBFS over 22.6-23.9 s`);
    // The engine's own fall response, with no fade from the game: fall at 3 s, reset at 5 s.
    const fw = await render({ script: 'fall', mix: { breath: 0, foley: 0, slide: 0 } }), fo = await render({ script: 'fall', mix: { wind: 0 } });
    // Gusts make any two-second stretch of wind unreliable as a yardstick, so the bed level comes from
    // the open-crest parts of the scripted scene's wind-only render.
    const wPre = dB(Math.sqrt((rms(wst.M, sr, 1.5, 7) ** 2 + rms(wst.M, sr, 15, 20.4) ** 2) / 2)), wSwell = Math.max(...Array.from({ length: 6 }, (_, k) => dB(rms(fw.M, sr, 3.02 + k * 0.05, 3.12 + k * 0.05)))), wAfter = dB(rms(fw.M, sr, 4, 5)), wBack = dB(rms(fw.M, sr, 6, 9));
    console.log('      fall without fade, wind only, 100 ms RMS from 2.8 s: ' + Array.from({ length: 14 }, (_, k) => f1(dB(rms(fw.M, sr, 2.8 + k * 0.1, 2.9 + k * 0.1)))).join(' '));
    console.log('      fall without fade, breath + contacts, 100 ms RMS from 2.8 s: ' + Array.from({ length: 14 }, (_, k) => f1(dB(rms(fo.M, sr, 2.8 + k * 0.1, 2.9 + k * 0.1)))).join(' '));
    check('fall: wind swells, then drops away', wSwell - wPre > 5 && wAfter < wPre - 8, `open-crest bed ${f1(wPre)} dBFS, swell peak ${f1(wSwell)} dBFS (+${f1(wSwell - wPre)} dB), ${f1(wAfter)} dBFS one to two seconds later`);
    check('fall: everything else is out within 0.4 s', dB(rms(fo.M, sr, 3.4, 5)) < -55, `breath + contacts ${f1(dB(rms(fo.M, sr, 3.4, 5)))} dBFS from 0.4 s after the fall until reset (a footstep event at 4.0 s stays silent)`);
    check('reset restores the mix', Math.abs(wBack - wPre) < 6 && dB(peak(fo.M.subarray(Math.floor(6.5 * sr), Math.floor(6.7 * sr)))) > -25, `wind ${f1(wBack)} dBFS over the 1-4 s after reset (bed ${f1(wPre)}), footstep at 6.5 s peaks ${f1(dB(peak(fo.M.subarray(Math.floor(6.5 * sr), Math.floor(6.7 * sr)))))} dBFS`);
    check('one-shot voices are bounded', full.maxVoices <= 12, `max ${full.maxVoices} alive at once`);
    // Worst case: stacked kicks on rock, scrapes, arrests and a slide, with the master turned up four times.
    const st = await render({ script: 'stress', volume: 4 });
    let sbad = 0;
    for (let i = 0; i < st.M.length; i++) if (!Number.isFinite(st.L[i]) || !Number.isFinite(st.R[i])) sbad++;
    const spk = Math.max(peak(st.L), peak(st.R));
    check('limiter holds under abuse', sbad === 0 && dB(spk) < -1, `stacked events at volume x4: peak ${f1(dB(spk))} dBFS, RMS ${f1(dB(rms(st.M, sr, 1, 3)))} dBFS, ${st.maxVoices} voices at once`);

    // ---------------------------------------------------------------- stems of the same scene
    const foley = await render({ script: 'full', mix: { wind: 0, breath: 0 } });
    console.log('\n== contact sounds alone (same scene, wind and breath muted) ==');
    const fhf = envelope(band(foley.M, 1000, 7000, sr), sr, 2);
    const describe = (e) => {
      const i0 = Math.floor(e.t / 0.002);
      let p = 0, ip = i0;
      for (let i = i0; i < i0 + 100; i++) if (fhf[i] > p) { p = fhf[i]; ip = i; }
      let end = ip;
      for (let i = ip; i < i0 + 260; i++) if (fhf[i] > p * 0.1) end = i;
      const seg = foley.M.subarray(Math.floor(e.t * sr), Math.floor((e.t + 0.35) * sr));
      const tot = rms(seg, sr) ** 2 + 1e-20;
      const part = (lo, hi) => 10 * Math.log10(rms(band(seg, lo, hi, sr), sr) ** 2 / tot + 1e-12);
      return { dur: (end - i0) * 2, pk: dB(peak(seg)), low: part(50, 300), mid: part(300, 1000), crunch: part(1000, 7000), air: part(7000, 16000) };
    };
    const byComp = { fresh: [] };
    for (const e of foley.events) {
      if (!['foot', 'axePlant', 'axeWithdraw', 'scrape', 'strain', 'slip', 'arrest'].includes(e.type)) continue;
      const d = describe(e);
      if (e.type === 'foot' && !e.kick && e.rock < 0.5 && e.comp <= 0.2) byComp.fresh.push(d);
      const tag = e.type === 'foot' ? `foot comp ${e.comp.toFixed(2)}${e.rock > 0.5 ? ' rock' : ''}${e.kick ? ' kick' : ''}` : e.type + (e.depth ? ' ' + e.depth : '');
      console.log(`      ${e.t.toFixed(2).padStart(5)} s  ${tag.padEnd(22)} peak ${f1(d.pk).padStart(6)} dBFS  -20 dB after ${String(d.dur).padStart(3)} ms  energy <300 Hz ${f1(d.low)}  300-1k ${f1(d.mid)}  1-7k ${f1(d.crunch)}  >7k ${f1(d.air)} dB`);
    }
    const fr = byComp.fresh;
    check('footstep energy sits in the 1-7 kHz crunch band', mean(fr.map((d) => d.crunch)) > -3, `fresh steps carry ${f1(mean(fr.map((d) => d.crunch)))} dB of their energy in 1-7 kHz, ${f1(mean(fr.map((d) => d.low)))} dB below 300 Hz`);
    const slideLvl = dB(rms(foley.M, sr, 16.5, 17.15));
    check('sliding hiss follows state.sliding', slideLvl > -40 && dB(rms(foley.M, sr, 17.75, 18.05)) < slideLvl - 12, `${f1(slideLvl)} dBFS while sliding, ${f1(dB(rms(foley.M, sr, 17.75, 18.05)))} dBFS after the arrest`);

    // ---------------------------------------------------------------- the synth on its own
    console.log('\n== contact sounds straight from the synth (16 renders of each) ==');
    const shot = async (type, arg) => { const r = await page.evaluate(([t, a]) => window.renderShot(t, a), [type, arg]); return fromB64(r.data); };
    const measure = (x) => {
      const e = envelope(x, sr, 2), pe = Math.max(...e);
      let a = 0, b = 0;
      for (let i = 0; i < e.length; i++) if (e[i] > pe * 0.1) { if (!a) a = i; b = i; }
      // Tonality of the crunch band: how far the strongest third-octave stands above the average one.
      const N = 4096, re = new Float64Array(N), im = new Float64Array(N);
      for (let i = 0; i < Math.min(N, x.length); i++) re[i] = x[i];
      fft(re, im);
      const thirds = [];
      let cn = 0, cd = 0;
      for (let f = 1000; f < 7000; f *= 2 ** (1 / 3)) { let p = 0; for (let k = Math.ceil((f * N) / sr); k < (f * 2 ** (1 / 3) * N) / sr; k++) p += re[k] ** 2 + im[k] ** 2; thirds.push(p); }
      for (let k = 1; k < N / 2; k++) { const p = re[k] ** 2 + im[k] ** 2; cn += p * k * sr / N; cd += p; }
      return { dur: (b - a + 1) * 2, len: (x.length / sr) * 1000, pk: dB(peak(x)), rms: dB(rms(x, sr)), tone: 10 * Math.log10(Math.max(...thirds) / mean(thirds)), cen: cn / cd };
    };
    const kinds = [
      ['foot, fresh snow (comp 0)', 'foot', { comp: 0, rock: 0, len: 0.5 }],
      ['foot, half packed (comp 0.5)', 'foot', { comp: 0.5, rock: 0, len: 0.5 }],
      ['foot, old print (comp 1)', 'foot', { comp: 1, rock: 0, len: 0.5 }],
      ['foot, kick', 'foot', { comp: 0, rock: 0, len: 0.2, kick: true }],
      ['foot, rock 0.9', 'foot', { comp: 0.2, rock: 0.9, len: 0.5 }],
      ['axe plant 0.05 m', 'axePlant', { depth: 0.05 }],
      ['axe plant 0.20 m', 'axePlant', { depth: 0.2 }],
      ['axe withdraw', 'axeWithdraw', undefined],
      ['scrape 0.3', 'scrape', { intensity: 0.3 }],
      ['scrape 1.0', 'scrape', { intensity: 1 }],
      ['rustle', 'rustle', undefined],
      ['clink', 'clink', undefined],
      ['creak (strain)', 'creak', undefined],
    ];
    const stat = {};
    for (const [label, type, arg] of kinds) {
      const xs = [];
      for (let k = 0; k < 16; k++) xs.push(await shot(type, arg));
      const m = xs.map(measure);
      // Similarity between takes: peak normalised cross-correlation within +-4.5 ms, median of four pairs.
      const pair = (a, b) => {
        const n = Math.min(a.length, b.length);
        const ea = Math.sqrt(a.reduce((s, v) => s + v * v, 0)), eb = Math.sqrt(b.reduce((s, v) => s + v * v, 0));
        let top = 0;
        for (let lag = -200; lag <= 200; lag++) { let s = 0; for (let i = Math.max(0, -lag); i < n - Math.max(0, lag); i += 2) s += a[i] * b[i + lag]; top = Math.max(top, Math.abs((2 * s) / (ea * eb))); }
        return top;
      };
      const best = median([pair(xs[0], xs[1]), pair(xs[2], xs[3]), pair(xs[4], xs[5]), pair(xs[6], xs[7])]);
      stat[label] = { dur: mean(m.map((v) => v.dur)), pk: mean(m.map((v) => v.pk)), rms: mean(m.map((v) => v.rms)), tone: mean(m.map((v) => v.tone)), cen: mean(m.map((v) => v.cen)), xc: best, durSd: sd(m.map((v) => v.dur)), bad: xs.some((x) => x.some((v) => !Number.isFinite(v))) };
      const q = stat[label];
      console.log(`      ${label.padEnd(30)} above -20 dB for ${f1(q.dur).padStart(6)} ms (sd ${f1(q.durSd)})  peak ${f1(q.pk).padStart(6)}  RMS ${f1(q.rms).padStart(6)} dBFS  centroid ${String(Math.round(q.cen)).padStart(5)} Hz  tonal peak ${f1(q.tone).padStart(5)} dB  take-to-take corr ${q.xc.toFixed(2)}`);
    }
    const fresh = stat['foot, fresh snow (comp 0)'], packed = stat['foot, old print (comp 1)'];
    check('old print is shorter, quieter and squeakier than fresh snow', packed.dur < fresh.dur * 0.8 && packed.rms < fresh.rms - 2 && packed.tone > fresh.tone + 1,
      `fresh ${f1(fresh.dur)} ms / ${f1(fresh.rms)} dBFS RMS / tonal peak ${f1(fresh.tone)} dB; old print ${f1(packed.dur)} ms / ${f1(packed.rms)} dBFS / ${f1(packed.tone)} dB`);
    check('main crunch lasts about 80-160 ms', packed.dur > 50 && packed.dur < 130 && fresh.dur > 110 && fresh.dur < 260, `old print ${f1(packed.dur)} ms, fresh ${f1(fresh.dur)} ms above -20 dB (fresh includes the crumble tail)`);
    check('kick is harder than a step', stat['foot, kick'].pk > fresh.pk + 1 || stat['foot, kick'].rms > fresh.rms + 1, `kick peak ${f1(stat['foot, kick'].pk)} / RMS ${f1(stat['foot, kick'].rms)} dBFS against ${f1(fresh.pk)} / ${f1(fresh.rms)}`);
    check('axe plant grows with depth', stat['axe plant 0.20 m'].rms > stat['axe plant 0.05 m'].rms + 2, `${f1(stat['axe plant 0.05 m'].rms)} dBFS at 0.05 m, ${f1(stat['axe plant 0.20 m'].rms)} dBFS at 0.20 m`);
    check('scrape scales with intensity and is bright', stat['scrape 1.0'].rms > stat['scrape 0.3'].rms + 2 && stat['scrape 1.0'].cen > 3000, `${f1(stat['scrape 0.3'].rms)} -> ${f1(stat['scrape 1.0'].rms)} dBFS, centroid ${Math.round(stat['scrape 1.0'].cen)} Hz`);
    check('no two takes are alike', Object.values(stat).every((q) => q.xc < 0.5 && !q.bad), `largest take-to-take correlation ${Math.max(...Object.values(stat).map((q) => q.xc)).toFixed(2)}`);

    if (!QUICK) {
      // -------------------------------------------------------------- wind exposure
      console.log('\n== wind bed alone: wind = 1 (0-20 s), 0.3 (20-40 s), 1 (40-60 s) ==');
      const wind = await render({ script: 'windAB', mix: { breath: 0, foley: 0, slide: 0 } });
      const wA = dB(rms(wind.M, sr, 4, 19.5)), wB = dB(rms(wind.M, sr, 23, 39.5)), wC = dB(rms(wind.M, sr, 43, 59.5));
      // The open bed has lulls in it; its tone and level are read from the longest stretch without one.
      const lulls = (wind.lulls || []).map((l) => [l.t - 0.5, l.t + l.fall + l.hold + l.rise + 1]);
      let clear = [4, 4];
      for (const [a, b] of [[4, 19.5], [43, 59.5]]) {
        const cuts = [a, ...lulls.filter(([p, q]) => q > a && p < b).flatMap(([p, q]) => [Math.max(a, p), Math.min(b, q)]), b];
        for (let i = 0; i + 1 < cuts.length; i += 2) if (cuts[i + 1] - cuts[i] > clear[1] - clear[0]) clear = [cuts[i], cuts[i + 1]];
      }
      const oA = octaves(wind.M, sr, clear[0], clear[1]), oB = octaves(wind.M, sr, 23, 39.5);
      const secs = (t0, t1) => { const x = band(wind.M, 60, 300, sr), v = []; for (let t = t0; t + 1 <= t1; t++) v.push(dB(rms(x, sr, t, t + 1))); return v; };
      const lowOpen = median(secs(clear[0], clear[1])), lowLee = median(secs(23, 39.5));
      console.log(`      lulls at ${(wind.lulls || []).map((l) => l.t.toFixed(1) + ' s').join(', ') || 'none'}; open bed read over ${clear[0].toFixed(1)}-${clear[1].toFixed(1)} s`);
      console.log(`      60-300 Hz, median of 1 s levels: exposed ${f1(lowOpen)} dB, sheltered ${f1(lowLee)} dB`);
      console.log(`      RMS: exposed ${f1(wA)} dBFS, sheltered ${f1(wB)} dBFS, exposed again ${f1(wC)} dBFS`);
      console.log('      octave bands  ' + BANDS.map((b) => String(b).padStart(6)).join(''));
      console.log('      exposed       ' + BANDS.map((b) => f1(oA[b]).padStart(6)).join(''));
      console.log('      sheltered     ' + BANDS.map((b) => f1(oB[b]).padStart(6)).join(''));
      console.log(`      spectral centroid: exposed ${Math.round(oA.centroid)} Hz, sheltered ${Math.round(oB.centroid)} Hz`);
      console.log('      0.5 s RMS through the change at 20 s: ' + Array.from({ length: 10 }, (_, k) => f1(dB(rms(wind.M, sr, 19 + k * 0.5, 19.5 + k * 0.5)))).join(' '));
      // Both checks used to hold the old mix: "drops at least 6 dB" (it dropped 11; the film's wind
      // band is about 4.5 dB quieter beside the buttress) and "darker" as a centroid 15 % lower with
      // 4 kHz falling 3 dB more than 250 Hz (in the film the roar and the top both fall further than
      // the middle: about 5.5 dB at 63-125 Hz, 3.4 dB at 500 Hz-2 kHz, 5 to 7.5 dB at 4-8 kHz).
      check('wind softens in the lee by about the film\'s 4.5 dB', lowOpen - lowLee >= 2.5 && lowOpen - lowLee <= 7.5, `${f1(lowOpen - lowLee)} dB quieter in 60-300 Hz at wind = 0.3 (full band, lulls included: ${f1((wA + wC) / 2 - wB)} dB)`);
      const fallAt = (b) => oA[b] - oB[b], midFall = (fallAt(500) + fallAt(1000) + fallAt(2000)) / 3;
      check('in the lee the top of the bed falls further than its middle', (fallAt(4000) + fallAt(8000)) / 2 > midFall + 1, `4-8 kHz falls ${f1((fallAt(4000) + fallAt(8000)) / 2)} dB, 500 Hz-2 kHz ${f1(midFall)} dB, 63-125 Hz ${f1((fallAt(63) + fallAt(125)) / 2)} dB`);
      // Gust modulation must not repeat: autocorrelation of the 100 ms level envelope of 90 s of
      // open-crest wind, lags 2-30 s.
      const wl = await render({ script: 'windLong', mix: { breath: 0, foley: 0, slide: 0 } });
      const we = Array.from(envelope(wl.M, sr, 100).subarray(30)).map((v) => dB(v));
      const wm = mean(we), wz = we.map((v) => v - wm), wv = mean(wz.map((v) => v * v));
      let acMax = 0, acLag = 0;
      for (let lag = 20; lag <= 300; lag++) { let s = 0; for (let i = 0; i + lag < wz.length; i++) s += wz[i] * wz[i + lag]; s /= (wz.length - lag) * wv; if (Math.abs(s) > Math.abs(acMax)) { acMax = s; acLag = lag; } }
      console.log('      2 s RMS over 90 s of open-crest wind (dBFS): ' + Array.from({ length: 44 }, (_, k) => Math.round(dB(rms(wl.M, sr, 2 + k * 2, 4 + k * 2)))).join(' '));
      check('gusts are irregular', Math.abs(acMax) < 0.5 && Math.sqrt(wv) > 1.5, `level swings ${f1(Math.sqrt(wv))} dB RMS (100 ms windows range ${f1(Math.min(...we))}..${f1(Math.max(...we))} dBFS); strongest self-similarity at lags 2-30 s is ${acMax.toFixed(2)} at ${(acLag / 10).toFixed(1)} s`);
      const ws = dB(rms(wind.L, sr, 4, 19.5)) - dB(rms(wind.R, sr, 4, 19.5));
      let cor = 0, pl = 0, pr = 0;
      for (let i = 4 * sr; i < 19 * sr; i++) { cor += wind.L[i] * wind.R[i]; pl += wind.L[i] ** 2; pr += wind.R[i] ** 2; }
      console.log(`      stereo: L-R balance ${f1(ws)} dB, inter-channel correlation ${(cor / Math.sqrt(pl * pr)).toFixed(2)}`);

      // -------------------------------------------------------------- breathing
      console.log('\n== breathing alone: exertion 0.12 (0-60 s), then 1.0 (60-120 s) ==');
      const br = await render({ script: 'breathAB', mix: { wind: 0, foley: 0, slide: 0 } });
      const be = envelope(br.M, sr, 20), thr = Math.max(...be) * 0.02;
      const segs = [];
      for (let i = 0, on = -1; i <= be.length; i++) {
        const a = i < be.length && be[i] > thr;
        if (a && on < 0) on = i;
        if (!a && on >= 0) { if (i - on >= 6) segs.push({ t: on * 0.02, dur: (i - on) * 0.02, pk: Math.max(...be.subarray(on, i)) }); on = -1; }
      }
      const cycles = (list, a, b) => { const ins = list.filter((x) => x.kind === 'in' && x.t >= a && x.t < b).map((x) => x.t); return ins.slice(1).map((t, i) => t - ins[i]); };
      const rest = cycles(br.breaths, 3, 60), work = cycles(br.breaths, 70, 120);
      const fmt = (c) => `${f1(60 / mean(c))} /min, cycle ${mean(c).toFixed(2)} s mean, ${Math.min(...c).toFixed(2)}-${Math.max(...c).toFixed(2)} s, sd ${sd(c).toFixed(2)} s (${f1((100 * sd(c)) / mean(c))} %)`;
      console.log(`      scheduled: ${br.breaths.length} phases; heard in the render: ${segs.length} separate breaths`);
      console.log('      rest   : ' + fmt(rest));
      console.log('      working: ' + fmt(work));
      console.log('      rest cycle lengths (s): ' + rest.map((v) => v.toFixed(2)).join(' '));
      const exh = br.breaths.filter((x) => x.kind === 'ex' && x.t < 60).map((x) => x.dur);
      console.log('      rest exhale lengths (s): ' + exh.map((v) => v.toFixed(2)).join(' '));
      const heardRest = segs.filter((x) => x.t > 3 && x.t < 60), heardWork = segs.filter((x) => x.t > 70 && x.t < 119);
      console.log(`      heard: rest ${heardRest.length} breaths (${f1((heardRest.length / 2 / 57) * 60)} cycles/min), length ${Math.min(...heardRest.map((x) => x.dur)).toFixed(2)}-${Math.max(...heardRest.map((x) => x.dur)).toFixed(2)} s, peaks ${f1(dB(Math.min(...heardRest.map((x) => x.pk))))}..${f1(dB(Math.max(...heardRest.map((x) => x.pk))))} dBFS`);
      console.log(`             work ${heardWork.length} breaths (${f1((heardWork.length / 2 / 49) * 60)} cycles/min), length ${Math.min(...heardWork.map((x) => x.dur)).toFixed(2)}-${Math.max(...heardWork.map((x) => x.dur)).toFixed(2)} s, peaks ${f1(dB(Math.min(...heardWork.map((x) => x.pk))))}..${f1(dB(Math.max(...heardWork.map((x) => x.pk))))} dBFS`);
      // Was: 16 /min at rest and 34 /min working. The film's breath-like swells come every 2.5 s
      // while walking, so the working rate now levels off there.
      check('breathing is slower at rest and near one breath in 2.5 s working', Math.abs(60 / mean(rest) - 16) < 3 && Math.abs(mean(work) - 2.5) < 0.35 && mean(rest) > mean(work) + 0.6, `${f1(60 / mean(rest))} /min at rest (cycle ${mean(rest).toFixed(2)} s), ${f1(60 / mean(work))} /min working (cycle ${mean(work).toFixed(2)} s)`);
      check('breath cycles vary', sd(rest) / mean(rest) > 0.05 && sd(work) / mean(work) > 0.05 && new Set(rest.map((v) => v.toFixed(3))).size >= rest.length - 1, `cycle length sd ${f1((100 * sd(rest)) / mean(rest))} % at rest, ${f1((100 * sd(work)) / mean(work))} % working`);
      check('every scheduled breath is audible', Math.abs(segs.length - br.breaths.length) <= 2, `${segs.length} heard / ${br.breaths.length} scheduled`);
      const bRest = dB(rms(br.M, sr, 3, 60)), bWork = dB(rms(br.M, sr, 70, 120));
      check('breathing deepens with exertion', bWork - bRest > 3, `RMS ${f1(bRest)} dBFS at rest, ${f1(bWork)} dBFS working`);
      const bo = octaves(br.M, sr, 70, 120);
      console.log('      working breath octave bands  ' + BANDS.map((b) => `${b}:${f1(bo[b])}`).join('  '));

      // -------------------------------------------------------------- balance
      // Wind: RMS of the exposed bed (the 90 s open-crest render above). Breath: how loud the body of
      // a breath is (upper quartile of 50 ms RMS) at rest and working, from the breathing render above.
      // Footsteps: median 20 ms RMS peak in the scripted scene. Each bus rendered on its own.
      // Unweighted and A-weighted, since the wind is mostly below 700 Hz.
      console.log('\n== balance between the buses ==');
      const levels = (w, b, f) => {
        const uq = (t0, t1) => { const e = Array.from(envelope(b.subarray(Math.floor(t0 * sr), Math.floor(t1 * sr)), sr, 50)).sort((p, q) => q - p); return dB(e[Math.floor(e.length * 0.25)]); };
        const stepPk = dB(median(foley.events.filter((e) => e.type === 'foot' && e.t < 16).map((e) => Math.max(...envelope(f.subarray(Math.floor(e.t * sr), Math.floor((e.t + 0.2) * sr)), sr, 20)))));
        return { wind: dB(rms(w, sr, 2, 90)), rest: uq(3, 60), work: uq(70, 120), stepPk };
      };
      const flat = levels(wl.M, br.M, foley.M), aw = levels(aWeight(wl.M, sr), aWeight(br.M, sr), aWeight(foley.M, sr));
      console.log(`      unweighted: wind bed ${f1(flat.wind)} dBFS; breaths ${f1(flat.rest)} dBFS (rest) / ${f1(flat.work)} dBFS (working); footsteps ${f1(flat.stepPk)} dBFS`);
      console.log(`      A-weighted: wind bed ${f1(aw.wind)} dB;   breaths ${f1(aw.rest)} dB (rest) / ${f1(aw.work)} dB (working); footsteps ${f1(aw.stepPk)} dB`);
      // Was 'wind sits below breathing and footsteps' (breath 6 dB and steps 8 dB over the bed,
      // A-weighted). The film is the other way round: wind is the bed, the breath a residual on it,
      // contacts the only thing that stands over it. A-weighted, against the open-crest bed: the body
      // of a working breath within 8 dB below and 2 dB above, a resting one 3 to 14 dB below, the
      // typical footstep peak more than 3 dB above.
      const sgn = (v) => (v >= 0 ? '+' : '') + f1(v);
      check('breath rides on the wind without burying it; footsteps stand over it', aw.work - aw.wind > -8 && aw.work - aw.wind < 2 && aw.rest - aw.wind > -14 && aw.rest - aw.wind < -3 && aw.stepPk - aw.wind > 3,
        `against the wind bed: breath ${sgn(flat.rest - flat.wind)} / ${sgn(flat.work - flat.wind)} dB, footsteps ${sgn(flat.stepPk - flat.wind)} dB unweighted; breath ${sgn(aw.rest - aw.wind)} / ${sgn(aw.work - aw.wind)} dB, footsteps ${sgn(aw.stepPk - aw.wind)} dB A-weighted`);

      // -------------------------------------------------------------- against the film
      console.log('\n== walking scene (30 s, wind = 1) against the reference soundtrack ==');
      const walk = await render({ script: 'walk' });
      writeWav(path.join(OUT, 'audio_render_walk.wav'), [walk.L, walk.R], sr);
      const wo = octaves(walk.M, sr, 1, 29), wr = dB(rms(walk.M, sr, 1, 29)), wp = dB(Math.max(peak(walk.L), peak(walk.R)));
      console.log(`      ours: RMS ${f1(wr)} dBFS, peak ${f1(wp)} dBFS, crest ${f1(wp - wr)} dB`);
      console.log('      octave bands  ' + BANDS.map((b) => String(b).padStart(6)).join(''));
      console.log('      ours          ' + BANDS.map((b) => f1(wo[b]).padStart(6)).join(''));
      const cb = walk.breaths.filter((x) => x.t > 26);
      console.log('      after "complete" at 26.6 s: ' + cb.map((x) => `${x.kind} ${x.t.toFixed(2)} s for ${x.dur.toFixed(2)} s`).join(', '));
      check('"complete" ends on a long exhale', cb.some((x) => x.kind === 'ex' && x.dur > 2), `${cb.filter((x) => x.kind === 'ex').map((x) => x.dur.toFixed(2) + ' s').join(', ')}`);
      if (REF && fs.existsSync(REF)) {
        const ref = readWav(REF), ro = octaves(ref.x, ref.sr), rr = dB(rms(ref.x, ref.sr)), rp = dB(peak(ref.x));
        console.log('      reference     ' + BANDS.map((b) => f1(ro[b]).padStart(6)).join(''));
        console.log('      difference    ' + BANDS.map((b) => f1(wo[b] - ro[b]).padStart(6)).join(''));
        console.log(`      reference: RMS ${f1(rr)} dBFS, peak ${f1(rp)} dBFS, crest ${f1(rp - rr)} dB`);
        const worst = Math.max(...[125, 250, 500, 1000, 2000, 4000, 8000].map((b) => Math.abs(wo[b] - ro[b])));
        check('loudness within 4 dB of the reference', Math.abs(wr - rr) < 4, `ours ${f1(wr)} dBFS, reference ${f1(rr)} dBFS RMS`);
        check('long-term spectrum within 6 dB per octave of the reference (125 Hz - 8 kHz)', worst < 6, `largest octave-band difference ${f1(worst)} dB`);
        // Transient statistics in the crunch band, same detector on both.
        const onsets = (x, s) => {
          const e = envelope(band(x, 1500, 7000, s), s, 10), on = [];
          for (let i = 5; i < e.length - 5; i++) {
            const loc = median(e.subarray(Math.max(0, i - 50), Math.min(e.length, i + 50)));
            if (e[i] > loc * 2.8 && e[i] >= Math.max(...e.subarray(i - 5, i + 6)) && (!on.length || i - on[on.length - 1].i > 30)) on.push({ i, r: dB(e[i] / loc) });
          }
          return { n: on.length, per10: (on.length / (x.length / s)) * 10, med: median(on.map((o) => o.r)), bed: dB(median(e)) };
        };
        const a = onsets(walk.M, sr), b = onsets(ref.x, ref.sr);
        console.log(`      crunch-band transients: ours ${a.n} (${f1(a.per10)} per 10 s, median +${f1(a.med)} dB over a ${f1(a.bed)} dBFS bed); reference ${b.n} (${f1(b.per10)} per 10 s, median +${f1(b.med)} dB over a ${f1(b.bed)} dBFS bed)`);
      } else {
        console.log('      (no --ref given: skipped the comparison)');
      }

      // -------------------------------------------------------------- manual clock
      console.log('\n== manual clock (whole timeline queued before rendering) ==');
      const man = await render({ script: 'idle', manual: true, mix: { breath: 0 } });
      let mbad = 0;
      for (let i = 0; i < man.M.length; i++) if (!Number.isFinite(man.M[i])) mbad++;
      const mhf = envelope(band(man.M, 1000, 7000, sr), sr, 5);
      const at = (t) => dB(Math.max(...mhf.subarray(Math.floor(t / 0.005), Math.floor(t / 0.005) + 30))) - dB(median(mhf.subarray(Math.floor(t / 0.005) - 90, Math.floor(t / 0.005) - 4)));
      // (The step and the axe had to stand 10 dB over the bed; with the film's wind 5 dB shows they are there.)
      check('manual clock renders the same scene', mbad === 0 && at(1.5) > 5 && at(3.0) > 5 && man.breaths.length >= 4, `step +${f1(at(1.5))} dB, axe +${f1(at(3.0))} dB over the bed, ${man.breaths.length} breaths, RMS ${f1(dB(rms(man.M, sr, 1, 6)))} dBFS`);
    }

    // Same scene at 48 kHz, the other common device rate.
    const hi = await render({ script: 'full', sampleRate: 48000 });
    let hbad = 0;
    for (let i = 0; i < hi.M.length; i++) if (!Number.isFinite(hi.L[i]) || !Number.isFinite(hi.R[i])) hbad++;
    const hpk = dB(Math.max(peak(hi.L), peak(hi.R))), hr = dB(rms(hi.M, 48000)), fr0 = dB(rms(full.M, sr));
    check('48 kHz render matches', hbad === 0 && hpk < -1 && Math.abs(hr - fr0) < 2.5, `RMS ${f1(hr)} dBFS (${f1(fr0)} at 44.1 kHz), peak ${f1(hpk)} dBFS`);

    // Autoplay policy. This Chromium never withholds audio, so the block is imitated in the page (see
    // startWithoutGesture): start() must come back promptly, stay inert, and work once the gesture arrives.
    const ng = await page.evaluate(() => window.startWithoutGesture());
    check('start() while audio is blocked returns promptly and stays inert', ng.blocked.ms < 1000 && ng.blocked.ok === false && ng.blocked.running === false && ng.blocked.voices === 0,
      `returned ${ng.blocked.ok} after ${Math.round(ng.blocked.ms)} ms, context ${ng.blocked.state}, ${ng.blocked.voices} voices queued`);
    check('start() after the gesture runs', ng.after.ok === true && ng.after.running === true && ng.after.voices > 0, `context ${ng.after.state}, ${ng.after.voices} voices playing`);
    await page.click('button[data-ev*="recovered"]');
    await page.waitForFunction(() => { const b = window.benchState(); return b && b.running; }, null, { timeout: 5000 }).catch(() => {});
    const afterClick = await page.evaluate(() => window.benchState());
    check('a click on the bench starts the engine', !!afterClick && afterClick.running, afterClick ? `context ${afterClick.state}` : 'no engine');

    check('offline page raised no console errors or warnings', problems.length === 0, problems.slice(0, 5).join(' | '));
    await browser.close(); browser = null;

    // ---------------------------------------------------------------- live AudioContext
    console.log('\n== live AudioContext, 5 s of updates and events ==');
    live = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
    const lp = await live.newPage();
    const lprob = [];
    lp.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') lprob.push(`${m.type()}: ${m.text()}`); });
    lp.on('pageerror', (e) => lprob.push('pageerror: ' + e.message));
    await noReload(lp);
    await lp.goto(pageUrl);
    await lp.waitForFunction(() => typeof window.realtimeTest === 'function');
    const rt = await lp.evaluate(() => window.realtimeTest(5));
    console.log('      ' + JSON.stringify(rt));
    check('no AudioContext before start()', rt.before.hasContext === false && rt.before.running === false);
    check('context reaches "running" after start()', rt.state === 'running' && rt.running === true && rt.started === true, `state ${rt.state}, ${rt.sampleRate} Hz`);
    check('live output is audible and below -1 dBFS', rt.meanRms > 1e-3 && dB(rt.peak) < -1, `mean RMS ${f1(dB(rt.meanRms))} dBFS, peak ${f1(dB(rt.peak))} dBFS over ${rt.frames} frames, ${rt.eventsFired} events`);
    check('update() is cheap', rt.updateMicros < 50, `${rt.updateMicros.toFixed(2)} µs per call; whole frame with events ${(rt.frameCostMs * 1000).toFixed(0)} µs`);
    check('one-shot voices are released', rt.endVoices === 0, `max ${rt.maxVoices} alive, ${rt.endVoices} left 1.5 s after the last event`);
    check('setMuted silences the output', rt.mutedPeak < 1e-4, `peak ${rt.mutedPeak.toExponential(1)} while muted`);
    check('live page raised no console errors or warnings', lprob.length === 0, lprob.slice(0, 5).join(' | '));
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (live) await live.close().catch(() => {});
    if (server) server.kill();
  }
  const failed = results.filter((r) => !r.pass);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed${failed.length ? ': FAILED ' + failed.map((r) => r.name).join('; ') : ''}`);
  process.exitCode = failed.length ? 1 : 0;
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
