/**
 * End-to-end tests for per-child `sandboxModeOverride`, pre-wake `delegatedApproval`
 * binding (first-turn race elimination + cold-resume/reload re-binding), and managed
 * `environment.cwd` / `environment.agentPreset` persistence.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import SandboxedFileSystem from '@deepseek-ai/dsh-fs-sandbox'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import SandboxPolicyService, { setSandboxMode } from '@deepseek-ai/dsh-sandbox-policy'
import type { Session, SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import * as ToolFs from '@deepseek-ai/dsh-tool-fs'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import type { ApprovalOutcome, ApprovalRequestEvent } from '@deepseek-ai/dsh-user-approval/types'
import { MockAdapter, textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import SubagentRuntime, { foldSubagentDescriptor, MANAGED_SUBAGENT_DESCRIPTOR_VERSION } from '@deepseek-ai/dsh-subagent'
import { TestSessionQuery } from './test-session-query.ts'
import { mountWorkingDirectoryFixture } from './working-directory-fixture.ts'

type Script = ConstructorParameters<typeof MockAdapter>[0]

const READ_ONLY_DENIAL = '[sandbox: file access denied under read-only mode]'
const contexts: Context[] = []
let rootDir: string
let workspace: string
let sessionsDir: string

beforeEach(async () => {
  rootDir = await realpath(await mkdtemp(join(tmpdir(), 'dsh-subagent-overrides-')))
  workspace = join(rootDir, 'workspace')
  sessionsDir = join(rootDir, 'sessions')
  await mkdir(workspace, { recursive: true })
  await mkdir(sessionsDir, { recursive: true })
})

afterEach(async () => {
  for (const ctx of contexts.splice(0).reverse()) await ctx.fiber.dispose()
  await rm(rootDir, { recursive: true, force: true })
})

async function createRuntime(script: Script): Promise<{ ctx: Context; parentId: SessionId }> {
  const ctx = new Context()
  contexts.push(ctx)
  await mountAgentLoopTestDependencies(ctx)
  await mountWorkingDirectoryFixture(ctx)
  await ctx.plugin(JsonlSessionPersistence, { root: sessionsDir })
  await ctx.plugin(TestSessionQuery)
  await ctx.plugin(SubagentRuntime)
  ctx.subagents.registerProvider({
    name: 'spawn',
    capabilities: { agentOptions: true, agentPreset: true, outputSchema: true, depthLimit: true },
    inheritsParentContext: false,
    continuable: true,
  })
  await ctx.plugin(SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: workspace })
  await ctx.plugin(SandboxedFileSystem, { cwd: workspace })
  await ctx.plugin(ToolFs)
  await ctx.plugin(ApprovalService)
  await ctx.plugin(AgentLoop, {})
  ctx.llm.registerAdapter(['mock'], new MockAdapter(script))
  return { ctx, parentId: brandString<SessionId>('supervisor-parent') }
}

function toolResultTexts(events: readonly SessionEvent[]): string[] {
  return events
    .filter((event): event is SessionEvent<'tool/result'> => event.type === 'tool/result')
    .map(event => event.data.message.content
      .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
      .map(block => block.text)
      .join(''))
}

describe('subagent sandboxModeOverride, pre-wake delegatedApproval, and environment persistence', () => {
  it.each(['workspace-write', 'danger-full-access'] as const)(
    'clamps child to read-only before first turn even when parent is %s',
    async (parentMode) => {
      const blocked = join(workspace, `clamped-${parentMode}.txt`)
      const script: Script = [
        toolCallResponse('write', 'write', { file_path: blocked, content: 'must not write' }),
        textResponse('read-only child done'),
      ]
      const { ctx, parentId } = await createRuntime(script)
      const parent = await ctx.agentLoop.create(parentId, { provider: 'mock', model: 'mock' }, { cwd: workspace })
      setSandboxMode(parent.session, parentMode)
      if (parentMode === 'danger-full-access') {
        ;(parent.session.append as unknown as (type: string, data: unknown) => void)(
          'permission/preset',
          { preset: 'danger-full-access' },
        )
        ctx.provide('permissionPresets', {
          current: (session: Session) => session === parent.session ? 'danger-full-access' : 'custom',
        } as never)
      }

      const activation = await ctx.subagents.startActivation({
        provider: 'spawn',
        label: 'Read-only explorer',
        parent,
        prompt: [{ type: 'text', text: 'Inspect workspace' }],
        signal: new AbortController().signal,
        delivery: 'caller',
        sandboxModeOverride: 'read-only',
      })

      const result = await activation.result
      expect(result.stopReason).toBe('completed')
      await expect(readFile(blocked, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })

      using observed = await ctx.sessionQuery.observeSession(activation.childId)
      expect(toolResultTexts(observed.events).join('\n')).toContain(READ_ONLY_DENIAL)
      expect(observed.events.find(e => e.type === 'sandbox/mode')?.data).toEqual({
        mode: 'read-only',
        source: 'delegation',
      })
      // Clamped child must NOT inherit parent's danger-full-access preset identity.
      expect(observed.events.filter(e => e.type === 'permission/preset')).toEqual([])
      const descriptor = foldSubagentDescriptor(observed.events)
      expect(descriptor).toMatchObject({
        version: MANAGED_SUBAGENT_DESCRIPTOR_VERSION,
        mode: 'continuable',
        provider: 'spawn',
        label: 'Read-only explorer',
        sandboxModeOverride: 'read-only',
      })
    },
  )

  it('binds delegatedApproval before waking the child so its very first turn bubbles approvals to parent without race', async () => {
    const escalatedFile = join(workspace, 'first-turn-approved.txt')
    const script: Script = [
      toolCallResponse('write-1', 'write', {
        file_path: escalatedFile,
        content: 'approved on first turn',
        sandbox_permissions: 'workspace-write',
        justification: 'Need write permission for first-turn change',
      }),
      textResponse('first turn write completed'),
    ]
    const { ctx, parentId } = await createRuntime(script)
    const parent = await ctx.agentLoop.create(parentId, { provider: 'mock', model: 'mock' }, { cwd: workspace })
    expect(ctx.approval.policyOf(parent.session)).toBe('ask')

    const seenApprovals: ApprovalRequestEvent[] = []
    ctx.on('approval/request', async (req): Promise<ApprovalOutcome> => {
      seenApprovals.push(req)
      return 'allowed-once'
    })

    const activation = await ctx.subagents.startActivation({
      provider: 'spawn',
      label: 'Delegated writer',
      parent,
      prompt: [{ type: 'text', text: 'Write file with escalation' }],
      signal: new AbortController().signal,
      delivery: 'caller',
      sandboxModeOverride: 'read-only',
      delegatedApproval: true,
    })

    const result = await activation.result
    expect(result.stopReason).toBe('completed')
    expect(await readFile(escalatedFile, 'utf8')).toBe('approved on first turn')
    expect(seenApprovals).toHaveLength(1)
    expect(seenApprovals[0]?.agent).toBe(parent)
    expect(seenApprovals[0]).toMatchObject({
      toolName: 'write',
      requester: {
        sessionId: activation.childId,
        label: 'Delegated writer',
        cwd: workspace,
        call: { callId: 'write-1', name: 'write' },
      },
    })

    // Audit events live on child, never on parent; descriptor persists delegatedApproval: true.
    expect(parent.session.snapshotEvents().filter(e => e.type.startsWith('approval/'))).toEqual([])
    using observed = await ctx.sessionQuery.observeSession(activation.childId)
    expect(observed.events.filter(e => e.type === 'approval/decided').map(e => e.data.outcome)).toEqual(['allowed-once'])
    expect(foldSubagentDescriptor(observed.events)).toMatchObject({
      version: MANAGED_SUBAGENT_DESCRIPTOR_VERSION,
      delegatedApproval: true,
      sandboxModeOverride: 'read-only',
    })
  })

  it('automatically re-binds delegatedApproval when restoring a persisted child after host reload', async () => {
    const secondTurnFile = join(workspace, 'post-reload-approved.txt')
    // Session 1: create child with delegatedApproval: true and sandboxModeOverride: 'read-only'.
    const first = await createRuntime([textResponse('initial turn done')])
    const parent1 = await first.ctx.agentLoop.create(first.parentId, { provider: 'mock', model: 'mock' }, { cwd: workspace })

    const activation = await first.ctx.subagents.startActivation({
      provider: 'spawn',
      label: 'Reloadable worker',
      parent: parent1,
      prompt: [{ type: 'text', text: 'Initial step' }],
      signal: new AbortController().signal,
      delivery: 'caller',
      sandboxModeOverride: 'read-only',
      delegatedApproval: true,
    })
    await activation.result
    const childId = activation.childId
    // Flush parent catalog & dispose entire host context to simulate a full process restart/reload.
    await first.ctx.sessions.flush(parent1.session)
    await first.ctx.fiber.dispose()
    contexts.pop()

    // Session 2: fresh Context over the same JSONL persistence directory.
    const second = await createRuntime([
      toolCallResponse('write-after-reload', 'write', {
        file_path: secondTurnFile,
        content: 'approved after reload',
        sandbox_permissions: 'workspace-write',
        justification: 'Write after reload requires owner confirmation',
      }),
      textResponse('resumed turn done'),
    ])
    const { agent: parent2 } = await second.ctx.agents.resume({
      resumeSessionId: first.parentId,
      agentOptions: { provider: 'mock', model: 'mock' },
    })

    const seenAfterReload: ApprovalRequestEvent[] = []
    second.ctx.on('approval/request', async (req): Promise<ApprovalOutcome> => {
      seenAfterReload.push(req)
      return 'allowed-once'
    })

    // Resume the cold persisted child via sendMessage — no manual enableDelegatedRequests / bindDelegatedRequester!
    await second.ctx.subagents.sendMessage(
      parent2,
      childId,
      [{ type: 'text', text: 'Now write file after reload' }],
      { signal: new AbortController().signal },
    )
    await second.ctx.subagents.waitForTreeWork(parent2)

    expect(await readFile(secondTurnFile, 'utf8')).toBe('approved after reload')
    expect(seenAfterReload).toHaveLength(1)
    expect(seenAfterReload[0]?.agent).toBe(parent2)
    expect(seenAfterReload[0]).toMatchObject({
      toolName: 'write',
      requester: {
        sessionId: childId,
        label: 'Reloadable worker',
        cwd: workspace,
        call: { callId: 'write-after-reload', name: 'write' },
      },
    })
  })

  it('persists spec.environment.cwd and spec.environment.agentPreset into child header and runtime workingDirectory', async () => {
    const targetProject = join(rootDir, 'target-project')
    await mkdir(targetProject, { recursive: true })
    const resolvedTarget = await realpath(targetProject)
    const mountedPresets: string[] = []

    const { ctx, parentId } = await createRuntime([textResponse('env child done')])
    ctx.provide('agentPresets', {
      mount: async (_childCtx: Context, preset: string) => { mountedPresets.push(preset) },
      composeFrom: () => {},
      composedPreset: () => 'dsh-bot',
    } as never)

    const parent = await ctx.agentLoop.create(parentId, { provider: 'mock', model: 'mock' }, { cwd: workspace })
    let observedLiveCwd: string | undefined
    let observedHeaderCwd: string | undefined
    let observedHeaderPreset: string | undefined
    ctx.on('subagent/start', (info) => {
      const child = ctx.agents.get(info.id)
      if (child !== undefined) {
        observedLiveCwd = ctx.workingDirectory.get(child.session)
        observedHeaderCwd = child.session.header.cwd
        observedHeaderPreset = child.session.header.agentPreset
      }
    })

    const activation = await ctx.subagents.startActivation({
      provider: 'spawn',
      label: 'Managed project worker',
      parent,
      prompt: [{ type: 'text', text: 'Work in target project' }],
      signal: new AbortController().signal,
      delivery: 'caller',
      environment: {
        cwd: resolvedTarget,
        agentPreset: 'dsh-bot-worker',
      },
    })

    await activation.result

    expect(mountedPresets).toEqual(['dsh-bot-worker'])
    expect(observedHeaderCwd).toBe(resolvedTarget)
    expect(observedHeaderPreset).toBe('dsh-bot-worker')
    expect(observedLiveCwd).toBe(resolvedTarget)

    using observed = await ctx.sessionQuery.observeSession(activation.childId)
    expect(observed.header.cwd).toBe(resolvedTarget)
    expect(observed.header.agentPreset).toBe('dsh-bot-worker')
    expect(foldSubagentDescriptor(observed.events)).toMatchObject({
      version: MANAGED_SUBAGENT_DESCRIPTOR_VERSION,
      agentPreset: 'dsh-bot-worker',
    })
  })
})
