// Terrain rendering.
//  - Clip levels 0..4: player-centred grids (1, 2, 4, 8, 16 cm cells) displaced on
//    the GPU from the baked height lattice plus the snow imprint texture. Each
//    level morphs to the next at its edge, so there are no cracks.
//  - Static rings 5..14: CPU-built nested grids out to ~20 km with baked
//    long-range sun visibility.
import * as THREE from 'three';
import { NEAR, macroHeight, demWeight, getDem, lastRelief } from '../sim/terrain.js';
import { IMP } from '../sim/imprints.js';
import { COMMON, SURFACE } from './glsl.js';

export const CLIP_LEVELS = 5;

const VERT_HEAD = /* glsl */ `
uniform highp sampler2D uHeight;
uniform highp sampler2D uImprint;
uniform vec4 uNearRect;   // x0, z0, cell, -
uniform vec2 uNearSize;   // lattice points
uniform vec4 uImpRect;    // x0, z0, 1/width, 1/depth
uniform vec4 uLevel;      // centre x, centre z, cell, level index
uniform float uHalf;
uniform vec4 uInner;      // bounds of the next finer level
varying vec3 vWorld;

float baseH(vec2 w) {
  vec2 g = clamp((w - uNearRect.xy) / uNearRect.z, vec2(0.), uNearSize - 1.001);
  vec2 i = floor(g), f = g - i;
  ivec2 ii = ivec2(i);
  float a = texelFetch(uHeight, ii, 0).r, b = texelFetch(uHeight, ii + ivec2(1, 0), 0).r;
  float c = texelFetch(uHeight, ii + ivec2(0, 1), 0).r, d = texelFetch(uHeight, ii + ivec2(1, 1), 0).r;
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}
float levelH(vec2 w, float lod) {
  float h = baseH(w);
  if (lod < 4.5) {
    vec2 uv = (w - uImpRect.xy) * uImpRect.zw;
    if (all(greaterThan(uv, vec2(.002))) && all(lessThan(uv, vec2(.998)))) h += textureLod(uImprint, uv, lod).r;
  }
  return h;
}
vec3 clipPosition() {
  vec2 g = position.xz;
  vec2 w = uLevel.xy + g * uLevel.z;
  float m = smoothstep(.78, .94, max(abs(g.x), abs(g.y)) / uHalf);
  float h = levelH(w, uLevel.w);
  if (m > 0.) {
    vec2 odd = mod(g, 2.);
    vec2 o = odd * uLevel.z;
    float hc = odd.x + odd.y > .5
      ? .5 * (levelH(w - o, uLevel.w + 1.) + levelH(w + o, uLevel.w + 1.))
      : levelH(w, uLevel.w + 1.);
    h = mix(h, hc, m);
  }
  return vec3(w.x, h, w.y);
}
bool insideInner(vec2 w, float pad) {
  return all(greaterThan(w, uInner.xy + pad)) && all(lessThan(w, uInner.zw - pad));
}
`;

const VERT_CLIP = /* glsl */ `
${VERT_HEAD}
void main() {
  vec3 wp = clipPosition();
  vWorld = wp;
  gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.);
  if (insideInner(wp.xz, uLevel.z * 1.6)) gl_Position = vec4(2., 2., 2., 1.);
}
`;

const VERT_STATIC = /* glsl */ `
attribute vec2 aAux;
varying vec3 vWorld;
varying vec3 vNormal;
varying vec2 vAux;
void main() {
  vWorld = position;
  vNormal = normal;
  vAux = aAux;
  gl_Position = projectionMatrix * viewMatrix * vec4(position, 1.);
}
`;

const FRAG_DEPTH = /* glsl */ `
uniform vec4 uInner;
varying vec3 vWorld;
void main() {
  if (all(greaterThan(vWorld.xz, uInner.xy + .01)) && all(lessThan(vWorld.xz, uInner.zw - .01))) discard;
  gl_FragColor = vec4(1.);
}
`;

const FRAG = /* glsl */ `
${COMMON}
${SURFACE}
uniform vec4 uInner;
uniform float uPx;        // radians per pixel
uniform float uFade;
varying vec3 vWorld;
#ifdef NEARTEX
uniform sampler2D uSlope;
uniform highp sampler2D uImprint;
uniform vec4 uNearRect;
uniform vec2 uNearSize;
uniform vec4 uImpRect;
#else
varying vec3 vNormal;
varying vec2 vAux;
uniform sampler2D uDemSlopeI;
uniform sampler2D uDemSlopeO;
uniform sampler2D uDemMapI;
uniform sampler2D uDemMapO;
uniform vec4 uDemI;       // x0, z0, 1/extent, half texel
uniform vec4 uDemO;
#endif
uniform sampler2D uSnowD;
#ifdef NEARTEX
// Sun glints off single crystal faces. Each is a point anchored in the snow,
// drawn about a pixel wide, and lit only while its face mirrors the sun to
// the eye, so turning the head leaves them in place and a step fades them over.
float snowGlint(vec2 p, vec3 N, vec3 H, float px) {
  float lod = max(log2(px / .0035), 0.);
  float l0 = floor(lod), fr = lod - l0, g = 0.;
  float rad = max(px * .62, .0011);
  for (int k = 0; k < 2; k++) {
    float cell = .014 * exp2(l0 + float(k));
    vec2 q = p / cell + float(k) * 37.;
    vec2 id = floor(q);
    vec2 r = hash22(id), t = hash22(id + 71.3);
    vec2 d = (q - id - .3 - .4 * r) * cell;
    vec3 fn = normalize(N + vec3(t.x - .5, 0., t.y - .5) * 2.2);
    float w = k == 0 ? 1. - fr : fr;
    g += w * exp(-dot(d, d) / (rad * rad)) * smoothstep(.9925, .9990, dot(fn, H));
  }
  return g;
}
#endif
uniform sampler2D uCrustD;
uniform sampler2D uCrustN;
uniform sampler2D uRockD;
uniform sampler2D uRockN;
uniform sampler2D uRock2D;
uniform sampler2D uRock2N;
uniform sampler2D uSnowN;

// ---- near rock: the buttress beside the start and the outcrop on the crest
// The baked rock value is 1 on bare rock and about 0.7 where snow lies on rock
// (ROCK_SNOW in sim/terrain.js). The scans are projected along the axes; the
// bed planes and joints of the buttress are the ones its geometry is built on.
#ifdef NEARTEX
vec3 nrTex(sampler2D t, vec2 ux, vec2 uy, vec2 uz, vec3 bw) { return texture(t, ux).rgb * bw.x + texture(t, uy).rgb * bw.y + texture(t, uz).rgb * bw.z; }
vec3 nrNor(sampler2D t, vec2 ux, vec2 uy, vec2 uz, vec3 bw) {
  vec2 tx = texture(t, ux).xy * 2. - 1., ty = texture(t, uy).xy * 2. - 1., tz = texture(t, uz).xy * 2. - 1.;
  return vec3(0., tx.y, tx.x) * bw.x + vec3(ty.x, 0., ty.y) * bw.y + vec3(tz.x, tz.y, 0.) * bw.z;
}
// A crack of half-width w seen at pixel size px; fades when thinner than a pixel.
float nrLine(float d, float w, float px) { return (1. - smoothstep(w, w + px, abs(d))) * clamp(3. * w / px, 0., 1.); }

// Returns the rock albedo; Nr = shading normal, rk = how much of the pixel is
// bare rock (the rest is snow or frost), crack = occlusion in cracks.
vec3 nearRock(vec3 wp, vec3 N, float rockAmt, float px, out vec3 Nr, out float rk, out float crack) {
  float bare = smoothstep(.715, .745, rockAmt);
  Nr = N; rk = 0.; crack = 0.;
  if (bare <= 0.) return vec3(0.);
  const vec3 LW = vec3(.3, .5, .2);
  vec3 bw = abs(N); bw *= bw; bw *= bw; bw /= bw.x + bw.y + bw.z;
  float wall = 1. - smoothstep(.72, .93, N.y);
  float fNear = smoothstep(.30, .03, px), fMid = smoothstep(1.2, .12, px), fFine = smoothstep(.02, .004, px);
  vec3 alb, dN;
  float frost;
  if (wp.z > -12.) {
    // Buttress: bedded grey-brown rock; the strata of the scan follow the dip.
    vec3 bd = rockBed(vec3(wp.x, wp.y - .025 * smoothstep(.5, .9, N.y), wp.z));
    float j = bd.x, yb = wp.y + BED_DZ * wp.z + BED_DX * wp.x + BED_WA * sin(BED_WX * wp.x + BED_WZ * wp.z);
    vec2 jA = rockJoint(wp.x, j, 0.), jB = rockJoint(wp.z, j, 1.), jM = rockJointW(wp.x - BED_MX, BED_WM, 50., 0.);
    float o0 = .35 + .65 * hash12(vec2(j, 7.3)), o1 = .35 + .65 * hash12(vec2(j + 1., 7.3)); // how open each bed plane is
    float sA = 1. - smoothstep(.6, .9, abs(N.x)), sB = 1. - smoothstep(.6, .9, abs(N.z));
    float wx = bw.x / (bw.x + bw.z + 1e-4); // 1 on the faces toward and away from the track
    float hc = mix(wp.x, wp.z, wx);        // coordinate along the face
    const float WL = .0035;
    float cBed = max(nrLine(bd.y, WL * (1. + 1.5 * o0), px) * o0, nrLine(bd.z, WL * (1. + 1.5 * o1), px) * o1) * wall;
    float cA = nrLine(jA.x, WL, px) * (.3 + .7 * hash12(vec2(jA.y, j))) * sA;
    float cB = nrLine(jB.x, WL, px) * (.3 + .7 * hash12(vec2(jB.y, j + 40.))) * sB;
    float cM = nrLine(jM.x, WL * 1.8, px) * sA;
    // Thinner beds inside the thick ones: one to three parting planes each.
    float bT = bd.y + bd.z, nS = 1. + floor(3. * hash12(vec2(j, 5.7)));
    float fs = bd.y / bT * (nS + 1.), ks = floor(fs + .5);
    float ds = (fs - ks) * bT / (nS + 1.);
    float os = step(.5, ks) * step(ks, nS + .5) * (.25 + .6 * hash12(vec2(j * 7. + ks, 2.9)));
    float cSub = nrLine(ds, WL * .8, px) * os * wall;
    crack = max(max(max(cBed, cSub), cM), max(cA, cB));
    // Weathered edges: a bed rounds off toward the plane above it and is
    // undercut above the plane below; faces fall away into the joints.
    float bt = 1. - smoothstep(0., .04, bd.z), bb = 1. - smoothstep(0., .06, bd.y);
    float ba = 1. - smoothstep(0., .03, abs(jA.x)), bz = 1. - smoothstep(0., .03, abs(jB.x));
    vec3 bev = vec3(-sign(jA.x) * ba * ba * .5 * sA, (bt * bt * .6 * o1 - bb * bb * .7 * o0) * wall, -sign(jB.x) * bz * bz * .5 * sB);
    float bs = 1. - smoothstep(0., .03, abs(ds));
    bev.y -= sign(ds) * bs * bs * .45 * os * wall;
    // Thin laminae inside the beds.
    vec3 l1 = vnoised(vec2(hc * 1.7, yb * 46.)), l2 = vnoised(vec2(hc * 4.3 + 9., yb * 110.));
    float lam = mix(.5, l1.x * .65 + l2.x * .35, fFine);
    bev.y -= (l1.z * .22 + l2.z * .16) * fFine * wall;

    const float S1 = 1. / 2.9, S2 = 1. / .93;
    vec2 ux = vec2(wp.z, -yb), uz = vec2(wp.x, -yb), uy = vec2(wp.x, -wp.z);
    vec3 cD = mix(texture(uRockD, uz * S1).rgb, texture(uRockD, ux * S1).rgb, wx);
    // The second scan is squeezed so that its fractures run along the beds.
    vec2 fx = ux * vec2(.45, 1.) * S2, fz = uz * vec2(.45, 1.) * S2;
    vec3 fD = nrTex(uRock2D, fx, uy * S2, fz, bw);
    float lumC = dot(cD, LW) / .115, lumF = dot(fD, LW) / .0695;
    vec2 tcx = texture(uRockN, ux * S1).xy * 2. - 1., tcz = texture(uRockN, uz * S1).xy * 2. - 1.;
    vec3 dC = (vec3(0., tcx.y, tcx.x) * wx + vec3(tcz.x, tcz.y, 0.) * (1. - wx)) * (1. - bw.y);
    dN = dC * 1.6 * fMid + nrNor(uRock2N, fx, uy * S2, fz, bw) * .8 * fNear + bev * fMid;
    // Tone: every bed and every brick its own, then the scans and the laminae.
    float cellA = jA.y - step(jA.x, 0.), cellB = jB.y - step(jB.x, 0.);
    float brick = mix(hash12(vec2(cellA, j + 17.)), hash12(vec2(cellB, j)), wx);
    float tone = (.66 + .36 * hash12(vec2(j, 3.7)) + .2 * brick + .16 * hash12(vec2(j * 7. + floor(fs), 3.1))) * mix(1., lumC, .85 * (1. - bw.y)) * mix(1., lumF, .4) * (.66 + .68 * lam);
    tone *= (1. - .4 * bb * o0 * wall) * (1. + .3 * bt * o1 * wall);
    vec3 tint = mix(vec3(1.), cD / (max(dot(cD, LW), .01) * vec3(1.86, .78, .26)), .3);
    alb = vec3(.33, .245, .18) * tint * clamp(tone, .2, 2.4);
    // Pale streaks down the faces, rusty staining in patches.
    float streak = smoothstep(.6, .85, vnoise(vec2(hc * 11., yb * .45 + 3.))) * smoothstep(.3, .6, vnoise(vec2(hc * 1.3 + 7., yb * .25))) * wall;
    alb = mix(alb, vec3(.40, .385, .37) * clamp(tone, .6, 1.4), .6 * streak);
    alb *= mix(vec3(1.), vec3(1.22, .93, .74), .5 * smoothstep(.5, .75, vnoise3(wp * .8 + 4.)));
    // Frost: a thin line on top of some bed planes, hoar in the laminae, rime
    // on rock that faces the sky.
    float fl = (1. - smoothstep(0., .02 + .03 * hash12(vec2(j, 1.3)), bd.y)) * wall * step(.5, hash12(vec2(j, 9.1)))
      * smoothstep(.42, .62, vnoise(vec2(hc * 2.6 + j * 3.1, j * 1.7)));
    float fd = smoothstep(.55, .9, lam) * smoothstep(.35, .75, vnoise3(wp * 1.7 + 11.)) * fFine * wall;
    float ft = smoothstep(.55, .82, N.y) * smoothstep(.25, .55, vnoise(wp.xz * 6.) + .15);
    frost = max(max(fl * .85, fd * .3), ft);
  } else {
    // Outcrop: dark massive rock, broken along the seams of the scan.
    const float S1 = 1. / 1.7, S2 = 1. / .55;
    vec2 ux = vec2(wp.z, -wp.y), uz = vec2(wp.x, -wp.y), uy = vec2(wp.x, -wp.z);
    vec3 cD = nrTex(uRock2D, ux * S1, uy * S1, uz * S1, bw), fD = nrTex(uRock2D, ux * S2 + .37, uy * S2 + .37, uz * S2 + .37, bw);
    float lum1 = dot(cD, LW) / .0695, lum2 = dot(fD, LW) / .0695;
    dN = nrNor(uRock2N, ux * S1, uy * S1, uz * S1, bw) * 1.6 * fMid + nrNor(uRock2N, ux * S2 + .37, uy * S2 + .37, uz * S2 + .37, bw) * .8 * fNear;
    alb = vec3(.078, .066, .057) * clamp(mix(1., lum1, .8) * mix(1., lum2, .5), .3, 2.2);
    crack = smoothstep(.75, .35, lum1) * .6;
    // Snow packed onto anything that faces the sky and into the seams.
    frost = max(smoothstep(.50, .80, N.y) * smoothstep(.2, .5, vnoise(wp.xz * 7.) + .2),
                smoothstep(.62, .8, vnoise3(wp * vec3(3., 6., 3.))) * smoothstep(.15, .5, N.y));
  }
  Nr = normalize(N + dN);
  rk = bare * (1. - frost);
  return alb * (1. - .7 * crack);
}
#endif

void main() {
  if (all(greaterThan(vWorld.xz, uInner.xy + uInner.w * 0. + .004)) && all(lessThan(vWorld.xz, uInner.zw - .004))) discard;
  vec3 wp = vWorld;
  vec3 toCam = cameraPosition - wp;
  float dist = length(toCam);
  vec3 V = toCam / dist;
  float px = dist * uPx; // world size of a pixel
  Surf s;
  s.soft = .62;
  float sh = 1., hazeLit = 1.;

#ifdef NEARTEX
  vec2 nuv = ((wp.xz - uNearRect.xy) / uNearRect.z + .5) / uNearSize;
  vec4 sl = texture(uSlope, nuv);
  vec2 slope = sl.xy;
  float rockAmt = sl.z;
  float ih = 0., im = 0., cav = 1., trench = 0.;
  vec2 islope = vec2(0.);
  vec2 iuv = (wp.xz - uImpRect.xy) * uImpRect.zw;
  if (all(greaterThan(iuv, vec2(.003))) && all(lessThan(iuv, vec2(.997)))) {
    float lod = clamp(log2(px / .01) + .3, 0., 7.);
    float e = .01 * exp2(lod);
    vec2 ex = vec2(e * uImpRect.z, 0.), ez = vec2(0., e * uImpRect.w);
    vec2 c = textureLod(uImprint, iuv, lod).rg;
    ih = c.r; im = c.g;
    float hx = textureLod(uImprint, iuv + ex, lod).r - textureLod(uImprint, iuv - ex, lod).r;
    float hz = textureLod(uImprint, iuv + ez, lod).r - textureLod(uImprint, iuv - ez, lod).r;
    islope = vec2(hx, hz) / (2. * e);
    slope += islope;
    float wide = textureLod(uImprint, iuv, lod + 3.2).r;
    cav = clamp(1. + (ih - wide) * 5.5, .5, 1.12);
    // How far this point sits below the snow for half a metre around: the
    // trench as a whole, not just the print it is in.
    trench = clamp((textureLod(uImprint, iuv, 6.).r - min(ih, wide)) * 5., 0., 1.);
  }
  vec2 p = wp.xz;
  float snowHere = 1. - rockAmt;
  vec2 mslope = slope; // the modelled surface, before shading detail
  float nearK = smoothstep(14., 4., dist), nearK2 = smoothstep(34., 9., dist);
  // Pressed snow: the floors of prints and of the trodden line are smooth.
  float comp = im * smoothstep(-.012, -.05, ih) * (1. - smoothstep(.25, .9, length(islope)));
  float rough = 1. - .6 * comp;
  // Every layer of relief is gone before its wavelength shrinks to two pixels,
  // so nothing is left to shimmer further out.
#define BAND(L) smoothstep((L) * .42, (L) * .15, px)
  float fRip = BAND(.029);
  // Wind ripples on untouched snow, clumps where it is churned, grain up close.
  vec2 micro = vec2(0.);
  vec2 wr = vec2(dot(p, vec2(.8, -.6)), dot(p, vec2(.6, .8)));
  vec3 r2 = vnoised(wr * vec2(2.1, 9.) + 11.);
  vec2 g2 = r2.yz * vec2(2.1, 9.);
  micro += vec2(.8 * g2.x + .6 * g2.y, -.6 * g2.x + .8 * g2.y) * .030 * BAND(.11) * (1. - im);
  // Soft lumps a hand across, the texture of wind-packed snow.
  vec3 lu = vnoised(p * 11.5 + r2.x * 1.5 + 23.);
  micro += lu.yz * 11.5 * .040 * BAND(.087) * (1. - .6 * im);
  // The ripples lie in patches between smoother crust.
  vec3 r1 = vnoised(wr * vec2(7., 34.) + 3.1);
  vec2 g1 = r1.yz * vec2(7., 34.);
  micro += vec2(.8 * g1.x + .6 * g1.y, -.6 * g1.x + .8 * g1.y) * (.0040 + .0065 * smoothstep(.3, .62, r2.x)) * fRip * (1. - im);
  // Wind crust: shallow plates a few centimetres across.
  vec3 cr = vnoised(p * 23. + r1.x * 2.);
  micro += cr.yz * 23. * .0042 * BAND(.043);
  vec3 cr2 = vnoised(p * 61. + 4.);
  micro += cr2.yz * 61. * .0016 * BAND(.016);
  vec3 c1 = vnoised(p * 46. + 7.);
  micro += c1.yz * 46. * .0045 * im * BAND(.022);
  vec3 c2 = vnoised(p * 120. + 2.);
  micro += c2.yz * 120. * .0012 * (im * .8 + .2) * BAND(.0083);
  vec3 gr = vnoised(p * 170.);
  micro += gr.yz * 170. * .00050 * BAND(.0059);
  // Scanned snow: granular wind crust on open snow, trampled snow in the track.
  vec2 qa = vec2(p.x, -p.y) / 1.9, qb = vec2(dot(p, vec2(.8, .6)), -dot(p, vec2(-.6, .8))) / .47, qt = vec2(p.x, -p.y) / 1.7;
  vec3 ta = texture(uSnowN, qa).xyz * 2. - 1., tb = texture(uSnowN, qb).xyz * 2. - 1., tt = texture(uCrustN, qt).xyz * 2. - 1.;
  vec2 gb = -tb.xy / max(tb.z, .3);
  float fFine = smoothstep(.0036, .0012, px);
  vec2 texS = -(ta.xy / max(ta.z, .3)) * 1.15 * smoothstep(.024, .006, px) * (1. - im) + vec2(.8 * gb.x - .6 * gb.y, .6 * gb.x + .8 * gb.y) * (1. - .5 * im) * fFine;
  texS += -(tt.xy / max(tt.z, .3)) * 1.9 * im;
  slope += (micro * .45 + texS) * snowHere * rough;
  vec3 N = normalize(vec3(-slope.x, 1., -slope.y));
  float texA = mix(dot(texture(uSnowD, qa).rgb, vec3(.333)) / .39, dot(texture(uCrustD, qt).rgb, vec3(.333)) / .485, im);
  // The finest layer of the scan carries the grain itself: pits between
  // crystals are darker. It is only resolved within a couple of metres.
  float grainA = dot(texture(uSnowD, qb).rgb, vec3(.333)) / .39;

  // Scoured layering that follows the surface contours.
  float lay = sin((wp.y + .012 * r2.x) * 260.);
  vec3 snowAlb = mix(vec3(.900, .915, .940), vec3(.936, .915, .884), nearK2);
  snowAlb *= 1. - .028 * smoothstep(.55, 1., lay) * fRip * (1. - im);
  // Wind-packed snow is not one tone: hard scoured streaks are a little
  // greyer and glossier than the soft snow lying between them.
  float pack = .5 + (.5 * (r2.x + lu.x) - .5) * BAND(.087);
  snowAlb *= 1. + .14 * (pack - .5) * (1. - im);
  snowAlb = mix(snowAlb, vec3(.800, .850, .915), im * .55);
  snowAlb *= mix(1., clamp(texA, .7, 1.2), .3 + .2 * nearK);
  snowAlb *= mix(1., clamp(grainA, .6, 1.25), .5 * fFine);
  float deep = smoothstep(-.07, -.19, ih) * im;
  s.gloss = mix(.2, .62, deep) + .12 * im + .22 * comp + .14 * (.5 - pack) * (1. - im);
  s.snow = 1.;
  s.spark = snowGlint(p, N, normalize(V + uSunDir), px) * smoothstep(7., 2.5, dist) * smoothstep(.012, .006, px) * (1. - .5 * max(deep, comp)) * 1.6;
  // Snow walls light each other, so a hollow loses far less light than it
  // loses sky.
  float occ = cav * sl.w * (1. - .6 * trench);
  s.ao = occ / (1. - .6 * (1. - min(occ, 1.)));
  s.alb = snowAlb;
  if (rockAmt > .01) {
    vec3 Nr;
    float rk, crack;
    vec3 ra = nearRock(wp, N, rockAmt, px, Nr, rk, crack);
    s.alb = mix(s.alb, ra, rk);
    s.N = normalize(mix(N, Nr, rk));
    s.gloss = mix(s.gloss, .12, rk);
    s.snow = 1. - rk;
    s.spark *= 1. - rk;
    // The baked occlusion is measured for the snow at the foot of a wall; the
    // face itself stands open to the sky on its own side and to the sunlit snow
    // and rock beyond, which the ambient term for the ground does not count.
    s.ao = mix(s.ao, mix(s.ao, 1., .45) * (wp.z > -12. ? 1.8 : 3.6) * (1. - .5 * crack), rk);
  } else {
    s.N = N;
  }
  // The modelled surface decides what is in shadow; the shading detail only
  // turns the light down smoothly. (Testing the detailed normal instead flips
  // single pixels in and out of shadow all along a grazing slope.)
  vec3 Nm = normalize(vec3(-mslope.x, 1., -mslope.y));
  float ndl = dot(s.N, uSunDir), ndlM = dot(Nm, uSunDir);
  sh = ndl > -.05 || ndlM > -.10 ? sunShadow(wp + s.N * .004, uShBias.x, uShBias.y) : 0.;
  sh *= mix(step(-.05, ndl), smoothstep(-.10, .02, ndlM), s.snow);

  // ---- light inside the snow
  // What survives several bounces between snow walls is blue-green, and so is
  // the crushed, glazed ice on the floor of a deep print. Direct sun on either
  // comes straight back white.
  float hol = clamp((1. - cav * (1. - .5 * trench)) * 2.2, 0., 1.);
  vec3 albSnow = s.alb;
  s.alb *= mix(vec3(1.), vec3(.80, .94, 1.05), hol * s.snow * (1. - .7 * sh));
  s.alb *= mix(vec3(1.), vec3(.56, .77, .84), deep * (.22 + .3 * c1.x) * s.snow * (1. - sh) * (1. - sh));
  vec3 sub = vec3(0.); // share of the sun that reaches this point under the surface
  float around = 0.;   // share of the snow within half a metre that is in the sun
  vec4 lp = uShNearM * vec4(wp + Nm * .004, 1.);
  float fSub = s.snow * smoothstep(.06, .02, px) * smoothstep(.97, .82, max(abs(lp.x), abs(lp.y))) * step(abs(lp.z), 1.) * step(.5, uShInfo.w);
  if (fSub > 0.) {
    vec3 sc = lp.xyz * .5 + .5;
    float zPerM = .5 * length(vec3(uShNearM[0][2], uShNearM[1][2], uShNearM[2][2]));
    vec3 Tm = normalize(vec3(1., mslope.x, 0.)), Bm = cross(Nm, Tm);
    vec3 dT = (uShNearM * vec4(Tm, 0.)).xyz * .5, dB = (uShNearM * vec4(Bm, 0.)).xyz * .5;
    sc.z += .006 * zPerM; // off the surface, so a slope facing away from the sun does not count as lit
    // Sideways: sunlit snow within a few fingers' width bleeds into a shadow.
    // The samples wind outwards from 1 cm to 5.5 cm; any wider and the
    // falloff shows a step per sample. Red stays closest to where it went in,
    // so the near ones are the warm ones.
    for (int k = 0; k < 11; k++) {
      float u = (float(k) + .5) / 11.;
      float a = float(k) * 2.39996 + .3;
      float lit = texture(uShNear, sc + (dT * cos(a) + dB * sin(a)) * (.010 + .045 * u));
      sub += mix(vec3(1.16, 1., .88), vec3(.84, 1., 1.12), u) * lit;
    }
    sub /= 11.;
    // Further out, up to half a metre: how much sunlit snow lies around to
    // throw its light back into this shadow.
    for (int k = 0; k < 8; k++) {
      float a = float(k) * 2.39996 + .9;
      around += texture(uShNear, sc + (dT * cos(a) + dB * sin(a)) * (.10 + .05 * float(k)));
    }
    // A slope that faces away from the sun has no sunlit snow beside it,
    // whatever a sample just off its surface says.
    around *= .125 * smoothstep(0., .12, dot(normalize(vec3(-sl.x, 1., -sl.y)), uSunDir));
    // Straight through: the sun enters the far side of a lump, a crest or the
    // top of a trench wall and what is left of it comes out here, warm through
    // a finger's width of snow and blue-green through a hand's.
    float clearSun = texture(uShNear, vec3(sc.xy, sc.z - .018 * zPerM));
    if (clearSun > 0.) {
      vec2 sd = normalize(uSunDir.xz);
      float tanEl = uSunDir.y / length(uSunDir.xz);
      float bs0 = dot(sl.xy, sd), hb = 0., tPrev = 0., th = 0., fa = .004;
      for (int k = 0; k < 4; k++) {
        float t = .03 * pow(2.4, float(k));
        vec2 o = sd * t;
        float bs = dot(texture(uSlope, nuv + o / (uNearRect.z * uNearSize)).xy, sd);
        hb += (t - tPrev) * .5 * (bs0 + bs);
        // Height of the snow surface above the ray at this distance.
        float fb = hb + textureLod(uImprint, iuv + o * uImpRect.zw, 1.26 * float(k) + 1.).r - ih - tanEl * t;
        float hi = max(fa, fb);
        th += (t - tPrev) * clamp(hi / max(hi - min(fa, fb), 1e-4), 0., 1.);
        fa = fb; bs0 = bs; tPrev = t;
      }
      th += .8 * clamp(fa / .03, 0., 1.);
      sub = max(sub, clearSun * exp(-th * vec3(24., 13., 9.5)));
    }
  }
  float lam = clamp(ndl, 0., 1.);
  float dif = mix(lam, sqrt(lam), s.soft);
  float E = .28 + .5 * sqrt(max(dot(Nm, uSunDir), 0.));
  // Sunlight that has been through a hollow's walls has lost its warmth.
  vec3 sunCool = dot(uSunCol, vec3(.3, .5, .2)) * vec3(.86, 1., 1.10);
  vec3 nearAdd = mix(uSunCol, sunCool, max(.35, max(hol, trench))) * max(.26 * E * sub - dif * sh, 0.) * fSub;
  // Sunlit snow close by throws warm light back into a shadow: onto lumps and
  // upper walls that can see it, hardly at all into the bottom of a hollow.
  float back = around * (1. - .7 * max(trench, hol)) * (1. - sh) * fSub;
  nearAdd += uSunCol * (.022 * back);
  // Open snow also takes light from the whole bright landscape around it,
  // which the shared sky term leaves out for level ground; a trench sees
  // little of it. Beside sunlit snow that light is the snow's, not the sky's.
  nearAdd += (uSkyAmb * (.20 * (1. - .8 * back)) + uBounce * .08) * (s.ao * (1. - trench) * smoothstep(40., 18., dist));
  nearAdd *= albSnow * s.snow;
#else
  // ---- terrain beyond the climber's ridge: real elevation data
  float W = vAux.x;
  vec2 uvI = (wp.xz - uDemI.xy) * uDemI.z + uDemI.w;
  vec2 uvO = (wp.xz - uDemO.xy) * uDemO.z + uDemO.w;
  vec2 eI = min(uvI, 1. - uvI);
  float inI = smoothstep(60., 460., min(eI.x, eI.y) / uDemI.z);
  vec2 slope = mix(texture(uDemSlopeO, uvO).xy, texture(uDemSlopeI, uvI).xy, inI);
  vec3 maps = mix(texture(uDemMapO, uvO).rgb, texture(uDemMapI, uvI).rgb, inI);
  vec3 vn = normalize(vNormal);
  slope = mix(slope, -vn.xz / max(vn.y, .05), vAux.y);
  float s0 = length(slope);
  vec3 Nm = normalize(vec3(-slope.x, 1., -slope.y));

  // Scanned rock projected along the three axes, so strata stay level on faces.
  vec3 bw = abs(Nm); bw *= bw * bw; bw /= bw.x + bw.y + bw.z;
  const float RS = 1. / 46.;
  vec2 ux = vec2(wp.z, -wp.y) * RS, uz = vec2(wp.x, -wp.y) * RS, uy = vec2(wp.x, -wp.z) * RS;
  vec3 rockC = texture(uRockD, ux).rgb * bw.x + texture(uRockD, uy).rgb * bw.y + texture(uRockD, uz).rgb * bw.z;
  vec2 tx = texture(uRockN, ux).xy * 2. - 1., tz = texture(uRockN, uz).xy * 2. - 1., ty = texture(uRockN, uy).xy * 2. - 1.;
  vec3 dN = vec3(0., tx.y, tx.x) * bw.x + vec3(tz.x, tz.y, 0.) * bw.z + vec3(ty.x, 0., ty.y) * bw.y;
  vec3 rock2 = texture(uRock2D, ux).rgb * bw.x + texture(uRock2D, uy).rgb * bw.y + texture(uRock2D, uz).rgb * bw.z;
  float lum = dot(rockC, vec3(.3, .5, .2)) / .105;
  float lum2 = dot(rock2, vec3(.3, .5, .2)) / .066;
  // Broad banding of the rock mass.
  float band = dot(texture(uRockD, vec2((wp.x + wp.z) * .7, -wp.y * 1.7) / 330.).rgb, vec3(.3, .5, .2)) / .105;
  float n1 = vnoise3(wp / 27.), n2 = vnoise3(wp / 6.1);

  // Snow lies where the ground is gentle or hollow; faces and aretes are bare.
  float cv = maps.b - .5;
  float fTex = smoothstep(16., 2.5, px);
  float n0 = vnoise3(wp / 140.);
  float fNear = smoothstep(.5, .06, px);
  float n3 = vnoise3(wp / 1.9);
  float steep = s0 - (cv > 0. ? 2.2 : .7) * cv + (n1 - .5) * .36 + (n0 - .5) * .30 + (band - 1.) * .12;
  steep += fTex * ((lum2 - 1.) * .30 - dN.y * 1.0 + (n2 - .5) * .34) + fNear * (n3 - .5) * .3;
  // Ledges: the rock breaks into risers and treads along its bedding, and
  // the treads hold snow. Two bed thicknesses, each fading out below a pixel.
  float faceW = smoothstep(.85, 1.35, s0) * (1. - vAux.y);
  float tread = 0.;
  for (int k = 0; k < 2; k++) {
    float T = k == 0 ? 23. : 6.5;
    float warp = k == 0 ? 26. * (n0 - .5) + 7. * (n1 - .5) : 5. * (n1 - .5) + 2.2 * (n2 - .5);
    float q = (wp.y + .21 * wp.x + .12 * wp.z + warp) / T;
    float bf = fract(q), bh = fract(floor(q) * .618034 + float(k) * .37);
    float w = smoothstep(T * .55, T * .16, px);
    float a = .10 + .42 * bh * bh;
    float t = smoothstep(0., .05, bf) * smoothstep(a + .05, a, bf);
    // Not every bed forms a ledge, and ledges break off along the face.
    float keep = step(.30, fract(floor(q) * .754877 + .31)) * smoothstep(.46, .64, vnoise3(vec3(wp.x, wp.y * 2.5, wp.z) / (T * 1.5) + float(k) * 7.3 + floor(q) * .17));
    tread = max(tread, t * w * keep);
  }
  steep += faceW * (.16 - 1.0 * tread);
  // Snow also sticks in irregular pockets all over a face.
  steep -= faceW * (.62 * smoothstep(.54, .70, vnoise3(vec3(wp.x, wp.y * 1.5, wp.z) / 31. + 5.)) + .55 * smoothstep(40., 8., px) * smoothstep(.56, .72, vnoise3(vec3(wp.x, wp.y * 1.7, wp.z) / 8.3 + 11.)) - .12);
  float rk = smoothstep(1.16, 1.32, steep) * smoothstep(.35, .9, W);
  // Treads lie flatter, risers stand steeper than the smooth data surface.
  { float kf = mix(1., mix(1.45, .32, tread), faceW); Nm = normalize(vec3(-slope.x * kf, 1., -slope.y * kf)); }

  vec2 sn = (texture(uSnowN, wp.xz / 13.).xy * 2. - 1.) * .30 * smoothstep(1.2, .2, px) + (texture(uSnowN, wp.xz / 91.).xy * 2. - 1.) * .22;
  // A second, finer layer of the rock scan close up.
  vec2 fx2 = texture(uRock2N, ux * 5.3).xy * 2. - 1., fz2 = texture(uRock2N, uz * 5.3).xy * 2. - 1.;
  vec3 dF = (vec3(0., fx2.y, fx2.x) * bw.x + vec3(fz2.x, fz2.y, 0.) * bw.z) * fNear;
  vec3 N = normalize(Nm + rk * (dN * 1.9 * fTex + dF * 1.2) + (1. - rk) * vec3(sn.x, 0., sn.y) * .55);
  // Grey gneiss: the scans supply structure, the tone is set here.
  vec3 tint = mix(vec3(1.), rock2 / max(dot(rock2, vec3(.3, .5, .2)), .01), .10);
  float tone = clamp(.22 + .58 * lum2 + .20 * lum, .12, 1.9);
  vec3 ra = vec3(.094, .102, .118) * tint * tone * (.82 + .18 * band) * (.85 + .3 * n0);
  vec3 snowAlb = vec3(.900, .915, .940) * (.965 + .07 * n1);
  s.alb = mix(snowAlb, ra, rk);
  s.N = N;
  s.gloss = mix(.2, .1, rk);
  s.snow = 1. - rk;
  s.soft = .3;
  s.spark = 0.;
  s.ao = maps.g * (1. - .25 * rk * fTex * clamp(1.2 - lum, 0., 1.));
  sh = maps.r;
  hazeLit = mix(.25, 1., textureLod(uDemMapI, uvI, 3.5).r * inI + textureLod(uDemMapO, uvO, 1.5).r * (1. - inI));
#endif

  vec3 col = shade(s, V, sh);
#ifdef NEARTEX
  col += nearAdd;
#endif
  col = applyHaze(col, wp, cameraPosition, hazeLit);
  gl_FragColor = vec4(finish(col) * uFade, 1.);
}
`;

function gridGeometry(n) {
  const half = n / 2, w = n + 1;
  const pos = new Float32Array(w * w * 3);
  for (let j = 0; j < w; j++) for (let i = 0; i < w; i++) { const k = (j * w + i) * 3; pos[k] = i - half; pos[k + 1] = 0; pos[k + 2] = j - half; }
  const idx = new Uint32Array(n * n * 6);
  let q = 0;
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
    const a = j * w + i, b = a + 1, c = a + w, d = c + 1;
    // Diagonal a-d; front faces point up.
    idx[q++] = a; idx[q++] = c; idx[q++] = d; idx[q++] = a; idx[q++] = d; idx[q++] = b;
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setIndex(new THREE.BufferAttribute(idx, 1));
  g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e9);
  return g;
}

export class TerrainRender {
  constructor(world, shared, opts = {}) {
    this.world = world;
    this.shared = shared;
    this.N = opts.clipN ?? 192;
    this.staticN = opts.staticN ?? 256;
    this.farN = opts.farN ?? 512;
    const T = world.terrain;

    // --- baked near lattice as textures
    this.heightTex = new THREE.DataTexture(T.h, NEAR.nx, NEAR.nz, THREE.RedFormat, THREE.FloatType);
    this.heightTex.minFilter = this.heightTex.magFilter = THREE.NearestFilter;
    this.heightTex.needsUpdate = true;
    const sl = new Float32Array(NEAR.nx * NEAR.nz * 4);
    for (let i = 0, n = NEAR.nx * NEAR.nz; i < n; i++) { sl[i * 4] = T.sx[i]; sl[i * 4 + 1] = T.sz[i]; sl[i * 4 + 2] = T.rock[i]; sl[i * 4 + 3] = 1; }
    // Sky occlusion from local concavity, measured against the tangent plane
    // so that plain slopes stay unoccluded.
    {
      const nx = NEAR.nx, nz = NEAR.nz, H = T.h, st = 2;
      const axes = [[1, 0], [0, 1], [1, 1], [1, -1]];
      const steps = [2, 5, 11, 22, 44];
      for (let j = 0; j < nz; j += st) for (let i = 0; i < nx; i += st) {
        const h0 = H[j * nx + i];
        let occ = 0;
        for (let d = 0; d < 4; d++) {
          const dx = axes[d][0], dz = axes[d][1], len = d < 2 ? NEAR.cell : NEAR.cell * 1.4142;
          let mt = 0;
          for (let q = 0; q < 5; q++) {
            const a1 = i + dx * steps[q], b1 = j + dz * steps[q], a2 = i - dx * steps[q], b2 = j - dz * steps[q];
            if (a1 < 0 || b1 < 0 || a1 >= nx || b1 >= nz || a2 < 0 || b2 < 0 || a2 >= nx || b2 >= nz) break;
            const t = (H[b1 * nx + a1] + H[b2 * nx + a2] - 2 * h0) / (2 * steps[q] * len);
            if (t > mt) mt = t;
          }
          occ += mt / Math.sqrt(1 + mt * mt);
        }
        const ao = 1 - Math.min(0.62, 1.5 * (occ / 4));
        for (let b = 0; b < st && j + b < nz; b++) for (let a2 = 0; a2 < st && i + a2 < nx; a2++) sl[((j + b) * nx + i + a2) * 4 + 3] = ao;
      }
    }
    this.slopeTex = new THREE.DataTexture(sl, NEAR.nx, NEAR.nz, THREE.RGBAFormat, THREE.FloatType);
    this.slopeTex.internalFormat = 'RGBA16F';
    this.slopeTex.minFilter = THREE.LinearMipmapLinearFilter; this.slopeTex.magFilter = THREE.LinearFilter;
    this.slopeTex.generateMipmaps = true; this.slopeTex.needsUpdate = true;

    this.impData = new Float32Array(IMP.nx * IMP.nz * 2);
    this.impTex = new THREE.DataTexture(this.impData, IMP.nx, IMP.nz, THREE.RGFormat, THREE.FloatType);
    this.impTex.internalFormat = 'RG16F';
    this.impTex.minFilter = THREE.LinearMipmapLinearFilter; this.impTex.magFilter = THREE.LinearFilter;
    this.impTex.generateMipmaps = true;
    this.impTex.wrapS = this.impTex.wrapT = THREE.ClampToEdgeWrapping;
    this.impVersion = -1;
    this.impField = null;

    const U = (v) => ({ value: v });
    const A = opts.assets, dem = getDem();
    const demTex = (g) => {
      // Slopes of the rendered surface (the data with the climber's ridge blended in).
      const n = g.n, c = g.cell, H = Float32Array.from(g.h), r = Math.ceil(420 / c) + 1;
      const ci = Math.round(-g.x0 / c), cj = Math.round(-g.z0 / c);
      for (let j = Math.max(0, cj - r); j <= Math.min(n - 1, cj + r); j++) for (let i = Math.max(0, ci - r); i <= Math.min(n - 1, ci + r); i++) H[j * n + i] = macroHeight(g.x0 + i * c, g.z0 + j * c);
      const d = new Float32Array(n * n * 2);
      for (let j = 0; j < n; j++) {
        const jm = j > 0 ? j - 1 : j, jp = j < n - 1 ? j + 1 : j;
        for (let i = 0; i < n; i++) {
          const im = i > 0 ? i - 1 : i, ip = i < n - 1 ? i + 1 : i, k = (j * n + i) * 2;
          d[k] = (H[j * n + ip] - H[j * n + im]) / ((ip - im) * c);
          d[k + 1] = (H[jp * n + i] - H[jm * n + i]) / ((jp - jm) * c);
        }
      }
      const t = new THREE.DataTexture(d, n, n, THREE.RGFormat, THREE.FloatType);
      t.internalFormat = 'RG16F';
      t.minFilter = THREE.LinearMipmapLinearFilter; t.magFilter = THREE.LinearFilter;
      t.generateMipmaps = true; t.anisotropy = 8; t.needsUpdate = true;
      return t;
    };
    const rect = (g) => new THREE.Vector4(g.x0, g.z0, 1 / (g.n * g.cell), 0.5 / g.n);
    this.uni = {
      ...shared,
      uDemSlopeI: U(demTex(dem.inner)), uDemSlopeO: U(demTex(dem.outer)),
      uDemMapI: U(A.mapInner), uDemMapO: U(A.mapOuter),
      uDemI: U(rect(dem.inner)), uDemO: U(rect(dem.outer)),
      uRockD: U(A.rockD), uRockN: U(A.rockN), uSnowN: U(A.snowN), uSnowD: U(A.snowD),
      uCrustD: U(A.crustD), uCrustN: U(A.crustN), uRock2D: U(A.rock2D), uRock2N: U(A.rock2N),
      uHeight: U(this.heightTex), uSlope: U(this.slopeTex), uImprint: U(this.impTex),
      uNearRect: U(new THREE.Vector4(NEAR.x0, NEAR.z0, NEAR.cell, 0)),
      uNearSize: U(new THREE.Vector2(NEAR.nx, NEAR.nz)),
      uImpRect: U(new THREE.Vector4(IMP.x0, IMP.z0, 1 / (IMP.nx * IMP.cell), 1 / (IMP.nz * IMP.cell))),
    };

    // --- clip levels
    this.clip = [];
    const geo = gridGeometry(this.N);
    for (let l = 0; l < CLIP_LEVELS; l++) {
      const uniforms = { ...this.uni, uLevel: U(new THREE.Vector4(0, 0, 0.01 * (1 << l), l)), uHalf: U(this.N / 2), uInner: U(new THREE.Vector4(1e9, 1e9, -1e9, -1e9)) };
      const mat = new THREE.ShaderMaterial({ uniforms, vertexShader: VERT_CLIP, fragmentShader: FRAG, defines: { NEARTEX: 1 } });
      const depth = new THREE.ShaderMaterial({ uniforms, vertexShader: VERT_CLIP, fragmentShader: FRAG_DEPTH, side: THREE.BackSide });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.frustumCulled = false;
      mesh.userData.depthMaterial = depth;
      this.clip.push({ mesh, uniforms, cell: 0.01 * (1 << l) });
    }
    this._buildStatic();
  }

  _staticMaterial(nearTex, inner) {
    const uniforms = { ...this.uni, uInner: { value: inner } };
    const mat = new THREE.ShaderMaterial({ uniforms, vertexShader: VERT_STATIC, fragmentShader: FRAG, defines: nearTex ? { NEARTEX: 1 } : {} });
    const depth = new THREE.ShaderMaterial({ uniforms, vertexShader: VERT_STATIC, fragmentShader: FRAG_DEPTH, side: THREE.BackSide });
    return { mat, depth };
  }

  _buildStatic() {
    const T = this.world.terrain;
    this.staticNear = []; // levels 5..7, drawn with the near camera
    this.staticFar = [];
    const empty = new THREE.Vector4(1e9, 1e9, -1e9, -1e9);
    this.l5Inner = new THREE.Vector4(1e9, 1e9, -1e9, -1e9);

    let prev = { x0: NEAR.x0, x1: NEAR.x1, z0: NEAR.z0, z1: NEAR.z1 };
    // Level 5: the near lattice subsampled; shaded from the near textures.
    {
      const c = 0.32, st = 8, nx = (NEAR.nx - 1) / st, nz = (NEAR.nz - 1) / st;
      const pos = new Float32Array((nx + 1) * (nz + 1) * 3);
      for (let j = 0; j <= nz; j++) for (let i = 0; i <= nx; i++) {
        const k = (j * (nx + 1) + i) * 3;
        pos[k] = NEAR.x0 + i * c; pos[k + 2] = NEAR.z0 + j * c;
        pos[k + 1] = T.h[j * st * NEAR.nx + i * st];
      }
      // Odd rim vertices follow the next ring's edges.
      const fix = (i, j, di, dj) => { const k = (j * (nx + 1) + i) * 3; pos[k + 1] = 0.5 * (pos[((j - dj) * (nx + 1) + i - di) * 3 + 1] + pos[((j + dj) * (nx + 1) + i + di) * 3 + 1]); };
      for (let i = 1; i < nx; i += 2) { fix(i, 0, 1, 0); fix(i, nz, 1, 0); }
      for (let j = 1; j < nz; j += 2) { fix(0, j, 0, 1); fix(nx, j, 0, 1); }
      const idx = new Uint32Array(nx * nz * 6);
      let q = 0;
      for (let j = 0; j < nz; j++) for (let i = 0; i < nx; i++) {
        const a = j * (nx + 1) + i, b = a + 1, cc = a + nx + 1, d = cc + 1;
        idx[q++] = a; idx[q++] = cc; idx[q++] = d; idx[q++] = a; idx[q++] = d; idx[q++] = b;
      }
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      g.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(pos.length), 3));
      g.setAttribute('aAux', new THREE.BufferAttribute(new Float32Array((pos.length / 3) * 2), 2));
      g.setIndex(new THREE.BufferAttribute(idx, 1));
      const { mat, depth } = this._staticMaterial(true, this.l5Inner);
      const mesh = new THREE.Mesh(g, mat);
      mesh.frustumCulled = false;
      mesh.userData.depthMaterial = depth;
      this.staticNear.push(mesh);
      this.level5 = mesh;
    }

    const cx = 0, cz = -15.36;
    for (let level = 6; level <= 14; level++) {
      const N = level >= 10 ? this.farN : this.staticN;
      const c = 0.32 * (1 << (level - 5)), c2 = c * 2;
      const b = {
        x0: Math.floor((cx - (N / 2) * c) / c2) * c2, x1: Math.ceil((cx + (N / 2) * c) / c2) * c2,
        z0: Math.floor((cz - (N / 2) * c) / c2) * c2, z1: Math.ceil((cz + (N / 2) * c) / c2) * c2,
      };
      const nx = Math.round((b.x1 - b.x0) / c), nz = Math.round((b.z1 - b.z0) / c);
      const W = nx + 3; // padded by one lattice point on each side for normals
      const H = new Float32Array(W * (nz + 3));
      const RL = new Float32Array(W * (nz + 3));
      const hx0 = (prev.x0 - b.x0) / c, hx1 = (prev.x1 - b.x0) / c, hz0 = (prev.z0 - b.z0) / c, hz1 = (prev.z1 - b.z0) / c;
      for (let j = -1; j <= nz + 1; j++) for (let i = -1; i <= nx + 1; i++) {
        if (i > hx0 + 1 && i < hx1 - 1 && j > hz0 + 1 && j < hz1 - 1) continue; // inside the hole
        const k = (j + 1) * W + i + 1;
        H[k] = macroHeight(b.x0 + i * c, b.z0 + j * c);
        RL[k] = lastRelief();
      }
      const at = (i, j) => H[(j + 1) * W + i + 1];
      const map = new Int32Array((nx + 1) * (nz + 1)).fill(-1);
      const pos = [], nor = [], aux = [];
      let count = 0;
      for (let j = 0; j <= nz; j++) for (let i = 0; i <= nx; i++) {
        if (i > hx0 && i < hx1 && j > hz0 && j < hz1) continue;
        let h = at(i, j);
        const last = level === 14;
        if (!last) {
          if ((j === 0 || j === nz) && (i & 1)) h = 0.5 * (at(i - 1, j) + at(i + 1, j));
          else if ((i === 0 || i === nx) && (j & 1)) h = 0.5 * (at(i, j - 1) + at(i, j + 1));
        }
        const x = b.x0 + i * c, z = b.z0 + j * c;
        map[j * (nx + 1) + i] = count++;
        pos.push(x, h, z);
        const onHole = (i >= hx0 && i <= hx1 && j >= hz0 && j <= hz1);
        let dx, dz;
        if (onHole) { dx = (macroHeight(x + c * 0.5, z) - macroHeight(x - c * 0.5, z)) / c; dz = (macroHeight(x, z + c * 0.5) - macroHeight(x, z - c * 0.5)) / c; }
        else { dx = (at(i + 1, j) - at(i - 1, j)) / c2; dz = (at(i, j + 1) - at(i, j - 1)) / c2; }
        const nl = 1 / Math.hypot(dx, 1, dz);
        nor.push(-dx * nl, nl, -dz * nl);
        { const dw = demWeight(x, z); aux.push(dw, level >= 10 ? 0 : Math.max(1 - dw, Math.min(1, RL[(j + 1) * W + i + 1] * 1.5))); }
      }
      const idx = [];
      for (let j = 0; j < nz; j++) for (let i = 0; i < nx; i++) {
        if (i >= hx0 && i + 1 <= hx1 && j >= hz0 && j + 1 <= hz1) continue;
        const a = map[j * (nx + 1) + i], bb = map[j * (nx + 1) + i + 1], cc = map[(j + 1) * (nx + 1) + i], d = map[(j + 1) * (nx + 1) + i + 1];
        idx.push(a, cc, d, a, d, bb);
      }
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(pos), 3));
      g.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(nor), 3));
      g.setAttribute('aAux', new THREE.BufferAttribute(new Float32Array(aux), 2));
      g.setIndex(new THREE.BufferAttribute(new Uint32Array(idx), 1));
      const { mat, depth } = this._staticMaterial(false, empty);
      const mesh = new THREE.Mesh(g, mat);
      mesh.frustumCulled = false;
      mesh.userData.depthMaterial = depth;
      (level <= 7 ? this.staticNear : this.staticFar).push(mesh);
      prev = b;
    }
  }

  // Dense proxy of the near region for the static shadow cascade.
  buildShadowProxy() {
    const T = this.world.terrain, st = 2, c = NEAR.cell * st;
    const nx = (NEAR.nx - 1) / st, nz = (NEAR.nz - 1) / st;
    const pos = new Float32Array((nx + 1) * (nz + 1) * 3);
    for (let j = 0; j <= nz; j++) for (let i = 0; i <= nx; i++) {
      const k = (j * (nx + 1) + i) * 3;
      pos[k] = NEAR.x0 + i * c; pos[k + 2] = NEAR.z0 + j * c; pos[k + 1] = T.h[j * st * NEAR.nx + i * st];
    }
    const idx = new Uint32Array(nx * nz * 6);
    let q = 0;
    for (let j = 0; j < nz; j++) for (let i = 0; i < nx; i++) {
      const a = j * (nx + 1) + i, b = a + 1, cc = a + nx + 1, d = cc + 1;
      idx[q++] = a; idx[q++] = cc; idx[q++] = d; idx[q++] = a; idx[q++] = d; idx[q++] = b;
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setIndex(new THREE.BufferAttribute(idx, 1));
    const mat = new THREE.ShaderMaterial({
      uniforms: { uInner: { value: new THREE.Vector4(1e9, 1e9, -1e9, -1e9) } },
      vertexShader: 'varying vec3 vWorld; void main(){ vWorld = position; gl_Position = projectionMatrix * viewMatrix * vec4(position, 1.); }',
      fragmentShader: FRAG_DEPTH, side: THREE.BackSide,
    });
    const mesh = new THREE.Mesh(g, mat);
    mesh.frustumCulled = false;
    return mesh;
  }

  // Centre the clip levels on the player and push imprint changes to the GPU.
  update(renderer, px, pz) {
    let inner = null;
    for (let l = 0; l < CLIP_LEVELS; l++) {
      const L = this.clip[l], snap = L.cell * 2;
      const x = Math.round(px / snap) * snap, z = Math.round(pz / snap) * snap;
      L.uniforms.uLevel.value.set(x, z, L.cell, l);
      if (inner) L.uniforms.uInner.value.copy(inner); else L.uniforms.uInner.value.set(1e9, 1e9, -1e9, -1e9);
      const h = (this.N / 2) * L.cell;
      inner = new THREE.Vector4(x - h, z - h, x + h, z + h);
    }
    this.l5Inner.copy(inner);
    this._flushImprints(renderer);
  }

  _flushImprints(renderer) {
    const I = this.world.imprints;
    if (I !== this.impField) { this.impField = I; this.impVersion = -1; }
    if (I.version === this.impVersion) return;
    this.impVersion = I.version;
    const d = this.impData, nx = IMP.nx;
    const copy = (i0, j0, i1, j1) => {
      for (let j = j0; j <= j1; j++) for (let i = i0, k = j * nx + i0; i <= i1; i++, k++) { d[k * 2] = I.h[k]; d[k * 2 + 1] = I.m[k]; }
    };
    const props = renderer.properties.get(this.impTex);
    const full = !props.__webglTexture || I.dirty.some((r) => (r[2] - r[0]) * (r[3] - r[1]) > 500000);
    if (full) {
      copy(0, 0, nx - 1, IMP.nz - 1);
      this.impTex.needsUpdate = true;
      I.dirty.length = 0;
      return;
    }
    const gl = renderer.getContext();
    renderer.state.activeTexture(gl.TEXTURE0);
    renderer.state.bindTexture(gl.TEXTURE_2D, props.__webglTexture);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    for (const r of I.dirty) {
      const w = r[2] - r[0] + 1, h = r[3] - r[1] + 1;
      copy(r[0], r[1], r[2], r[3]);
      const buf = new Float32Array(w * h * 2);
      for (let j = 0; j < h; j++) buf.set(d.subarray(((r[1] + j) * nx + r[0]) * 2, ((r[1] + j) * nx + r[0] + w) * 2), j * w * 2);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, r[0], r[1], w, h, gl.RG, gl.FLOAT, buf);
    }
    gl.generateMipmap(gl.TEXTURE_2D);
    renderer.state.unbindTexture();
    I.dirty.length = 0;
  }
}
