/**
 * Isolated Git worktree provisioning and settlement for delegated subagents.
 * Creates an exclusive branch and linked worktree from `HEAD`, verifies
 * uncommitted work and commits at settlement, and cleans unchanged worktrees
 * while retaining dirty or committed branches.
 *
 * @module @deepseek-ai/dsh-subagent/worktree
 */

import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { SubagentError } from './error.ts'
import type { SubagentWorktreeBaseMode, SubagentWorktreeOutcome, SubagentWorktreeSpec } from './types.ts'

const GIT_TIMEOUT_MS = 30_000
const GIT_MAX_BUFFER_BYTES = 4 * 1024 * 1024

/** Namespace prefix for temporary working-tree seed refs pinned while creating/running a subagent worktree. */
export const SUBAGENT_SEED_REF_PREFIX = 'refs/wisle/subagent-seed/'
/** Default cap on dirty/untracked file count captured by `working-tree` worktree seeding. */
export const DEFAULT_MAX_DIRTY_FILES = 500
/** Default cap on total dirty/untracked bytes captured by `working-tree` worktree seeding (20 MiB). */
export const DEFAULT_MAX_DIRTY_BYTES = 20 * 1024 * 1024

const EXCLUDED_WORKTREE_PREFIXES = ['.agents/worktrees', '.agent-worktrees'] as const

/** Options for creating an isolated subagent Git worktree. */
export interface CreateSubagentWorktreeOptions {
  /** Optional hint (e.g. requested subagent name) included in the branch and folder name. */
  readonly nameHint?: string
  /** Optional pool directory overriding `<repoRoot>/.agents/worktrees`. */
  readonly poolDir?: string
  /** Cancellation signal bound to pre-publication setup. */
  readonly signal?: AbortSignal
  /** Base snapshot: committed `HEAD` (default) or `working-tree` including uncommitted changes. */
  readonly baseMode?: SubagentWorktreeBaseMode
  /** Maximum dirty/untracked files allowed in `working-tree` mode (default 500). */
  readonly maxDirtyFiles?: number
  /** Maximum total bytes of dirty/untracked files allowed in `working-tree` mode (default 20 MiB). */
  readonly maxDirtyBytes?: number
}

/** Unified options for preparing an isolated Git worktree across runtimes. */
export interface PrepareIsolatedWorktreeOptions {
  /** Working directory inside the target Git repository. */
  readonly cwd: string
  /** Reservation or task identifier used to derive the exclusive branch and directory name. */
  readonly reservationId?: string
  /** Optional pool directory overriding `<repoRoot>/.agents/worktrees`. */
  readonly poolDir?: string
  /** Base snapshot: committed `HEAD` (default) or `working-tree` (captures dirty & untracked files via `SUBAGENT_SEED_REF_PREFIX`). */
  readonly baseMode?: SubagentWorktreeBaseMode
  /** Cancellation signal bound to pre-publication setup. */
  readonly signal?: AbortSignal
  /** Maximum dirty/untracked files allowed in `working-tree` mode (default 500). */
  readonly maxDirtyFiles?: number
  /** Maximum total bytes of dirty/untracked files allowed in `working-tree` mode (default 20 MiB). */
  readonly maxDirtyBytes?: number
}

const pathIdentity = (value: string): string => (process.platform === 'win32' ? value.toLowerCase() : value)

function isStrictlyInside(root: string, target: string): boolean {
  const rel = relative(pathIdentity(root), pathIdentity(target))
  return rel.length > 0 && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

/** Verify a directory path is not a symlink/junction and its final segment is not redirected. */
function verifyRealDirectory(dirPath: string, mustExist: boolean): string | null | false {
  const normalized = resolve(dirPath)
  let stat
  try {
    stat = lstatSync(normalized)
  } catch (error: unknown) {
    if (!mustExist && error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      return null
    }
    return false
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) return false
  try {
    const real = realpathSync.native(normalized)
    const parent = dirname(normalized)
    if (pathIdentity(parent) === pathIdentity(normalized)) {
      return real
    }
    const parentReal = realpathSync.native(parent)
    return pathIdentity(dirname(real)) === pathIdentity(parentReal) ? real : false
  } catch {
    return false
  }
}

/** Keep `.agents/worktrees/` and `.agent-worktrees/` out of the parent repo's status and `git add -A`. */
function ensureGitInfoExclude(gitCommonDir: string): void {
  const excludeFile = join(gitCommonDir, 'info', 'exclude')
  const entries = ['/.agents/worktrees/', '/.agent-worktrees/']
  let current = existsSync(excludeFile) ? readFileSync(excludeFile, 'utf8') : ''
  const existing = new Set(current.split(/\r?\n/).map(line => line.trim()))
  const missing = entries.filter(entry => !existing.has(entry))
  if (missing.length === 0) return
  mkdirSync(dirname(excludeFile), { recursive: true })
  const prefix = current.length > 0 && !current.endsWith('\n') ? '\n' : ''
  appendFileSync(excludeFile, `${prefix}${missing.join('\n')}\n`, 'utf8')
}

/** Check whether an error represents cancellation from the supplied signal or abort. */
function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'AbortControllerError')
}

/** Extract concise stderr/stdout/message text from a failed Git process invocation. */
function gitFailureDetail(error: unknown): string {
  if (error !== null && typeof error === 'object') {
    const record = error as { stderr?: unknown; stdout?: unknown; message?: unknown }
    if (typeof record.stderr === 'string' && record.stderr.trim().length > 0) {
      return record.stderr.trim()
    }
    if (typeof record.stdout === 'string' && record.stdout.trim().length > 0) {
      return record.stdout.trim()
    }
    if (typeof record.message === 'string' && record.message.trim().length > 0) {
      return record.message.trim()
    }
  }
  return String(error)
}

interface RunGitOptions {
  readonly signal?: AbortSignal | undefined
  readonly env?: NodeJS.ProcessEnv | undefined
  readonly stdin?: string | Buffer | undefined
}

/** Execute a Git command with hooks, fsmonitor, submodule recursion, and optional locks disabled. */
async function runGit(
  args: readonly string[],
  cwd: string,
  options: RunGitOptions = {},
): Promise<{ stdout: string; stderr: string }> {
  const { signal, env: envOverrides, stdin } = options
  signal?.throwIfAborted()
  return await new Promise((resolvePromise, rejectPromise) => {
    const child = execFile(
      'git',
      ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'submodule.recurse=false', ...args],
      {
        cwd,
        encoding: 'utf8',
        windowsHide: true,
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: GIT_MAX_BUFFER_BYTES,
        ...(signal === undefined ? {} : { signal }),
        env: {
          ...process.env,
          ...(envOverrides ?? {}),
          GIT_OPTIONAL_LOCKS: '0',
          GIT_TERMINAL_PROMPT: '0',
        },
      },
      (error, stdout, stderr) => {
        if (error !== null) {
          rejectPromise(error)
          return
        }
        resolvePromise({ stdout, stderr })
      },
    )
    if (stdin !== undefined) {
      child.stdin?.on('error', () => undefined)
      child.stdin?.end(stdin)
    }
  })
}

/**
 * Build a Git environment that neutralizes repository-configured `filter.*`
 * clean/smudge/process drivers so synthetic seeding and checkout cannot run
 * arbitrary repo-controlled filter commands.
 */
async function buildFilterDisabledEnv(
  repoRoot: string,
  signal?: AbortSignal,
  extraEnv?: NodeJS.ProcessEnv,
): Promise<NodeJS.ProcessEnv> {
  let configured = ''
  try {
    configured = (await runGit(['config', '--null', '--name-only', '--get-regexp', '^filter\\.'], repoRoot, { signal })).stdout
  } catch (error: unknown) {
    if (isAbortError(error, signal)) throw error
    const code = error !== null && typeof error === 'object' && 'code' in error ? (error as { code?: unknown }).code : undefined
    if (code !== 1) throw error
  }
  const filters = new Set(
    configured
      .split('\0')
      .map(key => key.slice(0, key.lastIndexOf('.')))
      .filter(Boolean),
  )
  const baseEnv: NodeJS.ProcessEnv = { ...process.env, ...(extraEnv ?? {}) }
  const inherited = Number.parseInt(baseEnv['GIT_CONFIG_COUNT'] ?? '0', 10)
  let index = Number.isInteger(inherited) && inherited > 0 ? inherited : 0
  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    GIT_CONFIG_COUNT: String(index + filters.size * 4),
  }
  for (const filter of filters) {
    for (const attribute of ['clean', 'smudge', 'process', 'required'] as const) {
      env[`GIT_CONFIG_KEY_${index}`] = `${filter}.${attribute}`
      env[`GIT_CONFIG_VALUE_${index}`] = attribute === 'required' ? 'false' : ''
      index += 1
    }
  }
  return env
}

function validateDirtyLimit(name: string, value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new SubagentError(
      `invalid ${name} ${String(value)}; expected a non-negative safe integer`,
      'WORKTREE_CREATE_FAILED',
    )
  }
  return value
}

function isExcludedWorktreePath(relPath: string, extraExcludedPrefixes: readonly string[] = []): boolean {
  const normalized = relPath.replaceAll('\\', '/').replace(/\/+$/, '')
  return (
    EXCLUDED_WORKTREE_PREFIXES.some(prefix => normalized === prefix || normalized.startsWith(`${prefix}/`)) ||
    extraExcludedPrefixes.some(prefix => normalized === prefix || normalized.startsWith(`${prefix}/`))
  )
}

interface ParsedWorkingTreeChanges {
  readonly forceRemovePaths: readonly string[]
  readonly addPaths: readonly string[]
  readonly dirtyFiles: number
  readonly dirtyBytes: number
}

/**
 * Parse `git status --porcelain=v1 -z --untracked-files=all --ignore-submodules=none`,
 * reject dirty submodules and untracked nested `.git` repositories fail-closed,
 * enforce dirty limits, and partition paths for incremental index updates.
 */
function collectWorkingTreeChanges(
  repoRoot: string,
  porcelainZ: string,
  maxDirtyFiles: number,
  maxDirtyBytes: number,
  extraExcludedPrefixes: readonly string[],
): ParsedWorkingTreeChanges {
  if (porcelainZ.length === 0) {
    return { forceRemovePaths: [], addPaths: [], dirtyFiles: 0, dirtyBytes: 0 }
  }
  const tokens = porcelainZ.split('\0')
  const activePaths = new Set<string>()
  const renamedSources = new Set<string>()

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]
    if (token === undefined || token.length < 4) continue
    const x = token[0]
    const y = token[1]
    const rawPath = token.slice(3)
    let origPath: string | undefined
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      // Rename/copy entries are followed by an extra NUL-terminated source path.
      i += 1
      origPath = tokens[i]
    }
    const cleanPath = rawPath.replaceAll('\\', '/').replace(/\/+$/, '')
    if (cleanPath.length > 0 && !isExcludedWorktreePath(cleanPath, extraExcludedPrefixes)) {
      activePaths.add(cleanPath)
    }
    if ((x === 'R' || y === 'R') && origPath !== undefined) {
      const cleanOrig = origPath.replaceAll('\\', '/').replace(/\/+$/, '')
      if (cleanOrig.length > 0 && !isExcludedWorktreePath(cleanOrig, extraExcludedPrefixes)) {
        renamedSources.add(cleanOrig)
      }
    }
  }

  const forceRemovePaths: string[] = []
  const addPaths: string[] = []
  let dirtyFiles = 0
  let dirtyBytes = 0

  for (const origPath of renamedSources) {
    if (!activePaths.has(origPath)) {
      forceRemovePaths.push(origPath)
    }
  }

  for (const filePath of activePaths) {
    const abs = join(repoRoot, filePath)
    let st
    try {
      st = lstatSync(abs)
    } catch (error: unknown) {
      if (error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
        forceRemovePaths.push(filePath)
        dirtyFiles += 1
        if (dirtyFiles > maxDirtyFiles) {
          throw new SubagentError(
            `working-tree snapshot exceeds safety limits (${dirtyFiles} files / ${dirtyBytes} bytes; max ${maxDirtyFiles} files / ${maxDirtyBytes} bytes). Commit or clean changes, or use worktree_base: "head".`,
            'WORKTREE_DIRTY_TOO_LARGE',
          )
        }
        continue
      }
      throw new SubagentError(
        `failed to inspect working-tree path "${filePath}": ${gitFailureDetail(error)}`,
        'WORKTREE_CREATE_FAILED',
        { cause: error },
      )
    }

    if (st.isDirectory()) {
      if (existsSync(join(abs, '.git'))) {
        throw new SubagentError(
          `cannot snapshot working-tree containing dirty submodule or nested git repository "${filePath}". Commit or clean it, or use worktree_base: "head".`,
          'WORKTREE_CREATE_FAILED',
        )
      }
      // Tracked file replaced by a directory: remove the old file entry; inner files are listed separately.
      forceRemovePaths.push(filePath)
      continue
    }

    addPaths.push(filePath)
    dirtyFiles += 1
    dirtyBytes += st.size
    if (dirtyFiles > maxDirtyFiles || dirtyBytes > maxDirtyBytes) {
      throw new SubagentError(
        `working-tree snapshot exceeds safety limits (${dirtyFiles} files / ${dirtyBytes} bytes; max ${maxDirtyFiles} files / ${maxDirtyBytes} bytes). Commit or clean changes, or use worktree_base: "head".`,
        'WORKTREE_DIRTY_TOO_LARGE',
      )
    }
  }

  return { forceRemovePaths, addPaths, dirtyFiles, dirtyBytes }
}

interface WorkingTreeSeedResult {
  readonly seedCommit?: string
  readonly seedRef?: string
  readonly includedDirtyFiles: number
  readonly includedDirtyBytes: number
}

/**
 * Snapshot uncommitted working-tree edits and untracked files into an isolated
 * synthetic commit using a temporary `GIT_INDEX_FILE` and incremental index
 * plumbing so the parent index is never modified. Pins
 * `refs/wisle/subagent-seed/<branch>` before returning.
 */
async function buildWorkingTreeSeed(
  repoRoot: string,
  gitCommonDir: string,
  headCommit: string,
  branch: string,
  maxDirtyFiles: number,
  maxDirtyBytes: number,
  filterEnv: NodeJS.ProcessEnv,
  extraExcludedPrefixes: readonly string[],
  signal?: AbortSignal,
): Promise<WorkingTreeSeedResult> {
  const { stdout: statusOut } = await runGit(
    ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none'],
    repoRoot,
    { signal, env: filterEnv },
  )
  const { forceRemovePaths, addPaths, dirtyFiles, dirtyBytes } = collectWorkingTreeChanges(
    repoRoot,
    statusOut,
    maxDirtyFiles,
    maxDirtyBytes,
    extraExcludedPrefixes,
  )
  if (forceRemovePaths.length === 0 && addPaths.length === 0) {
    return { includedDirtyFiles: 0, includedDirtyBytes: 0 }
  }

  const headTree = (await runGit(['rev-parse', '--verify', `${headCommit}^{tree}`], repoRoot, { signal })).stdout.trim()
  const tempIndexDir = mkdtempSync(join(tmpdir(), 'wisle-wt-seed-'))
  const tempIndexFile = join(tempIndexDir, 'index')
  try {
    const seedEnv: NodeJS.ProcessEnv = {
      ...filterEnv,
      GIT_INDEX_FILE: tempIndexFile,
      GIT_AUTHOR_NAME: 'Wisle Subagent Seed',
      GIT_AUTHOR_EMAIL: 'subagent-seed@wisle.local',
      GIT_COMMITTER_NAME: 'Wisle Subagent Seed',
      GIT_COMMITTER_EMAIL: 'subagent-seed@wisle.local',
    }
    await runGit(['read-tree', headCommit], repoRoot, { signal, env: seedEnv })
    if (forceRemovePaths.length > 0) {
      await runGit(['update-index', '--force-remove', '-z', '--stdin'], repoRoot, {
        signal,
        env: seedEnv,
        stdin: `${forceRemovePaths.join('\0')}\0`,
      })
    }
    if (addPaths.length > 0) {
      await runGit(['update-index', '--add', '--replace', '-z', '--stdin'], repoRoot, {
        signal,
        env: seedEnv,
        stdin: `${addPaths.join('\0')}\0`,
      })
    }
    const seedTree = (await runGit(['write-tree'], repoRoot, { signal, env: seedEnv })).stdout.trim()
    if (seedTree === headTree) {
      return { includedDirtyFiles: 0, includedDirtyBytes: 0 }
    }
    const seedCommit = (await runGit(
      ['-c', 'commit.gpgsign=false', 'commit-tree', seedTree, '-p', headCommit, '-m', `wisle subagent working-tree seed (${branch})`],
      repoRoot,
      { signal, env: seedEnv },
    )).stdout.trim()
    const seedRef = `${SUBAGENT_SEED_REF_PREFIX}${branch}`
    await runGit(['--git-dir', gitCommonDir, 'update-ref', seedRef, seedCommit], dirname(gitCommonDir), { signal })
    return {
      seedCommit,
      seedRef,
      includedDirtyFiles: dirtyFiles,
      includedDirtyBytes: dirtyBytes,
    }
  } finally {
    rmSync(tempIndexDir, { recursive: true, force: true })
  }
}

/** Delete a synthetic working-tree seed ref only if it still points to its expected commit. */
async function deleteSeedRef(gitCommonDir: string, seedRef?: string, seedCommit?: string): Promise<void> {
  if (seedRef === undefined || seedCommit === undefined) return
  if (!seedRef.startsWith(SUBAGENT_SEED_REF_PREFIX)) return
  await runGit(
    ['--git-dir', gitCommonDir, 'update-ref', '-d', seedRef, seedCommit],
    dirname(gitCommonDir),
  ).catch(() => undefined)
}

/** Build a safe, unique branch/directory identifier for one isolated worktree. */
function createBranchName(nameHint?: string): string {
  const sanitized = (nameHint ?? '')
    .toLowerCase()
    .replaceAll(/[^a-z0-9-]+/g, '-')
    .replaceAll(/-+/g, '-')
    .replaceAll(/^-|-$/g, '')
    .slice(0, 24)
  const suffix = randomUUID().slice(0, 8)
  return sanitized.length > 0 ? `subagent-${sanitized}-${suffix}` : `subagent-${suffix}`
}

/** Ensure the worktree pool root exists, is not a symlink, and ignores nested worktree checkouts. */
function ensurePoolDirectory(poolDir: string, repoRoot: string, isCustomPool: boolean): { realPoolDir: string; customPoolPrefix?: string } {
  const resolvedPoolDir = resolve(poolDir)
  if (!isCustomPool) {
    const agentsDir = dirname(resolvedPoolDir)
    if (verifyRealDirectory(agentsDir, false) === false) {
      throw new SubagentError(
        `refusing to use symlinked or non-directory worktrees parent "${agentsDir}"`,
        'WORKTREE_CREATE_FAILED',
      )
    }
  } else if (isStrictlyInside(repoRoot, resolvedPoolDir)) {
    let cursor = repoRoot
    for (const part of relative(repoRoot, resolvedPoolDir).split(sep).filter(Boolean)) {
      cursor = join(cursor, part)
      if (verifyRealDirectory(cursor, false) === false) {
        throw new SubagentError(
          `refusing to use symlinked or non-directory worktrees pool segment "${cursor}"`,
          'WORKTREE_CREATE_FAILED',
        )
      }
    }
  }
  if (verifyRealDirectory(resolvedPoolDir, false) === false) {
    throw new SubagentError(
      `refusing to use symlinked or non-directory worktrees pool "${resolvedPoolDir}"`,
      'WORKTREE_CREATE_FAILED',
    )
  }
  mkdirSync(resolvedPoolDir, { recursive: true })
  const realPoolDir = verifyRealDirectory(resolvedPoolDir, true)
  if (!realPoolDir) {
    throw new SubagentError(
      `worktrees pool "${resolvedPoolDir}" failed symlink containment verification`,
      'WORKTREE_CREATE_FAILED',
    )
  }
  if (!isCustomPool && !isStrictlyInside(repoRoot, realPoolDir) && pathIdentity(dirname(repoRoot)) !== pathIdentity(realPoolDir)) {
    throw new SubagentError(
      `worktrees pool "${realPoolDir}" escaped repository root "${repoRoot}"`,
      'WORKTREE_CREATE_FAILED',
    )
  }
  let customPoolPrefix: string | undefined
  if (isCustomPool && isStrictlyInside(repoRoot, realPoolDir)) {
    let cursor = repoRoot
    for (const part of relative(repoRoot, realPoolDir).split(sep).filter(Boolean)) {
      cursor = join(cursor, part)
      if (verifyRealDirectory(cursor, true) === false) {
        throw new SubagentError(
          `worktrees pool segment "${cursor}" failed symlink containment verification`,
          'WORKTREE_CREATE_FAILED',
        )
      }
    }
    customPoolPrefix = relative(repoRoot, realPoolDir).replaceAll('\\', '/')
  }
  const ignorePath = join(realPoolDir, '.gitignore')
  try {
    writeFileSync(ignorePath, '*\n', { encoding: 'utf8', flag: 'wx' })
  } catch (error: unknown) {
    // Only ignore EEXIST when another worktree already wrote .gitignore.
    if (error !== null && typeof error === 'object' && 'code' in error && error.code === 'EEXIST') {
      return customPoolPrefix === undefined ? { realPoolDir } : { realPoolDir, customPoolPrefix }
    }
    throw error
  }
  return customPoolPrefix === undefined ? { realPoolDir } : { realPoolDir, customPoolPrefix }
}

/**
 * Resolve the worktree pool directory anchored at the current repository /
 * checkout root, reusing the enclosing `.agents/worktrees` pool only when
 * delegated from inside an existing `.agents/worktrees/<name>` checkout.
 */
function defaultPoolDir(repoRoot: string): string {
  const parent = dirname(repoRoot)
  if (basename(parent) === 'worktrees' && basename(dirname(parent)) === '.agents') {
    return parent
  }
  return join(repoRoot, '.agents', 'worktrees')
}

/**
 * Create an isolated Git worktree and exclusive branch from `HEAD` or a
 * synthetic `working-tree` snapshot.
 * Fails loudly when `baseCwd` is not inside a Git repository, lacks a committed
 * `HEAD`, or exceeds working-tree dirty safety caps.
 * @param baseCwd - resolved working directory from which isolation is requested.
 * @param options - naming, baseMode, pool override, and cancellation inputs.
 * @returns specification of the provisioned worktree and branch.
 */
export async function createIsolatedSubagentWorktree(
  baseCwd: string,
  options: CreateSubagentWorktreeOptions = {},
): Promise<SubagentWorktreeSpec> {
  const { signal } = options
  signal?.throwIfAborted()

  const baseMode: SubagentWorktreeBaseMode = options.baseMode ?? 'head'
  if (baseMode !== 'head' && baseMode !== 'working-tree') {
    throw new SubagentError(
      `invalid worktree baseMode ${JSON.stringify(baseMode)}; expected "head" or "working-tree"`,
      'WORKTREE_CREATE_FAILED',
    )
  }
  const maxDirtyFiles = validateDirtyLimit('maxDirtyFiles', options.maxDirtyFiles, DEFAULT_MAX_DIRTY_FILES)
  const maxDirtyBytes = validateDirtyLimit('maxDirtyBytes', options.maxDirtyBytes, DEFAULT_MAX_DIRTY_BYTES)

  let cwdStats
  try {
    cwdStats = statSync(baseCwd)
  } catch (error: unknown) {
    throw new SubagentError(
      `isolation "worktree" requires an existing directory (cwd: "${baseCwd}")`,
      'WORKTREE_UNAVAILABLE',
      { cause: error },
    )
  }
  if (!cwdStats.isDirectory()) {
    throw new SubagentError(
      `isolation "worktree" requires a directory path (cwd: "${baseCwd}")`,
      'WORKTREE_UNAVAILABLE',
    )
  }

  let topLevel: string
  let commonDirRaw: string
  try {
    topLevel = (await runGit(['rev-parse', '--show-toplevel'], baseCwd, { signal })).stdout.trim()
    commonDirRaw = (await runGit(['rev-parse', '--git-common-dir'], baseCwd, { signal })).stdout.trim()
  } catch (error: unknown) {
    if (isAbortError(error, signal)) throw error
    throw new SubagentError(
      `isolation "worktree" requires a Git repository (cwd: "${baseCwd}"): ${gitFailureDetail(error)}`,
      'WORKTREE_NOT_GIT_REPO',
      { cause: error },
    )
  }

  const realBaseCwd = realpathSync.native(baseCwd)
  const repoRoot = realpathSync.native(topLevel)
  const gitCommonDir = realpathSync.native(resolve(realBaseCwd, commonDirRaw))

  let headCommit: string
  try {
    headCommit = (await runGit(['rev-parse', '--verify', 'HEAD^{commit}'], realBaseCwd, { signal })).stdout.trim()
  } catch (error: unknown) {
    if (isAbortError(error, signal)) throw error
    throw new SubagentError(
      `isolation "worktree" requires a Git repository with at least one commit at HEAD (cwd: "${baseCwd}"): ${gitFailureDetail(error)}`,
      'WORKTREE_UNBORN_HEAD',
      { cause: error },
    )
  }

  const isCustomPool = options.poolDir !== undefined
  const rawPoolDir = options.poolDir ?? defaultPoolDir(repoRoot)
  const { realPoolDir, customPoolPrefix } = ensurePoolDirectory(rawPoolDir, repoRoot, isCustomPool)
  ensureGitInfoExclude(gitCommonDir)

  const branch = createBranchName(options.nameHint)
  const rawWorktreePath = join(realPoolDir, branch)
  if (!isStrictlyInside(realPoolDir, rawWorktreePath)) {
    throw new SubagentError(
      `refusing to create worktree outside pool directory "${realPoolDir}"`,
      'WORKTREE_CREATE_FAILED',
    )
  }
  try {
    if (lstatSync(rawWorktreePath).isSymbolicLink()) {
      throw new SubagentError(
        `refusing to overwrite symlinked worktree target "${rawWorktreePath}"`,
        'WORKTREE_CREATE_FAILED',
      )
    }
  } catch (error: unknown) {
    if (error instanceof SubagentError) throw error
    if (error === null || typeof error !== 'object' || !('code' in error) || error.code !== 'ENOENT') throw error
  }

  const filterEnv = await buildFilterDisabledEnv(repoRoot, signal)
  const extraExcludedPrefixes = customPoolPrefix === undefined ? [] : [customPoolPrefix]

  let seed: WorkingTreeSeedResult | undefined
  if (baseMode === 'working-tree') {
    seed = await buildWorkingTreeSeed(
      repoRoot,
      gitCommonDir,
      headCommit,
      branch,
      maxDirtyFiles,
      maxDirtyBytes,
      filterEnv,
      extraExcludedPrefixes,
      signal,
    )
  }

  const baseCommit = seed?.seedCommit ?? headCommit
  let rollbackTarget: SubagentWorktreeSpec = {
    path: rawWorktreePath,
    branch,
    baseCommit,
    repoRoot,
    gitCommonDir,
    ...seed?.seedRef === undefined ? {} : { seedRef: seed.seedRef },
    ...seed?.seedCommit === undefined ? {} : { seedCommit: seed.seedCommit },
  }

  try {
    await runGit(
      ['worktree', 'add', '--no-checkout', '-b', branch, '--', rawWorktreePath, baseCommit],
      realBaseCwd,
      { signal, env: filterEnv },
    )
    await runGit(
      ['reset', '--hard', '--no-recurse-submodules', baseCommit],
      rawWorktreePath,
      { signal, env: filterEnv },
    )

    const worktreePath = realpathSync.native(rawWorktreePath)
    const relSubdir = relative(repoRoot, realBaseCwd)
    const candidateChildCwd = relSubdir.length > 0 && !relSubdir.startsWith('..') && !isAbsolute(relSubdir)
      ? join(worktreePath, relSubdir)
      : worktreePath
    const childCwd = existsSync(candidateChildCwd) ? candidateChildCwd : worktreePath

    const spec: SubagentWorktreeSpec = {
      path: worktreePath,
      branch,
      baseCommit,
      repoRoot,
      gitCommonDir,
      ...childCwd === worktreePath ? {} : { childCwd },
      ...baseMode === 'working-tree' ? {
        baseMode,
        includedDirtyFiles: seed?.includedDirtyFiles ?? 0,
        includedDirtyBytes: seed?.includedDirtyBytes ?? 0,
        ...seed?.seedRef === undefined ? {} : { seedRef: seed.seedRef },
        ...seed?.seedCommit === undefined ? {} : { seedCommit: seed.seedCommit },
      } : {},
    }
    rollbackTarget = spec
    signal?.throwIfAborted()
    return spec
  } catch (error: unknown) {
    // Clean any partially created checkout, branch, and synthetic seed ref before surfacing failure.
    await rollbackIsolatedSubagentWorktree(rollbackTarget)
    if (isAbortError(error, signal)) throw error
    if (error instanceof SubagentError) throw error
    throw new SubagentError(
      `failed to create isolated Git worktree "${rawWorktreePath}": ${gitFailureDetail(error)}`,
      'WORKTREE_CREATE_FAILED',
      { cause: error },
    )
  }
}

/** Read current commit for `refs/heads/<branch>` if the branch ref still exists. */
async function resolveBranchCommit(gitCommonDir: string, branch: string): Promise<string | undefined> {
  try {
    const { stdout } = await runGit(
      ['--git-dir', gitCommonDir, 'rev-parse', '--verify', `refs/heads/${branch}^{commit}`],
      dirname(gitCommonDir),
    )
    return stdout.trim()
  } catch (_error: unknown) {
    // Missing or deleted branch returns undefined so cleanup treats it as absent.
    return undefined
  }
}

/** Remove an unchanged worktree checkout, its temporary branch, and any synthetic seed ref. */
async function cleanupWorktreeAndBranch(spec: SubagentWorktreeSpec): Promise<void> {
  const gitParent = dirname(spec.gitCommonDir)
  let firstError: unknown
  const recordError = (error: unknown): void => {
    if (firstError === undefined) firstError = error
  }

  try {
    let worktreeRemoved = false
    try {
      if (existsSync(spec.path)) {
        await runGit(['--git-dir', spec.gitCommonDir, 'worktree', 'remove', '--force', '--', spec.path], gitParent)
        // Remove leftover empty directory only if git worktree remove left an empty shell.
        if (existsSync(spec.path)) {
          rmSync(spec.path, { recursive: true, force: true })
        }
        worktreeRemoved = !existsSync(spec.path)
      } else {
        await runGit(['--git-dir', spec.gitCommonDir, 'worktree', 'prune', '--expire', 'now'], gitParent)
        worktreeRemoved = true
      }
    } catch (error: unknown) {
      recordError(error)
      await runGit(['--git-dir', spec.gitCommonDir, 'worktree', 'prune', '--expire', 'now'], gitParent).catch(() => undefined)
      worktreeRemoved = !existsSync(spec.path)
    }

    if (worktreeRemoved) {
      try {
        const branchCommit = await resolveBranchCommit(spec.gitCommonDir, spec.branch)
        if (branchCommit === spec.baseCommit) {
          await runGit(['--git-dir', spec.gitCommonDir, 'branch', '-D', '--', spec.branch], gitParent)
        }
      } catch (error: unknown) {
        recordError(error)
      }
    }
  } finally {
    await deleteSeedRef(spec.gitCommonDir, spec.seedRef, spec.seedCommit)
  }

  if (firstError !== undefined) {
    throw firstError
  }
}

/**
 * Best-effort idempotent rollback for a worktree whose subagent failed before publication.
 * Removes the untouched worktree, its branch if still at `baseCommit`, and any synthetic seed ref.
 * @param spec - worktree specification returned by {@link createIsolatedSubagentWorktree}.
 */
export async function rollbackIsolatedSubagentWorktree(spec: SubagentWorktreeSpec): Promise<void> {
  try {
    await cleanupWorktreeAndBranch(spec)
  } catch (_error: unknown) {
    // Rollback must remain idempotent and never mask the startup failure that triggered it.
    await deleteSeedRef(spec.gitCommonDir, spec.seedRef, spec.seedCommit)
  }
}

/**
 * Inspect an isolated subagent worktree after child execution finishes and either
 * reclaim an untouched worktree/branch or retain dirty / committed work.
 * Always releases any temporary `refs/wisle/subagent-seed/*` ref once settled
 * (retained branches already anchor the seed commit in Git history).
 * @param spec - worktree specification bound to the settled subagent activation.
 * @returns settlement disposition reporting cleanup or retention details.
 */
export async function finalizeIsolatedSubagentWorktree(
  spec: SubagentWorktreeSpec,
): Promise<SubagentWorktreeOutcome> {
  const gitParent = dirname(spec.gitCommonDir)

  if (!existsSync(spec.path)) {
    const branchCommit = await resolveBranchCommit(spec.gitCommonDir, spec.branch)
    if (branchCommit !== undefined && branchCommit !== spec.baseCommit) {
      await deleteSeedRef(spec.gitCommonDir, spec.seedRef, spec.seedCommit)
      return {
        worktreePath: spec.path,
        branch: spec.branch,
        status: 'retained',
        reason: 'new-commits',
      }
    }
    try {
      await cleanupWorktreeAndBranch(spec)
      return {
        worktreePath: spec.path,
        branch: spec.branch,
        status: 'cleaned',
      }
    } catch (error: unknown) {
      await deleteSeedRef(spec.gitCommonDir, spec.seedRef, spec.seedCommit)
      return {
        worktreePath: spec.path,
        branch: spec.branch,
        status: 'retained',
        reason: 'cleanup-failed',
        detail: gitFailureDetail(error),
      }
    }
  }

  try {
    const filterEnv = await buildFilterDisabledEnv(spec.path)
    const { stdout: statusOut } = await runGit(
      ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none'],
      spec.path,
      { env: filterEnv },
    )
    if (statusOut.length > 0) {
      await deleteSeedRef(spec.gitCommonDir, spec.seedRef, spec.seedCommit)
      return {
        worktreePath: spec.path,
        branch: spec.branch,
        status: 'retained',
        reason: 'uncommitted-changes',
      }
    }

    const headCommit = (await runGit(['rev-parse', '--verify', 'HEAD^{commit}'], spec.path)).stdout.trim()
    const branchCommit = await resolveBranchCommit(spec.gitCommonDir, spec.branch)
    if (headCommit !== spec.baseCommit || (branchCommit !== undefined && branchCommit !== spec.baseCommit)) {
      await deleteSeedRef(spec.gitCommonDir, spec.seedRef, spec.seedCommit)
      return {
        worktreePath: spec.path,
        branch: spec.branch,
        status: 'retained',
        reason: 'new-commits',
      }
    }

    // Also inspect switched-branch checkouts where branchCommit equals baseCommit but HEAD moved or detached oddly.
    let headRef: string | undefined
    try {
      headRef = (await runGit(['symbolic-ref', '--quiet', 'HEAD'], spec.path)).stdout.trim()
    } catch (_error: unknown) {
      // Detached HEAD is still allowed to clean up when clean and pointing at baseCommit.
      headRef = undefined
    }
    if (headRef !== undefined && headRef !== `refs/heads/${spec.branch}`) {
      const checkedOutCommit = (await runGit(['--git-dir', spec.gitCommonDir, 'rev-parse', '--verify', `${headRef}^{commit}`], gitParent)).stdout.trim()
      if (checkedOutCommit !== spec.baseCommit) {
        await deleteSeedRef(spec.gitCommonDir, spec.seedRef, spec.seedCommit)
        return {
          worktreePath: spec.path,
          branch: spec.branch,
          status: 'retained',
          reason: 'new-commits',
        }
      }
    }

    await cleanupWorktreeAndBranch(spec)
    return {
      worktreePath: spec.path,
      branch: spec.branch,
      status: 'cleaned',
    }
  } catch (error: unknown) {
    await deleteSeedRef(spec.gitCommonDir, spec.seedRef, spec.seedCommit)
    return {
      worktreePath: spec.path,
      branch: spec.branch,
      status: 'retained',
      reason: 'cleanup-failed',
      detail: gitFailureDetail(error),
    }
  }
}

/**
 * Unified cross-runtime primitive for preparing an isolated Git worktree.
 * Reuses {@link createIsolatedSubagentWorktree} and its `SUBAGENT_SEED_REF_PREFIX`
 * synthetic `working-tree` seed commit pipeline.
 * @param options - target `cwd`, `reservationId`, `baseMode`, cancellation signal, and dirty safety caps.
 * @returns specification of the provisioned isolated worktree and branch.
 */
export async function prepareIsolatedWorktree(
  options: PrepareIsolatedWorktreeOptions,
): Promise<SubagentWorktreeSpec> {
  return createIsolatedSubagentWorktree(options.cwd, {
    ...(options.reservationId === undefined ? {} : { nameHint: options.reservationId }),
    ...(options.poolDir === undefined ? {} : { poolDir: options.poolDir }),
    ...(options.baseMode === undefined ? {} : { baseMode: options.baseMode }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.maxDirtyFiles === undefined ? {} : { maxDirtyFiles: options.maxDirtyFiles }),
    ...(options.maxDirtyBytes === undefined ? {} : { maxDirtyBytes: options.maxDirtyBytes }),
  })
}

/**
 * Format a concise human- and model-readable notice describing what became of
 * an isolated subagent worktree after teardown.
 */
export function formatWorktreeOutcomeNotice(outcome: SubagentWorktreeOutcome): string {
  if (outcome.status === 'cleaned') {
    return `Isolated worktree at "${outcome.worktreePath}" (branch "${outcome.branch}") had no uncommitted changes or new commits and was cleaned up.`
  }
  switch (outcome.reason) {
    case 'uncommitted-changes':
      return `Isolated worktree retained with uncommitted changes at "${outcome.worktreePath}" on branch "${outcome.branch}".`
    case 'new-commits':
      return `Isolated worktree retained with new commits at "${outcome.worktreePath}" on branch "${outcome.branch}".`
    case 'cleanup-failed':
      return `Isolated worktree retained at "${outcome.worktreePath}" on branch "${outcome.branch}" because cleanup failed${outcome.detail ? `: ${outcome.detail}` : '.'}`
    default:
      return `Isolated worktree retained at "${outcome.worktreePath}" on branch "${outcome.branch}".`
  }
}
