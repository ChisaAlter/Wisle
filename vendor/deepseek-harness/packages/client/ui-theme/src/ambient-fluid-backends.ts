/**
 * Rendering backends for the Prototype v2 ambient fluid engine:
 * - Single-pass WebGL2 / WebGL1 GPU renderer with uniform dirty-checking and
 *   immediate GPU resource teardown (`deleteBuffer`, `deleteProgram`, `loseContext`).
 * - Zero-`ctx.filter` Canvas2D fallback matching v2's isolated-group `hard-light`
 *   aesthetics across all 4 variants (`orbs`, `aurora`, `chaos`, `rays`).
 */

import { FLUID_FRAGMENT_SHADER, FLUID_VERTEX_SHADER } from './ambient-fluid-shaders.ts'
import {
  VARIANT_INDEX,
  type GradientBackend,
  type GradientPalette,
  type Rgb01,
} from './ambient-fluid-types.ts'

export interface WebGLBackendResult {
  readonly backend: GradientBackend | null
  /** True when WebGL locked the canvas context mode before failing initialization. */
  readonly tainted: boolean
}

function compileShader(gl: WebGLRenderingContext, type: number, source: string): WebGLShader | null {
  const shader = gl.createShader(type)
  if (shader === null) return null
  gl.shaderSource(shader, source)
  gl.compileShader(shader)
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader)
    return null
  }
  return shader
}

function releaseWebGLContext(gl: WebGLRenderingContext): void {
  try {
    const lose = gl.getExtension('WEBGL_lose_context')
    lose?.loseContext()
  } catch {
    // Ignore teardown failures on an already-lost context.
  }
}

/**
 * Create a single-pass WebGL2 (falling back to WebGL1) backend on `canvas`.
 * Reports `tainted: true` if WebGL locked the canvas context mode before failing
 * shader compilation or program linking so the caller can swap in a fresh canvas.
 */
export function createWebGLBackend(canvas: HTMLCanvasElement): WebGLBackendResult {
  const attrs: WebGLContextAttributes = {
    alpha: false,
    antialias: false,
    depth: false,
    stencil: false,
    preserveDrawingBuffer: true,
    powerPreference: 'low-power',
  }
  let gl: WebGLRenderingContext | null = null
  let kind: 'webgl2' | 'webgl' = 'webgl2'
  try {
    gl = canvas.getContext('webgl2', attrs)
  } catch {
    gl = null
  }
  if (gl === null) {
    kind = 'webgl'
    try {
      gl = canvas.getContext('webgl', attrs)
    } catch {
      gl = null
    }
  }
  if (gl === null) return { backend: null, tainted: false }

  const vert = compileShader(gl, gl.VERTEX_SHADER, FLUID_VERTEX_SHADER)
  const frag = compileShader(gl, gl.FRAGMENT_SHADER, FLUID_FRAGMENT_SHADER)
  if (vert === null || frag === null) {
    if (vert !== null) gl.deleteShader(vert)
    if (frag !== null) gl.deleteShader(frag)
    releaseWebGLContext(gl)
    return { backend: null, tainted: true }
  }
  const program = gl.createProgram()
  gl.attachShader(program, vert)
  gl.attachShader(program, frag)
  gl.linkProgram(program)
  gl.deleteShader(vert)
  gl.deleteShader(frag)
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program)
    releaseWebGLContext(gl)
    return { backend: null, tainted: true }
  }

  const buffer = gl.createBuffer()
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW)

  const posLoc = gl.getAttribLocation(program, 'a_pos')
  const uTime = gl.getUniformLocation(program, 'u_time')
  const uResolution = gl.getUniformLocation(program, 'u_resolution')
  const uVariant = gl.getUniformLocation(program, 'u_variant')
  const uCount = gl.getUniformLocation(program, 'u_count')
  const uIsDark = gl.getUniformLocation(program, 'u_isDark')
  const uIntensity = gl.getUniformLocation(program, 'u_intensity')
  const uBaseStart = gl.getUniformLocation(program, 'u_baseStart')
  const uBaseEnd = gl.getUniformLocation(program, 'u_baseEnd')
  const uBlooms = [
    gl.getUniformLocation(program, 'u_bloom0'),
    gl.getUniformLocation(program, 'u_bloom1'),
    gl.getUniformLocation(program, 'u_bloom2'),
    gl.getUniformLocation(program, 'u_bloom3'),
    gl.getUniformLocation(program, 'u_bloom4'),
  ]

  gl.useProgram(program)
  if (posLoc >= 0) {
    gl.enableVertexAttribArray(posLoc)
    gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0)
  }

  const context = gl
  let lastWidth = -1
  let lastHeight = -1
  let lastVariant = -1
  let lastCount = -1
  let lastIsDark = -1
  let lastIntensity = -1
  let lastPalette: GradientPalette | null = null

  return {
    tainted: false,
    backend: {
      kind,
      render(timeSec, width, height, config, palette, intensity): void {
        if (context.isContextLost()) return
        if (width !== lastWidth || height !== lastHeight) {
          context.viewport(0, 0, width, height)
          if (uResolution !== null) context.uniform2f(uResolution, width, height)
          lastWidth = width
          lastHeight = height
        }
        if (uTime !== null) context.uniform1f(uTime, timeSec)
        const variantIdx = VARIANT_INDEX[config.variant]
        if (variantIdx !== lastVariant) {
          if (uVariant !== null) context.uniform1f(uVariant, variantIdx)
          lastVariant = variantIdx
        }
        if (config.count !== lastCount) {
          if (uCount !== null) context.uniform1f(uCount, config.count)
          lastCount = config.count
        }
        const darkFlag = palette.isDark ? 1 : 0
        if (darkFlag !== lastIsDark) {
          if (uIsDark !== null) context.uniform1f(uIsDark, darkFlag)
          lastIsDark = darkFlag
        }
        if (intensity !== lastIntensity) {
          if (uIntensity !== null) context.uniform1f(uIntensity, intensity)
          lastIntensity = intensity
        }
        if (palette !== lastPalette) {
          const [start, end, b0, b1, b2, b3, b4] = palette.slots
          if (uBaseStart !== null) context.uniform3f(uBaseStart, start[0], start[1], start[2])
          if (uBaseEnd !== null) context.uniform3f(uBaseEnd, end[0], end[1], end[2])
          const bloomColors = [b0, b1, b2, b3, b4] as const
          for (let i = 0; i < 5; i += 1) {
            const loc = uBlooms[i]
            const color = bloomColors[i]
            if (loc !== null && loc !== undefined && color !== undefined) {
              context.uniform3f(loc, color[0], color[1], color[2])
            }
          }
          lastPalette = palette
        }
        context.drawArrays(context.TRIANGLES, 0, 3)
      },
      dispose(): void {
        try {
          context.deleteBuffer(buffer)
          context.deleteProgram(program)
        } catch {
          // Ignore teardown failures on an already-lost context.
        }
        releaseWebGLContext(context)
      },
    },
  }
}

const TAU = Math.PI * 2

function pingPongEase(phase: number): number {
  return -Math.cos(phase * TAU)
}

function rgbaCss(rgb: Rgb01, alpha: number): string {
  const r = Math.round(rgb[0] * 255)
  const g = Math.round(rgb[1] * 255)
  const b = Math.round(rgb[2] * 255)
  const clamped = Math.max(0, Math.min(1, alpha))
  return `rgba(${r}, ${g}, ${b}, ${clamped.toFixed(3)})`
}

const AURORA_2D_SPECS: readonly (readonly [number, number, number, number])[] = [
  [0.38, 36, 1, 0],
  [0.55, 44, -1, 0.15],
  [0.30, 30, 1, 0.35],
  [0.66, 48, -1, 0.55],
  [0.48, 40, 1, 0.75],
]

const RAYS_2D_SPECS: readonly (readonly [number, number, number, number])[] = [
  [0, 40, 30, 1],
  [90, 35, 40, -1],
  [180, 50, 24, 1],
  [270, 30, 36, -1],
  [45, 45, 28, 1],
]

const CHAOS_2D_SPECS: readonly (readonly [number, number, number, number, number])[] = [
  [-0.05, -0.10, 14, 1, 0],
  [0.10, -0.12, 18, -1, 0.18],
  [-0.08, 0.12, 11, 1, 0.42],
  [0.05, -0.20, 16, -1, 0.65],
  [-0.16, 0.06, 13, 1, 0.82],
]

/**
 * Create a zero-`ctx.filter` Canvas2D fallback matching Prototype v2's
 * isolated-group `hard-light` softness across all 4 variants.
 */
export function createCanvas2DBackend(canvas: HTMLCanvasElement): GradientBackend | null {
  let ctx: CanvasRenderingContext2D | null = null
  try {
    ctx = canvas.getContext('2d', { alpha: true })
  } catch {
    ctx = null
  }
  if (ctx === null) return null
  const context = ctx

  return {
    kind: '2d',
    render(timeSec, width, height, config, palette, intensity): void {
      if (typeof context.clearRect === 'function') {
        context.clearRect(0, 0, width, height)
      }

      const diag = Math.hypot(width, height)
      // Isolated hard-light bloom group (transparent canvas -> hard-light -> destination-over base).
      context.globalCompositeOperation = 'hard-light'

      for (let i = 0; i < config.count; i += 1) {
        const color = palette.slots[i + 2]
        if (color === undefined) continue

        if (config.variant === 'aurora') {
          const [baseY, period, dir, off] = AURORA_2D_SPECS[i] ?? [0.48, 40, 1, 0]
          const u = pingPongEase((timeSec / period) * dir + off)
          const cx = width * (0.5 + 0.42 * u)
          const cy = height * (baseY + 0.032 * u)
          const radius = height * 0.44
          context.save()
          context.translate(cx, cy)
          context.rotate(0.056 * u)
          context.scale(2.6, 0.58)
          const grad = context.createRadialGradient(0, 0, 0, 0, 0, radius)
          grad.addColorStop(0, rgbaCss(color, 0.60 * intensity))
          grad.addColorStop(0.55, rgbaCss(color, 0.24 * intensity))
          grad.addColorStop(1, rgbaCss(color, 0))
          context.fillStyle = grad
          context.fillRect(-radius, -radius, radius * 2, radius * 2)
          context.restore()
          continue
        }

        if (config.variant === 'rays') {
          const [fromDeg, halfDeg, period, dir] = RAYS_2D_SPECS[i] ?? [0, 40, 30, 1]
          const angle = (fromDeg + halfDeg) * (TAU / 360) + timeSec * (TAU / period) * dir
          const halfRad = halfDeg * (TAU / 360)
          const len = diag * 0.9
          context.save()
          context.translate(width * 0.5, height * 0.5)
          context.rotate(angle)
          const grad = context.createRadialGradient(0, 0, 0, 0, 0, len)
          grad.addColorStop(0, rgbaCss(color, 0.48 * intensity))
          grad.addColorStop(0.6, rgbaCss(color, 0.34 * intensity))
          grad.addColorStop(1, rgbaCss(color, 0))
          context.fillStyle = grad
          context.beginPath()
          context.moveTo(0, 0)
          context.arc(0, 0, len, -halfRad, halfRad)
          context.closePath()
          context.fill()
          context.restore()
          continue
        }

        if (config.variant === 'chaos') {
          const [bx, by, period, dir, off] = CHAOS_2D_SPECS[i] ?? [-0.05, -0.10, 14, 1, 0]
          const a = ((timeSec / period) * dir + off) * TAU
          const tx = 0.0375 - 0.075 * Math.cos(a) + 0.05 * Math.sin(a) - 0.2625 * Math.cos(2 * a)
          const ty = -0.05 - 0.375 * Math.cos(a) + 0.175 * Math.sin(a) + 0.075 * Math.cos(2 * a)
          const sc = 1.05 + 0.125 * Math.cos(a) + 0.075 * Math.sin(a) - 0.175 * Math.cos(2 * a)
          const cx = width * (0.5 + bx + tx * 0.6)
          const cy = height * (0.5 + by + ty * 0.6)
          const radius = diag * 0.23 * sc
          const grad = context.createRadialGradient(cx, cy, 0, cx, cy, radius)
          grad.addColorStop(0, rgbaCss(color, 0.74 * intensity))
          grad.addColorStop(0.5, rgbaCss(color, 0.32 * intensity))
          grad.addColorStop(1, rgbaCss(color, 0))
          context.fillStyle = grad
          context.fillRect(0, 0, width, height)
          continue
        }

        // Orbs
        let cx = width * 0.5
        let cy = height * 0.5
        const op = (i === 3 ? 0.70 : 0.80) * intensity
        if (i === 0) {
          cx = width * 0.45
          cy = height * (0.40 + 0.40 * pingPongEase(timeSec / 30))
        } else if (i === 1) {
          const a = -timeSec * (TAU / 20)
          cx = width * 0.38 - height * 0.46 + Math.cos(a) * height * 0.46
          cy = height * 0.55 + Math.sin(a) * height * 0.46
        } else if (i === 2) {
          const a = timeSec * (TAU / 40)
          cx = width * 0.62 + height * 0.46 - Math.cos(a) * height * 0.46
          cy = height * 0.48 - Math.sin(a) * height * 0.46
        } else if (i === 3) {
          const u = pingPongEase(timeSec / 40)
          cx = width * (0.55 + 0.40 * u)
          cy = height * (0.62 + 0.08 * u)
        } else {
          const a = timeSec * (TAU / 20) + 0.7854
          cx = width * 0.58 - height * 0.44 + Math.cos(a) * height * 0.62
          cy = height * 0.35 - height * 0.44 + Math.sin(a) * height * 0.62
        }
        const radius = diag * 0.34
        const grad = context.createRadialGradient(cx, cy, 0, cx, cy, radius)
        grad.addColorStop(0, rgbaCss(color, op))
        grad.addColorStop(0.45, rgbaCss(color, op * 0.44))
        grad.addColorStop(1, rgbaCss(color, 0))
        context.fillStyle = grad
        context.fillRect(0, 0, width, height)
      }

      // Paint 40deg base wash behind the isolated bloom group.
      const [start, end] = palette.slots
      context.globalCompositeOperation = 'destination-over'
      const base = context.createLinearGradient(0, height, width * 0.84, 0)
      base.addColorStop(0, rgbaCss(start, 1))
      base.addColorStop(1, rgbaCss(end, 1))
      context.fillStyle = base
      context.fillRect(0, 0, width, height)

      // Dark contrast cap / Light subtle contrast veil (restores source-over every frame).
      context.globalCompositeOperation = 'source-over'
      if (palette.isDark) {
        context.fillStyle = 'rgba(0, 0, 0, 0.50)'
        context.fillRect(0, 0, width, height)
      } else {
        context.fillStyle = 'rgba(15, 25, 45, 0.06)'
        context.fillRect(0, 0, width, height)
      }
    },
    dispose(): void {
      // Canvas2D holds no explicit GPU objects beyond the canvas backing store.
    },
  }
}
