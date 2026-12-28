import assert from 'node:assert/strict';

export async function verifyPartialCommit(page, { waitFor, closeOverlays, clickByText, qaCalls }) {
  await page.click('#git-pill');
  await waitFor(page, () => document.querySelector('#workspace-body .git-capsule'), 'git capsule');
  await page.evaluate(() => {
    window.__qa.world.git.hasWorkingTreeChanges = true;
    window.__qa.world.git.hasUpstream = true;
    window.__qa.world.git.isDefaultRef = true;
    window.__qa.world.git.refName = 'main';
    const entries = [{ path: 'mobile/web/app.js', xy: ' M' }, { path: 'assets/logo.png', xy: '??' }];
    const files = entries.map(({ path }, index) => ({ path, version: `100644:${String(index + 1).repeat(40)}` }));
    window.__qa.world.gitListing = { entries, review: { gitDir: '/repo/.git', head: 'a'.repeat(40), branch: 'main', files } };
  });
  await closeOverlays(page);
  await page.click('#git-pill');
  await waitFor(
    page,
    () => (document.querySelector('#workspace-body .cap-branch')?.textContent || '').includes('main')
      && (document.querySelector('#workspace-body .cap-primary')?.textContent || '').includes('提交并推送'),
    'primary 提交并推送 restored',
  );
  await page.click('#workspace-body .cap-primary');
  await waitFor(
    page,
    () => [...document.querySelectorAll('#dialog-root .dialog button')].some((node) => node.textContent.includes('提交并推送') && !node.disabled),
    'commit dialog ready',
  );
  await page.click('#dialog-root .file-choice:last-of-type input');
  await clickByText(page, '#dialog-root .dialog button', '提交并推送');
  await waitFor(
    page,
    () => {
      const git = window.__qa.calls.filter((call) => call.method === 'gitRpc').map((call) => call.args[0]);
      const commit = git.lastIndexOf('git-commit');
      const push = git.lastIndexOf('git-push');
      return !document.querySelector('#dialog-root .dialog') && commit >= 0 && push > commit;
    },
    'commit then push',
  );
  const calls = await qaCalls(page, 'gitRpc');
  assert(calls.findLast(([action]) => action === 'git-status-entries')[2].includeReview, 'commit dialog must request a review');
  const payload = calls.findLast(([action]) => action === 'git-commit')[2];
  assert(payload.filePaths.length === 1 && payload.filePaths[0] === 'mobile/web/app.js'
    && payload.options.review.files.length === 1 && payload.options.review.files[0].path === payload.filePaths[0]
    && payload.options.review.files[0].version === `100644:${'1'.repeat(40)}`, 'commit must pin only the reviewed file');
  await waitFor(page, () => document.querySelectorAll('#workspace-body .diff-file').length === 1
    && document.querySelector('#workspace-body .diff-path')?.textContent.includes('assets/logo.png'), 'partial commit leaves only the uncommitted file');
  await page.click('#workspace-back');
}

export async function verifyCleanCommit(page, { waitFor }) {
  await page.click('#git-pill');
  await waitFor(page, () => document.querySelectorAll('#workspace-body .diff-file').length === 1, 'remaining diff');
  await page.click('#workspace-body .cap-primary');
  await page.locator('#dialog-root .dialog button:enabled').filter({ hasText: '提交并推送' }).first().click();
  const clean = () => !document.querySelector('#workspace-body .diff-file')
    && document.querySelector('#workspace-body .ext-empty')?.textContent.includes('暂无未提交更改');
  await waitFor(page, clean, 'clean after commit');
  await page.click('#workspace-back');
  await page.click('#git-pill');
  await waitFor(page, clean, 'clean on reopen');
  await page.click('#workspace-back');
}

export async function verifyInterruptedPush(page, { waitFor }) {
  const start = await page.evaluate(() => {
    const qa = window.__qa;
    const path = 'mobile/web/app.js';
    qa.world.gitListing = {
      entries: [{ path, xy: ' M' }],
      review: { gitDir: '/repo/.git', head: 'b'.repeat(40), branch: 'main', files: [{ path, version: '100644:' + '3'.repeat(40) }] },
    };
    qa.world.git.hasWorkingTreeChanges = true;
    qa.setFail('git-push', 'network unavailable');
    return qa.calls.length;
  });
  await page.click('#git-pill');
  const refresh = page.locator('#workspace-body .diff-ref button');
  await refresh.click();
  await waitFor(page, () => document.querySelectorAll('#workspace-body .diff-file').length === 1, 'changed file before interrupted push');
  await page.evaluate(() => {
    const qa = window.__qa;
    const client = qa.clients.at(-1);
    const original = client.gitRpc;
    client.gitRpc = async function (action, ...args) {
      const result = await original.call(this, action, ...args);
      if (action === 'git-diff') {
        client.gitRpc = original;
        await new Promise(resolve => { qa.releaseOldDiff = resolve; });
      }
      return result;
    };
  });
  const retry = page.getByRole('button', { name: '继续未完成操作' });
  try {
    await refresh.click();
    await page.waitForFunction(() => !!window.__qa.releaseOldDiff);
    await page.click('#workspace-body .cap-primary');
    await page.locator('#dialog-root .dialog button:enabled').filter({ hasText: '提交并推送' }).first().click();
    await retry.waitFor();
    await waitFor(page, () => document.querySelector('#workspace-body .ext-empty')?.textContent.includes('暂无未提交更改'),
      'commit refreshes diff even if push fails');
  } finally {
    await page.evaluate(() => {
      window.__qa.releaseOldDiff?.();
      delete window.__qa.releaseOldDiff;
    });
  }
  assert.equal(await page.locator('#workspace-body .diff-file').count(), 0, 'late pre-commit diff must stay discarded');
  await retry.click();
  await page.locator('#dialog-root .dialog').waitFor({ state: 'hidden' });
  const calls = await page.evaluate(index => window.__qa.calls.slice(index)
    .filter(call => call.method === 'git-commit' || call.method === 'git-push').map(call => call.method), start);
  assert.deepEqual(calls, ['git-commit', 'git-push', 'git-push']);
  await page.click('#workspace-back');
}
