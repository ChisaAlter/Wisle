// dsh-usage-panel · OPTIONAL Magpie gateway usage ledger (host half).
//
// Why this exists: the panel's own accounting can only see session logs that
// are still on disk. Magpie (the local LLM gateway in front of every agent)
// keeps its own append-only usage ledger, which covers requests whose session
// logs were rotated away or pruned. Users compare 设置 → 用量统计 with
// `magpie usage`, so when that file exists we fold its rows (agent === 'dsh',
// displayed by the CLI as "DeepSeek Harness") for the top-level token numbers.
//
// Contract:
//  - `in` is UNCACHED input in both ledgers, so the headline total is `in + out`
//    on both sides. `cache_read` / `cache_write` stay separate buckets and are
//    never added into a total (see shared/usage.ts totalsFrom).
//  - The model key is the row's requested route (`req`), NOT the served model
//    (`model`): DSH logs `codex/gpt-6.1-sol`, and the panel's cost/price maps
//    are keyed the same way. Provider attribution is completed by the caller
//    from the log-derived model→provider map (usually `magpie`); this module
//    only records the gateway's upstream provider as a fallback.
//  - Day keys are UTC, like every other day bucket in this plugin. Magpie's own
//    CLI buckets by LOCAL day, so a per-day figure can differ by the timezone
//    offset while the all-time figures match exactly.
//  - Sessions / projects / per-session ranking / cost buckets stay log-derived
//    (a gateway row carries no session identity and no billing phase).
//  - Absent / unreadable / empty file → null, and the caller falls back to the
//    deduped session-log numbers without any special-casing.
//  - The fold is cached by file mtime + size: the ledger is append-only and
//    grows on every request, so a rescan re-reads it only when it changed.
import { open, stat, type FileHandle } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Buckets } from '../shared/contract.ts'
import { dayKeyUTC, emptyBuckets } from '../shared/usage.ts'

/** Magpie's agent tag for DeepSeek Harness (`magpie usage` shows "DeepSeek Harness"). */
export const MAGPIE_AGENT = 'dsh'

/** Environment override; useful for tests and non-default installs. */
export const MAGPIE_USAGE_FILE_ENV = 'MAGPIE_USAGE_FILE'

export interface MagpieRow {
  /** Row instant (epoch ms); null when `t` is missing/unparseable. */
  at: number | null
  /**
   * Model id in the PANEL's vocabulary: the gateway's requested route (`req`,
   * e.g. `codex/gpt-6.1-sol`), which is exactly the model id DSH writes into
   * its session logs. The served id (`model`, e.g. `gpt-6.1-sol`) is NOT a
   * panel key — keying on it would break the cost/price join.
   */
  model: string
  /** Gateway's UPSTREAM provider for the route (`codex`, `clinepass`, …). */
  provider: string
  buckets: Buckets
}

/** Folded ledger of one usage file. */
export interface MagpieSource {
  file: string
  /** Folded calls (rows with agent === 'dsh'). */
  calls: number
  totals: Buckets
  /** Panel model id (`req`) → buckets. */
  byModel: Record<string, Buckets>
  /**
   * Panel model id → the gateway's upstream provider (last row wins). This is
   * only a FALLBACK for provider attribution: the caller prefers the
   * log-derived model→provider map (usually `magpie`), because that is the
   * route the panel's prices are scoped to (`magpie/<model>`). Reusing the
   * upstream id where the logs know the model would leave every cost row
   * unpriced.
   */
  upstreamProviders: Record<string, string>
  /** UTC day key → model → buckets (same shape as the log-derived map). */
  byDay: Record<string, Record<string, Buckets>>
  from: number | null
  to: number | null
}

/** `<MAGPIE_USAGE_FILE>` or `~/.config/magpie/usage.jsonl`. */
export function resolveMagpieUsageFile(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  const explicit = env[MAGPIE_USAGE_FILE_ENV]
  if (typeof explicit === 'string' && explicit.trim() !== '') return explicit.trim()
  return join(home, '.config', 'magpie', 'usage.jsonl')
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function text(value: unknown, fallback: string): string {
  return typeof value === 'string' && value !== '' ? value : fallback
}

/**
 * Parse one JSONL row. Returns null for anything that is not a usage row of
 * this harness (bad JSON, other agents, partial trailing lines of a live
 * ledger) — the caller skips it.
 */
export function parseMagpieRow(line: string): MagpieRow | null {
  if (line.trim() === '') return null
  let raw: unknown
  try {
    raw = JSON.parse(line)
  } catch {
    return null
  }
  if (raw === null || typeof raw !== 'object') return null
  const row = raw as Record<string, unknown>
  if (row.agent !== MAGPIE_AGENT) return null
  const at = typeof row.t === 'string' ? Date.parse(row.t) : Number.NaN
  return {
    at: Number.isFinite(at) ? at : null,
    // `req` is the composite route the harness also logs as its model id
    // (`codex/gpt-6.1-sol`, `clinepass/cline-pass/deepseek-v4.1-flash-1017`).
    // `model` (the served id) is a different vocabulary and must not become a
    // panel key; it is only the fallback for rows without `req`.
    model: text(row.req, text(row.model, 'unknown')),
    provider: text(row.provider, 'unknown'),
    buckets: {
      input: count(row.in),
      output: count(row.out),
      cacheRead: count(row.cache_read),
      cacheWrite: count(row.cache_write),
    },
  }
}

function addInto(target: Record<string, Buckets>, key: string, b: Buckets): void {
  const cur = target[key]
  if (cur === undefined) {
    target[key] = { ...b }
    return
  }
  cur.input += b.input
  cur.output += b.output
  cur.cacheRead += b.cacheRead
  cur.cacheWrite += b.cacheWrite
}

/** Incremental folder: one ledger row at a time, no buffered line array. */
export interface MagpieFolder {
  push(line: string): void
  result(): MagpieSource
}

/** Start an incremental fold of one file's lines. */
export function createMagpieFolder(file = ''): MagpieFolder {
  const source: MagpieSource = {
    file,
    calls: 0,
    totals: emptyBuckets(),
    byModel: {},
    upstreamProviders: {},
    byDay: {},
    from: null,
    to: null,
  }
  return {
    push(line: string): void {
      const row = parseMagpieRow(line)
      if (row === null) return
      source.calls += 1
      const b = row.buckets
      source.totals.input += b.input
      source.totals.output += b.output
      source.totals.cacheRead += b.cacheRead
      source.totals.cacheWrite += b.cacheWrite
      addInto(source.byModel, row.model, b)
      source.upstreamProviders[row.model] = row.provider
      if (row.at === null) return
      if (source.from === null || row.at < source.from) source.from = row.at
      if (source.to === null || row.at > source.to) source.to = row.at
      const day = dayKeyUTC(row.at)
      const dayMap = source.byDay[day] ?? (source.byDay[day] = {})
      addInto(dayMap, row.model, b)
    },
    result(): MagpieSource {
      return source
    },
  }
}

/** Fold raw JSONL lines (pure; unparseable / foreign-agent lines are skipped). */
export function foldMagpieLines(lines: Iterable<string>, file = ''): MagpieSource {
  const folder = createMagpieFolder(file)
  for (const line of lines) folder.push(line)
  return folder.result()
}

const CHUNK_BYTES = 64 * 1024
const HEAD_FINGERPRINT_BYTES = 512
const TAIL_FINGERPRINT_BYTES = 256

interface CachedFold {
  file: string
  mtimeMs: number
  size: number
  ino: number
  /** Byte offset immediately after the last committed `\n`. */
  offset: number
  head: Buffer
  /** Bytes immediately preceding `offset` (`[tailStart .. offset)`), empty when `offset === 0`. */
  tail: Buffer
  tailStart: number
  folder: MagpieFolder
  value: MagpieSource | null
}

let cachedFold: CachedFold | null = null

/** Drop the incremental file-offset + mtime cache (tests switch files in the same process). */
export function resetMagpieCache(): void {
  cachedFold = null
}

function cloneMagpieSource(source: MagpieSource): MagpieSource {
  const byModel: Record<string, Buckets> = {}
  for (const [model, buckets] of Object.entries(source.byModel)) {
    byModel[model] = { ...buckets }
  }
  const byDay: Record<string, Record<string, Buckets>> = {}
  for (const [day, models] of Object.entries(source.byDay)) {
    const dayCopy: Record<string, Buckets> = {}
    for (const [model, buckets] of Object.entries(models)) {
      dayCopy[model] = { ...buckets }
    }
    byDay[day] = dayCopy
  }
  return {
    file: source.file,
    calls: source.calls,
    totals: { ...source.totals },
    byModel,
    upstreamProviders: { ...source.upstreamProviders },
    byDay,
    from: source.from,
    to: source.to,
  }
}

function applyRowToSource(source: MagpieSource, row: MagpieRow): void {
  source.calls += 1
  const b = row.buckets
  source.totals.input += b.input
  source.totals.output += b.output
  source.totals.cacheRead += b.cacheRead
  source.totals.cacheWrite += b.cacheWrite
  addInto(source.byModel, row.model, b)
  source.upstreamProviders[row.model] = row.provider
  if (row.at === null) return
  if (source.from === null || row.at < source.from) source.from = row.at
  if (source.to === null || row.at > source.to) source.to = row.at
  const day = dayKeyUTC(row.at)
  const dayMap = source.byDay[day] ?? (source.byDay[day] = {})
  addInto(dayMap, row.model, b)
}

async function readExactSlice(fh: FileHandle, position: number, length: number): Promise<Buffer> {
  if (length <= 0) return Buffer.alloc(0)
  const buf = Buffer.allocUnsafe(length)
  let filled = 0
  while (filled < length) {
    const { bytesRead } = await fh.read(buf, filled, length - filled, position + filled)
    if (bytesRead === 0) break
    filled += bytesRead
  }
  return filled === length ? buf : buf.subarray(0, filled)
}

async function matchesCommittedPrefix(fh: FileHandle, size: number, prev: CachedFold): Promise<boolean> {
  if (prev.offset === 0 || size < prev.offset) return false
  if (prev.ino > 0 && prev.head.length === 0) return false
  if (prev.head.length > 0) {
    const currentHead = await readExactSlice(fh, 0, prev.head.length)
    if (!currentHead.equals(prev.head)) return false
  }
  if (prev.tail.length > 0) {
    const currentTail = await readExactSlice(fh, prev.tailStart, prev.tail.length)
    if (!currentTail.equals(prev.tail)) return false
  }
  return true
}

function stripTrailingCr(buf: Buffer): Buffer {
  return buf.length > 0 && buf[buf.length - 1] === 0x0d ? buf.subarray(0, buf.length - 1) : buf
}

/**
 * Fold complete `\n`-terminated lines starting at `startOffset` into `folder`.
 * Unterminated trailing bytes are returned separately so live writers finishing
 * a partial JSONL line later resume cleanly from the last newline boundary.
 */
async function readFoldRange(
  fh: FileHandle,
  startOffset: number,
  folder: MagpieFolder,
): Promise<{ committedOffset: number; tailRemainder: Buffer; prefix: Buffer }> {
  const chunk = Buffer.allocUnsafe(CHUNK_BYTES)
  let pos = startOffset
  let committedOffset = startOffset
  let remainder = Buffer.alloc(0)
  const prefixChunks: Buffer[] = []
  let prefixBytes = 0

  while (true) {
    const { bytesRead } = await fh.read(chunk, 0, CHUNK_BYTES, pos)
    if (bytesRead === 0) break
    const slice = chunk.subarray(0, bytesRead)
    if (startOffset === 0 && prefixBytes < HEAD_FINGERPRINT_BYTES) {
      const take = slice.subarray(0, Math.min(bytesRead, HEAD_FINGERPRINT_BYTES - prefixBytes))
      prefixChunks.push(Buffer.from(take))
      prefixBytes += take.length
    }

    let lineStart = 0
    while (lineStart < bytesRead) {
      const nl = slice.indexOf(0x0a, lineStart)
      if (nl < 0) break
      const seg = slice.subarray(lineStart, nl)
      const rawLine = remainder.length > 0 ? Buffer.concat([remainder, seg]) : seg
      remainder = Buffer.alloc(0)
      folder.push(stripTrailingCr(rawLine).toString('utf8'))
      committedOffset = pos + nl + 1
      lineStart = nl + 1
    }

    if (lineStart < bytesRead) {
      const trailing = slice.subarray(lineStart)
      remainder = remainder.length > 0 ? Buffer.concat([remainder, trailing]) : Buffer.from(trailing)
    }
    pos += bytesRead
  }

  const prefix = prefixChunks.length > 0 ? Buffer.concat(prefixChunks) : Buffer.alloc(0)
  return { committedOffset, tailRemainder: remainder, prefix }
}

/**
 * Load and fold the ledger incrementally using committed byte offsets +
 * mtime/size/prefix validation, or return null when unusable.
 * Never throws: every failure degrades to the log-derived path.
 */
export async function loadMagpieSource(
  file: string = resolveMagpieUsageFile(),
  warn?: (message: string) => void,
): Promise<MagpieSource | null> {
  let mtimeMs = 0
  let size = 0
  let ino = 0
  try {
    const info = await stat(file)
    if (!info.isFile()) return null
    mtimeMs = info.mtimeMs
    size = info.size
    ino = info.ino
  } catch {
    // ENOENT / EACCES / anything: no usable ledger, fall back silently.
    if (cachedFold?.file === file) cachedFold = null
    return null
  }
  if (
    cachedFold !== null &&
    cachedFold.file === file &&
    cachedFold.mtimeMs === mtimeMs &&
    cachedFold.size === size &&
    (cachedFold.ino === 0 || ino === 0 || cachedFold.ino === ino)
  ) {
    if (cachedFold.value === null) {
      warn?.('magpie usage file has no agent=dsh rows; using session logs: ' + file)
    }
    return cachedFold.value
  }

  let fh: FileHandle | null = null
  try {
    fh = await open(file, 'r')
    const st = await fh.stat()
    if (!st.isFile()) return null

    const prev = cachedFold !== null && cachedFold.file === file ? cachedFold : null
    const sameInode = prev !== null && (prev.ino === 0 || st.ino === 0 || prev.ino === st.ino)
    const isStrictAppend =
      prev !== null &&
      sameInode &&
      prev.offset > 0 &&
      st.size >= prev.size &&
      (await matchesCommittedPrefix(fh, st.size, prev))

    const folder = isStrictAppend ? prev.folder : createMagpieFolder(file)
    const startOffset = isStrictAppend ? prev.offset : 0
    const { committedOffset, tailRemainder, prefix } = await readFoldRange(fh, startOffset, folder)

    let head = isStrictAppend ? prev.head : prefix.subarray(0, Math.min(prefix.length, committedOffset))
    if (head.length < HEAD_FINGERPRINT_BYTES && committedOffset > head.length) {
      head = await readExactSlice(fh, 0, Math.min(HEAD_FINGERPRINT_BYTES, committedOffset))
    }
    const tailLen = Math.min(TAIL_FINGERPRINT_BYTES, committedOffset)
    const tailStart = committedOffset - tailLen
    const tail = tailLen > 0 ? await readExactSlice(fh, tailStart, tailLen) : Buffer.alloc(0)

    const snapshot = cloneMagpieSource(folder.result())
    if (tailRemainder.length > 0) {
      const trailingRow = parseMagpieRow(stripTrailingCr(tailRemainder).toString('utf8'))
      if (trailingRow !== null) applyRowToSource(snapshot, trailingRow)
    }

    const value = snapshot.calls > 0 ? snapshot : null
    cachedFold = {
      file,
      mtimeMs: st.mtimeMs,
      size: st.size,
      ino: st.ino,
      offset: committedOffset,
      head,
      tail,
      tailStart,
      folder,
      value,
    }
    if (value === null) {
      warn?.('magpie usage file has no agent=dsh rows; using session logs: ' + file)
      return null
    }
    return value
  } catch (err) {
    if (cachedFold?.file === file) cachedFold = null
    warn?.('magpie usage file unreadable; using session logs: ' + String((err as Error)?.message ?? err))
    return null
  } finally {
    await fh?.close().catch(() => {})
  }
}
