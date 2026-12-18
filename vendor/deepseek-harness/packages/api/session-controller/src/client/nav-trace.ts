/**
 * Lightweight, toggleable client-side `navigationId` end-to-end trace ring buffer.
 * Zero overhead when disabled (`window.__DSH_NAV_TRACE__` unset and no `?dshNavTrace=1`).
 *
 * @module @deepseek-ai/dsh-api-session-controller/client/nav-trace
 */

import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionReadTrace } from '../types.ts'

/** End-to-end Renderer + Host timing breakdown for one navigation read or blank ensure. */
export interface ClientNavTraceEntry {
  readonly navigationId: string
  readonly sessionId: SessionId
  readonly endpoint: 'session/readOpen' | 'session/follow' | 'session/ensureBlank' | 'session/readPage'
  readonly clientRequestSentAt: number
  readonly rendererSnapshotReceivedAt: number
  readonly clientRttMs: number
  readonly clientToHostQueueMs?: number
  readonly hostToRendererQueueMs?: number
  readonly host?: SessionReadTrace
}

interface NavTraceGlobal {
  __DSH_NAV_TRACE__?: boolean
  __dshNavTraces?: ClientNavTraceEntry[]
}

const MAX_CLIENT_TRACES = 64
let navTraceSeq = 0

function traceGlobal(): NavTraceGlobal {
  return globalThis as unknown as NavTraceGlobal
}

/** Whether client-side navigation trace capture is enabled. */
export function isClientNavTraceEnabled(): boolean {
  const g = traceGlobal()
  if (g.__DSH_NAV_TRACE__ === true) return true
  try {
    const search = (globalThis as { readonly location?: { readonly search?: string } }).location?.search
    return typeof search === 'string' && search.includes('dshNavTrace=1')
  } catch {
    return false
  }
}

/** Mint a unique, monotonically ordered `navigationId` for correlating Renderer and Host stages. */
export function mintNavigationId(prefix = 'nav'): string {
  navTraceSeq += 1
  return `${prefix}-${Date.now().toString(36)}-${navTraceSeq}`
}

/** Record one completed navigation trace entry in the bounded diagnostic ring buffer. */
export function recordClientNavTrace(entry: ClientNavTraceEntry): void {
  if (!isClientNavTraceEnabled()) return
  const g = traceGlobal()
  const list = g.__dshNavTraces ?? (g.__dshNavTraces = [])
  list.push(entry)
  if (list.length > MAX_CLIENT_TRACES) {
    list.splice(0, list.length - MAX_CLIENT_TRACES)
  }
}

/** Build a complete {@link ClientNavTraceEntry} from send/receive timestamps and an optional Host trace. */
export function buildClientNavTraceEntry(params: {
  readonly navigationId: string
  readonly sessionId: SessionId
  readonly endpoint: ClientNavTraceEntry['endpoint']
  readonly clientRequestSentAt: number
  readonly clientPerfStartMs: number
  readonly host?: SessionReadTrace
}): ClientNavTraceEntry {
  const rendererSnapshotReceivedAt = Date.now()
  const clientRttMs = Number((performance.now() - params.clientPerfStartMs).toFixed(2))
  const host = params.host
  const clientToHostQueueMs = host === undefined
    ? undefined
    : Number(Math.max(0, host.hostRequestReceivedAt - params.clientRequestSentAt).toFixed(2))
  const hostToRendererQueueMs = host === undefined
    ? undefined
    : Number(Math.max(0, rendererSnapshotReceivedAt - host.hostSnapshotSentAt).toFixed(2))
  return {
    navigationId: params.navigationId,
    sessionId: params.sessionId,
    endpoint: params.endpoint,
    clientRequestSentAt: params.clientRequestSentAt,
    rendererSnapshotReceivedAt,
    clientRttMs,
    ...(clientToHostQueueMs === undefined ? {} : { clientToHostQueueMs }),
    ...(hostToRendererQueueMs === undefined ? {} : { hostToRendererQueueMs }),
    ...(host === undefined ? {} : { host }),
  }
}
