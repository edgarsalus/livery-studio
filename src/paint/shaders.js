// GLSL for the paint engine. All paint is stored per texel of one UV atlas; every pass looks up the
// texel's world position/normal (baked once) so brushes and decals work in 3D space, seam-free.

// Rasterise the meshes in UV space, writing world position (posTex) or normal + part id (nrmTex).
export const BAKE_VERT = /* glsl */ `
in vec3 position;
in vec3 normal;
in vec2 uv;
uniform mat4 modelMatrix;
out vec3 vPos;
out vec3 vNrm;
void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vPos = wp.xyz;
  vNrm = normalize(mat3(modelMatrix) * normal);
  gl_Position = vec4(uv * 2.0 - 1.0, 0.0, 1.0);
}`;

export const BAKE_FRAG = /* glsl */ `
in vec3 vPos;
in vec3 vNrm;
uniform int mode;
uniform float partId;
out vec4 outColor;
void main() {
  if (mode == 0) outColor = vec4(vPos, 1.0);
  else outColor = vec4(normalize(vNrm), partId);
}`;

// View-space depth (distance along the view axis) for visibility tests.
export const DEPTH_VERT = /* glsl */ `
in vec3 position;
uniform mat4 modelViewMatrix;
uniform mat4 projectionMatrix;
out float vDepth;
void main() {
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  vDepth = -mv.z;
  gl_Position = projectionMatrix * mv;
}`;

export const DEPTH_FRAG = /* glsl */ `
in float vDepth;
out vec4 outColor;
void main() { outColor = vec4(vDepth, 0.0, 0.0, 1.0); }`;

// Jump flood: for every uncovered texel find the nearest covered texel (used to pad UV seams).
export const JFA_INIT_FRAG = /* glsl */ `
in vec2 vUv;
uniform sampler2D posTex;
out vec4 outColor;
void main() {
  float covered = texture(posTex, vUv).a;
  outColor = covered > 0.5 ? vec4(vUv, 0.0, 1.0) : vec4(-1.0, -1.0, 0.0, 0.0);
}`;

export const JFA_STEP_FRAG = /* glsl */ `
in vec2 vUv;
uniform sampler2D src;
uniform float stepSize;
uniform float texel;
out vec4 outColor;
void main() {
  vec4 best = texture(src, vUv);
  float bestD = best.a > 0.5 ? distance(best.xy, vUv) : 1e9;
  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      vec2 o = vUv + vec2(float(x), float(y)) * stepSize * texel;
      if (o.x < 0.0 || o.y < 0.0 || o.x > 1.0 || o.y > 1.0) continue;
      vec4 s = texture(src, o);
      if (s.a > 0.5) {
        float d = distance(s.xy, vUv);
        if (d < bestD) { bestD = d; best = s; }
      }
    }
  }
  outColor = best;
}`;

// Shared projection helpers.
const VIS = /* glsl */ `
uniform sampler2D posTex;
uniform sampler2D nrmTex;
uniform sampler2D depthTex;
uniform mat4 viewProj;
uniform mat4 viewMat;
uniform vec3 camPos;
uniform vec3 camDir;
uniform bool isOrtho;
uniform float depthTol;
uniform bool mirror;
uniform int mirrorAxis;
uniform float ownSoft;    // > 0: wrap mode for whole-car views: any texel facing the view within acos(ownSoft) takes paint
uniform bool ownMode;     // surface ownership: paint only texels that face this projection most (of the 6 axis directions)
uniform bool usePartSet;  // only parts whose bit is set in partBits
uniform int partBits[8];
uniform int partDirs[52]; // per part, 6 bits: which axis directions have a design panel (+X,-X,+Y,-Y,+Z,-Z); 5 parts per int
float curPart = 0.0;      // part id (index + 1) of the texel being shaded
bool curMirrored = false;

int dirMask() {
  int i = int(curPart + 0.5) - 1;
  if (i < 0 || i >= 260) return 63;
  int m = (partDirs[i / 5] >> ((i % 5) * 6)) & 63;
  if (m == 0) return 63;
  m |= 8; // the underside always competes, so bottoms stay unpainted
  if (curMirrored) {
    int sh = mirrorAxis * 2;
    int a = (m >> sh) & 1;
    int b = (m >> (sh + 1)) & 1;
    m = (m & ~(3 << sh)) | (a << (sh + 1)) | (b << sh);
  }
  return m;
}

bool partAllowed(float id) {
  if (!usePartSet) return true;
  int i = int(id + 0.5) - 1;
  if (i < 0 || i >= 256) return true;
  return ((partBits[i / 32] >> (i % 32)) & 1) != 0;
}

// Soft partition of unity over the axis directions that have a design panel on this part, sharpened so neighbouring
// panels meet in a thin seam. Directions without a panel (thin edges of plates, small faces) are shared out to the
// neighbouring panels, so the edge of a fence or endplate takes the paint of its faces instead of showing the base colour.
float ownership(vec3 n, vec3 d) {
  const float k = 12.0;
  int m = dirMask();
  float e[6] = float[6](exp(k * n.x), exp(-k * n.x), exp(k * n.y), exp(-k * n.y), exp(k * n.z), exp(-k * n.z));
  float s = 0.0;
  for (int j = 0; j < 6; j++) if (((m >> j) & 1) != 0) s += e[j];
  int dj = abs(d.x) > 0.7 ? (d.x > 0.0 ? 0 : 1) : abs(d.y) > 0.7 ? (d.y > 0.0 ? 2 : 3) : abs(d.z) > 0.7 ? (d.z > 0.0 ? 4 : 5) : -1;
  if (dj >= 0 && ((m >> dj) & 1) == 0) return 0.0;
  float w = exp(k * dot(n, d)) / max(s, 1e-6);
  return smoothstep(0.25, 0.4, w); // panels overlap slightly at seams, so the upper layer wins with no gap
}

// Returns facing factor (0 = not visible). ndcOut receives the projected position.
float visible(vec3 p, vec3 n, out vec3 ndcOut) {
  vec4 clip = viewProj * vec4(p, 1.0);
  vec3 ndc = clip.xyz / clip.w;
  ndcOut = ndc;
  if (abs(ndc.x) > 1.0 || abs(ndc.y) > 1.0 || abs(ndc.z) > 1.0) return 0.0;
  if (ownMode) {
    float w = ownership(normalize(n), -normalize(camDir));
    if (ownSoft > 0.0) w = max(w, smoothstep(ownSoft - 0.15, ownSoft + 0.15, dot(normalize(n), -normalize(camDir))));
    return w > 0.001 ? w : 0.0;
  }
  vec3 V = isOrtho ? -camDir : normalize(camPos - p);
  float facing = dot(n, V);
  if (facing < 0.02) return 0.0;
  float d = -(viewMat * vec4(p, 1.0)).z;
  float sd = texture(depthTex, ndc.xy * 0.5 + 0.5).r;
  if (d > sd + depthTol) return 0.0;
  return facing;
}

vec3 mirrorVec(vec3 v) {
  if (mirrorAxis == 0) v.x = -v.x;
  else if (mirrorAxis == 1) v.y = -v.y;
  else v.z = -v.z;
  return v;
}
`;

// Brush stamps or a screen-space shape (lasso / template): accumulate a coverage mask (MAX blended).
export const STAMP_FRAG = /* glsl */ `
in vec2 vUv;
${VIS}
uniform vec4 stamps[64]; // xy = ndc centre, z = radius (in ndc-y units), w = strength
uniform int stampCount;
uniform float hardness;
uniform float aspect;
uniform float partLock;  // >= 0: only paint this part id
uniform bool useShape;
uniform sampler2D shapeTex;
out vec4 outColor;

float brush(vec3 ndc) {
  // Level 0: neighbouring atlas texels can be far apart on the car, so automatic mip selection would blur in the whole image.
  if (useShape) return textureLod(shapeTex, ndc.xy * 0.5 + 0.5, 0.0).r;
  float a = 0.0;
  for (int i = 0; i < 64; i++) {
    if (i >= stampCount) break;
    vec2 d = ndc.xy - stamps[i].xy;
    d.x *= aspect;
    float r = length(d) / stamps[i].z;
    float f = 1.0 - smoothstep(hardness * 0.999, 1.0, r);
    a = max(a, f * stamps[i].w);
  }
  return a;
}

void main() {
  vec4 P = texture(posTex, vUv);
  if (P.a < 0.5) { outColor = vec4(0.0); return; }
  vec4 N = texture(nrmTex, vUv);
  if (partLock >= 0.0 && abs(N.a - partLock) > 0.5) { outColor = vec4(0.0); return; }
  if (!partAllowed(N.a)) { outColor = vec4(0.0); return; }
  curPart = N.a;
  vec3 n = N.xyz;
  vec3 ndc;
  float a = 0.0;
  float f = visible(P.xyz, n, ndc);
  float edge = useShape ? 0.05 : 0.2;
  if (f > 0.0) a = brush(ndc) * smoothstep(0.02, edge, f);
  if (mirror) {
    curMirrored = true;
    float fm = visible(mirrorVec(P.xyz), mirrorVec(n), ndc);
    curMirrored = false;
    if (fm > 0.0) a = max(a, brush(ndc) * smoothstep(0.02, edge, fm));
  }
  outColor = vec4(a);
}`;

// Fill every texel of one part (or all parts when partId < 0).
export const FILL_FRAG = /* glsl */ `
in vec2 vUv;
uniform sampler2D posTex;
uniform sampler2D nrmTex;
uniform float partId;
out vec4 outColor;
void main() {
  if (texture(posTex, vUv).a < 0.5) { outColor = vec4(0.0); return; }
  float id = texture(nrmTex, vUv).a;
  outColor = (partId < 0.0 || abs(id - partId) < 0.5) ? vec4(1.0) : vec4(0.0);
}`;

// Merge a stroke mask into a layer (straight alpha).
export const COMMIT_FRAG = /* glsl */ `
in vec2 vUv;
uniform sampler2D layerTex;
uniform sampler2D maskTex;
uniform vec3 color;
uniform float opacity;
uniform bool erase;
out vec4 outColor;
void main() {
  vec4 dst = texture(layerTex, vUv);
  float m = texture(maskTex, vUv).r * opacity;
  if (erase) { outColor = vec4(dst.rgb, dst.a * (1.0 - m)); return; }
  float a = m + dst.a * (1.0 - m);
  vec3 c = a > 0.0 ? (color * m + dst.rgb * dst.a * (1.0 - m)) / a : color;
  outColor = vec4(c, a);
}`;

// Decal projection from an orthographic projector.
export const DECAL_FRAG = /* glsl */ `
in vec2 vUv;
${VIS}
uniform sampler2D img;
uniform bool readable;
uniform bool flipX;
uniform int recolorMode; // 0 original, 1 one colour, 2 two-tone (dark -> colA, light -> colB)
uniform vec3 colA;
uniform vec3 colB;
uniform float facingLo;
out vec4 outColor;

vec4 decal(vec3 p, vec3 n, bool mirrored) {
  vec3 ndc;
  float f = visible(p, n, ndc);
  if (f <= 0.0) return vec4(0.0);
  vec2 uv = ndc.xy * 0.5 + 0.5;
  if (flipX) uv.x = 1.0 - uv.x;
  if (mirrored && readable) uv.x = 1.0 - uv.x;
  vec4 c = textureLod(img, uv, 0.0); // level 0: see brush()
  if (recolorMode == 1) c.rgb = colA;
  else if (recolorMode == 2) {
    float l = dot(c.rgb, vec3(0.2126, 0.7152, 0.0722));
    c.rgb = mix(colA, colB, smoothstep(0.3, 0.7, l));
  }
  c.a *= ownMode ? f : smoothstep(facingLo, facingLo + 0.13, f);
  return c;
}

void main() {
  vec4 P = texture(posTex, vUv);
  if (P.a < 0.5) { outColor = vec4(0.0); return; }
  vec4 N = texture(nrmTex, vUv);
  if (!partAllowed(N.a)) { outColor = vec4(0.0); return; }
  curPart = N.a;
  vec3 n = N.xyz;
  vec4 c = decal(P.xyz, n, false);
  if (mirror) {
    curMirrored = true;
    vec4 m = decal(mirrorVec(P.xyz), mirrorVec(n), true);
    curMirrored = false;
    if (m.a > c.a) c = m;
  }
  outColor = c;
}`;

export const SOLID_FRAG = /* glsl */ `
uniform vec4 color;
out vec4 outColor;
void main() { outColor = color; }`;

const FINISH_FN = /* glsl */ `
// Layer constant for composite channel: mode 1 (clearcoat, rough, metal), mode 2 (iridescence, thickness, 0).
vec3 finishValue(vec4 f, int mode, vec3 p) {
  if (mode == 1 && f.w > 0.5) {
    // Brushed metal: fine streaks running along the car (X axis).
    vec2 k = floor(p.yz * vec2(2600.0, 2600.0));
    float n = fract(sin(dot(k, vec2(12.9898, 78.233))) * 43758.5453);
    float n2 = fract(sin(dot(floor(p.yz * 700.0), vec2(39.3, 11.7))) * 24634.63);
    return vec3(f.x, clamp(f.y + (n - 0.5) * 0.22 + (n2 - 0.5) * 0.1, 0.05, 1.0), f.z);
  }
  return f.xyz;
}
`;


// The cockpit opening (driver's hole) is no livery space: a rounded rectangle in top view (x, z), below the rim height.
// The outside of the bodywork around it (facing away from the opening, not upward) keeps its livery.
export const COCKPIT_FN = /* glsl */ `
uniform bool ckOn;
uniform vec2 ckC;   // centre (x, z)
uniform vec2 ckH;   // half size (x, z)
uniform float ckRim;
float inCockpit(vec3 p, vec3 n) {
  if (!ckOn) return 0.0;
  vec2 r = p.xz - ckC;
  vec2 d = abs(r / max(ckH, vec2(1e-4)));
  if (d.x * d.x * d.x * d.x + d.y * d.y * d.y * d.y >= 1.0 || p.y >= ckRim + 0.005) return 0.0;
  if (dot(n.xz, r) > 0.0 && n.y < 0.5) return 0.0;
  return 1.0;
}
`;

// Blend one layer into an accumulation chain.
// premul false: opaque chain (below); true: premultiplied chain (above).
// mode 0: colour, 1: clearcoat/roughness/metal, 2: iridescence.
export const BLEND_FRAG = /* glsl */ `
in vec2 vUv;
uniform sampler2D accTex;
uniform sampler2D layerTex;
uniform sampler2D posTex;
uniform float opacity;
uniform bool premul;
uniform int mode;
uniform vec4 finish;
uniform sampler2D clipTex;
uniform bool useClip;
out vec4 outColor;
${FINISH_FN}
void main() {
  vec4 acc = texture(accTex, vUv);
  vec4 L = texture(layerTex, vUv);
  float a = L.a * opacity;
  if (useClip) a *= texture(clipTex, vUv).a;
  vec3 c = mode == 0 ? L.rgb : finishValue(finish, mode, texture(posTex, vUv).xyz);
  if (premul) outColor = vec4(c * a + acc.rgb * (1.0 - a), a + acc.a * (1.0 - a));
  else outColor = vec4(mix(acc.rgb, c, a), 1.0);
}`;

// Final composite: below + active layer (with live stroke) + above, seam padding, colour space.
export const FINAL_FRAG = /* glsl */ `
in vec2 vUv;
uniform sampler2D posTex;
uniform sampler2D seamTex;
uniform sampler2D belowTex;
uniform sampler2D aboveTex;
uniform sampler2D layerTex;
uniform sampler2D maskTex;
uniform bool hasLayer;
uniform float layerOpacity;
uniform bool hasStroke;
uniform vec3 strokeColor;
uniform float strokeOpacity;
uniform bool strokeErase;
uniform int mode;
uniform vec4 finish;
uniform bool toLinear;
uniform sampler2D clipTex;
uniform bool useClip;
uniform sampler2D nrmTex;
uniform vec4 ckBase;  // base paint: colour (mode 0) or finish constant
out vec4 outColor;
${FINISH_FN}
${COCKPIT_FN}
vec3 srgbToLinear(vec3 c) {
  return mix(c / 12.92, pow((c + 0.055) / 1.055, vec3(2.4)), step(0.04045, c));
}

void main() {
  vec2 uv = vUv;
  if (texture(posTex, uv).a < 0.5) {
    vec4 s = texture(seamTex, uv);
    if (s.a > 0.5) uv = s.xy;
  }
  vec3 c = texture(belowTex, uv).rgb;
  if (hasLayer) {
    vec4 L = texture(layerTex, uv);
    vec3 fv = mode == 0 ? vec3(0.0) : finishValue(finish, mode, texture(posTex, uv).xyz);
    vec3 lc = mode == 0 ? L.rgb : fv;
    float la = L.a;
    if (hasStroke) {
      float m = texture(maskTex, uv).r * strokeOpacity;
      if (strokeErase) la *= (1.0 - m);
      else {
        float a = m + la * (1.0 - m);
        vec3 sc = mode == 0 ? strokeColor : fv;
        lc = a > 0.0 ? (sc * m + lc * la * (1.0 - m)) / a : sc;
        la = a;
      }
    }
    if (useClip) la *= texture(clipTex, uv).a;
    c = mix(c, lc, la * layerOpacity);
  }
  vec4 above = texture(aboveTex, uv);
  c = above.rgb + c * (1.0 - above.a);
  vec3 ckP = texture(posTex, uv).xyz;
  if (inCockpit(ckP, texture(nrmTex, uv).xyz) > 0.5) c = mode == 0 ? ckBase.rgb : finishValue(ckBase, mode, ckP);
  if (toLinear && mode == 0) c = srgbToLinear(c);
  outColor = vec4(c, 1.0);
}`;

// Copy a texture (used for snapshots and loading layer images).
export const COPY_FRAG = /* glsl */ `
in vec2 vUv;
uniform sampler2D src;
uniform bool flipY;
out vec4 outColor;
void main() { outColor = texture(src, flipY ? vec2(vUv.x, 1.0 - vUv.y) : vUv); }`;

// Re-map paint from an old UV layout to a new one (same triangles, different UVs).
export const TRANSFER_VERT = /* glsl */ `
in vec2 uv;
in vec2 uvOld;
out vec2 vOld;
void main() {
  vOld = uvOld;
  gl_Position = vec4(uv * 2.0 - 1.0, 0.0, 1.0);
}`;

export const TRANSFER_FRAG = /* glsl */ `
in vec2 vOld;
uniform sampler2D src;
out vec4 outColor;
void main() { outColor = texture(src, vOld); }`;

// Procedural pattern layers, evaluated from each texel's world position.
// Coordinates are in metres on a projection plane, so patterns line up across parts and seams.
export const PATTERN_FRAG = /* glsl */ `
in vec2 vUv;
uniform sampler2D posTex;
uniform sampler2D nrmTex;
uniform float partId;        // < 0: whole car
uniform int kind;            // see PATTERNS in engine.js
uniform int projection;      // 0 auto (dominant axis), 1 side (XY), 2 top (XZ), 3 front (ZY)
uniform vec3 colorA;
uniform vec3 colorB;
uniform float alphaA;
uniform float alphaB;
uniform float scale;         // pattern size in metres
uniform float angle;         // radians
uniform float ratio;         // stripe / line fraction 0..1
uniform int gradAxis;        // 0 X (length), 1 Y (height), 2 Z (width)
uniform float gradStart;     // 0..1 of the car extent
uniform float gradEnd;
uniform float softness;
uniform vec3 boxMin;
uniform vec3 boxMax;
uniform vec2 offset;
uniform bool fade;
out vec4 outColor;

float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }

vec2 planeCoords(vec3 p, vec3 n) {
  int proj = projection;
  if (proj == 0) {
    vec3 a = abs(n);
    proj = (a.z >= a.x && a.z >= a.y) ? 1 : (a.y >= a.x ? 2 : 3);
  }
  if (proj == 1) return vec2(p.x, p.y);
  if (proj == 2) return vec2(p.x, p.z);
  return vec2(p.z, p.y);
}

float gradientT(vec3 p) {
  float lo = gradAxis == 0 ? boxMin.x : (gradAxis == 1 ? boxMin.y : boxMin.z);
  float hi = gradAxis == 0 ? boxMax.x : (gradAxis == 1 ? boxMax.y : boxMax.z);
  float v = gradAxis == 0 ? p.x : (gradAxis == 1 ? p.y : p.z);
  float t = (v - lo) / max(hi - lo, 1e-5);
  float a = min(gradStart, gradEnd), b = max(gradStart, gradEnd);
  float s = smoothstep(a, max(b, a + 1e-4), t);
  return gradStart <= gradEnd ? s : 1.0 - s;
}

// Anti-aliased step using the texel footprint.
float aastep(float edge, float x) {
  float w = max(fwidth(x), 1e-5) * (1.0 + softness * 40.0);
  return smoothstep(edge - w, edge + w, x);
}

void main() {
  vec4 P = texture(posTex, vUv);
  if (P.a < 0.5) { outColor = vec4(0.0); return; }
  vec4 N = texture(nrmTex, vUv);
  if (partId >= 0.0 && abs(N.a - partId) > 0.5) { outColor = vec4(0.0); return; }
  vec3 p = P.xyz;
  vec2 q = planeCoords(p, N.xyz) + offset;
  float c = cos(angle), s = sin(angle);
  vec2 r = vec2(c * q.x + s * q.y, -s * q.x + c * q.y) / max(scale, 1e-4);
  float g = gradientT(p);
  float f = 0.0;           // 0 = colour A, 1 = colour B
  if (kind == 0) {
    f = g;
  } else if (kind == 1) {
    f = aastep(ratio, fract(r.x));
  } else if (kind == 2) {
    // 2x2 twill carbon weave with fibre sheen.
    vec2 cell = floor(r * 4.0);
    vec2 fr = fract(r * 4.0);
    bool warp = mod(cell.x + cell.y * 1.0 + floor(mod(cell.y, 2.0)), 4.0) < 2.0;
    float along = warp ? fr.x : fr.y;
    float across = warp ? fr.y : fr.x;
    float bundle = 0.5 + 0.5 * sin(across * 3.14159);
    float fibres = 0.5 + 0.5 * sin(across * 60.0 + hash(cell) * 6.0);
    float sheen = warp ? 0.85 : 0.35;
    f = clamp(sheen * bundle * (0.75 + 0.25 * fibres), 0.0, 1.0);
    f *= smoothstep(0.0, 0.08, along) * smoothstep(1.0, 0.92, along) * 0.6 + 0.4;
  } else if (kind == 3) {
    vec2 k = floor(r);
    f = mod(k.x + k.y, 2.0);
  } else if (kind == 4) {
    // Hexagon cells, B = outlines (ratio = line width).
    vec2 h = vec2(1.0, 1.7320508);
    vec2 a = mod(r, h) - h * 0.5;
    vec2 b = mod(r - h * 0.5, h) - h * 0.5;
    vec2 gv = dot(a, a) < dot(b, b) ? a : b;
    vec2 av = abs(gv);
    float d = 0.5 - max(dot(av, normalize(vec2(1.0, 1.7320508))), av.x);
    f = 1.0 - aastep(ratio * 0.25, d);
  } else if (kind == 5) {
    // Halftone dots whose size follows the gradient: the classic F1 fade.
    vec2 rr = vec2(r.x + 0.5 * mod(floor(r.y), 2.0), r.y);
    vec2 cv = fract(rr) - 0.5;
    float rad = mix(0.0, 0.62, g * max(ratio, 0.05) * 2.0);
    f = 1.0 - aastep(rad, length(cv));
    outColor = vec4(colorB, f * alphaB);
    return;
  } else if (kind == 6) {
    float z = abs(fract(r.y) - 0.5) * 2.0;
    f = aastep(ratio, fract(r.x + z * 0.5));
  } else if (kind == 7) {
    vec2 sk = vec2(r.x + r.y * 0.57735, r.y * 1.1547);
    vec2 cell = floor(sk);
    vec2 fr = fract(sk);
    float up = fr.x + fr.y > 1.0 ? 1.0 : 0.0;
    f = step(0.5, hash(cell + up * 17.0));
  } else if (kind == 8) {
    // Thin pinstripes in colour B on colour A.
    float d = abs(fract(r.x) - 0.5);
    f = 1.0 - aastep(ratio * 0.5, d);
  } else if (kind == 9) {
    // Splinter / shard pattern from rotated random cells.
    vec2 cell = floor(r);
    float a2 = hash(cell) * 6.2831;
    vec2 fr = fract(r) - 0.5;
    float d = dot(fr, vec2(cos(a2), sin(a2)));
    f = step(0.0, d) * step(0.35, hash(cell + 3.1));
  }
  if (kind == 10) {
    // Speed lines: horizontal streaks of random length that thin out along the gradient.
    float row = floor(r.y * 2.0);
    float h = hash(vec2(row, 7.0));
    float len = 2.0 + h * 6.0;
    float x = r.x + h * 37.0;
    float seg = fract(x / len);
    float on = step(0.35, hash(vec2(row, floor(x / len))));
    float thick = ratio * (0.2 + 0.8 * g);
    float y = abs(fract(r.y * 2.0) - 0.5);
    float taper = smoothstep(0.0, 0.15, seg) * smoothstep(1.0, 0.6, seg);
    float line = (1.0 - aastep(thick * 0.5 * taper, y)) * on;
    outColor = vec4(colorB, line * alphaB);
    return;
  } else if (kind == 11) {
    // Pixel fade: square pixels that dissolve along the gradient.
    vec2 cell = floor(r * 2.0);
    float keep = g <= 0.001 ? 0.0 : step(hash(cell), g);
    outColor = vec4(colorB, keep * alphaB);
    return;
  }
  vec3 col = mix(colorA, colorB, f);
  float alpha = mix(alphaA, alphaB, f);
  // Optionally fade any pattern in along the gradient axis (e.g. carbon fading into paint).
  if (fade && kind != 0) alpha *= g;
  outColor = vec4(col, alpha);
}`;

// Swap a colour scheme: every texel close to an old scheme colour moves to the new one, keeping shading.
export const RECOLOR_FRAG = /* glsl */ `
in vec2 vUv;
uniform sampler2D src;
uniform vec3 fromC[8];
uniform vec3 toC[8];
uniform int count;
uniform float tolerance;
out vec4 outColor;
void main() {
  vec4 c = texture(src, vUv);
  vec3 best = vec3(0.0);
  float bestW = 0.0;
  for (int i = 0; i < 8; i++) {
    if (i >= count) break;
    float d = distance(c.rgb, fromC[i]);
    float w = 1.0 - smoothstep(tolerance * 0.5, tolerance, d);
    if (w > bestW) { bestW = w; best = c.rgb + (toC[i] - fromC[i]); }
  }
  outColor = vec4(mix(c.rgb, clamp(best, 0.0, 1.0), bestW), c.a);
}`;

// Wrap sheets: artwork drawn on a flattened sheet (mm, y down) lands on the texels of that sheet, with no
// projection at all. msheet = the sheet point at the vertex's mirror image, for exact left/right mirroring.
export const SHEET_VERT = /* glsl */ `
in vec3 position;
in vec2 uv;
in vec3 sheet;
in vec3 msheet;
out vec3 vS;
out vec3 vM;
void main() {
  vS = sheet;
  vM = msheet;
  gl_Position = vec4(uv * 2.0 - 1.0, 0.0, 1.0);
}`;

export const SHEET_FRAG = /* glsl */ `
in vec3 vS;
in vec3 vM;
uniform sampler2D img;
uniform float sheetId; // id + 1
uniform vec4 vb;       // x, y, w, h in sheet mm
uniform bool mirror;
uniform int recolorMode;
uniform vec3 colA;
uniform vec3 colB;
out vec4 outColor;
vec4 art(vec3 s) {
  if (abs(s.z - sheetId) > 0.02) return vec4(0.0);
  vec2 uv = vec2((s.x - vb.x) / vb.z, 1.0 - (s.y - vb.y) / vb.w);
  if (uv.x < 0.0 || uv.y < 0.0 || uv.x > 1.0 || uv.y > 1.0) return vec4(0.0);
  return textureLod(img, uv, 0.0);
}
void main() {
  vec4 c = art(vS);
  if (mirror) {
    vec4 m = art(vM);
    if (m.a > c.a) c = m;
  }
  if (recolorMode == 1) c.rgb = colA;
  else if (recolorMode == 2) {
    float l = dot(c.rgb, vec3(0.2126, 0.7152, 0.0722));
    c.rgb = mix(colA, colB, smoothstep(0.3, 0.7, l));
  }
  outColor = c;
}`;

// Draw the finished livery flat, in sheet mm (for print templates and the sheet editor backdrop).
export const SHEETVIEW_VERT = /* glsl */ `
in vec3 position;
in vec2 uv;
in vec3 sheet;
uniform float sheetId;
uniform vec4 vb;
out vec2 vUv;
out float vOn;
void main() {
  vUv = uv;
  vOn = abs(sheet.z - sheetId) < 0.02 ? 1.0 : 0.0;
  vec2 p = vec2((sheet.x - vb.x) / vb.z, 1.0 - (sheet.y - vb.y) / vb.w);
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

export const SHEETVIEW_FRAG = /* glsl */ `
in vec2 vUv;
in float vOn;
uniform sampler2D src;
uniform int mode; // 0 livery colour (linear -> sRGB), 1 coverage mask
out vec4 outColor;
void main() {
  if (vOn < 0.999) discard;
  if (mode == 1) { outColor = vec4(1.0); return; }
  vec4 c = textureLod(src, vUv, 0.0);
  vec3 s = mix(c.rgb * 12.92, 1.055 * pow(max(c.rgb, vec3(0.0)), vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c.rgb));
  outColor = vec4(s, 1.0);
}`;

// Surface stripe: constant-width band (with optional outline) along a 3D polyline lying on the bodywork.
// Distance is measured on the car, so the stripe keeps its width over curves; texels facing away from the
// path (the other side of a thin wing) are skipped.
export const STRIPE_FRAG = /* glsl */ `
in vec2 vUv;
uniform sampler2D posTex;
uniform sampler2D nrmTex;
uniform vec4 pts[128];   // xyz, w unused
uniform vec4 nrms[128];  // surface normal at each point
uniform int count;
uniform float halfW;     // metres
uniform float outlineW;  // metres (0 = none)
uniform float feather;   // metres
uniform vec3 color;
uniform vec3 outline;
uniform bool mirror;
uniform bool capRound;
out vec4 outColor;
// Returns (distance, along-normal agreement, cap flag)
vec3 dist(vec3 p, vec3 n) {
  float best = 1e9;
  float agree = -1.0;
  float cap = 0.0;
  for (int i = 0; i < 127; i++) {
    if (i + 1 >= count) break;
    vec3 a = pts[i].xyz, b = pts[i + 1].xyz;
    vec3 ab = b - a;
    float t = clamp(dot(p - a, ab) / max(dot(ab, ab), 1e-12), 0.0, 1.0);
    float d = length(p - (a + ab * t));
    if (d < best) {
      best = d;
      vec3 sn = normalize(mix(nrms[i].xyz, nrms[i + 1].xyz, t));
      agree = dot(n, sn);
      bool end = (i == 0 && t <= 0.0) || (i + 2 == count && t >= 1.0);
      cap = end ? 1.0 : 0.0;
    }
  }
  return vec3(best, agree, cap);
}
vec4 shade(vec3 p, vec3 n) {
  vec3 r = dist(p, n);
  if (r.y < 0.35) return vec4(0.0);
  if (r.z > 0.5 && !capRound) return vec4(0.0);
  float d = r.x;
  float outer = halfW + outlineW;
  float f = max(feather, 0.0004);
  float aOut = 1.0 - smoothstep(outer - f, outer + f, d);
  if (aOut <= 0.0) return vec4(0.0);
  float aIn = 1.0 - smoothstep(halfW - f, halfW + f, d);
  vec3 c = outlineW > 0.0 ? mix(outline, color, aIn) : color;
  return vec4(c, outlineW > 0.0 ? aOut : aIn);
}
void main() {
  vec4 P = texture(posTex, vUv);
  if (P.a < 0.5 || count < 2) { outColor = vec4(0.0); return; }
  vec3 n = normalize(texture(nrmTex, vUv).xyz);
  vec4 c = shade(P.xyz, n);
  if (mirror) {
    vec4 m = shade(P.xyz * vec3(1.0, 1.0, -1.0), n * vec3(1.0, 1.0, -1.0));
    if (m.a > c.a) c = m;
  }
  outColor = c;
}`;

// How much of a layer lands in the cockpit opening: r = layer alpha inside it, g = layer alpha on the car.
export const COCKPIT_COVER_FRAG = /* glsl */ `
in vec2 vUv;
uniform sampler2D posTex;
uniform sampler2D nrmTex;
uniform sampler2D layerTex;
out vec4 outColor;
${COCKPIT_FN}
void main() {
  vec4 P = texture(posTex, vUv);
  if (P.a < 0.5) { outColor = vec4(0.0); return; }
  float a = texture(layerTex, vUv).a;
  outColor = vec4(a * inCockpit(P.xyz, texture(nrmTex, vUv).xyz), a, 0.0, 1.0);
}`;
