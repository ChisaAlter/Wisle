import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse as load } from 'yaml'
import { applyEventScope, applyReleaseScope, loadHarnessReverseDeps, parseTargetedHarnessArgs, selectChecks, selectHarnessTargets, versionChanged } from './ci-scope.mjs'
import { modules as mutationModules } from './mutation/critical-boundaries.mjs'

const EMPTY = {
  product: false,
  packaging: false,
  harness: false,
  harness_full: false,
  vendor_plugins: false,
  whale_web: false,
  remote: false,
  tools: false,
  motion: false,
  android: false,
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
  assert.deepEqual(selectChecks(['src/launcher/components/index.js', 'src/main/update.test.js']), scope({ product: true, tools: true }))
})

test('desktop CI scheduling changes run Windows packaging and tools without rebuilding the upstream matrix', () => {
  assert.deepEqual(selectChecks(['.github/workflows/test.yml', 'scripts/ci-scope.mjs']), scope({ product: true, packaging: true, tools: true }))
  assert.equal(selectChecks(['.github/workflows/test.yml', 'vendor/deepseek-harness/apps/web/src/index.ts']).harness, true)
  assert.equal(selectChecks(['.github/workflows/test.yml', 'vendor/deepseek-harness/apps/web/src/index.ts']).harness_full, true)
})

test('setup-whale composite action edits run full scope while Markdown and *.test.(js|mjs) files keep their routing', () => {
  assert.deepEqual(
    selectChecks(['.github/actions/setup-whale/action.yml']),
    scope({ product: true, packaging: true, harness: true, harness_full: true, whale_web: true, tools: true }),
  )
  assert.deepEqual(selectChecks(['.github/actions/setup-whale/README.md']), EMPTY)
  for (const testFile of ['.github/actions/setup-whale/helper.test.js', '.github/actions/setup-whale/helper.test.mjs']) {
    assert.deepEqual(selectChecks([testFile]), scope({ product: true }))
  }
  assert.deepEqual(selectChecks(['.nvmrc.bak', 'package.json.template', 'package-lock.json.backup']), EMPTY)
})

test('relocated ACP source and tests retain plugin and tools checks while its docs stay lightweight', () => {
  for (const file of ['dsh-acp/lib/index.js', 'dsh-acp/tests/plugin.test.mjs']) {
    assert.deepEqual(selectChecks([file]), scope({ product: true, vendor_plugins: true, tools: true }))
  }
  assert.deepEqual(selectChecks(['dsh-acp/README.md']), EMPTY)
})

test('leaf harness packages select targeted tests while shared/core harness changes run full suites', () => {
  const leafFiles = [
    'vendor/deepseek-harness/packages/client/ui-diff/src/index.ts',
    'vendor/deepseek-harness/packages/host/directory-picker-auto/src/index.ts',
  ]
  assert.deepEqual(selectChecks(leafFiles), scope({ product: true, harness: true, whale_web: true, tools: true }))
  assert.equal(selectHarnessTargets(leafFiles), 'packages/client/ui-diff packages/host/directory-picker-auto')

  const leafWithDesktop = [...leafFiles, 'src/main/update.js']
  assert.equal(selectChecks(leafWithDesktop).harness_full, false)
  assert.equal(selectHarnessTargets(leafWithDesktop), 'packages/client/ui-diff packages/host/directory-picker-auto')

  const manyLeaves = Array.from({ length: 7 }, (_, i) => `vendor/deepseek-harness/packages/client/ui-leaf-${i}/src/index.ts`)
  assert.equal(selectChecks(manyLeaves).harness_full, true)
  assert.equal(selectHarnessTargets(manyLeaves), '')

  assert.equal(selectChecks(['vendor/deepseek-harness/packages/client/ui-theme/src/optical-material.ts']).harness_full, true)
  assert.equal(selectChecks(['vendor/deepseek-harness/packages/core/session/src/index.ts']).harness_full, true)
  assert.equal(selectChecks(['vendor/deepseek-harness/packages/client/web/src/boot.ts']).motion, true)
  assert.equal(selectChecks(['vendor/deepseek-harness/packages/core/session/src/index.ts']).motion, false)

  assert.deepEqual(parseTargetedHarnessArgs('packages/client/ui-diff packages/host/directory-picker-auto'), [
    'packages/client/ui-diff/',
    'packages/host/directory-picker-auto/',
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
    ['src/whale-ui/viewer/index.tsx', ['src/whale-ui/viewer/index.tsx'], scope({ product: true, tools: true, android: true })],
    ['src/native/window-acrylic.cpp', ['src/native/window-acrylic.cpp'], scope({ product: true, motion: true })],
    ['scripts/build-window-acrylic.cjs', ['scripts/build-window-acrylic.cjs'], scope({ product: true, packaging: true, tools: true, motion: true })],
    ['electron-builder.launcher.yml', ['electron-builder.launcher.yml'], scope({ product: true, packaging: true })],
    ['scripts/after-pack.js', ['scripts/after-pack.js'], scope({ product: true, packaging: true, tools: true })],
    ['build/installer.nsh', ['build/installer.nsh'], scope({ product: true, packaging: true })],
    ['root package.json', ['package.json'], scope({ product: true, packaging: true, tools: true, motion: true })],
    ['root package-lock.json', ['package-lock.json'], scope({ product: true, packaging: true, tools: true, motion: true })],
    ['.nvmrc', ['.nvmrc'], scope({ product: true, harness: true, harness_full: true, whale_web: true, tools: true })],
    ['deepseek-harness core source', ['vendor/deepseek-harness/packages/core/session/src/index.ts'], scope({ product: true, harness: true, harness_full: true, whale_web: true, tools: true })],
    ['deepseek-harness web shell source', ['vendor/deepseek-harness/packages/client/web/src/index.ts'], scope({ product: true, harness: true, harness_full: true, whale_web: true, tools: true, motion: true })],
    ['deepseek-harness leaf UI source', ['vendor/deepseek-harness/packages/client/ui-diff/src/index.ts'], scope({ product: true, harness: true, whale_web: true, tools: true })],
    ['vendor/harness-upstream.json', ['vendor/harness-upstream.json'], scope({ product: true, packaging: true, harness: true, harness_full: true, whale_web: true, tools: true })],
    ['src/shared/harness-desktop-forks.js', ['src/shared/harness-desktop-forks.js'], scope({ product: true, harness: true, harness_full: true, whale_web: true, tools: true })],
    ['src/shared/harness-sync.js', ['src/shared/harness-sync.js'], scope({ product: true, harness: true, harness_full: true, whale_web: true, tools: true })],
    ['vendor/dsh-whale client tsx', ['vendor/dsh-whale/src/client/BotSidebarCard.tsx'], scope({ product: true, vendor_plugins: true, whale_web: true, tools: true })],
    ['vendor/dsh-im/src/index.js', ['vendor/dsh-im/src/index.js'], scope({ product: true, vendor_plugins: true, tools: true })],
    ['vendor/chisacode-remote server ts', ['vendor/chisacode-remote/packages/server/src/index.ts'], scope({ product: true, vendor_plugins: true, remote: true, tools: true })],
    ['dsh-acp/lib/index.js', ['dsh-acp/lib/index.js'], scope({ product: true, vendor_plugins: true, tools: true })],
    ['scripts/setup-harness.js', ['scripts/setup-harness.js'], scope({ product: true, packaging: true, harness: true, harness_full: true, whale_web: true, tools: true })],
  ]
  for (const [label, files, expected] of cases) {
    assert.deepEqual(selectChecks(files), expected, label)
  }
  assert.ok(Object.values(selectChecks([], { manual: true })).every(Boolean))

  const mainDesktop = applyEventScope(selectChecks(['src/main/update.js']), { mainPush: true })
  assert.equal(mainDesktop.packaging, true, 'main push touching product must build installers')

  const mainLeafHarness = applyEventScope(selectChecks(['vendor/deepseek-harness/packages/client/ui-diff/src/index.ts']), { mainPush: true })
  assert.equal(mainLeafHarness.packaging, true)
  assert.equal(mainLeafHarness.harness_full, true, 'main push touching harness must run full harness suites')

  const mainDocs = applyEventScope(selectChecks(['docs/features/remote.md']), { mainPush: true })
  assert.equal(mainDocs.packaging, false)

  const rel = applyReleaseScope(selectChecks(['src/main/update.js']), true)
  assert.deepEqual(
    {
      packaging: rel.packaging,
      harness: rel.harness,
      harness_full: rel.harness_full,
      vendor_plugins: rel.vendor_plugins,
      whale_web: rel.whale_web,
      remote: rel.remote,
      motion: rel.motion,
      android: rel.android,
      release: rel.release,
    },
    {
      packaging: true,
      harness: true,
      harness_full: true,
      vendor_plugins: true,
      whale_web: true,
      remote: true,
      motion: true,
      android: false,
      release: true,
    },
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
  const toolsRuns = ci.jobs.tools.steps.map(s => String(s.run || '').trim())
  const installWhaleUiIdx = toolsRuns.indexOf('node node_modules/pnpm/bin/pnpm.mjs install --dir src/whale-ui --ignore-workspace --frozen-lockfile --ignore-scripts')
  const typecheckWhaleUiIdx = toolsRuns.indexOf('npm run typecheck:whale-ui')
  assert.ok(installWhaleUiIdx >= 0 && typecheckWhaleUiIdx > installWhaleUiIdx, 'tools job must install src/whale-ui deps before npm run typecheck:whale-ui')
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

test('only Windows desktop checks run automatically on development changes', () => {
  const ci = load(readFileSync(new URL('../.github/workflows/test.yml', import.meta.url), 'utf8'))
  assert.equal(ci.jobs.windows.if, "needs.scope.outputs.product == 'true'")
  for (const [name, runner, input, extra] of [
    ['linux-tests', 'ubuntu-latest', 'include_linux_tests', ''],
    ['macos-tests', 'macos-latest', 'include_macos_tests', ' && !inputs.include_macos'],
  ]) {
    const job = ci.jobs[name]
    assert.equal(job['runs-on'], runner)
    assert.equal(job.needs, 'scope')
    assert.equal(ci.on.workflow_dispatch.inputs[input].type, 'boolean')
    assert.equal(ci.on.workflow_dispatch.inputs[input].default, false)
    assert.equal(job.if, `github.event_name == 'workflow_dispatch' && inputs.${input}${extra}`)
    assert.ok(job.steps.some(s => /npm test$/.test(s.run || '')))
    assert.ok(ci.jobs.result.needs.includes(name))
  }
})

test('development CI produces release assets on packaging runs; release is manual-only with no rebuild and no PR trigger', () => {
  const ci = load(readFileSync(new URL('../.github/workflows/test.yml', import.meta.url), 'utf8'))
  const release = load(readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8'))
  assert.ok(Object.hasOwn(ci.on, 'pull_request'))
  assert.deepEqual(ci.on.push.branches, ['main'])
  const commands = ci.jobs.windows.steps.map(s => s.run)
  assert.ok(commands.indexOf('npm run dist') < commands.indexOf('npm run smoke:packaged'))
  assert.equal(ci.on.workflow_dispatch.inputs.include_windows_test_signing.type, 'boolean')
  assert.equal(ci.on.workflow_dispatch.inputs.include_windows_test_signing.default, false)

  const uploadRelease = ci.jobs.windows.steps.find(s => s.with?.name === 'Wisle-windows-x64')
  assert.ok(uploadRelease, 'Wisle-windows-x64 upload step must exist')
  assert.equal(uploadRelease.if, "needs.scope.outputs.packaging == 'true'")
  assert.equal(uploadRelease.with['if-no-files-found'], 'error')
  assert.match(uploadRelease.with.path, /dist\/Wisle-Setup-\*\.exe/)
  assert.match(uploadRelease.with.path, /dist\/Wisle-Setup-\*\.exe\.blockmap/)
  assert.match(uploadRelease.with.path, /dist\/latest\.yml/)
  assert.doesNotMatch(uploadRelease.with.path, /signed/)

  const uploadChecksumIdx = ci.jobs.windows.steps.findIndex(s => s.with?.name === 'Wisle-windows-x64-checksum')
  assert.ok(uploadChecksumIdx >= 0)
  assert.equal(ci.jobs.windows.steps[uploadChecksumIdx].if, "needs.scope.outputs.packaging == 'true'")
  assert.equal(ci.jobs.windows.steps[uploadChecksumIdx].with['if-no-files-found'], 'error')

  const winSignGate = ci.jobs.windows.steps.find(s => s.id === 'win_sign')
  assert.ok(winSignGate, 'windows job must define win_sign secret check step')
  assert.equal(
    winSignGate.if,
    "github.event_name == 'workflow_dispatch' && inputs.include_windows_test_signing && github.ref == 'refs/heads/main' && needs.scope.outputs.packaging == 'true'",
  )
  assert.equal(winSignGate.env?.SIGNPATH_API_TOKEN, '${{ secrets.SIGNPATH_API_TOKEN }}')

  const submitTestSign = ci.jobs.windows.steps.find(s => String(s.uses || '').startsWith('signpath/github-action-submit-signing-request@'))
  assert.ok(submitTestSign)
  assert.equal(submitTestSign.if, "steps.win_sign.outputs.enabled == 'true'")
  assert.equal(submitTestSign.with['signing-policy-slug'], 'test-signing')

  const refreshTestStep = ci.jobs.windows.steps.find(s => s.name === 'Refresh test-signed release metadata')
  assert.ok(refreshTestStep)
  assert.equal(refreshTestStep.if, "steps.win_sign.outputs.enabled == 'true'")
  assert.match(refreshTestStep.run, /signed-test-flat/)
  assert.doesNotMatch(refreshTestStep.run, /windows-build-checksum\.json/)

  const uploadTestSigned = ci.jobs.windows.steps.find(s => s.with?.name === 'Wisle-windows-x64-test-signed')
  assert.ok(uploadTestSigned)
  assert.equal(uploadTestSigned.if, "steps.win_sign.outputs.enabled == 'true'")
  assert.equal(uploadTestSigned.with['if-no-files-found'], 'error')
  assert.match(uploadTestSigned.with.path, /signed-test-flat\/Wisle-Setup-\*\.exe/)
  assert.match(uploadTestSigned.with.path, /signed-test-flat\/Wisle-Setup-\*\.exe\.blockmap/)
  assert.match(uploadTestSigned.with.path, /signed-test-flat\/latest\.yml/)
  assert.equal(ci.jobs.windows.steps.filter(s => s.with?.name === 'Wisle-windows-x64').length, 1)

  assert.equal(release.on.workflow_run, undefined)
  assert.equal(release.on.push, undefined)
  assert.equal(release.on.pull_request, undefined)
  assert.equal(release.on.workflow_dispatch.inputs.run_id.required, true)
  assert.equal(
    release.jobs.publish.if,
    "github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main'",
  )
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
  const guiCmd = 'node node_modules/pnpm/bin/pnpm.mjs --dir vendor/deepseek-harness exec vitest run packages/client packages/host --maxWorkers 2'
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
    splitLogicalShellCommands('echo pre\nnode node_modules/pnpm/bin/pnpm.mjs `\r\n  --dir vendor/deepseek-harness exec vitest run packages/client packages/host --maxWorkers 2').some(line => line.includes(guiCmd)),
    'multiline backtick continuation must still detect duplicate moved suite',
  )
  const winSteps = ci.jobs.windows.steps
  const winCommandLines = winSteps.flatMap(s => splitLogicalShellCommands(s.run))
  for (const cmd of harnessCommands) {
    assert.equal(winCommandLines.some(line => line.includes(cmd)), false, `windows should no longer run moved Harness suite: ${cmd}`)
  }
  const retainedWinChecks = [
    ['npm run lint', "needs.scope.outputs.tools != 'true'"],
    ['node scripts/check-harness-client-freshness.mjs', "needs.scope.outputs.harness == 'true' || needs.scope.outputs.packaging == 'true'"],
    ['npm test', undefined],
    ['node --test packages/desktop-sdk/index.test.js', undefined],
    ['node scripts/eval-harness.mjs --mode offline', undefined],
    ['npm run test:plugins', "needs.scope.outputs.vendor_plugins == 'true' || needs.scope.outputs.release == 'true'"],
    ['node scripts/check-skip-compose-contract.js vendor/deepseek-harness', "needs.scope.outputs.harness == 'true' || needs.scope.outputs.vendor_plugins == 'true'"],
    ['node scripts/check-built-shell.mjs', "needs.scope.outputs.harness == 'true' || needs.scope.outputs.vendor_plugins == 'true'"],
    ['node scripts/run-window-motion-qa.mjs', "needs.scope.outputs.motion == 'true'"],
    ['node scripts/check-mac-icon.js', "needs.scope.outputs.packaging == 'true'"],
    ['npm run dist', "needs.scope.outputs.packaging == 'true'"],
    ['npm run smoke:packaged', "needs.scope.outputs.packaging == 'true'"],
    ['npm run pack:launcher', "needs.scope.outputs.packaging == 'true'"],
  ]
  for (const [expected, expectedIf] of retainedWinChecks) {
    const step = winSteps.find(s => splitLogicalShellCommands(s.run).includes(expected))
    assert.ok(step, `windows missing ${expected}`)
    assertActiveStep(step, expectedIf)
  }
  const winSmokeIdx = winSteps.findIndex(s => splitLogicalShellCommands(s.run).includes('npm run smoke:packaged'))
  const winPackLauncherIdx = winSteps.findIndex(s => String(s.run || '').trim() === 'npm run pack:launcher')
  const winVerifyLauncherIdx = winSteps.findIndex(s => String(s.run || '').includes('dist-launcher/win-unpacked/Wisle Launcher.exe'))
  assert.ok(winSmokeIdx >= 0 && winPackLauncherIdx > winSmokeIdx, 'windows must run pack:launcher as its own step after smoke:packaged')
  assert.ok(winVerifyLauncherIdx > winPackLauncherIdx, 'windows must verify launcher artifacts in a separate step after pack:launcher')
  assertActiveStep(winSteps[winVerifyLauncherIdx], "needs.scope.outputs.packaging == 'true'")
  const winSetupHarnessIdx = winSteps.findIndex(s => String(s.run || '').trim() === 'npm run setup:harness')
  const winFreshnessIdx = winSteps.findIndex(s => String(s.run || '').trim() === 'node scripts/check-harness-client-freshness.mjs')
  assert.ok(winSetupHarnessIdx >= 0 && winFreshnessIdx > winSetupHarnessIdx, 'windows must run freshness gate after setup:harness')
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
    '.githooks/pre-commit',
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

test('dynamic harness reverse-dependency graph escalates shared packages and keeps zero-consumer leaves targeted', () => {
  const reverseDeps = loadHarnessReverseDeps()
  assert.ok(reverseDeps instanceof Map, 'real harness workspace reverse-dependency map must load')
  assert.ok((reverseDeps.get('packages/client/ui-conversation')?.size ?? 0) > 0)
  assert.ok((reverseDeps.get('packages/client/ui-renderer')?.size ?? 0) > 0)

  for (const sharedPath of [
    'vendor/deepseek-harness/packages/client/ui-conversation/src/index.ts',
    'vendor/deepseek-harness/packages/client/ui-renderer/src/index.ts',
    'vendor/deepseek-harness/packages/client/ui-sidebar/src/client/SidebarRoot.module.css',
    'vendor/deepseek-harness/packages/host/open-in-app/src/resolver.ts',
  ]) {
    const result = selectChecks([sharedPath])
    assert.equal(result.harness, true, sharedPath)
    assert.equal(result.harness_full, true, sharedPath)
    assert.equal(result.packaging, false, `${sharedPath} must not trigger full installer packaging`)
    assert.equal(selectHarnessTargets([sharedPath]), '', sharedPath)
  }

  const injected = new Map([
    ['packages/client/ui-only-bundle', new Set(['packages/bundle/web-app'])],
    ['packages/client/ui-shared-custom', new Set(['packages/client/ui-consumer'])],
  ])
  const bundleOnlyFile = ['vendor/deepseek-harness/packages/client/ui-only-bundle/src/index.ts']
  assert.equal(selectChecks(bundleOnlyFile, { harnessConsumers: injected }).harness_full, false)
  assert.equal(selectHarnessTargets(bundleOnlyFile, { harnessConsumers: injected }), 'packages/client/ui-only-bundle')

  const sharedCustomFile = ['vendor/deepseek-harness/packages/client/ui-shared-custom/src/index.ts']
  assert.equal(selectChecks(sharedCustomFile, { harnessConsumers: injected }).harness_full, true)
  assert.equal(selectHarnessTargets(sharedCustomFile, { harnessConsumers: injected }), '')
})

test('harness dependency resolver fails closed to harness_full when workspace or manifests cannot be read or parsed', () => {
  const leafFile = ['vendor/deepseek-harness/packages/client/ui-leaf/src/index.ts']

  assert.equal(selectChecks(leafFile, { harnessConsumers: null }).harness_full, true)
  assert.equal(selectHarnessTargets(leafFile, { harnessConsumers: null }), '')

  const tmpRoot = mkdtempSync(join(tmpdir(), 'wisle-ci-scope-'))
  try {
    assert.equal(loadHarnessReverseDeps(tmpRoot), null)
    assert.equal(selectChecks(leafFile, { rootDir: tmpRoot }).harness_full, true)
    assert.equal(selectHarnessTargets(leafFile, { rootDir: tmpRoot }), '')

    const leafDir = join(tmpRoot, 'vendor', 'deepseek-harness', 'packages', 'client', 'ui-leaf')
    const appDir = join(tmpRoot, 'vendor', 'deepseek-harness', 'apps', 'web')
    mkdirSync(leafDir, { recursive: true })
    mkdirSync(appDir, { recursive: true })
    writeFileSync(join(leafDir, 'package.json'), JSON.stringify({ name: '@test/ui-leaf' }))
    writeFileSync(join(appDir, 'package.json'), JSON.stringify({ name: '@test/web' }))

    assert.equal(selectChecks(leafFile, { rootDir: tmpRoot }).harness_full, false)
    assert.equal(selectHarnessTargets(leafFile, { rootDir: tmpRoot }), 'packages/client/ui-leaf')

    writeFileSync(join(appDir, 'package.json'), '{ invalid json')
    assert.equal(loadHarnessReverseDeps(tmpRoot), null)
    assert.equal(selectChecks(leafFile, { rootDir: tmpRoot }).harness_full, true)
    assert.equal(selectHarnessTargets(leafFile, { rootDir: tmpRoot }), '')
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true })
  }
})

test('packaging, motion QA, and desktop bridge triggers cover upstream syncs, theme/layout, and preload/main bridges', () => {
  for (const pkgPath of [
    'vendor/harness-upstream.json',
    'scripts/setup-harness.js',
    'scripts/check-harness-client-freshness.mjs',
    'vendor/deepseek-harness/package.json',
    'vendor/deepseek-harness/pnpm-lock.yaml',
    'scripts/production-runtime.js',
    'scripts/runtime-archive.js',
    'scripts/runtime-instance-graph.js',
    'scripts/install-harness.cjs',
    'scripts/build-bg-desktop-host.cjs',
    'scripts/build-window-acrylic.cjs',
    'scripts/lib/windows-integrity.cjs',
    'scripts/check-app-asar-qa.js',
    'scripts/check-mac-icon.js',
    'scripts/plugin-build-esbuild.mjs',
    'scripts/smoke-workspace.mjs',
  ]) {
    assert.equal(selectChecks([pkgPath]).packaging, true, `${pkgPath} must trigger packaging`)
  }

  for (const leafOnlyPath of [
    'vendor/deepseek-harness/packages/client/ui-diff/src/styles.css',
    'vendor/deepseek-harness/packages/client/ui-diff/src/index.test.mjs',
  ]) {
    const result = selectChecks([leafOnlyPath])
    assert.equal(result.harness, true, leafOnlyPath)
    assert.equal(result.harness_full, false, leafOnlyPath)
    assert.equal(result.packaging, false, `${leafOnlyPath} must not trigger full packaging`)
  }

  for (const motionPath of [
    'vendor/deepseek-harness/packages/client/ui-theme/src/motion.css',
    'vendor/deepseek-harness/packages/client/ui-layout/src/index.ts',
  ]) {
    const result = selectChecks([motionPath])
    assert.equal(result.motion, true, `${motionPath} must trigger motion QA`)
    assert.equal(result.harness, true, motionPath)
    assert.equal(result.harness_full, true, motionPath)
  }

  for (const bridgePath of [
    'src/preload/index.js',
    'src/main/dsh.js',
    'src/main/harness-chrome-inject.js',
  ]) {
    assert.deepEqual(
      selectChecks([bridgePath]),
      scope({ product: true, harness: true, harness_full: true, whale_web: true, tools: true }),
      bridgePath,
    )
  }

  // Shell chrome / theme / layout / sidebar edits must always trigger the web E2E job
  // running titlebar-fit.e2e.ts and theme-surface-cascade.e2e.ts.
  for (const webSurfacePath of [
    'src/main/chrome.js',
    'src/main/chrome-theme.test.js',
    'vendor/deepseek-harness/packages/client/ui-theme/src/styles/design-platform.css',
    'vendor/deepseek-harness/packages/client/ui-layout/src/client/AppFrame.module.css',
    'vendor/deepseek-harness/packages/client/ui-sidebar/src/client/SidebarRoot.module.css',
  ]) {
    assert.equal(selectChecks([webSurfacePath]).whale_web, true, `${webSurfacePath} must trigger whale_web E2E lane`)
  }
  const ci = load(readFileSync(new URL('../.github/workflows/test.yml', import.meta.url), 'utf8'))
  const webE2eStep = ci.jobs.web.steps.find(s => String(s.run || '').includes('vitest.web.config.ts'))
  assertActiveStep(webE2eStep)
  assert.match(webE2eStep.run, /apps\/web\/tests\/titlebar-fit\.e2e\.ts/)
  assert.match(webE2eStep.run, /apps\/web\/tests\/theme-surface-cascade\.e2e\.ts/)
})

test('all workflows enforce persist-credentials: false, concurrency, timeouts, safe env bindings, and SHA-pinned workflow-lint', () => {
  const workflowsDir = new URL('../.github/workflows/', import.meta.url)
  const workflowFiles = readdirSync(workflowsDir).filter(name => name.endsWith('.yml') || name.endsWith('.yaml')).sort()
  assert.ok(workflowFiles.length >= 9)

  let checkoutCount = 0
  for (const file of workflowFiles) {
    const wf = load(readFileSync(new URL(file, workflowsDir), 'utf8'))
    assert.ok(wf.concurrency?.group, `${file} must define top-level concurrency.group`)
    for (const [jobName, job] of Object.entries(wf.jobs || {})) {
      for (const step of job.steps || []) {
        if (typeof step.uses === 'string' && step.uses.startsWith('actions/checkout@')) {
          checkoutCount += 1
          assert.equal(step.with?.['persist-credentials'], false, `${file} jobs.${jobName} checkout must set persist-credentials: false`)
        }
        if (typeof step.run === 'string') {
          assert.equal(step.run.includes('${{'), false, `${file} jobs.${jobName} run block must not interpolate \${{ ... }} directly`)
        }
      }
    }
  }
  assert.ok(checkoutCount >= 17, `expected at least 17 hardened checkouts, found ${checkoutCount}`)

  const actionPath = new URL('../.github/actions/setup-whale/action.yml', import.meta.url)
  const action = load(readFileSync(actionPath, 'utf8'))
  for (const step of action.runs?.steps || []) {
    if (typeof step.run === 'string') {
      assert.equal(step.run.includes('${{'), false, 'setup-whale action run block must not interpolate ${{ ... }} directly')
    }
  }

  const ci = load(readFileSync(new URL('../.github/workflows/test.yml', import.meta.url), 'utf8'))
  for (const [jobName, job] of Object.entries(ci.jobs)) {
    assert.equal(typeof job['timeout-minutes'], 'number', `test.yml jobs.${jobName} must declare timeout-minutes`)
    assert.ok(job['timeout-minutes'] > 0)
  }

  const lintJob = ci.jobs['workflow-lint']
  assert.ok(lintJob, 'test.yml must define jobs.workflow-lint')
  assert.equal(lintJob['runs-on'], 'ubuntu-latest')
  assert.equal(lintJob.needs, 'scope')
  assert.equal(lintJob.if, "needs.scope.outputs.tools == 'true'")
  assert.deepEqual(lintJob.permissions, { contents: 'read' })
  assert.ok(!lintJob['continue-on-error'])
  assert.ok(ci.jobs.result.needs.includes('workflow-lint'))
  for (const step of lintJob.steps) {
    assertActiveStep(step)
    if (typeof step.uses === 'string' && !step.uses.startsWith('./')) {
      assert.match(step.uses, /@[0-9a-f]{40}$/, `workflow-lint action must be pinned to a 40-char commit SHA: ${step.uses}`)
    }
  }
  assert.ok(lintJob.steps.some(s => String(s.uses || '').startsWith('zizmorcore/zizmor-action@')))
  assert.ok(lintJob.steps.some(s => String(s.uses || '').startsWith('raven-actions/actionlint@')))
})

test('bundled plugin path routing sets vendor_plugins while non-plugin edits stay scoped out until release', () => {
  for (const pluginFile of [
    'vendor/dsh-usage-panel/src/host/usage.ts',
    'vendor/dsh-usage-panel/tests/usage.test.ts',
    'vendor/dsh-im/outbound-bridge-lifecycle.test.mjs',
    'vendor/dsh-deepseek-tools/lib/desktop-confirm.test.js',
    'vendor/dsh-remote/lib/binding.test.js',
    'vendor/dsh-cloud/tests/plugin-ui.test.mjs',
    'vendor/dsh-whale/tests/confirmation-provider.test.mjs',
    'vendor/dsh-whale/src/client/store/bot-fork-focus.test.mjs',
    'vendor/dsh-task-control/lib/index.js',
    'vendor/dsh-platform-session/lib/index.js',
    'vendor/dsh-shared/lib/index.js',
    'vendor/dsh-engineering-policy/tests/policy.test.mjs',
    'vendor/dsh-pad/lib/index.js',
    'dsh-acp/lib/acp-session.js',
    'dsh-acp/tests/runtime-lifecycle.test.mjs',
  ]) {
    assert.equal(selectChecks([pluginFile]).vendor_plugins, true, pluginFile)
    assert.equal(selectChecks([pluginFile]).product, true, pluginFile)
  }

  // Non-plugin desktop edits must not trigger vendor_plugins on PRs, but release forces it.
  const desktopPr = selectChecks(['src/main/update.js'])
  assert.equal(desktopPr.vendor_plugins, false)
  assert.equal(applyEventScope(desktopPr, { mainPush: true }).vendor_plugins, false)
  assert.equal(applyEventScope(desktopPr, { release: true }).vendor_plugins, true)

  // Cross-platform workflow jobs all execute npm run test:plugins.
  const ci = load(readFileSync(new URL('../.github/workflows/test.yml', import.meta.url), 'utf8'))
  for (const jobName of ['macos', 'macos-tests', 'linux-tests']) {
    const step = ci.jobs[jobName].steps.find(s => String(s.run || '').trim() === 'npm run test:plugins')
    assertActiveStep(step)
  }
  const macSteps = ci.jobs.macos.steps
  const macPluginsIdx = macSteps.findIndex(s => splitLogicalShellCommands(s.run).includes('npm run test:plugins'))
  const macPackageIdx = macSteps.findIndex(s => splitLogicalShellCommands(s.run).includes('npm run dist:mac'))
  assert.ok(macPluginsIdx >= 0 && macPackageIdx > macPluginsIdx, 'test.yml#macos must run test:plugins before dist:mac')
  assertActiveStep(macSteps[macPluginsIdx])
  assertActiveStep(macSteps[macPackageIdx])
})

test('remote transport, mobile/web, and remote desktop changes trigger the targeted remote Vitest CI gate', () => {
  for (const file of [
    'vendor/chisacode-remote/packages/server/src/server/relay-transport.ts',
    'vendor/chisacode-remote/packages/server/src/server/lan-e2ee-transport.ts',
    'mobile/web/chisacode/daemon-client.bundle.js',
    'mobile/web/app.js',
    'src/main/mobile-web-server.js',
    'src/main/dshd-remote.js',
    'src/main/dshd-remote.test.js',
    'src/shared/lan.js',
    'scripts/prepare-dshd-remote.mjs',
    'scripts/test-remote-ci.mjs',
  ]) {
    const selected = selectChecks([file])
    assert.equal(selected.remote, true, `expected remote scope for ${file}`)
    assert.equal(selected.product, true, `expected product scope for ${file}`)
  }
  assert.equal(selectChecks(['src/main/update.js']).remote, false)

  const ci = load(readFileSync(new URL('../.github/workflows/test.yml', import.meta.url), 'utf8'))
  assert.equal(ci.jobs.scope.outputs.remote, '${{ steps.changes.outputs.remote }}')
  const winSteps = ci.jobs.windows.steps
  const prepareIdx = winSteps.findIndex(s => String(s.run || '').trim() === 'npm run prepare:dshd-remote')
  const remoteTestIdx = winSteps.findIndex(s => String(s.run || '').trim() === 'npm run test:remote:ci')
  const desktopTestIdx = winSteps.findIndex(s => String(s.run || '').trim() === 'npm test')
  assert.ok(prepareIdx >= 0 && remoteTestIdx > prepareIdx && remoteTestIdx < desktopTestIdx)
  assertActiveStep(winSteps[remoteTestIdx], "needs.scope.outputs.remote == 'true'")
})

test('SLSA provenance and signing workflows enforce read-only top-level permissions, SHA pinning, and PR secret isolation', () => {
  const PINNED_SHA = /^[^@]+@[0-9a-f]{40}$/
  const workflowsDir = new URL('../.github/workflows/', import.meta.url)
  const workflowFiles = readdirSync(workflowsDir).filter(name => name.endsWith('.yml') || name.endsWith('.yaml')).sort()
  assert.ok(workflowFiles.length >= 10)
  const loaded = Object.fromEntries(workflowFiles.map(file => [file, load(readFileSync(new URL(file, workflowsDir), 'utf8'))]))
  const release = loaded['release.yml']
  const android = loaded['release-android.yml']
  const mirror = loaded['cnb-mirror.yml']
  const ci = loaded['test.yml']
  const macDiag = loaded['release-macos-diagnostic.yml']
  const triage = loaded['harness-upstream-triage.yml']
  const flaky = loaded['flaky.yml']

  for (const [name, wf] of Object.entries(loaded)) {
    assert.ok(wf.permissions && typeof wf.permissions === 'object', `${name} must declare top-level permissions`)
    assert.equal(wf.permissions.contents, 'read', `${name} top-level contents permission must stay read-only`)
    assert.equal(wf.permissions['id-token'], undefined, `${name} top-level permissions must not grant id-token`)
    assert.equal(wf.permissions.attestations, undefined, `${name} top-level permissions must not grant attestations`)
    for (const [perm, level] of Object.entries(wf.permissions)) {
      assert.equal(level, 'read', `${name} top-level permission ${perm} must be read-only (got ${level})`)
    }
    for (const [jobName, job] of Object.entries(wf.jobs || {})) {
      for (const step of job.steps || []) {
        if (typeof step.uses === 'string' && !step.uses.startsWith('./')) {
          assert.match(step.uses, PINNED_SHA, `${name} job ${jobName} action must be pinned by full commit SHA: ${step.uses}`)
        }
      }
    }
  }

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
  assert.equal(android.jobs['build-and-test'].permissions['id-token'], undefined, 'release-android.yml#build-and-test must not grant id-token')
  assert.equal(android.jobs['build-and-test'].permissions.attestations, undefined, 'release-android.yml#build-and-test must not grant attestations')
  assert.equal(android.jobs['sign-and-verify'].permissions['id-token'], undefined, 'release-android.yml#sign-and-verify must not grant id-token')
  assert.equal(android.jobs['sign-and-verify'].permissions.attestations, undefined, 'release-android.yml#sign-and-verify must not grant attestations')

  assert.equal(ci.jobs.macos.env.CSC_IDENTITY_AUTO_DISCOVERY, 'false')
  for (const [label, step] of [
    ['test.yml#macos', ci.jobs.macos.steps.find(s => s.id === 'mac_sign')],
    ['release-macos-diagnostic.yml#packaged-chrome', macDiag.jobs['packaged-chrome'].steps.find(s => s.id === 'mac_sign')],
  ]) {
    assert.ok(step, `${label} must define mac_sign step`)
    assert.ok(step.if.includes("github.event_name != 'pull_request'"), `${label} mac_sign must block pull_request`)
    assert.ok(step.if.includes("github.ref == 'refs/heads/main'"), `${label} mac_sign must restrict signing to main`)
    assert.ok(step.if.includes("github.repository == 'ChisaAlter/Wisle'"), `${label} mac_sign must restrict signing to ChisaAlter/Wisle`)
  }
  const winSignGate = ci.jobs.windows.steps.find(s => s.id === 'win_sign')
  assert.ok(
    winSignGate &&
      winSignGate.if.includes("github.event_name == 'workflow_dispatch'") &&
      winSignGate.if.includes('inputs.include_windows_test_signing') &&
      winSignGate.if.includes("github.ref == 'refs/heads/main'"),
  )
  const winSignStep = ci.jobs.windows.steps.find(s => String(s.uses || '').startsWith('signpath/github-action-submit-signing-request@'))
  assert.ok(winSignStep && winSignStep.if === "steps.win_sign.outputs.enabled == 'true'")
  assert.equal(macDiag.jobs['packaged-chrome'].env.CSC_IDENTITY_AUTO_DISCOVERY, 'false')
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

test('types, tools, whale-ui, mobile, zizmor, desktop-qa, desktop-sdk, and non-desktop workflows route to their intended CI lanes', () => {
  assert.deepEqual(selectChecks(['types/deepseek-harness/cordis/index.d.ts']), scope({ tools: true }))
  assert.deepEqual(selectChecks(['.github/zizmor.yml']), scope({ tools: true }))
  assert.deepEqual(selectChecks(['tools/remote-web-qa/full-web-v2/run.mjs']), scope({ tools: true }))
  assert.deepEqual(selectChecks(['tools/remote-web-qa/full-web-v2/run.test.mjs']), scope({ tools: true }))
  assert.deepEqual(selectChecks(['tools/desktop-qa/core/index.js']), scope({ product: true, tools: true }))
  assert.deepEqual(selectChecks(['tools/desktop-qa/core/index.test.js']), scope({ product: true }))
  assert.deepEqual(selectChecks(['packages/desktop-sdk/index.js']), scope({ product: true, tools: true }))
  assert.deepEqual(selectChecks(['packages/desktop-sdk/index.d.ts']), scope({ product: true, tools: true }))
  assert.deepEqual(selectChecks(['packages/desktop-sdk/package.json']), scope({ product: true, tools: true }))
  assert.deepEqual(selectChecks(['packages/desktop-sdk/index.test.js']), scope({ product: true }))
  assert.deepEqual(selectChecks(['src/whale-ui/genui/embed.ts']), scope({ product: true, tools: true, android: true }))
  assert.deepEqual(selectChecks(['mobile/android/app/build.gradle.kts']), scope({ android: true }))
  assert.deepEqual(selectChecks(['mobile/android/app/src/main/java/ai/deepseek/harness/mobile/ui/NativeWhaleUiBridge.kt']), scope({ android: true }))
  assert.deepEqual(selectChecks(['mobile/android/README.md']), EMPTY)
  assert.deepEqual(selectChecks(['mobile/web/app.js']), scope({ product: true, remote: true, tools: true }))

  const ci = load(readFileSync(new URL('../.github/workflows/test.yml', import.meta.url), 'utf8'))
  assert.equal(ci.jobs.scope.outputs.android, '${{ steps.changes.outputs.android }}')
  const androidJob = ci.jobs.android
  assert.ok(androidJob, 'test.yml must define read-only jobs.android')
  assert.equal(androidJob['runs-on'], 'ubuntu-latest')
  assert.equal(androidJob.needs, 'scope')
  assert.equal(androidJob.if, "needs.scope.outputs.android == 'true'")
  assert.deepEqual(androidJob.permissions, { contents: 'read' })
  assert.ok(ci.jobs.result.needs.includes('android'))
  const androidText = JSON.stringify(androidJob)
  for (const forbidden of ['ANDROID_KEYSTORE_BASE64', 'ANDROID_KEYSTORE_PASSWORD', 'CNB_TOKEN']) {
    assert.equal(androidText.includes(forbidden), false, `test.yml#android must not reference ${forbidden}`)
  }
  assert.ok(androidJob.steps.some(s => String(s.run || '').includes('bash gradlew :protocol:test :app:testDebugUnitTest :app:lintRelease :app:assembleRelease')))
  for (const jobName of ['windows', 'macos', 'linux-tests', 'macos-tests']) {
    assert.ok(
      ci.jobs[jobName].steps.some(s => String(s.run || '').trim() === 'node --test packages/desktop-sdk/index.test.js'),
      `${jobName} must run desktop plugin SDK tests`,
    )
  }

  for (const workflow of [
    '.github/workflows/fuzz.yml',
    '.github/workflows/flaky.yml',
    '.github/workflows/desktop-performance.yml',
    '.github/workflows/release-android.yml',
  ]) {
    assert.deepEqual(selectChecks([workflow]), scope({ tools: true }), workflow)
  }

  for (const workflow of [
    '.github/workflows/release.yml',
    '.github/workflows/release-macos-diagnostic.yml',
    '.github/workflows/future-desktop.yml',
  ]) {
    assert.deepEqual(selectChecks([workflow]), scope({ product: true, packaging: true, tools: true }), workflow)
  }
})

test('macOS release, test, and diagnostic workflows keep Chromium prereqs, clean Harness builds, and fail-closed signing guards', t => {
  const ci = load(readFileSync(new URL('../.github/workflows/test.yml', import.meta.url), 'utf8'))
  const macDiag = load(readFileSync(new URL('../.github/workflows/release-macos-diagnostic.yml', import.meta.url), 'utf8'))
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

  // DMG notarization is owned by the dedicated workflow step so raw PEM APPLE_API_KEY
  // cannot collide with electron-builder's inner @electron/notarize file-path contract.
  assert.equal(pkg.build?.mac?.notarize, false, 'package.json build.mac.notarize must stay false')

  // No Refresh Harness stages band-aid in test.yml#macos; setup:harness runs once.
  const macSteps = ci.jobs.macos.steps
  assert.equal(
    macSteps.filter(s => splitLogicalShellCommands(s.run).includes('npm run setup:harness')).length,
    1,
    'test.yml#macos must invoke setup:harness only once without a pre-pack refresh band-aid',
  )
  for (const step of macSteps) {
    assert.doesNotMatch(String(step.name || ''), /refresh.*harness/i)
    assert.equal(
      String(step.run || '').includes('check-harness-client-freshness'),
      false,
      'test.yml#macos must rely on run-electron-builder freshness guard rather than a workflow refresh band-aid',
    )
  }

  // Both macos and macos-tests must cache/install Playwright Chromium and export CHROME_PATH before npm test.
  const playwrightCmd = 'node node_modules/pnpm/bin/pnpm.mjs --dir vendor/deepseek-harness/apps/web exec playwright install chromium'
  for (const [label, job] of [
    ['test.yml#macos', ci.jobs.macos],
    ['test.yml#macos-tests', ci.jobs['macos-tests']],
  ]) {
    const setupStep = job.steps.find(s => s.uses === './.github/actions/setup-whale')
    assert.ok(setupStep, `${label} must invoke setup-whale`)
    assert.equal(setupStep.id, 'setup_whale', `${label} setup-whale must expose id setup_whale`)
    assert.equal(setupStep.with?.['cache-playwright'], 'true', `${label} must enable Playwright cache`)

    const setupHarnessIdx = job.steps.findIndex(s => splitLogicalShellCommands(s.run).includes('npm run setup:harness'))
    const installChromiumIdx = job.steps.findIndex(s => splitLogicalShellCommands(s.run).includes(playwrightCmd))
    const configChromeIdx = job.steps.findIndex(s => String(s.run || '').includes('CHROME_PATH='))
    const npmTestIdx = job.steps.findIndex(s => splitLogicalShellCommands(s.run).includes('npm test'))
    assert.ok(setupHarnessIdx >= 0, `${label} must run setup:harness`)
    assert.ok(installChromiumIdx > setupHarnessIdx, `${label} must install Chromium after setup:harness`)
    assert.ok(configChromeIdx > installChromiumIdx, `${label} must configure CHROME_PATH after installing Chromium`)
    assert.ok(npmTestIdx > configChromeIdx, `${label} must run npm test after configuring CHROME_PATH`)
    assertActiveStep(job.steps[installChromiumIdx], "steps.setup_whale.outputs.pw-cache-hit != 'true'")
    assertActiveStep(job.steps[configChromeIdx])
  }

  // Both macos packaging workflows must share identical fail-closed mac_sign and env-scrubbed mac_package steps.
  const notarizeEnvKeys = [
    'APPLE_ID',
    'APPLE_APP_SPECIFIC_PASSWORD',
    'APPLE_TEAM_ID',
    'APPLE_API_KEY',
    'APPLE_API_KEY_ID',
    'APPLE_API_ISSUER',
  ]
  const packagingJobs = [
    ['test.yml#macos', ci.jobs.macos],
    ['release-macos-diagnostic.yml#packaged-chrome', macDiag.jobs['packaged-chrome']],
  ]
  for (const [label, job] of packagingJobs) {
    const signStep = job.steps.find(s => s.id === 'mac_sign')
    const pkgStep = job.steps.find(s => s.id === 'mac_package')
    const notarizeStep = job.steps.find(s => s.name === 'Notarize and verify signed macOS DMG')
    assert.ok(signStep, `${label} must define mac_sign`)
    assertActiveStep(pkgStep)
    assertActiveStep(notarizeStep, "steps.mac_sign.outputs.enabled == 'true'")
    assert.equal(pkgStep.env?.MAC_SIGN_ENABLED, '${{ steps.mac_sign.outputs.enabled }}', `${label} mac_package must bind MAC_SIGN_ENABLED`)
    for (const key of notarizeEnvKeys) {
      assert.equal(pkgStep.env?.[key], undefined, `${label} mac_package must not pass ${key} to electron-builder`)
    }
    const pkgCmds = splitLogicalShellCommands(pkgStep.run)
    assert.ok(pkgCmds.includes('npm run dist:mac'), `${label} mac_package must execute npm run dist:mac`)
    assert.match(pkgStep.run, /unset CSC_LINK CSC_KEY_PASSWORD/)
    assert.match(pkgStep.run, /unset APPLE_ID APPLE_APP_SPECIFIC_PASSWORD APPLE_TEAM_ID APPLE_API_KEY APPLE_API_KEY_ID APPLE_API_ISSUER/)
    assert.match(notarizeStep.run, /apple-notary-key\.p8/)
  }
  const ciSign = ci.jobs.macos.steps.find(s => s.id === 'mac_sign')
  const diagSign = macDiag.jobs['packaged-chrome'].steps.find(s => s.id === 'mac_sign')
  const ciPkg = ci.jobs.macos.steps.find(s => s.id === 'mac_package')
  const diagPkg = macDiag.jobs['packaged-chrome'].steps.find(s => s.id === 'mac_package')
  assert.equal(diagSign.run, ciSign.run, 'mac_sign script must stay identical across test.yml and release-macos-diagnostic.yml')
  assert.equal(diagPkg.run, ciPkg.run, 'mac_package script must stay identical across test.yml and release-macos-diagnostic.yml')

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
      const res = spawnSync('bash', ['-c', ciSign.run], {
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

    const cscAppleId = runSign({
      APPLE_CSC_LINK: 'cert-b64',
      APPLE_CSC_KEY_PASSWORD: 'pw',
      APPLE_ID: 'dev@example.com',
      APPLE_APP_SPECIFIC_PASSWORD: 'pw',
      APPLE_TEAM_ID: 'TEAM',
    })
    assert.equal(cscAppleId.status, 0)
    assert.deepEqual(cscAppleId.outputs, { enabled: 'true', notarize: 'true' })

    const cscApiKey = runSign({
      APPLE_CSC_LINK: 'cert-b64',
      APPLE_CSC_KEY_PASSWORD: 'pw',
      APPLE_API_KEY: 'pem',
      APPLE_API_KEY_ID: 'KEY1',
      APPLE_API_ISSUER: 'ISSUER',
    })
    assert.equal(cscApiKey.status, 0)
    assert.deepEqual(cscApiKey.outputs, { enabled: 'true', notarize: 'true' })

    // Verify mac_package unsets empty CSC vars when unsigned and always unsets APPLE_* vars.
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
      const res = spawnSync('bash', ['-c', ciPkg.run], {
        env: { PATH: `${fakeBin}:${process.env.PATH}`, ...env },
        encoding: 'utf8',
      })
      assert.equal(res.status, 0, res.stderr)
      return JSON.parse(res.stdout)
    }
    assert.deepEqual(
      runPkgProbe({
        MAC_SIGN_ENABLED: 'false',
        CSC_LINK: '',
        CSC_KEY_PASSWORD: '',
        APPLE_API_KEY: 'raw-pem',
        APPLE_ID: 'dev@example.com',
      }),
      { CSC_LINK: null, CSC_KEY_PASSWORD: null, APPLE_API_KEY: null, APPLE_ID: null },
    )
    assert.deepEqual(
      runPkgProbe({
        MAC_SIGN_ENABLED: 'true',
        CSC_LINK: 'cert-b64',
        CSC_KEY_PASSWORD: 'pw',
        APPLE_API_KEY: 'raw-pem',
        APPLE_ID: 'dev@example.com',
      }),
      { CSC_LINK: 'cert-b64', CSC_KEY_PASSWORD: 'pw', APPLE_API_KEY: null, APPLE_ID: null },
    )
  }
})
