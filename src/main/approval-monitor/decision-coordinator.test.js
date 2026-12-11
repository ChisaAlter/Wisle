'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  DECISION_KINDS,
  createDecisionCoordinator,
} = require('./decision-coordinator');
const {
  DEFAULT_DESKTOP_FOCUS_ESCALATION_MS,
  SUPPRESSED_UNKNOWN_NO_BLIND_RESEND,
  createDeliveryLedger,
  createDesktopEscalationScheduler,
} = require('./delivery-ledger');
const { createApprovalWireClient } = require('./wire');

class FakeWebSocket extends EventEmitter {
  constructor(url, options) {
    super();
    this.url = url;
    this.options = options;
    this.sent = [];
    this.closed = false;
    FakeWebSocket.instances.push(this);
  }
  send(data) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.emit('close');
  }
  terminate() {
    this.close();
  }
}
FakeWebSocket.instances = [];

test('DecisionCoordinator unifies all four blocking kinds with CAS single-winner, revision_conflict, and actionId idempotency', () => {
  const coordinator = createDecisionCoordinator();
  try {
    assert.deepEqual([...DECISION_KINDS], [
      'tool-approval',
      'permission-approval',
      'plan-review',
      'needs_you',
    ]);

    // Register all four kinds idempotently.
    for (const kind of DECISION_KINDS) {
      const first = coordinator.register({
        decisionId: `dec-${kind}`,
        kind,
        objectId: `obj-${kind}`,
        sessionId: 'sess-1',
        runId: 'run-1',
        summary: `Blocking ${kind}`,
        payload: { step: 1 },
      });
      assert.equal(first.created, true);
      assert.equal(first.decision.revision, 1);
      assert.equal(first.decision.status, 'open');

      const dup = coordinator.register({
        decisionId: `dec-${kind}`,
        kind,
        objectId: `obj-${kind}`,
        sessionId: 'sess-1',
        summary: 'duplicate ignored',
      });
      assert.equal(dup.created, false);
      assert.equal(dup.decision.revision, 1);
    }

    // Revision bump + stale expectedRevision -> revision_conflict.
    const bumped = coordinator.bumpRevision('dec-plan-review', { step: 2, plan: 'v2' });
    assert.equal(bumped.ok, true);
    if (bumped.ok) assert.equal(bumped.revision, 2);

    const stale = coordinator.act(
      'dec-plan-review',
      1,
      'approve',
      'act-stale',
      { userId: 'u-owner', channel: 'im' },
    );
    assert.equal(stale.ok, false);
    if (!stale.ok) {
      assert.equal(stale.code, 'revision_conflict');
      assert.equal(stale.currentRevision, 2);
    }

    // Concurrent race on plan-review at revision 2 -> single winner only.
    const racers = ['act-race-1', 'act-race-2', 'act-race-3'].map((actionId, idx) => (
      coordinator.act(
        'dec-plan-review',
        2,
        idx === 0 ? 'approve' : 'reject',
        actionId,
        { userId: `u-${idx}`, channel: idx === 0 ? 'desktop' : 'feishu' },
      )
    ));
    const winners = racers.filter((r) => r.ok);
    const losers = racers.filter((r) => !r.ok);
    assert.equal(winners.length, 1);
    assert.equal(losers.length, 2);
    assert.equal(winners[0].actionId, 'act-race-1');
    assert.equal(winners[0].replayed, false);
    for (const loser of losers) {
      assert.equal(loser.code, 'already_resolved');
    }

    // Same actionId replays original result idempotently.
    const replay = coordinator.act(
      'dec-plan-review',
      2,
      'approve',
      'act-race-1',
      { userId: 'u-0', channel: 'desktop' },
    );
    assert.equal(replay.ok, true);
    if (replay.ok) {
      assert.equal(replay.replayed, true);
      assert.equal(replay.action, 'approve');
      assert.equal(replay.actionId, 'act-race-1');
      assert.equal(replay.actor.userId, 'u-0');
    }

    // act atomically wrote humanObservation(actor.userId, objectId, expectedRevision, 'handled').
    const handledObs = coordinator.getObservation({
      userId: 'u-0',
      objectId: 'obj-plan-review',
      exactRevision: 2,
      state: 'handled',
    });
    assert.ok(handledObs);
    assert.equal(handledObs.state, 'handled');
    assert.equal(handledObs.decisionId, 'dec-plan-review');

    // needs_you shares the exact same act entry point.
    const nyWin = coordinator.act(
      'dec-needs_you',
      1,
      'needs_you_approve',
      'act-ny-1',
      { userId: 'u-owner', channel: 'feishu' },
    );
    assert.equal(nyWin.ok, true);
    const nySecond = coordinator.act(
      'dec-needs_you',
      1,
      'needs_you_snooze',
      'act-ny-2',
      { userId: 'u-owner', channel: 'desktop' },
    );
    assert.equal(nySecond.ok, false);
    if (!nySecond.ok) assert.equal(nySecond.code, 'already_resolved');
  } finally {
    coordinator.close();
  }
});

test('DecisionCoordinator SQLite persistence survives restart and preserves actionId replay & DeliveryLedger state', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-decision-db-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'decisions.sqlite');

  const c1 = createDecisionCoordinator({ dbPath });
  const l1 = createDeliveryLedger({ coordinator: c1 });
  c1.register({
    decisionId: 'dec-persist-1',
    kind: 'needs_you',
    objectId: 'obj-persist-1',
    sessionId: 'sess-p',
    summary: 'Persist me',
  });
  const claim = l1.claimSend({
    decisionId: 'dec-persist-1',
    channel: 'feishu',
    targetUserId: 'u-1',
    revision: 1,
  });
  assert.equal(claim.allowed, true);
  if (claim.allowed) {
    assert.equal(claim.fencingToken, 1);
    l1.completeSend(claim.claimId, claim.fencingToken, {
      delivered: true,
      messageId: '',
      hasIdempotencyOrReconcile: false,
    });
  }
  const acted = c1.act('dec-persist-1', 1, 'approve', 'act-persist-1', { userId: 'u-1' });
  assert.equal(acted.ok, true);
  c1.close();

  // Reopen after simulated crash/restart.
  const c2 = createDecisionCoordinator({ dbPath });
  const l2 = createDeliveryLedger({ coordinator: c2 });
  try {
    const restored = c2.get('dec-persist-1');
    assert.ok(restored);
    assert.equal(restored.status, 'resolved');

    const replayed = c2.act('dec-persist-1', 1, 'approve', 'act-persist-1', { userId: 'u-1' });
    assert.equal(replayed.ok, true);
    if (replayed.ok) assert.equal(replayed.replayed, true);

    const claims = l2.listClaims({ decisionId: 'dec-persist-1' });
    assert.equal(claims.length, 1);
    assert.equal(claims[0].status, 'unknown');

    // Fencing token continues monotonically across restarts.
    c2.register({
      decisionId: 'dec-persist-2',
      kind: 'tool-approval',
      objectId: 'obj-persist-2',
      sessionId: 'sess-p',
      summary: 'Next',
    });
    const nextClaim = l2.claimSend({
      decisionId: 'dec-persist-2',
      channel: 'feishu',
      targetUserId: 'u-1',
      revision: 1,
    });
    assert.equal(nextClaim.allowed, true);
    if (nextClaim.allowed) assert.equal(nextClaim.fencingToken, 2);
  } finally {
    c2.close();
  }
});

test('humanObservation seen suppresses duplicate reminders at exactRevision without closing the decision', () => {
  const coordinator = createDecisionCoordinator();
  const ledger = createDeliveryLedger({ coordinator });
  try {
    coordinator.register({
      decisionId: 'dec-seen-1',
      kind: 'permission-approval',
      objectId: 'obj-seen-1',
      sessionId: 'sess-1',
      summary: 'Allow tool',
    });

    const obs = coordinator.observe({
      userId: 'u-alice',
      decisionId: 'dec-seen-1',
      objectId: 'obj-seen-1',
      exactRevision: 1,
      state: 'seen',
    });
    assert.equal(obs.ok, true);

    // Decision MUST remain open after 'seen'.
    assert.equal(coordinator.get('dec-seen-1')?.status, 'open');

    // Reminder to u-alice at revision 1 is suppressed.
    const suppressed = ledger.claimSend({
      decisionId: 'dec-seen-1',
      channel: 'feishu',
      targetUserId: 'u-alice',
      revision: 1,
    });
    assert.equal(suppressed.allowed, false);
    if (!suppressed.allowed) assert.equal(suppressed.suppressedReason, 'already_seen_by_user');

    // Another user at revision 1 is NOT suppressed by u-alice's seen.
    const otherUser = ledger.claimSend({
      decisionId: 'dec-seen-1',
      channel: 'slack',
      targetUserId: 'u-bob',
      revision: 1,
    });
    assert.equal(otherUser.allowed, true);

    // Advancing revision clears suppression for u-alice at the new revision.
    const bumped = coordinator.bumpRevision('dec-seen-1', { updated: true });
    assert.equal(bumped.ok, true);
    const rev2Claim = ledger.claimSend({
      decisionId: 'dec-seen-1',
      channel: 'feishu',
      targetUserId: 'u-alice',
      revision: 2,
    });
    assert.equal(rev2Claim.allowed, true);
  } finally {
    coordinator.close();
  }
});

test('DeliveryLedger enforces fencingToken and records unknown (no blind resend) on empty messageId without reconcile', () => {
  const coordinator = createDecisionCoordinator();
  const ledger = createDeliveryLedger({ coordinator });
  try {
    coordinator.register({
      decisionId: 'dec-unk-1',
      kind: 'tool-approval',
      objectId: 'obj-unk-1',
      sessionId: 'sess-u',
      summary: 'Run migration',
    });

    const c1 = ledger.claimSend({
      decisionId: 'dec-unk-1',
      channel: 'wecom',
      targetUserId: 'u-1',
      revision: 1,
    });
    assert.equal(c1.allowed, true);
    assert.ok(c1.allowed);

    // Wrong fencing token is rejected.
    const badFence = ledger.completeSend(c1.claimId, c1.fencingToken + 99, {
      delivered: true,
      messageId: 'm-1',
      hasIdempotencyOrReconcile: false,
    });
    assert.equal(badFence.ok, false);
    if (!badFence.ok) assert.equal(badFence.code, 'fencing_token_mismatch');

    // Empty messageId without idempotency/reconcile -> 'unknown', forbidding blind resend.
    const doneUnknown = ledger.completeSend(c1.claimId, c1.fencingToken, {
      delivered: true,
      messageId: '   ',
      hasIdempotencyOrReconcile: false,
    });
    assert.equal(doneUnknown.ok, true);
    if (doneUnknown.ok) {
      assert.equal(doneUnknown.status, 'unknown');
      assert.equal(doneUnknown.noBlindResend, true);
    }

    // Subsequent claimSend for same (decisionId, channel, revision) MUST hard-suppress.
    const retry = ledger.claimSend({
      decisionId: 'dec-unk-1',
      channel: 'wecom',
      targetUserId: 'u-1',
      revision: 1,
    });
    assert.equal(retry.allowed, false);
    if (!retry.allowed) {
      assert.equal(retry.suppressedReason, SUPPRESSED_UNKNOWN_NO_BLIND_RESEND);
    }

    // Channel WITH hasIdempotencyOrReconcile=true failing -> 'failed', allowing safe retry with higher fencingToken.
    const c2 = ledger.claimSend({
      decisionId: 'dec-unk-1',
      channel: 'feishu',
      targetUserId: 'u-1',
      revision: 1,
    });
    assert.equal(c2.allowed, true);
    assert.ok(c2.allowed);
    const failed = ledger.completeSend(c2.claimId, c2.fencingToken, {
      delivered: false,
      messageId: null,
      hasIdempotencyOrReconcile: true,
      errorCode: 'timeout',
    });
    assert.equal(failed.ok, true);
    if (failed.ok) assert.equal(failed.status, 'failed');

    const c3 = ledger.claimSend({
      decisionId: 'dec-unk-1',
      channel: 'feishu',
      targetUserId: 'u-1',
      revision: 1,
    });
    assert.equal(c3.allowed, true);
    if (c3.allowed) {
      assert.ok(c3.fencingToken > c2.fencingToken);
      const sent = ledger.completeSend(c3.claimId, c3.fencingToken, {
        delivered: true,
        messageId: 'om_confirmed_1',
        hasIdempotencyOrReconcile: true,
      });
      assert.equal(sent.ok, true);
      if (sent.ok) assert.equal(sent.status, 'sent');
    }

    // Once sent, duplicate send is suppressed.
    const dupSend = ledger.claimSend({
      decisionId: 'dec-unk-1',
      channel: 'feishu',
      targetUserId: 'u-1',
      revision: 1,
    });
    assert.equal(dupSend.allowed, false);
    if (!dupSend.allowed) assert.equal(dupSend.suppressedReason, 'already_sent');
  } finally {
    coordinator.close();
  }
});

test('Desktop focused 15_000ms delayed escalation suppresses IM on desktop act/seen/bump and escalates on timeout via claimSend', async () => {
  assert.equal(DEFAULT_DESKTOP_FOCUS_ESCALATION_MS, 15_000);
  FakeWebSocket.instances = [];

  const coordinator = createDecisionCoordinator();
  const ledger = createDeliveryLedger({ coordinator });
  let desktopFocused = true;
  /** @type {Array<{ decisionId: string, fencingToken: number, revision: number }>} */
  const imPushes = [];

  const client = createApprovalWireClient({
    WebSocketImpl: FakeWebSocket,
    rpcImpl: async () => ({ ok: true }),
    decisionCoordinator: coordinator,
    deliveryLedger: ledger,
    isDesktopFocused: () => desktopFocused,
    escalationDelayMs: 35,
    escalationChannel: 'feishu',
    targetUserId: 'u-desktop',
    onImEscalate: async ({ decision, claim, revision }) => {
      imPushes.push({
        decisionId: decision.decisionId,
        fencingToken: claim.fencingToken,
        revision,
      });
      return {
        delivered: true,
        messageId: `om_${decision.decisionId}_${claim.fencingToken}`,
        hasIdempotencyOrReconcile: true,
      };
    },
  });

  try {
    client.connect('http://127.0.0.1:3080', '');
    const ws = FakeWebSocket.instances[0];
    ws.emit('open');
    const streamId = ws.sent[0].streamId;
    ws.emit('message', JSON.stringify({
      type: 'item',
      streamId,
      value: { type: 'ready', clientId: 'cid-1' },
    }));

    // 1. Desktop focused: handled via desktop settle within delay -> 100% suppressed at expiry.
    ws.emit('message', JSON.stringify({
      type: 'item',
      streamId,
      value: {
        type: 'waterfall',
        event: 'approval/request',
        eventId: 'evt-handled-in-15s',
        agentId: 's-1',
        request: { toolName: 'bash' },
      },
    }));
    const p1 = client.getEscalationPromise('evt-handled-in-15s');
    assert.ok(p1);
    assert.equal(imPushes.length, 0, 'focused desktop must not immediately push IM');
    await client.settle('evt-handled-in-15s', 'allow-once');
    const r1 = await p1;
    assert.equal(r1.escalated, false);
    assert.equal(r1.suppressedReason, 'decision_already_resolved');
    assert.equal(imPushes.length, 0);

    // 2. Desktop focused: marked 'seen' within delay -> stays open, IM 100% suppressed.
    const seenReg = client.registerBlockingDecision({
      decisionId: 'ny-seen-in-15s',
      kind: 'needs_you',
      objectId: 'ny-seen-in-15s',
      sessionId: 's-1',
      summary: 'Confirm deploy',
    });
    assert.ok(seenReg?.escalation?.scheduled);
    client.observeDesktopSeen('ny-seen-in-15s', 1, 'u-desktop');
    const r2 = await seenReg.escalation.promise;
    assert.equal(r2.escalated, false);
    assert.equal(r2.suppressedReason, 'already_seen_by_user');
    assert.equal(coordinator.get('ny-seen-in-15s')?.status, 'open');
    assert.equal(imPushes.length, 0);

    // 3. Desktop focused: revision bumps within delay -> old revision escalation 100% suppressed.
    const bumpReg = client.registerBlockingDecision({
      decisionId: 'plan-bump-in-15s',
      kind: 'plan-review',
      objectId: 'plan-bump-in-15s',
      sessionId: 's-1',
      summary: 'Plan v1',
    });
    assert.ok(bumpReg?.escalation?.scheduled);
    coordinator.bumpRevision('plan-bump-in-15s', { v: 2 });
    const r3 = await bumpReg.escalation.promise;
    assert.equal(r3.escalated, false);
    assert.equal(r3.suppressedReason, 'revision_mismatch');
    assert.equal(imPushes.length, 0);

    // 4. Desktop focused: unresolved past delay -> re-enters claimSend and pushes IM once.
    const timeoutReg = client.registerBlockingDecision({
      decisionId: 'ny-timeout-escalate',
      kind: 'needs_you',
      objectId: 'ny-timeout-escalate',
      sessionId: 's-1',
      summary: 'Waiting past 15s',
    });
    assert.ok(timeoutReg?.escalation?.scheduled);
    const r4 = await timeoutReg.escalation.promise;
    assert.equal(r4.escalated, true);
    assert.equal(r4.completion?.ok, true);
    if (r4.completion?.ok) assert.equal(r4.completion.status, 'sent');
    assert.equal(imPushes.length, 1);
    assert.equal(imPushes[0].decisionId, 'ny-timeout-escalate');

    // 5. Desktop unfocused -> escalates immediately via claimSend without delay.
    desktopFocused = false;
    const scheduler = createDesktopEscalationScheduler({
      coordinator,
      ledger,
      isDesktopFocused: () => desktopFocused,
      escalationDelayMs: 15_000,
      onEscalate: async ({ decision, claim }) => {
        imPushes.push({ decisionId: decision.decisionId, fencingToken: claim.fencingToken, revision: 1 });
        return { delivered: true, messageId: 'om_immediate_1', hasIdempotencyOrReconcile: false };
      },
    });
    coordinator.register({
      decisionId: 'perm-unfocused',
      kind: 'permission-approval',
      objectId: 'perm-unfocused',
      sessionId: 's-1',
      summary: 'Away from desk',
    });
    const imm = scheduler.schedule({ decisionId: 'perm-unfocused', revision: 1 });
    assert.equal(imm.immediate, true);
    const r5 = await imm.promise;
    assert.equal(r5.escalated, true);
    assert.equal(imPushes.length, 2);
    scheduler.dispose();
  } finally {
    client.dispose();
    coordinator.close();
  }
});

test('wire.settle rejects already_resolved/revision_conflict before $events/result and suppresses IM when in-flight RPC crosses escalation timer', async () => {
  FakeWebSocket.instances = [];
  const coordinator = createDecisionCoordinator();
  const ledger = createDeliveryLedger({ coordinator });
  /** @type {Array<{ method: string, eventId: string }>} */
  const rpcCalls = [];
  /** @type {Array<string>} */
  const imPushes = [];
  /** @type {(() => void) | null} */
  let releaseInflightRpc = null;

  const client = createApprovalWireClient({
    WebSocketImpl: FakeWebSocket,
    decisionCoordinator: coordinator,
    deliveryLedger: ledger,
    isDesktopFocused: () => true,
    escalationDelayMs: 30,
    escalationChannel: 'feishu',
    targetUserId: 'u-desktop',
    rpcImpl: async (_origin, method, args) => {
      if (method === '$events/result') {
        rpcCalls.push({ method, eventId: String(args.eventId) });
        if (args.eventId === 'evt-inflight-cross-15s') {
          await new Promise((resolve) => { releaseInflightRpc = () => resolve(undefined); });
        }
      }
      return { ok: true };
    },
    onImEscalate: async ({ decision }) => {
      imPushes.push(decision.decisionId);
      return { delivered: true, messageId: `om_${decision.decisionId}`, hasIdempotencyOrReconcile: true };
    },
  });

  try {
    client.connect('http://127.0.0.1:3080', '');
    const ws = FakeWebSocket.instances[0];
    ws.emit('open');
    const streamId = ws.sent[0].streamId;
    ws.emit('message', JSON.stringify({
      type: 'item',
      streamId,
      value: { type: 'ready', clientId: 'cid-p0' },
    }));

    // 1. IM wins CAS first -> desktop wire.settle MUST NOT send $events/result and returns already_resolved.
    ws.emit('message', JSON.stringify({
      type: 'item',
      streamId,
      value: {
        type: 'waterfall',
        event: 'approval/request',
        eventId: 'evt-im-won',
        agentId: 's-1',
        request: { toolName: 'bash' },
      },
    }));
    const imWin = coordinator.act('evt-im-won', 1, 'reject', 'im-act-1', { userId: 'u-desktop', channel: 'feishu' });
    assert.equal(imWin.ok, true);

    const staleDesktop = await client.settle('evt-im-won', 'allow-once', { expectedRevision: 1 });
    assert.equal(staleDesktop?.ok, false);
    if (staleDesktop && !staleDesktop.ok) {
      assert.equal(staleDesktop.code, 'already_resolved');
    }
    assert.equal(rpcCalls.filter((c) => c.eventId === 'evt-im-won').length, 0, 'must not send conflicting $events/result');

    // 2. Revision bumps -> desktop wire.settle with stale expectedRevision MUST NOT send $events/result and returns revision_conflict.
    ws.emit('message', JSON.stringify({
      type: 'item',
      streamId,
      value: {
        type: 'waterfall',
        event: 'approval/request',
        eventId: 'evt-rev-bumped',
        agentId: 's-1',
        request: { toolName: 'bash' },
      },
    }));
    coordinator.bumpRevision('evt-rev-bumped', { v: 2 });
    const revConflict = await client.settle('evt-rev-bumped', 'allow-once', { expectedRevision: 1 });
    assert.equal(revConflict?.ok, false);
    if (revConflict && !revConflict.ok) {
      assert.equal(revConflict.code, 'revision_conflict');
      assert.equal(revConflict.currentRevision, 2);
    }
    assert.equal(rpcCalls.filter((c) => c.eventId === 'evt-rev-bumped').length, 0, 'must not send stale-revision $events/result');

    // 3. In-flight $events/result crossing escalation timer: pre-RPC 'seen' fence suppresses IM 100%,
    //    decision remains open until RPC completes, then commits via coordinator.act.
    ws.emit('message', JSON.stringify({
      type: 'item',
      streamId,
      value: {
        type: 'waterfall',
        event: 'approval/request',
        eventId: 'evt-inflight-cross-15s',
        agentId: 's-1',
        request: { toolName: 'bash' },
      },
    }));
    const escPromise = client.getEscalationPromise('evt-inflight-cross-15s');
    assert.ok(escPromise);

    const settlePromise = client.settle('evt-inflight-cross-15s', 'allow-once', { expectedRevision: 1 });
    // Wait for the 30ms escalation timer to fire WHILE $events/result RPC is still in flight!
    const escOutcome = await escPromise;
    assert.equal(escOutcome.escalated, false);
    assert.equal(escOutcome.suppressedReason, 'already_seen_by_user');
    assert.equal(imPushes.length, 0, 'in-flight desktop settle crossing 15s timer must never push duplicate IM');
    assert.equal(coordinator.get('evt-inflight-cross-15s')?.status, 'open', 'decision stays open until RPC finishes');

    // Now release the in-flight RPC and confirm CAS commit succeeds.
    assert.ok(releaseInflightRpc);
    releaseInflightRpc();
    const settled = await settlePromise;
    assert.equal(settled?.ok, true);
    assert.equal(coordinator.get('evt-inflight-cross-15s')?.status, 'resolved');
    assert.equal(rpcCalls.filter((c) => c.eventId === 'evt-inflight-cross-15s').length, 1);
  } finally {
    client.dispose();
    coordinator.close();
  }
});
