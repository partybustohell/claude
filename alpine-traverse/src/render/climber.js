// The climber's visible body: axe with the gripping right hand, arms solved
// back from the grip, legs solved from the planted boots. Torso and head are
// drawn only into the shadow map, so the shadow on the snow is complete.
import * as THREE from 'three';
import { BODY, POSE } from '../sim/player.js';
import { COMMON, SURFACE } from './glsl.js';
import { buildAxe, buildGloveOnAxe, buildGauntlet, buildLeftGlove, buildBoot, buildLimb, buildTorso, buildHead, HAND, BOOT } from './props.js';

// One material for everything the climber wears and holds (and the loose snow lumps).
// Vertex inputs: color = linear albedo, pbr = (roughness, metalness), and optionally
// fab = (weave u, weave v, cloth class, exposure) on garments built by buildLimb / buildTorso.
// The surface kind follows from those values:
//   metal > 0.5            steel: mirrors sky, warm sun glow and the snow, with a brushed micro relief
//   fab.z > 0.25           cloth: weave and crinkle relief, sheen at grazing angles, soft gloss,
//                          folds darkened by the baked exposure (1 = shell fabric, 0.5 = matte knit / softshell)
//   otherwise              leather, rubber, webbing, paint: grain relief growing with roughness
const PROP_VERT = /* glsl */ `
attribute vec3 color;
attribute vec2 pbr;
attribute vec4 fab;
uniform float uHasFab;
// centroid: with multisampling a pixel whose centre lies off the triangle would otherwise extrapolate
// these, by metres on a face seen edge-on, and a spot in shade would light up as a single hot texel
centroid varying vec3 vWorld;
centroid varying vec3 vNormal;
centroid varying vec3 vColor;
centroid varying vec2 vPbr;
centroid varying vec3 vObj;
centroid varying vec4 vFab;
void main() {
  mat4 m = modelMatrix;
  #ifdef USE_INSTANCING
  m = m * instanceMatrix;
  #endif
  vec4 wp = m * vec4(position, 1.);
  vWorld = wp.xyz;
  vNormal = mat3(m) * normal;
  vColor = color;
  vPbr = pbr;
  vObj = position;
  vFab = mix(vec4(0., 0., 0., 1.), fab, uHasFab);
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`;

const PROP_FRAG = /* glsl */ `
${COMMON}
${SURFACE}
uniform float uFade;
uniform float uSnowy;
centroid varying vec3 vWorld;
centroid varying vec3 vNormal;
centroid varying vec3 vColor;
centroid varying vec2 vPbr;
centroid varying vec3 vObj;
centroid varying vec4 vFab;

// Woven cloth reads darker and less saturated than its nominal colour: threads shadow each
// other and their surface scatters a little colourless light.
const float CLOTH_SELF = .66, CLOTH_SAT = 1.;
// Extra sky light and light off the sunlit slopes on shell cloth standing in shade.
const vec2 OPEN_SHADE = vec2(1.5, .22);
const float HIDE_SHADE = .3;
// Share of the sun that comes through a fold of thin shell cloth standing off the limb.
const float THROUGH = .6;

// Tilt the normal by a height field h (metres) known only per fragment (after M. Mikkelsen,
// "Bump mapping unparametrized surfaces on the GPU").
vec3 bumpN(vec3 N, vec3 p, float h) {
  vec3 dpx = dFdx(p), dpy = dFdy(p);
  vec3 r1 = cross(dpy, N), r2 = cross(N, dpx);
  float det = dot(dpx, r1);
  vec3 g = sign(det) * (dFdx(h) * r1 + dFdy(h) * r2);
  // seen edge-on, or on a sliver of a triangle, det and g vanish together: keep the plain normal
  vec3 n = abs(det) * N - g;
  float l = length(n);
  return l > 0. ? n / l : N;
}

// What a glossy surface mirrors: sky with the glow round the sun above, snow below.
vec3 envRefl(vec3 R, float blur, float lit) {
  vec3 sky = skyBase(normalize(vec3(R.x, max(R.y, 0.) + .04 + blur * .3, R.z)));
  // a rough surface mirrors a wide cone of sky, pale horizon included: never the dark blue zenith alone.
  // Thin haze and the white peaks all round also take most of the blue out of what a tool mirrors.
  sky = mix(sky, vec3(.34, .42, .54), blur * .8);
  sky = mix(sky, vec3(dot(sky, vec3(.3, .5, .2))) * vec3(1.03, 1., .96), .75);
  // in the shade of the buttress much of what a tool mirrors overhead is dark rock, not sky
  sky *= mix(.4, 1., lit);
  float sd = max(dot(R, uSunDir), 0.);
  sky += vec3(1., .78, .5) * (.06 * pow(sd, 6.) + .35 * pow(sd, mix(90., 24., blur)));
  // the ground on the far side from a low sun lies in the shadow of whoever holds the thing
  float lee = smoothstep(-.7, .1, dot(R.xz, uSunDir.xz) / max(length(R.xz) * length(uSunDir.xz), 1e-4));
  vec3 ground = mix(vec3(.10, .17, .30), vec3(.80, .70, .58), lit * mix(.3, 1., lee));
  // sky and ground meet in a soft band, also on polished metal: no tone step at the horizon
  float w = .14 + blur * .5;
  return mix(ground, sky, smoothstep(-w, w, R.y));
}

void main() {
  vec3 Ng = normalize(vNormal);
  vec3 V = normalize(cameraPosition - vWorld);
  // pbr.y is the metalness; garments (never metal) use its negative range for "on a stitched seam"
  float rough = vPbr.x, metal = max(vPbr.y, 0.), seam = max(-vPbr.y, 0.);
  vec3 alb = vColor;
  if (uSnowy > .5) {
    // loose snow: plain snow shading
    Surf s;
    s.alb = alb; s.N = Ng; s.gloss = 1. - rough; s.snow = 1.; s.soft = .62; s.ao = 1.; s.spark = 0.;
    float shs = dot(Ng, uSunDir) > -.05 ? sunShadow(vWorld + Ng * .006, uShBias.x * 2.5, uShBias.y) : 0.;
    gl_FragColor = vec4(finish(shade(s, V, shs)) * uFade, 1.);
    return;
  }
  float cloth = step(.25, vFab.z), shell = smoothstep(.6, .9, vFab.z), vis = vFab.w;
  float loft = clamp(vFab.z - 1., 0., 1.);                   // a stiff shell fold standing off the limb
  float hide = (1. - cloth) * smoothstep(.1, .2, vFab.z);     // glove leather

  // ---- micro relief
  float h = 0.;
  vec3 yarnAmb = vec3(0.), yarnCol = vec3(0.);
  if (cloth > .5) {
    vec2 uv = vFab.xy;                      // one unit = one ripstop square (4.5 mm)
    vec2 fw2 = fwidth(uv);
    float fw = max(fw2.x, fw2.y);
    if (shell > 0.) {
      // fine wrinkles pressed into the thin face fabric: short ridges lying mostly round the limb,
      // a second set on the bias, in patches
      float c1 = 1. - abs(vnoise(vec2(uv.x * .075, uv.y * .5) + 7.3) * 2. - 1.);
      float c2 = 1. - abs(vnoise(vec2(uv.x * .87 + uv.y * .5, uv.y * .87 - uv.x * .5) * vec2(.09, .62) + 21.7) * 2. - 1.);
      c2 *= c2 * smoothstep(.3, .6, vnoise(uv * .06 + 31.));
      h += (c1 * c1 * .00018 + c2 * .00014) * shell * (1. - smoothstep(.2, .6, fw));
    }
    if (shell < 1.) {
      // softshell and knit are nubbly instead
      h += (vnoise(uv * 1.9 + 3.1) - .5) * .00014 * (1. - shell) * (1. - smoothstep(.15, .4, fw));
    }
    // ripstop grid of heavier threads (barely there on a coated face), then the weave itself, each fading
    // before it would alias
    vec2 g = abs(fract(uv) - .5);
    float grid = max(smoothstep(.34, .5, g.x), smoothstep(.34, .5, g.y)) * (1. - smoothstep(.05, .12, fw)) * shell;
    h += grid * .000015;
    vec2 t = sin(uv * 37.7);
    float weave = t.x * t.y * (1. - smoothstep(.02, .045, fw));
    h += weave * .000025;
    float fibre = (vnoise(uv * 2.7 + 3.1) - .5) * (1. - smoothstep(.12, .3, fw));
    // a woven face shadows itself in direct sun: darker than the yarn, with a little colourless scatter
    // from the fibres. Under light from all round the weave gives the rest back (yarnAmb, added below).
    vec3 yarn = mix(vec3(dot(alb, vec3(.2126, .7152, .0722))), alb, CLOTH_SAT)
      * (1. + grid * .01 + weave * .08 + fibre * mix(.26, .12, shell));
    float selfSh = mix(.7, CLOTH_SELF, shell);
    yarnCol = yarn;
    alb = yarn * selfSh + mix(.009, .003, shell);
    yarnAmb = yarn * (1. - selfSh) + .035 * (1. - shell);   // the nap of a softshell also scatters skylight
    // two rows of topstitching beside every seam
    float sw = fwidth(seam) + 1e-4;
    float stitch = (1. - smoothstep(.05, .05 + sw * 1.2, abs(seam - .5))) * (1. - smoothstep(.12, .35, sw))
      * smoothstep(.12, .2, abs(fract(uv.y * 1.5) - .5));
    h += stitch * .00012;
    alb *= 1. + stitch * .28;
    // light bounces between the faces of a fold: deeper, more saturated colour
    alb *= mix(vec3(1.), alb / max(max(alb.r, alb.g), max(alb.b, 1e-3)), (1. - vis) * .45);
  } else {
    float px = length(fwidth(vObj));
    if (metal > .5) {
      // brushed steel: fine streaks along the tool
      float f1 = 1. - smoothstep(.0004, .0011, px);
      h += (vnoise3(vObj * vec3(620., 620., 30.)) - .5) * .00005 * f1;
      h += (vnoise3(vObj * vec3(160., 160., 24.) + 9.) - .5) * .00006;
    } else {
      // leather / rubber / webbing grain, stronger on rougher surfaces
      float gr = smoothstep(.42, .62, rough);
      float f1 = 1. - smoothstep(.0007, .0018, px), f2 = 1. - smoothstep(.002, .005, px);
      float c1 = abs(vnoise3(vObj * 430.) - .5), c2 = abs(vnoise3(vObj * 140. + 5.) - .5);
      h += (c1 * .00028 * f1 + c2 * .0005 * f2) * gr;
      alb *= 1. - gr * (.5 - c1) * .22 * f1;
    }
  }
  vec3 N = bumpN(Ng, vWorld, h);

  // ---- light
  float ndl = dot(N, uSunDir), lam = max(ndl, 0.), nv = max(dot(N, V), 0.);
  float sh = ndl > -.05 ? sunShadow(vWorld + Ng * .006, uShBias.x * 2.5, uShBias.y) : 0.;
  // is the air round this spot in sunshine? decides the light thrown back up by the snow
  float lit = sh > .97 ? 1. : sunShadow(vWorld + uSunDir * .22, uShBias.x * 2.5, uShBias.y);
  sh *= mix(.5, 1., vis);

  Surf s;
  s.alb = alb * (1. - .72 * metal);   // brushed, worn metal still scatters a good part of the light
  s.N = N;
  s.gloss = 0.;
  s.snow = 0.;
  s.soft = .62;
  s.ao = mix(.3, 1., vis);
  s.spark = 0.;
  vec3 col = shade(s, V, sh);
  // Held and worn things sit just above bright snow: where the air round a shadowed or back-facing
  // spot is in sunshine, its sideways and downward faces get the warm light the snow throws back
  // (shade() gives shadowed surfaces only a fifth of it).
  float side = .16 + .84 * pow(clamp(1. - N.y, 0., 1.), 1.5);
  col += s.alb * uBounce * vec3(1.16, 1.1, .99) * max(lit - sh, 0.) * side * s.ao;

  // Gloves in open shade keep their warm brown: light off the sunlit slopes, not only the blue sky.
  col += s.alb * uBounce * HIDE_SHADE * (1. - lit) * hide * s.ao;

  vec3 H = normalize(V + uSunDir);
  float ndh = max(dot(N, H), 0.), vdh = max(dot(V, H), 0.);
  if (cloth > .5) {
    // light scattered through the fabric softens the terminator
    float shw = mix(lit, sh, smoothstep(-.05, .12, ndl)) * vis;
    float wrap = clamp((ndl + .28) / 1.28, 0., 1.);
    col += alb * uSunCol * shw * max(wrap - lam, 0.) * .5;
    // fibres catch the light at grazing angles
    float fz = pow(clamp(1. - nv, 0., 1.), 3.);
    vec3 sheen = mix(alb, vec3(dot(alb, vec3(.3, .5, .2))), mix(.3, .12, shell)) * 1.5 + mix(.012, .008, shell);
    vec3 ambE = uSkyAmb * (.55 + .45 * N.y) + uBounce * mix(.18, 1., lit) * (.5 - .5 * N.y);
    col += sheen * fz * (uSunCol * shw * (.25 + .75 * wrap) + ambE * s.ao) * mix(.3, .6, shell);
    col += yarnAmb * ambE * s.ao;
    // Thin bright shell cloth in open shade: the climber stands clear of the ground, under the whole sky
    // and facing sunlit slopes, and the cloth lets that light through. It stays far brighter than the
    // shaded snow at the feet.
    col += yarnCol * (uSkyAmb * (.3 + .7 * max(N.y, 0.)) * OPEN_SHADE.x + uBounce * OPEN_SHADE.y) * (1. - lit) * shell * s.ao;
    // A fold of thin shell cloth standing clear of the arm lets a low sun through from behind: just past
    // the terminator its crest glows in the cloth's own colour, deeper for the second pass through the dye.
    float back = smoothstep(-.6, -.08, ndl) * (1. - smoothstep(0., .3, ndl));
    vec3 dye = yarnCol / max(max(yarnCol.r, yarnCol.g), max(yarnCol.b, 1e-3));
    col += yarnCol * dye * uSunCol * lit * loft * back * THROUGH * s.ao;
    // soft sheen of the stiff coated face, wide enough to light a whole fold; softshell has none
    float gl = pow(ndh, 9.) * .09 + pow(ndh, 40.) * .14;
    col += uSunCol * sh * smoothstep(0., .2, ndl) * gl * shell;
  } else {
    // mirror reflection of the surroundings
    vec3 R = reflect(-V, N);
    float fr = pow(clamp(1. - nv, 0., 1.), 5.), gloss = 1. - rough;
    vec3 F = mix(vec3((.04 * gloss + .96 * fr * gloss * gloss)), vColor + (1. - vColor) * fr, metal);
    col += envRefl(R, rough, lit) * F * mix(1., .62, metal);
    // sun highlight, energy-normalised so smooth things glint and rough ones glow
    float a = max(rough * rough, .04), pw = 2. / (a * a) - 2.;
    vec3 Fh = mix(vec3(.04), vColor, metal);
    Fh += (1. - Fh) * pow(clamp(1. - vdh, 0., 1.), 5.);
    // worn glove hide and its soft-shell pads are dull: hardly any highlight of their own
    col += uSunCol * sh * smoothstep(0., .1, ndl) * min(Fh * pow(ndh, pw) * (pw + 2.) * .125 * mix(1., .25, metal), vec3(mix(6., 2., metal))) * (1. - .8 * hide);
  }
  gl_FragColor = vec4(finish(col) * uFade, 1.);
}
`;

const DEPTH_VERT = /* glsl */ `
void main() {
  mat4 m = modelMatrix;
  #ifdef USE_INSTANCING
  m = m * instanceMatrix;
  #endif
  gl_Position = projectionMatrix * viewMatrix * m * vec4(position, 1.);
}
`;

export function makePropMaterials(shared, snowy = 0) {
  const uHasFab = { value: 0 };
  const mat = new THREE.ShaderMaterial({ uniforms: { ...shared, uSnowy: { value: snowy }, uHasFab }, vertexShader: PROP_VERT, fragmentShader: PROP_FRAG });
  // Meshes without the cloth attribute read it as "not cloth, fully exposed".
  mat.defaultAttributeValues.fab = [0, 0, 0, 1];
  mat.onBeforeRender = (renderer, scene, camera, geometry) => {
    const has = geometry.attributes.fab ? 1 : 0;
    if (uHasFab.value !== has) { uHasFab.value = has; mat.uniformsNeedUpdate = true; }
  };
  const depth = new THREE.ShaderMaterial({ vertexShader: DEPTH_VERT, fragmentShader: 'void main(){ gl_FragColor = vec4(1.); }', side: THREE.DoubleSide });
  return { mat, depth };
}

const v = () => new THREE.Vector3();
const _a = v(), _b = v(), _c = v(), _x = v(), _y = v(), _z = v();

// Place a mesh modelled along +Y so it runs from a to b, rolled so +X faces `side`.
function span(mesh, a, b, side, restLen) {
  _y.subVectors(b, a);
  const len = _y.length();
  _y.multiplyScalar(1 / len);
  _x.copy(side).addScaledVector(_y, -side.dot(_y));
  if (_x.lengthSq() < 1e-8) _x.set(1, 0, 0).addScaledVector(_y, -_y.x);
  _x.normalize();
  _z.crossVectors(_x, _y);
  const s = restLen ? len / restLen : 1;
  mesh.matrix.set(
    _x.x, _y.x * s, _z.x, a.x,
    _x.y, _y.y * s, _z.y, a.y,
    _x.z, _y.z * s, _z.z, a.z,
    0, 0, 0, 1);
}

// Two-bone IK: joint position between root and tip, bent toward `hint`.
function bend(root, tip, la, lb, hint, out) {
  _a.subVectors(tip, root);
  let d = _a.length();
  _a.multiplyScalar(1 / Math.max(d, 1e-6));
  d = Math.min(Math.max(d, Math.abs(la - lb) + 0.01), la + lb - 0.004);
  const x = (la * la - lb * lb + d * d) / (2 * d);
  const r = Math.sqrt(Math.max(la * la - x * x, 0));
  _b.subVectors(hint, root);
  _b.addScaledVector(_a, -_b.dot(_a));
  if (_b.lengthSq() < 1e-8) _b.set(0, -1, 0).addScaledVector(_a, _a.y);
  _b.normalize();
  return out.copy(root).addScaledVector(_a, x).addScaledVector(_b, r);
}

const clamp = (x, a, b) => Math.min(Math.max(x, a), b);
const smooth01 = (t) => { t = clamp(t, 0, 1); return t * t * (3 - 2 * t); };
const SHIN = BODY.shin - 0.06;                       // knee to the ankle point inside the boot shaft
const LEG_MAX = (BODY.thigh + SHIN) * 0.985;         // limbs stop short of dead straight, so joints never snap
const ARM_MAX = (BODY.upperArm + BODY.foreArm) * 0.985;
const FORE_R = BODY.foreArm + HAND.gauntlet;          // right elbow to the wrist joint: sleeve, then the gauntlet of the glove
const ARM_R_MAX = (BODY.upperArm + FORE_R) * 0.985;
const YOKE = 0.19;                                   // rest length of a shoulder yoke, m
const SHOULDER_GIVE = 0.09;                          // m a reaching shoulder comes forward with the arm
const HEAD_CLEAR = 0.15;                            // m the right arm's line keeps from the eye
const SHOULDER_CLEAR = 0.2;                          // m a shoulder keeps below a camera that is over it
const KNEE_OUT = 0.06;

export class Climber {
  constructor(gfx) {
    const { mat, depth } = makePropMaterials(gfx.shared);
    this.object = new THREE.Group();
    const add = (geo, shadowOnly = false) => {
      const m = new THREE.Mesh(geo, mat);
      m.matrixAutoUpdate = false;
      m.frustumCulled = false;
      m.userData.depthMaterial = depth;
      if (shadowOnly) { m.userData.shadowOnly = true; m.visible = false; }
      this.object.add(m);
      return m;
    };
    // Trousers are the same dark brown-grey softshell as the hem modelled on the boots.
    const ORANGE = [0.66, 0.175, 0.035], RUST = [0.31, 0.042, 0.019], CUFF = [0.21, 0.032, 0.020], TROUSER = [0.032, 0.025, 0.018];
    // rust panel over the top of the forearm, orange underneath
    const SLEEVE = { wrinkle: 0.006, stiff: 0.014, band: { from: 0.74, to: 0.93, color: RUST }, panel: { under: 20, top: 140 }, cuffColor: CUFF, cuffLen: 0.055, cuffKind: 'shell' };
    this.axe = add(buildAxe());
    this.glove = add(buildGloveOnAxe());
    this.lglove = add(buildLeftGlove());
    this.foreR = add(buildLimb(BODY.foreArm, 0.066, 0.042, ORANGE, 0.82, SLEEVE));
    this.upperR = add(buildLimb(BODY.upperArm, 0.076, 0.068, ORANGE, 0.82, { wrinkle: 0.006, stiff: 0.014 }));
    // Same sleeves on both arms: the left one shows at the frame edge when looking down.
    this.foreL = add(buildLimb(BODY.foreArm, 0.066, 0.050, ORANGE, 0.82, { ...SLEEVE, mirror: true }));
    this.upperL = add(buildLimb(BODY.upperArm, 0.076, 0.068, ORANGE, 0.82, { wrinkle: 0.006, stiff: 0.014, mirror: true }));
    this.boots = [add(buildBoot(-1)), add(buildBoot(1))];
    // Slim softshell legs. A bent knee seen from above is cloth drawn over the kneecap, with broad bulges
    // and the folds pushed round behind it: neither a ball nor a smooth ellipse.
    this.thigh = [0, 1].map(() => add(buildLimb(BODY.thigh, 0.076, 0.054, TROUSER, 0.85, { wrinkle: 0.006, slack: 2.2, lobes: 0.0065, taut: 'far', kind: 'softshell' })));
    this.shin = [0, 1].map(() => add(buildLimb(BODY.shin, 0.055, 0.048, TROUSER, 0.85, { wrinkle: 0.005, slack: 2.0, lobes: 0.003, taut: 'start', kind: 'softshell' })));
    this.torso = add(buildTorso(), true);
    // Shadow-only shoulder yokes: the trunk is one rigid piece and the shoulders give with the arms,
    // so these fill between the base of the neck and each shoulder joint.
    this.yoke = [0, 1].map(() => add(buildLimb(YOKE, 0.088, 0.080, ORANGE, 0.82), true));
    this.head = add(buildHead(), true);
    this.gauntlet = add(buildGauntlet());
    this.jointL = new THREE.Vector3(...HAND.joint);
    this.fdirL = new THREE.Vector3(...HAND.forearmDir);
  }

  update(p) {
    const P = POSE;
    const yaw = p[P.TYAW];
    const f = v().set(-Math.sin(yaw), 0, -Math.cos(yaw)), r = v().set(Math.cos(yaw), 0, -Math.sin(yaw));
    const pel = v().set(p[0], p[1], p[2]);
    const cam = v().set(p[P.CAM], p[P.CAM + 1], p[P.CAM + 2]);

    // The camera rides the head, so the neck is wherever the simulation put the camera
    // (trunk lean, roll and the look-down stoop are all in that position already).
    this.head.matrix.makeRotationFromEuler(new THREE.Euler(p[P.HPITCH], p[P.HYAW], p[P.HROLL], 'YXZ'));
    const neck = v().set(0, -BODY.camUp, BODY.camFwd).applyMatrix4(this.head.matrix).add(cam);
    this.head.matrix.setPosition(neck);

    // Boots, and the ankle point each shin ends at.
    const ankles = [v(), v()];
    for (let s = 0; s < 2; s++) {
      const o = s === 0 ? P.FL : P.FR;
      const m = this.boots[s].matrix.makeRotationFromEuler(new THREE.Euler(p[o + 4], p[o + 3], p[o + 5], 'YXZ'));
      m.setPosition(p[o], p[o + 1], p[o + 2]);
      ankles[s].set(BOOT.ankle[0], BOOT.ankle[1] + 0.06, BOOT.ankle[2]).applyMatrix4(m);
    }

    // Bowing to look at the feet or to reach the axe, the hips go back under the leaning
    // trunk (the simulation decides how far): knees and thighs are then behind the eye, and
    // what shows is the shins running up from the bottom of the view to the boots. The hips
    // never sit further from an ankle than the leg is long.
    const hipC = v().set(p[P.HIP], p[P.HIP + 1], p[P.HIP + 2]);
    for (let k = 0; k < 3; k++) for (let s = 0; s < 2; s++) {
      _c.copy(hipC).addScaledVector(r, (s === 0 ? -1 : 1) * BODY.hipHalf).sub(ankles[s]);
      const d = _c.length();
      if (d > LEG_MAX) hipC.addScaledVector(_c, (LEG_MAX - d) / d);
    }
    // Spine from the hips to the neck; a bent back is a little shorter than a straight one.
    const up = v().subVectors(neck, hipC);
    const spineK = up.length() / BODY.neckUp;
    up.normalize();
    const right = v().copy(r).addScaledVector(up, -r.dot(up)).normalize();
    const fwd = v().crossVectors(up, right);
    const shC = v().copy(hipC).addScaledVector(up, BODY.spine * spineK);
    const shR = v().copy(shC).addScaledVector(right, BODY.shoulderHalf);
    const shL = v().copy(shC).addScaledVector(right, -BODY.shoulderHalf);
    // Where the simulation hangs the left hand from: its own upright shoulder.
    const sp = Math.tan(p[P.TPITCH]), sr = Math.tan(p[P.TROLL]);
    const up0 = v().copy(f).multiplyScalar(sp).addScaledVector(r, sr); up0.y = 1; up0.normalize();
    const shL0 = v().copy(r).addScaledVector(up0, -r.dot(up0)).normalize().multiplyScalar(-BODY.shoulderHalf)
      .addScaledVector(up0, BODY.spine).add(pel);
    // Looking down over a shoulder, that shoulder drops clear of the camera.
    for (const s of [shR, shL]) {
      const top = cam.y - SHOULDER_CLEAR * smooth01((0.32 - Math.hypot(s.x - cam.x, s.z - cam.z)) / 0.2);
      if (s.y > top) s.y = top;
    }

    // Axe: spike at the tip, shaft toward the grip, pick along the stored heading.
    const tip = v().set(p[P.TIP], p[P.TIP + 1], p[P.TIP + 2]);
    const ay = v().set(p[P.GRIP] - tip.x, p[P.GRIP + 1] - tip.y, p[P.GRIP + 2] - tip.z).normalize();
    const az = v().set(-p[P.PICK], 0, -p[P.PICK + 2]);
    az.addScaledVector(ay, -az.dot(ay)).normalize();
    const ax = v().crossVectors(ay, az);
    // The head is held turned under the hand (HAND.turn, clockwise seen from above); the glove is modelled
    // in that turned frame, so the hand and the arm are where the plain heading would put them.
    const cT = Math.cos(HAND.turn), sT = Math.sin(HAND.turn);
    _a.copy(ax).multiplyScalar(cT).addScaledVector(az, sT);
    _b.copy(az).multiplyScalar(cT).addScaledVector(ax, -sT);
    this.axe.matrix.makeBasis(_a, ay, _b).setPosition(tip);
    this.glove.matrix.copy(this.axe.matrix);

    // Right arm back from the wrist. At full reach the shoulder comes forward with the
    // arm; past that both sleeves lengthen together rather than the forearm alone.
    // The arm is solved to the wrist joint; the sleeve stops short of it and the gauntlet covers the rest.
    const wrist = v().copy(this.jointL).applyMatrix4(this.axe.matrix);
    const fdir = v().copy(this.fdirL).transformDirection(this.axe.matrix);
    _c.subVectors(wrist, shR);
    const reach = _c.length(), pull = clamp(reach - ARM_R_MAX, 0, SHOULDER_GIVE);
    shR.addScaledVector(_c, pull / reach);
    // The reaching arm passes beside the head, not through it: where the line from shoulder
    // to wrist comes within HEAD_CLEAR of the eye, the shoulder gives way.
    _c.subVectors(wrist, shR);
    const hq = v().subVectors(cam, shR), tc = clamp(hq.dot(_c) / _c.lengthSq(), 0, 0.7);
    hq.copy(shR).addScaledVector(_c, tc).sub(cam);
    const hd = hq.length();
    if (hd < HEAD_CLEAR && hd > 1e-4) shR.addScaledVector(hq, Math.min(0.12, (HEAD_CLEAR - hd) / (1 - tc)) / hd);
    const kR = Math.max(1, wrist.distanceTo(shR) / ARM_R_MAX);
    const hint = v().copy(wrist).addScaledVector(fdir, 0.3).addScaledVector(right, 0.30).addScaledVector(up, 0.03).addScaledVector(fwd, 0.17);
    // A folded arm right under the camera turns its elbow away from it.
    _c.copy(shR).add(wrist).multiplyScalar(0.5).sub(cam);
    const near = _c.length();
    hint.addScaledVector(_c, 0.8 * smooth01((0.34 - near) / 0.15) / near);
    const elbow = bend(shR, wrist, BODY.upperArm * kR, FORE_R * kR, hint, v());
    const cuff = v().lerpVectors(elbow, wrist, BODY.foreArm / FORE_R);
    span(this.upperR, shR, elbow, right, BODY.upperArm);
    span(this.foreR, elbow, cuff, right, BODY.foreArm);
    span(this.gauntlet, _b.lerpVectors(cuff, elbow, HAND.tuck / (BODY.foreArm * kR)), wrist, right, HAND.gauntlet + HAND.tuck);

    // Left arm: the hand keeps its place under the shoulder as the trunk stoops, and
    // stays within the arm's length. Elbow back and a little out.
    const lh = v().set(p[P.LHAND], p[P.LHAND + 1], p[P.LHAND + 2]).sub(shL0).add(shL);
    _c.subVectors(lh, shL);
    if (_c.length() > ARM_MAX) lh.copy(shL).addScaledVector(_c, ARM_MAX / _c.length());
    const hintL = v().copy(shL).add(lh).multiplyScalar(0.5).addScaledVector(right, -0.12).addScaledVector(fwd, -0.4);
    const elbowL = bend(shL, lh, BODY.upperArm, BODY.foreArm, hintL, v());
    span(this.upperL, shL, elbowL, right, BODY.upperArm);
    span(this.foreL, elbowL, lh, right, BODY.foreArm);
    // Glove: fingers continue the forearm, palm toward the body.
    const gy = v().subVectors(elbowL, lh).normalize();
    const gx = v().copy(right).addScaledVector(gy, -right.dot(gy)).normalize();
    const gz = v().crossVectors(gx, gy);
    this.lglove.matrix.makeBasis(gx, gy, gz).setPosition(lh);

    // Legs: the knee tracks between the way the body faces and the way the boot points,
    // a little outside the foot.
    const hips = [v(), v()], knees = [v(), v()];
    for (let s = 0; s < 2; s++) {
      const side = s === 0 ? -1 : 1, ankle = ankles[s];
      const hip = hips[s].copy(hipC).addScaledVector(r, side * BODY.hipHalf);
      const toe = _c.set(0, 0, -1).transformDirection(this.boots[s].matrix);
      toe.y = 0; toe.normalize().add(f).normalize();
      const kh = v().copy(hip).add(ankle).multiplyScalar(0.5).addScaledVector(toe, 0.5).addScaledVector(r, side * KNEE_OUT);
      const knee = bend(hip, ankle, BODY.thigh, SHIN, kh, knees[s]);
      span(this.thigh[s], hip, knee, right, BODY.thigh);
      span(this.shin[s], knee, ankle, right, BODY.shin);   // the mesh is cut to the boot top; the leg ends inside it
    }

    span(this.yoke[0], _a.copy(shC).addScaledVector(up, -0.03), shL, fwd, YOKE);
    span(this.yoke[1], _a, shR, fwd, YOKE);
    // Shadow-only trunk between the hips and the neck.
    this.torso.matrix.makeBasis(right, _c.copy(up).multiplyScalar(spineK), v().copy(fwd).negate()).setPosition(hipC);
    // Joint positions of this update, for tools and tests. wrist: the end of the right sleeve (where the
    // forearm mesh stops); hand: the wrist joint inside the glove.
    this.rig = { neck, hipC, shR, shL, elbow, elbowL, wrist: cuff, hand: wrist, lh, hips, knees, ankles, pull };
    for (const c of this.object.children) c.matrixWorldNeedsUpdate = true;
  }
}
