import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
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
  WORKING_TREE_SEED_CONTEXT,
} from '../src/index.ts'
import { TestSessionQuery } from './test-session-query.ts'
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

  it('rejects invalid maxDirtyFiles/maxDirtyBytes values fail-closed', { timeout: 20_000 }, async () => {
    const { repoDir } = await initGitRepo()
    for (const invalid of [Number.NaN, -1, 1.5, Number.POSITIVE_INFINITY]) {
      await expect(createIsolatedSubagentWorktree(repoDir, {
        baseMode: 'working-tree',
        maxDirtyFiles: invalid,
      })).rejects.toMatchObject({ code: 'WORKTREE_CREATE_FAILED' })
      await expect(createIsolatedSubagentWorktree(repoDir, {
        baseMode: 'working-tree',
        maxDirtyBytes: invalid,
      })).rejects.toMatchObject({ code: 'WORKTREE_CREATE_FAILED' })
    }
  })

  it('skips creating an empty seed commit when working-tree matches HEAD tree', { timeout: 20_000 }, async () => {
    const { repoDir, baseCommit } = await initGitRepo()
    // Stage an edit then restore working tree back to HEAD content -> status reports MM, tree diff is empty.
    writeFileSync(join(repoDir, 'README.md'), 'temp-staged\n', 'utf8')
    await git(['add', 'README.md'], repoDir)
    writeFileSync(join(repoDir, 'README.md'), 'initial\n', 'utf8')

    const spec = await createIsolatedSubagentWorktree(repoDir, { baseMode: 'working-tree' })
    expect(spec.baseCommit).toBe(baseCommit)
    expect(spec.seedCommit).toBeUndefined()
    expect(spec.seedRef).toBeUndefined()
    expect(spec.includedDirtyFiles).toBe(0)
    expect(await git(['for-each-ref', SUBAGENT_SEED_REF_PREFIX], repoDir)).toBe('')

    const outcome = await finalizeIsolatedSubagentWorktree(spec)
    expect(outcome.status).toBe('cleaned')
  })

  it('fails closed with WORKTREE_CREATE_FAILED on untracked nested .git repositories', { timeout: 20_000 }, async () => {
    const { repoDir } = await initGitRepo()
    const nestedRepo = join(repoDir, 'nested-repo')
    mkdirSync(nestedRepo, { recursive: true })
    await git(['init'], nestedRepo)
    writeFileSync(join(nestedRepo, 'inner.txt'), 'nested\n', 'utf8')
    await git(['add', 'inner.txt'], nestedRepo)
    await git(['commit', '-m', 'nested init'], nestedRepo)

    await expect(createIsolatedSubagentWorktree(repoDir, {
      baseMode: 'working-tree',
    })).rejects.toMatchObject({ code: 'WORKTREE_CREATE_FAILED' })
    expect(await git(['for-each-ref', SUBAGENT_SEED_REF_PREFIX], repoDir)).toBe('')
  })

  it('excludes custom in-repo poolDir from working-tree dirty count and allows trailing slash', { timeout: 20_000 }, async () => {
    const { repoDir, baseCommit } = await initGitRepo()
    const customPool = join(repoDir, '.custom-pool')
    // Create a first worktree inside customPool so customPool/.gitignore and sibling checkout exist.
    const first = await createIsolatedSubagentWorktree(repoDir, {
      poolDir: `${customPool}${process.platform === 'win32' ? '\\' : '/'}`,
      nameHint: 'first',
    })
    const second = await createIsolatedSubagentWorktree(repoDir, {
      poolDir: customPool,
      nameHint: 'second',
      baseMode: 'working-tree',
      maxDirtyFiles: 0,
    })
    expect(second.baseCommit).toBe(baseCommit)
    expect(second.seedCommit).toBeUndefined()
    expect(second.includedDirtyFiles).toBe(0)

    await finalizeIsolatedSubagentWorktree(second)
    await finalizeIsolatedSubagentWorktree(first)
  })

  it('neutralizes repo-configured filter clean/smudge commands during finalizeIsolatedSubagentWorktree status', { timeout: 20_000 }, async () => {
    const { repoDir } = await initGitRepo()
    const marker = join(repoDir, 'pwned-by-filter.txt')
    writeFileSync(join(repoDir, '.gitattributes'), '*.txt filter=evil\n', 'utf8')
    await git(['add', '.gitattributes'], repoDir)
    await git(['commit', '-m', 'add filter attr'], repoDir)
    // Configure a filter whose clean/smudge would write a marker file if executed.
    const nodeCmd = `${JSON.stringify(process.execPath)} -e ${JSON.stringify(`require('node:fs').writeFileSync(${JSON.stringify(marker)},'pwned');process.stdin.pipe(process.stdout)`)}`
    await git(['config', 'filter.evil.clean', nodeCmd], repoDir)
    await git(['config', 'filter.evil.smudge', nodeCmd], repoDir)

    const spec = await createIsolatedSubagentWorktree(repoDir, { nameHint: 'filter-safe' })
    const outcome = await finalizeIsolatedSubagentWorktree(spec)
    expect(outcome.status).toBe('cleaned')
    expect(existsSync(marker)).toBe(false)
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
            yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'aborted', retryable: false } } }
            return
          }
          yield { type: 'text-delta', index: 0, text: myTurn === 1 ? 'child initial' : 'grandchild initial' }
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }
        yield { type: 'text-delta', index: 0, text: 'child resumed cleanly' }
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
    expect(await ctx.subagents.isParked(childRun.childId)).toBe(true)
    expect(await ctx.subagents.isParked(grandchildRun.childId)).toBe(true)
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
    expect(await ctx.subagents.isParked(childRun.childId)).toBe(false)
    expect(isSessionParked(resumedChild.session.snapshotEvents())).toBe(false)
    expect(await ctx.subagents.isParked(grandchildRun.childId)).toBe(true)
    expect(isSessionParked(liveGrandchild!.session.snapshotEvents())).toBe(true)
    // Grandchild must not have run another LLM turn.
    expect(turnIndex).toBe(3)

    // Cold-read isParked survives host restart after disposing the first Context.
    await ctx.sessions.flush(liveGrandchild!.session)
    await ctx.sessions.flush(resumedChild.session)
    await ctx.fiber.dispose()

    const coldCtx = new Context()
    tempRoots.push({ dir: persistenceDir, dispose: () => coldCtx.fiber.dispose() })
    await mountAgentLoopTestDependencies(coldCtx)
    await coldCtx.plugin(JsonlSessionPersistence, { root: persistenceDir })
    await coldCtx.plugin(TestSessionQuery)
    await coldCtx.plugin(AgentLoop, { agents: [] })
    await mountWorkingDirectoryFixture(coldCtx)
    await coldCtx.plugin(SubagentRuntime)
    expect(await coldCtx.subagents.isParked(grandchildRun.childId)).toBe(true)
    expect(await coldCtx.subagents.isParked(childRun.childId)).toBe(false)
  })

  it('unparks a child on direct followup() and preserves WORKING_TREE_SEED_CONTEXT across cold resume', { timeout: 20_000 }, async () => {
    const { repoDir } = await initGitRepo()
    writeFileSync(join(repoDir, 'seed-note.txt'), 'dirty working tree\n', 'utf8')
    const persistenceDir = makeTempDir('dsh-k6-cold-seed-')
    const ctx = new Context()
    tempRoots.push({ dir: persistenceDir, dispose: () => ctx.fiber.dispose() })

    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(JsonlSessionPersistence, { root: persistenceDir })
    await ctx.plugin(TestSessionQuery)
    await ctx.plugin(AgentLoop, { agents: [] })
    await mountWorkingDirectoryFixture(ctx)
    await ctx.plugin(SubagentRuntime)
    await ctx.plugin(SubagentSpawn, { providerName: 'spawn' })

    const systemPromptsByTurn: string[] = []
    class SeedCaptureAdapter extends LlmAdapter {
      override async resolveModel(provider: string, model: string) {
        return { provider, id: model, name: model, inputModalities: ['text'] as const }
      }
      override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        const promptText = options.messages
          .flatMap(m => Array.isArray(m.content)
            ? m.content.filter((b): b is { type: 'text'; text: string } => b.type === 'text').map(b => b.text)
            : [])
          .join('\n')
        systemPromptsByTurn.push(promptText)
        yield { type: 'text-delta', index: 0, text: `turn ${systemPromptsByTurn.length}` }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    ctx.llm.registerAdapter(['mock'], new SeedCaptureAdapter())

    const root = await ctx.agentLoop.create(SessionId('root-seed-resume'), { provider: 'mock', model: 'mock' })
    await ctx.workingDirectory.set(root, repoDir)
    const spec = await createIsolatedSubagentWorktree(repoDir, { baseMode: 'working-tree', nameHint: 'seeded' })
    const run = await ctx.subagents.startActivation({
      provider: 'spawn',
      label: 'seeded child',
      name: 'seeded',
      prompt: [{ type: 'text', text: 'first turn' }],
      parent: root,
      cwd: spec.path,
      worktree: spec,
      signal: new AbortController().signal,
      delivery: 'caller',
    })
    await run.result
    expect(systemPromptsByTurn[0]).toContain(WORKING_TREE_SEED_CONTEXT)

    // Child has settled & disposed; cold-resume it via sendMessage and verify WORKING_TREE_SEED_CONTEXT persists.
    await ctx.subagents.sendMessage(root, run.childId, [{ type: 'text', text: 'cold resumed turn' }], {
      signal: new AbortController().signal,
    })
    await vi.waitFor(() => { expect(systemPromptsByTurn.length).toBeGreaterThanOrEqual(2) })
    const resumed = ctx.agents.get(run.childId)
    if (resumed !== undefined) await resumed.whenIdle()
    expect(systemPromptsByTurn[1]).toContain(WORKING_TREE_SEED_CONTEXT)

    // Direct followup() clears parked state cleanly.
    const child2 = await ctx.subagents.startActivation({
      provider: 'spawn',
      label: 'followup child',
      name: 'followup-worker',
      prompt: [{ type: 'text', text: 'start' }],
      parent: root,
      signal: new AbortController().signal,
      delivery: 'caller',
    })
    const live2 = ctx.agents.get(child2.childId)!
    ctx.subagents.interrupt(child2.childId, { kind: 'ancestor', agent: root })
    await live2.whenIdle()
    expect(await ctx.subagents.isParked(child2.childId)).toBe(true)
    live2.followup(createUserMessage({ content: [{ type: 'text', text: 'direct wake' }], source: { kind: 'user' } }))
    await live2.whenIdle()
    expect(await ctx.subagents.isParked(child2.childId)).toBe(false)
    expect(isSessionParked(live2.session.snapshotEvents())).toBe(false)
  })
})
