import assert from 'node:assert/strict';

// Use the message path so the SPA, sandbox and lazy engines all load from
// the same (possibly prefixed) mobile site.
export async function verifyWhaleCard(page, emitMuxEvent) {
  const logo = page.locator('#drawer img.brand-avatar');
  await logo.evaluate(async (image) => { await image.decode(); });
  const program = [
    'root = Col([',
    '  Mermaid({ code: "graph LR; A[Ready]-->B[Done]" }),',
    '  EChart({ chart: "bar", height: 190, data: [{ label: "Apr", value: 3 }, { label: "May", value: 6 }] })',
    '])',
  ].join('\n');
  const atTail = () => {
    const log = document.getElementById('log');
    return log.scrollHeight - log.clientHeight - log.scrollTop <= 1;
  };
  const expectTail = async (stage) => {
    try {
      await page.waitForFunction(atTail, undefined, { timeout: 3000 });
    } catch (error) {
      const gap = await page.locator('#log').evaluate(log => log.scrollHeight - log.clientHeight - log.scrollTop);
      throw new Error(`Missed the tail ${stage} by ${gap}px`, { cause: error });
    }
  };
  await expectTail('before the card arrives');
  const followup = '图表加载时到达的消息';
  await emitMuxEvent(501, ['```whale-ui', program, '```'].join('\n'), followup);
  const card = page.locator('#log .whale-ui-card');
  const frame = card.locator('iframe');
  assert.equal(await frame.getAttribute('sandbox'), 'allow-scripts');
  const viewer = frame.contentFrame();
  const diagram = viewer.locator('svg').filter({ hasText: 'Ready' });
  await diagram.waitFor({ state: 'visible' });
  const graph = viewer.locator('[_echarts_instance_] :is(svg, canvas)').first();
  await graph.waitFor({ state: 'visible' });
  const checkFrame = async () => {
    const size = await frame.boundingBox();
    const width = await page.evaluate(() => document.documentElement.clientWidth);
    assert.ok(size.x >= 0 && size.x + size.width <= width + 1, 'card clipped horizontally');
    const innerWidth = await viewer.locator('body').evaluate(() => window.innerWidth);
    assert.ok(Math.abs(innerWidth - size.width) <= 1, `card viewport ${innerWidth}px in a ${size.width}px frame`);
  };
  await checkFrame();
  await page.locator('#log').getByText(followup, { exact: true }).waitFor({ state: 'visible', timeout: 3000 });
  await expectTail('after loading the card');
  const source = card.getByRole('tab', { name: '源码' });
  const preview = card.getByRole('tab', { name: '预览' });
  await source.click();
  await card.locator('pre').waitFor({ state: 'visible' });
  assert.equal((await card.locator('pre').innerText()).trim(), program);
  await preview.click();
  await diagram.waitFor({ state: 'visible' });
  await graph.waitFor({ state: 'visible' });
  await expectTail('after returning to preview');

  // The same expansion must leave an earlier reading position alone.
  await source.click();
  await expectTail('after switching to source');
  const settled = () => page.evaluate(() => new Promise(resolve =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await page.locator('#log').evaluate(log => { log.scrollTop -= 120; });
  await settled();
  assert.equal(await page.evaluate(atTail), false);
  const before = await card.boundingBox();
  await preview.click();
  await graph.waitFor({ state: 'visible' });
  await settled();
  const after = await card.boundingBox();
  assert.ok(after.height > before.height + 48, 'preview should grow beyond the follow threshold');
  assert.ok(Math.abs(after.y - before.y) <= 2, 'preview moved the reading position');
  // An unchanged inbox can be delivered during the jump. Re-rendering
  // the existing rows must not interrupt the browser's smooth scroll.
  await page.locator('#log').evaluate(log => {
    log.addEventListener('scroll', () => {
      window.__qa.emitMux({
        rpcId: 'projection-latest',
        envelope: { payload: { type: 'session/projection', sessionId: 's-1', key: 'inbox', value: [] } },
      });
    }, { once: true });
  });
  await page.click('#jump-bottom');
  await expectTail('after jumping to the latest message');
  await checkFrame();
}
