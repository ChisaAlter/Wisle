'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { electronTestEnv, terminateChild } = require('../../scripts/lib/electron-sandbox.cjs');
const { electronBinary, prerequisiteSkip, requirePrerequisite } = require('../../scripts/lib/test-prerequisites.cjs');

const ELECTRON = electronBinary();

test('real Electron: check-update keeps button width, shows done state, and renders errors inline', { skip: prerequisiteSkip(ELECTRON) }, async (t) => {
  requirePrerequisite(t, ELECTRON);
  const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-feedback-'));
  t.after(() => fs.rmSync(fixtureDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }));
  const r = await new Promise((resolve, reject) => {
    const child = spawn(ELECTRON.binary, [path.join(__dirname, 'launcher-feedback.child.cjs'), fixtureDir], {
      env: electronTestEnv(ELECTRON.binary, { ...process.env, ELECTRON_RUN_AS_NODE: undefined }),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    const timer = setTimeout(() => { void terminateChild(child).then(() => reject(new Error('feedback fixture timeout'))); }, 30000);
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('exit', (code) => {
      clearTimeout(timer);
      const line = stdout.split(/\r?\n/).find((text) => text.startsWith('FEEDBACK_RESULT:'));
      if (code !== 0 || !line) return reject(new Error(`feedback fixture ${code}: ${stderr}\n${stdout}`));
      resolve(JSON.parse(line.slice('FEEDBACK_RESULT:'.length)));
    });
  });

  assert.equal(r.widthBusy, r.widthBefore, 'button keeps width during busy state');
  assert.equal(r.modalOpenOnCurrent, false);
  assert.equal(r.modalOpenOnError, false);
  assert.match(r.errorText, /超时/);
});
