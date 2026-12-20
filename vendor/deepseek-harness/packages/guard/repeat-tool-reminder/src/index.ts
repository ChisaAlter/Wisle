/**
 * Advisory per-agent detector for model-direct repeat calls. It enriches post-execute decisions
 * with logged model context without vetoing or rewriting calls. Configuration
 * and chain semantics live in the package README; rationale lives in the
 * repeat-tool-reminder Agent Note.
 * @module @deepseek-ai/dsh-repeat-tool-reminder
 */

import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContextFormed } from '@deepseek-ai/dsh-llm'
declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'repeat-tool-reminder': { kind: 'repeat-tool-reminder' } & ContextFormed
  }
}

import type { MessageSource } from '@deepseek-ai/dsh-llm'
import type { Session, UserMessage } from '@deepseek-ai/dsh-session'
import type { PostToolDecision, PreToolDecision, ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'

export const name = 'repeat-tool-reminder'

/** Default threshold at which repeated identical or ABAB-oscillating calls hard-stop the turn. */
export const DEFAULT_HARD_STOP_THRESHOLD = 10

/** Default consecutive same-error (across varying arguments) counts that emit reminders. */
export const DEFAULT_ERROR_FINGERPRINT_THRESHOLDS: readonly number[] = [2, 4]

/** Default consecutive same-error (across varying arguments) count that hard-stops the turn. */
export const DEFAULT_ERROR_FINGERPRINT_HARD_STOP_THRESHOLD = 6

const DEFAULT_TIMEOUT_REMINDER_THRESHOLD = 2
const DEFAULT_TIMEOUT_BLOCK_THRESHOLD = 3
const DEFAULT_TURN_TIMEOUT_HARD_STOP_THRESHOLD = 5
const POST_BLOCK_HARD_STOP_THRESHOLD = 3
const DEFAULT_SEARCH_TIMEOUT_GROUP: readonly string[] = ['glob', 'grep']

const MAX_ERROR_FINGERPRINT_CHARS = 240

/** Error codes representing cancellation, approval denial, or this guard's own stops (never retriable failures). */
const NON_RETRY_ERROR_CODES = new Set([
  'TOOL_ABORTED',
  'TOOL_ABORTED_BEFORE_DISPATCH',
  'APPROVAL_CANCELLED',
  'ASK_ABORTED',
  'ASK_CANCELLED',
  'REPEAT_TOOL_HARD_STOP',
  'REPEAT_TOOL_TIMEOUT_BLOCKED',
])

const EXPLORATORY_NOT_FOUND_PATTERN = /\b(?:ENOENT|NOT_FOUND|no such file or directory|file not found|path not found)\b/i

/**
 * Plugin config, validated by the same-named schemastery schema plus the
 * load-time checks in `apply` (misconfiguration fails loud: an empty
 * `thresholds` list, a non-integer, a value below 2, or a duplicate throws at
 * plugin load, never a silent fall-back). `include`/`exclude`/`restartCountAfter` entries are
 * `*`-wildcard predicates over tool names at call time, not references to
 * registry entries — a pattern matching no currently registered tool is valid
 * (`exclude: [mcp_*]` must stay legal in a deployment that loads no MCP tools).
 */
export interface Config {
  /** Consecutive-repeat counts that trigger a reminder (default `[3, 5, 8]`). */
  thresholds?: number[]
  /** High repeat or ABAB-oscillation count that blocks further execution and stops the turn (default `10`). */
  hardStopThreshold?: number
  /** Consecutive same-error counts (across varying arguments) that trigger a reminder (default `[2, 4]`). */
  errorFingerprintThresholds?: number[]
  /** High same-error count (across varying arguments) that hard-stops the turn (default `6`). */
  errorFingerprintHardStopThreshold?: number
  /** Tool-name patterns to track; empty means every tool is tracked. */
  include?: string[]
  /** Tool-name patterns transparent to the chain (neither count nor reset). */
  exclude?: string[]
  /**
   * Tool-name patterns whose successful calls end the chain without counting,
   * such as waits and job reads that observe changing state, so repeating them
   * or repeating a call between them is not reported. Matched before
   * `include`/`exclude`; a failed call is counted like any other call.
   */
  restartCountAfter?: string[]
  /**
   * Maximum characters of canonical arguments quoted in the DETAILED reminder
   * (default 500). Large payloads (a `write` body, a long command) would
   * otherwise ride into the next request unbounded — precisely in a loop
   * scenario; the cap bounds the reminder, never the detection (the chain key
   * always compares the FULL canonical string).
   */
  argumentsPreviewChars?: number
  /** Per-bucket `TOOL_TIMEOUT` count within one turn that emits an urgent actionable reminder (default `2`). */
  timeoutReminderThreshold?: number
  /** Per-bucket `TOOL_TIMEOUT` count within one turn that blocks further calls in that bucket for this turn (default `3`). */
  timeoutBlockThreshold?: number
  /** Total `TOOL_TIMEOUT` count across all tools in one turn that hard-stops the turn (default `5`). */
  turnTimeoutHardStopThreshold?: number
  /** Named timeout groups mapping a bucket name to tool names that share a timeout budget (default `{ search: ['glob', 'grep'] }`). */
  timeoutGroups?: Record<string, string[]>
}

export const Config: z<Config> = z.object({
  thresholds: z.array(z.number()).default([3, 5, 8]),
  hardStopThreshold: z.number().default(DEFAULT_HARD_STOP_THRESHOLD),
  errorFingerprintThresholds: z.array(z.number()).default([...DEFAULT_ERROR_FINGERPRINT_THRESHOLDS]),
  errorFingerprintHardStopThreshold: z.number().default(DEFAULT_ERROR_FINGERPRINT_HARD_STOP_THRESHOLD),
  include: z.array(z.string()).default([]),
  exclude: z.array(z.string()).default([]),
  restartCountAfter: z.array(z.string()).default([]),
  argumentsPreviewChars: z.number().default(500),
  timeoutReminderThreshold: z.number().default(DEFAULT_TIMEOUT_REMINDER_THRESHOLD),
  timeoutBlockThreshold: z.number().default(DEFAULT_TIMEOUT_BLOCK_THRESHOLD),
  turnTimeoutHardStopThreshold: z.number().default(DEFAULT_TURN_TIMEOUT_HARD_STOP_THRESHOLD),
  timeoutGroups: z.dict(z.array(z.string())).default({ search: [...DEFAULT_SEARCH_TIMEOUT_GROUP] }),
})

/**
 * The `{kind:'repeat-tool-reminder'}` producer source stamped on every reminder
 * this guard injects — the label is load-bearing (an unlabeled context would
 * render as a user prompt in derived history).
 */
const REMINDER_SOURCE: MessageSource = { kind: 'repeat-tool-reminder' }

/**
 * The gentle first-threshold reminder. Keyed to `thresholds[0]`, not a literal
 * count, so a custom first threshold keeps the gentle-then-detailed escalation.
 */
const GENTLE_REMINDER =
  'You are repeating the exact same tool call with identical arguments. '
  + 'Carefully analyze the previous result before calling again: if the task is '
  + 'not complete, try a different approach or different arguments instead of '
  + 'repeating the call.'

/** The detailed later-threshold reminder naming the tool, the run length, and the canonical arguments. */
function detailedReminder(toolName: string, count: number, canonicalArguments: string): string {
  return 'Repeated tool call detected:\n'
    + `- tool: ${toolName}\n`
    + `- consecutive_calls: ${count}\n`
    + `- arguments: ${canonicalArguments}\n`
    + 'The repeated calls are not making progress. Do not call this tool with '
    + 'these exact arguments again. Inspect the latest result and choose a '
    + 'different action, different arguments, or finish the task if enough '
    + 'evidence has been gathered.'
}

const GENTLE_OSCILLATION_REMINDER =
  'You are alternating between the same two tool calls (ABAB oscillation) without making progress. '
  + 'Stop repeating this cycle, analyze the results gathered so far, and either try a new approach or finish.'

function detailedOscillationReminder(
  toolName: string,
  otherKey: string,
  count: number,
  canonicalArguments: string,
): string {
  const otherTool = parsedToolName(otherKey)
  return 'Alternating tool-call oscillation (ABAB) detected:\n'
    + `- pattern: ${otherTool} ⇄ ${toolName}\n`
    + `- oscillation_calls: ${count}\n`
    + `- latest_arguments: ${canonicalArguments}\n`
    + 'The alternating calls are not making progress. Break the oscillation by '
    + 'changing approach or concluding the task.'
}

function hardStopReason(toolName: string, count: number, mode: 'consecutive' | 'oscillation' | 'error-fingerprint'): string {
  const kindLabel = mode === 'oscillation'
    ? 'alternating ABAB oscillation'
    : mode === 'error-fingerprint'
      ? 'repeated identical error patterns across different arguments'
      : 'consecutive identical calls'
  return `Repeat tool guard hard stop: tool "${toolName}" reached ${count} ${kindLabel} without progress; blocking further execution to force convergence.`
}

const GENTLE_ERROR_FINGERPRINT_REMINDER =
  'You are hitting the same error pattern repeatedly even though you changed tool arguments. '
  + 'Stop tweaking arguments blindly: inspect the root cause of the error, check prerequisites or permissions, and switch to a different strategy.'

function detailedErrorFingerprintReminder(
  toolName: string,
  count: number,
  distinctArgsCount: number,
  fingerprint: string,
): string {
  return 'Repeated same-error pattern across varying arguments detected:\n'
    + `- tool: ${toolName}\n`
    + `- consecutive_same_errors: ${count} (${distinctArgsCount} distinct argument sets)\n`
    + `- normalized_error: ${fingerprint}\n`
    + 'Changing arguments is not resolving the underlying failure. Diagnose the root cause, verify environment/inputs, or stop and report the blocker.'
}

function formatTimeoutScope(toolName: string, bucket: string, members: readonly string[]): string {
  return members.length > 1 ? `${bucket} (${members.join(', ')})` : toolName
}

function timeoutReminderMessage(
  toolName: string,
  bucket: string,
  members: readonly string[],
  bucketCount: number,
  blockThreshold: number,
): string {
  const scopeLabel = formatTimeoutScope(toolName, bucket, members)
  const remaining = Math.max(0, blockThreshold - bucketCount)
  const warning = remaining === 1
    ? `One more timeout in ${scopeLabel} will block these tools for the rest of this turn.`
    : `Reaching ${blockThreshold} timeouts in ${scopeLabel} will block these tools for the rest of this turn.`
  return 'Urgent timeout budget warning:\n'
    + `- tool: ${toolName} (bucket: ${scopeLabel})\n`
    + `- timeouts_this_turn: ${bucketCount}/${blockThreshold}\n`
    + `${warning} Narrow your target immediately (smaller subdirectory, explicit max_depth, tighter pattern/scope) or switch to a different tool or strategy instead of retrying slow calls.`
}

function timeoutBlockedReason(
  toolName: string,
  bucket: string,
  members: readonly string[],
  bucketCount: number,
): string {
  const scopeLabel = formatTimeoutScope(toolName, bucket, members)
  return `Timeout circuit breaker tripped: ${scopeLabel} reached ${bucketCount} timeouts in this turn (latest: "${toolName}") and is blocked for the rest of this turn. Do not call ${scopeLabel} again this turn; use other tools or reply to the user with what you have.`
}

function timeoutHardStopReason(
  toolName: string,
  bucket: string,
  count: number,
  mode: 'post-block' | 'turn-total',
): string {
  if (mode === 'post-block') {
    return `Repeat tool guard hard stop: tool "${toolName}" (timeout bucket "${bucket}") hit ${count} post-block denials after the timeout circuit breaker tripped; blocking further execution to force convergence.`
  }
  return `Repeat tool guard hard stop: reached ${count} tool timeouts in this turn (latest: "${toolName}" in bucket "${bucket}"); blocking further execution to force convergence.`
}

/**
 * Normalize a tool error message into a stable fingerprint by stripping
 * volatile tokens (timestamps, durations, UUIDs, file paths, line/col numbers,
 * hex hashes, and volatile process/request identifiers) while preserving
 * semantic HTTP status codes, exit codes, and compiler diagnostics.
 */
export function normalizeErrorFingerprint(toolName: string, errorText: string): string {
  const normalized = errorText
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/g, '<ts>')
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|us|ns|s|sec|secs|seconds|min|mins)\b/gi, '<dur>')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<uuid>')
    .replace(/[A-Za-z]:\\[^\s'"`,;)}\]:]+/g, '<path>')
    .replace(/(?:^|[\s('"`:=])\/(?:[\w.@-]+\/)+[\w.@-]*/g, match => `${match[0] === '/' ? '' : match[0]}<path>`)
    .replace(/:\d+(?::\d+)?\b/g, ':<loc>')
    .replace(/\b(?:line|col|column)\s+\d+\b/gi, '<loc>')
    .replace(/\b(pid|ppid|tid|port|req|request[-_]?id|trace[-_]?id|id)([=:\s]+)\d+\b/gi, '$1$2<num>')
    .replace(/\b0x[0-9a-f]+\b/gi, '<hex>')
    .replace(/\b[0-9a-f]{7,64}\b/gi, '<hex>')
    .replace(/\b\d{5,}\b/g, '<num>')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
    .slice(0, MAX_ERROR_FINGERPRINT_CHARS)
  return `${toolName}::${normalized}`
}

function windowMultiLineErrorText(text: string): string {
  if (text.length <= MAX_ERROR_FINGERPRINT_CHARS) return text
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  if (lines.length <= 5) return text
  return [...lines.slice(0, 2), ...lines.slice(-3)].join('\n')
}

/** Extract searchable error text from a failed tool execution result, deduplicating error.message and preserving head+tail root-cause lines. */
export function extractToolErrorText(result: ToolExecutionResult): string {
  if (!result.isError) return ''
  const contentBlocks = result.content
    .filter((block): block is { readonly type: 'text'; readonly text: string } => block.type === 'text' && block.text.trim().length > 0)
    .map(block => block.text.trim())
  const contentJoined = windowMultiLineErrorText(contentBlocks.join('\n'))
  const parts: string[] = []
  const code = result.error?.info?.code
  if (code) parts.push(code)
  const message = result.error?.message?.trim()
  if (message && !contentJoined.includes(message)) {
    parts.push(windowMultiLineErrorText(message))
  }
  if (contentJoined.length > 0) {
    parts.push(contentJoined)
  }
  return parts.join(' | ').trim()
}

function isExploratoryNotFoundError(result: ToolExecutionResult, errorText: string): boolean {
  const code = result.error?.info?.code
  if (typeof code === 'string' && /^(?:ENOENT|.*NOT_FOUND)$/i.test(code)) {
    return true
  }
  return EXPLORATORY_NOT_FOUND_PATTERN.test(errorText)
}

function effectivePostExecuteResult(result: ToolExecutionResult, downstream: PostToolDecision): ToolExecutionResult {
  if (downstream.kind === 'block') {
    const feedbackText = downstream.feedback
      .filter((block): block is { readonly type: 'text'; readonly text: string } => block.type === 'text' && block.text.trim().length > 0)
      .map(block => block.text.trim())
      .join('\n')
    return {
      isError: true,
      content: downstream.feedback,
      error: {
        message: feedbackText || 'blocked by post-execute hook',
        ...(downstream.info === undefined ? {} : { info: downstream.info }),
      },
    }
  }
  return result
}

function parsedToolName(chainKey: string): string {
  try {
    const parsed: unknown = JSON.parse(chainKey)
    if (Array.isArray(parsed) && typeof parsed[0] === 'string') return parsed[0]
  } catch {
    // fallback if key cannot be parsed
  }
  return 'unknown'
}

/**
 * Deep key-sort of a parsed-JSON value so two argument objects that differ
 * only in property order canonicalize identically. Arguments reach the guard
 * as the loop's `JSON.parse` output (or its raw-string fallback for malformed
 * argument JSON), so JSON's value domain is the whole input domain — no
 * bigint, cycle, or `undefined` handling exists because no input path can
 * produce them.
 */
function sortJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJsonValue)
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(record).sort()) {
      sorted[key] = sortJsonValue(record[key])
    }
    return sorted
  }
  return value
}

/** Canonical string form of a call's arguments: deep key-sort, then stringify. */
function canonicalize(argumentsValue: unknown): string {
  return JSON.stringify(sortJsonValue(argumentsValue))
}

/** Compile one `*`-wildcard pattern to an anchored RegExp (every other regex metacharacter is matched literally). */
function wildcardToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[|\\{}()[\]^$+?.]/g, String.raw`\$&`)
  return new RegExp(`^${escaped.replaceAll('*', '.*')}$`)
}

/**
 * Head-truncate the canonical arguments for quoting in the detailed reminder,
 * marking how much was omitted. Bounds only the model-visible text — the
 * chain key always uses the full canonical string.
 */
function previewArguments(canonical: string, cap: number): string {
  if (canonical.length <= cap) return canonical
  return `${canonical.slice(0, cap)}… (+${canonical.length - cap} more chars)`
}

/**
 * Validate threshold lists per the fail-loud contract and return them sorted
 * ascending (the escalation rule reads `thresholds[0]` as the gentle tier, so
 * order is normalized here, once).
 */
function validateThresholds(values: readonly number[], fieldName = 'thresholds'): number[] {
  if (values.length === 0) {
    throw new Error(`repeat-tool-reminder: \`${fieldName}\` must not be empty`)
  }
  for (const value of values) {
    if (!Number.isInteger(value) || value < 2) {
      throw new Error(`repeat-tool-reminder: invalid \`${fieldName}\` threshold ${value} — every threshold must be an integer >= 2`)
    }
  }
  if (new Set(values).size !== values.length) {
    throw new Error(`repeat-tool-reminder: \`${fieldName}\` must not contain duplicates`)
  }
  return [...values].sort((a, b) => a - b)
}

/**
 * Prepend the guard's reminder while preserving every downstream context's
 * source and metadata.
 */
function prependContext(ours: UserMessage, theirs: UserMessage[] | undefined): UserMessage[] {
  return [ours, ...theirs ?? []]
}

/** One agent's repeat-call and ABAB 2-cycle oscillation state. */
interface Chain {
  consecutiveKey: string
  consecutiveCount: number
  lastKey: string
  cycle?: {
    readonly keys: readonly [string, string]
    nextExpectedIndex: 0 | 1
    length: number
  }
}

/** One agent's consecutive same-error-fingerprint state (across varying arguments). */
interface ErrorFingerprintChain {
  readonly fingerprint: string
  count: number
  readonly distinctArgs: Set<string>
}

/** One blocked timeout bucket's circuit-breaker state for the current turn. */
interface BlockedTimeoutBucket {
  readonly reason: string
  postBlockDenials: number
}

/** One agent's independent per-turn `TOOL_TIMEOUT` budget state. */
interface TimeoutBudgetState {
  totalTimeouts: number
  readonly bucketCounts: Map<string, number>
  readonly blockedBuckets: Map<string, BlockedTimeoutBucket>
}

type Observation =
  | { readonly kind: 'none' }
  | { readonly kind: 'reminder'; readonly message: UserMessage }
  | { readonly kind: 'hard-stop'; readonly reason: string }

function advanceChain(previous: Chain | undefined, key: string): Chain {
  if (previous === undefined) {
    return { consecutiveKey: key, consecutiveCount: 1, lastKey: key }
  }
  const consecutiveCount = previous.consecutiveKey === key ? previous.consecutiveCount + 1 : 1
  if (key === previous.lastKey) {
    // Calling the same key twice in a row breaks any ABAB 2-cycle alternation.
    return { consecutiveKey: key, consecutiveCount, lastKey: key }
  }
  if (previous.cycle !== undefined && key === previous.cycle.keys[previous.cycle.nextExpectedIndex]) {
    return {
      consecutiveKey: key,
      consecutiveCount,
      lastKey: key,
      cycle: {
        keys: previous.cycle.keys,
        nextExpectedIndex: previous.cycle.nextExpectedIndex === 0 ? 1 : 0,
        length: previous.cycle.length + 1,
      },
    }
  }
  return {
    consecutiveKey: key,
    consecutiveCount,
    lastKey: key,
    cycle: { keys: [previous.lastKey, key], nextExpectedIndex: 0, length: 2 },
  }
}

/**
 * Install the guard's listeners.
 * @param ctx - plugin context; listeners are scoped to it and disposed with it.
 * @param config - validated {@link Config}; `thresholds` is re-checked fail-loud here.
 */
interface HardStopState {
  readonly reason: string
  readonly notice: UserMessage
  noticePersisted: boolean
}

export function apply(ctx: Context, config: Config): void {
  // schemastery's .default() guarantees the fields are set after validation.
  const thresholds = validateThresholds(config.thresholds as number[], 'thresholds')
  const thresholdSet = new Set(thresholds)
  const hardStopThreshold = config.hardStopThreshold as number
  if (!Number.isInteger(hardStopThreshold) || hardStopThreshold < 2) {
    throw new Error(`repeat-tool-reminder: invalid hardStopThreshold ${hardStopThreshold} — must be an integer >= 2`)
  }
  const errorFingerprintThresholds = validateThresholds(
    (config.errorFingerprintThresholds ?? [...DEFAULT_ERROR_FINGERPRINT_THRESHOLDS]),
    'errorFingerprintThresholds',
  )
  const errorFingerprintThresholdSet = new Set(errorFingerprintThresholds)
  const errorFingerprintHardStopThreshold = config.errorFingerprintHardStopThreshold
    ?? DEFAULT_ERROR_FINGERPRINT_HARD_STOP_THRESHOLD
  if (!Number.isInteger(errorFingerprintHardStopThreshold) || errorFingerprintHardStopThreshold < 2) {
    throw new Error(
      `repeat-tool-reminder: invalid errorFingerprintHardStopThreshold ${errorFingerprintHardStopThreshold} — must be an integer >= 2`,
    )
  }
  const includePatterns = (config.include as string[]).map(wildcardToRegExp)
  const excludePatterns = (config.exclude as string[]).map(wildcardToRegExp)
  const restartPatterns = (config.restartCountAfter as string[]).map(wildcardToRegExp)
  const argumentsPreviewChars = config.argumentsPreviewChars as number
  if (!Number.isInteger(argumentsPreviewChars) || argumentsPreviewChars < 1) {
    throw new Error(`repeat-tool-reminder: invalid argumentsPreviewChars ${argumentsPreviewChars} — must be an integer >= 1`)
  }
  const timeoutReminderThreshold = config.timeoutReminderThreshold ?? DEFAULT_TIMEOUT_REMINDER_THRESHOLD
  if (!Number.isInteger(timeoutReminderThreshold) || timeoutReminderThreshold < 1) {
    throw new Error(`repeat-tool-reminder: invalid timeoutReminderThreshold ${timeoutReminderThreshold} — must be an integer >= 1`)
  }
  const timeoutBlockThreshold = config.timeoutBlockThreshold ?? DEFAULT_TIMEOUT_BLOCK_THRESHOLD
  if (!Number.isInteger(timeoutBlockThreshold) || timeoutBlockThreshold < 2) {
    throw new Error(`repeat-tool-reminder: invalid timeoutBlockThreshold ${timeoutBlockThreshold} — must be an integer >= 2`)
  }
  if (timeoutReminderThreshold > timeoutBlockThreshold) {
    throw new Error(
      `repeat-tool-reminder: timeoutReminderThreshold (${timeoutReminderThreshold}) must not exceed timeoutBlockThreshold (${timeoutBlockThreshold})`,
    )
  }
  const turnTimeoutHardStopThreshold = config.turnTimeoutHardStopThreshold ?? DEFAULT_TURN_TIMEOUT_HARD_STOP_THRESHOLD
  if (!Number.isInteger(turnTimeoutHardStopThreshold) || turnTimeoutHardStopThreshold < 2) {
    throw new Error(
      `repeat-tool-reminder: invalid turnTimeoutHardStopThreshold ${turnTimeoutHardStopThreshold} — must be an integer >= 2`,
    )
  }
  const rawTimeoutGroups = config.timeoutGroups ?? { search: [...DEFAULT_SEARCH_TIMEOUT_GROUP] }
  const toolToTimeoutBucket = new Map<string, string>()
  const bucketMembers = new Map<string, string[]>()
  for (const [bucket, members] of Object.entries(rawTimeoutGroups)) {
    if (bucket.trim().length === 0) {
      throw new Error('repeat-tool-reminder: timeoutGroups bucket names must be non-empty strings')
    }
    const normalizedMembers: string[] = []
    for (const member of members) {
      if (member.trim().length === 0) {
        throw new Error(`repeat-tool-reminder: timeoutGroups["${bucket}"] must not contain empty tool names`)
      }
      toolToTimeoutBucket.set(member, bucket)
      normalizedMembers.push(member)
    }
    bucketMembers.set(bucket, normalizedMembers)
  }

  function timeoutBucketFor(toolName: string): string {
    return toolToTimeoutBucket.get(toolName) ?? toolName
  }

  const chains = new WeakMap<Agent, Chain>()
  const errorChains = new WeakMap<Agent, ErrorFingerprintChain>()
  const timeoutBudgets = new WeakMap<Agent, TimeoutBudgetState>()
  const observedExecs = new WeakMap<ToolExecution, Observation>()
  const errorObservedExecs = new WeakSet<ToolExecution>()
  const hardStoppedAgents = new WeakMap<Agent, HardStopState>()
  const agentBySession = new WeakMap<Session, Agent>()

  function recordHardStop(agent: Agent, toolName: string, reason: string, summarySuffix: string): UserMessage {
    const notice = createUserMessage({
      content: [{ type: 'text', text: reason }],
      source: { ...REMINDER_SOURCE, form: 'notice', summary: `${toolName} ${summarySuffix}` },
    })
    agentBySession.set(agent.session, agent)
    hardStoppedAgents.set(agent, { reason, notice, noticePersisted: false })
    return notice
  }

  /** Whether a tool participates in the chain (untracked calls are transparent: they neither count nor reset). */
  function tracked(toolName: string): boolean {
    if (includePatterns.length > 0 && !includePatterns.some(pattern => pattern.test(toolName))) return false
    return !excludePatterns.some(pattern => pattern.test(toolName))
  }

  /**
   * Advance the calling agent's chain for one model-direct attempt and determine
   * whether it emits a reminder or trips the hard stop. Nested executions neither
   * count nor reset.
   */
  function isRestartTool(toolName: string): boolean {
    return restartPatterns.some(pattern => pattern.test(toolName))
  }

  function observe(exec: ToolExecution): Observation {
    // A direct `ctx.tools.execute()` caller has no model to remind and no id
    // to key on; only model-direct agent-loop calls participate.
    if (!exec.agent || exec.parent !== undefined) return { kind: 'none' }
    if (!tracked(exec.name)) return { kind: 'none' }
    const canonical = canonicalize(exec.arguments)
    const key = JSON.stringify([exec.name, canonical])
    const nextChain = advanceChain(chains.get(exec.agent), key)
    chains.set(exec.agent, nextChain)

    const consecutiveCount = nextChain.consecutiveCount
    const oscillationLength = nextChain.cycle !== undefined && nextChain.cycle.length >= 4
      ? nextChain.cycle.length
      : 0

    if (consecutiveCount >= hardStopThreshold || oscillationLength >= hardStopThreshold) {
      const mode = oscillationLength >= hardStopThreshold ? 'oscillation' : 'consecutive'
      const count = mode === 'oscillation' ? oscillationLength : consecutiveCount
      return { kind: 'hard-stop', reason: hardStopReason(exec.name, count, mode) }
    }

    if (thresholdSet.has(consecutiveCount)) {
      const text = consecutiveCount === thresholds[0]
        ? GENTLE_REMINDER
        : detailedReminder(exec.name, consecutiveCount, previewArguments(canonical, argumentsPreviewChars))
      return {
        kind: 'reminder',
        message: createUserMessage({
          content: [{ type: 'text', text }],
          source: { ...REMINDER_SOURCE, form: 'notice', summary: `${exec.name} × ${consecutiveCount}` },
        }),
      }
    }

    const cycle = nextChain.cycle
    if (cycle !== undefined && oscillationLength >= 4) {
      const firstThreshold = thresholds[0] ?? 3
      const firstOscillationTrigger = oscillationLength === 4 && firstThreshold < 4
      if (firstOscillationTrigger || thresholdSet.has(oscillationLength)) {
        const isGentle = firstOscillationTrigger || oscillationLength === firstThreshold
        const otherKey = cycle.keys.find(entry => entry !== key) ?? key
        const text = isGentle
          ? GENTLE_OSCILLATION_REMINDER
          : detailedOscillationReminder(
            exec.name,
            otherKey,
            oscillationLength,
            previewArguments(canonical, argumentsPreviewChars),
          )
        return {
          kind: 'reminder',
          message: createUserMessage({
            content: [{ type: 'text', text }],
            source: { ...REMINDER_SOURCE, form: 'notice', summary: `${exec.name} ⇄ ${oscillationLength}` },
          }),
        }
      }
    }

    return { kind: 'none' }
  }

  /**
   * Advance the independent per-turn `TOOL_TIMEOUT` budget for `agent` and return
   * any urgent reminder, circuit-breaker notice, or turn-level hard stop.
   */
  function observeTimeoutResult(exec: ToolExecution, agent: Agent): Observation {
    let state = timeoutBudgets.get(agent)
    if (state === undefined) {
      state = { totalTimeouts: 0, bucketCounts: new Map(), blockedBuckets: new Map() }
      timeoutBudgets.set(agent, state)
    }
    const bucket = timeoutBucketFor(exec.name)
    const members = bucketMembers.get(bucket) ?? [exec.name]
    state.totalTimeouts += 1
    const bucketCount = (state.bucketCounts.get(bucket) ?? 0) + 1
    state.bucketCounts.set(bucket, bucketCount)

    if (bucketCount >= timeoutBlockThreshold && !state.blockedBuckets.has(bucket)) {
      const reason = timeoutBlockedReason(exec.name, bucket, members, bucketCount)
      state.blockedBuckets.set(bucket, { reason, postBlockDenials: 0 })
    }

    if (state.totalTimeouts >= turnTimeoutHardStopThreshold) {
      const reason = timeoutHardStopReason(exec.name, bucket, state.totalTimeouts, 'turn-total')
      recordHardStop(agent, exec.name, reason, 'timeout hard-stop')
      return { kind: 'hard-stop', reason }
    }

    if (bucketCount >= timeoutBlockThreshold) {
      const blocked = state.blockedBuckets.get(bucket)
      const text = blocked?.reason ?? timeoutBlockedReason(exec.name, bucket, members, bucketCount)
      return {
        kind: 'reminder',
        message: createUserMessage({
          content: [{ type: 'text', text }],
          source: { ...REMINDER_SOURCE, form: 'notice', summary: `${bucket} timeout blocked × ${bucketCount}` },
        }),
      }
    }

    if (bucketCount >= timeoutReminderThreshold) {
      const text = timeoutReminderMessage(exec.name, bucket, members, bucketCount, timeoutBlockThreshold)
      return {
        kind: 'reminder',
        message: createUserMessage({
          content: [{ type: 'text', text }],
          source: { ...REMINDER_SOURCE, form: 'notice', summary: `${bucket} timeout × ${bucketCount}` },
        }),
      }
    }

    return { kind: 'none' }
  }

  /**
   * Track normalized error fingerprints across varying arguments for one
   * settled execution (idempotent across `tools/post-execute` and `tools/result`).
   */
  function observeErrorResult(exec: ToolExecution, result: ToolExecutionResult): Observation {
    if (errorObservedExecs.has(exec)) return { kind: 'none' }
    errorObservedExecs.add(exec)
    if (!exec.agent || exec.parent !== undefined) return { kind: 'none' }
    agentBySession.set(exec.agent.session, exec.agent)
    if (!tracked(exec.name)) return { kind: 'none' }
    if (!result.isError) {
      errorChains.delete(exec.agent)
      return { kind: 'none' }
    }
    // Inspect TOOL_TIMEOUT before exec.signal.aborted / AbortError checks so
    // cooperative timeouts are always counted while genuine user cancellations stay ignored.
    if (result.error.info?.code === 'TOOL_TIMEOUT') {
      return observeTimeoutResult(exec, exec.agent)
    }
    if (exec.signal.aborted) return { kind: 'none' }
    if (result.error?.info?.name === 'AbortError') return { kind: 'none' }
    if (result.error?.info?.code !== undefined && NON_RETRY_ERROR_CODES.has(result.error.info.code)) {
      return { kind: 'none' }
    }
    const errorText = extractToolErrorText(result)
    if (errorText.length === 0) return { kind: 'none' }
    const fingerprint = normalizeErrorFingerprint(exec.name, errorText)
    const canonicalArgs = canonicalize(exec.arguments)
    const argsHash = createHash('sha256').update(canonicalArgs).digest('hex')
    const previous = errorChains.get(exec.agent)
    let next: ErrorFingerprintChain
    if (previous !== undefined && previous.fingerprint === fingerprint) {
      previous.distinctArgs.add(argsHash)
      if (previous.distinctArgs.size >= 2) {
        previous.count += 1
      }
      next = previous
    } else {
      next = { fingerprint, count: 1, distinctArgs: new Set([argsHash]) }
      errorChains.set(exec.agent, next)
    }

    // Identical-argument loops are owned by the primary consecutive-call chain;
    // the error-fingerprint guard specifically catches same-error retries across varying arguments.
    if (next.distinctArgs.size < 2) return { kind: 'none' }

    const exploratoryNotFound = isExploratoryNotFoundError(result, errorText)
    if (!exploratoryNotFound && next.count >= errorFingerprintHardStopThreshold) {
      const reason = hardStopReason(exec.name, next.count, 'error-fingerprint')
      recordHardStop(exec.agent, exec.name, reason, 'error hard-stop')
      return { kind: 'hard-stop', reason }
    }
    if (errorFingerprintThresholdSet.has(next.count)) {
      const text = next.count === errorFingerprintThresholds[0]
        ? GENTLE_ERROR_FINGERPRINT_REMINDER
        : detailedErrorFingerprintReminder(exec.name, next.count, next.distinctArgs.size, fingerprint)
      return {
        kind: 'reminder',
        message: createUserMessage({
          content: [{ type: 'text', text }],
          source: { ...REMINDER_SOURCE, form: 'notice', summary: `${exec.name} error × ${next.count}` },
        }),
      }
    }
    return { kind: 'none' }
  }

  ctx.on('tools/pre-execute', async (exec, next): Promise<PreToolDecision> => {
    if (exec.agent !== undefined && exec.parent === undefined) {
      agentBySession.set(exec.agent.session, exec.agent)
      const existingHardStop = hardStoppedAgents.get(exec.agent)
      if (existingHardStop !== undefined) {
        return {
          kind: 'deny',
          reason: existingHardStop.reason,
          info: { name: 'RepeatToolHardStopError', code: 'REPEAT_TOOL_HARD_STOP' },
        }
      }
      if (tracked(exec.name)) {
        const bucket = timeoutBucketFor(exec.name)
        const blocked = timeoutBudgets.get(exec.agent)?.blockedBuckets.get(bucket)
        if (blocked !== undefined) {
          blocked.postBlockDenials += 1
          observedExecs.set(exec, { kind: 'none' })
          if (blocked.postBlockDenials >= POST_BLOCK_HARD_STOP_THRESHOLD) {
            const reason = timeoutHardStopReason(exec.name, bucket, blocked.postBlockDenials, 'post-block')
            recordHardStop(exec.agent, exec.name, reason, 'timeout hard-stop')
            return {
              kind: 'deny',
              reason,
              info: { name: 'RepeatToolTimeoutBlockedError', code: 'REPEAT_TOOL_TIMEOUT_BLOCKED' },
            }
          }
          return {
            kind: 'deny',
            reason: blocked.reason,
            info: { name: 'RepeatToolTimeoutBlockedError', code: 'REPEAT_TOOL_TIMEOUT_BLOCKED' },
          }
        }
      }
    }
    if (!isRestartTool(exec.name)) {
      const observation = observe(exec)
      observedExecs.set(exec, observation)
      if (observation.kind === 'hard-stop' && exec.agent !== undefined) {
        recordHardStop(exec.agent, exec.name, observation.reason, 'hard-stop')
        return {
          kind: 'deny',
          reason: observation.reason,
          info: { name: 'RepeatToolHardStopError', code: 'REPEAT_TOOL_HARD_STOP' },
        }
      }
    }
    return next()
  })

  // Enrich post-execute decisions (including calls denied by an earlier
  // pre-execute listener before ours ran) without overwriting downstream state.
  ctx.on('tools/post-execute', async (exec, result, next): Promise<PostToolDecision> => {
    const restart = isRestartTool(exec.name)
    let observation: Observation = observedExecs.get(exec) ?? (restart ? { kind: 'none' } : observe(exec))
    const downstream = await next()
    const effectiveResult = effectivePostExecuteResult(result, downstream)
    if (restart && exec.agent !== undefined && exec.parent === undefined) {
      if (!effectiveResult.isError) {
        chains.delete(exec.agent)
        errorChains.delete(exec.agent)
        return downstream
      }
      observation = observe(exec)
      observedExecs.set(exec, observation)
      if (observation.kind === 'hard-stop') {
        recordHardStop(exec.agent, exec.name, observation.reason, 'hard-stop')
      }
    }
    const errorObservation: Observation = effectiveResult.isError
      ? observeErrorResult(exec, effectiveResult)
      : { kind: 'none' }
    let additionalContexts = downstream.additionalContexts
    const isTimeoutResult = effectiveResult.error?.info?.code === 'TOOL_TIMEOUT'
    if (errorObservation.kind === 'reminder' && (observation.kind === 'none' || isTimeoutResult)) {
      additionalContexts = prependContext(errorObservation.message, additionalContexts)
    } else if (errorObservation.kind === 'hard-stop') {
      const stopNotice = exec.agent !== undefined
        ? hardStoppedAgents.get(exec.agent)?.notice
        : undefined
      const message = stopNotice ?? createUserMessage({
        content: [{ type: 'text', text: errorObservation.reason }],
        source: { ...REMINDER_SOURCE, form: 'notice', summary: `${exec.name} error hard-stop` },
      })
      additionalContexts = prependContext(message, additionalContexts)
    }
    if (observation.kind === 'reminder') {
      additionalContexts = prependContext(observation.message, additionalContexts)
    }
    if (additionalContexts === undefined || additionalContexts === downstream.additionalContexts) return downstream
    return { ...downstream, additionalContexts }
  })

  // Catch `final-result`, thrown exceptions, and outer post-execute blocks on
  // the authoritative settled tool result.
  ctx.on('tools/result', (exec, result) => {
    const errorObservation = observeErrorResult(exec, result)
    if (errorObservation.kind === 'reminder') {
      exec.agent?.inject(errorObservation.message)
    } else if (errorObservation.kind === 'hard-stop') {
      const stopNotice = exec.agent !== undefined
        ? hardStoppedAgents.get(exec.agent)?.notice
        : undefined
      exec.agent?.inject(stopNotice ?? createUserMessage({
        content: [{ type: 'text', text: errorObservation.reason }],
        source: { ...REMINDER_SOURCE, form: 'notice', summary: `${exec.name} error hard-stop` },
      }))
    }
  })

  // Clear per-turn timeout budget unconditionally and hard-stop state on turn/end so subsequent turns never stay locked.
  ctx.on('session/event', (session, event) => {
    if (event.type !== 'turn/end') return
    const agent = agentBySession.get(session) ?? ctx.get('agents')?.get(session.id)
    if (agent === undefined) return
    timeoutBudgets.delete(agent)
    const wasHardStopped = hardStoppedAgents.delete(agent)
    const reasonKind = (event.data as { reason?: { kind?: string } } | undefined)?.reason?.kind
    if (wasHardStopped || reasonKind === 'blocked') {
      chains.delete(agent)
      errorChains.delete(agent)
    }
  })

  // A user or parent-agent interjection changes the context and resets the guard.
  // When hard-stopped without fresh input, persist the hard-stop notice and reject the next step.
  ctx.on('agent/pre-step', ({ agent, messages }, next): Promise<PreStepDecision> => {
    agentBySession.set(agent.session, agent)
    if (messages.some(message => message.source.kind === 'user' || (message.source.kind as string) === 'agent-message')) {
      chains.delete(agent)
      errorChains.delete(agent)
      hardStoppedAgents.delete(agent)
      timeoutBudgets.delete(agent)
      return next()
    }
    const hardStop = hardStoppedAgents.get(agent)
    if (hardStop !== undefined) {
      if (!hardStop.noticePersisted) {
        const noticeToPersist = messages.find(
          message => message.source.kind === 'repeat-tool-reminder'
            && message.content.some(block => block.type === 'text' && block.text.includes('Repeat tool guard hard stop')),
        ) ?? hardStop.notice
        try {
          agent.session.append('user/message', noticeToPersist, { surfaceOp: 'append' })
          hardStop.noticePersisted = true
        } catch (_error: unknown) {
          // Best-effort persistence before rejecting the step.
        }
      }
      hardStoppedAgents.delete(agent)
      chains.delete(agent)
      errorChains.delete(agent)
      timeoutBudgets.delete(agent)
      return Promise.resolve({ kind: 'reject' })
    }
    return next()
  })
}
