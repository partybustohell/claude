// Minimal PNG reader/writer for 8-bit RGB / RGBA images (no dependencies).
import zlib from 'node:zlib';
import fs from 'node:fs';

const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(buf) { let c = 0xffffffff; for (let i = 0; i < buf.length; i++) c = CRC[(c ^ buf[i]) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
const paeth = (a, b, c) => { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); return pa <= pb && pa <= pc ? a : pb <= pc ? b : c; };

export function readPng(file) {
  const b = fs.readFileSync(file);
  let o = 8, w = 0, h = 0, ch = 3;
  const idat = [];
  while (o < b.length) {
    const len = b.readUInt32BE(o), type = b.toString('latin1', o + 4, o + 8);
    if (type === 'IHDR') {
      w = b.readUInt32BE(o + 8); h = b.readUInt32BE(o + 12);
      const depth = b[o + 16], ct = b[o + 17];
      if (depth !== 8 || (ct !== 2 && ct !== 6) || b[o + 20] !== 0) throw new Error('unsupported PNG: ' + file);
      ch = ct === 2 ? 3 : 4;
    } else if (type === 'IDAT') idat.push(b.subarray(o + 8, o + 8 + len));
    o += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = w * ch, out = new Uint8Array(w * h * ch);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)], src = y * (stride + 1) + 1, dst = y * stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= ch ? out[dst + x - ch] : 0, up = y ? out[dst + x - stride] : 0, c = x >= ch && y ? out[dst + x - stride - ch] : 0;
      const v = raw[src + x];
      out[dst + x] = (f === 0 ? v : f === 1 ? v + a : f === 2 ? v + up : f === 3 ? v + ((a + up) >> 1) : v + paeth(a, up, c)) & 255;
    }
  }
  return { width: w, height: h, channels: ch, data: out };
}

export function writePng(file, w, h, data, ch = 3) {
  const stride = w * ch, raw = Buffer.alloc((stride + 1) * h);
  const cand = [new Uint8Array(stride), new Uint8Array(stride), new Uint8Array(stride), new Uint8Array(stride), new Uint8Array(stride)];
  for (let y = 0; y < h; y++) {
    const dst = y * stride;
    const sums = [0, 0, 0, 0, 0];
    for (let x = 0; x < stride; x++) {
      const v = data[dst + x], a = x >= ch ? data[dst + x - ch] : 0, up = y ? data[dst + x - stride] : 0, c = x >= ch && y ? data[dst + x - stride - ch] : 0;
      const r = [v, (v - a) & 255, (v - up) & 255, (v - ((a + up) >> 1)) & 255, (v - paeth(a, up, c)) & 255];
      for (let f = 0; f < 5; f++) { cand[f][x] = r[f]; sums[f] += r[f] < 128 ? r[f] : 256 - r[f]; }
    }
    let best = 0;
    for (let f = 1; f < 5; f++) if (sums[f] < sums[best]) best = f;
    raw[y * (stride + 1)] = best;
    raw.set(cand[best], y * (stride + 1) + 1);
  }
  const chunk = (type, body) => {
    const out = Buffer.alloc(12 + body.length);
    out.writeUInt32BE(body.length, 0); out.write(type, 4, 'latin1'); body.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + body.length)), 8 + body.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = ch === 3 ? 2 : 6;
  fs.writeFileSync(file, Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]));
}

// Height grids written by tools/dem/build_dem.py.
export function loadDemFiles(dir) {
  const meta = JSON.parse(fs.readFileSync(`${dir}/dem.json`, 'utf8'));
  const grid = (name) => {
    const m = meta[name], png = readPng(`${dir}/${name}_h.png`), ch = png.channels;
    const h = new Float32Array(m.n * m.n), k = (m.hmax - m.hmin) / 65535;
    for (let i = 0; i < h.length; i++) h[i] = m.hmin + (png.data[i * ch] * 256 + png.data[i * ch + 1]) * k;
    return { n: m.n, cell: m.cell, x0: m.x0, z0: m.z0, h };
  };
  return { meta, inner: grid('inner'), outer: grid('outer') };
}
