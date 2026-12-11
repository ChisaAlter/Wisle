import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { parse as load } from 'yaml'
import { applyEventScope, applyReleaseScope, parseTargetedHarnessArgs, selectChecks, selectHarnessTargets, versionChanged } from './ci-scope.mjs'
import { modules as mutationModules } from './mutation/critical-boundaries.mjs'

const EMPTY = {
  product: false,
  packaging: false,
  macos: false,
  launcher: false,
  harness: false,
  harness_full: false,
  vendor_plugins: false,
  whale_web: false,
  tools: false,
  motion: false,
}

const scope = (overrides = {}) => ({ ...EMPTY, ...overrides })

test('desktop IPC changes select product and tools checks without PR packaging', () => {
  assert.deepEqual(selectChecks(['src/main/ipc-components.js']), scope({ product: true, tools: true }))
})

test('documentation and retired governance records do not build the product', () => {
  assert.deepEqual(
    selectChecks(['docs/features/remote.md', 'README.i18n.yaml', 'vendor/deepseek-harness/docs/testing.md', '.github/pull_request_template.md']),
    EMPTY,
  )
})

test('desktop code gets product and typecheck checks without PR installer packaging or upstream matrix', () => {
  assert.deepEqual(selectChecks(['src/main/update.js']), scope({ product: true, tools: true }))
  assert.deepEqual(selectChecks(['src/launcher/components/index.js', 'src/main/update.test.js']), scope({ product: true, launcher: true, tools: true }))
})

test('desktop CI scheduling changes run Windows packaging and tools without rebuilding the upstream matrix', () => {
  assert.deepEqual(selectChecks(['.github/workflows/test.yml', 'scripts/ci-scope.mjs']), scope({ product: true, packaging: true, macos: true, launcher: true, tools: true }))
  assert.equal(selectChecks(['.github/workflows/test.yml', 'vendor/deepseek-harness/apps/web/src/index.ts']).harness, true)
  assert.equal(selectChecks(['.github/workflows/test.yml', 'vendor/deepseek-harness/apps/web/src/index.ts']).harness_full, true)
})

test('setup-whale composite action edits run full scope while Markdown and *.test.(js|mjs) files keep their routing', () => {
  assert.deepEqual(
    selectChecks(['.github/actions/setup-whale/action.yml']),
    scope({ product: true, packaging: true, macos: true, launcher: true, harness: true, harness_full: true, whale_web: true, tools: true }),
  )
  assert.deepEqual(selectChecks(['.github/actions/setup-whale/README.md']), EMPTY)
  for (const testFile of ['.github/actions/setup-whale/helper.test.js', '.github/actions/setup-whale/helper.test.mjs']) {
    assert.deepEqual(selectChecks([testFile]), scope({ product: true }))
  }
  assert.deepEqual(selectChecks(['.nvmrc.bak', 'package.json.template', 'package-lock.json.backup']), EMPTY)
})

test('relocated ACP source and tests retain plugin checks while its docs stay lightweight', () => {
  for (const file of ['dsh-acp/lib/index.js', 'dsh-acp/tests/plugin.test.mjs']) {
    assert.deepEqual(selectChecks([file]), scope({ product: true, vendor_plugins: true }))
  }
  assert.deepEqual(selectChecks(['dsh-acp/README.md']), EMPTY)
})

test('leaf harness packages select targeted tests while shared/core harness changes run full suites', () => {
  const leafFiles = [
    'vendor/deepseek-harness/packages/client/ui-sidebar/src/client/SidebarRoot.module.css',
    'vendor/deepseek-harness/packages/host/open-in-app/src/resolver.ts',
  ]
  assert.deepEqual(selectChecks(leafFiles), scope({ product: true, harness: true, whale_web: true, tools: true }))
  assert.equal(selectHarnessTargets(leafFiles), 'packages/client/ui-sidebar packages/host/open-in-app')

  const leafWithDesktop = [...leafFiles, 'src/main/update.js']
  assert.equal(selectChecks(leafWithDesktop).harness_full, false)
  assert.equal(selectHarnessTargets(leafWithDesktop), 'packages/client/ui-sidebar packages/host/open-in-app')

  const manyLeaves = Array.from({ length: 7 }, (_, i) => `vendor/deepseek-harness/packages/client/ui-leaf-${i}/src/index.ts`)
  assert.equal(selectChecks(manyLeaves).harness_full, true)
  assert.equal(selectHarnessTargets(manyLeaves), '')

  assert.equal(selectChecks(['vendor/deepseek-harness/packages/client/ui-theme/src/optical-material.ts']).harness_full, true)
  assert.equal(selectChecks(['vendor/deepseek-harness/packages/core/session/src/index.ts']).harness_full, true)
  assert.equal(selectChecks(['vendor/deepseek-harness/packages/client/web/src/boot.ts']).motion, true)
  assert.equal(selectChecks(['vendor/deepseek-harness/packages/core/session/src/index.ts']).motion, false)

  assert.deepEqual(parseTargetedHarnessArgs('packages/client/ui-sidebar packages/host/open-in-app'), [
    'packages/client/ui-sidebar/',
    'packages/host/open-in-app/',
  ])
  assert.throws(() => parseTargetedHarnessArgs(''), /Expected at least one targeted harness package/)
  assert.throws(() => parseTargetedHarnessArgs('packages/client/../core'), /Invalid harness target/)
  assert.throws(() => parseTargetedHarnessArgs('packages/core/session'), /Invalid harness target/)
})

test('truth table routes packaging, harness, vendor_plugins, whale_web, native motion and root manifests accurately', () => {
  const cases = [
    ['docs/** markdown', ['docs/features/remote.md'], EMPTY],
    ['AGENTS.md', ['AGENTS.md'], scope({ tools: true })],
    ['plugin README.md', ['vendor/dsh-whale/README.md'], EMPTY],
    ['src/main/update.js', ['src/main/update.js'], scope({ product: true, tools: true })],
    ['src/native/window-acrylic.cpp', ['src/native/window-acrylic.cpp'], scope({ product: true, motion: true })],
    ['scripts/build-window-acrylic.cjs', ['scripts/build-window-acrylic.cjs'], scope({ product: true, packaging: true, macos: true, launcher: true, tools: true, motion: true })],
    ['scripts/after-pack.js', ['scripts/after-pack.js'], scope({ product: true, packaging: true, macos: true, launcher: true, tools: true })],
    ['build/installer.nsh', ['build/installer.nsh'], scope({ product: true, packaging: true, macos: true, launcher: true })],
    ['root package.json', ['package.json'], scope({ product: true, packaging: true, macos: true, launcher: true, tools: true, motion: true })],
    ['root package-lock.json', ['package-lock.json'], scope({ product: true, packaging: true, macos: true, launcher: true, tools: true, motion: true })],
    ['.nvmrc', ['.nvmrc'], scope({ product: true, harness: true, harness_full: true, whale_web: true, tools: true })],
    ['deepseek-harness core source', ['vendor/deepseek-harness/packages/core/session/src/index.ts'], scope({ product: true, harness: true, harness_full: true, whale_web: true, tools: true })],
    ['deepseek-harness web shell source', ['vendor/deepseek-harness/packages/client/web/src/index.ts'], scope({ product: true, harness: true, harness_full: true, whale_web: true, tools: true, motion: true })],
    ['deepseek-harness leaf UI source', ['vendor/deepseek-harness/packages/client/ui-sidebar/src/index.ts'], scope({ product: true, harness: true, whale_web: true, tools: true })],
    ['vendor/harness-upstream.json', ['vendor/harness-upstream.json'], scope({ product: true, harness: true, harness_full: true, whale_web: true, tools: true })],
    ['src/shared/harness-desktop-forks.js', ['src/shared/harness-desktop-forks.js'], scope({ product: true, harness: true, harness_full: true, whale_web: true, tools: true })],
    ['vendor/dsh-whale client tsx', ['vendor/dsh-whale/src/client/BotSidebarCard.tsx'], scope({ product: true, vendor_plugins: true, whale_web: true, tools: true })],
    ['vendor/dsh-project/lib/runner.js', ['vendor/dsh-project/lib/runner.js'], scope({ product: true, vendor_plugins: true, tools: true })],
    ['vendor/dsh-im/src/index.js', ['vendor/dsh-im/src/index.js'], scope({ product: true, vendor_plugins: true, tools: true })],
    ['vendor/chisacode-remote server ts', ['vendor/chisacode-remote/packages/server/src/index.ts'], scope({ product: true, vendor_plugins: true, tools: true })],
    ['dsh-acp/lib/index.js', ['dsh-acp/lib/index.js'], scope({ product: true, vendor_plugins: true })],
    ['scripts/setup-harness.js', ['scripts/setup-harness.js'], scope({ product: true, harness: true, harness_full: true, whale_web: true, tools: true })],
  ]
  for (const [label, files, expected] of cases) {
    assert.deepEqual(selectChecks(files), expected, label)
  }
  assert.ok(Object.values(selectChecks([], { manual: true })).every(Boolean))

  const mainDesktop = applyEventScope(selectChecks(['src/main/update.js']), { mainPush: true })
  assert.equal(mainDesktop.packaging, true, 'main push touching product must build installers')
  assert.equal(mainDesktop.launcher, true, 'main push touching product must build launcher installer')
  assert.equal(mainDesktop.macos, false, 'non-release main push without macOS/packaging changes must not trigger macOS runner')

  const mainLeafHarness = applyEventScope(selectChecks(['vendor/deepseek-harness/packages/client/ui-sidebar/src/index.ts']), { mainPush: true })
  assert.equal(mainLeafHarness.packaging, true)
  assert.equal(mainLeafHarness.harness_full, true, 'main push touching harness must run full harness suites')

  const mainDocs = applyEventScope(selectChecks(['docs/features/remote.md']), { mainPush: true })
  assert.equal(mainDocs.packaging, false)
  assert.equal(mainDocs.launcher, false)
  assert.equal(mainDocs.macos, false)

  const rel = applyReleaseScope(selectChecks(['src/main/update.js']), true)
  assert.deepEqual(
    { packaging: rel.packaging, macos: rel.macos, launcher: rel.launcher, harness: rel.harness, harness_full: rel.harness_full, whale_web: rel.whale_web, motion: rel.motion, release: rel.release },
    { packaging: true, macos: true, launcher: true, harness: true, harness_full: true, whale_web: true, motion: true, release: true },
  )
})

test('vendor content changes gate the tools job that runs the provenance check', () => {
  assert.equal(selectChecks(['vendor/dsh-pad/lib/index.js']).tools, true)
  assert.equal(selectChecks(['vendor/provenance.json']).tools, true)
  const ci = load(readFileSync(new URL('../.github/workflows/test.yml', import.meta.url), 'utf8'))
  assert.ok(ci.jobs.tools.steps.some(s => s.run === 'npm run check:vendor'))
})

test('registered generated artifacts and their inputs gate the tools job', () => {
  for (const file of [
    'mobile/web/chisacode/entry.mjs',
    'mobile/web/chisacode/daemon-client.bundle.js',
    'src/renderer/welcome/welcome.js',
    'assets/icon.svg',
    'dsh-acp/tools/runtime-build/entry.ts',
    'dsh-acp/client-src/index.js',
    'dsh-acp/client/client.js',
  ]) {
    assert.equal(selectChecks([file]).tools, true, file)
  }
  const ci = load(readFileSync(new URL('../.github/workflows/test.yml', import.meta.url), 'utf8'))
  assert.ok(ci.jobs.tools.steps.some(s => s.run === 'npm run check:generated'))
})

test('lint config and its suppression ledger select product and tools checks', () => {
  assert.deepEqual(selectChecks(['eslint.config.mjs']), scope({ product: true, tools: true }))
  assert.deepEqual(selectChecks(['eslint-suppressions.json']), scope({ product: true, tools: true }))
})

test('tool test edits run independently and manual builds have full scope', () => {
  assert.deepEqual(
    selectChecks(['scripts/release-download.test.mjs', 'scripts/verify-md-links.mjs', 'scripts/check-regression-guards.mjs', 'scripts/lib/cnb-client.mjs', 'scripts/publish-release.mjs', 'scripts/publish-macos-supplement.mjs', 'scripts/sync-magpie-cnb.mjs', '.github/workflows/cnb-mirror.yml', '.github/workflows/magpie-cnb-mirror.yml']),
    scope({ tools: true }),
  )
  assert.ok(Object.values(selectChecks([], { manual: true })).every(Boolean))
  const ci = load(readFileSync(new URL('../.github/workflows/test.yml', import.meta.url), 'utf8'))
  assert.ok(ci.jobs.scope.steps.some(s => s.run === 'node scripts/verify-md-links.mjs'))
  assert.ok(ci.jobs.scope.steps.some(s => s.run === 'node scripts/check-regression-guards.mjs'))
  assert.ok(ci.jobs.tools.steps.some(s => s.run === 'npm run lint'))
})

test('the main push that bumps the version also builds the macOS installer', () => {
  assert.equal(versionChanged('{"version":"0.3.14"}', '{"version":"0.3.15"}'), true)
  assert.equal(versionChanged('{"version":"0.3.14","a":1}', '{"version":"0.3.14","a":2}'), false)
  const raw = readFileSync(new URL('../.github/workflows/test.yml', import.meta.url), 'utf8')
  const ci = load(raw)
  assert.equal(/needs\.scope\.outputs\.vendor\b/.test(raw), false, 'stale scope.outputs.vendor must be removed')
  assert.deepEqual(Object.keys(ci.jobs.scope.outputs).sort(), [...Object.keys(selectChecks([])), 'harness_targets', 'release'].sort())
  assert.equal(ci.jobs.scope.outputs.release, '${{ steps.changes.outputs.release }}')
  assert.equal(ci.jobs.macos.needs, 'scope')
  assert.match(ci.jobs.macos.if, /needs\.scope\.outputs\.release == 'true'/)
  assert.match(ci.jobs.macos.if, /github\.event_name == 'workflow_dispatch' && inputs\.include_macos/)
  assert.equal(ci.jobs.result.name, 'CI')
  assert.equal(ci.jobs.result.if, 'always()')
  for (const [jobName, job] of Object.entries(ci.jobs)) {
    assert.ok(!job['continue-on-error'], `${jobName} must not swallow failures with continue-on-error`)
    if (jobName === 'result') continue
    assert.ok(ci.jobs.result.needs.includes(jobName), `result.needs missing ${jobName}`)
  }
  assert.equal(ci.jobs.result.steps.length, 1, 'result job must keep a single aggregation step')
  const resultStep = ci.jobs.result.steps[0]
  assertActiveStep(resultStep)
  assert.equal(resultStep.env?.RESULTS, '${{ toJSON(needs) }}', 'result step must consume needs outcomes')
  const match = /node --input-type=module -e '([\s\S]+)'/.exec(resultStep.run || '')
  assert.ok(match, 'result job must run inline status aggregation script')
  const runResultScript = (results) => spawnSync(process.execPath, ['--input-type=module', '-e', match[1]], {
    env: { ...process.env, RESULTS: JSON.stringify(results) },
    encoding: 'utf8',
  })
  const baseResults = Object.fromEntries(ci.jobs.result.needs.map(name => [name, { result: 'success' }]))
  assert.equal(runResultScript({ ...baseResults, 'windows-harness': { result: 'skipped' } }).status, 0)
  assert.equal(runResultScript({ ...baseResults, 'windows-harness': { result: 'failure' } }).status, 1)
  assert.equal(runResultScript({ ...baseResults, 'windows-harness': { result: 'cancelled' } }).status, 1)
})

test('only Windows desktop checks run automatically on unrelated development changes while macOS runs when scoped', () => {
  const ci = load(readFileSync(new URL('../.github/workflows/test.yml', import.meta.url), 'utf8'))
  assert.equal(ci.jobs.windows.if, "needs.scope.outputs.product == 'true'")

  const linuxJob = ci.jobs['linux-tests']
  assert.equal(linuxJob['runs-on'], 'ubuntu-latest')
  assert.equal(linuxJob.needs, 'scope')
  assert.equal(ci.on.workflow_dispatch.inputs.include_linux_tests.type, 'boolean')
  assert.equal(ci.on.workflow_dispatch.inputs.include_linux_tests.default, false)
  assert.equal(linuxJob.if, "github.event_name == 'workflow_dispatch' && inputs.include_linux_tests")
  assert.ok(linuxJob.steps.some(s => /npm test$/.test(s.run || '')))
  assert.ok(ci.jobs.result.needs.includes('linux-tests'))

  const macTestsJob = ci.jobs['macos-tests']
  assert.equal(macTestsJob['runs-on'], 'macos-latest')
  assert.equal(macTestsJob.needs, 'scope')
  assert.equal(ci.on.workflow_dispatch.inputs.include_macos_tests.type, 'boolean')
  assert.equal(ci.on.workflow_dispatch.inputs.include_macos_tests.default, false)
  assert.match(macTestsJob.if, /github\.event_name == 'workflow_dispatch' && inputs\.include_macos_tests && !inputs\.include_macos/)
  assert.match(macTestsJob.if, /needs\.scope\.outputs\.macos == 'true' && needs\.scope\.outputs\.packaging != 'true' && needs\.scope\.outputs\.release != 'true'/)
  assert.ok(macTestsJob.steps.some(s => /npm test$/.test(s.run || '')))
  assert.ok(ci.jobs.result.needs.includes('macos-tests'))
})

test('development CI produces release assets on packaging runs; release has no rebuild and no PR trigger', () => {
  const ci = load(readFileSync(new URL('../.github/workflows/test.yml', import.meta.url), 'utf8'))
  const release = load(readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8'))
  assert.ok(Object.hasOwn(ci.on, 'pull_request'))
  assert.deepEqual(ci.on.push.branches, ['main'])
  const commands = ci.jobs.windows.steps.map(s => s.run)
  assert.ok(commands.indexOf('npm run dist') < commands.indexOf('npm run smoke:packaged'))
  const upload = ci.jobs.windows.steps.find(s => s.with?.name === 'Wisle-windows-x64')
  assert.equal(upload.if, "needs.scope.outputs.packaging == 'true'")
  assert.equal(upload.with['if-no-files-found'], 'error')
  assert.ok(release.on.workflow_run.workflows.includes(ci.name))
  assert.deepEqual(release.on.workflow_run.branches, ['main'])
  assert.equal(release.on.pull_request, undefined)
  assert.ok(release.jobs.publish.steps.some(s => s.run === 'node scripts/publish-release.mjs'))
  assert.ok(!release.jobs.publish.steps.some(s => /npm (test|run (dist|setup:harness))/.test(s.run || '')))
})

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

test('windows-harness supports targeted leaf PR runs and full suites while windows gates packaging', () => {
  const ci = load(readFileSync(new URL('../.github/workflows/test.yml', import.meta.url), 'utf8'))
  const targetedCmd = 'node scripts/ci-scope.mjs --run-targeted-harness'
  const guiCmd = 'node node_modules/pnpm/bin/pnpm.mjs --dir vendor/deepseek-harness run test:gui'
  const coreCmd = 'node node_modules/pnpm/bin/pnpm.mjs --dir vendor/deepseek-harness exec vitest run packages/core/agent-loop packages/core/session packages/core/tools packages/llm packages/api/session-controller packages/api/workspace-controller packages/fs/tool-fs packages/workspace packages/session/session-projection-cache packages/subagent/subagent packages/boot/app-boot/tests/desktop-market.spec.ts packages/boot/app-boot/tests/desktop-pad.spec.ts --maxWorkers 2'
  const malformedCmd = 'node node_modules/pnpm/bin/pnpm.mjs --dir vendor/deepseek-harness exec vitest run --config vitest.snapshot.config.ts snapshots/session/headless.snapshot.ts -t "replays malformed-tool-call-retry"'
  const hardeningCmd = 'node node_modules/pnpm/bin/pnpm.mjs --dir vendor/deepseek-harness exec vitest run packages/compaction/compaction-basic packages/compaction/compaction-image-offload packages/compaction/compaction-tool-result-pruner packages/spill/spill-policy packages/fs/fs-observation-policy packages/fs/tool-fs-search packages/fs/tool-str-replace-editor packages/plan/plan-mode packages/todo/tool-todo packages/mcp/mcp-client packages/lsp/lsp packages/lsp/lsp-stdio packages/lsp/tool-lsp packages/subagent/tool-subagent packages/subagent/tool-subagent-control packages/subagent/subagent-dsh-sdk packages/team/tool-agent-team packages/context/time-context packages/skill/skill-filesystem packages/subprocess/subprocess-local/tests/native-windows.spec.ts packages/subprocess/subprocess-local/tests/windows-inspector.spec.ts packages/sandbox/sandbox-windows-acl/tests/acl-failure-paths.spec.ts packages/sandbox/sandbox-windows-acl/tests/acl-skill.spec.ts packages/sandbox/sandbox-windows-acl/tests/ffi.spec.ts packages/sandbox/sandbox-windows-acl/tests/grant-failure-paths.spec.ts packages/sandbox/sandbox-windows-acl/tests/index-failure-paths.spec.ts packages/sandbox/sandbox-windows-acl/tests/path-boundary.spec.ts packages/sandbox/sandbox-windows-acl/tests/provider-chain.spec.ts packages/sandbox/sandbox-windows-acl/tests/workspace-sid.spec.ts --maxWorkers 2'
  const harnessCommands = [guiCmd, coreCmd, malformedCmd, hardeningCmd]

  const wh = ci.jobs['windows-harness']
  assert.equal(wh.needs, 'scope')
  assert.equal(wh['runs-on'], 'windows-latest')
  assert.equal(wh.if, "needs.scope.outputs.harness == 'true'")
  const whRuns = wh.steps.map(s => String(s.run || '').trim())
  const npmCiIdx = whRuns.indexOf('npm ci')
  const setupHarnessIdx = whRuns.indexOf('npm run setup:harness')
  const prepareWhaleUiIdx = whRuns.indexOf('npm run prepare:whale-ui')
  assert.ok(npmCiIdx >= 0 && setupHarnessIdx > npmCiIdx, 'windows-harness must run npm ci before setup:harness')
  assert.ok(prepareWhaleUiIdx > setupHarnessIdx, 'windows-harness must run prepare:whale-ui after setup:harness')
  for (const idx of [npmCiIdx, setupHarnessIdx, prepareWhaleUiIdx]) assertActiveStep(wh.steps[idx])

  const targetedIdx = whRuns.indexOf(targetedCmd)
  assert.ok(targetedIdx > prepareWhaleUiIdx, 'windows-harness must run targeted leaf package tests after prepare:whale-ui')
  assertActiveStep(wh.steps[targetedIdx], "needs.scope.outputs.harness_full != 'true' && needs.scope.outputs.harness_targets != ''")

  for (const cmd of harnessCommands) {
    const stepIdx = whRuns.indexOf(cmd)
    assert.ok(stepIdx > prepareWhaleUiIdx, `windows-harness missing or misordered command: ${cmd}`)
    assertActiveStep(wh.steps[stepIdx], "needs.scope.outputs.harness_full == 'true'")
  }
  const hardeningStep = wh.steps.find(s => String(s.run || '').trim() === hardeningCmd)
  assert.equal(hardeningStep.env?.DSH_COVERAGE_TEST_TIMEOUT_MS, '15000')

  assert.ok(
    splitLogicalShellCommands('echo pre\nnode node_modules/pnpm/bin/pnpm.mjs `\r\n  --dir vendor/deepseek-harness run test:gui').some(line => line.includes(guiCmd)),
    'multiline backtick continuation must still detect duplicate moved suite',
  )
  const winSteps = ci.jobs.windows.steps
  const winCommandLines = winSteps.flatMap(s => splitLogicalShellCommands(s.run))
  for (const cmd of harnessCommands) {
    assert.equal(winCommandLines.some(line => line.includes(cmd)), false, `windows should no longer run moved Harness suite: ${cmd}`)
  }
  const retainedWinChecks = [
    ['npm run lint', "needs.scope.outputs.tools != 'true'"],
    ['npm test', undefined],
    ['node scripts/eval-harness.mjs --mode offline', undefined],
    ['node scripts/check-skip-compose-contract.js vendor/deepseek-harness', "needs.scope.outputs.harness == 'true' || needs.scope.outputs.vendor_plugins == 'true'"],
    ['node scripts/check-built-shell.mjs', "needs.scope.outputs.harness == 'true' || needs.scope.outputs.vendor_plugins == 'true'"],
    ['node scripts/run-window-motion-qa.mjs', "needs.scope.outputs.motion == 'true'"],
    ['npm run dist', "needs.scope.outputs.packaging == 'true'"],
    ['npm run smoke:packaged', "needs.scope.outputs.packaging == 'true'"],
  ]
  for (const [expected, expectedIf] of retainedWinChecks) {
    const step = winSteps.find(s => splitLogicalShellCommands(s.run).includes(expected))
    assert.ok(step, `windows missing ${expected}`)
    assertActiveStep(step, expectedIf)
  }
})

test('CSS static gates run before heavy installs in windows and web jobs', () => {
  const ci = load(readFileSync(new URL('../.github/workflows/test.yml', import.meta.url), 'utf8'))

  const winSteps = ci.jobs.windows.steps
  const setupWhaleIdx = winSteps.findIndex(s => s.uses === './.github/actions/setup-whale')
  const cssInvalidationIdx = winSteps.findIndex(s => String(s.run || '').trim() === 'node --test src/shared/harness-css-invalidation.test.js')
  const winNpmCiIdx = winSteps.findIndex(s => String(s.run || '').trim() === 'npm ci')
  assert.ok(setupWhaleIdx >= 0 && cssInvalidationIdx > setupWhaleIdx && cssInvalidationIdx < winNpmCiIdx)
  assert.equal(winSteps[cssInvalidationIdx].if, undefined)
  assert.ok(!winSteps[cssInvalidationIdx]['continue-on-error'])

  const webSteps = ci.jobs.web.steps
  const webRuns = webSteps.map(s => String(s.run || '').trim())
  const webSetupHarnessIdx = webRuns.indexOf('npm run setup:harness')
  const cornerShapeIdx = webRuns.indexOf('node node_modules/pnpm/bin/pnpm.mjs --dir vendor/deepseek-harness exec vitest run packages/client/ui-theme/tests/corner-shape-styles.client.spec.ts')
  const firstPlaywrightIdx = webRuns.findIndex(r => r.includes('playwright install'))
  assert.ok(webSetupHarnessIdx >= 0 && cornerShapeIdx > webSetupHarnessIdx && cornerShapeIdx < firstPlaywrightIdx)
  assert.equal(webSteps[cornerShapeIdx].if, undefined)
  assert.ok(!webSteps[cornerShapeIdx]['continue-on-error'])
})

test('guard helper modules, cursor rules, agent policy files, and knip config stay in the tooling CI lane', () => {
  for (const file of [
    'knip.json',
    '.cursor/rules/example.mdc',
    'AGENTS.md',
    'CLAUDE.md',
    'GEMINI.md',
    '.devin/skills/dshd-checks/SKILL.md',
    'scripts/check-project-guards.mjs',
  ]) {
    assert.deepEqual(selectChecks([file]), scope({ tools: true }), file)
  }
  const ci = load(readFileSync(new URL('../.github/workflows/test.yml', import.meta.url), 'utf8'))
  assert.ok(ci.jobs.tools.steps.some(s => String(s.run || '').includes('npm run check:guards')))
  assert.ok(ci.jobs.tools.steps.some(s => s.run === 'npm run check:unused'))
})

test('all 11 previously omitted packaging scripts trigger packaging, macos, and launcher scopes', () => {
  const packagingScripts = [
    'scripts/production-runtime.js',
    'scripts/runtime-archive.js',
    'scripts/runtime-instance-graph.js',
    'scripts/install-harness.cjs',
    'scripts/build-window-acrylic.cjs',
    'scripts/build-bg-desktop-host.cjs',
    'scripts/lib/windows-integrity.cjs',
    'scripts/check-harness-client-freshness.mjs',
    'scripts/check-mac-icon.js',
    'scripts/plugin-build-esbuild.mjs',
    'scripts/smoke-workspace.mjs',
  ]
  for (const file of packagingScripts) {
    const s = selectChecks([file])
    assert.equal(s.packaging, true, `${file} must trigger packaging`)
    assert.equal(s.macos, true, `${file} must trigger macos`)
    assert.equal(s.launcher, true, `${file} must trigger launcher`)
    assert.equal(s.product, true, `${file} must trigger product`)
    assert.equal(s.tools, true, `${file} must trigger tools`)
  }
})

test('macos and launcher scopes route PRs accurately without triggering macOS on unrelated edits', () => {
  // Unrelated renderer and docs edits do not trigger macos or launcher
  assert.deepEqual(selectChecks(['src/renderer/app.js']), scope({ product: true, tools: true }))
  assert.deepEqual(selectChecks(['docs/README.md']), EMPTY)

  // macOS platform source/test edits trigger macos without packaging (routes to macos-tests)
  assert.deepEqual(selectChecks(['src/main/smoke/macos-chrome.js']), scope({ product: true, macos: true, tools: true }))
  assert.deepEqual(selectChecks(['src/main/smoke/macos-chrome.test.js']), scope({ product: true, macos: true }))
  assert.deepEqual(selectChecks(['scripts/render-icon.js']), scope({ product: true, macos: true, tools: true }))

  // Packaging and icon/macOS build files trigger both macos and packaging (routes to macos job)
  for (const file of ['scripts/check-mac-icon.js', 'scripts/after-pack.js', 'assets/icon.png', 'electron-builder.launcher.yml']) {
    const s = selectChecks([file])
    assert.equal(s.macos, true, `${file} must set macos=true`)
    assert.equal(s.packaging, true, `${file} must set packaging=true`)
    assert.equal(s.launcher, true, `${file} must set launcher=true`)
  }

  // Launcher source/test edits trigger launcher without full desktop packaging
  assert.deepEqual(selectChecks(['src/main-launcher/index.js']), scope({ product: true, launcher: true, tools: true }))
  assert.deepEqual(selectChecks(['src/main-launcher/tray.test.js']), scope({ product: true, launcher: true }))
  assert.deepEqual(selectChecks(['src/launcher/runtime-install.js']), scope({ product: true, launcher: true, tools: true }))
  assert.deepEqual(selectChecks(['build/installer.nsh']), scope({ product: true, packaging: true, macos: true, launcher: true }))
})

test('windows-launcher job and macos PR gating are wired into Development CI with separate launcher updater channel', () => {
  const ci = load(readFileSync(new URL('../.github/workflows/test.yml', import.meta.url), 'utf8'))
  assert.equal(ci.jobs.scope.outputs.macos, '${{ steps.changes.outputs.macos }}')
  assert.equal(ci.jobs.scope.outputs.launcher, '${{ steps.changes.outputs.launcher }}')

  assert.match(ci.jobs.macos.if, /github\.event_name != 'workflow_dispatch' && needs\.scope\.outputs\.macos == 'true' && needs\.scope\.outputs\.packaging == 'true'/)

  const wl = ci.jobs['windows-launcher']
  assert.ok(wl, 'windows-launcher job must exist')
  assert.equal(wl.needs, 'scope')
  assert.equal(wl['runs-on'], 'windows-latest')
  assert.equal(
    wl.if,
    "needs.scope.outputs.launcher == 'true' || needs.scope.outputs.packaging == 'true' || needs.scope.outputs.release == 'true'",
  )
  assert.ok(ci.jobs.result.needs.includes('windows-launcher'))
  const buildIdx = wl.steps.findIndex(s => String(s.run || '').trim() === 'npm run dist:launcher')
  const verifyIdx = wl.steps.findIndex(s => String(s.run || '').includes('Wisle-Launcher-Setup-') && String(s.run || '').includes('launcher.yml'))
  const uploadIdx = wl.steps.findIndex(s => s.with?.name === 'Wisle-launcher-windows-x64')
  assert.ok(buildIdx >= 0 && verifyIdx > buildIdx && uploadIdx > verifyIdx, 'windows-launcher must build, verify, and upload in order')
  const upload = wl.steps[uploadIdx]
  assert.equal(upload.with['if-no-files-found'], 'error')
  assert.match(upload.with.path, /dist-launcher\/Wisle-Launcher-Setup-\*\.exe/)
  assert.match(upload.with.path, /dist-launcher\/Wisle-Launcher-Setup-\*\.exe\.blockmap/)
  assert.match(upload.with.path, /dist-launcher\/launcher\.yml/)

  const launcherBuilder = load(readFileSync(new URL('../electron-builder.launcher.yml', import.meta.url), 'utf8'))
  assert.equal(launcherBuilder.publish?.[0]?.channel, 'launcher')
})

test('mutation-gated test edits trigger tools and product while unrelated tests keep tools false', () => {
  assert.ok(mutationModules.length > 0, 'expected at least one mutation-gated module')
  for (const item of mutationModules) {
    assert.deepEqual(
      selectChecks([item.test]),
      scope({ product: true, tools: true }),
      `${item.test} must enable product and tools`,
    )
  }
  for (const unrelatedTest of ['src/main/update.test.js', 'src/preload/file-preview.test.js']) {
    assert.deepEqual(
      selectChecks([unrelatedTest]),
      scope({ product: true }),
      `${unrelatedTest} should not trigger tools`,
    )
  }
  const ci = load(readFileSync(new URL('../.github/workflows/test.yml', import.meta.url), 'utf8'))
  assert.ok(ci.jobs.tools.steps.some(s => s.run === 'npm run check:mutation'))
})
