/** Metadata persistence/filtering and `schedule/before-deliver` gate behavior. */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { JsonStorageBackend } from '@deepseek-ai/dsh-storage-json'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SourceError } from '../src/source-error.ts'
import type { ScheduleDeliveryContext } from '../src/types.ts'
import { agentFor, harness } from './harness.ts'

const NOW = Date.parse('2026-09-16T00:00:00.000Z')
const contexts: Context[] = []
const dirs: string[] = []

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
})

afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
  vi.useRealTimers()
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

function textOf(message: { readonly content: readonly { readonly type: string; readonly text?: string }[] }): string {
  return message.content.map(block => block.text ?? '').join('')
}

describe('schedule opaque metadata', () => {
  it('persists metadata across create, view, catalog, list filtering, edit, clear, and reload', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-schedule-meta-'))
    dirs.push(dir)
    const open = () => harness({
      direct: true,
      backend: new JsonStorageBackend(dir),
      onContext: ctx => contexts.push(ctx),
    })

    const first = await open()
    const inputMeta = { botId: 'bot-alpha', kind: 'pulse', tags: ['daily', 'ops'] }
    const botAlphaPulse = await first.service.create({
      title: 'Alpha pulse',
      prompt: 'Check alpha status',
      timing: { kind: 'every', every_seconds: 3600 },
      target: { kind: 'session', sessionId: brandString<SessionId>('bot-alpha-home') },
      metadata: inputMeta,
    })
    // Mutating caller object after create must not affect persisted metadata.
    inputMeta.tags.push('mutated')

    const botAlphaDigest = await first.service.create({
      title: 'Alpha digest',
      prompt: 'Summarize alpha day',
      timing: { kind: 'every', every_seconds: 7200 },
      target: { kind: 'session', sessionId: brandString<SessionId>('bot-alpha-home') },
      metadata: { botId: 'bot-alpha', kind: 'digest' },
    })
    const botBetaPulse = await first.service.create({
      title: 'Beta pulse',
      prompt: 'Check beta status',
      timing: { kind: 'every', every_seconds: 3600 },
      target: { kind: 'session', sessionId: brandString<SessionId>('bot-beta-home') },
      metadata: { botId: 'bot-beta', kind: 'pulse' },
    })
    const personal = await first.service.create({
      title: 'Personal reminder',
      prompt: 'Drink water',
      timing: { kind: 'every', every_seconds: 3600 },
      target: { kind: 'session', sessionId: brandString<SessionId>('personal-home') },
    })

    expect(botAlphaPulse.metadata).toEqual({ botId: 'bot-alpha', kind: 'pulse', tags: ['daily', 'ops'] })
    expect(personal.metadata).toBeUndefined()
    expect(await first.service.view({ id: botAlphaPulse.id })).toMatchObject({
      id: botAlphaPulse.id,
      metadata: { botId: 'bot-alpha', kind: 'pulse', tags: ['daily', 'ops'] },
    })

    // Filter by botId alone and by (botId, kind) pair.
    const alphaAll = await first.service.list({ metadata: { botId: 'bot-alpha' } })
    expect(alphaAll.items.map(item => item.id).sort()).toEqual([botAlphaPulse.id, botAlphaDigest.id].sort())
    expect(alphaAll.total).toBe(2)

    const alphaPulses = await first.service.list({ metadata: { botId: 'bot-alpha', kind: 'pulse' } })
    expect(alphaPulses.items.map(item => item.id)).toEqual([botAlphaPulse.id])

    const allPulses = await first.service.list({ metadata: { kind: 'pulse' } })
    expect(allPulses.items.map(item => item.id).sort()).toEqual([botAlphaPulse.id, botBetaPulse.id].sort())

    // Catalog exposes metadata cleanly on tagged tasks and omits it on untagged tasks.
    const catalog = await first.service.catalog()
    expect(catalog.find(item => item.id === personal.id)).not.toHaveProperty('metadata')
    expect(catalog.find(item => item.id === botBetaPulse.id)?.metadata).toEqual({ botId: 'bot-beta', kind: 'pulse' })

    // Reopen from disk to confirm durable JSON persistence.
    await first.ctx.fiber.dispose()
    contexts.pop()
    const second = await open()
    expect(await second.service.view({ id: botAlphaPulse.id })).toMatchObject({
      metadata: { botId: 'bot-alpha', kind: 'pulse', tags: ['daily', 'ops'] },
    })

    // Edit updates metadata atomically, and `metadata: null` clears it.
    const updated = await second.service.edit({
      id: botAlphaPulse.id,
      action: 'update',
      patch: { metadata: { botId: 'bot-alpha', kind: 'pulse', pausedByUser: true } },
    })
    expect(updated).toMatchObject({ metadata: { botId: 'bot-alpha', kind: 'pulse', pausedByUser: true } })

    const cleared = await second.service.edit({
      id: botAlphaPulse.id,
      action: 'update',
      patch: { metadata: null },
    })
    expect(cleared).not.toHaveProperty('metadata')
    expect((await second.service.list({ metadata: { botId: 'bot-alpha' } })).items.map(item => item.id))
      .toEqual([botAlphaDigest.id])
  })

  it('rejects invalid non-plain or non-JSON metadata on create, edit, and list filter', async () => {
    const test = await harness({ direct: true, onContext: ctx => contexts.push(ctx) })
    const sessionId = brandString<SessionId>('meta-validation')

    await expect(test.service.create({
      title: 'Bad meta array',
      prompt: 'Ping',
      timing: { kind: 'after', after_seconds: 60 },
      target: { kind: 'session', sessionId },
      metadata: ['nope'] as never,
    })).rejects.toMatchObject({ code: 'invalid_rule' })

    await expect(test.service.create({
      title: 'Bad meta NaN',
      prompt: 'Ping',
      timing: { kind: 'after', after_seconds: 60 },
      target: { kind: 'session', sessionId },
      metadata: { bad: Number.NaN },
    })).rejects.toMatchObject({ code: 'invalid_rule' })

    await expect(test.service.list({ metadata: 'not-an-object' as never }))
      .rejects.toMatchObject({ code: 'invalid_rule' })
  })
})

describe('schedule/before-deliver gate', () => {
  it('skips paused bot occurrences without activating or creating a Session, while leaving non-bot schedules untouched', async () => {
    const test = await harness({ direct: true, onContext: ctx => contexts.push(ctx) })
    const botSession = brandString<SessionId>('bot-paused-session')
    const regularSession = brandString<SessionId>('regular-session')
    const regularAgent = await agentFor(test.ctx, regularSession)
    test.resolve.mockImplementation(async (sessionId) => {
      if (sessionId === regularSession) return { agent: regularAgent }
      throw new Error(`unexpected resolve for ${sessionId}`)
    })

    const observedContexts: Array<{ id: string; ctx: ScheduleDeliveryContext }> = []
    test.ctx.on('schedule/before-deliver', (task, deliveryContext, next) => {
      observedContexts.push({ id: task.record.id, ctx: deliveryContext })
      if (task.metadata?.['botId'] === 'paused-bot') {
        return { action: 'skip', reason: 'bot_paused' }
      }
      return next()
    })

    const botRecurring = await test.service.create({
      title: 'Paused bot pulse',
      prompt: 'Run pulse',
      timing: { kind: 'every', every_seconds: 60 },
      target: { kind: 'new', create: {} },
      metadata: { botId: 'paused-bot', kind: 'pulse' },
    })
    const botOneShot = await test.service.create({
      title: 'Paused bot one-shot',
      prompt: 'One-shot check',
      timing: { kind: 'after', after_seconds: 60 },
      target: { kind: 'session', sessionId: botSession },
      metadata: { botId: 'paused-bot', kind: 'one-shot' },
    })
    const regular = await test.service.create({
      title: 'Ordinary reminder',
      prompt: 'Normal work',
      timing: { kind: 'every', every_seconds: 60 },
      target: { kind: 'session', sessionId: regularSession },
    })

    await vi.advanceTimersByTimeAsync(60_000)

    // Non-bot schedule delivered normally.
    expect(regularAgent.followup).toHaveBeenCalledTimes(1)
    expect(textOf(regularAgent.followup.mock.calls[0]![0])).toContain('Normal work')
    // Skipped `new` target never created an orphan Session, and skipped `session` target was never activated.
    expect(test.createSession).not.toHaveBeenCalled()
    expect(test.resolve).toHaveBeenCalledTimes(1)
    expect(test.resolve).toHaveBeenCalledWith(regularSession)

    // Recurring skipped task advanced to its next occurrence with no delivery receipt; one-shot ended cleanly.
    const recurringAfter = await test.service.view({ id: botRecurring.id })
    expect(recurringAfter).toMatchObject({
      status: 'active',
      scheduledAt: '2026-09-16T00:02:00.000Z',
    })
    expect(recurringAfter).not.toHaveProperty('lastDelivery')

    const oneShotAfter = await test.service.view({ id: botOneShot.id })
    expect(oneShotAfter).toMatchObject({ status: 'ended' })
    expect(oneShotAfter).not.toHaveProperty('lastDelivery')

    expect(observedContexts.every(item => item.ctx.kind === 'timed')).toBe(true)
    expect(await test.service.view({ id: regular.id })).toMatchObject({
      status: 'active',
      scheduledAt: '2026-09-16T00:02:00.000Z',
      lastDelivery: { targetSessionId: regularSession },
    })
  })

  it('applies promptOverride and targetSessionIdOverride without mutating stored task prompt or target', async () => {
    const test = await harness({ direct: true, onContext: ctx => contexts.push(ctx) })
    const homeSession = brandString<SessionId>('bot-home')
    const groupRoomSession = brandString<SessionId>('group-room-42')
    const lookAroundSession = brandString<SessionId>('look-around-session-99')
    const groupAgent = await agentFor(test.ctx, groupRoomSession)
    const lookAroundAgent = await agentFor(test.ctx, lookAroundSession)

    test.resolve.mockImplementation(async (sessionId) => {
      if (sessionId === groupRoomSession) return { agent: groupAgent }
      if (sessionId === lookAroundSession) return { agent: lookAroundAgent }
      throw new Error(`unexpected session activation: ${sessionId}`)
    })

    test.ctx.on('schedule/before-deliver', (task, _deliveryContext, next) => {
      if (task.metadata?.['kind'] === 'group-digest') {
        return {
          action: 'allow',
          promptOverride: 'Dynamic group digest with live context #42',
          targetSessionIdOverride: groupRoomSession,
        }
      }
      if (task.metadata?.['kind'] === 'look-around') {
        return {
          action: 'allow',
          promptOverride: 'Fresh look-around prompt excluding dismissed suggestions',
          targetSessionIdOverride: lookAroundSession,
        }
      }
      return next()
    })

    const digest = await test.service.create({
      title: 'Group digest',
      prompt: 'Static fallback prompt',
      timing: { kind: 'every', every_seconds: 60 },
      target: { kind: 'session', sessionId: homeSession },
      metadata: { botId: 'bot-1', kind: 'group-digest' },
    })
    const lookAround = await test.service.create({
      title: 'Look around',
      prompt: 'Static look-around placeholder',
      timing: { kind: 'every', every_seconds: 60 },
      target: { kind: 'new_once', create: {} },
      metadata: { botId: 'bot-1', kind: 'look-around' },
    })

    await vi.advanceTimersByTimeAsync(60_000)

    // Both delivered to their overridden target sessions with overridden prompt text.
    expect(groupAgent.followup).toHaveBeenCalledTimes(1)
    expect(textOf(groupAgent.followup.mock.calls[0]![0])).toContain('Dynamic group digest with live context #42')
    expect(textOf(groupAgent.followup.mock.calls[0]![0])).not.toContain('Static fallback prompt')

    expect(lookAroundAgent.followup).toHaveBeenCalledTimes(1)
    expect(textOf(lookAroundAgent.followup.mock.calls[0]![0])).toContain('Fresh look-around prompt excluding dismissed suggestions')
    expect(test.createSession).not.toHaveBeenCalled()

    // Stored prompts and targets remain untouched!
    expect(await test.service.view({ id: digest.id })).toMatchObject({
      prompt: 'Static fallback prompt',
      target: { kind: 'session', sessionId: homeSession },
      lastDelivery: { targetSessionId: groupRoomSession },
    })
    expect(await test.service.view({ id: lookAround.id })).toMatchObject({
      prompt: 'Static look-around placeholder',
      target: { kind: 'new_once' },
      lastDelivery: { targetSessionId: lookAroundSession },
    })
  })

  it('invokes schedule/before-deliver for manual run() and source submit() with trigger kind', async () => {
    const test = await harness({ direct: true, onContext: ctx => contexts.push(ctx) })
    const targetSession = brandString<SessionId>('manual-target')
    const agent = await agentFor(test.ctx, targetSession)
    test.resolve.mockResolvedValue({ agent })

    let mode: 'skip' | 'override' = 'skip'
    const kinds: ScheduleDeliveryContext['kind'][] = []
    test.ctx.on('schedule/before-deliver', (_task, deliveryContext) => {
      kinds.push(deliveryContext.kind)
      if (mode === 'skip') return { action: 'skip', reason: 'budget_exceeded' }
      return { action: 'allow', promptOverride: `Overridden for ${deliveryContext.kind}` }
    })

    const task = await test.service.create({
      title: 'Guarded task',
      prompt: 'Base prompt',
      timing: { kind: 'every', every_seconds: 3600 },
      target: { kind: 'session', sessionId: targetSession },
      metadata: { botId: 'bot-budget' },
    })

    // Skipped manual run does not send and returns non-admitted.
    expect(await test.service.run({ id: task.id })).toEqual({ id: task.id, code: 'schedule_execution_pending' })
    expect(agent.followup).not.toHaveBeenCalled()

    // Skipped source submit throws SourceError with reason.
    await expect(test.service.submit(task.id, { text: 'incoming event' })).rejects.toBeInstanceOf(SourceError)
    expect(agent.followup).not.toHaveBeenCalled()

    // Allowed manual run uses promptOverride.
    mode = 'override'
    const ran = await test.service.run({ id: task.id })
    expect(ran).toMatchObject({ id: task.id, lastDelivery: { targetSessionId: targetSession } })
    expect(agent.followup).toHaveBeenCalledTimes(1)
    expect(textOf(agent.followup.mock.calls[0]![0])).toContain('Overridden for manual')
    expect(kinds).toEqual(['manual', 'source', 'manual'])
  })

  it('handles mixed skip and targetSessionIdOverride within a shared recurring target session batch', async () => {
    const test = await harness({ direct: true, onContext: ctx => contexts.push(ctx) })
    const sharedSession = brandString<SessionId>('shared-home')
    const altSession = brandString<SessionId>('alt-room')
    const sharedAgent = await agentFor(test.ctx, sharedSession)
    const altAgent = await agentFor(test.ctx, altSession)

    test.resolve.mockImplementation(async (sessionId) => {
      if (sessionId === sharedSession) return { agent: sharedAgent }
      if (sessionId === altSession) return { agent: altAgent }
      throw new Error(`unexpected resolve ${sessionId}`)
    })

    test.ctx.on('schedule/before-deliver', (task, _ctx, next) => {
      if (task.metadata?.['route'] === 'skip') return { action: 'skip', reason: 'paused' }
      if (task.metadata?.['route'] === 'alt') {
        return { action: 'allow', targetSessionIdOverride: altSession, promptOverride: 'Routed to alt room' }
      }
      return next()
    })

    const skippedTask = await test.service.create({
      title: 'Batch skip',
      prompt: 'Should skip',
      timing: { kind: 'every', every_seconds: 60 },
      target: { kind: 'session', sessionId: sharedSession },
      metadata: { route: 'skip' },
    })
    const altTask = await test.service.create({
      title: 'Batch alt',
      prompt: 'Original alt',
      timing: { kind: 'every', every_seconds: 60 },
      target: { kind: 'session', sessionId: sharedSession },
      metadata: { route: 'alt' },
    })
    const normalTask = await test.service.create({
      title: 'Batch normal',
      prompt: 'Normal shared prompt',
      timing: { kind: 'every', every_seconds: 60 },
      target: { kind: 'session', sessionId: sharedSession },
    })

    await vi.advanceTimersByTimeAsync(60_000)

    expect(sharedAgent.followup).toHaveBeenCalledTimes(1)
    expect(textOf(sharedAgent.followup.mock.calls[0]![0])).toContain('Normal shared prompt')
    expect(textOf(sharedAgent.followup.mock.calls[0]![0])).not.toContain('Should skip')
    expect(textOf(sharedAgent.followup.mock.calls[0]![0])).not.toContain('Original alt')

    expect(altAgent.followup).toHaveBeenCalledTimes(1)
    expect(textOf(altAgent.followup.mock.calls[0]![0])).toContain('Routed to alt room')

    expect(await test.service.view({ id: skippedTask.id })).not.toHaveProperty('lastDelivery')
    expect(await test.service.view({ id: altTask.id })).toMatchObject({ lastDelivery: { targetSessionId: altSession } })
    expect(await test.service.view({ id: normalTask.id })).toMatchObject({ lastDelivery: { targetSessionId: sharedSession } })
  })
})
