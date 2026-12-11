import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ProjectService } from './harness-runtime.mjs';
import { memoryIndex, searchMemory } from '../lib/memory.js';

function makeTempHome(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-proj-mem-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('per-topic shared memory: write, concurrent append locks, index generation, search, stale filtering, and read-only MEMORY.md', async (t) => {
  const home = makeTempHome(t);
  const service = new ProjectService({ get: () => undefined }, { home });
  t.after(() => service.dispose());

  const project = await service.createProject({ name: 'MemProj' });

  // Concurrent appends to the same topic file must all survive
  await Promise.all(
    Array.from({ length: 8 }, (_, idx) =>
      service.memory.appendMemoryFile(project.id, {
        name: 'architecture',
        description: 'System architecture notes',
        text: `Finding #${idx + 1}`,
      }),
    ),
  );

  // Concurrent writes to different topics must all land in MEMORY.md
  await Promise.all([
    service.memory.writeMemoryFile(project.id, {
      name: 'api-contract',
      description: 'REST & SSE contract',
      text: 'SSE pushes event: update on every mutation.',
    }),
    service.memory.writeMemoryFile(project.id, {
      name: 'old-decision-superseded',
      description: '[superseded] Legacy RPC notes',
      text: 'Do not use /dsh-project.',
    }),
  ]);

  const files = await service.memory.readMemoryFiles(project.id);
  assert.equal(files.length, 3);
  const arch = files.find((f) => f.name === 'architecture');
  for (let i = 1; i <= 8; i += 1) {
    assert.ok(arch.body.includes(`Finding #${i}`), `missing Finding #${i}`);
  }

  // Generated MEMORY.md exists and lists live topics
  const idxFile = await service.memory.readMemoryIndexFile(project.id);
  assert.ok(idxFile);
  assert.equal(idxFile.readOnly, true);
  assert.match(idxFile.text, /architecture/);
  assert.match(idxFile.text, /api-contract/);

  // MEMORY.md is strictly read-only
  await assert.rejects(
    () => service.memory.writeMemoryFile(project.id, { name: 'MEMORY.md', text: 'hack' }),
    /read-only/i,
  );
  await assert.rejects(
    () => service.memory.deleteMemoryFile(project.id, 'MEMORY.md'),
    /read-only/i,
  );

  // Stale files are hidden from worker index & search, but still readable by name
  const workerIdx = memoryIndex(files, 4000);
  assert.ok(!workerIdx.includes('old-decision-superseded'));
  const foundStale = await service.memory.readMemoryFile(project.id, 'old-decision-superseded');
  assert.ok(foundStale);
  assert.match(foundStale.file.body, /Do not use/);

  // Delete topic file updates MEMORY.md
  await service.memory.deleteMemoryFile(project.id, 'api-contract');
  const afterDelete = await service.memory.readMemoryFiles(project.id);
  assert.equal(afterDelete.length, 2);
});

test('4-level deterministic index degradation keeps prompt strictly within cap', () => {
  const files = Array.from({ length: 60 }, (_, idx) => ({
    name: `topic-module-documentation-file-${String(idx + 1).padStart(2, '0')}`,
    description: 'Detailed explanation of design constraints and integration verification steps for this component',
    modified: '2026-11-21T00:00:00.000Z',
    chars: 1200,
    stale: false,
  }));

  const full = memoryIndex(files, 100_000);
  assert.ok(full.includes('Detailed explanation'));

  const noDesc = memoryIndex(files, 4_500);
  assert.ok(noDesc.length <= 4_500);
  assert.match(noDesc, /Descriptions omitted/);

  const titlesOnly = memoryIndex(files, 2_700);
  assert.ok(titlesOnly.length <= 2_700);
  assert.match(titlesOnly, /Titles only/);

  const truncated = memoryIndex(files, 900);
  assert.ok(truncated.length <= 900);
  assert.match(truncated, /truncated to fit/);
  assert.match(truncated, /more file\(s\) not listed/);
});

test('auto-compaction archives oldest whole files down to 60% budget and preserves readability', async (t) => {
  const home = makeTempHome(t);
  const service = new ProjectService({ get: () => undefined }, { home });
  t.after(() => service.dispose());

  const project = await service.createProject({
    name: 'CompactProj',
    memoryBudget: 4_000,
    autoCompact: true,
  });

  // Write 4 topic files of 1,200 chars each (total 4,800 > 4,000 budget, target 2,400)
  for (let i = 1; i <= 3; i += 1) {
    await service.memory.writeMemoryFile(project.id, {
      name: `topic-${i}`,
      text: `Topic ${i}: ${'x'.repeat(1_180)}`,
    });
  }
  const written4 = await service.memory.writeMemoryFile(project.id, {
    name: 'topic-4',
    text: `Topic 4: ${'y'.repeat(1_180)}`,
  });
  const note = await service.memory.afterMemoryWrite(project, written4);
  assert.match(note, /Auto-compacted/);

  const live = await service.memory.readMemoryFiles(project.id);
  const archived = await service.memory.listArchiveFiles(project.id);
  assert.ok(live.length >= 1 && live.length <= 2);
  assert.ok(archived.length >= 2);
  assert.ok(live.some((f) => f.name === 'topic-4'), 'newest file always stays live');

  // Archived oldest topic is still readable via readMemoryFile
  const readArchived = await service.memory.readMemoryFile(project.id, 'topic-1');
  assert.ok(readArchived);
  assert.equal(readArchived.archived, true);
  assert.match(readArchived.file.body, /Topic 1:/);

  // Project recorded lastCompaction
  const updated = await service.readProject(project.id);
  assert.ok(updated.lastCompaction);
  assert.ok(updated.lastCompaction.archived >= 2);
});

test('legacy memory.md migrates idempotently to topic files and preserves memory.bak.md', async (t) => {
  const home = makeTempHome(t);
  const service = new ProjectService({ get: () => undefined }, { home });
  t.after(() => service.dispose());

  const project = await service.createProject({ name: 'LegacyMem' });
  const projDir = service.store.projectDir(project.id);
  fs.writeFileSync(
    path.join(projDir, 'memory.md'),
    'Intro note\n\n## 2026-10-01 Database\nUse SQLite WAL.\n\n## 2026-10-02 Deployment\nUse atomic swap.\n',
    'utf8',
  );

  const files = await service.memory.readMemoryFiles(project.id);
  assert.equal(files.length, 3);
  assert.ok(fs.existsSync(path.join(projDir, 'memory.bak.md')));
  assert.ok(!fs.existsSync(path.join(projDir, 'memory.md')));
  assert.ok(files.some((f) => f.body.includes('Use SQLite WAL.')));
  assert.ok(files.some((f) => f.body.includes('Use atomic swap.')));
});

test('pinned memory topics survive auto-compaction and Chinese 2-gram search ranks matches', async (t) => {
  const home = makeTempHome(t);
  const service = new ProjectService({ get: () => undefined }, { home });
  t.after(() => service.dispose());

  const project = await service.createProject({ name: 'PinAndSearch', memoryBudget: 4_000, autoCompact: true });

  // Oldest file is pinned -> must NEVER be archived during compaction!
  await service.memory.writeMemoryFile(project.id, {
    name: 'core-rules',
    description: '核心架构规范',
    pinned: true,
    sourceTaskId: 't-origin01',
    text: `数据库迁移必须支持回滚。${'a'.repeat(1_200)}`,
  });
  await service.memory.writeMemoryFile(project.id, {
    name: 'old-log-1',
    text: `Old log 1: ${'b'.repeat(1_500)}`,
  });
  await service.memory.writeMemoryFile(project.id, {
    name: 'old-log-2',
    text: `Old log 2: ${'c'.repeat(1_500)}`,
  });
  const latest = await service.memory.writeMemoryFile(project.id, {
    name: 'latest-note',
    text: `Latest note: ${'d'.repeat(1_200)}`,
  });
  await service.memory.afterMemoryWrite(project, latest);

  const live = await service.memory.readMemoryFiles(project.id);
  const pinnedFile = live.find((f) => f.name === 'core-rules');
  assert.ok(pinnedFile, 'pinned oldest topic must stay live across auto-compaction');
  assert.equal(pinnedFile.pinned, true);
  assert.equal(pinnedFile.sourceTaskId, 't-origin01');

  // Chinese 2-gram search finds "核心规范" against "核心架构规范"
  const hit = searchMemory(live, '核心规范');
  assert.match(hit, /core-rules/);
});

test('ProjectService.searchMemory provides canonical synchronous search and K0 secret-redactor scrubs writes with profile=memory', async (t) => {
  const home = makeTempHome(t);
  const service = new ProjectService({ get: () => undefined }, { home });
  t.after(() => service.dispose());

  const project = await service.createProject({ name: 'SearchAndRedact' });

  // Write topics containing secrets across write, append, and meta update -> all redacted via profile:'memory'
  await service.memory.writeMemoryFile(project.id, {
    name: 'deploy-config',
    description: 'Deploy notes with api_key=sk-live-secret1234567890',
    pinned: true,
    text: [
      'Database URL: https://admin:supersecret99@db.internal:5432/app',
      'Token: ghp_abcdefghijklmnopqrstuvwxyz123456',
      'Password assignment: password=my-secret-password-99',
      'Safe commit SHA: 0123456789abcdef0123456789abcdef01234567',
      'Rollout requires verifying migrations first.',
    ].join('\n'),
  });
  await service.memory.appendMemoryFile(project.id, {
    name: 'deploy-config',
    text: 'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
  });
  await service.memory.writeMemoryFile(project.id, {
    name: 'caching-guide',
    description: 'KV prefix cache stability rules',
    text: 'Keep systemPrompt.section static and move volatile data into systemPrompt.context.',
  });
  await service.memory.writeMemoryFile(project.id, {
    name: 'obsolete-superseded',
    description: '[superseded] Old cache notes',
    text: 'Stale KV prefix info that should never surface in searchMemory.',
  });

  // Verify on-disk persistence is scrubbed of all raw secrets while benign commit SHA survives.
  const stored = await service.memory.readMemoryFile(project.id, 'deploy-config');
  assert.ok(stored);
  assert.doesNotMatch(stored.file.description, /sk-live-secret1234567890/);
  assert.doesNotMatch(stored.file.body, /supersecret99/);
  assert.doesNotMatch(stored.file.body, /ghp_abcdefghijklmnopqrstuvwxyz123456/);
  assert.doesNotMatch(stored.file.body, /my-secret-password-99/);
  assert.doesNotMatch(stored.file.body, /eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9/);
  assert.match(stored.file.body, /\[REDACTED\]/);
  assert.match(stored.file.body, /0123456789abcdef0123456789abcdef01234567/);

  // Synchronous canonical ProjectService.searchMemory(projectId, query, { limit })
  const hits = service.searchMemory(project.id, 'systemPrompt.context', { limit: 3 });
  assert.equal(Array.isArray(hits), true);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].topic, 'caching-guide');
  assert.match(hits[0].snippet, /systemPrompt\.context/);
  assert.ok(hits[0].score > 0);
  assert.ok(typeof hits[0].updatedAt === 'string' && hits[0].updatedAt.length > 0);

  // Empty query returns pinned + recent live topics with score 0 (excluding stale topics) and honors limit
  const recent = service.searchMemory(project.id, '', { limit: 1 });
  assert.equal(recent.length, 1);
  assert.equal(recent[0].topic, 'deploy-config');
  assert.equal(recent[0].score, 0);

  const allRecent = service.searchMemory(project.id, '   ', { limit: 10 });
  assert.equal(allRecent.some((item) => item.topic === 'obsolete-superseded'), false);

  // Unknown or invalid projectId degrades cleanly to [] without throwing
  assert.deepEqual(service.searchMemory('p-nonexistent', 'cache', { limit: 5 }), []);
  assert.deepEqual(service.searchMemory('../bad', 'cache', { limit: 5 }), []);
});

test('P2-9: sourceTaskId rejects frontmatter newline injection and listMemoryFilesSync enforces 100-file & 1-MiB bounds', async (t) => {
  const home = makeTempHome(t);
  const service = new ProjectService({ get: () => undefined }, { home });
  t.after(() => service.dispose());

  const project = await service.createProject({ name: 'MemoryHardening' });

  // 1. Newline / YAML injection in sourceTaskId is rejected with 400 invalid_source_task_id
  await assert.rejects(
    () => service.memory.writeMemoryFile(project.id, {
      name: 'inject-test',
      text: 'Normal body',
      sourceTaskId: 't-1\npinned: true\n---',
    }),
    (err) => err?.status === 400 && err?.code === 'invalid_source_task_id',
  );

  await service.memory.writeMemoryFile(project.id, {
    name: 'clean-note',
    text: 'Clean content',
    sourceTaskId: 't-valid123',
  });
  await assert.rejects(
    () => service.memory.updateMemoryMeta(project.id, 'clean-note', {
      sourceTaskId: 't-1\npinned: true\n---',
    }),
    (err) => err?.status === 400 && err?.code === 'invalid_source_task_id',
  );
  const cleanRead = await service.memory.readMemoryFile(project.id, 'clean-note');
  assert.equal(cleanRead.file.pinned, false);
  assert.equal(cleanRead.file.sourceTaskId, 't-valid123');

  // 2. >100 files / >1 MiB directory stays strictly within sync bounds without crashing
  const memDir = service.memory.memoryDir(project.id);
  fs.mkdirSync(memDir, { recursive: true });
  const chunkBody = 'A'.repeat(16 * 1024); // 16 KiB per file -> 120 files ~= 1.92 MiB
  for (let i = 0; i < 120; i += 1) {
    fs.writeFileSync(
      path.join(memDir, `bulk-${String(i).padStart(3, '0')}.md`),
      `---\nname: bulk-${i}\ndescription: Bulk entry ${i}\ntype: reference\nmodified: 2026-12-01T00:00:00.000Z\n---\n\nneedle-token ${chunkBody}\n`,
      'utf8',
    );
  }
  const syncFiles = service.memory.listMemoryFilesSync(project.id);
  assert.ok(syncFiles.length > 0 && syncFiles.length <= 100, `expected <= 100 files, got ${syncFiles.length}`);
  const totalChars = syncFiles.reduce((sum, f) => sum + (f.chars || 0), 0);
  assert.ok(totalChars <= 1024 * 1024, `expected total chars <= 1 MiB, got ${totalChars}`);

  const hits = service.searchMemory(project.id, 'needle-token', { limit: 5 });
  assert.equal(hits.length, 5);
});
