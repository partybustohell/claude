// Loads the far-terrain height grids, their baked maps and the scanned
// surface materials. Everything here is render-only data.
import * as THREE from 'three';

async function bitmap(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  return createImageBitmap(await res.blob(), { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
}

function heightGrid(bmp, m) {
  const cv = new OffscreenCanvas(m.n, m.n);
  const cx = cv.getContext('2d', { willReadFrequently: true });
  cx.drawImage(bmp, 0, 0);
  const px = cx.getImageData(0, 0, m.n, m.n).data;
  const h = new Float32Array(m.n * m.n), k = (m.hmax - m.hmin) / 65535;
  for (let i = 0; i < h.length; i++) h[i] = m.hmin + (px[i * 4] * 256 + px[i * 4 + 1]) * k;
  return { n: m.n, cell: m.cell, x0: m.x0, z0: m.z0, h };
}

function tex(bmp, { srgb = false, repeat = false } = {}) {
  const t = new THREE.Texture(bmp);
  t.flipY = false;
  t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  t.wrapS = t.wrapT = repeat ? THREE.RepeatWrapping : THREE.ClampToEdgeWrapping;
  t.minFilter = THREE.LinearMipmapLinearFilter; t.magFilter = THREE.LinearFilter;
  t.generateMipmaps = true;
  t.anisotropy = 8;
  t.needsUpdate = true;
  return t;
}

export async function loadAssets(base = './') {
  const meta = await (await fetch(`${base}dem/dem.json`)).json();
  const names = ['dem/inner_h.png', 'dem/outer_h.png', 'dem/inner_m.png', 'dem/outer_m.png',
    'tex/cliff_side_diff.jpg', 'tex/cliff_side_nor.jpg', 'tex/snow_02_diff.jpg', 'tex/snow_02_nor.jpg', 'tex/snow_01_diff.jpg', 'tex/snow_01_nor.jpg', 'tex/rock_face_04_diff.jpg', 'tex/rock_face_04_nor.jpg'];
  const b = await Promise.all(names.map((n) => bitmap(base + n)));
  const dem = { meta, inner: heightGrid(b[0], meta.inner), outer: heightGrid(b[1], meta.outer) };
  b[0].close(); b[1].close();
  return {
    dem,
    mapInner: tex(b[2]), mapOuter: tex(b[3]),
    rockD: tex(b[4], { srgb: true, repeat: true }), rockN: tex(b[5], { repeat: true }),
    snowD: tex(b[6], { srgb: true, repeat: true }), snowN: tex(b[7], { repeat: true }),
    crustD: tex(b[8], { srgb: true, repeat: true }), crustN: tex(b[9], { repeat: true }),
    rock2D: tex(b[10], { srgb: true, repeat: true }), rock2N: tex(b[11], { repeat: true }),
  };
}
