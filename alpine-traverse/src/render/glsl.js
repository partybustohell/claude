// Shared GLSL: hashing/noise, sky, sun shadows, haze and surface shading.
import { BED } from '../sim/terrain.js';

const f = (v) => (Number.isInteger(v) ? v.toFixed(1) : String(v));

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

// Hash functions after Dave Hoskins, "Hash without Sine" (MIT).
float hash12(vec2 p) { vec3 p3 = fract(vec3(p.xyx) * .1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
float hash13(vec3 p3) { p3 = fract(p3 * .1031); p3 += dot(p3, p3.zyx + 31.32); return fract((p3.x + p3.y) * p3.z); }
vec2 hash22(vec2 p) { vec3 p3 = fract(vec3(p.xyx) * vec3(.1031, .1030, .0973)); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.xx + p3.yz) * p3.zy); }

// Exposure, filmic curve (ACES fit by K. Narkowicz, public domain) and sRGB.
vec3 finish(vec3 c) {
  c *= uExposure;
  c = clamp((c * (2.51 * c + .03)) / (c * (2.43 * c + .59) + .14), 0., 1.);
  float l = dot(c, vec3(.2126, .7152, .0722));
  c = mix(vec3(l), c, 1.10);
  // Lens falloff toward the corners.
  vec2 q = (gl_FragCoord.xy / uRes - .5) * vec2(1., uRes.y / uRes.x) * 2.;
  c *= 1. - .30 * smoothstep(.45, 1.25, length(q));
  c = pow(max(c, 0.), vec3(1. / 2.2));
  return c + (hash12(gl_FragCoord.xy) - .5) / 255.;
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
vec3 skyBase(vec3 d) {
  float y = max(d.y, 0.);
  vec3 zen = vec3(0.066, 0.102, 0.172);
  vec3 mid = vec3(0.150, 0.255, 0.480);
  vec3 hor = vec3(0.780, 0.900, 0.950);
  vec3 c = mix(mid, zen, smoothstep(0., .62, y));
  c = mix(c, hor, pow(1. - y, 7.));
  vec2 sh = normalize(uSunDir.xz);
  float toward = dot(normalize(d.xz + 1e-5), sh);
  // Toward the sun the sky is paler and greyer.
  float l = dot(c, vec3(.3, .5, .2));
  c = mix(c, vec3(l) * vec3(1.04, 1., .97) * 1.25, .20 * (toward * .5 + .5));
  vec3 warm = mix(vec3(0.86, 0.70, 0.58), vec3(1.15, 0.86, 0.58), toward * .5 + .5);
  c = mix(c, warm, .55 * pow(1. - y, 20.));
  return c;
}
vec3 skyColor(vec3 d) {
  vec3 c = skyBase(d);
  float sd = max(dot(d, uSunDir), 0.);
  c += vec3(1., .78, .5) * (.05 * pow(sd, 8.) + .35 * pow(sd, 90.) + 2.5 * pow(sd, 1200.));
  c += vec3(1., .95, .85) * 60. * smoothstep(.99990, .99996, sd);
  return c;
}
// Haze toward a view direction: tinted by the sky near the horizon.
vec3 hazeColor(vec3 d) {
  vec3 hd = normalize(vec3(d.x, max(d.y, 0.) * .35 + .03, d.z));
  return skyBase(hd) * vec3(.94, .97, 1.02);
}
// lit: how much of the air along the view is in sunlight. Air in the shadow
// of the mountains only scatters skylight and stays dark.
vec3 applyHaze(vec3 col, vec3 wp, vec3 cam, float lit) {
  vec3 v = wp - cam;
  float dist = length(v);
  float h = (cam.y + wp.y) * .5;
  float dens = exp(-max(h + 1040., 0.) / 1300.);
  float t = 1. - exp(-dist * dens / 4300.);
  vec3 d = v / dist;
  vec3 hz = hazeColor(d);
  // Low sun lights the haze from behind the viewer's right.
  hz += vec3(.30, .20, .10) * pow(max(dot(d, uSunDir), 0.), 3.) + vec3(.08, .06, .04);
  hz = mix(vec3(.125, .205, .335), hz, lit);
  return mix(col, hz, t);
}
vec3 applyHaze(vec3 col, vec3 wp, vec3 cam) { return applyHaze(col, wp, cam, 1.); }

// ------------------------------------------------------------ shadows
float pcf(highp sampler2DShadow map, vec3 sc, float texel) {
  float s = 0.;
  s += texture(map, vec3(sc.xy + vec2(-.5, -.5) * texel, sc.z));
  s += texture(map, vec3(sc.xy + vec2(.5, -.5) * texel, sc.z));
  s += texture(map, vec3(sc.xy + vec2(-.5, .5) * texel, sc.z));
  s += texture(map, vec3(sc.xy + vec2(.5, .5) * texel, sc.z));
  s += texture(map, vec3(sc.xy + vec2(0., -1.3) * texel, sc.z));
  s += texture(map, vec3(sc.xy + vec2(0., 1.3) * texel, sc.z));
  s += texture(map, vec3(sc.xy + vec2(-1.3, 0.) * texel, sc.z));
  s += texture(map, vec3(sc.xy + vec2(1.3, 0.) * texel, sc.z));
  return s * .125;
}
// 1 = lit. bias in metres along the light.
float sunShadow(vec3 wp, float biasNear, float biasFar) {
  if (uShInfo.w < .5) return 1.;
  vec4 a = uShNearM * vec4(wp, 1.);
  vec3 sn = a.xyz * .5 + .5;
  vec2 e = abs(a.xy);
  float edge = max(e.x, e.y);
  float sFar = 1.;
  vec4 b = uShFarM * vec4(wp, 1.);
  vec3 sf = b.xyz * .5 + .5;
  if (all(lessThan(abs(b.xyz), vec3(.995)))) sFar = pcf(uShFar, vec3(sf.xy, sf.z - biasFar), uShInfo.y);
  if (edge < 1. && abs(a.z) < 1.) {
    float sNear = pcf(uShNear, vec3(sn.xy, sn.z - biasNear), uShInfo.x);
    return mix(sNear, sFar, smoothstep(.86, .99, edge));
  }
  return sFar;
}
`;

export const SURFACE = /* glsl */ `
const float BED_T = ${f(BED.t)}, BED_DZ = ${f(BED.dz)}, BED_DX = ${f(BED.dx)}, BED_WA = ${f(BED.wa)}, BED_WX = ${f(BED.wx)}, BED_WZ = ${f(BED.wz)};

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

// Bedded rock, mirroring the rock geometry in sim/terrain.js (BED): beds of
// varying thickness cut into bricks by joints across x and across z.
const float BED_A1 = ${f(BED.a1)}, BED_F1 = ${f(BED.f1)}, BED_A2 = ${f(BED.a2)}, BED_F2 = ${f(BED.f2)}, BED_WM = ${f(BED.wm)}, BED_MX = ${f(BED.mx)};
const vec4 BED_JA = vec4(${BED.ja.map(f).join(', ')}), BED_JB = vec4(${BED.jb.map(f).join(', ')}), BED_JJ = vec4(${BED.jj.map(f).join(', ')});

// Place of a point in the bedding: x = bed index, y = metres above the bed's
// lower plane, z = metres below its upper plane.
vec3 rockBed(vec3 wp) {
  float q = (wp.y + BED_DZ * wp.z + BED_DX * wp.x + BED_WA * sin(BED_WX * wp.x + BED_WZ * wp.z)) / BED_T;
  float w = q + BED_A1 * sin(BED_F1 * q) + BED_A2 * sin(BED_F2 * q + 1.);
  float th = BED_T / (1. + BED_A1 * BED_F1 * cos(BED_F1 * q) + BED_A2 * BED_F2 * cos(BED_F2 * q + 1.));
  float j = floor(w);
  return vec3(j, (w - j) * th, (j + 1. - w) * th);
}
// Nearest joint of one set (0 across x, 1 across z) in bed j at coordinate c,
// for joints spaced w apart: x = signed distance in metres, y = its index.
vec2 rockJointW(float c, float w, float j, float set) {
  float g = c / w, n = floor(g);
  float ph = BED_JJ.z * j + BED_JJ.w * set;
  float b0 = n + BED_JJ.x * sin(BED_JJ.y * n + ph), b1 = n + 1. + BED_JJ.x * sin(BED_JJ.y * (n + 1.) + ph);
  return g - b0 < b1 - g ? vec2((g - b0) * w, n) : vec2((g - b1) * w, n + 1.);
}
vec2 rockJoint(float c, float j, float set) {
  vec4 P = set < .5 ? BED_JA : BED_JB;
  return rockJointW(c, P.x + P.y * sin(P.z * j + P.w), j, set);
}

// Procedural tone of the bedded rock without the scans: albedo, a crack mask
// along the bed planes and the position within the bed (1 at its base).
vec3 rockAlbedo(vec3 wp, float scale, out float crack, out float tread) {
  vec3 q = wp / scale;
  vec3 bd = rockBed(q);
  float tone = hash12(vec2(bd.x, 3.7));
  float n = fbm3(q * vec3(2.2, 6., 2.2));
  vec3 a = vec3(.26, .205, .155) * (.55 + .3 * tone + .5 * n);
  a = mix(a, a * vec3(1.25, .92, .72), smoothstep(.55, .8, vnoise3(q * .9 + 4.)) * .5); // rusty staining
  crack = 1. - smoothstep(.004, .012, min(bd.y, bd.z));
  tread = bd.z / (bd.y + bd.z);
  return a * (1. - .65 * crack);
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

vec3 shade(Surf s, vec3 V, float sh) {
  float ndl = dot(s.N, uSunDir);
  float lam = clamp(ndl, 0., 1.);
  // Snow scatters light forward and sideways: soften the cosine falloff.
  float dif = mix(lam, mix(lam, sqrt(lam), s.soft), s.snow);
  vec3 sun = uSunCol * dif * sh;
  vec3 amb = (uSkyAmb * (.5 + .5 * s.N.y) + uBounce * mix(.18, 1., sh) * (.07 + .93 * pow(1. - max(s.N.y, 0.), 1.5))) * s.ao;
  // The sky is not uniform: the half away from the sun is brighter and bluer,
  // which is what models relief inside shadow.
  vec3 fillDir = normalize(vec3(-uSunDir.x, .55, -uSunDir.z));
  amb += uSkyAmb * .75 * (max(dot(s.N, fillDir), 0.) - .46) * s.ao;
  // Light bleeding through snow keeps shadowed edges from going flat.
  amb += s.snow * uSunCol * .02 * (1. - sh) * s.ao;
  vec3 col = s.alb * (sun + amb);
  vec3 H = normalize(V + uSunDir);
  float ndh = max(dot(s.N, H), 0.), vdh = max(dot(V, H), 0.);
  float fres = .03 + .97 * pow(1. - vdh, 5.);
  float pw = mix(14., 420., s.gloss * s.gloss);
  col += uSunCol * sh * lam * fres * pow(ndh, pw) * (pw + 8.) * .02;
  col += uSunCol * sh * s.spark * 1.6;
  return col;
}
`;
