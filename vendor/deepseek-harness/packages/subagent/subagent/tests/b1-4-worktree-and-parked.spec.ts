import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import * as SubagentSpawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import SubagentRuntime, {
  createIsolatedSubagentWorktree,
  finalizeIsolatedSubagentWorktree,
  isSessionParked,
  rollbackIsolatedSubagentWorktree,
  SUBAGENT_SEED_REF_PREFIX,
} from '../src/index.ts'
import { mountWorkingDirectoryFixture } from './working-directory-fixture.ts'

const execFileAsync = promisify(execFile)

const TEST_GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_TERMINAL_PROMPT: '0',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
  GIT_AUTHOR_NAME: 'K6 Test',
  GIT_AUTHOR_EMAIL: 'k6@wisle.local',
  GIT_COMMITTER_NAME: 'K6 Test',
  GIT_COMMITTER_EMAIL: 'k6@wisle.local',
}

async function git(args: readonly string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-c', 'core.fsmonitor=false', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    env: TEST_GIT_ENV,
  })
  return stdout.trim()
}

const tempRoots: Array<{ dir: string; dispose?: () => Promise<void> }> = []

afterEach(async () => {
  for (const entry of tempRoots.splice(0).reverse()) {
    await entry.dispose?.()
    rmSync(entry.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

function makeTempDir(prefix: string): string {
  const base = process.env['WISLE_QA_TMP_DIR'] ?? tmpdir()
  mkdirSync(base, { recursive: true })
  const dir = mkdtempSync(join(base, prefix))
  tempRoots.push({ dir })
  return dir
}

async function initGitRepo(): Promise<{ repoDir: string; baseCommit: string }> {
  const repoDir = realpathSync.native(makeTempDir('dsh-k6-wt-'))
  await git(['init'], repoDir)
  writeFileSync(join(repoDir, 'README.md'), 'initial\n', 'utf8')
  writeFileSync(join(repoDir, 'staged.txt'), 'v0\n', 'utf8')
  await git(['add', 'README.md', 'staged.txt'], repoDir)
  await git(['commit', '-m', 'init'], repoDir)
  const baseCommit = await git(['rev-parse', 'HEAD'], repoDir)
  return { repoDir, baseCommit }
}

describe('K6 working-tree worktree seeding & security hardening', () => {
  it('captures staged, unstaged, and untracked edits without mutating parent index and releases seedRef on settle', { timeout: 20_000 }, async () => {
    const { repoDir, baseCommit } = await initGitRepo()
    writeFileSync(join(repoDir, 'staged.txt'), 'staged-v1\n', 'utf8')
    await git(['add', 'staged.txt'], repoDir)
    writeFileSync(join(repoDir, 'README.md'), 'unstaged-v1\n', 'utf8')
    writeFileSync(join(repoDir, 'new-file.txt'), 'untracked-v1\n', 'utf8')

    const parentCachedBefore = await git(['diff', '--cached'], repoDir)
    const parentStatusBefore = await git(['status', '--porcelain'], repoDir)

    const spec = await createIsolatedSubagentWorktree(repoDir, {
      nameHint: 'seed-worker',
      baseMode: 'working-tree',
    })
    expect(spec.baseMode).toBe('working-tree')
    expect(spec.includedDirtyFiles).toBe(3)
    expect(spec.seedCommit).toBeTruthy()
    expect(spec.seedCommit).not.toBe(baseCommit)
    expect(spec.seedRef).toBe(`${SUBAGENT_SEED_REF_PREFIX}${spec.branch}`)
    expect(readFileSync(join(spec.path, 'staged.txt'), 'utf8').replaceAll('\r\n', '\n')).toBe('staged-v1\n')
    expect(readFileSync(join(spec.path, 'README.md'), 'utf8').replaceAll('\r\n', '\n')).toBe('unstaged-v1\n')
    expect(readFileSync(join(spec.path, 'new-file.txt'), 'utf8').replaceAll('\r\n', '\n')).toBe('untracked-v1\n')

    // Parent repository index & working tree stay completely untouched.
    expect(await git(['rev-parse', 'HEAD'], repoDir)).toBe(baseCommit)
    expect(await git(['diff', '--cached'], repoDir)).toBe(parentCachedBefore)
    expect(await git(['status', '--porcelain'], repoDir)).toBe(parentStatusBefore)

    // Untouched seeded worktree is reclaimed and its seedRef is deleted.
    const outcome = await finalizeIsolatedSubagentWorktree(spec)
    expect(outcome.status).toBe('cleaned')
    expect(existsSync(spec.path)).toBe(false)
    expect(await git(['for-each-ref', SUBAGENT_SEED_REF_PREFIX], repoDir)).toBe('')
  })

  it('fails closed with WORKTREE_DIRTY_TOO_LARGE when dirty caps are exceeded', { timeout: 20_000 }, async () => {
    const { repoDir } = await initGitRepo()
    writeFileSync(join(repoDir, 'a.txt'), '1234567890', 'utf8')
    writeFileSync(join(repoDir, 'b.txt'), '1234567890', 'utf8')

    await expect(createIsolatedSubagentWorktree(repoDir, {
      baseMode: 'working-tree',
      maxDirtyFiles: 1,
    })).rejects.toMatchObject({ code: 'WORKTREE_DIRTY_TOO_LARGE' })

    await expect(createIsolatedSubagentWorktree(repoDir, {
      baseMode: 'working-tree',
      maxDirtyBytes: 5,
    })).rejects.toMatchObject({ code: 'WORKTREE_DIRTY_TOO_LARGE' })

    expect(await git(['for-each-ref', SUBAGENT_SEED_REF_PREFIX], repoDir)).toBe('')
  })

  it('rejects symlinked .agents/worktrees pool and cleans seedRef on rollback', { timeout: 20_000 }, async () => {
    const { repoDir } = await initGitRepo()
    const outside = makeTempDir('dsh-k6-outside-')
    mkdirSync(join(repoDir, '.agents'), { recursive: true })
    symlinkSync(outside, join(repoDir, '.agents', 'worktrees'), process.platform === 'win32' ? 'junction' : 'dir')

    await expect(createIsolatedSubagentWorktree(repoDir, { nameHint: 'escape' }))
      .rejects.toMatchObject({ code: 'WORKTREE_CREATE_FAILED' })

    rmSync(join(repoDir, '.agents', 'worktrees'), { recursive: true, force: true })
    writeFileSync(join(repoDir, 'dirty.txt'), 'abc\n', 'utf8')
    const spec = await createIsolatedSubagentWorktree(repoDir, { baseMode: 'working-tree' })
    await rollbackIsolatedSubagentWorktree(spec)
    expect(existsSync(spec.path)).toBe(false)
    expect(await git(['for-each-ref', SUBAGENT_SEED_REF_PREFIX], repoDir)).toBe('')
  })
})

describe('K6 durable parked interrupt semantics', () => {
  it('persists subagent/parked event on interrupt, prevents auto-wake on settlement, and unparks only explicitly resumed target', { timeout: 20_000 }, async () => {
    const persistenceDir = makeTempDir('dsh-k6-parked-')
    const ctx = new Context()
    tempRoots.push({ dir: persistenceDir, dispose: () => ctx.fiber.dispose() })

    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(JsonlSessionPersistence, { root: persistenceDir })
    await ctx.plugin(AgentLoop, { agents: [] })
    await mountWorkingDirectoryFixture(ctx)
    await ctx.plugin(SubagentRuntime)
    await ctx.plugin(SubagentSpawn, { providerName: 'spawn' })

    const childHold = Promise.withResolvers<void>()
    const grandchildHold = Promise.withResolvers<void>()
    let turnIndex = 0
    class GatedK6Adapter extends LlmAdapter {
      override async resolveModel(provider: string, model: string) {
        return { provider, id: model, name: model, inputModalities: ['text'] as const }
      }
      override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        const myTurn = ++turnIndex
        if (myTurn === 1 || myTurn === 2) {
          const gate = myTurn === 1 ? childHold.promise : grandchildHold.promise
          if (!options.signal?.aborted) {
            await new Promise<void>((resolve) => {
              const done = () => resolve()
              void gate.then(done)
              options.signal?.addEventListener('abort', done, { once: true })
            })
          }
          if (options.signal?.aborted) {
            yield { type: 'finish', reason: { kind: 'aborted' } }
            return
          }
          yield { type: 'text-delta', text: myTurn === 1 ? 'child initial' : 'grandchild initial' }
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }
        yield { type: 'text-delta', text: 'child resumed cleanly' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    ctx.llm.registerAdapter(['mock'], new GatedK6Adapter())

    const root = await ctx.agentLoop.create(SessionId('root-park-test'), {
      provider: 'mock',
      model: 'mock',
    })
    const childRun = await ctx.subagents.startActivation({
      provider: 'spawn',
      label: 'child',
      name: 'worker-a',
      prompt: [{ type: 'text', text: 'start child' }],
      parent: root,
      maxDepth: 2,
      signal: new AbortController().signal,
      delivery: 'parent',
    })
    const liveChild = ctx.agents.get(childRun.childId)
    expect(liveChild).toBeDefined()
    await vi.waitFor(() => { expect(turnIndex).toBeGreaterThanOrEqual(1) })

    const grandchildRun = await ctx.subagents.startActivation({
      provider: 'spawn',
      label: 'grandchild',
      name: 'grand-b',
      prompt: [{ type: 'text', text: 'start grandchild' }],
      parent: liveChild!,
      maxDepth: 2,
      signal: new AbortController().signal,
      delivery: 'parent',
    })
    const liveGrandchild = ctx.agents.get(grandchildRun.childId)
    expect(liveGrandchild).toBeDefined()
    await vi.waitFor(() => { expect(turnIndex).toBeGreaterThanOrEqual(2) })

    // Cascade-interrupt child and grandchild while both are live.
    ctx.subagents.interrupt(childRun.childId, { kind: 'ancestor', agent: root }, { cascade: true })
    expect(ctx.subagents.isParked(childRun.childId)).toBe(true)
    expect(ctx.subagents.isParked(grandchildRun.childId)).toBe(true)
    expect(isSessionParked(liveChild!.session.snapshotEvents())).toBe(true)
    expect(isSessionParked(liveGrandchild!.session.snapshotEvents())).toBe(true)
    childHold.resolve()
    grandchildHold.resolve()
    await liveGrandchild!.whenIdle()
    await liveChild!.whenIdle()

    // Explicitly sending a message to child unparks ONLY child, NOT grandchild.
    await ctx.subagents.sendMessage(root, childRun.childId, [{ type: 'text', text: 'resume child only' }], {
      signal: new AbortController().signal,
    })
    const resumedChild = ctx.agents.get(childRun.childId) ?? liveChild!
    await resumedChild.whenIdle()
    expect(ctx.subagents.isParked(childRun.childId)).toBe(false)
    expect(isSessionParked(resumedChild.session.snapshotEvents())).toBe(false)
    expect(ctx.subagents.isParked(grandchildRun.childId)).toBe(true)
    expect(isSessionParked(liveGrandchild!.session.snapshotEvents())).toBe(true)
    // Grandchild must not have run another LLM turn.
    expect(turnIndex).toBe(3)
  })
})
