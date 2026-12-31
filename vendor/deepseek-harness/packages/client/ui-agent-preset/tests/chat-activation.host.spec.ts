/** Chat visibility follows committed use while the profile has no explicit preference. */
import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { agentEvents } from '@deepseek-ai/dsh-agent'
import { expect, it, onTestFinished, vi } from 'vitest'
import { agentOn, contribution, declare, harness } from '../../../preset/agent-preset-registry/tests/harness.ts'
import { liveConfig, omitsGeneratedPage } from '../../../settings/settings/tests/live-config.ts'
import * as HostPlugin from '../src/index.ts'

async function mount(ctx: Context) {
  onTestFinished(() => ctx.fiber.dispose())
  const live = await liveConfig(ctx, HostPlugin)
  const entry = live.entry.options.id
  const update = vi.fn(async (_entry: string, patch: Record<string, unknown>, _revision: number) => {
    await live.update(patch)
  })
  ctx.provide('settings', {
    configure: () => () => {},
    describe: () => [{ ns: entry, revision: 7 }],
    update,
  } as never)
  await ctx.fiber.await()
  const enabled = () => (live.fiber.effectiveConfig as HostPlugin.Config).chatEnabled.get()
  return { live, entry, update, enabled }
}

it('keeps its own instance off the generated Settings pages', () => omitsGeneratedPage(ctx => ctx.plugin(HostPlugin)))

it('distinguishes an unset Chat preference from an explicit choice', () => {
  expect(HostPlugin.Config({}).chatEnabled.get()).toBeUndefined()
  expect(HostPlugin.Config({ chatEnabled: true }).chatEnabled.get()).toBe(true)
  expect(HostPlugin.Config({ chatEnabled: false }).chatEnabled.get()).toBe(false)
})

it('retries a failed Chat session preference on the next committed Chat selection', async () => {
  const ctx = await harness()
  const { update, entry, enabled } = await mount(ctx)
  await declare(ctx, contribution('standard'))
  await declare(ctx, contribution('chat'))
  const blank = await agentOn(ctx, 'blank')
  await ctx.agentPresets.resolve('chat')
  await ctx.agentPresets.select(blank, 'standard')
  expect(enabled()).toBeUndefined()
  expect(update).not.toHaveBeenCalled()

  const error = new Error('profile is read-only')
  update.mockRejectedValueOnce(error)
  const chat = await ctx.agents.create({ sessionId: brandString<SessionId>('chat-session'), meta: { agentPreset: 'chat' } })
  expect(ctx.agentPresets.presetForSession(chat.agent.session)).toBe('chat')
  await vi.waitFor(() => { expect(ctx.logger.buffer.some(line => line.args.includes(error))).toBe(true) })
  expect(update).toHaveBeenCalledExactlyOnceWith(entry, { chatEnabled: true }, 7)
  expect(enabled()).toBeUndefined()

  await ctx.agentPresets.select(blank, 'chat')
  await vi.waitFor(() => { expect(enabled()).toBe(true) })
  expect(update).toHaveBeenCalledTimes(2)
  expect(ctx.agentPresets.defaultId).toBe('standard')
})

it('offers an imported conversation on resume only and remembers an explicit opt-out', async () => {
  const ctx = await harness()
  const { live, update, enabled } = await mount(ctx)
  const { agent } = await ctx.agents.create({ sessionId: brandString<SessionId>('imported-session') })
  const events = agentEvents(ctx, agent)
  await events.serial('agent/created', { source: 'resume' })
  agent.session.append('turn/start', { turn: 1 })
  agent.session.append('turn/end', {
    turn: 1, reason: { kind: 'error', error: { code: 'DEEPSEEK_EXPORT_NO_REPLY', message: 'No reply' } },
  })
  await events.serial('agent/created', { source: 'startup' })
  expect(update).not.toHaveBeenCalled()
  await events.serial('agent/created', { source: 'resume' })
  await vi.waitFor(() => { expect(enabled()).toBe(true) })
  expect(ctx.agentPresets.presetForSession(agent.session)).toBeNull()

  await live.update({ chatEnabled: false })
  await events.serial('agent/created', { source: 'resume' })
  await declare(ctx, contribution('chat'))
  await ctx.agents.create({ sessionId: brandString<SessionId>('chat-after-optout'), meta: { agentPreset: 'chat' } })
  expect(enabled()).toBe(false)
  expect(update).toHaveBeenCalledTimes(1)
})

it('leaves a resumed SDK request and a recorded non-Chat session alone', async () => {
  const ctx = await harness()
  const { update } = await mount(ctx)
  const sdk = await ctx.agents.create({ sessionId: brandString<SessionId>('sdk-session') })
  sdk.agent.session.append('turn/start', { turn: 1 })
  sdk.agent.session.append('request/header', {
    reason: 'initial', header: { config: { provider: 'fixture', model: 'fixture' } },
  })
  await agentEvents(ctx, sdk.agent).serial('agent/created', { source: 'resume' })
  const other = await ctx.agents.create({ sessionId: brandString<SessionId>('standard-session'), meta: { agentPreset: 'standard' } })
  other.agent.session.append('turn/start', { turn: 1 })
  await agentEvents(ctx, other.agent).serial('agent/created', { source: 'resume' })
  expect(update).not.toHaveBeenCalled()
})

it('leaves a named chat override available without saving a built-in preference', async () => {
  const ctx = await harness()
  const { enabled, update } = await mount(ctx)
  await declare(ctx, { ...contribution('chat'), name: 'My mode' })
  await ctx.agents.create({ sessionId: brandString<SessionId>('named-chat-create'), meta: { agentPreset: 'chat' } })
  const { agent } = await ctx.agents.create({ sessionId: brandString<SessionId>('named-chat-default') })
  await ctx.agentPresets.select(agent, 'chat')
  expect(enabled()).toBeUndefined()
  expect(update).not.toHaveBeenCalled()
  expect(ctx.logger.buffer.some(line => line.args[0] === 'Could not save Chat mode. Check Session modes in Settings.')).toBe(false)
})

it('skips a missing settings entry and stops observing Chat after unload', async () => {
  const ctx = await harness()
  const { live, update } = await mount(ctx)
  await declare(ctx, contribution('chat'))
  vi.spyOn(ctx.settings, 'describe').mockReturnValueOnce([])
  await ctx.agents.create({ sessionId: brandString<SessionId>('missing-entry-chat'), meta: { agentPreset: 'chat' } })
  expect(update).not.toHaveBeenCalled()
  await live.fiber.dispose()
  await ctx.agents.create({ sessionId: brandString<SessionId>('after-unload-chat'), meta: { agentPreset: 'chat' } })
  expect(update).not.toHaveBeenCalled()
})
