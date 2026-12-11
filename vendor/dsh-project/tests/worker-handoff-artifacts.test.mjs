/**
 * Tests for bounded worker handoff context (Project Library + Upstream Dependencies),
 * enhanced `projects_get`, member tool `projects_artifacts`, and non-worktree
 * baseline-filtered settlement artifact collection.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ProjectService, registerProjectTools, createWorkerScopeGuard } from './harness-runtime.mjs';
import { MAX_LIBRARY_INDEX_CHARS } from '../lib/library.js';
import { MAX_UPSTREAM_OUTPUTS_CHARS, workerPrompt } from '../lib/runner-prompts.js';
import { runGit } from '../lib/worktree.js';

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function initGitRepo(dir) {
  await runGit(dir, ['init', '-b', 'main']);
  await runGit(dir, ['config', 'user.email', 'test@whaleisle.local']);
  await runGit(dir, ['config', 'user.name', 'WhaleIsle Test']);
  fs.writeFileSync(path.join(dir, 'README.md'), '# Repo\nInitial line\n', 'utf8');
  await runGit(dir, ['add', 'README.md']);
  await runGit(dir, ['commit', '-m', 'Initial commit']);
}

function makeHarness(t, { worktreeIsolation = false, workspace } = {}) {
  const home = makeTempDir(t, 'dsh-proj-handoff-home-');
  const activations = [];
  let childSeq = 0;
  const tools = new Map();
  const toolOptions = new Map();
  const liveAgents = new Map();
  const coord = { id: 'coord-1', session: { id: 'coord-1' } };
  liveAgents.set('coord-1', coord);

  const ctx = {
    tools: {
      register(def, opts) {
        tools.set(def.name, def);
        toolOptions.set(def.name, opts || {});
        return () => {
          tools.delete(def.name);
          toolOptions.delete(def.name);
        };
      },
      guard() {
        return () => {};
      },
    },
    get(key) {
      if (key === 'subagents') {
        return {
          async startActivation(opts) {
            childSeq += 1;
            activations.push(opts);
            return { childId: `worker-${childSeq}`, name: `w-${childSeq}` };
          },
        };
      }
      if (key === 'agents') return liveAgents;
      return undefined;
    },
  };

  const service = new ProjectService(ctx, { home });
  t.after(() => service.dispose());
  registerProjectTools(ctx, service);

  return { home, service, tools, toolOptions, activations, coord, worktreeIsolation, workspace };
}

test('workerPrompt strictly caps Project library (2400) and Upstream dependency outputs (4000)', () => {
  const project = { id: 'p-cap', name: 'CapProject', goal: 'Build carefully.' };
  const task = { id: 't-down', title: 'Downstream task', brief: 'Consume upstream work.' };

  // Empty handoff omits both sections
  const emptyPrompt = workerPrompt(project, task, [], '/tmp/ws', undefined, []);
  assert.doesNotMatch(emptyPrompt, /^## Project library$/m);
  assert.doesNotMatch(emptyPrompt, /^## Upstream dependency outputs$/m);

  // Oversized library index and oversized upstream outputs stay within hard character caps
  const hugeLibrary = `References (50):\n${Array.from({ length: 80 }, (_, i) => `- Reference document number ${i} (docs/ref-${i}.md) — Detailed description for reference ${i}`).join('\n')}`;
  const hugeDeps = Array.from({ length: 8 }, (_, i) => ({
    id: `t-up-${i}`,
    title: `Upstream Task ${i}`,
    status: 'resolved',
    branch: `project/t-up-${i}`,
    output: `Summary ${i}: ${'A'.repeat(1200)}`,
    artifacts: [`out/report-${i}.md`, `out/data-${i}.json`],
  }));

  const fullPrompt = workerPrompt(project, task, [], '/tmp/ws', undefined, [], {
    libraryIndexText: hugeLibrary,
    upstreamDependencies: hugeDeps,
  });

  const libMatch = fullPrompt.match(/(## Project library\n[\s\S]*?)(?=\n\n## )/);
  assert.ok(libMatch, 'expected ## Project library section');
  assert.ok(
    libMatch[1].length <= MAX_LIBRARY_INDEX_CHARS,
    `expected ## Project library <= ${MAX_LIBRARY_INDEX_CHARS} chars, got ${libMatch[1].length}`,
  );

  const upMatch = fullPrompt.match(/(## Upstream dependency outputs\n[\s\S]*?)(?=\n\n## Your task)/);
  assert.ok(upMatch, 'expected ## Upstream dependency outputs section');
  assert.ok(
    upMatch[1].length <= MAX_UPSTREAM_OUTPUTS_CHARS,
    `expected ## Upstream dependency outputs <= ${MAX_UPSTREAM_OUTPUTS_CHARS} chars, got ${upMatch[1].length}`,
  );
  assert.match(upMatch[1], /Upstream Task 0 \(t-up-0\) \[resolved\]/);
  assert.match(upMatch[1], /Branch: project\/t-up-0/);
  assert.match(upMatch[1], /Artifacts: out\/report-0\.md, out\/data-0\.json/);
  assert.match(upMatch[1], /projects_get/);
});

test('downstream worker receives Project library and upstream handoff on both manual dispatch and resolveTask auto-dispatch', async (t) => {
  const repoDir = makeTempDir(t, 'dsh-proj-handoff-repo-');
  await initGitRepo(repoDir);
  fs.writeFileSync(path.join(repoDir, 'spec.md'), '# Architecture Spec\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'design.md'), '# Design Doc\n', 'utf8');

  const { service, tools, activations, coord } = makeHarness(t);
  const project = await service.createProject({
    name: 'HandoffFlow',
    workspace: repoDir,
    autonomy: 'auto',
    worktreeIsolation: false,
  });
  await service.updateProject(project.id, { coordinatorSessionId: coord.id });

  await service.library.addReference(project, { path: 'spec.md', title: 'Architecture Spec', note: 'Core constraints' });

  const { task: t1 } = await service.addTask(project.id, { title: 'Draft design' });
  const { task: t2 } = await service.addTask(project.id, { title: 'Implement feature', dependsOn: [t1.id] });
  const { task: t3 } = await service.addTask(project.id, { title: 'Write verification', dependsOn: [t1.id] });

  // Dispatch t1 manually
  await service.dispatchTask(project.id, t1.id, { agent: coord });
  const prompt1 = activations[0].prompt[0].text;
  assert.match(prompt1, /## Project library/);
  assert.match(prompt1, /Architecture Spec \(spec\.md\)/);
  assert.doesNotMatch(prompt1, /## Upstream dependency outputs/);

  // Simulate t1 worker registering an artifact and settling with a long output (>300 chars)
  const longOutput = `Completed the architecture design for module X. ${'Detailed rationale. '.repeat(25)}END_MARKER`;
  await tools.get('projects_artifacts').execute(
    {
      project_id: project.id,
      action: 'register',
      task_id: t2.id, // foreign task_id MUST be ignored for worker sessions
      artifacts: [{ path: 'design.md', title: 'Design Document', kind: 'document' }],
    },
    { agent: { id: 'worker-1', session: { id: 'worker-1' } } },
  );

  // Verify artifact was recorded under t1 (inferred), NOT t2 (foreign)
  const libAfterRegister = await service.library.readLibrary(await service.readProject(project.id));
  assert.equal(libAfterRegister.artifacts.length, 1);
  assert.equal(libAfterRegister.artifacts[0].taskId, t1.id);
  assert.equal(libAfterRegister.artifacts[0].relativePath, 'design.md');

  // Settle t1 into review (and allow background scheduleReadyTasks tick to finish while t1 is still in review)
  await service.runner.settleWorker({
    id: 'worker-1',
    stopReason: 'completed',
    lastAssistantMessage: [{ type: 'text', text: longOutput }],
  });
  await new Promise((r) => setTimeout(r, 20));

  // Resolve t1 -> automatically triggers scheduleReadyTasks for t2 and t3!
  const resolved = await service.resolveTask(project.id, t1.id, { status: 'resolved' });
  assert.ok(resolved.dispatchedTaskIds.includes(t2.id));
  assert.ok(resolved.dispatchedTaskIds.includes(t3.id));

  const prompt2 = activations[1].prompt[0].text;
  assert.match(prompt2, /## Project library/);
  assert.match(prompt2, /Architecture Spec \(spec\.md\)/);
  assert.match(prompt2, /design\.md/);
  assert.match(prompt2, /## Upstream dependency outputs/);
  assert.match(prompt2, new RegExp(`Draft design \\(${t1.id}\\) \\[resolved\\]`));
  assert.match(prompt2, /Completed the architecture design for module X\./);
  assert.match(prompt2, /Artifacts: design\.md/);

  // Also verify manual projects_dispatch injects upstream context on a new dependent task
  const { task: t4 } = await service.addTask(project.id, { title: 'Manual follow-up', dependsOn: [t1.id] });
  await service.dispatchTask(project.id, t4.id, { agent: coord });
  const prompt4 = activations[3].prompt[0].text;
  assert.match(prompt4, /## Upstream dependency outputs/);
  assert.match(prompt4, new RegExp(`Draft design \\(${t1.id}\\) \\[resolved\\]`));
  assert.match(prompt4, /Artifacts: design\.md/);

  // Verify projects_get includes ## Project library and task_id returns full untruncated resolved output
  const workerExec = { agent: { id: 'worker-2', session: { id: 'worker-2' } } };
  const projectSummary = await tools.get('projects_get').execute({ project_id: project.id }, workerExec);
  assert.match(projectSummary, /## Project library/);
  assert.match(projectSummary, /Architecture Spec \(spec\.md\)/);
  assert.match(projectSummary, /design\.md/);

  const taskDetail = await tools.get('projects_get').execute(
    { project_id: project.id, task_id: t1.id },
    workerExec,
  );
  assert.match(taskDetail, new RegExp(`Task ${t1.id} \\[resolved\\] — Draft design`));
  assert.match(taskDetail, /END_MARKER/, 'projects_get with task_id must return full untruncated output');
  assert.match(taskDetail, /design\.md \[document\]/);

  // Verify projects_artifacts list works with and without task_id filter
  const allArtifactsText = await tools.get('projects_artifacts').execute(
    { project_id: project.id, action: 'list' },
    workerExec,
  );
  assert.match(allArtifactsText, /Architecture Spec \(spec\.md\)/);
  assert.match(allArtifactsText, /design\.md/);

  const filteredArtifactsText = await tools.get('projects_artifacts').execute(
    { project_id: project.id, action: 'list', task_id: t1.id },
    workerExec,
  );
  assert.match(filteredArtifactsText, /design\.md \[document\]/);
});

test('projects_artifacts rejects path traversal and enforces worker scope guard', async (t) => {
  const repoDir = makeTempDir(t, 'dsh-proj-art-sec-');
  const outsideFile = path.join(path.dirname(repoDir), 'outside-secret.txt');
  fs.writeFileSync(outsideFile, 'secret', 'utf8');
  t.after(() => fs.rmSync(outsideFile, { force: true }));
  await initGitRepo(repoDir);
  fs.mkdirSync(path.join(repoDir, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'docs', 'guide.md'), '# Guide\n', 'utf8');

  const { service, tools, coord } = makeHarness(t);
  const project = await service.createProject({
    name: 'ArtifactGuard',
    workspace: repoDir,
    autonomy: 'auto',
    coordinatorSessionId: coord.id,
  });

  const { task: docsTask } = await service.addTask(project.id, {
    title: 'Docs task',
    scopeCeiling: 'docs',
  });
  const { task: roTask } = await service.addTask(project.id, {
    title: 'Readonly task',
    scopeCeiling: 'readonly',
  });

  await service.dispatchTask(project.id, docsTask.id, { agent: coord });
  await service.dispatchTask(project.id, roTask.id, { agent: coord });

  const guard = createWorkerScopeGuard(service);
  const docsAgent = { id: 'worker-1', session: { id: 'worker-1' } };
  const roAgent = { id: 'worker-2', session: { id: 'worker-2' } };

  // Docs worker is allowed to register deliverables
  assert.equal(
    guard({ name: 'projects_artifacts', arguments: { project_id: project.id, action: 'register', artifacts: [{ path: 'docs/guide.md' }] }, agent: docsAgent }),
    undefined,
  );
  // Readonly worker is blocked from registering deliverables, allowed to list
  assert.ok(
    guard({ name: 'projects_artifacts', arguments: { project_id: project.id, action: 'register', artifacts: [{ path: 'docs/guide.md' }] }, agent: roAgent }),
  );
  assert.equal(
    guard({ name: 'projects_artifacts', arguments: { project_id: project.id, action: 'list' }, agent: roAgent }),
    undefined,
  );

  // Traversal attempts and .git paths are rejected by resolveArtifactCandidate
  const traversalRes = await tools.get('projects_artifacts').execute(
    {
      project_id: project.id,
      action: 'register',
      artifacts: [
        { path: '../outside-secret.txt' },
        { path: '.git/config' },
      ],
    },
    { agent: docsAgent },
  );
  assert.match(traversalRes, /No valid artifacts were registered/i);
  const libAfterTraversal = await service.library.readLibrary(await service.readProject(project.id));
  assert.equal(libAfterTraversal.artifacts.length, 0);

  // Valid in-workspace deliverable registers cleanly
  const validRes = await tools.get('projects_artifacts').execute(
    {
      project_id: project.id,
      action: 'register',
      artifacts: [{ path: 'docs/guide.md', title: 'User Guide' }],
    },
    { agent: docsAgent },
  );
  assert.match(validRes, /Registered 1 artifact/);
  const libAfterValid = await service.library.readLibrary(await service.readProject(project.id));
  assert.equal(libAfterValid.artifacts.length, 1);
  assert.equal(libAfterValid.artifacts[0].relativePath, 'docs/guide.md');
  assert.equal(libAfterValid.artifacts[0].taskId, docsTask.id);
});

test('non-worktree review settlement collects newly changed files, excludes baseline dirty files, enforces writePaths, and respects concurrent overlap', async (t) => {
  const repoDir = makeTempDir(t, 'dsh-proj-nonwt-');
  await initGitRepo(repoDir);

  // Pre-existing uncommitted files BEFORE dispatch
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Repo\nPre-existing dirty edit\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'preexisting-untracked.txt'), 'already here\n', 'utf8');

  const { service, coord } = makeHarness(t);
  const project = await service.createProject({
    name: 'NonWorktreeCollect',
    workspace: repoDir,
    autonomy: 'auto',
    worktreeIsolation: false,
    coordinatorSessionId: coord.id,
  });

  // 1. Single non-worktree task with writePaths: collects only newly created file inside writePaths
  const { task: t1 } = await service.addTask(project.id, {
    title: 'Generate docs output',
    writePaths: ['docs'],
  });
  await service.dispatchTask(project.id, t1.id, { agent: coord });

  fs.mkdirSync(path.join(repoDir, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'docs', 'summary.md'), '# Summary\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'unrelated.txt'), 'outside writePaths\n', 'utf8');

  await service.runner.settleWorker({
    id: 'worker-1',
    stopReason: 'completed',
    lastAssistantMessage: [{ type: 'text', text: 'Wrote docs/summary.md' }],
  });

  const lib1 = await service.library.readLibrary(await service.readProject(project.id));
  const t1Artifacts = lib1.artifacts.filter((a) => a.taskId === t1.id).map((a) => a.relativePath);
  assert.deepEqual(t1Artifacts, ['docs/summary.md']);

  // 2. Concurrent non-worktree workers WITH disjoint writePaths both auto-collect their own paths
  const { task: t2 } = await service.addTask(project.id, { title: 'Edit dir A', writePaths: ['dir-a'] });
  const { task: t3 } = await service.addTask(project.id, { title: 'Edit dir B', writePaths: ['dir-b'] });
  await service.dispatchTask(project.id, t2.id, { agent: coord });
  await service.dispatchTask(project.id, t3.id, { agent: coord });

  fs.mkdirSync(path.join(repoDir, 'dir-a'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'dir-b'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'dir-a', 'a.txt'), 'A\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'dir-b', 'b.txt'), 'B\n', 'utf8');

  await service.runner.settleWorker({
    id: 'worker-2',
    stopReason: 'completed',
    lastAssistantMessage: [{ type: 'text', text: 'Done A' }],
  });
  await service.runner.settleWorker({
    id: 'worker-3',
    stopReason: 'completed',
    lastAssistantMessage: [{ type: 'text', text: 'Done B' }],
  });

  const lib2 = await service.library.readLibrary(await service.readProject(project.id));
  assert.deepEqual(
    lib2.artifacts.filter((a) => a.taskId === t2.id).map((a) => a.relativePath),
    ['dir-a/a.txt'],
  );
  assert.deepEqual(
    lib2.artifacts.filter((a) => a.taskId === t3.id).map((a) => a.relativePath),
    ['dir-b/b.txt'],
  );

  // 3. Concurrent non-worktree workers WITHOUT disjoint writePaths skip automatic collection
  const { task: t4 } = await service.addTask(project.id, { title: 'Concurrent unconstrained 1' });
  const { task: t5 } = await service.addTask(project.id, { title: 'Concurrent unconstrained 2' });
  await service.dispatchTask(project.id, t4.id, { agent: coord });
  await service.dispatchTask(project.id, t5.id, { agent: coord });

  fs.writeFileSync(path.join(repoDir, 'ambiguous-1.txt'), 'who wrote me?\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'ambiguous-2.txt'), 'who wrote me?\n', 'utf8');

  await service.runner.settleWorker({
    id: 'worker-4',
    stopReason: 'completed',
    lastAssistantMessage: [{ type: 'text', text: 'Done 4' }],
  });
  await service.runner.settleWorker({
    id: 'worker-5',
    stopReason: 'completed',
    lastAssistantMessage: [{ type: 'text', text: 'Done 5' }],
  });

  const lib3 = await service.library.readLibrary(await service.readProject(project.id));
  assert.deepEqual(lib3.artifacts.filter((a) => a.taskId === t4.id), []);
  assert.deepEqual(lib3.artifacts.filter((a) => a.taskId === t5.id), []);
});
