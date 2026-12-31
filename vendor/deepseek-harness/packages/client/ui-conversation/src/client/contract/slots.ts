/** Target-neutral Conversation slot declarations and composed component props. */
import type { ReactNode, RefObject } from 'react'
import type { FileAttachmentRef, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { SessionSnapshot, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { FileUploadReceiptId } from '@deepseek-ai/dsh-client-file-upload/client'
import type { FileDragActions, ImageLightboxLabels } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { WorkspaceSnapshot } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type {
  MaybeSnapshotSelectorHook, ObservableSnapshot, SnapshotSelectorHook,
} from '@deepseek-ai/dsh-client-store'
import type {
  ChildrenDecl, FactoryComponentPropsOf, FactoryLocalComponentPropsOf,
  HostObservable, InjectFace, PropsLocale, PropsRenderFactories, PropsRenderSlots, PropsRuntime, PropsStore,
  SessionMaybeStandardProps,
} from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionPendingInteraction } from '@deepseek-ai/dsh-client-ui-session/client'
import type {
  LayoutChromeSnapshot, ShellModeSnapshot, UseLayoutChrome, UseShellMode,
} from '@deepseek-ai/dsh-client-ui-layout/client'
import type { SessionId, SessionSeq } from '@deepseek-ai/dsh-session/types'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import type { ComposerBeamStyle, TypingFxStyle } from '../../submission-settings.ts'
import type { ComposerBlock } from './composer-blocks.ts'
import type { DraftAttachmentId, InputActions, InputNotice, InputState } from './input.ts'
import type { ComposerKeyboard, DraftSnapshot, EditSelection } from './draft-editor.ts'
import type { createConversationStore } from '../stores.ts'
import type { BusyEnterBehavior } from './composer-submission.ts'
import type { ConversationSnapshot } from './snapshot.ts'
import type { ConversationFocus, ConversationViewRequest, ViewTab } from './views.ts'
import type { UserTextDocumentInput, UserTextEvaluator, UserTextId, UserTextNode } from './user-text.ts'
import type { SurfaceSessionResolver } from '../skeleton/surface-session.ts'

declare module '@deepseek-ai/dsh-client-ui-context-menu/client' {
  interface ContextMenuTargetMap {
    /** Session Header More menu, independent of Session-row and title context actions. */
    sessionHeader: { readonly sessionId: SessionId }
  }
}

/** Browser-owned draft attachment that has not crossed the durable Host boundary. */
export type ComposerAttachment = ComposerImageAttachment | ComposerFileAttachment

/**
 * Browser-owned image. An ordinary Session's draft uploads it to the Host as
 * soon as it is added, and the prompt cites the receipt; a subagent
 * continuation's draft base64-encodes it into the prompt at send time.
 */
export interface ComposerImageAttachment {
  kind: 'image'
  id: DraftAttachmentId
  file: File
  previewUrl: string
  /** Intrinsic pixel width, filled asynchronously by the intake header probe. */
  width?: number
  /** Intrinsic pixel height, filled asynchronously by the intake header probe. */
  height?: number
}

/** Browser-owned generic file whose bytes upload to the Host as soon as it is picked. */
export interface ComposerFileAttachment {
  kind: 'file'
  id: DraftAttachmentId
  file: File
}

/**
 * Upload lifecycle of one draft that uploads when it is added, not on send:
 * every file draft, and every image draft of an ordinary Session. A failed
 * upload the Host refused keeps the attachment refusal `reason`, because
 * retrying the same bytes cannot succeed.
 */
export type DraftFileUpload =
  | { readonly status: 'uploading'; readonly loaded: number; readonly total?: number }
  | { readonly status: 'ready'; readonly receiptId: FileUploadReceiptId; readonly file: FileAttachmentRef }
  | { readonly status: 'ready'; readonly receiptId: FileUploadReceiptId; readonly image?: ImageAttachmentRef }
  | { readonly status: 'error'; readonly message: string; readonly reason?: string }

/** Per-draft upload states keyed by draft attachment id. */
export type DraftFileUploads = Readonly<Record<string, DraftFileUpload>>

/** Input state handed to the optional attachment presentation plugin. */
export interface ComposerAttachmentsOwnerProps {
  /** Browser-owned draft attachments in input order. */
  attachments: readonly ComposerAttachment[]
  /** Whether a document-level file drop may add attachments now. */
  canAcceptDrop: boolean
  /**
   * Add one dropped batch through the composer's validation path.
   * @param files - dropped, pasted, or picked browser files in source order.
   * @param directories - members of `files` the drop source identified as directories.
   */
  onAddFiles: (files: readonly File[], directories?: ReadonlySet<File>) => void
  /** Remove one draft attachment through the Conversation service. */
  onRemoveAttachment: (id: DraftAttachmentId) => void
  /** Current per-draft upload states for file-kind attachments. */
  uploads: DraftFileUploads
  /** Restart one failed file upload. */
  onRetryFile: (id: DraftAttachmentId) => void
  /**
   * Explain one upload the Host refused; such a draft cannot be retried and
   * stays until it is removed.
   * @param reason - the refusal `reason` the failed upload carries.
   * @returns localized text naming the limit or the way out.
   */
  uploadFailureText: (reason: string) => string
  /** Display-ready limits for the drop invitation. */
  dropLimits?: { readonly count: number; readonly size: string } | undefined
}

/**
 * One image inside a message record: a durable admitted reference, or the
 * local preview of a submission echo whose admission is still in flight.
 */
export type MessageImageSource =
  | {
    readonly attachment: ImageAttachmentRef
    /** Presentation-only name for the thumbnail and lightbox; loading uses the original reference. */
    readonly label?: string
  }
  | {
    readonly preview: {
      /** Browser-owned preview URL (lifecycle stays with the submitter). */
      readonly url: string
      readonly name?: string
      /** Intrinsic pixel width, when the intake probe has resolved it. */
      readonly width?: number
      /** Intrinsic pixel height, when the intake probe has resolved it. */
      readonly height?: number
    }
  }

/** Durable image loader with an optional synchronous cache read. */
export type MessageImageLoader = ((attachment: ImageAttachmentRef) => Promise<string>) & {
  peek?: (attachment: ImageAttachmentRef) => string | undefined
}

/** Message image group handed to the optional attachment presentation plugin. */
export interface MessageImagesOwnerProps {
  /** Durable references or submission-echo previews in source order. */
  images: readonly MessageImageSource[]
  /** Gateway-authorized image URL loader for the durable arm. */
  loadImage: MessageImageLoader
  /** Horizontal placement inside the owning record. */
  align: 'start' | 'end'
  /** Force every image into the compact message-attachment tile size. */
  compact?: boolean
  /** Fixed, uncropped thumbnail for an attachment list row. */
  thumbnail?: boolean
}

/** Message-image strings the owner resolves from its own locale namespace. */
export interface MessageImageLabels {
  /** Fallback display name for an unnamed image. */
  image: string
  /** Thumbnail tooltip inviting the original-image preview. */
  open: string
  /** Accessible thumbnail label; receives the image's display name. */
  openNamed: (label: string) => string
  /** Loading placeholder shown until bytes resolve. */
  loading: string
  /** Retry-control label shown when the load fails. */
  loadFailed: string
  /** Lightbox strings forwarded to the opened preview. */
  lightbox: ImageLightboxLabels
}

/** Root-scoped image gallery input with explicit reading authority and optional caller copy. */
export interface MessageImagesContentInput extends MessageImagesOwnerProps {
  readonly labels?: MessageImageLabels
}

/** Transform inputs and independently controlled rendering behavior. */
export interface UserTextInput extends UserTextDocumentInput {
  /** Enable renderer-owned reference actions; omitted values keep references read-only. */
  readonly interactive?: boolean
  /** Use CSS single-line overflow ellipsis without shortening source text. */
  readonly ellipsis?: boolean
}

/** Rule invalidation and document evaluation supplied by the data layer. */
export interface UserTextInjected {
  hooks: { userTextRevision: ObservableSnapshot<number> }
  /** Each invocation creates a caller-owned data-layer cache without registry subscriptions. */
  createUserTextEvaluator: () => UserTextEvaluator
  /** Report a failed rule while the original text remains visible. */
  reportTransformFailure: (error: unknown) => void
}

/** JSON-only owner data common to every business text node. */
export interface UserTextNodeOwnerProps {
  readonly raw: string
  readonly interactive: boolean
}

/** Complete props for the selected business node, including its Session scope. */
export type UserTextNodeProps<Id extends UserTextId = UserTextId> =
  PropsRuntime<'conversation.user.text.node', Id>

/** Selector hook over the current Session's assembled Conversation. */
export type UseConversation = SnapshotSelectorHook<ConversationSnapshot>
/** Selector hook over the registered Conversation View roster. */
export type UseConversationViews = SnapshotSelectorHook<readonly ViewTab[]>

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface SlotFactoryMap {
    /** Parse one original text and render its business nodes through the owned keyed Slot. */
    'conversation.user.text': {
      scope: 'session'
      props: UserTextInput
      inject: UserTextInjected
      children: {
        'conversation.user.text.node': { kind: 'keyed'; scope: 'session'; inline: true }
      }
    }
    /** Official reusable gallery, with explicit authorized loading and optional caller copy. */
    'conversation.images.content': {
      scope: 'root'
      props: MessageImagesContentInput
      inject: { readonly fileDrag: FileDragActions }
      locale: 'conversation'
    }
  }

  interface SlotMap {
    /** One business-owned inline renderer for a pure JSON text node. */
    'conversation.user.text.node': {
      kind: 'keyed'
      scope: 'session'
      inline: true
      owner: UserTextNodeOwnerProps
      keyProps: { [Id in UserTextId]: { node: UserTextNode<Id> } }
    }
    /** Resident root-scoped Conversation shell beneath its root-scoped main-panel entry. */
    'main.conversation': { kind: 'single'; scope: 'root'; inject: ConversationShellInjected }
    /** Resident root-scoped Conversation view host. */
    'conversation.session': {
      kind: 'single'
      scope: 'root'
      owner: { view?: string; sessionId?: SessionId | undefined }
    }
    /** Desktop presentation takeover for the active Session body. */
    'conversation.session.body': { kind: 'chain'; scope: 'session'; owner: ConversationBodyChainProps }
    /** Resident navigation container, including when no Session is selected. */
    'conversation.header': { kind: 'single'; scope: 'root'; owner: ConversationHeaderOwnerProps }
    /** Internal zero-DOM scope bridge allowing embedded root Conversation surfaces to observe enclosing SessionProvider bindings. */
    'conversation.surface.scope': { kind: 'single'; scope: 'session-maybe'; owner: SurfaceScopeOwnerProps }
    /** Strict per-Session title, actions, and View navigation. */
    'conversation.session.header': {
      kind: 'single'
      scope: 'session'
      owner: {
        /** Parent-owned visibility shared with the header container styling. */
        hideChrome: boolean
      }
    }
    /** Optional replacement for one Session breadcrumb title; overlays must portal because the title area clips overflow. */
    'conversation.session.header.lineage': {
      kind: 'single'
      scope: 'session'
      owner: ConversationHeaderLineageOwnerProps
    }
    /** Desktop sidebar-reopen control adjacent to the Session title. */
    'conversation.session.header.leading': {
      kind: 'single'
      scope: 'session'
      owner: ConversationHeaderLeadingOwnerProps
    }
    /** Title-adjacent Session actions in ascending order; overflow is clipped and faded before the utilities, so overlays must portal. */
    'conversation.session.header.actions': {
      kind: 'list'
      scope: 'session'
      owner: ConversationHeaderActionOwnerProps
    }
    /** Right-aligned Session utilities in ascending order. */
    'conversation.session.header.utilities': {
      kind: 'list'
      scope: 'session'
      owner: ConversationHeaderActionOwnerProps
    }
    /** Global navigation before the Session title, available without a Session. */
    'conversation.header.leading': {
      kind: 'single'
      scope: 'root'
      owner: ConversationHeaderLeadingOwnerProps
    }
    /**
     * The header's far-right corner, past the utilities' edge and into the
     * header's own padding, for one control. The corner is laid out only while
     * its occupant renders something; an occupant with nothing to show renders
     * nothing, and the utilities take the header's edge.
     */
    'conversation.session.header.corner': {
      kind: 'single'
      scope: 'session'
      owner: ConversationHeaderCornerOwnerProps
    }
    /** Rows of the View tab row's More menu; the header shows More only while this list has registrations. */
    'conversation.session.header.views.actions': { kind: 'list'; scope: 'root'; owner: ConversationViewActionsOwnerProps }
    /**
     * Registered Conversation target Views, rendered one at a time. The active tab bar extends 1px into the
     * View's top edge at z-index 1; a View with positioned z-indexed content at that edge, such as a sticky
     * header, sets `isolation: isolate` on its root so the bar stays visible.
     */
    'conversation.view': { kind: 'list'; scope: 'session'; owner: ConvViewOwnerProps }
    /** Resident root-scoped Conversation Views (e.g. ChatView), kept mounted across Session switches. */
    'conversation.view.resident': { kind: 'list'; scope: 'root'; owner: ResidentConvViewOwnerProps }
    /**
     * Selector-routed replacements for the current Session's resident composer; fixed overlays must
     * portal to the document body because the docked composer contains them.
     */
    'conversation.composer': { kind: 'chain'; scope: 'session'; owner: ComposerChainProps }
    /** Workspace picker shown by the blank-session Hero. */
    'conversation.hero.workspace': { kind: 'single'; scope: 'root'; owner: EmptyWorkspaceOwnerProps }
    /** Layers wrapping the Conversation scroll body; `hero` reports a blank, standalone home. */
    'conversation.hero.frame': { kind: 'hoc'; scope: 'root'; owner: HeroFrameOwnerProps }
    /** Brand mark shown before the blank-session headline. */
    'conversation.hero.brand.mark': { kind: 'single'; scope: 'root'; owner: HeroBrandMarkOwnerProps }
    /** Agent-preset control staged for a New Session. */
    'conversation.hero.agentPreset': { kind: 'single'; scope: 'session-maybe'; owner: HeroAgentPresetOwnerProps }
    /** New Session options between the workspace selector and agent preset, rendered with or without a Session. */
    'conversation.hero.options': { kind: 'list'; scope: 'session-maybe'; owner: HeroOptionsOwnerProps }
    /**
     * Compact leading runtime anchor in the bottom footer strip of both Hero and active composer cards.
     * Fixed overlays must portal to the document body because the docked composer contains them.
     */
    'conversation.composer.dock.leading': {
      kind: 'list'
      scope: 'session-maybe'
      owner: ComposerDockLeadingOwnerProps
    }
    /**
     * Full-width entries above the composer card; fixed overlays must portal to the document body
     * because the docked composer contains them.
     */
    'conversation.input.dock': { kind: 'list'; scope: 'session'; owner: InputZone }
    /**
     * Floating entries rendered inside the resident composer card; fixed overlays must portal to
     * the document body because the docked composer contains them.
     */
    'conversation.input.overlay': { kind: 'list'; scope: 'session' }
    /**
     * Ambient entries below the composer card; fixed overlays must portal to the document body
     * because the docked composer contains them.
     */
    'conversation.composer.dock': {
      kind: 'list'
      scope: 'session'
      inject: { hooks: { statsLine: ObservableSnapshot<boolean> } }
    }
    /**
     * Compact controls at the left of the composer tool row; fixed overlays must portal to the
     * document body because the docked composer contains them.
     */
    'conversation.input.left': { kind: 'list'; scope: 'session' }
    /**
     * Compact controls before the composer submit action; fixed overlays must portal to the
     * document body because the docked composer contains them.
     */
    'conversation.input.right': { kind: 'list'; scope: 'session' }
    /**
     * Compact action after the model selector; it can expand across the toolbar while retaining the
     * editor and submit action, and fixed overlays must portal to the document body because the
     * docked composer contains them.
     */
    'conversation.input.activity': { kind: 'single'; scope: 'session'; owner: InputActivityOwnerProps }
    /**
     * Resident composer body, including the no-Session inert state; fixed overlays must portal to
     * the document body because the docked composer contains them.
     */
    'conversation.composer.bar': { kind: 'single'; scope: 'root'; owner: ComposerBarOwnerProps }
    /**
     * Select by Session id to show noninteractive inline guidance in the built-in empty editor.
     * Its text names the textbox. When every selector declines, the editor shows its built-in prompt.
     */
    'conversation.input.placeholder': {
      kind: 'chain'
      scope: 'session'
      inline: true
      owner: InputPlaceholderOwnerProps
    }
    /**
     * Optional draft-attachment rail and drop target; fixed overlays must portal to the document
     * body because the docked composer contains them.
     */
    'conversation.input.attachments': {
      kind: 'single'
      scope: 'session-maybe'
      owner: ComposerAttachmentsOwnerProps
    }
    /**
     * Plan control inside the composer tool row; fixed overlays must portal to the document body
     * because the docked composer contains them.
     */
    'conversation.input.plan': { kind: 'single'; scope: 'session'; owner: InputControlOwnerProps }
    /**
     * Current-session permission control inside the composer tool row; fixed overlays must portal
     * to the document body because the docked composer contains them.
     */
    'conversation.input.permission': { kind: 'single'; scope: 'session'; owner: InputControlOwnerProps }
    /**
     * Model selector inside the composer tool row. When expanded controls cannot
     * share a line, the row sets --dsh-composer-model-text-display to none and
     * --dsh-composer-model-icon-display to block for an occupant's compact display.
     * Fixed overlays must portal to the document body because the docked composer contains them.
     */
    'conversation.input.model': { kind: 'single'; scope: 'session'; owner: InputControlOwnerProps }
    /** Plugin-owned profile/configuration control inside the composer tool row. */
    'conversation.input.managed': { kind: 'single'; scope: 'session'; owner: InputControlOwnerProps }
  }

  interface SlotFactoryMap {
    /** Reusable resident Conversation content instantiated by presentation hosts. */
    'conversation.content': {
      scope: 'root'
      props: ConversationContentInputProps
      children: {
        'conversation.session': { kind: 'single'; scope: 'root' }
        'conversation.composer': { kind: 'chain'; scope: 'session' }
        'conversation.composer.bar': { kind: 'single'; scope: 'root' }
        'conversation.surface.scope': { kind: 'single'; scope: 'session-maybe' }
        'conversation.input.dock': { kind: 'list'; scope: 'session' }
        'conversation.hero.frame': { kind: 'hoc'; scope: 'root' }
        'conversation.hero.brand.mark': { kind: 'single'; scope: 'root' }
        'conversation.hero.workspace': { kind: 'single'; scope: 'root' }
        'conversation.hero.agentPreset': { kind: 'single'; scope: 'session-maybe' }
        'conversation.hero.options': { kind: 'list'; scope: 'session-maybe' }
      }
      inject: ConversationInjected
      locale: 'conversation'
      slots: {
        views: { scope: 'root' }
        widthControls: { scope: 'root'; props: ConversationWidthControlsInputProps }
      }
    }
  }

  interface GlobalStandardProps {
    /** Workspace selector supplied by the independently loaded Workspace UI. */
    useWorkspaces: SnapshotSelectorHook<WorkspaceSnapshot>
  }

  interface SessionStandardProps {
    /** Selector hook over target-neutral Conversation assembly. */
    useConversation: UseConversation
    /** Selector hook over the Session input machine. */
    useInput: SnapshotSelectorHook<InputState>
    /** Stable public input actions for this Session. */
    inputActions: InputActions
  }

  interface SessionMaybeStandardProps {
    /** Selector hook whose values are absent without a current Session. */
    useConversation: MaybeSnapshotSelectorHook<ConversationSnapshot>
    /** Input values are absent without a current Session. */
    useInput: MaybeSnapshotSelectorHook<InputState>
    /** Input actions are absent without a current Session. */
    inputActions: InputActions | undefined
  }
}

/** Owner share of the Hero agent-preset control. */
export interface HeroAgentPresetOwnerProps {
  /** Marker field: the occupant owns its roster and staged selection. */
  children?: never
}

/** Header actions derive their state from standard Session props. */
export interface ConversationHeaderActionOwnerProps {
  /** Marker field: entries receive no owner-specific values. */
  children?: never
}

/** The header corner's occupant derives its state from standard Session props. */
export interface ConversationHeaderCornerOwnerProps {
  /** Marker field: the occupant receives no owner-specific values. */
  children?: never
}

/** The leading seat exposes global navigation independently of a Session. */
export interface ConversationHeaderLeadingOwnerProps {
  /** Marker field: the occupant receives no owner-specific values. */
  children?: never
}

/** Plain breadcrumb data handed to the optional lineage renderer. */
export interface ConversationHeaderLineageOwnerProps {
  /** Session represented by this breadcrumb title. */
  lineageSessionId: SessionId
  /** Display title available to a combined title/control renderer. */
  displayTitle: string
  /** Navigate to an ancestor title when present. */
  openTitle?: () => void
}

/** Point-in-time owner values for composer extension entries. */
export interface InputZone {
  readonly session: SessionSnapshot
  readonly input: InputState
}

/** Conversation View entries obtain their data from registered standard hooks. */
export interface ConvViewOwnerProps {
  /** Open a tool call's inspector when an inspection target is available. */
  inspectCall: ((callId: string) => void) | undefined
  /** Open one model request's inspector record when an inspection target is available. */
  inspectRequest: ((turn: number, step: number) => void) | undefined
  /** Focus request addressed to the selected View. */
  viewRequest: ConversationViewRequest | null
  /** Select a View and address one Session entity focus to it; ignored unless that View accepts the focus kind. */
  openView: (view: string, focus: ConversationFocus) => void
  /** Acknowledge the current one-shot focus request. */
  completeViewRequest: () => void
}

/** Base props of one target-owned Conversation View entry. */
export type ConvViewProps = PropsRuntime<'conversation.view'>

/** Owner share of a root-scoped resident Conversation View (such as ChatView). */
export interface ResidentConvViewOwnerProps extends ConvViewOwnerProps {
  /** Active Session bound to this resident Conversation surface, or undefined when none is selected. */
  readonly sessionId: SessionId | undefined
  /** Whether this resident view is currently active and visible (false during blank Hero, other views, or body takeover). */
  readonly active: boolean
}

/** Base props of one root-scoped resident Conversation View entry. */
export type ResidentConvViewProps = PropsRuntime<'conversation.view.resident'>

/**
 * Moves the draft of the Session a Hero shows to the Session that replaces it. The occurrence owner calls it at most
 * once per pick, synchronously with the step that shows the new Session, while it still retains both Sessions.
 */
export type WorkspaceSessionAdopter = (sessionId: SessionId) => void

/**
 * Handles a Workspace the Hero's picker chose: resolves that Workspace's blank Session, shows it in place of the
 * Session shown before, and calls `adopt` with it in the same step. A pick the owner no longer wants resolves
 * without calling `adopt`; a pick that failed rejects, and the owner reports the failure.
 */
export type WorkspaceSelectedHandler = (workspaceId: WorkspaceId, adopt: WorkspaceSessionAdopter) => Promise<void>

/** Business callbacks injected into the main Conversation shell. */
export interface ConversationShellInjected {
  /** Open the Workspace's blank Session as the main Session. */
  openWorkspace: WorkspaceSelectedHandler
  /** Root-surface session binding resolver supplied by apply.ts. */
  surfaceSession?: SurfaceSessionResolver | undefined
}

/** Owner share of the resident navigation header. */
export interface ConversationHeaderOwnerProps {
  /** Target Session identity bound to this surface, when known by the parent shell. */
  sessionId?: SessionId | undefined
}

/** Owner share of the internal scope bridge for embedded Conversation surfaces. */
export interface SurfaceScopeOwnerProps {
  /** Report enclosing SessionProvider binding changes to the resident embedded surface. */
  onSession: (sessionId: SessionId | undefined) => void
}

/** Business callbacks injected into the shared Conversation content. */
export interface ConversationInjected {
  /**
   * Move this occurrence's draft text and attachments to another Session. Both Sessions must be retained; a draft
   * with a submission in flight stays where it is.
   */
  moveDraft: WorkspaceSessionAdopter
  /** Connect and open a blank Session that belongs to no Workspace (Host scratch cwd). */
  selectNoDirectory: (fromSessionId?: SessionId) => Promise<void>
  /** Open an existing Session, carrying the Hero's typed draft and staged images into it. */
  openWithDraft: (sessionId: SessionId, fromSessionId?: SessionId) => void
  /** Session-addressed composer block source, or the stable absent source. */
  hooks: { composerBlock: ObservableSnapshot<ComposerBlock | undefined> }
  /** Root-surface session binding resolver supplied by apply.ts. */
  surfaceSession?: SurfaceSessionResolver | undefined
}

/** Business callbacks injected into the resident Conversation view host. */
export interface ConversationSessionInjected {
  /** Root-surface session binding resolver supplied by apply.ts. */
  readonly surfaceSession?: SurfaceSessionResolver | undefined
  /** Package-owned View roster source bound only for the Conversation body. */
  readonly hooks: {
    readonly conversationViews: ObservableSnapshot<readonly ViewTab[]>
    /** View ids registered on the root-scoped `conversation.view.resident` slot. */
    readonly residentViewIds?: ObservableSnapshot<readonly string[]>
    readonly inspectCall: ObservableSnapshot<ConvViewOwnerProps['inspectCall']>
    readonly inspectRequest: ObservableSnapshot<ConvViewOwnerProps['inspectRequest']>
  }
  /** Bind input draft persistence to the Session-owned store instance. */
  bindDraftPersistence: (write: (draft: DraftSnapshot) => void) => () => void
  /** Select and activate one View while addressing one Session entity focus to it; ignored unless that View accepts the focus kind. */
  openView: (view: string, focus: ConversationFocus) => void
}

/** One customizable View tab listed in the More menu. */
export interface ConversationViewActionEntry {
  /** View id. */
  readonly id: string
  /** Resolved View label. */
  readonly label: string
  /** False while the View is manually unpinned. A pinned View still enters More when the header's width budget cannot hold it. */
  readonly pinned: boolean
  /** Whether this View is selected in this Session, independently of its pin state. */
  readonly active?: boolean
}

/** Owner share of the View tab row's More menu rows. */
export interface ConversationViewActionsOwnerProps {
  /** Views outside the header in registration order. */
  readonly entries: readonly ConversationViewActionEntry[]
  /**
   * Select a View in this Session without changing its pin state.
   * @param id - Listed View id.
   */
  readonly onOpen: (id: string) => void
  /**
   * Pin or unpin a View in every Session.
   * @param id - Listed View id.
   * @param pinned - Whether the View is manually pinned; the width budget can still fold it into More.
   */
  readonly onPinnedChange: (id: string, pinned: boolean) => void
  /** Close the More menu. */
  readonly onDismiss: () => void
}

/** Layout observables injected into the resident conversation header. */
export interface ConversationHeaderInjected {
  readonly hooks: {
    /** Desktop shell layout mode (`tabs` | `classic`) and derived `desktopTabs`. */
    readonly shellMode: HostObservable<ShellModeSnapshot>
  }
  /** Root-surface session binding resolver supplied by apply.ts. */
  readonly surfaceSession?: SurfaceSessionResolver | undefined
}

/** Business callbacks injected into the strict Session header. */
export interface ConversationSessionHeaderInjected {
  /** Open the clicked title's actions. */
  /** Package-owned View roster source bound only for the Conversation header. */
  readonly hooks: {
    readonly store?: ObservableSnapshot<import('./views.ts').ConversationStoreState>
    readonly conversationViews: ObservableSnapshot<readonly ViewTab[]>
    /** Whether the header paints the Chat/Trajectory tablist. */
    readonly viewTabs: ObservableSnapshot<boolean>
    /** Ids of unpinned View tabs held in memory and shared by every Session until plugin reload. */
    readonly entryPins: ObservableSnapshot<readonly string[]>
    /** Whether `conversation.session.header.views.actions` has registrations. */
    readonly entryActions: ObservableSnapshot<boolean>
    /** Desktop shell layout mode (`tabs` | `classic`) and derived `desktopTabs`. */
    readonly shellMode: HostObservable<ShellModeSnapshot>
    /** Rightbar and terminal drawer open states. */
    readonly layoutChrome: HostObservable<LayoutChromeSnapshot>
  }
  /**
   * Pin or unpin one View tab in every Session; Chat is ignored.
   * @param id - View id.
   * @param pinned - Whether the View is manually pinned; the width budget can still fold it into More.
   */
  setPinned: (id: string, pinned: boolean) => void
  /** Select a Session through the Session Controller. */
  open: (sessionId: SessionId) => void
  /** Select and activate one registered Conversation View. */
  selectView: (view: string) => void
  /** Render a frame-owned control in the active desktop header or workspace menu. */
  renderDesktopTrailing?: ((only?: string) => ReactNode) | undefined
}

/** Owner share of the resident composer bar. */
export interface ComposerBarOwnerProps {
  /** Target Session identity bound to this surface; absent while no Session is selected. */
  sessionId?: SessionId | undefined
  /** Hero uses centered placement; composer uses the active bottom placement. */
  variant: 'hero' | 'composer'
  /** Conversation content occurrence rendering this composer; an unaddressed document paste reaches the main one. */
  occurrence: ConversationContentInputProps['variant']
  /** A feature-owned reason that makes message input inert while leaving model selection live. */
  blocked?: { readonly reason: string }
  /** Lock all message actions while preserving the resident composer surface. */
  disabled?: boolean
  /** Whether the shared Workspace picker is expanded. */
  workspacePickerOpen?: boolean
  /** Open the Workspace picker from the inert composer surface. */
  onRequestWorkspace?: () => void
  placeholder?: string
  /** Optional content rendered above the composer surface. */
  accessory?: ReactNode
  /** Whether the composer is collapsed into a floating pill while reading history. */
  collapsed?: boolean
  /** Expand a collapsed composer pill and pin it open at the current scroll position. */
  onExpandCollapsed?: () => void
  /** Open another Session in place of a blank Hero carrying its typed draft and staged images. */
  openWithDraft?: ((sessionId: SessionId) => void) | undefined
  /** Open the workspace directory picker anchored to the workspace chip. */
  onOpenWorkspacePicker?: (() => void) | undefined
}

/** One composer's entry in the document-level paste route. */
export interface ComposerFileIntakeTarget {
  /** Composer card containing every control of this composer. */
  readonly card: HTMLElement
  /** Conversation content occurrence rendering the composer. */
  readonly occurrence: ConversationContentInputProps['variant']
  /** Whether a routed paste may enter now; a refusing composer is skipped, and when no composer accepts the browser keeps the event. */
  readonly accepts: () => boolean
  /**
   * Add one routed paste through the composer's intake validation.
   * @param files - pasted browser files in clipboard order.
   * @param directories - members of `files` the clipboard entry API identified as directories.
   */
  readonly add: (files: readonly File[], directories?: ReadonlySet<File>) => void
}

/**
 * Join the document-level paste route shared by every composer of the plugin instance.
 * @param target - the registering composer.
 * @returns the disposer leaving the route; the last disposer removes the route's document listeners.
 */
export type ComposerFileIntake = (target: ComposerFileIntakeTarget) => () => void

/** Optional request controls for generating a next-prompt suggestion. */
export interface NextPromptRequestOptions {
  /** Bypass cached turn suggestion and request a fresh generation. */
  readonly force?: boolean
  /** Previously seen suggestions for the current turn to avoid repeating. */
  readonly skipped?: readonly string[]
}

/** Package-private operations injected into the resident composer bar. */
export interface ComposerBarInjected {
  /** Root-surface session binding resolver supplied by apply.ts. */
  surfaceSession?: SurfaceSessionResolver | undefined
  /** Document paste routing across mounted composers. */
  registerFileIntake: ComposerFileIntake
  keyboard: ComposerKeyboard | undefined
  /** Generate the latest completed turn's suggestion without sending a message. */
  requestNextPrompt: (
    (
      signal: AbortSignal,
      options?: NextPromptRequestOptions,
    ) => Promise<import('../../next-prompt-contract.ts').NextPromptResult>
  ) | undefined
  /**
   * Register one picked batch; resolves to the rejection copy or null. Where
   * the browser shell reports host paths (the Desktop application), files
   * and folders with a real path become `@path` references in the draft
   * instead of uploads; `directories` names the members the drop source
   * identified as directories.
   */
  addFiles: ((files: readonly File[], directories?: ReadonlySet<File>) => string | null) | undefined
  removeAttachment: ((id: DraftAttachmentId) => void) | undefined
  resolveDraftAttachments: ((ids: readonly DraftAttachmentId[]) => readonly ComposerAttachment[]) | undefined
  /** Restart one failed file upload; absent without a session. */
  retryFileUpload: ((id: DraftAttachmentId) => void) | undefined
  toggleCommandMenu: ((selection: EditSelection) => void) | undefined
  stop: (() => void) | undefined
  /**
   * Submit empty input to retry the displayed failed generation.
   * @param failureSeq - sequence of the displayed failed turn/end.
   */
  retry: ((failureSeq: SessionSeq) => void) | undefined
  hooks: {
    /** Readable sequence while the fixed Stop command is registered. */
    stopShortcut: ObservableSnapshot<readonly string[]>
    /**
     * Live busy-state submission preference: the delivery mode plain Enter
     * and the primary Send button use while the addressed agent is busy.
     */
    busyEnter: ObservableSnapshot<BusyEnterBehavior>
    /** Whether the empty composer offers a suggested follow-up. */
    nextPrompt: ObservableSnapshot<boolean>
    /** Live per-draft upload states for drafts that upload when added. */
    fileUploads: ObservableSnapshot<DraftFileUploads>
    notices: ObservableSnapshot<InputNotice | null>
    lexicon: ObservableSnapshot<ReadonlyMap<'/' | '@', readonly string[]>>
    menuLauncher: ObservableSnapshot<string | null>
    /** Whether InputBar paints `.cardBeam` while a turn is sending or thinking. */
    composerBeam: ObservableSnapshot<boolean>
    /** Visual tuning for the same running beam. */
    composerBeamStyle: ObservableSnapshot<ComposerBeamStyle>
    /** Whether InputBar shows the edge drag handles. */
    composerResize: ObservableSnapshot<boolean>
    /** Last Host-remembered scrollport height in CSS pixels (null = auto-grow). */
    composerResizeHeight: ObservableSnapshot<number | null>
    /** Last Host-remembered card width in CSS pixels (null = column width). */
    composerResizeWidth: ObservableSnapshot<number | null>
    /** Whether the composer paints typing echoes and a custom caret. */
    typingFx: ObservableSnapshot<boolean>
    /** Visual tuning for the same typing effect. */
    typingFxStyle: ObservableSnapshot<TypingFxStyle>
  }
  /** Persist a finished drag so remounts restore the box. */
  setComposerResizeSize: (size: Partial<{ height: number; width: number }>) => void
}

/** Owner share of the named plan, permission, and model controls. */
export interface InputControlOwnerProps {
  /** Whether the composer currently refuses interaction. */
  locked: boolean
}

/** A toolbar activity hides ordinary accessory controls while expanded; its occupant must release expansion on unmount. */
export interface InputActivityOwnerProps extends InputControlOwnerProps {
  /** @param active - whether the occupant needs the toolbar width before the submit action. */
  onActiveChange: (active: boolean) => void
}

/** Adding a key here changes the default render keys for plugins using ComposerBarProps. */
const baseComposerChildren = {
  'conversation.input.attachments': { kind: 'single', scope: 'session-maybe' },
  'conversation.input.overlay': { kind: 'list', scope: 'session' },
  'conversation.input.permission': { kind: 'single', scope: 'session' },
  'conversation.input.left': { kind: 'list', scope: 'session' },
  'conversation.input.plan': { kind: 'single', scope: 'session' },
  'conversation.input.right': { kind: 'list', scope: 'session' },
  'conversation.input.model': { kind: 'single', scope: 'session' },
  'conversation.input.managed': { kind: 'single', scope: 'session' },
  'conversation.input.activity': { kind: 'single', scope: 'session' },
} as const satisfies ChildrenDecl

/** Child slots owned by the built-in input bar. */
export const inputBarChildren = {
  ...baseComposerChildren,
  'conversation.input.placeholder': { kind: 'chain', scope: 'session', inline: true },
} as const satisfies ChildrenDecl

/** Composer bar props for a registration's child keys. The default preserves the original child slots. */
export type ComposerBarProps<
  K extends keyof ChildrenDecl = keyof typeof baseComposerChildren | 'conversation.composer.dock',
> =
  PropsRuntime<'conversation.composer.bar'>
  & Partial<SessionMaybeStandardProps>
  & PropsRenderSlots<K>
  & InjectFace<ComposerBarInjected>
  & PropsLocale<'conversation'>

/** Owner data for the built-in editor's placeholder selectors. */
export interface InputPlaceholderOwnerProps {
  /** Session displayed by this editor. */
  readonly sessionId: SessionId
}

/** Owner values used to elect a composer takeover. */
export interface ComposerChainProps {
  /** Current Session identity used by temporary business-owned entries. */
  sessionId: SessionId | undefined
  /** Current Session lifecycle state, absent without a selected Session. */
  session: SessionSnapshot | undefined
  /** Effective business-owned interaction awaiting the user in this Session. */
  pendingInteraction: SessionPendingInteraction | undefined
}

/** Owner values used to elect a Session-specific Conversation body. */
export interface ConversationBodyChainProps {
  /** Current Session identity. */
  sessionId: SessionId
  /** Current Session lifecycle state. */
  session: SessionSnapshot
  /** Stable list projection used for pure presentation-owner routing. */
  presentation: SessionSummary['presentation']
}

/** Conversation state exposed to scroll-body frame layers. */
export interface HeroFrameOwnerProps {
  /** Whether the body shows the blank home of a standalone, non-embedded Conversation. */
  hero: boolean
}

/** Brand-mark presentation selected by the blank home. */
export interface HeroBrandMarkOwnerProps {
  /** Requested square edge in pixels. */
  size: number
}

/** Full props of the resident root-scoped Conversation shell. */
export type ConversationSlotProps =
  PropsRuntime<'main.conversation'>
  & Partial<SessionMaybeStandardProps>
  & PropsRenderSlots<'conversation.header'>
  & PropsRenderFactories

/** Inputs shared by main and embedded Conversation content occurrences. */
export interface ConversationContentInputProps {
  /** Explicit Session identity supplied by a resident parent shell, or omitted for embedded SessionProvider hosts. */
  sessionId?: SessionId | undefined
  variant: 'main' | 'embedded'
  phase: 'settling' | 'hero' | 'active'
  hero: boolean
  /** What a Workspace picked in the Hero does in this occurrence; the main occurrence opens it as the main Session. */
  onWorkspaceSelected: WorkspaceSelectedHandler
  /** Text the blank-session Hero shows instead of its default headline and preview badge. */
  headline?: string | undefined
}

/** Values passed from shared content to its occurrence-selected width controls. */
export interface ConversationWidthControlsInputProps {
  /** Mounted Conversation body measured and styled by the selected controls. */
  container: HTMLDivElement | null
  /** Current body phase; handles render only for an active transcript. */
  phase: ConversationContentInputProps['phase']
}

/** Full props of the reusable Conversation Factory definition. */
export type ConversationContentProps =
  FactoryComponentPropsOf<'conversation.content'>
  & Partial<SessionMaybeStandardProps>

/** Shared target-neutral Conversation store handle. */
export type ConversationStore = ReturnType<typeof createConversationStore>

/** Full props of the Factory's caller-selectable Conversation View position. */
export type ConversationViewsProps = FactoryLocalComponentPropsOf<'conversation.content', 'views'>

/** Full props of the Factory's caller-selected width-control position. */
export type ConversationWidthControlsProps =
  FactoryLocalComponentPropsOf<'conversation.content', 'widthControls'>

/** Full props of the resident Conversation view host. */
export type ConversationSessionSlotProps =
  PropsRuntime<'conversation.session'>
  & Partial<SessionMaybeStandardProps>
  & Partial<PropsStore<ConversationStore>>
  & PropsRenderSlots<'conversation.session.body' | 'conversation.view' | 'conversation.view.resident'>
  & Omit<InjectFace<ConversationSessionInjected>, 'useResidentViewIds'>
  & {
    useResidentViewIds?: SnapshotSelectorHook<readonly string[]> | undefined
  }

/** Full props of the resident navigation header. */
export type ConversationHeaderProps =
  PropsRuntime<'conversation.header'>
  & Partial<SessionMaybeStandardProps>
  & PropsRenderSlots<'conversation.header.leading' | 'conversation.session.header'>
  & Partial<InjectFace<ConversationHeaderInjected>>

/** Full props of the strict Session header. */
export type ConversationSessionHeaderSlotProps =
  PropsRuntime<'conversation.session.header'>
  & PropsRenderFactories
  & PropsRenderSlots<
    'conversation.session.header.lineage'
    | 'conversation.session.header.leading'
    | 'conversation.session.header.actions'
    | 'conversation.session.header.utilities'
    | 'conversation.session.header.corner'
    | 'conversation.session.header.views.actions'
  >
  & Pick<PropsStore<ConversationStore>, 'useStore'>
  & Partial<Pick<PropsStore<ConversationStore>, 'actions'>>
  & Omit<InjectFace<ConversationSessionHeaderInjected>, 'useShellMode' | 'useLayoutChrome' | 'useStore'>
  & {
    useShellMode?: UseShellMode | undefined
    useLayoutChrome?: UseLayoutChrome | undefined
  }
  & PropsLocale<'conversation'>

/** Full props of the draft-attachment renderer. */
export type ComposerAttachmentsProps =
  PropsRuntime<'conversation.input.attachments'> & PropsLocale<'conversation'>

/** Owner share of the compact runtime selector anchored at the bottom-left of the composer dock. */
export interface ComposerDockLeadingOwnerProps {
  /** Whether the composer is in the centered Hero or active bottom dock. */
  variant: 'hero' | 'composer'
  /** Open another Session in place of a blank Hero, carrying its typed draft and staged images. */
  openWithDraft?: ((sessionId: SessionId) => void) | undefined
  /** Open the workspace directory picker anchored to the workspace chip. */
  onOpenWorkspacePicker?: (() => void) | undefined
}

/** Owner share common to blank-session Workspace pickers. */
/** Owner share of the New Session row's compact options. */
export interface HeroOptionsOwnerProps {
  /** False while the mounted New Session row is hidden behind an active conversation. */
  hero: boolean
  /** Open another Session in place of this blank one, carrying its typed draft and staged images. */
  openWithDraft: (sessionId: SessionId) => void
  /** Open the workspace directory picker anchored to the workspace chip. */
  onOpenWorkspacePicker?: () => void
}

export interface EmptyWorkspaceOwnerProps {
  open: boolean
  anchorRef?: RefObject<HTMLElement | null>
  /** Currently selected Workspace, when available. */
  selectedId?: WorkspaceId | undefined
  /** True when the current or pending target is a no-directory Session. */
  noDirectorySelected?: boolean | undefined
  onPick: (workspaceId: WorkspaceId) => void
  /** Adopt a Session that is not a Workspace member (Host scratch cwd). */
  onPickNoDirectory?: (() => void) | undefined
  onClose: () => void
}
