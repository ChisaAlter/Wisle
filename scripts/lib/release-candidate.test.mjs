import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  MACOS_ARTIFACT,
  MACOS_DIAGNOSTIC_ARTIFACT,
  PRIMARY_RELEASE_WORKFLOW,
  RELEASE_CANDIDATE_ARTIFACT,
  RELEASE_CANDIDATE_FILENAME,
  RELEASE_CANDIDATE_SCHEMA_VERSION,
  ReleaseCandidateError,
  WINDOWS_ARTIFACT,
  buildArtifactRecordFromDir,
  computeArtifactDigest,
  createReleaseCandidateManifest,
  readReleaseCandidateManifest,
  validateReleaseCandidateManifest,
  verifyArtifactFilesOnDisk,
  verifyReleaseCandidate,
  verifyReleaseCandidateDigestParity,
  verifyTrustedReleaseRun,
} from './release-candidate.mjs'

const REPO = 'ChisaAlter/Wisle'
const SHA = 'a'.repeat(40)
const VERSION = '0.3.20'
const TAG = `v${VERSION}`
const CLI_PATH = fileURLToPath(new URL('./release-candidate.mjs', import.meta.url))

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
const sha512 = (bytes) => createHash('sha512').update(bytes).digest('hex')

function makeFileEntry(name, content) {
  const buf = Buffer.from(content)
  return { name, size: buf.length, sha256: sha256(buf), sha512: sha512(buf) }
}

function makeWindowsArtifact({ id = 101, signingPolicy = 'unsigned', version = VERSION, archiveDigest } = {}) {
  const setupName = `Wisle-Setup-${version}.exe`
  const files = [
    makeFileEntry(setupName, `setup-${version}`),
    makeFileEntry(`${setupName}.blockmap`, `blockmap-${version}`),
    makeFileEntry('latest.yml', `version: ${version}\n`),
  ]
  return {
    name: WINDOWS_ARTIFACT,
    id,
    platform: 'win32',
    arch: 'x64',
    signingPolicy,
    sha256: computeArtifactDigest(files),
    ...(archiveDigest ? { archiveDigest } : {}),
    files,
  }
}

function makeMacosArtifact({ id = 102, signingPolicy = 'production', version = VERSION, archiveDigest } = {}) {
  const dmgName = `Wisle-${version}-mac-arm64.dmg`
  const files = [makeFileEntry(dmgName, `dmg-${version}`)]
  return {
    name: MACOS_ARTIFACT,
    id,
    platform: 'darwin',
    arch: 'arm64',
    signingPolicy,
    sha256: computeArtifactDigest(files),
    ...(archiveDigest ? { archiveDigest } : {}),
    files,
  }
}

function makeCandidate(overrides = {}) {
  return createReleaseCandidateManifest({
    repository: REPO,
    workflowPath: PRIMARY_RELEASE_WORKFLOW,
    runId: '42001',
    runAttempt: 1,
    sourceSha: SHA,
    ref: 'refs/heads/main',
    version: VERSION,
    tag: TAG,
    intent: 'primary',
    artifacts: [makeWindowsArtifact(), makeMacosArtifact()],
    ciVerificationRefs: [
      { workflow: '.github/workflows/ci-core.yml', name: 'Core Gate', runId: '41001', conclusion: 'success', headSha: SHA },
      { workflow: '.github/workflows/ci-windows.yml', name: 'Windows Gate', runId: '41002', conclusion: 'success', headSha: SHA },
    ],
    ...overrides,
  })
}

function makeTrustedRun(overrides = {}, artifactsOverride = undefined) {
  const run = {
    id: 42001,
    run_attempt: 1,
    status: 'completed',
    conclusion: 'success',
    path: PRIMARY_RELEASE_WORKFLOW,
    head_branch: 'main',
    head_sha: SHA,
    event: 'workflow_dispatch',
    head_repository: { full_name: REPO },
    ...overrides,
  }
  const artifacts = artifactsOverride ?? [
    { id: 100, name: RELEASE_CANDIDATE_ARTIFACT, expired: false },
    { id: 101, name: WINDOWS_ARTIFACT, expired: false },
    { id: 102, name: MACOS_ARTIFACT, expired: false },
  ]
  return { run, artifacts }
}

test('createReleaseCandidateManifest builds a deeply frozen, normalized, deterministic manifest', () => {
  const manifest = makeCandidate()
  assert.equal(manifest.schemaVersion, RELEASE_CANDIDATE_SCHEMA_VERSION)
  assert.equal(manifest.platform, 'multi')
  assert.equal(manifest.arch, 'multi')
  // Windows is unsigned while macOS is production -> aggregate candidate is unsigned (never falsely promoted to production).
  assert.equal(manifest.signingPolicy, 'unsigned')
  assert.ok(Object.isFrozen(manifest))
  assert.ok(Object.isFrozen(manifest.artifacts))
  assert.ok(Object.isFrozen(manifest.artifacts[0]))
  assert.ok(Object.isFrozen(manifest.artifacts[0].files))
  assert.throws(() => { manifest.version = '9.9.9' }, TypeError)

  const allProd = makeCandidate({
    artifacts: [
      makeWindowsArtifact({ signingPolicy: 'production' }),
      makeMacosArtifact({ signingPolicy: 'production' }),
    ],
  })
  assert.equal(allProd.signingPolicy, 'production')

  const winOnly = makeCandidate({ artifacts: [makeWindowsArtifact()] })
  assert.equal(winOnly.platform, 'win32')
  assert.equal(winOnly.arch, 'x64')
})

test('validateReleaseCandidateManifest rejects malformed schemas, tampered digests, and inconsistent signing claims', () => {
  const base = JSON.parse(JSON.stringify(makeCandidate()))
  assert.deepEqual(validateReleaseCandidateManifest(base), makeCandidate())

  const badCases = [
    { ...base, schemaVersion: 2 },
    { ...base, repository: 'not-a-repo' },
    { ...base, workflowPath: 'scripts/not-workflow.mjs' },
    { ...base, runId: 'abc' },
    { ...base, runAttempt: 0 },
    { ...base, sourceSha: 'not-a-sha' },
    { ...base, ref: 'main' },
    { ...base, version: '0.3.20-beta.1' },
    { ...base, tag: 'v9.9.9' },
    { ...base, platform: 'win32' },
    { ...base, arch: 'x64' },
    { ...base, signingPolicy: 'production' },
    { ...base, artifacts: [] },
    {
      ...base,
      artifacts: base.artifacts.map((artifact, idx) => idx === 0 ? { ...artifact, sha256: '0'.repeat(64) } : artifact),
    },
    {
      ...base,
      artifacts: base.artifacts.map(artifact => ({ ...artifact, id: 101 })),
    },
    {
      ...base,
      artifacts: [{ ...makeWindowsArtifact(), name: 'Wisle-windows-x64-test-signed', signingPolicy: 'unsigned' }],
    },
    {
      ...base,
      ciVerificationRefs: [base.ciVerificationRefs[0], base.ciVerificationRefs[0]],
    },
  ]

  for (const invalid of badCases) {
    assert.throws(
      () => validateReleaseCandidateManifest(invalid),
      (err) => err instanceof ReleaseCandidateError,
    )
  }
})

test('I-16: verifyReleaseCandidate enforces trusted build-release.yml workflow, repo, main branch, exact SHA, runId, and runAttempt', () => {
  const candidate = makeCandidate()
  const trusted = makeTrustedRun()
  const verified = verifyReleaseCandidate(candidate, trusted, 'primary', {
    repository: REPO,
    sourceSha: SHA,
    version: VERSION,
    tag: TAG,
  })
  assert.equal(verified.intent, 'primary')
  assert.equal(verified.tag, TAG)
  assert.equal(verified.hasMacos, true)
  assert.equal(verified.signingPolicy, 'unsigned')

  // Reject wrong workflow (including legacy test.yml and release-macos-diagnostic.yml), repo, branch, event, status, conclusion, SHA, runId, runAttempt.
  const badRuns = [
    { path: '.github/workflows/test.yml' },
    { path: '.github/workflows/release-macos-diagnostic.yml' },
    { path: '.github/workflows/ci-core.yml' },
    { head_repository: { full_name: 'fork/Wisle' } },
    { head_branch: 'feature/release' },
    { event: 'pull_request' },
    { event: 'schedule' },
    { status: 'in_progress' },
    { conclusion: 'failure' },
    { conclusion: 'cancelled' },
    { head_sha: 'b'.repeat(40) },
    { id: 99999 },
    { run_attempt: 2 },
  ]
  for (const mutation of badRuns) {
    assert.throws(
      () => verifyReleaseCandidate(candidate, makeTrustedRun(mutation), 'primary', { repository: REPO, sourceSha: SHA, version: VERSION, tag: TAG }),
      (err) => err instanceof ReleaseCandidateError,
    )
  }

  // Self-reported candidate fields disagreeing with GitHub-trusted run must be rejected.
  assert.throws(
    () => verifyReleaseCandidate(makeCandidate({ sourceSha: 'c'.repeat(40), ciVerificationRefs: [{ workflow: '.github/workflows/ci-core.yml', runId: '41001', conclusion: 'success', headSha: 'c'.repeat(40) }] }), trusted, 'primary'),
    /sourceSha/,
  )
  assert.throws(
    () => verifyReleaseCandidate(makeCandidate({ runId: '99999' }), trusted, 'primary'),
    /runId/,
  )
  assert.throws(
    () => verifyReleaseCandidate(makeCandidate({ ref: 'refs/heads/other' }), trusted, 'primary'),
    /refs\/heads\/main/,
  )
  assert.throws(
    () => verifyReleaseCandidate(candidate, trusted, 'primary', { version: '9.9.9' }),
    /version/,
  )
  assert.throws(
    () => verifyReleaseCandidate(candidate, trusted, 'primary', { tag: 'v9.9.9' }),
    /tag/,
  )
  // Missing/failed/mismatched CI verification refs rejected.
  assert.throws(
    () => verifyReleaseCandidate(makeCandidate({ ciVerificationRefs: [] }), trusted, 'primary'),
    /CI verification/,
  )
  assert.throws(
    () => verifyReleaseCandidate(makeCandidate({
      ciVerificationRefs: [{ workflow: '.github/workflows/ci-core.yml', runId: '41001', conclusion: 'failure', headSha: SHA }],
    }), trusted, 'primary'),
    /did not succeed/,
  )
  assert.throws(
    () => verifyReleaseCandidate(makeCandidate({
      ciVerificationRefs: [{ workflow: '.github/workflows/ci-core.yml', runId: '41001', conclusion: 'success', headSha: 'd'.repeat(40) }],
    }), trusted, 'primary'),
    /headSha/,
  )
})

test('I-17: test-signing artifacts and candidates are strictly segregated and rejected for formal promotion', () => {
  const testSignedCandidate = makeCandidate({
    artifacts: [makeWindowsArtifact({ signingPolicy: 'test-signing' }), makeMacosArtifact()],
  })
  assert.equal(testSignedCandidate.signingPolicy, 'test-signing')
  assert.throws(
    () => verifyReleaseCandidate(testSignedCandidate, makeTrustedRun(), 'primary'),
    /test-signing/,
  )

  const testSignedMacSupplement = makeCandidate({
    intent: 'macos-supplement',
    artifacts: [makeMacosArtifact({ signingPolicy: 'test-signing' })],
  })
  assert.throws(
    () => verifyReleaseCandidate(testSignedMacSupplement, makeTrustedRun({}, [
      { id: 100, name: RELEASE_CANDIDATE_ARTIFACT, expired: false },
      { id: 102, name: MACOS_ARTIFACT, expired: false },
    ]), 'macos-supplement'),
    /test-signing/,
  )

  // Coexistence: a segregated Wisle-windows-x64-test-signed artifact on the run MUST NOT block promotion of the clean Wisle-windows-x64 artifact.
  const cleanCandidate = makeCandidate()
  const runWithSegregatedTestSigned = makeTrustedRun({}, [
    { id: 100, name: RELEASE_CANDIDATE_ARTIFACT, expired: false },
    { id: 101, name: WINDOWS_ARTIFACT, expired: false },
    { id: 102, name: MACOS_ARTIFACT, expired: false },
    { id: 103, name: 'Wisle-windows-x64-test-signed', expired: false },
  ])
  const verified = verifyReleaseCandidate(cleanCandidate, runWithSegregatedTestSigned, 'primary')
  assert.equal(verified.signingPolicy, 'unsigned')

  // requireProductionSigning gate rejects unsigned while accepting production.
  assert.throws(
    () => verifyReleaseCandidate(cleanCandidate, makeTrustedRun(), { kind: 'primary', requireProductionSigning: true }),
    /Production signing is required/,
  )
  const fullProd = makeCandidate({
    artifacts: [
      makeWindowsArtifact({ signingPolicy: 'production' }),
      makeMacosArtifact({ signingPolicy: 'production' }),
    ],
  })
  assert.equal(
    verifyReleaseCandidate(fullProd, makeTrustedRun(), { kind: 'primary', requireProductionSigning: true }).signingPolicy,
    'production',
  )
})

test('I-18: macos-supplement enforces the exact same build-release.yml main trust boundary and binds to existing Release', () => {
  const macCandidate = makeCandidate({
    intent: 'macos-supplement',
    artifacts: [makeMacosArtifact()],
  })
  const trusted = makeTrustedRun({}, [
    { id: 100, name: RELEASE_CANDIDATE_ARTIFACT, expired: false },
    { id: 102, name: MACOS_ARTIFACT, expired: false },
  ])
  const existingRelease = {
    id: 77,
    tag_name: TAG,
    target_commitish: SHA,
    draft: false,
    prerelease: false,
  }

  const verified = verifyReleaseCandidate(macCandidate, trusted, {
    kind: 'macos-supplement',
    repository: REPO,
    sourceSha: SHA,
    version: VERSION,
    tag: TAG,
    release: existingRelease,
  })
  assert.equal(verified.intent, 'macos-supplement')
  assert.equal(verified.macosArtifact.name, MACOS_ARTIFACT)
  assert.equal(verified.signingPolicy, 'production')

  // Diagnostic intent or diagnostic workflow must NEVER pass formal supplement verification.
  const diagnosticCandidate = makeCandidate({
    intent: 'diagnostic',
    workflowPath: '.github/workflows/release-macos-diagnostic.yml',
    artifacts: [makeMacosArtifact()],
    ciVerificationRefs: [],
  })
  assert.throws(
    () => verifyReleaseCandidate(diagnosticCandidate, trusted, 'macos-supplement'),
    /Diagnostic release candidates/,
  )
  assert.throws(
    () => verifyReleaseCandidate(macCandidate, makeTrustedRun({ path: '.github/workflows/release-macos-diagnostic.yml' }), 'macos-supplement'),
    /trusted producer workflow/,
  )
  // Non-main branch supplement run must be rejected (no weaker second auth track).
  assert.throws(
    () => verifyReleaseCandidate(macCandidate, makeTrustedRun({ head_branch: 'codex/supplement-macos' }), 'macos-supplement'),
    /main branch/,
  )
  // Release identity mismatches (draft, prerelease, tag, target_commitish) rejected.
  for (const badRelease of [
    { ...existingRelease, draft: true },
    { ...existingRelease, prerelease: true },
    { ...existingRelease, tag_name: 'v0.3.21' },
    { ...existingRelease, target_commitish: 'e'.repeat(40) },
  ]) {
    assert.throws(
      () => verifyReleaseCandidate(macCandidate, trusted, {
        kind: 'macos-supplement',
        repository: REPO,
        sourceSha: SHA,
        version: VERSION,
        tag: TAG,
        release: badRelease,
      }),
      /existing published stable release/,
    )
  }
  // Windows-only candidate cannot satisfy macos-supplement intent.
  const winOnlyCandidate = makeCandidate({ artifacts: [makeWindowsArtifact()] })
  assert.throws(
    () => verifyReleaseCandidate(winOnlyCandidate, makeTrustedRun({}, [
      { id: 100, name: RELEASE_CANDIDATE_ARTIFACT, expired: false },
      { id: 101, name: WINDOWS_ARTIFACT, expired: false },
    ]), 'macos-supplement'),
    /darwin\/arm64/,
  )
})

test('I-19: artifact ID cross-check, archiveDigest cross-check, disk file verification, and CNB/Release digest parity', async (t) => {
  const archiveDigest = `sha256:${'f'.repeat(64)}`
  const candidate = makeCandidate({
    artifacts: [
      makeWindowsArtifact({ archiveDigest }),
      makeMacosArtifact(),
    ],
  })
  const trustedWithDigest = makeTrustedRun({}, [
    { id: 100, name: RELEASE_CANDIDATE_ARTIFACT, expired: false },
    { id: 101, name: WINDOWS_ARTIFACT, expired: false, digest: archiveDigest },
    { id: 102, name: MACOS_ARTIFACT, expired: false },
  ])
  assert.equal(verifyReleaseCandidate(candidate, trustedWithDigest, 'primary').tag, TAG)

  // Mismatched GitHub artifact ID, expired artifact, unmanifested artifact, or mismatched archiveDigest must fail.
  assert.throws(
    () => verifyReleaseCandidate(candidate, makeTrustedRun({}, [
      { id: 100, name: RELEASE_CANDIDATE_ARTIFACT, expired: false },
      { id: 999, name: WINDOWS_ARTIFACT, expired: false },
      { id: 102, name: MACOS_ARTIFACT, expired: false },
    ]), 'primary'),
    /artifact id/,
  )
  assert.throws(
    () => verifyReleaseCandidate(candidate, makeTrustedRun({}, [
      { id: 100, name: RELEASE_CANDIDATE_ARTIFACT, expired: false },
      { id: 101, name: WINDOWS_ARTIFACT, expired: false, digest: `sha256:${'0'.repeat(64)}` },
      { id: 102, name: MACOS_ARTIFACT, expired: false },
    ]), 'primary'),
    /archiveDigest/,
  )
  assert.throws(
    () => verifyReleaseCandidate(makeCandidate({ artifacts: [makeWindowsArtifact()] }), makeTrustedRun(), 'primary'),
    /Unmanifested release artifact/,
  )

  // Disk file integrity verification & CLI create/verify end-to-end.
  const dir = mkdtempSync(join(tmpdir(), 'rc-cli-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const winDir = join(dir, 'win')
  const macDir = join(dir, 'mac')
  const outDir = join(dir, 'out')
  mkdirSync(winDir)
  mkdirSync(macDir)
  writeFileSync(join(winDir, `Wisle-Setup-${VERSION}.exe`), 'real-setup-bytes')
  writeFileSync(join(winDir, `Wisle-Setup-${VERSION}.exe.blockmap`), 'real-blockmap-bytes')
  writeFileSync(join(winDir, 'latest.yml'), `version: ${VERSION}\n`)
  writeFileSync(join(macDir, `Wisle-${VERSION}-mac-arm64.dmg`), 'real-dmg-bytes')

  const manifestPath = join(outDir, RELEASE_CANDIDATE_FILENAME)
  execFileSync(process.execPath, [
    CLI_PATH,
    'create',
    '--output', manifestPath,
    '--repository', REPO,
    '--workflow-path', PRIMARY_RELEASE_WORKFLOW,
    '--run-id', '42001',
    '--run-attempt', '1',
    '--source-sha', SHA,
    '--ref', 'refs/heads/main',
    '--version', VERSION,
    '--intent', 'primary',
    '--windows-dir', winDir,
    '--windows-artifact-id', '101',
    '--windows-signing-policy', 'unsigned',
    '--macos-dir', macDir,
    '--macos-artifact-id', '102',
    '--macos-signing-policy', 'production',
    '--ci-ref', `.github/workflows/ci-core.yml=41001:success:${SHA}`,
  ], { encoding: 'utf8' })

  const parsed = await readReleaseCandidateManifest(outDir)
  assert.equal(parsed.tag, TAG)
  assert.equal(parsed.artifacts.length, 2)

  const verifiedWin = await verifyArtifactFilesOnDisk(
    parsed.artifacts.find(a => a.name === WINDOWS_ARTIFACT),
    winDir,
  )
  const verifiedMac = await verifyArtifactFilesOnDisk(
    parsed.artifacts.find(a => a.name === MACOS_ARTIFACT),
    macDir,
  )

  // Release/CNB digest parity passes on exact bytes and rejects tampered bytes or missing/extra files.
  const allPublishedFiles = [
    ...verifiedWin.files,
    ...verifiedMac.files,
    { name: 'SHA512SUMS.txt', size: 10, sha256: 'a'.repeat(64), sha512: 'b'.repeat(128) },
  ]
  verifyReleaseCandidateDigestParity({ tag_name: TAG, target_commitish: SHA }, allPublishedFiles, parsed)

  assert.throws(
    () => verifyReleaseCandidateDigestParity(
      { tag_name: TAG, target_commitish: SHA },
      allPublishedFiles.map(file => file.name.endsWith('.dmg') ? { ...file, sha256: '0'.repeat(64) } : file),
      parsed,
    ),
    /digest mismatch/,
  )
  assert.throws(
    () => verifyReleaseCandidateDigestParity(
      { tag_name: TAG, target_commitish: SHA },
      [...allPublishedFiles, { name: 'rogue.exe', size: 4, sha256: '1'.repeat(64), sha512: '2'.repeat(128) }],
      parsed,
    ),
    /unexpected file/,
  )

  // CLI verify subcommand succeeds on matching run + artifacts JSON.
  const runJsonPath = join(dir, 'run.json')
  const artifactsJsonPath = join(dir, 'artifacts.json')
  const trustedObj = makeTrustedRun()
  writeFileSync(runJsonPath, JSON.stringify(trustedObj.run))
  writeFileSync(artifactsJsonPath, JSON.stringify({ artifacts: trustedObj.artifacts }))
  const verifyOut = execFileSync(process.execPath, [
    CLI_PATH,
    'verify',
    '--manifest', manifestPath,
    '--run-json', runJsonPath,
    '--artifacts-json', artifactsJsonPath,
    '--intent', 'primary',
    '--repository', REPO,
    '--source-sha', SHA,
    '--version', VERSION,
  ], { encoding: 'utf8' })
  assert.match(verifyOut, /Verified release candidate: v0\.3\.20/)

  // Diagnostic CLI invocation (--intent diagnostic --ci-refs-json '[]') succeeds to write, but formal verification rejects it.
  const diagManifestPath = join(dir, 'diag-out', RELEASE_CANDIDATE_FILENAME)
  execFileSync(process.execPath, [
    CLI_PATH,
    'create',
    '--output', diagManifestPath,
    '--repository', REPO,
    '--workflow-path', '.github/workflows/release-macos-diagnostic.yml',
    '--run-id', '42002',
    '--run-attempt', '1',
    '--source-sha', SHA,
    '--ref', 'refs/heads/main',
    '--version', VERSION,
    '--intent', 'diagnostic',
    '--macos-dir', macDir,
    '--macos-artifact-id', '105',
    '--macos-signing-policy', 'unsigned',
    '--macos-archive-digest', archiveDigest,
    '--ci-refs-json', '[]',
  ], { encoding: 'utf8' })
  const diagParsed = await readReleaseCandidateManifest(join(dir, 'diag-out'))
  assert.equal(diagParsed.intent, 'diagnostic')
  assert.equal(diagParsed.artifacts[0].name, MACOS_DIAGNOSTIC_ARTIFACT)
  assert.equal(diagParsed.artifacts[0].archiveDigest, archiveDigest)
  assert.throws(() => verifyReleaseCandidate(diagParsed, trustedObj, 'primary'), /Diagnostic release candidates/)
  assert.throws(() => verifyReleaseCandidate(diagParsed, trustedObj, 'macos-supplement'), /Diagnostic release candidates/)
  assert.throws(
    () => verifyReleaseCandidateDigestParity({ tag_name: TAG, target_commitish: SHA }, allPublishedFiles, diagParsed),
    /diagnostic release candidate/,
  )

  // Tampering a file on disk causes verifyArtifactFilesOnDisk to reject.
  writeFileSync(join(macDir, `Wisle-${VERSION}-mac-arm64.dmg`), 'tampered-bytes')
  await assert.rejects(
    verifyArtifactFilesOnDisk(parsed.artifacts.find(a => a.name === MACOS_ARTIFACT), macDir),
    /size mismatch|digest mismatch/,
  )

  // Symlink inside manifest directory is rejected by readReleaseCandidateManifest.
  const symDir = join(dir, 'sym-manifest')
  mkdirSync(symDir)
  symlinkSync(manifestPath, join(symDir, RELEASE_CANDIDATE_FILENAME))
  await assert.rejects(readReleaseCandidateManifest(symDir), /regular file/)

  // buildArtifactRecordFromDir rejects symlinks.
  const badArtDir = join(dir, 'bad-art')
  mkdirSync(badArtDir)
  symlinkSync(manifestPath, join(badArtDir, 'linked.dmg'))
  await assert.rejects(
    buildArtifactRecordFromDir({
      name: MACOS_ARTIFACT,
      id: 200,
      platform: 'darwin',
      arch: 'arm64',
      signingPolicy: 'unsigned',
      directory: badArtDir,
    }),
    /regular files/,
  )
})

test('verifyTrustedReleaseRun rejects non-formal workflows directly', () => {
  assert.equal(verifyTrustedReleaseRun(makeTrustedRun().run, { repository: REPO, sourceSha: SHA }).runId, '42001')
  assert.throws(
    () => verifyTrustedReleaseRun(makeTrustedRun({ path: '.github/workflows/test.yml' }).run),
    /build-release\.yml/,
  )
  assert.throws(() => JSON.parse(readFileSync(CLI_PATH, 'utf8')), SyntaxError)
})

test('P1-5: create binds diagnostic macOS artifacts to Wisle-macos-diagnostic-arm64 while keeping formal intents bound to Wisle-macos-arm64', async (t) => {
  assert.equal(MACOS_DIAGNOSTIC_ARTIFACT, 'Wisle-macos-diagnostic-arm64')

  const dir = mkdtempSync(join(tmpdir(), 'rc-diag-name-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const macDir = join(dir, 'mac')
  mkdirSync(macDir)
  writeFileSync(join(macDir, `Wisle-${VERSION}-mac-arm64.dmg`), 'dmg-bytes')

  const baseCreateArgs = [
    CLI_PATH,
    'create',
    '--repository', REPO,
    '--run-id', '42001',
    '--run-attempt', '1',
    '--source-sha', SHA,
    '--ref', 'refs/heads/main',
    '--version', VERSION,
    '--macos-dir', macDir,
    '--macos-artifact-id', '102',
    '--macos-signing-policy', 'unsigned',
  ]

  // 1. Default diagnostic intent emits Wisle-macos-diagnostic-arm64 and is rejected by verifyReleaseCandidate for both formal intents.
  const diagDefaultDir = join(dir, 'diag-default')
  execFileSync(process.execPath, [
    ...baseCreateArgs,
    '--output', join(diagDefaultDir, RELEASE_CANDIDATE_FILENAME),
    '--workflow-path', '.github/workflows/release-macos-diagnostic.yml',
    '--intent', 'diagnostic',
    '--ci-refs-json', '[]',
  ], { encoding: 'utf8' })
  const diagDefault = await readReleaseCandidateManifest(diagDefaultDir)
  assert.equal(diagDefault.intent, 'diagnostic')
  assert.equal(diagDefault.artifacts.length, 1)
  assert.equal(diagDefault.artifacts[0].name, 'Wisle-macos-diagnostic-arm64')

  const trustedWithDiagArtifact = makeTrustedRun({}, [
    { id: 100, name: RELEASE_CANDIDATE_ARTIFACT, expired: false },
    { id: 102, name: MACOS_DIAGNOSTIC_ARTIFACT, expired: false },
  ])
  assert.throws(() => verifyReleaseCandidate(diagDefault, trustedWithDiagArtifact, 'primary'), /Diagnostic release candidates/)
  assert.throws(() => verifyReleaseCandidate(diagDefault, trustedWithDiagArtifact, 'macos-supplement'), /Diagnostic release candidates/)

  // 2. Explicit --macos-artifact-name works for diagnostic intent and remains non-promotable.
  const diagCustomDir = join(dir, 'diag-custom')
  execFileSync(process.execPath, [
    ...baseCreateArgs,
    '--output', join(diagCustomDir, RELEASE_CANDIDATE_FILENAME),
    '--workflow-path', '.github/workflows/release-macos-diagnostic.yml',
    '--intent', 'diagnostic',
    '--macos-artifact-name', 'Wisle-macos-diagnostic-custom',
    '--ci-refs-json', '[]',
  ], { encoding: 'utf8' })
  const diagCustom = await readReleaseCandidateManifest(diagCustomDir)
  assert.equal(diagCustom.intent, 'diagnostic')
  assert.equal(diagCustom.artifacts[0].name, 'Wisle-macos-diagnostic-custom')
  assert.throws(() => verifyReleaseCandidate(diagCustom, trustedWithDiagArtifact, 'primary'), /Diagnostic release candidates/)
  assert.throws(() => verifyReleaseCandidate(diagCustom, trustedWithDiagArtifact, 'macos-supplement'), /Diagnostic release candidates/)

  // 3. Formal primary and macos-supplement intents still emit Wisle-macos-arm64.
  const primaryDir = join(dir, 'primary')
  execFileSync(process.execPath, [
    ...baseCreateArgs,
    '--output', join(primaryDir, RELEASE_CANDIDATE_FILENAME),
    '--workflow-path', PRIMARY_RELEASE_WORKFLOW,
    '--intent', 'primary',
    '--ci-ref', `.github/workflows/ci-core.yml=41001:success:${SHA}`,
  ], { encoding: 'utf8' })
  const primaryManifest = await readReleaseCandidateManifest(primaryDir)
  assert.equal(primaryManifest.intent, 'primary')
  assert.equal(primaryManifest.artifacts[0].name, 'Wisle-macos-arm64')

  const supplementDir = join(dir, 'supplement')
  execFileSync(process.execPath, [
    ...baseCreateArgs,
    '--output', join(supplementDir, RELEASE_CANDIDATE_FILENAME),
    '--workflow-path', PRIMARY_RELEASE_WORKFLOW,
    '--intent', 'macos-supplement',
    '--ci-ref', `.github/workflows/ci-core.yml=41001:success:${SHA}`,
  ], { encoding: 'utf8' })
  const supplementManifest = await readReleaseCandidateManifest(supplementDir)
  assert.equal(supplementManifest.intent, 'macos-supplement')
  assert.equal(supplementManifest.artifacts[0].name, 'Wisle-macos-arm64')

  // 4. Formal intents reject overriding --macos-artifact-name to anything other than Wisle-macos-arm64.
  for (const formalIntent of ['primary', 'macos-supplement']) {
    assert.throws(
      () => execFileSync(process.execPath, [
        ...baseCreateArgs,
        '--output', join(dir, `bad-${formalIntent}`, RELEASE_CANDIDATE_FILENAME),
        '--workflow-path', PRIMARY_RELEASE_WORKFLOW,
        '--intent', formalIntent,
        '--macos-artifact-name', MACOS_DIAGNOSTIC_ARTIFACT,
        '--ci-ref', `.github/workflows/ci-core.yml=41001:success:${SHA}`,
      ], { encoding: 'utf8', stdio: 'pipe' }),
      (err) => err && typeof err.stderr === 'string' && err.stderr.includes(`Formal release intent ${formalIntent} requires macOS artifact name ${MACOS_ARTIFACT}`),
    )
  }

  // 5. Even a manually forged formal manifest carrying Wisle-macos-diagnostic-arm64 is rejected by verifyReleaseCandidate.
  const forgedPrimary = makeCandidate({
    intent: 'primary',
    artifacts: [makeWindowsArtifact(), { ...makeMacosArtifact(), name: MACOS_DIAGNOSTIC_ARTIFACT }],
  })
  assert.throws(
    () => verifyReleaseCandidate(forgedPrimary, makeTrustedRun({}, [
      { id: 100, name: RELEASE_CANDIDATE_ARTIFACT, expired: false },
      { id: 101, name: WINDOWS_ARTIFACT, expired: false },
      { id: 102, name: MACOS_DIAGNOSTIC_ARTIFACT, expired: false },
    ]), 'primary'),
    /Unexpected artifact in primary release candidate/,
  )
  const forgedSupplement = makeCandidate({
    intent: 'macos-supplement',
    artifacts: [{ ...makeMacosArtifact(), name: MACOS_DIAGNOSTIC_ARTIFACT }],
  })
  assert.throws(
    () => verifyReleaseCandidate(forgedSupplement, trustedWithDiagArtifact, 'macos-supplement'),
    /darwin\/arm64/,
  )
})
