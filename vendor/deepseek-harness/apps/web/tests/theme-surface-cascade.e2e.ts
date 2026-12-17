/**
 * Real-browser CSS cascade and rendered pixel regression matrix across
 * `(classic, tabs) × (solid, gradient) × (light, dark) × 7 theme families`.
 *
 * Enforces three unbypassable invariants:
 * 1. Non-DeepSeek families never inherit DeepSeek's solid-mode brand gradient.
 * 2. Switching `classic <-> tabs` keeps sidebar top/mid/bottom rendered pixels
 *    identical (`max(|ΔR|, |ΔG|, |ΔB|) <= 4`), preventing coordinate-space drift.
 * 3. Switching theme families visibly updates sidebar computed surface color
 *    and rendered pixels in both layouts (not just the center pane).
 */
import { inflateSync } from 'node:zlib'
import { chromium, type Page } from 'playwright'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { launchWebScaffold, type WebScaffold } from './scaffold.ts'
import { connectFreshWorkspace } from './support.ts'

const FAMILIES = ['deepseek', 'amber', 'celadon', 'paper', 'midnight', 'claude', 'codex'] as const
const BACKDROPS = ['solid', 'gradient'] as const
const MODES = ['light', 'dark'] as const
const LAYOUTS = ['classic', 'tabs'] as const

type FamilyId = typeof FAMILIES[number]
type BackdropMode = typeof BACKDROPS[number]
type ColorMode = typeof MODES[number]
type LayoutMode = typeof LAYOUTS[number]
type Rgb = readonly [r: number, g: number, b: number]

interface DecodedPng {
  readonly width: number
  readonly height: number
  readonly data: Uint8Array
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  if (pa <= pb && pa <= pc) return a
  if (pb <= pc) return b
  return c
}

/** Minimal RFC-2083 8-bit RGB/RGBA PNG decoder for Playwright screenshot pixel sampling. */
function decodePng(buffer: Buffer): DecodedPng {
  const signature = [137, 80, 78, 71, 13, 10, 26, 10]
  for (let i = 0; i < signature.length; i += 1) {
    if (buffer[i] !== signature[i]) throw new Error('Invalid PNG signature')
  }
  let width = 0
  let height = 0
  let bitDepth = 0
  let colorType = 0
  const idatChunks: Buffer[] = []
  let offset = 8
  while (offset + 8 <= buffer.length) {
    const length = buffer.readUInt32BE(offset)
    const type = buffer.toString('ascii', offset + 4, offset + 8)
    const dataStart = offset + 8
    const dataEnd = dataStart + length
    if (type === 'IHDR') {
      width = buffer.readUInt32BE(dataStart)
      height = buffer.readUInt32BE(dataStart + 4)
      bitDepth = buffer[dataStart + 8] ?? 0
      colorType = buffer[dataStart + 9] ?? 0
    } else if (type === 'IDAT') {
      idatChunks.push(buffer.subarray(dataStart, dataEnd))
    } else if (type === 'IEND') {
      break
    }
    offset = dataEnd + 4
  }
  if (bitDepth !== 8 || (colorType !== 2 && colorType !== 6)) {
    throw new Error(`Unsupported PNG format: bitDepth=${bitDepth} colorType=${colorType}`)
  }
  const bpp = colorType === 6 ? 4 : 3
  const stride = width * bpp
  const inflated = inflateSync(Buffer.concat(idatChunks))
  const raw = new Uint8Array(height * stride)
  let inPos = 0
  for (let y = 0; y < height; y += 1) {
    const filter = inflated[inPos++] ?? 0
    const rowStart = y * stride
    for (let x = 0; x < stride; x += 1) {
      const byte = inflated[inPos++] ?? 0
      const left = x >= bpp ? raw[rowStart + x - bpp]! : 0
      const up = y > 0 ? raw[rowStart - stride + x]! : 0
      const upLeft = y > 0 && x >= bpp ? raw[rowStart - stride + x - bpp]! : 0
      let value = byte
      if (filter === 1) value = (byte + left) & 0xff
      else if (filter === 2) value = (byte + up) & 0xff
      else if (filter === 3) value = (byte + ((left + up) >> 1)) & 0xff
      else if (filter === 4) value = (byte + paethPredictor(left, up, upLeft)) & 0xff
      raw[rowStart + x] = value
    }
  }
  if (bpp === 4) return { width, height, data: raw }
  const rgba = new Uint8Array(width * height * 4)
  for (let i = 0, j = 0; i < raw.length; i += 3, j += 4) {
    rgba[j] = raw[i]!
    rgba[j + 1] = raw[i + 1]!
    rgba[j + 2] = raw[i + 2]!
    rgba[j + 3] = 255
  }
  return { width, height, data: rgba }
}

function sampleRgb(png: DecodedPng, x: number, y: number): Rgb {
  const cx = Math.max(0, Math.min(png.width - 1, Math.round(x)))
  const cy = Math.max(0, Math.min(png.height - 1, Math.round(y)))
  const idx = (cy * png.width + cx) * 4
  return [png.data[idx]!, png.data[idx + 1]!, png.data[idx + 2]!]
}

function maxChannelDiff(a: Rgb, b: Rgb): number {
  return Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]))
}

function rgbDistance(a: Rgb, b: Rgb): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])
}

interface SampledState {
  readonly frameBgColor: string
  readonly frameBgImage: string
  readonly sidebarColBgImage: string
  readonly sidebarRootBgColor: string
  readonly sidebarRootBgImage: string
  readonly pixels: readonly Rgb[]
}

describe('web e2e: theme surface cascade and classic/tabs sidebar parity', () => {
  let scaffold: WebScaffold
  let browser: Awaited<ReturnType<typeof chromium.launch>>

  beforeEach(async () => {
    scaffold = await launchWebScaffold()
    browser = await chromium.launch(
      process.env.DSH_BROWSER_EXECUTABLE ? { executablePath: process.env.DSH_BROWSER_EXECUTABLE } : undefined,
    )
  }, 120_000)

  afterEach(async () => {
    await browser?.close()
    await scaffold?.close()
  })

  async function settleFrames(page: Page): Promise<void> {
    await page.evaluate(() => new Promise<void>(resolve => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
    }))
  }

  async function setLayoutMode(page: Page, layout: LayoutMode): Promise<void> {
    const wantTabs = layout === 'tabs'
    const isTabs = await page.locator('[data-dsh-frame]').evaluate(el => el.hasAttribute('data-desktop-tabs'))
    if (isTabs !== wantTabs) {
      await page.locator('[data-dsh-shell-mode-toggle]').click()
      await expect.poll(
        () => page.locator('[data-dsh-frame]').evaluate(el => el.hasAttribute('data-desktop-tabs')),
        { timeout: 10_000 },
      ).toBe(wantTabs)
    }
    await settleFrames(page)
  }

  async function sampleSidebar(page: Page): Promise<SampledState> {
    const info = await page.evaluate(() => {
      const frame = document.querySelector<HTMLElement>('[data-dsh-frame]')
      const sidebarCol = document.querySelector<HTMLElement>('[data-dsh-frame-region="sidebar"]')
      const sidebarRoot = document.querySelector<HTMLElement>('[data-dsh-sidebar]')
      const dock = document.querySelector<HTMLElement>('[data-dsh-sidebar-dock="true"]')
      if (!frame || !sidebarCol || !sidebarRoot || !dock) {
        throw new Error('Missing frame/sidebar/dock elements')
      }
      const colRect = sidebarCol.getBoundingClientRect()
      const dockRect = dock.getBoundingClientRect()
      const topY = Math.max(colRect.top + 8, 52)
      const bottomY = Math.max(topY + 24, dockRect.top - 16)
      const midY = (topY + bottomY) / 2
      // Sample safe gutter coordinates inside the sidebar margins (avoiding rows/text/buttons):
      // left gutter top/mid/bottom + bottom-right open area inset 28px from the right seam
      // (clearing .workspaceSurface's 20-22px outer card box-shadow in desktopTabs while still
      // catching any sidebar bottom-right gradient/color drift).
      const points = [
        { x: colRect.left + 3, y: topY },
        { x: colRect.left + 3, y: midY },
        { x: colRect.left + 3, y: bottomY },
        { x: colRect.right - 28, y: bottomY },
      ]
      const fStyle = getComputedStyle(frame)
      const colStyle = getComputedStyle(sidebarCol)
      const rootStyle = getComputedStyle(sidebarRoot)
      return {
        frameBgColor: fStyle.backgroundColor,
        frameBgImage: fStyle.backgroundImage,
        sidebarColBgImage: colStyle.backgroundImage,
        sidebarRootBgColor: rootStyle.backgroundColor,
        sidebarRootBgImage: rootStyle.backgroundImage,
        points,
      }
    })
    const shot = await page.screenshot({ animations: 'disabled' })
    const png = decodePng(shot)
    return {
      frameBgColor: info.frameBgColor,
      frameBgImage: info.frameBgImage,
      sidebarColBgImage: info.sidebarColBgImage,
      sidebarRootBgColor: info.sidebarRootBgColor,
      sidebarRootBgImage: info.sidebarRootBgImage,
      pixels: info.points.map(pt => sampleRgb(png, pt.x, pt.y)),
    }
  }

  it('keeps sidebar colors consistent across classic/tabs and responsive to all theme families', async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, locale: 'en-US' })
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.addInitScript(() => {
      document.addEventListener('DOMContentLoaded', () => {
        document.documentElement.dataset.platform = 'win32'
        document.documentElement.toggleAttribute('data-native-window-frame', true)
      }, { once: true })
      Object.assign(window, {
        dshDesktop: { keyboard: { subscribe: () => () => {} } },
        shell: { windowAction: () => {} },
      })
    })
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await page.locator('[data-dsh-frame]').waitFor()
    await connectFreshWorkspace(page, scaffold.workspaceCwd)
    await page.locator('[data-dsh-shell-mode-toggle]').waitFor()

    const results = new Map<string, SampledState>()
    const keyOf = (backdrop: BackdropMode, mode: ColorMode, family: FamilyId, layout: LayoutMode) =>
      `${backdrop}|${mode}|${family}|${layout}`

    for (const backdrop of BACKDROPS) {
      for (const mode of MODES) {
        for (const family of FAMILIES) {
          await scaffold.ctx.settings.update('ui-theme', {
            preference: mode,
            activeLightThemeId: family,
            activeDarkThemeId: family,
            backgroundEffect: backdrop === 'gradient' ? 'gradient' : 'none',
            glassOpacity: 40,
            sidebarMaskHidden: true,
          })
          await expect.poll(async () => page.evaluate(() => ({
            theme: document.documentElement.getAttribute('data-dsh-theme'),
            dark: document.body.hasAttribute('data-ds-dark-theme'),
            backdrop: document.documentElement.getAttribute('data-dsh-backdrop'),
          })), { timeout: 10_000 }).toEqual({
            theme: family,
            dark: mode === 'dark',
            backdrop,
          })

          for (const layout of LAYOUTS) {
            await setLayoutMode(page, layout)
            const sampled = await sampleSidebar(page)
            results.set(keyOf(backdrop, mode, family, layout), sampled)

            // Invariant 1: Non-DeepSeek families never inherit DeepSeek's solid-mode brand gradient.
            if (family !== 'deepseek' && backdrop === 'solid') {
              expect(sampled.frameBgImage, `${keyOf(backdrop, mode, family, layout)} frameBgImage`).toBe('none')
              expect(sampled.sidebarColBgImage, `${keyOf(backdrop, mode, family, layout)} sidebarColBgImage`).toBe('none')
              expect(sampled.sidebarRootBgImage, `${keyOf(backdrop, mode, family, layout)} sidebarRootBgImage`).toBe('none')
            }
          }

          // Invariant 2: Classic <-> Tabs switching produces identical sidebar rendered pixels.
          const classicSample = results.get(keyOf(backdrop, mode, family, 'classic'))!
          const tabsSample = results.get(keyOf(backdrop, mode, family, 'tabs'))!
          for (let i = 0; i < classicSample.pixels.length; i += 1) {
            const diff = maxChannelDiff(classicSample.pixels[i]!, tabsSample.pixels[i]!)
            expect(
              diff,
              `classic vs tabs pixel drift at point ${i} for ${backdrop}/${mode}/${family}: classic=${classicSample.pixels[i]} tabs=${tabsSample.pixels[i]}`,
            ).toBeLessThanOrEqual(4)
          }
        }

        // Invariant 3: Switching theme families visibly updates sidebar color in both layouts.
        for (const layout of LAYOUTS) {
          const deepseek = results.get(keyOf(backdrop, mode, 'deepseek', layout))!
          const amber = results.get(keyOf(backdrop, mode, 'amber', layout))!
          const celadon = results.get(keyOf(backdrop, mode, 'celadon', layout))!
          const paper = results.get(keyOf(backdrop, mode, 'paper', layout))!
          const claude = results.get(keyOf(backdrop, mode, 'claude', layout))!
          const codex = results.get(keyOf(backdrop, mode, 'codex', layout))!

          // Distinct warm vs cool families must differ significantly in rendered sidebar pixels.
          const minPixelDistance = mode === 'light' ? 8 : 5
          expect(
            rgbDistance(amber.pixels[1]!, celadon.pixels[1]!),
            `amber vs celadon sidebar pixel distance (${backdrop}/${mode}/${layout})`,
          ).toBeGreaterThanOrEqual(minPixelDistance)
          expect(
            rgbDistance(amber.pixels[1]!, deepseek.pixels[1]!),
            `amber vs deepseek sidebar pixel distance (${backdrop}/${mode}/${layout})`,
          ).toBeGreaterThanOrEqual(minPixelDistance)
          expect(
            rgbDistance(claude.pixels[1]!, deepseek.pixels[1]!),
            `claude vs deepseek sidebar pixel distance (${backdrop}/${mode}/${layout})`,
          ).toBeGreaterThanOrEqual(minPixelDistance)

          // Computed outer frame background color must also react to family changes.
          const uniqueComputed = new Set([
            deepseek.frameBgColor,
            amber.frameBgColor,
            celadon.frameBgColor,
            paper.frameBgColor,
            claude.frameBgColor,
            codex.frameBgColor,
          ])
          expect(
            uniqueComputed.size,
            `distinct computed frame colors across families (${backdrop}/${mode}/${layout})`,
          ).toBeGreaterThanOrEqual(4)
        }
      }
    }

    await page.close()
  }, 180_000)
})
