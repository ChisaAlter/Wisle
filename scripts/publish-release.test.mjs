import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, copyFileSync, readdirSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, basename } from 'node:path'
import { releaseDecision, publish } from './publish-release.mjs'
import {
  MACOS_ARTIFACT,
  PRIMARY_RELEASE_WORKFLOW,
  RELEASE_CANDIDATE_ARTIFACT,
  RELEASE_CANDIDATE_FILENAME,
  WINDOWS_ARTIFACT,
  computeArtifactDigest,
  createReleaseCandidateManifest,
} from './lib/release-candidate.mjs'

const sha = 'a'.repeat(40)
const repo = 'owner/project'
const run = {
  id: 12,
  run_attempt: 1,
  status: 'completed',
  conclusion: 'success',
  path: PRIMARY_RELEASE_WORKFLOW,
  head_branch: 'main',
  head_repository: { full_name: repo },
  event: 'workflow_dispatch',
  head_sha: sha,
  html_url: 'https://github.com/owner/project/actions/runs/12',
}
const artifact = { id: 101, name: WINDOWS_ARTIFACT, expired: false }
const candidateArtifact = { id: 100, name: RELEASE_CANDIDATE_ARTIFACT, expired: false }
const macosArtifact = { id: 102, name: MACOS_ARTIFACT, expired: false }
const state = () => ({
  run: { ...run },
  repo,
  sha,
  version: '1.2.3',
  latest: { tag_name: 'v1.2.2' },
  existing: null,
  artifacts: [candidateArtifact, artifact, macosArtifact],
})

const hash = (bytes, algorithm = 'sha256', encoding = 'hex') => createHash(algorithm).update(bytes).digest(encoding)

test('only a successful matching main build-release.yml run may publish', () => {
  assert.deepEqual(releaseDecision(state()), { tag: 'v1.2.3', macos: true })
  assert.deepEqual(releaseDecision({ ...state(), run: { ...run, event: 'push' } }), { tag: 'v1.2.3', macos: true })
  for (const change of [
    { conclusion: 'failure' },
    { conclusion: 'cancelled' },
    { status: 'in_progress' },
    { event: 'pull_request' },
    { head_branch: 'feature' },
    { head_sha: 'b'.repeat(40) },
    { head_repository: { full_name: 'fork/project' } },
    { path: '.github/workflows/test.yml' },
    { path: '.github/workflows/release-macos-diagnostic.yml' },
    { path: '.github/workflows/old.yml' },
  ]) {
    assert.throws(
      () => releaseDecision({ ...state(), run: { ...run, ...change } }),
      /build-release|main branch|repository|head_sha|push or workflow_dispatch|completed successful/,
    )
  }
})

test('same or older versions fail closed unless retrying the identical published commit without overwrite', () => {
  // Fail-closed contract: a release from a different commit or an older/equal version than the
  // latest published desktop tag must exit non-zero rather than green-skipping. Only re-running
  // the already published release on the exact same source commit stays a non-destructive skip.
  assert.throws(() => releaseDecision({ ...state(), existing: { draft: false } }), /already published from another commit/)
  assert.throws(() => releaseDecision({ ...state(), existing: { draft: false, target_commitish: 'b'.repeat(40) } }), /already published from another commit/)
  assert.match(releaseDecision({ ...state(), existing: { draft: false, target_commitish: sha } }).skip, /already published/)
  assert.throws(() => releaseDecision({ ...state(), latest: { tag_name: 'v1.3.0' } }), /must be newer/)
  assert.throws(() => releaseDecision({ ...state(), latest: { tag_name: 'v1.2.3' } }), /must be newer/)
  assert.equal(releaseDecision({ ...state(), latest: null }).tag, 'v1.2.3')
})

test('0.3.19 equal to or below latest published tag is rejected and 0.3.20 passes', () => {
  const base = { ...state(), version: '0.3.19' }
  assert.throws(() => releaseDecision({ ...base, latest: { tag_name: 'v0.3.19' } }), /must be newer/)
  assert.throws(() => releaseDecision({ ...base, latest: { tag_name: 'v0.3.20' } }), /must be newer/)
  assert.deepEqual(releaseDecision({ ...state(), version: '0.3.20', latest: { tag_name: 'v0.3.19' } }), { tag: 'v0.3.20', macos: true })
})

test('a non-desktop latest tag never breaks the version comparison', () => {
  for (const tagName of ['magpie-v0.1.4708', 'whalebridge-v1.1.0', 'android-v2', 'nightly']) {
    assert.deepEqual(releaseDecision({ ...state(), latest: { tag_name: tagName } }), { tag: 'v1.2.3', macos: true })
    assert.equal(releaseDecision({ ...state(), latest: { tag_name: tagName }, artifacts: [candidateArtifact, artifact] }).macos, false)
  }
})

test('a version bump without a macOS installer is refused instead of publishing Windows-only', () => {
  assert.throws(() => releaseDecision({ ...state(), artifacts: [candidateArtifact, artifact] }), /macOS installer/)
  assert.throws(() => releaseDecision({ ...state(), artifacts: [candidateArtifact, artifact, { ...macosArtifact, expired: true }] }), /macOS installer/)
  assert.equal(releaseDecision({ ...state(), artifacts: [candidateArtifact, artifact, { ...macosArtifact, expired: false }] }).macos, true)
  // The first published desktop release has no predecessor to supersede.
  assert.equal(releaseDecision({ ...state(), latest: null, artifacts: [candidateArtifact, artifact] }).macos, false)
})

test('a Windows-only publish needs windowsOnlyTag to equal the version tag exactly', () => {
  const windowsOnly = { ...state(), artifacts: [candidateArtifact, artifact] }
  assert.throws(() => releaseDecision(windowsOnly), /macOS installer/)
  assert.deepEqual(releaseDecision({ ...windowsOnly, windowsOnlyTag: 'v1.2.3' }), { tag: 'v1.2.3', macos: false })
  assert.throws(() => releaseDecision({ ...windowsOnly, windowsOnlyTag: 'v9.9.9' }), /macOS installer/)
})

test('runs with no installer skip publishing; expired, missing candidate manifest, and foreign drafts do not pass', () => {
  assert.match(releaseDecision({ ...state(), artifacts: [] }).skip, /no installer/)
  assert.throws(() => releaseDecision({ ...state(), artifacts: [{ ...artifact, expired: true }, candidateArtifact] }), /expired/)
  assert.throws(() => releaseDecision({ ...state(), artifacts: [artifact, macosArtifact] }), /candidate manifest artifact/)
  assert.throws(() => releaseDecision({ ...state(), artifacts: [artifact, candidateArtifact, candidateArtifact, macosArtifact] }), /candidate manifest artifact/)
  assert.throws(() => releaseDecision({ ...state(), artifacts: [artifact, { ...candidateArtifact, expired: true }, macosArtifact] }), /candidate manifest artifact expired/)
  assert.throws(() => releaseDecision({ ...state(), existing: { draft: true, target_commitish: 'b'.repeat(40) } }), /another commit/)
})

function fixture(t, {
  corrupt = false,
  failUpload = false,
  existing = null,
  tagSha = null,
  macos = true,
  windowsSigningPolicy = 'unsigned',
  macosSigningPolicy = 'production',
  candidateOverride = null,
  candidateRawOverride = null,
  candidateSymlink = false,
  extraCandidateFile = false,
  dmgSymlink = false,
  dmgEmpty = false,
  dmgDirectory = false,
  corruptDraftAsset = null,
  corruptDraftSums = false,
  draftSymlink = null,
  missingDraftAsset = null,
  extraDraftAsset = false,
  extraArtifacts = [],
  version = '1.2.3',
  latestPublishedTag = 'v1.2.2',
} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'publish-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, '.github'))
  writeFileSync(join(root, 'package.json'), JSON.stringify({ version }))
  writeFileSync(join(root, '.github/release-notes.md'), '中文发布说明')
  writeFileSync(join(root, '.github/release-notes.en.md'), 'Release notes')
  const setupBytes = Buffer.from('installer bytes')
  const blockmapBytes = Buffer.from('blockmap')
  const dmgBytes = Buffer.from('dmg bytes')
  const setupName = `Wisle-Setup-${version}.exe`
  const blockmapName = `${setupName}.blockmap`
  const dmgName = `Wisle-${version}-mac-arm64.dmg`
  const latestBytes = Buffer.from(JSON.stringify({
    version,
    files: [{ url: setupName, sha512: hash(setupBytes, 'sha512', 'base64'), size: setupBytes.length }],
  }))

  const winFiles = [
    { name: setupName, size: setupBytes.length, sha256: hash(setupBytes), sha512: hash(setupBytes, 'sha512') },
    { name: blockmapName, size: blockmapBytes.length, sha256: hash(blockmapBytes), sha512: hash(blockmapBytes, 'sha512') },
    { name: 'latest.yml', size: latestBytes.length, sha256: hash(latestBytes), sha512: hash(latestBytes, 'sha512') },
  ]
  const macFiles = [
    { name: dmgName, size: dmgBytes.length, sha256: hash(dmgBytes), sha512: hash(dmgBytes, 'sha512') },
  ]
  const candidateArtifacts = [
    {
      name: WINDOWS_ARTIFACT,
      id: artifact.id,
      platform: 'win32',
      arch: 'x64',
      signingPolicy: windowsSigningPolicy,
      sha256: computeArtifactDigest(winFiles),
      files: winFiles,
    },
    ...(macos
      ? [{
        name: MACOS_ARTIFACT,
        id: macosArtifact.id,
        platform: 'darwin',
        arch: 'arm64',
        signingPolicy: macosSigningPolicy,
        sha256: computeArtifactDigest(macFiles),
        files: macFiles,
      }]
      : []),
  ]
  const defaultManifest = createReleaseCandidateManifest({
    repository: repo,
    workflowPath: PRIMARY_RELEASE_WORKFLOW,
    runId: String(run.id),
    runAttempt: run.run_attempt,
    sourceSha: sha,
    ref: 'refs/heads/main',
    version,
    tag: `v${version}`,
    intent: 'primary',
    artifacts: candidateArtifacts,
    ciVerificationRefs: [
      { workflow: '.github/workflows/ci-core.yml', runId: '10', conclusion: 'success', headSha: sha },
      { workflow: '.github/workflows/ci-windows.yml', runId: '11', conclusion: 'success', headSha: sha },
    ],
  })

  const calls = []
  const downloads = []
  const uploadedFiles = new Map()
  let uploadedSums
  const releases = [
    { tag_name: 'whalebridge-v9.9.9', draft: false, prerelease: false },
    ...(latestPublishedTag ? [{ tag_name: latestPublishedTag, draft: false, prerelease: false }] : []),
    ...(existing ? [{ ...existing, tag_name: `v${version}` }] : []),
  ]
  const request = async (path, options = {}) => {
    calls.push([path, options])
    if (path.endsWith('/actions/runs/12')) return run
    if (path.includes('/releases?')) return releases
    if (path.includes('/artifacts?')) {
      const base = macos ? [candidateArtifact, artifact, macosArtifact] : [candidateArtifact, artifact]
      return { artifacts: [...base, ...extraArtifacts] }
    }
    if (path.endsWith('/git/ref/tags/v' + version)) return tagSha ? { ref: 'refs/tags/v' + version } : null
    if (path.endsWith('/commits/v' + version)) {
      if (!tagSha) throw new Error('GitHub commits API returns HTTP 422 for a missing tag')
      return { sha: tagSha }
    }
    if (options.method === 'POST') {
      assert.equal(options.body.draft, true)
      assert.equal(options.body.target_commitish, sha)
      return { id: 7, draft: true, target_commitish: sha }
    }
    if (options.method === 'PATCH') return { html_url: `https://github.com/owner/project/releases/tag/v${version}` }
    throw new Error('Unexpected request ' + path)
  }
  const gh = args => {
    calls.push(['gh', args])
    if (args[0] === 'run') {
      const directory = args[args.indexOf('--dir') + 1]
      const name = args[args.indexOf('--name') + 1]
      downloads.push(directory)
      mkdirSync(directory, { recursive: true })
      if (name === RELEASE_CANDIDATE_ARTIFACT) {
        const target = join(directory, RELEASE_CANDIDATE_FILENAME)
        const payload = candidateRawOverride !== null
          ? candidateRawOverride
          : JSON.stringify(candidateOverride !== null ? candidateOverride : defaultManifest)
        if (candidateSymlink) {
          const real = join(root, 'real-candidate.json')
          writeFileSync(real, payload)
          symlinkSync(real, target)
        } else {
          writeFileSync(target, payload)
        }
        if (extraCandidateFile) writeFileSync(join(directory, 'extra.json'), '{}')
        return
      }
      if (name === MACOS_ARTIFACT) {
        const target = join(directory, dmgName)
        if (dmgSymlink) {
          const real = join(root, 'real.dmg')
          writeFileSync(real, dmgBytes)
          symlinkSync(real, target)
        } else if (dmgDirectory) {
          mkdirSync(target)
        } else {
          writeFileSync(target, dmgEmpty ? '' : dmgBytes)
        }
        return
      }
      writeFileSync(join(directory, setupName), corrupt ? 'changed bytes' : setupBytes)
      writeFileSync(join(directory, blockmapName), blockmapBytes)
      writeFileSync(join(directory, 'latest.yml'), latestBytes)
    } else if (args[0] === 'release' && args[1] === 'upload') {
      if (failUpload) throw new Error('upload interrupted')
      const repoFlag = args.indexOf('--repo')
      for (const filePath of args.slice(3, repoFlag)) {
        uploadedFiles.set(basename(filePath), readFileSync(filePath))
      }
      const sumsPath = args.find(a => basename(a) === 'SHA512SUMS.txt')
      uploadedSums = readFileSync(sumsPath, 'utf8')
      copyFileSync(sumsPath, join(root, 'uploaded-SHA512SUMS.txt'))
    } else if (args[0] === 'release' && args[1] === 'download') {
      const directory = args[args.indexOf('--dir') + 1]
      downloads.push(directory)
      mkdirSync(directory, { recursive: true })
      for (const [name, content] of uploadedFiles) {
        if (missingDraftAsset === name) continue
        const target = join(directory, name)
        if (draftSymlink === name) {
          const real = join(root, 'draft-link-' + name)
          writeFileSync(real, content)
          symlinkSync(real, target)
        } else if (corruptDraftAsset === name) {
          writeFileSync(target, Buffer.from('corrupted draft bytes'))
        } else if (corruptDraftSums && name === 'SHA512SUMS.txt') {
          writeFileSync(target, Buffer.from(content.toString('utf8').replace(/[0-9a-f]/, '0') + ' '))
        } else {
          writeFileSync(target, content)
        }
      }
      if (extraDraftAsset) writeFileSync(join(directory, 'unexpected.bin'), 'extra')
    } else {
      throw new Error('Unexpected gh command: ' + args.join(' '))
    }
  }
  t.after(() => {
    for (const path of downloads) rmSync(join(path, '..'), { recursive: true, force: true })
  })
  return { options: { repo, runId: '12', request, gh, sha, root, output: () => {} }, calls, sums: () => uploadedSums, defaultManifest }
}

test('actual publication path verifies candidate manifest, validates bytes, emits updater checksums, re-downloads draft assets and uploads before making public', async t => {
  const f = fixture(t, {
    extraArtifacts: [{ id: 103, name: 'Wisle-windows-x64-test-signed', expired: false }],
  })
  const result = await publish(f.options)
  assert.match(result.url, /v1.2.3$/)
  assert.equal(result.sha256, hash(Buffer.from('installer bytes')))
  assert.equal(result.signingPolicy, 'unsigned')
  assert.match(f.sums(), new RegExp(hash(Buffer.from('installer bytes'), 'sha512') + '  Wisle-Setup-1.2.3.exe'))
  assert.match(f.sums(), new RegExp(hash(Buffer.from('dmg bytes'), 'sha512') + '  Wisle-1.2.3-mac-arm64.dmg'))
  const upload = f.calls.findIndex(([name, args]) => name === 'gh' && args[0] === 'release' && args[1] === 'upload')
  const verifyDownload = f.calls.findIndex(([name, args]) => name === 'gh' && args[0] === 'release' && args[1] === 'download')
  const makePublic = f.calls.findIndex(([, o]) => o.method === 'PATCH')
  assert.ok(upload >= 0 && verifyDownload > upload && makePublic > verifyDownload)
  const body = f.calls.find(([, o]) => o.method === 'PATCH')[1].body.body
  assert.match(body, /^中文发布说明\n\n<details>\n<summary>English<\/summary>\n\nRelease notes\n\n<\/details>/)
  assert.doesNotMatch(body, /Source:|Build:|Setup SHA256:/)
  assert.ok(f.calls.some(([path, options]) => path.endsWith('/git/ref/tags/v1.2.3') && options.missing))
  assert.ok(!f.calls.some(([path]) => path.endsWith('/commits/v1.2.3')))
})

test('a version bump whose build-release run has no macOS artifact is refused before any upload', async t => {
  const f = fixture(t, { macos: false })
  await assert.rejects(publish(f.options), /macOS installer/)
  assert.ok(!f.calls.some(([name, args]) => name === 'gh' && args[0] === 'release'))
  assert.ok(!f.calls.some(([, o]) => o.method === 'POST'))
})

test('an existing matching tag resolves its commit and may resume publication', async t => {
  const f = fixture(t, { tagSha: sha })
  assert.match((await publish(f.options)).url, /v1.2.3$/)
  assert.ok(f.calls.some(([path]) => path.endsWith('/commits/v1.2.3')))
})

test('corrupt assets, candidate manifest failures, test-signing policy, and a tag on another commit never upload', async t => {
  const cases = [
    { corrupt: true },
    { tagSha: 'b'.repeat(40) },
    { windowsSigningPolicy: 'test-signing' },
    { macosSigningPolicy: 'test-signing' },
    { candidateRawOverride: '{not json' },
    { candidateSymlink: true },
    { extraCandidateFile: true },
  ]
  for (const input of cases) {
    const f = fixture(t, input)
    await assert.rejects(publish(f.options), /mismatch|another commit|test-signing|JSON|regular file|contain only/)
    assert.ok(!f.calls.some(([name, args]) => name === 'gh' && args[0] === 'release'))
    assert.ok(!f.calls.some(([, o]) => o.method === 'POST'))
  }

  const rejectedTestSigned = fixture(t, { windowsSigningPolicy: 'test-signing' })
  await assert.rejects(publish(rejectedTestSigned.options), /test-signing/)

  const productionExplicit = fixture(t, { windowsSigningPolicy: 'production', macosSigningPolicy: 'production' })
  const prodResult = await publish(productionExplicit.options)
  assert.match(prodResult.url, /v1\.2\.3$/)
  assert.equal(prodResult.signingPolicy, 'production')
})

test('macOS DMG symlinks, directories, and zero-byte files are rejected before any upload', async t => {
  for (const input of [{ dmgSymlink: true }, { dmgDirectory: true }, { dmgEmpty: true }]) {
    const f = fixture(t, input)
    await assert.rejects(publish(f.options), /regular file|size mismatch/)
    assert.ok(!f.calls.some(([name, args]) => name === 'gh' && args[0] === 'release'))
    assert.ok(!f.calls.some(([, o]) => o.method === 'POST'))
  }
})

test('post-upload draft verification mismatch blocks PATCH and leaves release as draft', async t => {
  const cases = [
    { corruptDraftAsset: 'Wisle-Setup-1.2.3.exe' },
    { corruptDraftAsset: 'Wisle-1.2.3-mac-arm64.dmg' },
    { corruptDraftSums: true },
    { draftSymlink: 'Wisle-Setup-1.2.3.exe' },
    { draftSymlink: 'SHA512SUMS.txt' },
    { missingDraftAsset: 'latest.yml' },
    { extraDraftAsset: true },
  ]
  for (const input of cases) {
    const f = fixture(t, input)
    await assert.rejects(publish(f.options), /Uploaded draft/)
    assert.ok(f.calls.some(([name, args]) => name === 'gh' && args[0] === 'release' && args[1] === 'upload'))
    assert.ok(f.calls.some(([name, args]) => name === 'gh' && args[0] === 'release' && args[1] === 'download'))
    assert.ok(!f.calls.some(([, o]) => o.method === 'PATCH'))
  }
})

test('upload failure leaves a draft; retry uses the same build-release artifact and draft', async t => {
  const failing = fixture(t, { failUpload: true })
  await assert.rejects(publish(failing.options), /upload interrupted/)
  assert.ok(!failing.calls.some(([, o]) => o.method === 'PATCH'))
  const retry = fixture(t, { existing: { id: 7, draft: true, target_commitish: sha } })
  await publish(retry.options)
  assert.ok(!retry.calls.some(([, o]) => o.method === 'POST'))
  assert.ok(retry.calls.some(([name, args]) => name === 'gh' && args[0] === 'run' && args[2] === '12'))
})

test('stageDir captures all verified published release assets and SHA512SUMS.txt for SLSA attestation', async t => {
  const f = fixture(t)
  const stageDir = mkdtempSync(join(tmpdir(), 'publish-stage-'))
  t.after(() => {
    rmSync(stageDir, { recursive: true, force: true })
  })

  const result = await publish({ ...f.options, stageDir })
  assert.equal(result.tag, 'v1.2.3')

  const stagedNames = readdirSync(stageDir).sort()
  assert.deepEqual(stagedNames, [
    'SHA512SUMS.txt',
    'Wisle-1.2.3-mac-arm64.dmg',
    'Wisle-Setup-1.2.3.exe',
    'Wisle-Setup-1.2.3.exe.blockmap',
    'latest.yml',
  ])

  const stagedSums = readFileSync(join(stageDir, 'SHA512SUMS.txt'), 'utf8')
  assert.equal(stagedSums, f.sums())
  for (const name of ['Wisle-Setup-1.2.3.exe', 'Wisle-Setup-1.2.3.exe.blockmap', 'latest.yml', 'Wisle-1.2.3-mac-arm64.dmg']) {
    const expectedHex = hash(readFileSync(join(stageDir, name)), 'sha512')
    assert.match(stagedSums, new RegExp(expectedHex + '  ' + name.replaceAll('.', '\\.')))
  }
})

test('publish fails closed before any artifact download or release write on stale or missing-bump versions', async t => {
  const sameTagOtherCommit = fixture(t, {
    version: '0.3.19',
    existing: { id: 8, draft: false, prerelease: false, target_commitish: 'b'.repeat(40) },
    tagSha: 'b'.repeat(40),
  })
  await assert.rejects(publish(sameTagOtherCommit.options), /already published from another commit|belongs to another commit/)
  assert.ok(!sameTagOtherCommit.calls.some(([name]) => name === 'gh'))
  assert.ok(!sameTagOtherCommit.calls.some(([, o]) => o.method === 'POST' || o.method === 'PATCH'))

  const olderThanLatest = fixture(t, { version: '0.3.19', latestPublishedTag: 'v0.3.20', existing: null })
  await assert.rejects(publish(olderThanLatest.options), /must be newer than current latest v0\.3\.20/)
  assert.ok(!olderThanLatest.calls.some(([name]) => name === 'gh'))
  assert.ok(!olderThanLatest.calls.some(([, o]) => o.method === 'POST' || o.method === 'PATCH'))

  const freshMinorBump = fixture(t, { version: '0.3.19', latestPublishedTag: 'v0.3.18', existing: null, tagSha: sha })
  const published = await publish(freshMinorBump.options)
  assert.equal(published.tag, 'v0.3.19')
  assert.ok(freshMinorBump.calls.some(([path]) => path.endsWith('/commits/v0.3.19')))
})

test('publish rejects a version equal to latest when only a conflicting tag object is present', async t => {
  const f = fixture(t, {
    version: '0.3.19',
    latestPublishedTag: 'v0.3.19',
    existing: { id: 8, draft: false, prerelease: false, target_commitish: sha },
    tagSha: 'b'.repeat(40),
  })
  await assert.rejects(publish(f.options), /belongs to another commit/)
  assert.ok(!f.calls.some(([name]) => name === 'gh'))
  assert.ok(!f.calls.some(([, o]) => o.method === 'POST' || o.method === 'PATCH'))
})

test('publish retries an already published release on the identical commit idempotently without overwrite', async t => {
  const f = fixture(t, {
    version: '0.3.19',
    existing: { id: 8, draft: false, prerelease: false, target_commitish: sha },
    tagSha: sha,
  })
  const messages = []
  const result = await publish({ ...f.options, output: line => messages.push(line) })
  assert.ok('skipped' in result)
  assert.match(result.skipped, /already published/)
  assert.deepEqual(messages, [result.skipped])
  assert.ok(!f.calls.some(([name]) => name === 'gh'), 'idempotent skip must not download, upload or clobber assets')
  assert.ok(!f.calls.some(([, o]) => o.method === 'POST' || o.method === 'PATCH'), 'idempotent skip must not create, patch or make_latest a release')
})

test('publish rejects an already published release from the same commit when its git tag moved', async t => {
  const f = fixture(t, {
    version: '0.3.19',
    existing: { id: 8, draft: false, prerelease: false, target_commitish: sha },
    tagSha: 'b'.repeat(40),
  })
  await assert.rejects(publish(f.options), /Existing tag belongs to another commit/)
  assert.ok(!f.calls.some(([name]) => name === 'gh'))
  assert.ok(!f.calls.some(([, o]) => o.method === 'POST' || o.method === 'PATCH'))
})
