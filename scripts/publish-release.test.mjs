import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, copyFileSync, readdirSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, basename } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { releaseDecision, publish, preflight, locateSignedSetup, regenerateSignedWindowsMetadata } from './publish-release.mjs'

const sha = 'a'.repeat(40)
const repo = 'owner/project'
const run = { status: 'completed', conclusion: 'success', path: '.github/workflows/test.yml', head_branch: 'main',
  head_repository: { full_name: repo }, event: 'push', head_sha: sha, html_url: 'https://github.com/owner/project/actions/runs/12' }
const artifact = { name: 'Wisle-windows-x64', expired: false }
const checksumArtifact = { name: 'Wisle-windows-x64-checksum', expired: false }
const macosArtifact = { name: 'Wisle-macos-arm64', expired: false }
const state = () => ({ run: { ...run }, repo, sha, version: '1.2.3', latest: { tag_name: 'v1.2.2' }, existing: null, artifacts: [artifact, checksumArtifact, macosArtifact] })

test('only a successful matching main build may publish', () => {
  assert.deepEqual(releaseDecision(state()), { tag: 'v1.2.3', macos: true })
  for (const change of [{ conclusion: 'failure' }, { conclusion: 'cancelled' }, { status: 'in_progress' },
    { event: 'pull_request' }, { head_branch: 'feature' }, { head_sha: 'b'.repeat(40) },
    { head_repository: { full_name: 'fork/project' } }, { path: '.github/workflows/old.yml' }]) {
    assert.throws(() => releaseDecision({ ...state(), run: { ...run, ...change } }), /successful main/)
  }
})
test('same or older versions never replace a published release', () => {
  assert.match(releaseDecision({ ...state(), existing: { draft: false } }).skip, /already published/)
  assert.match(releaseDecision({ ...state(), latest: { tag_name: 'v1.3.0' } }).skip, /not newer/)
  assert.equal(releaseDecision({ ...state(), latest: null }).tag, 'v1.2.3')
})
test('a non-desktop latest tag never breaks the version comparison', () => {
  for (const tagName of ['magpie-v0.1.4708', 'whalebridge-v1.1.0', 'android-v2', 'nightly']) {
    assert.deepEqual(releaseDecision({ ...state(), latest: { tag_name: tagName } }), { tag: 'v1.2.3', macos: true })
    assert.equal(releaseDecision({ ...state(), latest: { tag_name: tagName }, artifacts: [artifact, checksumArtifact] }).macos, false)
  }
})
test('a version bump without a macOS installer is refused instead of publishing Windows-only', () => {
  assert.throws(() => releaseDecision({ ...state(), artifacts: [artifact, checksumArtifact] }), /macOS installer/)
  assert.throws(() => releaseDecision({ ...state(), artifacts: [artifact, checksumArtifact, { ...macosArtifact, expired: true }] }), /macOS installer/)
  assert.equal(releaseDecision({ ...state(), artifacts: [artifact, checksumArtifact, { ...macosArtifact, expired: false }] }).macos, true)
  // The first published desktop release has no predecessor to supersede.
  assert.equal(releaseDecision({ ...state(), latest: null, artifacts: [artifact, checksumArtifact] }).macos, false)
})
test('a Windows-only publish needs windowsOnlyTag to equal the version tag exactly', () => {
  const windowsOnly = { ...state(), artifacts: [artifact, checksumArtifact] }
  assert.throws(() => releaseDecision(windowsOnly), /macOS installer/)
  assert.deepEqual(releaseDecision({ ...windowsOnly, windowsOnlyTag: 'v1.2.3' }), { tag: 'v1.2.3', macos: false })
  assert.throws(() => releaseDecision({ ...windowsOnly, windowsOnlyTag: 'v9.9.9' }), /macOS installer/)
})
test('documentation-only builds skip publishing; expired, missing checksum, and foreign drafts do not pass', () => {
  assert.match(releaseDecision({ ...state(), artifacts: [] }).skip, /no installer/)
  assert.throws(() => releaseDecision({ ...state(), artifacts: [{ ...artifact, expired: true }, checksumArtifact] }), /expired/)
  assert.throws(() => releaseDecision({ ...state(), artifacts: [artifact, macosArtifact] }), /checksum artifact/)
  assert.throws(() => releaseDecision({ ...state(), artifacts: [artifact, checksumArtifact, checksumArtifact, macosArtifact] }), /checksum artifact/)
  assert.throws(() => releaseDecision({ ...state(), artifacts: [artifact, { ...checksumArtifact, expired: true }, macosArtifact] }), /checksum artifact expired/)
  assert.throws(() => releaseDecision({ ...state(), existing: { draft: true, target_commitish: 'b'.repeat(40) } }), /another commit/)
})

function fixture(t, {
  corrupt = false,
  failUpload = false,
  existing = null,
  tagSha = null,
  macos = true,
  checksumOverride = null,
  checksumSymlink = false,
  extraChecksumFile = false,
  dmgSymlink = false,
  dmgEmpty = false,
  dmgDirectory = false,
  corruptDraftAsset = null,
  corruptDraftSums = false,
  draftSymlink = null,
  missingDraftAsset = null,
  extraDraftAsset = false,
} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'publish-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, '.github'))
  writeFileSync(join(root, 'package.json'), JSON.stringify({ version: '1.2.3' }))
  writeFileSync(join(root, '.github/release-notes.md'), '中文发布说明')
  writeFileSync(join(root, '.github/release-notes.en.md'), 'Release notes')
  const bytes = Buffer.from('installer bytes')
  const setupName = 'Wisle-Setup-1.2.3.exe'
  const dmgName = 'Wisle-1.2.3-mac-arm64.dmg'
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const sha512 = createHash('sha512').update(bytes).digest('base64')
  const calls = []
  const downloads = []
  const uploadedFiles = new Map()
  let uploadedSums
  const releases = [
    { tag_name: 'whalebridge-v9.9.9', draft: false, prerelease: false },
    { tag_name: 'v1.2.2', draft: false, prerelease: false },
    ...(existing ? [{ ...existing, tag_name: 'v1.2.3' }] : []),
  ]
  const request = async (path, options = {}) => {
    calls.push([path, options])
    if (path.endsWith('/actions/runs/12')) return run
    if (path.includes('/releases?')) return releases
    if (path.includes('/artifacts?')) {
      return { artifacts: macos ? [artifact, checksumArtifact, macosArtifact] : [artifact, checksumArtifact] }
    }
    if (path.endsWith('/git/ref/tags/v1.2.3')) return tagSha ? { ref: 'refs/tags/v1.2.3' } : null
    if (path.endsWith('/commits/v1.2.3')) {
      if (!tagSha) throw new Error('GitHub commits API returns HTTP 422 for a missing tag')
      return { sha: tagSha }
    }
    if (options.method === 'POST') {
      assert.equal(options.body.draft, true)
      assert.equal(options.body.target_commitish, sha)
      return { id: 7, draft: true, target_commitish: sha }
    }
    if (options.method === 'PATCH') return { html_url: 'https://github.com/owner/project/releases/tag/v1.2.3' }
    throw new Error('Unexpected request ' + path)
  }
  const gh = args => {
    calls.push(['gh', args])
    if (args[0] === 'run') {
      const directory = args[args.indexOf('--dir') + 1]
      const name = args[args.indexOf('--name') + 1]
      downloads.push(directory)
      mkdirSync(directory, { recursive: true })
      if (name === 'Wisle-windows-x64-checksum') {
        const target = join(directory, 'windows-build-checksum.json')
        const payload = checksumOverride !== null ? checksumOverride : JSON.stringify({ file: setupName, sha256 })
        if (checksumSymlink) {
          const real = join(root, 'real-checksum.json')
          writeFileSync(real, payload)
          symlinkSync(real, target)
        } else {
          writeFileSync(target, payload)
        }
        if (extraChecksumFile) writeFileSync(join(directory, 'extra.json'), '{}')
        return
      }
      if (name === 'Wisle-macos-arm64') {
        const target = join(directory, dmgName)
        if (dmgSymlink) {
          const real = join(root, 'real.dmg')
          writeFileSync(real, 'dmg bytes')
          symlinkSync(real, target)
        } else if (dmgDirectory) {
          mkdirSync(target)
        } else {
          writeFileSync(target, dmgEmpty ? '' : 'dmg bytes')
        }
        return
      }
      writeFileSync(join(directory, setupName), corrupt ? 'changed bytes' : bytes)
      writeFileSync(join(directory, setupName + '.blockmap'), 'blockmap')
      writeFileSync(join(directory, 'latest.yml'), JSON.stringify({ version: '1.2.3', files: [{ url: setupName, sha512, size: bytes.length }] }))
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
  return { options: { repo, runId: '12', request, gh, sha, root, output: () => {} }, calls, sums: () => uploadedSums }
}
test('actual publication path validates bytes, emits updater checksums, re-downloads draft assets and uploads before making public', async t => {
  const f = fixture(t)
  const result = await publish(f.options)
  assert.match(result.url, /v1.2.3$/)
  assert.equal(result.sha256, createHash('sha256').update('installer bytes').digest('hex'))
  assert.match(f.sums(), new RegExp(createHash('sha512').update('installer bytes').digest('hex') + '  Wisle-Setup-1.2.3.exe'))
  assert.match(f.sums(), new RegExp(createHash('sha512').update('dmg bytes').digest('hex') + '  Wisle-1.2.3-mac-arm64.dmg'))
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

test('a version bump whose CI run has no macOS artifact is refused before any upload', async t => {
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
test('corrupt assets, build-time checksum failures, and a tag on another commit never upload', async t => {
  const cases = [
    { corrupt: true },
    { tagSha: 'b'.repeat(40) },
    { checksumOverride: JSON.stringify({ file: 'Wisle-Setup-1.2.3.exe', sha256: '0'.repeat(64) }) },
    { checksumOverride: JSON.stringify({ file: 'Wisle-Setup-9.9.9.exe', sha256: '0'.repeat(64) }) },
    { checksumOverride: '{not json' },
    { checksumSymlink: true },
    { extraChecksumFile: true },
  ]
  for (const input of cases) {
    const f = fixture(t, input)
    await assert.rejects(publish(f.options))
    assert.ok(!f.calls.some(([name, args]) => name === 'gh' && args[0] === 'release'))
    assert.ok(!f.calls.some(([, o]) => o.method === 'POST'))
  }
})
test('macOS DMG symlinks, directories, and zero-byte files are rejected before any upload', async t => {
  for (const input of [{ dmgSymlink: true }, { dmgDirectory: true }, { dmgEmpty: true }]) {
    const f = fixture(t, input)
    await assert.rejects(publish(f.options), /regular DMG|empty DMG/)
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
test('upload failure leaves a draft; retry uses the same CI artifact and draft', async t => {
  const failing = fixture(t, { failUpload: true })
  await assert.rejects(publish(failing.options), /upload interrupted/)
  assert.ok(!failing.calls.some(([, o]) => o.method === 'PATCH'))
  const retry = fixture(t, { existing: { id: 7, draft: true, target_commitish: sha } })
  await publish(retry.options)
  assert.ok(!retry.calls.some(([, o]) => o.method === 'POST'))
  assert.ok(retry.calls.some(([name, args]) => name === 'gh' && args[0] === 'run' && args[2] === '12'))
})
test('signed Windows installer regenerates blockmap, latest.yml, SHA512SUMS.txt and stages all published assets', async t => {
  const f = fixture(t)
  const signedDir = mkdtempSync(join(tmpdir(), 'publish-signed-'))
  const stageDir = mkdtempSync(join(tmpdir(), 'publish-stage-'))
  t.after(() => {
    rmSync(signedDir, { recursive: true, force: true })
    rmSync(stageDir, { recursive: true, force: true })
  })
  const signedBytes = Buffer.from('authenticode-signed-installer-payload-bytes-with-signature-trailer')
  writeFileSync(join(signedDir, 'Wisle-Setup-1.2.3.exe'), signedBytes)

  const result = await publish({ ...f.options, signedWindowsDir: signedDir, stageDir })
  assert.equal(result.signed, true)
  assert.equal(result.sha256, createHash('sha256').update(signedBytes).digest('hex'))

  const stagedNames = readdirSync(stageDir).sort()
  assert.deepEqual(stagedNames, [
    'SHA512SUMS.txt',
    'Wisle-1.2.3-mac-arm64.dmg',
    'Wisle-Setup-1.2.3.exe',
    'Wisle-Setup-1.2.3.exe.blockmap',
    'latest.yml',
  ])
  const stagedSetup = readFileSync(join(stageDir, 'Wisle-Setup-1.2.3.exe'))
  assert.ok(stagedSetup.equals(signedBytes))

  const stagedMeta = parseYaml(readFileSync(join(stageDir, 'latest.yml'), 'utf8'))
  const expectedBase64Sha512 = createHash('sha512').update(signedBytes).digest('base64')
  assert.equal(stagedMeta.version, '1.2.3')
  assert.equal(stagedMeta.files[0].url, 'Wisle-Setup-1.2.3.exe')
  assert.equal(stagedMeta.files[0].size, signedBytes.length)
  assert.equal(stagedMeta.files[0].sha512, expectedBase64Sha512)
  assert.equal(stagedMeta.path, 'Wisle-Setup-1.2.3.exe')
  assert.equal(stagedMeta.sha512, expectedBase64Sha512)

  const stagedBlockmap = readFileSync(join(stageDir, 'Wisle-Setup-1.2.3.exe.blockmap'))
  assert.notEqual(stagedBlockmap.toString('utf8'), 'blockmap')
  assert.ok(stagedBlockmap.length > 0)

  const stagedSums = readFileSync(join(stageDir, 'SHA512SUMS.txt'), 'utf8')
  assert.equal(stagedSums, f.sums())
  for (const name of ['Wisle-Setup-1.2.3.exe', 'Wisle-Setup-1.2.3.exe.blockmap', 'latest.yml', 'Wisle-1.2.3-mac-arm64.dmg']) {
    const expectedHex = createHash('sha512').update(readFileSync(join(stageDir, name))).digest('hex')
    assert.match(stagedSums, new RegExp(expectedHex + '  ' + name.replaceAll('.', '\\.')))
  }
})

test('locateSignedSetup and regenerateSignedWindowsMetadata reject missing or empty signed installers', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'publish-signed-bad-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  await assert.rejects(locateSignedSetup(dir, 'Wisle-Setup-1.2.3.exe'), /Expected exactly one signed/)
  writeFileSync(join(dir, 'Wisle-Setup-1.2.3.exe'), Buffer.alloc(0))
  await assert.rejects(locateSignedSetup(dir, 'Wisle-Setup-1.2.3.exe'), /must not be empty/)
  await assert.rejects(regenerateSignedWindowsMetadata({
    windowsDir: dir,
    setupName: 'Wisle-Setup-1.2.3.exe',
    signedSetupPath: join(dir, 'Wisle-Setup-1.2.3.exe'),
    version: '1.2.3',
  }), /must not be empty/)
})

test('preflight reports publish readiness with windowsArtifactId and skips non-publishable runs', async t => {
  const f = fixture(t)
  const withId = async (path, options) => {
    const res = await f.options.request(path, options)
    if (path.includes('/artifacts?')) {
      return { artifacts: res.artifacts.map((a, i) => ({ ...a, id: 100 + i })) }
    }
    return res
  }
  const ready = await preflight({ ...f.options, request: withId })
  assert.deepEqual(ready, { shouldPublish: true, tag: 'v1.2.3', macos: true, windowsArtifactId: '100' })

  const skipped = fixture(t, { existing: { id: 9, draft: false, target_commitish: sha } })
  const check = await preflight(skipped.options)
  assert.equal(check.shouldPublish, false)
  assert.match(check.skip, /already published/)
})

test('Development CI emits and uploads the separate Windows build checksum artifact', () => {
  const ci = parseYaml(readFileSync(new URL('../.github/workflows/test.yml', import.meta.url), 'utf8'))
  const steps = ci.jobs.windows.steps
  const distIndex = steps.findIndex(s => s.run === 'npm run dist')
  const checksumIndex = steps.findIndex(s => String(s.run || '').includes('dist/windows-build-checksum.json'))
  assert.ok(distIndex >= 0 && checksumIndex > distIndex)
  assert.equal(steps[checksumIndex].if, "needs.scope.outputs.packaging == 'true'")
  const upload = steps.find(s => s.with?.name === 'Wisle-windows-x64-checksum')
  assert.ok(upload)
  assert.equal(upload.if, "needs.scope.outputs.packaging == 'true'")
  assert.equal(upload.with.path, 'dist/windows-build-checksum.json')
  assert.equal(upload.with['if-no-files-found'], 'error')
  assert.equal(upload.with['retention-days'], 30)
})
