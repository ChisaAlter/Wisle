import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { createLiveSession, provideWorkingDirectoryFixture } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SESSION_FORMAT_VERSION, type SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { SessionQueryError, type SessionObservation } from '@deepseek-ai/dsh-session-query'
import type {} from '@deepseek-ai/dsh-skill'
import { createScope } from '@deepseek-ai/dsh-scope'
import { describe, expect, it, vi } from 'vitest'
import { SessionSkillCatalog } from '../src/skill-catalog.ts'
import { observationData } from './test-remote.ts'
import { brandString } from '@deepseek-ai/dsh-brand'

function observation(
  sessionId: SessionId,
  options: { readonly cwd?: string; readonly workingDirectory?: string | null; readonly agentPreset?: string } = {},
): SessionObservation {
  const events = Object.freeze([])
  const header = {
    version: SESSION_FORMAT_VERSION,
    id: sessionId,
    createdAt: 1,
    isSeeded: false,
    ...options.cwd === undefined ? {} : { cwd: options.cwd },
  } as const
  const lease = (): SessionObservation => ({
    source: 'live',
    header,
    ...observationData(header),
    events,
    inheritedEventCount: SessionLogOffset(0),
    cursor: -1,
    projections: {
      asOfSeq: -1,
      meta: {},
      values: {
        ...options.agentPreset === undefined ? {} : { agentPreset: options.agentPreset },
        ...options.workingDirectory === undefined ? {} : { workingDirectory: options.workingDirectory },
      },
    },
    retain: lease,
    [Symbol.dispose]: () => {},
  })
  return lease()
}

async function context(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  provideWorkingDirectoryFixture(ctx, '/catalog/default')
  return ctx
}

describe('SessionSkillCatalog', () => {
  it('reads a moved cold Session catalog from its recorded current directory without resuming an Agent', async () => {
    const ctx = await context()
    const sessionId = brandString<SessionId>('cold-skills')
    const observed = observation(sessionId, { cwd: '/cold/original', workingDirectory: '/cold/project' })
    const dispose = vi.spyOn(observed, Symbol.dispose)
    const observeSession = vi.fn(() => Promise.resolve(observed))
    ctx.provide('sessionQuery', { observeSession } as never)
    const resume = vi.spyOn(ctx.agents, 'resume')
    const ensureDirectory = vi.spyOn(ctx.workingDirectory, 'ensure')
    const list = vi.fn(() => Promise.resolve([
      {
        name: 'review',
        description: 'Review the current change.',
        whenToUse: 'Before publishing.',
        path: '/cold/project/.agents/skills/review/SKILL.md',
        invocation: { modelInvocable: true, userInvocable: true },
      },
      {
        name: 'model-only',
        description: 'Not shown to the user.',
        invocation: { modelInvocable: true, userInvocable: false },
      },
    ]))
    ctx.provide('skills', { list } as never)
    const catalog = new SessionSkillCatalog(ctx)

    await expect(catalog.list({ sessionId }, new AbortController().signal)).resolves.toEqual({
      skills: [{
        name: 'review',
        description: 'Review the current change.',
        whenToUse: 'Before publishing.',
        path: '/cold/project/.agents/skills/review/SKILL.md',
        modelInvocable: true,
      }],
    })
    expect(observeSession).toHaveBeenCalledWith(sessionId)
    expect(dispose).toHaveBeenCalledOnce()
    expect(resume).not.toHaveBeenCalled()
    expect(ensureDirectory).not.toHaveBeenCalled()
    expect(ctx.agents.list()).toEqual([])
    expect(list).toHaveBeenCalledWith({ cwd: '/cold/project', scope: undefined })
  })

  it.each([
    { cwd: undefined, workingDirectory: '/cold/current', expected: '/cold/current' },
    { cwd: '/cold/original', workingDirectory: null, expected: '/cold/original' },
    { cwd: undefined, workingDirectory: null, expected: '/catalog/default' },
    { cwd: undefined, workingDirectory: undefined, expected: '/catalog/default' },
  ])('resolves cold directory metadata $cwd / $workingDirectory to $expected without filesystem checks', async ({ cwd, workingDirectory, expected }) => {
    const ctx = await context()
    try {
      const sessionId = brandString<SessionId>('cold-directory-fallback')
      ctx.provide('sessionQuery', {
        observeSession: () => Promise.resolve(observation(sessionId, {
          ...cwd === undefined ? {} : { cwd },
          ...workingDirectory === undefined ? {} : { workingDirectory },
        })),
      } as never)
      const list = vi.fn(() => Promise.resolve([]))
      ctx.provide('skills', { list } as never)
      const ensure = vi.spyOn(ctx.workingDirectory, 'ensure')
      const resume = vi.spyOn(ctx.agents, 'resume')
      await expect(new SessionSkillCatalog(ctx).list({ sessionId }, new AbortController().signal))
        .resolves.toEqual({ skills: [] })
      expect(list).toHaveBeenCalledWith({ cwd: expected, scope: undefined })
      expect(ensure).not.toHaveBeenCalled()
      expect(resume).not.toHaveBeenCalled()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('uses a live Agent to address a preset-owned registry', async () => {
    const ctx = await context()
    const sessionId = brandString<SessionId>('live-skills')
    const session = await createLiveSession(ctx, { id: sessionId, meta: { cwd: '/live/project' } })
    const agent = { id: sessionId, session, status: 'idle', ctx } as Agent
    await ctx.agents.register(agent)
    const ensureDirectory = vi.spyOn(ctx.workingDirectory, 'ensure').mockResolvedValue('/live/current')
    ctx.provide('sessionQuery', {
      observeSession: () => Promise.resolve(observation(sessionId, { cwd: '/live/project' })),
    } as never)
    const scopedList = vi.fn(() => Promise.resolve([{
      name: 'preset-owned',
      description: 'Composed for this Agent.',
      invocation: { modelInvocable: false, userInvocable: true },
    }]))
    const acquireScope = vi.fn()
    ctx.provide('agentPresets', {
      serviceFor: () => ({ list: scopedList }),
      acquireScope,
    } as never)
    const catalog = new SessionSkillCatalog(ctx)

    await expect(catalog.list({ sessionId }, new AbortController().signal)).resolves.toEqual({
      skills: [{
        name: 'preset-owned',
        description: 'Composed for this Agent.',
        modelInvocable: false,
      }],
    })
    expect(scopedList).toHaveBeenCalledWith({ cwd: '/live/current', scope: undefined })
    expect(ensureDirectory).toHaveBeenCalledWith(agent, expect.any(AbortSignal))
    expect(session.header.cwd).toBe('/live/project')
    expect(acquireScope).not.toHaveBeenCalled()
  })

  it('shares the stable preset generation ScopeKey across live Agents instead of passing individual Agent instances', async () => {
    const ctx = await context()
    const presetScope = { preset: 'shared-generation' }
    const firstId = brandString<SessionId>('live-shared-1')
    const secondId = brandString<SessionId>('live-shared-2')
    const firstSession = await createLiveSession(ctx, { id: firstId, meta: { cwd: '/shared/project' } })
    const secondSession = await createLiveSession(ctx, { id: secondId, meta: { cwd: '/shared/project' } })
    const firstAgent = { id: firstId, session: firstSession, status: 'idle', ctx } as Agent
    const secondAgent = { id: secondId, session: secondSession, status: 'idle', ctx } as Agent
    const firstKey = createScope(ctx, firstAgent, { parent: presetScope })
    const secondKey = createScope(ctx, secondAgent, { parent: presetScope })
    const boundFirst = { ...firstAgent, ctx: firstKey.ctx } as Agent
    const boundSecond = { ...secondAgent, ctx: secondKey.ctx } as Agent
    await ctx.agents.register(boundFirst)
    await ctx.agents.register(boundSecond)
    vi.spyOn(ctx.workingDirectory, 'ensure').mockResolvedValue('/shared/project')
    ctx.provide('sessionQuery', {
      observeSession: (id: SessionId) => Promise.resolve(observation(id, { cwd: '/shared/project' })),
    } as never)
    const list = vi.fn(() => Promise.resolve([]))
    ctx.provide('skills', { list } as never)
    const catalog = new SessionSkillCatalog(ctx)

    await catalog.list({ sessionId: firstId }, new AbortController().signal)
    await catalog.list({ sessionId: secondId }, new AbortController().signal)

    expect(list).toHaveBeenNthCalledWith(1, { cwd: '/shared/project', scope: presetScope })
    expect(list).toHaveBeenNthCalledWith(2, { cwd: '/shared/project', scope: presetScope })
    await firstKey.dispose()
    await secondKey.dispose()
    await ctx.fiber.dispose()
  })

  it('uses the recorded preset standing scope for a cold Session', async () => {
    const ctx = await context()
    const sessionId = brandString<SessionId>('standing-skills')
    const scope = { agentPreset: 'minimal' }
    ctx.provide('sessionQuery', {
      observeSession: () => Promise.resolve(observation(sessionId, {
        cwd: '/cold/project',
        agentPreset: 'minimal',
      })),
    } as never)
    const acquireScope = vi.fn(() => Promise.resolve({ key: scope, [Symbol.asyncDispose]: async () => {} }))
    ctx.provide('agentPresets', { acquireScope } as never)
    const list = vi.fn(() => Promise.resolve([]))
    ctx.provide('skills', { list } as never)
    const catalog = new SessionSkillCatalog(ctx)

    await expect(catalog.list({ sessionId }, new AbortController().signal)).resolves.toEqual({ skills: [] })
    expect(acquireScope).toHaveBeenCalledWith('minimal')
    expect(list).toHaveBeenCalledWith({ cwd: '/cold/project', scope })
    expect(ctx.agents.list()).toEqual([])
  })

  it('falls back to the global registry when the recorded preset is unavailable', async () => {
    const ctx = await context()
    const sessionId = brandString<SessionId>('gone-preset')
    ctx.provide('sessionQuery', {
      observeSession: () => Promise.resolve(observation(sessionId, {
        cwd: '/cold/project',
        agentPreset: 'gone',
      })),
    } as never)
    ctx.provide('agentPresets', {
      acquireScope: () => Promise.reject(new Error('unknown preset')),
    } as never)
    const list = vi.fn(() => Promise.resolve([]))
    ctx.provide('skills', { list } as never)
    const catalog = new SessionSkillCatalog(ctx)

    await expect(catalog.list({ sessionId }, new AbortController().signal)).resolves.toEqual({ skills: [] })
    expect(list).toHaveBeenCalledWith({ cwd: '/cold/project', scope: undefined })
  })

  it.each([
    {
      error: new SessionQueryError(
        'session "missing-skills" not found',
        'SESSION_QUERY_SESSION_NOT_FOUND',
      ),
      code: 'session/not-found',
    },
    { error: new Error('storage offline'), code: 'gateway/internal' },
  ] as const)('classifies failed Session inspection as $code', async ({ error, code }) => {
    const ctx = await context()
    ctx.provide('sessionQuery', { observeSession: () => Promise.reject(error) } as never)
    const catalog = new SessionSkillCatalog(ctx)

    await expect(catalog.list(
      { sessionId: brandString<SessionId>('missing-skills') },
      new AbortController().signal,
    )).rejects.toMatchObject({ code })
  })

  it('reports an absent skill registry instead of an empty catalog', async () => {
    const ctx = await context()
    const sessionId = brandString<SessionId>('no-skills')
    ctx.provide('sessionQuery', {
      observeSession: () => Promise.resolve(observation(sessionId, { cwd: '/project' })),
    } as never)
    const catalog = new SessionSkillCatalog(ctx)

    const failed = catalog.list({ sessionId }, new AbortController().signal)
    await expect(failed).rejects.toMatchObject({ code: 'gateway/internal' })
    await expect(failed).rejects.toThrow('skill registry is absent')
  })

  it('rejects observations without projections', async () => {
    const ctx = await context()
    const sessionId = brandString<SessionId>('incomplete-skills')
    const withoutProjections = { ...observation(sessionId, { cwd: '/project' }), projections: undefined }
    const observeSession = vi.fn()
      .mockResolvedValueOnce(withoutProjections)
    ctx.provide('sessionQuery', { observeSession } as never)
    const catalog = new SessionSkillCatalog(ctx)

    const unprojected = catalog.list({ sessionId }, new AbortController().signal)
    await expect(unprojected).rejects.toMatchObject({ code: 'gateway/internal' })
    await expect(unprojected).rejects.toThrow('projected Session observation')
  })

  it('classifies a provider listing failure', async () => {
    const ctx = await context()
    const sessionId = brandString<SessionId>('failed-skills')
    ctx.provide('sessionQuery', {
      observeSession: () => Promise.resolve(observation(sessionId, { cwd: '/project' })),
    } as never)
    ctx.provide('skills', {
      list: () => Promise.reject(new Error('catalog offline')),
    } as never)
    const catalog = new SessionSkillCatalog(ctx)

    await expect(catalog.list({ sessionId }, new AbortController().signal))
      .rejects.toMatchObject({
        code: 'gateway/internal', message: 'skill listing failed: Error: catalog offline',
      })
  })

  it('deduplicates concurrent in-flight requests in the same canonical workspace/preset scope and bumps CapabilityStamp on plugin-manager/changed', async () => {
    const ctx = await context()
    const s1 = brandString<SessionId>('concurrent-1')
    const s2 = brandString<SessionId>('concurrent-2')
    const s3 = brandString<SessionId>('concurrent-other-cwd')
    ctx.provide('sessionQuery', {
      observeSession: (id: SessionId) => Promise.resolve(observation(id, {
        cwd: id === s1 ? '/repo/project/' : id === s2 ? '/repo/project' : '/other/project',
      })),
    } as never)
    const gate = Promise.withResolvers<Array<{ name: string; description: string; invocation: { modelInvocable: boolean; userInvocable: boolean } }>>()
    const list = vi.fn(({ cwd }: { cwd: string }) => (
      cwd.toLowerCase().includes('other')
        ? Promise.resolve([{ name: 'other-skill', description: 'other', invocation: { modelInvocable: true, userInvocable: true } }])
        : gate.promise
    ))
    ctx.provide('skills', { list } as never)
    const catalog = new SessionSkillCatalog(ctx)

    const stampBefore = catalog.capabilityStampFor('C:\\Repo\\Project\\', undefined)
    expect(stampBefore.workspaceRevision).toBe('c:/Repo/Project')
    expect(catalog.capabilityStampFor('/repo/project/', undefined).workspaceRevision).toBe('/repo/project')

    const p1 = catalog.list({ sessionId: s1 }, new AbortController().signal)
    const p2 = catalog.list({ sessionId: s2 }, new AbortController().signal)
    const p3 = catalog.list({ sessionId: s3 }, new AbortController().signal)
    await vi.waitFor(() => { expect(list).toHaveBeenCalledTimes(2) })
    gate.resolve([{ name: 'shared-skill', description: 'shared', invocation: { modelInvocable: true, userInvocable: true } }])
    const [r1, r2, r3] = await Promise.all([p1, p2, p3])
    expect(r1.skills.map(s => s.name)).toEqual(['shared-skill'])
    expect(r2.skills.map(s => s.name)).toEqual(['shared-skill'])
    expect(r3.skills.map(s => s.name)).toEqual(['other-skill'])

    ctx.emit('plugin-manager/changed' as never)
    const stampAfter = catalog.capabilityStampFor('/repo/project', undefined)
    expect(stampAfter.toolRevision).not.toBe(stampBefore.toolRevision)
    await ctx.fiber.dispose()
  })
})
