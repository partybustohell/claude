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

import { SUN } from '../sim/terrain.js';

// aAux: weight of the elevation data, weight of the mesh's own normal (crag
// relief), sun reaching the vertex past the mesh, hollowness of the mesh.
const VERT_STATIC = /* glsl */ `
attribute vec4 aAux;
varying vec3 vWorld;
varying vec3 vNormal;
varying vec4 vAux;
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
varying vec4 vAux;
uniform sampler2D uDemSlopeI;
uniform sampler2D uDemSlopeO;
uniform sampler2D uDemMapI;
uniform sampler2D uDemMapO;
uniform vec4 uDemI;       // x0, z0, 1/extent, half texel
uniform vec4 uDemO;
uniform float uCell;      // size of this mesh's cells, metres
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
// Near snow: the values to retune when the camera response or the sky changes.
const vec3 SNOW_ALB = vec3(.905, .925, .945);  // clean snow within a few metres
const vec3 PACK_ALB = vec3(.835, .850, .870);  // trodden, compacted snow
const vec3 SNOW_DEEP = vec3(.86, .96, 1.02);   // tint of light that has bounced between snow walls
const vec2 SNOWN_LEAN = vec2(-.158, -.161), CRUSTN_LEAN = vec2(-.180, -.199); // mean slope of tex/snow_02_nor.jpg and tex/snow_01_nor.jpg
const vec2 SNOW_SUN = vec2(.80, 1.11); // the sun's falloff with angle on snow: exponent of the cosine, gain (1, 1 = cosine law; softer than that, see below)
const float SNOW_SHADE = .63;  // share of the shared ambient term that reaches level snow in shadow
const float SNOW_FORM = .35;   // how much less of it reaches the steep sides of clods and plates in shadow
const vec3 SNOW_GRAIN = vec3(1.6, .8, .6); // how strongly ripples and crust, the scanned grain, and the walls of prints show by the sky's light in shadow
const vec3 PACK_SHADE = vec3(.88, .95, 1.0); // trodden snow in shadow against loose snow
const vec2 TRENCH_OCC = vec2(.25, .42); // sky lost on the floor of the trodden line, and the least any hollow keeps
const float TRENCH_LIFT = .25; // the trodden line in a wide shadow: how much more of the sky's light it shows than its walls and prints, shaded one by one, add up to
const vec2 SNOW_SELF = vec2(.15, .55); // sun on the modelled surface (as it comes out of SNOW_SUN) from which grazing snow counts as in its own shade, and where that ends
const float SNOW_BACK = .14;   // light thrown into a shadow by sunlit snow around it, as a share of uBounce
const float SNOW_CUT = 6.0;   // as much again, times this, on the floor of a trench cut into the ground
const float SNOW_RUT = 1.0;   // and times this on the trodden strip where sunlit banks stand a metre or two either side
const float SNOW_FILL = .10;   // sunlight that reaches a shadow a hand wide through and across the lit snow around it, as a share of uSunCol
const float SNOW_FILLW = .10;  // the same for a shadow a stride wide
const vec3 SNOW_FILLC = vec3(1., .93, .80); // its colour against the sun's
const float SNOW_GRAZE = .22;  // the least light on snow that stands in the sun, however the sun grazes it: what the lit grains around pass on (share of uSunCol)
const float RIM_W = 4.5;      // metres inside the edge of the baked region over which near snow turns into far snow
uniform sampler2D uDemMapI;   // the far branch's baked light, read only inside that rim
uniform vec4 uDemI;
uniform sampler2D uShLit;     // sunlit ground seen from above, with mips (class Shadows in gfx.js)
uniform vec4 uShLitR;         // x0, z0, 1 / extent, cell
#endif
uniform sampler2D uCrustD;
uniform sampler2D uCrustN;
uniform sampler2D uRockD;
uniform sampler2D uRockN;
uniform sampler2D uRock2D;
uniform sampler2D uRock2N;
#ifndef NEARTEX
// Share of the scans' relief that a face keeps at 1.5 km and beyond.
const float FAR_SOFT = .5;
// Snow on far faces. SNOW_CAP: heights between which the summits turn white.
// SNOW_PAT: weights of the scans' ledges, the bedding lenses, the gullies
// between facets and the hollows of the ground in the pattern it follows.
// SNOW_WANT: share of a face that is white at its foot and at 700 m, and how
// much less on the steepest walls and on faces out of the sun.
const vec2 SNOW_CAP = vec2(700., 980.);
const vec4 SNOW_PAT = vec4(1.0, .60, .55, 2.2);
const vec4 SNOW_WANT = vec4(.07, .37, .16, .08);
// Rock facets below the resolution of the elevation data: each cell of a
// jittered 3-D lattice is one planar facet, so the pattern keeps its
// proportions on faces of any steepness. p in cell units. tl: the facet's own
// random direction (-1..1), edge: distance to the nearest crease in cells,
// valley: > 0 where that crease is a gully. (Hash after Dave Hoskins, MIT.)
vec3 hash33(vec3 p3) { p3 = fract(p3 * vec3(.1031, .1030, .0973)); p3 += dot(p3, p3.yxz + 33.33); return fract((p3.xxy + p3.yxx) * p3.zyx); }
void facet(vec3 p, out vec3 tl, out float edge, out float valley) {
  vec3 ip = floor(p), fp = p - ip, sg = step(.5, fp) * 2. - 1.;
  float d1 = 99., d2 = 99.;
  vec3 c1 = vec3(0.), c2 = vec3(0.), h1 = vec3(0.), h2 = vec3(0.);
  for (int k = 0; k < 8; k++) {
    vec3 o = vec3(float(k & 1), float((k >> 1) & 1), float(k >> 2)) * sg;
    vec3 h = hash33(ip + o), c = o + .15 + .7 * h - fp;
    float d = dot(c, c);
    if (d < d1) { d2 = d1; c2 = c1; h2 = h1; d1 = d; c1 = c; h1 = h; }
    else if (d < d2) { d2 = d; c2 = c; h2 = h; }
  }
  vec3 t2 = fract(h2.zxy * 7.31 + h2 * 3.17) * 2. - 1., n = c2 - c1;
  float ln = length(n) + 1e-4;
  tl = fract(h1.zxy * 7.31 + h1 * 3.17) * 2. - 1.;
  edge = (d2 - d1) / (2. * ln);
  valley = dot(tl - t2, n) / ln;
}
#endif // far helpers
uniform sampler2D uSnowN;

// ---- near rock: the buttress beside the start and the outcrop on the crest
// The baked rock value is 1 on bare rock and falls to about 0.7 as snow lies
// thicker on it (ROCK_SNOW in sim/terrain.js). The scan is projected along the
// axes; the fracture planes of the buttress are the ones its geometry is
// built on, and everything else here is finer than that geometry.
#ifdef NEARTEX
vec3 nrTex(sampler2D t, vec2 ux, vec2 uy, vec2 uz, vec3 bw) { return texture(t, ux).rgb * bw.x + texture(t, uy).rgb * bw.y + texture(t, uz).rgb * bw.z; }
vec3 nrNor(sampler2D t, vec2 ux, vec2 uy, vec2 uz, vec3 bw) {
  vec2 tx = texture(t, ux).xy * 2. - 1., ty = texture(t, uy).xy * 2. - 1., tz = texture(t, uz).xy * 2. - 1.;
  return vec3(0., tx.y, tx.x) * bw.x + vec3(ty.x, 0., ty.y) * bw.y + vec3(tz.x, tz.y, 0.) * bw.z;
}
// A crack of half-width w seen at pixel size px; fades when thinner than a pixel.
float nrLine(float d, float w, float px) { return (1. - smoothstep(w, w + px, abs(d))) * clamp(3. * w / px, 0., 1.); }

// Returns the rock albedo; Nr = shading normal, rk = how much of the pixel is
// bare rock (the rest is snow or frost), crack = occlusion in cracks and under
// lips, amb = how much more of the sky and the sunlit snow the rock sees than
// the ground at its foot does.
vec3 nearRock(vec3 wp, vec3 N, float rockAmt, float px, out vec3 Nr, out float rk, out float crack, out float amb) {
  // Thin snow gives way to rock along a line broken up below the lattice.
  float nb = vnoise(wp.xz * 19.) * .6 + vnoise(wp.xz * 53. + 7.) * .4;
  // Snow does not cling to a face: there the rock shows down to its foot.
  float bare = smoothstep(.76, .80, rockAmt + (nb - .5) * .14 + .3 * smoothstep(.55, .25, N.y));
  Nr = N; rk = 0.; crack = 0.; amb = 1.;
  if (bare <= 0.) {
    // Chips of rock fallen from the wall lie on the snow at its foot: the
    // rock value marks that strip with a few hundredths.
    float dens = smoothstep(.012, .04, rockAmt) * (1. - smoothstep(.07, .12, rockAmt)) * smoothstep(.5, .78, N.y);
    if (dens <= 0. || wp.z < -12.) return vec3(0.);
    // Two sizes: a scatter of crumbs and fewer pieces the size of a fist.
    for (int i = 0; i < 2; i++) {
      float sc = i == 0 ? 21. : 9.;
      vec2 g = wp.xz * sc + float(i) * 17.3, c = floor(g), f = fract(g);
      float h1 = hash12(c + 3.3), h2 = hash12(c + 37.1), h3 = hash12(c + 71.7);
      float r = .12 + .2 * h1, w = px * sc;
      vec2 q = (f - (.34 + .32 * vec2(h2, h3))) * vec2(1., .7 + .6 * h3);
      rk = max(rk, step(1. - (i == 0 ? .5 : .28) * dens, hash12(c + 11.9)) * (1. - smoothstep(r - w, r + w, length(q))) * clamp(2. * r / w, 0., 1.));
    }
    return vec3(.06, .052, .046);
  }
  const vec3 LW = vec3(.3, .5, .2);
  vec3 bw = abs(N); bw *= bw; bw *= bw; bw /= bw.x + bw.y + bw.z;
  float wall = 1. - smoothstep(.72, .93, N.y);
  float fNear = smoothstep(.30, .03, px), fMid = smoothstep(1.2, .12, px), fFine = smoothstep(.02, .004, px);
  vec3 alb, dN;
  float frost;
  if (wp.z > -12.) {
    // Buttress: massive grey-brown rock, broken along its bed planes.
    // Its front and back run along the sun's rays. The lattice cannot hold
    // such a face true, and its steps would catch the light in stripes, so
    // they are shaded as faces turned a little out of the sun.
    vec2 sd = normalize(uSunDir.xz);
    float graze = smoothstep(.82, .96, abs(dot(normalize(N.xz + 1e-5), vec2(-sd.y, sd.x)))) * wall;
    N = normalize(N - vec3(sd.x, 0., sd.y) * (.4 * graze * length(N.xz)));
    vec4 bd = rockBed(wp);
    int i0 = int(bd.x), i1 = min(i0 + 1, BED_N - 1);
    float k = bd.x, yb = bd.w;
    float wx = bw.x / (bw.x + bw.z + 1e-4); // 1 on the faces toward and away from the track
    float hc = mix(wp.x, wp.z, wx);        // coordinate along the face
    float hs = wp.x * .8 + wp.z;           // the same, unbroken round a corner
    // A fracture gapes in places and is healed in others.
    float o0 = BED_OPEN[i0] * smoothstep(.22, .55, vnoise(vec2(hs * 1.3 + k * 5.3, k * 1.7))),
          o1 = BED_OPEN[i1] * smoothstep(.22, .55, vnoise(vec2(hs * 1.3 + (k + 1.) * 5.3, (k + 1.) * 1.7)));
    const float WL = .004;
    crack = max(nrLine(bd.y, WL * (1. + 2. * o0), px) * o0, nrLine(bd.z, WL * (1. + 2. * o1), px) * o1) * wall;
    // The bed above overhangs: dark under its lip, which is as deep as the
    // fracture is open; the shoulder of the bed below catches the sky.
    // The lip is a finger to a hand deep and comes and goes along the face.
    float lipW = .012 + .06 * o0 * vnoise(vec2(hs * 2.3 + k * 3.1, 4.4));
    float lipOn = smoothstep(.3, .62, vnoise(vec2(hs * 1.9 + k * 9.1, 7.7 + k)));
    float bb = (1. - smoothstep(0., lipW, bd.y)) * o0 * wall * lipOn, bt = (1. - smoothstep(0., .03, bd.z)) * o1 * wall * lipOn;
    vec3 bev = vec3(0., bt * bt * .3 - bb * bb * 1.3, 0.);

    const float S1 = 1. / 2.3, S2 = 1. / .61;
    vec2 ux = vec2(wp.z, -yb), uz = vec2(wp.x, -yb), uy = vec2(wp.x, -wp.z);
    // The scan is drawn out along the beds, so its seams lie flatter.
    vec2 ax = ux * vec2(.62, 1.) * S1, az = uz * vec2(.62, 1.) * S1, ay = uy * S1;
    vec2 fx = ux * S2 + .37, fz = uz * S2 + .37, fy = uy * S2 + .37;
    vec3 cD = nrTex(uRock2D, ax, ay, az, bw), fD = nrTex(uRock2D, fx, fy, fz, bw);
    float lum1 = dot(cD, LW) / .0695, lum2 = dot(fD, LW) / .0695;
    dN = nrNor(uRock2N, ax, ay, az, bw) * 1.5 * fMid + nrNor(uRock2N, fx, fy, fz, bw) * .9 * fNear + bev * fMid;
    // Tone: mottled at every size, faintly banded along the bedding.
    float mot = vnoise3(wp * 2.7) * .45 + vnoise3(wp * 8.3 + 3.) * .33 + vnoise3(wp * 29.) * .22;
    float fol = vnoise(vec2(hc * .9 + 3., yb * 19. + 2.5 * vnoise(vec2(hc * 1.7, yb * 2.3))));
    float grain = mix(.5, vnoise3(wp * 170.), fFine);
    float tone = (.74 + .46 * hash12(vec2(k, 3.7))) * mix(1., lum1, .5) * mix(1., lum2, .4) * (.58 + .84 * mot) * (.9 + .2 * fol) * (.84 + .32 * grain);
    tone *= (1. - .7 * bb) * (1. + .12 * bt) * mix(1., .82 + .34 * bd.y / (bd.y + bd.z), wall);
    // Dark weathering stains in patches.
    tone *= mix(.5, 1.24, smoothstep(.28, .62, vnoise3(wp * vec3(1.3, 1.9, 1.3) + 7.) * .7 + vnoise3(wp * 4.1 + 2.) * .3));
    // A level top at the foot of the bed above lies under it, out of the light.
    float ledge = (1. - wall) * (1. - smoothstep(.0, .05, min(bd.y, bd.z))) * BED_OPEN[i1];
    tone *= 1. - .5 * ledge;
    crack = max(crack, max(.9 * bb * bb, .6 * ledge));
    alb = vec3(.30, .206, .145) * clamp(tone, .08, 1.5);
    // Pale streaks down the faces, a few pale veins across them, lichen.
    float streak = smoothstep(.56, .86, vnoise(vec2(hc * 9., yb * .5 + 3.))) * smoothstep(.4, .7, vnoise(vec2(hc * .9 + 7., yb * .3))) * wall;
    float vn = vnoise(vec2(hc * .8 + yb * .45, yb * 1.3 - hc * .35) + 3.3);
    float vein = (1. - smoothstep(.0, .013, abs(vn - .5))) * smoothstep(.45, .7, vnoise(vec2(hc * .6 + 11., yb * .6))) * fMid;
    alb = mix(alb, vec3(.36, .35, .33) * clamp(tone, .7, 1.3), max(.7 * streak, .6 * vein));
    float lichen = smoothstep(.66, .8, vnoise3(wp * 6.3 + 9.)) * smoothstep(.4, .65, vnoise3(wp * 1.1 + 5.));
    alb = mix(alb, vec3(.30, .31, .26) * clamp(tone, .7, 1.3), .4 * lichen);
    alb *= mix(vec3(1.), vec3(1.16, .95, .8), .5 * smoothstep(.5, .75, vnoise3(wp * .8 + 4.)));
    // Rock that the sun reaches is bleached.
    float sunny = smoothstep(.0, .35, dot(N, uSunDir));
    alb = mix(alb, dot(alb, LW) * vec3(1.16, 1., .9), .45 * sunny);
    // Rime on what faces the sky, hoar clinging to the roughness of the faces.
    float ft = smoothstep(.6, .9, N.y) * smoothstep(.42, .66, vnoise(wp.xz * 4.3) * .7 + vnoise(wp.xz * 17.) * .3 + .08);
    float fd = smoothstep(.66, .9, vnoise3(wp * vec3(5., 13., 5.) + 11.)) * smoothstep(.5, .75, vnoise3(wp * .9 + 2.)) * smoothstep(.1, .45, N.y) * .45;
    frost = max(ft, fd);
    // More light comes from the sunlit snow ahead and to the left than from
    // the shaded bank, which shows the relief of a face that the sun misses.
    amb = 1.2 * (1. + .3 * dot(normalize(N + dN).xz, vec2(-.6, -.8)));
  } else {
    // Outcrop: dark massive rock, broken along the seams of the scan.
    const float S1 = 1. / 1.7, S2 = 1. / .55;
    vec2 ux = vec2(wp.z, -wp.y), uz = vec2(wp.x, -wp.y), uy = vec2(wp.x, -wp.z);
    vec3 cD = nrTex(uRock2D, ux * S1, uy * S1, uz * S1, bw), fD = nrTex(uRock2D, ux * S2 + .37, uy * S2 + .37, uz * S2 + .37, bw);
    float lum1 = dot(cD, LW) / .0695, lum2 = dot(fD, LW) / .0695;
    dN = nrNor(uRock2N, ux * S1, uy * S1, uz * S1, bw) * 1.6 * fMid + nrNor(uRock2N, ux * S2 + .37, uy * S2 + .37, uz * S2 + .37, bw) * .8 * fNear;
    alb = vec3(.07, .056, .045) * clamp(mix(1., lum1, .8) * mix(1., lum2, .5), .3, 2.2);
    crack = smoothstep(.75, .35, lum1) * .6;
    // Snow packed onto anything that faces the sky and into the seams.
    frost = max(smoothstep(.6, .9, N.y) * smoothstep(.4, .65, vnoise(wp.xz * 5.) * .7 + vnoise(wp.xz * 17.) * .3 + .1),
                smoothstep(.68, .86, vnoise3(wp * vec3(3., 6., 3.))) * smoothstep(.25, .6, N.y));
    amb = 2.4;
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
  // A steep face shows the steps of the 4 cm lattice in its slopes; its
  // shading slope is read a level and a half coarser.
  vec4 slC = texture(uSlope, nuv, 1.5);
  vec2 slope = mix(sl.xy, slC.xy, smoothstep(.45, 1.1, length(sl.xy)));
  // The baked region ends 20 m from the route; the ground beyond is drawn by
  // the other branch of this shader, which lights snow by the shared law
  // alone, from baked maps. Over the last metres inside each edge the terms
  // that only this branch has give way to what that one computes, so the edge
  // does not show as a line across a slope. rim: 1 on the edge, 0 inside.
  vec2 rimD = min(wp.xz - uNearRect.xy, uNearRect.xy + (uNearSize - 1.) * uNearRect.z - wp.xz);
  float rim = 1. - smoothstep(0., RIM_W, min(rimD.x, rimD.y));
  vec2 rimG = wp.xz / 13., rimGx = dFdx(rimG), rimGy = dFdy(rimG);
  vec3 rimMap = vec3(1.);
  if (rim > 0.) {
    // Its broad undulation of the snow surface, and its baked sun and sky.
    vec2 sn = (textureGrad(uSnowN, rimG, rimGx, rimGy).xy * 2. - 1.) * .30 * smoothstep(1.2, .2, px)
            + (textureGrad(uSnowN, rimG * (13. / 91.), rimGx * (13. / 91.), rimGy * (13. / 91.)).xy * 2. - 1.) * .22;
    slope -= sn * (.55 * rim * sqrt(1. + dot(slope, slope)));
    rimMap = textureLod(uDemMapI, (wp.xz - uDemI.xy) * uDemI.z + uDemI.w, 0.).rgb;
  }
  vec3 Nb = normalize(vec3(-slope.x, 1., -slope.y)); // the form, without prints, clods and grain
  float rockAmt = sl.z;
  // Snow lying on rock (the baked value is about 0.7 there, 1 on bare rock)
  // ends in a thin, ragged edge, not along the cells of the lattice: within a
  // hand's width of the edge the value is rebuilt from its blurred copy and
  // noise, so that rock shows through the last of the snow and patches of
  // snow hold on the rock. (Not on a steep face: one cell of the lattice
  // spans a metre of height there and the snow would run up the wall.)
  float rockE = smoothstep(.55, .68, slC.z) * (1. - smoothstep(.93, .99, slC.z)) * (1. - smoothstep(.6, 1.2, length(sl.xy)));
  if (rockE > 0.) {
    float rn = .65 * vnoised(wp.xz * 13. + wp.y * 7.).x + .35 * vnoised(wp.xz * 41. + 3.7).x;
    rockAmt = mix(rockAmt, .73 + ((slC.z - .7) / .3 - .5 + (rn - .5) * .9) * .12, rockE);
  }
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
  float snowHere = 1. - smoothstep(.715, .745, rockAmt); // full relief on the snow of a ledge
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
  // (Neither scan is level: its normals lean about ten degrees one way on
  // average. Left in, all snow near the camera leans with them, toward the sun
  // as it happens, and is lit as a slope: the lean is taken out.)
  vec2 ga = -ta.xy / max(ta.z, .3) - SNOWN_LEAN, gb = -tb.xy / max(tb.z, .3) - SNOWN_LEAN, gt = -tt.xy / max(tt.z, .3) - CRUSTN_LEAN;
  float fFine = smoothstep(.0036, .0012, px);
  vec2 texF = vec2(.8 * gb.x - .6 * gb.y, .6 * gb.x + .8 * gb.y) * (1. - .5 * im) * fFine;
  vec2 texS = ga * 1.15 * smoothstep(.024, .006, px) * (1. - im) + texF;
  texS += gt * 1.9 * im;
  slope += (micro * .45 + texS) * snowHere * rough;
  vec3 N = normalize(vec3(-slope.x, 1., -slope.y));
  float texA = mix(dot(texture(uSnowD, qa).rgb, vec3(.333)) / .39, dot(texture(uCrustD, qt).rgb, vec3(.333)) / .485, im);
  // The finest layer of the scan carries the grain itself: pits between
  // crystals are darker. It is only resolved within a couple of metres.
  float grainA = dot(texture(uSnowD, qb).rgb, vec3(.333)) / .39;

  // Scoured layering that follows the surface contours.
  float lay = sin((wp.y + .012 * r2.x) * 260.);
  vec3 snowAlb = mix(vec3(.900, .915, .940), SNOW_ALB, nearK2);
  snowAlb *= 1. - .028 * smoothstep(.55, 1., lay) * fRip * (1. - im);
  // Wind-packed snow is not one tone: hard scoured streaks are a little
  // greyer and glossier than the soft snow lying between them.
  float pack = .5 + (.5 * (r2.x + lu.x) - .5) * BAND(.087);
  snowAlb *= 1. + .14 * (pack - .5) * (1. - im);
  snowAlb = mix(snowAlb, PACK_ALB, im * .55);
  snowAlb *= mix(1., clamp(texA, .7, 1.2), .3 + .2 * nearK);
  snowAlb *= mix(1., clamp(grainA, .6, 1.25), .5 * fFine);
  if (rim > 0.) snowAlb = mix(snowAlb, vec3(.900, .915, .940) * (1. + .07 * (vnoise3(wp / 27.) - .5) * smoothstep(14., 6., px)), rim);
  float deep = smoothstep(-.07, -.19, ih) * im;
  s.gloss = mix(.2, .62, deep) + .12 * im + .22 * comp + .14 * (.5 - pack) * (1. - im);
  s.snow = 1.;
  s.spark = snowGlint(p, N, normalize(V + uSunDir), px) * smoothstep(7., 2.5, dist) * smoothstep(.012, .006, px) * (1. - .5 * max(deep, comp)) * 1.6;
  // Snow walls light each other, so a hollow loses far less light than it
  // loses sky, and the deepest puncture is no darker than a print's floor.
  // (How much of that light there is depends on the sunlit snow about: read
  // from the map of sunlit ground, a hand wide, a stride wide and, for the
  // trodden line, a metre or two wide. Three lookups.)
  vec2 luv = (wp.xz - uShLitR.xy) * uShLitR.z;
  float lfade = smoothstep(0., .16, min(min(luv.x, luv.y), 1. - max(luv.x, luv.y)));
  vec2 litT = vec2(textureLod(uShLit, luv, 2.).r, textureLod(uShLit, luv, 4.).r), litN = litT * lfade;
  float litW = mix(1., smoothstep(.04, .40, litT.y), lfade);
  float litA = mix(1., smoothstep(.03, .25, textureLod(uShLit, luv, 5.).r), lfade);
  float occ = max(cav * mix(1., sl.w, .7) * (1. - TRENCH_OCC.x * trench * (1. - .7 * litA)), TRENCH_OCC.y);
  s.ao = mix(occ / (1. - .75 * (1. - min(occ, 1.))), rimMap.g, rim);
  s.alb = snowAlb;
  if (rockAmt > .01) {
    vec3 Nr;
    float rk, crack, amb;
    vec3 ra = nearRock(wp, N, rockAmt, px, Nr, rk, crack, amb);
    s.alb = mix(s.alb, ra, rk);
    s.N = normalize(mix(N, Nr, rk));
    s.gloss = mix(s.gloss, .12, rk);
    s.snow = 1. - rk;
    s.spark *= 1. - rk;
    // The baked occlusion is measured for the snow at the foot of a wall; the
    // face itself stands open to the sky on its own side and to the sunlit snow
    // and rock beyond, which the ambient term for the ground does not count.
    s.ao = mix(s.ao, mix(s.ao, 1., .25) * amb * (1. - .6 * crack), rk);
  } else {
    s.N = N;
  }
  // ---- sun and shadow
  // The modelled surface decides what is in shadow; the shading detail only
  // turns the light down smoothly. (Testing the detailed normal instead flips
  // single pixels in and out of shadow all along a grazing slope.)
  vec3 Nm = normalize(vec3(-mslope.x, 1., -mslope.y));
  float ndl = dot(s.N, uSunDir), ndlM = dot(Nm, uSunDir);
  // The shadow maps are read a little above the surface. Where the snow faces
  // the sun that is 1.5 mm, so small things keep their shadows; where the sun
  // only grazes it, relief too fine to draw would scatter single shadowed
  // pixels over the slope, and the lookup clears it.
  // (The facets of the mesh follow the unsmoothed slope, so that counts too.)
  float graze = 1. - smoothstep(.04, .22, min(ndlM, dot(normalize(vec3(-sl.x, 1., -sl.y)), uSunDir)));
  vec3 Nl = normalize(mix(s.N, Nm, s.snow));
  float lift = mix(.004, .0015 + graze * clamp(2.5 * px, .0065, .03), s.snow);
  sh = ndl > -.05 || ndlM > -.14 ? sunShadow(wp + Nl * lift, uShBias.x, uShBias.y) : 0.;
  // Snow turns away from the sun gradually: light leaks a little way round.
  sh *= mix(step(-.05, ndl), smoothstep(-.14, .05, ndlM), s.snow);
  sh = min(sh, mix(1., rimMap.r, rim));
  // The sun on snow, in place of the shared cosine law (s.soft = 0 leaves
  // that plain). The falloff has a smooth zero instead of a hard one and is a
  // little softer than the cosine: level snow under a low sun is rough, and
  // what the camera sees of it is mostly the sides of grains and ripples that
  // face the sun. A grain or pit turned away from the sun keeps most of the
  // light of the surface it sits in, which reaches it through the snow.
  s.soft = .3 * rim;
  vec2 lamS = .5 * (vec2(ndl, ndlM) + sqrt(vec2(ndl, ndlM) * vec2(ndl, ndlM) + .0025));
  vec2 difS = SNOW_SUN.y * pow(max(lamS, vec2(1e-4)), vec2(SNOW_SUN.x));
  float direct = sh * max(difS.x, .72 * difS.y);
  // ---- sunlight around a point
  // A shadow a few centimetres across on sunlit snow is not dark, and neither
  // is a hollow the sun only grazes: sunlight travels sideways through the
  // snow and off the lit grains around, and fills both to a pale warm grey.
  // How much depends on how much of the snow about the point is in the sun,
  // read from the map of sunlit ground at two sizes (litN, above). Deep inside
  // a wide shadow both read zero and nothing is added. It is a floor under the
  // direct light, not an addition to it: fully lit snow is left as it was.
  float fill = max(SNOW_FILL * smoothstep(.35, .95, litN.x) + SNOW_FILLW * smoothstep(.15, .85, litN.y), SNOW_GRAZE * sh * mix(1., smoothstep(.2, .7, litT.x), lfade)) * min(occ, 1.) * s.snow;
  float d2 = direct * direct, f2 = fill * fill;
  float lightS = sqrt(sqrt(d2 * d2 + f2 * f2));
  vec3 nearAdd = (1. - rim) * (uSunCol * (direct - sh * clamp(ndl, 0., 1.)) + uSunCol * SNOW_FILLC * (lightS - direct));

  // ---- light in the shade
  // A point in shadow has something standing between it and the sun, and
  // that hides part of the sky as well: snow in shadow gets a share of the
  // shared ambient term. The shared law also takes a third of the sky from
  // every face turned toward the sun, which suits a rock wall; a snow slope in
  // shadow faces bright country whichever way it looks, so here the sky
  // depends less on the facing (ambK undoes the shared factor). The steep
  // sides of prints, clods and plates get less than their tops: steep against
  // the form they sit on, so an open slope is not darkened.
  // Snow that the sun only grazes is in shade too, grain by grain: what is
  // seen of it is lit crests and the shadowed pits between them, and the pits
  // get the light of a shadow, not that of open ground. So the share of the
  // surface in the sun, not the shadow maps alone, says how much of it takes
  // the shade's light: half-lit snow then lies between the sunlit colour and
  // the shade's, cream and then amber-grey, where a full blue sky on top of a
  // weak sun made it blue-grey.
  float self = 1. - smoothstep(SNOW_SELF.x, SNOW_SELF.y, difS.y);
  float inShade = (1. - sh * (1. - self)) * s.snow * (1. - rim);
  float up = clamp(dot(s.N, Nb), 0., 1.);
  float nf = max(dot(s.N, normalize(vec3(-uSunDir.x, .55, -uSunDir.z))), 0.) - .46;
  float skyShared = .5 + .5 * s.N.y + .75 * nf, skySnow = .75 + .25 * s.N.y + .20 * nf;
  float ambK = mix(1., SNOW_SHADE * mix(1., max(up * up, .3), SNOW_FORM) * skySnow / max(skyShared, .12), inShade);
  // The light in a shadow has a direction all the same: what casts the shadow
  // stands on the sun's side and hides that part of the sky, so most of it
  // comes from above and from the open side. Grain, crust and ripples show by
  // it (the facets turned up and outward are lighter, those turned in under
  // the obstruction darker), and so, more gently, do the walls of prints.
  vec3 Lopen = normalize(vec3(-uSunDir.x, 1.1, -uSunDir.z));
  float tilt = -dot(micro * (.45 * SNOW_GRAIN.x) + (texS - .7 * texF) * SNOW_GRAIN.y, Lopen.xz) * (snowHere * rough) + SNOW_GRAIN.z * dot(Nm - Nb, Lopen);
  ambK *= 1. + clamp(tilt, -.55, .55) * inShade;
  // The terms above darken each wall of each print in the trodden line for
  // its facing, and together they make the line in a wide shadow darker than
  // the film's (boxes inside it at 8 s and 10 s): the walls stand a hand apart
  // and light one another. This gives some of it back. Between sunlit banks
  // the strip is lit by them instead (below).
  ambK *= 1. + TRENCH_LIFT * trench * inShade * (1. - litA);
  // What it gets besides is the light of sunlit snow around it: little in a
  // wide shadow, a good deal on the floor of a trench cut into the ground (the
  // baked sky visibility is low there), whose other wall stands in the sun.
  // The trodden strip on open snow has no such wall: when it lies in shade, it
  // is the shade of the forms beside it, and its floor sees little but sky.
  // Both measures come from the height data, so nothing here follows the
  // outline of a shadow.
  float cut = trench * (1. - smoothstep(.55, .75, sl.w)), rut = trench - cut;
  // (Whether it does is read from the map of sunlit ground: under the
  // buttress the whole bank is in shade and the steps kicked into it get
  // nothing.)
  float back = inShade * (1. - .6 * rut + SNOW_CUT * smoothstep(.3, .8, cut) * litW + SNOW_RUT * rut * litA);
  // (shade() leaves out, by this much, the two terms it keeps for rock: the
  // flat 2 % of the sun in a shadow and the light of sunlit ground under a
  // steep face. The light above stands in their place.)
  gSnowShadow = inShade;
  float hol = clamp((1. - cav * (1. - .5 * trench)) * 2.2, 0., 1.);
  nearAdd += uBounce * mix(vec3(1.), SNOW_DEEP * SNOW_DEEP * SNOW_DEEP, hol) * (SNOW_BACK * back * min(s.ao, 1.));

  // ---- light inside the snow
  // What survives several bounces between snow walls is a little bluer, and
  // so is the crushed, glazed snow on the floor of a deep print. Direct sun on
  // either comes straight back white.
  vec3 albS = snowAlb * mix(vec3(1.), SNOW_DEEP, hol * (1. - .7 * sh));
  albS *= mix(vec3(1.), SNOW_DEEP * SNOW_DEEP, deep * (.3 + .4 * c1.x) * (1. - sh) * (1. - sh));
  // Trodden snow is crushed and glazed: the sun comes back off its surface
  // nearly as white as off loose snow, but the sky's light goes in deeper and
  // comes out weaker and bluer. In shade the track is a dark blue band.
  albS *= mix(vec3(1.), PACK_SHADE, im * inShade * (1. - .7 * litA));
  s.alb += (albS - snowAlb) * s.snow;
  s.ao *= ambK;
  nearAdd *= albS * s.snow;
#else
  // ---- terrain beyond the climber's ridge: real elevation data
  // (Between samples a varying can overshoot its range at a triangle's edge.)
  vec4 aux = vec4(clamp(vAux.xyz, 0., 1.), vAux.w);
  float W = aux.x;
  vec2 uvI = (wp.xz - uDemI.xy) * uDemI.z + uDemI.w;
  vec2 uvO = (wp.xz - uDemO.xy) * uDemO.z + uDemO.w;
  vec2 eI = min(uvI, 1. - uvI);
  float inI = smoothstep(60., 460., min(eI.x, eI.y) / uDemI.z);
  vec2 slope = mix(texture(uDemSlopeO, uvO).xy, texture(uDemSlopeI, uvI).xy, inI);
  vec3 maps = mix(texture(uDemMapO, uvO).rgb, texture(uDemMapI, uvI).rgb, inI);
  // The country over a hundred metres and more: how it bulges (summits and
  // crests) and how much of it is in the sun.
  vec3 wide = textureLod(uDemMapI, uvI, 4.).rgb;
  float bulge = (.5 - wide.b) * inI;
  vec3 vn = normalize(vNormal);
  // Where the mesh carries crag and its triangles are a few pixels wide,
  // their own faces sharpen the smooth normal: rock breaks along planes.
  vec3 ng = cross(dFdx(wp), dFdy(wp));
  ng = normalize(ng.y < 0. ? -ng : ng + vec3(0., 1e-9, 0.));
  vn = normalize(mix(vn, ng, .55 * aux.y * smoothstep(3., 7., uCell / px) * step(.05, ng.y)));
  slope = mix(slope, -vn.xz / max(vn.y, .05), aux.y);
  float s0 = length(slope);
  vec2 fl = slope / max(s0, 1e-3); // fall line, uphill
  vec2 bw = fl * fl;
  float cv = maps.b - .5 + .9 * aux.w * aux.y;
  // Two noises about zero. The finer one fades out before it would turn into
  // pixel noise and is not evaluated where it has.
  float f27 = smoothstep(14., 6., px);
  float n0 = vnoise3(wp / 140.) - .5, n1 = 0.;
  if (f27 > 0.) n1 = (vnoise3(wp / 27.) - .5) * f27;
  float rockOK = smoothstep(.35, .9, W);
  float far1 = smoothstep(300., 2500., dist);

  // Scanned rock projected from the two sides, so strata stay near level on
  // faces. Rock looks alike at every scale, so the scans are laid on at two
  // sizes picked from the pixel footprint: their blocks and ledges stay a few
  // pixels wide however far away the wall is. cliff_side carries the even
  // steps of the size ladder and rock_face_04 the odd ones; each is at zero
  // weight when it changes size.
  float lv = clamp(log2(px * 3.2) * .7, -2., 5.);
  float kA = 2. * floor(lv * .5 + .5), kB = 2. * floor(lv * .5) + 1.;
  float wA = 1. - abs(lv - kA), wB = 1. - wA;
  float sA = exp2(-1.433 * kA) / 46., sB = exp2(-1.433 * kB) / 46.;
  vec2 uax = vec2(wp.z, .17 * wp.z - wp.y) * sA, uaz = vec2(wp.x, -.13 * wp.x - wp.y) * sA + .37;
  vec2 ubx = vec2(wp.z, -.21 * wp.z - wp.y) * sB + .61, ubz = vec2(wp.x, .15 * wp.x - wp.y) * sB;
  // Far faces want the scans a little soft, or they mottle at pixel scale.
  float sf = smoothstep(1., 4., px), sb = 1.4 * sf;
  vec2 ax = texture(uRockN, uax, sb).xy * 2. - 1., az = texture(uRockN, uaz, sb).xy * 2. - 1.;
  vec2 bx = texture(uRock2N, ubx, sb).xy * 2. - 1., bz = texture(uRock2N, ubz, sb).xy * 2. - 1.;
  // Minified to a few pixels per block the scans lose relief: put it back.
  // Not all of it far off: through kilometres of air the finest relief of a
  // face is lost first, and a distant wall is softer than a near one.
  float soft = smoothstep(150., 1500., dist), dK = mix(1., FAR_SOFT, soft);
  vec3 dS = (vec3(0., ax.y, ax.x) * bw.x + vec3(az.x, az.y, 0.) * bw.y) * (wA * mix(4.0, 2.7, sf) * dK)
          + (vec3(0., bx.y, bx.x) * bw.x + vec3(bz.x, bz.y, 0.) * bw.y) * (wB * mix(3.1, 2.1, sf) * dK);
  vec3 cA = texture(uRockD, uax, sb).rgb * bw.x + texture(uRockD, uaz, sb).rgb * bw.y;
  vec3 cB = texture(uRock2D, ubx, sb).rgb * bw.x + texture(uRock2D, ubz, sb).rgb * bw.y;
  float lum = wA * dot(cA, vec3(.3, .5, .2)) / .105 + wB * dot(cB, vec3(.3, .5, .2)) / .066;

  // The data resolves 10 m and reads as smooth cones. Break steep ground into
  // planar facets at three scales: buttresses taller than wide, blocks and
  // ledges wider than tall, and rubble close up. The lattices are turned off
  // the world axes and bent by the noises and the scan, so creases wander;
  // each scale fades out below a few pixels and is skipped where it has. The
  // steeper the ground, the harder it is broken: open snow slopes stay whole.
  vec3 N0 = normalize(vec3(-slope.x, 1., -slope.y));
  float face = smoothstep(.5, 1.1, s0) * rockOK;
  float w1 = smoothstep(13., 5., px), w2 = smoothstep(8., 3., px), w3 = smoothstep(2., .7, px);
  vec3 Nf = N0;
  float gully = 0., couloir = 0.;
  if (face * (w1 + w2 + w3) > 0.) {
    const mat3 FR = mat3(0., .8, .6, -.8, .36, -.48, -.6, -.48, .64);
    vec3 tl, tp = vec3(0.), q; float ed, va;
    if (w1 > 0.) {
      q = wp + n0 * vec3(34., 12., -26.) + n1 * vec3(-18., 20., 16.) + dS * 7.;
      facet(FR * (q * vec3(1., .6, 1.)) / 64., tl, ed, va);
      tp = tl * (.68 * w1 * mix(1., .6, soft));
      gully = w1 * smoothstep(.10, .02, ed) * clamp(va * .8, -1., 1.);
      // The creases that are gullies, as wide as snow lying in them would be.
      couloir = w1 * smoothstep(.34, .08, ed) * clamp(va * 1.3, 0., 1.);
    }
    if (w2 > 0.) {
      q = wp + n1 * vec3(11., -14., 9.) + dS * 2.2;
      facet(FR * (FR * (q * vec3(1., 1.5, 1.))) / 19., tl, ed, va);
      tp += tl * (.60 * w2);
      gully += w2 * smoothstep(.13, .03, ed) * clamp(va * .8, -1., 1.);
    }
    if (w3 > 0.) {
      q = wp + dS * .8;
      facet((q * vec3(1., 1.3, 1.)) * FR / 6.2, tl, ed, va);
      tp += tl * (.50 * w3);
    }
    tp *= face * (.25 + .75 * smoothstep(.8, 1.7, s0)) * mix(1., .8, soft);
    Nf = normalize(N0 + tp - N0 * dot(tp, N0));
    Nf.y = max(Nf.y, .03);
  }
  float sF = min(length(Nf.xz) / Nf.y, 6.);

  // ---- where the snow lies
  // The ground holds more of it higher up and on summits and crests; low
  // down, the aprons under the faces and the slopes of the glaciers are fed
  // from above and stay white as steep as snow will lie. The highest ground
  // is white almost however steep it stands: the caps of the summits.
  float alt = smoothstep(-400., 600., wp.y);
  float crest = smoothstep(.05, .18, bulge) * smoothstep(-100., 450., wp.y);
  float low = smoothstep(-500., -720., wp.y) * smoothstep(.02, -.03, bulge);
  float cap = smoothstep(SNOW_CAP.x, SNOW_CAP.y, wp.y);
  // The ranges beyond the basin stand in more snow than the walls around it.
  float outer = smoothstep(3600., 5200., length(wp.xz));
  // Open slopes, caps and aprons are covered up to a limiting steepness; a
  // hollow counts as gentler than it is. Coarse data averages slopes down,
  // so its limit is lower.
  float lim = .40 + .42 * smoothstep(-100., 600., wp.y) + .55 * crest + .40 * low + .70 * cap + .45 * outer;
  float st = s0 - (cv > 0. ? mix(.9, 2.4, alt) : 1.1) * cv + .20 * n0 + .10 * n1 + .45 * (1. - inI);
  float aa = .04 + .018 * px;
  float cover = 1. - smoothstep(lim - aa, lim + aa, st);
  // Steeper ground sheds it, and what stays follows the build of the face.
  // It lies on the shelves of the rock: the scans' own ledges (their normals,
  // before the softening), which the rock between is shaded by too, a few
  // pixels long at any distance; more of them along some beds than others
  // (lenses of noise that follow the bedding, which dips gently). It fills
  // the gullies between the facets as lines down the face and the hollows of
  // the ground itself. One sum and one threshold, and the threshold is set by
  // how much of the face is to be white: most of it under a summit or a
  // crest, less and less down the wall, least where the wall is steepest and
  // on faces the sun does not reach at this hour (the steep dark ones).
  float wall = smoothstep(lim, lim + 1.5, st);
  // (The lattice of the noise is turned off the axes and bent, or its cells show.)
  vec2 lp = vec2(.8 * wp.x + .6 * wp.z, .8 * wp.z - .6 * wp.x) + n0 * vec2(70., -50.) + n1 * vec2(-22., 18.);
  float bedc = wp.y - .30 * wp.x + .18 * wp.z + 34. * n0 + 10. * n1;
  float fm = smoothstep(10., 5., px);
  float pat = SNOW_PAT.y * (vnoise3(vec3(lp.x / 56., bedc / 27., lp.y / 56.) + 7.) - .5);
  if (fm > 0.) pat += .7 * fm * (vnoise3(vec3(lp.x / 23., bedc / 9.5, lp.y / 23.) + 31.) - .5);
  pat += SNOW_PAT.x * face * clamp(dS.y / dK, -1.1, 1.1) + SNOW_PAT.z * couloir + SNOW_PAT.w * clamp(cv, -.08, .12);
  float sunny = min(maps.r, aux.z);
  float want = mix(SNOW_WANT.x, SNOW_WANT.y, smoothstep(-200., 700., wp.y)) + .30 * crest + .30 * cap + .30 * outer
    - SNOW_WANT.z * smoothstep(1.3, 2.6, s0) - SNOW_WANT.w * (1. - sunny);
  float thr = (.5 - want) * 1.1;
  float aL = clamp(.016 * px, .05, .16);
  float led = smoothstep(thr - aL, thr + aL, pat) * smoothstep(.0, .06, want);
  // And pockets: facets that lie well back, and the creases between facets.
  float fs = sF - .7 * max(gully, -.2);
  float pocket = (1. - smoothstep(lim * .62 - .05, lim * .62 + .12, fs)) * (1. - .6 * wall) * face * (1. - .5 * aux.y) * mix(.8, .5, soft) * (.55 + .45 * sunny);
  float snowAmt = max(cover, max(led, pocket));
  float rk = (1. - snowAmt) * rockOK;

  vec2 sn = (texture(uSnowN, wp.xz / 13.).xy * 2. - 1.) * .30 * smoothstep(1.2, .2, px) + (texture(uSnowN, wp.xz / 91.).xy * 2. - 1.) * .22;
  vec3 Nm = normalize(mix(N0, Nf, mix(.45, 1., rk)));
  // Snow on the shelves of a face lies much flatter than the face: under a
  // low sun it takes a third of the light the wall does, and is no brighter
  // than the rock around it; only the caps and slopes turned to the sun glare.
  float shelf = (1. - rk) * (1. - cover) * face;
  vec3 N = normalize(Nm + rk * dS + (1. - rk) * vec3(sn.x, 0., sn.y) * .55 + vec3(0., 1.7 * shelf * sunny, 0.));
  // (A normal that points below the horizon would take more sky light away
  // than the ground gives back.)
  N.y = max(N.y, .04);
  N = normalize(N);

  // ---- light and tone
  float lit = sunny;
  float broad = textureLod(uDemMapO, uvO, 1.5).r;
  // Facets turned away from the low sun, or nearly edge-on to it, stand in
  // their own or each other's shadow: whole facets, with clean edges.
  // Snow that sits on a broken face shares its facets' shadows.
  sh = lit * mix(1., smoothstep(-.10 * far1, mix(.28, .22, far1), dot(Nf, uSunDir)), max(rk, face * (1. - cover)) * mix(.95, .50, far1));
  // A slope turned away from the sun is in its own shade whatever the baked
  // map says: it gets the sky's light, not the glare off sunlit ground.
  sh *= smoothstep(-.06, .10, dot(Nm, uSunDir));
  // Sunlight on low ground has come down through the valley haze at a low
  // angle and lost part of itself there (see applyHaze).
  sh *= exp(-min(HAZE_K * HAZE_H / max(uSunDir.y, .05) * max(exp(-max(wp.y, -1100.) / HAZE_H) - 1., 0.), 2.5));
  // Grey-brown rock of one tone; the scans only mark its joints and beds.
  float tone = 1. + mix(.55, .45, soft) * (clamp(lum, .5, 1.6) - 1.);
  vec3 ra = vec3(.176, .168, .160) * tone * (1. + .16 * n0);
  // Close by, rock in the sun is dark; further off the air lifts it.
  ra *= mix(vec3(1.), mix(vec3(.52, .55, .66), vec3(1.17, 1.15, 1.13), far1), sh);
  // Far snow: warm white in the sun, the blue of the sky out of it.
  vec3 snowAlb = vec3(.900, .915, .940) * (1. + .07 * n1) * mix(vec3(1.), mix(vec3(.86, .96, 1.12), vec3(.98, 1.03, 1.13), sh), far1);

  // Glacier and firn. Where gentle ice rolls over a convex step it opens in
  // sets of crevasses across the flow; faint streaks run along it. Both are
  // laid out per 170 m cell along the broad fall line, so they run straight
  // instead of ringing bumps; the finer noise bends them, each set has its
  // own spacing and is cut into strokes of its own length, and the sets stand
  // in patches with open ice between.
  float ice = (1. - rk) * smoothstep(.02, .06, s0) * smoothstep(.75, .42, s0) * inI;
  // The floor of the basin and of the trough that leads out of it: its ice
  // is crevassed in patches whether it rolls or not.
  float basin = smoothstep(-350., -750., wp.y) * smoothstep(.6, .3, s0);
  float flr = basin * smoothstep(.30, .16, s0);
  float crev = 0.;
  if (ice > 0.) {
    vec2 gs = textureLod(uDemSlopeI, uvI, 3.5).xy;
    float gl = length(gs);
    vec2 gf = gs / max(gl, .02);
    float roll = textureLod(uDemMapI, uvI, 2.5).b - .5;
    float field = smoothstep(-.004, -.032, roll) * smoothstep(.02, .05, gl);
    vec2 g = wp.xz / 170., gi = floor(g), gr = g - gi, gu = gr * gr * (3. - 2. * gr);
    float lw = max(.16, 1.3 * px / 22.), lns = 0., stk = 0.;
    for (int k = 0; k < 4; k++) {
      vec2 o = vec2(float(k & 1), float(k >> 1)), hh = hash22(gi + o), d = (gr - o) * 170.;
      vec2 wv = mix(1. - gu, gu, o);
      float wgt = wv.x * wv.y;
      float along = dot(d, vec2(-gf.y, gf.x));
      float a = dot(d, gf) / (22. * (.6 + .9 * hh.y)) + hh.x * 5. + 1.3 * n0 + .45 * n1;
      float stroke = smoothstep(.30, .55, abs(fract(along / (70. + 90. * hh.x) + hh.y * 3. + a * .13) - .5) * 2.);
      // Which cells carry a set: most where the ice rolls over a step, one in four on the floor.
      float set = fract(hh.x * 13.7 + hh.y * 7.1);
      lns += wgt * max(step(.3, set) * field, step(.74, set) * flr) * stroke * (1. - smoothstep(lw * .25, lw, abs(fract(a) - .5) * 2.));
      stk += wgt * abs(fract(along / (11. + 22. * hh.y) + hh.x * 9.) - .5);
    }
    crev = ice * lns * min(1., .3 / lw) * smoothstep(-.12, .03, n0 + .4 * n1) * smoothstep(60., 16., px);
    snowAlb *= 1. - ice * smoothstep(30., 8., px) * .10 * (stk - .25);
  }
  snowAlb = mix(snowAlb, vec3(.20, .30, .44), crev * .9);
  // The valley glaciers are old grey ice under a skin of snow, and the floor
  // of a basin walled in on three sides sees half the sky: darker than open
  // snow and, out of the sun, the deep blue of what sky it does see. Down the
  // trough (its floor falls away from the basin's) the walls stand back, the
  // floor sees more sky and is paler and greyer; bands of dirtier and cleaner
  // ice run along it with the flow.
  float down = smoothstep(-900., -1050., wp.y);
  vec2 buv = vec2(dot(wp.xz, vec2(-.276, .961)) / 1100., dot(wp.xz, vec2(.961, .276)) / 9000.);
  float bands = texture(uSnowN, buv).x - textureLod(uSnowN, buv, 12.).x; // about the texture's own mean
  snowAlb *= 1. + (.16 * n0 + .9 * bands * smoothstep(40., 12., px)) * basin;
  snowAlb *= 1. - mix(mix(vec3(.38, .15, .0), vec3(.12, .06, .02), down), vec3(.14), sh) * basin;
  snowAlb *= mix(vec3(1.), vec3(1.08, 1.0, .90), basin * down * (1. - sh));

  // Out of the sun, light comes from the sky and from sunlit ground across
  // the way; a steep face sees more of that ground than the sky term allows
  // for. A whole face in shadow looks out on open sky and is blue-grey, never
  // black. A facet shadowed on a sunlit crag looks into rock and stays dark.
  // Snow in shadow close by takes a little warm light from the ground beside
  // it and is less blue than the sky alone would leave it.
  float dark = 1. - sh, wf = (.07 + .93 * pow(1. - N.y, 1.5)) * dark;
  float open = 1. - smoothstep(.12, .40, mix(broad, wide.r, inI));
  vec3 liftR = mix(mix(vec3(.5, .45, .45), vec3(5.6, 7.0, 8.3), open), mix(vec3(2.6, 2.4, 2.3), vec3(15., 17.5, 21.5), open), far1);
  vec3 liftS = mix(mix(vec3(.38, .10, -.05), vec3(.03), smoothstep(60., 600., dist)), vec3(.24, .29, .38), far1 * (1. - basin)) * dark;
  s.alb = mix(snowAlb * (1. + liftS), ra * (1. + liftR * wf), rk);
  s.N = N;
  s.gloss = mix(.2, .1, rk);
  s.snow = 1. - rk;
  s.soft = .3;
  s.spark = 0.;
  s.ao = maps.g * (1. - .2 * rk * clamp(1.15 - lum, 0., 1.)) * (1. - .30 * rk * max(gully, 0.)) * (1. - .45 * crev) * (1. - aux.y * clamp(aux.w * 1.6, 0., .45)) * (1. - mix(.52, .22, down) * basin * dark);
  // A long sight line to ground in shadow still runs mostly through sunlit
  // air: the further off, the more of the bright haze it gathers.
  hazeLit = mix(mix(.25, .6, far1), 1., broad);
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
      // The terrain is one sheet, not a closed body, so it is drawn into the
      // shadow maps by both sides (here and in the two materials below). Drawn
      // by the faces turned away from the sun alone, snow that leans on a rock
      // face or lies in a trench under a sunward wall has nothing in front of
      // it in the map and stays lit.
      const depth = new THREE.ShaderMaterial({ uniforms, vertexShader: VERT_CLIP, fragmentShader: FRAG_DEPTH, side: THREE.DoubleSide });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.frustumCulled = false;
      mesh.userData.depthMaterial = depth;
      this.clip.push({ mesh, uniforms, cell: 0.01 * (1 << l) });
    }
    this._buildStatic();
  }

  _staticMaterial(nearTex, inner, cell = 1) {
    const uniforms = { ...this.uni, uInner: { value: inner }, uCell: { value: cell } };
    const mat = new THREE.ShaderMaterial({ uniforms, vertexShader: VERT_STATIC, fragmentShader: FRAG, defines: nearTex ? { NEARTEX: 1 } : {} });
    const depth = new THREE.ShaderMaterial({ uniforms, vertexShader: VERT_STATIC, fragmentShader: FRAG_DEPTH, side: THREE.DoubleSide });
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
    // Heights of the meshes built so far, finest first, for the sun test below.
    const grids = [];
    const meshH = (x, z) => {
      for (let q = grids.length - 1; q >= 0; q--) {
        const G = grids[q], gx = (x - G.x0) / G.c, gz = (z - G.z0) / G.c;
        if (gx >= G.hx0 + 1 && gx <= G.hx1 - 1 && gz >= G.hz0 + 1 && gz <= G.hz1 - 1) continue; // a finer level has it
        if (gx < -1 || gz < -1 || gx >= G.nx + 1 || gz >= G.nz + 1) return NaN;
        const i = Math.floor(gx), j = Math.floor(gz), fx = gx - i, fz = gz - j, k = (j + 1) * G.W + i + 1;
        return (G.H[k] * (1 - fx) + G.H[k + 1] * fx) * (1 - fz) + (G.H[k + G.W] * (1 - fx) + G.H[k + G.W + 1] * fx) * fz;
      }
      return T.height(x, z);
    };
    const sunL = Math.hypot(SUN[0], SUN[2]), sunX = SUN[0] / sunL, sunZ = SUN[2] / sunL, sunT = SUN[1] / sunL;
    const MARCH = [1, 2, 3, 4.5, 6.5, 9, 13, 18, 26, 37, 52, 74]; // cells toward the sun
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
      // The hole for the finer level, in whole lattice points. (Left as the
      // quotients, one of them comes out a hair under a whole number at
      // level 7: the lattice row on that edge of the hole then counts as
      // inside it and is left out, and the row of cells beside it is built
      // on vertices that do not exist: a strip of ground missing and, where
      // a driver draws such triangles at all, a fan of slivers across the view.)
      const hx0 = Math.round((prev.x0 - b.x0) / c), hx1 = Math.round((prev.x1 - b.x0) / c), hz0 = Math.round((prev.z0 - b.z0) / c), hz1 = Math.round((prev.z1 - b.z0) / c);
      for (let j = -1; j <= nz + 1; j++) for (let i = -1; i <= nx + 1; i++) {
        if (i > hx0 + 1 && i < hx1 - 1 && j > hz0 + 1 && j < hz1 - 1) continue; // inside the hole
        const k = (j + 1) * W + i + 1;
        H[k] = macroHeight(b.x0 + i * c, b.z0 + j * c);
        RL[k] = lastRelief();
      }
      const at = (i, j) => H[(j + 1) * W + i + 1];
      grids.push({ x0: b.x0, z0: b.z0, c, nx, nz, W, H, hx0, hx1, hz0, hz1 });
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
        // The baked light maps hold the data's 10 m shape. What the crag
        // relief adds is tested here, per vertex: does the mesh itself block
        // the sun, and does the vertex sit in a hollow of it.
        const dw = demWeight(x, z), rl = Math.min(1, RL[(j + 1) * W + i + 1] * 1.5);
        let sun = 1, hol = 0;
        if (level <= 11) {
          for (let m = 0; m < MARCH.length; m++) {
            const dd = MARCH[m] * c, hs = meshH(x + sunX * dd, z + sunZ * dd);
            if (hs !== hs) break; // beyond this level: the baked map covers it
            const v = 1 + (h + 0.25 * c + dd * sunT - hs) / (0.6 * c + 0.03 * dd);
            if (v < sun) { sun = v; if (sun <= 0) { sun = 0; break; } }
          }
          if (rl > 0) hol = ((at(i - 1, j) + at(i + 1, j) + at(i, j - 1) + at(i, j + 1)) * 0.25 - at(i, j)) / c;
        }
        aux.push(dw, Math.max(1 - dw, rl), sun, hol);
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
      g.setAttribute('aAux', new THREE.BufferAttribute(new Float32Array(aux), 4));
      g.setIndex(new THREE.BufferAttribute(new Uint32Array(idx), 1));
      const { mat, depth } = this._staticMaterial(false, empty, c);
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
      fragmentShader: FRAG_DEPTH, side: THREE.DoubleSide,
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
