/** Pure JS sRGB -> BT.709 grayscale color conversion (matches CSS `grayscale(1)` without a GPU filter layer). */

function parseChannel(token: string): number {
  if (token.endsWith('%')) {
    const pct = Number.parseFloat(token.slice(0, -1))
    return Math.min(255, Math.max(0, Math.round((pct / 100) * 255)))
  }
  return Math.min(255, Math.max(0, Math.round(Number.parseFloat(token))))
}

function parseAlpha(token: string | undefined): number | null {
  if (token === undefined) return null
  const trimmed = token.trim()
  if (trimmed.endsWith('%')) {
    const pct = Number.parseFloat(trimmed.slice(0, -1))
    return Number.isFinite(pct) ? Math.min(1, Math.max(0, pct / 100)) : null
  }
  const value = Number.parseFloat(trimmed)
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : null
}

/**
 * Convert a resolved CSS color string (`#rgb`, `#rrggbb`, `#rrggbbaa`,
 * `rgb(...)`, `rgba(...)`) to its Rec. 709 grayscale equivalent so Canvas2D
 * draws monochrome pixels directly without a full-viewport CSS `filter` pass.
 * Unrecognized or empty strings pass through unchanged.
 * @param cssColor - computed CSS color value.
 * @returns grayscale `rgb(...)` / `rgba(...)` string, or original input.
 */
export function toGrayscaleColor(cssColor: string): string {
  const input = cssColor.trim()
  if (input.length === 0) return input

  let r = Number.NaN
  let g = Number.NaN
  let b = Number.NaN
  let alpha: number | null = null

  if (input.startsWith('#')) {
    const hex = input.slice(1)
    if (hex.length === 3 || hex.length === 4) {
      const h0 = hex.charAt(0)
      const h1 = hex.charAt(1)
      const h2 = hex.charAt(2)
      r = Number.parseInt(h0 + h0, 16)
      g = Number.parseInt(h1 + h1, 16)
      b = Number.parseInt(h2 + h2, 16)
      if (hex.length === 4) {
        const h3 = hex.charAt(3)
        const a = Number.parseInt(h3 + h3, 16)
        if (!Number.isNaN(a)) alpha = a / 255
      }
    } else if (hex.length === 6 || hex.length === 8) {
      r = Number.parseInt(hex.slice(0, 2), 16)
      g = Number.parseInt(hex.slice(2, 4), 16)
      b = Number.parseInt(hex.slice(4, 6), 16)
      if (hex.length === 8) {
        const a = Number.parseInt(hex.slice(6, 8), 16)
        if (!Number.isNaN(a)) alpha = a / 255
      }
    }
  } else {
    const match = /^rgba?\(\s*([\d.]+%?)\s*[, ]\s*([\d.]+%?)\s*[, ]\s*([\d.]+%?)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/i.exec(input)
    if (match !== null) {
      const [, c1 = '', c2 = '', c3 = '', c4] = match
      r = parseChannel(c1)
      g = parseChannel(c2)
      b = parseChannel(c3)
      alpha = parseAlpha(c4)
    }
  }

  if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return input
  const lum = Math.min(255, Math.max(0, Math.round(0.2126 * r + 0.7152 * g + 0.0722 * b)))
  if (alpha !== null && alpha < 1) {
    const cleanAlpha = Number(alpha.toFixed(4))
    return `rgba(${lum}, ${lum}, ${lum}, ${cleanAlpha})`
  }
  return `rgb(${lum}, ${lum}, ${lum})`
}
