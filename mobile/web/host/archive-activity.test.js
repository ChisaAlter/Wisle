import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ARCHIVE_ACTIVE_CONFIRM_DESC,
  ARCHIVED_SESSIONS_PANEL_NOTE,
  LEGACY_DESKTOP_ACTIVE_ARCHIVE_ERROR,
  LEGACY_DESKTOP_SCHEDULE_ARCHIVE_ERROR,
  archiveSessionPayload,
  formatArchiveActivityLine,
  hasScheduleActivity,
  parseArchiveActiveRefusal,
} from './archive-activity.js';

test('parseArchiveActiveRefusal extracts activity and pausesSchedules from workspace/session-active errors', () => {
  const err = Object.assign(new Error('session active'), {
    code: 'workspace/session-active',
    details: {
      sessionId: 's1',
      pausesSchedules: true,
      activity: [
        { kind: 'turn' },
        { kind: 'schedule', items: [{ id: 'sch-1', label: '每日巡检' }] },
      ],
    },
  });
  assert.deepEqual(parseArchiveActiveRefusal(err), {
    pausesSchedules: true,
    activity: [
      { kind: 'turn' },
      { kind: 'schedule', items: [{ id: 'sch-1', label: '每日巡检' }] },
    ],
  });
  assert.equal(hasScheduleActivity(parseArchiveActiveRefusal(err).activity), true);
});

test('parseArchiveActiveRefusal marks legacy desktop refusals without pausesSchedules as false', () => {
  const legacyErr = Object.assign(new Error('session active'), {
    code: 'workspace/session-active',
    details: {
      sessionId: 's1',
      activity: [{ kind: 'schedule', items: [{ id: 'sch-1', label: 'Hourly' }] }],
    },
  });
  const parsed = parseArchiveActiveRefusal(legacyErr);
  assert.equal(parsed?.pausesSchedules, false);
  assert.equal(hasScheduleActivity(parsed.activity), true);
  assert.equal(parseArchiveActiveRefusal(new Error('network error')), null);
});

test('formatArchiveActivityLine formats all activity families consistently with Desktop', () => {
  assert.equal(formatArchiveActivityLine({ kind: 'turn' }), '进行中的回合');
  assert.equal(
    formatArchiveActivityLine({ kind: 'subagent', items: [{ id: 'c1', label: 'reviewer' }, { id: 'c2' }] }),
    '2 个运行中的子智能体：reviewer、c2',
  );
  assert.equal(
    formatArchiveActivityLine({ kind: 'job', items: [{ id: 'j1', label: 'npm test' }] }),
    '1 个后台任务：npm test',
  );
  assert.equal(
    formatArchiveActivityLine({ kind: 'schedule', items: [{ id: 's1', label: '日报' }] }),
    '1 个定时任务（将暂停）：日报',
  );
  assert.equal(
    formatArchiveActivityLine({ kind: 'custom', items: [{ id: 'x1' }] }),
    '1 项其他工作（custom）',
  );
});

test('archiveSessionPayload omits stopActivity until user confirms reported activity', () => {
  assert.deepEqual(archiveSessionPayload('s1', null), { sessionId: 's1' });
  const activity = [{ kind: 'schedule', items: [{ id: 'sch-1', label: 'Hourly' }] }];
  assert.deepEqual(archiveSessionPayload('s1', activity), {
    sessionId: 's1',
    stopActivity: true,
    acknowledgedActivity: activity,
  });
  assert.equal(
    ARCHIVE_ACTIVE_CONFIRM_DESC,
    '进行中的工作会停止，定时任务会暂停。取消归档后，定时任务会恢复，其他工作不会自动继续。',
  );
  assert.equal(
    ARCHIVED_SESSIONS_PANEL_NOTE,
    '取消归档后，定时任务会恢复，其他工作不会自动继续。',
  );
  assert.equal(
    LEGACY_DESKTOP_SCHEDULE_ARCHIVE_ERROR,
    '桌面端版本过旧，无法停止工作并归档。请更新桌面端，或等工作结束后再试。',
  );
  assert.equal(
    LEGACY_DESKTOP_ACTIVE_ARCHIVE_ERROR,
    '桌面端版本过旧，无法停止工作并归档。请更新桌面端，或等工作结束后再试。',
  );
});
