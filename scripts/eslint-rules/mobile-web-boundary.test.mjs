import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Linter, RuleTester } from 'eslint';
import eslintConfig from '../../eslint.config.mjs';
import { mobileWebBoundary } from './mobile-web-boundary.mjs';

RuleTester.describe = describe;
RuleTester.it = it;

const tester = new RuleTester({ languageOptions: { ecmaVersion: 'latest', sourceType: 'module' } });
tester.run('whaleisle/mobile-web-boundary (layer hierarchy)', mobileWebBoundary, {
  valid: [
    // Layer 0 -> Layer 0 & non-app
    { filename: 'mobile/web/app/selectors.js', code: "import { state } from './context.js?v=20261117-app-split';" },
    { filename: 'mobile/web/app/nodes.js', code: "import { h } from '../ui/dom.js';" },
    // Layer 1 -> Layer 0, Layer 1, non-app
    { filename: 'mobile/web/app/chrome.js', code: "import { state } from './context.js?v=20261117-app-split';" },
    { filename: 'mobile/web/app/markdown.js', code: "import { showBanner } from './chrome.js?v=20261117-app-split';" },
    // Layer 2 -> Layer 0, Layer 1, Layer 2, non-app
    { filename: 'mobile/web/app/composer.js', code: "import { emit } from './events.js?v=20261117-app-split';" },
    { filename: 'mobile/web/app/composer.js', code: "import { showBanner } from './chrome.js?v=20261117-app-split';" },
    { filename: 'mobile/web/app/connect.js', code: "import { call } from './session.js?v=20261117-app-split';" },
    // Layer 3 (app.js) -> any layer
    { filename: 'mobile/web/app.js', code: "import { openSession } from './app/session.js?v=20261117-app-split';" },
    // Non-app files are not restricted by app layers
    { filename: 'mobile/web/cloud/cloud-store.js', code: "import { CLOUD_KEY } from './cloud-storage-primitives.js';" },
  ],
  invalid: [
    // Layer 0 -> Layer 1
    {
      filename: 'mobile/web/app/context.js',
      code: "import { showBanner } from './chrome.js?v=20261117-app-split';",
      errors: [{ messageId: 'upwardLayer', data: { srcLayer: '0', dstLayer: '1', specifier: './chrome.js?v=20261117-app-split' } }],
    },
    // Layer 0 -> Layer 2
    {
      filename: 'mobile/web/app/events.js',
      code: "import { renderHeader } from './header.js?v=20261117-app-split';",
      errors: [{ messageId: 'upwardLayer', data: { srcLayer: '0', dstLayer: '2', specifier: './header.js?v=20261117-app-split' } }],
    },
    // Layer 1 -> Layer 2
    {
      filename: 'mobile/web/app/chrome.js',
      code: "import { renderComposer } from './composer.js?v=20261117-app-split';",
      errors: [{ messageId: 'upwardLayer', data: { srcLayer: '1', dstLayer: '2', specifier: './composer.js?v=20261117-app-split' } }],
    },
    // Layer 1 -> Layer 2 via re-export
    {
      filename: 'mobile/web/app/native.js',
      code: "export { openSession } from './session.js?v=20261117-app-split';",
      errors: [{ messageId: 'upwardLayer', data: { srcLayer: '1', dstLayer: '2', specifier: './session.js?v=20261117-app-split' } }],
    },
    // Layer 2 -> Layer 3 (app.js)
    {
      filename: 'mobile/web/app/session.js',
      code: "import '../app.js';",
      errors: [{ messageId: 'upwardLayer', data: { srcLayer: '2', dstLayer: '3', specifier: '../app.js' } }],
    },
    // Dynamic import upward
    {
      filename: 'mobile/web/app/navigation.js',
      code: "const mod = import('./sheets.js?v=20261117-app-split');",
      errors: [{ messageId: 'upwardLayer', data: { srcLayer: '1', dstLayer: '2', specifier: './sheets.js?v=20261117-app-split' } }],
    },
  ],
});

describe('whaleisle/mobile-web-boundary (cycle detection & config integration)', () => {
  const lintWithRule = (code, filename, cwd) => {
    const linter = new Linter({ configType: 'flat', cwd });
    return linter.verify(code, [{
      files: ['**/*.{js,mjs}'],
      languageOptions: { ecmaVersion: 'latest', sourceType: 'module' },
      plugins: { whaleisle: { rules: { 'mobile-web-boundary': mobileWebBoundary } } },
      rules: { 'whaleisle/mobile-web-boundary': 'error' },
    }], { filename });
  };

  it('detects direct and transitive circular imports across mobile/web files', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-mw-cycle-'));
    try {
      const cloudDir = path.join(tmpRoot, 'mobile', 'web', 'cloud');
      fs.mkdirSync(cloudDir, { recursive: true });
      const fileA = path.join(cloudDir, 'a.js');
      const fileB = path.join(cloudDir, 'b.js');
      const fileC = path.join(cloudDir, 'c.js');
      fs.writeFileSync(fileA, "import './b.js';\n");
      fs.writeFileSync(fileB, "import './c.js?v=1';\n");
      fs.writeFileSync(fileC, "import './a.js';\n");

      const msgs = lintWithRule("import './b.js';\n", fileA, tmpRoot);
      assert.equal(msgs.length, 1);
      assert.equal(msgs[0].ruleId, 'whaleisle/mobile-web-boundary');
      assert.match(msgs[0].message, /cloud\/a\.js -> cloud\/b\.js -> cloud\/c\.js -> cloud\/a\.js/);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('ignores JSDoc import() comments when tracing cycles', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-mw-jsdoc-'));
    try {
      const cloudDir = path.join(tmpRoot, 'mobile', 'web', 'cloud');
      fs.mkdirSync(cloudDir, { recursive: true });
      const fileA = path.join(cloudDir, 'a.js');
      const fileB = path.join(cloudDir, 'b.js');
      fs.writeFileSync(fileA, "import './b.js';\n");
      fs.writeFileSync(fileB, "/** @typedef {import('./a.js').Foo} Foo */\nexport const ok = true;\n");

      const msgs = lintWithRule("import './b.js';\n", fileA, tmpRoot);
      assert.deepEqual(msgs, []);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('integrates with eslint.config.mjs and exempts mobile/web test files', () => {
    const linter = new Linter({ configType: 'flat' });
    const prodMsgs = linter.verify(
      "import { renderComposer } from './composer.js?v=20261117-app-split';\n",
      eslintConfig,
      { filename: 'mobile/web/app/chrome.js' },
    );
    assert.ok(
      prodMsgs.some((m) => m.ruleId === 'whaleisle/mobile-web-boundary'),
      `expected mobile-web-boundary error: ${JSON.stringify(prodMsgs)}`,
    );

    const testMsgs = linter.verify(
      "import { renderComposer } from './composer.js?v=20261117-app-split';\n",
      eslintConfig,
      { filename: 'mobile/web/app/chrome.test.js' },
    );
    assert.ok(
      !testMsgs.some((m) => m.ruleId === 'whaleisle/mobile-web-boundary'),
      `test files should be exempt: ${JSON.stringify(testMsgs)}`,
    );
  });
});
