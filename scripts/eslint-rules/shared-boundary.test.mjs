import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Linter, RuleTester } from 'eslint';
import eslintConfig from '../../eslint.config.mjs';
import { sharedLayerBoundary } from './shared-boundary.mjs';

RuleTester.describe = describe;
RuleTester.it = it;

const cjsTester = new RuleTester({ languageOptions: { ecmaVersion: 'latest', sourceType: 'commonjs' } });
cjsTester.run('whaleisle/shared-layer-boundary (commonjs)', sharedLayerBoundary, {
  valid: [
    { filename: 'src/shared/ipc-contract.js', code: "const { IPC_ROLES } = require('./ipc-roles');" },
    { filename: 'src/shared/ipc-contract.js', code: "const fs = require('node:fs');" },
    { filename: 'src/shared/ipc-contract.js', code: "const helper = require('./main/helper');" },
    { filename: 'src/shared/ipc-contract.js', code: "const helperUpper = require('./Main/helper');" },
    { filename: 'src/shared/ipc-contract.js', code: "const pkg = require('some-pkg/main/index');" },
    { filename: 'src/shared/cloud-multiplexer/events-mux.js', code: "const { createIdRouter } = require('./id-routing.js');" },
    { filename: 'src/shared/cloud-multiplexer/events-mux.js', code: "const { IPC_ROLES } = require('../ipc-roles');" },
    { filename: 'src/main/ipc-register.js', code: "const { IPC_CONTRACT } = require('../shared/ipc-contract');" },
  ],
  invalid: [
    {
      filename: 'src/shared/ipc-contract.js',
      code: "const { IPC_ROLES } = require('../main/ipc-authorization');",
      errors: [{ messageId: 'forbiddenLayer', data: { layer: 'main', specifier: '../main/ipc-authorization' } }],
    },
    {
      filename: 'src/shared/ipc-contract.js',
      code: "const preload = require('../preload/index');",
      errors: [{ messageId: 'forbiddenLayer', data: { layer: 'preload', specifier: '../preload/index' } }],
    },
    {
      filename: 'src/shared/ipc-contract.js',
      code: "const boot = require('../renderer/boot');",
      errors: [{ messageId: 'forbiddenLayer', data: { layer: 'renderer', specifier: '../renderer/boot' } }],
    },
    {
      filename: 'src/shared/ipc-contract.js',
      code: "const p = require.resolve('../main/ipc-register');",
      errors: [{ messageId: 'forbiddenLayer', data: { layer: 'main', specifier: '../main/ipc-register' } }],
    },
    {
      filename: 'src/shared/ipc-contract.js',
      code: 'const mod = require(`../main/ipc-register`);',
      errors: [{ messageId: 'forbiddenLayer', data: { layer: 'main', specifier: '../main/ipc-register' } }],
    },
    {
      filename: 'src/shared/cloud-multiplexer/events-mux.js',
      code: "const mainMod = require('../../main/config');",
      errors: [{ messageId: 'forbiddenLayer', data: { layer: 'main', specifier: '../../main/config' } }],
    },
    {
      filename: 'src/shared/ipc-contract.js',
      code: "const escaped = require('../../src/preload/index.js');",
      errors: [{ messageId: 'forbiddenLayer', data: { layer: 'preload', specifier: '../../src/preload/index.js' } }],
    },
    {
      filename: 'src/shared/ipc-contract.js',
      code: "const win = require('..\\\\renderer\\\\theme.js');",
      errors: [{ messageId: 'forbiddenLayer', data: { layer: 'renderer', specifier: '..\\renderer\\theme.js' } }],
    },
    {
      filename: 'src/shared/ipc-contract.js',
      code: "const cfg = require('../Main/config');",
      errors: [{ messageId: 'forbiddenLayer', data: { layer: 'main', specifier: '../Main/config' } }],
    },
    {
      filename: 'src/shared/cloud-multiplexer/events-mux.js',
      code: "const api = require('../../PRELOAD/api');",
      errors: [{ messageId: 'forbiddenLayer', data: { layer: 'preload', specifier: '../../PRELOAD/api' } }],
    },
    {
      filename: 'src/shared/ipc-contract.js',
      code: "const boot = require('..\\\\RENDERER\\\\boot.js');",
      errors: [{ messageId: 'forbiddenLayer', data: { layer: 'renderer', specifier: '..\\RENDERER\\boot.js' } }],
    },
    {
      filename: 'src/shared/ipc-contract.js',
      code: "const escapedUpper = require('../../SRC/Preload/index.js');",
      errors: [{ messageId: 'forbiddenLayer', data: { layer: 'preload', specifier: '../../SRC/Preload/index.js' } }],
    },
  ],
});

const esmTester = new RuleTester({ languageOptions: { ecmaVersion: 'latest', sourceType: 'module' } });
esmTester.run('whaleisle/shared-layer-boundary (esm)', sharedLayerBoundary, {
  valid: [
    { filename: 'src/shared/example.mjs', code: "import { x } from './other.mjs';" },
    { filename: 'src/shared/example.mjs', code: "import fs from 'node:fs';" },
    { filename: 'src/shared/example.mjs', code: "export { y } from './sub/other.mjs';" },
  ],
  invalid: [
    {
      filename: 'src/shared/example.mjs',
      code: "import { x } from '../main/ipc-register.js';",
      errors: [{ messageId: 'forbiddenLayer', data: { layer: 'main', specifier: '../main/ipc-register.js' } }],
    },
    {
      filename: 'src/shared/example.mjs',
      code: "export { x } from '../preload/index.js';",
      errors: [{ messageId: 'forbiddenLayer', data: { layer: 'preload', specifier: '../preload/index.js' } }],
    },
    {
      filename: 'src/shared/example.mjs',
      code: "export * from '../renderer/boot.js';",
      errors: [{ messageId: 'forbiddenLayer', data: { layer: 'renderer', specifier: '../renderer/boot.js' } }],
    },
    {
      filename: 'src/shared/sub/example.mjs',
      code: "const m = import('../../main/config.js');",
      errors: [{ messageId: 'forbiddenLayer', data: { layer: 'main', specifier: '../../main/config.js' } }],
    },
    {
      filename: 'src/shared/example.mjs',
      code: "import '../Renderer/boot.js';",
      errors: [{ messageId: 'forbiddenLayer', data: { layer: 'renderer', specifier: '../Renderer/boot.js' } }],
    },
    {
      filename: 'src/shared/example.mjs',
      code: "export { x } from '../PRELOAD/index.js';",
      errors: [{ messageId: 'forbiddenLayer', data: { layer: 'preload', specifier: '../PRELOAD/index.js' } }],
    },
    {
      filename: 'src/shared/example.mjs',
      code: "import 'file:///C:/repo/SRC/Main/config.js';",
      errors: [{ messageId: 'forbiddenLayer', data: { layer: 'main', specifier: 'file:///C:/repo/SRC/Main/config.js' } }],
    },
  ],
});

describe('eslint.config.mjs shared-layer-boundary integration', () => {
  const linter = new Linter({ configType: 'flat' });
  const lintFile = (code, filename) => linter.verify(code, eslintConfig, { filename });

  it('rejects main/preload/renderer imports in src/shared production files', () => {
    for (const [filename, code] of [
      ['src/shared/example.js', "const a = require('../main/ipc-register');\n"],
      ['src/shared/example.js', "const aUpper = require('../Main/config');\n"],
      ['src/shared/cloud-multiplexer/example.js', "const b = require('../../preload/index');\n"],
      ['src/shared/cloud-multiplexer/example.js', "const bUpper = require('../../PRELOAD/api');\n"],
      ['src/shared/example.mjs', "import '../renderer/boot.js';\n"],
      ['src/shared/example.mjs', "import '../Renderer/boot.js';\n"],
    ]) {
      const msgs = lintFile(code, filename);
      assert.ok(
        msgs.some((m) => m.ruleId === 'whaleisle/shared-layer-boundary'),
        `expected whaleisle/shared-layer-boundary error for ${filename}: ${JSON.stringify(msgs)}`,
      );
    }
  });

  it('exempts src/shared test files and allows intra-shared imports', () => {
    const prodMsgs = lintFile("const { IPC_ROLES } = require('./ipc-roles');\nmodule.exports = { IPC_ROLES };\n", 'src/shared/example.js');
    assert.deepEqual(prodMsgs, []);

    const testMsgs = lintFile("const real = require('../main/ipc-register');\nmodule.exports = { real };\n", 'src/shared/example.test.js');
    assert.deepEqual(testMsgs, []);
  });
});
