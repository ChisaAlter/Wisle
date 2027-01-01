import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { nsisUninstallRegistryId } = /** @type {{ nsisUninstallRegistryId: (appId: string) => string }} */ (
  require('../../src/shared/product-identity.js')
)

/**
 * @typedef {{ url: string, sha512: string, size: number | null }} LatestYmlFile
 * @typedef {{ version: string, path: string, sha512: string, size: number | null, files: LatestYmlFile[] }} LatestYmlData
 * @typedef {{ type: string, data: string } | null} RegValueResult
 */


/**
 * Read the PE IMAGE_DIRECTORY_ENTRY_SECURITY certificate-table entry (offset + size)
 * directly from a Windows PE binary. Unsigned binaries carry 0/0.
 * @param {string} filePath
 */
export function hasPeAuthenticodeCertificate(filePath) {
  const fd = fs.openSync(filePath, 'r')
  let buf
  try {
    const probe = Buffer.alloc(65536)
    const read = fs.readSync(fd, probe, 0, probe.length, 0)
    buf = probe.subarray(0, read)
  } finally {
    fs.closeSync(fd)
  }
  if (buf.length < 512 || buf.readUInt16LE(0) !== 0x5a4d) throw new Error(`Not a PE (MZ) binary: ${filePath}`)
  const peOffset = buf.readUInt32LE(0x3c)
  if (peOffset + 264 > buf.length || buf.toString('ascii', peOffset, peOffset + 4) !== 'PE\0\0') {
    throw new Error(`Invalid PE header: ${filePath}`)
  }
  const magic = buf.readUInt16LE(peOffset + 24)
  const dataDirectoryOffset = peOffset + 24 + (magic === 0x20b ? 112 : 96)
  if (magic !== 0x20b && magic !== 0x10b) throw new Error(`Unsupported PE optional header magic: 0x${magic.toString(16)}`)
  const securityOffset = dataDirectoryOffset + 4 * 8
  const certificateOffset = buf.readUInt32LE(securityOffset)
  const certificateSize = buf.readUInt32LE(securityOffset + 4)
  return {
    hasCertificate: certificateOffset !== 0 && certificateSize !== 0,
    certificateOffset,
    certificateSize,
  }
}

/**
 * Compute the HKCU NSIS install-record and uninstall keys for an appId.
 * @param {string} appId
 */
export function nsisRegistryKeys(appId) {
  const appGuid = nsisUninstallRegistryId(appId)
  return {
    appGuid,
    installKey: `HKCU\\Software\\${appGuid}`,
    uninstallKey: `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${appGuid}`,
  }
}

/**
 * Normalize a Windows path for case-insensitive comparison without trailing slashes.
 * @param {string} value
 */
export function normalizeWindowsPath(value) {
  return path.win32.normalize(String(value).trim().replaceAll('/', '\\')).replace(/\\+$/, '').toLowerCase()
}

/**
 * @param {string} left
 * @param {string} right
 */
export function sameWindowsPath(left, right) {
  return Boolean(left) && Boolean(right) && normalizeWindowsPath(left) === normalizeWindowsPath(right)
}

/**
 * Parse one named value line from `reg query <key> /v <name>` output.
 * @param {string} output
 * @param {string} valueName
 * @returns {RegValueResult}
 */
export function parseRegValue(output, valueName) {
  const escaped = String(valueName).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const pattern = new RegExp(`^\\s*${escaped}\\s+(REG_[A-Z_]+)\\s+(.*?)\\s*$`, 'im')
  const match = String(output || '').match(pattern)
  return match ? { type: match[1], data: match[2] } : null
}

/**
 * Parse a `reg.exe` REG_DWORD value (`0x00000001`) into a number.
 * @param {string} raw
 */
export function parseRegDword(raw) {
  const text = String(raw || '').trim()
  if (!/^0x[0-9a-f]+$/i.test(text)) throw new Error(`Invalid REG_DWORD value: ${raw}`)
  const value = Number.parseInt(text.slice(2), 16)
  if (!Number.isSafeInteger(value)) throw new Error(`REG_DWORD out of range: ${raw}`)
  return value
}

/**
 * Split a Windows command line such as an uninstaller string into exe path and argv.
 * @param {string} commandLine
 * @returns {{ file: string, args: string[] }}
 */
export function parseUninstallCommand(commandLine) {
  const text = String(commandLine || '').trim()
  if (!text) throw new Error('Empty uninstall command line')
  let file = ''
  let rest = ''
  if (text.startsWith('"')) {
    const end = text.indexOf('"', 1)
    if (end < 0) throw new Error(`Unterminated quoted uninstaller path: ${text}`)
    file = text.slice(1, end)
    rest = text.slice(end + 1).trim()
  } else {
    const match = text.match(/^(\S+)\s*([\s\S]*)$/)
    if (!match) throw new Error(`Unparseable uninstall command line: ${text}`)
    file = match[1]
    rest = match[2].trim()
  }
  const args = Array.from(rest.matchAll(/"([^"]*)"|(\S+)/g)).map(m => (m[1] !== undefined ? m[1] : m[2]))
  return { file, args }
}

/**
 * Unquote a simple YAML scalar produced by js-yaml.
 * @param {string} raw
 */
function unquoteYamlScalar(raw) {
  const text = String(raw || '').trim()
  if (text.startsWith("'") && text.endsWith("'") && text.length >= 2) {
    return text.slice(1, -1).replaceAll("''", "'")
  }
  if (text.startsWith('"') && text.endsWith('"') && text.length >= 2) {
    return text.slice(1, -1).replaceAll('\\"', '"')
  }
  const comment = text.search(/\s+#/)
  return (comment >= 0 ? text.slice(0, comment) : text).trim()
}

/**
 * @param {string} template
 * @param {string} version
 * @param {string} [ext]
 */
export function expandArtifactName(template, version, ext = 'exe') {
  return String(template).replaceAll('${version}', version).replaceAll('${ext}', ext)
}

/**
 * Extract a top-level scalar from simple YAML without external dependencies.
 * @param {string} text
 * @param {string} key
 */
export function extractYamlTopLevelScalar(text, key) {
  for (const line of String(text).split(/\r?\n/)) {
    if (!line || /^\s/.test(line) || line.trimStart().startsWith('#')) continue
    const match = line.match(/^([A-Za-z][\w-]*):\s*(.*)$/)
    if (match && match[1] === key) return unquoteYamlScalar(match[2])
  }
  return null
}

/**
 * Extract a direct child scalar of a top-level YAML mapping section.
 * @param {string} text
 * @param {string} section
 * @param {string} key
 */
export function extractYamlSectionScalar(text, section, key) {
  let inside = false
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.trim() || /^\s*#/.test(line)) continue
    if (!/^\s/.test(line)) {
      if (inside) return null
      inside = new RegExp(`^${section}:\\s*(?:#.*)?$`).test(line)
      continue
    }
    if (!inside) continue
    const match = line.match(/^\s{2}([A-Za-z][\w-]*):\s*(.*)$/)
    if (match && match[1] === key) return unquoteYamlScalar(match[2])
  }
  return null
}

/**
 * @param {LatestYmlFile} entry
 * @param {string} key
 * @param {string} rawValue
 */
function assignLatestFileField(entry, key, rawValue) {
  const value = unquoteYamlScalar(rawValue)
  if (key === 'url') entry.url = value
  else if (key === 'sha512') entry.sha512 = value
  else if (key === 'size') entry.size = value ? Number(value) : null
}

/**
 * @param {LatestYmlData} result
 * @param {string} line
 * @returns {boolean} true when the line opens the `files:` sequence
 */
function parseLatestTopLine(result, line) {
  const top = line.match(/^([A-Za-z][\w-]*):\s*(.*)$/)
  if (!top) return false
  const [, key, rawValue] = top
  const value = unquoteYamlScalar(rawValue)
  if (key === 'version') result.version = value
  else if (key === 'path') result.path = value
  else if (key === 'sha512') result.sha512 = value
  else if (key === 'size') result.size = value ? Number(value) : null
  return key === 'files' && !rawValue.trim()
}

/**
 * @param {LatestYmlData} result
 * @param {string} line
 * @param {LatestYmlFile | null} currentFile
 * @returns {LatestYmlFile | null}
 */
function parseLatestFileLine(result, line, currentFile) {
  const item = line.match(/^\s+-\s+([A-Za-z][\w-]*):\s*(.*)$/)
  if (item) {
    const entry = { url: '', sha512: '', size: null }
    result.files.push(entry)
    assignLatestFileField(entry, item[1], item[2])
    return entry
  }
  const field = line.match(/^\s+([A-Za-z][\w-]*):\s*(.*)$/)
  if (field && currentFile) assignLatestFileField(currentFile, field[1], field[2])
  return currentFile
}

/**
 * Parse the subset of electron-builder `latest.yml` needed for integrity verification.
 * @param {string} text
 * @returns {LatestYmlData}
 */
export function parseLatestYml(text) {
  /** @type {LatestYmlData} */
  const result = { version: '', path: '', sha512: '', size: null, files: [] }
  /** @type {LatestYmlFile | null} */
  let currentFile = null
  let inFiles = false
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.trim() || /^\s*#/.test(line)) continue
    if (!/^\s/.test(line)) {
      inFiles = parseLatestTopLine(result, line)
      continue
    }
    if (inFiles) currentFile = parseLatestFileLine(result, line, currentFile)
  }
  return result
}

/**
 * Assert latest.yml metadata matches the exact built installer bytes and version.
 * @param {LatestYmlData} actual
 * @param {{ version: string, artifactName: string, sha512: string, size: number }} expected
 */
export function assertLatestYmlMatches(actual, expected) {
  /** @type {string[]} */
  const problems = []
  if (actual.version !== expected.version) problems.push(`version=${actual.version} expected=${expected.version}`)
  if (actual.path !== expected.artifactName) problems.push(`path=${actual.path} expected=${expected.artifactName}`)
  if (actual.sha512 !== expected.sha512) problems.push('top-level sha512 mismatch')
  if (actual.size !== null && actual.size !== expected.size) problems.push(`size=${actual.size} expected=${expected.size}`)
  const matchedEntry = actual.files.some(entry => (
    entry.url === expected.artifactName && entry.sha512 === expected.sha512 && entry.size === expected.size
  ))
  if (!matchedEntry) problems.push('files[] entry missing exact url/sha512/size match')
  if (problems.length) {
    throw new Error(`latest.yml verification failed for ${expected.artifactName}: ${problems.join('; ')}`)
  }
}

/**
 * Build NSIS silent per-user install argv with `/D=` strictly last and never quoted as a whole.
 * @param {string} installDir
 */
export function buildSilentInstallArgs(installDir) {
  if (!installDir || /[\0\r\n"]/.test(installDir) || !/^[A-Za-z]:\\/.test(installDir)) {
    throw new Error(`Install directory must be an absolute Windows path: ${installDir}`)
  }
  return ['/S', '/currentuser', `/D=${installDir}`]
}

/**
 * Parse TAP summary counts emitted by `node --test --test-reporter=tap`.
 * @param {string} output
 */
export function parseTapSummary(output) {
  /** @param {string} label */
  const readCount = (label) => {
    const match = String(output).match(new RegExp(`^(?:#|ℹ)\\s+${label}\\s+(\\d+)\\s*$`, 'm'))
    return match ? Number(match[1]) : -1
  }
  return {
    tests: readCount('tests'),
    pass: readCount('pass'),
    fail: readCount('fail'),
    skipped: readCount('skipped'),
  }
}

/**
 * Assert a TAP run executed fully with zero failures and zero skips.
 * @param {{ tests: number, pass: number, fail: number, skipped: number }} summary
 * @param {number} minExpectedPass
 */
export function assertFullTapPass(summary, minExpectedPass) {
  const problems = []
  if (summary.fail !== 0) problems.push(`fail=${summary.fail}`)
  if (summary.skipped !== 0) problems.push(`skipped=${summary.skipped}`)
  if (summary.tests !== summary.pass) problems.push(`tests=${summary.tests} pass=${summary.pass}`)
  if (summary.pass < minExpectedPass) problems.push(`pass=${summary.pass} expected>=${minExpectedPass}`)
  if (problems.length) throw new Error(`TAP execution incomplete or failed: ${problems.join('; ')}`)
}

/**
 * @param {string} root
 * @param {string} target
 */
function isInsideDirectory(root, target) {
  const relative = path.relative(root, target)
  return Boolean(relative) && !relative.startsWith('..') && !path.isAbsolute(relative)
}

/**
 * @param {string} runtimeReal
 * @param {{ path?: unknown }} link
 * @returns {string | null}
 */
function inspectOneRuntimeLink(runtimeReal, link) {
  if (!link || typeof link.path !== 'string' || !link.path) return 'manifest link missing relative path'
  const from = path.resolve(runtimeReal, link.path)
  if (!isInsideDirectory(runtimeReal, from)) return `link path escapes runtime root: ${link.path}`
  const info = fs.lstatSync(from, { throwIfNoEntry: false })
  if (!info) return `runtime link missing: ${link.path}`
  if (!info.isSymbolicLink()) return `runtime link is not a junction/symlink: ${link.path}`
  let resolved = ''
  try {
    resolved = fs.realpathSync(from)
  } catch (error) {
    return `runtime link target unresolved (${link.path}): ${error instanceof Error ? error.message : String(error)}`
  }
  if (!isInsideDirectory(runtimeReal, resolved)) {
    return `runtime link target escapes installed runtime root: ${link.path} -> ${resolved}`
  }
  return null
}

/**
 * Verify every runtime dependency link in `.dsh-runtime-links.json` is a live junction/symlink
 * resolving inside the final (non-staging) installed runtime directory.
 * @param {string} runtimeRoot
 */
export function inspectRuntimeLinks(runtimeRoot) {
  const manifestPath = path.join(runtimeRoot, '.dsh-runtime-links.json')
  if (!fs.existsSync(manifestPath)) return { count: 0, errors: [`missing ${manifestPath}`] }
  /** @type {{ version?: unknown, links?: Array<{ path?: unknown }> }} */
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  if (manifest.version !== 1 || !Array.isArray(manifest.links)) {
    return { count: 0, errors: [`invalid runtime link manifest: ${manifestPath}`] }
  }
  const runtimeReal = fs.realpathSync(runtimeRoot)
  const errors = []
  for (const link of manifest.links) {
    const problem = inspectOneRuntimeLink(runtimeReal, link)
    if (problem) errors.push(problem)
  }
  return { count: manifest.links.length, errors }
}

/**
 * Compute unexpected sibling entries left beside an install directory by NSIS transactions.
 * @param {string[]} parentEntries
 * @param {string} installDir
 * @param {boolean} expectInstalled
 */
export function unexpectedParentEntries(parentEntries, installDir, expectInstalled) {
  const baseName = path.win32.basename(installDir)
  return parentEntries.filter(name => (expectInstalled ? name !== baseName : true))
}

/**
 * Check slim launcher `logs/main.log` progress markers and fatal markers.
 * @param {string} logText
 */
export function inspectLauncherMainLog(logText) {
  const text = String(logText || '')
  const problems = []
  if (!text.includes('launcher-prepared')) problems.push('missing launcher-prepared log marker')
  if (!text.includes('gate-done')) problems.push('missing gate-done log marker')
  if (text.includes('uncaughtException:')) problems.push('launcher logged uncaughtException')
  if (text.includes('whenReady chain failed:')) problems.push('launcher logged whenReady chain failed')
  return { ok: problems.length === 0, problems }
}
