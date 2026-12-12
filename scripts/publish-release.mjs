#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { appendFile, copyFile, lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join, resolve, basename } from 'node:path'
import { pathToFileURL } from 'node:url'
import semver from 'semver'
import { withOwnedTempDir } from '../src/shared/fs-safe.js'
import { assertReleaseVersion } from './check-release-version.mjs'
import { validateReleaseAssets } from './check-release-assets.mjs'

// Magpie and Android publish under their own tag schemes; only vX.Y.Z
// tags are desktop releases for the version comparison below.
const DESKTOP_TAG = /^v\d+\.\d+\.\d+$/
const WINDOWS_ARTIFACT = 'Wisle-windows-x64'
const WINDOWS_CHECKSUM_ARTIFACT = 'Wisle-windows-x64-checksum'
const WINDOWS_CHECKSUM_FILE = 'windows-build-checksum.json'
const MAX_CHECKSUM_BYTES = 64 * 1024

/** @param {Array<{ name?: string, expired?: boolean }>} artifacts */
function requireWindowsArtifacts(artifacts) {
  const windows = artifacts.filter(a => a.name === WINDOWS_ARTIFACT)
  if (!windows.length) return { skip: 'This CI run has no installer (documentation or tools only)' }
  if (windows.length !== 1) throw new Error('Expected one Windows installer artifact')
  if (windows[0].expired) throw new Error('Installer artifact expired; a new development build is needed')
  const checksums = artifacts.filter(a => a.name === WINDOWS_CHECKSUM_ARTIFACT)
  if (checksums.length !== 1) throw new Error('Expected one Windows build checksum artifact')
  if (checksums[0].expired) throw new Error('Windows build checksum artifact expired; a new development build is needed')
  return null
}

/**
 * @param {string} stageDir
 * @param {string[]} files
 */
async function stagePublishedFiles(stageDir, files) {
  await mkdir(stageDir, { recursive: true })
  for (const file of files) {
    await copyFile(file, join(stageDir, basename(file)))
  }
}

export function releaseDecision({ run, repo, sha, version, latest, existing, artifacts, windowsOnlyTag = '' }) {
  if (run.status !== 'completed' || run.conclusion !== 'success' ||
      run.path !== '.github/workflows/test.yml' || run.head_branch !== 'main' ||
      run.head_repository?.full_name !== repo || !['push', 'workflow_dispatch'].includes(run.event) ||
      run.head_sha !== sha) throw new Error('Release requires a successful main Development CI run for the checked-out commit')
  const tag = 'v' + version
  assertReleaseVersion(tag, version)
  if (existing && !existing.draft) return { skip: tag + ' is already published' }
  const latestDesktop = latest && DESKTOP_TAG.test(latest.tag_name || '') ? latest : null
  if (latestDesktop && !semver.gt(version, latestDesktop.tag_name)) return { skip: tag + ' is not newer than ' + latestDesktop.tag_name }
  const skipped = requireWindowsArtifacts(artifacts)
  if (skipped) return skipped
  if (existing && existing.target_commitish !== sha) throw new Error('Existing draft belongs to another commit')
  const macos = artifacts.some(a => a.name === 'Wisle-macos-arm64' && !a.expired)
  return { tag, macos: macosPublishRequirement({ tag, latestDesktop, macos, windowsOnlyTag }) }
}
/** @param {{ tag: string, latestDesktop: { tag_name?: string } | null, macos: boolean, windowsOnlyTag: string }} gate @returns {boolean} */
function macosPublishRequirement({ tag, latestDesktop, macos, windowsOnlyTag }) {
  if (latestDesktop && !macos) {
    if (windowsOnlyTag !== tag) throw new Error('Refusing to publish ' + tag + ' without a macOS installer artifact (missing or expired): it supersedes ' + latestDesktop.tag_name + '; rerun Development CI on main with include_macos; or dispatch Release with windows_only_tag=' + tag)
    return false
  }
  return macos
}
async function hash(file, algorithm) {
  const digest = createHash(algorithm)
  for await (const chunk of createReadStream(file)) digest.update(chunk)
  return digest.digest('hex')
}
/** @param {string} checksumDir @param {string} setupName @returns {Promise<string>} */
async function readBuildChecksum(checksumDir, setupName) {
  const names = await readdir(checksumDir)
  if (names.length !== 1 || names[0] !== WINDOWS_CHECKSUM_FILE) {
    throw new Error('Windows build checksum artifact must contain only ' + WINDOWS_CHECKSUM_FILE)
  }
  const checksumPath = join(checksumDir, WINDOWS_CHECKSUM_FILE)
  const info = await lstat(checksumPath)
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new Error('Windows build checksum must be a regular file')
  }
  if (info.size === 0 || info.size > MAX_CHECKSUM_BYTES) {
    throw new Error('Windows build checksum size is out of bounds')
  }
  let parsed
  try {
    parsed = JSON.parse(await readFile(checksumPath, 'utf8'))
  } catch {
    throw new Error('Windows build checksum is not valid JSON')
  }
  if (!parsed || typeof parsed !== 'object' || parsed.file !== setupName ||
      typeof parsed.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(parsed.sha256)) {
    throw new Error('Windows build checksum does not match ' + setupName)
  }
  if (parsed.signingPolicy === 'test-signing') {
    throw new Error('Refusing to publish Windows installer signed with test-signing policy')
  }
  return parsed.sha256
}
/** @param {string} macDir @param {string} version @returns {Promise<string>} */
async function validateMacosArtifact(macDir, version) {
  const names = await readdir(macDir)
  const expected = 'Wisle-' + version + '-mac-arm64.dmg'
  if (names.length !== 1 || names[0] !== expected) {
    throw new Error('macOS artifact does not match the release version')
  }
  const macosPath = join(macDir, expected)
  const info = await lstat(macosPath)
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new Error('macOS artifact must contain a regular DMG file')
  }
  if (info.size === 0) throw new Error('macOS artifact contains an empty DMG')
  return macosPath
}
/**
 * @param {{
 *   gh: (args: string[]) => any,
 *   repo: string,
 *   tag: string,
 *   directory: string,
 *   expectedFiles: Array<{ name: string, size: number, sha512: string }>,
 *   checksumBytes: Buffer,
 * }} options
 */
async function verifyUploadedAssets({ gh, repo, tag, directory, expectedFiles, checksumBytes }) {
  const verifiedDir = join(directory, 'verified')
  await gh(['release', 'download', tag, '--repo', repo, '--dir', verifiedDir])
  const downloaded = await readdir(verifiedDir)
  const expectedNames = new Set([...expectedFiles.map(file => file.name), 'SHA512SUMS.txt'])
  if (downloaded.length !== expectedNames.size || downloaded.some(name => !expectedNames.has(name))) {
    throw new Error('Uploaded draft release does not contain the exact expected asset set')
  }
  for (const expected of expectedFiles) {
    const filePath = join(verifiedDir, expected.name)
    const info = await lstat(filePath)
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new Error('Uploaded draft asset is not a regular file: ' + expected.name)
    }
    if (info.size !== expected.size || await hash(filePath, 'sha512') !== expected.sha512) {
      throw new Error('Uploaded draft asset bytes do not match: ' + expected.name)
    }
  }
  const sumsPath = join(verifiedDir, 'SHA512SUMS.txt')
  const sumsInfo = await lstat(sumsPath)
  if (sumsInfo.isSymbolicLink() || !sumsInfo.isFile()) {
    throw new Error('Uploaded draft checksum manifest is not a regular file')
  }
  if (sumsInfo.size !== checksumBytes.length || !(await readFile(sumsPath)).equals(checksumBytes)) {
    throw new Error('Uploaded draft checksum manifest bytes do not match')
  }
}
// The tag endpoint is documented for published releases. List releases also
// includes drafts for this workflow's write token, so interrupted uploads
// resume. One paginated scan finds both the release for this tag and the
// newest published desktop release — the repository's "latest" release can
// belong to another component's tag scheme, so /releases/latest is not used.
async function scanReleases(request, prefix, tag) {
  let existing = null
  let latest = null
  for (let page = 1; ; page += 1) {
    const releases = await request(prefix + '/releases?per_page=100&page=' + page)
    for (const release of releases) {
      if (release.tag_name === tag) existing = release
      if (!release.draft && !release.prerelease && DESKTOP_TAG.test(release.tag_name || '') &&
          (!latest || semver.gt(release.tag_name, latest.tag_name))) latest = release
    }
    if (releases.length < 100) return { existing, latest }
  }
}
export async function publish({
  repo,
  runId,
  request,
  gh,
  sha,
  windowsOnlyTag = '',
  stageDir = '',
  root = process.cwd(),
  output = console.log,
}) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !/^\d+$/.test(String(runId))) throw new Error('Repository and numeric CI run ID are required')
  const prefix = 'repos/' + repo
  const run = await request(prefix + '/actions/runs/' + runId)
  const { version } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  const tag = 'v' + version
  const [{ latest, existing }, artifactList] = await Promise.all([
    scanReleases(request, prefix, tag),
    request(prefix + '/actions/runs/' + runId + '/artifacts?per_page=100'),
  ])
  const decision = releaseDecision({ run, repo, sha, version, latest, existing, artifacts: artifactList.artifacts, windowsOnlyTag })
  if ('skip' in decision) { output(decision.skip); return { skipped: decision.skip } }
  const tagRef = await request(prefix + '/git/ref/tags/' + tag, { missing: true })
  if (tagRef) {
    const tagged = await request(prefix + '/commits/' + tag)
    if (tagged.sha !== sha) throw new Error('Existing tag belongs to another commit')
  }

  return withOwnedTempDir('whale-release-', async (directory) => {
    const windowsDir = join(directory, 'windows')
    const checksumDir = join(directory, 'windows-checksum')
    await gh(['run', 'download', String(runId), '--repo', repo, '--name', WINDOWS_ARTIFACT, '--dir', windowsDir])
    await gh(['run', 'download', String(runId), '--repo', repo, '--name', WINDOWS_CHECKSUM_ARTIFACT, '--dir', checksumDir])
    const setupName = 'Wisle-Setup-' + version + '.exe'
    const expectedSetupSha256 = await readBuildChecksum(checksumDir, setupName)
    const verified = await validateReleaseAssets({ assetDir: windowsDir, releaseTag: tag, packageVersion: version, expectedSetupSha256 })
    const files = [setupName, verified.blockmapName, 'latest.yml'].map(name => join(windowsDir, name))
    if (decision.macos) {
      const macDir = join(directory, 'macos')
      await gh(['run', 'download', String(runId), '--repo', repo, '--name', 'Wisle-macos-arm64', '--dir', macDir])
      files.push(await validateMacosArtifact(macDir, version))
    }
    // The installed updater consumes this filename and SHA-512 format.
    const expectedFiles = await Promise.all(files.map(async file => ({
      name: basename(file),
      size: (await lstat(file)).size,
      sha512: await hash(file, 'sha512'),
    })))
    const checksumBytes = Buffer.from(expectedFiles.map(file => file.sha512 + '  ' + file.name).join('\n') + '\n', 'utf8')
    const checksumFile = join(directory, 'SHA512SUMS.txt')
    await writeFile(checksumFile, checksumBytes)
    files.push(checksumFile)
    const notes = await readFile(join(root, '.github/release-notes.md'), 'utf8')
    const english = await readFile(join(root, '.github/release-notes.en.md'), 'utf8')
    const body = notes + '\n\n<details>\n<summary>English</summary>\n\n' + english + '\n\n</details>\n'
    const release = existing || await request(prefix + '/releases', {
      method: 'POST', body: { tag_name: tag, target_commitish: sha, name: 'Wisle ' + tag, body, draft: true },
    })
    // Failed uploads or post-upload verification leave a draft. Retry the same run without rebuilding.
    await gh(['release', 'upload', tag, ...files, '--repo', repo, '--clobber'])
    await verifyUploadedAssets({ gh, repo, tag, directory, expectedFiles, checksumBytes })
    const published = await request(prefix + '/releases/' + release.id, {
      method: 'PATCH', body: { body, draft: false, make_latest: 'true' },
    })
    if (stageDir) {
      await stagePublishedFiles(stageDir, files)
    }
    output(published.html_url)
    return { url: published.html_url, sha256: verified.sha256, tag }
  })
}

/** @param {Record<string, string | undefined>} entries */
async function writeGithubOutputs(entries) {
  const outputPath = process.env.GITHUB_OUTPUT
  if (!outputPath) return
  const lines = Object.entries(entries).map(([key, value]) => key + '=' + String(value ?? ''))
  await appendFile(outputPath, lines.join('\n') + '\n')
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const token = process.env.GH_TOKEN
    if (!token) throw new Error('GH_TOKEN is required')
    const request = async (path, { method = 'GET', body, missing = false } = {}) => {
      const response = await fetch('https://api.github.com/' + path, {
        method, headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      if (missing && response.status === 404) return null
      if (!response.ok) throw new Error('GitHub ' + method + ' ' + path + ': HTTP ' + response.status)
      return response.json()
    }
    const sha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
    const result = await publish({
      repo: process.env.GITHUB_REPOSITORY || '',
      runId: process.env.RUN_ID || '',
      request,
      sha,
      windowsOnlyTag: process.env.WINDOWS_ONLY_TAG || '',
      stageDir: process.env.RELEASE_STAGE_DIR || '',
      gh: args => execFileSync(process.env.GH_PATH || 'gh', args, { stdio: 'inherit' }),
    })
    const published = !('skipped' in result && result.skipped)
    await writeGithubOutputs({
      published: published ? 'true' : 'false',
      tag: 'tag' in result ? result.tag : '',
    })
  } catch (error) { console.error(error.message); process.exitCode = 1 }
}
