import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Linter, RuleTester } from 'eslint';
import eslintConfig from '../../eslint.config.mjs';
import { layerBoundary } from './layer-boundary.mjs';

RuleTester.describe = describe;
RuleTester.it = it;

const LAYERS = {
  'src/shared': ['src/shared'],
  'src/launcher': ['src/launcher', 'src/shared'],
  'src/main': ['src/main', 'src/shared', 'src/host'],
  'src/main-launcher': ['src/main-launcher', 'src/shared', 'src/launcher', 'src/main'],
  'src/preload': ['src/preload', 'src/shared'],
  'src/renderer': ['src/renderer', 'src/shared'],
  'src/host': ['src/host', 'src/shared'],
  'mobile/web': ['mobile/web', 'src/shared'],
};

const baseOptions = [{ layers: LAYERS, allowedEdges: {} }];

const cjsTester = new RuleTester({ languageOptions: { ecmaVersion: 'latest', sourceType: 'commonjs' } });
cjsTester.run('whaleisle/layer-boundary (commonjs)', layerBoundary, {
  valid: [
    { filename: 'src/shared/ipc-contract.js', code: "const { IPC_ROLES } = require('./ipc-roles');", options: baseOptions },
    { filename: 'src/shared/ipc-contract.js', code: "const fs = require('node:fs');", options: baseOptions },
    { filename: 'src/shared/ipc-contract.js', code: "const helper = require('./main/helper');", options: baseOptions },
    { filename: 'src/shared/ipc-contract.js', code: "const helperUpper = require('./Main/helper');", options: baseOptions },
    { filename: 'src/shared/ipc-contract.js', code: "const pkg = require('some-pkg/main/index');", options: baseOptions },
    { filename: 'src/shared/cloud-multiplexer/events-mux.js', code: "const { createIdRouter } = require('./id-routing.js');", options: baseOptions },
    { filename: 'src/shared/cloud-multiplexer/events-mux.js', code: "const { IPC_ROLES } = require('../ipc-roles');", options: baseOptions },
    { filename: 'src/main/ipc-register.js', code: "const { IPC_CONTRACT } = require('../shared/ipc-contract');", options: baseOptions },
    { filename: 'src/main/marketplace-install.js', code: "const host = require('../host/install-dsh-plugin-client');", options: baseOptions },
    { filename: 'src/launcher/product.js', code: "const id = require('../shared/product-identity');", options: baseOptions },
    { filename: 'src/main-launcher/index.js', code: "const w = require('../main/window'); const p = require('../launcher/product');", options: baseOptions },
    { filename: 'src/preload/index.js', code: "const roles = require('../shared/ipc-roles');", options: baseOptions },
    { filename: 'src/renderer/feedback.js', code: "const dom = require('../shared/dom');", options: baseOptions },
    { filename: 'src/host/install-dsh-plugin-client.js', code: "const secret = require('../shared/secret');", options: baseOptions },
    {
      filename: 'src/launcher/legacy.js',
      code: "const cfg = require('../main/config');",
      options: [{ layers: LAYERS, allowedEdges: { 'src/launcher/legacy.js': ['src/main/config.js'] } }],
    },
  ],
  invalid: [
    {
      filename: 'src/shared/ipc-contract.js',
      code: "const { IPC_ROLES } = require('../main/ipc-authorization');",
      options: baseOptions,
      errors: [{ messageId: 'forbiddenLayer', data: { fromLayer: 'src/shared', toLayer: 'src/main', specifier: '../main/ipc-authorization', allowed: 'src/shared' } }],
    },
    {
      filename: 'src/shared/ipc-contract.js',
      code: "const preload = require('../preload/index');",
      options: baseOptions,
      errors: [{ messageId: 'forbiddenLayer', data: { fromLayer: 'src/shared', toLayer: 'src/preload', specifier: '../preload/index', allowed: 'src/shared' } }],
    },
    {
      filename: 'src/shared/ipc-contract.js',
      code: "const boot = require('../renderer/boot');",
      options: baseOptions,
      errors: [{ messageId: 'forbiddenLayer', data: { fromLayer: 'src/shared', toLayer: 'src/renderer', specifier: '../renderer/boot', allowed: 'src/shared' } }],
    },
    {
      filename: 'src/shared/ipc-contract.js',
      code: "const p = require.resolve('../main/ipc-register');",
      options: baseOptions,
      errors: [{ messageId: 'forbiddenLayer', data: { fromLayer: 'src/shared', toLayer: 'src/main', specifier: '../main/ipc-register', allowed: 'src/shared' } }],
    },
    {
      filename: 'src/shared/ipc-contract.js',
      code: 'const mod = require(`../main/ipc-register`);',
      options: baseOptions,
      errors: [{ messageId: 'forbiddenLayer', data: { fromLayer: 'src/shared', toLayer: 'src/main', specifier: '../main/ipc-register', allowed: 'src/shared' } }],
    },
    {
      filename: 'src/shared/cloud-multiplexer/events-mux.js',
      code: "const mainMod = require('../../main/config');",
      options: baseOptions,
      errors: [{ messageId: 'forbiddenLayer', data: { fromLayer: 'src/shared', toLayer: 'src/main', specifier: '../../main/config', allowed: 'src/shared' } }],
    },
    {
      filename: 'src/shared/ipc-contract.js',
      code: "const escaped = require('../../src/preload/index.js');",
      options: baseOptions,
      errors: [{ messageId: 'forbiddenLayer', data: { fromLayer: 'src/shared', toLayer: 'src/preload', specifier: '../../src/preload/index.js', allowed: 'src/shared' } }],
    },
    {
      filename: 'src/shared/ipc-contract.js',
      code: "const win = require('..\\\\renderer\\\\theme.js');",
      options: baseOptions,
      errors: [{ messageId: 'forbiddenLayer', data: { fromLayer: 'src/shared', toLayer: 'src/renderer', specifier: '..\\renderer\\theme.js', allowed: 'src/shared' } }],
    },
    {
      filename: 'src/shared/ipc-contract.js',
      code: "const cfg = require('../Main/config');",
      options: baseOptions,
      errors: [{ messageId: 'forbiddenLayer', data: { fromLayer: 'src/shared', toLayer: 'src/main', specifier: '../Main/config', allowed: 'src/shared' } }],
    },
    {
      filename: 'src/launcher/new-feature.js',
      code: "const cfg = require('../main/config');",
      options: baseOptions,
      errors: [{ messageId: 'forbiddenLayer', data: { fromLayer: 'src/launcher', toLayer: 'src/main', specifier: '../main/config', allowed: 'src/launcher, src/shared' } }],
    },
    {
      filename: 'src/main/new-feature.js',
      code: "const src = require('../launcher/release-source');",
      options: baseOptions,
      errors: [{ messageId: 'forbiddenLayer', data: { fromLayer: 'src/main', toLayer: 'src/launcher', specifier: '../launcher/release-source', allowed: 'src/main, src/shared, src/host' } }],
    },
    {
      filename: 'src/renderer/page.js',
      code: "const m = require('../main/window');",
      options: baseOptions,
      errors: [{ messageId: 'forbiddenLayer', data: { fromLayer: 'src/renderer', toLayer: 'src/main', specifier: '../main/window', allowed: 'src/renderer, src/shared' } }],
    },
    {
      filename: 'src/renderer/page.js',
      code: "const l = require('../launcher/product');",
      options: baseOptions,
      errors: [{ messageId: 'forbiddenLayer', data: { fromLayer: 'src/renderer', toLayer: 'src/launcher', specifier: '../launcher/product', allowed: 'src/renderer, src/shared' } }],
    },
    {
      filename: 'src/renderer/page.js',
      code: "const ml = require('../main-launcher/index');",
      options: baseOptions,
      errors: [{ messageId: 'forbiddenLayer', data: { fromLayer: 'src/renderer', toLayer: 'src/main-launcher', specifier: '../main-launcher/index', allowed: 'src/renderer, src/shared' } }],
    },
    {
      filename: 'src/preload/index.js',
      code: "const main = require('../main/config');",
      options: baseOptions,
      errors: [{ messageId: 'forbiddenLayer', data: { fromLayer: 'src/preload', toLayer: 'src/main', specifier: '../main/config', allowed: 'src/preload, src/shared' } }],
    },
    {
      filename: 'src/host/install-dsh-plugin-client.js',
      code: "const main = require('../main/config');",
      options: baseOptions,
      errors: [{ messageId: 'forbiddenLayer', data: { fromLayer: 'src/host', toLayer: 'src/main', specifier: '../main/config', allowed: 'src/host, src/shared' } }],
    },
    {
      filename: 'src/launcher/cleaned-up.js',
      code: "const id = require('../shared/product-identity');",
      options: [{ layers: LAYERS, allowedEdges: { 'src/launcher/cleaned-up.js': ['src/main/config.js'] } }],
      errors: [{ messageId: 'staleAllowlist', data: { from: 'src/launcher/cleaned-up.js', to: 'src/main/config.js' } }],
    },
  ],
});

const esmTester = new RuleTester({ languageOptions: { ecmaVersion: 'latest', sourceType: 'module' } });
esmTester.run('whaleisle/layer-boundary (esm)', layerBoundary, {
  valid: [
    { filename: 'src/shared/example.mjs', code: "import { x } from './other.mjs';", options: baseOptions },
    { filename: 'src/shared/example.mjs', code: "import fs from 'node:fs';", options: baseOptions },
    { filename: 'src/shared/example.mjs', code: "export { y } from './sub/other.mjs';", options: baseOptions },
    { filename: 'mobile/web/app.js', code: "import { x } from '../../src/shared/dom.js';", options: baseOptions },
  ],
  invalid: [
    {
      filename: 'src/shared/example.mjs',
      code: "import { x } from '../main/ipc-register.js';",
      options: baseOptions,
      errors: [{ messageId: 'forbiddenLayer', data: { fromLayer: 'src/shared', toLayer: 'src/main', specifier: '../main/ipc-register.js', allowed: 'src/shared' } }],
    },
    {
      filename: 'src/shared/example.mjs',
      code: "export { x } from '../preload/index.js';",
      options: baseOptions,
      errors: [{ messageId: 'forbiddenLayer', data: { fromLayer: 'src/shared', toLayer: 'src/preload', specifier: '../preload/index.js', allowed: 'src/shared' } }],
    },
    {
      filename: 'src/shared/example.mjs',
      code: "export * from '../renderer/boot.js';",
      options: baseOptions,
      errors: [{ messageId: 'forbiddenLayer', data: { fromLayer: 'src/shared', toLayer: 'src/renderer', specifier: '../renderer/boot.js', allowed: 'src/shared' } }],
    },
    {
      filename: 'src/shared/sub/example.mjs',
      code: "const m = import('../../main/config.js');",
      options: baseOptions,
      errors: [{ messageId: 'forbiddenLayer', data: { fromLayer: 'src/shared', toLayer: 'src/main', specifier: '../../main/config.js', allowed: 'src/shared' } }],
    },
    {
      filename: 'src/shared/example.mjs',
      code: "import 'file:///C:/repo/SRC/Main/config.js';",
      options: baseOptions,
      errors: [{ messageId: 'forbiddenLayer', data: { fromLayer: 'src/shared', toLayer: 'src/main', specifier: 'file:///C:/repo/SRC/Main/config.js', allowed: 'src/shared' } }],
    },
    {
      filename: 'mobile/web/app.js',
      code: "import '../../src/main/config.js';",
      options: baseOptions,
      errors: [{ messageId: 'forbiddenLayer', data: { fromLayer: 'mobile/web', toLayer: 'src/main', specifier: '../../src/main/config.js', allowed: 'mobile/web, src/shared' } }],
    },
    {
      filename: 'mobile/web/app.js',
      code: "import '../../src/launcher/product.js';",
      options: baseOptions,
      errors: [{ messageId: 'forbiddenLayer', data: { fromLayer: 'mobile/web', toLayer: 'src/launcher', specifier: '../../src/launcher/product.js', allowed: 'mobile/web, src/shared' } }],
    },
    {
      filename: 'mobile/web/app.js',
      code: "import '../../src/main-launcher/index.js';",
      options: baseOptions,
      errors: [{ messageId: 'forbiddenLayer', data: { fromLayer: 'mobile/web', toLayer: 'src/main-launcher', specifier: '../../src/main-launcher/index.js', allowed: 'mobile/web, src/shared' } }],
    },
  ],
});

describe('eslint.config.mjs layer-boundary integration', () => {
  const linter = new Linter({ configType: 'flat' });
  const lintFile = (code, filename) => linter.verify(code, eslintConfig, { filename });

  it('rejects unlisted cross-layer imports across src/ and mobile/web/ with actionable messages', () => {
    for (const [filename, code] of [
      ['src/shared/example.js', "const a = require('../main/ipc-register');\n"],
      ['src/shared/cloud-multiplexer/example.js', "const b = require('../../preload/index');\n"],
      ['src/shared/example.mjs', "import '../renderer/boot.js';\n"],
      ['src/launcher/new-module.js', "const cfg = require('../main/config');\n"],
      ['src/main/new-module.js', "const src = require('../launcher/release-source');\n"],
      ['src/renderer/new-page.js', "const win = require('../main/window');\n"],
      ['mobile/web/new-view.js', "import '../../src/main/config.js';\n"],
    ]) {
      const msgs = lintFile(code, filename);
      const hit = msgs.find((m) => m.ruleId === 'whaleisle/layer-boundary');
      assert.ok(hit, `expected whaleisle/layer-boundary error for ${filename}: ${JSON.stringify(msgs)}`);
      assert.match(hit.message, /允许的目标层/);
      assert.match(hit.message, /src\/shared\//);
      assert.match(hit.message, /依赖注入/);
    }
  });

  it('exempts test files and renderer smoke child scripts while allowing intra-layer and shared imports', () => {
    assert.deepEqual(lintFile("const { IPC_ROLES } = require('./ipc-roles');\nmodule.exports = { IPC_ROLES };\n", 'src/shared/example.js'), []);
    assert.deepEqual(lintFile("const real = require('../main/ipc-register');\nmodule.exports = { real };\n", 'src/shared/example.test.js'), []);
    assert.deepEqual(lintFile("const real = require('../main/config');\nmodule.exports = { real };\n", 'src/launcher/example.test.js'), []);
    const childMsgs = lintFile("const { writeCrashReport } = require('../main/crash-report');\n", 'src/renderer/launcher-layout.child.cjs');
    assert.equal(childMsgs.some((m) => m.ruleId === 'whaleisle/layer-boundary'), false);
  });
});
