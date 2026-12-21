import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';

const root = path.resolve(import.meta.dirname, '..');

function readYaml(relPath) {
  return parse(fs.readFileSync(path.join(root, relPath), 'utf8'));
}

function getSetupWhaleStep(wf, jobName) {
  return (wf.jobs?.[jobName]?.steps || []).find((step) => step.uses === './.github/actions/setup-whale');
}

test('setup-whale composite action enforces release isolation, out-of-workspace paths and lockfile keys', () => {
  const action = readYaml('.github/actions/setup-whale/action.yml');
  const steps = action.runs?.steps ?? [];
  const cacheSteps = steps.filter((step) => String(step.uses || '').startsWith('actions/cache@'));
  assert.equal(cacheSteps.length, 5);

  const stagesCache = cacheSteps.find((step) => step.name === 'Cache deepseek-harness stage artifacts');
  assert.ok(stagesCache, 'dsh-stages cache step must exist');
  assert.match(stagesCache.if, /inputs\.is-release\s*!=\s*'true'/);
  assert.match(stagesCache.if, /inputs\.cache-harness-stages\s*==\s*'true'/);

  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const packagedPatterns = [...(pkg.build?.files ?? []), ...(pkg.build?.extraResources ?? [])]
    .map((entry) => (typeof entry === 'string' ? entry : entry?.from || ''))
    .filter(Boolean);

  for (const step of cacheSteps) {
    const key = String(step.with?.key || '');
    assert.match(key, /\$\{\{\s*runner\.os\s*\}\}/, `${step.name} key must include runner.os`);
    assert.match(key, /\$\{\{\s*runner\.arch\s*\}\}/, `${step.name} key must include runner.arch`);
    assert.match(key, /hashFiles\(/, `${step.name} key must include hashFiles(...)`);

    const paths = String(step.with?.path || '').trim().split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    for (const cachePath of paths) {
      if (!cachePath.replace(/^!/, '').startsWith('vendor/deepseek-harness/')) {
        const outsideWorkspace = cachePath.startsWith('${{ runner.temp }}/../');
        if (!outsideWorkspace) {
          assert.equal(cachePath, 'build/office-runtime-cache');
          assert.equal(
            packagedPatterns.some((pattern) => pattern === 'build/office-runtime-cache' || pattern.startsWith('build/office-runtime-cache/')),
            false,
            `${cachePath} must not be matched by electron-builder packaging patterns`,
          );
        }
      }
    }
  }

  const envStep = steps.find((step) => step.name === 'Configure cache environment and PR build scope');
  assert.ok(envStep, 'Configure cache environment step must exist');
  const envRun = String(envStep.run || '');
  assert.match(envRun, /DSH_CLIENT_COMMIT_HASH/);
  assert.match(envRun, /isPr && !harnessChanged && !isRelease/);
});

test('Harness stage restores include vendor/im/*/lib and apps/cli/docs and cannot overwrite the checked-in sidebar or native sources', () => {
  const action = readYaml('.github/actions/setup-whale/action.yml');
  const { path: paths, key, 'restore-keys': restoreKeys } = action.runs.steps
    .find((step) => step.name === 'Cache deepseek-harness stage artifacts').with;
  const vendor = 'vendor/deepseek-harness';
  const sidebar = `${vendor}/packages/client/ui-codex-sidebar/lib`;
  const patterns = paths.trim().split(/\r?\n/);
  assert.ok(patterns.indexOf(`!${sidebar}`) > patterns.indexOf(`${vendor}/packages/*/*/lib`));
  assert.ok(patterns.includes(`${vendor}/vendor/im/*/lib`), 'dsh-stages cache must include vendor/im/*/lib (P1-2)');
  assert.ok(patterns.includes(`${vendor}/apps/cli/docs`), 'dsh-stages cache must include apps/cli/docs (P1-2)');
  const native = patterns.filter((pattern) => pattern.startsWith(`${vendor}/native/system/packages`));
  assert.deepEqual(native, [`${vendor}/native/system/packages/*/bin`, `${vendor}/native/system/packages/*/lib`]);
  assert.ok(key.includes(`'${sidebar}/**'`));
  assert.ok(key.includes(`'${vendor}/vendor/**/src/**'`));
  assert.doesNotMatch(`${key}\n${restoreKeys}`, /dsh-stages-v[12]-/);
});

test('5-workflow CI architecture wires setup-whale, isolates clean source jobs, and marks release builds with is-release true', () => {
  assert.equal(fs.existsSync(path.join(root, '.github/workflows/test.yml')), false, 'legacy test.yml must be deleted');

  const coreWf = readYaml('.github/workflows/ci-core.yml');
  const androidSteps = coreWf.jobs.android?.steps || [];
  const androidNodeStep = androidSteps.find((step) => String(step.uses || '').startsWith('actions/setup-node@'));
  const androidJavaStep = androidSteps.find((step) => String(step.uses || '').startsWith('actions/setup-java@'));
  assert.equal(androidNodeStep?.with?.cache, 'npm', 'ci-core.yml job android must enable npm cache');
  assert.equal(androidJavaStep?.with?.cache, 'gradle', 'ci-core.yml job android must enable gradle cache');

  for (const jobName of ['tools', 'build-harness', 'harness-source', 'harness-built', 'harness-assembly', 'web']) {
    const setupStep = getSetupWhaleStep(coreWf, jobName);
    assert.ok(setupStep, `ci-core.yml job ${jobName} must use ./.github/actions/setup-whale`);
    assert.equal(setupStep.with?.['is-release'], 'false', `ci-core.yml job ${jobName} must set is-release false`);
    assert.equal(setupStep.with?.['harness-changed'], '${{ needs.plan.outputs.harness_changed }}', `ci-core.yml job ${jobName} must wire plan harness_changed`);
    const expectedStages = jobName === 'build-harness' ? 'true' : 'false';
    assert.equal(setupStep.with?.['cache-harness-stages'], expectedStages, `ci-core.yml job ${jobName} cache-harness-stages mismatch`);
  }
  assert.equal(getSetupWhaleStep(coreWf, 'tools')?.with?.['cache-electron'], 'true', 'ci-core.yml job tools must cache Electron binary');

  const winWf = readYaml('.github/workflows/ci-windows.yml');
  for (const jobName of ['windows-tools-contracts', 'windows-build', 'windows-harness', 'windows-desktop']) {
    const setupStep = getSetupWhaleStep(winWf, jobName);
    assert.ok(setupStep, `ci-windows.yml job ${jobName} must use ./.github/actions/setup-whale`);
    assert.equal(setupStep.with?.['is-release'], 'false', `ci-windows.yml job ${jobName} must set is-release false`);
  }
  const winBuildSetup = getSetupWhaleStep(winWf, 'windows-build');
  assert.equal(winBuildSetup.with['cache-harness'], 'true');
  assert.equal(winBuildSetup.with['cache-harness-stages'], 'true');
  assert.equal(winBuildSetup.with['harness-changed'], '${{ needs.plan.outputs.harness_changed }}');

  const winHarnessSetup = getSetupWhaleStep(winWf, 'windows-harness');
  assert.equal(winHarnessSetup.with['cache-harness'], 'true');
  assert.equal(winHarnessSetup.with['cache-harness-stages'], 'false');
  assert.equal(winHarnessSetup.with['cache-electron'], 'false');
  assert.equal(winHarnessSetup.with['cache-office'], 'false');
  assert.equal(winHarnessSetup.with['harness-changed'], '${{ needs.plan.outputs.harness_changed }}');

  const winDesktopSetup = getSetupWhaleStep(winWf, 'windows-desktop');
  assert.equal(winDesktopSetup.with['cache-electron'], 'true');
  assert.equal(winDesktopSetup.with['cache-harness'], 'true');
  assert.equal(winDesktopSetup.with['cache-harness-stages'], 'false');
  assert.equal(winDesktopSetup.with['cache-office'], '${{ needs.plan.outputs.run_windows_packaging }}');

  const nightlyWf = readYaml('.github/workflows/ci-nightly.yml');
  for (const jobName of ['linux-build', 'windows-build', 'macos-desktop']) {
    const setupStep = getSetupWhaleStep(nightlyWf, jobName);
    assert.ok(setupStep, `ci-nightly.yml job ${jobName} must use ./.github/actions/setup-whale`);
    assert.equal(setupStep.with['cache-harness-stages'], 'true');
    assert.equal(setupStep.with['is-release'], 'false');
  }
  for (const jobName of ['linux-harness-source', 'linux-harness-built', 'harness-assembly', 'windows-harness', 'linux-desktop', 'windows-packaging-smoke']) {
    const setupStep = getSetupWhaleStep(nightlyWf, jobName);
    assert.ok(setupStep, `ci-nightly.yml job ${jobName} must use ./.github/actions/setup-whale`);
    assert.equal(setupStep.with['cache-harness-stages'], 'false');
    assert.equal(setupStep.with['is-release'], 'false');
  }

  const buildRelWf = readYaml('.github/workflows/build-release.yml');
  for (const jobName of ['windows-release', 'macos-release']) {
    const setupStep = getSetupWhaleStep(buildRelWf, jobName);
    assert.ok(setupStep, `build-release.yml job ${jobName} must use ./.github/actions/setup-whale`);
    assert.equal(setupStep.with['is-release'], 'true', `build-release.yml job ${jobName} must set is-release true`);
    assert.equal(setupStep.with['cache-harness-stages'], 'false', `build-release.yml job ${jobName} must disable stage cache restoration`);
  }

  const flakyWf = readYaml('.github/workflows/flaky.yml');
  const flakySetup = getSetupWhaleStep(flakyWf, 'repeated-tests');
  assert.ok(flakySetup, 'flaky.yml must use ./.github/actions/setup-whale');

  const macDiagWf = readYaml('.github/workflows/release-macos-diagnostic.yml');
  const macDiagSetup = getSetupWhaleStep(macDiagWf, 'packaged-chrome');
  assert.ok(macDiagSetup, 'release-macos-diagnostic.yml must use ./.github/actions/setup-whale');
  assert.equal(macDiagSetup.with['is-release'], 'true');
});
