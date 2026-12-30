import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { stageOfficeSkills } from './prepare-office-runtime.mjs';

const require = createRequire(import.meta.url);
const { productionClosure, selectHarnessRuntimeSources, prunePluginDevDependencies, runtimeFileExclusion,
  pruneRuntimeFiles, pruneOfficeRuntime, officePayloadDigest,
  writePackagedHarnessManifest, verifyWindowsNativeHelpers } = require('./production-runtime');
const { materializeWorkspaceSpecs } = require('./runtime-instance-graph');
const { DESKTOP_PACKAGES } = require('../src/shared/harness-desktop-forks');
const { collectFiles, assertOfficeRuntime } = require('./after-pack');
const { OFFICE_SKILL_FOLDERS } = require('../src/main/office-runtime');
const entries = pkg => new Map([
  ...Object.keys(pkg.dependencies || {}).map(name => [name, 'required']),
  ...Object.keys(pkg.optionalDependencies || {}).map(name => [name, 'optional']),
  ...Object.keys(pkg.peerDependencies || {}).map(name => [name, 'peer']),
]);
function fixture(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'whale-production-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (name, manifest = {}) => {
    const dir = name === 'plugin' ? root : path.join(root, 'node_modules', name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, ...manifest }));
    fs.writeFileSync(path.join(dir, 'index.js'), 'module.exports = 1');
    return dir;
  };
  const resolve = (_from, name) => {
    const dir = path.join(root, 'node_modules', name);
    return fs.existsSync(path.join(dir, 'package.json')) ? dir : null;
  };
  return { root, write, resolve };
}

test('production pruning retains peers, optional/native dependencies and nested package subpaths', t => {
  const { root, write, resolve } = fixture(t);
  write('plugin', { dependencies: { zod: '*', sharp: '*' }, peerDependencies: { react: '*' },
    optionalDependencies: { optional: '*', absent: '*' }, devDependencies: { typescript: '*' } });
  const zod = write('zod');
  fs.mkdirSync(path.join(zod, 'v4'));
  fs.writeFileSync(path.join(zod, 'v4', 'package.json'), '{"type":"module"}');
  fs.writeFileSync(path.join(zod, 'v4', 'index.js'), 'export default 4');
  write('sharp', { optionalDependencies: { '@img/sharp-win32-x64': '*' } });
  write('@img/sharp-win32-x64');
  write('react'); write('optional'); write('typescript');
  assert.equal(prunePluginDevDependencies(root, resolve, entries), 1);
  assert.ok(fs.existsSync(path.join(root, 'node_modules/@img/sharp-win32-x64/index.js')));
  assert.ok(fs.existsSync(path.join(zod, 'v4/index.js')));
  assert.equal(productionClosure([root], resolve, entries).size, 6);
  assert.equal(fs.existsSync(path.join(root, 'node_modules/typescript')), false);
});

test('a missing production dependency blocks assembly', t => {
  const { root, write, resolve } = fixture(t);
  write('plugin', { dependencies: { missing: '*' } });
  assert.throws(() => productionClosure([root], resolve, entries), /plugin -> missing/);
});

test('file policy uses the Electron target and retains license and unknown runtime assets', t => {
  const { root, write } = fixture(t);
  write('plugin');
  for (const name of ['LICENSE.md', 'NOTICE', 'index.js.map', 'index.d.mts', 'runtime.wasm']) fs.writeFileSync(path.join(root, name), 'data');
  const files = collectFiles(root, path.join(root, 'dest')).map(item => path.basename(item.src));
  assert.ok(files.includes('LICENSE.md') && files.includes('NOTICE') && files.includes('runtime.wasm'));
  assert.ok(!files.includes('index.js.map') && !files.includes('index.d.mts'));
  assert.equal(runtimeFileExclusion('node-pty', 'prebuilds/darwin-arm64/pty.node', 'darwin', 'arm64'), false);
  assert.equal(runtimeFileExclusion('node-pty', 'prebuilds/darwin-x64/pty.node', 'darwin', 'arm64'), true);
});

test('native prebuild parent remains traversable while other platforms are omitted', t => {
  const { root, write } = fixture(t);
  write('plugin', { name: 'node-pty' });
  for (const target of ['win32-x64', 'darwin-arm64']) {
    const dir = path.join(root, 'prebuilds', target);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'conpty.node'), 'native');
  }
  const files = collectFiles(root, path.join(root, 'dest'), false, false, null,
    { platform: 'win32', arch: 'x64' }).map(item => path.relative(root, item.src).replaceAll('\\', '/'));
  assert.ok(files.includes('prebuilds/win32-x64/conpty.node'));
  assert.ok(!files.some(file => file.includes('darwin-arm64')));
});

function writeFile(root, relative, content = 'data') {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

test('a license carried only in README survives alongside ordinary license and skill files', t => {
  const { root, write } = fixture(t);
  write('plugin', { name: 'data-uri-to-buffer' });
  writeFile(root, 'README.md', '# data-uri-to-buffer\nLicense\n(The MIT License)\nCopyright (c) 2014 Nathan Rajlich\nPermission is hereby granted, free of charge, to any person obtaining a copy.');
  writeFile(root, 'README.en.md', '# usage instructions');
  writeFile(root, 'THIRD_PARTY_NOTICES.md', 'license text');
  writeFile(root, 'agent-presets/editing/SKILL.md', '# shipped instruction');
  const files = collectFiles(root, path.join(root, 'dest')).map(item => path.relative(root, item.src).replaceAll('\\', '/'));
  assert.ok(files.includes('README.md'));
  assert.ok(files.includes('THIRD_PARTY_NOTICES.md'));
  assert.ok(files.includes('agent-presets/editing/SKILL.md'));
  assert.ok(!files.includes('README.en.md'));
});

test('web frontend packaging leaves typecheck JavaScript behind and keeps the built viewer', t => {
  const { root, write } = fixture(t);
  const name = '@deepseek-ai/dsh-web-frontend';
  write('plugin', { name });
  writeFile(root, 'lib/types/tests/assembled-boot.client.js');
  writeFile(root, 'lib/types/src/main.js');
  writeFile(root, 'dist/index.html');
  writeFile(root, 'dist/assets/app.js');
  const files = collectFiles(root, path.join(root, 'dest'))
    .map(item => path.relative(root, item.src).split(path.sep).join('/'));
  assert.deepEqual(files.filter(file => file.startsWith('lib/types/')), []);
  assert.ok(files.includes('dist/index.html') && files.includes('dist/assets/app.js'));
  assert.equal(runtimeFileExclusion(name, 'lib\\types\\tests\\old.e2e.js', 'win32', 'x64'), true);
  assert.equal(runtimeFileExclusion(name, 'lib/types-runtime/viewer.js'), false);
  assert.equal(runtimeFileExclusion(name, 'dist/lib/types/index.js'), false);
  assert.equal(runtimeFileExclusion('another-package', 'lib/types/index.js'), false);
});

test('staged package cleanup removes development trees and remote metadata while retaining runtime subpaths', t => {
  const { root, write } = fixture(t);
  write('plugin');
  const packages = [
    ['@xmanrui/dsh-im', ['assets/logo.png', 'src/channel.ts', 'plugin-src/index.ts', 'scripts/build.mjs', 'channel.test.mjs', '.tmp-lock-validation.log']],
    ['dsh-usage-panel', ['assets/sample.png', 'src/index.ts', 'tests/check.js', 'tests-dist/check.js', 'docs/readme.txt', 'scripts/build.mjs', '.tmp/client.cjs']],
    ['dsh-remote', ['plugin-src/App.jsx', 'lib/pool.test.js', 'tests/smoke.js']],
    ['ssh2', ['test/test-client.js']],
    ['@chisacode/protocol', ['dist/messages.d.ts', 'dist/messages.d.mts', 'dist/messages.js.map']],
    ['zod', ['src/v4/index.ts']],
    ['@mixmark-io/domino', ['test/index.js', '.yarn/plugins/plugin-version.cjs', 'yarn.lock']],
    ['@deepseek-ai/dsh-web-frontend', ['public/whale-isle-head.png', 'lib/types/tests/session.e2e.js']],
  ];
  for (const [name, excluded] of packages) {
    const dir = write(name);
    writeFile(dir, 'lib/index.js', 'module.exports = 42');
    writeFile(dir, 'LICENSE', 'license');
    for (const relative of excluded) writeFile(dir, relative);
  }
  const zod = path.join(root, 'node_modules', 'zod');
  writeFile(zod, 'v4/package.json', '{"type":"commonjs"}');
  writeFile(zod, 'v4/index.js', 'module.exports = 4');
  const koffi = write('koffi');
  writeFile(koffi, 'src/koffi/index.cjs', 'module.exports = 7');
  pruneRuntimeFiles(root, { platform: 'win32', arch: 'x64' });
  for (const [name, excluded] of packages) {
    const dir = path.join(root, 'node_modules', name);
    assert.equal(require(path.join(dir, 'lib/index.js')), 42, name);
    assert.ok(fs.existsSync(path.join(dir, 'LICENSE')), name);
    for (const relative of excluded) assert.equal(fs.existsSync(path.join(dir, relative)), false, `${name}/${relative}`);
  }
  assert.equal(require(path.join(zod, 'v4/index.js')), 4);
  assert.equal(require(path.join(koffi, 'src/koffi/index.cjs')), 7);
});

test('native cleanup retains active ConPTY files and notices but removes duplicate and other target binaries', t => {
  const { root, write } = fixture(t);
  write('plugin', { name: 'node-pty' });
  const retained = ['LICENSE', 'third_party/LICENSE', 'prebuilds/win32-x64/conpty.node',
    'prebuilds/win32-x64/conpty_console_list.node', 'prebuilds/win32-x64/conpty/conpty.dll',
    'prebuilds/win32-x64/conpty/OpenConsole.exe'];
  const excluded = ['third_party/conpty/1.25/win10-x64/conpty.dll', 'third_party/conpty/1.25/win10-x64/OpenConsole.exe',
    'prebuilds/win32-x64/conpty.pdb', 'prebuilds/win32-arm64/conpty.node', 'prebuilds/darwin-arm64/pty.node'];
  for (const relative of [...retained, ...excluded]) writeFile(root, relative);
  pruneRuntimeFiles(root, { platform: 'win32', arch: 'x64' });
  for (const relative of retained) assert.ok(fs.existsSync(path.join(root, relative)), relative);
  for (const relative of excluded) assert.equal(fs.existsSync(path.join(root, relative)), false, relative);
});

test('actual Electron builder collection keeps the ASAR whitelist and native-host node-pty filters', async t => {
  const { root } = fixture(t);
  const build = require('../package.json').build;
  const { doMergeConfigs } = require('app-builder-lib/out/util/config/config');
  const { getMainFileMatchers, getNodeModuleFileMatcher } = require('app-builder-lib/out/fileMatcher');
  const { computeFileSets } = require('app-builder-lib/out/util/appFileCopier');
  const { expandMacro } = require('app-builder-lib/out/util/macroExpander');
  const included = ['package.json', 'src/main/index.js', 'src/main/preview-guest-preload.bundle.js', 'assets/icon.ico',
    'mobile/web/chisacode/daemon-client.bundle.js'];
  const excluded = ['.tmp/current-package-audit.json',
    'vendor/deepseek-harness/packages/experimental/inspector/lib/devtools/lighthouse_worker.js',
    'vendor/dsh-im/lib/index.js', 'scripts/production-runtime.js', 'dist/previous-build.bin',
    'src/main/index.test.js', 'mobile/web/package.json', 'mobile/web/demo.fixture.html',
    'mobile/web/chisacode/daemon-client.bundle.js.map',
    'assets/screenshot-home.jpg', 'assets/wechat-group.png', 'assets/poster.png'];
  for (const file of [...included, ...excluded]) writeFile(root, file);
  const bundledPreload = fs.readFileSync(new URL('../src/main/preview-guest-preload.bundle.js', import.meta.url));
  fs.writeFileSync(path.join(root, 'src/main/preview-guest-preload.bundle.js'), bundledPreload);
  // Publishing uses native Windows/macOS hosts: ${platform} is the host, not the target's win/mac key.
  assert.equal(expandMacro('${platform}', process.arch, {}), process.platform);
  for (const [platform, hostPlatform, arch] of [['win', 'win32', 'x64'], ['mac', 'darwin', 'arm64']]) {
    const config = doMergeConfigs([structuredClone(build)]);
    const info = { config, projectDir: root, buildResourcesDir: 'build',
      isPrepackedAppAsar: false, debugLogger: { isEnabled: false } };
    const expand = value => expandMacro(value.replaceAll('${platform}', hostPlatform), arch, {});
    const destination = path.join(root, 'dist', 'app');
    const mainMatchers = getMainFileMatchers(root, destination, expand, config[platform],
      { info }, path.join(root, 'dist'), false);
    assert.equal(mainMatchers.length, 1, 'one root whitelist, without a separate negative matcher');
    // computeFileSets constructs AppFileWalker, which can prepend **/* before traversing a matcher.
    const collected = (await computeFileSets(mainMatchers, null, { info }, false))
      .flatMap(set => set.files.map(file => path.relative(root, file).replaceAll('\\', '/')));
    assert.deepEqual(collected.sort(), [...included].sort(), `${platform}: actual collected files`);
    for (const file of excluded) assert.equal(collected.includes(file), false, `${platform}: ${file}`);
    const matcher = getNodeModuleFileMatcher(root, destination, expand, config[platform], info);
    const filter = matcher.createFilter();
    const allowed = (relative, directory = false) => filter(path.join(root, relative), { isDirectory: () => directory });
    const target = platform === 'win' ? 'win32-x64' : 'darwin-arm64';
    const other = platform === 'win' ? 'darwin-arm64' : 'win32-x64';
    assert.ok(allowed('node_modules/node-pty/prebuilds', true));
    assert.ok(allowed(`node_modules/node-pty/prebuilds/${target}`, true));
    assert.ok(allowed(`node_modules/node-pty/prebuilds/${target}/${platform === 'win' ? 'conpty.node' : 'pty.node'}`));
    assert.ok(allowed(`node_modules/node-pty/prebuilds/${target}/${platform === 'win' ? 'conpty/conpty.dll' : 'spawn-helper'}`));
    assert.ok(allowed('node_modules/node-pty/third_party/LICENSE'));
    assert.equal(allowed(`node_modules/node-pty/prebuilds/${other}`, true), false);
    assert.equal(allowed(`node_modules/node-pty/prebuilds/${target}/conpty.pdb`), false);
    assert.equal(allowed('node_modules/node-pty/third_party/conpty/win10-x64/conpty.dll'), false);
  }
});

test('Office trimming keeps Python APIs and source files, binds actual payload bytes, and leaves the source payload untouched', t => {
  const { root } = fixture(t);
  const source = path.join(root, 'source');
  const staged = path.join(root, 'staged');
  const python = 'dependencies/python/Lib/site-packages';
  const retained = [`${python}/numpy/testing/__init__.py`, `${python}/pandas/testing.py`,
    `${python}/pandas/_testing/__init__.py`, `${python}/pandas/__init__.py`,
    `${python}/numpy/__pycache__/no-source.cpython-312.pyc`, 'dependencies/python/LICENSE'];
  const excluded = [`${python}/numpy/tests/test_array.py`, `${python}/pandas/_testing/tests/test_helper.py`,
    `${python}/pandas/benchmarks/check.py`, `${python}/pandas/__pycache__/__init__.cpython-312.pyc`];
  for (const relative of [...retained, ...excluded]) writeFile(source, relative);
  writeFile(source, 'runtime.json', JSON.stringify({ platform: 'win32', arch: 'x64', pnpmVersion: '11.7.0', payloadDigest: 'original-input-digest' }));
  writeFile(source, 'dependencies/pnpm/package.json', '{"name":"pnpm","version":"11.7.0"}');
  writeFile(source, 'dependencies/pnpm/bin/pnpm.mjs', 'export const version = "11.7.0"');
  for (const target of ['win32-x64-msvc', 'win32-arm64-msvc', 'darwin-arm64']) {
    const pkg = `dependencies/pnpm/dist/node_modules/@reflink/reflink-${target}`;
    writeFile(source, `${pkg}/package.json`, JSON.stringify({ name: `@reflink/reflink-${target}` }));
    writeFile(source, `${pkg}/reflink.node`);
  }
  fs.cpSync(source, staged, { recursive: true });
  const digest = pruneOfficeRuntime(staged, { platform: 'win32', arch: 'x64' });
  const manifest = JSON.parse(fs.readFileSync(path.join(staged, 'runtime.json'), 'utf8'));
  assert.notEqual(digest, 'original-input-digest');
  assert.equal(manifest.payloadDigest, officePayloadDigest(staged, manifest));
  for (const relative of retained) assert.ok(fs.existsSync(path.join(staged, relative)), relative);
  for (const relative of excluded) {
    assert.equal(fs.existsSync(path.join(staged, relative)), false, relative);
    assert.ok(fs.existsSync(path.join(source, relative)), relative);
  }
  const reflinkRoot = path.join(staged, 'dependencies/pnpm/dist/node_modules/@reflink');
  assert.deepEqual(fs.readdirSync(reflinkRoot), ['reflink-win32-x64-msvc']);
  assert.equal(pruneOfficeRuntime(staged, { platform: 'win32', arch: 'x64' }), digest);
  writeFile(staged, `${python}/pandas/__init__.py`, 'date'); // Same length, different content.
  assert.notEqual(officePayloadDigest(staged, manifest), digest);
  assert.notEqual(officePayloadDigest(staged, { ...manifest, pnpmVersion: '11.8.0' }), digest);
  assert.equal(JSON.parse(fs.readFileSync(path.join(source, 'runtime.json'), 'utf8')).payloadDigest, 'original-input-digest');
});

test('packaged Office closure accepts current assets and requires every bundled skill', t => {
  const { root, write } = fixture(t);
  const resources = path.join(root, 'resources');
  const payload = path.join(resources, 'runtime', 'primary-runtime');
  for (const file of ['node/bin/node.exe', 'python/python.exe', 'pnpm/bin/pnpm.mjs']) {
    writeFile(payload, `dependencies/${file}`);
  }
  fs.mkdirSync(path.join(payload, 'dependencies/python/Lib/site-packages'), { recursive: true });
  const manifest = { platform: 'win32', arch: 'x64' };
  manifest.payloadDigest = officePayloadDigest(payload, manifest);
  writeFile(payload, 'runtime.json', JSON.stringify(manifest));
  const assets = path.join(resources, 'runtime', 'office-skills');
  fs.cpSync(new URL('../vendor/deepseek-harness/packages/skill/skill-office/assets/', import.meta.url), assets, { recursive: true });
  for (const name of ['dsh-office-kit', 'dsh-tool-document', 'dsh-skill-office', 'dsh-tool-workspace-dependencies',
    'libreoffice-kit', 'libreoffice-kit-win32-x64']) {
    write(`@deepseek-ai/${name}`, { version: '0.1.1' });
  }
  writeFile(root, 'node_modules/@deepseek-ai/libreoffice-kit/lib/cli.js');
  writeFile(root, 'node_modules/@deepseek-ai/libreoffice-kit-win32-x64/bin/dsoffice.exe');
  writeFile(root, 'node_modules/@deepseek-ai/libreoffice-kit-win32-x64/program/program/fundamental.ini');
  writeFile(root, 'node_modules/@deepseek-ai/libreoffice-kit-win32-x64/prebuilds.json',
    JSON.stringify({ version: '0.1.1', platform: 'win32-x64', status: 'built', engine: { kind: 'native', executable: 'bin/dsoffice.exe', programDirectory: 'program/program' } }));
  assert.doesNotThrow(() => assertOfficeRuntime(resources, root));
  const nativeEngine = '@deepseek-ai/libreoffice-kit-win32-x64';
  write('@deepseek-ai/libreoffice-kit', { version: '0.1.2', optionalDependencies: { [nativeEngine]: '0.1.1' } });
  assert.equal(assertOfficeRuntime(resources, root).kitVersion, '0.1.2');
  write(nativeEngine, { version: '0.1.2' });
  assert.throws(() => assertOfficeRuntime(resources, root), /Office 引擎与 kit 不一致/);
  write(nativeEngine, { version: '0.1.1' });
  for (const folder of OFFICE_SKILL_FOLDERS) {
    const skill = path.join(assets, folder, 'SKILL.md');
    const contents = fs.readFileSync(skill);
    fs.unlinkSync(skill);
    assert.throws(() => assertOfficeRuntime(resources, root), error => error.message.includes(skill), folder);
    fs.writeFileSync(skill, contents);
  }
});

test('Office preparation stages the current skill package separately from primary-runtime preparation', t => {
  const { root } = fixture(t);
  const output = path.join(root, 'office-output');
  const stale = path.join(output, 'office-skills', 'removed-office-skill', 'SKILL.md');
  fs.mkdirSync(path.dirname(stale), { recursive: true });
  fs.writeFileSync(stale, 'obsolete');
  const staged = stageOfficeSkills(output);
  assert.equal(fs.existsSync(stale), false);
  for (const folder of OFFICE_SKILL_FOLDERS) {
    const source = new URL(`../vendor/deepseek-harness/packages/skill/skill-office/assets/${folder}/SKILL.md`, import.meta.url);
    assert.equal(fs.readFileSync(path.join(staged, folder, 'SKILL.md'), 'utf8'), fs.readFileSync(source, 'utf8'));
  }
  assert.deepEqual(fs.readdirSync(staged).sort(), [...OFFICE_SKILL_FOLDERS].sort());
  // A damaged source cannot replace the previously prepared resources.
  const incomplete = path.join(root, 'incomplete');
  fs.mkdirSync(incomplete);
  assert.throws(() => stageOfficeSkills(output, incomplete), /Office 技能源文件缺失/);
  assert.ok(fs.existsSync(path.join(staged, 'office', 'SKILL.md')));
});

test('runtimeFileExclusion excludes libreoffice-kit-wasm on win32-x64 while keeping native engine and kit', t => {
  assert.equal(runtimeFileExclusion('@deepseek-ai/libreoffice-kit-wasm', '', 'win32', 'x64'), true);
  assert.equal(runtimeFileExclusion('@deepseek-ai/libreoffice-kit-wasm', '', 'darwin', 'arm64'), false);
  assert.equal(runtimeFileExclusion('@deepseek-ai/libreoffice-kit-wasm', '', 'linux', 'x64'), false);
  assert.equal(runtimeFileExclusion('@deepseek-ai/libreoffice-kit', '', 'win32', 'x64'), false);
  assert.equal(runtimeFileExclusion('@deepseek-ai/libreoffice-kit-win32-x64', '', 'win32', 'x64'), false);

  const { root, write } = fixture(t);
  write('plugin');
  write('@deepseek-ai/libreoffice-kit');
  write('@deepseek-ai/libreoffice-kit-win32-x64');
  const wasmDir = write('@deepseek-ai/libreoffice-kit-wasm');
  writeFile(wasmDir, 'soffice.wasm', 'wasm');

  pruneRuntimeFiles(root, { platform: 'win32', arch: 'x64' });
  assert.equal(fs.existsSync(wasmDir), false);
  assert.equal(fs.existsSync(path.join(root, 'node_modules/@deepseek-ai/libreoffice-kit/package.json')), true);
  assert.equal(fs.existsSync(path.join(root, 'node_modules/@deepseek-ai/libreoffice-kit-win32-x64/package.json')), true);
});

test('selectHarnessRuntimeSources includes apps/desktop-host and its production dependency closure', t => {
  const { root } = fixture(t);
  const writePkg = (relDir, manifest) => {
    const dir = path.join(root, relDir);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(manifest));
    return dir;
  };
  writePkg('apps/cli', { name: '@deepseek-ai/dsh' });
  writePkg('apps/desktop-host', {
    name: '@deepseek-ai/dsh-desktop-host',
    dependencies: { '@deepseek-ai/dsh-host-authentication-desktop': 'workspace:*', koffi: '^3.1.1' },
  });
  const authDir = writePkg('packages/host/authentication-desktop', { name: '@deepseek-ai/dsh-host-authentication-desktop' });
  const koffiDir = writePkg('node_modules/koffi', { name: 'koffi' });
  for (const pkg of DESKTOP_PACKAGES) writePkg(pkg.dir, { name: pkg.name });
  const resolvePkg = (_from, name) => {
    if (name === '@deepseek-ai/dsh-host-authentication-desktop') return authDir;
    if (name === 'koffi') return koffiDir;
    return null;
  };
  const selected = selectHarnessRuntimeSources(root, resolvePkg, entries);
  const names = new Set(selected.map(item => item.name));
  assert.equal(names.has('@deepseek-ai/dsh-desktop-host'), true);
  assert.equal(names.has('@deepseek-ai/dsh-host-authentication-desktop'), true);
  assert.equal(names.has('koffi'), false, 'external node_modules outside workspace roots must stay excluded from source roots');
});

test('writePackagedHarnessManifest and materializeWorkspaceSpecs strip @deepseek-ai/dsh-root and workspace: ranges', t => {
  const { root } = fixture(t);
  const cliDir = path.join(root, 'apps', 'cli');
  const depDir = path.join(root, 'packages', 'boot', 'app-boot');
  fs.mkdirSync(cliDir, { recursive: true });
  fs.mkdirSync(depDir, { recursive: true });
  const cliManifest = {
    name: '@deepseek-ai/dsh',
    version: '0.3.0-rc.3',
    dependencies: { '@deepseek-ai/dsh-app-boot': 'workspace:*', '@deepseek-ai/cordis': 'workspace:~' },
  };
  const depManifest = { name: '@deepseek-ai/dsh-app-boot', version: '0.3.0-rc.3' };
  const cordisManifest = { name: '@deepseek-ai/cordis', version: '1.2.3' };
  fs.writeFileSync(path.join(cliDir, 'package.json'), JSON.stringify(cliManifest));
  fs.writeFileSync(path.join(depDir, 'package.json'), JSON.stringify(depManifest));

  const rootManifest = writePackagedHarnessManifest(root, [
    { name: '@deepseek-ai/dsh', manifest: cliManifest },
    { name: '@deepseek-ai/dsh-app-boot', manifest: depManifest },
  ], { npm: '0.3.0-rc.3' });
  assert.equal(rootManifest.name, '@deepseek-ai/dsh-desktop-runtime');
  assert.equal(rootManifest.version, '0.3.0-rc.3');
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).name, '@deepseek-ai/dsh-desktop-runtime');

  const nodes = new Map([
    [cliDir, { target: cliDir, manifest: cliManifest }],
    [depDir, { target: depDir, manifest: depManifest }],
    ['cordis', { target: path.join(root, 'vendor', 'cordis'), manifest: cordisManifest }],
  ]);
  assert.equal(materializeWorkspaceSpecs(nodes), 1);
  const rewritten = JSON.parse(fs.readFileSync(path.join(cliDir, 'package.json'), 'utf8'));
  assert.equal(rewritten.dependencies['@deepseek-ai/dsh-app-boot'], '0.3.0-rc.3');
  assert.equal(rewritten.dependencies['@deepseek-ai/cordis'], '~1.2.3');
});

test('verifyWindowsNativeHelpers fails closed when any Windows CUA/AppCast helper is missing or mismatched', t => {
  const { root, write } = fixture(t);
  write('@deepseek-ai/dsh-cua-windows', { version: '0.3.0-rc.3' });
  assert.throws(
    () => verifyWindowsNativeHelpers(root, { platform: 'win32', arch: 'x64' }),
    /dsh-cua-windows/,
  );
  // Non-win32 platforms are a no-op.
  assert.doesNotThrow(() => verifyWindowsNativeHelpers(root, { platform: 'darwin', arch: 'arm64' }));
});

test('packaged runtime filters exclude cua-macos and cua-windows native/.build directories while keeping shipped native/bin artifacts', t => {
  assert.equal(
    runtimeFileExclusion('@deepseek-ai/dsh-cua-macos', 'native/.build/arm64-apple-macosx/release/dsh-cua-native', 'darwin', 'arm64'),
    true,
  );
  assert.equal(
    runtimeFileExclusion('@deepseek-ai/dsh-cua-windows', 'native/.build/x64/Release/helper.obj', 'win32', 'x64'),
    true,
  );
  assert.equal(
    runtimeFileExclusion('@deepseek-ai/dsh-cua-macos', 'native/bin/current.json', 'darwin', 'arm64'),
    false,
  );
  assert.equal(
    runtimeFileExclusion('@deepseek-ai/dsh-cua-windows', 'native/bin/dsh-cua-windows.exe', 'win32', 'x64'),
    false,
  );

  for (const target of [{ platform: 'darwin', arch: 'arm64' }, { platform: 'win32', arch: 'x64' }]) {
    const { root, write } = fixture(t);
    write('plugin');
    const macDir = write('@deepseek-ai/dsh-cua-macos');
    writeFile(macDir, 'lib/index.js', 'module.exports = "macos"');
    writeFile(macDir, 'native/bin/current.json', '{"bundle":"abc"}');
    writeFile(macDir, 'native/.build/arm64-apple-macosx/release/dsh-cua-native.o', 'swift-scratch');
    writeFile(macDir, 'native/.build/build.db', 'sqlite-cache');

    const winDir = write('@deepseek-ai/dsh-cua-windows');
    writeFile(winDir, 'lib/index.js', 'module.exports = "windows"');
    writeFile(winDir, 'native/bin/dsh-cua-windows.exe', 'win-helper');
    writeFile(winDir, 'native/.build/x64/Release/helper.obj', 'msvc-scratch');

    for (const [pkgDir, binRel] of [
      [macDir, 'native/bin/current.json'],
      [winDir, 'native/bin/dsh-cua-windows.exe'],
    ]) {
      const collected = collectFiles(pkgDir, path.join(root, 'dest'), false, false, null, target)
        .map(item => path.relative(pkgDir, item.src).replaceAll('\\', '/'));
      assert.ok(collected.includes('lib/index.js'), `${target.platform}: lib/index.js retained`);
      assert.ok(collected.includes(binRel), `${target.platform}: ${binRel} retained`);
      assert.ok(
        !collected.some(file => file.includes('/.build/') || file.startsWith('.build/')),
        `${target.platform}: native/.build must be excluded from collectFiles`,
      );
    }

    pruneRuntimeFiles(root, target);
    assert.equal(fs.existsSync(path.join(macDir, 'native/.build')), false, `${target.platform}: cua-macos native/.build pruned`);
    assert.equal(fs.existsSync(path.join(winDir, 'native/.build')), false, `${target.platform}: cua-windows native/.build pruned`);
    assert.equal(fs.existsSync(path.join(macDir, 'lib/index.js')), true);
    assert.equal(fs.existsSync(path.join(macDir, 'native/bin/current.json')), true);
    assert.equal(fs.existsSync(path.join(winDir, 'lib/index.js')), true);
    assert.equal(fs.existsSync(path.join(winDir, 'native/bin/dsh-cua-windows.exe')), true);
  }
});
