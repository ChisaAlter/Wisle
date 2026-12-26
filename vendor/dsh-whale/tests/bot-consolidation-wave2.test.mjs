import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createBotsRuntime } from '../lib/bots/runtime.js';
import {
  FORGOTTEN_REL_PATH,
  NOTES_ARCHIVE_REL_PATH,
  normalizeForgottenKey,
  readForgottenEntries,
  slimNotesIfNeeded,
  unforgetFact,
  verifyByteLockedIntegrity,
} from '../lib/bots/memory-hygiene.js';
import {
  formatDeliverableChecksSummary,
  normalizeDeliverableChecks,
  resolveSafeDeliverablePath,
  runDeliverableChecks,
} from '../lib/bots/deliverable-checks.js';
import { buildItemRpcHandlers } from '../lib/bots/rpc-work-items.js';
import { resolveBotWorkerAgentOptions } from '../lib/bots/launch-route.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const require = createRequire(path.join(REPO_ROOT, 'package.json'));
const esbuild = require('esbuild');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeBotRuntime(t) {
  const dshHome = makeTempDir('wisle-wave2-home-');
  const workspaceDir = makeTempDir('wisle-wave2-ws-');
  const runtime = createBotsRuntime({
    dshHome,
    enableSchedulers: false,
    autoRecovery: false,
    allowLegacyMigration: false,
  });
  t.after(() => {
    runtime.close();
    fs.rmSync(dshHome, { recursive: true, force: true });
    fs.rmSync(workspaceDir, { recursive: true, force: true });
  });
  return { dshHome, workspaceDir, runtime };
}

test('Phase 3.3: deleting a fact records forgotten.md, blocks addFact and flushBeforeCompaction, and unforget restores it', async (t) => {
  const { runtime } = makeBotRuntime(t);
  const created = await runtime.botsService.createBot({ name: 'MemoryBot', purpose: 'test' });
  const botId = created.bot.id;
  const homeDir = runtime.botsService.filesList(botId).root;

  runtime.memoryService.addFact({ botId, homeDir, text: 'Always reply in concise bullets', date: '2026-12-01' });
  runtime.memoryService.addFact({ botId, homeDir, text: 'Keep PR titles short', date: '2026-12-02' });

  // Remove the first fact via writeNotes -> automatically recorded into memory/forgotten.md
  const keepOnlySecond = '- 2026-12-02 Keep PR titles short\n';
  const written = runtime.memoryService.writeNotes({ botId, homeDir, content: keepOnlySecond });
  assert.equal(written.forgottenAdded, 1);
  assert.ok(fs.existsSync(path.join(homeDir, FORGOTTEN_REL_PATH)));

  const forgotten = readForgottenEntries(homeDir);
  assert.equal(forgotten.entries.length, 1);
  assert.match(forgotten.entries[0].body, /Always reply in concise bullets/);

  // Re-adding the forgotten fact is skipped silently
  const blockedAdd = runtime.memoryService.addFact({ botId, homeDir, text: 'Always reply in concise bullets' });
  assert.equal(blockedAdd.skipped, true);
  assert.equal(blockedAdd.reason, 'forgotten');

  // flushBeforeCompaction also respects forgotten.md
  const flushed = runtime.memoryService.flushBeforeCompaction({
    botId,
    homeDir,
    facts: ['Always reply in concise bullets', 'New durable convention'],
    date: '2026-12-26',
  });
  assert.equal(flushed.flushedCount, 1);
  assert.match(flushed.lines[0], /New durable convention/);

  // memoryList exposes forgotten, capacity, and locked sections
  const listed = runtime.botsService.memoryList(botId);
  assert.equal(listed.forgotten.length, 1);
  assert.equal(typeof listed.notesChars, 'number');
  assert.equal(typeof listed.notesSoftLimit, 'number');

  // Short substring must NOT delete unrelated tombstones
  const partialAttempt = runtime.botsService.memoryUnforget(botId, 'concise');
  assert.equal(partialAttempt.removedCount, 0);
  assert.equal(readForgottenEntries(homeDir).entries.length, 1);

  // Exact match unforget allows re-adding
  const restored = runtime.botsService.memoryUnforget(botId, 'Always reply in concise bullets');
  assert.equal(restored.removedCount, 1);
  const allowedAdd = runtime.memoryService.addFact({ botId, homeDir, text: 'Always reply in concise bullets' });
  assert.equal(allowedAdd.added, true);
});

test('Phase 3.3: slimNotes archives full copy, preserves byte-locked sections, never tombstones archived entries, and runs in periodic sweeps', async (t) => {
  const { runtime } = makeBotRuntime(t);
  const created = await runtime.botsService.createBot({ name: 'SlimBot', purpose: 'test' });
  const botId = created.bot.id;
  const homeDir = runtime.botsService.filesList(botId).root;

  const lockedSection = [
    '## 禁止事项',
    '- 严禁跳过代码测试直接合并',
    '- 严禁泄露任何生产密钥',
  ].join('\n');
  const oldFacts = Array.from({ length: 40 }, (_, i) => (
    `- 2026-01-${String((i % 28) + 1).padStart(2, '0')} Historical note item #${i} with extra detail payload ${'x'.repeat(280)}`
  ));
  const initialContent = `# Notes\n\n${lockedSection}\n\n## 工作记录\n\n${oldFacts.join('\n')}\n`;
  runtime.memoryService.writeNotes({ botId, homeDir, content: initialContent, recordForgotten: false });

  // verifyByteLockedIntegrity catches tampering
  const tampered = verifyByteLockedIntegrity(initialContent, '# Notes\n\n## 禁止事项\n- modified\n');
  assert.equal(tampered.ok, false);
  assert.deepEqual(tampered.missingHeadings, ['## 禁止事项']);

  // slimNotes shrinks below limit, archives full snapshot, keeps locked section verbatim, no forgotten entries
  const slimRes = runtime.memoryService.slimNotes({ botId, homeDir, softLimitChars: 3000 });
  assert.equal(slimRes.slimmed, true);
  assert.ok(slimRes.archivedCount > 0);
  assert.ok(slimRes.afterChars < slimRes.beforeChars);
  assert.ok(fs.existsSync(path.join(homeDir, NOTES_ARCHIVE_REL_PATH)));
  const afterText = fs.readFileSync(path.join(homeDir, 'NOTES.md'), 'utf8');
  assert.ok(afterText.includes(lockedSection), 'byte-locked section must survive verbatim');
  assert.equal(readForgottenEntries(homeDir).entries.length, 0, 'archived entries must NOT be tombstoned');

  // runPeriodicSweeps includes notesHygiene
  const sweepRes = await runtime.runPeriodicSweeps();
  assert.equal(sweepRes.ok, true);
  assert.ok(sweepRes.notesHygiene && typeof sweepRes.notesHygiene.checked === 'number');
  assert.ok(sweepRes.notesHygiene.checked >= 1);
});

test('Phase 4: deliverableChecks verifies non-code outputs, blocks traversal, and gates executionEngine settlement', async (t) => {
  const { runtime, workspaceDir } = makeBotRuntime(t);
  const reportPath = path.join(workspaceDir, 'docs', 'summary.md');
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(reportPath, '# Release Summary\n\n## 风险评估\n\nAll checks green.\n', 'utf8');

  const normalized = normalizeDeliverableChecks([
    { type: 'file_exists', path: 'docs/summary.md' },
    { type: 'heading', path: 'docs/summary.md', text: '风险评估' },
    { type: 'contains', path: 'docs/summary.md', text: 'All checks green' },
    { type: 'not_contains', path: 'docs/summary.md', text: 'TODO_BROKEN' },
    { type: 'min_bytes', path: 'docs/summary.md', minBytes: 10 },
  ]);
  assert.equal(normalized.length, 5);
  const passReport = runDeliverableChecks(normalized, { cwd: workspaceDir });
  assert.equal(passReport.status, 'passed');
  assert.equal(passReport.passedCount, 5);
  assert.deepEqual(passReport.artifacts, ['docs/summary.md']);
  assert.match(formatDeliverableChecksSummary(passReport), /交付校验通过 \(5\/5\)/);

  // Path traversal outside root is rejected
  const traversal = runDeliverableChecks([{ type: 'file_exists', path: '../../etc/passwd' }], { cwd: workspaceDir });
  assert.equal(traversal.status, 'failed');
  assert.equal(traversal.results[0].code, 'path_outside_root');

  // Wire through executionEngine: failing deliverableCheck fails settlement
  const created = await runtime.botsService.createBot({ name: 'DocBot', purpose: 'reports' });
  const passExec = await runtime.executionEngine.submitExecution(
    {
      botId: created.bot.id,
      parentSessionId: 'sess-wave2-doc',
      cwd: workspaceDir,
      into: 'same-folder',
      prompt: 'Write summary',
      deliverableChecks: [{ type: 'heading', path: 'docs/summary.md', text: '风险评估' }],
    },
    {
      awaitCompletion: true,
      runWorkerTurn: async () => ({ ok: true, reply: 'Written summary' }),
    },
  );
  assert.equal(passExec.ok, true);
  assert.equal(passExec.passed, true);
  assert.equal(passExec.receipt.deliverableChecks.status, 'passed');

  const failExec = await runtime.executionEngine.submitExecution(
    {
      botId: created.bot.id,
      parentSessionId: 'sess-wave2-doc',
      cwd: workspaceDir,
      into: 'same-folder',
      prompt: 'Write summary with missing heading',
      deliverableChecks: [{ type: 'heading', path: 'docs/summary.md', text: '不存在的章节' }],
    },
    {
      awaitCompletion: true,
      runWorkerTurn: async () => ({ ok: true, reply: 'Done' }),
    },
  );
  assert.equal(failExec.ok, true);
  assert.equal(failExec.passed, false);
  assert.equal(failExec.state, 'failed');
  assert.equal(failExec.receipt.deliverableChecks.status, 'failed');
  assert.match(failExec.receipt.error, /交付校验失败/);
});

test('Phase 4: optional independent review verdict gate enforces self-review prohibition, blocking verdicts, and claim flow', async (t) => {
  const { runtime } = makeBotRuntime(t);
  const author = (await runtime.botsService.createBot({ name: 'AuthorBot', purpose: 'build' })).bot;
  const reviewer = (await runtime.botsService.createBot({ name: 'ReviewerBot', purpose: 'review' })).bot;

  const created = runtime.itemsStore.add(
    { ownerBotId: author.id, chatId: 'sess-author', source: { kind: 'chat' }, title: 'Ship report' },
    { kind: 'owner' },
  );
  const itemUid = created.item.uid;

  // Baseline item with no verdict closes normally
  const baselineItem = runtime.itemsStore.add(
    { ownerBotId: author.id, chatId: 'sess-author', source: { kind: 'chat' }, title: 'Simple task' },
    { kind: 'owner' },
  );
  const closedBaseline = runtime.itemsStore.applyItemCommand(
    { type: 'owner_accept', uid: baselineItem.item.uid },
    { kind: 'owner' },
  );
  assert.equal(closedBaseline.item.status, 'done');

  // Submit report for review
  const submitted = runtime.itemsStore.applyItemCommand(
    { type: 'submit_for_review', uid: itemUid, note: 'Draft ready' },
    { kind: 'bot', botId: author.id, chatId: 'sess-author' },
  );
  const reviewUid = submitted.review.reviewUid;

  // Self-review by author bot is forbidden
  assert.throws(
    () => runtime.itemsStore.applyItemCommand(
      { type: 'record_review_verdict', uid: itemUid, reviewUid, verdict: 'pass', requireClaim: true },
      { kind: 'bot', botId: author.id, chatId: 'sess-author' },
    ),
    (err) => err.code === 'self_review_forbidden',
  );

  // Independent reviewer records 'revise' -> blocks owner_accept
  runtime.itemsStore.applyItemCommand(
    { type: 'record_review_verdict', uid: itemUid, reviewUid, verdict: 'revise', summary: 'Add edge cases' },
    { kind: 'bot', botId: reviewer.id, chatId: 'sess-rev' },
  );
  assert.throws(
    () => runtime.itemsStore.applyItemCommand({ type: 'owner_accept', uid: itemUid, reviewUid }, { kind: 'owner' }),
    (err) => err.code === 'review_verdict_blocking',
  );

  // Reviewer records 'pass' with requireClaim=true -> blocks until claimed
  runtime.itemsStore.applyItemCommand(
    { type: 'record_review_verdict', uid: itemUid, reviewUid, verdict: 'pass', requireClaim: true, summary: 'LGTM' },
    { kind: 'bot', botId: reviewer.id, chatId: 'sess-rev' },
  );
  assert.throws(
    () => runtime.itemsStore.applyItemCommand({ type: 'owner_accept', uid: itemUid, reviewUid }, { kind: 'owner' }),
    (err) => err.code === 'review_verdict_unclaimed',
  );

  // Claiming verdict unlocks owner_accept
  runtime.itemsStore.applyItemCommand(
    { type: 'claim_review_verdict', uid: itemUid, reviewUid, note: 'Reviewed LGTM' },
    { kind: 'owner' },
  );
  const accepted = runtime.itemsStore.applyItemCommand(
    { type: 'owner_accept', uid: itemUid, reviewUid },
    { kind: 'owner' },
  );
  assert.equal(accepted.item.status, 'done');
});

test('Phase 5.2 & Phase 4 UI: humanizeBotErrorMessage and classifyTaskDeliverables work cleanly', async () => {
  const { humanizeBotErrorMessage } = await import('../src/client/components/bot-ui-helpers.ts');
  const epochMsg = humanizeBotErrorMessage({ code: 'STALE_LEASE_EPOCH', message: 'Stale lease epoch on host' }, true);
  assert.doesNotMatch(epochMsg, /epoch/i);
  assert.match(epochMsg, /运行位置|成员状态/);
  assert.match(humanizeBotErrorMessage('workspace_required: missing', true), /电脑与工作区/);
  assert.match(humanizeBotErrorMessage('review_candidate_mismatch', true), /目标分支|交付快照/);
  assert.match(humanizeBotErrorMessage('review_verdict_blocking', true), /独立评审/);

  // Verify BotTaskDeckDeliverables classification logic directly via esbuild transform (never skipped)
  const deliverablesPath = path.resolve(__dirname, '../src/client/components/BotTaskDeckDeliverables.tsx');
  const source = fs.readFileSync(deliverablesPath, 'utf8');
  const transformed = await esbuild.transform(source, {
    loader: 'tsx',
    format: 'cjs',
    jsx: 'automatic',
    target: 'es2022',
  });
  const mod = { exports: {} };
  const stubRequire = (id) => {
    if (id === 'react') return { useCallback: (f) => f, useEffect: () => {}, useMemo: (f) => f(), useRef: (v) => ({ current: v }), useState: (v) => [v, () => {}] };
    if (id === 'react/jsx-runtime') return { jsx: () => null, jsxs: () => null, Fragment: 'Fragment' };
    if (id === '../store/rpc') return { RPC_METHODS: {}, callBotRpc: async () => ({ items: [] }) };
    if (id === '../store/bots-store') return { useBotsLocale: () => ({ locale: 'zh-CN' }) };
    if (id === './Icons') return { IconCheck: () => null, IconFileText: () => null, IconRefresh: () => null, IconWrench: () => null };
    throw new Error(`Unexpected require in BotTaskDeckDeliverables: ${id}`);
  };
  new Function('require', 'module', 'exports', transformed.code)(stubRequire, mod, mod.exports);
  const { classifyTaskDeliverables } = mod.exports;
  assert.equal(typeof classifyTaskDeliverables, 'function');
  const out = classifyTaskDeliverables(
    [{ id: 't1', reviewReady: true, hasChanges: true }, { id: 't2', reviewReady: false, hasChanges: false }],
    [{ id: 't3', reviewReady: false, hasChanges: true }],
    [{ uid: 'i1', status: 'review' }, { uid: 'i2', status: 'working' }, { uid: 'i3', status: 'done' }],
  );
  assert.deepEqual(out.finalCodeTasks.map((t) => t.id), ['t1', 't3']);
  assert.deepEqual(out.processTasks.map((t) => t.id), ['t2']);
  assert.deepEqual(out.finalItems.map((i) => i.uid), ['i1', 'i3']);
});

test('Security #1 & #2: recordVerdict ignores caller reviewerBotId and claimReviewVerdict enforces ownership, trust, and explicit override', async (t) => {
  const { runtime } = makeBotRuntime(t);
  const author = (await runtime.botsService.createBot({ name: 'Author', purpose: 'build' })).bot;
  const other = (await runtime.botsService.createBot({ name: 'Other', purpose: 'review' })).bot;

  const itemA = runtime.itemsStore.add(
    { ownerBotId: author.id, chatId: 'sess-a', source: { kind: 'chat' }, title: 'Item A' },
    { kind: 'owner' },
  ).item;
  const itemB = runtime.itemsStore.add(
    { ownerBotId: author.id, chatId: 'sess-b', source: { kind: 'chat' }, title: 'Item B' },
    { kind: 'owner' },
  ).item;

  const revA = runtime.itemsStore.applyItemCommand(
    { type: 'submit_for_review', uid: itemA.uid, note: 'Draft A' },
    { kind: 'bot', botId: author.id, chatId: 'sess-a' },
  ).review;
  const revB = runtime.itemsStore.applyItemCommand(
    { type: 'submit_for_review', uid: itemB.uid, note: 'Draft B' },
    { kind: 'bot', botId: author.id, chatId: 'sess-b' },
  ).review;

  // #1: RPC bots.items.recordVerdict ignores caller-supplied reviewerBotId/chatId and records as owner principal
  const handlers = buildItemRpcHandlers(runtime, { kind: 'owner' }, () => {}, () => {});
  const rpcRes = handlers['bots.items.recordVerdict']({
    uid: itemA.uid,
    reviewUid: revA.reviewUid,
    verdict: 'revise',
    summary: 'Needs work',
    reviewerBotId: other.id,
    chatId: 'spoofed-chat',
  });
  const recordedEvent = rpcRes.events.find((e) => e.kind === 'review');
  assert.deepEqual(recordedEvent.actor, { kind: 'owner' });
  assert.equal(recordedEvent.data.reviewerBotId, null);

  // #2: claim_review_verdict rejects bot principal (must be owner/trusted host)
  assert.throws(
    () => runtime.itemsStore.applyItemCommand(
      { type: 'claim_review_verdict', uid: itemA.uid, reviewUid: revA.reviewUid, overrideBlocking: true },
      { kind: 'bot', botId: other.id, chatId: 'sess-other' },
    ),
    (err) => err.code === 'forbidden',
  );

  // #2: claim_review_verdict rejects mismatched reviewUid belonging to itemB
  assert.throws(
    () => runtime.itemsStore.applyItemCommand(
      { type: 'claim_review_verdict', uid: itemA.uid, reviewUid: revB.reviewUid },
      { kind: 'owner' },
    ),
    (err) => err.code === 'review_candidate_mismatch',
  );

  // #2: plain claim cannot clear blocking revise verdict without overrideBlocking: true
  assert.throws(
    () => handlers['bots.items.claimVerdict']({ uid: itemA.uid, reviewUid: revA.reviewUid, note: 'skip' }),
    (err) => err.code === 'review_verdict_blocking',
  );

  // #2: explicit overrideBlocking: true records distinct verdict_overridden action and unlocks owner_accept
  const overridden = handlers['bots.items.claimVerdict']({
    uid: itemA.uid,
    reviewUid: revA.reviewUid,
    note: 'Owner accepts risk',
    overrideBlocking: true,
  });
  assert.equal(overridden.overridden, true);
  assert.equal(overridden.events.at(-1).data.action, 'verdict_overridden');
  assert.equal(overridden.events.at(-1).data.previousVerdict, 'revise');

  const closed = runtime.itemsStore.applyItemCommand(
    { type: 'owner_accept', uid: itemA.uid, reviewUid: revA.reviewUid },
    { kind: 'owner' },
  );
  assert.equal(closed.item.status, 'done');

  // Non-blocking pass verdict with requireClaim=true still uses verdict_claimed (overridden: false)
  runtime.itemsStore.applyItemCommand(
    { type: 'record_review_verdict', uid: itemB.uid, reviewUid: revB.reviewUid, verdict: 'pass', requireClaim: true },
    { kind: 'bot', botId: other.id, chatId: 'sess-other' },
  );
  const claimed = handlers['bots.items.claimVerdict']({ uid: itemB.uid, reviewUid: revB.reviewUid });
  assert.equal(claimed.overridden, false);
  assert.equal(claimed.events.at(-1).data.action, 'verdict_claimed');
});

test('Minor #5, #6, #7 & Major #4: CJK forgotten key, exact unforget, CRLF/blank-line byte lock, multi-level symlink traversal, and launch-route', async (t) => {
  const { workspaceDir, dshHome } = makeBotRuntime(t);

  // #5: CJK trailing source stripping works without \b around CJK characters
  assert.equal(
    normalizeForgottenKey('Always use concise bullets — 记忆归档'),
    normalizeForgottenKey('Always use concise bullets'),
  );
  assert.equal(
    normalizeForgottenKey('Prefer Bun over npm (来自对话)'),
    normalizeForgottenKey('Prefer Bun over npm'),
  );

  // #5: unforgetFact matches exact key/body, never broad substring
  const memHome = path.join(dshHome, 'data', 'bots', 'hygiene-test');
  fs.mkdirSync(path.join(memHome, 'memory'), { recursive: true });
  fs.writeFileSync(
    path.join(memHome, FORGOTTEN_REL_PATH),
    '# Forgotten Notes\n\n- [2026-12-01] Keep API responses small\n- [2026-12-02] Keep API keys secret\n',
    'utf8',
  );
  assert.equal(unforgetFact(memHome, 'Keep API').removedCount, 0);
  assert.equal(unforgetFact(memHome, 'Keep API responses small').removedCount, 1);
  assert.equal(readForgottenEntries(memHome).entries.length, 1);
  assert.equal(readForgottenEntries(memHome).entries[0].body, 'Keep API keys secret');

  // #6: verifyByteLockedIntegrity rejects CRLF -> LF mutation
  const crlfLocked = '# Notes\r\n\r\n## 禁止事项\r\n- Never skip tests\r\n\r\n\r\n- Never leak secrets\r\n';
  const lfLocked = crlfLocked.replace(/\r\n/gu, '\n');
  assert.equal(verifyByteLockedIntegrity(crlfLocked, lfLocked).ok, false);
  assert.deepEqual(verifyByteLockedIntegrity(crlfLocked, lfLocked).missingHeadings, ['## 禁止事项']);

  // #6: slimNotesIfNeeded preserves CRLF and 3+ consecutive newlines inside locked sections
  const oldFacts = Array.from({ length: 20 }, (_, i) => (
    `- 2026-01-${String((i % 28) + 1).padStart(2, '0')} Old record #${i} payload ${'z'.repeat(180)}`
  )).join('\r\n');
  const fullNotes = `${crlfLocked}\r\n## 日志\r\n\r\n\r\n${oldFacts}\r\n`;
  fs.writeFileSync(path.join(memHome, 'NOTES.md'), fullNotes, 'utf8');
  let writtenContent = '';
  const slimRes = slimNotesIfNeeded({
    homeDir: memHome,
    softLimitChars: 1200,
    writeNotesFn: ({ content }) => {
      writtenContent = content;
      fs.writeFileSync(path.join(memHome, 'NOTES.md'), content, 'utf8');
    },
  });
  assert.equal(slimRes.slimmed, true);
  assert.ok(writtenContent.includes('## 禁止事项\r\n- Never skip tests\r\n\r\n\r\n- Never leak secrets'));
  assert.equal(verifyByteLockedIntegrity(fullNotes, writtenContent).ok, true);

  // #7: resolveSafeDeliverablePath walks upward across multiple missing segments past escaping symlink
  const outsideDir = makeTempDir('wisle-outside-');
  t.after(() => fs.rmSync(outsideDir, { recursive: true, force: true }));
  const linkPath = path.join(workspaceDir, 'escape-link');
  fs.symlinkSync(outsideDir, linkPath);
  const escapeCheck = resolveSafeDeliverablePath('escape-link/missing-dir/nested/report.md', [workspaceDir]);
  assert.equal(escapeCheck.ok, false);
  assert.equal(escapeCheck.code, 'path_outside_root');

  // #4: launch-route does not falsely split namespaced model IDs when knownProviders is null and firstSeg !== parentProvider
  assert.deepEqual(
    resolveBotWorkerAgentOptions(
      { defaultWorkerModel: 'od/kimi-k3.2-flash', defaultWorkerReasoningEffort: 'high' },
      null,
      { parentProvider: 'deepseek', knownProviders: null },
    ),
    { provider: 'deepseek', model: 'od/kimi-k3.2-flash', reasoningEffort: 'high' },
  );
  assert.deepEqual(
    resolveBotWorkerAgentOptions(
      { defaultWorkerModel: 'openai/gpt-5', defaultWorkerReasoningEffort: 'medium' },
      null,
      { parentProvider: 'deepseek', knownProviders: ['deepseek', 'openai'] },
    ),
    { provider: 'openai', model: 'gpt-5', reasoningEffort: 'medium' },
  );
});
