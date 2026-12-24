#!/usr/bin/env python3
"""Build the far-terrain height grids from open elevation tiles.

Source: Mapzen/AWS Terrain Tiles (terrarium encoding), which for this area
carry the Austrian 10 m airborne laser DEM (data.gv.at, CC BY) and EU-DEM.
Output (public/dem): inner_h.png (2048^2, 10 m), outer_h.png (1024^2, 100 m)
as 16-bit heights in the red/green bytes, and dem.json with the mapping.

  python3 tools/dem/build_dem.py --cache <tile cache dir>
"""
import argparse, json, math, os, urllib.request
import numpy as np
from PIL import Image
from scipy.ndimage import map_coordinates, gaussian_filter

LAT, LON = 47.06187, 11.83160      # viewpoint: a ridge crest in the Zillertal Alps
FWD_AZ = 215.0                     # compass bearing of the route's forward direction (-Z)
MIRROR = -1                        # -1: east and west are swapped
VSCALE = 1.5                       # vertical exaggeration
BASE = -2.5                        # height of the data surface under the start, metres
URL = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png'


def tile_xy(lat, lon, z):
    n = 2 ** z
    return (lon + 180) / 360 * n, (1 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2 * n


def load_mosaic(z, cx, cy, radius, cache):
    x0, x1 = int(cx - radius), int(cx + radius)
    y0, y1 = int(cy - radius), int(cy + radius)
    H = np.zeros(((y1 - y0 + 1) * 256, (x1 - x0 + 1) * 256), np.float32)
    os.makedirs(f'{cache}/z{z}', exist_ok=True)
    for y in range(y0, y1 + 1):
        for x in range(x0, x1 + 1):
            f = f'{cache}/z{z}/{x}_{y}.png'
            if not os.path.exists(f) or os.path.getsize(f) == 0:
                urllib.request.urlretrieve(URL.format(z=z, x=x, y=y), f)
            a = np.asarray(Image.open(f).convert('RGB'), dtype=np.float32)
            H[(y - y0) * 256:(y - y0 + 1) * 256, (x - x0) * 256:(x - x0 + 1) * 256] = a[..., 0] * 256 + a[..., 1] + a[..., 2] / 256 - 32768
    bad = (H < -100) | (H > 5000)
    if bad.any():
        H[bad] = np.median(H[~bad])
    return H, x0, y0


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--cache', default='.demcache')
    ap.add_argument('--az', type=float, default=FWD_AZ)
    ap.add_argument('--east', type=float, default=0.0, help='shift the viewpoint east, metres')
    ap.add_argument('--north', type=float, default=0.0, help='shift the viewpoint north, metres')
    ap.add_argument('--snap', type=int, default=1, help='snap the viewpoint to the local crest')
    ap.add_argument('--out', default=os.path.join(os.path.dirname(__file__), '..', '..', 'public', 'dem'))
    a = ap.parse_args()
    os.makedirs(a.out, exist_ok=True)

    tx14, ty14 = tile_xy(LAT, LON, 14)
    tx10, ty10 = tile_xy(LAT, LON, 10)
    H14, ox14, oy14 = load_mosaic(14, tx14, ty14, 7.2, a.cache)
    H10, ox10, oy10 = load_mosaic(10, tx10, ty10, 3.3, a.cache)
    s14 = 40075016.686 * math.cos(math.radians(LAT)) / (2 ** 14 * 256)
    s10 = s14 * 16
    # viewpoint in mosaic index space (index j is the centre of pixel j)
    vx14, vy14 = tx14 * 256 - ox14 * 256 - 0.5, ty14 * 256 - oy14 * 256 - 0.5
    vx10, vy10 = tx10 * 256 - ox10 * 256 - 0.5, ty10 * 256 - oy10 * 256 - 0.5
    vx14 += a.east / s14; vy14 -= a.north / s14; vx10 += a.east / s10; vy10 -= a.north / s10
    # snap to the crest: highest point within 20 m
    r = 3 if a.snap else 0
    w = H14[int(round(vy14)) - r:int(round(vy14)) + r + 1, int(round(vx14)) - r:int(round(vx14)) + r + 1]
    j, i = np.unravel_index(np.argmax(gaussian_filter(w, 0.7)), w.shape)
    dy, dx = j - r + int(round(vy14)) - vy14, i - r + int(round(vx14)) - vx14
    vx14 += dx; vy14 += dy; vx10 += dx / 16; vy10 += dy / 16
    F = math.radians(a.az)

    def to_px(x, z):
        """game (x right, z back) -> east/north metres"""
        fwd, rgt = -z, MIRROR * x
        e = fwd * math.sin(F) + rgt * math.cos(F)
        n = fwd * math.cos(F) - rgt * math.sin(F)
        return e, n

    def sample(n, cell, x0, z0, use14):
        xs = x0 + np.arange(n) * cell
        zs = z0 + np.arange(n) * cell
        X, Z = np.meshgrid(xs, zs)
        e, nn = to_px(X, Z)
        c10 = np.array([vy10 - nn / s10, vx10 + e / s10])
        h = map_coordinates(H10, c10, order=3, mode='nearest')
        if use14:
            c14 = np.array([vy14 - nn / s14, vx14 + e / s14])
            h14 = map_coordinates(H14, c14, order=3, mode='nearest')
            m = np.minimum.reduce([c14[0], H14.shape[0] - 1 - c14[0], c14[1], H14.shape[1] - 1 - c14[1]])
            wgt = np.clip(m / 60.0, 0, 1)
            wgt = wgt * wgt * (3 - 2 * wgt)
            h = h * (1 - wgt) + h14 * wgt
        return h

    h0 = float(map_coordinates(H14, np.array([[vy14], [vx14]]), order=3)[0])
    meta = dict(source='Mapzen/AWS Terrain Tiles (terrarium); Austria 10 m DGM (data.gv.at, CC BY 4.0), EU-DEM, SRTM',
                lat=LAT, lon=LON, forwardAz=a.az, east=a.east, north=a.north, mirror=MIRROR, vscale=VSCALE, groundElevation=h0)
    for name, n, cell, use14 in (('inner', 2048, 10.0, True), ('outer', 1024, 100.0, False)):
        x0 = z0 = -(n // 2) * cell
        h = (sample(n, cell, x0, z0, use14) - h0) * VSCALE + BASE
        lo, hi = float(np.floor(h.min())), float(np.ceil(h.max()))
        q = np.clip(np.rint((h - lo) / (hi - lo) * 65535), 0, 65535).astype(np.uint16)
        rgb = np.zeros((n, n, 3), np.uint8)
        rgb[..., 0] = q >> 8; rgb[..., 1] = q & 255
        Image.fromarray(rgb).save(os.path.join(a.out, f'{name}_h.png'), optimize=True)
        meta[name] = dict(n=n, cell=cell, x0=x0, z0=z0, hmin=lo, hmax=hi)
        print(name, n, cell, lo, hi, 'centre', h[n // 2, n // 2])
    json.dump(meta, open(os.path.join(a.out, 'dem.json'), 'w'), indent=1)


if __name__ == '__main__':
    main()
