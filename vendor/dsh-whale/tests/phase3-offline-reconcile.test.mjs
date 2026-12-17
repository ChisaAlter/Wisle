import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createBotsRuntime } from '../lib/bots/runtime.js';
import {
  CHANNEL_NOT_TAKEOVER_ELIGIBLE,
  FAILOVER_POLICY_CONFLICT,
  OFFLINE_MODE_INVARIANT,
  OUTBOUND_PENDING_RECONCILE,
  assertAutoFailoverPolicy,
  captureOfflineFileBranch,
  createOfflineDraftEntry,
  normalizeFactKey,
  reconcileMarkdownThreeWay,
  reconcileOfflineDraftMessages,
  reconcileOutboundReceipts,
  reconcileWorkItemsAndJournal,
} from '../lib/bots/offline-reconcile.js';

function makeTempRoot(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch { /* best-effort cleanup */ }
}

test('1. assertAutoFailoverPolicy enforces single-authoritative-history mutual exclusion and long-connection channel eligibility', (t) => {
  const root = makeTempRoot('whale-p3-policy-');
  const runtime = createBotsRuntime({ dshHome: root, allowLegacyMigration: false });
  t.after(() => {
    runtime.close();
    cleanupDir(root);
  });

  assert.ok(runtime.offlineReconcile, 'runtime.offlineReconcile toolkit must be exposed');
  assert.equal(runtime.offlineReconcile.invariant, OFFLINE_MODE_INVARIANT);

  // Mutual exclusion: autoFailoverEnabled + allowOfflineAuthoritativeExecution -> FAILOVER_POLICY_CONFLICT
  assert.throws(
    () => assertAutoFailoverPolicy({
      autoFailoverEnabled: true,
      allowOfflineAuthoritativeExecution: true,
      channels: [],
    }),
    (err) => err?.code === FAILOVER_POLICY_CONFLICT && err?.status === 409,
  );

  // Long-connection channel without managed gateway or provider-exclusive confirmation -> CHANNEL_NOT_TAKEOVER_ELIGIBLE
  assert.throws(
    () => assertAutoFailoverPolicy({
      autoFailoverEnabled: true,
      allowOfflineAuthoritativeExecution: false,
      channels: [
        { channel: 'feishu', connectionMode: 'long-connection', managedGateway: false, providerExclusiveConfirmed: false },
      ],
    }),
    (err) => err?.code === CHANNEL_NOT_TAKEOVER_ELIGIBLE && err?.status === 409 && err?.data?.ineligibleChannels?.length === 1,
  );

  // Managed gateway or provider-exclusive long-connection channels + webhook channels pass cleanly
  const okManaged = assertAutoFailoverPolicy({
    autoFailoverEnabled: true,
    allowOfflineAuthoritativeExecution: false,
    channels: [
      { channel: 'feishu', connectionMode: 'long-connection', managedGateway: true },
      { channel: 'discord', transport: 'websocket', providerExclusiveConfirmed: true },
      { channel: 'telegram', connectionMode: 'webhook' },
      { channel: 'disabled-ws', connectionMode: 'websocket', enabled: false },
    ],
  });
  assert.equal(okManaged.ok, true);
  assert.equal(okManaged.offlineWriteGateClosed, true);
  assert.equal(okManaged.mode, 'auto_failover_draft_offline');

  // Offline authoritative execution alone (with autoFailoverEnabled=false) is allowed
  const okLocalOnly = assertAutoFailoverPolicy({
    autoFailoverEnabled: false,
    allowOfflineAuthoritativeExecution: true,
  });
  assert.equal(okLocalOnly.ok, true);
  assert.equal(okLocalOnly.offlineWriteGateClosed, false);
  assert.equal(okLocalOnly.mode, 'local_offline_authoritative');
});

test('2. Offline draft capture and reconcileOfflineDraftMessages preserve idempotency and side-by-side legacy dual-active branches', () => {
  const baseRootDigest = 'a'.repeat(64);
  const d2 = createOfflineDraftEntry({
    botId: 'bot_alpha',
    clientMessageId: 'cmsg_2',
    baseRootDigest,
    localSeq: 2,
    text: 'second offline note',
    createdAt: 2000,
    autoFailoverEnabled: true,
  });
  const d1 = createOfflineDraftEntry({
    botId: 'bot_alpha',
    clientMessageId: 'cmsg_1',
    baseRootDigest,
    localSeq: 1,
    text: 'first offline note',
    createdAt: 1000,
    autoFailoverEnabled: true,
  });
  const dAlreadySent = createOfflineDraftEntry({
    botId: 'bot_alpha',
    clientMessageId: 'cmsg_auth_1',
    baseRootDigest,
    localSeq: 3,
    text: 'already on authoritative host',
    createdAt: 3000,
  });
  assert.equal(d1.authoritativeWriteGateClosed, true);
  assert.equal(d1.status, 'pending_sync');

  const branch = captureOfflineFileBranch({
    botId: 'bot_alpha',
    fileName: 'NOTES.md',
    baseRootDigest,
    baseText: '# Notes\n- A\n',
    localText: '# Notes\n- A\n- B\n',
    localSeq: 1,
  });
  assert.equal(branch.authoritativeWriteGateClosed, true);
  assert.equal(branch.changed, true);

  const reconciled = reconcileOfflineDraftMessages({
    authoritativeMessages: [
      { id: 'm1', clientMessageId: 'cmsg_auth_1', text: 'already on authoritative host' },
      { id: 'm2', clientMessageId: 'cmsg_auth_2', text: 'cloud reply after failover' },
    ],
    offlineDrafts: [d2, d1, dAlreadySent, d1],
    legacyDualActiveTurns: [
      {
        branchId: 'legacy_turn_7',
        sourceHost: 'local',
        leaseEpoch: 1,
        baseRootDigest,
        turns: [{ role: 'user', text: 'old local prompt' }, { role: 'assistant', text: 'old local reply' }],
        sideEffects: [{ tool: 'im_send', target: 'chat_1', status: 'unknown' }],
      },
    ],
  });

  // Drafts are ordered by localSeq and deduplicated against authoritative & duplicate clientMessageId
  assert.deepEqual(
    reconciled.queuedDrafts.map((d) => d.clientMessageId),
    ['cmsg_1', 'cmsg_2'],
  );
  assert.equal(reconciled.deduplicatedDrafts.length, 2);

  // Merged sequence contains ONLY authoritative messages + queued drafts (NEVER spliced legacy dual-active turns)
  assert.equal(reconciled.mergedSequence.length, 4);
  assert.equal(reconciled.mergedSequence.some((m) => m.branchId === 'legacy_turn_7'), false);

  // Legacy dual-active turns preserved side-by-side with original turns & sideEffects
  assert.equal(reconciled.hasConflicts, true);
  assert.equal(reconciled.legacyBranchComparisons.length, 1);
  assert.equal(reconciled.legacyBranchComparisons[0].neverSplicedIntoJsonl, true);
  assert.equal(reconciled.legacyBranchComparisons[0].autoReplayForbidden, true);
  assert.equal(reconciled.legacyBranchComparisons[0].localTurns.length, 2);
  assert.equal(reconciled.legacyBranchComparisons[0].sideEffects.length, 1);
});

test('3. reconcileMarkdownThreeWay honors explicit deletions without resurrection and preserves both raw sides on contradictions and ## Never dual edits', () => {
  assert.equal(normalizeFactKey('- [fact:lang] **Preferred Language**: Chinese'), 'id:lang');
  assert.equal(normalizeFactKey('- **Timezone**: UTC+8'), 'timezone');

  // Case A: Clean 3-way merge with explicit deletion (deleted fact must NOT be resurrected)
  const baseClean = [
    '# NOTES',
    '',
    '## Facts',
    '- [fact:keep] Keep Me: yes',
    '- [fact:obsolete] Old Token Policy: legacy',
    '',
    '## Never',
    '- Never force push to main',
  ].join('\n');
  const localClean = [
    '# NOTES',
    '',
    '## Facts',
    '- [fact:keep] Keep Me: yes',
    '- [fact:local_add] Timezone: UTC+8',
    '',
    '## Never',
    '- Never force push to main',
  ].join('\n');
  const remoteClean = [
    '# NOTES',
    '',
    '## Facts',
    '- [fact:keep] Keep Me: yes',
    '- [fact:obsolete] Old Token Policy: legacy',
    '- [fact:remote_add] Editor: Neovim',
    '',
    '## Never',
    '- Never force push to main',
  ].join('\n');

  const cleanResult = reconcileMarkdownThreeWay({
    fileName: 'NOTES.md',
    baseText: baseClean,
    localText: localClean,
    remoteText: remoteClean,
  });
  assert.equal(cleanResult.status, 'clean');
  assert.equal(cleanResult.hasConflicts, false);
  assert.ok(cleanResult.deletedFactKeys.includes('id:obsolete'));
  assert.equal(cleanResult.officialText.includes('Old Token Policy'), false, 'Deleted fact must never be resurrected');
  assert.ok(cleanResult.officialText.includes('Timezone: UTC+8'));
  assert.ok(cleanResult.officialText.includes('Editor: Neovim'));

  // Case B: Contradictory facts + polarity contradiction + ## Never concurrent dual edits
  const baseConflict = [
    '# SOUL',
    '',
    '## Facts',
    '- [fact:lang] Preferred Language: English',
    '',
    '## Never',
    '- Never force push to main',
  ].join('\n');
  const localConflict = [
    '# SOUL',
    '',
    '## Facts',
    '- [fact:lang] Preferred Language: Simplified Chinese',
    '- Always use strict TypeScript checks',
    '',
    '## Never',
    '- Never force push to main',
    '- Never delete user workspace files',
  ].join('\n');
  const remoteConflict = [
    '# SOUL',
    '',
    '## Facts',
    '- [fact:lang] Preferred Language: Japanese',
    '- Never use strict TypeScript checks',
    '',
    '## Never',
    '- Never force push to main',
    '- Never expose plaintext API keys',
  ].join('\n');

  const conflictResult = reconcileMarkdownThreeWay({
    fileName: 'SOUL.md',
    baseText: baseConflict,
    localText: localConflict,
    remoteText: remoteConflict,
  });

  assert.equal(conflictResult.status, 'conflict');
  assert.equal(conflictResult.hasConflicts, true);
  assert.equal(conflictResult.authoritativePreserved, true);
  // Authoritative formal version stays unchanged until manual resolution
  assert.equal(conflictResult.officialText, remoteConflict);

  const neverConflict = conflictResult.conflicts.find((c) => c.kind === 'never_section_concurrent_edit');
  assert.ok(neverConflict, '## Never concurrent dual edit must emit conflict');
  assert.ok(neverConflict.localRaw.includes('Never delete user workspace files'));
  assert.ok(neverConflict.remoteRaw.includes('Never expose plaintext API keys'));

  const factConflicts = conflictResult.conflicts.filter((c) => c.kind === 'contradictory_fact');
  assert.equal(factConflicts.length, 2, 'Both same-ID contradiction and polarity contradiction must be detected');
  assert.ok(factConflicts.some((c) => c.localRaw.includes('Simplified Chinese') && c.remoteRaw.includes('Japanese')));
  assert.ok(factConflicts.some((c) => c.localRaw.includes('Always use strict') && c.remoteRaw.includes('Never use strict')));
});

test('4. reconcileWorkItemsAndJournal deduplicates keyed events, preserves unkeyed provenance, guards baseVersion, and archives stale-epoch run results without advancing state', () => {
  const result = reconcileWorkItemsAndJournal({
    journalEntries: {
      remote: [
        { eventId: 'evt_1', seq: 1, text: 'opened task' },
        { eventId: 'evt_2', seq: 2, text: 'cloud progress' },
      ],
      local: [
        { eventId: 'evt_1', seq: 1, text: 'opened task' },
        { seq: 3, text: 'legacy unkeyed local journal line' },
      ],
    },
    tsvRows: [
      { id: 'dec_1', seq: 1, source: 'remote', decision: 'use sqlite' },
      { id: 'dec_1', seq: 1, source: 'local', decision: 'use sqlite' },
      { seq: 2, source: 'local', decision: 'legacy row without id' },
    ],
    workItemState: {
      id: 'item_42',
      status: 'in_progress',
      title: 'Ship Phase 3',
      version: 3,
      authoritativeEpoch: 2,
    },
    baseVersion: 3,
    pendingCommands: [
      { commandId: 'cmd_ok', baseVersion: 3, leaseEpoch: 2, payload: { notes: 'verified locally' } },
      { commandId: 'cmd_stale_ver', baseVersion: 2, leaseEpoch: 2, payload: { status: 'done' } },
      { commandId: 'cmd_no_ver', leaseEpoch: 2, payload: { status: 'done' } },
      { commandId: 'cmd_stale_epoch', baseVersion: 4, leaseEpoch: 1, payload: { status: 'done' } },
    ],
    staleEpochRunResults: [
      { runId: 'run_old_1', leaseEpoch: 1, outcome: 'completed', proposedStatus: 'done' },
    ],
  });

  // Journal & TSV deduplication + unkeyed record preservation
  assert.equal(result.journal.deduplicatedCount, 1);
  assert.equal(result.journal.entries.length, 3);
  assert.equal(result.journal.unkeyedRecords.length, 1);
  assert.equal(result.journal.unkeyedRecords[0].source, 'local');
  assert.equal(result.journal.unkeyedRecords[0].missingEventId, true);
  assert.equal(result.journal.unkeyedRecords[0].raw.text, 'legacy unkeyed local journal line');

  assert.equal(result.tsv.deduplicatedCount, 1);
  assert.equal(result.tsv.unkeyedRecords.length, 1);
  assert.equal(result.tsv.unkeyedRecords[0].source, 'local');

  // Work Item command guarding + stale run archiving
  assert.equal(result.workItems.appliedCommands.length, 1);
  assert.equal(result.workItems.appliedCommands[0].commandId, 'cmd_ok');
  assert.equal(result.workItems.state.version, 4);
  assert.equal(result.workItems.state.notes, 'verified locally');
  assert.equal(result.workItems.state.status, 'in_progress', 'Stale commands and stale run results must NEVER advance status to done');
  assert.equal(result.workItems.rejectedCommands.length, 3);
  assert.equal(result.workItems.archivedStaleRunResults.length, 1);
  assert.equal(result.workItems.archivedStaleRunResults[0].archivedOnly, true);
  assert.equal(result.workItems.archivedStaleRunResults[0].advancedStateMachine, false);
  assert.equal(result.workItems.staleResultsAdvancedStateMachine, false);
});

test('5. reconcileOutboundReceipts separates sent vs pending_reconcile and never auto-replays unknown outbound receipts', () => {
  const result = reconcileOutboundReceipts([
    { receiptId: 'r_1', botId: 'bot_1', channel: 'feishu', businessKey: 'bk_sent', status: 'sent', leaseEpoch: 2 },
    { receiptId: 'r_2', botId: 'bot_1', channel: 'feishu', businessKey: 'bk_unknown', providerOutcome: 'unknown', leaseEpoch: 2, payloadDigest: 'd'.repeat(64) },
    { receiptId: 'r_3', botId: 'bot_1', channel: 'telegram', businessKey: 'bk_pending', status: 'pending_reconcile', leaseEpoch: 2 },
    { receiptId: 'r_4', botId: 'bot_1', channel: 'slack', businessKey: 'bk_failed', status: 'failed', leaseEpoch: 2 },
    // Fail-closed: if same businessKey appears again as pending_reconcile, it must be paused
    { receiptId: 'r_1_dup', botId: 'bot_1', channel: 'feishu', businessKey: 'bk_sent', status: 'sent', leaseEpoch: 2 },
  ]);

  assert.equal(result.sent.length, 1);
  assert.equal(result.pendingReconcile.length, 2);
  assert.equal(result.failed.length, 1);
  assert.equal(result.hasPendingReconcile, true);
  assert.equal(result.pausedCount, 2);
  assert.deepEqual(result.autoReplayQueue, [], 'Unknown outbound receipts must NEVER be queued for automatic replay');

  assert.equal(result.manualReconciliationChecklist.length, 2);
  for (const item of result.manualReconciliationChecklist) {
    assert.equal(item.errorCode, OUTBOUND_PENDING_RECONCILE);
    assert.equal(item.autoReplayPaused, true);
    assert.equal(item.autoReplayAllowed, false);
  }
});
