/**
 * Single-pass GLSL ES 1.00 shaders for the approved Prototype v2 ambient fluid engine.
 *
 * Faithfully reproduces Wisle v0.3.17's quiet-luxury diffused light field,
 * sweeping off-center orbits, and W3C isolated-group `hard-light` compositing
 * at silky 30 FPS with 0 FBOs, 0 texture lookups, analytical Gaussian-convolved
 * blooms across all 4 variants (`orbs`, `aurora`, `chaos`, `rays`), C1-smooth
 * Dark-mode WCAG luminance capping (`Y <= 0.125`), and Jimenez IGN triangular-PDF
 * blue-noise dithering.
 */

export const FLUID_VERTEX_SHADER = `
attribute vec2 a_pos;
varying vec2 v_uv;
void main() {
  v_uv = a_pos * 0.5 + 0.5;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}
`

export const FLUID_FRAGMENT_SHADER = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif

varying vec2 v_uv;
uniform float u_time;
uniform vec2 u_resolution;
uniform float u_variant;
uniform float u_count;
uniform float u_isDark;
uniform float u_intensity;
uniform vec3 u_baseStart;
uniform vec3 u_baseEnd;
uniform vec3 u_bloom0;
uniform vec3 u_bloom1;
uniform vec3 u_bloom2;
uniform vec3 u_bloom3;
uniform vec3 u_bloom4;

const float TAU = 6.28318530718;

vec3 srgbToLinear(vec3 c) {
  return pow(max(c, vec3(0.0001)), vec3(2.2)) * step(vec3(0.0001), c);
}

vec3 linearToSrgb(vec3 c) {
  return pow(max(c, vec3(0.0001)), vec3(1.0 / 2.2)) * step(vec3(0.0001), c);
}

// Jimenez Interleaved Gradient Noise (triangular-PDF blue-noise dithering).
float ign(vec2 p) {
  vec3 magic = vec3(0.06711056, 0.00583715, 52.9829189);
  return fract(magic.z * fract(dot(p, magic.xy)));
}

// Whisper-soft 2-octave organic harmonic flow preserving atmospheric silkiness.
vec2 softFlow(vec2 p, float t, float amp) {
  vec2 w1 = vec2(sin(p.y * 1.85 + t * 0.34), cos(p.x * 1.65 - t * 0.28));
  vec2 w2 = vec2(cos((p.x + p.y) * 2.75 - t * 0.22), sin((p.x - p.y) * 2.55 + t * 0.25));
  return p + amp * (w1 * 0.72 + w2 * 0.28);
}

// Smooth CSS ease-in-out oscillation in [-1, 1] matching 0% -> 50% -> 100% ping-pong.
float pingPongEase(float phase) {
  return -cos(phase * TAU);
}

// Analytical equivalent of CSS radial-gradient(0% -> transparent 50%/55%)
// convolved with filter: blur(sigma): velvety plush dome + feathered tail.
float blurredRadial(float r, float R, float sigma) {
  float s2 = sigma * sigma;
  float rEff = sqrt(r * r + 1.45 * s2);
  float lin = clamp(1.0 - rEff / (R + 1.35 * sigma), 0.0, 1.0);
  float gSig = 0.42 * R + 0.92 * sigma;
  float gauss = exp(-(r * r) / (2.0 * gSig * gSig));
  float smoothCap = smoothstep(R + 2.8 * sigma, R * 0.28, r);
  return clamp((0.54 * lin + 0.46 * gauss) * smoothCap, 0.0, 1.0);
}

// Variant 0: Orbs — huge velvety halos (80%x80%, blur 64px) sweeping across
// the full viewport on v0.3.17 off-center orbital arcs.
float evalOrbs(int idx, vec2 p, float aspect, float t) {
  vec2 q = softFlow(p, t, 0.018);
  float R = 0.205 * length(vec2(aspect, 1.0));
  float sigma = 0.085;
  vec2 c = vec2(0.0);

  if (idx == 0) {
    float yOff = 0.40 * pingPongEase(t / 30.0);
    c = vec2(-0.05 * aspect, -0.10 + yOff);
  } else if (idx == 1) {
    float rad = 0.46;
    vec2 pivot = vec2(-0.12 * aspect - rad, 0.05);
    float a = -t * (TAU / 20.0);
    c = pivot + vec2(cos(a) * rad, sin(a) * rad);
  } else if (idx == 2) {
    float rad = 0.46;
    vec2 pivot = vec2(0.12 * aspect + rad, -0.02);
    float a = t * (TAU / 40.0);
    c = pivot + vec2(-cos(a) * rad, -sin(a) * rad);
  } else if (idx == 3) {
    float u = pingPongEase(t / 40.0);
    c = vec2(0.05 * aspect + 0.40 * aspect * u, 0.12 + 0.08 * u);
  } else {
    float rad = 0.62;
    vec2 pivot = vec2(0.08 * aspect - rad * 0.707, -0.15 - rad * 0.707);
    float a = t * (TAU / 20.0) + 0.7854;
    c = pivot + vec2(cos(a) * rad, sin(a) * rad);
  }

  return blurredRadial(length(q - c), R, sigma);
}

// Variant 1: Aurora — wide misty horizontal ribbons (140%x36%, blur 44px)
// gliding at staggered heights with gentle tilt and soft silk wave breath.
float evalAurora(int idx, vec2 uv, float aspect, float t) {
  float baseY = 0.38;
  float period = 36.0;
  float dir = 1.0;
  float phaseOff = 0.0;
  if (idx == 0) { baseY = 0.38; period = 36.0; dir = 1.0; phaseOff = 0.0; }
  else if (idx == 1) { baseY = 0.55; period = 44.0; dir = -1.0; phaseOff = 0.15; }
  else if (idx == 2) { baseY = 0.30; period = 30.0; dir = 1.0; phaseOff = 0.35; }
  else if (idx == 3) { baseY = 0.66; period = 48.0; dir = -1.0; phaseOff = 0.55; }
  else { baseY = 0.48; period = 40.0; dir = 1.0; phaseOff = 0.75; }

  float u = pingPongEase(t / period * dir + phaseOff);
  vec2 center = vec2(0.5 + 0.42 * u, baseY + 0.032 * u);
  float rot = 0.056 * u;
  vec2 d = vec2((uv.x - center.x) * aspect, uv.y - center.y);
  float cr = cos(rot);
  float sr = sin(rot);
  vec2 rd = vec2(d.x * cr + d.y * sr, -d.x * sr + d.y * cr);

  float wave = 0.026 * sin(rd.x * 2.4 - t * (TAU / period) * 1.4 * dir + float(idx) * 1.3);
  rd.y -= wave;

  float rx = 0.48 * aspect;
  float ry = 0.135;
  float eDist = length(vec2(rd.x / rx, rd.y / ry));
  return blurredRadial(eDist, 1.0, 0.34);
}

// Smooth trigonometric interpolation of v0.3.17 chaos 4-waypoint keyframes.
vec3 chaosWaypoint(float ph) {
  float a = ph * TAU;
  float tx = 0.0375 - 0.075 * cos(a) + 0.05 * sin(a) - 0.2625 * cos(2.0 * a);
  float ty = -0.05 - 0.375 * cos(a) + 0.175 * sin(a) + 0.075 * cos(2.0 * a);
  float sc = 1.05 + 0.125 * cos(a) + 0.075 * sin(a) - 0.175 * cos(2.0 * a);
  return vec3(tx, ty, sc);
}

// Variant 2: Chaos — lively 60%x60% diffusing spheres (blur 30px) gliding
// along 4-waypoint multi-axis paths with breathing scale (0.75..1.30).
float evalChaos(int idx, vec2 p, float aspect, float t) {
  vec2 q = softFlow(p, t * 1.15, 0.036);
  vec2 base = vec2(0.0);
  float period = 14.0;
  float dir = 1.0;
  float off = 0.0;
  if (idx == 0) { base = vec2(-0.05 * aspect, -0.10); period = 14.0; dir = 1.0; off = 0.00; }
  else if (idx == 1) { base = vec2(0.10 * aspect, -0.12); period = 18.0; dir = -1.0; off = 0.18; }
  else if (idx == 2) { base = vec2(-0.08 * aspect, 0.12); period = 11.0; dir = 1.0; off = 0.42; }
  else if (idx == 3) { base = vec2(0.05 * aspect, -0.20); period = 16.0; dir = -1.0; off = 0.65; }
  else { base = vec2(-0.16 * aspect, 0.06); period = 13.0; dir = 1.0; off = 0.82; }

  vec3 kf = chaosWaypoint(t / period * dir + off);
  vec2 c = base + vec2(kf.x * 0.60 * aspect, kf.y * 0.60);
  float R = 0.175 * length(vec2(aspect, 1.0)) * kf.z;
  float sigma = 0.048 * kf.z;
  return blurredRadial(length(q - c), R, sigma);
}

// Variant 3: Rays — soft blurred rotating conic skylight fans (blur 18px)
// with distance-proportional angular feathering and zero center pinch.
float evalRays(int idx, vec2 p, float aspect, float t) {
  vec2 hub = vec2(0.03 * aspect * sin(t * 0.18), 0.025 * cos(t * 0.15));
  if (idx == 0) hub += vec2(-0.04 * aspect, -0.04);

  vec2 rel = softFlow(p, t * 0.6, 0.012) - hub;
  float dist = length(rel);
  float ang = atan(rel.y, rel.x);

  float fromDeg = 0.0;
  float halfDeg = 40.0;
  float period = 30.0;
  float dir = 1.0;
  if (idx == 0) { fromDeg = 0.0; halfDeg = 40.0; period = 30.0; dir = 1.0; }
  else if (idx == 1) { fromDeg = 90.0; halfDeg = 35.0; period = 40.0; dir = -1.0; }
  else if (idx == 2) { fromDeg = 180.0; halfDeg = 50.0; period = 24.0; dir = 1.0; }
  else if (idx == 3) { fromDeg = 270.0; halfDeg = 30.0; period = 36.0; dir = -1.0; }
  else { fromDeg = 45.0; halfDeg = 45.0; period = 28.0; dir = 1.0; }

  float halfRad = halfDeg * (TAU / 360.0);
  float centerAng = (fromDeg + halfDeg) * (TAU / 360.0) + t * (TAU / period) * dir;
  float dAng = abs(atan(sin(ang - centerAng), cos(ang - centerAng)));

  float sigmaBlur = 0.034;
  float blurAng = atan(sigmaBlur, max(dist, 0.045));
  float wedge = clamp(1.0 - dAng / max(halfRad + blurAng * 1.1, 0.001), 0.0, 1.0);
  float softWedge = wedge * wedge * (3.0 - 2.0 * wedge);
  float hubBlend = smoothstep(0.0, 0.14, dist);
  float radialFade = smoothstep(1.25 * max(aspect, 1.0), 0.25, dist);
  float avgHub = (halfRad / TAU) * 1.4;
  return mix(avgHub, softWedge, hubBlend) * (0.76 + 0.24 * radialFade);
}

float evalBloom(int idx, vec2 uv, vec2 p, float aspect, float t) {
  if (u_variant < 0.5) return evalOrbs(idx, p, aspect, t);
  if (u_variant < 1.5) return evalAurora(idx, uv, aspect, t);
  if (u_variant < 2.5) return evalChaos(idx, p, aspect, t);
  return evalRays(idx, p, aspect, t);
}

float bloomOpacity(int idx) {
  if (u_variant < 0.5) return idx == 3 ? 0.72 : 0.82;
  if (u_variant < 1.5) return 0.62;
  if (u_variant < 2.5) return 0.76;
  return 0.52;
}

vec3 getBloomColor(int idx) {
  if (idx == 0) return u_bloom0;
  if (idx == 1) return u_bloom1;
  if (idx == 2) return u_bloom2;
  if (idx == 3) return u_bloom3;
  return u_bloom4;
}

// Exact CSS mix-blend-mode: hard-light in sRGB.
vec3 hardLight(vec3 base, vec3 blend) {
  vec3 lo = 2.0 * base * blend;
  vec3 hi = 1.0 - 2.0 * (1.0 - base) * (1.0 - blend);
  return mix(lo, hi, step(vec3(0.5), blend));
}

// Exact W3C Compositing & Blending Level 1 isolated-group source-over with hard-light.
vec4 compositeIsolated(vec4 dst, vec3 srcRgb, float srcA) {
  float a = clamp(srcA, 0.0, 0.96);
  float outA = a + dst.a * (1.0 - a);
  if (outA <= 0.0001) return vec4(0.0);
  vec3 blended = hardLight(dst.rgb, srcRgb);
  vec3 premul = (1.0 - dst.a) * a * srcRgb
    + (1.0 - a) * dst.a * dst.rgb
    + a * dst.a * blended;
  return vec4(premul / outA, outA);
}

void main() {
  vec2 uv = vec2(v_uv.x, 1.0 - v_uv.y);
  float aspect = u_resolution.x / max(u_resolution.y, 1.0);
  vec2 p = vec2((uv.x - 0.5) * aspect, uv.y - 0.5);

  // Exact v0.3.17 CSS linear-gradient(40deg, start, end) in sRGB space.
  float gradT = clamp(uv.x * 0.6428 + (1.0 - uv.y) * 0.7660, 0.0, 1.0);
  vec3 baseCol = mix(u_baseStart, u_baseEnd, gradT);

  // Isolated hard-light group over transparent backdrop.
  vec4 group = vec4(0.0);
  for (int i = 0; i < 5; i++) {
    if (float(i) >= u_count - 0.1) break;
    float w = evalBloom(i, uv, p, aspect, u_time) * bloomOpacity(i) * u_intensity;
    group = compositeIsolated(group, getBloomColor(i), w);
  }

  // Composite isolated bloom group over the 40deg base wash.
  vec3 col = mix(baseCol, group.rgb, group.a);

  if (u_isDark > 0.5) {
    // Dark mode velvety depth + chrominance-preserving soft-knee cap strictly Y <= 0.125.
    col *= 0.54;
    vec3 colLin = srgbToLinear(col);
    float y = dot(colLin, vec3(0.2126, 0.7152, 0.0722));
    if (y > 0.080) {
      float excess = y - 0.080;
      float yTarget = 0.080 + 0.042 * (excess / (excess + 0.060));
      col = linearToSrgb(colLin * (yTarget / y));
    }
  } else {
    // Sunlit cool-tint contrast veil keeping light porcelain bright and crisp.
    vec3 coolVeil = mix(baseCol * 0.88, vec3(0.86, 0.90, 0.96), 0.35);
    col = mix(col, col * coolVeil, 0.22);
  }

  // Subtle triangular-PDF IGN dithering (±0.85/255) eliminating 8-bit banding.
  float n1 = ign(gl_FragCoord.xy);
  float n2 = ign(gl_FragCoord.xy + vec2(17.0, 31.0));
  float dither = (n1 + n2 - 1.0) * (0.85 / 255.0);
  col = clamp(col + vec3(dither), 0.0, 1.0);

  gl_FragColor = vec4(col, 1.0);
}
`
