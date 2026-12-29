import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { createGitWorktreeManager } from 'dsh-shared/git-worktree';
import {
  BOTS_SCHEMA_VERSION,
  openBotsDatabase,
} from '../lib/bots/db.js';
import {
  SCHEMA_V1_SQL,
  SCHEMA_V2_SQL,
  SCHEMA_V3_SQL,
  SCHEMA_V4_SQL,
  SCHEMA_V5_SQL,
} from '../lib/bots/db-schema.js';
import { createItemsStore } from '../lib/bots/items-store.js';
import { createWorkStore } from '../lib/bots/work-store.js';
import { buildActiveWorkSection } from '../lib/bots/prompt-active-work.js';
import { buildBotToolDefinitions } from '../lib/bots/bot-tools-registry.js';
import { buildRpcDispatchTable } from '../lib/bots/rpc-router.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DB_MODULE_URL = pathToFileURL(path.resolve(HERE, '../lib/bots/db.js')).href;
const execFileAsync = promisify(execFile);

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `wisle-v6-${prefix}-`));
}

function seedLegacyDatabase(dbPath, version = 5) {
  const db = new DatabaseSync(dbPath);
  db.exec('BEGIN IMMEDIATE');
  db.exec(SCHEMA_V1_SQL);
  db.exec('PRAGMA user_version = 1');
  db.exec(SCHEMA_V2_SQL);
  db.exec('PRAGMA user_version = 2');
  db.exec(SCHEMA_V3_SQL);
  db.exec('PRAGMA user_version = 3');
  db.exec(SCHEMA_V4_SQL);
  db.exec('PRAGMA user_version = 4');
  if (version === 5) {
    db.exec(SCHEMA_V5_SQL);
    db.exec('PRAGMA user_version = 5');
  }
  const now = 1_700_000_000_000;
  db.prepare(`
    INSERT INTO bot_items (
      uid, number, owner_bot_id, chat_id, source, made_by, title, description, done_means,
      status, question_event, close_note, version, last_event_id, last_activity_at,
      created_at, updated_at, closed_at, others_last_event_id, snoozed_until,
      wait_note, wait_until, wait_checked_at, assignee_kind
    ) VALUES
      ('legacy-done-1', 1, 'bot-a', 'chat-a', '{"kind":"home","title":null}', NULL, 'Historical done', NULL, NULL,
       'done', NULL, 'shipped in v5', 2, 2, ?, ?, ?, ?, 0, NULL, NULL, NULL, NULL, 'bot'),
      ('legacy-working-1', 2, 'bot-a', 'chat-a', '{"kind":"home","title":null}', NULL, 'Historical working', NULL, NULL,
       'working', NULL, NULL, 1, 1, ?, ?, ?, NULL, 0, NULL, NULL, NULL, NULL, 'bot')
  `).run(now, now, now, now, now, now, now);
  db.exec('COMMIT');
  db.close();
}

function initGitRepo(repoDir) {
  fs.mkdirSync(repoDir, { recursive: true });
  const git = (args, cwd = repoDir) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
  git(['init', '-b', 'main']);
  git(['config', 'user.email', 'test@wisle.local']);
  git(['config', 'user.name', 'Wisle Test']);
  fs.writeFileSync(path.join(repoDir, 'app.txt'), 'v1\n', 'utf8');
  git(['add', 'app.txt']);
  git(['commit', '-m', 'initial']);
  return { git, baseOid: git(['rev-parse', 'HEAD']) };
}

test('WAL activation waits for a competing initializer before migrating the database', (t) => {
  const tmp = makeTempDir('wal');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const dbPath = path.join(tmp, 'bots.db');
  seedLegacyDatabase(dbPath);
  const blocker = new DatabaseSync(dbPath);
  try {
    blocker.exec('BEGIN IMMEDIATE');
    // Release the real SQLite lock only once the other connection encounters it.
    const exec = DatabaseSync.prototype.exec;
    let contention;
    t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
      try {
        return exec.call(this, sql);
      } catch (error) {
        if (sql === 'PRAGMA journal_mode = WAL' && !contention) {
          contention = error;
          assert.equal(blocker.prepare('PRAGMA user_version').get().user_version, 5);
          exec.call(blocker, 'ROLLBACK');
        }
        throw error;
      }
    });
    const handle = openBotsDatabase(dbPath);
    try {
      assert.equal(contention?.errcode, 5);
      assert.equal(handle.db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
      assert.equal(handle.db.prepare('PRAGMA busy_timeout').get().timeout, 5000);
      assert.equal(handle.schemaVersion, BOTS_SCHEMA_VERSION);
    } finally { handle.close(); }
  } finally { blocker.close(); }
});

test('Dual-boot concurrent v5->v6 migration serializes in-lock without DDL collision and migrates legacy rows', async (t) => {
  assert.equal(BOTS_SCHEMA_VERSION, 9);
  const tmp = makeTempDir('dual-boot');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const dbPath = path.join(tmp, 'bots.db');
  seedLegacyDatabase(dbPath);

  const workerScript = `
    import { openBotsDatabase } from ${JSON.stringify(DB_MODULE_URL)};
    const h = openBotsDatabase(${JSON.stringify(dbPath)});
    const sync = h.db.prepare('PRAGMA synchronous').get();
    const fk = h.db.prepare('PRAGMA foreign_keys').get();
    const jm = h.db.prepare('PRAGMA journal_mode').get();
    console.log(JSON.stringify({
      schemaVersion: h.schemaVersion,
      localNodeId: h.localNodeId,
      bootEpoch: h.bootEpoch,
      synchronous: sync.synchronous,
      foreignKeys: fk.foreign_keys,
      journalMode: jm.journal_mode,
    }));
    h.close();
  `;
  const runChild = async () => {
    const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', workerScript], {
      windowsHide: true,
    });
    return JSON.parse(stdout);
  };

  // Even on failure both processes must release bots.db before Windows can remove it.
  const results = await Promise.allSettled([runChild(), runChild()]);
  const [r1, r2] = results.map(result => {
    if (result.status === 'rejected') throw result.reason;
    return result.value;
  });
  assert.equal(r1.schemaVersion, 9);
  assert.equal(r2.schemaVersion, 9);
  assert.ok(r1.localNodeId && r1.localNodeId === r2.localNodeId);
  assert.notEqual(r1.bootEpoch, r2.bootEpoch);
  assert.equal(r1.synchronous, 2, 'PRAGMA synchronous must be FULL (2)');
  assert.equal(r1.foreignKeys, 1, 'PRAGMA foreign_keys must be ON (1)');
  assert.equal(String(r1.journalMode).toLowerCase(), 'wal');

  const h = openBotsDatabase(dbPath);
  try {
    const items = createItemsStore(h.db);
    const legacyDone = items.get('legacy-done-1');
    const legacyWorking = items.get('legacy-working-1');
    assert.equal(legacyDone.status, 'done');
    assert.equal(legacyDone.legacyDone, true);
    assert.equal(legacyDone.originNodeId, h.localNodeId);
    assert.equal(legacyWorking.status, 'working');
    assert.equal(legacyWorking.executorRef, null, 'progress does not grant a live lease');
    assert.equal(fs.readdirSync(tmp).filter(name => name.startsWith(`bots.db.before-v${BOTS_SCHEMA_VERSION}-`)).length, 1);
    assert.equal(legacyWorking.legacyDone, false);

    // Historical legacy_done item cannot serve as a new dependency credential
    const owner = { kind: 'owner' };
    assert.throws(
      () => items.applyItemCommand({ type: 'add_dependency', uid: legacyWorking.uid, prerequisiteUid: legacyDone.uid }, owner),
      (err) => err.code === 'invalid_argument',
    );
    // Even raw SQL trigger rejects legacy_done as dependency prerequisite
    assert.throws(
      () => h.db.prepare('INSERT INTO bot_item_dependencies (item_uid, prerequisite_uid, created_at) VALUES (?, ?, ?)').run(legacyWorking.uid, legacyDone.uid, Date.now()),
      /legacy_done_cannot_be_dependency_credential/,
    );
  } finally {
    h.close();
  }
});

test('SQLite triggers & zero-trust applyItemCommand block bot self-approval, payload spoofing, terminal rollback, and >1-level nesting', (t) => {
  const h = openBotsDatabase(':memory:');
  t.after(() => h.close());
  const items = createItemsStore(h.db);
  const botPrincipal = { kind: 'bot', botId: 'bot-a', chatId: 'chat-a' };
  const ownerPrincipal = { kind: 'owner' };

  assert.equal(items.completeItem, undefined, 'completeItem must be physically removed');

  // Missing principal rejected (no default owner)
  assert.throws(
    () => items.applyItemCommand({ type: 'create', ownerBotId: 'bot-a', chatId: 'chat-a', source: { kind: 'home' }, title: 'No principal' }, undefined),
    (err) => err.code === 'unauthorized',
  );

  const grp = items.applyItemCommand({
    type: 'create', ownerBotId: 'bot-a', chatId: 'chat-a', source: { kind: 'home' }, title: 'Parent Group', nodeKind: 'group',
  }, ownerPrincipal).item;
  const task = items.applyItemCommand({
    type: 'create', ownerBotId: 'bot-a', chatId: 'chat-a', source: { kind: 'home' }, title: 'Leaf Task', parentUid: grp.uid,
  }, botPrincipal).item;

  // Trigger blocks nesting group under group or task under task (strictly 1 level)
  assert.throws(
    () => h.db.prepare(`
      INSERT INTO bot_items (uid, number, owner_bot_id, chat_id, source, title, status, version, last_event_id, last_activity_at, created_at, updated_at, node_kind, parent_uid)
      VALUES ('sub-grp', 99, 'bot-a', 'chat-a', '{"kind":"home","title":null}', 'Sub Group', 'planned', 1, 1, 1, 1, 1, 'group', ?)
    `).run(grp.uid),
    /only_task_may_have_parent/,
  );
  assert.throws(
    () => h.db.prepare(`
      INSERT INTO bot_items (uid, number, owner_bot_id, chat_id, source, title, status, version, last_event_id, last_activity_at, created_at, updated_at, node_kind, parent_uid)
      VALUES ('sub-task', 100, 'bot-a', 'chat-a', '{"kind":"home","title":null}', 'Sub Task', 'planned', 1, 1, 1, 1, 1, 'task', ?)
    `).run(task.uid),
    /parent_must_be_root_group/,
  );

  // Trigger blocks inserting done or legacy_done=1 directly
  assert.throws(
    () => h.db.prepare(`
      INSERT INTO bot_items (uid, number, owner_bot_id, chat_id, source, title, status, version, last_event_id, last_activity_at, created_at, updated_at)
      VALUES ('bad-done', 101, 'bot-a', 'chat-a', '{"kind":"home","title":null}', 'Bad', 'done', 1, 1, 1, 1, 1)
    `).run(),
    /cannot_insert_done_or_legacy_done/,
  );

  // Bot trying to spoof actor={kind:'owner'} and force=true in payload is rejected
  assert.throws(
    () => items.applyItemCommand({
      type: 'update', uid: task.uid, status: 'done', force: true, actor: { kind: 'owner' }, principal: { kind: 'owner' },
    }, botPrincipal),
    (err) => err.code === 'review_required',
  );
  // Bot trying to approve its own review is rejected
  const submitted = items.applyItemCommand({
    type: 'submit_for_review', uid: task.uid, candidateDigest: 'sha256:abc',
  }, botPrincipal);
  assert.equal(submitted.item.status, 'review');
  assert.throws(
    () => items.applyItemCommand({ type: 'approve_review', reviewUid: submitted.review.reviewUid, actor: { kind: 'owner' } }, botPrincipal),
    (err) => err.code === 'unauthorized',
  );

  // Raw SQLite trigger blocks forging bot approver_principal in bot_item_reviews and direct UPDATE to done
  assert.throws(
    () => h.db.prepare("UPDATE bot_item_reviews SET phase = 'settled', approver_principal = 'bot:bot-a' WHERE review_uid = ?").run(submitted.review.reviewUid),
    /review_approval_requires_host_or_owner_principal/,
  );
  assert.throws(
    () => h.db.prepare("UPDATE bot_items SET status = 'done', accepted_review_uid = ? WHERE uid = ?").run(submitted.review.reviewUid, task.uid),
    /leaf_done_requires_settled_review/,
  );

  // Group cannot enter done while child task is still open
  assert.throws(
    () => h.db.prepare("UPDATE bot_items SET status = 'done' WHERE uid = ?").run(grp.uid),
    /group_has_open_children/,
  );

  // Owner approves -> publishes -> settles -> writes bot_journal_outbox in same tx
  items.applyItemCommand({ type: 'approve_review', reviewUid: submitted.review.reviewUid }, ownerPrincipal);
  items.applyItemCommand({ type: 'begin_publish', reviewUid: submitted.review.reviewUid }, ownerPrincipal);
  const settled = items.applyItemCommand({ type: 'settle_publish', reviewUid: submitted.review.reviewUid, note: 'Verified' }, ownerPrincipal);
  assert.equal(settled.item.status, 'done');
  assert.equal(settled.item.acceptedReviewUid, submitted.review.reviewUid);

  const outbox = items.listJournalOutbox({ botId: 'bot-a', pendingOnly: true });
  assert.equal(outbox.length, 1);
  assert.equal(outbox[0].itemUid, task.uid);
  assert.equal(outbox[0].eventType, 'item_done');
  assert.equal(outbox[0].terminalVersion, settled.item.version);

  // Terminal status immutability enforced by SQLite trigger
  assert.throws(
    () => h.db.prepare("UPDATE bot_items SET status = 'planned' WHERE uid = ?").run(task.uid),
    /terminal_status_immutable/,
  );

  // Command idempotency receipt: identical replay deduplicates, changed args throws idempotency_conflict
  const c1 = items.applyItemCommand({
    type: 'create', requestId: 'req-idem-1', ownerBotId: 'bot-a', chatId: 'chat-a', source: { kind: 'home' }, title: 'Idempotent item',
  }, ownerPrincipal);
  const c2 = items.applyItemCommand({
    type: 'create', requestId: 'req-idem-1', ownerBotId: 'bot-a', chatId: 'chat-a', source: { kind: 'home' }, title: 'Idempotent item',
  }, ownerPrincipal);
  assert.equal(c2.deduplicated, true);
  assert.equal(c2.item.uid, c1.item.uid);
  assert.throws(
    () => items.applyItemCommand({
      type: 'create', requestId: 'req-idem-1', ownerBotId: 'bot-a', chatId: 'chat-a', source: { kind: 'home' }, title: 'Different title',
    }, ownerPrincipal),
    (err) => err.code === 'idempotency_conflict',
  );
});

test('Recursive CTE DAG dependency cycle detection inside BEGIN IMMEDIATE', (t) => {
  const h = openBotsDatabase(':memory:');
  t.after(() => h.close());
  const items = createItemsStore(h.db);
  const owner = { kind: 'owner' };

  const mk = (title) => items.applyItemCommand({
    type: 'create', ownerBotId: 'bot-a', chatId: 'chat-a', source: { kind: 'home' }, title,
  }, owner).item;
  const a = mk('Task A');
  const b = mk('Task B');
  const c = mk('Task C');

  items.applyItemCommand({ type: 'add_dependency', uid: a.uid, prerequisiteUid: b.uid }, owner);
  items.applyItemCommand({ type: 'add_dependency', uid: b.uid, prerequisiteUid: c.uid }, owner);

  // C -> A creates 3-node cycle A -> B -> C -> A
  assert.throws(
    () => items.applyItemCommand({ type: 'add_dependency', uid: c.uid, prerequisiteUid: a.uid }, owner),
    (err) => err.code === 'dependency_cycle',
  );
  // Self-dependency cycle
  assert.throws(
    () => items.applyItemCommand({ type: 'add_dependency', uid: a.uid, prerequisiteUid: a.uid }, owner),
    (err) => err.code === 'dependency_cycle',
  );
  // Unsatisfied prerequisite blocks owner acceptance
  assert.throws(
    () => items.applyItemCommand({ type: 'owner_accept', uid: a.uid }, owner),
    (err) => err.code === 'dependency_blocked',
  );
});

test('Two-phase Git publish blocks target OID drift & concurrent target locks, and startup reconciles crashed publishing reviews', async (t) => {
  const tmp = makeTempDir('publish-reconcile');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const repoDir = path.join(tmp, 'repo');
  const wtDir1 = path.join(tmp, 'wt-1');
  const wtDir2 = path.join(tmp, 'wt-2');
  const { git, baseOid } = initGitRepo(repoDir);
  const gitManager = createGitWorktreeManager();

  // Prepare worker worktree 1 with a commit
  const prep1 = await gitManager.prepare({ repoPath: repoDir, worktreePath: wtDir1, dispatchId: 'dsp-1', useWorktree: true });
  fs.writeFileSync(path.join(prep1.worktreePath, 'feature.txt'), 'hello\n', 'utf8');
  git(['add', 'feature.txt'], prep1.worktreePath);
  git(['commit', '-m', 'add feature'], prep1.worktreePath);
  const cand1 = await gitManager.inspect({ repoPath: repoDir, worktreePath: prep1.worktreePath, baseRef: baseOid, targetRef: 'main' });

  const dbPath = path.join(tmp, 'bots.db');
  const h1 = openBotsDatabase(dbPath);
  const verifyProfiles = new Map([['unit', { id: 'unit', cmd: 'npm test', timeoutMs: 30_000 }]]);
  const items1 = createItemsStore(h1.db, { verifyProfiles, gitManager });
  const owner = { kind: 'owner' };
  const bot = { kind: 'bot', botId: 'bot-a', chatId: 'chat-a' };

  const item1 = items1.applyItemCommand({
    type: 'create', ownerBotId: 'bot-a', chatId: 'chat-a', source: { kind: 'home' }, title: 'Ship feature',
  }, bot).item;
  const item2 = items1.applyItemCommand({
    type: 'create', ownerBotId: 'bot-a', chatId: 'chat-a', source: { kind: 'home' }, title: 'Competing publish',
  }, bot).item;

  // Unknown verify profile rejected (host-only verifyProfiles, never botHome)
  assert.throws(
    () => items1.applyItemCommand({
      type: 'submit_for_review', uid: item1.uid, candidateOid: cand1.candidateOid, candidateDigest: cand1.treeOid, profileId: 'forged-profile',
    }, bot),
    (err) => err.code === 'invalid_argument',
  );

  const targetKey = `${repoDir}::main`;
  const rev1 = items1.applyItemCommand({
    type: 'submit_for_review',
    uid: item1.uid,
    candidateOid: cand1.candidateOid,
    candidateDigest: cand1.treeOid,
    targetKey,
    expectedOid: baseOid,
    profileId: 'unit',
  }, bot).review;
  assert.ok(rev1.profileDigest, 'host verifyProfile digest must be frozen');

  const rev2 = items1.applyItemCommand({
    type: 'submit_for_review',
    uid: item2.uid,
    candidateOid: cand1.candidateOid,
    candidateDigest: cand1.treeOid,
    targetKey,
    expectedOid: baseOid,
  }, bot).review;

  // Lock target_key via rev2 entering publishing -> rev1 cannot concurrently publish to same target_key
  items1.applyItemCommand({ type: 'approve_review', reviewUid: rev2.reviewUid }, owner);
  items1.applyItemCommand({ type: 'begin_publish', reviewUid: rev2.reviewUid, targetKey, expectedOid: baseOid }, owner);
  items1.applyItemCommand({ type: 'approve_review', reviewUid: rev1.reviewUid }, owner);
  assert.throws(
    () => items1.applyItemCommand({ type: 'begin_publish', reviewUid: rev1.reviewUid, targetKey, expectedOid: baseOid }, owner),
    (err) => err.code === 'publish_conflict',
  );
  // Release rev2 lock
  items1.applyItemCommand({ type: 'reject_review', reviewUid: rev2.reviewUid, reason: 'yield target lock' }, owner);

  // Simulate target OID drift before publish -> publishReviewWithGit rejects with oid_drift!
  fs.writeFileSync(path.join(repoDir, 'other.txt'), 'drifted\n', 'utf8');
  git(['add', 'other.txt']);
  git(['commit', '-m', 'drift main']);
  const driftedOid = git(['rev-parse', 'HEAD']);
  assert.notEqual(driftedOid, baseOid);

  await assert.rejects(
    () => items1.publishReviewWithGit({
      uid: item1.uid,
      reviewUid: rev1.reviewUid,
      repoPath: repoDir,
      sourceRef: cand1.candidateOid,
      targetRef: 'main',
      expectedTargetOid: baseOid,
      expectedSourceTreeOid: cand1.treeOid,
    }, owner),
    (err) => err.code === 'oid_drift',
  );
  assert.equal(items1.getReview(rev1.reviewUid).phase, 'rejected', 'drifted publish must release lock cleanly');

  // Now simulate crash during publishing AFTER git merge landed: startup reconciliation settles it!
  const prep2 = await gitManager.prepare({ repoPath: repoDir, worktreePath: wtDir2, dispatchId: 'dsp-2', useWorktree: true });
  fs.writeFileSync(path.join(prep2.worktreePath, 'crash-ok.txt'), 'landed\n', 'utf8');
  git(['add', 'crash-ok.txt'], prep2.worktreePath);
  git(['commit', '-m', 'crash landed'], prep2.worktreePath);
  const cand2 = await gitManager.inspect({ repoPath: repoDir, worktreePath: prep2.worktreePath, baseRef: driftedOid, targetRef: 'main' });

  const revCrash = items1.applyItemCommand({
    type: 'submit_for_review',
    uid: item1.uid,
    candidateOid: cand2.candidateOid,
    candidateDigest: cand2.treeOid,
    targetKey,
    expectedOid: driftedOid,
  }, bot).review;
  items1.applyItemCommand({ type: 'approve_review', reviewUid: revCrash.reviewUid }, owner);
  items1.applyItemCommand({ type: 'begin_publish', reviewUid: revCrash.reviewUid, targetKey, expectedOid: driftedOid }, owner);

  // Merge succeeds in Git, then host crashes before settle_publish
  const merged = await gitManager.merge({
    repoPath: repoDir,
    sourceRef: cand2.candidateOid,
    targetRef: 'main',
    expectedTargetOid: driftedOid,
    expectedSourceTreeOid: cand2.treeOid,
  });
  assert.equal(merged.ok, true);
  h1.close();

  // Deferred reconciliation gates writes until reconcilePublishing completes
  const hDeferred = openBotsDatabase({ dbPath, deferReconcile: true });
  assert.equal(hDeferred.reconciliation.complete, false);
  assert.throws(
    () => hDeferred.bots.setSetting('testKey', 'blocked'),
    (err) => err.code === 'db_reconciling',
  );
  const recRes = hDeferred.reconcilePublishing();
  assert.equal(recRes.complete, true);
  assert.equal(recRes.reconciled.length, 1);
  assert.equal(recRes.reconciled[0].outcome, 'settled');
  // Writes are now open and item1 is done with journal outbox populated
  hDeferred.bots.setSetting('testKey', 'ok');
  const items2 = createItemsStore(hDeferred.db);
  assert.equal(items2.get(item1.uid).status, 'done');
  assert.equal(items2.get(item1.uid).acceptedReviewUid, revCrash.reviewUid);
  assert.equal(items2.listJournalOutbox({ botId: 'bot-a', pendingOnly: true }).length, 1);
  hDeferred.close();

  await gitManager.reclaim({ repoPath: repoDir, worktreePath: wtDir1, branchName: prep1.branchName, force: true });
  await gitManager.reclaim({ repoPath: repoDir, worktreePath: wtDir2, branchName: prep2.branchName, force: true });
});

test('crew_adoptions blocks cross-bot hijacking, increments membership_epoch, and closeWork enforces generation & 4-tuple lease ABA', (t) => {
  const h = openBotsDatabase(':memory:');
  t.after(() => h.close());
  const work = createWorkStore(h.db);
  const items = createItemsStore(h.db);

  // 1. crew_adoptions anti-hijacking & epoch ABA
  const a1 = work.adoptCrewSession({ sessionId: 'sess-crew-1', botId: 'bot-a', title: 'Crew 1' }, 1000);
  assert.equal(a1.membershipEpoch, 1);
  assert.equal(a1.status, 'active');

  // Bot B cannot hijack active session owned by Bot A
  assert.throws(
    () => work.adoptCrewSession({ sessionId: 'sess-crew-1', botId: 'bot-b', title: 'Hijack' }, 1100),
    (err) => err.code === 'crew_session_owned',
  );

  // Wrong epoch release is ignored (ABA guard)
  assert.equal(work.releaseCrewSession('sess-crew-1', { botId: 'bot-a', membershipEpoch: 99, now: 1200 }), null);
  // Bot B cannot release Bot A's adoption
  assert.equal(work.releaseCrewSession('sess-crew-1', { botId: 'bot-b', membershipEpoch: 1, now: 1200 }), null);

  const rel1 = work.releaseCrewSession('sess-crew-1', { botId: 'bot-a', membershipEpoch: 1, now: 1300 });
  assert.equal(rel1.status, 'released');

  // Now Bot B can adopt -> membership_epoch increments to 2
  const b2 = work.adoptCrewSession({ sessionId: 'sess-crew-1', botId: 'bot-b', title: 'Crew 2' }, 1400);
  assert.equal(b2.botId, 'bot-b');
  assert.equal(b2.membershipEpoch, 2);
  // Stale epoch-1 release cannot touch epoch-2
  assert.equal(work.releaseCrewSession('sess-crew-1', { membershipEpoch: 1, now: 1500 }), null);

  // 2. closeWork generation CAS & 4-tuple lease ABA
  const item = items.applyItemCommand({
    type: 'create', ownerBotId: 'bot-a', chatId: 'chat-a', source: { kind: 'home' }, title: 'Leased work',
  }, { kind: 'owner' }).item;
  const started = items.linkStartedWorker(item.uid, 'dsp-lease-1', { chatId: 'chat-a', botId: 'bot-a' });
  assert.equal(started.item.status, 'working');
  assert.equal(started.item.executionFence, 1);
  assert.equal(started.item.executorRef, 'dsp-lease-1');
  assert.equal(started.item.leaseBootEpoch, h.bootEpoch);

  const w1 = work.startWork({ id: 'w-1', botId: 'bot-a', source: 'app', externalId: 'chat-a', taskId: 't-1', dispatchId: 'dsp-lease-1' }, 2000);
  // Generation mismatch rejected
  assert.equal(work.closeWork(w1.id, { reason: 'task_gone', generation: w1.generation + 1 }), null);
  // Stale lease quadruple (wrong fence or wrong boot epoch) rejected
  assert.equal(work.closeWork(w1.id, {
    reason: 'task_gone',
    generation: w1.generation,
    lease: { itemUid: item.uid, executorRef: 'dsp-lease-1', executionFence: 99, leaseBootEpoch: h.bootEpoch },
  }), null);
  assert.equal(work.closeWork(w1.id, {
    reason: 'task_gone',
    generation: w1.generation,
    lease: { itemUid: item.uid, executorRef: 'dsp-lease-1', executionFence: 1, leaseBootEpoch: 'stale-boot-epoch' },
  }), null);

  // Matching 4-tuple succeeds and clears item lease_until
  const closed = work.closeWork(w1.id, {
    reason: 'task_gone',
    generation: w1.generation,
    lease: { itemUid: item.uid, executorRef: 'dsp-lease-1', executionFence: 1, leaseBootEpoch: h.bootEpoch },
  });
  assert.ok(closed.closedAt);
  assert.equal(items.get(item.uid).leaseUntil, null);
});

test('Active Work reads bot_item_links.meta.state=open, bot-tools-registry removes bot_memory_forget & mounts readonly SCM, and rpc-router removes tidyUp/memory.history & exposes bots.work.{diff,merge,discard}', async (t) => {
  const h = openBotsDatabase(':memory:');
  t.after(() => h.close());
  const items = createItemsStore(h.db);
  const work = createWorkStore(h.db);
  const owner = { kind: 'owner' };

  const itOpenPr = items.applyItemCommand({
    type: 'create', ownerBotId: 'bot-a', chatId: 'chat-a', source: { kind: 'home' }, title: 'Done with open PR',
    links: [{ kind: 'pr', ref: 'org/repo#77', meta: { state: 'open' } }],
  }, owner).item;
  items.applyItemCommand({ type: 'owner_accept', uid: itOpenPr.uid }, owner);

  const itMergedPr = items.applyItemCommand({
    type: 'create', ownerBotId: 'bot-a', chatId: 'chat-a', source: { kind: 'home' }, title: 'Done with merged PR',
    links: [{ kind: 'pr', ref: 'org/repo#88', meta: { state: 'merged' } }],
  }, owner).item;
  items.applyItemCommand({ type: 'owner_accept', uid: itMergedPr.uid }, owner);

  const sec = buildActiveWorkSection({ id: 'bot-a' }, { itemsStore: items, workStore: work });
  assert.match(sec.text, /\[open_pr\] #1: Done with open PR \[org\/repo#77\]/);
  assert.doesNotMatch(sec.text, /org\/repo#88/);

  // Tools registry check
  const fakeRuntime = {
    dshHome: os.tmpdir(),
    botsStore: h.bots,
    itemsStore: items,
    workStore: work,
    eventBus: { emit: () => {} },
  };
  const defs = buildBotToolDefinitions(() => fakeRuntime);
  const names = new Set(defs.map((d) => d.name));
  assert.equal(names.has('bot_memory_forget'), false, 'bot_memory_forget must be removed');
  assert.equal(names.has('bot_git_inspect'), true, 'bot_git_inspect must be mounted');
  assert.equal(names.has('bot_gh_inspect'), true, 'bot_gh_inspect must be mounted');

  // RPC router check
  const table = buildRpcDispatchTable({
    ...fakeRuntime,
    botsService: {},
    memoryService: {},
    budgetService: {},
    mcpManager: {},
    sessionRuntime: {},
    groupsStore: {},
    lookAroundService: {},
    groupsService: {},
    automationsService: {},
    connectorsService: {},
    shareImportService: {},
  });
  assert.equal('bots.tidyUp.get' in table, false);
  assert.equal('bots.tidyUp.now' in table, false);
  assert.equal('bots.tidyUp.undo' in table, false);
  assert.equal('bots.memory.history' in table, false);
  assert.equal(typeof table['bots.work.diff'], 'function');
  assert.equal(typeof table['bots.work.merge'], 'function');
  assert.equal(typeof table['bots.work.discard'], 'function');

  // End-to-end bots.work.diff + bots.work.merge + bots.work.discard over a real Git worktree
  const tmp = makeTempDir('rpc-work');
  try {
    const repoDir = path.join(tmp, 'repo');
    const wtMergeDir = path.join(tmp, 'wt-merge');
    const wtDiscardDir = path.join(tmp, 'wt-discard');
    const { git, baseOid } = initGitRepo(repoDir);
    const gitManager = createGitWorktreeManager();

    const pMerge = await gitManager.prepare({ repoPath: repoDir, worktreePath: wtMergeDir, dispatchId: 'dsp-rpc-merge', useWorktree: true });
    fs.writeFileSync(path.join(pMerge.worktreePath, 'rpc-merged.txt'), 'ok\n', 'utf8');
    git(['add', 'rpc-merged.txt'], pMerge.worktreePath);
    git(['commit', '-m', 'rpc merge feature'], pMerge.worktreePath);
    work.upsertWorktreeRecord({
      dispatchId: 'dsp-rpc-merge', botId: 'bot-a', repoRoot: repoDir, worktreePath: pMerge.worktreePath, branchName: pMerge.branchName, baseSha: baseOid, status: 'retained',
    });

    const mergeItem = items.applyItemCommand({
      type: 'create', ownerBotId: 'bot-a', chatId: 'chat-a', source: { kind: 'home' }, title: 'RPC merge item',
    }, owner).item;
    items.linkStartedWorker(mergeItem.uid, 'dsp-rpc-merge', { chatId: 'chat-a', botId: 'bot-a' });

    const diffRes = await table['bots.work.diff']({ dispatchId: 'dsp-rpc-merge', targetRef: 'main' });
    assert.equal(diffRes.ok, true);
    assert.equal(diffRes.hasChanges, true);

    const mergeRes = await table['bots.work.merge']({ dispatchId: 'dsp-rpc-merge', targetRef: 'main' });
    assert.equal(mergeRes.ok, true);
    assert.equal(mergeRes.item.status, 'done');
    assert.equal(mergeRes.review.phase, 'settled');
    assert.equal(fs.existsSync(path.join(repoDir, 'rpc-merged.txt')), true);

    const pDiscard = await gitManager.prepare({ repoPath: repoDir, worktreePath: wtDiscardDir, dispatchId: 'dsp-rpc-discard', useWorktree: true });
    work.upsertWorktreeRecord({
      dispatchId: 'dsp-rpc-discard', botId: 'bot-a', repoRoot: repoDir, worktreePath: pDiscard.worktreePath, branchName: pDiscard.branchName, baseSha: baseOid, status: 'retained',
    });
    const discardItem = items.applyItemCommand({
      type: 'create', ownerBotId: 'bot-a', chatId: 'chat-a', source: { kind: 'home' }, title: 'RPC discard item',
    }, owner).item;
    items.applyItemCommand({ type: 'submit_for_review', uid: discardItem.uid, candidateDigest: 'sha256:discard' }, { kind: 'bot', botId: 'bot-a', chatId: 'chat-a' });

    const discardRes = await table['bots.work.discard']({ dispatchId: 'dsp-rpc-discard', itemUid: discardItem.uid, reason: 'Drop draft' });
    assert.equal(discardRes.ok, true);
    assert.equal(discardRes.discarded, true);
    assert.equal(discardRes.review.phase, 'rejected');
    assert.equal(fs.existsSync(wtDiscardDir), false);

    // P0-1 regression: submit review freezing snapshot A -> advance worktree to B -> bots.work.merge & publishReviewWithGit MUST reject and never mark done
    const wtSwapDir = path.join(tmp, 'wt-swap');
    const mainHeadBeforeSwap = git(['rev-parse', 'HEAD']);
    const pSwap = await gitManager.prepare({ repoPath: repoDir, worktreePath: wtSwapDir, dispatchId: 'dsp-rpc-swap', useWorktree: true });
    fs.writeFileSync(path.join(pSwap.worktreePath, 'swap.txt'), 'reviewed-snapshot-A\n', 'utf8');
    git(['add', 'swap.txt'], pSwap.worktreePath);
    git(['commit', '-m', 'snapshot A'], pSwap.worktreePath);
    const snapA = await gitManager.inspect({ repoPath: repoDir, worktreePath: pSwap.worktreePath, baseRef: mainHeadBeforeSwap, targetRef: 'main' });
    work.upsertWorktreeRecord({
      dispatchId: 'dsp-rpc-swap', botId: 'bot-a', repoRoot: repoDir, worktreePath: pSwap.worktreePath, branchName: pSwap.branchName, baseSha: mainHeadBeforeSwap, status: 'retained',
    });

    const swapItem = items.applyItemCommand({
      type: 'create', ownerBotId: 'bot-a', chatId: 'chat-a', source: { kind: 'home' }, title: 'Anti-swap publish item',
    }, owner).item;
    items.linkStartedWorker(swapItem.uid, 'dsp-rpc-swap', { chatId: 'chat-a', botId: 'bot-a' });
    const frozenRev = items.applyItemCommand({
      type: 'submit_for_review',
      uid: swapItem.uid,
      candidateOid: pSwap.branchName,
      candidateDigest: snapA.treeOid,
      targetKey: `${repoDir}::main`,
      expectedOid: mainHeadBeforeSwap,
    }, { kind: 'bot', botId: 'bot-a', chatId: 'chat-a' }).review;

    // Advance worktree & branch to unreviewed snapshot B after review submission
    fs.writeFileSync(path.join(pSwap.worktreePath, 'swap.txt'), 'UNREVIEWED-PAYLOAD-B\n', 'utf8');
    git(['add', 'swap.txt'], pSwap.worktreePath);
    git(['commit', '-m', 'unreviewed snapshot B'], pSwap.worktreePath);
    const snapB = await gitManager.inspect({ repoPath: repoDir, worktreePath: pSwap.worktreePath, baseRef: mainHeadBeforeSwap, targetRef: 'main' });
    assert.notEqual(snapB.treeOid, snapA.treeOid);

    // 1) bots.work.merge without overriding sourceRef must reject (cannot overwrite frozen digest A with live inspect B)
    await assert.rejects(
      () => table['bots.work.merge']({ dispatchId: 'dsp-rpc-swap', itemUid: swapItem.uid, targetRef: 'main' }),
      (err) => err.code === 'review_candidate_mismatch' || err.code === 'oid_drift',
    );
    // 2) bots.work.merge with caller explicitly passing snapshot B must reject with review_candidate_mismatch
    await assert.rejects(
      () => table['bots.work.merge']({
        dispatchId: 'dsp-rpc-swap', itemUid: swapItem.uid, targetRef: 'main',
        sourceRef: snapB.candidateOid, expectedSourceTreeOid: snapB.treeOid,
      }),
      (err) => err.code === 'review_candidate_mismatch',
    );
    // 3) Direct publishReviewWithGit on moved branch (without worktreePath) MUST pass frozen candidateDigest as expectedSourceTreeOid and reject with oid_drift
    await assert.rejects(
      () => items.publishReviewWithGit({
        uid: swapItem.uid, reviewUid: frozenRev.reviewUid, repoPath: repoDir,
        sourceRef: pSwap.branchName, targetRef: 'main', expectedTargetOid: mainHeadBeforeSwap, autoApprove: true,
      }, owner),
      (err) => err.code === 'oid_drift',
    );
    assert.notEqual(items.get(swapItem.uid).status, 'done', 'Anti-swap rejection must never mark item done');
    assert.equal(git(['rev-parse', 'HEAD']), mainHeadBeforeSwap, 'Target branch must remain untouched');
    await gitManager.reclaim({ repoPath: repoDir, worktreePath: wtSwapDir, branchName: pSwap.branchName, force: true });

    // P0-1 Round 2 regression: candidateOid-only submit (with targetKey/repoPath AND without repoPath) resolves true git-tree / commit-oid
    // Case A: candidateOid-only WITH targetKey (no explicit candidateDigest/treeOid) -> resolves git-tree:<treeOid> & publishes cleanly when un-drifted
    const wtOidOnlyA = path.join(tmp, 'wt-oid-only-a');
    const headBeforeA = git(['rev-parse', 'HEAD']);
    const pOnlyA = await gitManager.prepare({ repoPath: repoDir, worktreePath: wtOidOnlyA, dispatchId: 'dsp-oid-only-a', useWorktree: true });
    fs.writeFileSync(path.join(pOnlyA.worktreePath, 'oid-only-a.txt'), 'clean-a\n', 'utf8');
    git(['add', 'oid-only-a.txt'], pOnlyA.worktreePath);
    git(['commit', '-m', 'oid only A'], pOnlyA.worktreePath);
    const snapOnlyA = await gitManager.inspect({ repoPath: repoDir, worktreePath: pOnlyA.worktreePath, baseRef: headBeforeA, targetRef: 'main' });

    const itemOnlyA = items.applyItemCommand({
      type: 'create', ownerBotId: 'bot-a', chatId: 'chat-a', source: { kind: 'home' }, title: 'CandidateOid with targetKey',
    }, owner).item;
    // Invalid ref fails closed immediately (no fabricated sha256)
    assert.throws(
      () => items.applyItemCommand({
        type: 'submit_for_review', uid: itemOnlyA.uid, candidateOid: 'refs/heads/nonexistent-ref', targetKey: `${repoDir}::main`,
      }, { kind: 'bot', botId: 'bot-a', chatId: 'chat-a' }),
      (err) => err.code === 'invalid_argument',
    );
    const revOnlyA = items.applyItemCommand({
      type: 'submit_for_review', uid: itemOnlyA.uid, candidateOid: pOnlyA.branchName, targetKey: `${repoDir}::main`, expectedOid: headBeforeA,
    }, { kind: 'bot', botId: 'bot-a', chatId: 'chat-a' }).review;
    assert.equal(revOnlyA.candidateDigest, `git-tree:${snapOnlyA.treeOid}`);

    const pubOnlyA = await table['bots.work.merge']({
      repoPath: repoDir, itemUid: itemOnlyA.uid, reviewUid: revOnlyA.reviewUid, targetRef: 'main',
    });
    assert.equal(pubOnlyA.ok, true);
    assert.equal(pubOnlyA.item.status, 'done');
    assert.equal(fs.existsSync(path.join(repoDir, 'oid-only-a.txt')), true);
    await gitManager.reclaim({ repoPath: repoDir, worktreePath: wtOidOnlyA, branchName: pOnlyA.branchName, force: true });

    // Case B: candidateOid-only WITHOUT repoPath/targetKey (immutable commit SHA -> commit-oid:<sha>, mutable branch -> rejected on Git publish)
    const wtOidOnlyB = path.join(tmp, 'wt-oid-only-b');
    const headBeforeB = git(['rev-parse', 'HEAD']);
    const pOnlyB = await gitManager.prepare({ repoPath: repoDir, worktreePath: wtOidOnlyB, dispatchId: 'dsp-oid-only-b', useWorktree: true });
    fs.writeFileSync(path.join(pOnlyB.worktreePath, 'oid-only-b.txt'), 'clean-b\n', 'utf8');
    git(['add', 'oid-only-b.txt'], pOnlyB.worktreePath);
    git(['commit', '-m', 'oid only B'], pOnlyB.worktreePath);
    const commitB = git(['rev-parse', 'HEAD'], pOnlyB.worktreePath);

    const itemMutableNoRepo = items.applyItemCommand({
      type: 'create', ownerBotId: 'bot-a', chatId: 'chat-a', source: { kind: 'home' }, title: 'Mutable branch without repo context',
    }, owner).item;
    const revMutable = items.applyItemCommand({
      type: 'submit_for_review', uid: itemMutableNoRepo.uid, candidateOid: pOnlyB.branchName,
    }, { kind: 'bot', botId: 'bot-a', chatId: 'chat-a' }).review;
    assert.match(revMutable.candidateDigest, /^spec-sha256:/);
    await assert.rejects(
      () => table['bots.work.merge']({ repoPath: repoDir, itemUid: itemMutableNoRepo.uid, reviewUid: revMutable.reviewUid, targetRef: 'main' }),
      (err) => err.code === 'review_candidate_mismatch',
    );
    assert.notEqual(items.get(itemMutableNoRepo.uid).status, 'done');

    const itemCommitNoRepo = items.applyItemCommand({
      type: 'create', ownerBotId: 'bot-a', chatId: 'chat-a', source: { kind: 'home' }, title: 'Immutable commit SHA without repo context',
    }, owner).item;
    const revCommitB = items.applyItemCommand({
      type: 'submit_for_review', uid: itemCommitNoRepo.uid, candidateOid: commitB,
    }, { kind: 'bot', botId: 'bot-a', chatId: 'chat-a' }).review;
    assert.equal(revCommitB.candidateDigest, `commit-oid:${commitB}`);

    // Un-drifted commit-oid publish succeeds (resolves <sha>^{tree} and passes real tree OID to git merge)
    const pubCommitB = await table['bots.work.merge']({
      repoPath: repoDir, itemUid: itemCommitNoRepo.uid, reviewUid: revCommitB.reviewUid,
      targetRef: 'main', expectedTargetOid: headBeforeB,
    });
    assert.equal(pubCommitB.ok, true);
    assert.equal(pubCommitB.item.status, 'done');
    assert.equal(fs.existsSync(path.join(repoDir, 'oid-only-b.txt')), true);

    // Drifted worktree against commit-oid review MUST still reject
    const wtDriftC = path.join(tmp, 'wt-drift-c');
    const pDriftC = await gitManager.prepare({ repoPath: repoDir, worktreePath: wtDriftC, dispatchId: 'dsp-drift-c', useWorktree: true });
    fs.writeFileSync(path.join(pDriftC.worktreePath, 'drift-c.txt'), 'snap-1\n', 'utf8');
    git(['add', 'drift-c.txt'], pDriftC.worktreePath);
    git(['commit', '-m', 'snap 1'], pDriftC.worktreePath);
    const commitC1 = git(['rev-parse', 'HEAD'], pDriftC.worktreePath);
    const itemDriftC = items.applyItemCommand({
      type: 'create', ownerBotId: 'bot-a', chatId: 'chat-a', source: { kind: 'home' }, title: 'Drifted commit-oid review',
    }, owner).item;
    const revDriftC = items.applyItemCommand({
      type: 'submit_for_review', uid: itemDriftC.uid, candidateOid: commitC1,
    }, { kind: 'bot', botId: 'bot-a', chatId: 'chat-a' }).review;
    fs.writeFileSync(path.join(pDriftC.worktreePath, 'drift-c.txt'), 'snap-2-unreviewed\n', 'utf8');
    git(['add', 'drift-c.txt'], pDriftC.worktreePath);
    git(['commit', '-m', 'snap 2'], pDriftC.worktreePath);
    await assert.rejects(
      () => table['bots.work.merge']({
        repoPath: repoDir, worktreePath: pDriftC.worktreePath, itemUid: itemDriftC.uid, reviewUid: revDriftC.reviewUid, targetRef: 'main',
      }),
      (err) => err.code === 'review_candidate_mismatch',
    );
    assert.notEqual(items.get(itemDriftC.uid).status, 'done');
    await gitManager.reclaim({ repoPath: repoDir, worktreePath: wtOidOnlyB, branchName: pOnlyB.branchName, force: true });
    await gitManager.reclaim({ repoPath: repoDir, worktreePath: wtDriftC, branchName: pDriftC.branchName, force: true });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('v4 upgrade preserves uncheckpointed work and history, then binds only an actual worker', (t) => {
  const tmp = makeTempDir('upgrade-v4');
  const dbPath = path.join(tmp, 'bots.db');
  seedLegacyDatabase(dbPath, 4);
  const old = new DatabaseSync(dbPath);
  t.after(() => {
    old.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  old.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA wal_autocheckpoint=0;
    INSERT INTO bot_item_events (item_uid,kind,actor,data,mail,action,created_at)
      VALUES ('legacy-working-1','comment','{"kind":"owner"}','{"text":"draft"}','owed',1,1700000000001);
    INSERT INTO bot_item_links (item_uid,kind,ref,added_event)
      VALUES ('legacy-working-1','dispatch','old-run',1);
    UPDATE bot_items SET title='last WAL update' WHERE uid='legacy-working-1';
  `);
  assert.ok(fs.statSync(`${dbPath}-wal`).size > 0);
  const migrated = openBotsDatabase(dbPath);
  const snapshot = migrated.migrationBackupPath;
  try {
    const items = createItemsStore(migrated.db);
    const item = items.get('legacy-working-1');
    assert.equal(item.title, 'last WAL update');
    assert.equal(item.status, 'working');
    assert.equal(item.executorRef, null);
    assert.equal(item.leaseUntil, null);
    assert.equal(migrated.db.prepare('SELECT ref FROM bot_item_links').get().ref, 'old-run');
    assert.equal(migrated.db.prepare('SELECT mail FROM bot_item_events').get().mail, 'owed');
    const linked = items.linkStartedWorker(item.uid, 'new-run', { botId: 'bot-a' });
    assert.equal(linked.item.executorRef, 'new-run');
    assert.equal(linked.item.executionFence, 1);
    assert.equal(linked.item.leaseBootEpoch, migrated.bootEpoch);
    assert.equal(linked.statusChanged, false);
    assert.equal(items.linkStartedWorker(item.uid, 'other-run', { botId: 'bot-a' }).item.executorRef, 'new-run');
  } finally { migrated.close(); }
  const again = openBotsDatabase(dbPath);
  try { assert.equal(again.migrationBackupPath, null); } finally { again.close(); }
  const recovery = path.join(tmp, 'recovered.db');
  fs.copyFileSync(snapshot, recovery);
  const restored = new DatabaseSync(recovery);
  try {
    assert.equal(restored.prepare('PRAGMA user_version').get().user_version, 4);
    assert.equal(restored.prepare('PRAGMA quick_check').get().quick_check, 'ok');
    assert.equal(restored.prepare("SELECT title FROM bot_items WHERE status='working'").get().title, 'last WAL update');
    assert.equal(restored.prepare('SELECT mail FROM bot_item_events').get().mail, 'owed');
    assert.equal(restored.prepare('SELECT ref FROM bot_item_links').get().ref, 'old-run');
    restored.exec("UPDATE bot_items SET title='continue editing' WHERE status='working'");
  } finally { restored.close(); }
});

test('a failed schema change leaves v4 writable and does not accumulate failed snapshots', (t) => {
  const tmp = makeTempDir('rollback-v4');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const dbPath = path.join(tmp, 'bots.db');
  seedLegacyDatabase(dbPath, 4);
  const old = new DatabaseSync(dbPath);
  try {
    old.exec('ALTER TABLE bot_item_links ADD COLUMN meta TEXT');
    for (let i = 0; i < 2; i++) {
      assert.throws(() => openBotsDatabase(dbPath), /duplicate column name: meta/);
      assert.equal(old.prepare('PRAGMA user_version').get().user_version, 4);
      assert.equal(old.prepare("SELECT status FROM bot_items WHERE uid='legacy-working-1'").get().status, 'working');
      assert.equal(fs.readdirSync(tmp).filter(name => name.startsWith('bots.db.before-')).length, 0);
    }
    old.exec('ALTER TABLE bot_item_links DROP COLUMN meta');
  } finally { old.close(); }
  const h = openBotsDatabase(dbPath);
  try { assert.ok(h.migrationBackupPath); } finally { h.close(); }
});
