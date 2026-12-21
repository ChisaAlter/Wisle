#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { copyFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { withOwnedTempDir } from '../src/shared/fs-safe.js'
import { cnbClient, supplementMacosMirror, validateMirrorAssets } from './sync-cnb.mjs'
import {
  MACOS_ARTIFACT,
  RELEASE_CANDIDATE_ARTIFACT,
  readReleaseCandidateManifest,
  verifyArtifactFilesOnDisk,
  verifyReleaseCandidate,
  verifyTrustedReleaseRun,
} from './lib/release-candidate.mjs'

const sumsName = 'SHA512SUMS.txt'

function assetIdentity(asset) {
  return JSON.stringify([asset.id, asset.name, asset.size, asset.digest ?? null])
}

function releaseIdentity(release) {
  return JSON.stringify([release.id, release.tag_name, release.target_commitish,
    release.draft, release.prerelease, release.name, release.body])
}

function latestIdentity(release) {
  return JSON.stringify([release?.id, release?.tag_name])
}

function requireAssets(release, names, macosName) {
  if (!Array.isArray(release.assets) || ![names.length, names.length + 1].includes(release.assets.length) ||
      new Set(release.assets.map(asset => asset.name)).size !== release.assets.length ||
      names.some(name => !release.assets.some(asset => asset.name === name)) ||
      release.assets.some(asset => !names.includes(asset.name) && asset.name !== macosName) ||
      release.assets.some(asset => !Number.isSafeInteger(asset.id) || asset.id <= 0 ||
        !Number.isSafeInteger(asset.size) || asset.size < 0)) {
    throw new Error('Supplement requires exactly the existing Windows assets and optional matching macOS DMG')
  }
}

/** @param {{ repo: string, tag: string, run: any, release: any, tagSha: string, artifacts: any[], candidate?: any }} options */
export function macosSupplementDecision({ repo, tag, run, release, tagSha, artifacts, candidate = undefined }) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !/^v\d+\.\d+\.\d+$/.test(tag) || !/^[a-f0-9]{40}$/.test(tagSha)) {
    throw new Error('Supplement requires a repository, stable release tag and existing source commit')
  }
  if (!release?.id || release.tag_name !== tag || release.draft !== false || release.prerelease !== false ||
      release.target_commitish !== tagSha) {
    throw new Error('Supplement requires the existing published release on its unchanged tag commit')
  }
  verifyTrustedReleaseRun(run, { repository: repo, sourceSha: tagSha, intent: 'macos-supplement' })
  for (const name of [MACOS_ARTIFACT, RELEASE_CANDIDATE_ARTIFACT]) {
    const candidates = artifacts.filter(artifact => artifact.name === name)
    if (candidates.length !== 1 || candidates[0].expired !== false) {
      throw new Error('Supplement requires one unexpired original artifact: ' + name)
    }
  }
  const version = tag.slice(1)
  if (candidate !== undefined) {
    verifyReleaseCandidate(candidate, { run, artifacts }, {
      kind: 'macos-supplement',
      repository: repo,
      sourceSha: tagSha,
      version,
      tag,
      release,
    })
  }
  return {
    macosName: 'Wisle-' + version + '-mac-arm64.dmg',
    oldNames: ['Wisle-Setup-' + version + '.exe', 'Wisle-Setup-' + version + '.exe.blockmap', 'latest.yml', sumsName],
  }
}

// Keep every existing checksum byte. A resumed run may already have appended
// this exact line while the following DMG upload was interrupted.
export function appendMacosChecksum(original, oldNames, macos) {
  const text = original.toString('utf8')
  if (!Buffer.from(text, 'utf8').equals(original)) throw new Error('Invalid UTF-8 checksum manifest')
  const rows = text.trimEnd().split(/\r?\n/)
  const entries = new Map()
  for (const row of rows) {
    const match = row.match(/^([a-f0-9]{128})  ([\w.-]+)$/)
    if (!match || entries.has(match[2])) throw new Error('Invalid or duplicate checksum manifest entry')
    entries.set(match[2], match[1])
  }
  const required = oldNames.filter(name => name !== sumsName)
  if (required.some(name => !entries.has(name)) || [...entries.keys()].some(name => !required.includes(name) && name !== macos.name)) {
    throw new Error('Checksum manifest does not contain the unchanged Windows asset set')
  }
  if (entries.has(macos.name)) {
    if (entries.get(macos.name) !== macos.sha512) throw new Error('Existing macOS checksum does not match the original artifact')
    return original
  }
  return Buffer.concat([original, Buffer.from((text.endsWith('\n') ? '' : '\n') + macos.sha512 + '  ' + macos.name + '\n')])
}

async function listArtifacts(request, prefix, runId) {
  const artifacts = []
  for (let page = 1; ; page += 1) {
    const response = await request(prefix + '/actions/runs/' + runId + '/artifacts?per_page=100&page=' + page)
    if (!Array.isArray(response.artifacts)) throw new Error('GitHub returned no workflow artifact list')
    artifacts.push(...response.artifacts)
    if (response.artifacts.length < 100) return artifacts
  }
}

async function readState(request, prefix, tag) {
  const [release, ref, latest] = await Promise.all([
    request(prefix + '/releases/tags/' + tag),
    request(prefix + '/git/ref/tags/' + tag),
    request(prefix + '/releases/latest'),
  ])
  if (ref?.ref !== 'refs/tags/' + tag) throw new Error('The published release tag does not exist')
  let object = ref.object
  while (object?.type === 'tag') {
    if (!/^[a-f0-9]{40}$/.test(object.sha)) throw new Error('Invalid annotated release tag')
    object = (await request(prefix + '/git/tags/' + object.sha)).object
  }
  if (object?.type !== 'commit' || !/^[a-f0-9]{40}$/.test(object.sha)) throw new Error('Release tag does not resolve to a source commit')
  return { release, sha: object.sha, tagObject: JSON.stringify(ref.object), latest }
}

function protectState(before, after, names, macosName, { checksumMayChange = false } = {}) {
  if (before.sha !== after.sha || before.tagObject !== after.tagObject || releaseIdentity(before.release) !== releaseIdentity(after.release) ||
      latestIdentity(before.latest) !== latestIdentity(after.latest)) throw new Error('Release, source tag or latest release changed during supplementation')
  requireAssets(after.release, names, macosName)
  for (const old of before.release.assets) {
    if (checksumMayChange && old.name === sumsName) continue
    const current = after.release.assets.find(asset => asset.name === old.name)
    if (!current || assetIdentity(old) !== assetIdentity(current)) throw new Error('Published asset changed: ' + old.name)
  }
}

/**
 * @param {(args: string[]) => any} gh
 * @param {string | number} runId
 * @param {string} repo
 * @param {string} directory
 */
async function downloadReleaseCandidate(gh, runId, repo, directory) {
  const candidateDir = join(directory, 'candidate')
  await gh(['run', 'download', String(runId), '--repo', repo, '--name', RELEASE_CANDIDATE_ARTIFACT, '--dir', candidateDir])
  return readReleaseCandidateManifest(candidateDir)
}

/**
 * @param {(args: string[]) => any} gh
 * @param {string | number} runId
 * @param {string} repo
 * @param {string} directory
 * @param {any} macosArtifact
 */
async function downloadOriginalMacos(gh, runId, repo, directory, macosArtifact) {
  const macosDir = join(directory, 'original-macos')
  await gh(['run', 'download', String(runId), '--repo', repo, '--name', MACOS_ARTIFACT, '--dir', macosDir])
  const verified = await verifyArtifactFilesOnDisk(macosArtifact, macosDir)
  const file = verified.files[0]
  return { macosPath: file.path, macos: { name: file.name, size: file.size, sha512: file.sha512 } }
}

/**
 * @param {string} stageDir
 * @param {string} verifiedDir
 * @param {string[]} names
 */
async function stageSupplementFiles(stageDir, verifiedDir, names) {
  if (!stageDir) return
  await mkdir(stageDir, { recursive: true })
  for (const name of names) {
    await copyFile(join(verifiedDir, name), join(stageDir, name))
  }
}

export async function supplementMacosRelease({ repo, runId, tag, request, gh, mirrorRequest, mirrorRepo,
  stageDir = '', fetchImpl = fetch, output = console.log, mirror = supplementMacosMirror }) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !/^\d+$/.test(String(runId)) || !/^v\d+\.\d+\.\d+$/.test(tag)) {
    throw new Error('Repository, numeric macOS run ID and stable release tag are required')
  }
  if (!/^[\w.-]+(?:\/[\w.-]+)+$/.test(mirrorRepo) || typeof mirrorRequest !== 'function') {
    throw new Error('CNB mirror repository and authenticated client are required before supplementation')
  }
  const prefix = 'repos/' + repo
  const [before, run, artifacts] = await Promise.all([
    readState(request, prefix, tag), request(prefix + '/actions/runs/' + runId), listArtifacts(request, prefix, runId),
  ])
  const { macosName, oldNames } = macosSupplementDecision({ repo, tag, run, release: before.release, tagSha: before.sha, artifacts })
  requireAssets(before.release, oldNames, macosName)
  return withOwnedTempDir('whale-macos-supplement-', async (directory) => {
    const candidate = await downloadReleaseCandidate(gh, runId, repo, directory)
    const verifiedCandidate = verifyReleaseCandidate(candidate, { run, artifacts }, {
      kind: 'macos-supplement',
      repository: repo,
      sourceSha: before.sha,
      version: tag.slice(1),
      tag,
      release: before.release,
    })
    const originalDir = join(directory, 'published')
    await gh(['release', 'download', tag, '--repo', repo, '--dir', originalDir])
    const downloaded = await readdir(originalDir)
    if (downloaded.length !== before.release.assets.length || downloaded.some(name => !before.release.assets.some(asset => asset.name === name))) {
      throw new Error('GitHub download did not contain the exact published asset set')
    }
    const oldFiles = await validateMirrorAssets(before.release, originalDir, { allowExtraChecksumNames: [macosName] })
    const { macos, macosPath } = await downloadOriginalMacos(gh, runId, repo, directory, verifiedCandidate.macosArtifact)
    const existingMacos = oldFiles.find(file => file.name === macosName)
    if (existingMacos && (existingMacos.size !== macos.size || existingMacos.sha512 !== macos.sha512)) {
      throw new Error('Published macOS DMG does not match the original artifact; replacement is forbidden')
    }
    const oldSums = await readFile(join(originalDir, sumsName))
    const extendedSums = appendMacosChecksum(oldSums, oldNames, macos)
    const sumsPath = join(directory, sumsName)
    await writeFile(sumsPath, extendedSums)
    protectState(before, await readState(request, prefix, tag), oldNames, macosName)

    // The only replaceable public object is the checksum manifest. Publish it
    // first so a newly visible DMG always already has its checksum available.
    if (!oldSums.equals(extendedSums)) await gh(['release', 'upload', tag, sumsPath, '--repo', repo, '--clobber'])
    if (!existingMacos) await gh(['release', 'upload', tag, macosPath, '--repo', repo])

    const after = await readState(request, prefix, tag)
    protectState(before, after, oldNames, macosName, { checksumMayChange: !oldSums.equals(extendedSums) })
    if (!after.release.assets.some(asset => asset.name === macosName)) throw new Error('Supplemented release has no macOS DMG')
    const verifiedDir = join(directory, 'verified')
    await gh(['release', 'download', tag, '--repo', repo, '--pattern', sumsName, '--pattern', macosName, '--dir', verifiedDir])
    for (const name of oldNames.filter(name => name !== sumsName)) await copyFile(join(originalDir, name), join(verifiedDir, name))
    const finalFiles = await validateMirrorAssets(after.release, verifiedDir)
    if (!(await readFile(join(verifiedDir, sumsName))).equals(extendedSums) ||
        finalFiles.find(file => file.name === macosName)?.sha512 !== macos.sha512) {
      throw new Error('Published supplement bytes do not match the verified original assets')
    }
    const mirrored = await mirror({ release: after.release, directory: verifiedDir, sha: before.sha,
      request: mirrorRequest, fetchImpl, repo: mirrorRepo, expectedMacos: macos, output })
    await stageSupplementFiles(stageDir, verifiedDir, [macosName, sumsName])
    output('Verified macOS supplement: ' + after.release.html_url)
    return { url: after.release.html_url, sha: before.sha, macos, mirror: mirrored, signingPolicy: verifiedCandidate.signingPolicy }
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const token = process.env.GH_TOKEN
    if (!token) throw new Error('GH_TOKEN is required')
    const mirrorRequest = cnbClient(process.env.CNB_TOKEN)
    const request = async (path) => {
      const response = await fetch('https://api.github.com/' + path, { signal: AbortSignal.timeout(30000),
        headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json' } })
      if (!response.ok) throw new Error('GitHub GET ' + path + ': HTTP ' + response.status)
      return response.json()
    }
    await supplementMacosRelease({ repo: process.env.GITHUB_REPOSITORY, runId: process.env.MACOS_RUN_ID,
      tag: process.env.RELEASE_TAG, request, mirrorRequest, mirrorRepo: process.env.CNB_REPO,
      stageDir: process.env.SUPPLEMENT_STAGE_DIR || '',
      gh: args => execFileSync(process.env.GH_PATH || 'gh', args, { stdio: 'inherit' }) })
  } catch (error) { console.error(error.message); process.exitCode = 1 }
}
