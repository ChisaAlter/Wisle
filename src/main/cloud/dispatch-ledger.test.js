'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const path = require('node:path');
const { withOwnedTempDir } = require('../../shared/fs-safe');
const { createDispatchBillingLedger } = require('./dispatch-ledger');

test('budget and receipt IDs persist by account, node and Space without pricing unknown usage as free', () =>
  withOwnedTempDir('worker-budget-', async root => {
    const file = path.join(root, 'ledger.sqlite');
    let partition = 'team';
    const open = () => createDispatchBillingLedger({ file, scope: () => partition, now: Date.now, getBudgetLimitUsd: () => 1 });
    const request = { dispatchId: 'dispatch', estimatedUsd: 0.7 };
    const receipt = { dispatchId: 'dispatch', actualUsd: 0.42, usageEventId: 'turn' };
    const before = open();
    try {
      assert.equal(before.reserve(request).remainingUsd, 0.3);
    } finally { before.close(); }
    const after = open();
    try {
      assert.equal(after.reserve(request).idempotent, true);
      assert.throws(() => after.reserve({ ...request, dispatchId: 'next' }), { code: 'BILLING_INSUFFICIENT_BUDGET' });
      partition = 'personal';
      assert.equal(after.getReservation('dispatch'), null);
      after.reserve(request);
      const unknown = after.settle({ ...receipt, costKnown: false });
      assert.equal(unknown.unpriced, 1);
      assert.equal(unknown.reservation.actualUsd, null);
      partition = 'team';
      assert.equal(after.settle(receipt).remainingUsd, 0.58);
      assert.equal(after.settle(receipt).idempotent, true);
      assert.throws(() => after.release(request), { code: 'BILLING_ALREADY_SETTLED' });
      after.reserve({ dispatchId: 'next', estimatedUsd: 0.55 });
      assert.throws(() => after.settle({ ...receipt, dispatchId: 'next' }), { code: 'BILLING_SETTLE_CONFLICT' });
      assert.equal(after.release({ dispatchId: 'next' }).reservedUsd, 0);
    } finally { after.close(); }
  }));
