// Shared GLSL: hashing/noise, sky, sun shadows, haze and surface shading.
import { BED } from '../sim/terrain.js';

const f = (v) => (Number.isInteger(v) ? v.toFixed(1) : String(v));

// Sample points on a unit disc (Vogel spiral) as GLSL initialiser lists: an
// even one for filtering, and one denser toward the centre, with each point's
// radius, for the caster search.
const spiral = (n, pow) => Array.from({ length: n }, (_, i) => { const r = ((i + 0.5) / n) ** pow, t = i * 2.399963; return [r * Math.cos(t), r * Math.sin(t), r]; });
const disc = (n) => spiral(n, 0.5).map(([x, y]) => `vec2(${x.toFixed(4)}, ${y.toFixed(4)})`).join(', ');
const ring = (n) => spiral(n, 0.75).map((q) => `vec3(${q.map((v) => v.toFixed(4)).join(', ')})`).join(', ');
const ringWeight = (n) => spiral(n, 0.75).reduce((s, q) => s + 1 - 0.92 * q[2] * q[2], 0);

export const COMMON = /* glsl */ `
uniform vec3 uSunDir;
uniform vec3 uSunCol;
uniform vec3 uSkyAmb;
uniform vec3 uBounce;
uniform highp sampler2DShadow uShNear;
uniform highp sampler2DShadow uShFar;
uniform mat4 uShNearM;
uniform mat4 uShFarM;
uniform vec4 uShInfo; // near texel, far texel, near fade start (0..1 in uv), enabled
uniform vec2 uShBias; // near, far (depth units)
uniform float uExposure;
uniform vec2 uRes;
uniform vec4 uCam;    // x: 1 = no post pass, finish() develops the frame itself; y: grain seed; z: grain amount; w: lens falloff
uniform vec4 uTone;   // x: contrast about mid grey, y: flare (black lift) without the post pass, z: saturation, w: colour kept in the highlights
uniform vec3 uTintHi; // white balance of the highlights
uniform vec3 uTintLo; // white balance of the shadows

// Hash functions after Dave Hoskins, "Hash without Sine" (MIT).
float hash12(vec2 p) { vec3 p3 = fract(vec3(p.xyx) * .1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
float hash13(vec3 p3) { p3 = fract(p3 * .1031); p3 += dot(p3, p3.zyx + 31.32); return fract((p3.x + p3.y) * p3.z); }
vec2 hash22(vec2 p) { vec3 p3 = fract(vec3(p.xyx) * vec3(.1031, .1030, .0973)); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.xx + p3.yz) * p3.zy); }

// ------------------------------------------------------------- camera
// The frame is developed in two places. With the post pass (the default)
// every material writes exposed scene-linear light and gfx.js develops the
// whole frame once: lens, sensor, response curve, encoding. Without it
// (q=low) finish() applies the same response per fragment.
const vec3 LUMA = vec3(.2126, .7152, .0722);
// Camera response: exposed scene-linear to display-linear. A filmic curve
// (after the ACES fit by K. Narkowicz, public domain, with the toe lifted so
// dark things in shade keep their detail, and the shoulder opened a little so
// the brightest snow still separates from the rest), applied partly per
// channel and partly to the brightest channel alone. The second keeps the
// colour of bright things, so sunlit snow stays warm; it gives way at the very
// top, where a camera clips channel by channel and the snow goes white.
vec3 filmic(vec3 c) { return clamp((c * (2.51 * c + .06)) / (c * (2.30 * c + .59) + .14), 0., 1.); }
vec3 toneCurve(vec3 c) {
  c = .18 * pow(max(c, 0.) * (1. / .18), vec3(uTone.x));
  float m = max(max(c.r, c.g), max(c.b, 1e-5));
  c = mix(filmic(c), c * (filmic(vec3(m)).r / m), uTone.w * (1. - smoothstep(.55, 1.5, m)));
  float l = dot(c, LUMA);
  c = mix(vec3(l), c, uTone.z);
  return c * mix(uTintLo, uTintHi, smoothstep(.03, .55, l));
}
// Lens falloff toward the corners.
float lensFalloff(vec2 fc) {
  vec2 q = (fc / uRes - .5) * vec2(1., uRes.y / uRes.x) * 2.;
  return 1. - uCam.w * smoothstep(.45, 1.25, length(q));
}
vec3 encode(vec3 c, vec2 fc) {
  c = pow(max(c, 0.), vec3(1. / 2.2));
  return c + (hash12(fc + uCam.y * 61.) - .5) / 255.;
}
vec3 finish(vec3 c) {
  // One non-finite texel would be spread into a wide blob by the post pass's mips and glow.
  if (any(isnan(c)) || any(isinf(c))) c = vec3(0.);
  c = max(c, 0.) * uExposure;
  if (uCam.x < .5) return c;
  c = c * lensFalloff(gl_FragCoord.xy) + uTone.y * vec3(.24, .26, .30);
  return encode(toneCurve(c), gl_FragCoord.xy);
}

float vnoise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3. - 2. * f);
  return mix(mix(hash12(i), hash12(i + vec2(1, 0)), f.x), mix(hash12(i + vec2(0, 1)), hash12(i + vec2(1, 1)), f.x), f.y);
}
// Value noise with analytic derivatives: x = value, yz = d/dp.
vec3 vnoised(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * (3. - 2. * f), du = 6. * f * (1. - f);
  float a = hash12(i), b = hash12(i + vec2(1, 0)), c = hash12(i + vec2(0, 1)), d = hash12(i + vec2(1, 1));
  return vec3(a + (b - a) * u.x + (c - a) * u.y + (a - b - c + d) * u.x * u.y,
              du * (vec2(b - a, c - a) + (a - b - c + d) * u.yx));
}
float vnoise3(vec3 p) {
  vec3 i = floor(p), f = fract(p);
  f = f * f * (3. - 2. * f);
  float n00 = mix(hash13(i), hash13(i + vec3(1, 0, 0)), f.x);
  float n10 = mix(hash13(i + vec3(0, 1, 0)), hash13(i + vec3(1, 1, 0)), f.x);
  float n01 = mix(hash13(i + vec3(0, 0, 1)), hash13(i + vec3(1, 0, 1)), f.x);
  float n11 = mix(hash13(i + vec3(0, 1, 1)), hash13(i + vec3(1, 1, 1)), f.x);
  return mix(mix(n00, n10, f.y), mix(n01, n11, f.y), f.z);
}
float fbm(vec2 p) {
  float s = 0., a = .5;
  for (int i = 0; i < 4; i++) { s += a * vnoise(p); p = p * 2.03 + 17.1; a *= .5; }
  return s;
}
float fbm3(vec3 p) {
  float s = 0., a = .5;
  for (int i = 0; i < 4; i++) { s += a * vnoise3(p); p = p * 2.03 + 17.1; a *= .5; }
  return s;
}

// ---------------------------------------------------------------- sky
// Clear sky at altitude under a low sun, fitted to the reference film: deep
// blue overhead, brighter away from the sun, a pale band low down that is
// wider on the side away from the sun, warming at the very horizon.
vec3 skyBase(vec3 d) {
  float y = max(d.y, 0.), h = 1. - y;
  vec3 dn = normalize(vec3(d.x, y, d.z));
  float cg = dot(dn, uSunDir);
  float toward = dot(normalize(d.xz + 1e-5), normalize(uSunDir.xz));
  vec3 c = mix(vec3(.020, .045, .110), vec3(.187, .331, .589), pow(h, 1.8));
  c *= 1. - .21 * cg;
  c = mix(c, vec3(1.02, 1.30, 1.40), pow(h, 24. * (1. + .66 * toward)));
  c = mix(c, vec3(1.10, .98, .78), .50 * pow(h, 26.));
  return c;
}
vec3 skyColor(vec3 d) {
  vec3 c = skyBase(d);
  float sd = max(dot(d, uSunDir), 0.);
  c += vec3(1., .78, .5) * (.05 * pow(sd, 8.) + .35 * pow(sd, 90.) + 2.5 * pow(sd, 1200.));
  c += vec3(1., .95, .85) * 60. * smoothstep(.99990, .99996, sd);
  return c;
}
// Air light toward a view direction: what a path through sunlit mountain air
// adds. Blue rather than pale, a little brighter and warmer toward the sun.
vec3 hazeColor(vec3 d) {
  float cg = dot(normalize(vec3(d.x, max(d.y, 0.), d.z)), uSunDir);
  return vec3(.30, .38, .50) * (1. - .12 * cg) + vec3(.22, .14, .06) * pow(max(cg, 0.), 3.);
}
// The air is of two kinds. At the height of the crest and above it is thin and
// clear, so distant sunlit summits keep their colour; its density falls slowly
// with height. Below lies the haze that fills the valleys: its density doubles
// every 200 m down, so a sight line into the basin gathers it quickly, valley
// floors and the lower flanks of the mountains stand in a blue layer, and the
// far end of a valley is lost in it. The layer is integrated exactly along the
// sight line (density exp(-y / HAZE_H): one exponential). HAZE_K is its
// extinction at the height of the crest, which the climber never leaves by
// more than a few metres.
// lit: how much of the air along the view is in sunlight. Air in the shadow
// of the mountains only scatters skylight: darker and distinctly blue, and a
// path has to be nearly all in the sun before it stops looking shaded. The
// valley layer lies mostly in the mountains' shadow under this low sun and is
// lit from above: a deep blue-grey, paler and greyer where the sun gets into it.
// That holds for a look down into the basin. A long sight line along the
// valley gathers the layer over kilometres, most of it still in shadow: the
// reference film's valley is a greyer, less blue grey at its far end and
// hardly lighter, sunlit or not (HAZE_VAL_FAR*). So the layer's colour goes
// from the near pair to the far pair with the length of the path.
const float HAZE_A = 1. / 9000.;  // extinction of the clear air at 1040 m below the crest, 1/m
const float HAZE_H = 300.;        // e-folding height of the valley layer, m
const float HAZE_K = 3.2e-5;      // its extinction at the crest, 1/m
const vec3 HAZE_VAL = vec3(.134, .193, .272), HAZE_VAL_SUN = vec3(.172, .230, .308);
const vec3 HAZE_VAL_FAR = vec3(.135, .182, .242), HAZE_VAL_FAR_SUN = vec3(.155, .196, .250);
vec3 applyHaze(vec3 col, vec3 wp, vec3 cam, float lit) {
  vec3 v = wp - cam;
  float dist = max(length(v), 1e-4);
  vec3 d = v / dist;
  // Clear air: the density at the mean height of the path (1 / (1 + x + ...) is exp(-x)).
  float x = max((cam.y + wp.y) * .5 + 1040., 0.) * (1. / 1300.);
  float ta = dist * HAZE_A / (1. + x * (1. + x * (.5 + x * .1667)));
  // Valley layer: integral of exp(-y / HAZE_H) from the eye to the point.
  float u = clamp(v.y * (1. / HAZE_H), -12., 12.);
  float tv = dist * HAZE_K * (abs(u) > 1e-3 ? (1. - exp(-u)) / u : 1.);
  float t = 1. - exp(-(ta + tv));
  float along = smoothstep(1000., 6000., dist);
  lit = clamp(lit, 0., 1.);
  lit *= lit * lit;
  vec3 hz = mix(vec3(.075, .150, .270), hazeColor(d), lit);
  // The longest level paths in sunlit air end in the colour of the sky at the horizon.
  hz = mix(hz, skyBase(vec3(d.x, .02, d.z)), smoothstep(1.2, 4., ta) * lit * smoothstep(-.16, -.03, d.y));
  hz = mix(hz, mix(mix(HAZE_VAL, HAZE_VAL_SUN, lit), mix(HAZE_VAL_FAR, HAZE_VAL_FAR_SUN, lit), along), tv / max(ta + tv, 1e-6));
  return mix(col, hz, t);
}
vec3 applyHaze(vec3 col, vec3 wp, vec3 cam) { return applyHaze(col, wp, cam, 1.); }

// ------------------------------------------------------------ shadows
// Three maps in one light frame: uShC0 (a few metres around the climber),
// uShNear (the surrounding 18 m) and the static uShFar. The sun's disc is half
// a degree wide, so a shadow edge is sharp where the caster touches the snow
// and widens by about 9 mm for every metre behind it. The filter radius follows
// that: the distance to the casters comes from a small search in uShNear.
uniform highp sampler2DShadow uShC0;
uniform highp sampler2D uShRaw; // depth of uShNear packed in two bytes (filters linearly)
uniform vec4 uShC0R;            // uShNear uv to uShC0 uv: scale xy, offset zw
uniform vec4 uShGeo;            // uv per metre: uShC0 xy, uShNear zw
uniform vec4 uShPen;            // metres per depth unit, penumbra radius per metre, search radius (m), widest radius (m)
uniform vec3 uShOfs;            // lift off the surface along its face normal, metres: uShC0, uShNear, uShFar
const vec2 SH_DISC[16] = vec2[16](${disc(16)});
const vec3 SH_RING[8] = vec3[8](${ring(8)});

// Sharpest filter: four bilinear comparisons, a 3x3 texel tent.
float pcf(highp sampler2DShadow map, vec3 sc, float texel) {
  vec2 o = vec2(.5, -.5) * texel;
  return .25 * (texture(map, vec3(sc.xy + o.xx, sc.z)) + texture(map, vec3(sc.xy + o.xy, sc.z))
              + texture(map, vec3(sc.xy + o.yx, sc.z)) + texture(map, vec3(sc.xy + o.yy, sc.z)));
}
// Disc of radius ruv (uv units), 16 comparisons. deep: the caster search found
// nothing but casters, so four shaded taps on the rim settle it.
float pcfDisc(highp sampler2DShadow map, vec3 sc, vec2 ruv, bool deep) {
  float s = 0.;
  for (int i = 12; i < 16; i++) s += texture(map, vec3(sc.xy + SH_DISC[i] * ruv, sc.z));
  if (deep && s == 0.) return 0.;
  for (int i = 0; i < 12; i++) s += texture(map, vec3(sc.xy + SH_DISC[i] * ruv, sc.z));
  return s * .0625;
}
float shFilter(highp sampler2DShadow map, vec3 sc, vec2 ruv, float texel, bool deep) {
  if (max(ruv.x, ruv.y) < 1.25 * texel) return pcf(map, sc, texel);
  return pcfDisc(map, sc, max(ruv, vec2(texel)), deep);
}
// Casters that can hide part of the sun from a point: x = their distance in
// depth units (far ones count more), y = how much of the search disc they
// cover. A caster d metres toward the sun matters only within the sun's cone,
// d * uShPen.y to the side; the test is four times wider so that the few taps
// find it, which still leaves out the ground's own relief on nearby rays.
vec2 shBlockers(vec2 uv, float z, vec2 ruv) {
  float reach = 4. * uShPen.x * uShPen.y / uShPen.z;
  float n = 0., sd = 0., sdd = 0.;
  for (int i = 0; i < 8; i++) {
    vec3 q = SH_RING[i];
    vec2 t = textureLod(uShRaw, uv + q.xy * ruv, 0.).rg;
    float gap = max(z - (t.x + t.y * (1. / 255.)), 0.);
    float w = (1. - .92 * q.z * q.z) * clamp((gap * reach - q.z) * 4. + .5, 0., 1.);
    n += w; sd += w * gap; sdd += w * gap * gap;
  }
  return vec2(sd > 0. ? sdd / sd : 0., n * ${(1 / ringWeight(8)).toFixed(5)});
}
// 1 = lit. Biases are in depth units of the near and far maps.
float sunShadow(vec3 wp, float biasNear, float biasFar) {
  if (uShInfo.w < .5) return 1.;
  // The terrain is drawn into the maps by its faces turned away from the sun,
  // so a slope in its own shade is compared with itself. The coarser maps look
  // up a point lifted off the face by about a texel: their filter must not
  // reach into the ground behind such a slope, where the map reads "lit".
#ifdef gl_FragDepthEXT // set by three.js in fragment shaders; a vertex shader has no derivatives and gets no lift
  vec3 ng = cross(dFdx(wp), dFdy(wp));
  float nn = dot(ng, ng);
  ng = nn > 0. ? ng * inversesqrt(nn) : vec3(0., 1., 0.);
  if (dot(ng, cameraPosition - wp) < 0.) ng = -ng;
  // (Not within arm's reach of the camera: the derivative is too noisy there
  // and the fine map needs no lift.)
  ng *= smoothstep(1.2, 2.4, distance(cameraPosition, wp));
#else
  vec3 ng = vec3(0.);
#endif
  vec3 a0 = (uShNearM * vec4(wp, 1.)).xyz;
  vec3 dn = (uShNearM * vec4(ng, 0.)).xyz;
  vec3 a = a0 + dn * uShOfs.y;
  float edge = max(abs(a.x), abs(a.y));
  bool inNear = edge < 1. && abs(a.z) < 1.;
  float sFar = 1.;
  if (!inNear || edge > .82) {
    vec4 b = uShFarM * vec4(wp + ng * uShOfs.z, 1.);
    if (all(lessThan(abs(b.xyz), vec3(.995)))) sFar = pcf(uShFar, vec3(b.xy * .5 + .5, b.z * .5 + .5 - biasFar), uShInfo.y);
    if (!inNear) return sFar;
  }
  vec3 sn = vec3(a.xy * .5 + .5, a.z * .5 + .5 - biasNear);
  a0 += dn * uShOfs.x;
  vec3 s0 = vec3((a0.xy * .5 + .5) * uShC0R.xy + uShC0R.zw, a0.z * .5 + .5 - biasNear);
  vec2 e0 = abs(s0.xy * 2. - 1.);
  float w0 = 1. - smoothstep(.84, .97, max(e0.x, e0.y));
  // Penumbra radius in metres. A point with no caster around it needs no wide
  // filter; the radius grows in as casters enter the disc.
  vec2 blk = shBlockers(sn.xy, sn.z, uShPen.z * uShGeo.zw);
  float r = min(blk.x * uShPen.x * uShPen.y, uShPen.w) * smoothstep(0., .1, blk.y);
  bool deep = blk.y > .995;
  // Wide penumbrae are filtered in the coarser map, whose texels suit them.
  w0 *= 1. - smoothstep(.020, .028, r);
  float s = 0.;
  if (w0 > .001) s += w0 * shFilter(uShC0, s0, r * uShGeo.xy, uShInfo.x, deep);
  if (w0 < .999) s += (1. - w0) * shFilter(uShNear, sn, r * uShGeo.zw, uShInfo.x, deep);
  return mix(s, sFar, smoothstep(.82, .98, edge));
}
`;

export const SURFACE = /* glsl */ `
struct Surf { vec3 alb; vec3 N; float gloss; float snow; float ao; float spark; float soft; };

// View-dependent sparkle from individual grains.
float glints(vec3 wp, vec3 N, vec3 V, float px) {
  float lod = log2(max(px, .0006) / .0012);
  float l0 = floor(lod), fr = lod - l0;
  vec3 H = normalize(V + uSunDir);
  float g = 0.;
  for (int k = 0; k < 2; k++) {
    float cell = .0024 * exp2(l0 + float(k));
    vec2 id = floor(wp.xz / cell + float(k) * 37.);
    vec2 r = hash22(id);
    vec3 fn = normalize(N + vec3(r.x - .5, 0., r.y - .5) * 1.9);
    float d = max(dot(fn, H), 0.);
    float w = k == 0 ? 1. - fr : fr;
    g += w * smoothstep(.992, .9995, d) * step(.55, hash12(id + 5.3));
  }
  return g;
}

// Bedding of the buttress, mirroring its geometry in sim/terrain.js (BED):
// fracture planes that lie roughly level, each with its own waves, some of
// them lenses that swell from and pinch out against the plane below.
const int BED_N = ${BED.n};
const float BED_Y[BED_N] = float[BED_N](${BED.y.map(f).join(', ')});
const float BED_LENS[BED_N] = float[BED_N](${BED.lens.map(f).join(', ')});
const float BED_OPEN[BED_N] = float[BED_N](${BED.open.map(f).join(', ')});
const vec4 BED_U1[BED_N] = vec4[BED_N](${BED.u1.map((v) => `vec4(${v.map(f).join(', ')})`).join(', ')});
const vec4 BED_U2[BED_N] = vec4[BED_N](${BED.u2.map((v) => `vec4(${v.map(f).join(', ')})`).join(', ')});
const vec4 BED_W0 = vec4(${BED.warp[0].map(f).join(', ')}), BED_W1 = vec4(${BED.warp[1].map(f).join(', ')}), BED_W2 = vec4(${BED.warp[2].map(f).join(', ')});
// Bedding height of a point is its height plus this.
const vec4 BED_F[${BED.flex.length}] = vec4[${BED.flex.length}](${BED.flex.map((v) => `vec4(${v.map(f).join(', ')})`).join(', ')});
float bedDip(vec2 p) {
  float t = 0.;
  for (int i = 0; i < ${BED.flex.length}; i++) t += BED_F[i].w * smoothstep(-${f(BED.flexW)}, ${f(BED.flexW)}, dot(BED_F[i].xy, p) - BED_F[i].z);
  return t + ${f(BED.dz)} * p.y + ${f(BED.dx)} * p.x + BED_W0.x * sin(dot(BED_W0.yz, p) + BED_W0.w) + BED_W1.x * sin(dot(BED_W1.yz, p) + BED_W1.w) + BED_W2.x * sin(dot(BED_W2.yz, p) + BED_W2.w);
}
// Place of a point in the bedding: x = index of the plane below it, y = metres
// above that plane, z = metres below the plane above it, w = bedding height.
vec4 rockBed(vec3 wp) {
  float yb = wp.y + bedDip(wp.xz), p = -1e4, lo = -1e4, hi = 1e4, k = 0.;
  for (int i = 0; i < BED_N; i++) {
    float v = BED_Y[i] + BED_U1[i].x * sin(dot(BED_U1[i].yz, wp.xz) + BED_U1[i].w) + BED_U2[i].x * sin(dot(BED_U2[i].yz, wp.xz) + BED_U2[i].w);
    p = BED_LENS[i] > .5 ? p + max(v, 0.) : v;
    if (p > yb) { hi = p; break; }
    lo = p; k = float(i);
  }
  return vec4(k, yb - lo, hi - yb, yb);
}

// Eroded fractal relief for distant faces (derivative-damped fbm after
// I. Quilez). Returns the height gradient; octaves below pixel size fade out.
vec2 reliefGrad(vec2 p, float px, out float hgt, out vec2 gc) {
  vec2 acc = vec2(0.), g = vec2(0.);
  gc = vec2(0.);
  mat2 rot = mat2(1., 0., 0., 1.);
  float amp = 1., f = 1. / 150., h = 0.;
  for (int i = 0; i < 10; i++) {
    float fade = smoothstep(1.5, 4., 1. / (f * px));
    if (fade <= 0.) break;
    vec3 n = vnoised(rot * p * f + float(i) * 19.7);
    vec2 d = (n.yz * 2.) * rot; // gradient back in world axes
    n.x = n.x * 2. - 1.;
    acc += d;
    float w = amp * fade / (1. + .55 * dot(acc, acc));
    g += w * d * f;
    rot = mat2(.8, -.6, .6, .8) * rot;
    h += w * n.x;
    amp *= .5; f *= 2.07;
    if (i == 1) gc = g * 150.;
  }
  hgt = h;
  return g * 150.;
}

// How far the surface is snow lying in a snow shadow, 0..1. Two terms below
// are meant for rock and for ground seen from far off: the light a steep face
// gets from sunlit ground below it, and a flat 2 % of the sun in every shadow
// on snow. Close snow in shadow looks down on more shadow, and has its own
// account of the sunlight around it, so it sets this before calling shade()
// and both terms give way by that much. Everything else leaves it at 0.
float gSnowShadow = 0.;
vec3 shade(Surf s, vec3 V, float sh) {
  float ndl = dot(s.N, uSunDir);
  float lam = clamp(ndl, 0., 1.);
  // Snow scatters light forward and sideways: soften the cosine falloff.
  float dif = mix(lam, mix(lam, sqrt(lam), s.soft), s.snow);
  vec3 sun = uSunCol * dif * sh;
  vec3 amb = (uSkyAmb * (.5 + .5 * s.N.y) + uBounce * (mix(.18, 1., sh) - .18 * gSnowShadow) * (.07 + .93 * pow(clamp(1. - s.N.y, 0., 1.), 1.5))) * s.ao;
  // The sky is not uniform: the half away from the sun is brighter and bluer,
  // which is what models relief inside shadow.
  vec3 fillDir = normalize(vec3(-uSunDir.x, .55, -uSunDir.z));
  amb += uSkyAmb * .75 * (max(dot(s.N, fillDir), 0.) - .46) * s.ao;
  // Light bleeding through snow keeps shadowed edges from going flat.
  amb += s.snow * uSunCol * .02 * (1. - sh - gSnowShadow) * s.ao;
  vec3 col = s.alb * (sun + amb);
  vec3 H = normalize(V + uSunDir);
  float ndh = max(dot(s.N, H), 0.), vdh = max(dot(V, H), 0.);
  float fres = .03 + .97 * pow(clamp(1. - vdh, 0., 1.), 5.);
  float pw = mix(14., 420., s.gloss * s.gloss);
  col += uSunCol * sh * lam * fres * pow(ndh, pw) * (pw + 8.) * .02;
  col += uSunCol * sh * s.spark * 1.6;
  return col;
}
`;
