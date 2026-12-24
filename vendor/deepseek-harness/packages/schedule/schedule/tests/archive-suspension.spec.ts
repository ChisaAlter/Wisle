/** Archiving a Session suspends its Host tasks; unarchiving resumes them. The Workspace registry here is the real one. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { MemoryMediaPool } from '../../../storage/storage-domain/tests/helpers/memory-backend.ts'
import WorkspaceRegistry from '@deepseek-ai/dsh-workspace'
import { agentFor, gatedScheduleBackend, harness } from './harness.ts'

const NOW = '2026-09-16T00:00:00.000Z'
const tests: Awaited<ReturnType<typeof harness>>[] = []

async function setupWithWorkspace(options: Parameters<typeof harness>[0] = {}) {
  const test = await harness(options)
  tests.push(test)
  await test.ctx.plugin(WorkspaceRegistry)
  return test
}

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date(NOW)) })
afterEach(async () => {
  await Promise.all(tests.splice(0).map(test => test.ctx.fiber.dispose()))
  vi.useRealTimers()
})

it('suspends active tasks on archive and resumes recurring tasks from next occurrence without backfilling', async () => {
  const test = await setupWithWorkspace()
  const agent = await agentFor(test.ctx, 'owner')
  await test.ctx.agents.register(agent)
  test.resolve.mockResolvedValue({ agent })
  const sessionId: SessionId = agent.session.id

  const task = await test.service.create({
    title: 'Hourly', prompt: 'Check', timing: { kind: 'every', every_seconds: 3_600 }, target: { kind: 'session', sessionId },
  })
  expect(task.scheduledAt).toBe('2026-09-16T01:00:00.000Z')

  // Archiving without stopActivity refuses because of the active schedule.
  await expect(test.ctx.workspaceRegistry.archiveSession(sessionId)).rejects.toMatchObject({
    activity: [{ kind: 'schedule', items: [{ id: task.id, label: 'Hourly' }] }],
  })

  // Archiving with stopActivity suspends the task without deleting it.
  await test.ctx.workspaceRegistry.archiveSession(sessionId, { stopActivity: true })
  expect(await test.service.view({ id: task.id })).toMatchObject({
    id: task.id, status: 'paused', pausedByArchive: true, scheduledAt: '2026-09-16T01:00:00.000Z',
  })
  expect((await test.service.list({ active: true })).items).toEqual([])

  // Advance 2.5 hours across two missed occurrences: nothing fires while archived.
  await vi.advanceTimersByTimeAsync(2.5 * 3_600_000)
  expect(agent.followup).not.toHaveBeenCalled()

  // Unarchiving resumes from 03:00:00Z, skipping 01:00 and 02:00 without backfilling.
  await test.ctx.workspaceRegistry.unarchiveSession(sessionId)
  const resumed = await test.service.view({ id: task.id })
  expect(resumed).toMatchObject({
    id: task.id, status: 'active', scheduledAt: '2026-09-16T03:00:00.000Z',
  })
  expect(resumed).not.toHaveProperty('pausedByArchive')
  expect(agent.followup).not.toHaveBeenCalled()

  // Advance 30 minutes to 03:00:00Z: delivers once on time.
  await vi.advanceTimersByTimeAsync(0.5 * 3_600_000)
  expect(agent.followup).toHaveBeenCalledOnce()
})

it('marks overdue one-time tasks as ended on unarchive without delivering, and keeps future one-time tasks active', async () => {
  const test = await setupWithWorkspace()
  const agent = await agentFor(test.ctx, 'one-time-owner')
  await test.ctx.agents.register(agent)
  test.resolve.mockResolvedValue({ agent })
  const sessionId: SessionId = agent.session.id

  const overdue = await test.service.create({
    title: 'Soon', prompt: 'Soon', timing: { kind: 'after', after_seconds: 600 }, target: { kind: 'session', sessionId },
  })
  const future = await test.service.create({
    title: 'Later', prompt: 'Later', timing: { kind: 'after', after_seconds: 7_200 }, target: { kind: 'session', sessionId },
  })

  await test.ctx.workspaceRegistry.archiveSession(sessionId, { stopActivity: true })
  await vi.advanceTimersByTimeAsync(3_600_000)
  expect(agent.followup).not.toHaveBeenCalled()

  await test.ctx.workspaceRegistry.unarchiveSession(sessionId)
  const overdueView = await test.service.view({ id: overdue.id })
  expect(overdueView).toMatchObject({ id: overdue.id, status: 'ended' })
  expect(overdueView).not.toHaveProperty('pausedByArchive')
  expect(overdueView).not.toHaveProperty('lastDelivery')

  const futureView = await test.service.view({ id: future.id })
  expect(futureView).toMatchObject({ id: future.id, status: 'active', scheduledAt: '2026-09-16T02:00:00.000Z' })
  expect(futureView).not.toHaveProperty('pausedByArchive')
  expect(agent.followup).not.toHaveBeenCalled()

  // The future one-time task fires on time after another hour.
  await vi.advanceTimersByTimeAsync(3_600_000)
  expect(agent.followup).toHaveBeenCalledOnce()
})

it('preserves manually paused tasks across archive/unarchive and respects edits made during archive', async () => {
  const test = await setupWithWorkspace()
  const agent = await agentFor(test.ctx, 'manual-owner')
  const other = await agentFor(test.ctx, 'other-owner')
  await test.ctx.agents.register(agent)
  await test.ctx.agents.register(other)
  test.resolve.mockImplementation(async (id) => ({ agent: id === other.session.id ? other : agent }))
  const sessionId: SessionId = agent.session.id

  const manuallyPaused = await test.service.create({
    title: 'Manual', prompt: 'Manual', timing: { kind: 'every', every_seconds: 3_600 }, target: { kind: 'session', sessionId },
  })
  await test.service.edit({ id: manuallyPaused.id, action: 'update', patch: { active: false } })

  const pausedDuringArchive = await test.service.create({
    title: 'PauseDuring', prompt: 'PauseDuring', timing: { kind: 'every', every_seconds: 3_600 }, target: { kind: 'session', sessionId },
  })
  const deletedDuringArchive = await test.service.create({
    title: 'DeleteDuring', prompt: 'DeleteDuring', timing: { kind: 'every', every_seconds: 3_600 }, target: { kind: 'session', sessionId },
  })
  const editedDuringArchive = await test.service.create({
    title: 'EditDuring', prompt: 'Old', timing: { kind: 'every', every_seconds: 3_600 }, target: { kind: 'session', sessionId },
  })
  const movedDuringArchive = await test.service.create({
    title: 'MoveDuring', prompt: 'Move', timing: { kind: 'every', every_seconds: 3_600 }, target: { kind: 'session', sessionId },
  })

  await test.ctx.workspaceRegistry.archiveSession(sessionId, { stopActivity: true })

  // Manually paused task does NOT carry pausedByArchive.
  const manualView = await test.service.view({ id: manuallyPaused.id })
  expect(manualView).toMatchObject({ status: 'paused' })
  expect(manualView).not.toHaveProperty('pausedByArchive')

  // Attempting to resume or run a task targeting an archived Session is rejected.
  await expect(test.service.edit({ id: editedDuringArchive.id, action: 'update', patch: { active: true } }))
    .rejects.toThrow(/archived/)
  await expect(test.service.run({ id: editedDuringArchive.id }))
    .rejects.toMatchObject({ code: 'schedule/target-archived' })

  // User actions during archive: pause one, delete one, edit title/prompt of one, retarget one after an hour.
  await vi.advanceTimersByTimeAsync(1.5 * 3_600_000)
  await test.service.edit({ id: pausedDuringArchive.id, action: 'update', patch: { active: false } })
  await test.service.edit({ id: deletedDuringArchive.id, action: 'delete' })
  await test.service.edit({ id: editedDuringArchive.id, action: 'update', patch: { title: 'Edited', prompt: 'New' } })
  await test.service.edit({
    id: movedDuringArchive.id,
    action: 'update',
    patch: { target: { kind: 'session', sessionId: other.session.id } },
  })
  // Moving passed the missed 01:00 occurrence and armed 02:00 on the other Session.
  expect(await test.service.view({ id: movedDuringArchive.id })).toMatchObject({
    status: 'active', scheduledAt: '2026-09-16T02:00:00.000Z', target: { kind: 'session', sessionId: other.session.id },
  })
  expect(other.followup).not.toHaveBeenCalled()

  // Unarchive original Session.
  await test.ctx.workspaceRegistry.unarchiveSession(sessionId)
  expect(await test.service.view({ id: manuallyPaused.id })).toMatchObject({ status: 'paused' })
  expect(await test.service.view({ id: pausedDuringArchive.id })).toMatchObject({ status: 'paused' })
  expect(await test.service.view({ id: deletedDuringArchive.id })).toMatchObject({ code: 'schedule_not_found' })
  expect(await test.service.view({ id: editedDuringArchive.id })).toMatchObject({
    status: 'active', title: 'Edited', prompt: 'New', scheduledAt: '2026-09-16T02:00:00.000Z',
  })
})

it('does not suspend unrelated tasks (new target or other Sessions), and suspends/resumes new_once tasks', async () => {
  const test = await setupWithWorkspace()
  const archived = await agentFor(test.ctx, 'archived-s')
  const untouched = await agentFor(test.ctx, 'untouched-s')
  await test.ctx.agents.register(archived)
  await test.ctx.agents.register(untouched)
  test.resolve.mockImplementation(async (id) => ({ agent: id === untouched.session.id ? untouched : archived }))

  const perRun = await test.service.remoteCreate({
    title: 'PerRun', prompt: 'PerRun', timing: { kind: 'every', every_seconds: 3_600 }, target: { kind: 'new' },
  })
  const otherTask = await test.service.create({
    title: 'Other', prompt: 'Other', timing: { kind: 'every', every_seconds: 3_600 }, target: { kind: 'session', sessionId: untouched.session.id },
  })
  const newOnce = await test.service.remoteCreate({
    title: 'NewOnce', prompt: 'NewOnce', timing: { kind: 'every', every_seconds: 3_600 }, target: { kind: 'new_once' },
  })
  if (newOnce.target.kind !== 'new_once') throw new Error('expected new_once target')
  const reservedAgent = await agentFor(test.ctx, newOnce.target.sessionId)
  await test.ctx.agents.register(reservedAgent)

  await test.ctx.workspaceRegistry.archiveSession(archived.session.id, { stopActivity: true })
  expect(await test.service.view({ id: perRun.id })).toMatchObject({ status: 'active' })
  expect(await test.service.view({ id: otherTask.id })).toMatchObject({ status: 'active' })
  expect(await test.service.view({ id: newOnce.id })).toMatchObject({ status: 'active' })

  await test.ctx.workspaceRegistry.archiveSession(newOnce.target.sessionId, { stopActivity: true })
  expect(await test.service.view({ id: newOnce.id })).toMatchObject({ status: 'paused', pausedByArchive: true })
  await test.ctx.workspaceRegistry.unarchiveSession(newOnce.target.sessionId)
  expect(await test.service.view({ id: newOnce.id })).toMatchObject({ status: 'active' })
})

it('persists suspension across Host restart and resumes on unarchive after restart', async () => {
  const pool = new MemoryMediaPool()
  const sessionId = brandString<SessionId>('restart-owner')

  const first = await setupWithWorkspace({ pool })
  const agent1 = await agentFor(first.ctx, sessionId)
  await first.ctx.agents.register(agent1)
  first.resolve.mockResolvedValue({ agent: agent1 })
  const task = await first.service.create({
    title: 'AfterRestart', prompt: 'Ping', timing: { kind: 'every', every_seconds: 3_600 }, target: { kind: 'session', sessionId },
  })
  await first.ctx.workspaceRegistry.archiveSession(sessionId, { stopActivity: true })
  await first.ctx.fiber.dispose()
  tests.pop()

  // Advance 1.5 hours while stopped, then restart on the same durable pool.
  vi.setSystemTime(new Date('2026-09-16T01:30:00.000Z'))
  const second = await setupWithWorkspace({ pool })
  const agent2 = await agentFor(second.ctx, sessionId)
  await second.ctx.agents.register(agent2)
  second.resolve.mockResolvedValue({ agent: agent2 })

  expect(await second.service.view({ id: task.id })).toMatchObject({
    id: task.id, status: 'paused', pausedByArchive: true,
  })
  await vi.advanceTimersByTimeAsync(1_800_000) // 02:00:00Z — still archived, must not deliver
  expect(agent2.followup).not.toHaveBeenCalled()

  // Unarchive after restart: skips 01:00 and 02:00, arms 03:00.
  await second.ctx.workspaceRegistry.unarchiveSession(sessionId)
  expect(await second.service.view({ id: task.id })).toMatchObject({
    id: task.id, status: 'active', scheduledAt: '2026-09-16T03:00:00.000Z',
  })
  expect(agent2.followup).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(3_600_000)
  expect(agent2.followup).toHaveBeenCalledOnce()
})

it('removes suspended tasks when the archived Session is permanently deleted', async () => {
  const test = await setupWithWorkspace()
  const agent = await agentFor(test.ctx, 'deleted-owner')
  await test.ctx.agents.register(agent)
  const sessionId: SessionId = agent.session.id
  const task = await test.service.create({
    title: 'Gone', prompt: 'Gone', timing: { kind: 'every', every_seconds: 3_600 }, target: { kind: 'session', sessionId },
  })
  await test.ctx.workspaceRegistry.archiveSession(sessionId, { stopActivity: true })

  // Simulate permanent delete: remove live session and persisted header, then unarchive (as ArchivedSessionDelete does).
  vi.spyOn(test.ctx.sessions, 'get').mockReturnValue(undefined)
  vi.spyOn(test.ctx.sessionPersistence, 'stat').mockResolvedValue(undefined)
  await test.ctx.workspaceRegistry.unarchiveSession(sessionId)

  expect(await test.service.view({ id: task.id })).toMatchObject({ code: 'schedule_not_found' })
})

it('keeps Session archived when resumption write fails, and succeeds on retry', async () => {
  const pool = new MemoryMediaPool()
  let failPut = false
  const backend = gatedScheduleBackend(pool, {
    putRecord: async (table) => {
      if (table === 'tasks' && failPut) throw new Error('disk full')
    },
  })
  const test = await setupWithWorkspace({ pool, backend })
  const agent = await agentFor(test.ctx, 'retry-owner')
  await test.ctx.agents.register(agent)
  const sessionId: SessionId = agent.session.id
  const task = await test.service.create({
    title: 'Retry', prompt: 'Retry', timing: { kind: 'every', every_seconds: 3_600 }, target: { kind: 'session', sessionId },
  })
  await test.ctx.workspaceRegistry.archiveSession(sessionId, { stopActivity: true })
  await vi.advanceTimersByTimeAsync(1.5 * 3_600_000)

  failPut = true
  await expect(test.ctx.workspaceRegistry.unarchiveSession(sessionId)).rejects.toBeInstanceOf(AggregateError)
  // Session stayed archived and task stayed suspended.
  expect(test.ctx.workspaceRegistry.archivedSessionIds).toContain(sessionId)
  expect(await test.service.view({ id: task.id })).toMatchObject({ status: 'paused', pausedByArchive: true })

  failPut = false
  await test.ctx.workspaceRegistry.unarchiveSession(sessionId)
  expect(test.ctx.workspaceRegistry.archivedSessionIds).not.toContain(sessionId)
  expect(await test.service.view({ id: task.id })).toMatchObject({
    status: 'active', scheduledAt: '2026-09-16T02:00:00.000Z',
  })
})

it('refuses archive when a new schedule appears after acknowledgedActivity was captured', async () => {
  const test = await setupWithWorkspace()
  const agent = await agentFor(test.ctx, 'race-owner')
  await test.ctx.agents.register(agent)
  const sessionId: SessionId = agent.session.id

  const first = await test.service.create({
    title: 'First', prompt: 'First', timing: { kind: 'every', every_seconds: 3_600 }, target: { kind: 'session', sessionId },
  })
  const acknowledged = [{ kind: 'schedule' as const, items: [{ id: first.id, label: 'First' }] }]
  const second = await test.service.create({
    title: 'Second', prompt: 'Second', timing: { kind: 'every', every_seconds: 3_600 }, target: { kind: 'session', sessionId },
  })

  // Stale acknowledgment refuses and leaves both tasks active.
  await expect(test.ctx.workspaceRegistry.archiveSession(sessionId, {
    stopActivity: true,
    acknowledgedActivity: acknowledged,
  })).rejects.toMatchObject({
    activity: [{ kind: 'schedule', items: expect.arrayContaining([
      { id: first.id, label: 'First' },
      { id: second.id, label: 'Second' },
    ]) }],
  })
  expect(test.ctx.workspaceRegistry.archivedSessionIds).not.toContain(sessionId)
  expect(await test.service.view({ id: first.id })).toMatchObject({ status: 'active' })

  // Updated acknowledgment succeeds.
  await test.ctx.workspaceRegistry.archiveSession(sessionId, {
    stopActivity: true,
    acknowledgedActivity: [{ kind: 'schedule', items: [
      { id: first.id, label: 'First' },
      { id: second.id, label: 'Second' },
    ] }],
  })
  expect(test.ctx.workspaceRegistry.archivedSessionIds).toContain(sessionId)
  expect(await test.service.view({ id: first.id })).toMatchObject({ status: 'paused', pausedByArchive: true })
  expect(await test.service.view({ id: second.id })).toMatchObject({ status: 'paused', pausedByArchive: true })
})
