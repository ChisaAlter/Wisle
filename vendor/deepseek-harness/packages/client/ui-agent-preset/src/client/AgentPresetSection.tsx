/** Session-mode selection settings: built-in and custom modes, Chat/Legacy advanced switches, guides, viewer, and mode creation. */
import type { ReactNode } from 'react'
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import {
  Button, IconBrowseOutlineRegular, IconChevronDownOutlineRegular, IconChevronUpOutlineRegular,
  IconLoadingOutlineRegular, IconPlusOutlineRegular, MenuSurface, Modal, SettingsPage, SettingsPageHeader,
  Switch, Tag, Toast, Tooltip, useDismissOnOutsidePointer, useModalLayer,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ObservableSnapshot, SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { ConfigFormSnapshot } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { AgentPresetSectionState } from './section-store.ts'
import { isBuiltInPreset, presetDisplayText } from './locales.ts'
import { PresetGuideDialog, presetGuide, trapPresetReaderTab, type PresetGuidePage } from './PresetGuideDialog.tsx'
import css from './AgentPresetSection.module.css'

/** Settings actions and their shared controller state. */
export interface AgentPresetSectionInjected {
  hooks: {
    agentPresetSection: SnapshotStore<AgentPresetSectionState>
    /** Availability and revision of the Host preset settings document. */
    presetSettings: ObservableSnapshot<ConfigFormSnapshot<unknown>>
  }
  /** Open a mode-creation draft in Agent Mode; hides the button reactively via `creatorAvailable` while unbound. */
  startModeDraft?: () => void
  load: () => Promise<void>
  /** Open one preset's declared composition in the read-only viewer. */
  view: (id: string) => Promise<void>
  /** Close the read-only viewer. */
  closeView: () => void
  /** Change Chat availability without changing the default mode. */
  setChat: (enabled: boolean) => Promise<void>
  /** Change Legacy availability without restoring an old default on enable. */
  setLegacy: (enabled: boolean) => Promise<void>
  makeDefault: (id: string) => Promise<void>
}
/** Props assembled by the settings renderer. */
export type AgentPresetSectionProps = PropsRuntime<'settings.section'> & PropsLocale<'settings.agentPreset'> & InjectFace<AgentPresetSectionInjected>

function CardDescription({ text }: { text: string }): ReactNode {
  const ref = useRef<HTMLSpanElement | null>(null)
  const [truncated, setTruncated] = useState(false)
  useLayoutEffect(() => {
    const el = ref.current
    /* v8 ignore next -- the ref is attached before layout effects run. */
    if (el === null) return
    const measure = () => { setTruncated(el.scrollHeight > el.clientHeight) }
    measure()
    // Card width follows the settings pane, which resizes with the window.
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => { observer.disconnect() }
  }, [text])
  return (
    // Capped near the card's own width: the default half-viewport bubble would
    // spill a description out of the settings dialog and across the app behind it.
    <Tooltip label={text} side="bottom" delayMs={400} disabled={!truncated} maxWidth={360}>
      {/* The empty title stops the card body's native tooltip from climbing to
        this span: a cut-off description answers with one bubble, not two. */}
      <span ref={ref} className={css.cardDesc} title="">{text}</span>
    </Tooltip>
  )
}

/** The mode-help buttons of one card, each opening the guide on its own page. */
function PresetHelpButtons({ help, name, t, showGuide }: {
  readonly help: NonNullable<ReturnType<typeof presetGuide>>
  readonly name: string
  readonly t: AgentPresetSectionProps['t']
  readonly showGuide: (content: NonNullable<ReturnType<typeof presetGuide>>, page: PresetGuidePage) => void
}) {
  const explain = useCallback((): void => { showGuide(help, 'explanation') }, [help, showGuide])
  const howTo = useCallback((): void => { showGuide(help, 'usage') }, [help, showGuide])
  return (
    <div className={css.cardHelp}>
      <Button variant="ghost" className={css.helpButton} aria-label={`${t('modeExplanation')}: ${name}`}
        onClick={explain}>{t('modeExplanation')}</Button>
      <Button variant="ghost" className={css.helpButton} aria-label={`${t('howToUse')}: ${name}`}
        onClick={howTo}>{t('howToUse')}</Button>
    </div>
  )
}

function ModeSwitch({ label, hint, enabled, disabled, setEnabled }: {
  label: string
  hint: string
  enabled: boolean
  disabled: boolean
  setEnabled: (enabled: boolean) => Promise<void>
}) {
  const hintId = useId()
  const toggle = useCallback((next: boolean) => { void setEnabled(next) }, [setEnabled])
  return <div className={css.switchRow}>
    <div>
      <div className={css.switchLabel}>{label}</div>
      <div id={hintId} className={css.switchHint}>{hint}</div>
    </div>
    <Switch checked={enabled} label={label} describedBy={hintId} onChange={toggle} disabled={disabled} />
  </div>
}

/** Keep focus and dismissal local to the open settings panel even when all switches are disabled. */
function AdvancedSettings({
  chatEnabled, chatDisabled, chatIsDefault, legacyEnabled, legacyDisabled, setChat, setLegacy, t, useDocumentPortal,
}: Pick<AgentPresetSectionProps, 'setChat' | 'setLegacy' | 't' | 'useDocumentPortal'>
  & Pick<AgentPresetSectionState, 'chatEnabled' | 'legacyEnabled'>
  & { chatDisabled: boolean; chatIsDefault: boolean; legacyDisabled: boolean }) {
  const Portal = useDocumentPortal()
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const id = useId()
  const anchorName = `--dsh-preset-settings-${id.replace(/[^\w-]/g, '')}`
  const togglePanel = useCallback(() => { setOpen(value => !value) }, [])
  const closePanel = useCallback(() => { setOpen(false) }, [])
  useDismissOnOutsidePointer(trigger, open, setOpen, panel)
  useModalLayer(panel, open, closePanel)
  const Chevron = open ? IconChevronUpOutlineRegular : IconChevronDownOutlineRegular
  return <>
    <Button ref={trigger} size="sm" className={css.advancedButton} style={{ anchorName }}
      aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? id : undefined} onClick={togglePanel}>
      {t('advancedSettings')}<Chevron size={12} />
    </Button>
    {open && <Portal>
      <MenuSurface ref={panel} id={id} role="dialog" data-menu-popup="" aria-label={t('advancedSettings')} tabIndex={-1}
        className={css.advancedPanel} style={{ positionAnchor: anchorName }}>
        {chatEnabled !== undefined && <ModeSwitch label={t('enableChat')} hint={t(chatIsDefault ? 'chatDefaultHint' : 'chatHint')}
          enabled={chatEnabled} disabled={chatDisabled} setEnabled={setChat} />}
        {legacyEnabled !== undefined && <ModeSwitch label={t('legacyEnabled')} hint={t('legacyHint')}
          enabled={legacyEnabled} disabled={legacyDisabled} setEnabled={setLegacy} />}
      </MenuSurface>
    </Portal>}
  </>
}

/** Render the roster with its default, Chat and Legacy switches, mode help, composition viewer, and the custom mode entry.
 * @param props Settings actions, snapshot hooks and localized text.
 * @returns The preset settings section.
 */
export function AgentPresetSection({
  useAgentPresetSection, load, view, closeView, makeDefault, startModeDraft, setChat, setLegacy, usePresetSettings,
  close: closeSettings, t, useDocumentPortal,
}: AgentPresetSectionProps) {
  const state = useAgentPresetSection(value => value)
  const registryWritable = usePresetSettings(settings => settings.status === 'ready' && settings.writable
    && settings.revision !== undefined && settings.revision === state.settingsRevision)
  const busy = state.saving || state.status !== 'ready'
  const chatIsDefault = state.chatEnabled === true && state.rows.some(row => row.id === 'chat' && row.isDefault)
  const registryDisabled = busy || !registryWritable
  const defaultDisabled = registryDisabled || (chatIsDefault && state.chatWritable !== true)
  const [guide, setGuide] = useState<{
    content: NonNullable<ReturnType<typeof presetGuide>>
    page: PresetGuidePage
  } | null>(null)
  const [dismissedError, setDismissedError] = useState<string | null>(null)
  const [savingId, setSavingId] = useState<string | null>(null)
  const [readingId, setReadingId] = useState<string | null>(null)
  useEffect(() => { setDismissedError(null) }, [state.error])
  const viewTrigger = useRef<HTMLButtonElement | null>(null)
  const closeViewOnUnmount = useRef(closeView)
  useEffect(() => { void load() }, [load])
  useLayoutEffect(() => { closeViewOnUnmount.current = closeView }, [closeView])
  useEffect(() => () => { closeViewOnUnmount.current() }, [])
  const closeViewer = useCallback((): void => { closeView(); viewTrigger.current?.focus() }, [closeView])
  const closeGuide = useCallback((): void => { setGuide(null) }, [])
  const showGuide = useCallback((content: NonNullable<ReturnType<typeof presetGuide>>, page: PresetGuidePage): void => {
    setGuide({ content, page })
  }, [])
  const viewKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      closeViewer()
    } else trapPresetReaderTab(event)
  }, [closeViewer])
  const viewed = state.view
  const viewedRow = viewed === null ? undefined : state.rows.find(row => row.id === viewed.id)
  const viewedTitle = viewed === null ? '' : viewedRow === undefined ? viewed.title : presetDisplayText(viewedRow, t).name
  // Agent Mode authors presets in conversation; the button shows only while a live flow is bound and `ptc` is healthy.
  const creator = startModeDraft !== undefined && state.creatorAvailable
    && state.rows.some(row => row.id === 'ptc' && row.broken === undefined) ? startModeDraft : undefined
  /* The custom group is where a preset of one's own appears, so its entry
     stays on screen even while the group is empty. */
  const creatorButton = creator === undefined
    ? null
    : (
      <Button
        type="button"
        variant="outline"
        className={css.creatorButton}
        icon={<IconPlusOutlineRegular size={14} />}
        disabled={state.saving}
        onClick={() => { creator(); closeSettings() }}
      >
        {t('creatorDraft')}
      </Button>
    )
  return <SettingsPage className={css.page}>
    <SettingsPageHeader title={t('nav')} info={t('sectionIntro')} />
    {state.error !== null && state.error !== dismissedError ? <Toast key={state.error}
      text={state.error} tone="error" holdMs={null} dismissLabel={t('close')}
      onDone={() => { setDismissedError(state.error) }} /> : null}
    {([true, false] as const).map((builtIn) => {
      const rows = state.rows.filter(row => isBuiltInPreset(row) === builtIn && (!row.hidden || row.isDefault))
      const cards = builtIn ? css.builtInCards : css.customCards
      const advanced = builtIn && (state.chatEnabled !== undefined || state.legacyEnabled !== undefined)
      const entry = builtIn ? null : creatorButton
      if (rows.length === 0 && entry === null && !advanced) return null
      return <section key={String(builtIn)} className={css.group}>
        <div className={css.groupHeader}>
          <h3 className={css.groupHead}>{t(builtIn ? 'builtInGroup' : 'customGroup')}</h3>
          {advanced && <AdvancedSettings t={t} useDocumentPortal={useDocumentPortal}
            chatEnabled={state.chatEnabled} chatIsDefault={chatIsDefault} setChat={setChat}
            chatDisabled={busy || state.chatWritable !== true || chatIsDefault}
            legacyEnabled={state.legacyEnabled} legacyDisabled={registryDisabled} setLegacy={setLegacy} />}
        </div>
        {rows.length === 0 ? null : <ul className={cards}>
          {rows.map((row) => {
            const display = presetDisplayText(row, t)
            const help = presetGuide(row.id, builtIn ? 'system' : 'user')
            const selectionAction = row.broken !== undefined ? t('brokenBadge')
              : t(row.isDefault ? 'inUse' : 'setDefault')
            return <li key={row.id} data-agent-preset-id={row.id} className={[
              css.card, row.broken === undefined ? undefined : css.cardBroken,
              row.isDefault ? css.cardActive : undefined,
            ].filter(Boolean).join(' ')}>
              <button type="button" className={css.cardMain} aria-pressed={row.isDefault}
                aria-busy={savingId === row.id} data-loading={savingId === row.id || undefined}
                disabled={row.isDefault || (row.broken === undefined && defaultDisabled)}
                aria-disabled={row.broken !== undefined} aria-label={`${selectionAction}: ${display.name}`} title={selectionAction}
                onClick={() => {
                  if (row.broken !== undefined) return
                  setSavingId(row.id)
                  void makeDefault(row.id).finally(() => { setSavingId(null) })
                }}>
                {savingId === row.id ? <span className={css.loadingOverlay} aria-hidden><IconLoadingOutlineRegular className={css.spinner} /></span> : null}
                <span className={css.cardHead}>
                  <span className={css.cardIdentity}>
                    <span className={css.cardName} title={display.name}>{display.name}</span>
                    {row.broken === undefined ? null : (
                      <Tooltip label={row.broken} side="bottom" maxWidth={360}>
                        <span className={css.brokenBadgeWrap}>
                          <Tag tone="danger">{t('brokenBadge')}</Tag>
                        </span>
                      </Tooltip>
                    )}
                    <Tag tone={row.isDefault ? 'solid' : 'outline'}>
                      {row.isDefault ? t('inUse') : t(builtIn ? 'builtInGroup' : 'customGroup')}
                    </Tag>
                  </span>
                  <code className={css.cardId} title={row.id}>{row.id}</code>
                </span>
                <CardDescription text={display.description ?? t('noDescription')} />
                {row.broken === undefined ? null : <span className={css.cardBrokenReason} role="alert">{row.broken}</span>}
              </button>
              <div className={css.cardFoot}>
                {help === undefined ? null : (
                  <PresetHelpButtons help={help} name={display.name} t={t} showGuide={showGuide} />
                )}
                {/* Reading the declaration is the one thing this page offers
                  beyond choosing: a broken preset's YAML is also where its
                  diagnostic points, so the viewer stays available for it. */}
                <Tooltip label={t('view')}>
                  <span className={css.toolAnchor}>
                    <Button size="sm" variant="ghost" className={css.iconButton}
                      loading={readingId === row.id} disabled={readingId !== null}
                      aria-label={`${t('view')}: ${display.name}`}
                      onClick={(event) => {
                        viewTrigger.current = event.currentTarget
                        setReadingId(row.id)
                        void view(row.id).finally(() => { setReadingId(null) })
                      }}>
                      <IconBrowseOutlineRegular />
                    </Button>
                  </span>
                </Tooltip>
              </div>
            </li>
          })}
        </ul>}
        {entry}
      </section>
    })}
    {guide === null ? null : <PresetGuideDialog guide={guide.content} initialPage={guide.page} t={t} onClose={closeGuide} />}
    <Modal open={viewed !== null} onClose={closeViewer} closeLabel={t('close')}
      onKeyDownCapture={viewKeyDown}
      title={viewed === null ? '' : `${t('view')} · ${viewedTitle}`} className={css.dialog as string}
      footer={<Button variant="outline" autoFocus onClick={closeViewer}>{t('close')}</Button>}>
      {viewed === null ? null : <pre className={css.viewerCode}>{viewed.content}</pre>}
    </Modal>
  </SettingsPage>
}
