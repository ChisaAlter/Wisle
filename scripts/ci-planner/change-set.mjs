import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'

/** @typedef {'pull_request' | 'merge_group' | 'main' | 'nightly' | 'release'} EventIntent */
/** @typedef {'A' | 'M' | 'D' | 'R' | 'C' | 'T'} ChangeStatus */
/** @typedef {{ status: ChangeStatus, path: string, oldPath?: string }} ChangeEntry */
/**
 * @typedef {{
 *   intent?: string,
 *   eventName?: string,
 *   ref?: string,
 *   workflowRef?: string,
 *   baseSha?: string,
 *   headSha?: string,
 *   manual?: boolean,
 *   includePackaging?: boolean,
 * }} PlannerEventInput
 */
/**
 * @typedef {{
 *   eventIntent: EventIntent,
 *   baseSha: string | null,
 *   headSha: string,
 *   changes: ChangeEntry[],
 *   paths: string[],
 *   deletedPaths: string[],
 *   renamedPaths: { oldPath: string, newPath: string }[],
 *   fallbackReasons: string[],
 *   includePackaging: boolean,
 * }} ChangeSet
 */

const MAX_GIT_DIFF_OUTPUT_BYTES = 64 * 1024 * 1024
const VALID_INTENTS = new Set(['pull_request', 'merge_group', 'main', 'nightly', 'release'])
const ZERO_SHA_RE = /^0+$/

/**
 * Normalize a repository-relative path to POSIX forward slashes with no leading `./` or `/`.
 * @param {string} rawPath
 * @returns {string}
 */
export function normalizeRepoPath(rawPath) {
  return String(rawPath || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^(?:\.\/|\/)+/, '')
}

/**
 * Deterministic ASCII comparator for paths and identifiers.
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
export function compareStrings(a, b) {
  if (a < b) return -1
  if (a > b) return 1
  return 0
}

/**
 * Resolve the explicit validation intent from event inputs.
 * @param {PlannerEventInput} [event]
 * @returns {EventIntent}
 */
export function resolveEventIntent(event = {}) {
  const explicit = typeof event.intent === 'string' ? event.intent.trim() : ''
  if (VALID_INTENTS.has(explicit)) return /** @type {EventIntent} */ (explicit)

  const eventName = typeof event.eventName === 'string' ? event.eventName.trim() : ''
  const ref = typeof event.ref === 'string' ? event.ref.trim() : ''
  const workflowRef = typeof event.workflowRef === 'string' ? event.workflowRef.trim() : ''

  if (eventName === 'schedule') return 'nightly'
  if (eventName === 'merge_group') return 'merge_group'
  if (eventName === 'pull_request' || eventName === 'pull_request_target') return 'pull_request'
  if (eventName === 'push' && ref === 'refs/heads/main') return 'main'
  if (workflowRef.includes('ci-nightly.yml')) return 'nightly'
  if (workflowRef.includes('build-release.yml')) return 'release'
  return 'pull_request'
}

/**
 * Check whether a base SHA looks valid and non-zero.
 * @param {string | null | undefined} sha
 * @returns {string | null}
 */
function normalizeSha(sha) {
  const trimmed = typeof sha === 'string' ? sha.trim() : ''
  if (!trimmed || ZERO_SHA_RE.test(trimmed)) return null
  return trimmed
}

/**
 * Parse `git diff --name-status -z -M` output into structured change entries.
 * @param {string} raw
 * @returns {ChangeEntry[]}
 */
export function parseGitNameStatusZ(raw) {
  const tokens = raw.split('\0')
  /** @type {ChangeEntry[]} */
  const entries = []
  let i = 0
  while (i < tokens.length) {
    const statusToken = tokens[i]
    i += 1
    if (!statusToken) continue
    const code = statusToken[0]
    if (code === 'R' || code === 'C') {
      const oldPath = normalizeRepoPath(tokens[i] || '')
      const newPath = normalizeRepoPath(tokens[i + 1] || '')
      i += 2
      if (newPath) {
        entries.push({ status: code, path: newPath, oldPath: oldPath || undefined })
      }
      continue
    }
    const filePath = normalizeRepoPath(tokens[i] || '')
    i += 1
    if (!filePath) continue
    /** @type {ChangeStatus} */
    const status = code === 'A' || code === 'D' || code === 'T' ? code : 'M'
    entries.push({ status, path: filePath })
  }
  return entries
}

/**
 * Build normalized, sorted ChangeSet fields from raw ChangeEntry objects.
 * @param {ChangeEntry[]} rawChanges
 * @returns {{
 *   changes: ChangeEntry[],
 *   paths: string[],
 *   deletedPaths: string[],
 *   renamedPaths: { oldPath: string, newPath: string }[],
 * }}
 */
function finalizeChangeEntries(rawChanges) {
  /** @type {ChangeEntry[]} */
  const changes = []
  /** @type {Set<string>} */
  const pathSet = new Set()
  /** @type {Set<string>} */
  const deletedSet = new Set()
  /** @type {{ oldPath: string, newPath: string }[]} */
  const renamedPaths = []

  for (const item of rawChanges) {
    const normalizedPath = normalizeRepoPath(item.path)
    if (!normalizedPath) continue
    const normalizedOld = item.oldPath ? normalizeRepoPath(item.oldPath) : undefined
    /** @type {ChangeEntry} */
    const entry = normalizedOld
      ? { status: item.status, path: normalizedPath, oldPath: normalizedOld }
      : { status: item.status, path: normalizedPath }
    changes.push(entry)
    pathSet.add(normalizedPath)
    if (entry.status === 'D') deletedSet.add(normalizedPath)
    if (normalizedOld && normalizedOld !== normalizedPath) {
      pathSet.add(normalizedOld)
      renamedPaths.push({ oldPath: normalizedOld, newPath: normalizedPath })
    }
  }

  changes.sort((a, b) => compareStrings(a.path, b.path) || compareStrings(a.status, b.status))
  renamedPaths.sort((a, b) => compareStrings(a.oldPath, b.oldPath) || compareStrings(a.newPath, b.newPath))

  return {
    changes,
    paths: [...pathSet].sort(compareStrings),
    deletedPaths: [...deletedSet].sort(compareStrings),
    renamedPaths,
  }
}

/**
 * Execute `git diff --name-status -z -M <baseSha> <headSha>` in the given repository root.
 * @param {{ rootDir: string, baseSha: string, headSha: string }} options
 * @returns {{ ok: true, entries: ChangeEntry[] } | { ok: false, error: string }}
 */
function collectGitDiffEntries({ rootDir, baseSha, headSha }) {
  try {
    const raw = execFileSync(
      'git',
      ['diff', '--name-status', '-z', '-M', baseSha, headSha],
      {
        cwd: resolve(rootDir),
        encoding: 'utf8',
        maxBuffer: MAX_GIT_DIFF_OUTPUT_BYTES,
      },
    )
    return { ok: true, entries: parseGitNameStatusZ(raw) }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return { ok: false, error: message }
  }
}

/**
 * Resolve a ChangeSet from an event + repository snapshot (either explicit paths/changes or git diff).
 * @param {PlannerEventInput} [event]
 * @param {{
 *   rootDir?: string,
 *   paths?: readonly string[],
 *   changes?: readonly ChangeEntry[],
 *   gitDiffRunner?: (opts: { rootDir: string, baseSha: string, headSha: string }) => { ok: true, entries: ChangeEntry[] } | { ok: false, error: string },
 * }} [snapshot]
 * @returns {ChangeSet}
 */
export function createChangeSet(event = {}, snapshot = {}) {
  const eventIntent = resolveEventIntent(event)
  const baseSha = normalizeSha(event.baseSha)
  const headSha = typeof event.headSha === 'string' && event.headSha.trim() ? event.headSha.trim() : 'HEAD'
  const includePackaging = Boolean(event.includePackaging)
  /** @type {string[]} */
  const fallbackReasons = []

  if (event.manual) {
    fallbackReasons.push('manual_dispatch')
  }

  if (Array.isArray(snapshot.changes)) {
    const finalized = finalizeChangeEntries([...snapshot.changes])
    return { eventIntent, baseSha, headSha, ...finalized, fallbackReasons, includePackaging }
  }

  if (Array.isArray(snapshot.paths)) {
    const raw = snapshot.paths.map((p) => /** @type {ChangeEntry} */ ({ status: 'M', path: p }))
    const finalized = finalizeChangeEntries(raw)
    return { eventIntent, baseSha, headSha, ...finalized, fallbackReasons, includePackaging }
  }

  if (eventIntent === 'nightly' || eventIntent === 'release') {
    if (!baseSha) {
      return {
        eventIntent,
        baseSha: null,
        headSha,
        changes: [],
        paths: [],
        deletedPaths: [],
        renamedPaths: [],
        fallbackReasons,
        includePackaging,
      }
    }
  }

  if (!baseSha) {
    fallbackReasons.push('missing_base_sha')
    return {
      eventIntent,
      baseSha: null,
      headSha,
      changes: [],
      paths: [],
      deletedPaths: [],
      renamedPaths: [],
      fallbackReasons,
      includePackaging,
    }
  }

  const runner = snapshot.gitDiffRunner ?? collectGitDiffEntries
  const diff = runner({ rootDir: snapshot.rootDir || process.cwd(), baseSha, headSha })
  if (!diff.ok) {
    fallbackReasons.push('git_diff_failed')
    return {
      eventIntent,
      baseSha,
      headSha,
      changes: [],
      paths: [],
      deletedPaths: [],
      renamedPaths: [],
      fallbackReasons,
      includePackaging,
    }
  }

  const finalized = finalizeChangeEntries(diff.entries)
  return { eventIntent, baseSha, headSha, ...finalized, fallbackReasons, includePackaging }
}
