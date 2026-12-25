#!/usr/bin/env python3
"""Find a real viewpoint whose surroundings are laid out like the reference pass.

The far terrain of the game is real elevation data (see build_dem.py). This tool
picks the place: it scores every ridge point of a region, for every heading,
both mirrorings and several vertical exaggerations, against LAYOUT below: what
has to stand in which direction as seen from the route (a deep valley running
away on the left with a big close peak forming its left side, a broad pyramid
ahead-left above a basin, a high rock summit ahead-right, an open crest ahead,
the low sun unobstructed).

  search   rank the ridge points inside a lon/lat box
  preview  draw the five comparison views and the panorama for one viewpoint

  python3 tools/dem/find_view.py search --box -152.3 -151.2 62.6 63.0 --cache <dir>
  python3 tools/dem/find_view.py preview --lat 62.771892 --lon -151.763163 \
      --az 229 --mirror 1 --vscale 1.5 --cache <dir> --out view.png

Bearings are in degrees, positive to the left of the route's forward direction;
compass azimuth = forward azimuth - mirror * bearing. Elevation data: Mapzen/AWS
Terrain Tiles (zoom 11 or 12 is enough for searching); tiles are cached.
The numbers are only a filter: the candidates at the top of the list have to be
looked at (preview, then a build and a capture of the game).
"""
import argparse, json, math, os, sys, time, urllib.request
from concurrent.futures import ThreadPoolExecutor
import numpy as np
from PIL import Image, ImageDraw
from scipy import ndimage as ndi

URL = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png'
EARTH = 40075016.686
SUN_B, SUN_EL = -115.0, 16.0        # the game's sun: bearing and elevation (src/sim/terrain.js)
HFOV = 85.0                         # the game camera's horizontal field of view (src/render/gfx.js)
# camera yaw and pitch at the five comparison times of the reference pass
VIEWS = {3.5: (66, -15), 15.0: (-1, -16), 18.5: (-31, 12), 23.5: (31, 4), 29.5: (9, 2)}

# Skyline of the reference pass: bearing, elevation of the horizon there, tolerance,
# weight, mode (0: match, 1: at least, 2: at most). All in degrees.
LAYOUT = [
    (110, 14, 3, 1.0, 1), (105, 11, 3, 1.0, 1), (100, 8, 3, 0.6, 1),                    # big close peak, left
    (90, -1, 2.5, 1.0, 2), (85, -1.5, 2.5, 1.0, 0), (80, -0.5, 2.5, 1.0, 0),            # far end of the valley
    (75, 0, 2.5, 1.0, 0), (70, 1.5, 2.5, 0.8, 0),
    (65, 3, 3, 0.6, 0), (60, 4, 3, 0.6, 0), (55, 4.5, 3, 0.6, 0), (50, 4.5, 3, 0.6, 0),  # low ridges right of it
    (45, 5, 3, 0.6, 0), (40, 7, 3, 0.6, 0),
    (35, 11, 3, 0.8, 0), (32.5, 13.5, 3, 0.8, 0), (30, 16, 3, 1.0, 0), (27.5, 17.5, 2.5, 1.2, 0),   # pyramid
    (25, 16, 3, 1.0, 0), (22.5, 13.5, 3, 0.8, 0), (20, 12, 3, 0.8, 0), (15, 10, 3, 0.6, 0), (10, 8, 3, 0.6, 0),
    (5, 6.5, 3, 0.6, 0), (0, 5, 3, 0.8, 0), (-5, 6.5, 3, 0.6, 0), (-10, 7.5, 3, 0.6, 0),            # crest ahead
    (-15, 8.5, 3, 0.6, 0), (-20, 10, 3, 0.6, 0), (-25, 10.5, 3, 0.6, 0), (-30, 12, 3, 0.6, 0),
    (-35, 14, 3, 0.6, 0), (-40, 16.5, 3, 0.7, 0), (-45, 20, 3, 0.8, 0), (-47.5, 21.5, 3, 1.0, 0),   # rock summit, right
    (-50, 21.5, 3, 1.0, 0), (-52.5, 20, 3, 0.8, 0), (-57.5, 17.5, 3.5, 0.6, 0), (-62.5, 15, 3.5, 0.5, 0),
    (-67.5, 12.5, 4, 0.4, 0), (-72.5, 10, 4, 0.4, 0),
]
VALLEY_B = (72.5, 77.5, 82.5)                                   # the valley runs away in these bearings
VALLEY_T = {1500.0: -0.32, 3000.0: -0.16, 6000.0: -0.085}      # tan of the depression of its floor, by distance

NA = 144                                                        # azimuth steps of a horizon profile (2.5 degrees)
STEP = 360.0 / NA
SD = (120.0, 150.0, 200.0, 500.0, 1500.0, 3000.0, 6000.0)      # distances of the fixed height samples, metres


# ---------------------------------------------------------------- tiles

def tile_xy(lat, lon, z):
    n = 2 ** z
    return (lon + 180) / 360 * n, (1 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2 * n


def lat_lon(tx, ty, z):
    n = 2 ** z
    return math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * ty / n)))), tx / n * 360 - 180


def fetch(z, x, y, cache):
    f = f'{cache}/z{z}/{x}_{y}.png'
    if os.path.exists(f) and os.path.getsize(f) > 0:
        return f
    os.makedirs(os.path.dirname(f), exist_ok=True)
    for k in range(4):
        try:
            d = urllib.request.urlopen(URL.format(z=z, x=x, y=y), timeout=40).read()
            open(f + '.tmp', 'wb').write(d)
            os.replace(f + '.tmp', f)
            return f
        except Exception as e:      # noqa: BLE001 - retried, then reported
            err = e
            time.sleep(1.5 * (k + 1))
    raise RuntimeError(f'tile {z}/{x}/{y}: {err}')


class Mosaic:
    """Heights of a block of tiles; row = south, column = east; px = metres per pixel at its middle."""

    def __init__(self, z, lon0, lon1, lat0, lat1, cache):
        a, b = tile_xy(lat1, lon0, z)
        c, d = tile_xy(lat0, lon1, z)
        self.z, self.x0, self.y0 = z, int(a), int(b)
        x1, y1 = int(c), int(d)
        jobs = [(x, y) for y in range(self.y0, y1 + 1) for x in range(self.x0, x1 + 1)]
        if len(jobs) > 600:
            raise SystemExit(f'{len(jobs)} tiles: use a smaller box or a lower zoom')
        with ThreadPoolExecutor(4) as ex:
            files = list(ex.map(lambda j: fetch(z, j[0], j[1], cache), jobs))
        H = np.zeros(((y1 - self.y0 + 1) * 256, (x1 - self.x0 + 1) * 256), np.float32)
        for (x, y), f in zip(jobs, files):
            t = np.asarray(Image.open(f).convert('RGB'), dtype=np.float32)
            H[(y - self.y0) * 256:(y - self.y0 + 1) * 256, (x - self.x0) * 256:(x - self.x0 + 1) * 256] = \
                t[..., 0] * 256 + t[..., 1] + t[..., 2] / 256 - 32768
        bad = (H < -200) | (H > 8900)                   # voids: take the nearest valid height
        if bad.any():
            H = H[tuple(ndi.distance_transform_edt(bad, return_distances=False, return_indices=True))]
        self.H = H
        self.px = EARTH * math.cos(math.radians((lat0 + lat1) / 2)) / (2 ** z * 256)

    def ll(self, row, col):
        return lat_lon(self.x0 + (col + 0.5) / 256, self.y0 + (row + 0.5) / 256, self.z)

    def rc(self, lat, lon):
        tx, ty = tile_xy(lat, lon, self.z)
        return (ty - self.y0) * 256 - 0.5, (tx - self.x0) * 256 - 0.5


def padded(z, lon0, lon1, lat0, lat1, pad_m, cache):
    dlat = pad_m / 111320.0
    dlon = dlat / math.cos(math.radians((lat0 + lat1) / 2))
    return Mosaic(z, lon0 - dlon, lon1 + dlon, lat0 - dlat, lat1 + dlat, cache)


# ---------------------------------------------------------------- candidates and their horizons

def ridge_mask(H, px, d=100.0, drop=28.0):
    """True where, for some orientation, the ground d metres to both sides is at least `drop` lower."""
    best = np.full(H.shape, -1e9, np.float32)
    k = d / px
    yy, xx = np.mgrid[0:H.shape[0], 0:H.shape[1]].astype(np.float32)
    for th in np.arange(0, 180, 30):
        dx, dy = k * math.cos(math.radians(th)), k * math.sin(math.radians(th))
        a = ndi.map_coordinates(H, [yy + dy, xx + dx], order=1, mode='nearest')
        b = ndi.map_coordinates(H, [yy - dy, xx - dx], order=1, mode='nearest')
        best = np.maximum(best, H - np.maximum(a, b))
    return best >= drop


def profiles(H, px, cy, cx, eye=2.0, rmax=26000.0, r0=150.0):
    """Per candidate and compass azimuth: tan of the horizon beyond r0 (T) and its distance (D),
    the same within 60..r0 (Tn), and height differences at the distances SD (S)."""
    N = len(cy)
    dist = [60.0, 90.0, 120.0]
    d = r0
    while d < rmax:
        dist.append(d)
        d *= 1.07
    T = np.full((N, NA), -9, np.float32)
    D = np.zeros((N, NA), np.float32)
    Tn = np.full((N, NA), -9, np.float32)
    S = np.zeros((len(SD), N, NA), np.float32)
    h0 = H[cy, cx] + eye
    ny, nx = H.shape
    for k in range(NA):
        az = k * 2 * math.pi / NA
        dx, dy = math.sin(az) / px, -math.cos(az) / px

        def at(dd):
            yy = np.clip(np.rint(cy + dy * dd).astype(np.int64), 0, ny - 1)
            xx = np.clip(np.rint(cx + dx * dd).astype(np.int64), 0, nx - 1)
            return H[yy, xx] - h0
        for dd in dist:
            t = at(dd) / dd
            if dd < r0:
                np.maximum(Tn[:, k], t, out=Tn[:, k])
            else:
                up = t > T[:, k]
                T[up, k] = t[up]
                D[up, k] = dd
        for i, dd in enumerate(SD):
            S[i, :, k] = at(dd)
    return dict(T=T, D=D, Tn=Tn, S=S)


# ---------------------------------------------------------------- scoring

def relu(x):
    return np.maximum(x, 0)


def huber(x, k=1.5):
    a = np.abs(x)
    return np.where(a < k, 0.5 * a * a, k * (a - 0.5 * k))


def cost(P, EV, EnV, V, f, m, detail=False):
    """Cost of all candidates for forward azimuth index f, mirror m and exaggeration V.
    EV, EnV: horizon elevations in degrees (far, near) with V applied."""
    col = lambda b: int(round(f - m * b / STEP)) % NA                       # noqa: E731
    cols = lambda b0, b1: [col(b) for b in np.arange(b0, b1 + 1e-6, STEP)]  # noqa: E731
    D, S = P['D'], P['S']
    parts = {}
    sk = np.zeros(EV.shape[0], np.float32)
    for b, e, tol, w, mode in LAYOUT:
        x = (EV[:, col(b)] - e) / tol
        if mode == 1:
            x = np.minimum(x, 0)
        elif mode == 2:
            x = np.maximum(x, 0)
        sk += w * (1.5 if (10 <= b <= 40 or -55 <= b <= -40) else 1.0) * huber(x)
    parts['sky'] = sk * 0.5
    # valley: floor far below at 1.5, 3 and 6 km, and a long open view along it
    va = np.zeros_like(sk)
    for d, tt in VALLEY_T.items():
        u = np.mean([S[SD.index(d)][:, col(b)] for b in VALLEY_B], 0) * V / d / tt
        va += 2.5 * relu(0.75 - u) + 0.6 * relu(u - 1.8)
    vc = cols(70, 87.5)
    dv = np.take_along_axis(D[:, vc], EV[:, vc].argmin(1)[:, None], 1)[:, 0]
    parts['valley'] = va + relu(8000 - dv) / 4000

    def peak(b0, b1):
        cc = cols(b0, b1)
        return EV[:, cc].max(1), np.take_along_axis(D[:, cc], EV[:, cc].argmax(1)[:, None], 1)[:, 0]
    ew, dw = peak(100, 115)
    ep, dp = peak(22.5, 32.5)
    es, ds = peak(-55, -42.5)
    # the three big shapes at believable distances: left peak close, pyramid 1.2-6 km, summit 0.4-3 km
    parts['dist'] = (relu(dw - 3500) / 1500 + relu(1200 - dp) / 500 + relu(dp - 6000) / 2500
                     + relu(400 - ds) / 200 + relu(ds - 3000) / 1500)
    # the pyramid stands out against both sides
    side = 0.5 * (EV[:, cols(45, 60)].mean(1) + EV[:, cols(0, 10)].mean(1))
    parts['prom'] = relu(8 - (ep - side)) / 3
    # the sun clears the horizon
    parts['sun'] = relu(EV[:, cols(SUN_B - 10, SUN_B + 10)].max(1) - 9) / 2
    # a basin lies between the ridge and the pyramid
    ub = np.mean([S[SD.index(1500.0)][:, col(b)] for b in (30, 37.5, 45, 55)], 0) * V / 1500.0
    parts['basin'] = relu(ub + 0.2) / 0.1
    # no wall straight ahead
    parts['ahead'] = relu(EV[:, cols(-6, 6)].max(1) - 9) / 1.5
    # a ridge the modelled crest can be blended into: the ground falls away on both sides (left at
    # least 80 m at 150 m, right 45 m), the axis stays near level, nothing close above the eye off-axis
    s150, s200, s500 = (S[SD.index(d)] * V for d in (150.0, 200.0, 500.0))
    left, right, fwd, back = s150[:, col(90)], s150[:, col(-90)], s200[:, col(0)], s150[:, col(180)]
    rd = (relu(left + 80) / 30 + relu(right + 45) / 20 + relu(fwd - 8) / 12 + relu(-60 - fwd) / 30
          + relu(back - 8) / 12 + relu(-60 - back) / 30)
    off = np.concatenate([EnV[:, cols(25, 155)], EnV[:, cols(-155, -25)]], 1).max(1)
    rd += relu(off + 3) / 3 + relu(s500[:, col(90)] + 150) / 100 + relu(s500[:, col(-90)] + 100) / 100
    parts['ridge'] = rd
    c = sum(parts.values())
    if detail:
        return c, parts, dict(pyramid=(ep, dp), summit=(es, ds), leftPeak=(ew, dw))
    return c


def best(P, Vs=(1.0, 1.25, 1.5, 1.75, 2.0), fstep=1):
    N = P['T'].shape[0]
    bc = np.full(N, 1e9, np.float32)
    bf = np.zeros(N, np.int16)
    bm = np.zeros(N, np.int8)
    bv = np.zeros(N, np.float32)
    for V in Vs:
        EV = np.degrees(np.arctan(V * P['T']))
        EnV = np.degrees(np.arctan(V * P['Tn']))
        for m in (1, -1):
            for f in range(0, NA, fstep):
                c = cost(P, EV, EnV, V, f, m)
                up = c < bc
                bc[up], bf[up], bm[up], bv[up] = c[up], f, m, V
    return bc, bf, bm, bv


def spread(cy, cx, c, px, rad_m, top):
    """Indices of the best candidates, no two closer than rad_m."""
    keep = []
    for i in np.argsort(c):
        if all((cy[i] - cy[j]) ** 2 + (cx[i] - cx[j]) ** 2 > (rad_m / px) ** 2 for j in keep):
            keep.append(i)
            if len(keep) >= top:
                break
    return keep


def search(a):
    lon0, lon1, lat0, lat1 = a.box
    M = padded(a.zoom, lon0, lon1, lat0, lat1, 12000, a.cache)
    H, px = M.H, M.px
    lo = ndi.minimum_filter(H, size=2 * int(round(1800 / px)) + 1)
    cand = ridge_mask(H, px) & (H - lo > 280)               # on a crest, well above the valley floors
    r0, c0 = M.rc(lat1, lon0)
    r1, c1 = M.rc(lat0, lon1)
    inside = np.zeros(H.shape, bool)
    inside[max(0, int(r0)):int(r1) + 1, max(0, int(c0)):int(c1) + 1] = True
    cand &= inside
    cy, cx = np.where(cand)
    step = len(cy) // 90000 + 1
    print(f'{len(cy)} ridge points, {px:.1f} m per pixel; stage 1 on every {step}', file=sys.stderr)
    CH = 30000
    # stage 1: a sparse subset, every second heading
    sy, sx = cy[::step], cx[::step]
    c1 = np.concatenate([best(profiles(H, px, sy[i:i + CH], sx[i:i + CH]), fstep=2)[0] for i in range(0, len(sy), CH)])
    seeds = spread(sy, sx, c1, px, 250, 400)
    # stage 2: every ridge point within 220 m of a seed, every heading
    sel = np.zeros(H.shape, bool)
    rr = int(math.ceil(220 / px))
    for i in seeds:
        sel[max(0, sy[i] - rr):sy[i] + rr + 1, max(0, sx[i] - rr):sx[i] + rr + 1] = True
    dy, dx = np.where(sel & cand)
    print(f'stage 2: {len(dy)} points around {len(seeds)} seeds', file=sys.stderr)
    res = []
    for i0 in range(0, len(dy), CH):
        yy, xx = dy[i0:i0 + CH], dx[i0:i0 + CH]
        P = profiles(H, px, yy, xx)
        c2, f2, m2, v2 = best(P)
        for i in np.argsort(c2)[:600]:
            Pi = {k: (v[:, i:i + 1] if k == 'S' else v[i:i + 1]) for k, v in P.items()}
            V = float(v2[i])
            c, parts, ex = cost(Pi, np.degrees(np.arctan(V * Pi['T'])), np.degrees(np.arctan(V * Pi['Tn'])),
                                V, int(f2[i]), int(m2[i]), detail=True)
            la, lo_ = M.ll(yy[i], xx[i])
            res.append(dict(cost=round(float(c[0]), 2), lat=round(la, 5), lon=round(lo_, 5), az=float(f2[i]) * STEP,
                            mirror=int(m2[i]), vscale=V, ground=round(float(H[yy[i], xx[i]])), row=int(yy[i]), col=int(xx[i]),
                            parts={k: round(float(v[0]), 2) for k, v in parts.items()},
                            shapes={k: [round(float(v[0][0]), 1), round(float(v[1][0]))] for k, v in ex.items()}))
    res.sort(key=lambda r: r['cost'])
    keep = spread(np.array([r['row'] for r in res]), np.array([r['col'] for r in res]),
                  np.array([r['cost'] for r in res]), px, 400, a.top)
    res = [res[i] for i in keep]
    for r in res:
        print(f"{r['cost']:6.2f}  --lat {r['lat']:.5f} --lon {r['lon']:.5f} --az {r['az']:5.1f} --mirror {r['mirror']:2d} "
              f"--vscale {r['vscale']:.2f}   ground {r['ground']} m  {r['parts']}  {r['shapes']}")
    if a.json:
        json.dump(res, open(a.json, 'w'), indent=1)


# ---------------------------------------------------------------- preview

def rays(yaw, pitch, W, Hh):
    """Bearing and elevation (degrees) of every pixel of the game camera."""
    f = (W / 2) / math.tan(math.radians(HFOV / 2))
    xs, ys = np.meshgrid(np.arange(W) + 0.5, np.arange(Hh) + 0.5)
    xn, yn = (xs - W / 2) / f, (Hh / 2 - ys) / f
    p, y = math.radians(pitch), math.radians(yaw)
    Y = yn * math.cos(p) + math.sin(p)
    Z = yn * math.sin(p) - math.cos(p)
    X = xn * math.cos(y) + Z * math.sin(y)
    Z = -xn * math.sin(y) + Z * math.cos(y)
    n = np.sqrt(X * X + Y * Y + Z * Z)
    return np.degrees(np.arctan2(-X, -Z)), np.degrees(np.arcsin(Y / n))


def shade(H, px, sun_az, V):
    """Colour of the ground: snow, rock where steeper than about 45 degrees, lit by the sun with cast shadows."""
    Hv = H * V
    gy, gx = np.gradient(Hv, px)
    n = np.stack([-gx, np.ones_like(gx), -gy], -1)
    n /= np.linalg.norm(n, axis=-1, keepdims=True)
    el, az = math.radians(SUN_EL), math.radians(sun_az)
    L = np.array([math.sin(az) * math.cos(el), math.sin(el), -math.cos(az) * math.cos(el)])     # east, up, south
    ndl = np.clip((n * L).sum(-1), 0, 1)
    lit = np.ones(H.shape, np.float32)
    yy, xx = np.mgrid[0:H.shape[0], 0:H.shape[1]]
    d = 1.5
    while d < 500:
        sy = np.clip(np.rint(yy - math.cos(az) * d), 0, H.shape[0] - 1).astype(np.int32)
        sx = np.clip(np.rint(xx + math.sin(az) * d), 0, H.shape[1] - 1).astype(np.int32)
        lit = np.minimum(lit, np.clip(1 - (Hv[sy, sx] - (Hv + math.tan(el) * d * px)) / (0.02 * d * px + 3), 0, 1))
        d *= 1.13
    rock = np.clip((np.degrees(np.arccos(n[..., 1])) - 40) / 10, 0, 1)[..., None]
    alb = (1 - rock) * np.array([0.88, 0.89, 0.92]) + rock * np.array([0.13, 0.115, 0.10])
    sun, amb = np.array([1.0, 0.82, 0.60]) * 3.0, np.array([0.20, 0.34, 0.60]) * 0.55
    return (alb * (sun * (ndl * lit)[..., None] + amb * (0.55 + 0.45 * n[..., 1:2]))).astype(np.float32)


PC, PR, E0, E1 = 1920, 520, -57.0, 40.5     # panorama: 360 degrees of bearing wide, elevation E1 (top) to E0


def panorama(H, C, px, row, col, F, m, V, eye=4.0, rmax=40000.0, r0=110.0):
    """Ray-marched panorama (linear colour) and the horizon elevation per column. Bearing grows to the right,
    so the picture is mirrored left to right; the views cut from it are the right way round."""
    bil = lambda A, y, x: ndi.map_coordinates(A, [y, x], order=1, mode='nearest')   # noqa: E731
    Hv = H * V
    h0 = float(bil(Hv, np.array([row]), np.array([col]))[0]) + eye
    az = np.radians(F - m * ((np.arange(PC) + 0.5) / PC * 360 - 180))
    r = r0 * 1.012 ** np.arange(int(math.log(rmax / r0) / math.log(1.012)))
    Rr, A = np.meshgrid(r, az, indexing='ij')
    yy, xx = row - np.cos(A) * Rr / px, col + np.sin(A) * Rr / px
    inside = (yy >= 0) & (yy <= H.shape[0] - 1) & (xx >= 0) & (xx <= H.shape[1] - 1)
    hh = np.where(inside, bil(Hv, yy, xx) - Rr * Rr / (2 * 6371000.0 * 1.15), -1e5)     # curvature, refraction
    cc = np.stack([bil(C[..., k], yy, xx) for k in range(3)], -1)
    run = np.maximum.accumulate(np.degrees(np.arctan((hh - h0) / Rr)), axis=0)
    rowang = E1 - (np.arange(PR) + 0.5) / PR * (E1 - E0)
    img = np.zeros((PR, PC, 3), np.float32)
    t = np.clip(rowang / 40, 0, 1)[:, None]
    sky = np.array([0.66, 0.74, 0.86]) * (1 - t) ** 3 + np.array([0.16, 0.30, 0.58]) * (1 - (1 - t) ** 3)
    for c in range(PC):
        idx = np.searchsorted(run[:, c], rowang, side='left')
        ii = np.clip(idx, 0, len(r) - 1)
        f = (1 - np.exp(-r[ii] / 16000.0))[:, None]                                     # haze
        img[:, c] = np.where((idx < len(r))[:, None], cc[ii, c] * (1 - f) + np.array([0.62, 0.70, 0.84]) * f, sky)
    return img, run[-1]


def tone(img):
    img = img * 0.8
    img = img * (2.51 * img + 0.03) / (img * (2.43 * img + 0.59) + 0.14)
    return (np.clip(img, 0, 1) ** (1 / 2.2) * 255).astype(np.uint8)


def preview(a):
    dlat = a.radius / 111320.0
    dlon = dlat / math.cos(math.radians(a.lat))
    M = Mosaic(a.zoom, a.lon - dlon, a.lon + dlon, a.lat - dlat, a.lat + dlat, a.cache)
    row, col = M.rc(a.lat, a.lon)
    C = shade(M.H, M.px, a.az - a.mirror * SUN_B, a.vscale)
    P, hor = panorama(M.H, C, M.px, row, col, a.az, a.mirror, a.vscale)
    W, Hh = 384, 216
    views = []
    for t, (yaw, pitch) in VIEWS.items():
        b, e = rays(yaw, pitch, W, Hh)
        x, y = (b + 180) / 360 * PC - 0.5, (E1 - e) / (E1 - E0) * PR - 0.5
        v = Image.fromarray(tone(np.stack([ndi.map_coordinates(P[..., k], [y, x], order=1, mode='nearest') for k in range(3)], -1)))
        ImageDraw.Draw(v).text((4, 2), f'{t} s  yaw {yaw}  pitch {pitch}', fill=(255, 255, 0))
        views.append(np.asarray(v))
    top = np.concatenate(views, 1)
    pano = np.asarray(Image.fromarray(tone(P)).resize((top.shape[1], top.shape[1] * PR // PC), Image.BICUBIC))
    Image.fromarray(np.concatenate([top, pano], 0)).save(a.out)
    print('horizon elevation by bearing (left positive):')
    print(' '.join(f'{b}:{hor[int((b + 180) / 360 * PC)]:.1f}' for b in range(-120, 121, 10)))
    print('wrote', a.out)


def main():
    ap = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    sub = ap.add_subparsers(dest='cmd', required=True)
    s = sub.add_parser('search')
    s.add_argument('--box', type=float, nargs=4, required=True, metavar=('LON0', 'LON1', 'LAT0', 'LAT1'))
    s.add_argument('--zoom', type=int, default=11)
    s.add_argument('--top', type=int, default=20)
    s.add_argument('--json', help='also write the list to this file')
    p = sub.add_parser('preview')
    p.add_argument('--lat', type=float, required=True)
    p.add_argument('--lon', type=float, required=True)
    p.add_argument('--az', type=float, required=True)
    p.add_argument('--mirror', type=int, default=1, choices=(-1, 1))
    p.add_argument('--vscale', type=float, default=1.5)
    p.add_argument('--zoom', type=int, default=11)
    p.add_argument('--radius', type=float, default=16000, help='metres of terrain around the viewpoint')
    p.add_argument('--out', default='view.png')
    for q in (s, p):
        q.add_argument('--cache', default='.demcache')
    a = ap.parse_args()
    (search if a.cmd == 'search' else preview)(a)


if __name__ == '__main__':
    main()
