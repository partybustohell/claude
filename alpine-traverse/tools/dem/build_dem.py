#!/usr/bin/env python3
"""Build the far-terrain height grids from open elevation tiles.

Source: Mapzen/AWS Terrain Tiles (terrarium encoding, height = R*256 + G + B/256
- 32768), a global mosaic of open elevation data. Which survey a tile carries
depends on the place; every tile names its source files in the HTTP header
x-amz-meta-x-imagery-sources (`--sources` lists them for the tiles used here).

The viewpoint is a ridge crest at 1909 m in the Alaska Range, about 50 km
south-west of Denali, above a valley glacier; the route heads south-west.
For this area the tiles carry (as listed by `--sources`)
  - ArcticDEM 5 m mosaic v2.0 of the Polar Geospatial Center (pgdc_5m/49_12_*),
    open data with attribution: "ArcticDEM terrain data DEM(s) were created
    from DigitalGlobe, Inc., imagery and funded under National Science
    Foundation awards 1043681, 1559691, and 1542736";
  - USGS 3DEP (formerly NED) 1/3 arc-second (ned13/*), U.S. public domain, and,
    in a few of the zoom-10 tiles of the outer grid, GMTED2010 (gmted/*):
    "United States 3DEP (formerly NED) and global GMTED2010 and SRTM terrain
    data courtesy of the U.S. Geological Survey".
Attribution texts: https://github.com/tilezen/joerd/blob/master/docs/attribution.md

Output (public/dem): inner_h.png (2048^2, 10 m), outer_h.png (1024^2, 100 m)
as 16-bit heights in the red/green bytes, and dem.json with the mapping. The
grids are rotated so that the route's forward direction is -Z, optionally
mirrored (east and west swapped), and exaggerated vertically.

  python3 tools/dem/build_dem.py --cache <tile cache dir>
  node tools/bake-maps.mjs            (light maps; always run after this)

The viewpoint was chosen with tools/dem/find_view.py, which scores the ridge
points of a region against the layout of the reference pass (what stands in
which direction) and draws previews of the candidates.
"""
import argparse, json, math, os, urllib.request
import numpy as np
from PIL import Image
from scipy.ndimage import map_coordinates, gaussian_filter

LAT, LON = 62.771892, -151.763163  # viewpoint: ridge crest at 1909 m, Alaska Range, 50 km south-west of Denali
FWD_AZ = 229.0                     # compass bearing of the route's forward direction (-Z)
MIRROR = 1                         # -1: east and west are swapped
VSCALE = 1.5                       # vertical exaggeration
BASE = -2.5                        # height of the data surface under the start, metres
SOURCES = ('Mapzen/AWS Terrain Tiles (terrarium): ArcticDEM 5 m mosaic v2.0 (Polar Geospatial Center, NSF-OPP awards '
           '1043681, 1559691, 1542736; created from DigitalGlobe, Inc. imagery) and USGS 3DEP/NED 1/3 arc-second (public domain)')
URL = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png'
EARTH = 40075016.686               # equatorial circumference, metres


def tile_xy(lat, lon, z):
    n = 2 ** z
    return (lon + 180) / 360 * n, (1 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2 * n


def tile_range(cx, cy, radius):
    return int(cx - radius), int(cx + radius), int(cy - radius), int(cy + radius)


def list_sources(z, cx, cy, radius):
    """Source files named by the tiles of one mosaic (one HEAD request per tile)."""
    x0, x1, y0, y1 = tile_range(cx, cy, radius)
    names = {}
    for y in range(y0, y1 + 1):
        for x in range(x0, x1 + 1):
            r = urllib.request.urlopen(urllib.request.Request(URL.format(z=z, x=x, y=y), method='HEAD'), timeout=60)
            for n in (r.headers.get('x-amz-meta-x-imagery-sources') or '?').split(','):
                names[n.strip()] = names.get(n.strip(), 0) + 1
    return names


def load_mosaic(z, cx, cy, radius, cache):
    x0, x1, y0, y1 = tile_range(cx, cy, radius)
    H = np.zeros(((y1 - y0 + 1) * 256, (x1 - x0 + 1) * 256), np.float32)
    os.makedirs(f'{cache}/z{z}', exist_ok=True)
    for y in range(y0, y1 + 1):
        for x in range(x0, x1 + 1):
            f = f'{cache}/z{z}/{x}_{y}.png'
            if not os.path.exists(f) or os.path.getsize(f) == 0:
                urllib.request.urlretrieve(URL.format(z=z, x=x, y=y), f)
            a = np.asarray(Image.open(f).convert('RGB'), dtype=np.float32)
            H[(y - y0) * 256:(y - y0 + 1) * 256, (x - x0) * 256:(x - x0 + 1) * 256] = a[..., 0] * 256 + a[..., 1] + a[..., 2] / 256 - 32768
    bad = (H < -100) | (H > 8900)
    if bad.any():
        H[bad] = np.median(H[~bad])
    return H, x0, y0


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--cache', default='.demcache')
    ap.add_argument('--lat', type=float, default=LAT)
    ap.add_argument('--lon', type=float, default=LON)
    ap.add_argument('--az', type=float, default=FWD_AZ)
    ap.add_argument('--mirror', type=int, default=MIRROR, choices=(-1, 1))
    ap.add_argument('--vscale', type=float, default=VSCALE)
    ap.add_argument('--base', type=float, default=BASE)
    ap.add_argument('--east', type=float, default=0.0, help='shift the viewpoint east, metres')
    ap.add_argument('--north', type=float, default=0.0, help='shift the viewpoint north, metres')
    ap.add_argument('--snap', type=int, default=0, help='1: move the viewpoint to the highest point within 20 m (not repeatable on a sloping crest)')
    ap.add_argument('--sources', action='store_true', help='list the source files named by the tiles used, then exit')
    ap.add_argument('--out', default=os.path.join(os.path.dirname(__file__), '..', '..', 'public', 'dem'))
    a = ap.parse_args()
    os.makedirs(a.out, exist_ok=True)

    # Zoom of the inner source: the finest whose pixels are not much smaller than
    # the 10 m grid (zoom 14 is 6.5 m at 47 N, zoom 13 is 8.7 m at 63 N).
    zi = 14 if EARTH * math.cos(math.radians(a.lat)) / (2 ** 14 * 256) > 5.5 else 13
    zo = 10
    si = EARTH * math.cos(math.radians(a.lat)) / (2 ** zi * 256)
    so = si * 2 ** (zi - zo)
    txi, tyi = tile_xy(a.lat, a.lon, zi)
    txo, tyo = tile_xy(a.lat, a.lon, zo)
    ri, ro = 12000 / (si * 256) + 0.2, 75000 / (so * 256) + 0.5    # mosaic half-widths in tiles
    if a.sources:
        for z, tx, ty, rad in ((zi, txi, tyi, ri), (zo, txo, tyo, ro)):
            for name, count in sorted(list_sources(z, tx, ty, rad).items()):
                print(f'zoom {z}: {count:4d} tiles  {name}')
        return
    Hi, oxi, oyi = load_mosaic(zi, txi, tyi, ri, a.cache)
    Ho, oxo, oyo = load_mosaic(zo, txo, tyo, ro, a.cache)
    # viewpoint in mosaic index space (index j is the centre of pixel j)
    vxi, vyi = txi * 256 - oxi * 256 - 0.5, tyi * 256 - oyi * 256 - 0.5
    vxo, vyo = txo * 256 - oxo * 256 - 0.5, tyo * 256 - oyo * 256 - 0.5
    vxi += a.east / si; vyi -= a.north / si; vxo += a.east / so; vyo -= a.north / so
    # snap to the crest: highest point within 20 m
    r = 3 if a.snap else 0
    w = Hi[int(round(vyi)) - r:int(round(vyi)) + r + 1, int(round(vxi)) - r:int(round(vxi)) + r + 1]
    j, i = np.unravel_index(np.argmax(gaussian_filter(w, 0.7)), w.shape)
    dy, dx = j - r + int(round(vyi)) - vyi, i - r + int(round(vxi)) - vxi
    vxi += dx; vyi += dy; vxo += dx * si / so; vyo += dy * si / so
    F = math.radians(a.az)

    def to_px(x, z):
        """game (x right, z back) -> east/north metres"""
        fwd, rgt = -z, a.mirror * x
        e = fwd * math.sin(F) + rgt * math.cos(F)
        n = fwd * math.cos(F) - rgt * math.sin(F)
        return e, n

    def sample(n, cell, x0, z0, use_inner):
        xs = x0 + np.arange(n) * cell
        zs = z0 + np.arange(n) * cell
        X, Z = np.meshgrid(xs, zs)
        e, nn = to_px(X, Z)
        co = np.array([vyo - nn / so, vxo + e / so])
        h = map_coordinates(Ho, co, order=3, mode='nearest')
        if use_inner:
            ci = np.array([vyi - nn / si, vxi + e / si])
            hi = map_coordinates(Hi, ci, order=3, mode='nearest')
            m = np.minimum.reduce([ci[0], Hi.shape[0] - 1 - ci[0], ci[1], Hi.shape[1] - 1 - ci[1]])
            wgt = np.clip(m / 60.0, 0, 1)
            wgt = wgt * wgt * (3 - 2 * wgt)
            h = h * (1 - wgt) + hi * wgt
        return h

    h0 = float(map_coordinates(Hi, np.array([[vyi], [vxi]]), order=3)[0])
    n = 2 ** zi
    lat = math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * (oyi + (vyi + 0.5) / 256) / n))))
    lon = (oxi + (vxi + 0.5) / 256) / n * 360 - 180
    meta = dict(source=SOURCES, lat=round(lat, 6), lon=round(lon, 6), forwardAz=a.az, east=a.east, north=a.north,
                mirror=a.mirror, vscale=a.vscale, groundElevation=h0, sourceZoom=[zi, zo])
    for name, n, cell, use_inner in (('inner', 2048, 10.0, True), ('outer', 1024, 100.0, False)):
        x0 = z0 = -(n // 2) * cell
        h = (sample(n, cell, x0, z0, use_inner) - h0) * a.vscale + a.base
        lo, hi = float(np.floor(h.min())), float(np.ceil(h.max()))
        q = np.clip(np.rint((h - lo) / (hi - lo) * 65535), 0, 65535).astype(np.uint16)
        rgb = np.zeros((n, n, 3), np.uint8)
        rgb[..., 0] = q >> 8; rgb[..., 1] = q & 255
        Image.fromarray(rgb).save(os.path.join(a.out, f'{name}_h.png'), optimize=True)
        meta[name] = dict(n=n, cell=cell, x0=x0, z0=z0, hmin=lo, hmax=hi)
        print(name, n, cell, lo, hi, 'centre', h[n // 2, n // 2])
    print(f'viewpoint {lat:.5f} {lon:.5f}, ground {h0:.0f} m')
    json.dump(meta, open(os.path.join(a.out, 'dem.json'), 'w'), indent=1)


if __name__ == '__main__':
    main()
