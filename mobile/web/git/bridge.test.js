import test from 'node:test';
import assert from 'node:assert/strict';
import { gitCommitListing, gitCommitPayload, gitTunnelAction, reviewedCommitPayload } from './bridge.js';
import { gitCall } from '../host/backend.js';
import { runStackedGit } from './stack.js';

test('gitTunnelAction maps titlebar camelCase onto kebab tunnel actions', () => {
  assert.equal(gitTunnelAction('gitCreateBranch'), 'git-create-branch');
  assert.equal(gitTunnelAction('gitPublishRepository'), 'git-publish');
  assert.equal(gitTunnelAction('gitSwitchBranch'), 'git-switch-branch');
  assert.equal(gitTunnelAction('git-commit'), 'git-commit');
});

test('gitCommitPayload includes optional featureBranch and filePaths', () => {
  assert.deepEqual(gitCommitPayload({ message: 'm' }), { message: 'm', options: {} });
  assert.deepEqual(
    gitCommitPayload({ message: 'm', filePaths: ['a.js'], featureBranch: true }),
    { message: 'm', filePaths: ['a.js'], options: { featureBranch: true } },
  );
});

test('a mobile commit only carries selected versions, including after an explicit refresh', () => {
  const listing = (names, version) => {
    const files = names.map(path => ({ path, version }));
    return { entries: files, review: { gitDir: '/repo/.git', head: 'abc', branch: 'main', files } };
  };
  const first = gitCommitListing(listing(['A', 'B'], 'v1'));
  const all = reviewedCommitPayload(first, 'both', false);
  assert.deepEqual(all.filePaths, ['A', 'B']);
  first.selected.delete('B');
  const next = gitCommitListing(listing(['A', 'B', 'C'], 'v2'), first.selected);
  const selected = reviewedCommitPayload(next, 'one', true);
  assert.deepEqual(selected.filePaths, ['A']);
  assert.equal(selected.options.featureBranch, true);
  assert.deepEqual(selected.options.review.files, [{ path: 'A', version: 'v2' }]);
  assert.equal(selected.options.review.head, 'abc');
  assert.equal(all.options.review.files[0].version, 'v1');
  assert.throws(() => reviewedCommitPayload(gitCommitListing({ entries: [] }), '', false), /先选择/);
  assert.throws(() => gitCommitListing({}), /完整的变更列表/);
  const legacy = gitCommitListing({ items: [{ path: 'note.txt' }] });
  assert.deepEqual(reviewedCommitPayload(legacy, 'old', false), { message: 'old', filePaths: ['note.txt'], options: {} });
});

test('missing or skipped commits cannot advance to push or PR creation', async () => {
  for (const value of [null, {}, { ok: true, skipped: true, status: 'skipped' }, { ok: false, status: 'review_changed', message: '请重新确认' }]) {
    const calls = [];
    const client = { gitRpc: async (step) => { calls.push(step); return { ok: true, value }; } };
    await assert.rejects(runStackedGit(step => gitCall(client, step, '/repo'), 'commit_push_pr'), /确认|回执/);
    assert.deepEqual(calls, ['git-commit']);
  }
});
