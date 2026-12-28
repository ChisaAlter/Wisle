import type {} from '@deepseek-ai/dsh-client-ui-context-menu/client'
/** Register the Chat Conversation target, renderers, stats, and details surface. */
import type {} from '@deepseek-ai/dsh-client-ui-file-drag/client'
import type {} from '@deepseek-ai/dsh-client-product-analytics/client'
import type { Context } from '@deepseek-ai/cordis'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type { SessionBinding } from '@deepseek-ai/dsh-api-session-controller/client'
import { sessionDirectory } from '@deepseek-ai/dsh-api-session-controller/client/directories'
import type { IWorkspaces } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { GroupKey } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { createSnapshotStore, type ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-browser/client'
import type {} from '@deepseek-ai/dsh-client-ui-input-trigger/client'
// The `file` entry of `SidebarRightResourceParamsMap`, which types `{ params: { line } }` below.
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-documentpreview/client'
import { resolveWorkspacePath } from '@deepseek-ai/dsh-util-workspace-path'
// Type-only service and declaration merges used by the apply world.
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import type {
  ChatFlowDataInjected, ChatFlowInjected, ChatNodeInjected, ChatScrollPosition, ChatViewInjected, OpenFileOptions,
  QuotaNoticeInjected, QuotaNoticeState, ResidentChatSessionBinding, ResidentChatViewInjected,
} from './contract/slots.ts'
import type { PropsRenderFactories, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { ChatSnapshot } from './contract/snapshot.ts'
import { EMPTY_CHAT_SNAPSHOT } from './contract/snapshot.ts'
import { ApprovalCommand } from './chat/ApprovalCommand.tsx'
import { sessionFilePath } from './file-path.ts'
import { ResidentChatView } from './chat/ResidentChatView.tsx'
import { ChatFlow } from './chat/ChatFlow.tsx'
import { registerChatNodeRenderers } from './chat/register-node-renderers.ts'
import { UserContent } from './chat/UserContent.tsx'
import { ActivityPill, UsagePill } from './chat/StatsPills.tsx'
import { registerConversationNodes } from './conversation-nodes/register.ts'
import { registerFenceLayers } from './fence/register.ts'
import { QuotaNoticeHost } from './chat/QuotaNoticeHost.tsx'
import { en, ja, es, fr, de, ru, pt, NS, zh } from './locale.ts'
import { TranscriptViewRow, type TranscriptViewRowInjected } from './settings/TranscriptViewRow.tsx'
import { createChatStore } from './stores.ts'
import { TranscriptViewPolicy } from './transcript-view.ts'
import { derivePresentationPolicy } from './presentation-policy.ts'
import { CHAT_SETTINGS_NAMESPACE, DEFAULT_LINK_OPENING, DEFAULT_TRANSCRIPT_VIEW_MODE, type ChatSettings } from '../chat-settings.ts'
import { LinkOpeningRow, type LinkOpeningRowInjected } from './settings/LinkOpeningRow.tsx'
import { PerformanceUsageRow, type PerformanceUsageRowInjected } from './settings/PerformanceUsageRow.tsx'
import { PerformanceUsagePolicy } from './performance-usage.ts'
import { useTurnDataValue } from './chat/use-turn-data.ts'
import { bindDisclosure } from './chat/use-disclosure.ts'
import { useFlowHidden, useMotionHidden } from './chat/flow-motion.ts'

/** Bind group and header visibility to the viewport of one flow render. */
export const CHAT_FLOW_INJECT: ChatFlowInjected = {
  hooks: {
    groupAction: (_standard, { motion }) => function useGroupAction(hidden, reveal) {
      return useFlowHidden(hidden, reveal, motion)
    },
    groupHeaderAction: (_standard, { motion }) => function useGroupHeaderAction(ref, hidden) {
      useMotionHidden(ref, hidden, motion)
    },
  },
}

/** Bind node-local sources and forward the flow's existing visibility hook. */
export const CHAT_NODE_INJECT: ChatNodeInjected = {
  hooks: {
    turnData: (_standard, { turnData }) => function useTurnData(key) {
      return useTurnDataValue(turnData, key)
    },
    disclosure: (_standard, { disclosureReset, disclosureRecord }) => bindDisclosure(disclosureReset, disclosureRecord),
    groupAction: (_standard, { useGroupAction }) => useGroupAction,
    presentation: (_standard, { usePresentation }) => usePresentation,
  },
}

interface WorkspacePathOpener {
  openPath?: (path: string, options?: OpenFileOptions) => Promise<void>
}

/** Services required by the Chat target and its presentation registrations. */
export const inject = [
  'slots', 'sessions', 'uiWorkspace', 'uiSession', 'uiConversation', 'locale',
  'configForms', 'connection', 'remote', 'remote.session', 'sidebarRight', 'fileDrag', 'workspaces',
]

/**
 * Mount all Chat-owned contributions.
 * @param ctx - Client root context.
 */
export function apply(ctx: Context): void {
  const quotaNotice = createSnapshotStore<(QuotaNoticeState & {
    readonly sessionId: SessionId
    readonly turn: number
  }) | null>(null)
  let quotaNoticeSeq = 0
  // Each hold is its own token, so a release can only drop the hold it was
  // issued for: one arriving after a dismissal or a later acquisition leaves
  // that newer hold alone.
  const quotaNoticeHolds = new Set<symbol>()
  const chatSources = new WeakMap<SessionBinding, ObservableSnapshot<ChatSnapshot>>()
  const quotaSubscriptions = new Set<() => Promise<void>>()
  ctx.effect(() => async () => {
    await Promise.all([...quotaSubscriptions].map(dispose => dispose()))
  }, 'ui-chat: live quota notices')
  const chatSource = (binding: SessionBinding): ObservableSnapshot<ChatSnapshot> => {
    let source = chatSources.get(binding)
    if (source === undefined) {
      // One live quota failure publishes one frame-wide notice; history
      // replacement or paging never does, because an old failure scrolling
      // back into view is not news.
      const dispose = binding.ctx.effect(() => {
        // Live quota failures are reported only while a rendering reference retains the Session's Conversation.
        const retainInfo = ctx.sessions.retainInfo(binding.sessionId)
        const retained = (): boolean => ctx.sessions.binding(binding.sessionId) === binding
          && (retainInfo.getSnapshot().retainedFacets?.conversation ?? 0) > 0
        let stopEvents: (() => void) | undefined
        const follow = (): void => {
          if (!retained()) {
            stopEvents?.()
            stopEvents = undefined
            return
          }
          stopEvents ??= binding.eventSource.subscribe(() => {
            // A dispatch in progress keeps calling copied listeners after unsubscription.
            if (!retained()) return
            const { change } = binding.eventSource.getSnapshot()
            if (change.kind !== 'append') return
            for (const { event } of change.entries) {
              if (event.type === 'user/message' && event.data.source.kind === 'user' && 'edit' in event.data.source) {
                const notice = quotaNotice.getSnapshot()
                if (notice?.sessionId === binding.sessionId && notice.turn === event.data.source.edit.turn) {
                  quotaNoticeHolds.clear()
                  quotaNotice.set(null)
                }
              }
              if (event.type !== 'turn/end' || event.data.reason.kind !== 'error') continue
              const { code } = event.data.reason.error
              if (quotaNoticeHolds.size > 0 || (code !== 'QUOTA' && code !== 'ACCOUNT_QUOTA')) continue
              quotaNotice.set({ code, seq: ++quotaNoticeSeq, sessionId: binding.sessionId, turn: event.data.turn })
            }
          })
        }
        const stopRetained = retainInfo.subscribe(follow)
        follow()
        return () => {
          stopRetained()
          stopEvents?.()
          chatSources.delete(binding)
          quotaSubscriptions.delete(dispose)
        }
      }, 'ui-chat: Provider binding quota notices')
      quotaSubscriptions.add(dispose)
      const target = ctx.uiConversation.binding(binding).target('chat')
      source = {
        getSnapshot: () => target.getSnapshot() ?? EMPTY_CHAT_SNAPSHOT,
        subscribe: listener => target.subscribe(listener),
      }
      chatSources.set(binding, source)
    }
    return source
  }
  registerConversationNodes(ctx)
  ctx.uiSession.provide({
    hooks: ['chat'],
    resolve: binding => ({ hooks: { chat: chatSource(binding) } }),
  })

  ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }), 'ui-chat: dictionaries')
  const t = ctx.locale.bind(NS)
  const rawChatStore = createChatStore()
  // A resident view and its session-scoped flow must dispatch against the same live binding.
  const chatStores = new WeakMap<SessionBinding, ReturnType<typeof rawChatStore.create>>()
  const chatStore: ReturnType<typeof createChatStore> = {
    ...rawChatStore,
    create: (scopeKey?: string) => {
      if (scopeKey === undefined) return rawChatStore.create()
      const binding = ctx.sessions.binding(scopeKey as SessionId)
      if (binding === undefined) throw new Error('ui-chat: missing session binding for the Chat store')
      let instance = chatStores.get(binding)
      if (instance === undefined) {
        instance = rawChatStore.create(scopeKey)
        chatStores.set(binding, instance)
      }
      return instance
    },
  }
  const chatScrollPositions = new Map<SessionId, ChatScrollPosition>()
  const chatSettings = ctx.configForms.get<ChatSettings>(CHAT_SETTINGS_NAMESPACE)
  const linkOpening = createSnapshotStore(chatSettings.getSnapshot().value?.linkOpening ?? DEFAULT_LINK_OPENING)
  ctx.effect(() => chatSettings.subscribe(() => {
    const accepted = chatSettings.getSnapshot().value?.linkOpening
    if (accepted !== undefined) linkOpening.set(accepted)
  }))
  ctx.inject(['sidebarRightTabs'], (scope) => {
    const tabs = scope.sidebarRightTabs
    const browserAvailable: ObservableSnapshot<boolean> = {
      getSnapshot: () => tabs.get('browser') !== undefined,
      subscribe: listener => tabs.subscribe(listener),
    }
    scope.slots.inject('settings.conversation.item', () => scope.slots.register({
      name: 'settings.conversation.item',
      id: 'link-opening',
      order: 30,
      locale: NS,
      inject: (): LinkOpeningRowInjected => ({
        hooks: { linkOpening, browserAvailable },
        setLinkOpening: (destination) => {
          linkOpening.set(destination)
          void chatSettings.set('linkOpening', destination).catch((_error: unknown) => {
            // The local choice remains usable when persistence is unavailable.
          })
        },
      }),
    }, LinkOpeningRow))
  })
  const transcriptView = new TranscriptViewPolicy(chatSettings, 'dshDesktop' in globalThis ? 'standard' : DEFAULT_TRANSCRIPT_VIEW_MODE)
  const presentation = derivePresentationPolicy(transcriptView.mode, transcriptView.collapseTiming, transcriptView.foldedReplies)
  const performancePolicy = new PerformanceUsagePolicy(chatSettings)
  ctx.effect(() => () => { transcriptView.dispose(); performancePolicy.dispose() })
  const performanceUsage = performancePolicy.mode
  registerChatNodeRenderers(ctx, performanceUsage)
  ctx.slots.registerFactory({
    name: 'conversation.chat.user.content', scope: 'session', locale: NS,
    children: { 'conversation.chat.user.images': { kind: 'single', scope: 'session' } },
  }, UserContent)

  ctx.slots.inject('settings.general.group.display.item', () => ctx.slots.register({
    name: 'settings.general.group.display.item',
    id: 'performance-usage',
    order: 30,
    locale: NS,
    inject: (): PerformanceUsageRowInjected => ({
      hooks: { performanceUsage },
      setPerformanceUsage: (mode) => { performancePolicy.setMode(mode) },
    }),
  }, PerformanceUsageRow))

  ctx.slots.inject('settings.conversation.item', () => ctx.slots.register({
    name: 'settings.conversation.item',
    id: 'transcript-view',
    order: 20,
    locale: NS,
    inject: (): TranscriptViewRowInjected => ({
      hooks: {
        transcriptView: transcriptView.mode,
        collapseTiming: transcriptView.collapseTiming,
        foldedReplies: transcriptView.foldedReplies,
      },
      setTranscriptView: (mode) => { transcriptView.setMode(mode) },
      setCollapseTiming: (timing) => { transcriptView.setCollapseTiming(timing) },
      setFoldedReplies: (replies) => { transcriptView.setFoldedReplies(replies) },
    }),
  }, TranscriptViewRow))

  const connectionState = (ctx.get('connection') as ConnectionHandle).state
  const nodeSources = (binding: SessionBinding): Pick<ChatViewInjected, 'keyedHooks'> => {
    const chat = chatSource(binding)
    const conversation = ctx.uiConversation.binding(binding)
    return {
      keyedHooks: {
        chatNode: key => chat.getSnapshot().nodes.source(key),
        chatNodeBottom: key => chat.getSnapshot().nodes.bottomSource(key),
        chatNodeProcess: key => chat.getSnapshot().nodes.processSource(key),
        chatGroup: key => conversation.snapshot.getSnapshot().views.grouped('chat')?.groupSource(key as GroupKey),
      },
    }
  }

  ctx.slots.inject('conversation.chat.flow', () => ctx.slots.register({
    name: 'conversation.chat.flow', locale: NS, store: chatStore,
    children: {
      'conversation.chat.node': { kind: 'keyed', scope: 'session', inject: CHAT_NODE_INJECT },
    },
    inject: (sessionId: SessionId): ChatFlowDataInjected => {
      const binding = ctx.sessions.binding(sessionId)
      if (binding === undefined) throw new Error(`ui-chat: unknown session "${sessionId}"`)
      return { ...nodeSources(binding), hooks: { presentation, connectionState } }
    },
  }, ChatFlow))

  const buildSessionCallbacks = (binding: SessionBinding) => {
    const sessionId = binding.sessionId
    const session = binding.session
    const chat = chatSource(binding)
    return {
      dispatchInteraction: (gesture: Parameters<ChatViewInjected['dispatchInteraction']>[0]) =>
        ctx.uiConversation.interactions.dispatch(sessionId, gesture),
      openFile: async (path: string, options?: OpenFileOptions) => {
        const directory = sessionDirectory(ctx.sessions, sessionId)
        const workspaces = ctx.workspaces as IWorkspaces & WorkspacePathOpener
        const openPath = workspaces.openPath
        if (typeof openPath !== 'function') throw new Error('workspace path opener is unavailable')
        await openPath.call(workspaces, resolveWorkspacePath(directory, path), {
          ...options,
          sessionId,
        })
      },
      resolveFilePath: sessionFilePath(ctx, sessionId),
      openExternalLink: (url: string) => {
        const desktopShell = (window as Window & { shell?: { previewOpen?: unknown } }).shell
        if (linkOpening.getSnapshot() === 'sidebar' && typeof desktopShell?.previewOpen === 'function') {
          try {
            sessionStorage.setItem('dshd-pending-preview-url', url)
            sessionStorage.removeItem('dshd-pending-preview-presentation')
            sessionStorage.setItem('dshd-pending-preview-session', sessionId)
          } catch { /* Browser also receives the event. */ }
          window.dispatchEvent(new CustomEvent('dshd-open-surface', { detail: { kind: 'preview', url, sessionId } }))
          return
        }
        if (linkOpening.getSnapshot() === 'sidebar' && ctx.get('sidebarRightTabs')?.get('browser') !== undefined) {
          ctx.sidebarRight.openTab('browser', { params: { url } })
        } else {
          window.open(url, '_blank', 'noopener,noreferrer')
        }
      },
      retryHistory: async () => {
        if (ctx.sessions.binding(sessionId) !== binding || session.getSnapshot().openState !== 'error') return
        // A connected reference reopens only the failed event stream. Never resubmit a prompt.
        await ctx.sessions.using(sessionId, { source: 'controllerOperation' }, () => {})
      },
      loadOlder: () => { void session.loadOlder({ deferConsumption: true }) },
      consumeOlder: () => session.consumeOlder(),
      loadThrough: (seq: Parameters<ChatViewInjected['loadThrough']>[0]) => session.loadThrough(seq),
      loadImage: Object.assign(
        (attachment: ImageAttachmentRef) => ctx.uiConversation.imageUrl(sessionId, attachment),
        { peek: (attachment: ImageAttachmentRef) => ctx.uiConversation.peekImageUrl(sessionId, attachment) },
      ),
      chatScroll: {
        save: (position: ChatScrollPosition | null) => {
          if (position === null) chatScrollPositions.delete(sessionId)
          else {
            const snapshot = chat.getSnapshot()
            let location = snapshot.nodes.get(position.anchorKey)?.location
            if (location !== undefined && location.kind !== 'step' && location.kind !== 'turn') {
              // An input row precedes the Turn it starts; borrow that Turn so trimmed history can be paged back.
              const anchorIndex = snapshot.order.indexOf(position.anchorKey)
              for (const key of anchorIndex < 0 ? [] : snapshot.order.slice(anchorIndex + 1)) {
                const next = snapshot.nodes.get(key)?.location
                if (next?.kind !== 'step' && next?.kind !== 'turn') continue
                location = next
                break
              }
            }
            const turn = location?.kind === 'step' || location?.kind === 'turn' ? location.turn
              : position.anchorTurn === undefined ? undefined : snapshot.timeline.turns.get(position.anchorTurn)
            const seq = turn?.start?.seq ?? turn?.end?.seq
            if (turn !== undefined && seq !== undefined) {
              chatScrollPositions.set(sessionId, {
                ...position, history: { turn: turn.turn, seq },
              })
            } else {
              const previous = chatScrollPositions.get(sessionId)
              const inherited = position.history ?? (
                previous?.history !== undefined
                  && (previous.anchorKey === position.anchorKey
                    || (position.anchorTurn !== undefined && previous.history.turn === position.anchorTurn))
                  ? previous.history
                  : undefined
              )
              chatScrollPositions.set(sessionId, inherited === undefined ? position : { ...position, history: inherited })
            }
          }
        },
        read: () => chatScrollPositions.get(sessionId) ?? null,
      },
      forkAt: (seq: number) => {
        const turn = [...chat.getSnapshot().timeline.turns.values()].find(turn => turn.end?.seq === seq)
        const messageId = turn?.data.get('turn-tail')?.closing?.finalNode.messageId
        const onCreated = (childId: SessionId) => {
          ctx.get('productAnalytics')?.track('branch_session_click', { session_id: childId, parent_session_id: sessionId, ...messageId === undefined ? {} : { parent_message_id: messageId }, click_position: 'footer' })
        }
        const resolveSessionFork = (ctx.uiWorkspace as {
          resolveSessionFork?: (id: SessionId) => ((options?: {
            atSeq?: number
            increaseTitle?: boolean
            onCreated?: (childId: SessionId) => void
            open?: boolean
          }) => Promise<SessionId>) | undefined
        }).resolveSessionFork
        const ownerFork = typeof resolveSessionFork === 'function'
          ? resolveSessionFork.call(ctx.uiWorkspace, sessionId)
          : undefined
        const forked = ownerFork !== undefined
          ? ownerFork({ atSeq: seq, increaseTitle: true, onCreated, open: true })
          : ctx.uiWorkspace.forkSession(sessionId, onCreated, { atSeq: seq })
        forked
          .then((childId) => { ctx.uiWorkspace.openSession(childId) })
          .catch(() => {
            // Fork or child-title failure leaves the source view unchanged.
          })
      },
    }
  }

  const residentBindings = new WeakMap<SessionBinding, ResidentChatSessionBinding>()
  const resolveChatSession = (sessionId: SessionId | undefined): ResidentChatSessionBinding | undefined => {
    if (sessionId === undefined) return undefined
    const binding = ctx.sessions.binding(sessionId)
    if (binding === undefined) return undefined
    let cached = residentBindings.get(binding)
    if (cached === undefined) {
      const storeInstance = chatStore.create(sessionId)
      const callbacks = buildSessionCallbacks(binding)
      cached = {
        sessionId,
        session: binding.session,
        chat: chatSource(binding),
        conversation: ctx.uiConversation.binding(binding).snapshot,
        projection: (key: string) => binding.session.projections.faceOf(key),
        store: storeInstance.store,
        actions: storeInstance.actions,
        ...callbacks,
      }
      residentBindings.set(binding, cached)
    }
    return cached
  }
  const subscribeChatSessions = (listener: () => void): (() => void) => {
    const offMain = ctx.uiSession.adapter.current.subscribe(listener)
    const offList = ctx.sessions.list.subscribe(listener)
    return () => {
      offMain()
      offList()
    }
  }

  ctx.slots.registerFactory({
    name: 'conversation.chat.surface',
    scope: 'root',
    locale: NS,
    children: {
      'conversation.chat.flow': { kind: 'single', scope: 'session', inject: CHAT_FLOW_INJECT },
      'conversation.image.preview': { kind: 'single', scope: 'session' },
      'conversation.chat.text-interaction': { kind: 'keyed', scope: 'session' },
      'conversation.chat.markdown.fence': { kind: 'hoc', scope: 'session' },
      'conversation.chat.aside': { kind: 'single', scope: 'session' },
    },
    inject: (): ResidentChatViewInjected => ({
      fileDrag: ctx.fileDrag.actions,
      hooks: { presentation, interactionIds: ctx.uiConversation.interactions },
      resolveChatSession,
      subscribeChatSessions,
      FreezeScopeBinding: ctx.slots.FreezeScopeBinding,
    }),
  }, ResidentChatView)

  function ResidentChatViewEntry(props: PropsRuntime<'conversation.view.resident'> & PropsRenderFactories) {
    return props.renderFactorySlot('conversation.chat.surface', {
      sessionId: props.sessionId,
      active: props.active,
      inspectCall: props.inspectCall,
      inspectRequest: props.inspectRequest,
      viewRequest: props.viewRequest,
      openView: props.openView,
      completeViewRequest: props.completeViewRequest,
    })
  }

  function LegacyChatViewEntry(props: PropsRuntime<'conversation.view'> & PropsRenderFactories) {
    return props.renderFactorySlot('conversation.chat.surface', {
      sessionId: props.sessionId,
      active: true,
      inspectCall: props.inspectCall,
      inspectRequest: props.inspectRequest,
      viewRequest: props.viewRequest,
      openView: props.openView,
      completeViewRequest: props.completeViewRequest,
    })
  }

  ctx.slots.inject('conversation.view.resident', () => ctx.slots.register({
    name: 'conversation.view.resident',
    id: 'chat',
    order: 0,
    label: () => t('view.chat'),
    locale: NS,
  }, ResidentChatViewEntry))

  ctx.slots.inject('conversation.view', () => ctx.slots.register({
    name: 'conversation.view',
    id: 'chat',
    order: 0,
    label: () => t('view.chat'),
    locale: NS,
    store: chatStore,
    inject: (sessionId: SessionId): ChatViewInjected => {
      const binding = ctx.sessions.binding(sessionId)
      if (binding === undefined) throw new Error(`ui-chat: unknown session "${sessionId}"`)
      return {
        ...nodeSources(binding),
        fileDrag: ctx.fileDrag.actions,
        hooks: { presentation, interactionIds: ctx.uiConversation.interactions },
        ...buildSessionCallbacks(binding),
      }
    },
  }, LegacyChatViewEntry))
  registerFenceLayers(ctx)

  // The quota notice host lives in the frame-wide layer so a notice outlives
  // the Chat panel that reported it. Its chain child lets a package with a
  // billing surface claim the one live notice without importing Chat.
  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay', id: 'chat.quota-notice', locale: NS,
    children: { 'shell.quota-notice': { kind: 'chain', scope: 'root' } },
    inject: (): QuotaNoticeInjected => ({
      hooks: { notice: quotaNotice },
      dismissNotice: () => { quotaNoticeHolds.clear(); quotaNotice.set(null) },
      keepNoticeOpen: () => {
        // Nothing live to retain: later failures must still publish.
        if (quotaNotice.getSnapshot() === null) return () => {}
        const token = Symbol('ui-chat quota notice hold')
        quotaNoticeHolds.add(token)
        return () => { quotaNoticeHolds.delete(token) }
      },
    }),
  }, QuotaNoticeHost))

  // One dock entry per pill, so a plugin replaces or adds a single pill by id.
  const statPillInject = () => ({ hooks: { performanceUsage } })
  ctx.slots.inject('conversation.composer.dock', function* () {
    yield ctx.slots.register({
      name: 'conversation.composer.dock', id: 'activity', order: 0, locale: NS, residency: 'rebind', inject: statPillInject,
    }, ActivityPill)
    yield ctx.slots.register({
      name: 'conversation.composer.dock', id: 'usage', order: 1, locale: NS, residency: 'rebind', inject: statPillInject,
    }, UsagePill)
  })

  ctx.slots.inject('conversation.approval.detail', () =>
    ctx.slots.register({ name: 'conversation.approval.detail' }, ApprovalCommand))

}
