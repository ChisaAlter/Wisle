'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

/**
 * Structural gate for the desktop manifest. The 2026-09-19 audit found the
 * working tree carrying a manifest stripped down to name/version/engines: every
 * documented npm entry point, the runtime dependency, and the whole electron-builder
 * config were gone, and `installer-branding.test.js` died during module load. Unit
 * tests cannot give signal in that state, so this file fails first and loudly.
 */
test('manifest keeps the documented npm entry points', () => {
  const required = [
    'start',
    'test',
    'setup:harness',
    'sync:harness',
    'prepare:dshd-remote',
    'prepare:dsh-whale-client',
    'pack',
    'installer:assets',
    'smoke:source',
    'smoke:packaged',
    'qa:source',
    'qa:packaged',
    'test:tools',
    'dist',
  ];
  assert.equal(typeof pkg.scripts, 'object', 'scripts block is missing');
  for (const name of required) {
    assert.equal(
      typeof pkg.scripts[name],
      'string',
      `scripts.${name} is missing — documented entry point lost`,
    );
  }
});

test('manifest keeps the runtime and build-tool dependencies', () => {
  assert.equal(pkg.dependencies?.['electron-updater'], '6.8.11');
  for (const name of ['electron', 'electron-builder', 'pnpm']) {
    assert.equal(typeof pkg.devDependencies?.[name], 'string', `devDependencies.${name} is missing`);
  }
  assert.equal(pkg.optionalDependencies?.['node-pty'], '1.2.0-beta.18');
  assert.equal(pkg.engines?.node, '^24.22.3 || >=26.13.1');
});

test('desktop capabilities semver dependency is locked for production packaging', () => {
  const lock = JSON.parse(fs.readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8'));
  assert.equal(typeof pkg.dependencies?.semver, 'string', 'desktop-capabilities needs semver in the packaged runtime');
  assert.equal(pkg.devDependencies?.semver, undefined, 'semver must stay in dependencies rather than devDependencies');
  assert.equal(lock.packages[''].dependencies.semver, pkg.dependencies.semver);
  const semverPkg = lock.packages['node_modules/semver'];
  assert.ok(semverPkg, 'a developer-only node_modules/semver must not mask a missing lock entry');
  assert.notEqual(semverPkg.dev, true);
  assert.equal(typeof semverPkg.integrity, 'string');
});

test('account startup WebSocket dependency is locked for production packaging', () => {
  const lock = JSON.parse(fs.readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8'));
  assert.equal(typeof pkg.dependencies?.ws, 'string', 'account-backend needs ws in the packaged runtime');
  assert.equal(lock.packages[''].dependencies.ws, pkg.dependencies.ws);
  const websocket = lock.packages['node_modules/ws'];
  assert.ok(websocket, 'a developer-only node_modules/ws must not mask a missing lock entry');
  assert.notEqual(websocket.dev, true);
  assert.equal(typeof websocket.integrity, 'string');
});

test('DSH YAML sync dependency is locked for production packaging', () => {
  const lock = JSON.parse(fs.readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8'));
  assert.equal(typeof pkg.dependencies?.yaml, 'string', 'dsh-sync needs yaml in the packaged runtime');
  assert.equal(lock.packages[''].dependencies.yaml, pkg.dependencies.yaml);
  const yamlPkg = lock.packages['node_modules/yaml'];
  assert.ok(yamlPkg, 'a developer-only node_modules/yaml must not mask a missing lock entry');
  assert.notEqual(yamlPkg.dev, true);
  assert.equal(typeof yamlPkg.integrity, 'string');
});

test('manifest keeps the packaging contract after-pack depends on', () => {
  const build = pkg.build;
  assert.equal(typeof build, 'object', 'build block is missing');
  assert.equal(build.appId, 'ai.deepseek.harness.gui');
  assert.equal(build.afterPack, './scripts/after-pack.js');
  assert.equal(build.electronDist, 'node_modules/electron/dist');
  assert.equal(build.extraMetadata?.main, 'src/main/index.js');
  assert.equal(Array.isArray(build.files), true);
  assert.equal(pkg.devDependencies?.electron, '44.11.5');
  for (const unpack of [
    'src/main/wisle-desktop-host.mjs',
    'src/shared/dsh-install-anchor.js',
    'node_modules/node-pty/prebuilds/${platform}-${arch}/**/*',
    'src/main/dshd-daemon-runner.mjs',
    'src/main/dshd-daemon-hooks.mjs',
    'src/shared/dshd-host-rpc-spec.js',
    'src/shared/dshd-host-tunnel.js',
    'src/shared/dshd-account-callback.js',
    'src/shared/dshd-workspace-image.js',
    'src/shared/dshd-mux-sse.js',
    'src/main/pet-growth.js',
    'src/main/pet-growth-scan-worker.js',
    'src/main/marketplace-registry-io.js',
    'src/shared/vendor-module-loader.js',
    'src/renderer/whale-ui/host.cjs',
    'src/renderer/whale-ui/host-validator.cjs',
  ]) {
    assert.equal(
      build.asarUnpack?.includes(unpack),
      true,
      `build.asarUnpack lost ${unpack}`,
    );
  }
  assert.equal(build.publish?.[0]?.owner, 'ChisaAlter');
  assert.equal(build.publish?.[0]?.repo, 'Wisle');
});

test('rounded-window motion bridge is a production dependency unpacked in both packages', () => {
  const lock = JSON.parse(fs.readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8'));
  assert.equal(pkg.dependencies.koffi, '3.3.8');
  assert.equal(lock.packages[''].dependencies.koffi, pkg.dependencies.koffi);
  assert.notEqual(lock.packages['node_modules/koffi'].dev, true);
  assert.ok(lock.packages['node_modules/@koromix/koffi-win32-x64']);
  for (const pattern of ['node_modules/koffi/**/*', 'node_modules/@koromix/koffi-*/**/*']) {
    assert.ok(pkg.build.asarUnpack.includes(pattern));
    assert.ok(fs.readFileSync(path.join(ROOT, 'electron-builder.launcher.yml'), 'utf8').includes(pattern));
  }
});

test('pet assets omit dormant backups and keep active fallbacks', () => {
  for (const removed of [
    'src/renderer/pet-live2d/avatar/model_hd.onnx',
    'src/renderer/pet-live2d/avatar/character_hd.png',
    'src/renderer/pet-live2d/rig/backup-v1',
    'src/renderer/pet-live2d/rig/master-v1.png',
  ]) {
    assert.equal(
      fs.existsSync(path.join(ROOT, removed)),
      false,
      `dormant pet asset must stay removed: ${removed}`,
    );
  }
  const rigDir = path.join(ROOT, 'src/renderer/pet-live2d/rig');
  const shellVariants = fs.readdirSync(rigDir).filter((name) => /^shell-.*\.png$/.test(name));
  assert.deepEqual(shellVariants, [], 'dormant shell-*.png variants must stay removed');
  for (const activeAvatar of [
    'src/renderer/pet-live2d/avatar/model.onnx',
    'src/renderer/pet-live2d/avatar/character.png',
  ]) {
    assert.ok(fs.existsSync(path.join(ROOT, activeAvatar)), `missing active pet avatar asset: ${activeAvatar}`);
  }
  const rig = JSON.parse(fs.readFileSync(path.join(rigDir, 'manifest.json'), 'utf8'));
  assert.equal(rig.master, undefined, 'the packaged rig manifest must not point to a removed source master');
  const activeRigFiles = [rig.body.file, rig.tail.file,
    ...Object.values(rig.shells).map((entry) => entry.file)];
  assert.deepEqual([...new Set(activeRigFiles)].sort(), ['shell.png', 'tail.png']);
  for (const file of activeRigFiles) {
    assert.ok(fs.existsSync(path.join(rigDir, file)));
  }
});

test('manifest packages the built-in dsh-remote vendor tree', () => {
  // scripts/after-pack.js asserts resources/vendor/dsh-remote at package time;
  // without this filter the built-in SSH remote workspace is missing from the
  // installer even though the assertion still runs.
  const vendorFilter = pkg.build?.extraResources
    ?.find((entry) => entry.from === 'vendor' && entry.to === 'vendor')
    ?.filter;
  assert.equal(Array.isArray(vendorFilter), true, 'vendor extraResources entry is missing');
  for (const pattern of [
    'dsh-usage-panel/**',
    'dsh-im/**',
    'dsh-engineering-policy/**',
    '!dsh-engineering-policy/tests/**',
    '!dsh-engineering-policy/**/*.test.*',
    'dsh-whale/**',
    'dsh-whale/assets/**',
    '!dsh-whale/src/client/**',
    '!dsh-whale/**/*.test.*',
    'dsh-remote/**',
    'dsh-task-control/**',
    'dsh-platform-session/**',
    'dsh-shared/**',
    '!dsh-shared/**/*.test.*',
  ]) {
    assert.equal(vendorFilter.includes(pattern), true, `vendor filter lost ${pattern}`);
  }
  assert.equal(pkg.dependencies?.['dsh-shared'], undefined, 'dsh-shared must not be in production dependencies (already shipped via extraResources)');
  assert.equal(pkg.devDependencies?.['dsh-shared'], 'file:vendor/dsh-shared', 'dsh-shared should stay in devDependencies for local tests');
  assert.equal(vendorFilter.includes('dshbot/**'), false, 'retired bots runtime must not be packaged');
  assert.equal(vendorFilter.includes('dsh-project/**'), false, 'retired project runtime must not be packaged');
  const remoteRuntime = pkg.build.extraResources.find((entry) => entry.to === 'vendor/dshd-remote/node_modules');
  assert.equal(remoteRuntime?.from, 'vendor/chisacode-remote/.tmp/desktop-runtime/node_modules');
});

test('manifest keeps the NSIS installer branding contract', () => {
  const nsis = pkg.build?.nsis;
  assert.equal(nsis?.oneClick, false);
  assert.equal(nsis?.allowToChangeInstallationDirectory, true);
  assert.equal(nsis?.artifactName, 'Wisle-Setup-${version}.${ext}');
  assert.equal(nsis?.include, 'build/installer.nsh');
  assert.deepEqual(nsis?.installerLanguages, ['zh_CN', 'en_US']);
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
});

test('ACP resource filter includes the runtime but excludes independent-repository state', () => {
  const { FileMatcher } = require('app-builder-lib/out/fileMatcher');
  const resource = pkg.build.extraResources.find(entry => entry.to === 'dsh-acp');
  assert.equal(resource.from, 'dsh-acp');
  const source = path.join(ROOT, resource.from);
  const filter = new FileMatcher(source, path.join(ROOT, 'dist', 'resources', 'dsh-acp'), value => value, resource.filter).createFilter();
  const file = { isDirectory: () => false, isFile: () => true, isSymbolicLink: () => false };
  for (const name of ['package.json', 'cordis.patch.yml', 'LICENSE', 'THIRD_PARTY_NOTICES.md', 'lib/index.js', 'lib/vendor/agent-runtime.cjs', 'lib/vendor/mcp-bridge.cjs', 'client/client.js']) {
    assert.equal(filter(path.join(source, name), file), true, `missing ACP resource: ${name}`);
  }
  for (const name of ['.git/config', '.env', 'node_modules/private/config.json', 'tests/plugin.test.mjs', 'tools/runtime-build/upstream/package.json']) {
    assert.equal(filter(path.join(source, name), file), false, `private/build-only resource: ${name}`);
  }
});

test('the desktop ships the viewer and whale image once while retaining the mobile entry', () => {
  const files = pkg.build.files;
  assert.ok(files.includes('mobile/web/**/*'));
  assert.ok(files.includes('src/**/*'));
  assert.ok(files.includes('assets/whale-head.png'));
  assert.ok(files.includes('!mobile/web/whale-ui/**'));
  assert.ok(files.includes('!mobile/web/assets/whale-head.png'));
});

test('launcher package and main app exclude non-shipped renderer/native surfaces', () => {
  const { parse: parseYaml } = require('yaml');
  const launcherConfig = parseYaml(fs.readFileSync(path.join(ROOT, 'electron-builder.launcher.yml'), 'utf8'));
  const launcherFiles = launcherConfig?.files;
  assert.equal(Array.isArray(launcherFiles), true, 'launcher files filter is missing');
  for (const pattern of [
    '!src/native/**',
    '!src/whale-ui/**',
    '!src/renderer/whale-ui/**',
    '!src/renderer/pet-live2d/**',
    '!src/renderer/pet/**',
    '!node_modules/node-pty/**',
    '!node_modules/dsh-shared/**',
  ]) {
    assert.equal(launcherFiles.includes(pattern), true, `launcher config missing exclusion: ${pattern}`);
  }
  assert.equal(pkg.build?.files?.includes('!node_modules/dsh-shared/**'), true, 'main manifest missing !node_modules/dsh-shared/**');
  const launcherVendor = launcherConfig?.extraResources?.find((entry) => entry.from === 'vendor' && entry.to === 'vendor');
  assert.equal(Array.isArray(launcherVendor?.filter), true, 'launcher extraResources missing vendor/dsh-shared entry');
  assert.equal(launcherVendor.filter.includes('dsh-shared/**'), true, 'launcher vendor filter lost dsh-shared/**');
  assert.equal(launcherVendor.filter.includes('!dsh-shared/**/*.test.*'), true, 'launcher vendor filter lost !dsh-shared/**/*.test.*');
  assert.equal(launcherConfig?.asarUnpack?.includes('src/shared/vendor-module-loader.js'), true, 'launcher config missing src/shared/vendor-module-loader.js in asarUnpack');
  for (const retired of [
    'src/main/welcome-window.js',
    'src/preload/welcome.js',
    'src/main/smoke/welcome-presentation.js',
    'src/renderer/welcome',
    'src/renderer/welcome.html',
    'src/renderer/welcome-layout.css',
    'src/renderer/assets/welcome-brand.svg',
    'src/renderer/assets/window-material.css',
    'src/renderer/welcome-renderer.child.cjs',
  ]) {
    assert.equal(
      fs.existsSync(path.join(ROOT, retired)),
      false,
      `retired welcome window surface asset must stay removed from packaged builds: ${retired}`,
    );
  }
});

test('source-only desktop QA suites stay outside src/main and excluded from app.asar', () => {
  const { FileMatcher } = require('app-builder-lib/out/fileMatcher');
  const filter = new FileMatcher(ROOT, path.join(ROOT, 'dist', 'app'), (value) => value, pkg.build.files).createFilter();
  const file = { isDirectory: () => false, isFile: () => true, isSymbolicLink: () => false };
  for (const qaFile of [
    'tools/desktop-qa/core/index.js',
    'tools/desktop-qa/suites/release-ui/index.js',
    'tools/desktop-qa/suites/appendix-a/index.js',
    'tools/desktop-qa/suites/composer-official/index.js',
    'tools/desktop-qa/suites/remote-gate/index.js',
    'tools/desktop-qa/suites/shell-p0/index.js',
  ]) {
    assert.equal(filter(path.join(ROOT, qaFile), file), false, `build.files must exclude ${qaFile}`);
  }
  for (const legacy of [
    'release-ui-walk.js',
    'release-ui-models-walk.js',
    'release-ui-page-helpers.js',
    'release-ui-page-globals.d.ts',
    'release-ui-window-controls.js',
    'appendix-a-qa.js',
    'composer-official-qa.js',
    'remote-gate-qa.js',
    'shell-p0-qa.js',
  ]) {
    assert.equal(fs.existsSync(path.join(ROOT, 'src', 'main', legacy)), false, `src/main/${legacy} must stay extracted`);
  }
  const afterPack = fs.readFileSync(path.join(ROOT, 'scripts', 'after-pack.js'), 'utf8');
  assert.match(afterPack, /assertAppAsarExcludesSourceQa/);
});
