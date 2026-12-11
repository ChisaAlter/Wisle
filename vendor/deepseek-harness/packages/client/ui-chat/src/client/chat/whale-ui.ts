import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { ThemeSnapshot } from '@deepseek-ai/dsh-client-ui-theme/client'
import type {} from '@deepseek-ai/dsh-client-ui-surfaces/client'
import type { WhalePanelOperation } from './whale-ui-store.ts'

/** Host acknowledgement of one completed Whale UI action. */
export type WhaleActionResult = { ok: true } | { ok: false; error: string }

/** Source language compiled by the single Whale UI viewer. */
export type WhaleSourceLanguage = 'whale-ui'

/** Persisted render_ui metadata passed by the owning Tool card after successful settlement. */
export interface WhaleUiToolOwner {
  readonly callId: string
  readonly seq: number
  readonly metadata: unknown
}

/** Payload shared when pinning a Whale UI frame into the workbench. */
export interface WhaleUiPanelTarget {
  readonly instanceId: string
  readonly title: string
  readonly code: string
}

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    /** One settled render_ui result, declared by its Tool card and rendered by Whale UI. */
    'tool.call.whale-ui': { kind: 'single'; scope: 'session'; owner: WhaleUiToolOwner }
  }
}

/** Explicit user action emitted by the isolated Whale UI renderer. */
export interface WhaleUiAssistantAction {
  readonly message: string
  readonly formState?: unknown
  readonly context?: unknown
}

/** Assistant-only capabilities, bound to the node's owning Session by its registration. */
export interface WhaleUiInjected {
  hooks: {
    whaleUiTheme: ObservableSnapshot<ThemeSnapshot | null>
    whaleUiLocale: ObservableSnapshot<'zh' | 'en'>
  }
  sendWhaleUiAction(action: WhaleUiAssistantAction): Promise<WhaleActionResult>
  readWhaleUiState(instanceId: string): Record<string, unknown>
  saveWhaleUiState(instanceId: string, state: Record<string, unknown>): void
  pinWhaleUiToPanel?: (target: WhaleUiPanelTarget) => void
}

/** Plain capabilities passed from the Assistant slot into its prose renderer. */
export interface AssistantWhaleUi {
  readonly identity: string
  readonly theme: ThemeSnapshot | null
  readonly locale?: 'zh' | 'en'
  /** Real Session sequence, supplied by the owning Chat node. */
  readonly seq?: number
  readonly send: WhaleUiInjected['sendWhaleUiAction']
  readonly readState: WhaleUiInjected['readWhaleUiState']
  readonly saveState: WhaleUiInjected['saveWhaleUiState']
  readonly publishPanel?: (operation: WhalePanelOperation) => void
  readonly pinToPanel?: WhaleUiInjected['pinWhaleUiToPanel']
}

/** Keep interaction context in the ordinary, replayable user-message path. */
export function whaleUiActionText(action: WhaleUiAssistantAction): string {
  const parts = [action.message]
  if (action.formState !== undefined) parts.push(`Whale UI form state:\n${JSON.stringify(action.formState)}`)
  if (action.context !== undefined) parts.push(`Whale UI context:\n${JSON.stringify(action.context)}`)
  return parts.join('\n\n')
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Read v2 browser-local state.
 * @param instanceId - stable Session, Assistant, block and source-offset identity.
 * @returns the viewer's opaque interaction record, preserving its own state version.
 */
export function readWhaleUiState(instanceId: string): Record<string, unknown> {
  const stored = localStorage.getItem(`whale-ui:state:v2:${instanceId}`)
  if (stored === null) return {}
  const envelope: unknown = JSON.parse(stored)
  if (!record(envelope) || envelope.version !== 2 || !record(envelope.state)) {
    throw new Error('Saved Whale UI state has an unsupported format.')
  }
  return envelope.state
}

/** Persist explicit viewer state synchronously; never persist HTML or application capabilities. */
export function saveWhaleUiState(instanceId: string, state: Record<string, unknown>): void {
  localStorage.setItem(`whale-ui:state:v2:${instanceId}`, JSON.stringify({ version: 2, state }))
}
