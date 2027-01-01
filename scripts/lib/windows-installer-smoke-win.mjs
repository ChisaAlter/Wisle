import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { killProcessTree } from '../../src/shared/process-tree.js'
import { parseRegValue, parseRegDword } from './windows-installer-smoke-utils.mjs'

const require = createRequire(import.meta.url)

/**
 * @typedef {{
 *   regExe: string,
 *   psExe: string,
 *   logDir: string,
 *   nextLogSeq: () => number,
 *   activeChildren: Set<import('node:child_process').ChildProcess>,
 * }} WinEnv
 */

const PS_PREAMBLE = [
  '$ErrorActionPreference = "Stop"',
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
  '$OutputEncoding = [System.Text.Encoding]::UTF8',
  '$ProgressPreference = "SilentlyContinue"',
  '',
].join('\n')

const SHELL_FOLDERS_PS = [
  '$o = [pscustomobject]@{',
  '  desktop = [Environment]::GetFolderPath("Desktop")',
  '  programs = [Environment]::GetFolderPath("Programs")',
  '  roamingAppData = [Environment]::GetFolderPath("ApplicationData")',
  '  localAppData = [Environment]::GetFolderPath("LocalApplicationData")',
  '}',
  '$o | ConvertTo-Json -Compress',
].join('\n')

const SHORTCUTS_PS = [
  '$data = [Console]::In.ReadToEnd() | ConvertFrom-Json',
  '$ws = New-Object -ComObject WScript.Shell',
  '$rows = @()',
  'foreach ($p in $data.paths) {',
  '  $exists = Test-Path -LiteralPath ([string]$p) -PathType Leaf',
  '  $target = ""',
  '  if ($exists) { $target = [string]($ws.CreateShortcut([string]$p).TargetPath) }',
  '  $rows += [pscustomobject]@{ path = [string]$p; exists = [bool]$exists; targetPath = $target }',
  '}',
  '[pscustomobject]@{ items = $rows } | ConvertTo-Json -Compress',
].join('\n')

const PROCESS_WINDOW_PS = [
  '$data = [Console]::In.ReadToEnd() | ConvertFrom-Json',
  '$p = Get-Process -Id ([int]$data.pid) -ErrorAction SilentlyContinue',
  'if ($null -eq $p) {',
  '  [pscustomobject]@{ running = $false; mainWindowHandle = "0"; mainWindowTitle = ""; responding = $false } | ConvertTo-Json -Compress',
  '} else {',
  '  $p.Refresh()',
  '  [pscustomobject]@{ running = $true; mainWindowHandle = [string]$p.MainWindowHandle; mainWindowTitle = [string]$p.MainWindowTitle; responding = [bool]$p.Responding } | ConvertTo-Json -Compress',
  '}',
].join('\n')

const CLOSE_WINDOW_PS = [
  '$data = [Console]::In.ReadToEnd() | ConvertFrom-Json',
  '$p = Get-Process -Id ([int]$data.pid) -ErrorAction Stop',
  '$sent = $p.CloseMainWindow()',
  '[pscustomobject]@{ sent = [bool]$sent } | ConvertTo-Json -Compress',
].join('\n')

const PROCESSES_UNDER_ROOT_PS = [
  '$data = [Console]::In.ReadToEnd() | ConvertFrom-Json',
  '$root = [string]$data.rootDir',
  '$selfPid = [int]$data.selfPid',
  '$rows = @()',
  'foreach ($proc in Get-CimInstance Win32_Process) {',
  '  if ([int]$proc.ProcessId -eq $selfPid) { continue }',
  '  $exe = [string]$proc.ExecutablePath',
  '  $cmd = [string]$proc.CommandLine',
  '  $hitExe = $exe.Length -gt 0 -and $exe.StartsWith($root, [System.StringComparison]::OrdinalIgnoreCase)',
  '  $hitCmd = $cmd.Length -gt 0 -and $cmd.IndexOf($root, [System.StringComparison]::OrdinalIgnoreCase) -ge 0',
  '  if ($hitExe -or $hitCmd) {',
  '    $rows += [pscustomobject]@{ processId = [int]$proc.ProcessId; name = [string]$proc.Name }',
  '  }',
  '}',
  '[pscustomobject]@{ items = $rows } | ConvertTo-Json -Compress',
].join('\n')

const AUTHENTICODE_PS = [
  '$data = [Console]::In.ReadToEnd() | ConvertFrom-Json',
  '$rows = @()',
  'foreach ($p in $data.paths) {',
  '  $sig = Get-AuthenticodeSignature -FilePath ([string]$p)',
  '  $rows += [pscustomobject]@{ path = [string]$p; status = [string]$sig.Status }',
  '}',
  '[pscustomobject]@{ items = $rows } | ConvertTo-Json -Compress',
].join('\n')

/**
 * Create standard WinEnv from a Windows environment and log directory.
 * @param {string} logDir
 * @returns {WinEnv}
 */
export function createWinEnv(logDir) {
  const systemRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows'
  /** @type {Set<import('node:child_process').ChildProcess>} */
  const activeChildren = new Set()
  let seq = 0
  return {
    regExe: path.join(systemRoot, 'System32', 'reg.exe'),
    psExe: path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    logDir,
    nextLogSeq: () => ++seq,
    activeChildren,
  }
}

/**
 * @param {string} label
 */
function slugify(label) {
  return label.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'step'
}

/**
 * @typedef {{ code: number | null, signal: NodeJS.Signals | null, timedOut: boolean, logFile: string, tail: string }} ProcessOutcome
 * @typedef {{ child: import('node:child_process').ChildProcess, logFile: string, done: Promise<ProcessOutcome>, getTail: () => string }} TrackedProcess
 */

/**
 * Spawn a tracked child with full log capture. Resolves `done` on stream close (or shortly after exit).
 * @param {WinEnv} env
 * @param {string} label
 * @param {string} command
 * @param {string[]} args
 * @param {{ cwd?: string, env?: NodeJS.ProcessEnv, timeoutMs?: number, windowsHide?: boolean, windowsVerbatimArguments?: boolean }} [options]
 * @returns {TrackedProcess}
 */
export function startTrackedProcess(env, label, command, args, options = {}) {
  const seq = String(env.nextLogSeq()).padStart(3, '0')
  const logFile = path.join(env.logDir, `${seq}-${slugify(label)}.log`)
  const fd = fs.openSync(logFile, 'w')
  const timeoutMs = options.timeoutMs ?? 20 * 60_000
  /** @type {ReturnType<typeof setTimeout> | null} */
  let timer = null
  /** @type {ReturnType<typeof setTimeout> | null} */
  let exitGraceTimer = null
  /** @type {ReturnType<typeof setTimeout> | null} */
  let killGraceTimer = null
  let tail = ''
  let timedOut = false
  let finished = false
  const child = spawn(command, args, {
    cwd: options.cwd || process.cwd(),
    env: options.env || process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: options.windowsHide ?? true,
    windowsVerbatimArguments: options.windowsVerbatimArguments ?? false,
  })
  env.activeChildren.add(child)
  const append = (/** @type {Buffer | string} */ chunk) => {
    const text = chunk.toString()
    tail = (tail + text).slice(-32768)
    try { fs.writeSync(fd, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)) } catch { /* Disk failure is still surfaced via process exit or report. */ }
  }
  const clearTimers = () => {
    if (timer) clearTimeout(timer)
    if (exitGraceTimer) clearTimeout(exitGraceTimer)
    if (killGraceTimer) clearTimeout(killGraceTimer)
  }
  /** @type {Promise<ProcessOutcome>} */
  const done = new Promise((resolve) => {
    const finish = (/** @type {number | null} */ code, /** @type {NodeJS.Signals | null} */ signal) => {
      if (finished) return
      finished = true
      clearTimers()
      env.activeChildren.delete(child)
      try { fs.closeSync(fd) } catch { /* Already closed. */ }
      resolve({ code, signal, timedOut, logFile, tail })
    }
    child.stdout.on('data', (chunk) => { append(chunk); process.stdout.write(chunk) })
    child.stderr.on('data', (chunk) => { append(chunk); process.stderr.write(chunk) })
    child.once('error', (error) => {
      append(`\n[spawn-error] ${error.message}\n`)
      finish(-1, null)
    })
    child.once('exit', (code, signal) => {
      exitGraceTimer = setTimeout(() => finish(code, signal), 10_000)
    })
    child.once('close', (code, signal) => finish(code, signal))
    timer = setTimeout(() => {
      timedOut = true
      append(`\n[timeout] ${label} exceeded ${timeoutMs}ms; killing process tree pid=${child.pid}\n`)
      if (child.pid) void killProcessTree(child.pid).catch(() => false)
      killGraceTimer = setTimeout(() => finish(child.exitCode ?? -1, child.signalCode), 20_000)
    }, timeoutMs)
  })
  return { child, logFile, done, getTail: () => tail }
}

/**
 * Await a tracked process with a caller-specific deadline.
 * @param {TrackedProcess} tracked
 * @param {number} timeoutMs
 * @returns {Promise<ProcessOutcome>}
 */
export async function waitForProcessExit(tracked, timeoutMs) {
  /** @type {ReturnType<typeof setTimeout> | null} */
  let deadline = null
  const timeout = new Promise((resolve) => {
    deadline = setTimeout(() => {
      if (tracked.child.pid) void killProcessTree(tracked.child.pid).catch(() => false)
      setTimeout(() => resolve(null), 10_000)
    }, timeoutMs)
  })
  const result = await Promise.race([
    tracked.done,
    timeout.then(() => ({ code: tracked.child.exitCode ?? -1, signal: tracked.child.signalCode, timedOut: true, logFile: tracked.logFile, tail: tracked.getTail() })),
  ])
  if (deadline) clearTimeout(deadline)
  return result
}

/**
 * Run a process to completion with full log capture.
 * @param {WinEnv} env
 * @param {string} label
 * @param {string} command
 * @param {string[]} args
 * @param {{ cwd?: string, env?: NodeJS.ProcessEnv, timeoutMs?: number, windowsHide?: boolean, windowsVerbatimArguments?: boolean }} [options]
 * @returns {Promise<ProcessOutcome>}
 */
export function runLogged(env, label, command, args, options = {}) {
  const tracked = startTrackedProcess(env, label, command, args, options)
  return tracked.done
}

/**
 * Synchronous fast command wrapper (`reg.exe`, `powershell.exe`) with bounded output.
 * @param {string} command
 * @param {string[]} args
 * @param {{ timeoutMs?: number, input?: string, env?: NodeJS.ProcessEnv }} [options]
 * @returns {{ status: number, stdout: string, stderr: string, error: string | null }}
 */
function runQuiet(command, args, options = {}) {
  const result = spawnSync(command, args, {
    windowsHide: true,
    encoding: 'utf8',
    timeout: options.timeoutMs ?? 60_000,
    maxBuffer: 16 * 1024 * 1024,
    input: options.input,
    env: options.env || process.env,
  })
  return {
    status: result.status ?? -1,
    stdout: typeof result.stdout === 'string' ? result.stdout : '',
    stderr: typeof result.stderr === 'string' ? result.stderr : '',
    error: result.error ? result.error.message : null,
  }
}

/**
 * @param {WinEnv} env
 * @param {string} scriptBody
 * @param {Record<string, unknown>} input
 * @returns {Promise<any>}
 */
async function psJson(env, scriptBody, input) {
  const result = runQuiet(env.psExe, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', PS_PREAMBLE + scriptBody], {
    input: JSON.stringify(input),
    timeoutMs: 60_000,
  })
  if (result.error || result.status !== 0) {
    throw new Error(`PowerShell failed (status=${result.status}): ${result.error || result.stderr || result.stdout}`)
  }
  try {
    return JSON.parse(result.stdout.trim())
  } catch (error) {
    throw new Error(`Invalid PowerShell JSON output: ${result.stdout.slice(0, 1000)} (${error instanceof Error ? error.message : String(error)})`)
  }
}

/**
 * Resolve shell folders used by NSIS SetShellVarContext current.
 * @param {WinEnv} env
 */
export function getShellFolders(env) {
  return psJson(env, SHELL_FOLDERS_PS, {})
}

/**
 * Read TargetPath for each shortcut path via WScript.Shell COM.
 * @param {WinEnv} env
 * @param {string[]} paths
 * @returns {Promise<Array<{ path: string, exists: boolean, targetPath: string }>>}
 */
export async function readShortcutTargets(env, paths) {
  const parsed = await psJson(env, SHORTCUTS_PS, { paths })
  return Array.isArray(parsed.items) ? parsed.items : parsed.items ? [parsed.items] : []
}

/**
 * Query a process's top-level window handle and title.
 * @param {WinEnv} env
 * @param {number} pid
 * @returns {Promise<{ running: boolean, mainWindowHandle: string, mainWindowTitle: string, responding: boolean }>}
 */
export function queryProcessWindow(env, pid) {
  return psJson(env, PROCESS_WINDOW_PS, { pid })
}

/**
 * Send WM_CLOSE to a process's main window via CloseMainWindow().
 * @param {WinEnv} env
 * @param {number} pid
 * @returns {Promise<{ sent: boolean }>}
 */
export function closeMainWindow(env, pid) {
  return psJson(env, CLOSE_WINDOW_PS, { pid })
}

/**
 * List processes whose executable path or command line references `rootDir`.
 * @param {WinEnv} env
 * @param {string} rootDir
 * @returns {Promise<Array<{ processId: number, name: string }>>}
 */
export async function listProcessesReferencing(env, rootDir) {
  const parsed = await psJson(env, PROCESSES_UNDER_ROOT_PS, { rootDir, selfPid: process.pid })
  return Array.isArray(parsed.items) ? parsed.items : parsed.items ? [parsed.items] : []
}

/**
 * Read Authenticode signature status strings for files.
 * @param {WinEnv} env
 * @param {string[]} paths
 * @returns {Promise<Array<{ path: string, status: string }>>}
 */
export async function readAuthenticodeStatuses(env, paths) {
  const parsed = await psJson(env, AUTHENTICODE_PS, { paths })
  return Array.isArray(parsed.items) ? parsed.items : parsed.items ? [parsed.items] : []
}

/**
 * @param {WinEnv} env
 * @param {string} keyPath
 */
export function regKeyExists(env, keyPath) {
  const result = runQuiet(env.regExe, ['query', keyPath], { timeoutMs: 30_000 })
  return result.status === 0
}

/**
 * @param {WinEnv} env
 * @param {string} keyPath
 * @param {string} name
 */
function regValue(env, keyPath, name) {
  const result = runQuiet(env.regExe, ['query', keyPath, '/v', name], { timeoutMs: 30_000 })
  return result.status === 0 ? parseRegValue(result.stdout, name) : null
}

/**
 * @param {WinEnv} env
 * @param {string} keyPath
 * @param {string} name
 */
export function regData(env, keyPath, name) {
  const value = regValue(env, keyPath, name)
  assert.ok(value, `Missing registry value ${keyPath}\\${name}`)
  return value.data
}

/**
 * @param {WinEnv} env
 * @param {string} keyPath
 * @param {string} name
 */
export function regDword(env, keyPath, name) {
  return parseRegDword(regData(env, keyPath, name))
}

/**
 * Best-effort registry key removal for post-failure runner hygiene (never used to satisfy assertions).
 * @param {WinEnv} env
 * @param {string} keyPath
 */
export function regDeleteTree(env, keyPath) {
  if (!regKeyExists(env, keyPath)) return false
  runQuiet(env.regExe, ['delete', keyPath, '/f'], { timeoutMs: 30_000 })
  return !regKeyExists(env, keyPath)
}

/**
 * Hold a file open without FILE_SHARE_DELETE on Windows (fails directory renames).
 * @param {string} filePath
 */
export function holdFileWithoutDeleteShare(filePath) {
  const koffi = /** @type {any} */ (require('koffi'))
  const kernel = koffi.load('kernel32.dll')
  const createFile = kernel.func('void * __stdcall CreateFileW(str16, uint32_t, uint32_t, void *, uint32_t, uint32_t, void *)')
  const closeHandle = kernel.func('int __stdcall CloseHandle(void *)')
  const handle = createFile(filePath, 0x80000000, 0x3, null, 3, 0x80, null)
  assert.ok(handle && handle !== -1n, `CreateFileW failed for lock fixture: ${filePath}`)
  return () => { closeHandle(handle) }
}

/**
 * Assert Windows executable Mandatory Integrity Label is >= Medium (read-only).
 * @param {string} filePath
 */
export function assertWinIntegrity(filePath) {
  if (process.platform !== 'win32') return
  require('./windows-integrity.cjs').assertExecutableIntegrity(filePath)
}
