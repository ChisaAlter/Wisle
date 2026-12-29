const path = require('path')
const fsPromises = require('fs/promises')

const originalWriteFile = fsPromises.writeFile
const retryableCodes = new Set(['EBUSY', 'EACCES', 'EPERM', 'UNKNOWN'])

fsPromises.writeFile = async (...args) => {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await originalWriteFile(...args)
    } catch (error) {
      if (!retryableCodes.has(error?.code) || attempt >= 7) {
        throw error
      }
      await new Promise(resolve => setTimeout(resolve, 500 * (attempt + 1)))
    }
  }
}

const SKIP_FRESHNESS_FLAG = '--skip-freshness'

/**
 * Determine whether packaging targets the desktop bundle (requires fresh Harness client outputs).
 * Launcher-only builds (`-c electron-builder.launcher.yml`) and explicit `--skip-freshness` skip it.
 * @param {string[]} argv
 * @returns {boolean}
 */
function shouldCheckHarnessFreshness(argv) {
  if (argv.includes(SKIP_FRESHNESS_FLAG)) return false
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '-c' || arg === '--config') {
      if (String(argv[i + 1] || '').includes('launcher')) return false
    } else if (/^--config=.*launcher/.test(arg)) {
      return false
    }
  }
  return true
}

/**
 * Strip wrapper-only flags before forwarding argv to electron-builder CLI.
 * @param {string[]} argv
 * @returns {string[]}
 */
function stripGuardFlags(argv) {
  return argv.filter((arg) => arg !== SKIP_FRESHNESS_FLAG)
}

async function run() {
  const projectDir = path.resolve(__dirname, '..')
  const cliArgs = process.argv.slice(2)
  if (shouldCheckHarnessFreshness(cliArgs)) {
    const { assertHarnessClientFreshness } = await import('./check-harness-client-freshness.mjs')
    await assertHarnessClientFreshness(projectDir)
  }
  const forwardedArgs = stripGuardFlags(cliArgs)
  process.argv = [process.argv[0], process.argv[1], ...forwardedArgs]
  const {
    resolveBuilderOutputDir,
    ensureMediumIntegrityDir,
  } = require('./lib/windows-integrity.cjs')
  const outputDir = resolveBuilderOutputDir(forwardedArgs, projectDir)
  ensureMediumIntegrityDir(outputDir, {
    forbiddenRoots: [projectDir, path.join(projectDir, 'build')],
  })
  await (await import('./prepare-whale-ui.mjs')).prepareWhaleUi()
  await (await import('./prepare-launcher-ui.mjs')).prepareLauncherUi()
  require('./prepare-preview-guest-preload.cjs').preparePreviewGuestPreload()
  if (process.platform === 'win32') {
    // The official NSIS decoder uses BCJ; 7za handles the complete staged directory.
    process.env.ELECTRON_BUILDER_7Z_FILTER = 'BCJ'
    await require('./windows-directory-installer.cjs').installWindowsDirectoryInstaller()
  }
  require('electron-builder/cli.js')
}

module.exports = {
  SKIP_FRESHNESS_FLAG,
  shouldCheckHarnessFreshness,
  stripGuardFlags,
}

if (require.main === module) {
  run().catch(error => { console.error(error); process.exitCode = 1 })
}
