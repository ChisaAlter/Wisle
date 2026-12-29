// Real-browser regression for the conversation header when the DSHD right-panel
// column takes space from a still-wide desktop conversation column.
import { fileURLToPath } from 'node:url'
import { chromium, type Page } from 'playwright'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createLaunchEnvironmentSnapshot } from '@deepseek-ai/dsh-launch-environment'
import { createMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { launchWebScaffold, type WebScaffold } from './scaffold.ts'
import { connectFreshWorkspace } from './support.ts'

const TEAM_OVERLAY = fileURLToPath(new URL('../../../packages/experimental/agent-team-profile/cordis.patch.yml', import.meta.url))
const TEAM_ANCHOR = fileURLToPath(new URL('../../../packages/experimental/agent-team-profile/package.json', import.meta.url))

describe('web e2e: right-panel titlebar fit', () => {
  let scaffold: WebScaffold
  let browser: Awaited<ReturnType<typeof chromium.launch>>

  beforeEach(async () => {
    scaffold = await launchWebScaffold({
      extraOverlayPath: TEAM_OVERLAY, extraInstallAnchors: [TEAM_ANCHOR],
      openInAppEnvironment: createLaunchEnvironmentSnapshot([]),
    })
    browser = await chromium.launch(
      process.env.DSH_BROWSER_EXECUTABLE ? { executablePath: process.env.DSH_BROWSER_EXECUTABLE } : undefined,
    )
  }, 120_000)

  afterEach(async () => {
    await browser?.close()
    await scaffold?.close()
  })

  async function openConversation(page: Page) {
    await page.route('**/open-in-app/apps', route => route.fulfill({ json: { apps: ['finder', 'terminal'] } }))
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await page.locator('[data-dsh-frame]').waitFor()
    await connectFreshWorkspace(page, scaffold.workspaceCwd)
    const agent = scaffold.ctx.agents.list()[0]
    if (!agent) throw new Error('workspace did not create an Agent')
    agent.session.append('turn/start', { turn: 1 })
    agent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'Check the titlebar fit.' }], source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    agent.session.append('step/start', { turn: 1, step: 1 })
    agent.session.append('assistant/message', {
      stream: [], turn: 1, step: 1,
      message: createMessage({
        role: 'assistant', content: [{ type: 'text', text: 'Ready.' }],
        source: { kind: 'model', provider: 'fixture', model: 'fixture' },
      }),
    }, { surfaceOp: 'append' })
    agent.session.append('step/end', { turn: 1, step: 1 })
    agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await scaffold.ctx.sessions.flush(agent.session)
    await page.getByText('Ready.').waitFor({ timeout: 10_000 })
  }

  it('keeps Agent actions, the opener, and trailing controls from overlapping', async () => {
    const page = await browser.newPage({ viewport: { width: 1600, height: 900 }, locale: 'en-US' })
    await page.addInitScript(() => {
      Object.assign(window, { shell: { listDir: async () => ({ ok: true, entries: [] }) } })
    })
    await openConversation(page)

    const row = page.locator('[data-dshd-caption="title"]')
    const actions = row.locator('[class*="headerActions"]')
    const utilities = row.locator('[class*="headerUtilities"]')
    const trailing = page.locator('[data-titlebar-trailing]')
    const toggle = trailing.getByRole('button', { name: 'Toggle right sidebar' })
    if (await toggle.getAttribute('aria-pressed') === 'true') await toggle.click()
    await expect.poll(() => page.locator('[data-titlebar-density]').first()
      .getAttribute('data-rightbar-collapsed')).toBe('true')
    await utilities.locator('[data-open-target="directory"]').waitFor()
    await expect.poll(() => actions.isVisible()).toBe(true)
    await expect.poll(() => utilities.isVisible()).toBe(true)
    for (const sidebar of ['expanded', 'collapsed']) {
      if (sidebar === 'collapsed') {
        await page.getByRole('button', { name: 'Collapse sidebar' }).click()
        await expect.poll(() => page.locator('[data-titlebar-density]').first()
          .getAttribute('data-sidebar-collapsed')).toBe('true')
      }
      for (let cycle = 0; cycle < 3; cycle += 1) {
        await toggle.click()
        await expect.poll(() => page.locator('[data-titlebar-density]').first()
          .getAttribute('data-rightbar-collapsed')).toBeNull()
        expect(await utilities.locator('[data-open-target="directory"]').count()).toBe(1)
        await expect.poll(() => actions.isVisible()).toBe(true)
        await expect.poll(async () => {
          const utilityBox = await utilities.boundingBox()
          const trailingBox = await trailing.boundingBox()
          const actionBox = await actions.boundingBox()
          if (!utilityBox || !trailingBox || !actionBox) return false
          return utilityBox.x - (actionBox.x + actionBox.width) >= 8
            && trailingBox.x - (utilityBox.x + utilityBox.width) >= 8
        }, { timeout: 10_000 }).toBe(true)
        await toggle.click()
        await expect.poll(() => page.locator('[data-titlebar-density]').first()
          .getAttribute('data-rightbar-collapsed')).toBe('true')
        await expect.poll(() => actions.isVisible()).toBe(true)
      }
    }
    await page.close()
  }, 120_000)

  it('holds the same panel and application targets steady while Git expands in both desktop layouts', async () => {
    const page = await browser.newPage({ viewport: { width: 1320, height: 850 }, locale: 'en-US' })
    await page.addInitScript(() => {
      const status = {
        refName: 'feature/toolbar-motion-and-long-branch-name', isRepo: true, isDefaultRef: true,
        hasWorkingTreeChanges: false, hasUpstream: true, hasPrimaryRemote: true,
        aheadCount: 1, behindCount: 0, workingTree: { files: [], insertions: 0, deletions: 0 }, pr: null,
      }
      document.addEventListener('DOMContentLoaded', () => { document.documentElement.dataset.platform = 'darwin' }, { once: true })
      Object.assign(window, {
        dshDesktop: { keyboard: { subscribe: () => () => {} } },
        shell: {
          windowAction: () => {},
          gitStatus: async () => status,
          gitFetchForStatus: async () => status,
          gitReadPullRequest: async () => ({ ok: true, pr: null }),
          gitBranchList: async () => ({ ok: true, branches: [{ name: status.refName, isCurrent: true, isRemote: false }] }),
        },
      })
    })
    await openConversation(page)
    const branch = page.locator('[data-git-part="branch"]')
    const controls = page.locator('[data-dsh-header] [data-open-target="directory"], [data-session-panel-toggle], [data-panel-toggle]')
    const positions = () => controls.evaluateAll(nodes => nodes.map(node => Math.round(node.getBoundingClientRect().x)))
    interface RectSnapshot {
      readonly x: number
      readonly y: number
      readonly width: number
      readonly height: number
    }
    interface LayoutParitySnapshot {
      readonly topbarHeight: number
      readonly search: RectSnapshot
      readonly toggle: RectSnapshot
      readonly scrollport: RectSnapshot
      readonly sidebarLeft: number
      readonly sidebarWidth: number
      readonly dockTop: number
      readonly dockHeight: number
      readonly trailingX: number[]
    }
    const readBox = async (locator: ReturnType<Page['locator']>): Promise<RectSnapshot> => {
      const box = await locator.first().boundingBox()
      if (!box) throw new Error('Expected visible element boundingBox')
      return { x: box.x, y: box.y, width: box.width, height: box.height }
    }
    const assertRectClose = (actual: RectSnapshot, expected: RectSnapshot, label: string) => {
      expect(Math.abs(actual.x - expected.x), `${label}.x`).toBeLessThanOrEqual(0.5)
      expect(Math.abs(actual.y - expected.y), `${label}.y`).toBeLessThanOrEqual(0.5)
      expect(Math.abs(actual.width - expected.width), `${label}.width`).toBeLessThanOrEqual(0.5)
      expect(Math.abs(actual.height - expected.height), `${label}.height`).toBeLessThanOrEqual(0.5)
    }
    let classicParity: LayoutParitySnapshot | null = null
    for (const mode of ['classic', 'tabs'] as const) {
      if (mode === 'tabs') {
        await page.locator('[data-dsh-shell-mode-toggle]').click()
        await page.locator('[data-desktop-trailing-bar]').waitFor()
        await page.locator('[data-dsh-session-tab][data-active="true"]:not([data-entering])').waitFor()
      }
      await branch.waitFor({ timeout: 8000 })
      await page.mouse.move(600, 320)
      await expect.poll(positions).toHaveLength(4)
      const leading = page.locator('[data-dsh-sidebar-search]:visible, [data-dsh-sidebar-toggle]:visible, [data-dsh-session-tab-new]:visible')
      const centers = await leading.evaluateAll(buttons => buttons.map(button => {
        const box = button.getBoundingClientRect()
        return box.top + box.height / 2
      }))
      expect(centers).toHaveLength(mode === 'classic' ? 2 : 3)
      expect(Math.max(...centers) - Math.min(...centers)).toBeLessThanOrEqual(1)
      expect(await page.locator('[data-dsh-sidebar-new]:visible').count(), `${mode} hides standalone sidebar new-session button`).toBe(0)
      await expect.poll(() => branch.evaluate(el => el.clientWidth)).toBeLessThan(66)
      const before = await positions()

      const topStripLocator = mode === 'tabs'
        ? page.locator('[data-desktop-topbar]')
        : page.locator('[data-dsh-sidebar-top-strip="true"]')
      const topStripBox = await readBox(topStripLocator)
      const sidebarBox = await readBox(page.locator('[data-dsh-frame-region="sidebar"]'))
      const dockBox = await readBox(page.locator('[data-dsh-sidebar-dock="true"]'))
      expect(await page.locator('[data-dsh-sidebar-new]:visible').count(), `${mode} hides standalone sidebar new-session button`).toBe(0)
      const currentParity: LayoutParitySnapshot = {
        topbarHeight: topStripBox.height,
        search: await readBox(page.locator('[data-dsh-sidebar-search]:visible')),
        toggle: await readBox(page.locator('[data-dsh-sidebar-toggle]:visible')),
        scrollport: await readBox(page.locator('[data-sidebar-scrollport]:visible')),
        sidebarLeft: sidebarBox.x,
        sidebarWidth: sidebarBox.width,
        dockTop: dockBox.y,
        dockHeight: dockBox.height,
        trailingX: before,
      }
      expect(Math.abs(currentParity.topbarHeight - 40), `${mode} topbar height`).toBeLessThanOrEqual(0.5)
      expect(Math.abs(currentParity.search.width - 28), `${mode} search width`).toBeLessThanOrEqual(0.5)
      expect(Math.abs(currentParity.search.height - 28), `${mode} search height`).toBeLessThanOrEqual(0.5)
      expect(Math.abs(currentParity.toggle.width - 28), `${mode} toggle width`).toBeLessThanOrEqual(0.5)
      expect(Math.abs(currentParity.toggle.height - 28), `${mode} toggle height`).toBeLessThanOrEqual(0.5)
      expect(currentParity.scrollport.y, `${mode} scrollport clears 40px top strip`).toBeGreaterThanOrEqual(39.5)

      if (classicParity === null) {
        classicParity = currentParity
      } else {
        expect(Math.abs(currentParity.topbarHeight - classicParity.topbarHeight), 'topbarHeight delta').toBeLessThanOrEqual(0.5)
        assertRectClose(currentParity.search, classicParity.search, 'search')
        assertRectClose(currentParity.toggle, classicParity.toggle, 'toggle')
        assertRectClose(currentParity.scrollport, classicParity.scrollport, 'scrollport')
        expect(Math.abs(currentParity.sidebarLeft - classicParity.sidebarLeft), 'sidebarLeft delta').toBeLessThanOrEqual(0.5)
        expect(Math.abs(currentParity.sidebarWidth - classicParity.sidebarWidth), 'sidebarWidth delta').toBeLessThanOrEqual(0.5)
        expect(Math.abs(currentParity.dockTop - classicParity.dockTop), 'dockTop delta').toBeLessThanOrEqual(0.5)
        expect(Math.abs(currentParity.dockHeight - classicParity.dockHeight), 'dockHeight delta').toBeLessThanOrEqual(0.5)
        expect(currentParity.trailingX).toEqual(classicParity.trailingX)
      }

      const opener = page.locator('[data-dsh-header] [data-open-target="directory"]')
      const openerIcon = opener.locator('button:not([aria-haspopup="menu"]) [data-icon]')
      await expect.poll(() => openerIcon.getAttribute('data-icon')).toBe('dsw-icon-folder-open-outline-medium')
      await expect.poll(() => opener.getAttribute('data-size')).toBe('titlebar')
      expect(await openerIcon.evaluate(icon => ({ width: icon.getBoundingClientRect().width, height: icon.getBoundingClientRect().height })))
        .toEqual({ width: 16, height: 16 })

      const topStripSymmetry = await topStripLocator.first().evaluate(strip => {
        const sRect = strip.getBoundingClientRect()
        const sStyle = getComputedStyle(strip)
        const padTop = Number.parseFloat(sStyle.paddingTop) || 0
        const padBottom = Number.parseFloat(sStyle.paddingBottom) || 0
        const innerMid = (sRect.top + padTop + sRect.bottom - padBottom) / 2
        const buttons = [...strip.querySelectorAll<HTMLElement>('[data-dsh-sidebar-search], [data-dsh-sidebar-toggle]')]
          .filter(el => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden')
        const offsets = buttons.map(el => {
          const b = el.getBoundingClientRect()
          return Math.abs((b.top + b.bottom) / 2 - innerMid)
        })
        return { count: buttons.length, maxOffset: offsets.length ? Math.max(...offsets) : Infinity }
      })
      expect(topStripSymmetry.count, `${mode} top strip button count`).toBe(2)
      expect(topStripSymmetry.maxOffset, `${mode} top strip vertical symmetry`).toBeLessThanOrEqual(0.5)

      const headerLocator = mode === 'tabs'
        ? page.locator('[data-dsh-header][data-desktop-single-header="true"]').first()
        : page.locator('[data-dsh-header]').first()
      const headerSymmetry = await headerLocator.evaluate((header, isTabs) => {
        const hRect = header.getBoundingClientRect()
        const hStyle = getComputedStyle(header)
        const borderTop = Number.parseFloat(hStyle.borderTopWidth) || 0
        const borderBottom = Number.parseFloat(hStyle.borderBottomWidth) || 0
        const innerMid = (hRect.top + borderTop + hRect.bottom - borderBottom) / 2
        const items = [...header.querySelectorAll<HTMLElement>('[data-open-target="directory"], [data-git-toolbar], [data-session-panel-toggle], [data-panel-toggle], [role="tab"]')]
          .filter(el => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden')
        const metrics = items.map(el => {
          const box = el.getBoundingClientRect()
          return { height: box.height, offset: Math.abs((box.top + box.bottom) / 2 - innerMid), mid: (box.top + box.bottom) / 2 }
        })
        return {
          isTabs,
          borderTop,
          borderBottom,
          count: metrics.length,
          heights: metrics.map(m => m.height),
          maxOffset: metrics.length ? Math.max(...metrics.map(m => m.offset)) : Infinity,
          spread: metrics.length >= 2 ? Math.max(...metrics.map(m => m.mid)) - Math.min(...metrics.map(m => m.mid)) : 0,
        }
      }, mode === 'tabs')
      expect(headerSymmetry.count, `${mode} header controls`).toBeGreaterThanOrEqual(mode === 'tabs' ? 4 : 2)
      expect(headerSymmetry.spread, `${mode} header vertical alignment spread`).toBeLessThanOrEqual(1)
      if (mode === 'tabs') {
        expect(headerSymmetry.borderTop).toBe(0)
        expect(headerSymmetry.borderBottom).toBe(0)
        for (const h of headerSymmetry.heights) expect(Math.abs(h - 30)).toBeLessThanOrEqual(0.5)
        expect(headerSymmetry.maxOffset).toBeLessThanOrEqual(0.5)
      }
      if (process.env.DSH_UI_REVIEW_OUTPUT !== undefined) {
        await page.screenshot({ path: process.env.DSH_UI_REVIEW_OUTPUT + '-' + mode + '.png', animations: 'disabled' })
      }
      await branch.hover()
      await expect.poll(() => branch.evaluate(el => el.clientWidth)).toBeGreaterThan(100)
      const gitAction = page.locator('[data-git-part="action"]')
      await gitAction.locator('button[aria-haspopup="menu"]').hover()
      await expect.poll(() => gitAction.evaluate(node => node.clientWidth)).toBeGreaterThan(85)
      await page.emulateMedia({ colorScheme: 'dark' })
      await page.locator('body[data-ds-dark-theme]').waitFor()
      expect(await positions()).toEqual(before)
      if (process.env.DSH_UI_REVIEW_OUTPUT !== undefined) {
        await page.screenshot({ path: process.env.DSH_UI_REVIEW_OUTPUT + '-' + mode + '-dark.png', animations: 'disabled' })
      }
      await page.emulateMedia({ colorScheme: 'light' })
      await page.locator('body:not([data-ds-dark-theme])').waitFor()
    }
    await page.locator('[data-panel-toggle="rightbar"]').click()
    await page.setViewportSize({ width: 1060, height: 820 })
    const more = page.locator('[data-desktop-header-overflow-btn]')
    await more.click({ timeout: 6000 })
    await branch.waitFor()
    const opener = page.locator('[data-desktop-header-overflow-menu] [data-open-target]')
    await expect.poll(async () => (await opener.boundingBox())?.width).toBeGreaterThan(220)
    await branch.click()
    await page.getByRole('searchbox', { name: 'Search branches…' }).waitFor()
    await page.keyboard.press('Escape')
    await expect.poll(() => branch.getAttribute('aria-expanded')).toBe('false')
    expect(await more.getAttribute('aria-expanded')).toBe('true')
    await page.keyboard.press('Escape')
    await expect.poll(() => more.getAttribute('aria-expanded')).toBe('false')
  }, 60_000)
})
