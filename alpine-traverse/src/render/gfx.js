// Frame orchestration: shared lighting uniforms, sun shadow cascades, sky,
// far/near depth partition and the camera (post) pass that develops the frame.
import * as THREE from 'three';
import { SUN, NEAR } from '../sim/terrain.js';
import { POSE } from '../sim/player.js';
import { COMMON } from './glsl.js';
import { TerrainRender } from './terrainRender.js';

const H_FOV = 85; // degrees, rectilinear

const SKY_FRAG = /* glsl */ `
${COMMON}
uniform float uFade;
varying vec3 vDir;

// Thin cirrus on a sheet far overhead, worked out in the wind frame (x runs
// downwind): mares' tails in loose flocks, threads of fibre in bands and as a
// faint veil around the flocks. Nothing here is a texture; it is all noise.
float ridge(float n) { return 1. - abs(2. * n - 1.); }
// One layer of mares' tails, at most one to a cell: a small bright tuft whose
// fall streak hooks away downwind and fans out into separate fibres.
float tails(vec2 q, vec2 cell, float amount, float fw, float seed) {
  vec2 g = q / cell, id = floor(g);
  float pw = fw / cell.y; // a pixel, in cell heights
  float acc = 0.;
  for (int j = -1; j <= 1; j++) for (int i = -1; i <= 0; i++) {
    vec2 c = id + vec2(float(i), float(j));
    vec4 r = vec4(hash22(c + seed), hash22(c * 1.7 + seed + 31.7));
    // A tail comes in gradually where the cirrus thickens; a plain cut-off would show as an edge.
    float on = smoothstep(0., .10, amount - r.x);
    if (on <= 0.) continue;
    vec2 r2 = fract(r.xy * vec2(61.7, 37.3));
    float size = .55 + .9 * r.y;
    // Offset from the tuft on the sheet, turned by the streak's own heading.
    vec2 dq = (g - (c + vec2(.22 + .78 * r.z, .5 + (r.w - .5) * .8))) * cell;
    float th = .10 + (r2.x - .5) * .34;
    dq = vec2(dq.x + th * dq.y, dq.y - th * dq.x);
    float t = dq.x / ((.45 + .75 * r2.y) * cell.x * size); // 0 at the tuft, 1 where the streak ends
    if (t < -.12 || t > 1.) continue;
    float tc = max(t, 0.), side = r.w > .3 ? 1. : -.7;
    // Across the streak, in cell heights: a hook at the tuft, then a slow bend.
    float v = dq.y / (cell.y * size) + side * (.55 * exp(-tc * 9.) - .25 + (r.z - .4) * 1.2 * tc * tc);
    float fan = .8 + 2.4 * r2.x;
    float w0 = .21 * (1. + fan * tc), w = max(w0, pw / size * .8);
    float fn = ridge(vnoise(vec2(tc * 2.2 + r.z * 40., v / w0 * 1.5 + r.w * 40.)));
    float fib = mix(.7 + .6 * fn, fn * fn * 1.7, smoothstep(.02, .30, tc));
    float body = t < 0. ? exp(-t * t * 816.) : mix(.52, 1., exp(-tc * 12.)) * pow(1. - tc, 1.5) / pow(1. + fan * tc, .6);
    float x = v * v / (w * w);
    // Fade toward the edge of the cells this loop visits, so nothing is cut off.
    vec2 e = g - c - vec2(0., .5);
    float win = smoothstep(0., .1, e.x) * (1. - smoothstep(1.7, 2., e.x)) * (1. - smoothstep(1.1, 1.5, abs(e.y)));
    acc += body * (exp(-x) * fib + .16 * exp(-x * .14)) * (w0 / w) * (.3 + .7 * r.z) * win * on;
  }
  return acc;
}
// p: position on the sheet, q: the same in the wind frame, fw: size of a pixel there.
vec4 cirrus(vec3 d, vec2 p, vec2 q, float fw) {
  // Slow meander of the whole field and a finer waver, so no streak is ruled.
  q += (vec2(vnoise(q * .9 + 3.1), vnoise(q * .9 + vec2(41.7, 17.3))) - .5) * vec2(.50, .34);
  q.y += (vnoise(q * vec2(5., 14.) + vec2(9.2, 1.3)) - .5) * .022;
  // Where there is cirrus at all: one field ahead of the route and to its right.
  float patches = vnoise(q * vec2(.45, 1.1) + 7.7) * .65 + vnoise(q * vec2(1.3, 3.1) + 2.3) * .35;
  vec2 c0 = p - vec2(.55, -1.85);
  float cover = patches * .45 + .58 * exp(-dot(c0, c0) / 3.6) - .47;
  if (cover <= 0.) return vec4(0.);
  cover = smoothstep(0., .22, cover);
  // (Fewer tails than cells that could hold one, and those in a few dense flocks.)
  float flock = smoothstep(.56, .76, vnoise(q * vec2(1.7, 6.5) + 13.1));
  float amount = cover * (.001 + .17 * flock);
  float strands = tails(q + vec2(1.77, .93), vec2(.30, .060), amount, fw, 3.)
    + .14 * tails(q + vec2(5.31, 2.79), vec2(.62, .130), amount, fw, 9.)
    + .60 * tails(q + vec2(10.03, 5.27), vec2(.19, .032), amount, fw, 17.);
  // Fibres inside the streaks, and threads: thin parallel lines. Each octave
  // fades out as it gets finer than a pixel, so more appear at higher resolution.
  float fb = ridge(vnoise(q * vec2(4.1, 104.) + 2.9));
  fb = mix(.45, fb * fb, 1. - smoothstep(.25, .70, fw * 104.));
  float l1 = ridge(vnoise(q * vec2(2.3, 88.) + 4.7));
  l1 *= l1; l1 = mix(.33, l1 * l1, 1. - smoothstep(.25, .70, fw * 88.));
  float l2 = ridge(vnoise(q * vec2(3.7, 37.) + 6.1));
  l2 = mix(.33, l2 * l2 * l2, 1. - smoothstep(.25, .70, fw * 37.));
  float st = vnoise(q * vec2(.9, 9.) + 11.3) * .6 + vnoise(q * vec2(2.1, 21.) + 5.9) * .4;
  float band = smoothstep(.50, .78, st * (.62 + .38 * flock)) * cover;
  float veil = flock * cover * smoothstep(.34, .62, st);
  float dens = strands * .55 * (.25 + 1.7 * fb) + band * (.008 + .24 * (l1 * .55 + l2 * .45)) + veil * .17 * l2;
  float a = (1. - exp(-dens)) * smoothstep(.03, .16, d.y);
  // Lit by the low sun from the side: white, a little warmer toward the sun.
  float sd = max(dot(d, uSunDir), 0.);
  vec3 col = mix(vec3(1.25, 1.28, 1.34), vec3(1.60, 1.45, 1.22), .2 + .6 * sd * sd);
  return vec4(col, a);
}
void main() {
  vec3 d = normalize(vDir);
  vec3 col = skyColor(d);
  // The reference film's sky is deepest a quarter of the way round from the
  // sun and well above the horizon (where clear air scatters least toward the
  // eye and what it scatters is polarised): there it is under half as bright
  // as the same height opposite the sun. And its horizon opposite the sun is
  // a shade darker and warmer than the band the sky model draws.
  float cgs = dot(d, uSunDir);
  col *= 1. - vec3(.70, .62, .48) * (smoothstep(-.60, -.12, cgs) * (1. - smoothstep(.15, .70, cgs)) * smoothstep(.25, .55, d.y));
  col *= mix(vec3(1.), vec3(.93, .89, .85), exp(-max(d.y, 0.) * 30.) * smoothstep(.2, -.5, cgs));
  vec2 p = d.xz / (max(d.y, 0.) + .12);
  vec2 q = vec2(dot(p, vec2(-.906, -.423)), dot(p, vec2(.423, -.906)));
  float fw = max(length(dFdx(q)), length(dFdy(q)));
  if (d.y > .02) {
    vec4 ci = cirrus(d, p, q, fw);
    col = mix(col, ci.rgb, ci.a);
  }
  gl_FragColor = vec4(finish(col) * uFade, 1.);
}
`;

// Sun shadows. Three depth maps share one fixed light frame:
//   c0    a tight box around the climber (about 2 mm texels), redrawn every frame;
//   near  the surrounding 18 m (under 1 cm texels), redrawn every frame;
//   far   the whole near region, drawn once.
// The two moving boxes are off-centre windows of one light camera that never
// moves or turns, snapped to whole texels: a world point always lands on the
// same texel with the same depth, so edges do not crawl as the player walks.
const SH = {
  plane: 60, zNear: 5, zFar: 125, // light camera plane (metres toward the sun from the origin) and its depth range
  near: { hw: 9, hh: 6, dy: 0 }, // half extents in the light frame, metres
  c0: { hw: 2.4, hh: 1.6, dy: 0.4 }, // dy: centred above the feet, so the box holds the ground around them and the head
  sunRadius: 0.00465, // tan of the sun's angular radius: penumbra radius per metre behind the caster
  maxPenumbra: 0.035, // widest filter radius, metres (casters about 7.5 m away)
  bias: 0.0003, // metres along the light. Small: the terrain goes into the maps by both sides (its depth materials are THREE.DoubleSide), and the lookups are lifted off the surface instead (uShOfs)
};
// Appended to every caster's fragment shader: the depth also goes to the
// colour target in two bytes, which the shading reads to find how far the
// casters around a point are.
const SH_PACK = /* glsl */ `
void main() {
  shCasterMain();
  highp float z = gl_FragCoord.z * 255.;
  gl_FragColor = vec4(floor(z) / 255., fract(z), 0., 1.);
}
`;

// Sunlit ground, seen from above: one texel per cell of the near height
// lattice, 1 where the snow surface is in the sun. Its mips are what the snow
// shading reads to learn how much sunlit snow lies around a point in shadow
// (within a hand's width at mip 1 or 2, within a stride at mip 4), in one
// lookup each. Four points of the surface are tested per texel, each with one
// filtered comparison in the near shadow map.
const LIT = { size: 512, cell: 0.04, snap: 1.28 }; // snap: whole texels of mip 5, so mips 0..5 do not change as the map moves
const LIT_FRAG = /* glsl */ `
precision highp float;
uniform highp sampler2D uHeight;
uniform highp sampler2D uImprint;
uniform vec4 uNearRect;   // x0, z0, cell, -
uniform vec2 uNearSize;
uniform vec4 uImpRect;    // x0, z0, 1/width, 1/depth
uniform highp sampler2DShadow uShNear;
uniform mat4 uShNearM;
uniform vec2 uShBias;
uniform vec3 uShOfs;
uniform vec3 uSunDir;
uniform vec4 uShLitR;     // x0, z0, 1/extent, cell
void main() {
  // The texel is one cell of the height lattice (the map is laid on its lines).
  vec2 w0 = uShLitR.xy + floor(gl_FragCoord.xy) * uShLitR.w;
  vec2 g = (w0 - uNearRect.xy) / uNearRect.z + .5;
  float lit = 0.;
  if (all(greaterThan(g, vec2(1.))) && all(lessThan(g, uNearSize - 2.))) {
    ivec2 ii = ivec2(g);
    float a = texelFetch(uHeight, ii, 0).r, b = texelFetch(uHeight, ii + ivec2(1, 0), 0).r;
    float c = texelFetch(uHeight, ii + ivec2(0, 1), 0).r, d = texelFetch(uHeight, ii + ivec2(1, 1), 0).r;
    vec3 P[4];
    for (int k = 0; k < 4; k++) {
      vec2 f = vec2(k & 1, k >> 1) * .5 + .25;
      vec2 w = w0 + f * uShLitR.w;
      float h = mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
      vec2 uv = (w - uImpRect.xy) * uImpRect.zw;
      if (all(greaterThan(uv, vec2(.002))) && all(lessThan(uv, vec2(.998)))) h += textureLod(uImprint, uv, 1.).r;
      P[k] = vec3(w.x, h, w.y);
    }
    float e = uShLitR.w;
    vec3 n = normalize(vec3(-(P[1].y + P[3].y - P[0].y - P[2].y) / e, 1., -(P[2].y + P[3].y - P[0].y - P[1].y) / e));
    // A face turned from the sun is dark whatever the map says about it.
    float facing = smoothstep(-.10, .05, dot(n, uSunDir));
    if (facing > 0.) {
      for (int k = 0; k < 4; k++) {
        vec3 q = (uShNearM * vec4(P[k] + n * (.004 + uShOfs.y), 1.)).xyz;
        if (max(abs(q.x), abs(q.y)) < .98 && abs(q.z) < 1.) lit += texture(uShNear, vec3(q.xy * .5 + .5, q.z * .5 + .5 - uShBias.x));
      }
      lit *= .25 * facing;
    }
  }
  gl_FragColor = vec4(lit, 0., 0., 1.);
}
`;

// ------------------------------------------------------------ post pass
// The scene is drawn as exposed scene-linear light into a half-float target
// and one composite pass develops it the way a small action camera would:
// lens (slight softness, halation, veiling flare, falloff), processing (fine
// low-contrast texture smoothed away, edges enhanced, chroma at lower
// resolution), faint blotchy sensor noise, response curve and encoding.
const POST_VERT = 'void main(){ gl_Position = vec4(position.xy, 0., 1.); }';

// Separable 9-tap Gaussian (five bilinear fetches) for the glow chain.
const BLUR_FRAG = /* glsl */ `
uniform sampler2D tSrc;
uniform vec2 uInvSize; // 1 / size of the target
uniform vec4 uStep;    // xy: tap step in uv, z: source lod, w: ceiling for very bright texels
void main() {
  vec2 uv = gl_FragCoord.xy * uInvSize;
  vec3 c = min(textureLod(tSrc, uv, uStep.z).rgb, uStep.w) * .2270270;
  c += (min(textureLod(tSrc, uv + uStep.xy * 1.3846154, uStep.z).rgb, uStep.w) + min(textureLod(tSrc, uv - uStep.xy * 1.3846154, uStep.z).rgb, uStep.w)) * .3162162;
  c += (min(textureLod(tSrc, uv + uStep.xy * 3.2307692, uStep.z).rgb, uStep.w) + min(textureLod(tSrc, uv - uStep.xy * 3.2307692, uStep.z).rgb, uStep.w)) * .0702703;
  gl_FragColor = vec4(c, 1.);
}
`;

const POST_FRAG = /* glsl */ `
${COMMON}
uniform sampler2D tScene; // exposed scene-linear, with mips
uniform sampler2D tDepth; // depth of the near partition: 1 where only distant terrain or sky was drawn
uniform sampler2D tGlow;  // blurred scene at 135 rows, with mips
uniform vec4 uLens;       // x: tap spacing (px), y: lod of the taps, z: texture suppression, w: edge enhancement
uniform vec4 uGlow;       // x: halation, y: wide glow, z: veiling flare, w: chroma softness
uniform float uFade;

// Sensor noise after in-camera noise reduction and compression: soft blotches
// a few pixels across rather than per-pixel grain.
float blotch(vec2 p, float seed) {
  return vnoise(p * .43 + seed * vec2(37.1, 17.3)) + .6 * vnoise(p * .17 + seed * vec2(11.7, 29.9)) - .8;
}
void main() {
  vec2 px = 1. / uRes, uv = gl_FragCoord.xy * px;
  vec2 d = px * uLens.x;
  float lod = uLens.y;
  vec3 c0 = textureLod(tScene, uv, max(lod - 1., 0.)).rgb;
  float l0 = sqrt(dot(c0, LUMA));
  // The neighbourhood twice over: averaged plainly (the lens, and the coarse
  // colour of the recording), and averaged by likeness to the centre, which
  // is what a small camera's noise reduction and compression do: edges
  // survive, faint texture goes. An inner 3x3 and four wider, coarser taps.
  vec3 plain = c0 * 4., keep = c0 * 4.;
  float wk = 4.;
  // Likeness is judged against the brightness of the centre, as a camera
  // does that works on encoded values: a ripple of one part in ten counts the
  // same in shade as in sunlit snow, so the crust of a shaded slope is not
  // smoothed away while the glare beside it keeps its grain. Distant terrain
  // (nothing of the near partition drawn there) is judged by the plain
  // difference instead: seen through that much air its faint texture goes.
  float nearP = 1. - step(1., texture(tDepth, uv).r);
  float lk = uLens.z * mix(1., 1.95 / (l0 * l0 + .05), nearP);
#define TAP(ox, oy, g, L) { vec3 c = textureLod(tScene, uv + d * vec2(ox, oy), L).rgb; float q = sqrt(dot(c, LUMA)) - l0; q *= q * lk; float w = g / (1. + q * q); plain += c * g; keep += c * w; wk += w; }
  TAP(-1., 0., 2., lod) TAP(1., 0., 2., lod) TAP(0., -1., 2., lod) TAP(0., 1., 2., lod)
  TAP(-1., -1., 1., lod) TAP(1., -1., 1., lod) TAP(-1., 1., 1., lod) TAP(1., 1., 1., lod)
  TAP(-3., 1., 2., lod + 1.4) TAP(3., -1., 2., lod + 1.4) TAP(1., 3., 2., lod + 1.4) TAP(-1., -3., 2., lod + 1.4)
  plain *= 1. / 24.;
  keep /= wk;
  // Light scattered in the lens: a tight halo around bright snow, a wide
  // faint one, and flare that lifts the blacks with the brightness of the view.
  vec3 scatter = textureLod(tGlow, uv, 0.).rgb * uGlow.x + textureLod(tGlow, uv, 2.5).rgb * uGlow.y;
  vec3 flare = (textureLod(tGlow, uv, 4.5).rgb + textureLod(tGlow, vec2(.5), 8.).rgb) * .5 * uGlow.z;
  float fall = lensFalloff(gl_FragCoord.xy), direct = 1. - uGlow.x - uGlow.y;
  vec3 a = toneCurve((keep * direct + scatter) * fall + flare);
  vec3 b = toneCurve((plain * direct + scatter) * fall + flare);
  // Colour from the plain average (recorded coarser than brightness) at the
  // brightness of the other, then the camera's sharpening: brightness pushed
  // away from that average, as a bounded gain so no edge gets an outline.
  float ya = dot(a, LUMA), yb = dot(b, LUMA);
  vec3 col = mix(a, b * min(ya / max(yb, 1e-4), 4.), uGlow.w);
  col *= 1. + uLens.w * clamp((ya - yb) / max(ya, .02), -.5, .5);
  col = encode(col, gl_FragCoord.xy);
  float y = dot(col, LUMA);
  vec2 gp = gl_FragCoord.xy * (.8 / uLens.x);
  float n = blotch(gp, uCam.y);
  vec3 nc = vec3(blotch(gp + 71.3, uCam.y + .37), 0., blotch(gp - 53.9, uCam.y + .71)) * .5;
  col += (n + nc - dot(nc, LUMA)) * uCam.z * mix(1., .3, smoothstep(.15, .75, y)) * uFade;
  gl_FragColor = vec4(col, 1.);
}
`;

// ---------------------------------------------------------- exposure blur
// The camera's shutter is open for part of each frame interval and whatever
// moves across the image in that time is drawn out along its path. Measured on
// the reference film (60 frames a second): about a third of the interval, 1/180 s.
// Each pixel is carried back through the scene depth to where the camera of one
// interval earlier saw it, and the frame is averaged along that share of the
// way: a head turn smears everything alike, a step smears the near ground more
// than the far. It works on the exposed linear frame, ahead of glow, response
// curve and grain.
const MB = {
  shutter: 1 / 3,     // exposure as a share of the interval
  interval: 1 / 60,   // seconds; the earlier pose handed to render() is this much older in simulation time
  taps: 8,            // scene lookups per blurred pixel
  maxLen: 0.02,       // longest blur, as a share of the frame height
  reach: [0.7, 1.2],  // metres: nearer than this is the climber's own arm, hand and axe, which travel with the camera
};
const MBLUR_FRAG = /* glsl */ `
uniform sampler2D tScene;       // exposed scene-linear, read at full resolution
uniform highp sampler2D tDepth; // depth of the near partition (1 = distant terrain and sky)
uniform mat4 uReproj;           // this frame's clip space to that of the camera one interval earlier
uniform vec4 uMB;               // x: exposure as a share of the interval, y: longest blur (px), z: near plane, w: far plane (m)
uniform vec2 uReach;
uniform vec2 uRes;
uniform vec4 uCam;
// (Hash after Dave Hoskins, "Hash without Sine", MIT.)
float hash12(vec2 p) { vec3 p3 = fract(vec3(p.xyx) * .1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
// Where the earlier camera saw the point that is at uv with depth d now.
vec2 earlier(vec2 uv, float d) {
  vec4 q = uReproj * vec4(uv * 2. - 1., d * 2. - 1., 1.);
  return q.w > 1e-5 ? q.xy / q.w * .5 + .5 : uv;
}
void main() {
  vec2 uv = gl_FragCoord.xy / uRes;
  float d = texture(tDepth, uv).r;
  float dist = uMB.z * uMB.w / (uMB.w - d * (uMB.w - uMB.z)); // metres in front of the lens
  // The far plane stands for infinity: what the camera's turning does alone.
  // What its travel adds counts for the world, not for the things in the
  // climber's own hands: those within arm's reach go with the camera.
  vec2 turn = uv - earlier(uv, 1.), all = uv - earlier(uv, d);
  vec2 v = mix(turn, all, smoothstep(uReach.x, uReach.y, dist)) * uMB.x * uRes; // pixels crossed during the exposure
  float len = length(v);
  vec3 c;
  if (len > .5) {
    v *= min(1., uMB.y / len) / uRes;
    // The taps are spread evenly along the path and shifted by a different
    // amount in every pixel, so a long blur shows as fine noise, not as steps.
    float j = hash12(gl_FragCoord.xy + uCam.y * 61.);
    c = vec3(0.);
    for (int i = 0; i < MB_TAPS; i++) c += textureLod(tScene, uv + v * ((float(i) + j) / float(MB_TAPS) - .5), 0.).rgb;
    c *= 1. / float(MB_TAPS);
  } else {
    c = textureLod(tScene, uv, 0.).rgb;
  }
  gl_FragColor = vec4(c, 1.);
}
`;

class Shadows {
  constructor(shared, size) {
    this.shared = shared;
    this.size = size;
    this.farSize = Math.min(size * 2, 4096);
    const mk = (n, format) => {
      const rt = new THREE.WebGLRenderTarget(n, n, {
        depthBuffer: true, stencilBuffer: false, generateMipmaps: false,
        format, type: THREE.UnsignedByteType, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter,
      });
      rt.depthTexture = new THREE.DepthTexture(n, n, THREE.UnsignedIntType);
      rt.depthTexture.compareFunction = THREE.LessEqualCompare;
      rt.depthTexture.minFilter = rt.depthTexture.magFilter = THREE.LinearFilter;
      return rt;
    };
    this.c0 = mk(size, THREE.RedFormat);
    this.near = mk(size, THREE.RGFormat); // colour = packed depth for the caster search
    this.near.texture.minFilter = this.near.texture.magFilter = THREE.LinearFilter; // the two bytes decode linearly
    this.far = mk(this.farSize, THREE.RedFormat);
    this.sun = new THREE.Vector3(SUN[0], SUN[1], SUN[2]).normalize();
    const dyn = () => {
      const cam = new THREE.OrthographicCamera(-1, 1, 1, -1, SH.zNear, SH.zFar);
      cam.position.copy(this.sun).multiplyScalar(SH.plane);
      cam.up.set(0, 1, 0);
      cam.lookAt(0, 0, 0);
      cam.updateMatrixWorld(true);
      cam.matrixWorldInverse.copy(cam.matrixWorld).invert();
      return cam;
    };
    this.camNear = dyn();
    this.cam0 = dyn();
    this.right = new THREE.Vector3().setFromMatrixColumn(this.camNear.matrixWorld, 0);
    this.up = new THREE.Vector3().setFromMatrixColumn(this.camNear.matrixWorld, 1);
    this.camFar = new THREE.OrthographicCamera(-1, 1, 1, -1, 1, 300);
    const depth = SH.zFar - SH.zNear;
    this.biasNear = SH.bias / depth;
    const U = (v) => ({ value: v });
    shared.uShNear.value = this.near.depthTexture;
    shared.uShFar.value = this.far.depthTexture;
    shared.uShC0 = U(this.c0.depthTexture);
    shared.uShRaw = U(this.near.texture);
    shared.uShC0R = U(new THREE.Vector4(1, 1, 0, 0));
    shared.uShGeo = U(new THREE.Vector4(0.5 / SH.c0.hw, 0.5 / SH.c0.hh, 0.5 / SH.near.hw, 0.5 / SH.near.hh));
    shared.uShPen = U(new THREE.Vector4(depth, SH.sunRadius, SH.maxPenumbra, SH.maxPenumbra));
    shared.uShOfs = U(new THREE.Vector3(this._lift((2 * SH.c0.hw) / size), this._lift((2 * SH.near.hw) / size), 0));
    // Sunlit-ground map (LIT_FRAG) and where it lies: x0, z0, 1 / extent, cell.
    this.lit = new THREE.WebGLRenderTarget(LIT.size, LIT.size, {
      depthBuffer: false, stencilBuffer: false, format: THREE.RedFormat, type: THREE.UnsignedByteType,
      generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter, magFilter: THREE.LinearFilter,
    });
    shared.uShLit = U(this.lit.texture);
    shared.uShLitR = U(new THREE.Vector4(0, 0, 1 / (LIT.size * LIT.cell), LIT.cell));
    this.litScene = null; // built on the first render after setGround()
    this.ground = null;
    this.farDone = false;
    this.fitFar();
    this.fitNear(0, 0, 0);
  }

  // Receivers call with a point 4 mm off the surface; a map whose filter is
  // wider than that needs the rest of a texel (metres) added.
  _lift(texel) { return Math.max(0, 1.15 * texel - 0.004); }

  fitFar() {
    // Tight light-space box around the baked near region.
    const cam = this.camFar;
    const c = new THREE.Vector3((NEAR.x0 + NEAR.x1) / 2, 0, (NEAR.z0 + NEAR.z1) / 2);
    cam.position.copy(c).addScaledVector(this.sun, 160);
    cam.up.set(0, 1, 0);
    cam.lookAt(c);
    cam.updateMatrixWorld(true);
    const inv = cam.matrixWorldInverse.copy(cam.matrixWorld).invert();
    const b = new THREE.Box3();
    const v = new THREE.Vector3();
    for (const x of [NEAR.x0, NEAR.x1]) for (const z of [NEAR.z0, NEAR.z1]) for (const y of [-34, 12]) b.expandByPoint(v.set(x, y, z).applyMatrix4(inv));
    cam.left = b.min.x; cam.right = b.max.x; cam.bottom = b.min.y; cam.top = b.max.y;
    cam.near = -b.max.z - 2; cam.far = -b.min.z + 2;
    cam.updateProjectionMatrix();
    this.shared.uShFarM.value.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
    this.shared.uShInfo.value.y = 1 / this.farSize;
    this.shared.uShOfs.value.z = this._lift(Math.max(cam.right - cam.left, cam.top - cam.bottom) / this.farSize);
    this.biasFar = 0.03 / (cam.far - cam.near);
  }

  // Centre both moving boxes on a point at the climber's feet.
  fitNear(x, y, z) {
    const lx = x * this.right.x + y * this.right.y + z * this.right.z;
    const ly = x * this.up.x + y * this.up.y + z * this.up.z;
    const fit = (cam, box) => {
      // Whole texels only, so the map does not shimmer as the player moves.
      const tx = (2 * box.hw) / this.size, ty = (2 * box.hh) / this.size;
      const cx = Math.round(lx / tx) * tx, cy = Math.round((ly + box.dy) / ty) * ty;
      cam.left = cx - box.hw; cam.right = cx + box.hw; cam.bottom = cy - box.hh; cam.top = cy + box.hh;
      cam.updateProjectionMatrix();
    };
    fit(this.camNear, SH.near);
    fit(this.cam0, SH.c0);
    const n = this.camNear, c = this.cam0;
    this.shared.uShNearM.value.multiplyMatrices(n.projectionMatrix, n.matrixWorldInverse);
    this.shared.uShC0R.value.set(SH.near.hw / SH.c0.hw, SH.near.hh / SH.c0.hh, (n.left - c.left) / (2 * SH.c0.hw), (n.bottom - c.bottom) / (2 * SH.c0.hh));
    this.shared.uShInfo.value.x = 1 / this.size;
    // The sunlit-ground map is centred on the same point, in whole coarse texels.
    const half = 0.5 * LIT.size * LIT.cell;
    this.shared.uShLitR.value.x = Math.round((x - half) / LIT.snap) * LIT.snap;
    this.shared.uShLitR.value.y = Math.round((z - half) / LIT.snap) * LIT.snap;
  }

  // Render every caster of the scene with its depth material. Asking for the
  // near map draws both moving boxes.
  render(renderer, scene, cam, target) {
    const swapped = [];
    scene.traverse((o) => {
      if (!o.isMesh && !o.isInstancedMesh) return;
      const dm = o.userData.depthMaterial;
      if (dm && (o.visible || o.userData.shadowOnly)) { swapped.push([o, o.material, o.visible]); o.material = this._caster(dm); o.visible = true; }
      else { swapped.push([o, o.material, o.visible]); o.visible = false; }
    });
    const prevBg = scene.background, prevAlpha = renderer.getClearAlpha();
    const prevCol = renderer.getClearColor(new THREE.Color());
    renderer.setClearColor(0xffffff, 1); // packed depth of "nothing here" = the far plane
    for (const [c, t] of target === this.near ? [[this.cam0, this.c0], [cam, target]] : [[cam, target]]) {
      renderer.setRenderTarget(t);
      renderer.clear();
      renderer.render(scene, c);
    }
    renderer.setRenderTarget(null);
    renderer.setClearColor(prevCol, prevAlpha);
    for (const [o, m, vis] of swapped) { o.material = m; o.visible = vis; }
    scene.background = prevBg;
    if (target === this.near) this._renderLit(renderer);
  }

  // The terrain's height textures and where they lie (TerrainRender.uni:
  // uHeight, uImprint, uNearRect, uNearSize, uImpRect), which the sunlit-ground
  // map is computed from. Until this is called that map stays empty.
  setGround(uniforms) {
    this.ground = uniforms;
  }

  // The sunlit-ground map, once per frame, from the near shadow map just
  // drawn.
  _renderLit(renderer) {
    if (!this.litScene) {
      const g = this.ground;
      if (!g) return;
      const S = this.shared;
      const mat = new THREE.ShaderMaterial({
        uniforms: {
          uHeight: g.uHeight, uImprint: g.uImprint, uNearRect: g.uNearRect, uNearSize: g.uNearSize, uImpRect: g.uImpRect,
          uShNear: S.uShNear, uShNearM: S.uShNearM, uShBias: S.uShBias, uShOfs: S.uShOfs, uSunDir: S.uSunDir, uShLitR: S.uShLitR,
        },
        vertexShader: 'void main(){ gl_Position = vec4(position.xy, 0., 1.); }', fragmentShader: LIT_FRAG, depthTest: false, depthWrite: false,
      });
      const tri = new THREE.BufferGeometry();
      tri.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3));
      const mesh = new THREE.Mesh(tri, mat);
      mesh.frustumCulled = false;
      this.litScene = new THREE.Scene();
      this.litScene.add(mesh);
      this.litCam = new THREE.Camera();
    }
    renderer.setRenderTarget(this.lit);
    renderer.render(this.litScene, this.litCam);
    renderer.setRenderTarget(null);
  }

  // Depth materials come from the modules that own the meshes; here each one
  // gets the packed-depth output added, once.
  _caster(dm) {
    if (dm.userData.shCaster) return dm;
    dm.userData.shCaster = true;
    const re = /void\s+main\s*\(\s*(?:void)?\s*\)/;
    if (dm.isShaderMaterial && re.test(dm.fragmentShader)) {
      dm.fragmentShader = dm.fragmentShader.replace(re, 'void shCasterMain()') + SH_PACK;
      dm.needsUpdate = true;
    }
    return dm;
  }
}

export class Gfx {
  constructor(canvas, world, opts = {}) {
    this.world = world;
    this.opts = opts;
    // The post pass is on unless the quality level asks for none (q=low has no
    // MSAA and no post pass). ?post=0 / ?post=1 overrides it for comparisons.
    const forced = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('post') : null;
    let post = forced !== null ? forced !== '0' : (opts.post ?? opts.msaa !== false);
    // With the post pass the scene target carries the MSAA, not the canvas.
    const r = this.renderer = new THREE.WebGLRenderer({ canvas, antialias: post ? false : (opts.msaa ?? true), powerPreference: 'high-performance', stencil: false });
    if (post && !r.extensions.has('EXT_color_buffer_float') && !r.extensions.has('EXT_color_buffer_half_float')) post = false;
    this.post = post;
    // Exposure blur (MBLUR_FRAG) is part of the post pass; ?mblur=0 leaves it out for comparisons.
    this.mblur = post && (opts.mblur ?? true);
    r.setPixelRatio(1);
    r.autoClear = false;
    r.toneMapping = THREE.NoToneMapping;
    r.outputColorSpace = THREE.SRGBColorSpace;
    r.info.autoReset = false;

    const U = (v) => ({ value: v });
    this.shared = {
      uSunDir: U(new THREE.Vector3(SUN[0], SUN[1], SUN[2])),
      uSunCol: U(new THREE.Vector3(1.0, 0.79, 0.53).multiplyScalar(3.1)),
      uSkyAmb: U(new THREE.Vector3(0.145, 0.255, 0.445)),
      uBounce: U(new THREE.Vector3(0.78, 0.70, 0.62).multiplyScalar(0.62)),
      uExposure: U(opts.exposure ?? 0.36),
      // Camera: see finish() and toneCurve() in glsl.js and POST_FRAG above.
      uCam: U(new THREE.Vector4(post ? 0 : 1, 0, 1.9 / 255, 0.12)),  // no-post flag, grain seed, grain amount, lens falloff
      uTone: U(new THREE.Vector4(1.0, 0.018, 0.97, 0.55)),           // contrast, flare (no post pass), saturation, highlight colour kept
      uTintHi: U(new THREE.Vector3(1, 0.98, 0.96)),
      uTintLo: U(new THREE.Vector3(1, 1, 1)),
      uRes: U(new THREE.Vector2(1920, 1080)),
      uShNear: U(null), uShFar: U(null),
      uShNearM: U(new THREE.Matrix4()), uShFarM: U(new THREE.Matrix4()),
      uShInfo: U(new THREE.Vector4(1 / 2048, 1 / 2048, 0, 1)),
      uShBias: U(new THREE.Vector2(0.0001, 0.0002)),
      uPx: U(0.001), uFade: U(1),
    };
    this.shadows = new Shadows(this.shared, opts.shadowSize ?? 2048);
    this.shared.uShBias.value.set(this.shadows.biasNear ?? 0.00005, this.shadows.biasFar);

    this.sceneFar = new THREE.Scene();
    this.sceneNear = new THREE.Scene();
    this.camNear = new THREE.PerspectiveCamera(55, 16 / 9, 0.04, 700);
    this.camFar = new THREE.PerspectiveCamera(55, 16 / 9, 60, 90000);

    const sky = new THREE.Mesh(
      new THREE.SphereGeometry(1, 24, 16),
      new THREE.ShaderMaterial({
        uniforms: this.shared,
        // At the far plane and drawn after the far terrain, so sky behind mountains costs nothing.
        vertexShader: 'varying vec3 vDir; void main(){ vDir = position; gl_Position = (projectionMatrix * viewMatrix * vec4(position * 40000. + cameraPosition, 1.)).xyww; }',
        fragmentShader: SKY_FRAG, side: THREE.BackSide, depthTest: true, depthWrite: false,
      }),
    );
    sky.frustumCulled = false; sky.renderOrder = 10;
    this.sceneFar.add(sky);

    this.terrain = new TerrainRender(world, this.shared, opts);
    this.shadows.setGround(this.terrain.uni);
    for (const m of this.terrain.staticFar) this.sceneFar.add(m);
    for (const m of this.terrain.staticNear) this.sceneNear.add(m);
    for (const L of this.terrain.clip) this.sceneNear.add(L.mesh);

    this.extras = []; // objects with update(pose, dt)
    this.pose = new Float64Array(POSE.SIZE);
    if (post) this._initPost();
    this.resize(canvas.clientWidth || 1920, canvas.clientHeight || 1080);
  }

  add(obj) { this.extras.push(obj); if (obj.object) this.sceneNear.add(obj.object); }

  resize(w, h) {
    this.renderer.setSize(w, h, false);
    const aspect = w / h;
    const vfov = 2 * Math.atan(Math.tan((H_FOV * Math.PI) / 360) / aspect);
    for (const c of [this.camNear, this.camFar]) { c.aspect = aspect; c.fov = (vfov * 180) / Math.PI; c.updateProjectionMatrix(); }
    this.shared.uPx.value = (2 * Math.tan(vfov / 2)) / h;
    this.shared.uRes.value.set(w, h);
    this.w = w; this.h = h;
    if (this.post) this._sizePost(w, h);
  }

  // ---- post pass (camera) ----
  _initPost() {
    const samples = (this.opts.msaa ?? true) ? 4 : 0;
    // Scene: exposed scene-linear, mipmapped so the composite and the glow
    // chain can read it at any footprint.
    const scene = this.rtScene = new THREE.WebGLRenderTarget(4, 4, { type: THREE.HalfFloatType, samples, depthBuffer: true, depthTexture: new THREE.DepthTexture(4, 4), stencilBuffer: false, generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter, magFilter: THREE.LinearFilter });
    const mk = (mips) => new THREE.WebGLRenderTarget(4, 4, { type: THREE.HalfFloatType, depthBuffer: false, stencilBuffer: false, generateMipmaps: mips, minFilter: mips ? THREE.LinearMipmapLinearFilter : THREE.LinearFilter, magFilter: THREE.LinearFilter });
    this.rtGlowA = mk(false);
    this.rtGlow = mk(true);
    // Mips of the scene are only needed once both depth partitions are in.
    this.sceneFar.onBeforeRender = () => { scene.texture.generateMipmaps = false; };
    // (While the exposure blur runs, the composite reads the blurred copy and
    // its mips instead. A scene target that has just been made still gets its
    // own once, or it is not a complete texture to read from.)
    this.sceneNear.onBeforeRender = () => { scene.texture.generateMipmaps = !this._mbOn || this._mbFresh; };
    const U = (v) => ({ value: v });
    this.postU = {
      ...this.shared,
      tScene: U(scene.texture), tDepth: U(scene.depthTexture), tGlow: U(this.rtGlow.texture),
      uLens: U(new THREE.Vector4(1, 0, 200, 0.12)),      // tap spacing (px), tap lod, texture suppression (larger keeps more), edge enhancement
      uGlow: U(new THREE.Vector4(0.05, 0.025, 0.025, 0.5)), // halation, wide glow, veiling flare, chroma softness
    };
    this.blurU = { tSrc: U(null), uInvSize: U(new THREE.Vector2()), uStep: U(new THREE.Vector4()) };
    // Exposure blur: the scene drawn out along each pixel's path, with mips for the composite and the glow chain.
    this.rtMB = mk(true);
    this.mbU = {
      tScene: U(scene.texture), tDepth: U(scene.depthTexture), uReproj: U(new THREE.Matrix4()),
      uMB: U(new THREE.Vector4(MB.shutter, 16, this.camNear.near, this.camNear.far)), uReach: U(new THREE.Vector2(MB.reach[0], MB.reach[1])),
      uRes: this.shared.uRes, uCam: this.shared.uCam,
    };
    this.mbCam = new THREE.Object3D(); // the camera one interval earlier
    this.mbM = [new THREE.Matrix4(), new THREE.Matrix4()];
    this.mbV = new THREE.Vector4();
    this._mbOn = false;
    const mat = (fragmentShader, uniforms) => new THREE.ShaderMaterial({ uniforms, vertexShader: POST_VERT, fragmentShader, depthTest: false, depthWrite: false });
    this.matBlur = mat(BLUR_FRAG, this.blurU);
    this.matPost = mat(POST_FRAG, this.postU);
    this.matMB = mat(MBLUR_FRAG, this.mbU);
    this.matMB.defines = { MB_TAPS: MB.taps };
    const tri = new THREE.BufferGeometry();
    tri.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3));
    this.postQuad = new THREE.Mesh(tri, this.matPost);
    this.postQuad.frustumCulled = false;
    this.postScene = new THREE.Scene();
    this.postScene.add(this.postQuad);
    this.postCam = new THREE.Camera();
  }

  _sizePost(w, h) {
    this.rtScene.setSize(w, h);
    this.rtMB.setSize(w, h);
    this.mbU.uMB.value.y = MB.maxLen * h;
    this._mbFresh = true;
    // The glow chain has a fixed number of rows, so its cost and its look do
    // not depend on the output resolution.
    const gh = 135, gw = Math.max(2, Math.round((gh * w) / h));
    this.rtGlowA.setSize(gw, gh);
    this.rtGlow.setSize(gw, gh);
    this.glowLod = Math.max(0, Math.log2(h / gh));
    // Softness and grain are tuned on a 540-row frame (the reference film's
    // size) and grow with the square root of the resolution: a larger frame
    // keeps the character without looking like an enlargement.
    const spacing = Math.max(0.6, 0.8 * Math.sqrt(h / 540));
    this.postU.uLens.value.x = spacing;
    this.postU.uLens.value.y = Math.max(0, Math.log2(spacing));
  }

  _pass(material, target) {
    const r = this.renderer;
    this.postQuad.material = material;
    r.setRenderTarget(target);
    r.render(this.postScene, this.postCam);
  }

  // Scene target (or the canvas) for the two depth partitions.
  _beginScene() {
    const r = this.renderer;
    r.setRenderTarget(this.post ? this.rtScene : null);
    if (!this.post) r.setViewport(0, 0, this.w, this.h);
    r.clear();
  }

  // Lens, sensor and response: scene target to canvas. Nothing to do without the post pass.
  _develop() {
    this.shared.uCam.value.y = (this.world.time * 7.3) % 64;
    if (!this.post) return;
    const r = this.renderer, B = this.blurU, g = this.rtGlow;
    let src = this.rtScene.texture;
    if (this._mbOn) { this._pass(this.matMB, this.rtMB); src = this.rtMB.texture; }
    this.postU.tScene.value = src;
    B.uInvSize.value.set(1 / g.width, 1 / g.height);
    B.tSrc.value = src;
    B.uStep.value.set(1 / g.width, 0, this.glowLod, 12);
    this._pass(this.matBlur, this.rtGlowA);
    B.tSrc.value = this.rtGlowA.texture;
    B.uStep.value.set(0, 1 / g.height, 0, 1e4);
    this._pass(this.matBlur, g);
    r.setRenderTarget(null);
    r.setViewport(0, 0, this.w, this.h);
    this._pass(this.matPost, null);
  }

  // Exposure blur for this frame: the matrix that carries a pixel back to the
  // camera of one interval earlier, and whether anything moves far enough to
  // be worth the pass. earlier: pose buffer of that moment (simulation time, so
  // a frame looks the same whatever was drawn before it), or null.
  _motion(earlier) {
    if (!this.mblur || !earlier) return false;
    const P = POSE, c = this.camNear, e = this.mbCam, [a, b] = this.mbM;
    e.position.set(earlier[P.CAM], earlier[P.CAM + 1], earlier[P.CAM + 2]);
    e.rotation.set(earlier[P.HPITCH], earlier[P.HYAW], earlier[P.HROLL], 'YXZ');
    e.updateMatrixWorld(true);
    a.copy(e.matrixWorld).invert().premultiply(c.projectionMatrix);            // world to the earlier clip space
    b.multiplyMatrices(c.projectionMatrix, c.matrixWorldInverse).invert();     // this clip space to world
    this.mbU.uReproj.value.multiplyMatrices(a, b);
    // Largest path in the frame, pixels: the turning at the corners and the
    // centre, plus the travel as seen on the nearest thing that takes it.
    const m = this.mbU.uReproj.value, v = this.mbV;
    let far = 0;
    for (const [x, y] of [[-1, -1], [1, -1], [-1, 1], [1, 1], [0, 0]]) {
      v.set(x, y, 1, 1).applyMatrix4(m);
      if (!(v.w > 1e-5)) return false;
      far = Math.max(far, Math.hypot((v.x / v.w - x) * this.w, (v.y / v.w - y) * this.h) * 0.5);
    }
    const focal = (0.5 * this.h) / Math.tan((c.fov * Math.PI) / 360);
    const travel = (e.position.distanceTo(c.position) / MB.reach[0]) * focal;
    return (far + travel) * MB.shutter > 0.5;
  }

  _renderFarShadow() {
    const proxy = this.terrain.buildShadowProxy();
    const scene = new THREE.Scene();
    proxy.userData.depthMaterial = proxy.material;
    scene.add(proxy);
    for (const e of this.extras) if (e.staticShadowObject) scene.add(e.staticShadowObject());
    this.shadows.render(this.renderer, scene, this.shadows.camFar, this.shadows.far);
    proxy.geometry.dispose();
    for (const e of this.extras) if (e.staticShadowDone) e.staticShadowDone(this.sceneNear);
    this.shadows.farDone = true;
  }

  // pose: interpolated pose buffer for this frame. earlier: the same for the
  // moment MB.interval before it in simulation time (exposure blur), if known.
  render(pose, dt, earlier = null) {
    const P = POSE, r = this.renderer;
    r.info.reset();
    const cx = pose[P.CAM], cy = pose[P.CAM + 1], cz = pose[P.CAM + 2];
    for (const c of [this.camNear, this.camFar]) {
      c.position.set(cx, cy, cz);
      c.rotation.set(pose[P.HPITCH], pose[P.HYAW], pose[P.HROLL], 'YXZ');
      c.updateMatrixWorld(true);
    }
    this.shared.uFade.value = 1 - pose[P.FADE];
    this._mbOn = this.post && this._motion(earlier);
    this.terrain.update(r, pose[P.PELVIS], pose[P.PELVIS + 2]);
    for (const e of this.extras) e.update(pose, dt, this);

    if (!this.shadows.farDone) this._renderFarShadow();
    this.shadows.fitNear(pose[P.PELVIS], pose[P.PELVIS + 1] - 0.9, pose[P.PELVIS + 2]);
    this.shared.uShBias.value.x = this.shadows.biasNear;
    this.shadows.render(r, this.sceneNear, this.shadows.camNear, this.shadows.near);

    // --- frame: far and near depth partitions, then the camera pass ---
    this._beginScene();
    r.render(this.sceneFar, this.camFar);
    r.clearDepth();
    r.render(this.sceneNear, this.camNear);
    this._develop(); // anything drawn into the scene belongs above this line
    this._mbFresh = false;
  }
}
