/** Source-checkout compilation and installed Windows helper resolution. */
import { constants } from 'node:fs'
import { access, chmod, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildNativeExecutable as compileExecutable, sourceNativePackage } from '@deepseek-ai/dsh-cua/native-build'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'

/** Architectures supported by the Windows helper payload. */
export type NativeArchitecture = 'arm64' | 'x64'

/** Package location, architecture and managed source-build lifetime. */
export interface NativeBuildSpec {
  packageRoot: string
  architecture: NativeArchitecture
  subprocess: Pick<SubprocessRuntime, 'spawn'>
  timeoutMs: number
  graceMs: number
  signal: AbortSignal
}

/**
 * Validate the native Windows runtime host.
 * @param platform Node host platform.
 * @param architecture Node process architecture.
 * @returns Supported Windows architecture.
 */
export function nativeHostArchitecture(platform: string, architecture: string): NativeArchitecture {
  if (platform !== 'win32' || (architecture !== 'arm64' && architecture !== 'x64'))
    throw new Error('The Windows Computer Use provider requires Windows on x64 or ARM64')
  return architecture
}

/**
 * Locate an installed package's helper, using Electron's unpacked payload when applicable.
 * @param packageRoot Directory containing the Windows provider manifest.
 * @param architecture Architecture of the process running the helper.
 * @returns Absolute payload path.
 */
export function nativeExecutablePath(packageRoot: string, architecture: NativeArchitecture): string {
  // TODO: Installed-package paths are placeholders until the Windows package layout is finalized.
  const root = packageRoot.replace(/([\\/])app\.asar(?=[\\/])/u, '$1app.asar.unpacked')
  return join(root, 'native', 'bin', `win-${architecture}`, 'dsh-cua-windows.exe')
}

async function checkedExecutable(executable: string, signal: AbortSignal): Promise<string> {
  // Windows archives and net48 builds omit POSIX execute bits; WSL stages an executable copy before launch.
  await access(executable, constants.R_OK)
  signal.throwIfAborted()
  return executable
}

const FILESYSTEM_SYSCALLS = new Set(['access', 'chmod', 'lstat', 'mkdir', 'open', 'stat'])

function isDotnetSpawnNotFound(error: unknown): boolean {
  let current: unknown = error
  for (let depth = 0; depth < 5 && current !== null && typeof current === 'object'; depth++) {
    const record = current as { code?: unknown; syscall?: unknown; path?: unknown; message?: unknown; cause?: unknown }
    if (record.code === 'SUBPROCESS_SPAWN_NOT_FOUND' || record.code === 'SUBPROCESS_EXECUTABLE_NOT_FOUND') return true
    if (record.code === 'ENOENT') {
      const syscall = typeof record.syscall === 'string' ? record.syscall : undefined
      if (syscall !== undefined && FILESYSTEM_SYSCALLS.has(syscall)) return false
      const errPath = typeof record.path === 'string' ? record.path : undefined
      const message = typeof record.message === 'string' ? record.message : ''
      if (syscall === undefined || /^spawn\b/iu.test(syscall) || errPath === 'dotnet' || /\bdotnet\b/iu.test(message)) {
        return true
      }
    }
    current = record.cause
  }
  return false
}

async function resolveBuiltExecutable(directory: string, signal: AbortSignal): Promise<string> {
  const executable = await checkedExecutable(join(directory, 'dsh-cua-windows.exe'), signal)
  // In WSL, the Linux guest checks the execute bit before handing execution to Windows.
  await chmod(executable, 0o755)
  signal.throwIfAborted()
  return executable
}

/**
 * Publish the source helper with dotnet from PATH under the shared compiler lock.
 * When `dotnet` is unavailable (`ENOENT`), falls back to an existing prebuilt executable
 * for the requested architecture or throws a clear diagnostic.
 * @param spec Checkout, target architecture and managed process limits.
 * @returns Published or prebuilt executable; build or output validation failures reject.
 */
export async function buildNativeExecutable(spec: NativeBuildSpec): Promise<string> {
  const nativeRoot = join(spec.packageRoot, 'native')
  const runtime = `win-${spec.architecture}`
  const directory = join(nativeRoot, 'bin', runtime)
  // NuGet and MSBuild leave scratch files behind even when publish succeeds.
  const scratch = await mkdtemp(join(tmpdir(), 'dsh-cua-dotnet-'))
  let compileCompleted = false
  try {
    return await compileExecutable({
      ...spec,
      env: { TEMP: scratch, TMP: scratch, TMPDIR: scratch, MSBUILDDISABLENODEREUSE: '1' },
      lockPath: join(nativeRoot, '.build', 'compiler'),
      argv: ['dotnet', 'publish', join(nativeRoot, 'entry', 'CuaWindows.csproj'),
        '--configuration', 'Release', '--runtime', runtime, '--self-contained', 'true',
        '--output', directory, '-p:EnableWindowsTargeting=true'],
      resolveExecutable: () => {
        compileCompleted = true
        return resolveBuiltExecutable(directory, spec.signal)
      },
    })
  } catch (error) {
    if (compileCompleted || spec.signal.aborted || !isDotnetSpawnNotFound(error)) throw error
    try {
      return await resolveBuiltExecutable(directory, spec.signal)
    } catch (fallbackError) {
      if (spec.signal.aborted) throw fallbackError
      const expected = join(directory, 'dsh-cua-windows.exe')
      throw new Error(
        `未找到 .NET 10 SDK（dotnet 不在 PATH 中），且未找到预构建的 Windows Computer Use 辅助程序（${expected}）。请安装 .NET 10 SDK 后重试，或提供预构建的 dsh-cua-windows.exe。`
        + ` / .NET 10 SDK ("dotnet") was not found on PATH and no prebuilt helper exists at ${expected}. Install .NET 10 SDK or provide the prebuilt dsh-cua-windows.exe.`,
        { cause: error },
      )
    }
  } finally {
    await rm(scratch, { recursive: true, force: true, maxRetries: 5 })
  }
}

/**
 * Build source helpers on activation; installed packages only resolve their payload.
 * @param spec Package location, architecture and cancellation/deadline limits.
 * @returns Existing executable after preparation; source builds fall back to a prebuilt
 *   helper for the same architecture only when `dotnet` is missing (`ENOENT`).
 */
export async function prepareNativeExecutable(spec: NativeBuildSpec): Promise<string> {
  spec.signal.throwIfAborted()
  if (await sourceNativePackage(spec.packageRoot, 'packages/computer-use/cua-windows')) return buildNativeExecutable(spec)
  return checkedExecutable(nativeExecutablePath(spec.packageRoot, spec.architecture), spec.signal)
}
