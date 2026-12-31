import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { expect, it, onTestFinished } from 'vitest'
import { launchWebScaffold, watchConsole } from './scaffold.ts'
import { connectFreshWorkspace, newEnglishPage } from './support.ts'

it('grows a narrowed draft again and keeps image removal and question submission clickable', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-composer-targets-'))
  onTestFinished(() => rm(home, { recursive: true, force: true }))
  await writeFile(join(home, 'settings.yaml'), 'ui-conversation:\n  composerResize: true\n')
  const scaffold = await launchWebScaffold({ harnessHome: home })
  onTestFinished(() => scaffold.close())
  const browser = await chromium.launch()
  onTestFinished(() => browser.close())
  const page = await newEnglishPage(browser)
  const tripwire = watchConsole(page)
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto(scaffold.authenticatedUrl)
  await connectFreshWorkspace(page, scaffold.workspaceCwd)
  const card = page.locator('[data-composer-card]:visible').first()
  const resize = async (edge: 'left' | 'right', target: number) => {
    const handle = card.locator(`[data-composer-resize-edge="${edge}"]`)
    const { x, y, width, height } = (await handle.boundingBox())!
    const distance = (target - (await card.boundingBox())!.width) / 2
    await page.mouse.move(x + width / 2, y + height / 2)
    await page.mouse.down()
    await page.mouse.move(x + width / 2 + (edge === 'left' ? -distance : distance), y + height / 2, { steps: 8 })
    await page.mouse.up()
    await expect.poll(async () => (await card.boundingBox())?.width).toBeCloseTo(target, 0)
  }
  await resize('left', 280)
  await resize('right', 748)
  await resize('right', 320)

  const image = fileURLToPath(new URL('../../../snapshots/session/read-image/workspace/red.png', import.meta.url))
  await page.locator('input[type=file]').first().setInputFiles(Array<string>(5).fill(image))
  const remove = card.locator('[data-image-remove]')
  await expect.poll(() => remove.count()).toBe(5)
  const right = card.getByRole('button', { name: 'Scroll attachments right' })
  const left = card.getByRole('button', { name: 'Scroll attachments left' })
  await remove.first().hover()
  const first = (await remove.first().boundingBox())!
  expect((await right.boundingBox())!.y).toBeGreaterThan(first.y + first.height)
  await right.click()
  await right.waitFor({ state: 'hidden' })
  expect((await left.boundingBox())!.y).toBeGreaterThan(first.y + first.height)
  await left.click()
  await left.waitFor({ state: 'hidden' })
  const fourth = remove.nth(3)
  await fourth.hover()
  const target = (await fourth.boundingBox())!
  expect(target.width).toBe(24)
  expect(target.height).toBe(24)
  await fourth.click({ position: { x: 23, y: 23 } })
  await expect.poll(() => remove.count()).toBe(4)
  await remove.first().click({ position: { x: 1, y: 12 } })
  await expect.poll(() => remove.count()).toBe(3)
  await resize('right', 280)

  const controller = new AbortController()
  const result = scaffold.ctx.userQuestions.ask({
    agent: scaffold.ctx.agents.list()[0]!, signal: controller.signal, questions: [{
      id: 'archive', question: 'How should the release be archived?',
      options: [{ label: 'Group by project' }, { label: 'Combine files' }],
    }],
  })
  onTestFinished(async () => { controller.abort(); await Promise.allSettled([result]) })
  const question = page.locator('[data-question-key] section')
  await question.getByRole('radio', { name: 'Combine files' }).click()
  const submit = question.getByRole('button', { name: 'Submit', exact: true })
  const submitBox = (await submit.boundingBox())!
  const questionBox = (await question.boundingBox())!
  expect(questionBox.width).toBeCloseTo(248, 0)
  expect(submitBox.x + submitBox.width).toBeLessThan(questionBox.x + questionBox.width)
  await submit.click({ position: { x: submitBox.width - 1, y: submitBox.height / 2 } })
  expect(await result).toEqual({ answers: [{ id: 'archive', selected: ['Combine files'] }] })
  expect(tripwire.pageErrors).toEqual([])
}, 60_000)

it('keeps queued controls reachable while a sent message is being edited', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-queue-edit-'))
  onTestFinished(() => rm(home, { recursive: true, force: true }))
  const readyFile = join(home, '.ready')
  const replayOverride = join(home, 'hold.json')
  await writeFile(replayOverride, JSON.stringify([{ kind: 'hang', readyFile }]))
  const scaffold = await launchWebScaffold({
    harnessHome: home, replayOverride, compareReplaySession: false,
    replayFixture: fileURLToPath(new URL('../../../snapshots/web/live-interactions/session.v3.jsonl', import.meta.url)),
  })
  onTestFinished(() => scaffold.close())
  const browser = await chromium.launch()
  onTestFinished(() => browser.close())
  const page = await newEnglishPage(browser)
  const tripwire = watchConsole(page)
  await page.goto(scaffold.authenticatedUrl)
  await connectFreshWorkspace(page, scaffold.workspaceCwd)
  const input = page.locator('[data-composer-input]').first()
  await input.fill('Summarize the release.')
  await input.press('Enter')
  await expect.poll(() => existsSync(readyFile), { timeout: 15_000 }).toBe(true)
  for (const text of ['Include risks.', 'List owners.']) {
    await input.fill(text)
    await input.press('Enter')
  }
  const header = page.getByRole('button', { name: '2 queued messages' })
  await header.waitFor()
  await page.getByRole('button', { name: 'Stop generating' }).click()
  await header.click()
  await page.locator('[data-clock="start"] [data-action-controls] button').last().click()
  const editing = page.locator('[data-edit-session]')
  await editing.waitFor()
  const remove = page.getByRole('button', { name: 'Remove queued message' })
  await remove.last().click({ timeout: 5_000 })
  await expect.poll(() => remove.count()).toBe(1)
  expect(await editing.isVisible()).toBe(true)
  await page.getByRole('button', { name: 'Cancel re-edit' }).click()
  await editing.waitFor({ state: 'hidden' })
  expect(tripwire.pageErrors).toEqual([])
}, 60_000)
