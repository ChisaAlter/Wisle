'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const policyDesktop = require('./dsh-engineering-policy-desktop');
const {
  ENGINEERING_POLICY_PACKAGE,
  ENGINEERING_POLICY_INSERT_ID,
  ensureDesktopEngineeringPolicy,
} = policyDesktop;

const ROOT = path.resolve(__dirname, '..', '..');

describe('dsh-engineering-policy desktop overlay preparation', () => {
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

  test('ensureDesktopEngineeringPolicy fails closed when source package is missing and no longer exports dsh.start monkey-patch', (t) => {
    const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-eng-policy-miss-'));
    t.after(() => fs.rmSync(profileDir, { recursive: true, force: true }));

    const missing = ensureDesktopEngineeringPolicy({
      sourceDir: path.join(profileDir, 'nonexistent'),
      profileDir,
    });
    assert.equal(missing.ok, false);
    assert.match(String(missing.error), /missing-source:package\.json/);
    assert.equal('attachDesktopEngineeringPolicyOverlay' in policyDesktop, false);
  });
});
