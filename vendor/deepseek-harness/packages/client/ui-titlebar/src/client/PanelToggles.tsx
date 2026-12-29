import { useEffect, type ReactNode } from 'react'
import clsx from 'clsx'
import {
  foregroundModalSurfaces, IconPanelLeftOutlineMedium, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ObservableSnapshot, SnapshotSelectorHook } from '@deepseek-ai/dsh-client-store'
import type { ShortcutCatalogEntry } from '@deepseek-ai/dsh-client-shortcuts/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import { isEditableKeyboardTarget, isSurfacesShortcut, isTerminalShortcut, isTextEntryTarget } from './keybindings.ts'
import { NS } from './locales.ts'
import css from './PanelToggles.module.css'

/** Command id of the terminal drawer shortcut registered in apply.ts. */
export const TERMINAL_SHORTCUT_ID = 'terminal.drawer.toggle'
/** Command id of the surfaces column shortcut registered in apply.ts. */
export const SURFACES_SHORTCUT_ID = 'surfaces.toggle'

/** The panel-toggle action whose shortcut presentation is requested. */
export type TitlebarShortcutAction = 'terminal' | 'surfaces'

/** Platform-formatted shortcut keycaps and ARIA value for one titlebar action. */
export interface TitlebarShortcutDisplay {
  keys: readonly string[] | undefined
  aria: string | undefined
}

/** Layout writes injected into the titlebar trailing contribution. */
export interface PanelTogglesInjected {
  toggleSurfaces: () => void
  toggleTerminalDrawer: () => void
  hooks: {
    /** Persisted terminal-drawer button visibility bound as useTerminalToggle. */
    terminalToggle: ObservableSnapshot<boolean>
    /** Persisted surfaces-column button visibility bound as useSurfacesToggle. */
    surfacesToggle: ObservableSnapshot<boolean>
    /** Effective shortcut catalog bound as useShortcuts. */
    shortcuts: ObservableSnapshot<readonly ShortcutCatalogEntry[]>
  }
}

export type PanelTogglesProps =
  PropsRuntime<'shell.titlebar.trailing'>
  & PropsLocale<typeof NS>
  & Omit<InjectFace<PanelTogglesInjected>, 'useShortcuts'>
  & { useShortcuts?: SnapshotSelectorHook<readonly ShortcutCatalogEntry[]> | undefined }

const EMPTY_SHORTCUTS: readonly ShortcutCatalogEntry[] = []
const useEmptyShortcuts: SnapshotSelectorHook<readonly ShortcutCatalogEntry[]> = selector => selector(EMPTY_SHORTCUTS)

/** Whether the current document/device platform presents macOS chords. */
export function isMacShortcutPlatform(): boolean {
  if (typeof document !== 'undefined') {
    const platform = document.documentElement?.dataset?.platform
    if (platform !== undefined && platform !== '') return /darwin|mac|iphone|ipad/iu.test(platform)
  }
  if (typeof navigator !== 'undefined') {
    const probe = `${navigator.platform ?? ''} ${navigator.userAgent ?? ''}`
    if (/darwin|mac|iphone|ipad|macintosh/iu.test(probe)) return true
  }
  return false
}

function platformShortcut(action: TitlebarShortcutAction, mac: boolean): TitlebarShortcutDisplay {
  if (action === 'surfaces') {
    return mac
      ? { keys: ['⌘', '\\'], aria: 'Meta+\\' }
      : { keys: ['Ctrl', '\\'], aria: 'Control+\\' }
  }
  return mac
    ? { keys: ['⌘', '`'], aria: 'Meta+`' }
    : { keys: ['Ctrl', '`'], aria: 'Control+`' }
}

/**
 * Resolve the effective shortcut presentation for a titlebar action.
 * An explicit user override (including unbinding) wins over platform defaults.
 * When the catalog has no effective entry (for example Web without desktop
 * defaults), fall back to the current platform's chord.
 * @param shortcut - catalog entry for the action, when registered.
 * @param action - terminal drawer or surfaces toggle.
 * @returns keycaps and ARIA chord for the button tooltip and label.
 */
export function resolveTitlebarShortcut(
  shortcut: ShortcutCatalogEntry | undefined,
  action: TitlebarShortcutAction,
): TitlebarShortcutDisplay {
  if (shortcut === undefined) return platformShortcut(action, isMacShortcutPlatform())
  if (shortcut.binding === null) {
    // Web/Linux profiles can have a registered command with no default binding.
    // Only an explicit user edit marks it as intentionally unbound.
    if (shortcut.modified === false) return platformShortcut(action, isMacShortcutPlatform())
    return { keys: undefined, aria: undefined }
  }
  const keys = shortcut.keys.length > 0 ? shortcut.keys : undefined
  return keys === undefined ? { keys: undefined, aria: undefined } : { keys, aria: shortcut.aria }
}

/** Join platform-presented keycaps into a compact plain-text hint. */
export function formatShortcutKeys(keys: readonly string[] | undefined): string {
  if (keys === undefined || keys.length === 0) return ''
  return keys.join(keys.includes('+') ? '' : '+')
}

/** Whether a Session's presentation explicitly suppresses the fixed right sidebar. */
function isRightbarDisabledPresentation(presentation: unknown): boolean {
  return (presentation as { readonly rightbar?: string } | null | undefined)?.rightbar === 'none'
}

/**
 * Render the titlebar terminal-drawer and surfaces-column ghost toggles.
 * @param props - layout widths, workspace list, toggle callbacks, and copy.
 * @returns the two icon toggles.
 */
export function PanelToggles({
  rightbarShown,
  terminalDrawer,
  hideLayoutToggles,
  usePanelInfo,
  useSessions,
  useWorkspaces,
  useTerminalToggle,
  useSurfacesToggle,
  useShortcuts,
  toggleSurfaces,
  toggleTerminalDrawer,
  t,
}: PanelTogglesProps): ReactNode {
  const useShortcutEntries = useShortcuts ?? useEmptyShortcuts
  const terminalShortcut = useShortcutEntries(entries => entries.find(entry => entry.id === TERMINAL_SHORTCUT_ID))
  const surfacesShortcut = useShortcutEntries(entries => entries.find(entry => entry.id === SURFACES_SHORTCUT_ID))
  const onConversation = usePanelInfo(info => info.activePanelId === null)
  const sessionRightbarDisabled = useSessions((s) => {
    const mainView = Object.values(s.byId).find(session => (session.retainedBy.mainView ?? 0) > 0)
    return isRightbarDisabledPresentation(mainView?.presentation)
  })
  const rightbarDisabled = onConversation && sessionRightbarDisabled
  const terminalAvailable = useWorkspaces(s => s.items.length > 0)
  const terminalOpen = terminalDrawer > 0
  const surfacesOpen = rightbarShown
  const showTerminal = useTerminalToggle(value => value)
  const showSurfaces = useSurfacesToggle(value => value) && !rightbarDisabled
  const terminalDisplay = resolveTitlebarShortcut(terminalShortcut, 'terminal')
  const surfacesDisplay = resolveTitlebarShortcut(surfacesShortcut, 'surfaces')
  const terminalKeys = terminalAvailable ? terminalDisplay.keys : undefined
  const terminalAria = terminalAvailable ? terminalDisplay.aria : undefined
  const surfacesKeys = surfacesDisplay.keys
  const surfacesAria = surfacesDisplay.aria

  useEffect(() => {
    // Desktop runtime owns both chords through the shortcut registry
    // (surfaces.toggle / terminal.drawer.toggle in apply.ts); keeping this DOM
    // listener would be a second track racing the same actions.
    if (hideLayoutToggles || document.documentElement.dataset.platform !== undefined) return
    const onKey = (event: KeyboardEvent) => {
      if (isSurfacesShortcut(event)) {
        if (isEditableKeyboardTarget(event.target)) return
        if (foregroundModalSurfaces(document).length > 0) return
        event.preventDefault()
        if (rightbarDisabled) {
          window.dispatchEvent(new CustomEvent('dsh:toggle-bot-task-deck'))
        } else {
          toggleSurfaces()
        }
        return
      }
      if (isTerminalShortcut(event)) {
        // The drawer toggle still applies with focus inside the terminal, so
        // only text entry fields are exempt for this shortcut.
        if (isTextEntryTarget(event.target)) return
        if (!terminalAvailable) return
        event.preventDefault()
        toggleTerminalDrawer()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => { window.removeEventListener('keydown', onKey) }
  }, [hideLayoutToggles, rightbarDisabled, terminalAvailable, toggleSurfaces, toggleTerminalDrawer])

  if (hideLayoutToggles || (!showTerminal && !showSurfaces)) return null

  return (
    <div className={css.cluster} data-panel-layout-controls>
      {showTerminal ? (
        <Tooltip
          label={terminalAvailable ? t('terminal.toggle') : t('terminal.unavailable')}
          shortcutKeys={terminalKeys}
          side="bottom"
        >
          <button
            type="button"
            className={clsx(css.toggle, terminalOpen && css.pressed)}
            data-panel-toggle="terminal"
            aria-label={t('terminal.toggle')}
            aria-keyshortcuts={terminalAria}
            aria-pressed={terminalOpen}
            disabled={!terminalAvailable}
            onClick={() => { toggleTerminalDrawer() }}
          >
            <IconPanelLeftOutlineMedium className={css.bottom} size={16} />
          </button>
        </Tooltip>
      ) : null}
      {showSurfaces ? (
        <Tooltip
          label={t('surfaces.toggle')}
          shortcutKeys={surfacesKeys}
          side="bottom"
        >
          <button
            type="button"
            className={clsx(css.toggle, surfacesOpen && css.pressed)}
            data-panel-toggle="rightbar"
            data-desktop-header-rightbar-btn="true"
            aria-label={t('surfaces.toggle')}
            aria-keyshortcuts={surfacesAria}
            aria-pressed={surfacesOpen}
            onClick={() => { toggleSurfaces() }}
          >
            <IconPanelLeftOutlineMedium className={css.right} size={16} />
          </button>
        </Tooltip>
      ) : null}
    </div>
  )
}
