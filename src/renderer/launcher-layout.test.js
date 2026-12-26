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

test('real Electron: error diagnostics and launcher controls survive zoom and long text', { skip: prerequisiteSkip(ELECTRON) }, async (t) => {
  requirePrerequisite(t, ELECTRON);
  const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dshd-layout-'));
  t.after(() => fs.rmSync(fixtureDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }));
  const result = await new Promise((resolve, reject) => {
    const child = spawn(ELECTRON.binary, [path.join(__dirname, 'launcher-layout.child.cjs'), fixtureDir], {
      env: electronTestEnv(ELECTRON.binary, { ...process.env, ELECTRON_RUN_AS_NODE: undefined }),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (data) => { stdout += data; });
    child.stderr.on('data', (data) => { stderr += data; });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      void terminateChild(child).then(() => reject(new Error('layout fixture timeout')));
    }, 45000);
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.on('exit', (code) => {
      clearTimeout(timer);
      if (timedOut) return;
      const line = stdout.split(/\r?\n/).find((text) => text.startsWith('LAYOUT_RESULT:'));
      if (code !== 0 || !line) return reject(new Error(`layout fixture ${code}: ${stderr}\n${stdout}`));
      try { resolve(JSON.parse(line.slice('LAYOUT_RESULT:'.length))); } catch (error) { reject(error); }
    });
  });

  assert.equal(result.diagnostics.errorCaptured, true);
  assert.equal(result.diagnostics.infoCaptured, false);
  assert.equal(result.diagnostics.reportHasError, true);
  assert.deepEqual(result.diagnostics.cspErrors, [], 'no CSP errors in Electron renderer');
  for (const item of result.cases) {
    assert.ok(item.bodyHeight >= 119, `usable list height: ${JSON.stringify(item)}`);
    assert.ok(item.hasGroups, `import groups rendered: ${JSON.stringify(item)}`);
    assert.ok(item.reachable.every(Boolean), `all controls reachable: ${JSON.stringify(item)}`);
  }
  for (const item of result.dialogs) {
    assert.ok(item.bodyHeight > 0, 'dialog body stays scrollable');
    assert.ok(item.buttons.every(Boolean), `dialog actions stay visible: ${JSON.stringify(item)}`);
  }
});
