import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { execFileSync } from 'node:child_process'
import { registerHooks } from 'node:module'

// Provide a minimal fallback for @deepseek-ai/dsh-llm when vendor packages are not installed in the sandbox.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@deepseek-ai/dsh-llm') {
      try {
        return nextResolve(specifier, context)
      } catch {
        return {
          shortCircuit: true,
          url: 'data:text/javascript,export function createUserMessage(text){return {role:"user",content:text}}',
        }
      }
    }
    return nextResolve(specifier, context)
  },
})

const { normalizeProject, defaultIntegrationBranch } = await import('../lib/schema.js')
const { createProjectStore } = await import('../lib/store.js')
const { createWorktreeManager } = await import('../lib/worktree.js')
const { ProjectService } = await import('../lib/service.js')
const { createProjectsHttpHandler } = await import('../lib/http.js')

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

function makeGitFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-project-integration-'))
  const repo = path.join(root, 'repo')
  const dshHome = path.join(root, 'dsh-home')
  fs.mkdirSync(repo, { recursive: true })
  fs.mkdirSync(dshHome, { recursive: true })
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))

  git(repo, ['init', '-b', 'main'])
  git(repo, ['config', 'user.name', 'Test User'])
  git(repo, ['config', 'user.email', 'test@example.invalid'])
  git(repo, ['config', 'core.autocrlf', 'false'])
  fs.writeFileSync(path.join(repo, 'shared.txt'), 'line 1\nline 2\nline 3\n')
  fs.writeFileSync(path.join(repo, 'app.js'), 'export const version = 1\n')
  git(repo, ['add', '.'])
  git(repo, ['commit', '-m', 'initial commit'])

  return { root, repo, dshHome }
}

async function startTestServer(handler) {
  const server = http.createServer(async (req, res) => {
    const handled = await handler(req, res)
    if (!handled && !res.writableEnded) {
      res.statusCode = 404
      res.end('not found')
    }
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  const baseUrl = `http://127.0.0.1:${addr.port}`
  return {
    baseUrl,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

async function requestJson(baseUrl, method, urlPath, body) {
  const headers = {}
  if (method !== 'GET' && method !== 'HEAD') {
    headers['x-projects-api'] = '1'
  }
  if (body !== undefined) {
    headers['content-type'] = 'application/json'
  }
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  const data = await res.json()
  return { status: res.status, data }
}

test('schema normalizes verifyCommand, integrationBranch, and prBaseBranch', () => {
  const normalized = normalizeProject({
    id: 'p123',
    name: 'Demo',
    workspace: '/tmp/demo',
    verifyCommand: '  npm test  ',
    integrationBranch: 'dsh/custom/integration',
    prBaseBranch: 'develop',
  })
  assert.equal(normalized.verifyCommand, 'npm test')
  assert.equal(normalized.integrationBranch, 'dsh/custom/integration')
  assert.equal(normalized.prBaseBranch, 'develop')
  assert.equal(defaultIntegrationBranch('p123'), 'dsh/project-p123/integration')
})

test('read-only conflict matrix detects pairwise conflicts without touching main workspace checkout', async (t) => {
  const { repo, dshHome } = makeGitFixture(t)
  const mainHeadBefore = git(repo, ['rev-parse', 'HEAD'])
  const mainStatusBefore = git(repo, ['status', '--porcelain'])

  const store = createProjectStore({ home: dshHome })
  const worktree = createWorktreeManager(store)

  const project = normalizeProject({
    id: 'proj-matrix',
    name: 'Matrix Project',
    workspace: repo,
  })

  const wtA = await worktree.createTaskWorktree(project, { id: 't1', title: 'Task A', dependsOn: [] })
  fs.writeFileSync(path.join(wtA.path, 'shared.txt'), 'branch A change\nline 2\nline 3\n')
  git(wtA.path, ['add', 'shared.txt'])
  git(wtA.path, ['commit', '-m', 'task 1 edits shared.txt'])

  const wtB = await worktree.createTaskWorktree(project, { id: 't2', title: 'Task B', dependsOn: [] })
  fs.writeFileSync(path.join(wtB.path, 'shared.txt'), 'branch B change\nline 2\nline 3\n')
  git(wtB.path, ['add', 'shared.txt'])
  git(wtB.path, ['commit', '-m', 'task 2 edits shared.txt'])

  const wtC = await worktree.createTaskWorktree(project, { id: 't3', title: 'Task C', dependsOn: [] })
  fs.writeFileSync(path.join(wtC.path, 'clean.txt'), 'clean addition\n')
  git(wtC.path, ['add', 'clean.txt'])
  git(wtC.path, ['commit', '-m', 'task 3 adds clean.txt'])

  project.tasks = [
    { id: 't1', title: 'Task A', status: 'review', branch: wtA.branch, worktreePath: wtA.path, dependsOn: [] },
    { id: 't2', title: 'Task B', status: 'review', branch: wtB.branch, worktreePath: wtB.path, dependsOn: [] },
    { id: 't3', title: 'Task C', status: 'review', branch: wtC.branch, worktreePath: wtC.path, dependsOn: [] },
  ]

  const status = await worktree.getIntegrationStatus(project)
  assert.equal(status.available, true)
  assert.equal(status.integrationBranch, 'dsh/project-proj-matrix/integration')
  assert.equal(status.branches.length, 3)

  // Pairwise conflict between t1 and t2 on shared.txt
  const pairConflict = status.matrix.find(
    (c) => (c.leftTaskId === 't1' && c.rightTaskId === 't2') || (c.leftTaskId === 't2' && c.rightTaskId === 't1'),
  )
  assert.ok(pairConflict, 'expected pairwise conflict between t1 and t2')
  assert.equal(pairConflict.status, 'conflicts')
  assert.deepEqual(pairConflict.conflictFiles, ['shared.txt'])

  // t3 should have clean pairwise checks
  const t3Conflict = status.matrix.find(
    (c) => (c.leftTaskId === 't3' || c.rightTaskId === 't3') && c.status === 'conflicts',
  )
  assert.equal(t3Conflict, undefined)

  // Main workspace must be completely untouched
  assert.equal(git(repo, ['rev-parse', 'HEAD']), mainHeadBefore)
  assert.equal(git(repo, ['status', '--porcelain']), mainStatusBefore)
  assert.equal(git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']), 'main')
})

test('staging into integration branch merges clean tasks, aborts cleanly on conflict, and branches dependent tasks from integration tip', async (t) => {
  const { repo, dshHome } = makeGitFixture(t)
  const mainHeadBefore = git(repo, ['rev-parse', 'HEAD'])

  const store = createProjectStore({ home: dshHome })
  const worktree = createWorktreeManager(store)

  const project = normalizeProject({
    id: 'proj-stage',
    name: 'Stage Project',
    workspace: repo,
  })

  const wt1 = await worktree.createTaskWorktree(project, { id: 't1', title: 'Upstream Task', dependsOn: [] })
  fs.writeFileSync(path.join(wt1.path, 'shared.txt'), 'from task 1\nline 2\nline 3\n')
  fs.writeFileSync(path.join(wt1.path, 'upstream.txt'), 'upstream artifact\n')
  git(wt1.path, ['add', '.'])
  git(wt1.path, ['commit', '-m', 'task 1 commit'])

  const wt2 = await worktree.createTaskWorktree(project, { id: 't2', title: 'Conflicting Task', dependsOn: [] })
  fs.writeFileSync(path.join(wt2.path, 'shared.txt'), 'from task 2 conflict\nline 2\nline 3\n')
  git(wt2.path, ['add', '.'])
  git(wt2.path, ['commit', '-m', 'task 2 conflicting commit'])

  project.tasks = [
    { id: 't1', title: 'Upstream Task', status: 'review', branch: wt1.branch, worktreePath: wt1.path, dependsOn: [] },
    { id: 't2', title: 'Conflicting Task', status: 'review', branch: wt2.branch, worktreePath: wt2.path, dependsOn: [] },
    { id: 't3', title: 'Dependent Task', status: 'queued', dependsOn: ['t1'] },
  ]

  // Stage clean task t1
  const staged = await worktree.stageTaskBranches(project, ['t1'])
  assert.equal(staged.staged.length, 1)
  assert.equal(staged.staged[0].taskId, 't1')
  assert.equal(staged.integrationBranch, 'dsh/project-proj-stage/integration')
  const intPlan = worktree.integrationWorktreePlan(project)
  assert.equal(fs.existsSync(path.join(intPlan.path, 'upstream.txt')), true)
  const intHeadAfterT1 = git(intPlan.path, ['rev-parse', 'HEAD'])

  // Attempting to stage conflicting task t2 fails with conflictFiles and leaves integration worktree clean
  await assert.rejects(
    worktree.stageTaskBranches(project, ['t2']),
    (err) => {
      assert.equal(err.status, 409)
      assert.deepEqual(err.conflictFiles, ['shared.txt'])
      return true
    },
  )
  assert.equal(git(intPlan.path, ['status', '--porcelain']), '')
  assert.equal(git(intPlan.path, ['rev-parse', 'HEAD']), intHeadAfterT1)

  // Creating dependent task t3 worktree branches from updated integration tip, NOT stale main HEAD
  const wt3 = await worktree.createTaskWorktree(project, project.tasks[2])
  assert.equal(wt3.baseCommit, intHeadAfterT1)
  assert.equal(fs.existsSync(path.join(wt3.path, 'upstream.txt')), true)
  assert.equal(git(wt3.path, ['rev-parse', 'HEAD']), intHeadAfterT1)

  // Main workspace still untouched
  assert.equal(git(repo, ['rev-parse', 'HEAD']), mainHeadBefore)
})

test('HTTP routes cover integration status, staging, resolve warning, worker recovery, verification gate, and publish-pr gating', async (t) => {
  const { repo, dshHome } = makeGitFixture(t)
  const recoveredCalls = []
  const publishedCalls = []

  const service = new ProjectService(null, {
    home: dshHome,
    desktop: async (action, payload) => {
      if (action === 'publish-pr') {
        publishedCalls.push(payload)
        return {
          ok: true,
          status: 'created',
          url: 'https://github.com/example/wisle/pull/99',
          number: 99,
          title: payload.title,
          branch: payload.branch,
          baseBranch: payload.baseBranch,
        }
      }
      throw new Error(`unexpected desktop action: ${action}`)
    },
  })
  // Stub runner methods so we don't spawn live agent sessions in unit tests
  service.runner.ensureCoordinator = async () => ({ id: 'coord-1' })
  service.runner.dispatchTask = async () => ({ ok: true, mode: 'dispatched' })
  service.runner.recoverTaskWorktree = async (projectId, taskId, opts) => {
    recoveredCalls.push({ projectId, taskId, opts })
    return {
      ok: true,
      mode: 'continued',
      taskId,
      targetRef: opts.targetRef,
      conflictFiles: opts.conflictFiles || [],
    }
  }

  const handler = createProjectsHttpHandler(null, service, { requireConnection: false })
  const server = await startTestServer(handler)
  t.after(() => server.close())

  // Create project with allowlisted verifyCommand and prBaseBranch
  fs.writeFileSync(
    path.join(repo, 'verify.test.mjs'),
    "import test from 'node:test';\ntest('verify-ok', () => { console.log('verify-ok'); });\n",
  )
  git(repo, ['add', 'verify.test.mjs'])
  git(repo, ['commit', '-m', 'add verify test'])

  const created = await requestJson(server.baseUrl, 'POST', '/projects-api/projects', {
    name: 'HTTP Integration Test',
    goal: 'Verify integration HTTP endpoints',
    workspace: repo,
    verifyCommand: 'node --test verify.test.mjs',
    prBaseBranch: 'main',
  })
  assert.equal(created.status, 201, JSON.stringify(created.data))
  const projectId = created.data.project.id

  const project = await service.store.readProject(projectId)
  const wt1 = await service.worktree.createTaskWorktree(project, { id: 't1', title: 'Upstream A', dependsOn: [] })
  fs.writeFileSync(path.join(wt1.path, 'feature-a.txt'), 'hello\n')
  git(wt1.path, ['add', 'feature-a.txt'])
  git(wt1.path, ['commit', '-m', 'add feature-a'])

  project.tasks.push(
    {
      id: 't1',
      title: 'Upstream A',
      brief: 'do A',
      status: 'review',
      dependsOn: [],
      branch: wt1.branch,
      worktreePath: wt1.path,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    },
    {
      id: 't2',
      title: 'Downstream B',
      brief: 'do B',
      status: 'queued',
      dependsOn: ['t1'],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    },
  )
  await service.store.writeProject(project)

  // 1. GET /integration returns matrix (t1 ready + t2 blocked on t1)
  const matrixRes = await requestJson(server.baseUrl, 'GET', `/projects-api/projects/${projectId}/integration`)
  assert.equal(matrixRes.status, 200)
  assert.equal(matrixRes.data.available, true)
  assert.equal(matrixRes.data.branches.length, 2)
  const t1Entry = matrixRes.data.branches.find((b) => b.taskId === 't1')
  const t2Entry = matrixRes.data.branches.find((b) => b.taskId === 't2')
  assert.ok(t1Entry)
  assert.equal(t1Entry.vsIntegration.status, 'clean')
  assert.ok(t2Entry)
  assert.equal(t2Entry.blockedBy.length, 1)
  assert.equal(t2Entry.blockedBy[0].taskId, 't1')

  // 2. Resolving t1 without stage: true emits stagingWarning because t2 depends on it
  const resolveWarn = await requestJson(server.baseUrl, 'PATCH', `/projects-api/projects/${projectId}/tasks/t1`, {
    status: 'resolved',
  })
  assert.equal(resolveWarn.status, 200, JSON.stringify(resolveWarn.data))
  assert.ok(resolveWarn.data.stagingWarning, 'expected stagingWarning for unmerged upstream with queued dependent')
  assert.deepEqual(resolveWarn.data.stagingWarning.dependentTaskIds, ['t2'])

  // 3. Stage t1 via POST /integration/stage
  const stageRes = await requestJson(server.baseUrl, 'POST', `/projects-api/projects/${projectId}/integration/stage`, {
    taskIds: ['t1'],
  })
  assert.equal(stageRes.status, 200)
  assert.equal(stageRes.data.staged.length, 1)
  assert.equal(stageRes.data.staged[0].taskId, 't1')

  // 4. Worker recovery endpoint passes targetRef and conflictFiles to runner.recoverTaskWorktree
  const recoverRes = await requestJson(server.baseUrl, 'POST', `/projects-api/projects/${projectId}/tasks/t1/worktree/recover`, {
    targetRef: stageRes.data.integrationBranch,
    conflictFiles: ['shared.txt'],
  })
  assert.equal(recoverRes.status, 200)
  assert.equal(recoveredCalls.length, 1)
  assert.equal(recoveredCalls[0].taskId, 't1')
  assert.deepEqual(recoveredCalls[0].opts.conflictFiles, ['shared.txt'])

  // 5. Publish PR is blocked before verification passes when verifyCommand is configured
  const blockedPr = await requestJson(server.baseUrl, 'POST', `/projects-api/projects/${projectId}/integration/publish-pr`, {
    title: 'Integration PR',
  })
  assert.equal(blockedPr.status, 409)
  assert.equal(blockedPr.data.verificationRequired, true)

  // 6. Run verification gate -> passes
  const verifyRes = await requestJson(server.baseUrl, 'POST', `/projects-api/projects/${projectId}/integration/verify`, {})
  assert.equal(verifyRes.status, 200)
  assert.equal(verifyRes.data.ok, true)
  assert.match(verifyRes.data.output, /verify-ok/)

  // 7. Publish PR now succeeds and persists lastPr
  const prRes = await requestJson(server.baseUrl, 'POST', `/projects-api/projects/${projectId}/integration/publish-pr`, {
    title: 'Integration PR',
    body: 'All tasks staged and verified.',
  })
  assert.equal(prRes.status, 200)
  assert.equal(prRes.data.url, 'https://github.com/example/wisle/pull/99')
  assert.equal(publishedCalls.length, 1)
  assert.equal(publishedCalls[0].baseBranch, 'main')
  assert.equal(publishedCalls[0].branch, stageRes.data.integrationBranch)
  const savedAfter = await service.store.readProject(projectId)
  assert.equal(savedAfter.lastPr?.url, 'https://github.com/example/wisle/pull/99')
})

test('verifyIntegrationWorktree enforces strict verify-command allowlist, timeout, and non-Git graceful degradation', async (t) => {
  const { repo, dshHome } = makeGitFixture(t)
  const store = createProjectStore({ home: dshHome })
  const worktree = createWorktreeManager(store)

  fs.writeFileSync(
    path.join(repo, 'slow.test.mjs'),
    "import test from 'node:test';\ntest('slow', async () => { await new Promise((r) => setTimeout(r, 5000)); });\n",
  )
  git(repo, ['add', 'slow.test.mjs'])
  git(repo, ['commit', '-m', 'add slow test'])

  const project = normalizeProject({
    id: 'proj-timeout',
    name: 'Timeout Project',
    workspace: repo,
    verifyCommand: 'node --test slow.test.mjs',
  })
  const wt1 = await worktree.createTaskWorktree(project, { id: 't1', title: 'A', dependsOn: [] })
  fs.writeFileSync(path.join(wt1.path, 'a.txt'), 'a\n')
  git(wt1.path, ['add', 'a.txt'])
  git(wt1.path, ['commit', '-m', 'a'])
  project.tasks = [{ id: 't1', title: 'A', status: 'review', branch: wt1.branch, worktreePath: wt1.path, dependsOn: [] }]
  await worktree.stageTaskBranches(project, ['t1'])

  // Shell injection and disallowed node -e commands are rejected with 400 invalid_verify_command
  for (const unsafeCmd of ['sh -c "echo pwn"', 'node -e "console.log(1)"', 'npm test && echo pwned']) {
    await assert.rejects(
      worktree.verifyIntegrationWorktree(project, { command: unsafeCmd }),
      (err) => err?.status === 400 && err?.code === 'invalid_verify_command',
      `expected rejection for unsafe verify command: ${unsafeCmd}`,
    )
  }

  // Coordinator actor cannot set project verifyCommand
  const svc = new ProjectService(null, { home: dshHome })
  await assert.rejects(
    svc.createProject({ name: 'Coord Attempt', workspace: repo, verifyCommand: 'node --test slow.test.mjs' }, { actor: 'coordinator' }),
    (err) => err?.status === 403 && err?.code === 'verify_command_forbidden',
  )

  const verifyResult = await worktree.verifyIntegrationWorktree(project, { timeoutMs: 1000 })
  assert.equal(verifyResult.ok, false)
  assert.equal(verifyResult.timedOut, true)

  // Non-Git workspace degrades gracefully
  const nonGitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-nongit-'))
  t.after(() => fs.rmSync(nonGitDir, { recursive: true, force: true }))
  const nonGitProject = normalizeProject({ id: 'proj-ng', name: 'Non-Git', workspace: nonGitDir })
  const status = await worktree.getIntegrationStatus(nonGitProject)
  assert.equal(status.available, false)
  assert.deepEqual(status.branches, [])
  assert.deepEqual(status.matrix, [])
})
