'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  ENGINEERING_POLICY_PACKAGE,
  ENGINEERING_POLICY_INSERT_ID,
  ensureDesktopEngineeringPolicy,
  attachDesktopEngineeringPolicyOverlay,
} = require('./dsh-engineering-policy-desktop');

const ROOT = path.resolve(__dirname, '..', '..');

describe('dsh-engineering-policy desktop overlay & start attachment', () => {
  test('ensureDesktopEngineeringPolicy links vendor package, emits overlay, and stays idempotent', (t) => {
    const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-eng-policy-'));
    t.after(() => fs.rmSync(profileDir, { recursive: true, force: true }));

    const first = ensureDesktopEngineeringPolicy({
      sourceDir: path.join(ROOT, 'vendor/dsh-engineering-policy'),
      profileDir,
    });
    assert.equal(first.ok, true);
    assert.equal(first.added, true);
    assert.ok(first.overlayFile && fs.existsSync(first.overlayFile));
    const yaml = fs.readFileSync(first.overlayFile, 'utf8');
    assert.ok(yaml.includes(`- id: ${ENGINEERING_POLICY_INSERT_ID}`));
    assert.ok(yaml.includes(`name: ${JSON.stringify(ENGINEERING_POLICY_PACKAGE)}`));
    assert.ok(fs.existsSync(path.join(profileDir, 'node_modules', ENGINEERING_POLICY_PACKAGE, 'package.json')));

    const second = ensureDesktopEngineeringPolicy({
      sourceDir: path.join(ROOT, 'vendor/dsh-engineering-policy'),
      profileDir,
    });
    assert.equal(second.ok, true);
    assert.equal(second.added, false);
    assert.equal(second.overlayFile, first.overlayFile);
  });

  test('ensureDesktopEngineeringPolicy fails closed when source package is missing', (t) => {
    const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-eng-policy-miss-'));
    t.after(() => fs.rmSync(profileDir, { recursive: true, force: true }));

    const missing = ensureDesktopEngineeringPolicy({
      sourceDir: path.join(profileDir, 'nonexistent'),
      profileDir,
    });
    assert.equal(missing.ok, false);
    assert.match(String(missing.error), /missing-source:package\.json/);
  });

  test('attachDesktopEngineeringPolicyOverlay attaches overlay on full & skip starts without duplicates and logs errors without crashing', async () => {
    const seen = [];
    const logs = [];
    const fakeDsh = {
      log: (msg, scope) => logs.push({ msg, scope }),
      start: async (opts) => {
        seen.push(opts);
        return { ok: true };
      },
    };
    const fakeOverlay = '/tmp/desktop-engineering-policy.patch.yml';

    attachDesktopEngineeringPolicyOverlay(fakeDsh, () => ({ ok: true, overlayFile: fakeOverlay }));
    // Second call must be idempotent (no double-wrap).
    attachDesktopEngineeringPolicyOverlay(fakeDsh, () => ({ ok: true, overlayFile: fakeOverlay }));

    await fakeDsh.start({ skipUserPlugins: false, patchFiles: ['/tmp/task-control.patch.yml'] });
    await fakeDsh.start({ skipUserPlugins: true, patchFiles: ['/tmp/task-control.patch.yml', fakeOverlay] });

    assert.equal(seen.length, 2);
    assert.deepEqual(seen[0].patchFiles, ['/tmp/task-control.patch.yml', fakeOverlay]);
    assert.deepEqual(seen[1].patchFiles, ['/tmp/task-control.patch.yml', fakeOverlay]);
    assert.equal(logs.length, 0);

    const errLogs = [];
    const failingDsh = {
      log: (msg, scope) => errLogs.push({ msg, scope }),
      start: async (opts) => opts,
    };
    attachDesktopEngineeringPolicyOverlay(failingDsh, () => ({ ok: false, error: 'missing-source:package.json' }));
    const res = await failingDsh.start({ patchFiles: [] });
    assert.deepEqual(res.patchFiles, []);
    assert.equal(errLogs.length, 1);
    assert.match(errLogs[0].msg, /桌面工程规范插件未接入/);
  });
});
