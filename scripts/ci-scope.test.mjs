import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse as load } from 'yaml'
import * as ciScope from './ci-scope.mjs'

const WORKFLOWS_DIR = new URL('../.github/workflows/', import.meta.url)

function readWorkflowRaw(name) {
  return readFileSync(new URL(name, WORKFLOWS_DIR), 'utf8')
}

function readWorkflow(name) {
  return load(readWorkflowRaw(name))
}

function assertActiveStep(step, expectedIf = undefined) {
  assert.ok(step, 'expected workflow step to exist')
  assert.equal(step.if, expectedIf, `unexpected step.if on: ${step.run || step.uses}`)
  assert.ok(!step['continue-on-error'], `step must stay blocking: ${step.run || step.uses}`)
}

function splitLogicalShellCommands(run) {
  return String(run || '')
    .replace(/[`\\]\r?\n\s*/g, ' ')
    .split(/\r?\n/)
    .map(line => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
}

function normalizeNeeds(needs) {
  if (!needs) return []
  return Array.isArray(needs) ? needs : [needs]
}

test('RF-6: legacy test.yml is deleted and zero stale test.yml references remain in workflows, zizmor, or docs', () => {
  assert.equal(existsSync(new URL('../.github/workflows/test.yml', import.meta.url)), false, '.github/workflows/test.yml must be physically deleted')

  const requiredWorkflows = [
    'ci-core.yml',
    'ci-windows.yml',
    'ci-nightly.yml',
    'build-release.yml',
    'release.yml',
    'release-macos-diagnostic.yml',
    'cnb-mirror.yml',
    'flaky.yml',
    'desktop-performance.yml',
    'release-android.yml',
  ]
  for (const name of requiredWorkflows) {
    assert.equal(existsSync(new URL(name, WORKFLOWS_DIR)), true, `missing expected workflow .github/workflows/${name}`)
  }

  const workflowFiles = readdirSync(WORKFLOWS_DIR).filter(f => f.endsWith('.yml') || f.endsWith('.yaml')).sort()
  const staleTestYmlRe = /(?:^|[^a-zA-Z0-9_-])test\.yml\b/
  for (const file of workflowFiles) {
    const raw = readWorkflowRaw(file)
    assert.equal(staleTestYmlRe.test(raw), false, `stale test.yml reference found in .github/workflows/${file}`)
  }
  for (const relPath of ['../.github/zizmor.yml', '../CODE_SIGNING_POLICY.md', '../CONTRIBUTING.md', '../CONTRIBUTING.en.md']) {
    const raw = readFileSync(new URL(relPath, import.meta.url), 'utf8')
    assert.equal(staleTestYmlRe.test(raw), false, `stale test.yml reference found in ${relPath}`)
  }
})

test('ci-core.yml implements Linux planning, tools/workflow-lint, Build-Once-Test-Many, clean source shards, web, android, and Core Gate', () => {
  const wf = readWorkflow('ci-core.yml')
  assert.ok(Object.hasOwn(wf.on, 'pull_request'), 'ci-core.yml must run on pull_request')
  assert.ok(Object.hasOwn(wf.on, 'merge_group'), 'ci-core.yml must run on merge_group')
  assert.deepEqual(wf.on.push?.branches, ['main'])
  assert.equal(wf.on.pull_request?.paths, undefined, 'ci-core.yml must not top-level path-filter required PR checks')
  assert.equal(wf.on.push?.paths, undefined, 'ci-core.yml must not top-level path-filter main checks')

  const expectedJobIds = [
    'plan',
    'tools',
    'workflow-lint',
    'build-harness',
    'harness-source',
    'harness-built',
    'harness-assembly',
    'web',
    'linux-unit',
    'android',
    'core-gate',
  ]
  assert.deepEqual([...Object.keys(wf.jobs)].sort(), [...expectedJobIds].sort())

  // Plan job
  const planJob = wf.jobs.plan
  assert.equal(planJob['runs-on'], 'ubuntu-latest')
  const planStep = planJob.steps.find(s => s.id === 'plan')
  assertActiveStep(planStep)
  assert.equal(planStep.run, 'node scripts/ci-scope.mjs --plan')
  assert.equal(planStep.env?.CI_PLATFORM, 'linux')
  assert.equal(planStep.env?.CI_PLAN_OUT, 'work/ci-plan.json')
  assert.ok(planJob.steps.some(s => s.run === 'node scripts/verify-md-links.mjs'))
  assert.ok(planJob.steps.some(s => s.run === 'node scripts/check-regression-guards.mjs'))

  const expectedPlanOutputs = [
    'plan_version',
    'event_intent',
    'platform',
    'plan_digest',
    'fallback_full',
    'fallback_reasons',
    'release_authorized',
    'harness_changed',
    'run_tools',
    'run_workflow_lint',
    'run_build_harness',
    'run_harness_source',
    'run_harness_built',
    'run_assembly_verify',
    'run_web',
    'run_linux_unit',
    'run_android',
    'linux_source_shards',
    'linux_built_shards',
    'required_jobs',
    'allowed_skipped_jobs',
  ]
  for (const key of expectedPlanOutputs) {
    assert.equal(planJob.outputs[key], `\${{ steps.plan.outputs.${key} }}`, `ci-core.yml plan missing output ${key}`)
  }

  // Tools job (Linux primary + Electron/Xvfb prereqs for verify-preview-permissions.test.mjs + prepare:whale-ui before typecheck:whale-ui per P0-3)
  const tools = wf.jobs.tools
  assert.equal(tools['runs-on'], 'ubuntu-latest')
  assert.equal(tools.needs, 'plan')
  assert.equal(tools.if, "needs.plan.outputs.run_tools == 'true'")
  const toolsSetup = tools.steps.find(s => s.uses === './.github/actions/setup-whale')
  assert.equal(toolsSetup?.with?.['cache-electron'], 'true', 'ci-core.yml#tools must cache Electron binary for test:tools')
  const toolsCmds = tools.steps.flatMap(s => splitLogicalShellCommands(s.run))
  for (const requiredCmd of [
    'npm ci --ignore-scripts',
    'node node_modules/electron/install.js',
    'npm run lint',
    'npm run docs:check',
    'npm run check:guards',
    'npm run check:vendor',
    'npm run check:generated',
    'npm run check:unused',
    'sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0',
    'xvfb-run --auto-servernum --server-args="-screen 0 1280x1024x24 -noreset" npm run test:tools',
    'npm run check:mutation',
    'npm run typecheck',
    'npm run prepare:whale-ui',
    'npm run typecheck:whale-ui',
  ]) {
    assert.ok(toolsCmds.includes(requiredCmd), `ci-core.yml#tools missing ${requiredCmd}`)
  }
  assert.ok(
    toolsCmds.indexOf('npm ci --ignore-scripts') < toolsCmds.indexOf('node node_modules/electron/install.js'),
    'ci-core.yml#tools must install Electron after npm ci --ignore-scripts',
  )
  assert.ok(
    toolsCmds.indexOf('sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0') <
      toolsCmds.indexOf('xvfb-run --auto-servernum --server-args="-screen 0 1280x1024x24 -noreset" npm run test:tools'),
    'ci-core.yml#tools must enable unprivileged userns before running xvfb-run test:tools',
  )
  assert.ok(
    toolsCmds.indexOf('npm run prepare:whale-ui') < toolsCmds.indexOf('npm run typecheck:whale-ui'),
    'ci-core.yml#tools must run prepare:whale-ui before typecheck:whale-ui (P0-3)',
  )

  // Workflow lint job
  const lintJob = wf.jobs['workflow-lint']
  assert.equal(lintJob['runs-on'], 'ubuntu-latest')
  assert.equal(lintJob.needs, 'plan')
  assert.equal(lintJob.if, "needs.plan.outputs.run_workflow_lint == 'true'")
  assert.deepEqual(lintJob.permissions, { contents: 'read' })
  assert.ok(lintJob.steps.some(s => String(s.uses || '').startsWith('zizmorcore/zizmor-action@')))
  assert.ok(lintJob.steps.some(s => String(s.uses || '').startsWith('raven-actions/actionlint@')))

  // Build Once, Test Many: single build-harness job + ci-build-bundle.mjs pack/unpack
  const buildJob = wf.jobs['build-harness']
  assert.equal(buildJob.needs, 'plan')
  assert.equal(buildJob.if, "needs.plan.outputs.run_build_harness == 'true'")
  const buildCmds = buildJob.steps.flatMap(s => splitLogicalShellCommands(s.run))
  assert.ok(buildCmds.includes('npm run setup:harness'))
  assert.ok(buildCmds.includes('npm run prepare:whale-ui'))
  assert.ok(buildCmds.indexOf('npm run setup:harness') < buildCmds.indexOf('npm run prepare:whale-ui'))
  assert.ok(
    buildCmds.includes('node scripts/ci-build-bundle.mjs pack --flavor linux --out-dir work/build-bundle --name harness-build-linux'),
    'ci-core.yml#build-harness must pack via scripts/ci-build-bundle.mjs',
  )
  const buildUpload = buildJob.steps.find(s => s.with?.name === 'harness-build-linux')
  assert.ok(buildUpload && buildUpload.with?.['if-no-files-found'] === 'error')
  assert.match(buildUpload.with.path, /work\/build-bundle\/harness-build-linux\.tar\.gz/)
  assert.match(buildUpload.with.path, /work\/build-bundle\/harness-build-linux\.sha256\.json/)
  assert.equal(buildUpload.with.overwrite, true)

  // Clean source harness shards (I-11: zero build-harness dependency, zero setup:harness, zero stage cache)
  const sourceJob = wf.jobs['harness-source']
  assert.deepEqual(normalizeNeeds(sourceJob.needs), ['plan'])
  assert.equal(sourceJob.if, "needs.plan.outputs.run_harness_source == 'true'")
  assert.equal(sourceJob.strategy?.matrix?.shard, '${{ fromJSON(needs.plan.outputs.linux_source_shards) }}')
  assert.equal(sourceJob.strategy?.['fail-fast'], false)
  assert.equal(
    sourceJob.steps.some(s => String(s.run || '').includes('setup:harness')),
    false,
    'harness-source must not run setup:harness (I-11)',
  )
  const sourceShardStep = sourceJob.steps.find(s => String(s.run || '').trim() === 'node scripts/ci-scope.mjs --run-harness-shard')
  assertActiveStep(sourceShardStep)
  assert.equal(sourceShardStep.env?.CI_SHARD_ID, '${{ matrix.shard.id }}')

  // Built harness shards (reuse harness-build-linux via ci-build-bundle.mjs without re-running setup:harness)
  const builtJob = wf.jobs['harness-built']
  assert.deepEqual(normalizeNeeds(builtJob.needs), ['plan', 'build-harness'])
  assert.equal(builtJob.if, "needs.plan.outputs.run_harness_built == 'true'")
  assert.equal(builtJob.strategy?.matrix?.shard, '${{ fromJSON(needs.plan.outputs.linux_built_shards) }}')
  assert.equal(builtJob.steps.some(s => String(s.run || '').includes('setup:harness')), false)
  assert.ok(builtJob.steps.some(s => String(s.run || '').includes('--name harness-build-linux')))
  assert.ok(
    builtJob.steps.some(s => String(s.run || '').includes('node scripts/ci-build-bundle.mjs unpack --flavor linux --out-dir work/build-bundle --name harness-build-linux')),
    'ci-core.yml#harness-built must unpack via scripts/ci-build-bundle.mjs',
  )
  assert.ok(builtJob.steps.some(s => String(s.run || '').trim() === 'node scripts/ci-scope.mjs --run-harness-shard'))

  // Harness assembly contracts (P0-4 + I-06)
  const assemblyJob = wf.jobs['harness-assembly']
  assert.deepEqual(normalizeNeeds(assemblyJob.needs), ['plan', 'build-harness'])
  assert.equal(assemblyJob.if, "needs.plan.outputs.run_assembly_verify == 'true'")
  const assemblyCmds = assemblyJob.steps.flatMap(s => splitLogicalShellCommands(s.run))
  assert.ok(
    assemblyCmds.includes('node scripts/ci-build-bundle.mjs unpack --flavor linux --out-dir work/build-bundle --name harness-build-linux'),
    'ci-core.yml#harness-assembly must unpack via scripts/ci-build-bundle.mjs',
  )
  assert.ok(assemblyCmds.includes('node node_modules/pnpm/bin/pnpm.mjs --dir vendor/deepseek-harness run verify-client-catalog'))
  assert.ok(assemblyCmds.includes('node node_modules/pnpm/bin/pnpm.mjs --dir vendor/deepseek-harness exec vitest run --config vitest.snapshot.config.ts snapshots/session/headless.snapshot.ts -t "replays malformed-tool-call-retry"'))
  assert.ok(assemblyCmds.includes('node scripts/ci-scope.mjs --run-assembly-contracts'))
  assert.equal(assemblyJob.steps.some(s => String(s.run || '').includes('setup:harness')), false)

  // Web E2E lane (reuses harness-build-linux via ci-build-bundle.mjs, CSS gate before Playwright install)
  const webJob = wf.jobs.web
  assert.deepEqual(normalizeNeeds(webJob.needs), ['plan', 'build-harness'])
  assert.equal(webJob.if, "needs.plan.outputs.run_web == 'true'")
  assert.equal(webJob.steps.some(s => String(s.run || '').includes('setup:harness')), false)
  assert.ok(
    webJob.steps.some(s => String(s.run || '').includes('node scripts/ci-build-bundle.mjs unpack --flavor linux --out-dir work/build-bundle --name harness-build-linux')),
    'ci-core.yml#web must unpack via scripts/ci-build-bundle.mjs',
  )
  const webRuns = webJob.steps.map(s => String(s.run || '').trim())
  const cornerIdx = webRuns.indexOf('node node_modules/pnpm/bin/pnpm.mjs --dir vendor/deepseek-harness exec vitest run packages/client/ui-theme/tests/corner-shape-styles.client.spec.ts')
  const firstPwIdx = webRuns.findIndex(r => r.includes('playwright install'))
  assert.ok(cornerIdx >= 0 && firstPwIdx > cornerIdx, 'web must run corner-shape stylesheet contract before Playwright install')
  const webE2eStep = webJob.steps.find(s => String(s.run || '').includes('vitest.web.config.ts'))
  assertActiveStep(webE2eStep)
  assert.match(webE2eStep.run, /apps\/web\/tests\/phone-navigation\.e2e\.ts/)
  assert.match(webE2eStep.run, /apps\/web\/tests\/titlebar-fit\.e2e\.ts/)
  assert.match(webE2eStep.run, /apps\/web\/tests\/theme-surface-cascade\.e2e\.ts/)
  assert.match(webE2eStep.run, /apps\/web\/tests\/composer-control-targets\.e2e\.ts/)
  const expectedCompositionE2e = [
    'apps/web/tests/caption-drag-dead-zones.e2e.ts',
    'apps/web/tests/approval-resize-geometry.e2e.ts',
    'apps/web/tests/composer-typing-keeps-reading.e2e.ts',
    'apps/web/tests/composer-control-targets.e2e.ts',
    'apps/web/tests/phone-navigation.e2e.ts',
    'apps/web/tests/titlebar-fit.e2e.ts',
    'apps/web/tests/theme-surface-cascade.e2e.ts',
  ]
  assert.deepEqual(
    webE2eStep.run.match(/apps\/web\/tests\/[\w.-]+\.e2e\.ts/g),
    expectedCompositionE2e,
    'Desktop web composition lanes must match the curated E2E file list (including composer-control-targets.e2e.ts)',
  )
  for (const laneFile of expectedCompositionE2e) {
    assert.ok(existsSync(new URL(`../vendor/deepseek-harness/${laneFile}`, import.meta.url)), `missing desktop web E2E file: ${laneFile}`)
  }

  // Linux unit lane (reuses build-harness bundle via ci-build-bundle.mjs)
  const linuxUnitJob = wf.jobs['linux-unit']
  assert.deepEqual(normalizeNeeds(linuxUnitJob.needs), ['plan', 'build-harness'])
  assert.equal(linuxUnitJob.if, "needs.plan.outputs.run_linux_unit == 'true'")
  assert.equal(linuxUnitJob.steps.some(s => String(s.run || '').includes('setup:harness')), false)

  // Android lane (read-only Gradle verification, zero signing secrets)
  const androidJob = wf.jobs.android
  assert.equal(androidJob['runs-on'], 'ubuntu-latest')
  assert.equal(androidJob.needs, 'plan')
  assert.equal(androidJob.if, "needs.plan.outputs.run_android == 'true'")
  assert.deepEqual(androidJob.permissions, { contents: 'read' })
  const androidText = JSON.stringify(androidJob)
  for (const forbidden of ['ANDROID_KEYSTORE_BASE64', 'ANDROID_KEYSTORE_PASSWORD', 'CNB_TOKEN']) {
    assert.equal(androidText.includes(forbidden), false, `ci-core.yml#android must not reference ${forbidden}`)
  }
  assert.ok(androidJob.steps.some(s => String(s.run || '').includes('bash gradlew :protocol:test :app:testDebugUnitTest :app:lintRelease :app:assembleRelease')))

  // Stable Core Gate (I-15)
  const gate = wf.jobs['core-gate']
  assert.equal(gate.name, 'Core Gate')
  assert.equal(gate.if, 'always()')
  assert.deepEqual(
    normalizeNeeds(gate.needs).sort(),
    expectedJobIds.filter(id => id !== 'core-gate').sort(),
    'Core Gate must aggregate every job in ci-core.yml',
  )
  const verifyStep = gate.steps.find(s => String(s.run || '').trim() === 'node scripts/ci-scope.mjs --verify-gate')
  assertActiveStep(verifyStep)
  assert.equal(verifyStep.env?.CI_PLATFORM, 'linux')
  assert.equal(verifyStep.env?.CI_PLAN_PATH, 'work/ci-plan.json')
  assert.equal(verifyStep.env?.RESULTS, '${{ toJSON(needs) }}')
})

test('ci-windows.yml implements independent Windows planning, Windows script contracts, Build-Once, native Harness shards, split unit/QA/packaging jobs, and Windows Gate', () => {
  const wf = readWorkflow('ci-windows.yml')
  assert.ok(Object.hasOwn(wf.on, 'pull_request'))
  assert.ok(Object.hasOwn(wf.on, 'merge_group'))
  assert.deepEqual(wf.on.push?.branches, ['main'])
  assert.equal(wf.on.pull_request?.paths, undefined)

  const expectedJobIds = [
    'plan',
    'windows-tools-contracts',
    'windows-build',
    'windows-harness',
    'windows-unit',
    'windows-electron-qa',
    'windows-packaging',
    'windows-gate',
  ]
  assert.deepEqual([...Object.keys(wf.jobs)].sort(), [...expectedJobIds].sort())

  const planJob = wf.jobs.plan
  assert.equal(planJob['runs-on'], 'ubuntu-latest')
  const planStep = planJob.steps.find(s => s.id === 'plan')
  assertActiveStep(planStep)
  assert.equal(planStep.run, 'node scripts/ci-scope.mjs --plan')
  assert.equal(planStep.env?.CI_PLATFORM, 'windows')
  for (const key of ['run_windows_unit', 'run_windows_electron_qa', 'run_windows_packaging']) {
    assert.equal(planJob.outputs[key], `\${{ steps.plan.outputs.${key} }}`, `ci-windows.yml plan missing output ${key}`)
  }

  // Windows-only + dual-branch script contracts
  const winTools = wf.jobs['windows-tools-contracts']
  assert.equal(winTools['runs-on'], 'windows-latest')
  assert.equal(winTools.if, "needs.plan.outputs.run_windows_tools == 'true'")
  const winToolsRun = winTools.steps.map(s => String(s.run || '')).join('\n')
  for (const scriptTest of [
    'scripts/lib/windows-integrity.test.mjs',
    'scripts/windows-directory-installer.test.mjs',
    'scripts/bundled-pnpm.test.mjs',
    'scripts/measure-package-footprint.test.mjs',
    'scripts/after-pack.test.mjs',
  ]) {
    assert.ok(winToolsRun.includes(scriptTest), `windows-tools-contracts missing ${scriptTest}`)
  }

  // Single Windows build job (CSS gate before npm ci, post-build windows-sandbox-revoke.test.mjs so L196 never skips)
  const winBuild = wf.jobs['windows-build']
  assert.equal(winBuild['runs-on'], 'windows-latest')
  assert.equal(winBuild.if, "needs.plan.outputs.run_windows_build == 'true'")
  const buildSteps = winBuild.steps
  const setupWhaleIdx = buildSteps.findIndex(s => s.uses === './.github/actions/setup-whale')
  const cssInvalidationIdx = buildSteps.findIndex(s => String(s.run || '').trim() === 'node --test src/shared/harness-css-invalidation.test.js')
  const npmCiIdx = buildSteps.findIndex(s => String(s.run || '').trim() === 'npm ci')
  const setupHarnessIdx = buildSteps.findIndex(s => String(s.run || '').trim() === 'npm run setup:harness')
  const freshnessIdx = buildSteps.findIndex(s => String(s.run || '').trim() === 'node scripts/check-harness-client-freshness.mjs')
  const prepareWhaleIdx = buildSteps.findIndex(s => String(s.run || '').trim() === 'npm run prepare:whale-ui')
  const revokeIdx = buildSteps.findIndex(s => String(s.run || '').trim() === 'node --test scripts/windows-sandbox-revoke.test.mjs')
  assert.ok(setupWhaleIdx >= 0 && cssInvalidationIdx > setupWhaleIdx && cssInvalidationIdx < npmCiIdx)
  assert.ok(setupHarnessIdx > npmCiIdx && freshnessIdx > setupHarnessIdx && prepareWhaleIdx > setupHarnessIdx)
  assert.ok(revokeIdx > setupHarnessIdx, 'windows-sandbox-revoke.test.mjs must run post-build so sandbox-windows-acl/lib exists (I-10)')
  assert.ok(
    buildSteps.some(s => String(s.run || '').includes('node scripts/ci-build-bundle.mjs pack --flavor windows --out-dir work/build-bundle --name windows-build-x64')),
    'ci-windows.yml#windows-build must pack via scripts/ci-build-bundle.mjs',
  )
  const winBuildUpload = buildSteps.find(s => s.with?.name === 'windows-build-x64')
  assert.ok(winBuildUpload && winBuildUpload.with?.['if-no-files-found'] === 'error')
  assert.match(winBuildUpload.with.path, /work\/build-bundle\/windows-build-x64\.tar\.gz/)
  assert.match(winBuildUpload.with.path, /work\/build-bundle\/windows-build-x64\.sha256\.json/)
  assert.equal(winBuildUpload.with.overwrite, true)

  // Windows Harness shards (never runs raw packages/client jsdom glob on Windows)
  const winHarness = wf.jobs['windows-harness']
  assert.equal(winHarness['runs-on'], 'windows-latest')
  assert.equal(winHarness.strategy?.matrix?.shard, '${{ fromJSON(needs.plan.outputs.windows_harness_shards) }}')
  assert.equal(winHarness.steps.some(s => String(s.run || '').includes('packages/client')), false, 'ci-windows.yml must never run the raw packages/client jsdom suite on Windows')
  assert.equal(winHarness.steps.some(s => String(s.run || '').includes('setup:harness')), false)
  assert.ok(
    winHarness.steps.some(s => String(s.run || '').includes('node scripts/ci-build-bundle.mjs unpack --flavor windows --out-dir work/build-bundle --name windows-build-x64')),
    'ci-windows.yml#windows-harness must unpack via scripts/ci-build-bundle.mjs',
  )
  assert.ok(winHarness.steps.some(s => String(s.run || '').trim() === 'node scripts/ci-scope.mjs --run-harness-shard'))

  // Split parallel Windows jobs: windows-unit, windows-electron-qa, windows-packaging
  const winUnit = wf.jobs['windows-unit']
  const winQa = wf.jobs['windows-electron-qa']
  const winPkg = wf.jobs['windows-packaging']
  for (const [name, job, expectedIf] of [
    ['windows-unit', winUnit, "needs.plan.outputs.run_windows_unit == 'true'"],
    ['windows-electron-qa', winQa, "needs.plan.outputs.run_windows_electron_qa == 'true'"],
    ['windows-packaging', winPkg, "needs.plan.outputs.run_windows_packaging == 'true'"],
  ]) {
    assert.equal(job['runs-on'], 'windows-latest')
    assert.deepEqual(normalizeNeeds(job.needs), ['plan', 'windows-build'])
    assert.equal(job.if, expectedIf)
    assert.equal(job.steps.some(s => String(s.run || '').includes('setup:harness')), false, `${name} must reuse windows-build-x64 instead of duplicating setup:harness`)
    assert.equal(job.steps.some(s => String(s.run || '').includes('npm run test:whale-ui')), false, `${name} must not re-run prepare:whale-ui via npm run test:whale-ui`)
    assert.equal(job.steps.some(s => String(s.run || '').includes('prepare:whale-ui')), false, `${name} must reuse unpacked src/renderer/whale-ui`)
    assert.ok(
      job.steps.some(s => String(s.run || '').includes('node scripts/ci-build-bundle.mjs unpack --flavor windows --out-dir work/build-bundle --name windows-build-x64')),
      `ci-windows.yml#${name} must unpack via scripts/ci-build-bundle.mjs`,
    )
    assert.equal(job.steps.some(s => s.with?.name === 'Wisle-windows-x64'), false, `${name} must never upload formal release artifact Wisle-windows-x64`)
  }
  assert.ok(winUnit.steps.some(s => String(s.run || '').includes('src/whale-ui/tests/*.mjs')))
  assert.ok(winUnit.steps.some(s => String(s.run || '').includes('packages/desktop-sdk/index.test.js')))
  assert.ok(winUnit.steps.some(s => String(s.run || '').includes('npm test')))
  assert.ok(winUnit.steps.some(s => String(s.run || '').includes('npm run test:remote:ci')))
  assert.ok(winUnit.steps.some(s => String(s.run || '').includes('npm run test:plugins')))
  assert.ok(winQa.steps.some(s => splitLogicalShellCommands(s.run).includes('npm run qa:caption-drag')))
  assert.ok(winQa.steps.some(s => splitLogicalShellCommands(s.run).includes('npm run qa:source')))
  assert.ok(winQa.steps.some(s => splitLogicalShellCommands(s.run).includes('npm run qa:update-download')))
  assert.ok(winQa.steps.some(s => splitLogicalShellCommands(s.run).includes('node scripts/eval-harness.mjs --mode offline')))
  assert.ok(winQa.steps.some(s => splitLogicalShellCommands(s.run).includes('node scripts/run-window-motion-qa.mjs')))
  assert.ok(winPkg.steps.some(s => splitLogicalShellCommands(s.run).includes('node scripts/check-mac-icon.js')))
  assert.ok(winPkg.steps.some(s => splitLogicalShellCommands(s.run).includes('npm run dist')))
  assert.ok(winPkg.steps.some(s => splitLogicalShellCommands(s.run).includes('npm run smoke:packaged')))
  assert.ok(winPkg.steps.some(s => splitLogicalShellCommands(s.run).includes('npm run pack:launcher')))

  // Stable Windows Gate (I-15)
  const gate = wf.jobs['windows-gate']
  assert.equal(gate.name, 'Windows Gate')
  assert.equal(gate.if, 'always()')
  assert.deepEqual(
    normalizeNeeds(gate.needs).sort(),
    expectedJobIds.filter(id => id !== 'windows-gate').sort(),
    'Windows Gate must aggregate every job in ci-windows.yml',
  )
  const verifyStep = gate.steps.find(s => String(s.run || '').trim() === 'node scripts/ci-scope.mjs --verify-gate')
  assertActiveStep(verifyStep)
  assert.equal(verifyStep.env?.CI_PLATFORM, 'windows')
  assert.equal(verifyStep.env?.CI_PLAN_PATH, 'work/ci-plan.json')
  assert.equal(verifyStep.env?.RESULTS, '${{ toJSON(needs) }}')
})

test('ci-nightly.yml covers full OS x shard matrices, empty-matrix guards, harness-assembly, ci-build-bundle, and strict Nightly Gate (--verify-gate)', () => {
  const wf = readWorkflow('ci-nightly.yml')
  assert.ok(Array.isArray(wf.on.schedule) && wf.on.schedule.length >= 1, 'ci-nightly.yml must run on schedule')
  assert.ok(Object.hasOwn(wf.on, 'workflow_dispatch'), 'ci-nightly.yml must support workflow_dispatch')
  assert.equal(wf.on.pull_request, undefined)

  const expectedJobIds = [
    'plan',
    'linux-build',
    'linux-harness-source',
    'linux-harness-built',
    'harness-assembly',
    'windows-build',
    'windows-harness',
    'linux-desktop',
    'macos-desktop',
    'windows-packaging-smoke',
    'nightly-gate',
  ]
  assert.deepEqual(Object.keys(wf.jobs), expectedJobIds)

  const planStep = wf.jobs.plan.steps.find(s => s.id === 'plan')
  assert.equal(planStep.env?.CI_EVENT_INTENT, 'nightly')
  assert.equal(planStep.env?.CI_PLATFORM, 'all')
  assert.ok(wf.jobs.plan.steps.some(s => String(s.run || '').trim() === 'node scripts/ci-scope.mjs --audit-coverage'))
  for (const key of ['run_harness_source', 'run_harness_built', 'run_assembly_verify', 'run_windows_harness']) {
    assert.equal(wf.jobs.plan.outputs[key], `\${{ steps.plan.outputs.${key} }}`, `ci-nightly.yml plan missing output ${key}`)
  }

  // Empty-matrix if guards (P1-1)
  assert.equal(wf.jobs['linux-harness-source'].if, "needs.plan.outputs.run_harness_source == 'true'")
  assert.equal(wf.jobs['linux-harness-built'].if, "needs.plan.outputs.run_harness_built == 'true'")
  assert.equal(wf.jobs['windows-harness'].if, "needs.plan.outputs.run_windows_harness == 'true'")

  // Planned shard execution (no per-file CLI filter that could drop wisle-shipped specs)
  for (const [jobName, matrixShard] of [
    ['linux-harness-source', '${{ fromJSON(needs.plan.outputs.linux_source_shards) }}'],
    ['windows-harness', '${{ fromJSON(needs.plan.outputs.windows_harness_shards) }}'],
  ]) {
    assert.equal(wf.jobs[jobName].strategy?.matrix?.shard, matrixShard, `ci-nightly.yml#${jobName} must matrix over planned shards`)
    const runStep = wf.jobs[jobName].steps.find(s => String(s.run || '').trim() === 'node scripts/ci-scope.mjs --run-harness-shard')
    assertActiveStep(runStep)
  }

  // Build bundle pack/unpack via scripts/ci-build-bundle.mjs (P0-3 + P1-2)
  assert.ok(
    wf.jobs['linux-build'].steps.some(s => String(s.run || '').trim() === 'node scripts/ci-build-bundle.mjs pack --flavor linux --out-dir work/build-bundle --name nightly-build-linux'),
  )
  assert.ok(
    wf.jobs['windows-build'].steps.some(s => String(s.run || '').trim() === 'node scripts/ci-build-bundle.mjs pack --flavor windows --out-dir work/build-bundle --name nightly-build-windows'),
  )
  for (const jobName of ['linux-harness-built', 'harness-assembly', 'linux-desktop']) {
    assert.ok(
      wf.jobs[jobName].steps.some(s => String(s.run || '').includes('node scripts/ci-build-bundle.mjs unpack --flavor linux --out-dir work/build-bundle --name nightly-build-linux')),
      `ci-nightly.yml#${jobName} must unpack nightly-build-linux via scripts/ci-build-bundle.mjs`,
    )
  }
  for (const jobName of ['windows-harness', 'windows-packaging-smoke']) {
    assert.ok(
      wf.jobs[jobName].steps.some(s => String(s.run || '').includes('node scripts/ci-build-bundle.mjs unpack --flavor windows --out-dir work/build-bundle --name nightly-build-windows')),
      `ci-nightly.yml#${jobName} must unpack nightly-build-windows via scripts/ci-build-bundle.mjs`,
    )
  }

  // Nightly harness-assembly job (P1-1)
  const assemblyJob = wf.jobs['harness-assembly']
  assert.deepEqual(normalizeNeeds(assemblyJob.needs), ['plan', 'linux-build'])
  assert.equal(assemblyJob.if, "needs.plan.outputs.run_assembly_verify == 'true'")
  const assemblyCmds = assemblyJob.steps.flatMap(s => splitLogicalShellCommands(s.run))
  assert.ok(assemblyCmds.includes('node node_modules/pnpm/bin/pnpm.mjs --dir vendor/deepseek-harness run verify-client-catalog'))
  assert.ok(assemblyCmds.includes('node node_modules/pnpm/bin/pnpm.mjs --dir vendor/deepseek-harness exec vitest run --config vitest.snapshot.config.ts snapshots/session/headless.snapshot.ts -t "replays malformed-tool-call-retry"'))
  assert.ok(assemblyCmds.includes('node scripts/ci-scope.mjs --run-assembly-contracts'))
  assert.equal(assemblyJob.steps.some(s => String(s.run || '').includes('setup:harness')), false)

  for (const jobName of ['linux-desktop', 'macos-desktop']) {
    const job = wf.jobs[jobName]
    assert.ok(job, `ci-nightly.yml missing ${jobName}`)
    assert.ok(job.steps.some(s => /npm test$/.test(String(s.run || '').trim())), `${jobName} must run npm test`)
    assert.ok(job.steps.some(s => String(s.run || '').trim() === 'node --test packages/desktop-sdk/index.test.js'), `${jobName} must run desktop-sdk tests`)
    assert.ok(job.steps.some(s => String(s.run || '').trim() === 'npm run test:plugins'), `${jobName} must run bundled plugin tests`)
  }

  // Nightly macOS desktop keeps Chromium + CHROME_PATH prereqs before npm test
  const macJob = wf.jobs['macos-desktop']
  const macSetup = macJob.steps.find(s => s.uses === './.github/actions/setup-whale')
  assert.equal(macSetup?.id, 'setup_whale')
  assert.equal(macSetup?.with?.['cache-playwright'], 'true')
  const pwIdx = macJob.steps.findIndex(s => String(s.run || '').includes('playwright install chromium'))
  const chromeIdx = macJob.steps.findIndex(s => String(s.run || '').includes('CHROME_PATH='))
  const macTestIdx = macJob.steps.findIndex(s => String(s.run || '').trim() === 'npm test')
  assert.ok(pwIdx >= 0 && chromeIdx > pwIdx && macTestIdx > chromeIdx)

  // Nightly packaging smoke never uploads formal release artifacts
  assert.equal(
    wf.jobs['windows-packaging-smoke'].steps.some(s => s.with?.name === 'Wisle-windows-x64'),
    false,
    'Nightly CI must never upload promotable release artifact Wisle-windows-x64',
  )

  // Nightly Gate enforces I-09/I-10/I-15 via --verify-gate --platform nightly (P1-1)
  const gate = wf.jobs['nightly-gate']
  assert.equal(gate.name, 'Nightly Gate')
  assert.equal(gate.if, 'always()')
  assert.deepEqual(gate.permissions, { contents: 'read', actions: 'read' })
  assert.deepEqual(
    normalizeNeeds(gate.needs).sort(),
    expectedJobIds.filter(id => id !== 'nightly-gate').sort(),
  )
  const downloadStep = gate.steps.find(s => String(s.run || '').includes('--name ci-plan-nightly'))
  assert.ok(downloadStep, 'Nightly Gate must download ci-plan-nightly and nightly-shard-report-*')
  assert.equal(downloadStep.if, "needs.plan.result == 'success'")
  assert.match(downloadStep.run, /--pattern 'nightly-shard-report-\*'/)
  const verifyStep = gate.steps.find(s => String(s.run || '').trim() === 'node scripts/ci-scope.mjs --verify-gate')
  assertActiveStep(verifyStep)
  assert.equal(verifyStep.env?.CI_PLATFORM, 'nightly')
  assert.equal(verifyStep.env?.CI_PLAN_PATH, 'work/ci-plan.json')
  assert.equal(verifyStep.env?.CI_REPORTS_DIR, 'work/shard-reports')
  assert.equal(verifyStep.env?.RESULTS, '${{ toJSON(needs) }}')
  assert.equal(verifyStep.env?.EVENT_NAME, '${{ github.event_name }}')
  assert.equal(verifyStep.env?.INCLUDE_LINUX, '${{ inputs.include_linux_tests }}')
  assert.equal(verifyStep.env?.INCLUDE_MACOS, '${{ inputs.include_macos_tests }}')
  assert.equal(verifyStep.env?.INCLUDE_PACKAGING, '${{ inputs.include_packaging_smoke }}')
})

test('build-release.yml, release.yml, and release-macos-diagnostic.yml enforce P0-1 provenance, I-16..I-18 segregation, and fail-closed macOS signing', t => {
  const buildRel = readWorkflow('build-release.yml')
  const release = readWorkflow('release.yml')
  const macDiag = readWorkflow('release-macos-diagnostic.yml')
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

  // DMG notarization is owned by the dedicated workflow step so raw PEM APPLE_API_KEY
  // cannot collide with electron-builder's inner @electron/notarize file-path contract.
  assert.equal(pkg.build?.mac?.notarize, false, 'package.json build.mac.notarize must stay false')

  // build-release.yml is manual-only on protected main (zero PR/push triggers)
  assert.equal(buildRel.on.pull_request, undefined)
  assert.equal(buildRel.on.push, undefined)
  assert.ok(Object.hasOwn(buildRel.on, 'workflow_dispatch'))
  assert.deepEqual(Object.keys(buildRel.on), ['workflow_dispatch'], 'build-release.yml must never trigger on merge/push/PR to main')
  assert.deepEqual(buildRel.on.workflow_dispatch.inputs.intent.options, ['primary', 'macos-supplement'])
  assert.equal(buildRel.on.workflow_dispatch.inputs.include_windows_test_signing.type, 'boolean')
  assert.equal(buildRel.on.workflow_dispatch.inputs.include_windows_test_signing.default, false)

  // Verify job checks main + repo + green ci-core.yml & ci-windows.yml on GITHUB_SHA
  const verifyJob = buildRel.jobs.verify
  assert.ok(verifyJob.if.includes("github.ref == 'refs/heads/main'"))
  assert.ok(verifyJob.if.includes("github.repository == 'ChisaAlter/Wisle'"))
  const verifyRun = verifyJob.steps.find(s => s.id === 'check')?.run || ''
  assert.match(verifyRun, /\.github\/workflows\/ci-core\.yml/)
  assert.match(verifyRun, /\.github\/workflows\/ci-windows\.yml/)
  const verifyCiIdx = verifyJob.steps.findIndex(s => String(s.run || '').trim() === 'npm ci --ignore-scripts')
  const verifyCheckIdx = verifyJob.steps.findIndex(s => s.id === 'check')
  assert.ok(verifyCiIdx >= 0 && verifyCiIdx < verifyCheckIdx, 'verify must install deps (semver) before check-release-version.mjs')
  assertActiveStep(verifyJob.steps[verifyCiIdx])
  assertActiveStep(verifyJob.steps[verifyCheckIdx])
  const versionGateIdx = verifyRun.indexOf('node scripts/check-release-version.mjs --latest-published "${INPUT_INTENT:-primary}"')
  const ciLookupIdx = verifyRun.indexOf('actions/runs?head_sha=')
  assert.ok(versionGateIdx >= 0 && ciLookupIdx > versionGateIdx, 'version newness gate must fail fast before CI lookup and all platform builds')
  assert.equal(verifyJob.steps.some(s => s['continue-on-error']), false, 'verify steps must never continue-on-error')

  // Windows release packaging & segregated test-signing (I-17)
  const winRel = buildRel.jobs['windows-release']
  const winCmds = winRel.steps.map(s => String(s.run || '').trim())
  assert.ok(winCmds.indexOf('npm run dist') >= 0 && winCmds.indexOf('npm run dist') < winCmds.indexOf('npm run smoke:packaged'))
  assert.ok(winCmds.indexOf('npm run smoke:packaged') < winCmds.indexOf('npm run pack:launcher'))

  const uploadWin = winRel.steps.find(s => s.with?.name === 'Wisle-windows-x64')
  assert.ok(uploadWin && uploadWin.id === 'upload_windows')
  assert.equal(uploadWin.with['if-no-files-found'], 'error')
  assert.match(uploadWin.with.path, /dist\/Wisle-Setup-\*\.exe/)
  assert.match(uploadWin.with.path, /dist\/Wisle-Setup-\*\.exe\.blockmap/)
  assert.match(uploadWin.with.path, /dist\/latest\.yml/)
  assert.doesNotMatch(uploadWin.with.path, /signed/)
  assert.equal(winRel.steps.filter(s => s.with?.name === 'Wisle-windows-x64').length, 1)

  const winSignGate = winRel.steps.find(s => s.id === 'win_sign')
  assert.ok(
    winSignGate &&
      winSignGate.if.includes("github.event_name == 'workflow_dispatch'") &&
      winSignGate.if.includes('inputs.include_windows_test_signing') &&
      winSignGate.if.includes("github.ref == 'refs/heads/main'") &&
      winSignGate.if.includes("github.repository == 'ChisaAlter/Wisle'"),
  )
  assert.equal(winSignGate.env?.SIGNPATH_API_TOKEN, '${{ secrets.SIGNPATH_API_TOKEN }}')

  const submitTestSign = winRel.steps.find(s => String(s.uses || '').startsWith('signpath/github-action-submit-signing-request@'))
  assert.ok(submitTestSign)
  assert.equal(submitTestSign.if, "steps.win_sign.outputs.enabled == 'true'")
  assert.equal(submitTestSign.with['signing-policy-slug'], 'test-signing')

  const uploadTestSigned = winRel.steps.find(s => s.with?.name === 'Wisle-windows-x64-test-signed')
  assert.ok(uploadTestSigned)
  assert.equal(uploadTestSigned.if, "steps.win_sign.outputs.enabled == 'true'")
  assert.match(uploadTestSigned.with.path, /signed-test-flat\/Wisle-Setup-\*\.exe/)

  // Candidate manifest job emits immutable Wisle-release-candidate (release-candidate.json)
  const manifestJob = buildRel.jobs['candidate-manifest']
  assert.deepEqual(normalizeNeeds(manifestJob.needs), ['verify', 'windows-release', 'macos-release'])
  const manifestRun = manifestJob.steps.find(s => String(s.run || '').includes('release-candidate.mjs'))?.run || ''
  assert.match(manifestRun, /--workflow-path "\.github\/workflows\/build-release\.yml"/)
  assert.match(manifestRun, /--ci-refs-json "\$CI_REFS_JSON"/)
  const uploadManifest = manifestJob.steps.find(s => s.with?.name === 'Wisle-release-candidate')
  assert.ok(uploadManifest)
  assert.equal(uploadManifest.with.path, 'work/release-candidate/release-candidate.json')
  assert.equal(uploadManifest.with['if-no-files-found'], 'error')

  // release.yml verifies build-release.yml (P0-1) with zero rebuild
  assert.equal(release.on.workflow_run, undefined)
  assert.equal(release.on.push, undefined)
  assert.equal(release.on.pull_request, undefined)
  assert.deepEqual(Object.keys(release.on), ['workflow_dispatch'], 'release.yml must only trigger on manual workflow_dispatch')
  assert.equal(release.on.workflow_dispatch.inputs.run_id.required, true)
  assert.equal(release.jobs.publish.if, "github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main'")
  const resolveRun = release.jobs.publish.steps.find(s => s.id === 'source')?.run || ''
  assert.match(resolveRun, /\.path == "\.github\/workflows\/build-release\.yml"/)
  assert.doesNotMatch(resolveRun, /test\.yml/)
  assert.ok(release.jobs.publish.steps.some(s => s.run === 'node scripts/publish-release.mjs'))
  assert.ok(!release.jobs.publish.steps.some(s => /npm (test|run (dist|setup:harness))/.test(s.run || '')))

  // release-macos-diagnostic.yml is strictly non-releasable diagnostic (I-18 + P1-5)
  const diagJob = macDiag.jobs['packaged-chrome']
  assert.equal(diagJob.steps.some(s => s.with?.name === 'Wisle-macos-arm64'), false, 'diagnostic workflow must not upload formal Wisle-macos-arm64 artifact')
  assert.equal(diagJob.steps.some(s => s.with?.name === 'Wisle-release-candidate'), false, 'diagnostic workflow must not upload formal Wisle-release-candidate artifact')
  assert.ok(diagJob.steps.some(s => s.with?.name === 'Wisle-macos-diagnostic-arm64'))
  assert.ok(diagJob.steps.some(s => s.with?.name === 'Wisle-macos-diagnostic-manifest'))
  const diagManifestStep = diagJob.steps.find(s => String(s.run || '').includes('release-candidate.mjs') && String(s.run || '').includes(' create'))
  assert.ok(diagManifestStep, 'release-macos-diagnostic.yml must invoke release-candidate.mjs create')
  assert.match(diagManifestStep.run, /--intent diagnostic/)
  assert.match(diagManifestStep.run, /--macos-artifact-name Wisle-macos-diagnostic-arm64/)

  // macOS release & diagnostic jobs: single setup:harness (no refresh band-aid), Chromium prereqs, identical fail-closed mac_sign & mac_package
  const macRel = buildRel.jobs['macos-release']
  assert.equal(macRel.env.CSC_IDENTITY_AUTO_DISCOVERY, 'false')
  assert.equal(diagJob.env.CSC_IDENTITY_AUTO_DISCOVERY, 'false')
  assert.equal(
    macRel.steps.filter(s => splitLogicalShellCommands(s.run).includes('npm run setup:harness')).length,
    1,
    'build-release.yml#macos-release must invoke setup:harness only once',
  )
  for (const step of macRel.steps) {
    assert.doesNotMatch(String(step.name || ''), /refresh.*harness/i)
    assert.equal(String(step.run || '').includes('check-harness-client-freshness'), false)
  }

  const macRelPluginsIdx = macRel.steps.findIndex(s => splitLogicalShellCommands(s.run).includes('npm run test:plugins'))
  const macRelPackageIdx = macRel.steps.findIndex(s => splitLogicalShellCommands(s.run).includes('npm run dist:mac'))
  assert.ok(macRelPluginsIdx >= 0 && macRelPackageIdx > macRelPluginsIdx, 'build-release.yml#macos-release must run test:plugins before dist:mac')
  const macRelSetup = macRel.steps.find(s => s.uses === './.github/actions/setup-whale')
  assert.equal(macRelSetup?.id, 'setup_whale')
  assert.equal(macRelSetup?.with?.['cache-playwright'], 'true')
  const macRelPwIdx = macRel.steps.findIndex(s => String(s.run || '').includes('playwright install chromium'))
  const macRelChromeIdx = macRel.steps.findIndex(s => String(s.run || '').includes('CHROME_PATH='))
  const macRelTestIdx = macRel.steps.findIndex(s => splitLogicalShellCommands(s.run).includes('npm test'))
  assert.ok(macRelPwIdx >= 0 && macRelChromeIdx > macRelPwIdx && macRelTestIdx > macRelChromeIdx)

  const notarizeEnvKeys = [
    'APPLE_ID',
    'APPLE_APP_SPECIFIC_PASSWORD',
    'APPLE_TEAM_ID',
    'APPLE_API_KEY',
    'APPLE_API_KEY_ID',
    'APPLE_API_ISSUER',
  ]
  for (const [label, job] of [
    ['build-release.yml#macos-release', macRel],
    ['release-macos-diagnostic.yml#packaged-chrome', diagJob],
  ]) {
    const signStep = job.steps.find(s => s.id === 'mac_sign')
    const pkgStep = job.steps.find(s => s.id === 'mac_package')
    const notarizeStep = job.steps.find(s => s.name === 'Notarize and verify signed macOS DMG')
    assert.ok(signStep, `${label} must define mac_sign`)
    assert.ok(signStep.if.includes("github.event_name != 'pull_request'"))
    assert.ok(signStep.if.includes("github.ref == 'refs/heads/main'"))
    assert.ok(signStep.if.includes("github.repository == 'ChisaAlter/Wisle'"))
    assertActiveStep(pkgStep)
    assertActiveStep(notarizeStep, "steps.mac_sign.outputs.enabled == 'true'")
    assert.equal(pkgStep.env?.MAC_SIGN_ENABLED, '${{ steps.mac_sign.outputs.enabled }}')
    for (const key of notarizeEnvKeys) {
      assert.equal(pkgStep.env?.[key], undefined, `${label} mac_package must not pass ${key} to electron-builder`)
    }
    assert.match(pkgStep.run, /unset CSC_LINK CSC_KEY_PASSWORD/)
    assert.match(pkgStep.run, /unset APPLE_ID APPLE_APP_SPECIFIC_PASSWORD APPLE_TEAM_ID APPLE_API_KEY APPLE_API_KEY_ID APPLE_API_ISSUER/)
    assert.match(notarizeStep.run, /apple-notary-key\.p8/)
  }

  const relSign = macRel.steps.find(s => s.id === 'mac_sign')
  const diagSign = diagJob.steps.find(s => s.id === 'mac_sign')
  const relPkg = macRel.steps.find(s => s.id === 'mac_package')
  const diagPkg = diagJob.steps.find(s => s.id === 'mac_package')
  assert.equal(diagSign.run, relSign.run, 'mac_sign script must stay identical across build-release.yml and release-macos-diagnostic.yml')
  assert.equal(diagPkg.run, relPkg.run, 'mac_package script must stay identical across build-release.yml and release-macos-diagnostic.yml')

  if (process.platform !== 'win32') {
    const tmpDir = mkdtempSync(join(tmpdir(), 'whale-mac-sign-'))
    t.after(() => rmSync(tmpDir, { recursive: true, force: true }))
    const emptySecrets = {
      APPLE_CSC_LINK: '',
      APPLE_CSC_KEY_PASSWORD: '',
      APPLE_ID: '',
      APPLE_APP_SPECIFIC_PASSWORD: '',
      APPLE_TEAM_ID: '',
      APPLE_API_KEY: '',
      APPLE_API_KEY_ID: '',
      APPLE_API_ISSUER: '',
    }
    const runSign = (overrides = {}) => {
      const outFile = join(tmpDir, `out-${Math.random().toString(36).slice(2)}.txt`)
      writeFileSync(outFile, '', 'utf8')
      const res = spawnSync('bash', ['-c', relSign.run], {
        env: { PATH: process.env.PATH, GITHUB_OUTPUT: outFile, ...emptySecrets, ...overrides },
        encoding: 'utf8',
      })
      const outputs = Object.fromEntries(
        readFileSync(outFile, 'utf8')
          .trim()
          .split(/\r?\n/)
          .filter(Boolean)
          .map(line => line.split('=')),
      )
      return { status: res.status, stderr: res.stderr, outputs }
    }

    assert.deepEqual(runSign().outputs, { enabled: 'false', notarize: 'false' })
    assert.equal(runSign().status, 0)

    const partialCases = [
      [{ APPLE_CSC_LINK: 'cert-b64' }, /Partial macOS signing credentials/],
      [{ APPLE_CSC_KEY_PASSWORD: 'pw' }, /Partial macOS signing credentials/],
      [{ APPLE_ID: 'dev@example.com' }, /Partial Apple ID notarization credentials/],
      [{ APPLE_ID: 'dev@example.com', APPLE_TEAM_ID: 'TEAM123' }, /Partial Apple ID notarization credentials/],
      [{ APPLE_API_KEY: '-----BEGIN PRIVATE KEY-----' }, /Partial Apple API key notarization credentials/],
      [{ APPLE_API_KEY: 'pem', APPLE_API_KEY_ID: 'KEY1' }, /Partial Apple API key notarization credentials/],
      [{ APPLE_ID: 'dev@example.com', APPLE_APP_SPECIFIC_PASSWORD: 'pw', APPLE_TEAM_ID: 'TEAM' }, /without APPLE_CSC_LINK/],
      [{ APPLE_API_KEY: 'pem', APPLE_API_KEY_ID: 'KEY1', APPLE_API_ISSUER: 'ISSUER' }, /without APPLE_CSC_LINK/],
    ]
    for (const [envOverrides, pattern] of partialCases) {
      const res = runSign(envOverrides)
      assert.notEqual(res.status, 0, `expected failure for ${JSON.stringify(Object.keys(envOverrides))}`)
      assert.match(res.stderr, pattern)
    }

    const cscOnly = runSign({ APPLE_CSC_LINK: 'cert-b64', APPLE_CSC_KEY_PASSWORD: 'pw' })
    assert.equal(cscOnly.status, 0)
    assert.deepEqual(cscOnly.outputs, { enabled: 'true', notarize: 'false' })

    const cscApiKey = runSign({
      APPLE_CSC_LINK: 'cert-b64',
      APPLE_CSC_KEY_PASSWORD: 'pw',
      APPLE_API_KEY: 'pem',
      APPLE_API_KEY_ID: 'KEY1',
      APPLE_API_ISSUER: 'ISSUER',
    })
    assert.equal(cscApiKey.status, 0)
    assert.deepEqual(cscApiKey.outputs, { enabled: 'true', notarize: 'true' })

    const fakeBin = join(tmpDir, 'bin')
    mkdirSync(fakeBin, { recursive: true })
    const probeEnvScript = `#!/usr/bin/env node
process.stdout.write(JSON.stringify({
  CSC_LINK: process.env.CSC_LINK ?? null,
  CSC_KEY_PASSWORD: process.env.CSC_KEY_PASSWORD ?? null,
  APPLE_API_KEY: process.env.APPLE_API_KEY ?? null,
  APPLE_ID: process.env.APPLE_ID ?? null,
}));
`
    writeFileSync(join(fakeBin, 'npm'), probeEnvScript, { mode: 0o755 })
    const runPkgProbe = (env) => {
      const res = spawnSync('bash', ['-c', relPkg.run], {
        env: { PATH: `${fakeBin}:${process.env.PATH}`, ...env },
        encoding: 'utf8',
      })
      assert.equal(res.status, 0, res.stderr)
      return JSON.parse(res.stdout)
    }
    assert.deepEqual(
      runPkgProbe({ MAC_SIGN_ENABLED: 'false', CSC_LINK: '', CSC_KEY_PASSWORD: '', APPLE_API_KEY: 'raw-pem', APPLE_ID: 'dev@example.com' }),
      { CSC_LINK: null, CSC_KEY_PASSWORD: null, APPLE_API_KEY: null, APPLE_ID: null },
    )
    assert.deepEqual(
      runPkgProbe({ MAC_SIGN_ENABLED: 'true', CSC_LINK: 'cert-b64', CSC_KEY_PASSWORD: 'pw', APPLE_API_KEY: 'raw-pem', APPLE_ID: 'dev@example.com' }),
      { CSC_LINK: 'cert-b64', CSC_KEY_PASSWORD: 'pw', APPLE_API_KEY: null, APPLE_ID: null },
    )
  }
})

test('all workflows enforce read-only top-level permissions, SHA pinning, persist-credentials: false, concurrency, timeouts, safe env bindings, zizmor parity, and valid expression graphs', () => {
  const PINNED_SHA = /^[^@]+@[0-9a-f]{40}$/
  const workflowFiles = readdirSync(WORKFLOWS_DIR).filter(name => name.endsWith('.yml') || name.endsWith('.yaml')).sort()
  assert.ok(workflowFiles.length >= 13, `expected at least 13 workflows, found ${workflowFiles.length}`)
  const loaded = Object.fromEntries(workflowFiles.map(file => [file, readWorkflow(file)]))

  let checkoutCount = 0
  const setupWhaleWorkflows = []

  for (const [name, wf] of Object.entries(loaded)) {
    assert.ok(wf.concurrency?.group, `${name} must define top-level concurrency.group`)
    assert.ok(wf.permissions && typeof wf.permissions === 'object', `${name} must declare top-level permissions`)
    assert.equal(wf.permissions.contents, 'read', `${name} top-level contents permission must stay read-only`)
    assert.equal(wf.permissions['id-token'], undefined, `${name} top-level permissions must not grant id-token`)
    assert.equal(wf.permissions.attestations, undefined, `${name} top-level permissions must not grant attestations`)
    for (const [perm, level] of Object.entries(wf.permissions)) {
      assert.equal(level, 'read', `${name} top-level permission ${perm} must be read-only (got ${level})`)
    }

    const declaredInputs = new Set(Object.keys(wf.on?.workflow_dispatch?.inputs || {}))
    let usesSetupWhale = false

    for (const [jobName, job] of Object.entries(wf.jobs || {})) {
      assert.equal(typeof job['timeout-minutes'], 'number', `${name} jobs.${jobName} must declare numeric timeout-minutes`)
      assert.ok(job['timeout-minutes'] > 0, `${name} jobs.${jobName} timeout-minutes must be positive`)
      assert.ok(!job['continue-on-error'], `${name} jobs.${jobName} must not set continue-on-error`)

      const needsSet = new Set(normalizeNeeds(job.needs))
      for (const dep of needsSet) {
        assert.ok(Object.hasOwn(wf.jobs, dep), `${name} jobs.${jobName} needs unknown job ${dep}`)
      }
      const stepIds = new Set((job.steps || []).map(s => s.id).filter(Boolean))

      // Static expression-graph check for needs.*, steps.*, and inputs.* references
      const exprTexts = [
        String(job.if || ''),
        JSON.stringify(job.strategy || ''),
        JSON.stringify(job.outputs || ''),
        ...(job.steps || []).flatMap(s => [String(s.if || ''), JSON.stringify(s.with || ''), JSON.stringify(s.env || '')]),
      ].join('\n')

      for (const match of exprTexts.matchAll(/\bneeds\.([a-zA-Z0-9_-]+)\.outputs\.([a-zA-Z0-9_-]+)/g)) {
        const [, depJob, outputKey] = match
        assert.ok(needsSet.has(depJob), `${name} jobs.${jobName} references needs.${depJob}.outputs.${outputKey} without declaring ${depJob} in needs`)
        assert.ok(
          Object.hasOwn(wf.jobs[depJob]?.outputs || {}, outputKey),
          `${name} jobs.${jobName} references undeclared output needs.${depJob}.outputs.${outputKey}`,
        )
      }
      for (const match of exprTexts.matchAll(/\bneeds\.([a-zA-Z0-9_-]+)\.result\b/g)) {
        const [, depJob] = match
        assert.ok(needsSet.has(depJob), `${name} jobs.${jobName} references needs.${depJob}.result without declaring ${depJob} in needs`)
      }
      for (const match of exprTexts.matchAll(/\bsteps\.([a-zA-Z0-9_-]+)\.(?:outputs|outcome|conclusion)\b/g)) {
        const [, stepId] = match
        assert.ok(stepIds.has(stepId), `${name} jobs.${jobName} references undeclared step id steps.${stepId}`)
      }
      for (const match of exprTexts.matchAll(/\binputs\.([a-zA-Z0-9_-]+)\b/g)) {
        const [, inputKey] = match
        assert.ok(declaredInputs.has(inputKey), `${name} jobs.${jobName} references undeclared workflow_dispatch input inputs.${inputKey}`)
      }

      for (const step of job.steps || []) {
        if (step.uses === './.github/actions/setup-whale') usesSetupWhale = true
        if (typeof step.uses === 'string' && !step.uses.startsWith('./')) {
          assert.match(step.uses, PINNED_SHA, `${name} job ${jobName} action must be pinned by full commit SHA: ${step.uses}`)
        }
        if (typeof step.uses === 'string' && step.uses.startsWith('actions/checkout@')) {
          checkoutCount += 1
          assert.equal(step.with?.['persist-credentials'], false, `${name} jobs.${jobName} checkout must set persist-credentials: false`)
        }
        if (typeof step.run === 'string') {
          assert.equal(step.run.includes('${{'), false, `${name} jobs.${jobName} run block must not interpolate \${{ ... }} directly`)
        }
      }
    }

    if (usesSetupWhale) setupWhaleWorkflows.push(name)
  }

  assert.ok(checkoutCount >= 25, `expected at least 25 hardened checkouts across workflows, found ${checkoutCount}`)

  // setup-whale composite action: zero ${{ }} inside run blocks and SHA-pinned external actions
  const action = load(readFileSync(new URL('../.github/actions/setup-whale/action.yml', import.meta.url), 'utf8'))
  for (const step of action.runs?.steps || []) {
    if (typeof step.uses === 'string' && !step.uses.startsWith('./')) {
      assert.match(step.uses, PINNED_SHA, `setup-whale action must pin external action by SHA: ${step.uses}`)
    }
    if (typeof step.run === 'string') {
      assert.equal(step.run.includes('${{'), false, 'setup-whale action run block must not interpolate ${{ ... }} directly')
    }
  }

  // zizmor.yml parity: exact self-repository list, tight dangerous-triggers & cache-poisoning rules
  const zizmor = load(readFileSync(new URL('../.github/zizmor.yml', import.meta.url), 'utf8'))
  assert.deepEqual(zizmor.rules['dangerous-triggers'].ignore, ['cnb-mirror.yml'])
  assert.deepEqual(
    [...zizmor.rules['self-repository'].ignore].sort(),
    setupWhaleWorkflows.sort(),
    'zizmor self-repository ignore list must match workflows using ./.github/actions/setup-whale exactly',
  )
  assert.deepEqual(
    [...zizmor.rules['cache-poisoning'].ignore].sort(),
    ['build-release.yml', 'cnb-mirror.yml', 'release-android.yml', 'release.yml'],
  )

  // SLSA attestation & minimal permission isolation
  const release = loaded['release.yml']
  const android = loaded['release-android.yml']
  const mirror = loaded['cnb-mirror.yml']
  const triage = loaded['harness-upstream-triage.yml']
  const flaky = loaded['flaky.yml']

  assert.deepEqual(triage.jobs.triage.permissions, { contents: 'read', issues: 'write' })
  const flakySetupStep = flaky.jobs['repeated-tests'].steps.find(s => s.uses === './.github/actions/setup-whale')
  assert.equal(flakySetupStep?.with?.['cache-office'], 'false', 'flaky.yml must not restore unused office runtime cache')

  for (const [label, job] of [
    ['release.yml#publish', release.jobs.publish],
    ['release-android.yml#publish', android.jobs.publish],
    ['cnb-mirror.yml#supplement-macos', mirror.jobs['supplement-macos']],
  ]) {
    assert.equal(job.permissions['id-token'], 'write', `${label} must grant id-token: write`)
    assert.equal(job.permissions.attestations, 'write', `${label} must grant attestations: write`)
    assert.ok(
      job.steps.some(s => String(s.uses || '').startsWith('actions/attest-build-provenance@')),
      `${label} must run actions/attest-build-provenance`,
    )
  }
  assert.equal(mirror.jobs.sync.permissions, undefined, 'cnb-mirror.yml#sync must remain read-only')
  assert.equal(android.jobs['build-and-test'].permissions['id-token'], undefined)
  assert.equal(android.jobs['build-and-test'].permissions.attestations, undefined)
  assert.equal(android.jobs['sign-and-verify'].permissions['id-token'], undefined)
  assert.equal(android.jobs['sign-and-verify'].permissions.attestations, undefined)

  // P0-1 & P0-3 invariants across workflows:
  // 1. Zero duplicated inline tar pack/unpack scripts across workflows.
  // 2. All CI & diagnostic upload-artifact@v4 steps set overwrite: true (so re-runs never 409).
  // 3. Formal immutable release artifacts NEVER set overwrite: true.
  const formalReleaseArtifacts = new Set([
    'Wisle-windows-x64',
    'Wisle-windows-x64-checksum',
    'Wisle-windows-x64-test-signed',
    'Wisle-macos-arm64',
    'Wisle-release-candidate',
  ])
  const ciOverwriteWorkflows = new Set([
    'ci-core.yml',
    'ci-windows.yml',
    'ci-nightly.yml',
    'release-macos-diagnostic.yml',
  ])
  const uploadCounts = { 'ci-core.yml': 0, 'ci-windows.yml': 0, 'ci-nightly.yml': 0, 'release-macos-diagnostic.yml': 0 }

  for (const [name, wf] of Object.entries(loaded)) {
    for (const [jobName, job] of Object.entries(wf.jobs || {})) {
      for (const step of job.steps || []) {
        if (typeof step.run === 'string') {
          assert.equal(
            /execFileSync\(\s*["']tar["']|spawnSync\(\s*["']tar["']/.test(step.run),
            false,
            `${name} jobs.${jobName} must use scripts/ci-build-bundle.mjs instead of inline tar`,
          )
        }
        if (typeof step.uses === 'string' && step.uses.startsWith('actions/upload-artifact@')) {
          const artifactName = String(step.with?.name || '')
          if (formalReleaseArtifacts.has(artifactName)) {
            assert.equal(
              step.with?.overwrite,
              undefined,
              `formal release artifact ${artifactName} in ${name} jobs.${jobName} must NOT set overwrite`,
            )
          } else if (ciOverwriteWorkflows.has(name) || (name === 'build-release.yml' && artifactName === 'Wisle-macos-chrome-evidence')) {
            assert.equal(
              step.with?.overwrite,
              true,
              `CI/diagnostic upload ${artifactName} in ${name} jobs.${jobName} must set overwrite: true (P0-1)`,
            )
            if (Object.hasOwn(uploadCounts, name)) uploadCounts[name] += 1
          }
        }
      }
    }
  }
  assert.equal(uploadCounts['ci-core.yml'], 6)
  assert.equal(uploadCounts['ci-windows.yml'], 4)
  assert.equal(uploadCounts['ci-nightly.yml'], 8)
  assert.equal(uploadCounts['release-macos-diagnostic.yml'], 4)
})

test('planner API parity when Validation Planner exports are present on scripts/ci-scope.mjs', () => {
  assert.equal(ciScope.versionChanged('{"version":"0.3.14"}', '{"version":"0.3.15"}'), true)
  assert.equal(ciScope.versionChanged('{"version":"0.3.14","a":1}', '{"version":"0.3.14","a":2}'), false)

  if (typeof ciScope.createPlan !== 'function') return

  const coreWf = readWorkflow('ci-core.yml')
  const winWf = readWorkflow('ci-windows.yml')

  const plan = ciScope.createPlan({ intent: 'pull_request', changedFiles: ['src/main/update.js'] })
  assert.equal(plan.planVersion, 3)
  const linuxOutputs = ciScope.formatGithubOutputs(plan, 'linux')
  const windowsOutputs = ciScope.formatGithubOutputs(plan, 'windows')

  for (const key of Object.keys(coreWf.jobs.plan.outputs)) {
    assert.ok(Object.hasOwn(linuxOutputs, key), `ci-core.yml plan output "${key}" missing from formatGithubOutputs(plan, 'linux')`)
  }
  for (const key of Object.keys(winWf.jobs.plan.outputs)) {
    assert.ok(Object.hasOwn(windowsOutputs, key), `ci-windows.yml plan output "${key}" missing from formatGithubOutputs(plan, 'windows')`)
  }

  const linuxJobIds = new Set(ciScope.selectJobs(plan, 'linux').map(j => j.id))
  for (const id of linuxJobIds) {
    assert.ok(Object.hasOwn(coreWf.jobs, id), `selectJobs(plan, 'linux') job "${id}" missing from ci-core.yml`)
  }
  const windowsJobIds = new Set(ciScope.selectJobs(plan, 'windows').map(j => j.id))
  for (const id of windowsJobIds) {
    assert.ok(Object.hasOwn(winWf.jobs, id), `selectJobs(plan, 'windows') job "${id}" missing from ci-windows.yml`)
  }

  if (ciScope.WINDOWS_TOOLS_CONTRACT_TESTS) {
    const winToolsRun = winWf.jobs['windows-tools-contracts'].steps.map(s => String(s.run || '')).join('\n')
    for (const file of ciScope.WINDOWS_TOOLS_CONTRACT_TESTS.preBuild || []) {
      assert.ok(winToolsRun.includes(file), `ci-windows.yml#windows-tools-contracts missing preBuild test ${file}`)
    }
    const winBuildRun = winWf.jobs['windows-build'].steps.map(s => String(s.run || '')).join('\n')
    for (const file of ciScope.WINDOWS_TOOLS_CONTRACT_TESTS.postBuild || []) {
      assert.ok(winBuildRun.includes(file), `ci-windows.yml#windows-build missing postBuild test ${file}`)
    }
  }
})

test('windows-installer-smoke.yml is isolated from normal PR gates and exercises official main and launcher NSIS targets', () => {
  const wf = readWorkflow('windows-installer-smoke.yml')
  assert.ok(Array.isArray(wf.on.schedule) && wf.on.schedule.length >= 1, 'windows-installer-smoke.yml must have a nightly schedule trigger')
  assert.ok(Object.hasOwn(wf.on, 'workflow_dispatch'), 'windows-installer-smoke.yml must support workflow_dispatch')
  assert.ok(!Object.hasOwn(wf.on, 'pull_request_target'), 'windows-installer-smoke.yml must not use pull_request_target')
  assert.ok(!Object.hasOwn(wf.on, 'workflow_run'), 'windows-installer-smoke.yml must not use workflow_run')

  const expectedPaths = [
    '.github/workflows/windows-installer-smoke.yml',
    'scripts/run-windows-installer-smoke.mjs',
    'scripts/run-windows-installer-smoke.test.mjs',
    'scripts/lib/windows-installer-smoke-*.mjs',
  ]
  assert.deepEqual(wf.on.pull_request?.paths, expectedPaths, 'PR paths must stay strictly scoped to this workflow and its installer smoke scripts')
  assert.deepEqual(wf.on.push?.paths, expectedPaths, 'main push paths must stay scoped to this workflow and its installer smoke scripts')
  assert.deepEqual(wf.on.push?.branches, ['main'])

  const job = wf.jobs['windows-installer-smoke']
  assert.ok(job, 'windows-installer-smoke job missing')
  assert.equal(job['runs-on'], 'windows-latest')
  assert.ok(job['timeout-minutes'] >= 60, 'installer smoke needs room for full NSIS build and install runs')
  const jobRun = job.steps.map(s => String(s.run || '')).join('\n')
  assert.ok(jobRun.includes('npm run dist'), 'must build main NSIS installer via official npm run dist')
  assert.ok(jobRun.includes('npm run dist:launcher'), 'must build launcher NSIS installer via official npm run dist:launcher')
  assert.equal(/npm run pack:launcher/.test(jobRun), false, 'launcher NSIS installer test must not use --dir pack:launcher')
  assert.ok(jobRun.includes('node scripts/run-windows-installer-smoke.mjs'), 'must execute scripts/run-windows-installer-smoke.mjs')
  const upload = job.steps.find(s => String(s.uses || '').startsWith('actions/upload-artifact@'))
  assert.ok(upload, 'must upload installer smoke evidence logs/reports')
  assert.equal(upload.if, 'always()', 'evidence upload must run even when an installer assertion fails')
  assert.match(String(upload.with?.path), /work\/windows-installer-smoke\//)
})

test('build-release production-image uses explicit legacy mode for pre-manifest pinned image without weakening manifest probe logic', () => {
  const buildRel = readWorkflow('build-release.yml')
  const prodJob = buildRel.jobs['production-image']
  assertActiveStep(prodJob.steps.find(s => String(s.run || '').includes('npm run test:cloud-image')))
  const imageStep = prodJob.steps.find(s => String(s.run || '').includes('npm run test:cloud-image'))
  assert.equal(imageStep.env?.WISLE_RPC_LEGACY_IMAGE, '1', 'production-image must explicitly set WISLE_RPC_LEGACY_IMAGE=1 via step env (not npm -- args)')
  assert.match(imageStep.run, /npm run check:cloud-rpc -- --cloud --published/)
  assert.match(imageStep.run, /npm run test:cloud-image/)
  assert.equal(String(imageStep.run).includes('--legacy-image'), false, 'do not pass --legacy-image via npm run args on an && script')

  const probe = readFileSync(new URL('./cloud-rpc/runtime-probe.mjs', import.meta.url), 'utf8')
  assert.match(probe, /\/opt\/wisle\/harness\/rpc-manifest\.json/)
  assert.match(probe, /assert\.equal\(process\.env\.WISLE_RPC_LEGACY_IMAGE, '1', 'Missing image RPC manifest'\)/)
  assert.match(probe, /assert\.equal\(installed\.revision, contract\.revision\)/)
  assert.match(probe, /assert\.ok\(installed\.methods\.includes\(name\), name\)/)
})
