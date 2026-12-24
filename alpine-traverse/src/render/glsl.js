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
  c *= uExposure;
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
// lit: how much of the air along the view is in sunlight. Air in the shadow
// of the mountains only scatters skylight: darker and distinctly blue, and a
// path has to be nearly all in the sun before it stops looking shaded.
vec3 applyHaze(vec3 col, vec3 wp, vec3 cam, float lit) {
  vec3 v = wp - cam;
  float dist = length(v);
  float h = (cam.y + wp.y) * .5;
  float dens = exp(-max(h + 1040., 0.) / 1300.);
  float t = 1. - exp(-dist * dens / 5500.);
  vec3 d = v / dist;
  lit = clamp(lit, 0., 1.);
  lit *= lit * lit;
  vec3 hz = mix(vec3(.075, .150, .270), hazeColor(d), lit);
  // The longest level paths in sunlit air end in the colour of the sky at the horizon.
  hz = mix(hz, skyBase(vec3(d.x, .02, d.z)), smoothstep(.70, 1., t) * lit * smoothstep(-.16, -.03, d.y));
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

// Layered dark rock. Returns albedo; outputs a normal tilt and a ledge factor.
vec3 rockAlbedo(vec3 wp, float scale, out float crack, out float tread) {
  vec3 q = wp / scale;
  float bed = (q.y + BED_DZ * q.z + BED_DX * q.x + BED_WA * sin(BED_WX * q.x + BED_WZ * q.z)) / BED_T;
  float far = step(5., scale);
  bed += .3 * sin(bed * 1.7) + .35 * (vnoise(q.xz * .8) - .5) + far * 2.2 * (vnoise(q.xz * .23 + 3.) - .5);
  float layer = floor(bed), fr = fract(bed);
  float tone = hash12(vec2(layer, 3.7));
  float n = fbm3(q * vec3(2.2, 6., 2.2));
  vec3 a = mix(vec3(.030, .031, .034), vec3(.084, .082, .084), tone * mix(.6, .25, far) + n * mix(.5, .75, far));
  a = mix(a, vec3(.100, .080, .064), smoothstep(.55, .8, vnoise3(q * .9 + 4.)) * .3); // rusty staining
  float joint = abs(vnoise(vec2(q.x + q.z, layer * 7.3) * 1.6) - .5);
  crack = max(smoothstep(.07, .0, abs(fr - .5)), smoothstep(.02, .0, joint) * .8);
  tread = smoothstep(.5, .1, fr);
  return a * (1. - mix(.65, .2, far) * crack);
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
