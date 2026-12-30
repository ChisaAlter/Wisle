// Hold the real prompt request so a fast Host cannot mask a delayed echo,
// a read-only editor, or a late receipt clearing the following draft.
import { fileURLToPath } from 'node:url'
import type { Browser, Route } from 'playwright'
import { chromium } from 'playwright'
import { afterEach, describe, expect, it, onTestFailed } from 'vitest'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { launchWebScaffold, watchConsole, webSnapshotMode, type WebScaffold } from './scaffold.ts'
import { connectFreshWorkspace, newEnglishPage, saveFailureShot } from './support.ts'

const FIXTURE = fileURLToPath(new URL('../../../snapshots/web/live-interactions/session.v3.jsonl', import.meta.url))
const MODE = webSnapshotMode()

const HELD = 'A message with a slow request'
const FOLLOW_UP = 'Typed while the first request is pending'

describe('web e2e: prompt admission', () => {
  let scaffold: WebScaffold | undefined
  let browser: Browser | undefined

  afterEach(async () => {
    const failures: unknown[] = []
    await browser?.close().catch((error: unknown) => failures.push(error))
    browser = undefined
    const closing = scaffold
    scaffold = undefined
    await closing?.close().catch((error: unknown) => failures.push(error))
    if (failures.length === 1) throw failures[0]
    if (failures.length > 1) throw new AggregateError(failures, 'prompt-admission teardown failed')
  })

  it.skipIf(MODE === 'record')('shows the message immediately and keeps the following draft through Host acceptance', async () => {
    const sessionEvents: SessionEvent[] = []
    scaffold = await launchWebScaffold({ replayFixture: FIXTURE, compareReplaySession: false })
    const host = scaffold
    host.ctx.on('session/event', (_session, event: SessionEvent) => { sessionEvents.push(event) })
    const userMessages = (): number => sessionEvents
      .filter(event => event.type === 'user/message' && event.data.source.kind === 'user').length
    browser = await chromium.launch()
    const page = await newEnglishPage(browser)
    const tripwire = watchConsole(page)
    await page.goto(host.authenticatedUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    await connectFreshWorkspace(page, host.workspaceCwd)
    onTestFailed(() => saveFailureShot(page, 'web-e2e-prompt-admission'))
    const input = page.locator('[data-composer-input]').first()

    const held = Promise.withResolvers<Route>()
    await page.route('**/api/session/prompt', (route) => { held.resolve(route) }, { times: 1 })
    await input.fill(HELD)
    await input.press('Enter')
    const prompt = await held.promise
    const echo = page.locator('[data-submission-echo]', { hasText: HELD })
    await echo.waitFor({ state: 'visible' })
    expect(await input.getAttribute('contenteditable')).toBe('true')
    expect(await input.textContent()).toBe('')
    expect(await page.getByRole('button', { name: 'Sending message', exact: true }).count()).toBe(0)
    expect(await page.locator('[data-submission-echo]').count()).toBe(1)
    await page.keyboard.type(FOLLOW_UP)
    await expect.poll(() => input.textContent()).toBe(FOLLOW_UP)
    expect(userMessages()).toBe(0)

    const settled = host.whenTurnSettled()
    await prompt.continue()
    await settled
    const message = page.locator('[data-chat-flow-kind="user"]', { hasText: HELD })
    await message.waitFor()
    expect(await echo.count()).toBe(0)
    expect(await message.count()).toBe(1)
    expect(await input.textContent()).toBe(FOLLOW_UP)
    expect(await input.getAttribute('contenteditable')).toBe('true')
    expect(userMessages()).toBe(1)

    // Exercise the button with the same pending draft. Refusal retracts only
    // this local message and restores it without touching the previous one.
    const rejected = Promise.withResolvers<Route>()
    await page.route('**/api/session/prompt', (route) => { rejected.resolve(route) }, { times: 1 })
    await page.getByRole('button', { name: 'Send message', exact: true }).click()
    const next = await rejected.promise
    const nextEcho = page.locator('[data-submission-echo]', { hasText: FOLLOW_UP })
    await nextEcho.waitFor()
    expect(await input.textContent()).toBe('')
    expect(await input.getAttribute('contenteditable')).toBe('true')
    expect(await page.locator('[data-composer-primary][aria-busy="true"]').count()).toBe(0)
    const request = next.request().postDataJSON() as { rpcId: string }
    await next.fulfill({
      status: 200,
      json: {
        type: 'server-response', rpcId: request.rpcId,
        result: {
          ok: false,
          error: { code: 'session/agent-busy', message: 'Message refused', details: { reason: 'busy' } },
        },
      },
    })
    await page.getByRole('alert').filter({ hasText: 'Message refused' }).waitFor()
    await expect.poll(() => input.textContent()).toBe(FOLLOW_UP)
    expect(await nextEcho.count()).toBe(0)
    expect(await message.count()).toBe(1)
    expect(userMessages()).toBe(1)
    expect(tripwire.pageErrors).toEqual([])
  })
})
