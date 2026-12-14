import test from 'node:test';
import assert from 'node:assert/strict';
import {
  automationReceipt,
  automationRows,
  automationStatusBadge,
  formatCadence,
  formatLoopLogEntry,
  formatScheduleRun,
  parseCadenceInput,
} from './automation-model.js';

test('failed task and log reads are not successful empty lists', () => {
  for (const field of ['schedules', 'loops', 'runs', 'entries']) {
    assert.throws(() => automationRows({ error: '电脑离线', [field]: [] }, field), /电脑离线/);
    assert.throws(() => automationRows({}, field), /不完整/);
    assert.deepEqual(automationRows({ [field]: [], error: null }, field), []);
  }
});

test('formatCadence renders interval and cron schedules', () => {
  assert.equal(formatCadence({ type: 'every', everyMs: 300_000 }), '每 5 分钟');
  assert.equal(formatCadence({ type: 'every', everyMs: 7_200_000 }), '每 2 小时');
  assert.equal(formatCadence({ type: 'cron', expression: '0 9 * * 1-5' }), 'Cron · 0 9 * * 1-5');
});

test('parseCadenceInput parses short intervals and 5-part cron expressions', () => {
  assert.deepEqual(parseCadenceInput('15m'), { type: 'every', everyMs: 900_000 });
  assert.deepEqual(parseCadenceInput('2h'), { type: 'every', everyMs: 7_200_000 });
  assert.deepEqual(parseCadenceInput('0 9 * * *'), { type: 'cron', expression: '0 9 * * *' });
  assert.equal(parseCadenceInput('invalid'), null);
  assert.equal(parseCadenceInput('0 9 * * * *'), null);
  assert.equal(parseCadenceInput('9000000000000000d'), null);
});

test('only a matching task receipt confirms a mutation', () => {
  assert.throws(() => automationReceipt({}, 'schedule'), /任务记录/);
  assert.throws(() => automationReceipt({ loop: null }, 'loop'), /任务记录/);
  assert.throws(() => automationReceipt({ scheduleId: 'b' }, 'deleted', 'a'), /任务记录/);
  assert.throws(() => automationReceipt({ error: '失败' }, 'loop'), /失败/);
  assert.throws(() => automationRows({ schedules: [{ id: 'a' }, { id: 'a' }] }, 'schedules'), /不完整/);
  assert.equal(automationReceipt({ schedule: { id: 'a' } }, 'schedule', 'a').id, 'a');
});

test('automationStatusBadge maps active, running, paused, failed, and stopped states', () => {
  assert.deepEqual(automationStatusBadge('active'), { label: '已启用', tone: 'ok' });
  assert.deepEqual(automationStatusBadge('running'), { label: '执行中', tone: 'ok' });
  assert.deepEqual(automationStatusBadge('paused'), { label: '已暂停', tone: 'warn' });
  assert.deepEqual(automationStatusBadge('failed'), { label: '失败', tone: 'err' });
  assert.deepEqual(automationStatusBadge('stopped'), { label: '已停止', tone: 'muted' });
});

test('formatScheduleRun and formatLoopLogEntry normalize run logs', () => {
  const run = formatScheduleRun({
    id: 'run-1',
    status: 'succeeded',
    startedAt: '2026-12-09T10:00:00Z',
    output: 'All checks passed',
    error: null,
  });
  assert.equal(run.id, 'run-1');
  assert.equal(run.status.label, '已完成');
  assert.equal(run.output, 'All checks passed');

  const log = formatLoopLogEntry({
    seq: 4,
    timestamp: '2026-12-09T10:05:00Z',
    iteration: 2,
    source: 'verifier',
    level: 'error',
    text: 'Test failed',
  });
  assert.equal(log.seq, 4);
  assert.equal(log.level, 'error');
  assert.ok(log.meta.includes('#2'));
  assert.ok(log.meta.includes('verifier'));
});
