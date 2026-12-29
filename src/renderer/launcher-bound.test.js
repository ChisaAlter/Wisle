'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { electronTestEnv, terminateChild } = require('../../scripts/lib/electron-sandbox.cjs');
const { electronBinary, prerequisiteSkip, requirePrerequisite } = require('../../scripts/lib/test-prerequisites.cjs');

const PREREQ = electronBinary();

test('real Electron: home Magpie component lifecycle and spacing stay clean; update banner renders once', { skip: prerequisiteSkip(PREREQ) }, async (t) => {
  requirePrerequisite(t, PREREQ);
  const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dshd-launcher-bound-'));
  t.after(() => fs.rmSync(fixtureDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }));
  const r = await new Promise((resolve, reject) => {
    const child = spawn(PREREQ.binary, [path.join(__dirname, 'launcher-bound.child.cjs'), fixtureDir], {
      env: electronTestEnv(PREREQ.binary, { ...process.env, ELECTRON_RUN_AS_NODE: undefined }),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', () => {});
    const timer = setTimeout(() => { void terminateChild(child).then(() => reject(new Error('bound harness timed out'))); }, 45000);
    child.on('exit', (code) => {
      clearTimeout(timer);
      const errIdx = out.indexOf('BOUND_ERROR:');
      if (errIdx >= 0) return reject(new Error(out.slice(errIdx + 12)));
      const idx = out.indexOf('BOUND_RESULT:');
      if (idx < 0) return reject(new Error(`no BOUND_RESULT (code ${code}): ${out.slice(-500)}`));
      resolve(JSON.parse(out.slice(idx + 13)));
    });
    child.on('error', reject);
  });

  assert.deepEqual(r.calls, ['start:magpie', 'open:magpie', 'stop:magpie']);
  assert.ok(r.magpieGap >= 10, `Magpie actions must have >= 10px gap below header, got ${r.magpieGap}px`);
  assert.match(r.updateText, /v0\.3\.20/);
});
