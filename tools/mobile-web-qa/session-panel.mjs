import assert from 'node:assert/strict';

export function prepareSessionPanel() {
  window.__qa.world.projections['s-1'] = {
    todos: [{ content: '核对任务提醒', status: 'in_progress' }],
    turnOutline: [
      { turn: 1, seq: 0, prompt: '最早的提问' },
      { turn: 2, seq: 5, prompt: '第二轮' },
      { turn: 3, seq: 224, prompt: '最近的提问' },
    ],
  };
}

export async function verifySessionPanel(page) {
  const panel = page.locator('.overview-layer');
  await page.fill('#draft', '轮次跳转草稿');
  await page.click('#session-details');
  await panel.getByText('核对任务提醒').waitFor();
  await panel.getByText('对话轨迹').click();
  await panel.getByText('最早的提问').click();
  await panel.getByText('用户第 1 条', { exact: true }).waitFor();
  await panel.getByRole('button', { name: '返回' }).click();
  await panel.getByText('最近的提问').click();
  await panel.waitFor({ state: 'hidden' });
  await page.waitForFunction(() => {
    const log = document.querySelector('#log');
    const row = [...log.querySelectorAll('.user')].find((item) => item.textContent === '用户第 225 条');
    const offset = row?.getBoundingClientRect().top - log.getBoundingClientRect().top;
    return offset >= -2 && offset < 40;
  });
  assert.equal(await page.inputValue('#draft'), '轮次跳转草稿');
  await page.fill('#draft', '');
}

export async function verifyUnreadFilter(page) {
  const update = (readTurn) => page.evaluate((read) => {
    const state = { sessionId: 's-2', completedTurn: 1, readTurn: read, failed: true };
    window.__qa.emitMux({ envelope: { payload: { type: 'host/session-unread-changed', state } } });
  }, readTurn);
  await update(0);
  await page.click('#menu');
  await page.click('#session-filters [data-filter="unread"]');
  const rows = page.locator('#drawer .session-row[data-session-id]');
  await rows.first().waitFor();
  assert.deepEqual(await rows.evaluateAll((items) => items.map((row) => row.dataset.sessionId)), ['s-2']);
  await update(1);
  await rows.first().waitFor({ state: 'detached' });
  await page.click('#session-filters [data-filter="all"]');
  await page.click('#drawer-close');
}
