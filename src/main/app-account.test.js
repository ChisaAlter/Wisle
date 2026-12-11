'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const accountSource = fs.readFileSync(path.join(__dirname, 'app-account.js'), 'utf8');

function createAccountHarness({ quitting = false } = {}) {
  const calls = {
    opened: [],
    foreground: 0,
    refreshed: 0,
  };
  /** @type {(accountState: any) => void} */
  let onAccountState = () => {};
  const state = {
    quitting,
    platformSessionRefresh: () => { calls.refreshed += 1; },
  };
  const nativeTheme = {
    themeSource: 'system',
    shouldUseDarkColors: false,
  };
  const accountModule = { exports: {} };
  const stubs = {
    electron: {
      app: { getLocale: () => 'zh-CN', getPath: () => '/tmp' },
      nativeTheme,
    },
    './update': { currentVersion: () => '0.3.17' },
    './welcome-backend': {
      connectWelcome: async () => ({
        account: {
          watch: (onState) => {
            onAccountState = onState;
            return () => {};
          },
        },
        readLocalePreference: async () => null,
      }),
    },
    './desktop-locale': { resolveDesktopStartupLocale: () => ({ id: 'zh-CN' }) },
    './desktop-locale-state': {
      readSystemLanguages: () => ['zh-CN'],
      setActiveDesktopLocale: () => ({ changed: false }),
      getActiveDesktopLocale: () => ({ id: 'zh-CN' }),
    },
    './open-external': {
      openExternalHttp: async (url) => {
        calls.opened.push(url);
        return true;
      },
    },
  };

  vm.runInNewContext(accountSource, {
    require: (id) => stubs[id],
    module: accountModule,
    console,
    URL,
  });

  const account = accountModule.exports.createDesktopAccount({
    state,
    dsh: { sessionCookie: 'session=test' },
    showForeground: () => { calls.foreground += 1; },
  });

  return {
    account,
    calls,
    state,
    emitState: (accountState) => onAccountState(accountState),
  };
}

test('startAccountWatch refocuses main window once per attempt on succeeded, failed, and expired', async () => {
  for (const terminalPhase of ['succeeded', 'failed', 'expired']) {
    const { account, calls, emitState } = createAccountHarness();
    await account.initializeDesktopAccount('http://127.0.0.1:3080');

    const attemptId = `attempt-${terminalPhase}`;
    emitState({
      status: 'signed-out',
      attempt: {
        id: attemptId,
        phase: 'waiting-browser',
        authorizeUrl: 'https://platform.example.com/oauth',
      },
    });
    assert.equal(calls.opened.length, 1);
    assert.equal(calls.foreground, 0, 'waiting-browser must not refocus window');

    emitState({
      status: terminalPhase === 'succeeded' ? 'credential-stored' : 'signed-out',
      attempt: { id: attemptId, phase: terminalPhase },
    });
    assert.equal(calls.foreground, 1, `${terminalPhase} must refocus window once`);

    // Duplicate terminal emission for the same attempt must be deduplicated.
    emitState({
      status: terminalPhase === 'succeeded' ? 'credential-stored' : 'signed-out',
      attempt: { id: attemptId, phase: terminalPhase },
    });
    assert.equal(calls.foreground, 1, `duplicate ${terminalPhase} must not refocus again`);
  }
});

test('startAccountWatch refocuses again for a subsequent browser OAuth attempt', async () => {
  const { account, calls, emitState } = createAccountHarness();
  await account.initializeDesktopAccount('http://127.0.0.1:3080');

  emitState({
    status: 'signed-out',
    attempt: { id: 'attempt-1', phase: 'waiting-browser', authorizeUrl: 'https://platform.example.com/oauth?n=1' },
  });
  emitState({ status: 'signed-out', attempt: { id: 'attempt-1', phase: 'expired' } });
  assert.equal(calls.foreground, 1);

  emitState({
    status: 'signed-out',
    attempt: { id: 'attempt-2', phase: 'waiting-browser', authorizeUrl: 'https://platform.example.com/oauth?n=2' },
  });
  emitState({ status: 'credential-stored', attempt: { id: 'attempt-2', phase: 'succeeded' } });
  assert.equal(calls.foreground, 2);
});

test('startAccountWatch ignores stale terminal states whose attempt.id !== openedAttempt', async () => {
  const { account, calls, emitState } = createAccountHarness();
  await account.initializeDesktopAccount('http://127.0.0.1:3080');

  // Replayed terminal attempt before any browser login opened in this session.
  emitState({ status: 'signed-out', attempt: { id: 'stale-1', phase: 'failed' } });
  emitState({ status: 'signed-out', attempt: { id: 'stale-2', phase: 'expired' } });
  emitState({ status: 'credential-stored', attempt: { id: 'stale-3', phase: 'succeeded' } });
  // Malformed attempt without an id must not match initial undefined openedAttempt.
  emitState({ status: 'signed-out', attempt: { phase: 'failed' } });
  assert.equal(calls.foreground, 0);

  // Open a new attempt, then receive a terminal state for a different attempt id.
  emitState({
    status: 'signed-out',
    attempt: { id: 'active-1', phase: 'waiting-browser', authorizeUrl: 'https://platform.example.com/oauth' },
  });
  emitState({ status: 'signed-out', attempt: { id: 'other-attempt', phase: 'failed' } });
  assert.equal(calls.foreground, 0);
});

test('startAccountWatch skips refocus when state.quitting is true', async () => {
  const { account, calls, state, emitState } = createAccountHarness();
  await account.initializeDesktopAccount('http://127.0.0.1:3080');

  emitState({
    status: 'signed-out',
    attempt: { id: 'attempt-quit', phase: 'waiting-browser', authorizeUrl: 'https://platform.example.com/oauth' },
  });
  assert.equal(calls.opened.length, 1);

  state.quitting = true;
  emitState({ status: 'credential-stored', attempt: { id: 'attempt-quit', phase: 'succeeded' } });
  assert.equal(calls.foreground, 0);
});
