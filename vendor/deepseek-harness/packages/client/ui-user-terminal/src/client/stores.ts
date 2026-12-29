/**
 * PTY session table for one terminal shell. Production seats one handle on
 * the drawer and a second handle on the right-panel Terminal surface so
 * each shell keeps its own sessions, groups, and active id.
 */
import { defineStore } from '@deepseek-ai/dsh-client-store'
import type { EngineStoreHandle, EngineStoreInstance } from '@deepseek-ai/dsh-client-store'
import type { TerminalRemoteIdentity } from './shell.ts'
/** Per-group split ceiling. */
export const MAX_TERMINALS_PER_GROUP = 4
/** Default PTY columns before the viewport reports a fit. `DEFAULT_OPEN_COLS`. */
export const DEFAULT_TERMINAL_COLS = 120
/** Default PTY rows before the viewport reports a fit. `DEFAULT_OPEN_ROWS`. */
export const DEFAULT_TERMINAL_ROWS = 30
/** Retained scrollback cap; appendData drops from the head past this length. */
export const MAX_TERMINAL_BUFFER = 256 * 1024
/** Retained OSC 133 command block cap per PTY session. */
export const MAX_TERMINAL_COMMANDS = 50

/**
 * How far past the cap cut appendData scans for a clean boundary. A cut at an
 * arbitrary byte can split an escape sequence and corrupt the replay parse;
 * realigning to the next line start or ESC keeps the replay well-formed.
 */
export const BUFFER_REALIGN_WINDOW = 4096

/**
 * First index at or after `start` that begins a parseable replay: just after
 * the next newline, or at the next ESC, whichever comes first within the
 * realign window. Falls back to `start` when neither is near.
 * @param text - the concatenated PTY output.
 * @param start - the raw cap cut position.
 * @returns the realigned slice start.
 */
export function realignBufferStart(text: string, start: number): number {
  const newline = text.indexOf('\n', start)
  const escape = text.indexOf('\u001b', start)
  let aligned = Number.POSITIVE_INFINITY
  if (newline !== -1 && newline + 1 - start <= BUFFER_REALIGN_WINDOW) aligned = newline + 1
  if (escape !== -1 && escape - start <= BUFFER_REALIGN_WINDOW) aligned = Math.min(aligned, escape)
  return Number.isFinite(aligned) ? aligned : start
}

/** One structured command execution tracked via OSC 133 shell integration. */
export type TerminalCommandBlock = {
  id: string
  command: string
  cwd: string
  startedAt: number
  endedAt?: number
  exitCode?: number
  outputTail: string
  phase: 'start' | 'end'
}

/** Structured command lifecycle event emitted by the main PTY controller. */
export type PtyCommandEvent = {
  id: string
  commandId: string
  phase: 'start' | 'end'
  command: string
  cwd: string
  startedAt: number
  endedAt?: number
  exitCode?: number
  outputTail: string
}

/** One live PTY session owned by a single terminal shell. */
export type TerminalSessionRecord = {
  id: string
  cwd: string
  cols: number
  rows: number
  remote?: TerminalRemoteIdentity
  commands?: TerminalCommandBlock[]
  latestExitCode?: number
  dismissedCommandId?: string
  hasShellIntegration?: boolean
}

/** Monotonic position inside a terminal's bounded circular output buffer. */
export type TerminalOutputCursor = {
  readonly epoch: number
  readonly offset: number
}

/** Event pushed directly to a mounted terminal pane without touching React state. */
export type TerminalOutputEvent =
  | {
    readonly kind: 'data'
    readonly data: string
    readonly epoch: number
    readonly prevOffset: number
    readonly nextOffset: number
  }
  | {
    readonly kind: 'reset'
    readonly epoch: number
    readonly offset: number
  }

/** Snapshot returned when a pane mounts or reconnects to replay retained output. */
export type TerminalOutputReplay = {
  readonly text: string
  readonly cursor: TerminalOutputCursor
}

/** Incremental catch-up returned when a pane cursor lags behind live streaming. */
export type TerminalOutputDelta = {
  readonly reset: boolean
  readonly text: string
  readonly cursor: TerminalOutputCursor
}

/** Per-terminal bounded circular chunk buffer and direct output stream. */
export interface TerminalOutputChannel {
  append: (data: string) => boolean
  clear: () => void
  readText: () => string
  readReplay: () => TerminalOutputReplay
  readSince: (cursor: TerminalOutputCursor) => TerminalOutputDelta
  subscribe: (listener: (event: TerminalOutputEvent) => void) => () => void
  dispose: () => void
}

/** How panes in a split group are tiled. Omitted means horizontal. */
export type TerminalSplitDirection = 'horizontal' | 'vertical'

/** Split group: terminals tiled together, capped at MAX_TERMINALS_PER_GROUP. */
export type TerminalGroup = {
  id: string
  terminalIds: string[]
  splitDirection?: TerminalSplitDirection
}

/** Shared terminal UI state. */
export type TerminalSessionState = {
  sessions: TerminalSessionRecord[]
  activeId: string
  groups: TerminalGroup[]
  createFailed: boolean
}

type TerminalSessionActions = {
  activate: (draft: TerminalSessionState, id: string) => void
  newTerminal: (draft: TerminalSessionState, id: string, cwd: string, remote?: TerminalRemoteIdentity) => void
  split: (draft: TerminalSessionState, id: string, cwd: string, direction: TerminalSplitDirection, remote?: TerminalRemoteIdentity) => void
  close: (draft: TerminalSessionState, id: string) => void
  setSize: (draft: TerminalSessionState, id: string, cols: number, rows: number) => void
  recordCommand: (draft: TerminalSessionState, event: PtyCommandEvent) => void
  dismissFailedCommand: (draft: TerminalSessionState, id: string, commandId: string) => void
  failCreate: (draft: TerminalSessionState) => void
}

/** Handle that fans PTY events to every live instance created from it. */
export type TerminalSessionStoreHandle = EngineStoreHandle<TerminalSessionState, TerminalSessionActions> & {
  /**
   * Apply one ordered output frame to every live instance and report the
   * highest sequence number that was actually stored.
   *
   * The returned value is what the caller acknowledges to the main process: a
   * frame for an id this handle does not know is *not* consumed here, so the
   * acknowledgement must reflect only what a store really took in.
   */
  dispatchData: (id: string, data: string, seq: number) => number
  dispatchCommand: (event: PtyCommandEvent) => void
  dispatchExit: (id: string) => void
  clearOutput: (id: string) => void
}

const createInFlight = new WeakMap<object, boolean>()
const instanceByActions = new WeakMap<object, EngineStoreInstance<TerminalSessionState, TerminalSessionActions>>()
const channelsByActions = new WeakMap<object, Map<string, TerminalOutputChannel>>()

/**
 * Create a bounded circular chunk buffer for one terminal instance.
 * Chunks are appended in O(1) and evicted from the head past `MAX_TERMINAL_BUFFER`,
 * realigning the surviving head chunk at a clean line or escape boundary.
 * A monotonic cursor lets subscribers continue streaming across 256KiB rollovers.
 * @param maxChars - maximum retained UTF-16 code units (defaults to MAX_TERMINAL_BUFFER).
 * @returns the output channel instance.
 */
export function createTerminalOutputChannel(maxChars = MAX_TERMINAL_BUFFER): TerminalOutputChannel {
  let chunks: string[] = []
  let headIdx = 0
  let totalChars = 0
  let epoch = 0
  let totalWritten = 0
  let headOffset = 0
  const listeners = new Set<(event: TerminalOutputEvent) => void>()

  const readText = (): string => {
    if (headIdx >= chunks.length) return ''
    if (headIdx === 0 && chunks.length === 1) return chunks[0] ?? ''
    return chunks.slice(headIdx).join('')
  }

  const trimToCap = (): void => {
    while (totalChars > maxChars && headIdx < chunks.length) {
      const excess = totalChars - maxChars
      const first = chunks[headIdx]
      /* v8 ignore next -- headIdx < chunks.length guarantees a defined chunk. */
      if (first === undefined) break
      if (first.length <= excess) {
        headIdx += 1
        totalChars -= first.length
        headOffset += first.length
        continue
      }
      const alignedCut = realignBufferStart(first, excess)
      if (alignedCut >= first.length) {
        headIdx += 1
        totalChars -= first.length
        headOffset += first.length
      } else {
        chunks[headIdx] = first.slice(alignedCut)
        totalChars -= alignedCut
        headOffset += alignedCut
      }
      break
    }
    if (headIdx >= chunks.length) {
      chunks = []
      headIdx = 0
      return
    }
    if (headIdx > 64 && headIdx * 2 >= chunks.length) {
      chunks = chunks.slice(headIdx)
      headIdx = 0
    }
  }

  return {
    append(data: string): boolean {
      if (data.length === 0) return false
      const prevOffset = totalWritten
      totalWritten += data.length
      if (data.length >= maxChars) {
        const alignedCut = realignBufferStart(data, data.length - maxChars)
        const retained = alignedCut >= data.length ? '' : data.slice(alignedCut)
        chunks = retained.length > 0 ? [retained] : []
        headIdx = 0
        totalChars = retained.length
        headOffset = totalWritten - totalChars
      } else {
        chunks.push(data)
        totalChars += data.length
        if (totalChars > maxChars) trimToCap()
      }
      const event: TerminalOutputEvent = {
        kind: 'data',
        data,
        epoch,
        prevOffset,
        nextOffset: totalWritten,
      }
      for (const listener of [...listeners]) listener(event)
      return true
    },
    clear(): void {
      chunks = []
      headIdx = 0
      totalChars = 0
      totalWritten = 0
      headOffset = 0
      epoch += 1
      const event: TerminalOutputEvent = { kind: 'reset', epoch, offset: 0 }
      for (const listener of [...listeners]) listener(event)
    },
    readText,
    readReplay(): TerminalOutputReplay {
      return { text: readText(), cursor: { epoch, offset: totalWritten } }
    },
    readSince(cursor: TerminalOutputCursor): TerminalOutputDelta {
      if (cursor.epoch !== epoch || cursor.offset < headOffset) {
        return { reset: true, text: readText(), cursor: { epoch, offset: totalWritten } }
      }
      if (cursor.offset >= totalWritten) {
        return { reset: false, text: '', cursor: { epoch, offset: totalWritten } }
      }
      const parts: string[] = []
      let pos = headOffset
      for (let index = headIdx; index < chunks.length; index += 1) {
        const chunk = chunks[index]
        /* v8 ignore next -- index stays within chunks.length. */
        if (chunk === undefined) continue
        const chunkEnd = pos + chunk.length
        if (chunkEnd <= cursor.offset) {
          pos = chunkEnd
          continue
        }
        parts.push(pos < cursor.offset ? chunk.slice(cursor.offset - pos) : chunk)
        pos = chunkEnd
      }
      return { reset: false, text: parts.join(''), cursor: { epoch, offset: totalWritten } }
    },
    subscribe(listener: (event: TerminalOutputEvent) => void): () => void {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    dispose(): void {
      chunks = []
      headIdx = 0
      totalChars = 0
      totalWritten = 0
      headOffset = 0
      listeners.clear()
    },
  }
}

function ensureOutputChannel(
  channels: Map<string, TerminalOutputChannel>,
  id: string,
): TerminalOutputChannel {
  let channel = channels.get(id)
  if (channel === undefined) {
    channel = createTerminalOutputChannel()
    channels.set(id, channel)
  }
  return channel
}

/**
 * Look up or initialize the out-of-store output channel for `id` on the
 * instance owning `actions`. Returns `undefined` when `actions` is unknown.
 * @param actions - the store instance actions.
 * @param id - the PTY session id.
 * @returns the output channel, or undefined for an untracked actions object.
 */
export function terminalOutputOf(actions: object, id: string): TerminalOutputChannel | undefined {
  const channels = channelsByActions.get(actions)
  if (channels === undefined) return undefined
  return ensureOutputChannel(channels, id)
}

/**
 * Clear the retained replay buffer for `id` on the instance owning `actions`.
 * @param actions - the store instance actions.
 * @param id - the PTY session id.
 */
export function clearTerminalOutput(actions: object, id: string): void {
  channelsByActions.get(actions)?.get(id)?.clear()
}

/**
 * Live snapshot for the store instance that owns `actions`.
 * @param actions - the store instance actions.
 * @returns the current snapshot, or undefined when the instance is unknown.
 */
export function snapshotOf(actions: object): TerminalSessionState | undefined {
  return instanceByActions.get(actions)?.getSnapshot()
}

/**
 * Take the create lock for this actions object. Separate handles do not share it.
 * @param actions - the store instance actions (identity is the lock key).
 * @returns whether this caller acquired the lock.
 */
export function acquireCreate(actions: object): boolean {
  if (createInFlight.get(actions)) return false
  createInFlight.set(actions, true)
  return true
}

/**
 * Release the shared create lock.
 * @param actions - the store instance actions passed to acquireCreate.
 */
export function releaseCreate(actions: object): void {
  createInFlight.delete(actions)
}

function emptyState(): TerminalSessionState {
  return { sessions: [], activeId: '', groups: [], createFailed: false }
}

function recordOf(id: string, cwd: string, remote?: TerminalRemoteIdentity): TerminalSessionRecord {
  return remote === undefined
    ? { id, cwd, cols: DEFAULT_TERMINAL_COLS, rows: DEFAULT_TERMINAL_ROWS }
    : { id, cwd, cols: DEFAULT_TERMINAL_COLS, rows: DEFAULT_TERMINAL_ROWS, remote }
}

function groupIdFor(terminalId: string): string {
  return `group-${terminalId}`
}

function findGroupIndex(state: TerminalSessionState, terminalId: string): number {
  return state.groups.findIndex(group => group.terminalIds.includes(terminalId))
}

function activeGroupIndex(state: TerminalSessionState): number {
  const byActive = findGroupIndex(state, state.activeId)
  if (byActive >= 0) return byActive
  return state.groups.length === 0 ? -1 : 0
}

function hasSession(state: TerminalSessionState, id: string): boolean {
  return state.sessions.some(session => session.id === id)
}

/**
 * Replay bytes for a pane from an output channel or string fallback.
 * @param source - output channel, plain buffer string, or undefined.
 * @returns the retained PTY buffer, or an empty string.
 */
export function sessionBuffer(source: TerminalOutputChannel | string | undefined): string {
  if (source === undefined) return ''
  return typeof source === 'string' ? source : source.readText()
}

/**
 * Create a terminal-session store handle. Production seats one handle per
 * shell; tests call create().
 * @returns the store handle.
 */
export function createTerminalSessionStore(): TerminalSessionStoreHandle {
  const live = new Set<EngineStoreInstance<TerminalSessionState, TerminalSessionActions>>()
  const inner = defineStore({
    init: emptyState,
    actions: {
      activate: (draft, id: string) => {
        if (!hasSession(draft, id)) return
        draft.activeId = id
      },
      newTerminal: (draft, id: string, cwd: string, remote?: TerminalRemoteIdentity) => {
        draft.createFailed = false
        if (id.trim() === '' || hasSession(draft, id)) {
          if (hasSession(draft, id)) draft.activeId = id
          return
        }
        draft.sessions.push(recordOf(id, cwd, remote))
        draft.groups.push({ id: groupIdFor(id), terminalIds: [id] })
        draft.activeId = id
      },
      split: (draft, id: string, cwd: string, direction: TerminalSplitDirection, remote?: TerminalRemoteIdentity) => {
        draft.createFailed = false
        if (id.trim() === '' || hasSession(draft, id)) return
        if (draft.sessions.length === 0) {
          draft.sessions.push(recordOf(id, cwd, remote))
          draft.groups.push({ id: groupIdFor(id), terminalIds: [id] })
          draft.activeId = id
          return
        }
        const groupIndex = activeGroupIndex(draft)
        const group = groupIndex >= 0 ? draft.groups[groupIndex] : undefined
        if (group === undefined || group.terminalIds.length >= MAX_TERMINALS_PER_GROUP) return
        draft.sessions.push(recordOf(id, cwd, remote))
        group.terminalIds.push(id)
        if (direction === 'vertical') group.splitDirection = 'vertical'
        else delete group.splitDirection
        draft.activeId = id
      },
      close: (draft, id: string) => {
        const index = draft.sessions.findIndex(session => session.id === id)
        if (index < 0) return
        draft.sessions.splice(index, 1)
        for (let groupIndex = draft.groups.length - 1; groupIndex >= 0; groupIndex -= 1) {
          const group = draft.groups[groupIndex]
          if (group === undefined) continue
          group.terminalIds = group.terminalIds.filter(terminalId => terminalId !== id)
          if (group.terminalIds.length === 0) draft.groups.splice(groupIndex, 1)
        }
        if (draft.sessions.length === 0) {
          draft.activeId = ''
          return
        }
        if (draft.activeId === id) {
          const neighbor = draft.sessions[Math.min(index, draft.sessions.length - 1)]
          draft.activeId = neighbor?.id ?? ''
        }
      },
      setSize: (draft, id: string, cols: number, rows: number) => {
        const session = draft.sessions.find(item => item.id === id)
        if (session === undefined) return
        session.cols = cols
        session.rows = rows
      },
      recordCommand: (draft, event: PtyCommandEvent) => {
        const session = draft.sessions.find(item => item.id === event.id)
        if (session === undefined) return
        session.hasShellIntegration = true
        if (event.cwd) session.cwd = event.cwd
        const commands = session.commands ?? (session.commands = [])
        const existingIndex = commands.findIndex(cmd => cmd.id === event.commandId)
        const nextBlock: TerminalCommandBlock = {
          id: event.commandId,
          command: event.command,
          cwd: event.cwd || session.cwd,
          startedAt: event.startedAt,
          ...(event.endedAt !== undefined ? { endedAt: event.endedAt } : {}),
          ...(event.exitCode !== undefined ? { exitCode: event.exitCode } : {}),
          outputTail: event.outputTail,
          phase: event.phase,
        }
        if (existingIndex >= 0) {
          commands[existingIndex] = nextBlock
        } else {
          commands.push(nextBlock)
          if (commands.length > MAX_TERMINAL_COMMANDS) {
            commands.splice(0, commands.length - MAX_TERMINAL_COMMANDS)
          }
        }
        if (event.phase === 'end' && typeof event.exitCode === 'number') {
          session.latestExitCode = event.exitCode
          if (event.exitCode !== 0 && session.dismissedCommandId !== event.commandId) {
            delete session.dismissedCommandId
          }
        }
      },
      dismissFailedCommand: (draft, id: string, commandId: string) => {
        const session = draft.sessions.find(item => item.id === id)
        if (session === undefined) return
        session.dismissedCommandId = commandId
      },
      failCreate: (draft) => {
        draft.createFailed = true
      },
    },
  })
  return {
    spec: inner.spec,
    create(scopeKey?: string) {
      const inst = inner.create(scopeKey)
      const channels = new Map<string, TerminalOutputChannel>()
      const rawClose = inst.actions.close
      const wrappedActions: EngineStoreInstance<TerminalSessionState, TerminalSessionActions>['actions'] = {
        ...inst.actions,
        close: (id: string) => {
          rawClose(id)
          const channel = channels.get(id)
          if (channel !== undefined) {
            channel.dispose()
            channels.delete(id)
          }
        },
      }
      const wrappedInst: EngineStoreInstance<TerminalSessionState, TerminalSessionActions> = {
        ...inst,
        actions: wrappedActions,
      }
      // This handle outlives individual conversation scopes. Only an open PTY
      // needs to receive events while its drawer or surface is unmounted.
      inst.subscribe(() => {
        if (inst.getSnapshot().sessions.length > 0) live.add(wrappedInst)
        else live.delete(wrappedInst)
      })
      instanceByActions.set(wrappedActions, wrappedInst)
      channelsByActions.set(wrappedActions, channels)
      return wrappedInst
    },
    dispatchData(id: string, data: string, seq: number) {
      let consumed = 0
      // An output subscriber can close and reopen its last terminal during delivery.
      for (const inst of [...live]) {
        if (!hasSession(inst.getSnapshot(), id)) continue
        const channels = channelsByActions.get(inst.actions)
        /* v8 ignore next -- create() always registers channelsByActions for every live instance. */
        if (channels === undefined) continue
        const channel = ensureOutputChannel(channels, id)
        if (channel.append(data) && hasSession(inst.getSnapshot(), id)) {
          consumed = seq
        }
      }
      return consumed
    },
    dispatchCommand(event: PtyCommandEvent) {
      for (const inst of [...live]) inst.actions.recordCommand(event)
    },
    dispatchExit(id: string) {
      for (const inst of [...live]) inst.actions.close(id)
    },
    clearOutput(id: string) {
      for (const inst of [...live]) {
        if (!hasSession(inst.getSnapshot(), id)) continue
        channelsByActions.get(inst.actions)?.get(id)?.clear()
      }
    },
  }
}
