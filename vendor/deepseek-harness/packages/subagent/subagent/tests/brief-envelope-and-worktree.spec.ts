import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  finalizeIsolatedSubagentWorktree,
  prepareIsolatedWorktree,
  SUBAGENT_SEED_REF_PREFIX,
  SubagentBriefTracker,
  SubagentError,
} from '../src/index.ts'

function initGitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'w4-subagent-wt-'))
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' })
  git('init')
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'Test User')
  git('config', 'core.autocrlf', 'false')
  writeFileSync(join(dir, 'tracked.txt'), 'v1\n', 'utf8')
  git('add', 'tracked.txt')
  git('commit', '-m', 'initial')
  return dir
}

describe('SubagentBriefTracker three-state envelope invariants', () => {
  it('enforces final as absorbing state per (runId, generation) while accepting higher generations and new runIds', () => {
    const tracker = new SubagentBriefTracker()

    const w1 = tracker.admit({
      rootRunId: 'root-1',
      runId: 'run-a',
      generation: 1,
      seq: 1,
      state: 'working',
      summary: 'Analyzing files',
    })
    expect(w1.accepted).toBe(true)

    const f1 = tracker.admit({
      rootRunId: 'root-1',
      runId: 'run-a',
      generation: 1,
      seq: 2,
      state: 'final',
      summary: 'Done',
      outcome: 'succeeded',
    })
    expect(f1.accepted).toBe(true)

    // Late working or duplicate final on same (runId, generation) MUST be absorbed/rejected
    const lateWorking = tracker.admit({
      rootRunId: 'root-1',
      runId: 'run-a',
      generation: 1,
      seq: 3,
      state: 'working',
      summary: 'Late heartbeat',
    })
    expect(lateWorking).toMatchObject({ accepted: false, code: 'already_finalized' })

    const dupFinal = tracker.admit({
      rootRunId: 'root-1',
      runId: 'run-a',
      generation: 1,
      seq: 4,
      state: 'final',
      summary: 'Duplicate final',
      outcome: 'succeeded',
    })
    expect(dupFinal).toMatchObject({ accepted: false, code: 'already_finalized' })

    // Higher generation on same runId MUST be accepted
    const gen2 = tracker.admit({
      rootRunId: 'root-1',
      runId: 'run-a',
      generation: 2,
      seq: 1,
      state: 'working',
      summary: 'Follow-up turn',
    })
    expect(gen2.accepted).toBe(true)

    // Older generation is rejected as stale_generation
    const staleGen = tracker.admit({
      rootRunId: 'root-1',
      runId: 'run-a',
      generation: 1,
      seq: 5,
      state: 'working',
      summary: 'Stale gen',
    })
    expect(staleGen).toMatchObject({ accepted: false, code: 'stale_generation' })

    // Distinct runId is accepted independently
    const otherRun = tracker.admit({
      rootRunId: 'root-1',
      runId: 'run-b',
      generation: 1,
      seq: 1,
      state: 'working',
      summary: 'Sibling worker',
    })
    expect(otherRun.accepted).toBe(true)
  })

  it('hard-rejects succeeded final while mandatory needs_you decision remains unresolved', () => {
    const tracker = new SubagentBriefTracker()

    expect(tracker.admit({
      rootRunId: 'root-1',
      runId: 'run-dec',
      generation: 1,
      seq: 1,
      state: 'needs_you',
      summary: 'Need approval for migration',
      decisionId: 'dec-42',
      revision: 2,
    }).accepted).toBe(true)

    // Succeeded final MUST be rejected while dec-42 is open
    const blockedFinal = tracker.admit({
      rootRunId: 'root-1',
      runId: 'run-dec',
      generation: 1,
      seq: 2,
      state: 'final',
      summary: 'Claimed success anyway',
      outcome: 'succeeded',
    })
    expect(blockedFinal).toMatchObject({ accepted: false, code: 'unresolved_mandatory_decision' })
    expect(tracker.getSlot('run-dec', 1)?.finalized).toBe(false)

    // Stale revision does not resolve revision 2
    expect(tracker.resolveDecision('run-dec', 1, 'dec-42', 1)).toBe(false)
    // Exact revision resolves dec-42
    expect(tracker.resolveDecision('run-dec', 1, 'dec-42', 2)).toBe(true)

    // Now succeeded final is accepted and locks the slot
    const acceptedFinal = tracker.admit({
      rootRunId: 'root-1',
      runId: 'run-dec',
      generation: 1,
      seq: 3,
      state: 'final',
      summary: 'Completed after user approval',
      outcome: 'succeeded',
    })
    expect(acceptedFinal.accepted).toBe(true)
    expect(tracker.getSlot('run-dec', 1)?.finalized).toBe(true)
  })

  it('permits aborted/failed final even while a needs_you decision is unresolved', () => {
    const tracker = new SubagentBriefTracker()
    tracker.admit({
      rootRunId: 'root-1',
      runId: 'run-abort',
      generation: 1,
      seq: 1,
      state: 'needs_you',
      summary: 'Waiting on user',
      decisionId: 'dec-99',
      revision: 1,
    })
    const aborted = tracker.admit({
      rootRunId: 'root-1',
      runId: 'run-abort',
      generation: 1,
      seq: 2,
      state: 'final',
      summary: 'Cancelled by user',
      outcome: 'aborted',
    })
    expect(aborted.accepted).toBe(true)
  })
})

describe('prepareIsolatedWorktree unified primitive', () => {
  it('captures working-tree dirty edits and untracked files via SUBAGENT_SEED_REF_PREFIX and enforces dirty caps', async () => {
    const repo = initGitRepo()
    try {
      writeFileSync(join(repo, 'tracked.txt'), 'v2-dirty\n', 'utf8')
      writeFileSync(join(repo, 'untracked.txt'), 'hello-untracked\n', 'utf8')

      // Enforce maxDirtyFiles cap
      await expect(prepareIsolatedWorktree({
        cwd: repo,
        reservationId: 'cap-test',
        baseMode: 'working-tree',
        maxDirtyFiles: 1,
      })).rejects.toMatchObject({ code: 'WORKTREE_DIRTY_TOO_LARGE' } satisfies Partial<SubagentError>)

      const spec = await prepareIsolatedWorktree({
        cwd: repo,
        reservationId: 'res-42',
        baseMode: 'working-tree',
        maxDirtyFiles: 10,
        maxDirtyBytes: 1024 * 1024,
      })
      expect(spec.baseMode).toBe('working-tree')
      expect(spec.branch).toContain('res-42')
      expect(spec.seedRef?.startsWith(SUBAGENT_SEED_REF_PREFIX)).toBe(true)
      expect(spec.includedDirtyFiles).toBe(2)
      expect(readFileSync(join(spec.path, 'tracked.txt'), 'utf8')).toBe('v2-dirty\n')
      expect(readFileSync(join(spec.path, 'untracked.txt'), 'utf8')).toBe('hello-untracked\n')

      const outcome = await finalizeIsolatedSubagentWorktree(spec)
      expect(outcome.status).toBe('cleaned')
      expect(existsSync(spec.path)).toBe(false)
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })
})
