import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createGitWorktreeManager } from 'dsh-shared/git-worktree';
import { createBotsRuntime } from '../lib/bots/runtime.js';
import { createExecutionEngine } from '../lib/bots/execution-engine.js';
import { buildRpcDispatchTable } from '../lib/bots/rpc-router.js';

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-'));
  const repoPath = path.join(root, 'repo');
  const runtime = createBotsRuntime({
    ctx: {}, dshHome: path.join(root, 'home'), allowLegacyMigration: false, enableSchedulers: false,
    enableFolderWatcher: false, autoRecovery: false, _skipImActionBinding: true, installAgentPermissionSync: false,
  });
  t.after(() => { runtime.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const { itemsStore: items, workStore: work } = runtime;
  const created = await runtime.botsService.createBot({ name: 'Builder' });
  const botId = (created.bot ?? created).id;
  const actor = { kind: 'bot', botId, chatId: 'planning' };
  const rpc = buildRpcDispatchTable(runtime);
  const create = (title) => items.add({ ownerBotId: botId, chatId: actor.chatId, source: { kind: 'chat', title: 'Build' }, title, status: 'working' }, actor).item.uid;
  const submit = (uid, details) => items.applyItemCommand({ type: 'submit_for_review', uid, ...details }, actor).review;
  const git = (...args) => execFileSync('git', args, { cwd: repoPath, encoding: 'utf8', stdio: 'pipe' }).trim();
  const init = () => {
    fs.mkdirSync(repoPath); git('init', '-b', 'main'); git('config', 'user.name', 'Delivery Test'); git('config', 'user.email', 'test@example.com');
    git('commit', '--allow-empty', '-m', 'base');
    return git('rev-parse', 'HEAD');
  };
  const manager = createGitWorktreeManager();
  async function dispatch(uid, id) {
    const worktreePath = path.join(root, id);
    const prepared = await manager.prepare({ repoPath, worktreePath, dispatchId: id, useWorktree: true });
    work.upsertWorktreeRecord({ dispatchId: id, botId, repoRoot: repoPath, worktreePath, branchName: prepared.branchName, baseSha: git('rev-parse', 'HEAD'), status: 'retained' });
    items.linkStartedWorker(uid, id, actor);
    fs.writeFileSync(path.join(worktreePath, id + '.txt'), id + '\n');
    const snap = await manager.inspect({ repoPath, worktreePath, targetRef: 'main' });
    return { ...snap, worktreePath, dispatchId: id };
  }
  const engine = createExecutionEngine({ runtime, deliverWake: async () => true });
  const run = (uid, id, argv, ok = true) => engine.submitExecution({
    dispatchId: id, botId, parentSessionId: actor.chatId, cwd: repoPath, itemUid: uid,
    into: 'new-worktree', prompt: 'edit file', verifyArgv: argv,
  }, { awaitCompletion: true, allowCustomVerifyCmd: true, runWorkerTurn: async ({ effectiveCwd }) => {
    fs.writeFileSync(path.join(effectiveCwd, 'search.js'), 'export const answer = 42;\n');
    return { ok, reply: 'all tests passed' };
  } });
  return { runtime, items, botId, rpc, init, create, submit, git, repoPath, dispatch, run };
}

test('owner can read, return and accept the exact revised report without a repository', async (t) => {
  const { items, rpc, create, submit, botId } = await fixture(t);
  const uid = create('Compare providers');
  const first = submit(uid, { note: 'Initial findings' });
  const list = () => rpc['bots.items.owner.list']({ botId }).items.find(item => item.uid === uid);
  assert.equal(list().activeReview.summary, 'Initial findings');
  assert.equal(list().activeReview.kind, 'report');
  const respond = (review, action) => rpc['bots.items.owner.review']({ uid, reviewUid: review.reviewUid, action, reason: 'Add samples' });
  await respond(first, 'return');
  assert.equal(items.get(uid).status, 'planned');
  const next = submit(uid, { note: 'Three samples\nSource: logs' });
  await assert.rejects(async () => respond(first, 'accept'), { code: 'review_changed' });
  const detail = rpc['bots.items.owner.show']({ uid, limit: 1 });
  assert.equal(detail.reviews[0].summary, 'Three samples\nSource: logs');
  assert.equal(detail.reviews[0].submittedBy.botId, botId);
  await respond(next, 'accept');
  assert.equal(items.get(uid).status, 'done');
  assert.equal(items.get(uid).acceptedReviewUid, next.reviewUid);
  assert.equal(items.getReview(next.reviewUid).phase, 'settled');
});

for (const preview of [true, false]) test(`commit-only review, preview=${preview}: merge the frozen commit, not HEAD`, async (t) => {
  const { rpc, init, create, submit, git, repoPath } = await fixture(t);
  const base = init();
  git('checkout', '-b', 'feature');
  fs.writeFileSync(path.join(repoPath, 'search.js'), 'const answer = 42;\n');
  git('add', 'search.js'); git('commit', '-m', 'feature');
  const oid = git('rev-parse', 'HEAD');
  git('checkout', 'main');
  const uid = create('Add search');
  const review = submit(uid, { candidateOid: oid, targetKey: `${repoPath}::main`, expectedOid: base });
  const request = { itemUid: uid, reviewUid: review.reviewUid };
  await assert.rejects(async () => rpc['bots.items.owner.status']({ uid, status: 'done' }), { code: 'publish_conflict' });
  if (preview) {
    const diff = await rpc['bots.work.diff'](request);
    assert.equal(diff.candidateOid, oid);
    assert.equal(diff.mergePreview.sourceOid, oid);
    assert.match(diff.diff, /search.js/);
  }
  const result = await rpc['bots.work.merge'](request);
  assert.equal(result.item.status, 'done');
  assert.equal(git('rev-parse', 'HEAD'), oid);
});

test('two dispatches: late actions cannot switch worktrees, unchanged uncommitted edits survive a cross-second preview', async (t) => {
  const { rpc, init, create, submit, git, repoPath, dispatch } = await fixture(t);
  const base = init();
  const uid = create('Multiple workers');
  const first = await dispatch(uid, 'first');
  const second = await dispatch(uid, 'second');
  const review = submit(uid, { dispatchId: first.dispatchId, candidateOid: first.candidateOid, candidateDigest: first.treeOid, targetKey: `${repoPath}::main`, expectedOid: base });
  const action = { itemUid: uid, reviewUid: review.reviewUid };
  const wrong = { ...action, dispatchId: second.dispatchId };
  await assert.rejects(rpc['bots.work.discard'](wrong), { code: 'review_candidate_mismatch' });
  await assert.rejects(rpc['bots.work.merge']({ ...action, itemUid: create('Other') }), { code: 'review_candidate_mismatch' });
  assert.ok(fs.existsSync(second.worktreePath));
  await new Promise(resolve => setTimeout(resolve, 1100));
  const diff = await rpc['bots.work.diff'](action);
  assert.equal(diff.candidateOid, first.candidateOid);
  assert.equal(diff.dispatchId, 'first');
  assert.match(diff.diff, /first.txt/);
  assert.doesNotMatch(diff.diff, /second.txt/);
  const merged = await rpc['bots.work.merge']({ ...action, cleanup: false });
  assert.equal(merged.item.status, 'done');
  assert.equal(git('rev-parse', 'HEAD'), first.candidateOid);
  await assert.rejects(rpc['bots.work.discard'](action), { code: 'review_changed' });
});

test('a worker reply is never verification; structured local commands produce bounded evidence on the selected candidate', async (t) => {
  const { init, create, submit, run } = await fixture(t);
  init();
  for (const [id, argv, ok, expected] of [
    ['none', undefined, true, 'not_requested'], ['stop', ['node', '--version'], false, 'not_run'],
    ['bad', ['node', '--test', 'missing.test.js'], true, 'failed'], ['good', ['node', '--version'], true, 'passed'],
  ]) {
    const uid = create(id);
    const result = await run(uid, id, argv, ok);
    const receipt = result.receipt;
    assert.equal(receipt.verifyStatus, expected);
    assert.equal(result.decisionEntry.decision === 'verified', expected === 'passed');
    assert.doesNotMatch(result.decisionEntry.evidence, /all tests passed/);
    if (expected === 'passed') {
      assert.equal(receipt.verifyExitCode, 0);
      assert.match(receipt.verifyOutput, /^v\d+\./);
      const review = submit(uid, { note: 'Delivered search', dispatchId: id });
      assert.equal(review.kind, 'code');
      assert.equal(review.candidateOid, receipt.worktree.candidateOid);
      assert.equal(review.verification.status, 'passed');
      assert.deepEqual(review.verification.argv, argv);
    } else if (expected === 'failed') assert.notEqual(receipt.verifyExitCode, 0);
    else assert.equal(receipt.verifyExitCode, null);
  }
});

test('real target and checkout drift are flagged separately; neither allows replacing the approved object', async (t) => {
  const { init, create, submit, git, repoPath, dispatch, rpc, items } = await fixture(t);
  const expectedOid = init();
  const uid = create('Drift');
  const wt = await dispatch(uid, 'drift');
  const review = submit(uid, { dispatchId: wt.dispatchId, candidateOid: wt.candidateOid, expectedOid, targetKey: `${repoPath}::main` });
  const req = { reviewUid: review.reviewUid, itemUid: uid };
  assert.match(git('for-each-ref', '--format=%(objectname)', 'refs/wisle/reviews'), new RegExp(wt.candidateOid));
  fs.writeFileSync(path.join(wt.worktreePath, 'drift.txt'), 'revised\n');
  const changed = await rpc['bots.work.diff'](req);
  assert.equal(changed.checkoutChanged, true);
  assert.doesNotMatch(changed.diff, /revised/);
  await assert.rejects(rpc['bots.work.merge'](req), { code: 'review_candidate_mismatch' });
  await assert.rejects(rpc['bots.work.discard'](req), { code: 'review_candidate_mismatch' });
  fs.writeFileSync(path.join(wt.worktreePath, 'drift.txt'), 'drift\n');
  git('commit', '--allow-empty', '-m', 'target advanced');
  const drift = await rpc['bots.work.diff'](req);
  assert.equal(drift.checkoutChanged, false);
  assert.equal(drift.targetChanged, true);
  await assert.rejects(rpc['bots.work.merge'](req), { code: 'oid_drift' });
  await assert.rejects(rpc['bots.work.merge']({ ...req, expectedTargetOid: git('rev-parse', 'HEAD') }), { code: 'review_candidate_mismatch' });
  assert.equal(items.get(uid).status, 'review');
  rpc['bots.items.owner.review']({ uid, reviewUid: review.reviewUid, action: 'return', reason: 'Rebase' });
  assert.equal(git('for-each-ref', 'refs/wisle/reviews'), '');
  assert.ok(fs.existsSync(wt.worktreePath));
});

test('unsupported, missing receipts and conflicting verification instructions never count as successful runs', async () => {
  const { verificationEvidence } = await import('../lib/bots/verification.js');
  const { validateExecutionSpec } = await import('../lib/bots/execution-spec.js');
  const spec = { botId: 'b', parentSessionId: 's', cwd: '/repo', prompt: 'fix', verifyArgv: ['node', '--version'] };
  assert.equal(verificationEvidence(spec, { code: 'unsupported' }).verifyStatus, 'unsupported');
  assert.equal(verificationEvidence(spec, { ok: true, tail: 'green' }).verifyStatus, 'not_run');
  assert.equal(verificationEvidence(spec, { ok: true, exitCode: 0 }).verifyStatus, 'not_run');
  assert.throws(() => validateExecutionSpec(spec), { code: 'unauthorized_verify_cmd' });
  assert.throws(() => validateExecutionSpec({ ...spec, verifyCmd: 'npm test' }, { allowCustomVerifyCmd: true }), { code: 'invalid_verify_argv' });
});

test('work confirmation shows the resolved command, rejects ambiguous input, and cancels before launch', async (t) => {
  const { runtime, init, botId, repoPath } = await fixture(t);
  const { executeWorkStart } = await import('../lib/bots/bot-tools-work.js');
  init();
  const prompts = [];
  const request = args => executeWorkStart(runtime, { bot: runtime.botsStore.getBot(botId), sessionId: 'planning' }, {
    cwd: repoPath, prompt: 'edit file', ...args,
  }, {
    options: {}, exec: {}, resolveWorktreeRunner: () => runtime.worktreeRunner,
    requireConfirm: async prompt => { prompts.push(prompt.details); return { ok: false, detail: 'declined' }; },
  });
  await request({ verifyProfileId: 'node-version' });
  await request({ verifyArgv: ['node', '--version'] });
  await request({});
  const conflict = await request({ verifyCmd: 'npm test', verifyArgv: ['node', '--version'] });
  assert.equal(conflict.ok, false);
  assert.equal(prompts.length, 3);
  assert.match(prompts[0], /验证命令: node --version/);
  assert.match(prompts[1], /验证命令: node --version/);
  assert.match(prompts[2], /验证命令: 未请求/);
  assert.equal(runtime.workStore.listExecutions({ botId }).length, 0);
});

test('submitForReviewAsync pins/unpins outside SQLite tx, cleans up on rollback/drift/dedup, and powers bot_item_done & bots.work.merge', async (t) => {
  const { runtime, items, botId, rpc, init, create, git, repoPath, dispatch } = await fixture(t);
  const { buildZeroTrustBotItemTools } = await import('../lib/bots/bot-tools-items-adapter.js');
  const expectedOid = init();
  const uid = create('Async review');
  const first = await dispatch(uid, 'async-first');
  const second = await dispatch(uid, 'async-second');
  const botAdapter = items.createBotItemAdapter({ botId, chatId: 'planning' });

  // 1. Async submission pins synthetic ref and supports idempotency deduplication without leaking extra refs
  const firstRes = await botAdapter.submitForReviewAsync({
    uid,
    dispatchId: first.dispatchId,
    candidateOid: first.candidateOid,
    targetKey: `${repoPath}::main`,
    expectedOid,
    requestId: 'req-async-1',
    note: 'First async delivery',
  });
  assert.equal(firstRes.item.status, 'review');
  assert.equal(firstRes.review.candidateOid, first.candidateOid);
  const refsAfterFirst = git('for-each-ref', '--format=%(refname) %(objectname)', 'refs/wisle/reviews').split('\n').filter(Boolean);
  assert.equal(refsAfterFirst.length, 1);
  assert.match(refsAfterFirst[0], new RegExp(first.candidateOid));

  const dedupRes = await botAdapter.submitForReviewAsync({
    uid,
    dispatchId: first.dispatchId,
    candidateOid: first.candidateOid,
    targetKey: `${repoPath}::main`,
    expectedOid,
    requestId: 'req-async-1',
    note: 'First async delivery',
  });
  assert.equal(dedupRes.deduplicated, true);
  const refsAfterDedup = git('for-each-ref', '--format=%(refname) %(objectname)', 'refs/wisle/reviews').split('\n').filter(Boolean);
  assert.equal(refsAfterDedup.length, 1, 'deduplicated submission must not leave an extra pinned ref');

  // 2. Superseding an active synthetic review unpins the old ref asynchronously and keeps only the new ref
  const secondRes = await botAdapter.submitForReviewAsync({
    uid,
    dispatchId: second.dispatchId,
    candidateOid: second.candidateOid,
    targetKey: `${repoPath}::main`,
    expectedOid,
    note: 'Second async delivery',
  });
  assert.equal(secondRes.review.candidateOid, second.candidateOid);
  const refsAfterSecond = git('for-each-ref', '--format=%(refname) %(objectname)', 'refs/wisle/reviews').split('\n').filter(Boolean);
  assert.equal(refsAfterSecond.length, 1);
  assert.match(refsAfterSecond[0], new RegExp(second.candidateOid));

  // 3. Transaction rollback (e.g., idempotency_conflict) automatically cleans up the pre-pinned ref
  await assert.rejects(
    () => botAdapter.submitForReviewAsync({
      uid,
      dispatchId: first.dispatchId,
      candidateOid: first.candidateOid,
      targetKey: `${repoPath}::main`,
      expectedOid,
      requestId: 'req-async-1',
      note: 'Conflicting args',
    }),
    { code: 'idempotency_conflict' },
  );
  const refsAfterConflict = git('for-each-ref', '--format=%(refname) %(objectname)', 'refs/wisle/reviews').split('\n').filter(Boolean);
  assert.equal(refsAfterConflict.length, 1);
  assert.match(refsAfterConflict[0], new RegExp(second.candidateOid));

  // 4. bot_item_done tool uses async submission path end-to-end
  const uidDone = create('Tool async done');
  const wtDone = await dispatch(uidDone, 'tool-done');
  const tools = buildZeroTrustBotItemTools(
    () => runtime,
    () => ({ bot: runtime.botsStore.getBot(botId), sessionId: 'planning' }),
  );
  const doneTool = tools.find((tool) => tool.name === 'bot_item_done');
  assert.ok(doneTool);
  const toolOut = await doneTool.execute({
    id: uidDone,
    dispatchId: wtDone.dispatchId,
    candidateOid: wtDone.candidateOid,
    note: 'Submitted via bot_item_done',
  }, {});
  assert.equal(toolOut.ok, true);
  const parsedOut = JSON.parse(toolOut.detail);
  assert.equal(parsedOut.status, 'review');
  assert.ok(parsedOut.reviewUid);

  // 5. Dispatch drift during async freeze window fails closed with review_candidate_mismatch
  const uidDrift = create('Drift during async freeze');
  const wtDrift = await dispatch(uidDrift, 'async-drift');
  const driftPromise = botAdapter.submitForReviewAsync({
    uid: uidDrift,
    dispatchId: wtDrift.dispatchId,
    candidateOid: wtDrift.candidateOid,
    targetKey: `${repoPath}::main`,
    expectedOid,
    note: 'Will drift before commit',
  });
  // Mutate bot_worktrees status immediately while async git freeze is in flight
  runtime.db.prepare("UPDATE bot_worktrees SET status = 'cleaned' WHERE dispatch_id = ?").run(wtDrift.dispatchId);
  await assert.rejects(() => driftPromise, { code: 'review_candidate_mismatch' });
  const refsAfterDrift = git('for-each-ref', '--format=%(refname) %(objectname)', 'refs/wisle/reviews').split('\n').filter(Boolean);
  assert.equal(
    refsAfterDrift.some((line) => line.includes(wtDrift.candidateOid)),
    false,
    'drift rollback must clean up pre-pinned ref',
  );

  // 6. bots.work.merge without pre-existing activeReview uses async submitForReviewAsync + merge
  const uidMerge = create('Direct merge async');
  const wtMerge = await dispatch(uidMerge, 'direct-merge');
  const merged = await rpc['bots.work.merge']({
    itemUid: uidMerge,
    dispatchId: wtMerge.dispatchId,
    cleanup: false,
  });
  assert.equal(merged.item.status, 'done');
  assert.equal(git('rev-parse', 'HEAD'), merged.review.candidateOid);
  assert.equal(git('rev-parse', 'HEAD^{tree}'), wtMerge.treeOid);
});
