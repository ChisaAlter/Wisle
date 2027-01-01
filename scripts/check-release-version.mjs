#!/usr/bin/env node
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import semver from 'semver'

const DESKTOP_TAG = /^v\d+\.\d+\.\d+$/

export function assertReleaseVersion(tag, version, latestTag) {
  if (!/^v\d+\.\d+\.\d+$/.test(tag) || tag !== `v${version}`) {
    throw new Error(`Release tag ${tag} does not match stable package version ${version}`)
  }
  if (latestTag !== undefined && (!/^v\d+\.\d+\.\d+$/.test(latestTag) || !semver.gt(tag, latestTag))) {
    throw new Error(`Release ${tag} must be newer than current latest ${latestTag}`)
  }
}

/**
 * Highest non-draft, non-prerelease desktop tag (vX.Y.Z). Tags belonging to
 * Android, Magpie or whalebridge releases are never desktop predecessors.
 * @param {Array<{ tag_name?: string, draft?: boolean, prerelease?: boolean }>} releases
 * @returns {string | undefined}
 */
export function latestDesktopTagFromReleases(releases) {
  if (!Array.isArray(releases)) throw new Error('Releases response must be an array')
  /** @type {string | undefined} */
  let latest
  for (const release of releases) {
    if (!release || release.draft || release.prerelease) continue
    const tag = release.tag_name
    if (typeof tag !== 'string' || !DESKTOP_TAG.test(tag)) continue
    if (!latest || semver.gt(tag, latest)) latest = tag
  }
  return latest
}

/**
 * @param {(apiPath: string) => Promise<any>} request
 * @param {string} prefix
 * @returns {Promise<string | undefined>}
 */
export async function fetchLatestDesktopTag(request, prefix) {
  /** @type {string | undefined} */
  let latest
  for (let page = 1; ; page += 1) {
    const releases = await request(`${prefix}/releases?per_page=100&page=${page}`)
    if (!Array.isArray(releases)) throw new Error('GitHub releases response is not an array')
    const candidates = latest ? [{ tag_name: latest }, ...releases] : releases
    latest = latestDesktopTagFromReleases(candidates)
    if (releases.length < 100) return latest
  }
}

/**
 * Fail-closed version gate for release candidate builds and formal publishing.
 * Primary builds must advance past the latest published desktop tag. Only a
 * macos-supplement candidate intentionally targets an already published tag.
 * @param {{ version: string, intent?: string, request: (apiPath: string) => Promise<any>, repo: string }} options
 * @returns {Promise<{ tag: string, latestTag?: string }>}
 */
export async function checkReleaseAgainstLatest({ version, intent = 'primary', request, repo }) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('Repository must be owner/name')
  const tag = `v${version}`
  if (intent === 'macos-supplement') {
    assertReleaseVersion(tag, version)
    return { tag }
  }
  if (intent !== 'primary') throw new Error(`Unsupported release intent: ${intent}`)
  const latestTag = await fetchLatestDesktopTag(request, `repos/${repo}`)
  assertReleaseVersion(tag, version, latestTag)
  return latestTag === undefined ? { tag } : { tag, latestTag }
}

/**
 * @param {string[]} argv
 * @param {Record<string, string | undefined>} env
 * @returns {Promise<void>}
 */
async function runCli(argv, env) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const packageJson = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
  if (argv[2] === '--latest-published') {
    const intent = argv[3] || 'primary'
    const token = env.GH_TOKEN
    if (!token) throw new Error('GH_TOKEN is required')
    const repo = env.GITHUB_REPOSITORY || ''
    /** @param {string} apiPath */
    const request = async (apiPath) => {
      const response = await fetch('https://api.github.com/' + apiPath, {
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' },
        signal: AbortSignal.timeout(30000),
      })
      if (!response.ok) throw new Error(`GitHub GET ${apiPath}: HTTP ${response.status}`)
      return response.json()
    }
    const result = await checkReleaseAgainstLatest({ version: packageJson.version, intent, request, repo })
    const suffix = result.latestTag ? ` (latest published ${result.latestTag})` : ' (no prior published desktop release)'
    console.log(`Release version verified: ${result.tag}${suffix}`)
    return
  }
  const tag = String(argv[2] || env.GITHUB_REF_NAME || '').trim()
  assertReleaseVersion(tag, packageJson.version, argv[3])
  console.log(`Release version verified: ${tag}`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    await runCli(process.argv, process.env)
  } catch (error) { console.error(error.message); process.exitCode = 1 }
}
