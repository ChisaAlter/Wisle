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
import { promisify } from 'node:util'
import { SubagentError } from './error.ts'
import type { SubagentWorktreeBaseMode, SubagentWorktreeOutcome, SubagentWorktreeSpec } from './types.ts'

const execFileAsync = promisify(execFile)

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

const pathIdentity = (value: string): string => (process.platform === 'win32' ? value.toLowerCase() : value)

function isStrictlyInside(root: string, target: string): boolean {
  const rel = relative(pathIdentity(root), pathIdentity(target))
  return rel.length > 0 && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

/** Verify a directory path is not a symlink/junction and matches its native realpath. */
function verifyRealDirectory(dirPath: string, mustExist: boolean): string | null | false {
  let stat
  try {
    stat = lstatSync(dirPath)
  } catch (error: unknown) {
    if (!mustExist && error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      return null
    }
    return false
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) return false
  try {
    const real = realpathSync.native(dirPath)
    return pathIdentity(real) === pathIdentity(dirPath) ? real : false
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

/** Execute a Git command with hooks and fsmonitor disabled and terminal prompts suppressed. */
async function runGit(
  args: readonly string[],
  cwd: string,
  signal?: AbortSignal,
  envOverrides?: NodeJS.ProcessEnv,
): Promise<{ stdout: string; stderr: string }> {
  signal?.throwIfAborted()
  const { stdout, stderr } = await execFileAsync(
    'git',
    ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args],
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
        GIT_TERMINAL_PROMPT: '0',
      },
    },
  )
  return { stdout, stderr }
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
    configured = (await runGit(['config', '--null', '--name-only', '--get-regexp', '^filter\\.'], repoRoot, signal)).stdout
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

function isExcludedWorktreePath(relPath: string): boolean {
  const normalized = relPath.replaceAll('\\', '/')
  return EXCLUDED_WORKTREE_PREFIXES.some(prefix => normalized === prefix || normalized.startsWith(`${prefix}/`))
}

/** Parse `git status --porcelain=v1 -z` and measure dirty/untracked file count and bytes. */
function measureWorkingTreeDirtiness(
  repoRoot: string,
  porcelainZ: string,
): { dirtyFiles: number; dirtyBytes: number } {
  if (porcelainZ.length === 0) return { dirtyFiles: 0, dirtyBytes: 0 }
  const tokens = porcelainZ.split('\0')
  let dirtyFiles = 0
  let dirtyBytes = 0
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]
    if (token === undefined || token.length < 4) continue
    const x = token[0]
    const y = token[1]
    const filePath = token.slice(3)
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      // Rename/copy entries are followed by an extra NUL-terminated source path.
      i += 1
    }
    if (isExcludedWorktreePath(filePath)) continue
    dirtyFiles += 1
    try {
      const st = lstatSync(join(repoRoot, filePath))
      if (st.isFile() || st.isSymbolicLink()) dirtyBytes += st.size
    } catch {
      // Deleted or unreadable entry still counts toward dirtyFiles with 0 bytes.
    }
  }
  return { dirtyFiles, dirtyBytes }
}

interface WorkingTreeSeedResult {
  readonly seedCommit?: string
  readonly seedRef?: string
  readonly includedDirtyFiles: number
  readonly includedDirtyBytes: number
}

/**
 * Snapshot uncommitted working-tree edits and untracked files into an isolated
 * synthetic commit using a temporary `GIT_INDEX_FILE` so the parent index is
 * never modified. Pins `refs/wisle/subagent-seed/<branch>` before returning.
 */
async function buildWorkingTreeSeed(
  repoRoot: string,
  gitCommonDir: string,
  headCommit: string,
  branch: string,
  maxDirtyFiles: number,
  maxDirtyBytes: number,
  filterEnv: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<WorkingTreeSeedResult> {
  const { stdout: statusOut } = await runGit(
    ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none'],
    repoRoot,
    signal,
    filterEnv,
  )
  const { dirtyFiles, dirtyBytes } = measureWorkingTreeDirtiness(repoRoot, statusOut)
  if (dirtyFiles > maxDirtyFiles || dirtyBytes > maxDirtyBytes) {
    throw new SubagentError(
      `working-tree snapshot exceeds safety limits (${dirtyFiles} files / ${dirtyBytes} bytes; max ${maxDirtyFiles} files / ${maxDirtyBytes} bytes). Commit or clean changes, or use worktree_base: "head".`,
      'WORKTREE_DIRTY_TOO_LARGE',
    )
  }
  if (dirtyFiles === 0) {
    return { includedDirtyFiles: 0, includedDirtyBytes: 0 }
  }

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
    await runGit(['read-tree', headCommit], repoRoot, signal, seedEnv)
    await runGit(['add', '-A', '--', '.'], repoRoot, signal, seedEnv)
    const seedTree = (await runGit(['write-tree'], repoRoot, signal, seedEnv)).stdout.trim()
    const seedCommit = (await runGit(
      ['-c', 'commit.gpgsign=false', 'commit-tree', seedTree, '-p', headCommit, '-m', `wisle subagent working-tree seed (${branch})`],
      repoRoot,
      signal,
      seedEnv,
    )).stdout.trim()
    const seedRef = `${SUBAGENT_SEED_REF_PREFIX}${branch}`
    await runGit(['--git-dir', gitCommonDir, 'update-ref', seedRef, seedCommit], dirname(gitCommonDir), signal)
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
function ensurePoolDirectory(poolDir: string, repoRoot: string, isCustomPool: boolean): string {
  if (!isCustomPool) {
    const agentsDir = dirname(poolDir)
    if (verifyRealDirectory(agentsDir, false) === false) {
      throw new SubagentError(
        `refusing to use symlinked or non-directory worktrees parent "${agentsDir}"`,
        'WORKTREE_CREATE_FAILED',
      )
    }
  }
  if (verifyRealDirectory(poolDir, false) === false) {
    throw new SubagentError(
      `refusing to use symlinked or non-directory worktrees pool "${poolDir}"`,
      'WORKTREE_CREATE_FAILED',
    )
  }
  mkdirSync(poolDir, { recursive: true })
  const realPoolDir = verifyRealDirectory(poolDir, true)
  if (!realPoolDir) {
    throw new SubagentError(
      `worktrees pool "${poolDir}" failed symlink containment verification`,
      'WORKTREE_CREATE_FAILED',
    )
  }
  if (!isCustomPool && !isStrictlyInside(repoRoot, realPoolDir) && dirname(repoRoot) !== realPoolDir) {
    throw new SubagentError(
      `worktrees pool "${realPoolDir}" escaped repository root "${repoRoot}"`,
      'WORKTREE_CREATE_FAILED',
    )
  }
  const ignorePath = join(realPoolDir, '.gitignore')
  try {
    writeFileSync(ignorePath, '*\n', { encoding: 'utf8', flag: 'wx' })
  } catch (error: unknown) {
    // Only ignore EEXIST when another worktree already wrote .gitignore.
    if (error !== null && typeof error === 'object' && 'code' in error && error.code === 'EEXIST') {
      return realPoolDir
    }
    throw error
  }
  return realPoolDir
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
  const maxDirtyFiles = options.maxDirtyFiles ?? DEFAULT_MAX_DIRTY_FILES
  const maxDirtyBytes = options.maxDirtyBytes ?? DEFAULT_MAX_DIRTY_BYTES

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
    topLevel = (await runGit(['rev-parse', '--show-toplevel'], baseCwd, signal)).stdout.trim()
    commonDirRaw = (await runGit(['rev-parse', '--git-common-dir'], baseCwd, signal)).stdout.trim()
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
    headCommit = (await runGit(['rev-parse', '--verify', 'HEAD^{commit}'], realBaseCwd, signal)).stdout.trim()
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
  const realPoolDir = ensurePoolDirectory(rawPoolDir, repoRoot, isCustomPool)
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
      signal,
    )
  }

  const baseCommit = seed?.seedCommit ?? headCommit

  try {
    await runGit(
      ['worktree', 'add', '--no-checkout', '-b', branch, '--', rawWorktreePath, baseCommit],
      realBaseCwd,
      signal,
      filterEnv,
    )
    await runGit(
      ['reset', '--hard', '--no-recurse-submodules', baseCommit],
      rawWorktreePath,
      signal,
      filterEnv,
    )
  } catch (error: unknown) {
    // Clean any partially created checkout and synthetic seed ref before surfacing failure.
    await cleanupWorktreeAndBranch({
      path: rawWorktreePath,
      branch,
      baseCommit,
      repoRoot,
      gitCommonDir,
      ...seed?.seedRef === undefined ? {} : { seedRef: seed.seedRef },
      ...seed?.seedCommit === undefined ? {} : { seedCommit: seed.seedCommit },
    }).catch(() => undefined)
    if (isAbortError(error, signal)) throw error
    throw new SubagentError(
      `failed to create isolated Git worktree "${rawWorktreePath}": ${gitFailureDetail(error)}`,
      'WORKTREE_CREATE_FAILED',
      { cause: error },
    )
  }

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

  if (signal?.aborted) {
    await rollbackIsolatedSubagentWorktree(spec)
    signal.throwIfAborted()
  }

  return spec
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
  if (existsSync(spec.path)) {
    await runGit(['--git-dir', spec.gitCommonDir, 'worktree', 'remove', '--force', spec.path], gitParent)
    // Remove leftover empty directory only if git worktree remove left an empty shell.
    if (existsSync(spec.path)) {
      rmSync(spec.path, { recursive: true, force: true })
    }
  } else {
    await runGit(['--git-dir', spec.gitCommonDir, 'worktree', 'prune', '--expire', 'now'], gitParent)
  }

  const branchCommit = await resolveBranchCommit(spec.gitCommonDir, spec.branch)
  if (branchCommit === spec.baseCommit) {
    await runGit(['--git-dir', spec.gitCommonDir, 'branch', '-D', spec.branch], gitParent)
  }
  await deleteSeedRef(spec.gitCommonDir, spec.seedRef, spec.seedCommit)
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
    const { stdout: statusOut } = await runGit(
      ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none'],
      spec.path,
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
