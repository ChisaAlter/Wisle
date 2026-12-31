/**
 * ModelSelect: the composer's named model seat (`conversation.input.model`).
 * Two-level selection per figma 496:26454's MenuDropdown: the root menu is
 * the Model / Effort row pair (label + current value + a right chevron),
 * each drilling into its own list — the provider-grouped model list over
 * the shared directory, and the effort levels. The trigger (313:14108's
 * ToggleButton) shows both: model name + effort in the caption tone.
 * Model catalogs above four entries show search, which retains focus while
 * ↑/↓ cycle the highlighted result; Enter and Tab accept it. Smaller model
 * catalogs, root panes, and effort panes move focus between rows. Escape and Shift+Tab leave a drilled pane first and otherwise close
 * back to the trigger. A drilled pane focuses the current effort or model
 * search field. Provider headings paint their background only while pinned
 * by scrolling. Clearing a query restores the full list and search focus.
 * Selecting restores trigger focus without a ring until the trigger loses focus
 * or the menu reopens. Mobile devices restore button focus when opening or
 * drilling; model search takes focus only after explicit user input.
 * Model names match a case-insensitive ordered subsequence
 * within each provider group, ranked by
 * prefix, alignment score, then catalog order. Returning to the root pane
 * hands focus back to the cell that opened it. Data and submission ride the
 * same per-session ModelDirectory as the /model popup; exact-model reasoning
 * metadata and the selected effort come from the Host rather than a
 * client-owned vocabulary. A rejected selection announces through the shared
 * transient Toast anchored to the composer card; catalog failures use a
 * persistent Toast with Retry. While the directory's pending
 * selection is unsettled, the trigger shows a spinner in place of its
 * chevron, and each row whose value that selection carries shows one in place
 * of its check mark.
 * The seat registers with `residency: 'rebind'`: one mount follows Session
 * switches, so the menu, query, focus marks, and notices reset when the
 * `sessionId` seat changes, and a selection settling for a Session the seat
 * has left neither closes nor announces anything here.
 */
import { MenuGroup, MenuSurface, observeStickyMenuGroups } from '@deepseek-ai/dsh-client-ui-primitives/client'
import {
  useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore,
  type ChangeEvent, type CSSProperties, type KeyboardEvent, type FocusEvent, type ReactNode,
} from 'react'
import clsx from 'clsx'
import type { ModelSelection } from '@deepseek-ai/dsh-api-remotes/client'
import type { ModelReasoningEffort } from '@deepseek-ai/dsh-api-settings-controller/types'
import {
  IconCheckOutlineRegular, IconChevronRightOutlineRegular, IconCloseFillRegular,
  IconDataOutlineRegular, IconSearchOutlineRegular, IconWarningOutlineRegular, Input, isBehindModal,
  observeComposition, StateDot, Tag, Toast, useAnchoredPosition, usePresence, FlipText,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale, PropsRenderSlots, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
// Type-only: the `useMobile` standard prop merge.
import type {} from '@deepseek-ai/dsh-client-ui-responsive/client'
import type { ModelLabelOwner, ModelMenuControls, ModelMenuPaneRef, ModelSelectInjected } from './slots.ts'
import css from './ModelSelect.module.css'
import { TextSearchIndex } from '@deepseek-ai/dsh-util-text-search'
import { orderModelProviders } from './provider-order.ts'
import {
  classifyModelError, isInternalRelayProviderId, modelCloudBadgeKind, modelErrorMessageKey, modelSourceKey,
  type ModelErrorKind,
} from './model-source.ts'

/** Which pane the dropdown shows: the root menu, one drilled-in list, or a plugin-owned detail pane. */
type Pane =
  | { kind: 'root' }
  | { kind: 'model' }
  | { kind: 'effort' }
  | { kind: 'detail'; pane: ModelMenuPaneRef }

/** Any pane reached by drilling from the root menu. */
type DrilledPane = Exclude<Pane, { kind: 'root' }>

const ROOT_PANE: Pane = { kind: 'root' }
const MODEL_PANE: DrilledPane = { kind: 'model' }
const EFFORT_PANE: DrilledPane = { kind: 'effort' }

// DeepSeek's own routes accept `off` in requests, but conversations with thinking
// disabled give poor results, so the seat offers it only as the model's default.
const OFF_HIDDEN_PROVIDERS: ReadonlySet<string> = new Set(['deepseek-account', 'deepseek-official'])

// Canonical cloud outline shared with the sidebar session location badge
// (dsh-shared execution-icons `cloudPath`), stroked with non-scaling-stroke so
// the contour stays crisp at 12px micro-badge sizes.
const CLOUD_OUTLINE_PATH = 'M6.65 18.75h11.3a4.2 4.2 0 0 0 .04-8.4 6.05 6.05 0 0 0-11.86-1.23 4.83 4.83 0 0 0 .52 9.63Z'

function ModelCloudGlyph({ size, className }: { size: number; className?: string | undefined }) {
  return (
    <svg
      width={size}
      height={size}
      className={className}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={CLOUD_OUTLINE_PATH} vectorEffect="non-scaling-stroke" />
    </svg>
  )
}

/** One dynamic effort row; undefined means preserve the provider default. */
interface EffortChoice {
  key: string
  effort: string | undefined
  label: string
}

/**
 * Render the composer model seat.
 * @param props - owner share (locked) + injected face (shared directory
 * store/verbs) + the standard locale seat.
 * @returns the trigger and, while open, the two-level menu.
 */
export function ModelSelect(
  { sessionId, locked, available, directory, load, select, resolveText, t, renderSlot, useMobile, useDocumentPortal }:
  ModelSelectInjected & Pick<PropsRuntime<'conversation.input.model'>, 'locked' | 'useMobile' | 'useDocumentPortal'>
    & Partial<Pick<PropsRuntime<'conversation.input.model'>, 'sessionId'>> & PropsLocale<'model'>
    & Omit<PropsRenderSlots<'conversation.input.model.label' | 'conversation.input.model.options' | 'conversation.input.model.pane'>, 'SessionProvider'>,
) {
  const state = useSyncExternalStore(
    fn => directory.subscribe(fn),
    () => directory.getSnapshot(),
  )
  const mobile = useMobile()
  const Portal = useDocumentPortal()
  const [open, setOpen] = useState(false)
  const { mounted, state: motionState } = usePresence(open)
  const [pane, setPane] = useState<Pane>(ROOT_PANE)
  const [query, setQuery] = useState('')
  const [highlightedIndex, setHighlightedIndex] = useState<number | null>(null)
  const [selectionFocus, setSelectionFocus] = useState(false)
  // Catalog failures keep a retryable notice; selection failures retain
  // their existing transient notice.
  const lastActionRef = useRef<'load' | 'select'>('load')
  const [toast, setToast] = useState<{ seq: number; text: string; catalog?: boolean } | null>(null)
  const toastSeq = useRef(0)
  // Rebinding seat: everything local belongs to the Session it was opened
  // for, so a switch resets it during render (no frame shows the previous
  // Session's menu or notice over the next Session's values).
  const [boundSession, setBoundSession] = useState(sessionId)
  if (boundSession !== sessionId) {
    setBoundSession(sessionId)
    setOpen(false)
    setPane(ROOT_PANE)
    setQuery('')
    setHighlightedIndex(null)
    setSelectionFocus(false)
    setToast(null)
  }
  const liveSession = useRef(sessionId)
  useLayoutEffect(() => {
    liveSession.current = sessionId
    lastActionRef.current = 'load'
  }, [sessionId])
  useEffect(() => {
    if (!open || lastActionRef.current !== 'load') return
    const text = [
      ...state.error === null
        ? []
        : [t(modelErrorMessageKey(
          state.errorKind ?? classifyModelError({ message: state.error }, { operation: 'load' }).kind,
          { isPeer: state.isPeer === true, operation: 'load' },
        ))],
      ...state.failures.map(failure => t('warning.groupLoad', {
        name: failure.id === 'deepseek-account' ? t('provider.account') : failure.name,
        message: failure.message,
      })),
    ].join('\n')
    if (text !== '') setToast({ seq: ++toastSeq.current, text, catalog: true })
    else setToast(current => current?.catalog === true ? null : current)
  }, [open, state.error, state.failures, t])
  const rootRef = useRef<HTMLDivElement | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const searchRef = useRef<HTMLInputElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const groupsRef = useRef<HTMLDivElement | null>(null)
  const livePos = useAnchoredPosition({
    open: open && available,
    anchorRef: triggerRef,
    panelRef: menuRef,
    side: 'top',
    align: 'end',
    gap: 8,
    margin: 12,
    layoutKey: pane.kind === 'detail' ? `detail:${pane.pane.key}` : pane.kind,
  })
  // The exit keeps the last measured origin: a settling pick republishes state
  // (and relabels the trigger) mid-fade, and re-placing then would teleport the
  // closing card.
  const exitPos = useRef<CSSProperties | null>(null)
  if (open) exitPos.current = livePos ?? exitPos.current
  else if (!mounted) exitPos.current = null
  const menuPos = open ? livePos : exitPos.current
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([])
  const menuItems = (): HTMLButtonElement[] => Array.from(
    menuRef.current?.querySelectorAll<HTMLButtonElement>(
      '[role="menuitem"]:not([disabled]), [role="menuitemradio"]:not([disabled]), [role="menuitemcheckbox"]:not([disabled])',
    ) ?? [],
  )
  const id = useId()
  const anchorStyle: CSSProperties & Record<'--dsh-model-anchor', string> = {
    '--dsh-model-anchor': `--dsh-model-${id.replace(/[^\w-]/g, '')}`,
  }

  useEffect(() => {
    if (available) load()
  }, [available, load])

  const accountProviderName = t('provider.account')
  const groups = useMemo(() => orderModelProviders(state.groups).map(group => ({
    ...group,
    provider: {
      id: group.id,
      name: group.id === 'deepseek-account' ? accountProviderName : group.name,
    },
  })), [state.groups, accountProviderName])
  const choices = useMemo(() => groups.flatMap(group =>
    group.models.map(model => ({
      group,
      model,
      selection: {
        provider: group.id,
        model: model.id,
        ...model.reasoning?.defaultEffort === undefined
          ? {}
          : { reasoningEffort: model.reasoning.defaultEffort },
      } satisfies ModelSelection,
    }))), [groups])
  const showSearch = choices.length > 4
  const groupIndexes = useMemo(() => groups.map(group => ({
    group, index: new TextSearchIndex(group.models, model => ({ fuzzy: [model.name, model.id], substring: [model.description] })),
  })), [groups])
  const filteredGroups = useMemo(() => groupIndexes.map(({ group, index }) => ({
    ...group, models: index.search(showSearch ? query : ''),
  })).filter(group => group.models.length > 0), [groupIndexes, query, showSearch])
  const visibleModels = useMemo(() => filteredGroups.flatMap(group => group.models.map(model => ({
    provider: group.id, model: model.id,
  }))), [filteredGroups])
  const currentVisibleIndex = visibleModels.findIndex(model =>
    model.provider === state.current?.provider && model.model === state.current.model)
  const activeModelIndex = Math.min(highlightedIndex ?? Math.max(0, currentVisibleIndex), visibleModels.length - 1)
  const selectedIndex = state.current === null
    ? -1
    : choices.findIndex(c => c.selection.provider === state.current?.provider && c.selection.model === state.current.model)
  const currentChoice = choices[selectedIndex]
  const reasoning = currentChoice?.model.reasoning
  const effectiveEffort = state.current?.reasoningEffort ?? reasoning?.defaultEffort
  const effortLabel = currentChoice === undefined
    ? state.retainedEffort
    : reasoning === undefined
      ? state.retainedEffort
      : effectiveEffort === undefined
        ? t('effort.providerDefault')
        : reasoning.efforts.find(level => level.id === effectiveEffort)?.name ?? effectiveEffort
  const hidesOff = currentChoice !== undefined && OFF_HIDDEN_PROVIDERS.has(currentChoice.selection.provider)
  const effortChoices = useMemo<readonly EffortChoice[]>(() => {
    if (reasoning === undefined) return []
    const offered = hidesOff
      ? reasoning.efforts.filter(effort => effort.id !== 'off' || effort.id === reasoning.defaultEffort)
      : reasoning.efforts
    return [
      ...reasoning.defaultEffort === undefined
        ? [{ key: 'provider-default', effort: undefined, label: t('effort.providerDefault') }]
        : [],
      ...offered.map((effort: ModelReasoningEffort) => ({
        key: `effort:${effort.id}`,
        effort: effort.id,
        label: effort.name,
      })),
    ]
  }, [reasoning, hidesOff, t])
  // The exit replays the last open frame: a pick's store updates (selecting,
  // then the settled current) land while the card is still fading out, and
  // live reads would flash the dim/check/position changes mid-exit — the
  // same freeze PopupSelectView's lastOpen does. The trigger stays live:
  // its relabel IS the settle feedback.
  const openFrame = useRef({ state, action: lastActionRef.current, effort: effectiveEffort, effortChoices, groups, filteredGroups, showSearch })
  if (open) openFrame.current = { state, action: lastActionRef.current, effort: effectiveEffort, effortChoices, groups, filteredGroups, showSearch }
  const view = openFrame.current
  const viewBusy = view.state.pending !== null
  const { pending } = state
  const busy = pending !== null

  const reload = (): void => {
    lastActionRef.current = 'load'
    setToast(current => current?.catalog === true ? null : current)
    load()
  }

  const backOrCloseRef = useRef<() => void>(() => {})

  useEffect(() => {
    if (!open) return
    const closeOutside = (event: MouseEvent): void => {
      if (event.target instanceof Element && event.target.closest('[data-dsh-toast]') !== null) return
      // The portaled card is outside the trigger subtree; check both.
      if (rootRef.current?.contains(event.target as Node) === true) return
      if (menuRef.current?.contains(event.target as Node) === true) return
      setOpen(false)
    }
    const composition = observeComposition(document)
    const onDocumentKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (
        event.defaultPrevented
        || event.key !== 'Escape'
        || event.repeat
        || event.ctrlKey || event.altKey || event.metaKey
        || composition.guards(event)
        || isBehindModal(menuRef.current ?? triggerRef.current ?? rootRef.current)
      ) return
      event.preventDefault()
      backOrCloseRef.current()
    }
    // WebKit touch taps on non-clickable areas dispatch pointerdown without mousedown;
    // capture phase ensures clicking another composer trigger closes ModelSelect first.
    document.addEventListener('pointerdown', closeOutside, true)
    document.addEventListener('mousedown', closeOutside, true)
    document.addEventListener('keydown', onDocumentKeyDown)
    return () => {
      composition.dispose()
      document.removeEventListener('pointerdown', closeOutside, true)
      document.removeEventListener('mousedown', closeOutside, true)
      document.removeEventListener('keydown', onDocumentKeyDown)
    }
  }, [open])

  useEffect(() => {
    if (!mounted) setPane(ROOT_PANE)
  }, [mounted])

  // A pane switch unmounts the row that had focus, which drops focus onto the
  // page body — outside the card's subtree, where its key handling no longer
  // sees a keystroke. Every switch therefore names where the keyboard lands:
  // drilling on the pane's current value, coming back on the cell that opened
  // the pane left.
  useLayoutEffect(() => {
    if (!showSearch) {
      setQuery('')
      setHighlightedIndex(null)
    }
  }, [showSearch])

  // Pane switches unmount the focused row; restore focus inside the menu so
  // keyboard navigation remains available.
  const paneFocus = useRef<'drill' | DrilledPane | null>(null)
  const previousShowSearch = useRef(showSearch)
  useEffect(() => {
    const changedSearchMode = previousShowSearch.current !== showSearch
    previousShowSearch.current = showSearch
    const intent = paneFocus.current ?? (changedSearchMode && pane.kind === 'model' ? 'drill' : null)
    paneFocus.current = null
    if (!open || intent === null) return
    if (intent === 'drill') {
      if (pane.kind === 'detail') {
        // A detail pane places its own initial focus (autoFocus commits before
        // this effect); otherwise the surface keeps the menu's keys reachable.
        if (menuRef.current?.contains(document.activeElement) !== true) (menuRef.current ?? triggerRef.current)?.focus()
        return
      }
      if (pane.kind === 'model' && showSearch && !mobile) {
        searchRef.current?.focus()
        return
      }
      // The checked row is the value in use; a pane without one opens on its
      // first row.
      const checked = menuRef.current?.querySelector<HTMLElement>('[role="menuitemradio"][aria-checked="true"]:not([disabled])')
      const target = checked ?? menuItems().find(item => !item.disabled)
      // Rows a selection in flight disabled cannot take the keyboard; the
      // trigger does, so the card's keys still reach the menu.
      ;(target ?? triggerRef.current)?.focus()
      return
    }
    const cell = intent.kind === 'detail'
      ? Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[data-model-menu-pane]') ?? [])
        .find(button => button.dataset.modelMenuPane === intent.pane.key)
      : itemRefs.current[intent.kind === 'effort' ? 1 : 0]
    ;(cell !== null && cell !== undefined && !cell.disabled ? cell : triggerRef.current)?.focus()
  }, [open, pane, showSearch, mobile])

  useEffect(() => {
    const viewport = groupsRef.current
    if (viewport === null) return
    return observeStickyMenuGroups(viewport)
  }, [available, open, pane, filteredGroups])

  useLayoutEffect(() => {
    if (open && pane.kind === 'model' && activeModelIndex >= 0) {
      itemRefs.current[activeModelIndex]?.scrollIntoView({ block: 'nearest' })
    }
  }, [open, pane, activeModelIndex, visibleModels])

  const changeQuery = useCallback((next: string): void => {
    setQuery(next)
    setHighlightedIndex(0)
  }, [])
  const updateQuery = useCallback((event: ChangeEvent<HTMLInputElement>): void => {
    changeQuery(event.target.value)
  }, [changeQuery])
  const dismissToast = useCallback((): void => { setToast(null) }, [])

  if (!available) return null

  const show = (): void => {
    setSelectionFocus(false)
    triggerRef.current?.focus()
    setQuery('')
    setHighlightedIndex(null)
    if (currentChoice === undefined) paneFocus.current = 'drill'
    setPane(currentChoice === undefined ? MODEL_PANE : ROOT_PANE)
    setOpen(true)
    reload()
  }

  const close = (restoreFocus = false): void => {
    setOpen(false)
    if (restoreFocus) queueMicrotask(() => { triggerRef.current?.focus() })
  }

  const closeAfterSelection = (): void => {
    setSelectionFocus(true)
    close(true)
  }

  const drill = (next: DrilledPane): void => {
    setQuery('')
    setHighlightedIndex(null)
    paneFocus.current = 'drill'
    setPane(next)
  }

  /** Leave a drilled pane for the root one, handing the keyboard back to its cell. */
  const back = (from: DrilledPane): void => {
    paneFocus.current = from
    setPane(ROOT_PANE)
  }

  const controls: ModelMenuControls = {
    locked: locked || busy,
    dismiss: () => {
      close()
      triggerRef.current?.focus()
    },
    reportFailure: (message) => { setToast({ seq: ++toastSeq.current, text: message }) },
  }

  const moveFocus = (offset: number): void => {
    const items = menuItems()
    if (items.length === 0) return
    const active = items.findIndex(item => item === document.activeElement)
    // Focus outside the rows (the trigger, which keeps it while the menu
    // opens) enters at the end the step comes from: the first row forward,
    // the last row backward.
    const next = active === -1
      ? (offset > 0 ? 0 : items.length - 1)
      : (active + offset + items.length) % items.length
    items[next]?.focus()
  }

  backOrCloseRef.current = () => {
    // Escape backs out of a drilled pane first, then closes.
    if (pane.kind === 'detail' || (pane.kind !== 'root' && currentChoice !== undefined)) back(pane)
    else close(true)
  }

  const onRootKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'Escape' && open) {
      event.preventDefault()
      backOrCloseRef.current()
      return
    }
    if (!open) return
    if (pane.kind === 'detail' && event.key === 'Tab') {
      event.preventDefault()
      close(true)
      return
    }
    if (pane.kind === 'model' && showSearch && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault()
      if (!busy && visibleModels.length > 0) {
        const direction = event.key === 'ArrowDown' ? 1 : -1
        setHighlightedIndex((activeModelIndex + direction + visibleModels.length) % visibleModels.length)
        searchRef.current?.focus()
      }
      return
    }
    // The search field is the model pane's only text input.
    if (pane.kind === 'model' && showSearch && event.target === searchRef.current
      && (event.key === 'Enter' || (event.key === 'Tab' && !event.shiftKey))) {
      if (event.key === 'Tab' && visibleModels.length === 0) return
      event.preventDefault()
      const highlighted = visibleModels[activeModelIndex]
      if (!busy && highlighted !== undefined) choose(highlighted)
      return
    }
    // Tab settles like Enter and Shift+Tab leaves like Escape, so the menu's
    // keys mean what they mean in the composer. Both are consumed: the card
    // keeps the browser's focus traversal out while it is open.
    if (event.key === 'Tab') {
      if (event.shiftKey) {
        event.preventDefault()
        if (pane.kind !== 'root' && currentChoice !== undefined) back(pane)
        else close(true)
        return
      }
      // Settling activates the row the keyboard is on; with focus still on the
      // trigger, Tab enters the menu at the value in use instead. Any other
      // control inside the card (a retry button) keeps the browser's traversal,
      // so the keystroke stays unconsumed there.
      const focused = document.activeElement
      const rows = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>(
        'button[role="menuitem"]:not([disabled]), button[role="menuitemradio"]:not([disabled]), button[role="menuitemcheckbox"]:not([disabled]), button[role="switch"]:not([disabled])',
      ) ?? [])
      const row = rows.find(item => item === focused)
      if (row !== undefined) {
        event.preventDefault()
        row.click()
        return
      }
      if (focused !== triggerRef.current) return
      event.preventDefault()
      if (pane.kind === 'model' && showSearch) {
        setHighlightedIndex(null)
        searchRef.current?.focus()
        return
      }
      const checked = menuRef.current?.querySelector<HTMLElement>('[role="menuitemradio"][aria-checked="true"]:not([disabled])')
      ;(checked ?? rows.find(item => !item.disabled))?.focus()
      return
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      moveFocus(event.key === 'ArrowDown' ? 1 : -1)
    }
  }

  const onBlur = (event: FocusEvent<HTMLDivElement>): void => {
    if (event.relatedTarget instanceof Element && event.relatedTarget.closest('[data-dsh-toast]') !== null) return
    // Clicking explanation text can clear focus without leaving its page.
    if (pane.kind === 'detail' && event.relatedTarget === null) return
    if (rootRef.current?.contains(event.relatedTarget) === true
      || menuRef.current?.contains(event.relatedTarget) === true) return
    close()
  }

  const announceSelectionFailure = (error: { code: string; message: string }, kind?: ModelErrorKind | null): void => {
    toastSeq.current += 1
    const failureKind = kind ?? classifyModelError(error, { operation: 'select' }).kind
    setToast({
      seq: toastSeq.current,
      text: t(modelErrorMessageKey(failureKind, { isPeer: state.isPeer === true, operation: 'select' })),
    })
  }

  const settleSelection = (result: Awaited<ReturnType<ModelSelectInjected['select']>>): void => {
    if (result === undefined) return
    if (result.ok) {
      if (rootRef.current !== null) closeAfterSelection()
      return
    }
    announceSelectionFailure(result.error)
  }

  const rejectSelection = (): void => {
    const snapshot = directory.getSnapshot()
    if (snapshot.error !== null) {
      announceSelectionFailure({ code: 'selection/rejected', message: snapshot.error }, snapshot.errorKind ?? null)
    }
  }

  const submit = (selection: ModelSelection): void => {
    lastActionRef.current = 'select'
    // Disabled option rows cannot retain focus while a selection is pending.
    setSelectionFocus(true)
    triggerRef.current?.focus()
    closeAfterSelection()
    // The outcome belongs to the Session it was submitted for; after a switch
    // that Session's own store already carries it.
    const origin = sessionId
    void select(selection).then(
      (result) => { if (liveSession.current === origin) settleSelection(result) },
      () => { if (liveSession.current === origin) rejectSelection() },
    )
  }

  const choose = (selection: ModelSelection): void => {
    const source = state.sources?.[modelSourceKey(selection.provider, selection.model)]
    if (source?.available === false) {
      announceSelectionFailure({ code: 'model/source-offline', message: '' }, 'source-offline')
      return
    }
    if (state.current?.provider === selection.provider && state.current.model === selection.model) {
      closeAfterSelection()
      return
    }
    submit(selection)
  }

  const chooseEffort = (effort: string | undefined): void => {
    if (state.current === null) return
    if (effectiveEffort === effort) {
      closeAfterSelection()
      return
    }
    const selection: ModelSelection = {
      provider: state.current.provider,
      model: state.current.model,
      ...effort === undefined ? {} : { reasoningEffort: effort },
    }
    submit(selection)
  }

  const waiting = state.current === null && state.status === 'loading'
  const modelLabel = waiting ? t('trigger.loading') : currentChoice?.model.name
      ?? (state.current === null || isInternalRelayProviderId(state.current.provider)
        ? t('trigger.fallback') : `${state.current.provider}/${state.current.model}`)
  const triggerLabel = effortLabel === undefined ? modelLabel : `${modelLabel} · ${effortLabel}`
  const triggerBadgeKind = state.current === null ? null : modelCloudBadgeKind(
    state.current.provider,
    state.sources?.[modelSourceKey(state.current.provider, state.current.model)],
    state.isPeer === true,
  )
  const triggerBadgeLabel = triggerBadgeKind === 'vault' ? t('source.cloud') : t('group.relay')
  const triggerAriaModel = triggerBadgeKind !== null ? `${modelLabel} · ${triggerBadgeLabel}` : modelLabel
  const triggerAria = waiting
    ? t('trigger.loading')
    : state.current === null
      ? t('trigger.selectAria')
      : effortLabel === undefined
        ? t('trigger.aria', { model: triggerAriaModel })
        : t('trigger.ariaEffort', { model: triggerAriaModel, effort: effortLabel })
  const renderModelLabel = (
    provider: ModelLabelOwner['provider'], model: ModelLabelOwner['model'],
    placement: ModelLabelOwner['placement'], selected: boolean, fallback: ReactNode = model.name,
    className?: string,
  ) => (
    <span className={className} data-provider-id={provider.id} data-model-id={model.id}>
      {renderSlot('conversation.input.model.label', {
        provider, model, placement, selected,
      }, {
        fallback: model.badge === undefined ? fallback : (
          <span className={css.badgedName}>
            {placement === 'trigger' ? <><Tag className={css.badge} tone={model.badge.tone}>{resolveText(model.badge.text)}</Tag>{' '}</> : null}
            <span className={css.badgedNameText}>{fallback}</span>
            {placement === 'trigger' ? null : <>{' '}<Tag className={css.badge} tone={model.badge.tone}>{resolveText(model.badge.text)}</Tag></>}
          </span>
        ),
      })}
    </span>
  )
  let itemIndex = 0
  let modelIndex = 0
  const itemRef = () => {
    const at = itemIndex++
    return (node: HTMLButtonElement | null) => { itemRefs.current[at] = node }
  }

  return (
    <div
      ref={rootRef}
      className={css.root}
      onKeyDown={onRootKeyDown}
      onBlur={onBlur}
      onMouseDown={(event) => {
        // WebKit blurs a focused row before click unless the button's mousedown
        // keeps focus. Pressing non-focusable card content (a provider heading,
        // padding, status text) would move focus to the body and close the card
        // through onBlur; other focusable controls, which plugin options may
        // render, keep their default focus, and a detail pane keeps the default
        // so its prose stays selectable.
        // A text target has no `closest`, so it matches neither test.
        const target = event.target as Partial<Element>
        if (target.closest?.('button') != null
          || (pane.kind !== 'detail' && menuRef.current?.contains(event.target as Node) === true
            && target.closest?.('a[href], input, select, textarea, [role="button"], [contenteditable], [tabindex]') === null)
        ) event.preventDefault()
      }}
    >
      <button
        ref={triggerRef}
        type="button"
        className={css.trigger}
        style={anchorStyle}
        aria-label={triggerAria}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? `${id}-menu` : undefined}
        title={triggerBadgeKind !== null ? `${triggerLabel} · ${triggerBadgeLabel}` : triggerLabel}
        data-source-badge={triggerBadgeKind ?? undefined}
        aria-busy={busy || waiting}
        data-selection-focus={selectionFocus ? '' : undefined}
        onBlur={() => { setSelectionFocus(false) }}
        disabled={locked}
        onClick={() => {
          if (open) {
            close(true)
          } else {
            show()
          }
        }}
      >
        {triggerBadgeKind !== null
          ? <ModelCloudGlyph className={css.triggerIcon} size={16} />
          : <IconDataOutlineRegular className={css.triggerIcon} size={16} />}
        {state.current === null ? <span className={clsx(css.triggerLabel, css.initialLabel)}>
          <span className={css.initialReserve} aria-hidden>{t('trigger.fallback')}</span>
          <span className={css.initialReserve} aria-hidden>{t('trigger.loading')}</span>
          <FlipText className={css.initialCaption} text={modelLabel} />
        </span> : currentChoice === undefined
          ? <FlipText className={css.triggerLabel} text={modelLabel} />
          : renderModelLabel(
            currentChoice.group.provider, currentChoice.model, 'trigger', true,
            <FlipText className={css.triggerLabel} text={modelLabel} />, css.triggerSlot,
          )}
        {triggerBadgeKind !== null && (
          <span className={css.triggerSourceBadge} title={triggerBadgeLabel} data-source-badge={triggerBadgeKind} aria-hidden="true">
            <ModelCloudGlyph size={12} />
          </span>
        )}
        {effortLabel !== undefined && <FlipText className={css.triggerEffort} text={effortLabel} />}
        {busy || waiting
          ? <StateDot state="ongoing" size={16} />
          : null}
      </button>

      {/* Portaled to the application document's body so the sidebar and
          column overflow clips cannot crop the card; synthetic events still
          bubble through this React subtree, keeping onKeyDown/onBlur live. */}
      {mounted && <Portal>
        <MenuSurface
          ref={menuRef}
          data-model-menu=""
          tabIndex={pane.kind === 'detail' ? -1 : undefined}
          id={`${id}-menu`}
          className={clsx(css.menu, (pane.kind === 'root' || pane.kind === 'detail') && css.settingsMenu)}
          style={menuPos ?? { visibility: 'hidden' }}
          // A detail pane holds plugin controls and prose, not menu items.
          role={pane.kind === 'model' || pane.kind === 'detail' ? 'group' : 'menu'}
          aria-label={pane.kind === 'detail' ? pane.pane.title : t('menu.aria')}
          aria-busy={view.state.status === 'loading' || viewBusy}
          data-dsh-motion="popover"
          data-state={motionState}
          aria-hidden={open ? undefined : true}
          inert={!open || undefined}
        >
          {pane.kind === 'root' && (
            <>
              <button ref={itemRef()} type="button" role="menuitem" className={css.cell} onClick={() => { drill(MODEL_PANE) }}>
                <span className={css.cellLabel}>{t('menu.model')}</span>
                <span className={css.cellValue}>
                  {currentChoice === undefined ? modelLabel : renderModelLabel(currentChoice.group.provider, currentChoice.model, 'menu', true)}
                </span>
                <IconChevronRightOutlineRegular className={css.cellChevron} />
              </button>
              {reasoning !== undefined && (
                <button ref={itemRef()} type="button" role="menuitem" className={css.cell} onClick={() => { drill(EFFORT_PANE) }}>
                  <span className={css.cellLabel}>{t('menu.effort')}</span>
                  <span className={css.cellValue}>{effortLabel}</span>
                  <IconChevronRightOutlineRegular className={css.cellChevron} />
                </button>
              )}
              {renderSlot('conversation.input.model.options', { ...controls, openPane: (pane) => { drill({ kind: 'detail', pane }) } })}
            </>
          )}

          {pane.kind === 'model' && (
            <>
              {view.showSearch && <div className={css.searchRow}>
                <span className={css.searchIcon} aria-hidden="true">
                  <IconSearchOutlineRegular size={14} />
                </span>
                <Input
                  ref={searchRef}
                  className={clsx(css.search, query !== '' && css.searchWithQuery)}
                  type="text"
                  role="searchbox"
                  aria-label={t('search.placeholder')}
                  aria-controls={`${id}-models`}
                  aria-activedescendant={activeModelIndex < 0 ? undefined : `${id}-model-${activeModelIndex}`}
                  placeholder={t('search.placeholder')}
                  value={query}
                  readOnly={busy}
                  onChange={updateQuery}
                />
                {query !== '' && (
                  <button
                    type="button"
                    className={css.searchClear}
                    aria-label={t('search.clear')}
                    disabled={busy}
                    onClick={() => {
                      changeQuery('')
                      searchRef.current?.focus()
                    }}
                  >
                    <IconCloseFillRegular />
                  </button>
                )}
              </div>}
              <div
                ref={groupsRef}
                id={`${id}-models`}
                className={clsx(css.groups, 'scrollable')}
                role="menu"
                aria-label={t('menu.model')}
                hidden={filteredGroups.length === 0}
              >
                {view.filteredGroups.map((group) => {
                  return (
                    <MenuGroup key={group.id} label={group.provider.name}>
                      {group.models.map((model) => {
                        const index = modelIndex++
                        const selected = view.state.current?.provider === group.id && view.state.current.model === model.id
                        const modelSource = view.state.sources?.[modelSourceKey(group.id, model.id)]
                        const sourceOffline = modelSource?.available === false
                        const badgeKind = modelCloudBadgeKind(group.id, modelSource, view.state.isPeer === true)
                        const badgeLabel = badgeKind === 'vault' ? t('source.cloud') : t('group.relay')
                        return (
                          <button
                            ref={itemRef()}
                            type="button"
                            role="menuitemradio"
                            aria-checked={selected}
                            data-source-offline={sourceOffline ? '' : undefined}
                            data-source-badge={badgeKind ?? undefined}
                            id={`${id}-model-${index}`}
                            tabIndex={showSearch ? -1 : 0}
                            onFocus={() => { setHighlightedIndex(index) }}
                            data-highlighted={index === activeModelIndex ? '' : undefined}
                            className={clsx(
                              css.option, css.modelOption, selected && css.selected, index === activeModelIndex && css.optionActive,
                            )}
                            onMouseMove={busy || sourceOffline || index === activeModelIndex ? undefined : () => {
                              if (showSearch) setHighlightedIndex(index)
                              else itemRefs.current[index]?.focus()
                            }}
                            key={model.id}
                            title={model.name}
                            disabled={viewBusy || sourceOffline}
                            onClick={() => { choose({ provider: group.id, model: model.id }) }}
                          >
                            <span className={css.optionCopy}>
                              <span className={css.modelName}>{renderModelLabel(group.provider, model, 'option', selected)}</span>
                            </span>
                            {(badgeKind !== null || sourceOffline) && (
                              <span className={css.modelMeta}>
                                {sourceOffline && <span className={css.modelOfflineText}>{t('status.offline')}</span>}
                                {badgeKind !== null && (
                                  <span
                                    className={css.modelSourceIcon}
                                    role="img"
                                    aria-label={badgeLabel}
                                    title={sourceOffline ? `${badgeLabel} · ${t('status.offline')}` : badgeLabel}
                                    data-source-badge={badgeKind}
                                    data-source-offline={sourceOffline ? '' : undefined}
                                  >
                                    <ModelCloudGlyph size={12} />
                                  </span>
                                )}
                              </span>
                            )}
                            <span className={css.check}>
                              {view.state.pending?.provider === group.id && view.state.pending.model === model.id
                                ? <StateDot state="ongoing" />
                                : selected ? <IconCheckOutlineRegular /> : null}
                            </span>
                          </button>
                        )
                      })}
                    </MenuGroup>
                  )
                })}
              </div>
              {view.state.status === 'ready' && filteredGroups.length === 0 && (
                <div className={css.empty} role="status">{t(choices.length === 0 ? 'empty.models' : 'search.empty')}</div>
              )}
            </>
          )}

          {pane.kind === 'effort' && (
            <>
              <div className={clsx(css.groups, 'scrollable')}>
                {view.effortChoices.length === 0
                  ? <div className={css.empty}>{t('empty.efforts')}</div>
                  : view.effortChoices.map(level => (
                    <button
                      ref={itemRef()}
                      type="button"
                      role="menuitemradio"
                      aria-checked={view.effort === level.effort}
                      className={clsx(css.option, view.effort === level.effort && css.selected)}
                      key={level.key}
                      disabled={viewBusy}
                      onClick={() => { chooseEffort(level.effort) }}
                    >
                      <span className={css.optionCopy}>
                        <span className={css.modelName}>{level.label}</span>
                      </span>
                      <span className={css.check}>
                        {view.state.pending !== null && view.state.pending.provider === view.state.current?.provider
                          && view.state.pending.model === view.state.current.model && view.state.pending.reasoningEffort === level.effort
                          ? <StateDot state="ongoing" />
                          : view.effort === level.effort ? <IconCheckOutlineRegular /> : null}
                      </span>
                    </button>
                  ))}
              </div>
            </>
          )}
          {pane.kind === 'detail' && (
            <div className={clsx(css.groups, 'scrollable')}>
              {renderSlot('conversation.input.model.pane', controls, { entryKey: pane.pane.key })}
            </div>
          )}
        </MenuSurface>
      </Portal>}
      {toast !== null && (
        <Toast
          key={toast.seq}
          text={toast.text}
          tone={toast.catalog === true ? 'warning' : 'error'}
          icon={<IconWarningOutlineRegular />}
          holdMs={toast.catalog === true ? null : undefined}
          dismissLabel={t('close')}
          actions={toast.catalog === true ? [{ label: t('action.reload'), onClick: reload }] : undefined}
          anchor={rootRef.current?.closest<HTMLElement>('[data-composer-card]') ?? null}
          onDone={dismissToast}
        />
      )}
    </div>
  )
}
