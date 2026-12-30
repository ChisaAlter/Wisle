import { chromium } from 'playwright'
import { expect, it } from 'vitest'
import { launchWebScaffold, watchConsole } from './scaffold.ts'
import { openSettings } from './support.ts'

function isInert(node: Element): boolean {
  if (!(node instanceof HTMLElement)) throw new Error('Expected an HTML layout region')
  return node.inert
}

it('keeps phone settings readable and reveals the selected section after search', async () => {
  const scaffold = await launchWebScaffold({ firstUse: true })
  const browser = await chromium.launch()
  try {
    for (const locale of ['en-US', 'zh-CN']) {
      const english = locale === 'en-US'
      const page = await browser.newPage({
        viewport: { width: 390, height: 844 }, locale, isMobile: true, hasTouch: true,
        colorScheme: english ? 'light' : 'dark',
      })
      const tripwire = watchConsole(page)
      await page.goto(scaffold.authenticatedUrl)
      await page.locator('[data-composer-input]').first().waitFor({ state: 'attached' })
      await openSettings(page, english ? 'en' : 'zh')
      const settings = page.locator('[data-shortcut-modal="settings"]')
      await expect.poll(() => settings.boundingBox()).toEqual({ x: 0, y: 0, width: 390, height: 844 })
      const sections = settings.locator('[data-dsh-settings-section]')
      const general = settings.locator('[data-dsh-settings-section="general"]')
      const about = settings.locator('[data-dsh-settings-section="about"]')
      const strip = settings.getByRole('navigation')
      const content = settings.locator('[data-dsh-modal-header] + div')
      expect(await content.evaluate(node => node.clientWidth)).toBe(390)
      expect(await content.evaluate(node => node.scrollWidth)).toBeLessThanOrEqual(390)
      expect(await sections.evaluateAll(nodes => new Set(nodes.map(n => n.getBoundingClientRect().top)).size)).toBe(1)
      expect((await content.boundingBox())!.y).toBeGreaterThanOrEqual((await strip.boundingBox())!.height)
      expect((await about.boundingBox())!.x).toBeGreaterThanOrEqual(390)

      const search = settings.getByRole('searchbox')
      const results = settings.locator('[data-dsh-settings-results]')
      const versionLabel = english ? 'Core version' : '核心引擎版本'
      const version = await settings.locator(`[aria-label^="${versionLabel}"]`).getAttribute('aria-label')
      const badge = version?.slice(versionLabel.length).replace(/^[:：\s]+/u, '')
      expect(badge).toMatch(/^\d+\.\d+\.\d+/u)
      await search.fill(versionLabel)
      await results.waitFor()
      const hits = results.getByRole('button')
      await expect.poll(() => hits.count()).toBe(1)
      expect(await hits.innerText()).toContain(badge)
      expect(await hits.innerText()).not.toContain('{version}')
      await search.fill(english ? 'Credential storage' : '凭据存储')
      await expect.poll(() => hits.count()).toBe(0)
      await search.fill(english ? 'Release notes' : '发行说明')
      await results.getByRole('button').first().tap()
      await expect.poll(() => about.getAttribute('aria-current')).toBe('true')
      await expect.poll(() => about.evaluate((node) => {
        const box = node.getBoundingClientRect()
        return document.activeElement === node && box.left >= 0 && box.right <= innerWidth
      })).toBe(true)
      await general.focus()
      await page.keyboard.press('Enter')
      await expect.poll(() => general.getAttribute('aria-current')).toBe('true')
      expect((await general.boundingBox())!.x).toBeGreaterThanOrEqual(0)
      await page.keyboard.press('Escape')
      await settings.waitFor({ state: 'hidden' })
      const trigger = page.locator('button[data-dsh-settings-trigger]:visible').first()
      await expect.poll(() => trigger.evaluate(node => node === document.activeElement)).toBe(true)
      expect(tripwire.pageErrors).toEqual([])
      expect(tripwire.warnings).toEqual([])
      await page.close()
    }
  } finally {
    await browser.close()
    await scaffold.close()
  }
})

it('keeps focus inside phone navigation and returns it to the opener on dismiss', async () => {
  const scaffold = await launchWebScaffold({ firstUse: true })
  const browser = await chromium.launch()
  try {
    for (const width of [390, 680]) {
      const page = await browser.newPage({
        viewport: { width, height: 910 }, locale: 'en-US', isMobile: true, hasTouch: true,
      })
      const tripwire = watchConsole(page)
      await page.goto(scaffold.authenticatedUrl)
      await page.locator('[data-composer-input]').first().waitFor({ state: 'attached' })
      const workspace = page.locator('[data-workspace-shell]')
      const column = page.locator('[data-dsh-frame-region="sidebar"]')
      const drawer = column.getByRole('dialog')
      const opener = page.getByRole('button', { name: 'Open sidebar', exact: true })
      const collapsed = async () => {
        await expect.poll(() => column.evaluate(isInert)).toBe(true)
        expect(await workspace.evaluate(isInert)).toBe(false)
        expect(await column.getAttribute('aria-hidden')).toBe('true')
        expect(await drawer.count()).toBe(0)
        expect(await opener.getAttribute('aria-haspopup')).toBe('dialog')
      }
      await collapsed()
      await opener.focus()
      await page.keyboard.press('Enter')
      await drawer.waitFor()
      expect(await column.evaluate(isInert)).toBe(false)
      expect(await drawer.getAttribute('aria-modal')).toBe('true')
      const close = drawer.getByRole('button', { name: 'Collapse sidebar', exact: true })
      await expect.poll(() => close.evaluate(node => node === document.activeElement)).toBe(true)
      await workspace.locator('[data-composer-input]').first().evaluate((node) => { node.focus() })
      expect(await drawer.evaluate(node => node.contains(document.activeElement))).toBe(true)
      expect(await workspace.evaluate(isInert)).toBe(true)
      await page.keyboard.press('Shift+Tab')
      expect(await drawer.evaluate(node => node.contains(document.activeElement))).toBe(true)
      await expect.poll(() => column.evaluate(node => node.getBoundingClientRect().left)).toBe(0)
      expect(await drawer.evaluate(node => node.contains(document.activeElement))).toBe(true)
      const openWidth = await drawer.evaluate(node => node.getBoundingClientRect().width)
      expect(openWidth).toBeGreaterThan(0)
      await page.keyboard.press('Escape')
      await collapsed()
      await expect.poll(() => opener.evaluate(node => node === document.activeElement)).toBe(true)
      // The drawer slides off-screen as one piece with no relayout of its contents.
      expect(await column.locator('[role="dialog"]').evaluate(node => node.getBoundingClientRect().width)).toBe(openWidth)
      await opener.tap()
      await drawer.waitFor()
      await expect.poll(() => column.evaluate(node => node.getBoundingClientRect().left)).toBe(0)
      await page.touchscreen.tap(width - 10, 400)
      await collapsed()
      await expect.poll(() => column.evaluate(node => node.getBoundingClientRect().right)).toBe(0)
      expect(tripwire.pageErrors).toEqual([])
      expect(tripwire.warnings).toEqual([])
      await page.close()
    }
  } finally {
    await browser.close()
    await scaffold.close()
  }
})
