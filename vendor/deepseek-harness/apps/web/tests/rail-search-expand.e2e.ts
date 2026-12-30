// A rail search click mounts SidebarRoot's unified search. Its original button
// disappears while the click bubbles to document. Use a real browser gesture
// to prove that it survives that click and dismisses on the next outside click.
import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import { launchWebScaffold, watchConsole, type WebScaffold } from './scaffold.ts'
import { newEnglishPage, saveFailureShot } from './support.ts'

const SEARCH_LABEL = 'Search teammates and sessions'

describe('web e2e: rail search click survives its own document-level bubble', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>

  beforeAll(async () => {
    scaffold = await launchWebScaffold({})
    browser = await chromium.launch()
    page = await newEnglishPage(browser)
    tripwire = watchConsole(page)
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await page.locator('[data-dsh-frame]').waitFor({ timeout: 30_000 })
  }, 120_000)

  afterAll(async () => {
    await browser?.close()
    await scaffold?.close()
  })

  it('expands the search and lands focus in the input from one rail click', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-rail-search-expand'))
    await page.getByRole('button', { name: 'Collapse sidebar' }).click()
    const railSearch = page.getByRole('button', { name: 'Search sessions', exact: true })
    await railSearch.waitFor()
    expect(await railSearch.getAttribute('aria-expanded')).toBeNull()

    // The one real click under test: it must expand the sidebar AND leave the
    // search expanded after its own bubble reaches document.
    await railSearch.click()

    const wideSearch = page.getByRole('button', { name: SEARCH_LABEL, exact: true })
    await expect.poll(() => wideSearch.getAttribute('aria-expanded'), { timeout: 10_000 }).toBe('true')
    const input = page.getByRole('textbox', { name: SEARCH_LABEL, exact: true })
    await expect.poll(() => input.evaluate(el => document.activeElement === el), { timeout: 10_000 }).toBe(true)

    // The guard ends with the gesture: a genuine outside click on an empty
    // query dismisses the expanded search as before.
    await page.getByRole('button', { name: 'New session', exact: true }).click()
    await expect.poll(() => wideSearch.getAttribute('aria-expanded'), { timeout: 10_000 }).toBe('false')
    expect(await input.count()).toBe(0)
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  }, 60_000)
})
