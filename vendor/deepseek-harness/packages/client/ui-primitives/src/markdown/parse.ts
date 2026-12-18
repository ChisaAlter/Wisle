/**
 * The markdown renderer's two mdast grammars, one per rendering arm. Each
 * arm is internally consistent — the incremental tail parses, the one-shot
 * parses, and the plain-text projection of a given grammar always agree on
 * where blocks start and end — and the settled grammar is the streaming one
 * plus the math extensions, so the arms differ only where TeX delimiters
 * begin a math construct (a `$$` block is a paragraph while streaming and a
 * math block once settled, by design).
 */

import type { Root } from 'mdast'
import { recoverLocalImages } from './local-image-syntax.ts'
import { fromMarkdown } from 'mdast-util-from-markdown'
import { gfmFromMarkdown } from 'mdast-util-gfm'
import { mathFromMarkdown } from 'mdast-util-math'
import { gfm } from 'micromark-extension-gfm'
import { math } from 'micromark-extension-math'
import { cjkFriendlyStrong } from './cjkFriendlyStrong.ts'
import { mathCompatibility } from './mathCompatibility.ts'
import { windowsPathDestinations } from './windows-path-destinations.ts'
import { warmHighlightWorker } from './highlight-jobs.ts'

/** GFM strikethrough requires `~~`; a single `~` stays literal, as in ranges such as `10~20`. */
const gfmOptions = { singleTilde: false }

/**
 * Parse GFM markdown (the streaming arm's grammar: no math, so incomplete
 * TeX never flashes KaTeX errors mid-stream).
 * @param text - Markdown source.
 * @returns The mdast root.
 */
export function parseGfm(text: string): Root {
  return recoverLocalImages(fromMarkdown(text, {
    extensions: [gfm(gfmOptions), cjkFriendlyStrong()],
    mdastExtensions: [gfmFromMarkdown(), windowsPathDestinations()],
  }), text)
}

/**
 * Parse GFM markdown plus TeX math with the compatibility delimiters
 * (the settled arm's grammar).
 * @param text - Markdown source.
 * @returns The mdast root.
 */
export function parseGfmWithMath(text: string): Root {
  return recoverLocalImages(fromMarkdown(text, {
    extensions: [gfm(gfmOptions), cjkFriendlyStrong(), mathCompatibility(), math()],
    mdastExtensions: [gfmFromMarkdown(), mathFromMarkdown(), windowsPathDestinations()],
  }), text)
}

const WARMUP_MARKDOWN = '# Warmup\n\n**bold** *italic* `code` 中文\n\n- item\n\n```ts\nconst x = 1\n```\n'
const WARMUP_GLYPHS = 'AaBb0123 {}[]() 中文'
let idlePrewarmScheduled = false

/**
 * One-shot idle prewarm for real browser windows:
 * 1) Preload mono/sans font weights (web fonts + DirectWrite font proxy via offscreen canvas)
 *    so the first code-heavy session switch never blocks Layout on synchronous DirectWrite IPC.
 * 2) Prime V8 JIT for the GFM + math markdown parsers with a tiny sample.
 * 3) Eagerly initialize the shared Shiki highlight Worker.
 */
function runIdlePrewarm(): void {
  try {
    const computed = getComputedStyle(document.body ?? document.documentElement)
    const mono = computed.getPropertyValue('--ds-font-family-code').trim()
      || computed.getPropertyValue('--ds-font-mono').trim()
      || 'monospace'
    const sans = computed.getPropertyValue('--dsw-font-family').trim()
      || computed.getPropertyValue('--ds-font-sans').trim()
      || 'sans-serif'
    const specs = [
      `400 13px ${mono}`,
      `500 13px ${mono}`,
      `400 14px ${sans}`,
      `500 14px ${sans}`,
      `600 14px ${sans}`,
      `700 14px ${sans}`,
    ]
    if (typeof document.fonts?.load === 'function') {
      for (const spec of specs) void document.fonts.load(spec, WARMUP_GLYPHS).catch(() => {})
    }
    const canvas = document.createElement('canvas')
    const ctx = canvas.getContext('2d')
    if (ctx !== null) {
      for (const spec of specs) {
        ctx.font = spec
        ctx.measureText(WARMUP_GLYPHS)
      }
    }
  } catch {
    // Font prewarm is best-effort only.
  }
  try {
    parseGfmWithMath(WARMUP_MARKDOWN)
    parseGfm(WARMUP_MARKDOWN)
  } catch {
    // Parser prewarm is best-effort only.
  }
  try {
    warmHighlightWorker()
  } catch {
    // Worker prewarm is best-effort only.
  }
}

function scheduleIdlePrewarm(): void {
  if (idlePrewarmScheduled) return
  if (typeof window === 'undefined' || typeof document === 'undefined') return
  if (typeof navigator !== 'undefined' && /jsdom|happy-dom/i.test(navigator.userAgent)) return
  if (typeof document.fonts?.load !== 'function') return
  idlePrewarmScheduled = true
  const idle = (window as Window & {
    requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number
  }).requestIdleCallback
  if (typeof idle === 'function') {
    idle(runIdlePrewarm, { timeout: 250 })
  } else {
    window.setTimeout(runIdlePrewarm, 180)
  }
}

scheduleIdlePrewarm()
