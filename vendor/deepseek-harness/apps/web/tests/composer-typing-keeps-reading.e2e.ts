// Desktop fork (composer editor): typing never scrolls a reader-scrolled
// transcript. The composer seat renders inside the conversation scroller but
// below its box, so Lexical's ancestor scroll-into-view used to pull the
// transcript down on every keystroke. The draft's own scrollport still keeps
// the caret visible once the draft outgrows it.
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Browser, Locator, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import { createMessage, createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import { launchWebScaffold, watchConsole, type WebScaffold } from './scaffold.ts'
import { connectFreshWorkspace, newEnglishPage, saveFailureShot, writeComposerDraft } from './support.ts'

const SCROLLER = '[data-conversation-scroll]'
const BODY = 'Event sourcing stores every change as an immutable event. '.repeat(30)

function transcriptTop(page: Page): Promise<number> {
  return page.evaluate(selector => Math.round(document.querySelector(selector)!.scrollTop), SCROLLER)
}

describe('desktop fork: typing keeps the reader position', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>

  beforeAll(async () => {
    scaffold = await launchWebScaffold()
    browser = await chromium.launch()
    page = await newEnglishPage(browser)
    await page.setViewportSize({ width: 1400, height: 900 })
    tripwire = watchConsole(page)
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    await connectFreshWorkspace(page, scaffold.workspaceCwd)
    const agent = scaffold.ctx.agents.list()[0]
    if (agent === undefined) throw new Error('workspace did not create an Agent')
    for (let turn = 1; turn <= 12; turn++) {
      agent.session.append('turn/start', { turn })
      agent.session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: `Question ${turn}` }], source: { kind: 'user' },
      }), { surfaceOp: 'append' })
      agent.session.append('step/start', { turn, step: 1 })
      agent.session.append('assistant/message', {
        stream: [], turn, step: 1,
        message: createMessage({
          role: 'assistant', content: [{ type: 'text', text: `Answer ${turn}. ${BODY}` }],
          source: { kind: 'model', provider: 'fixture', model: 'fixture' },
        }),
      }, { surfaceOp: 'append' })
      agent.session.append('step/end', { turn, step: 1 })
      agent.session.append('turn/end', { turn, reason: { kind: 'completed' } })
    }
    await scaffold.ctx.sessions.flush(agent.session)
    await page.getByText('Answer 12.').waitFor({ timeout: 30_000 })
  }, 180_000)

  afterAll(async () => {
    await browser?.close()
    await scaffold?.close()
  })

  it('keeps the input card at the same bottom gap when scrolling collapses it', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-collapsed-composer-bottom-gap'))
    const host = page.locator('[data-conversation-scroll]')
    const seat = page.locator('[data-composer-seat]')
    const card = seat.locator('[data-composer-card]')
    const collapsedCard = seat.locator('[data-composer-card][data-composer-collapsed]')
    const dock = seat.locator('[data-composer-dock]')
    const measure = () => card.evaluate(async (element) => {
      // Reopening can replace an in-flight transition. Wait for its successor
      // and a frame with no active transitions before reading the bottom gap.
      const deadline = performance.now() + 5_000
      for (;;) {
        await new Promise<void>(resolve => requestAnimationFrame(() => { resolve() }))
        const active = element.getAnimations().some(animation => animation.pending || animation.playState === 'running')
        if (!active) break
        if (performance.now() > deadline) throw new Error('composer card did not settle')
      }
      const seat = element.closest('[data-composer-seat]')!
      const box = element.getBoundingClientRect()
      return { gap: seat.getBoundingClientRect().bottom - box.bottom, height: box.height }
    })

    await host.evaluate((element) => { element.scrollTop = element.scrollHeight })
    await collapsedCard.waitFor({ state: 'detached' })
    await dock.waitFor({ state: 'visible' })
    const expanded = await measure()

    await page.mouse.move(700, 300)
    await page.mouse.wheel(0, -650)
    await collapsedCard.waitFor({ state: 'visible' })
    await dock.waitFor({ state: 'visible' })
    const collapsed = await measure()
    expect(collapsed.height).toBeLessThan(expanded.height)
    expect(collapsed.gap).toBeCloseTo(expanded.gap, 1)

    await page.getByRole('button', { name: 'Back to bottom', exact: true }).click()
    await collapsedCard.waitFor({ state: 'detached' })
    await dock.waitFor({ state: 'visible' })
    expect((await measure()).gap).toBeCloseTo(expanded.gap, 1)
    expect(tripwire.pageErrors).toEqual([])
  }, 60_000)

  it('types, grows, and overflows the draft without moving the transcript', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-fork-composer-typing-reading'))
    await page.mouse.move(700, 300)
    for (let i = 0; i < 10; i++) {
      await page.mouse.wheel(0, -400)
      await page.waitForTimeout(50)
    }
    // Let wheel momentum settle before taking the reader position.
    let reading = -1
    await expect.poll(async () => {
      const top = await transcriptTop(page)
      const settled = top === reading
      reading = top
      return settled
    }, { timeout: 5_000, interval: 300 }).toBe(true)
    const max = await page.evaluate((selector) => {
      const el = document.querySelector(selector)!
      return el.scrollHeight - el.clientHeight
    }, SCROLLER)
    expect(reading).toBeLessThan(max - 500)

    await page.locator('[data-composer-input]').first().click()
    await page.keyboard.type('hello')
    await page.waitForTimeout(300)
    expect(await transcriptTop(page), 'one typed line').toBe(reading)

    await page.keyboard.press('Backspace')
    await expect.poll(() => page.locator('[data-composer-input]').first().innerText()).toBe('hell')
    await page.waitForTimeout(300)
    expect(await transcriptTop(page), 'Backspace in one line').toBe(reading)

    for (let offset = 0; offset < 4; offset++) await page.keyboard.press('ArrowLeft')
    await page.waitForTimeout(300)
    await page.keyboard.press('Delete')
    await expect.poll(() => page.locator('[data-composer-input]').first().innerText()).toBe('ell')
    await page.waitForTimeout(300)
    expect(await transcriptTop(page), 'Delete in one line').toBe(reading)
    for (let offset = 0; offset < 3; offset++) await page.keyboard.press('ArrowRight')
    await page.waitForTimeout(300)

    for (let line = 0; line < 3; line++) {
      await page.keyboard.press('Shift+Enter')
      await page.keyboard.type(`line ${line}`)
    }
    await page.waitForTimeout(300)
    expect(await transcriptTop(page), 'draft grew to four lines').toBe(reading)

    for (let line = 0; line < 30; line++) {
      await page.keyboard.press('Shift+Enter')
      await page.keyboard.type(`overflow ${line}`)
    }
    await page.waitForTimeout(300)
    expect(await transcriptTop(page), 'draft outgrew its scrollport').toBe(reading)
    const caret = await page.evaluate(() => {
      const scrollport = document.querySelector('[data-input-scroll]')!
      const box = scrollport.getBoundingClientRect()
      const range = getSelection()!.getRangeAt(0).getBoundingClientRect()
      return { inside: range.top >= box.top - 1 && range.bottom <= box.bottom + 1, scrolled: scrollport.scrollTop > 0 }
    })
    expect(caret, 'caret stays visible in the draft scrollport').toEqual({ inside: true, scrolled: true })

    await page.keyboard.press('Backspace')
    await expect.poll(() => page.locator('[data-composer-input]').first().innerText()).toBe([
      'ell', 'line 0', 'line 1', 'line 2',
      ...Array.from({ length: 29 }, (_, line) => `overflow ${line}`), 'overflow 2',
    ].join('\n'))
    await page.waitForTimeout(300)
    expect(await transcriptTop(page), 'Backspace inside an overflowing draft').toBe(reading)

    await page.keyboard.press('Home')
    await page.waitForTimeout(300)
    await page.keyboard.press('Backspace')
    await expect.poll(() => page.locator('[data-composer-input]').first().innerText()).toBe([
      'ell', 'line 0', 'line 1', 'line 2',
      ...Array.from({ length: 28 }, (_, line) => `overflow ${line}`), 'overflow 28overflow 2',
    ].join('\n'))
    await page.waitForTimeout(300)
    expect(await transcriptTop(page), 'Backspace removed a line break').toBe(reading)

    const heightBefore = await page.locator('[data-input-scroll]').first().evaluate(el => el.clientHeight)
    await page.locator('[data-composer-input]').first().evaluate((root) => {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
      const text = walker.nextNode()!
      let tail = text
      for (let next = walker.nextNode(); next !== null; next = walker.nextNode()) tail = next
      getSelection()!.setBaseAndExtent(text, 3, tail, tail.textContent!.length)
    })
    await page.waitForTimeout(300)
    await page.keyboard.press('Backspace')
    await expect.poll(() => page.locator('[data-composer-input]').first().innerText()).toBe('ell')
    await page.waitForTimeout(300)
    expect(await page.locator('[data-input-scroll]').first().evaluate(el => el.clientHeight)).toBeLessThan(heightBefore)
    expect(await transcriptTop(page), 'deleting lines shrank the draft below its cap').toBe(reading)

    // Keys that change neither the text nor the caret still commit an editor
    // update: an emptied draft must not scroll the transcript on each press.
    for (let index = 0; index < 3; index++) await page.keyboard.press('Backspace')
    await expect.poll(() => page.locator('[data-composer-input]').first().innerText()).toMatch(/^\n?$/)
    for (const key of ['Backspace', 'Backspace', 'Backspace', 'Delete', 'ArrowUp', 'ArrowDown', 'Backspace']) await page.keyboard.press(key)
    await page.waitForTimeout(300)
    expect(await transcriptTop(page), 'keys in an empty draft').toBe(reading)
    expect(tripwire.pageErrors).toEqual([])
  }, 120_000)
})

const RIVER_PARTS = [
  '清晨，沿河的石板路还留着昨晚的雨水。河面渐渐亮起来，第一班渡船从对岸缓缓靠近。桥上有人停下来拍照，远处传来开门的声音。',
  '两岸的柳树在风里轻轻摇动，小船经过时，水面上荡起一圈圈波纹。靠近码头的几间店铺已经开门。',
  '沿堤岸往北走，大约十分钟就能看见白色的灯塔。石阶从路旁一直延伸到水边。几只水鸟落在浅滩上。',
]

function riverParagraphs(count: number, offset = 0): string[] {
  return Array.from({ length: count }, (_, index) => {
    const n = offset + index + 1
    return `第${n}段　${RIVER_PARTS[(n - 1) % RIVER_PARTS.length]}`
  })
}

interface StreamPlan {
  readonly chunks: readonly string[]
  readonly gates: readonly Promise<void>[]
}

const STREAM_PROVIDER = 'reading-anchor-e2e-test'
const STREAM_MODEL = 'reading-anchor-e2e-model'

class ReadingStreamAdapter extends LlmAdapter {
  private readonly plans: StreamPlan[] = []

  override async listModels(provider: string) { return [{ provider, id: STREAM_MODEL, name: STREAM_MODEL }] }

  enqueue(plan: StreamPlan): void { this.plans.push(plan) }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const aux = options.purpose !== undefined
    const plan = aux ? undefined : this.plans.shift()
    const chunks = plan?.chunks ?? ['River follow-up reply. ' + 'Calm water and steady bank notes. '.repeat(12)]
    const gates = aux ? [] : (plan?.gates ?? [])
    const signal = options.signal
    const aborted = new Promise<void>((resolve) => {
      signal?.addEventListener('abort', () => { resolve() }, { once: true })
    })
    yield { type: 'block-start', index: 0, blockType: 'text' }
    let text = ''
    for (let index = 0; index < chunks.length; index++) {
      const gate = gates[index]
      if (gate !== undefined) {
        await Promise.race([gate, aborted])
        if (signal?.aborted === true) return
      }
      const delta = index === 0 ? chunks[index]! : `\n\n${chunks[index]}`
      text += delta
      yield { type: 'text-delta', index: 0, text: delta }
    }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((res) => { resolve = res })
  return { promise, resolve }
}

async function waitUntil<T>(
  read: () => Promise<T>,
  accept: (value: T) => boolean,
  timeoutMs = 8_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let last = await read()
  while (!accept(last)) {
    if (Date.now() > deadline) throw new Error(`condition not met in ${timeoutMs}ms; last=${JSON.stringify(last)}`)
    await new Promise(resolve => setTimeout(resolve, 200))
    last = await read()
  }
  return last
}

type RiverAgent = ReturnType<WebScaffold['ctx']['agents']['list']>[number]

async function seedRiverSession(agent: RiverAgent): Promise<void> {
  const filler = 'Riverbank notes and steady background text for scrolling distance. '.repeat(24)
  for (let turn = 1; turn <= 5; turn++) {
    agent.session.append('turn/start', { turn })
    agent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: `River question ${turn}` }], source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    agent.session.append('step/start', { turn, step: 1 })
    const body = turn === 5 ? riverParagraphs(23).join('\n\n') : `${turn}. ${filler}`
    agent.session.append('assistant/message', {
      stream: [], turn, step: 1,
      message: createMessage({
        role: 'assistant', content: [{ type: 'text', text: body }],
        source: { kind: 'model', provider: 'fixture', model: 'fixture' },
      }),
    }, { surfaceOp: 'append' })
    agent.session.append('step/end', { turn, step: 1 })
    agent.session.append('turn/end', { turn, reason: { kind: 'completed' } })
  }
}

function visibleRiverCount(page: Page): Promise<number> {
  return page.evaluate(() => {
    const root = document.querySelector('[data-chat-resident-active]') ?? document
    return [...root.querySelectorAll<HTMLElement>('[data-chat-flow-key] p')]
      .filter(el => /^第\d+段/.test(el.textContent ?? '') && el.getBoundingClientRect().height > 0).length
  })
}

function readRiverFrame(page: Page, targetIndex = 5) {
  return page.evaluate((index) => {
    const root = document.querySelector('[data-chat-resident-active]') ?? document
    const ps = [...root.querySelectorAll<HTMLElement>('[data-chat-flow-key] p')]
      .filter(el => /^第\d+段/.test(el.textContent ?? '') && el.getBoundingClientRect().height > 0)
    const scroller = document.querySelector<HTMLElement>('[data-conversation-scroll]')!
    const target = ps[index]
    const firstIndex = ps.findIndex(el => el.getBoundingClientRect().bottom > scroller.getBoundingClientRect().top)
    const firstRow = ps[firstIndex]?.closest('[data-chat-flow-key]')
    const flow = scroller.querySelector('[data-chat-flow]')
    const rect = scroller.getBoundingClientRect()
    return {
      targetY: target === undefined ? null : target.getBoundingClientRect().top - rect.top,
      first: firstIndex + 1,
      width: flow?.getBoundingClientRect().width ?? 0,
      top: scroller.scrollTop,
      floor: scroller.scrollHeight - scroller.clientHeight,
      inlineAnchor: scroller.style.overflowAnchor,
      following: root.querySelector('[data-chat-following-tail]') !== null,
      rowKey: firstRow instanceof HTMLElement ? firstRow.dataset.chatFlowKey ?? '' : '',
      riverCount: ps.length,
    }
  }, targetIndex)
}

type RiverFrame = NonNullable<Awaited<ReturnType<typeof readRiverFrame>>>

async function frameOrThrow(page: Page, targetIndex = 5): Promise<RiverFrame & { targetY: number }> {
  const frame = await readRiverFrame(page, targetIndex)
  if (frame.targetY === null) throw new Error(`river paragraph ${targetIndex} is not mounted: ${JSON.stringify(frame)}`)
  return { ...frame, targetY: frame.targetY }
}

async function settleScrollerPosition(page: Page): Promise<void> {
  let last = -1
  let stable = 0
  await waitUntil(async () => {
    const top = await page.locator(SCROLLER).evaluate(el => el.scrollTop)
    stable = Math.abs(top - last) < 0.5 ? stable + 1 : 0
    last = top
    return stable >= 3
  }, ok => ok, 10_000)
}

async function settleTargetY(page: Page): Promise<number> {
  let last = Number.NaN
  let stable = 0
  await waitUntil(async () => {
    const frame = await frameOrThrow(page)
    stable = Math.abs(frame.targetY - last) < 0.5 ? stable + 1 : 0
    last = frame.targetY
    return stable >= 2
  }, ok => ok, 10_000)
  return last
}

async function isFollowingTail(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    const root = document.querySelector('[data-chat-resident-active]') ?? document
    return root.querySelector('[data-chat-following-tail]') !== null
  })
}

async function ensureMultilineDraft(page: Page): Promise<void> {
  const input = page.locator('[data-composer-input]:visible[contenteditable="true"]').first()
  if ((await input.count()) === 0) return
  await input.waitFor({ state: 'visible', timeout: 5_000 })
  const text = await input.innerText()
  if (!text.includes('\n')) {
    await input.click()
    await page.keyboard.type('River margin note')
    await page.keyboard.press('Shift+Enter')
    await page.keyboard.type('second line')
  }
  await page.locator('[data-composer-resize-edge="right"]').first().waitFor({ state: 'attached', timeout: 8_000 }).catch(() => {})
  await page.mouse.move(800, 345)
  await page.waitForTimeout(250)
}

async function restAtParagraphSix(page: Page): Promise<number> {
  await ensureMultilineDraft(page)
  await page.mouse.move(800, 345)
  await page.mouse.wheel(0, -700)
  await waitUntil(() => isFollowingTail(page), following => !following, 8_000)
  await settleScrollerPosition(page)
  await page.evaluate(() => {
    const root = document.querySelector('[data-chat-resident-active]') ?? document
    const ps = [...root.querySelectorAll<HTMLElement>('[data-chat-flow-key] p')]
      .filter(el => /^第\d+段/.test(el.textContent ?? '') && el.getBoundingClientRect().height > 0)
    const target = ps[5]!
    const scroller = document.querySelector<HTMLElement>('[data-conversation-scroll]')!
    const y = target.getBoundingClientRect().top - scroller.getBoundingClientRect().top
    scroller.scrollTop += y - (-7)
  })
  await waitUntil(async () => Math.abs((await frameOrThrow(page)).targetY - -7), diff => diff < 1.5, 6_000)
  await settleScrollerPosition(page)
  return (await frameOrThrow(page)).targetY
}

async function flowWidth(page: Page): Promise<number> {
  return page.evaluate(() => {
    const scroller = document.querySelector<HTMLElement>('[data-conversation-scroll]')!
    return scroller.querySelector('[data-chat-flow]')?.getBoundingClientRect().width ?? 0
  })
}

async function resizeColumnTo(page: Page, targetWidth: number): Promise<void> {
  await ensureMultilineDraft(page)
  const composerHandle = page.locator('[data-composer-resize-edge="right"]:visible').first()
  const useComposer = (await composerHandle.count()) > 0
  const handle = useComposer ? composerHandle : page.locator('[data-width-handle="right"]:visible').first()
  const effectiveTarget = useComposer ? targetWidth : Math.max(targetWidth, 680)
  await handle.waitFor({ state: 'attached', timeout: 15_000 })
  let scale = 2
  for (let attempt = 0; attempt < 6; attempt++) {
    const before = await flowWidth(page)
    if (Math.abs(before - effectiveTarget) < 8) break
    const box = (await handle.boundingBox())!
    const mouseDx = (effectiveTarget - before) / scale
    const cy = box.y + Math.min(box.height / 2, 120)
    await page.mouse.move(box.x + box.width / 2, cy)
    await page.mouse.down()
    await page.mouse.move(box.x + box.width / 2 + mouseDx, cy, { steps: 10 })
    await page.mouse.up()
    await page.waitForTimeout(400)
    const after = await flowWidth(page)
    if (Math.abs(after - before) > 2) scale = (after - before) / mouseDx
  }
  await waitUntil(async () => Math.abs((await flowWidth(page)) - effectiveTarget), diff => diff < 12, 6_000)
  await settleScrollerPosition(page)
  await page.waitForTimeout(350)
}

function sessionTreeItem(page: Page, sessionId: string): Locator {
  return page.locator(`[role="treeitem"][data-row-key="session:${sessionId}"]:visible`).first()
}

async function createBlankSession(page: Page, scaffold: WebScaffold): Promise<RiverAgent> {
  const before = new Set(scaffold.ctx.agents.list().map(agent => agent.id))
  await page.getByRole('button', { name: 'New session', exact: true }).last().click()
  await waitUntil(async () => scaffold.ctx.agents.list().find(agent => !before.has(agent.id)), agent => agent !== undefined)
  const created = scaffold.ctx.agents.list().find(agent => !before.has(agent.id))!
  await waitUntil(async () => {
    const row = sessionTreeItem(page, created.session.id)
    return (await row.count()) === 0 ? null : await row.getAttribute('aria-selected')
  }, selected => selected === 'true', 15_000)
  const input = page.locator('[data-composer-input]').first()
  await input.and(page.locator('[contenteditable="true"]')).waitFor({ timeout: 15_000 })
  await page.waitForTimeout(600)
  return created
}

async function switchToSession(page: Page, sessionId: string): Promise<void> {
  const row = sessionTreeItem(page, sessionId)
  await row.waitFor({ state: 'visible', timeout: 15_000 })
  await row.click()
  await waitUntil(() => sessionTreeItem(page, sessionId).getAttribute('aria-selected'), v => v === 'true', 15_000)
  await page.waitForTimeout(500)
}

describe('reading anchor drift: width reflow, streaming, cards, queue and session switches (composerResize)', () => {
  let home: string
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>
  let riverAgent: RiverAgent
  const adapter = new ReadingStreamAdapter()

  beforeAll(async () => {
    home = await mkdtemp(join(tmpdir(), 'dsh-reading-anchor-e2e-'))
    await writeFile(join(home, 'settings.yaml'), 'ui-conversation:\n  composerResize: true\n')
    scaffold = await launchWebScaffold({ harnessHome: home })
    scaffold.ctx.effect(() => scaffold.ctx.llm.registerAdapter([STREAM_PROVIDER], adapter), 'reading anchor stream adapter')
    await scaffold.ctx.agentDefaultModel.saveSelection({ provider: STREAM_PROVIDER, model: STREAM_MODEL })
    browser = await chromium.launch()
    page = await newEnglishPage(browser)
    await page.setViewportSize({ width: 1440, height: 900 })
    tripwire = watchConsole(page)
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    await connectFreshWorkspace(page, scaffold.workspaceCwd)
    riverAgent = scaffold.ctx.agents.list()[0]!
    await seedRiverSession(riverAgent)
    await scaffold.ctx.sessions.flush(riverAgent.session)
    await switchToSession(page, riverAgent.session.id)
    await waitUntil(() => visibleRiverCount(page), count => count > 12, 20_000)
    await page.waitForTimeout(500)
  }, 180_000)

  afterEach(async () => {
    await page.setViewportSize({ width: 1440, height: 900 }).catch(() => {})
    await resizeColumnTo(page, 720).catch(() => {})
  })

  afterAll(async () => {
    await browser?.close()
    await scaffold?.close()
    await rm(home, { recursive: true, force: true })
  })

  it('E1: holds rested paragraph 6 across static width 720->400->720 and restores anchor default at the tail', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-reading-anchor-e1-static-width'))
    await switchToSession(page, riverAgent.session.id)
    await resizeColumnTo(page, 720)
    const beforeY = await restAtParagraphSix(page)
    const rested = await frameOrThrow(page)
    expect(rested.inlineAnchor).toBe('none')
    expect(rested.following).toBe(false)

    await resizeColumnTo(page, 400)
    const narrow = await frameOrThrow(page)
    expect(Math.abs(narrow.targetY - beforeY), `narrow=${JSON.stringify(narrow)} beforeY=${beforeY}`).toBeLessThanOrEqual(1)
    expect(narrow.first).toBe(rested.first)

    await resizeColumnTo(page, 720)
    const wide = await frameOrThrow(page)
    expect(Math.abs(wide.targetY - beforeY), `wide=${JSON.stringify(wide)} beforeY=${beforeY}`).toBeLessThanOrEqual(1)
    expect(wide.first).toBe(rested.first)

    await page.getByRole('button', { name: 'Back to bottom', exact: true }).click()
    await waitUntil(async () => {
      const f = await readRiverFrame(page)
      return f.following && Math.abs(f.floor - f.top) <= 3
    }, ok => ok, 8_000)
    expect((await frameOrThrow(page)).inlineAnchor).toBe('')
    expect(tripwire.pageErrors).toEqual([])
  }, 90_000)

  it('E2: holds the reader through streaming growth and width change, then resumes following the live tail', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-reading-anchor-e2-stream-tail'))
    await createBlankSession(page, scaffold)
    const gate1 = deferred()
    const gate2 = deferred()
    adapter.enqueue({
      chunks: [
        riverParagraphs(24, 0).join('\n\n'),
        riverParagraphs(6, 24).join('\n\n'),
        riverParagraphs(4, 30).join('\n\n'),
      ],
      gates: [Promise.resolve(), gate1.promise, gate2.promise],
    })
    try {
      const input = page.locator('[data-composer-input]:visible').first()
      await writeComposerDraft(page, input, 'Start a long streamed river story.')
      await input.press('Enter')
      await waitUntil(() => visibleRiverCount(page), n => n >= 24, 20_000)
      await page.getByRole('button', { name: 'Stop generating' }).waitFor({ state: 'visible', timeout: 15_000 })
      const beforeY = await restAtParagraphSix(page)
      const before = await frameOrThrow(page)
      expect(before.top).toBeGreaterThan(20)
      expect(before.following).toBe(false)

      gate1.resolve()
      await waitUntil(() => visibleRiverCount(page), n => n >= 30, 15_000)
      await resizeColumnTo(page, 400)
      const afterGrow = await frameOrThrow(page)
      expect(Math.abs(afterGrow.targetY - beforeY), `beforeY=${beforeY} afterGrow=${JSON.stringify(afterGrow)}`).toBeLessThanOrEqual(2)
      expect(afterGrow.following).toBe(false)

      await page.getByRole('button', { name: 'Back to bottom', exact: true }).click()
      await waitUntil(() => isFollowingTail(page), following => following, 8_000)
      gate2.resolve()
      await waitUntil(() => visibleRiverCount(page), n => n >= 34, 15_000)
      await page.getByRole('button', { name: 'Stop generating' }).waitFor({ state: 'detached', timeout: 15_000 })
      await waitUntil(async () => {
        const f = await readRiverFrame(page)
        return f.following && Math.abs(f.floor - f.top) <= 3
      }, ok => ok, 8_000)
      expect(tripwire.pageErrors).toEqual([])
    } finally {
      gate1.resolve()
      gate2.resolve()
    }
  }, 120_000)

  it('E3: keeps a small net wheel position across unpainted opposite scrolls, a reply commit and a width change', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-reading-anchor-e3-same-frame'))
    await switchToSession(page, riverAgent.session.id)
    await resizeColumnTo(page, 720)
    await restAtParagraphSix(page)

    // First reader scroll settles and paints its frame, mirroring seed 387117615's leading scroll+frame.
    await page.mouse.move(800, 345)
    await page.mouse.wheel(0, -89)
    await settleScrollerPosition(page)
    await page.waitForTimeout(300)
    const painted = await page.evaluate(() => {
      const root = document.querySelector('[data-chat-resident-active]') ?? document
      const h = document.querySelector<HTMLElement>('[data-conversation-scroll]')!
      const vp = h.getBoundingClientRect()
      return [...root.querySelectorAll<HTMLElement>('[data-chat-flow-key] p')]
        .filter(el => /^第\d+段/.test(el.textContent ?? '') && el.getBoundingClientRect().height > 0)
        .map((el) => {
          const r = el.getBoundingClientRect()
          return { label: el.textContent?.slice(0, 4) ?? '', top: r.top - vp.top, visible: r.bottom > vp.top && r.top < vp.bottom }
        })
        .filter(item => item.visible)
    })
    expect(painted.length).toBeGreaterThan(0)

    // Opposite unpainted scroll with a reply commit, then width change and the cancelling scroll back.
    await page.evaluate(() => {
      const h = document.querySelector<HTMLElement>('[data-conversation-scroll]')!
      h.scrollTop += 49
    })
    const lastSeq = 20_001
    riverAgent.session.append('turn/start', { turn: lastSeq })
    riverAgent.session.append('step/start', { turn: lastSeq, step: 1 })
    riverAgent.session.append('assistant/message', {
      stream: [], turn: lastSeq, step: 1,
      message: createMessage({
        role: 'assistant', content: [{ type: 'text', text: `Unpainted reply ${lastSeq}. ${'River margin note. '.repeat(20)}` }],
        source: { kind: 'model', provider: 'fixture', model: 'fixture' },
      }),
    }, { surfaceOp: 'append' })
    riverAgent.session.append('step/end', { turn: lastSeq, step: 1 })
    riverAgent.session.append('turn/end', { turn: lastSeq, reason: { kind: 'completed' } })
    await resizeColumnTo(page, 400)
    await scaffold.ctx.sessions.flush(riverAgent.session)
    await page.mouse.move(800, 345)
    await page.mouse.wheel(0, -49)
    await settleScrollerPosition(page)
    await page.waitForTimeout(300)

    const errors = await page.evaluate((items) => {
      const root = document.querySelector('[data-chat-resident-active]') ?? document
      const h = document.querySelector<HTMLElement>('[data-conversation-scroll]')!
      const vp = h.getBoundingClientRect()
      const ps = [...root.querySelectorAll<HTMLElement>('[data-chat-flow-key] p')]
        .filter(el => /^第\d+段/.test(el.textContent ?? '') && el.getBoundingClientRect().height > 0)
      const errs: number[] = []
      for (const item of items) {
        const el = ps.find(p => p.textContent?.startsWith(item.label))
        if (el === undefined) continue
        const r = el.getBoundingClientRect()
        if (r.bottom <= vp.top || r.top >= vp.bottom) continue
        errs.push(Math.abs((r.top - vp.top) - item.top))
      }
      return errs
    }, painted)
    expect(errors.length, 'no painted paragraph remained on screen').toBeGreaterThan(0)
    const best = Math.min(...errors)
    const frame = await frameOrThrow(page)
    expect(frame.following).toBe(false)
    expect(frame.inlineAnchor).toBe('none')
    expect(best, `painted errors=${JSON.stringify(errors)} frame=${JSON.stringify(frame)}`).toBeLessThanOrEqual(2)
    expect(tripwire.pageErrors).toEqual([])
  }, 90_000)

  it('E4: keeps reading position across question card resize/submit and queue drawer open/close', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-reading-anchor-e4-cards-queue'))
    await switchToSession(page, riverAgent.session.id)
    await resizeColumnTo(page, 720)
    const beforeY = await restAtParagraphSix(page)

    const controller = new AbortController()
    const result = scaffold.ctx.userQuestions.ask({
      agent: riverAgent, signal: controller.signal, questions: [{
        id: 'route', question: 'Which river route should be archived?',
        options: [{ label: 'North bank' }, { label: 'South bank' }],
      }],
    })
    onTestFailed(async () => { controller.abort(); await Promise.allSettled([result]) })
    try {
      const question = page.locator('[data-question-key] section')
      await question.waitFor({ state: 'visible', timeout: 15_000 })
      await resizeColumnTo(page, 400)
      expect(Math.abs((await frameOrThrow(page)).targetY - beforeY)).toBeLessThanOrEqual(2)

      await question.getByRole('radio', { name: 'South bank' }).click()
      await question.getByRole('button', { name: 'Submit', exact: true }).click()
      expect(await result).toEqual({ answers: [{ id: 'route', selected: ['South bank'] }] })
      await question.waitFor({ state: 'detached', timeout: 15_000 })
      await settleScrollerPosition(page)
      expect(Math.abs((await frameOrThrow(page)).targetY - beforeY)).toBeLessThanOrEqual(2)
    } finally {
      controller.abort()
      await Promise.allSettled([result])
    }

    await createBlankSession(page, scaffold)
    const hold = deferred()
    const queueBatch = riverParagraphs(18).join('\n\n')
    adapter.enqueue({
      chunks: [queueBatch, 'Queued follow-up continuation paragraph with enough text to grow the transcript row.'],
      gates: [Promise.resolve(), hold.promise],
    })
    const input = page.locator('[data-composer-input]').first()
    await input.fill('Summarize the north route.')
    await input.press('Enter')
    await page.getByRole('button', { name: 'Stop generating' }).waitFor({ timeout: 15_000 })
    await waitUntil(() => visibleRiverCount(page), n => n >= 18, 15_000)
    for (const text of ['Include ferry times.', 'List ferry stops.']) {
      await input.fill(text)
      await input.press('Enter')
    }
    const header = page.getByRole('button', { name: '2 queued messages' })
    await header.waitFor({ timeout: 15_000 })

    await restAtParagraphSix(page)
    const queueBeforeY = (await frameOrThrow(page)).targetY
    await header.click()
    await page.waitForTimeout(400)
    await resizeColumnTo(page, 400)
    expect(Math.abs((await frameOrThrow(page)).targetY - queueBeforeY)).toBeLessThanOrEqual(2)

    await header.click()
    await page.waitForTimeout(400)
    expect(Math.abs((await frameOrThrow(page)).targetY - queueBeforeY)).toBeLessThanOrEqual(2)

    const settled = scaffold.whenTurnSettled(30_000)
    hold.resolve()
    await settled
    expect(tripwire.pageErrors).toEqual([])
  }, 150_000)

  it('E5: switches to another session and back without losing the reading row or follow-up width hold', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-reading-anchor-e5-session-switch'))
    await switchToSession(page, riverAgent.session.id)
    await resizeColumnTo(page, 720)
    await restAtParagraphSix(page)
    const left = await frameOrThrow(page)
    expect(left.following).toBe(false)

    const other = await createBlankSession(page, scaffold)
    const input = page.locator('[data-composer-input]').first()
    await writeComposerDraft(page, input, 'Another session prompt for width change.')
    await input.press('Enter')
    await page.getByRole('button', { name: 'Stop generating' }).waitFor({ state: 'detached', timeout: 15_000 })
    await resizeColumnTo(page, 400)

    await switchToSession(page, riverAgent.session.id)
    await waitUntil(() => visibleRiverCount(page), n => n > 12, 20_000)
    await settleScrollerPosition(page)
    const returned = await frameOrThrow(page)
    expect(returned.rowKey.length).toBeGreaterThan(0)
    expect(returned.top).toBeLessThan(returned.floor - 50)
    await settleScrollerPosition(page)
    await settleTargetY(page)

    await resizeColumnTo(page, 720)
    const reRestedY = await restAtParagraphSix(page)
    await resizeColumnTo(page, 400)
    expect(Math.abs((await frameOrThrow(page)).targetY - reRestedY)).toBeLessThanOrEqual(2)
    expect(tripwire.pageErrors).toEqual([])
    expect(other.session.id).not.toBe(riverAgent.session.id)
  }, 90_000)

  it('E6: holds paragraph 6 through window viewport 1440->960->1440 reflow', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-reading-anchor-e6-window-reflow'))
    await switchToSession(page, riverAgent.session.id)
    await resizeColumnTo(page, 720)
    const beforeY = await restAtParagraphSix(page)

    await page.setViewportSize({ width: 960, height: 900 })
    await page.waitForTimeout(650)
    expect(Math.abs((await frameOrThrow(page)).targetY - beforeY)).toBeLessThanOrEqual(2)

    await page.setViewportSize({ width: 1440, height: 900 })
    await page.waitForTimeout(650)
    expect(Math.abs((await frameOrThrow(page)).targetY - beforeY)).toBeLessThanOrEqual(2)
    expect(tripwire.pageErrors).toEqual([])
  }, 90_000)

  it('E7: Back to bottom releases manual holding, follows new tail rows, and re-engages on a later scroll up', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-reading-anchor-e7-back-to-bottom'))
    await switchToSession(page, riverAgent.session.id)
    await resizeColumnTo(page, 720)
    const beforeY = await restAtParagraphSix(page)
    expect(beforeY).toBeLessThan(0)
    expect((await frameOrThrow(page)).inlineAnchor).toBe('none')

    await page.getByRole('button', { name: 'Back to bottom', exact: true }).click()
    await waitUntil(async () => {
      const f = await readRiverFrame(page)
      return f.following && Math.abs(f.floor - f.top) <= 3
    }, ok => ok, 8_000)
    expect((await frameOrThrow(page)).inlineAnchor).toBe('')

    const turn = 30_001
    riverAgent.session.append('turn/start', { turn })
    riverAgent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: `Tail follow check ${turn}` }], source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    riverAgent.session.append('step/start', { turn, step: 1 })
    riverAgent.session.append('assistant/message', {
      stream: [], turn, step: 1,
      message: createMessage({
        role: 'assistant', content: [{ type: 'text', text: `Tail follow answer. ${'Tail note. '.repeat(40)}` }],
        source: { kind: 'model', provider: 'fixture', model: 'fixture' },
      }),
    }, { surfaceOp: 'append' })
    riverAgent.session.append('step/end', { turn, step: 1 })
    riverAgent.session.append('turn/end', { turn, reason: { kind: 'completed' } })
    await scaffold.ctx.sessions.flush(riverAgent.session)
    await page.getByText('Tail follow answer.').first().waitFor({ state: 'attached', timeout: 15_000 })
    await page.waitForTimeout(500)
    const followed = await frameOrThrow(page)
    expect(followed.following).toBe(true)
    expect(Math.abs(followed.floor - followed.top)).toBeLessThanOrEqual(3)

    const againY = await restAtParagraphSix(page)
    expect((await frameOrThrow(page)).inlineAnchor).toBe('none')
    await resizeColumnTo(page, 400)
    expect(Math.abs((await frameOrThrow(page)).targetY - againY)).toBeLessThanOrEqual(1)
    expect(tripwire.pageErrors).toEqual([])
  }, 90_000)
})
