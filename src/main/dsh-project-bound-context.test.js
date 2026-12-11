'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = path.resolve(__dirname, '../..');
const BOTS_LIB_DIR = path.join(ROOT, 'vendor/dsh-whale/lib/bots');
const PROJECT_HARNESS_RUNTIME = path.join(ROOT, 'vendor/dsh-project/tests/harness-runtime.mjs');

function importBots(filename) {
  return import(pathToFileURL(path.join(BOTS_LIB_DIR, filename)).href);
}

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('P2-8: real ProjectService end-to-end populates Directory & Goal in resolveBoundProjectContext, ## Bound Project, and listBindableProjects', async (t) => {
  const home = makeTempDir(t, 'dsh-p28-home-');
  const workspace = makeTempDir(t, 'dsh-p28-ws-');
  const { ProjectService } = await import(pathToFileURL(PROJECT_HARNESS_RUNTIME).href);
  const {
    formatBoundProjectSection,
    resolveBoundProjectContext,
  } = await importBots('prompt-project-context.js');
  const { listBindableProjects } = await importBots('service-projects.js');

  const service = new ProjectService({ get: () => undefined }, { home });
  t.after(() => service.dispose());

  const project = await service.createProject({
    name: 'Apollo Engine',
    goal: 'Build deterministic verification pipelines with zero shell injection.',
    workspace,
  });
  const archivedProject = await service.createProject({
    name: 'Retired Archive',
    goal: 'Old project',
    workspace,
  });
  await service.updateProject(archivedProject.id, { archived: true });

  const realWorkspace = project.workspace;

  // 1. Direct real ProjectService via inspectBridgeProject
  const runtime = { ctx: { get: (key) => (key === 'projects' ? service : null) } };
  const bot = { id: 'bot-apollo', projectId: project.id };

  const bound = resolveBoundProjectContext(runtime, bot);
  assert.ok(bound);
  assert.equal(bound.id, project.id);
  assert.equal(bound.title, 'Apollo Engine');
  assert.equal(bound.path, realWorkspace);
  assert.equal(bound.goal, 'Build deterministic verification pipelines with zero shell injection.');

  const section = formatBoundProjectSection(bot, { boundProject: bound });
  assert.match(section, /## Bound Project/);
  assert.ok(section.includes(`- Directory: \`${realWorkspace}\``), `expected Directory in:\n${section}`);
  assert.ok(
    section.includes('- Goal: Build deterministic verification pipelines with zero shell injection.'),
    `expected Goal in:\n${section}`,
  );

  // 2. Summary-only bridge path (`listBridgeSummaries` returns projectId / canonicalWorkingDirectory / goal)
  const summaryOnlySvc = {
    listBridgeSummaries: () => service.listBridgeSummaries(),
  };
  const boundFromSummary = resolveBoundProjectContext(
    { ctx: { get: (k) => (k === 'projects' ? summaryOnlySvc : null) } },
    bot,
  );
  assert.equal(boundFromSummary.id, project.id);
  assert.equal(boundFromSummary.path, realWorkspace);
  assert.equal(boundFromSummary.goal, 'Build deterministic verification pipelines with zero shell injection.');

  // 3. `service-projects.js` listBindableProjects with bridge summary shape (projectId, canonicalWorkingDirectory, lifecycle:'archived')
  const listed = await listBindableProjects({
    get: (k) => (k === 'projects' ? summaryOnlySvc : null),
  });
  assert.equal(listed.projects.length, 1);
  assert.equal(listed.projects[0].id, project.id);
  assert.equal(listed.projects[0].title, 'Apollo Engine');
  assert.equal(listed.projects[0].path, realWorkspace);
});

test('P2-9: memory-fts degrades safely to [] on missing/corrupted FTS tables, LIKE wildcards, and >16-token queries', async (t) => {
  const dir = makeTempDir(t, 'dsh-p29-fts-');
  const { openBotsDatabase } = await importBots('db.js');
  const { createMemoryFtsAccess } = await importBots('memory-fts.js');

  const dbPath = path.join(dir, 'bots.db');
  const opened = openBotsDatabase(dbPath);
  const db = opened.db ?? opened;
  try {
    const fts = createMemoryFtsAccess({
      db,
      metaRoot: dir,
      readMemoryRaw: () => '',
      readTeamMemoryFile: () => '',
      now: () => Date.now(),
    });

    // 1. Seed a fact containing literal `%` and `_` characters; LIKE fallback must escape wildcards cleanly
    fts.indexTeamMemory({
      groupId: 'grp-1',
      content: '- [2026-12-01] Deployment threshold is 100% pass_rate for staging.\n',
      at: Date.now(),
    });
    const literalPercent = fts.searchMemory({ groupId: 'grp-1', scope: 'team', query: '100%' });
    assert.equal(literalPercent.length, 1);
    const wildcardOnly = fts.searchMemory({ groupId: 'grp-1', scope: 'team', query: '%%%%' });
    assert.deepEqual(wildcardOnly, []);

    // 2. Super-long query with >16 tokens and 500-char tokens never throws
    const hugeQuery = Array.from({ length: 40 }, (_, i) => `tok${i}_${'x'.repeat(250)}`).join(' ');
    const hugeHits = fts.searchMemory({ groupId: 'grp-1', scope: 'team', query: hugeQuery });
    assert.equal(Array.isArray(hugeHits), true);

    // 3. Dropped / missing FTS table degrades cleanly to [] instead of throwing SqliteError
    db.exec('DROP TABLE memory_fts;');
    const afterDrop = fts.searchMemory({ groupId: 'grp-1', scope: 'team', query: 'staging' });
    assert.deepEqual(afterDrop, []);
  } finally {
    if (typeof opened.close === 'function') opened.close();
    else db.close();
  }
});
