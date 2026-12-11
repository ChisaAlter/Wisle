import test from 'node:test';
import assert from 'node:assert/strict';
import { DESKTOP_ONLY_ROWS, connBannerAction, settingsHasDesktopRows, visibleScreen } from './chrome.js';

test('visibleScreen routes scan and permission before chat and connect', () => {
  assert.equal(visibleScreen({}), 'connect');
  assert.equal(visibleScreen({ route: 'scan' }), 'scan');
  assert.equal(visibleScreen({ route: 'permission' }), 'permission');
  assert.equal(visibleScreen({ connected: true }), 'chat');
  assert.equal(visibleScreen({ connected: true, route: 'scan' }), 'scan');
});

test('desktop-only rows stay out of the phone settings', () => {
  assert.equal(settingsHasDesktopRows(['主题', '语言']), false);
  assert.equal(settingsHasDesktopRows(['关闭窗口时']), true);
  assert.ok(DESKTOP_ONLY_ROWS.includes('打开配置文件'));
  assert.ok(DESKTOP_ONLY_ROWS.includes('Harness 自动恢复'));
});

test('connBannerAction resolves reconnect for normal disconnects and re-pair for auth errors', () => {
  assert.deepEqual(
    connBannerAction({ connPhase: 'offline', authError: null, transport: 'chisacode' }),
    { label: '重新连接', event: 'dshd-resume' },
  );
  assert.deepEqual(
    connBannerAction({ connPhase: 'disconnected', authError: null, transport: 'cloud' }),
    { label: '重新连接', event: 'dshd-resume' },
  );
  assert.deepEqual(
    connBannerAction({ connPhase: 'offline', authError: new Error('revoked'), transport: 'chisacode' }),
    { label: '重新扫码', event: 'dshd-repair' },
  );
  assert.deepEqual(
    connBannerAction({ connPhase: 'disconnected', authError: new Error('revoked'), transport: 'chisacode' }),
    { label: '重新扫码', event: 'dshd-repair' },
  );
  assert.deepEqual(
    connBannerAction({ connPhase: 'offline', authError: new Error('logged out'), transport: 'cloud' }),
    { label: '重新登录', event: 'dshd-repair' },
  );
  assert.equal(
    connBannerAction({ connPhase: 'online', authError: null, transport: 'chisacode' }),
    null,
  );
  assert.equal(
    connBannerAction({ connPhase: 'online', authError: new Error('revoked'), transport: 'chisacode' }),
    null,
  );
  assert.equal(
    connBannerAction({ connPhase: 'connecting', authError: null, transport: 'chisacode' }),
    null,
  );
});
