/**
 * 3D Solar-Eclipse light/dark toggle rendered via a single-pass WebGL1 shader
 * (analytic cratered Moon, Sun sphere + trough-confined bloom, continuous hairline
 * capsule rim, warm amber emergence crescent, and organic solar-eclipse corona)
 * with a graceful Canvas 2D fallback and safe off-DOM/jsdom no-op.
 */
import { useEffect, useRef, useState, type RefObject } from 'react'
import {
  getEclipseInFlightTarget,
  getEclipseVisualState,
  subscribeEclipseVisual,
  triggerEclipseTransition,
  type EclipseOrigin,
  type EclipseVisualState,
} from '../eclipse-fx.ts'
import type { ThemeKey } from './locales.ts'
import css from './EclipseToggle.module.css'

const TRACK_W = 72
const TRACK_H = 36
const CANVAS_BLEED_PX = Math.round(TRACK_H * 0.62)
const FULL_W = TRACK_W + CANVAS_BLEED_PX * 2
const FULL_H = TRACK_H + CANVAS_BLEED_PX * 2

const VERT_SRC = `
  attribute vec2 aPos;
  varying vec2 vUv;
  void main() {
    vUv = aPos * 0.5 + 0.5;
    gl_Position = vec4(aPos, 0.0, 1.0);
  }
`

const FRAG_SRC = `
  precision highp float;

  varying vec2 vUv;

  uniform vec2  uSize;
  uniform vec2  uTrackSize;
  uniform float uSlide;
  uniform float uDark;
  uniform float uCorona;
  uniform float uEmergence;
  uniform float uTime;

  float hash21(vec2 p) {
    p = fract(p * vec2(123.34, 456.21));
    p += dot(p, p + 45.32);
    return fract(p.x * p.y);
  }

  float noise2(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    float a = hash21(i);
    float b = hash21(i + vec2(1.0, 0.0));
    float c = hash21(i + vec2(0.0, 1.0));
    float d = hash21(i + vec2(1.0, 1.0));
    return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
  }

  float fbm2(vec2 p) {
    float v = 0.0;
    float a = 0.5;
    mat2 m = mat2(0.80, -0.60, 0.60, 0.80);
    for (int i = 0; i < 4; i++) {
      v += a * noise2(p);
      p = m * p * 2.05 + vec2(1.7, 9.2);
      a *= 0.5;
    }
    return v;
  }

  float sdCapsuleX(vec2 p, float halfSpan, float r) {
    vec2 q = vec2(max(abs(p.x) - halfSpan, 0.0), p.y);
    return length(q) - r;
  }

  float craterRing(vec3 n, vec3 center, float rad, float depth) {
    float d = length(n - normalize(center)) / rad;
    if (d > 1.35) return 0.0;
    float bowl = -depth * smoothstep(1.0, 0.22, d) * (1.0 - 0.16 * smoothstep(0.36, 0.0, d));
    float rimDist = (d - 0.96) / 0.24;
    float rim = depth * 0.38 * exp(-rimDist * rimDist);
    float taper = 1.0 - smoothstep(1.06, 1.32, d);
    return (bowl + rim) * taper;
  }

  float moonHeight(vec3 n) {
    float h = 0.0;
    float maria = fbm2(n.xy * 2.3 + n.z * 1.4 + vec2(2.4, -1.1));
    float fine = fbm2(n.xy * 9.0 + n.z * 6.8 + vec2(4.1, 3.7));
    h += (maria - 0.5) * 0.16;
    h += (fine - 0.5) * 0.045;

    h += craterRing(n, vec3( 0.28,  0.32, 0.90), 0.24, 0.15);
    h += craterRing(n, vec3(-0.34,  0.16, 0.92), 0.21, 0.13);
    h += craterRing(n, vec3( 0.05, -0.34, 0.94), 0.27, 0.16);
    h += craterRing(n, vec3( 0.50, -0.18, 0.84), 0.17, 0.12);
    h += craterRing(n, vec3(-0.18, -0.56, 0.80), 0.19, 0.12);
    h += craterRing(n, vec3(-0.52,  0.40, 0.75), 0.15, 0.11);
    h += craterRing(n, vec3( 0.36,  0.60, 0.71), 0.14, 0.10);
    h += craterRing(n, vec3( 0.62,  0.22, 0.75), 0.13, 0.09);
    h += craterRing(n, vec3(-0.58, -0.26, 0.77), 0.18, 0.12);
    h += craterRing(n, vec3(-0.08,  0.12, 0.99), 0.11, 0.08);
    h += craterRing(n, vec3( 0.22, -0.08, 0.97), 0.09, 0.07);
    h += craterRing(n, vec3(-0.28,  0.52, 0.81), 0.10, 0.07);
    h += craterRing(n, vec3( 0.42, -0.50, 0.75), 0.12, 0.08);
    h += craterRing(n, vec3(-0.40, -0.54, 0.74), 0.11, 0.07);
    return h;
  }

  vec3 moonAlbedo(vec3 n) {
    float m1 = fbm2(n.xy * 2.1 - n.z * 1.3 + vec2(0.7, 3.2));
    float m2 = fbm2(n.xy * 5.6 + n.z * 4.2 + vec2(-2.3, 1.5));
    float micro = noise2(n.xy * 20.0 + n.z * 12.0);
    float mariaMask = smoothstep(0.36, 0.64, m1);
    vec3 darkBasalt = vec3(0.51, 0.52, 0.55);
    vec3 lightHighland = vec3(0.84, 0.845, 0.86);
    vec3 col = mix(darkBasalt, lightHighland, mariaMask);
    col *= 0.86 + 0.21 * m2 + 0.05 * micro;
    return col;
  }

  void main() {
    float scale = uTrackSize.y;
    vec2 p = (vUv - 0.5) * uSize / scale;
    float trackW = uTrackSize.x / scale;
    float halfSpan = max(0.0, (trackW - 1.0) * 0.5);
    float trackR = 0.5;
    float aa = 1.4 / scale;

    vec2 leftPole  = vec2(-halfSpan, 0.0);
    vec2 rightPole = vec2( halfSpan, 0.0);
    vec2 moonCenter = mix(leftPole, rightPole, uSlide);
    vec2 sunCenter  = rightPole;

    float moonR = 0.415;
    float sunR  = 0.39;

    vec3 col = vec3(0.0);
    float alpha = 0.0;

    float dTrack = sdCapsuleX(p, halfSpan, trackR);
    float trackMask = 1.0 - smoothstep(-aa * 0.6, aa * 0.6, dTrack);
    float dSun = length(p - sunCenter);
    float sunLightVis = 1.0 - smoothstep(0.70, 0.995, uSlide);

    // Subtle outer Sun whisper that never washes out the pill right edge.
    float outerWhisper = exp(-max(0.0, dSun - sunR * 0.92) * 5.2) * 0.24;
    vec3 whisperCol = mix(vec3(1.0, 0.92, 0.64), vec3(1.0, 0.64, 0.24), uEmergence * 0.8);
    float whisperA = outerWhisper * mix(0.42, 0.06, uDark) * max(sunLightVis, uEmergence * 0.7) * (1.0 - trackMask);
    col += whisperCol * whisperA;
    alpha = max(alpha, whisperA * 0.45);

    // Recessed capsule track.
    if (trackMask > 0.001) {
      float innerDepth = clamp(-dTrack / trackR, 0.0, 1.0);
      float eps = 0.015;
      vec2 g = normalize(vec2(
        sdCapsuleX(p + vec2(eps, 0.0), halfSpan, trackR) - sdCapsuleX(p - vec2(eps, 0.0), halfSpan, trackR),
        sdCapsuleX(p + vec2(0.0, eps), halfSpan, trackR) - sdCapsuleX(p - vec2(0.0, eps), halfSpan, trackR)
      ) + 1e-5);
      vec2 nLightDir = normalize(vec2(-0.55, 0.83));
      float wallShadow = smoothstep(-0.2, 0.95, dot(g, nLightDir));
      float wallRim = smoothstep(-0.2, 0.95, dot(g, -nLightDir));
      float edgeBand = exp(-innerDepth * 5.6);
      float deepAO = smoothstep(0.0, 0.55, innerDepth);

      vec3 trackBaseLight = mix(vec3(0.845, 0.848, 0.855), vec3(0.928, 0.930, 0.934), deepAO);
      trackBaseLight -= vec3(0.095, 0.095, 0.098) * wallShadow * edgeBand;
      trackBaseLight += vec3(0.030, 0.030, 0.032) * wallRim * edgeBand;

      float insideGuard = smoothstep(0.01, 0.09, -dTrack);
      float sunFloorGlow = exp(-max(0.0, dSun - sunR * 0.45) * 3.0) * (1.0 - uDark * 0.65) * insideGuard;
      trackBaseLight = mix(trackBaseLight, vec3(0.99, 0.955, 0.84), clamp(sunFloorGlow * 0.62, 0.0, 0.62));

      vec3 trackBaseDark = mix(vec3(0.045, 0.046, 0.052), vec3(0.082, 0.084, 0.092), deepAO);
      trackBaseDark += vec3(0.028, 0.030, 0.036) * wallRim * edgeBand;
      trackBaseDark -= vec3(0.016, 0.017, 0.020) * wallShadow * edgeBand;
      float amberBounce = exp(-max(0.0, dSun - sunR * 0.45) * 3.2) * (uEmergence * 0.58 + uCorona * 0.09) * insideGuard;
      trackBaseDark += vec3(0.45, 0.24, 0.09) * amberBounce;

      float dMoonTrack = length(p - (moonCenter + vec2(-0.05, -0.04)));
      float moonCast = exp(-max(0.0, dMoonTrack - moonR * 0.72) * 5.2);
      trackBaseLight *= 1.0 - 0.14 * moonCast;
      trackBaseDark  *= 1.0 - 0.24 * moonCast;

      vec3 trackCol = mix(trackBaseLight, trackBaseDark, uDark);
      col = trackCol * trackMask + col * (1.0 - trackMask);
      alpha = trackMask + alpha * (1.0 - trackMask);
    }

    // Sun sphere confined cleanly inside the recessed pill.
    float sunVis = clamp(1.0 - uDark * 0.92 + uEmergence * 0.95, 0.0, 1.0);
    float sunClip = 1.0 - smoothstep(-0.025, 0.02, dTrack);
    float sunHalo = exp(-max(0.0, dSun - sunR * 0.86) * 8.0) * 0.52 * sunVis * sunClip;
    vec3 sunHaloCol = mix(vec3(1.0, 0.94, 0.62), vec3(1.0, 0.60, 0.22), uEmergence);
    col += sunHaloCol * sunHalo * (1.0 - 0.15 * uDark);
    alpha = max(alpha, sunHalo * 0.72);

    float sunDisc = (1.0 - smoothstep(sunR - aa * 0.9, sunR + aa * 0.9, dSun)) * sunClip;
    if (sunDisc > 0.001) {
      float rn = clamp(dSun / sunR, 0.0, 1.0);
      vec3 coreLight = mix(vec3(1.0, 0.992, 0.90), vec3(1.0, 0.905, 0.52), smoothstep(0.18, 0.96, rn));
      vec3 coreAmber = mix(vec3(1.0, 0.82, 0.42), vec3(0.98, 0.55, 0.16), smoothstep(0.22, 0.98, rn));
      vec3 sunCol = mix(coreLight, coreAmber, clamp(uEmergence * 1.1 + uDark * 0.42, 0.0, 1.0));
      float sunAlpha = sunDisc * clamp(sunVis * 1.15, 0.0, 1.0);
      col = sunCol * sunAlpha + col * (1.0 - sunAlpha);
      alpha = sunAlpha + alpha * (1.0 - sunAlpha);
    }

    // Continuous neutral hairline rim so Light right-edge remains intact.
    float rimBand = exp(-pow(abs(dTrack) * scale / 0.75, 2.0));
    if (rimBand > 0.005) {
      float rightBias = smoothstep(-0.2, 0.7, p.x / max(halfSpan, 0.01));
      vec3 rimCol = mix(vec3(0.06, 0.075, 0.10), vec3(0.82, 0.86, 0.94), uDark);
      float rimA = rimBand * mix(mix(0.11, 0.16, rightBias), 0.14, uDark);
      col = rimCol * rimA + col * (1.0 - rimA);
      alpha = rimA + alpha * (1.0 - rimA);
    }

    // Cinema solar-eclipse corona ring + organic scattering halo.
    if (uCorona > 0.005) {
      vec2 sc = p - sunCenter;
      float ang = atan(sc.y, sc.x);
      float cNoise1 = fbm2(vec2(cos(ang) * 2.2 + uTime * 0.16, sin(ang) * 2.2 - uTime * 0.12));
      float cNoise2 = fbm2(vec2(cos(ang) * 5.0 - uTime * 0.22, sin(ang) * 5.0 + uTime * 0.18));
      float rMod = sunR + 0.007 + (cNoise1 - 0.5) * 0.022;
      float dRing = abs(dSun - rMod);

      float ringSharp = mix(0.68, 0.48, clamp(uCorona - 0.8, 0.0, 0.6));
      float crispRing = exp(-dRing * scale * ringSharp);
      float outerGlow = exp(-max(0.0, dSun - rMod) * 7.2) * (0.50 + 0.30 * cNoise2);
      float streamer = 0.82 + 0.30 * cNoise1;
      float coronaAmt = (crispRing * 1.12 + outerGlow * 0.58) * streamer * uCorona;

      vec3 coronaCol = mix(vec3(0.95, 0.93, 0.88), vec3(1.0, 0.82, 0.62), clamp((uCorona - 0.82) * 1.4, 0.0, 0.6));
      float cA = clamp(coronaAmt, 0.0, 1.0);
      col += coronaCol * coronaAmt;
      alpha = max(alpha, clamp(cA * 0.92, 0.0, 1.0));
    }

    // Analytic 3D cratered Moon sphere with limb-faded normals.
    vec2 mp = (p - moonCenter) / moonR;
    float r2 = dot(mp, mp);
    float moonEdge = 1.0 - smoothstep(1.0 - aa * 2.1 / moonR, 1.0 + aa * 0.8 / moonR, sqrt(r2));

    if (moonEdge > 0.001) {
      vec2 mpClamped = r2 > 0.998 ? normalize(mp) * 0.999 : mp;
      float z = sqrt(max(0.0, 1.0 - dot(mpClamped, mpClamped)));
      vec3 Nbase = normalize(vec3(mpClamped.x, mpClamped.y, z));

      float rotY = -uSlide * 0.70 + 0.14;
      float cy = cos(rotY), sy = sin(rotY);
      vec3 Nrot = vec3(cy * Nbase.x + sy * Nbase.z, Nbase.y, -sy * Nbase.x + cy * Nbase.z);

      float e = 0.020;
      float h0 = moonHeight(Nrot);
      float hx = moonHeight(normalize(Nrot + vec3(e, 0.0, 0.0)));
      float hy = moonHeight(normalize(Nrot + vec3(0.0, e, 0.0)));
      float limbFade = smoothstep(0.03, 0.32, Nbase.z);
      vec3 grad = vec3((hx - h0) / e, (hy - h0) / e, 0.0) * 0.17 * limbFade;
      vec3 N = normalize(Nbase - grad);

      vec3 moonPos3 = vec3(moonCenter.x, moonCenter.y, 0.34);
      vec3 sunPos3  = vec3(sunCenter.x,  0.03,         0.08);
      vec3 L = normalize(sunPos3 - moonPos3);
      vec3 Lfill = normalize(vec3(0.92, 0.12, 0.37));
      float lightMix = clamp(1.0 - smoothstep(0.35, 0.98, uSlide), 0.0, 1.0);
      vec3 Leff = normalize(mix(L, Lfill, lightMix * 0.48));

      float diff = smoothstep(-0.08, 0.85, dot(N, Leff));
      float termShadow = smoothstep(-0.14, 0.28, dot(Nbase, Leff));
      float craterShade = clamp(diff * (0.48 + 0.52 * termShadow), 0.0, 1.0);

      vec3 alb = moonAlbedo(Nrot);
      vec3 ambLight = mix(vec3(0.47, 0.485, 0.515), vec3(0.078, 0.080, 0.088), uDark);
      vec3 sunTint = mix(vec3(1.0, 0.99, 0.95), vec3(1.0, 0.90, 0.72), smoothstep(0.25, 0.90, uSlide));

      float fresnel = pow(1.0 - clamp(Nbase.z, 0.0, 1.0), 3.4);
      vec3 moonCol = alb * (ambLight + sunTint * craterShade * mix(1.02, 0.18, smoothstep(0.75, 1.0, uSlide)));

      float eclipseAmt = smoothstep(0.62, 0.98, uSlide) * uDark;
      vec3 darkMoon = mix(vec3(0.022, 0.023, 0.027), vec3(0.095, 0.10, 0.112), fbm2(Nrot.xy * 3.6) * 0.42 + 0.12);
      moonCol = mix(moonCol, darkMoon, eclipseAmt * 0.88);

      float sunRimDir = smoothstep(-0.2, 0.95, dot(normalize(mpClamped + 1e-4), normalize(sunCenter - moonCenter + vec2(0.001, 0.0))));
      moonCol += vec3(0.95, 0.94, 0.88) * fresnel * uCorona * 0.30 * mix(0.65, 1.0, sunRimDir);
      moonCol += vec3(0.96, 0.94, 0.86) * fresnel * smoothstep(0.15, 0.95, dot(Nbase, Leff)) * (1.0 - uDark) * 0.26;
      moonCol *= 0.89 + 0.11 * smoothstep(-0.9, 0.4, Nbase.y);

      col = moonCol * moonEdge + col * (1.0 - moonEdge);
      alpha = moonEdge + alpha * (1.0 - moonEdge);
    }

    gl_FragColor = vec4(col, clamp(alpha, 0.0, 1.0));
  }
`

interface GlUniforms {
  uSize: WebGLUniformLocation | null
  uTrackSize: WebGLUniformLocation | null
  uSlide: WebGLUniformLocation | null
  uDark: WebGLUniformLocation | null
  uCorona: WebGLUniformLocation | null
  uEmergence: WebGLUniformLocation | null
  uTime: WebGLUniformLocation | null
}

function compileShader(gl: WebGLRenderingContext, type: number, src: string): WebGLShader | null {
  const shader = gl.createShader(type)
  if (shader === null) return null
  gl.shaderSource(shader, src)
  gl.compileShader(shader)
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader)
    return null
  }
  return shader
}

function createGlRenderer(el: HTMLCanvasElement) {
  let gl: WebGLRenderingContext | null = null
  let vs: WebGLShader | null = null
  let fs: WebGLShader | null = null
  let program: WebGLProgram | null = null
  let buffer: WebGLBuffer | null = null
  let ready = false
  function dispose() {
    if (gl === null) return
    if (buffer !== null) gl.deleteBuffer(buffer)
    if (program !== null) gl.deleteProgram(program)
  }
  try {
    const options = { alpha: true, premultipliedAlpha: true, antialias: true, preserveDrawingBuffer: false }
    const context = (el.getContext('webgl', options)
      ?? el.getContext('experimental-webgl', options)) as WebGLRenderingContext | null
    if (context === null) return null
    gl = context
    vs = compileShader(gl, gl.VERTEX_SHADER, VERT_SRC)
    if (vs === null) return null
    fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAG_SRC)
    if (fs === null) return null
    const prog = gl.createProgram()
    program = prog
    gl.attachShader(prog, vs)
    gl.attachShader(prog, fs)
    gl.linkProgram(prog)
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) return null
    buffer = gl.createBuffer()
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]),
      gl.STATIC_DRAW,
    )
    gl.useProgram(prog)
    const aPos = gl.getAttribLocation(prog, 'aPos')
    gl.enableVertexAttribArray(aPos)
    gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0)
    const uniforms: GlUniforms = {
      uSize: gl.getUniformLocation(prog, 'uSize'),
      uTrackSize: gl.getUniformLocation(prog, 'uTrackSize'),
      uSlide: gl.getUniformLocation(prog, 'uSlide'),
      uDark: gl.getUniformLocation(prog, 'uDark'),
      uCorona: gl.getUniformLocation(prog, 'uCorona'),
      uEmergence: gl.getUniformLocation(prog, 'uEmergence'),
      uTime: gl.getUniformLocation(prog, 'uTime'),
    }

    const paint = (state: Readonly<EclipseVisualState>) => {
      context.viewport(0, 0, el.width, el.height)
      context.clearColor(0, 0, 0, 0)
      context.clear(context.COLOR_BUFFER_BIT)
      context.useProgram(prog)
      context.uniform2f(uniforms.uSize, FULL_W, FULL_H)
      context.uniform2f(uniforms.uTrackSize, TRACK_W, TRACK_H)
      context.uniform1f(uniforms.uSlide, state.slide)
      context.uniform1f(uniforms.uDark, state.darkBlend)
      context.uniform1f(uniforms.uCorona, state.corona)
      context.uniform1f(uniforms.uEmergence, state.emergence)
      context.uniform1f(uniforms.uTime, state.timeSec)
      context.drawArrays(context.TRIANGLES, 0, 6)
    }

    ready = true
    return { paint, dispose }
  } catch {
    return null
  } finally {
    if (gl !== null) {
      if (vs !== null) gl.deleteShader(vs)
      if (fs !== null) gl.deleteShader(fs)
    }
    if (!ready) dispose()
  }
}

function buildMoonTexture2D(): HTMLCanvasElement | null {
  if (typeof document === 'undefined') return null
  const size = 128
  const off = document.createElement('canvas')
  off.width = size
  off.height = size
  const c = off.getContext('2d')
  if (c === null) return null
  c.fillStyle = '#c4c6ca'
  c.fillRect(0, 0, size, size)
  const craters: readonly [number, number, number][] = [
    [0.34, 0.34, 0.14], [0.68, 0.36, 0.11], [0.52, 0.68, 0.15],
    [0.28, 0.64, 0.09], [0.72, 0.64, 0.10], [0.46, 0.24, 0.07],
    [0.44, 0.48, 0.06], [0.62, 0.52, 0.05],
  ]
  for (const [cx, cy, cr] of craters) {
    const g = c.createRadialGradient(
      cx * size - cr * size * 0.22,
      cy * size - cr * size * 0.22,
      cr * size * 0.1,
      cx * size,
      cy * size,
      cr * size,
    )
    g.addColorStop(0, 'rgba(95,98,104,0.65)')
    g.addColorStop(0.85, 'rgba(130,132,138,0.35)')
    g.addColorStop(1, 'rgba(235,236,238,0.22)')
    c.fillStyle = g
    c.beginPath()
    c.arc(cx * size, cy * size, cr * size, 0, Math.PI * 2)
    c.fill()
  }
  return off
}

function drawFallback2D(
  ctx: CanvasRenderingContext2D,
  moonTex: HTMLCanvasElement | null,
  dpr: number,
  visual: Readonly<EclipseVisualState>,
): void {
  const tr = TRACK_H * 0.5
  const tx = (FULL_W - TRACK_W) * 0.5
  const ty = (FULL_H - TRACK_H) * 0.5
  const halfSpan = Math.max(0, (TRACK_W - TRACK_H) * 0.5)
  const sunX = FULL_W * 0.5 + halfSpan
  const sunY = FULL_H * 0.5
  const moonX = (FULL_W * 0.5 - halfSpan) + (sunX - (FULL_W * 0.5 - halfSpan)) * visual.slide
  const sunR = TRACK_H * 0.39
  const moonR = TRACK_H * 0.415

  ctx.save()
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, FULL_W, FULL_H)

  ctx.beginPath()
  ctx.roundRect(tx, ty, TRACK_W, TRACK_H, tr)
  ctx.fillStyle = visual.darkBlend > 0.5 ? '#121316' : '#e6e8ec'
  ctx.fill()

  ctx.save()
  ctx.clip()
  if (visual.darkBlend < 0.9 || visual.emergence > 0.05) {
    const g = ctx.createRadialGradient(sunX, sunY, sunR * 0.2, sunX, sunY, sunR * 1.45)
    g.addColorStop(0, visual.emergence > 0.2 ? 'rgba(255,214,120,0.95)' : 'rgba(255,252,226,1)')
    g.addColorStop(0.65, visual.emergence > 0.2 ? 'rgba(255,148,58,0.72)' : 'rgba(255,232,140,0.78)')
    g.addColorStop(1, 'rgba(255,220,120,0)')
    ctx.fillStyle = g
    ctx.beginPath()
    ctx.arc(sunX, sunY, sunR * 1.45, 0, Math.PI * 2)
    ctx.fill()
  }
  ctx.restore()

  ctx.beginPath()
  ctx.roundRect(tx, ty, TRACK_W, TRACK_H, tr)
  ctx.lineWidth = 0.75
  ctx.strokeStyle = visual.darkBlend > 0.5 ? 'rgba(255,255,255,0.14)' : 'rgba(17,20,26,0.15)'
  ctx.stroke()

  if (visual.corona > 0.02) {
    ctx.save()
    ctx.strokeStyle = `rgba(248,244,234,${Math.min(1, visual.corona * 0.88)})`
    ctx.lineWidth = 1.3
    ctx.shadowColor = 'rgba(255,240,210,0.9)'
    ctx.shadowBlur = TRACK_H * 0.18
    ctx.beginPath()
    ctx.arc(sunX, sunY, sunR + 0.8, 0, Math.PI * 2)
    ctx.stroke()
    ctx.restore()
  }

  ctx.save()
  ctx.beginPath()
  ctx.arc(moonX, sunY, moonR, 0, Math.PI * 2)
  ctx.clip()
  if (moonTex !== null) {
    ctx.drawImage(moonTex, moonX - moonR, sunY - moonR, moonR * 2, moonR * 2)
  } else {
    ctx.fillStyle = '#c4c6ca'
    ctx.fillRect(moonX - moonR, sunY - moonR, moonR * 2, moonR * 2)
  }
  const shade = ctx.createRadialGradient(
    moonX + moonR * 0.55,
    sunY,
    moonR * 0.1,
    moonX - moonR * 0.15,
    sunY,
    moonR * 1.25,
  )
  if (visual.darkBlend > 0.6 && visual.slide > 0.7) {
    shade.addColorStop(0, 'rgba(18,19,22,0.92)')
    shade.addColorStop(1, 'rgba(10,11,13,0.96)')
  } else {
    shade.addColorStop(0, 'rgba(255,253,240,0.20)')
    shade.addColorStop(0.55, 'rgba(120,124,132,0.12)')
    shade.addColorStop(1, 'rgba(38,42,50,0.68)')
  }
  ctx.fillStyle = shade
  ctx.fillRect(moonX - moonR, sunY - moonR, moonR * 2, moonR * 2)
  ctx.restore()
  ctx.restore()
}

/** Measure the Sun pole of a mounted `<EclipseToggle>` button in client pixels. */
export function measureEclipseSunOrigin(button: HTMLButtonElement | null): EclipseOrigin | null {
  if (button === null) return null
  const rect = button.getBoundingClientRect()
  if (rect.width === 0 || rect.height === 0) return null
  const halfSpan = Math.max(0, (rect.width - rect.height) * 0.5)
  return {
    x: rect.left + rect.width * 0.5 + halfSpan,
    y: rect.top + rect.height * 0.5,
    sunR: rect.height * 0.39,
  }
}

/**
 * Accessible 3D eclipse switch synchronized with the fullscreen black-hole vortex overlay.
 * @param props.resolvedMode - resolved light/dark scheme currently displayed.
 * @param props.minimalMode - bypasses vortex animation when enabled.
 * @param props.t - localized copy binder for `settings.theme`.
 * @param props.onToggle - invoked with the next scheme (`light` or `dark`) at totality or immediately.
 * @param props.buttonRef - optional ref forwarded to the switch button for sibling origin reads.
 * @returns the rendered switch button.
 */
export function EclipseToggle({
  resolvedMode,
  minimalMode,
  t,
  onToggle,
  buttonRef,
}: {
  resolvedMode: 'light' | 'dark'
  minimalMode: boolean
  t: (key: ThemeKey) => string
  onToggle: (next: 'light' | 'dark') => void
  buttonRef?: RefObject<HTMLButtonElement | null>
}) {
  const internalRef = useRef<HTMLButtonElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const [fallback, setFallback] = useState(false)
  const modeRef = useRef(resolvedMode)
  const minimalRef = useRef(minimalMode)
  modeRef.current = resolvedMode
  minimalRef.current = minimalMode

  useEffect(() => {
    const el = canvasRef.current
    if (el === null) return

    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    el.width = Math.max(1, Math.round(FULL_W * dpr))
    el.height = Math.max(1, Math.round(FULL_H * dpr))

    if (fallback) {
      const ctx = el.getContext('2d')
      if (ctx === null) return
      const moon = buildMoonTexture2D()
      const paint = (state: Readonly<EclipseVisualState>) => {
        drawFallback2D(ctx, moon, dpr, state)
      }
      paint(getEclipseVisualState())
      return subscribeEclipseVisual(paint)
    }

    // Once a canvas owns a WebGL context it cannot switch to 2D. Remount
    // just the canvas so the focused button survives a failed or lost context.
    const useCanvas2D = () => { setFallback(true) }
    const renderer = createGlRenderer(el)
    if (renderer === null) {
      useCanvas2D()
      return
    }
    el.addEventListener('webglcontextlost', useCanvas2D)
    renderer.paint(getEclipseVisualState())
    const unsubscribe = subscribeEclipseVisual(renderer.paint)
    return () => {
      unsubscribe()
      el.removeEventListener('webglcontextlost', useCanvas2D)
      renderer.dispose()
    }
  }, [fallback])

  const assignRef = (node: HTMLButtonElement | null): void => {
    internalRef.current = node
    if (buttonRef !== undefined) {
      buttonRef.current = node
    }
  }

  const handleClick = (): void => {
    const fromMode = getEclipseInFlightTarget() ?? modeRef.current
    const nextMode: 'light' | 'dark' = fromMode === 'dark' ? 'light' : 'dark'
    const origin = measureEclipseSunOrigin(internalRef.current)
    triggerEclipseTransition({
      targetMode: nextMode,
      origin,
      minimalMode: minimalRef.current,
      immediateCommit: minimalRef.current,
      onCommitTheme: () => { onToggle(nextMode) },
    })
  }

  return (
    <button
      ref={assignRef}
      type="button"
      role="switch"
      className={css.toggle}
      aria-checked={resolvedMode === 'dark'}
      aria-label={t('appearance.eclipseToggle')}
      onClick={handleClick}
    >
      <canvas
        key={fallback ? '2d' : 'webgl'}
        ref={canvasRef}
        className={css.canvas}
        aria-hidden="true"
        style={{
          width: `${FULL_W}px`,
          height: `${FULL_H}px`,
          left: `${-CANVAS_BLEED_PX}px`,
          top: `${-CANVAS_BLEED_PX}px`,
        }}
      />
    </button>
  )
}
