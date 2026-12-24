// Bake the scripted reference pass into a plain input recording
// (public/replays/reference.json), the same format the in-game recorder (F9) saves.
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { TICK_RATE } from '../src/sim/world.js';
import { compileScript } from '../src/sim/replay.js';
import { referenceScript } from '../src/dev/referenceScript.js';

const out = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../public/replays/reference.json');
const data = compileScript(referenceScript, TICK_RATE);
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, JSON.stringify(data));
console.log('wrote', out, `(${data.frames ? data.frames.length : '?'} ticks at ${TICK_RATE} Hz)`);
