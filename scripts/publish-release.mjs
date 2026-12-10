#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { appendFile, copyFile, lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join, resolve, basename } from 'node:path'
import { pathToFileURL } from 'node:url'
import semver from 'semver'
import { parseDocument, stringify } from 'yaml'
import { withOwnedTempDir } from '../src/shared/fs-safe.js'
import { assertReleaseVersion } from './check-release-version.mjs'
import { validateReleaseAssets } from './check-release-assets.mjs'

const require = createRequire(import.meta.url)

// Magpie and Android publish under their own tag schemes; only vX.Y.Z
// tags are desktop releases for the version comparison below.
const DESKTOP_TAG = /^v\d+\.\d+\.\d+$/

/**
 * @param {string} inFile
 * @param {'gzip' | 'deflate'} compressionFormat
 * @param {string} outFile
 * @returns {Promise<{ size?: number, sha512?: string }>}
 */
function defaultBuildBlockMap(inFile, compressionFormat, outFile) {
  const { buildBlockMap } = require('app-builder-lib/out/targets/blockmap/blockmap.js')
  return buildBlockMap(inFile, compressionFormat, outFile)
}

/**
 * @param {string} filePath
 * @param {string} label
 */
async function assertRegularNonEmptyFile(filePath, label) {
  const info = await lstat(filePath)
  if (info.isSymbolicLink() || !info.isFile()) throw new Error(label + ' must be a regular file')
  if (info.size <= 0) throw new Error(label + ' must not be empty')
  return info
}

/**
 * @param {string} signedWindowsDir
 * @param {string} setupName
 * @returns {Promise<string>}
 */
export async function locateSignedSetup(signedWindowsDir, setupName) {
  const root = resolve(signedWindowsDir)
  const rootInfo = await lstat(root)
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
    throw new Error('SIGNED_WINDOWS_DIR must be a regular directory')
  }
  const matches = []
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const candidate = join(root, entry.name)
    if (entry.name === setupName) {
      matches.push(candidate)
    } else if (entry.isDirectory() && !entry.isSymbolicLink()) {
      for (const nested of await readdir(candidate, { withFileTypes: true })) {
        if (nested.name === setupName) matches.push(join(candidate, nested.name))
      }
    }
  }
  if (matches.length !== 1) {
    throw new Error('Expected exactly one signed ' + setupName + ' in SIGNED_WINDOWS_DIR, found ' + matches.length)
  }
  await assertRegularNonEmptyFile(matches[0], 'Signed ' + setupName)
  return matches[0]
}

/**
 * @param {string} metadataPath
 * @returns {Promise<string>}
 */
async function readExistingReleaseDate(metadataPath) {
  try {
    const raw = await readFile(metadataPath, 'utf8')
    const doc = parseDocument(raw, { schema: 'core', resolveKnownTags: false, logLevel: 'silent' })
    const parsed = doc.toJS()
    if (parsed && typeof parsed.releaseDate === 'string' && parsed.releaseDate.trim()) {
      return parsed.releaseDate.trim()
    }
  } catch {
    // Fall back to current timestamp when prior metadata has no releaseDate.
  }
  return new Date().toISOString()
}

/**
 * @param {{
 *   windowsDir: string,
 *   setupName: string,
 *   signedSetupPath: string,
 *   version: string,
 *   buildBlockMapFn?: (inFile: string, compressionFormat: 'gzip' | 'deflate', outFile: string) => Promise<{ size?: number, sha512?: string }>,
 * }} options
 */
export async function regenerateSignedWindowsMetadata({
  windowsDir,
  setupName,
  signedSetupPath,
  version,
  buildBlockMapFn = defaultBuildBlockMap,
}) {
  await assertRegularNonEmptyFile(signedSetupPath, 'Signed ' + setupName)
  const setupPath = join(windowsDir, setupName)
  const blockmapPath = join(windowsDir, setupName + '.blockmap')
  const metadataPath = join(windowsDir, 'latest.yml')
  if (resolve(signedSetupPath) !== resolve(setupPath)) {
    await copyFile(signedSetupPath, setupPath)
  }
  const blockmapResult = await buildBlockMapFn(setupPath, 'gzip', blockmapPath)
  const size = blockmapResult?.size
  const sha512 = blockmapResult?.sha512
  if (typeof sha512 !== 'string' || typeof size !== 'number' || !Number.isSafeInteger(size) || size <= 0) {
    throw new Error('Failed to regenerate blockmap metadata for signed ' + setupName)
  }
  const releaseDate = await readExistingReleaseDate(metadataPath)
  const metadata = {
    version,
    files: [{ url: setupName, sha512, size }],
    path: setupName,
    sha512,
    releaseDate,
  }
  await writeFile(metadataPath, stringify(metadata))
  return { setupPath, blockmapPath, metadataPath, sha512, size }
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
  const windows = artifacts.filter(a => a.name === 'Wisle-windows-x64')
  if (!windows.length) return { skip: 'This CI run has no installer (documentation or tools only)' }
  if (windows.length !== 1) throw new Error('Expected one Windows installer artifact')
  if (windows[0].expired) throw new Error('Installer artifact expired; a new development build is needed')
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
/**
 * @param {{
 *   repo: string,
 *   runId: string | number,
 *   request: (path: string, options?: any) => Promise<any>,
 *   sha: string,
 *   windowsOnlyTag?: string,
 *   root?: string,
 * }} options
 */
export async function preflight({ repo, runId, request, sha, windowsOnlyTag = '', root = process.cwd() }) {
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
  if (decision.skip) return { shouldPublish: false, skip: decision.skip }
  const windowsArtifact = artifactList.artifacts.find((/** @type {{ name?: string, id?: number }} */ item) => item.name === 'Wisle-windows-x64')
  return {
    shouldPublish: true,
    tag: decision.tag,
    macos: decision.macos,
    windowsArtifactId: windowsArtifact?.id != null ? String(windowsArtifact.id) : '',
  }
}

export async function publish({
  repo,
  runId,
  request,
  gh,
  sha,
  windowsOnlyTag = '',
  signedWindowsDir = '',
  stageDir = '',
  buildBlockMapFn = defaultBuildBlockMap,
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
  if (decision.skip) { output(decision.skip); return { skipped: decision.skip } }
  const tagRef = await request(prefix + '/git/ref/tags/' + tag, { missing: true })
  if (tagRef) {
    const tagged = await request(prefix + '/commits/' + tag)
    if (tagged.sha !== sha) throw new Error('Existing tag belongs to another commit')
  }

  return withOwnedTempDir('whale-release-', async (directory) => {
    const windowsDir = join(directory, 'windows')
    await gh(['run', 'download', String(runId), '--repo', repo, '--name', 'Wisle-windows-x64', '--dir', windowsDir])
    const setupName = 'Wisle-Setup-' + version + '.exe'
    if (signedWindowsDir) {
      const signedSetupPath = await locateSignedSetup(signedWindowsDir, setupName)
      await regenerateSignedWindowsMetadata({ windowsDir, setupName, signedSetupPath, version, buildBlockMapFn })
    }
    const digest = await hash(join(windowsDir, setupName), 'sha256')
    const verified = await validateReleaseAssets({ assetDir: windowsDir, releaseTag: tag, packageVersion: version, expectedSetupSha256: digest })
    const files = [setupName, verified.blockmapName, 'latest.yml'].map(name => join(windowsDir, name))
    if (decision.macos) {
      const macDir = join(directory, 'macos')
      await gh(['run', 'download', String(runId), '--repo', repo, '--name', 'Wisle-macos-arm64', '--dir', macDir])
      const names = await readdir(macDir)
      const expected = 'Wisle-' + version + '-mac-arm64.dmg'
      if (names.length !== 1 || names[0] !== expected) throw new Error('macOS artifact does not match the release version')
      files.push(join(macDir, expected))
    }
    // The installed updater consumes this filename and SHA-512 format.
    const sums = await Promise.all(files.map(async file => (await hash(file, 'sha512')) + '  ' + basename(file)))
    const checksumFile = join(directory, 'SHA512SUMS.txt')
    await writeFile(checksumFile, sums.join('\n') + '\n')
    files.push(checksumFile)
    const notes = await readFile(join(root, '.github/release-notes.md'), 'utf8')
    const english = await readFile(join(root, '.github/release-notes.en.md'), 'utf8')
    const body = notes + '\n\n<details>\n<summary>English</summary>\n\n' + english + '\n\n</details>\n'
    const release = existing || await request(prefix + '/releases', {
      method: 'POST', body: { tag_name: tag, target_commitish: sha, name: 'Wisle ' + tag, body, draft: true },
    })
    // Failed uploads leave a draft. Retry the same run without rebuilding.
    await gh(['release', 'upload', tag, ...files, '--repo', repo, '--clobber'])
    const published = await request(prefix + '/releases/' + release.id, {
      method: 'PATCH', body: { body, draft: false, make_latest: 'true' },
    })
    if (stageDir) {
      await stagePublishedFiles(stageDir, files)
    }
    output(published.html_url)
    return { url: published.html_url, sha256: verified.sha256, tag, signed: Boolean(signedWindowsDir) }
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
    const common = {
      repo: process.env.GITHUB_REPOSITORY || '',
      runId: process.env.RUN_ID || '',
      request,
      sha,
      windowsOnlyTag: process.env.WINDOWS_ONLY_TAG || '',
    }
    if (process.argv.includes('--check-only')) {
      const check = await preflight(common)
      await writeGithubOutputs({
        should_publish: check.shouldPublish ? 'true' : 'false',
        tag: check.tag || '',
        windows_artifact_id: check.windowsArtifactId || '',
      })
      console.log(check.shouldPublish ? 'Release preflight ready: ' + check.tag : check.skip)
    } else {
      const result = await publish({
        ...common,
        signedWindowsDir: process.env.SIGNED_WINDOWS_DIR || '',
        stageDir: process.env.RELEASE_STAGE_DIR || '',
        gh: args => execFileSync(process.env.GH_PATH || 'gh', args, { stdio: 'inherit' }),
      })
      const published = !('skipped' in result && result.skipped)
      await writeGithubOutputs({
        published: published ? 'true' : 'false',
        tag: 'tag' in result ? result.tag : '',
      })
    }
  } catch (error) { console.error(error.message); process.exitCode = 1 }
}
