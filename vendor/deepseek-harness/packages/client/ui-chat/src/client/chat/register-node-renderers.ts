import type { Context } from '@deepseek-ai/cordis'
import { createSnapshotStore, type ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { ThemeSnapshot } from '@deepseek-ai/dsh-client-ui-theme/client'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { compactionRows } from './compaction-preview.ts'
import type { PerformanceUsageMode } from '../../chat-settings.ts'
import type { ChatPresentationPolicy } from '../presentation-policy.ts'
import { NS } from '../locale.ts'
import { AssistantNodeView, type AssistantNodeInjected } from './AssistantNodeView.tsx'
import { sessionFilePath } from '../file-path.ts'
import { CommandNodeView, ManualCompactionNodeView } from './CommandNodeView.tsx'
import {
  CompactionNodeView, ContextMessageNodeView, InheritedHistoryNodeView, RetryNodeView, TurnErrorNodeView,
  TurnMaxTokensNodeView, UnknownNodeView, SteeringMessageNodeView, UserMessageNodeView,
} from './MessageItem.tsx'
import { DefaultReasoningBody, ReasoningContent } from './ReasoningContent.tsx'
import { SystemPromptNodeView } from './SystemPromptRow.tsx'
import { TurnProcessNodeView } from './TurnProcessNodeView.tsx'
import { TurnTailNodeView } from './TurnTailNodeView.tsx'
import { TurnTriggerNodeView } from './TurnTriggerNodeView.tsx'
import {
  openUiActionText,
  readOpenUiState,
  saveOpenUiState,
  validateWorkspaceSavePath,
  type OpenUiInjected,
  type WhaleActionResult,
} from './openui.ts'
import { createWhaleUiStore } from './whale-ui-store.ts'
import { WhaleUiPanel } from './WhaleUiPanel.tsx'
import { WhaleUiToolView } from './WhaleUiPanelToolView.tsx'
import { WhaleUiSurfaceView } from './WhaleUiSurfaceView.tsx'

/**
 * Register this package's business renderers behind the keyed Chat Node seat.
 * Renderers whose output depends on the work-details mode receive the policy
 * through their own registration; the seat and the other renderers do not.
 * @param ctx - owning UI Conversation context.
 * @param performanceUsage - live statistics detail preference.
 * @param presentation - live presentation policy.
 */
export function registerChatNodeRenderers(
  ctx: Context,
  performanceUsage: ObservableSnapshot<PerformanceUsageMode>,
  presentation: ObservableSnapshot<ChatPresentationPolicy>,
): void {
  const injectCompaction = compactionRows(ctx)
  ctx.effect(() => ctx.slots.registerFactory({
    name: 'conversation.chat.reasoning.content',
    scope: 'root',
    locale: NS,
  }, ReasoningContent))
  ctx.slots.inject('conversation.chat.reasoning.body', () => ctx.slots.register({
    name: 'conversation.chat.reasoning.body',
    priority: 100,
  }, DefaultReasoningBody))
  const openUiTheme = createSnapshotStore<ThemeSnapshot | null>(null)
  ctx.inject(['theme'], (child) => {
    openUiTheme.set(child.theme.getTheme())
    child.on('theme/change', snapshot => { openUiTheme.set(snapshot) })
  })
  const openUiLocale = createSnapshotStore<'zh' | 'en'>(ctx.locale.getLocale().active.startsWith('zh') ? 'zh' : 'en')
  ctx.on('locale/change', snapshot => { openUiLocale.set(snapshot.active.startsWith('zh') ? 'zh' : 'en') })
  const whaleUiStore = createWhaleUiStore()
  const injectWhaleUi = (sessionId: SessionId | undefined): OpenUiInjected => {
    const binding = sessionId === undefined ? undefined : ctx.sessions.binding(sessionId)
    const resolveCwd = (): string | undefined => {
      if (sessionId === undefined) return undefined
      const summary = ctx.sessions.list.getSnapshot().byId[sessionId]
      return summary?.presentation?.workingDirectory ?? summary?.cwd
    }
    const desktopShell = (): {
      writeFile?: (cwd: string, relativePath: string, content: string) => Promise<{ ok?: boolean; error?: string } | undefined>
    } | undefined => (typeof window === 'undefined' ? undefined : (window as Window & {
      shell?: {
        writeFile?: (cwd: string, relativePath: string, content: string) => Promise<{ ok?: boolean; error?: string } | undefined>
      }
    }).shell)

    return {
      hooks: { openUiTheme, openUiLocale },
      readOpenUiState,
      saveOpenUiState,
      sendOpenUiAction: async (action): Promise<WhaleActionResult> => {
        if (sessionId === undefined || binding === undefined || ctx.sessions.binding(sessionId) !== binding) {
          return { ok: false, error: 'The Whale UI conversation is no longer available.' }
        }
        const result = await binding.session.prompt([{ type: 'text', text: openUiActionText(action) }], 'queue')
        return result.ok ? { ok: true } : { ok: false, error: result.error.message }
      },
      openWorkspaceFile: async (relativePath, options): Promise<WhaleActionResult> => {
        window.dispatchEvent(new CustomEvent('dshd-open-surface', {
          detail: {
            kind: 'file',
            relativePath,
            ...(options?.line === undefined ? {} : { revealLine: options.line }),
            ...(sessionId === undefined ? {} : { sessionId }),
          },
        }))
        return { ok: true }
      },
      openWorkspaceDiff: async (relativePath): Promise<WhaleActionResult> => {
        window.dispatchEvent(new CustomEvent('dshd-open-surface', {
          detail: {
            kind: 'diff',
            ...(relativePath ? { relativePath } : {}),
            ...(sessionId === undefined ? {} : { sessionId }),
          },
        }))
        return { ok: true }
      },
      saveWorkspaceFile: async (relativePath, content): Promise<WhaleActionResult> => {
        const normalized = validateWorkspaceSavePath(relativePath)
        if (normalized === null) {
          return { ok: false, error: 'Save path must stay inside the workspace and outside .git.' }
        }
        const cwd = resolveCwd()
        if (typeof cwd !== 'string' || cwd.length === 0) {
          return { ok: false, error: 'No workspace directory is available for this session.' }
        }
        const writeFile = desktopShell()?.writeFile
        if (typeof writeFile !== 'function') {
          return { ok: false, error: 'Workspace file saving is only available in Wisle desktop.' }
        }
        const result = await writeFile(cwd, normalized, content)
        if (result?.ok === true) return { ok: true }
        return { ok: false, error: result?.error ?? 'Failed to save file.' }
      },
      pinWhaleUiToPanel: (target) => {
        window.dispatchEvent(new CustomEvent('dshd-open-surface', {
          detail: {
            kind: 'whale-ui',
            instanceId: target.instanceId,
            title: target.title,
            code: target.code,
            ...(sessionId === undefined ? {} : { sessionId }),
          },
        }))
      },
      popOutWhaleUi: (target) => {
        window.dispatchEvent(new CustomEvent('dshd-whale-ui-popout', {
          detail: {
            instanceId: target.instanceId,
            title: target.title,
            code: target.code,
            ...(sessionId === undefined ? {} : { sessionId }),
          },
        }))
      },
    }
  }
  ctx.slots.inject('surfaces.whale-ui', () => ctx.slots.register({
    name: 'surfaces.whale-ui',
    locale: NS,
    inject: injectWhaleUi,
  }, WhaleUiSurfaceView))
  ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
    name: 'conversation.input.dock',
    id: 'whale-ui',
    order: 30,
    locale: NS,
    store: whaleUiStore,
    inject: injectWhaleUi,
  }, WhaleUiPanel))
  ctx.slots.inject('tool.call.whale-ui', () => ctx.slots.register({
    name: 'tool.call.whale-ui',
    locale: NS,
    store: whaleUiStore,
    inject: injectWhaleUi,
  }, WhaleUiToolView))
  ctx.slots.inject('conversation.chat.node', () => ctx.slots.register({
    name: 'conversation.chat.node',
    key: 'user',
    locale: NS,
    children: {
      'conversation.chat.user-actions': { kind: 'list', scope: 'session' },
      'conversation.chat.user-editor': { kind: 'single', scope: 'session' },
      'conversation.chat.user.before': { kind: 'chain', scope: 'session' },
    },
  }, UserMessageNodeView))
  ctx.slots.inject('conversation.chat.node', () => ctx.slots.register(
    { name: 'conversation.chat.node', key: 'steering', locale: NS }, SteeringMessageNodeView))
  ctx.slots.inject('conversation.chat.node', () => ctx.slots.register(
    { name: 'conversation.chat.node', key: 'context', locale: NS }, ContextMessageNodeView))
  ctx.slots.inject('conversation.chat.node', () => ctx.slots.register(
    { name: 'conversation.chat.node', key: 'turn-trigger', locale: NS }, TurnTriggerNodeView))
  ctx.slots.inject('conversation.chat.node', () => ctx.slots.register(
    { name: 'conversation.chat.node', key: 'system-prompt', locale: NS }, SystemPromptNodeView))
  ctx.slots.inject('conversation.chat.node', () => ctx.slots.register({
    name: 'conversation.chat.node',
    key: 'assistant-step',
    locale: NS,
    children: {
      'conversation.chat.reasoning.body': { kind: 'single', scope: 'session' },
      'conversation.chat.message.images': { kind: 'single', scope: 'session' },
    },
    store: whaleUiStore,
    inject: (sessionId): AssistantNodeInjected => ({
      ...injectWhaleUi(sessionId),
      hooks: { presentation, openUiTheme, openUiLocale },
      resolveFilePath: sessionFilePath(ctx, sessionId),
      fileMentions: (owner, getFileTriggerProps) => ctx.get('chatFileMentions')?.forClosing(owner, sessionId, getFileTriggerProps),
    }),
  }, AssistantNodeView))
  ctx.slots.inject('conversation.chat.node', () => ctx.slots.register({
    name: 'conversation.chat.node',
    key: 'command',
    locale: NS,
    children: { 'conversation.chat.commandview': { kind: 'keyed', scope: 'session' } },
  }, CommandNodeView))
  ctx.slots.inject('conversation.chat.node', () => ctx.slots.register(
    { name: 'conversation.chat.node', key: 'manual-compaction', locale: NS, inject: injectCompaction }, ManualCompactionNodeView))
  ctx.slots.inject('conversation.chat.node', () => ctx.slots.register(
    { name: 'conversation.chat.node', key: 'compaction', locale: NS, inject: injectCompaction }, CompactionNodeView))
  ctx.slots.inject('conversation.chat.node', () => ctx.slots.register(
    { name: 'conversation.chat.node', key: 'inherited-history', locale: NS }, InheritedHistoryNodeView))
  ctx.slots.inject('conversation.chat.node', () => ctx.slots.register(
    { name: 'conversation.chat.node', key: 'model-retry', locale: NS }, RetryNodeView))
  ctx.slots.inject('conversation.chat.node', () => ctx.slots.register(
    { name: 'conversation.chat.node', key: 'turn-error', locale: NS }, TurnErrorNodeView))
  ctx.slots.inject('conversation.chat.node', () => ctx.slots.register(
    { name: 'conversation.chat.node', key: 'turn-max-tokens', locale: NS }, TurnMaxTokensNodeView))
  ctx.slots.inject('conversation.chat.node', () => ctx.slots.register(
    { name: 'conversation.chat.node', key: 'turn-process', locale: NS }, TurnProcessNodeView))
  ctx.slots.inject('conversation.chat.node', () => ctx.slots.register({
    name: 'conversation.chat.node',
    key: 'turn-tail',
    locale: NS,
    inject: () => ({ hooks: { performanceUsage } }),
    children: {
      'conversation.chat.turnTail': { kind: 'list', scope: 'session' },
      'conversation.chat.assistant-actions': { kind: 'list', scope: 'session' },
    },
  }, TurnTailNodeView))
  ctx.slots.inject('conversation.chat.node', () => ctx.slots.register(
    { name: 'conversation.chat.node', key: 'unknown', locale: NS }, UnknownNodeView))
}
