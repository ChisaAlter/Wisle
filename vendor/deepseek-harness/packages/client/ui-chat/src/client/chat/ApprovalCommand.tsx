/** Chat-owned approval detail resolving a correlated Tool call's command or structured non-shell context. */
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { ApprovalRequestDetails } from '@deepseek-ai/dsh-client-ui-approval/client'
import type { ChatNode } from '../contract/chat-nodes.ts'
import { resolveWorkspacePath } from '@deepseek-ai/dsh-util-workspace-path'

interface ApprovalToolCall {
  readonly callId: string
  readonly name: string
  readonly argsRaw: string
}

const MAX_FALLBACK_FIELDS = 5
const MAX_VALUE_CHARS = 160

const PREFERRED_ARG_KEYS = [
  'path', 'filePath', 'file_path', 'targetPath',
  'from', 'source', 'to', 'destination',
  'target', 'channel', 'roomId', 'chatId', 'botId',
  'workspace', 'workspaceId', 'url',
  'title', 'name', 'action', 'mode', 'sandboxMode',
  'summary', 'reason', 'task', 'prompt', 'message', 'text',
] as const

const SENSITIVE_ARG_KEY = new RegExp(
  '(?:token|secret|password|passwd|api[_-]?key|auth(?:orization)?|cookie|credential|private[_-]?key|access[_-]?key|session[_-]?key)',
  'iu',
)

const BULKY_ARG_KEYS = new Set([
  'content', 'old_string', 'new_string', 'oldText', 'newText', 'patch', 'diff', 'body', 'html', 'data', 'base64',
])

const CWD_ARG_KEYS = new Set(['cwd', 'workdir'])

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function parseArgs(argsRaw: string | undefined): Record<string, unknown> | undefined {
  if (argsRaw === undefined) return undefined
  try {
    const parsed: unknown = JSON.parse(argsRaw)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined
  } catch {
    return undefined
  }
}

function truncateText(value: string): string {
  const collapsed = value.replace(/\s+/gu, ' ').trim()
  return collapsed.length <= MAX_VALUE_CHARS ? collapsed : `${collapsed.slice(0, MAX_VALUE_CHARS - 1)}…`
}

function formatSafeArgValue(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const formatted = truncateText(value)
    return formatted.length > 0 ? formatted : undefined
  }
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : undefined
  if (typeof value === 'boolean') return String(value)
  if (Array.isArray(value) && value.length > 0) {
    const parts: string[] = []
    for (const item of value) {
      if (typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean') {
        const formatted = formatSafeArgValue(item)
        if (formatted !== undefined) parts.push(formatted)
      } else {
        return undefined
      }
    }
    return parts.length > 0 ? truncateText(parts.join(', ')) : undefined
  }
  return undefined
}

function fallbackArgLines(args: Record<string, unknown> | undefined): string[] {
  if (args === undefined) return []
  const lines: string[] = []
  const visited = new Set<string>()
  const pushKey = (key: string): void => {
    if (lines.length >= MAX_FALLBACK_FIELDS || visited.has(key) || CWD_ARG_KEYS.has(key) || SENSITIVE_ARG_KEY.test(key)) return
    visited.add(key)
    const formatted = formatSafeArgValue(args[key])
    if (formatted !== undefined) lines.push(`${key}: ${formatted}`)
  }
  for (const key of PREFERRED_ARG_KEYS) {
    if (key in args) pushKey(key)
  }
  for (const key of Object.keys(args)) {
    if (!BULKY_ARG_KEYS.has(key)) pushKey(key)
  }
  if (lines.length === 0) {
    for (const key of Object.keys(args)) {
      if (BULKY_ARG_KEYS.has(key)) pushKey(key)
    }
  }
  return lines
}

function resolveCwd(
  baseCwd: string | undefined,
  args: Record<string, unknown> | undefined,
  detailsCwd: string | undefined,
): string | undefined {
  const workdir = nonEmptyString(args?.workdir)
  if (workdir !== undefined) return baseCwd !== undefined ? resolveWorkspacePath(baseCwd, workdir) : workdir
  const argCwd = nonEmptyString(args?.cwd)
  if (argCwd !== undefined) return baseCwd !== undefined ? resolveWorkspacePath(baseCwd, argCwd) : argCwd
  return nonEmptyString(detailsCwd) ?? nonEmptyString(baseCwd)
}

function pushUnique(lines: string[], value: string | undefined): void {
  if (value !== undefined && value.length > 0 && !lines.includes(value)) lines.push(value)
}

function appendStructuredDetails(lines: string[], details: ApprovalRequestDetails | undefined): boolean {
  if (details === undefined) return false
  const before = lines.length
  pushUnique(lines, nonEmptyString(details.summary))
  for (const field of details.fields ?? []) {
    const label = nonEmptyString(field.label)
    const value = nonEmptyString(field.value)
    if (label !== undefined && value !== undefined) pushUnique(lines, `${label}: ${value}`)
  }
  return lines.length > before
}

/**
 * Extract the command line from a correlated Tool call: a shell `command`, or the text `terminal_send` types into a terminal.
 * @param call - Tool call name and arguments, when a correlated call exists.
 * @returns command text, or undefined for absent, empty, malformed, or unrelated arguments.
 */
export function commandOf(call: ApprovalToolCall | undefined): string | undefined {
  if (call === undefined) return undefined
  const args = parseArgs(call.argsRaw)
  if (args === undefined) return undefined
  const command = call.name === 'terminal_send' ? args.text : args.command
  return typeof command === 'string' && command.length > 0 ? command : undefined
}

/**
 * Render the command or structured non-shell context of the Chat Tool node correlated with an approval.
 * @param props - Approval identity, optional structured details, delegated requester, and Session-standard Chat selector hook.
 * @returns command text or structured non-shell approval details when available.
 */
export function ApprovalCommand({ callId, requester, details, useChat }: PropsRuntime<'conversation.approval.detail'>) {
  const rootCall = useChat((snapshot) => {
    if (callId === undefined) return undefined
    for (const node of snapshot.nodes.values()) {
      const root = node.kind === 'tool-call' ? (node as ChatNode<'tool-call'>).data.root : undefined
      if (root !== undefined && root.callId === callId && !('kind' in root) && root.phase === 'start') return root
    }
    return undefined
  })

  if (requester !== undefined) {
    if (callId !== undefined && requester.call.callId !== callId) return null
    const call: ApprovalToolCall = {
      callId: requester.call.callId,
      name: requester.call.name,
      argsRaw: requester.call.arguments,
    }
    const args = parseArgs(call.argsRaw)
    const source = commandOf(call)
    const cwd = resolveCwd(requester.cwd, args, details?.cwd)
    const lines: string[] = []
    pushUnique(lines, nonEmptyString(requester.label))
    pushUnique(lines, cwd)
    const hadStructured = appendStructuredDetails(lines, details)
    if (source !== undefined) {
      pushUnique(lines, source)
    } else if (!hadStructured) {
      const fallback = fallbackArgLines(args)
      for (const line of fallback) pushUnique(lines, line)
      if (fallback.length === 0) pushUnique(lines, nonEmptyString(call.name))
    }
    return lines.length > 0 ? <>{lines.join('\n')}</> : null
  }

  const source = commandOf(rootCall)
  if (source !== undefined && details === undefined) return source

  const args = parseArgs(rootCall?.argsRaw)
  const lines: string[] = []
  pushUnique(lines, resolveCwd(undefined, args, details?.cwd))
  const hadStructured = appendStructuredDetails(lines, details)
  if (source !== undefined) {
    pushUnique(lines, source)
  } else if (!hadStructured) {
    for (const line of fallbackArgLines(args)) pushUnique(lines, line)
  }
  return lines.length > 0 ? <>{lines.join('\n')}</> : null
}
