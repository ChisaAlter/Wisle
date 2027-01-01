import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import assert from 'node:assert/strict'
import { atomicWriteFileSync } from '../../src/shared/fs-safe.js'

/**
 * @param {number} ms
 */
export function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/**
 * @param {string} filePath
 * @param {string} [algorithm]
 * @param {'hex' | 'base64'} [encoding]
 */
export function hashFile(filePath, algorithm = 'sha256', encoding = 'hex') {
  return crypto.createHash(algorithm).update(fs.readFileSync(filePath)).digest(encoding)
}

/**
 * @param {string} filePath
 * @param {string} [label]
 */
export function assertNonEmptyFile(filePath, label = filePath) {
  assert.ok(fs.existsSync(filePath), `Expected file to exist (${label}): ${filePath}`)
  const stat = fs.statSync(filePath)
  assert.ok(stat.isFile() && stat.size > 0, `Expected non-empty file (${label}): size=${stat.size}`)
  return stat
}

/**
 * @param {string} targetPath
 */
export function isDirectory(targetPath) {
  return fs.existsSync(targetPath) && fs.statSync(targetPath).isDirectory()
}

/**
 * @param {string} rootDir
 * @param {string} suffix
 */
export function listFilesBySuffix(rootDir, suffix) {
  if (!isDirectory(rootDir)) return []
  /** @type {string[]} */
  const found = []
  /** @type {string[]} */
  const stack = [rootDir]
  while (stack.length) {
    const current = stack.pop()
    if (!current) break
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) stack.push(full)
      else if (entry.name.toLowerCase().endsWith(suffix.toLowerCase())) found.push(full)
    }
  }
  return found
}

/**
 * Render a compact human-readable Markdown summary from the structured report.
 * @param {Record<string, any>} report
 */
function renderMarkdownReport(report) {
  const lines = [
    '# Windows Installer & Launcher Smoke Report',
    '',
    `- Result: **${report.ok ? 'PASS' : 'FAIL'}**`,
    `- Version: \`${report.version}\` (unsigned per formal Windows signing_policy)`,
    `- Commit: \`${report.commit}\`, event: \`${report.eventName}\`, runner: \`${report.runner}\``,
    `- Started: ${report.startedAt} / Finished: ${report.finishedAt || '(running)'}`,
    `- Distribution note: ${String(report.config.launcherDistribution)}`,
    '',
    '| Step | Result | Duration (s) |',
    '| --- | --- | --- |',
    ...report.steps.map((/** @type {Record<string, any>} */ step) => (
      `| ${step.name} | ${step.ok ? 'PASS' : 'FAIL'} | ${(step.durationMs / 1000).toFixed(1)} |`
    )),
    '',
  ]
  for (const step of report.steps) {
    lines.push(`## ${step.name}`, '')
    if (step.error) lines.push(`Error: \`${String(step.error).replaceAll('`', "'").slice(0, 600)}\``, '')
    lines.push('```json', JSON.stringify(step.details || {}, null, 2).slice(0, 12000), '```', '')
  }
  return `${lines.join('\n')}\n`
}

/**
 * @param {string} evidenceDir
 * @param {Record<string, any>} report
 */
export function writeReports(evidenceDir, report) {
  atomicWriteFileSync(path.join(evidenceDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`)
  atomicWriteFileSync(path.join(evidenceDir, 'report.md'), renderMarkdownReport(report))
}

/**
 * Execute one named report phase and checkpoint results to disk.
 * @param {Record<string, any>} report
 * @param {string} evidenceDir
 * @param {string} name
 * @param {() => Promise<Record<string, unknown>>} fn
 * @returns {Promise<Record<string, unknown>>}
 */
export async function runStep(report, evidenceDir, name, fn) {
  const started = Date.now()
  console.log(`\n=== [installer-smoke] START ${name} ===`)
  try {
    const details = (await fn()) || {}
    report.steps.push({ name, ok: true, durationMs: Date.now() - started, details })
    writeReports(evidenceDir, report)
    console.log(`=== [installer-smoke] PASS ${name} (${((Date.now() - started) / 1000).toFixed(1)}s) ===`)
    return details
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    report.steps.push({ name, ok: false, durationMs: Date.now() - started, error: message })
    writeReports(evidenceDir, report)
    console.error(`=== [installer-smoke] FAIL ${name}: ${message} ===`)
    throw error
  }
}

/**
 * Generic async polling until check() reports ok.
 * @template T
 * @param {string} description
 * @param {number} timeoutMs
 * @param {number} intervalMs
 * @param {() => Promise<{ ok: boolean, detail: T }>} check
 * @returns {Promise<T>}
 */
export async function pollUntil(description, timeoutMs, intervalMs, check) {
  const deadline = Date.now() + timeoutMs
  /** @type {T | undefined} */
  let lastDetail
  while (Date.now() < deadline) {
    const outcome = await check()
    if (outcome.ok) return outcome.detail
    lastDetail = outcome.detail
    await sleep(intervalMs)
  }
  throw new Error(`Timed out waiting for ${description}; last state: ${JSON.stringify(lastDetail ?? null).slice(0, 3000)}`)
}
