import type { Context } from '@deepseek-ai/cordis'
import { createSnapshotStore, type ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { ThemeSnapshot } from '@deepseek-ai/dsh-client-ui-theme/client'
import type { SessionBinding } from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type { IConversation } from '@deepseek-ai/dsh-client-ui-conversation/client'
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
  formatActiveWhaleUiState,
  whaleUiActionText,
  readWhaleUiState,
  saveWhaleUiState,
  type WhaleUiInjected,
  type WhaleActionResult,
} from './whale-ui.ts'
import { createWhaleUiStore } from './whale-ui-store.ts'
import { WhaleUiPanel } from './WhaleUiPanel.tsx'
import { WhaleUiToolView } from './WhaleUiPanelToolView.tsx'
import { WhaleUiSurfaceView, WhaleUiSidebarTab, WhaleUiSidebarTitle } from './WhaleUiSurfaceView.tsx'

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
  const whaleUiTheme = createSnapshotStore<ThemeSnapshot | null>(null)
  ctx.inject(['theme'], (child) => {
    whaleUiTheme.set(child.theme.getTheme())
    child.on('theme/change', snapshot => { whaleUiTheme.set(snapshot) })
  })
  const whaleUiLocale = createSnapshotStore<'zh' | 'en'>(ctx.locale.getLocale().active.startsWith('zh') ? 'zh' : 'en')
  ctx.on('locale/change', snapshot => { whaleUiLocale.set(snapshot.active.startsWith('zh') ? 'zh' : 'en') })
  const whaleUiStore = createWhaleUiStore()
  const activeWhaleUiBindings = new Set<SessionBinding>()
  const whaleUiPromptDisposers = new Map<SessionBinding, () => void>()
  let activeConversation: IConversation | undefined
  const attachWhaleUiPromptContext = (binding: SessionBinding): void => {
    const promptContext = activeConversation?.promptContext
    if (promptContext === undefined || whaleUiPromptDisposers.has(binding)) return
    const dispose = promptContext.register(
      binding.sessionId,
      'whale-ui',
      () => formatActiveWhaleUiState(binding.sessionId),
    )
    whaleUiPromptDisposers.set(binding, dispose)
  }
  const trackWhaleUiPromptSession = (binding: SessionBinding): void => {
    if (!activeWhaleUiBindings.has(binding)) {
      activeWhaleUiBindings.add(binding)
      binding.ctx.effect(() => () => {
        activeWhaleUiBindings.delete(binding)
        const dispose = whaleUiPromptDisposers.get(binding)
        whaleUiPromptDisposers.delete(binding)
        dispose?.()
      }, 'ui-chat: whale-ui prompt context')
    }
    attachWhaleUiPromptContext(binding)
  }
  ctx.inject(['conversation'], (child) => {
    activeConversation = child.conversation
    for (const binding of activeWhaleUiBindings) attachWhaleUiPromptContext(binding)
    child.effect(() => () => {
      if (activeConversation === child.conversation) activeConversation = undefined
      for (const dispose of whaleUiPromptDisposers.values()) dispose()
      whaleUiPromptDisposers.clear()
    }, 'ui-chat: whale-ui prompt context registry')
  })
  const injectWhaleUi = (sessionId: SessionId | undefined): WhaleUiInjected => {
    const binding = sessionId === undefined ? undefined : ctx.sessions.binding(sessionId)
    if (binding !== undefined) trackWhaleUiPromptSession(binding)

    return {
      hooks: { whaleUiTheme, whaleUiLocale },
      readWhaleUiState,
      saveWhaleUiState,
      sendWhaleUiAction: async (action): Promise<WhaleActionResult> => {
        if (sessionId === undefined || binding === undefined || ctx.sessions.binding(sessionId) !== binding) {
          return { ok: false, error: 'The Whale UI conversation is no longer available.' }
        }
        const result = await binding.session.prompt([{ type: 'text', text: whaleUiActionText(action) }], 'queue')
        return result.ok ? { ok: true } : { ok: false, error: result.error.message }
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
    }
  }
  ctx.inject(['sidebarRightTabs'], (scope) => {
    const key = '@deepseek-ai/dsh-client-ui-chat/whale-ui'
    const t = scope.locale.bind(NS)
    scope.effect(() => scope.sidebarRightTabs.register({
      id: key, kind: 'whale-ui', priority: 'builtin', title: () => t('whaleUi.title'),
    }), 'ui-chat: Whale UI cards')
    scope.slots.inject('sidebar.right.pane.tab', () => scope.slots.register({
      name: 'sidebar.right.pane.tab', key, locale: NS, inject: injectWhaleUi,
    }, WhaleUiSidebarTab))
    scope.slots.inject('sidebar.right.pane.tab.title', () => scope.slots.register({
      name: 'sidebar.right.pane.tab.title', key, locale: NS,
    }, WhaleUiSidebarTitle))
  })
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
      hooks: { presentation, whaleUiTheme, whaleUiLocale },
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
