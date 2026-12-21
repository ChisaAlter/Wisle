#!/usr/bin/env node
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export const RELEASE_CANDIDATE_SCHEMA_VERSION = 1
export const RELEASE_CANDIDATE_ARTIFACT = 'Wisle-release-candidate'
export const RELEASE_CANDIDATE_FILENAME = 'release-candidate.json'
export const PRIMARY_RELEASE_WORKFLOW = '.github/workflows/build-release.yml'
export const WINDOWS_ARTIFACT = 'Wisle-windows-x64'
export const MACOS_ARTIFACT = 'Wisle-macos-arm64'
export const MACOS_DIAGNOSTIC_ARTIFACT = 'Wisle-macos-diagnostic-arm64'

const MAX_MANIFEST_BYTES = 256 * 1024
const REPO_RE = /^[\w.-]+\/[\w.-]+$/
const WORKFLOW_RE = /^\.github\/workflows\/[\w.-]+\.ya?ml$/
const NUM_ID_RE = /^[1-9]\d*$/
const SHA1_RE = /^[a-f0-9]{40}$/
const SHA256_RE = /^[a-f0-9]{64}$/
const SHA512_RE = /^[a-f0-9]{128}$/
const ARCHIVE_DIGEST_RE = /^sha256:[a-f0-9]{64}$/
const VERSION_RE = /^\d+\.\d+\.\d+$/
const SAFE_NAME_RE = /^[\w.-]+$/
const REF_RE = /^refs\/[^\s]+$/

const SIGNING_POLICIES = new Set(['unsigned', 'test-signing', 'production'])
const PROMOTABLE_POLICIES = new Set(['unsigned', 'production'])
const CANDIDATE_INTENTS = new Set(['primary', 'macos-supplement', 'diagnostic'])
const FORMAL_INTENTS = new Set(['primary', 'macos-supplement'])
const ALLOWED_EVENTS = new Set(['push', 'workflow_dispatch'])
const PLATFORM_ARCH = new Map([['win32', 'x64'], ['darwin', 'arm64']])

export class ReleaseCandidateError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message)
    this.name = 'ReleaseCandidateError'
  }
}

/** @param {string} message @returns {never} */
function fail(message) {
  throw new ReleaseCandidateError(message)
}

/** @param {unknown} value @returns {value is Record<string, any>} */
function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/** @template T @param {T} value @returns {Readonly<T>} */
function deepFreeze(value) {
  if (!value || typeof value !== 'object') return value
  const items = Array.isArray(value) ? value : Object.values(value)
  for (const item of items) deepFreeze(item)
  return Object.freeze(value)
}

/** @param {string} left @param {string} right */
function compareUtf8(left, right) {
  return left < right ? -1 : left > right ? 1 : 0
}

/** @param {unknown} value @param {RegExp} pattern @param {string} message */
function requirePattern(value, pattern, message) {
  if (typeof value !== 'string' || !pattern.test(value)) fail(message)
  return value
}

/** @param {unknown} value @param {string} label */
function parseNumericIdString(value, label) {
  const normalized = typeof value === 'number' && Number.isSafeInteger(value) && value > 0
    ? String(value)
    : value
  return requirePattern(normalized, NUM_ID_RE, `Invalid ${label}: ${String(value)}`)
}

/** @param {unknown} value @param {string} label */
function parsePositiveInt(value, label) {
  const normalized = typeof value === 'string' && NUM_ID_RE.test(value) ? Number(value) : value
  if (typeof normalized !== 'number' || !Number.isSafeInteger(normalized) || normalized < 1) {
    fail(`Invalid ${label}: ${String(value)}`)
  }
  return normalized
}

/**
 * Compute deterministic SHA-256 over the canonical sorted file checksum table.
 * @param {Array<{ name: string, size: number, sha256: string }>} files
 * @returns {string}
 */
export function computeArtifactDigest(files) {
  if (!Array.isArray(files) || files.length === 0) fail('Artifact files must be a non-empty array')
  const sorted = [...files].sort((left, right) => compareUtf8(left.name, right.name))
  const lines = sorted.map(file => `${file.sha256}  ${file.size}  ${file.name}\n`).join('')
  return createHash('sha256').update(lines, 'utf8').digest('hex')
}

/**
 * Derive aggregate signingPolicy: any test-signing taints the candidate (I-17);
 * production requires every artifact to be production-signed.
 * @param {Array<{ signingPolicy: string }>} artifacts
 * @returns {'unsigned' | 'test-signing' | 'production'}
 */
function deriveSigningPolicy(artifacts) {
  if (artifacts.some(artifact => artifact.signingPolicy === 'test-signing')) return 'test-signing'
  if (artifacts.every(artifact => artifact.signingPolicy === 'production')) return 'production'
  return 'unsigned'
}

/** @param {Array<{ platform: string, arch: string }>} artifacts */
function derivePlatformAndArch(artifacts) {
  const platforms = [...new Set(artifacts.map(artifact => artifact.platform))]
  const arches = [...new Set(artifacts.map(artifact => artifact.arch))]
  return {
    platform: /** @type {'win32' | 'darwin' | 'multi'} */ (platforms.length === 1 ? platforms[0] : 'multi'),
    arch: /** @type {'x64' | 'arm64' | 'multi'} */ (arches.length === 1 ? arches[0] : 'multi'),
  }
}

/** @param {any} file @param {string} artifactName @param {Set<string>} seenNames */
function normalizeFileEntry(file, artifactName, seenNames) {
  if (!isPlainObject(file)) fail(`Artifact ${artifactName} file entry must be an object`)
  const name = requirePattern(file.name, SAFE_NAME_RE, `Artifact ${artifactName} contains invalid file name: ${String(file.name)}`)
  if (name === '.' || name === '..') fail(`Artifact ${artifactName} contains invalid file name: ${name}`)
  if (seenNames.has(name)) fail(`Artifact ${artifactName} contains duplicate file entry: ${name}`)
  seenNames.add(name)
  if (!Number.isSafeInteger(file.size) || file.size <= 0) {
    fail(`Artifact ${artifactName} file ${name} must have a positive integer size`)
  }
  const digest256 = requirePattern(file.sha256, SHA256_RE, `Artifact ${artifactName} file ${name} must have a 64-hex sha256`)
  const digest512 = requirePattern(file.sha512, SHA512_RE, `Artifact ${artifactName} file ${name} must have a 128-hex sha512`)
  return { name, size: file.size, sha256: digest256, sha512: digest512 }
}

/** @param {any} artifact @param {string} name */
function assertArtifactMetadata(artifact, name) {
  if (!PLATFORM_ARCH.has(artifact.platform) || PLATFORM_ARCH.get(artifact.platform) !== artifact.arch) {
    fail(`Artifact ${name} has invalid platform/arch pair: ${String(artifact.platform)}/${String(artifact.arch)}`)
  }
  if (!SIGNING_POLICIES.has(artifact.signingPolicy)) {
    fail(`Artifact ${name} has invalid signingPolicy: ${String(artifact.signingPolicy)}`)
  }
  if (name.includes('test-signed') && artifact.signingPolicy !== 'test-signing') {
    fail(`Test-signed artifact ${name} must declare signingPolicy=test-signing`)
  }
  if (artifact.archiveDigest !== undefined) {
    requirePattern(artifact.archiveDigest, ARCHIVE_DIGEST_RE, `Artifact ${name} has invalid archiveDigest`)
  }
}

/** @param {any} artifact @param {Set<string>} seenNames @param {Set<number>} seenIds @param {boolean} requireDigest */
function normalizeArtifactEntry(artifact, seenNames, seenIds, requireDigest) {
  if (!isPlainObject(artifact)) fail('Artifact entry must be an object')
  const name = requirePattern(artifact.name, SAFE_NAME_RE, `Invalid artifact name: ${String(artifact.name)}`)
  if (seenNames.has(name)) fail(`Duplicate artifact name in candidate manifest: ${name}`)
  seenNames.add(name)
  const id = parsePositiveInt(artifact.id, `artifact ${name} id`)
  if (seenIds.has(id)) fail(`Duplicate artifact id in candidate manifest: ${id}`)
  seenIds.add(id)
  assertArtifactMetadata(artifact, name)
  if (!Array.isArray(artifact.files) || artifact.files.length === 0) {
    fail(`Artifact ${name} must contain at least one file checksum`)
  }
  const seenFiles = new Set()
  const files = artifact.files
    .map((/** @type {any} */ file) => normalizeFileEntry(file, name, seenFiles))
    .sort((/** @type {any} */ left, /** @type {any} */ right) => compareUtf8(left.name, right.name))
  const expectedDigest = computeArtifactDigest(files)
  if ((requireDigest || artifact.sha256 !== undefined) && artifact.sha256 !== expectedDigest) {
    fail(`Artifact ${name} sha256 digest does not match its file checksums`)
  }
  return {
    name,
    id,
    platform: artifact.platform,
    arch: artifact.arch,
    signingPolicy: artifact.signingPolicy,
    sha256: expectedDigest,
    ...(artifact.archiveDigest ? { archiveDigest: artifact.archiveDigest } : {}),
    files,
  }
}

/** @param {any} entry @param {Set<string>} seen */
function normalizeSingleCiRef(entry, seen) {
  if (!isPlainObject(entry)) fail('ciVerificationRefs entry must be an object')
  if (typeof entry.workflow !== 'string' || !entry.workflow.trim()) {
    fail('ciVerificationRefs entry requires a non-empty workflow')
  }
  const runId = parseNumericIdString(entry.runId, `ciVerificationRefs runId for ${entry.workflow}`)
  if (typeof entry.conclusion !== 'string' || !entry.conclusion.trim()) {
    fail(`ciVerificationRefs entry for ${entry.workflow} requires a non-empty conclusion`)
  }
  const headSha = requirePattern(entry.headSha, SHA1_RE, `ciVerificationRefs entry for ${entry.workflow} requires a 40-hex headSha`)
  if (entry.name !== undefined && (typeof entry.name !== 'string' || !entry.name.trim())) {
    fail(`ciVerificationRefs entry for ${entry.workflow} has invalid name`)
  }
  const key = `${entry.workflow}#${runId}`
  if (seen.has(key)) fail(`Duplicate ciVerificationRefs entry: ${key}`)
  seen.add(key)
  return { workflow: entry.workflow, ...(entry.name ? { name: entry.name } : {}), runId, conclusion: entry.conclusion, headSha }
}

/** @param {any} refs */
function normalizeCiVerificationRefs(refs) {
  if (!Array.isArray(refs)) fail('ciVerificationRefs must be an array')
  const seen = new Set()
  return refs.map((/** @type {any} */ entry) => normalizeSingleCiRef(entry, seen))
}

/** @param {any} input @param {boolean} requireDerived */
function parseManifestIdentity(input, requireDerived) {
  if (!isPlainObject(input)) fail('Release candidate manifest must be an object')
  const schemaVersion = input.schemaVersion ?? (requireDerived ? undefined : RELEASE_CANDIDATE_SCHEMA_VERSION)
  if (schemaVersion !== RELEASE_CANDIDATE_SCHEMA_VERSION) {
    fail(`Unsupported release candidate schemaVersion: ${String(schemaVersion)}`)
  }
  const repository = requirePattern(input.repository, REPO_RE, `Invalid candidate repository: ${String(input.repository)}`)
  const workflowPath = requirePattern(input.workflowPath, WORKFLOW_RE, `Invalid candidate workflowPath: ${String(input.workflowPath)}`)
  const runId = parseNumericIdString(input.runId, 'candidate runId')
  const runAttempt = parsePositiveInt(input.runAttempt, 'candidate runAttempt')
  const sourceSha = requirePattern(input.sourceSha, SHA1_RE, `Invalid candidate sourceSha: ${String(input.sourceSha)}`)
  const ref = requirePattern(input.ref, REF_RE, `Invalid candidate ref: ${String(input.ref)}`)
  const version = requirePattern(input.version, VERSION_RE, `Invalid candidate version: ${String(input.version)}`)
  const tag = input.tag ?? (requireDerived ? undefined : `v${version}`)
  if (tag !== `v${version}`) fail(`Candidate tag ${String(tag)} does not match version ${version}`)
  const intent = input.intent ?? (requireDerived ? undefined : 'primary')
  if (!CANDIDATE_INTENTS.has(intent)) fail(`Invalid candidate intent: ${String(intent)}`)
  return { schemaVersion, repository, workflowPath, runId, runAttempt, sourceSha, ref, version, tag, intent }
}

/** @param {any} input @param {boolean} requireDerived */
function parseAndNormalizeManifest(input, requireDerived) {
  const identity = parseManifestIdentity(input, requireDerived)
  if (!Array.isArray(input.artifacts) || input.artifacts.length === 0) {
    fail('Candidate manifest must contain at least one artifact')
  }
  const seenNames = new Set()
  const seenIds = new Set()
  const artifacts = input.artifacts
    .map((/** @type {any} */ artifact) => normalizeArtifactEntry(artifact, seenNames, seenIds, requireDerived))
    .sort((/** @type {any} */ left, /** @type {any} */ right) => compareUtf8(left.name, right.name))
  const derived = derivePlatformAndArch(artifacts)
  const platform = input.platform ?? (requireDerived ? undefined : derived.platform)
  const arch = input.arch ?? (requireDerived ? undefined : derived.arch)
  if (platform !== derived.platform) fail(`Candidate platform ${String(platform)} does not match artifacts (${derived.platform})`)
  if (arch !== derived.arch) fail(`Candidate arch ${String(arch)} does not match artifacts (${derived.arch})`)
  const derivedPolicy = deriveSigningPolicy(artifacts)
  const signingPolicy = input.signingPolicy ?? (requireDerived ? undefined : derivedPolicy)
  if (!SIGNING_POLICIES.has(signingPolicy) || signingPolicy !== derivedPolicy) {
    fail(`Candidate signingPolicy ${String(signingPolicy)} does not match artifact signing policies (${derivedPolicy})`)
  }
  const ciVerificationRefs = normalizeCiVerificationRefs(input.ciVerificationRefs ?? (requireDerived ? undefined : []))
  return deepFreeze({ ...identity, platform, arch, signingPolicy, artifacts, ciVerificationRefs })
}

/** @param {any} input */
export function createReleaseCandidateManifest(input) {
  return parseAndNormalizeManifest(input, false)
}

/** @param {any} manifest */
export function validateReleaseCandidateManifest(manifest) {
  return parseAndNormalizeManifest(manifest, true)
}

/** @param {any} trustedRun */
function unpackTrustedRun(trustedRun) {
  if (!isPlainObject(trustedRun)) fail('GitHub-trusted run metadata is required')
  return isPlainObject(trustedRun.run)
    ? { run: trustedRun.run, artifacts: trustedRun.artifacts }
    : { run: trustedRun, artifacts: trustedRun.artifacts }
}

/** @param {any} run */
function assertRunOutcomeAndOrigin(run) {
  if (!isPlainObject(run)) fail('GitHub-trusted run metadata is required')
  if (run.status !== 'completed' || run.conclusion !== 'success') {
    fail('Release requires a completed successful build-release workflow run')
  }
  if (run.path !== PRIMARY_RELEASE_WORKFLOW) {
    fail(`Release requires trusted producer workflow ${PRIMARY_RELEASE_WORKFLOW}; got ${String(run.path)}`)
  }
  if (run.head_branch !== 'main') {
    fail(`Release requires a main branch build-release run; got ${String(run.head_branch)}`)
  }
  if (!ALLOWED_EVENTS.has(run.event)) {
    fail(`Release requires a push or workflow_dispatch build-release run; got ${String(run.event)}`)
  }
}

/**
 * Single authoritative GitHub-trusted workflow run provenance verifier (I-16, I-18).
 * @param {any} trustedRun
 * @param {{ repository?: string, sourceSha?: string, intent?: string }} [expected]
 */
export function verifyTrustedReleaseRun(trustedRun, expected = {}) {
  const { run } = unpackTrustedRun(trustedRun)
  assertRunOutcomeAndOrigin(run)
  const repository = requirePattern(run.head_repository?.full_name, REPO_RE, 'Release run is missing a valid head_repository.full_name')
  if (expected.repository && repository !== expected.repository) {
    fail(`Release run repository ${repository} does not match expected repository ${expected.repository}`)
  }
  const sourceSha = requirePattern(run.head_sha, SHA1_RE, 'Release run is missing a valid head_sha')
  if (expected.sourceSha && sourceSha !== expected.sourceSha) {
    fail(`Release run head_sha ${sourceSha} does not match expected commit ${expected.sourceSha}`)
  }
  const runId = parseNumericIdString(run.id, 'release run id')
  const runAttempt = run.run_attempt === undefined ? undefined : parsePositiveInt(run.run_attempt, 'release run_attempt')
  return { run, runId, runAttempt, repository, sourceSha }
}

/**
 * @param {string | { kind: string, repository?: string, sourceSha?: string, version?: string, tag?: string, release?: any, requireProductionSigning?: boolean }} releaseIntent
 * @param {any} expected
 */
function normalizeIntentAndExpected(releaseIntent, expected) {
  const kind = typeof releaseIntent === 'string'
    ? releaseIntent
    : isPlainObject(releaseIntent) && typeof releaseIntent.kind === 'string'
      ? releaseIntent.kind
      : ''
  if (!FORMAL_INTENTS.has(kind)) fail(`Unsupported formal releaseIntent: ${String(kind)}`)
  const merged = {
    ...(isPlainObject(releaseIntent) ? releaseIntent : {}),
    ...(isPlainObject(expected) ? expected : {}),
  }
  return { kind, expected: merged }
}

/** @param {any} manifest @param {any} trusted @param {any} expected */
function assertCandidateMatchesRun(manifest, trusted, expected) {
  if (manifest.intent === 'diagnostic') fail('Diagnostic release candidates are never eligible for formal release promotion')
  if (manifest.repository !== trusted.repository) {
    fail(`Candidate repository ${manifest.repository} does not match trusted run repository ${trusted.repository}`)
  }
  if (manifest.workflowPath !== trusted.run.path) {
    fail(`Candidate workflowPath ${manifest.workflowPath} does not match trusted run workflow ${trusted.run.path}`)
  }
  if (manifest.runId !== trusted.runId) fail(`Candidate runId ${manifest.runId} does not match trusted run id ${trusted.runId}`)
  if (trusted.runAttempt !== undefined && manifest.runAttempt !== trusted.runAttempt) {
    fail(`Candidate runAttempt ${manifest.runAttempt} does not match trusted run_attempt ${trusted.runAttempt}`)
  }
  if (manifest.sourceSha !== trusted.sourceSha) {
    fail(`Candidate sourceSha ${manifest.sourceSha} does not match trusted run head_sha ${trusted.sourceSha}`)
  }
  if (manifest.ref !== 'refs/heads/main') fail(`Candidate ref must be refs/heads/main; got ${manifest.ref}`)
  if (expected.version && manifest.version !== expected.version) {
    fail(`Candidate version ${manifest.version} does not match expected version ${expected.version}`)
  }
  if (expected.tag && manifest.tag !== expected.tag) {
    fail(`Candidate tag ${manifest.tag} does not match expected tag ${expected.tag}`)
  }
}

/** @param {any} manifest @param {any} expected */
function assertSigningAndCiRefs(manifest, expected) {
  if (manifest.signingPolicy === 'test-signing' || !PROMOTABLE_POLICIES.has(manifest.signingPolicy)) {
    fail('Refusing to promote release candidate with test-signing policy')
  }
  for (const artifact of manifest.artifacts) {
    if (!PROMOTABLE_POLICIES.has(artifact.signingPolicy) || artifact.name.includes('test-signed')) {
      fail(`Refusing to promote test-signed artifact: ${artifact.name}`)
    }
    if (expected.requireProductionSigning && artifact.signingPolicy !== 'production') {
      fail(`Production signing is required for artifact ${artifact.name}; got ${artifact.signingPolicy}`)
    }
  }
  if (expected.requireProductionSigning && manifest.signingPolicy !== 'production') {
    fail(`Production signing is required; got ${manifest.signingPolicy}`)
  }
  if (manifest.ciVerificationRefs.length === 0) fail('Formal release candidate requires at least one CI verification reference')
  for (const ref of manifest.ciVerificationRefs) {
    if (ref.conclusion !== 'success') fail(`CI verification reference ${ref.workflow} did not succeed: ${ref.conclusion}`)
    if (ref.headSha !== manifest.sourceSha) {
      fail(`CI verification reference ${ref.workflow} headSha ${ref.headSha} does not match sourceSha ${manifest.sourceSha}`)
    }
  }
}

/** @param {any} manifest @param {any[]} trustedArtifacts @param {string} intentKind */
function crossCheckTrustedArtifacts(manifest, trustedArtifacts, intentKind) {
  if (!Array.isArray(trustedArtifacts)) fail('trustedRun.artifacts must be an array when provided')
  const candidateArts = trustedArtifacts.filter((/** @type {any} */ artifact) => artifact?.name === RELEASE_CANDIDATE_ARTIFACT)
  if (candidateArts.length > 1 || candidateArts.some((/** @type {any} */ artifact) => artifact.expired !== false)) {
    fail('Release candidate manifest artifact must be unique and unexpired')
  }
  for (const entry of manifest.artifacts) {
    const matches = trustedArtifacts.filter((/** @type {any} */ artifact) => artifact?.name === entry.name)
    if (matches.length !== 1 || matches[0].expired !== false) fail(`Trusted run artifact must be unique and unexpired: ${entry.name}`)
    if (Number(matches[0].id) !== entry.id) {
      fail(`Candidate artifact id ${entry.id} for ${entry.name} does not match trusted artifact id ${matches[0].id}`)
    }
    if (entry.archiveDigest && matches[0].digest && entry.archiveDigest !== matches[0].digest) {
      fail(`Candidate archiveDigest for ${entry.name} does not match trusted GitHub artifact digest`)
    }
  }
  if (intentKind === 'primary') {
    const manifestNames = new Set(manifest.artifacts.map((/** @type {any} */ artifact) => artifact.name))
    for (const promotable of [WINDOWS_ARTIFACT, MACOS_ARTIFACT]) {
      if (trustedArtifacts.some((/** @type {any} */ artifact) => artifact?.name === promotable && artifact.expired === false) &&
          !manifestNames.has(promotable)) {
        fail(`Unmanifested release artifact present on run: ${promotable}`)
      }
    }
  }
}

/** @param {any} artifact @param {string[]} expectedNames */
function assertExactFileNames(artifact, expectedNames) {
  const actual = artifact.files.map((/** @type {any} */ file) => file.name).sort(compareUtf8)
  const expected = [...expectedNames].sort(compareUtf8)
  if (actual.length !== expected.length || actual.some((/** @type {string} */ name, /** @type {number} */ index) => name !== expected[index])) {
    fail(`Artifact ${artifact.name} file list (${actual.join(', ')}) does not match expected release files (${expected.join(', ')})`)
  }
}

/** @param {any} manifest */
function verifyPrimaryIntentArtifacts(manifest) {
  if (manifest.intent !== 'primary') fail(`Primary release promotion requires candidate intent=primary; got ${manifest.intent}`)
  const allowed = new Set([WINDOWS_ARTIFACT, MACOS_ARTIFACT])
  const unexpected = manifest.artifacts.find((/** @type {any} */ artifact) => !allowed.has(artifact.name))
  if (unexpected) fail(`Unexpected artifact in primary release candidate: ${unexpected.name}`)
  const setupName = `Wisle-Setup-${manifest.version}.exe`
  const windowsArtifact = manifest.artifacts.find((/** @type {any} */ artifact) => artifact.name === WINDOWS_ARTIFACT)
  if (!windowsArtifact || windowsArtifact.platform !== 'win32' || windowsArtifact.arch !== 'x64') {
    fail('Primary release candidate requires a win32/x64 Windows installer artifact')
  }
  assertExactFileNames(windowsArtifact, [setupName, `${setupName}.blockmap`, 'latest.yml'])
  const macosArtifact = manifest.artifacts.find((/** @type {any} */ artifact) => artifact.name === MACOS_ARTIFACT) || null
  if (macosArtifact) {
    if (macosArtifact.platform !== 'darwin' || macosArtifact.arch !== 'arm64') {
      fail('Primary release candidate macOS artifact must be darwin/arm64')
    }
    assertExactFileNames(macosArtifact, [`Wisle-${manifest.version}-mac-arm64.dmg`])
  }
  return {
    intent: 'primary',
    repository: manifest.repository,
    workflowPath: manifest.workflowPath,
    runId: manifest.runId,
    runAttempt: manifest.runAttempt,
    sourceSha: manifest.sourceSha,
    version: manifest.version,
    tag: manifest.tag,
    signingPolicy: manifest.signingPolicy,
    windowsArtifact,
    macosArtifact,
    hasMacos: Boolean(macosArtifact),
    ciVerificationRefs: manifest.ciVerificationRefs,
  }
}

/** @param {any} manifest @param {any} expected */
function verifySupplementIntentArtifacts(manifest, expected) {
  if (expected.release !== undefined) {
    const release = expected.release
    if (!release?.id || release.draft !== false || release.prerelease !== false ||
        release.tag_name !== manifest.tag || release.target_commitish !== manifest.sourceSha) {
      fail('macOS supplement requires an existing published stable release matching candidate tag and exact sourceSha')
    }
  }
  const macosArtifact = manifest.artifacts.find((/** @type {any} */ artifact) => artifact.name === MACOS_ARTIFACT)
  if (!macosArtifact || macosArtifact.platform !== 'darwin' || macosArtifact.arch !== 'arm64') {
    fail('macOS supplement candidate requires a darwin/arm64 macOS installer artifact')
  }
  assertExactFileNames(macosArtifact, [`Wisle-${manifest.version}-mac-arm64.dmg`])
  return {
    intent: 'macos-supplement',
    repository: manifest.repository,
    workflowPath: manifest.workflowPath,
    runId: manifest.runId,
    runAttempt: manifest.runAttempt,
    sourceSha: manifest.sourceSha,
    version: manifest.version,
    tag: manifest.tag,
    signingPolicy: macosArtifact.signingPolicy,
    windowsArtifact: null,
    macosArtifact,
    hasMacos: true,
    ciVerificationRefs: manifest.ciVerificationRefs,
  }
}

/**
 * Single authoritative release candidate verification seam shared by primary release
 * promotion, macOS supplementation, and distribution verification (I-16..I-19).
 *
 * @param {any} candidate
 * @param {any} trustedRun
 * @param {'primary' | 'macos-supplement' | { kind: 'primary' | 'macos-supplement', repository?: string, sourceSha?: string, version?: string, tag?: string, release?: any, requireProductionSigning?: boolean }} releaseIntent
 * @param {{ repository?: string, sourceSha?: string, version?: string, tag?: string, release?: any, requireProductionSigning?: boolean }} [expected]
 */
export function verifyReleaseCandidate(candidate, trustedRun, releaseIntent, expected = {}) {
  const { kind, expected: resolvedExpected } = normalizeIntentAndExpected(releaseIntent, expected)
  const manifest = validateReleaseCandidateManifest(candidate)
  const { artifacts: trustedArtifacts } = unpackTrustedRun(trustedRun)
  const trusted = verifyTrustedReleaseRun(trustedRun, {
    repository: resolvedExpected.repository,
    sourceSha: resolvedExpected.sourceSha,
    intent: kind,
  })
  assertCandidateMatchesRun(manifest, trusted, resolvedExpected)
  assertSigningAndCiRefs(manifest, resolvedExpected)
  if (trustedArtifacts !== undefined) crossCheckTrustedArtifacts(manifest, trustedArtifacts, kind)
  return kind === 'primary'
    ? verifyPrimaryIntentArtifacts(manifest)
    : verifySupplementIntentArtifacts(manifest, resolvedExpected)
}

/**
 * Verify published release/mirror files match every final file digest in the candidate manifest (I-17, I-19).
 * @param {{ tag_name?: string, target_commitish?: string }} release
 * @param {Array<{ name: string, size: number, sha256: string, sha512: string }>} files
 * @param {any} candidate
 */
export function verifyReleaseCandidateDigestParity(release, files, candidate) {
  const manifest = validateReleaseCandidateManifest(candidate)
  if (manifest.intent === 'diagnostic') {
    fail('Refusing to mirror diagnostic release candidate')
  }
  if (manifest.signingPolicy === 'test-signing' || manifest.artifacts.some((/** @type {any} */ artifact) => artifact.signingPolicy === 'test-signing')) {
    fail('Refusing to mirror release candidate with test-signing policy')
  }
  if (release?.tag_name !== manifest.tag) {
    fail(`Release tag ${String(release?.tag_name)} does not match candidate manifest tag ${manifest.tag}`)
  }
  if (release?.target_commitish && release.target_commitish !== manifest.sourceSha) {
    fail(`Release commit ${release.target_commitish} does not match candidate manifest sourceSha ${manifest.sourceSha}`)
  }
  const byName = new Map(files.map(file => [file.name, file]))
  const expectedNames = new Set(['SHA512SUMS.txt'])
  for (const artifact of manifest.artifacts) {
    for (const expectedFile of artifact.files) {
      expectedNames.add(expectedFile.name)
      const actual = byName.get(expectedFile.name)
      if (!actual) fail(`Published release is missing candidate file: ${expectedFile.name}`)
      if (actual.size !== expectedFile.size || actual.sha256 !== expectedFile.sha256 || actual.sha512 !== expectedFile.sha512) {
        fail(`Published release digest mismatch against candidate manifest: ${expectedFile.name}`)
      }
    }
  }
  for (const file of files) {
    if (!expectedNames.has(file.name)) fail(`Published release contains unexpected file outside candidate manifest: ${file.name}`)
  }
}

/** @param {string} filePath */
async function hashFileDual(filePath) {
  const sha256 = createHash('sha256')
  const sha512 = createHash('sha512')
  for await (const chunk of createReadStream(filePath)) {
    sha256.update(chunk)
    sha512.update(chunk)
  }
  return { sha256: sha256.digest('hex'), sha512: sha512.digest('hex') }
}

/** @param {string} directory */
export async function readReleaseCandidateManifest(directory) {
  const names = await readdir(directory)
  if (names.length !== 1 || names[0] !== RELEASE_CANDIDATE_FILENAME) {
    fail(`Release candidate artifact must contain only ${RELEASE_CANDIDATE_FILENAME}`)
  }
  const manifestPath = join(directory, RELEASE_CANDIDATE_FILENAME)
  const info = await lstat(manifestPath)
  if (info.isSymbolicLink() || !info.isFile()) fail('Release candidate manifest must be a regular file')
  if (info.size === 0 || info.size > MAX_MANIFEST_BYTES) fail('Release candidate manifest size is out of bounds')
  let parsed
  try {
    parsed = JSON.parse(await readFile(manifestPath, 'utf8'))
  } catch {
    fail('Release candidate manifest is not valid JSON')
  }
  return validateReleaseCandidateManifest(parsed)
}

/**
 * @param {{ name: string, files: Array<{ name: string, size: number, sha256: string, sha512: string }> }} artifactEntry
 * @param {string} directory
 */
export async function verifyArtifactFilesOnDisk(artifactEntry, directory) {
  const names = (await readdir(directory)).sort(compareUtf8)
  const expectedNames = artifactEntry.files.map(file => file.name).sort(compareUtf8)
  if (names.length !== expectedNames.length || names.some((name, index) => name !== expectedNames[index])) {
    fail(`Artifact ${artifactEntry.name} directory files (${names.join(', ')}) do not match candidate manifest`)
  }
  const verifiedFiles = []
  for (const expected of artifactEntry.files) {
    const filePath = join(directory, expected.name)
    const info = await lstat(filePath)
    if (info.isSymbolicLink() || !info.isFile()) fail(`Artifact ${artifactEntry.name} file must be a regular file: ${expected.name}`)
    if (info.size !== expected.size) fail(`Artifact ${artifactEntry.name} file size mismatch: ${expected.name}`)
    const digests = await hashFileDual(filePath)
    if (digests.sha256 !== expected.sha256 || digests.sha512 !== expected.sha512) {
      fail(`Artifact ${artifactEntry.name} file digest mismatch: ${expected.name}`)
    }
    verifiedFiles.push({ name: expected.name, path: filePath, size: info.size, sha256: digests.sha256, sha512: digests.sha512 })
  }
  return { files: verifiedFiles }
}

/** @param {{ name: string, id: number | string, platform: 'win32' | 'darwin', arch: 'x64' | 'arm64', signingPolicy: 'unsigned' | 'test-signing' | 'production', directory: string, archiveDigest?: string }} options */
export async function buildArtifactRecordFromDir({ name, id, platform, arch, signingPolicy, directory, archiveDigest }) {
  const names = (await readdir(directory)).sort(compareUtf8)
  if (names.length === 0) fail(`Artifact directory is empty: ${directory}`)
  const files = []
  for (const fileName of names) {
    if (!SAFE_NAME_RE.test(fileName) || fileName === '.' || fileName === '..') fail(`Invalid artifact file name: ${fileName}`)
    const filePath = join(directory, fileName)
    const info = await lstat(filePath)
    if (info.isSymbolicLink() || !info.isFile()) fail(`Artifact directory must contain only regular files: ${fileName}`)
    if (info.size <= 0) fail(`Artifact file must not be empty: ${fileName}`)
    const digests = await hashFileDual(filePath)
    files.push({ name: fileName, size: info.size, sha256: digests.sha256, sha512: digests.sha512 })
  }
  return {
    name,
    id: Number(id),
    platform,
    arch,
    signingPolicy,
    sha256: computeArtifactDigest(files),
    ...(archiveDigest ? { archiveDigest } : {}),
    files,
  }
}

/** @param {string[]} argv */
function parseCliFlags(argv) {
  /** @type {Record<string, string[]>} */
  const flags = {}
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (!token.startsWith('--')) fail(`Unexpected CLI argument: ${token}`)
    const key = token.slice(2)
    const value = argv[index + 1]
    if (value === undefined || value.startsWith('--')) fail(`Missing value for --${key}`)
    index += 1
    if (!flags[key]) flags[key] = []
    flags[key].push(value)
  }
  return flags
}

/** @param {Record<string, string[]>} flags @param {string} key @param {string} [fallback] */
function getFlag(flags, key, fallback = '') {
  const values = flags[key]
  if (!values || values.length === 0) return fallback
  if (values.length > 1) fail(`Flag --${key} may only be specified once`)
  return values[0]
}

/** @param {string} spec */
function parseCiRefSpec(spec) {
  const eq = spec.indexOf('=')
  if (eq <= 0) fail(`Invalid --ci-ref format (expected workflow=runId:conclusion:headSha): ${spec}`)
  const parts = spec.slice(eq + 1).split(':')
  if (parts.length !== 3) fail(`Invalid --ci-ref value (expected runId:conclusion:headSha): ${spec}`)
  return { workflow: spec.slice(0, eq), runId: parts[0], conclusion: parts[1], headSha: parts[2] }
}

/** @param {Record<string, string[]>} flags */
async function readCiRefsFromFlags(flags) {
  const rawJson = getFlag(flags, 'ci-refs-json')
  const refs = []
  if (rawJson) {
    const content = rawJson.startsWith('@') ? await readFile(rawJson.slice(1), 'utf8') : rawJson
    let parsed
    try {
      parsed = JSON.parse(content)
    } catch {
      fail('Invalid JSON supplied to --ci-refs-json')
    }
    if (!Array.isArray(parsed)) fail('--ci-refs-json must decode to a JSON array')
    refs.push(...parsed)
  }
  for (const spec of flags['ci-ref'] || []) refs.push(parseCiRefSpec(spec))
  return refs
}

/** @param {string} intent @param {string} requestedName */
function resolveMacosArtifactName(intent, requestedName) {
  if (requestedName) {
    if (FORMAL_INTENTS.has(intent) && requestedName !== MACOS_ARTIFACT) {
      fail(`Formal release intent ${intent} requires macOS artifact name ${MACOS_ARTIFACT}; got ${requestedName}`)
    }
    return requestedName
  }
  return intent === 'diagnostic' ? MACOS_DIAGNOSTIC_ARTIFACT : MACOS_ARTIFACT
}

/** @param {Record<string, string[]>} flags */
async function runCreateCli(flags) {
  const outputPath = getFlag(flags, 'output')
  if (!outputPath) fail('--output is required for create')
  const intent = getFlag(flags, 'intent', 'primary')
  let version = getFlag(flags, 'version')
  if (!version) version = String(JSON.parse(await readFile(resolve(process.cwd(), 'package.json'), 'utf8')).version || '')
  const artifacts = []
  const windowsDir = getFlag(flags, 'windows-dir')
  if (windowsDir) {
    artifacts.push(await buildArtifactRecordFromDir({
      name: WINDOWS_ARTIFACT,
      id: getFlag(flags, 'windows-artifact-id'),
      platform: 'win32',
      arch: 'x64',
      signingPolicy: /** @type {'unsigned' | 'test-signing' | 'production'} */ (getFlag(flags, 'windows-signing-policy', 'unsigned')),
      directory: windowsDir,
      archiveDigest: getFlag(flags, 'windows-archive-digest') || undefined,
    }))
  }
  const macosDir = getFlag(flags, 'macos-dir')
  if (macosDir) {
    artifacts.push(await buildArtifactRecordFromDir({
      name: resolveMacosArtifactName(intent, getFlag(flags, 'macos-artifact-name')),
      id: getFlag(flags, 'macos-artifact-id'),
      platform: 'darwin',
      arch: 'arm64',
      signingPolicy: /** @type {'unsigned' | 'test-signing' | 'production'} */ (getFlag(flags, 'macos-signing-policy', 'unsigned')),
      directory: macosDir,
      archiveDigest: getFlag(flags, 'macos-archive-digest') || undefined,
    }))
  }
  const manifest = createReleaseCandidateManifest({
    repository: getFlag(flags, 'repository', process.env.GITHUB_REPOSITORY || ''),
    workflowPath: getFlag(flags, 'workflow-path', PRIMARY_RELEASE_WORKFLOW),
    runId: getFlag(flags, 'run-id', process.env.GITHUB_RUN_ID || ''),
    runAttempt: Number(getFlag(flags, 'run-attempt', process.env.GITHUB_RUN_ATTEMPT || '1')),
    sourceSha: getFlag(flags, 'source-sha', process.env.GITHUB_SHA || ''),
    ref: getFlag(flags, 'ref', process.env.GITHUB_REF || ''),
    version,
    tag: getFlag(flags, 'tag', `v${version}`),
    intent,
    artifacts,
    ciVerificationRefs: await readCiRefsFromFlags(flags),
  })
  await mkdir(dirname(resolve(outputPath)), { recursive: true })
  await writeFile(outputPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  console.log(`Wrote release candidate manifest: ${outputPath} (${manifest.tag}, ${manifest.artifacts.length} artifact(s), signingPolicy=${manifest.signingPolicy})`)
}

/** @param {Record<string, string[]>} flags */
async function runVerifyCli(flags) {
  const manifestPath = getFlag(flags, 'manifest')
  const runJsonPath = getFlag(flags, 'run-json')
  if (!manifestPath || !runJsonPath) fail('--manifest and --run-json are required for verify')
  const candidate = JSON.parse(await readFile(manifestPath, 'utf8'))
  const run = JSON.parse(await readFile(runJsonPath, 'utf8'))
  const artifactsJsonPath = getFlag(flags, 'artifacts-json')
  const artifactsPayload = artifactsJsonPath ? JSON.parse(await readFile(artifactsJsonPath, 'utf8')) : undefined
  const artifacts = Array.isArray(artifactsPayload) ? artifactsPayload : artifactsPayload?.artifacts
  const verified = verifyReleaseCandidate(
    candidate,
    artifacts !== undefined ? { run, artifacts } : run,
    /** @type {'primary' | 'macos-supplement'} */ (getFlag(flags, 'intent', 'primary')),
    {
      repository: getFlag(flags, 'repository') || undefined,
      sourceSha: getFlag(flags, 'source-sha') || undefined,
      version: getFlag(flags, 'version') || undefined,
      tag: getFlag(flags, 'tag') || undefined,
    },
  )
  console.log(`Verified release candidate: ${verified.tag} (${verified.intent}, run=${verified.runId}, signingPolicy=${verified.signingPolicy})`)
}

/** @param {string[]} argv */
async function main(argv) {
  const [command, ...rest] = argv
  const flags = parseCliFlags(rest)
  if (command === 'create') return runCreateCli(flags)
  if (command === 'verify') return runVerifyCli(flags)
  fail('Usage: node scripts/lib/release-candidate.mjs <create|verify> [flags]')
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error.message)
    process.exitCode = 1
  })
}
