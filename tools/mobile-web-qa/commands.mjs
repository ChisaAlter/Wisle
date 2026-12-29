import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const image = fileURLToPath(new URL('../../mobile/web/assets/whale-head.png', import.meta.url));

export async function verifyCommandAttachments(page) {
  const line = '/plan off';
  const commands = () => page.evaluate(() => window.__qa.calls
    .filter((call) => call.method === 'commands/execute').map((call) => call.args[0].args));
  const before = (await commands()).length;
  const remove = page.locator('#attach-rail .attach-remove');
  await page.setInputFiles('#file-gallery', image);
  await remove.waitFor();
  await page.fill('#draft', line);
  await page.click('#send-btn');
  await page.locator('#composer-note').filter({ hasText: '附件不能随 /plan off 一起提供' }).waitFor();
  assert.equal(await page.inputValue('#draft'), line);
  assert.equal(await remove.count(), 1);
  const [first] = (await commands()).slice(before);
  assert.equal(first.line, line);
  assert.equal(first.submittedAttachments.length, 1);
  const [attachment] = first.submittedAttachments;
  assert.equal(attachment.type, 'image');
  assert.equal(attachment.mediaType, 'image/png');
  assert.ok(attachment.data);

  await remove.click();
  await page.click('#send-btn');
  await page.waitForFunction(() => document.querySelector('#draft').value === '');
  const submitted = (await commands()).slice(before);
  assert.equal(submitted.length, 2);
  assert.deepEqual(submitted[1], { agentId: first.agentId, line, submittedAttachments: [] });
}

export async function verifyCommandHistoryRecovery(page) {
  await page.setInputFiles('#file-gallery', image);
  await page.locator('#attach-rail .attach-remove').waitFor();
  await page.fill('#draft', '/plan 检查图片');
  const start = await page.evaluate(() => {
    const index = window.__qa.calls.length;
    window.__qa.setFail('session.history', 'history unavailable');
    document.querySelector('#send-btn').click();
    return index;
  });
  await page.waitForFunction(() => document.querySelector('#draft').value === ''
    || document.querySelector('#composer-note').textContent.includes('发送失败'));
  assert.equal(await page.inputValue('#draft'), '', 'accepted command offered for resubmission');
  assert.equal(await page.locator('#attach-rail .attach-remove').count(), 0);
  const feedback = page.locator('#composer-notice').filter({ hasText: '命令已执行' });
  await feedback.getByRole('button', { name: '重试' }).click();
  const calls = await page.evaluate((index) => window.__qa.calls.slice(index), start);
  const commands = calls.filter((call) => call.method === 'commands/execute');
  assert.equal(commands.length, 1, 'refresh retry executed the command again');
  assert.equal(commands[0].args[0].args.submittedAttachments[0].type, 'image');
  assert.ok(calls.filter((call) => call.method === 'session.history').length >= 2);
}

export async function verifyComposerTargets(page) {
  const viewport = page.viewportSize();
  await page.setInputFiles('#file-gallery', image);
  await page.locator('#attach-rail .attach-remove').waitFor();
  try {
    for (const width of [320, 349, 350, 360, 375, 390, 410, 411, 428]) {
      await page.setViewportSize({ width, height: viewport.height });
      const misses = await page.evaluate(() => {
        const rect = selector => document.querySelector(selector).getBoundingClientRect();
        const row = rect('.composer-row');
        const rail = rect('#attach-rail');
        return ['#attach-toggle', '#access-chip', '#plan-chip', '#model-chip', '#send-btn', '#stop-btn', '.attach-remove']
          .filter(selector => {
            const button = rect(selector);
            const parent = selector === '.attach-remove' ? rail : row;
            return button.width < 44 || button.height < 44
              || button.left < parent.left || button.right > parent.right + 0.5
              || button.top < parent.top || button.bottom > parent.bottom + 0.5
              || !document.elementFromPoint(button.x + button.width / 2, button.y + button.height / 2)?.closest(selector);
          });
      });
      assert.deepEqual(misses, [], `clipped or unreachable controls at ${width}px: ${misses}`);
    }
    await page.setViewportSize({ width: 320, height: viewport.height });
    const cancels = () => page.evaluate(() => window.__qa.calls.filter(call => call.method === 'session.cancel').length);
    const before = await cancels();
    await page.locator('#stop-btn').tap();
    assert.equal(await cancels(), before + 1, 'tap at 320px must reach the stop button exactly once');
    await page.locator('#attach-rail .attach-remove').tap();
    assert.equal(await page.locator('#attach-rail .attach-thumb').count(), 0);
  } finally {
    await page.setViewportSize(viewport);
  }
}

export async function verifyCommandSwitch(page, delayedMethod, { editBeforeReply = false } = {}) {
  const switchTo = async id => {
    await page.click('#menu');
    await page.locator(`#drawer-directory .session-row[data-session-id="${id}"] .session`).click();
    await page.waitForSelector(`#phone:not([data-drawer]) #draft[data-draft-session="${id}"]`);
  };
  const line = '/plan 检查图片';
  await page.setInputFiles('#file-gallery', image);
  await page.locator('#attach-rail .attach-remove').waitFor();
  await page.fill('#draft', line);
  const start = await page.evaluate(method => {
    const qa = window.__qa;
    const client = qa.clients.at(-1);
    const original = client.hostRpc;
    let submitted = false;
    client.hostRpc = async function (name, ...args) {
      const result = await original.call(this, name, ...args);
      if (name === 'commands/execute') submitted = result.value?.result?.kind === 'success';
      if (submitted && name === method) {
        client.hostRpc = original;
        await new Promise(resolve => { qa.releaseResponse = resolve; });
      }
      return result;
    };
    return qa.calls.length;
  }, delayedMethod);
  const remove = page.locator('#attach-rail .attach-remove');
  try {
    await page.click('#send-btn');
    await page.waitForFunction(() => !!window.__qa.releaseResponse);
    if (delayedMethod === 'session.history') {
      assert.equal(await page.inputValue('#draft'), '');
      assert.equal(await remove.count(), 0);
    }
    await switchTo('s-2');
    await page.fill('#draft', '另一条会话的草稿');
    if (editBeforeReply) {
      await switchTo('s-1');
      await page.fill('#draft', '切回后新输入的草稿');
      await page.setInputFiles('#file-gallery', image);
      await remove.nth(1).waitFor();
    }
  } finally {
    await page.evaluate(() => {
      window.__qa.releaseResponse?.();
      delete window.__qa.releaseResponse;
    });
  }
  if (editBeforeReply) {
    await page.waitForFunction(() => document.querySelectorAll('#attach-rail .attach-remove').length === 1);
    assert.equal(await page.inputValue('#draft'), '切回后新输入的草稿');
    await remove.tap();
    await page.fill('#draft', '');
    await switchTo('s-2');
  }
  assert.equal(await page.inputValue('#draft'), '另一条会话的草稿');
  await page.fill('#draft', '');
  await switchTo('s-1');
  assert.equal(await page.inputValue('#draft'), '', 'accepted command restored after session switch');
  assert.equal(await page.locator('#attach-rail .attach-remove').count(), 0);
  assert.equal(await page.isDisabled('#send-btn'), true);
  assert.equal(await page.evaluate(index => window.__qa.calls.slice(index)
    .filter(call => call.method === 'commands/execute').length, start), 1);
}
