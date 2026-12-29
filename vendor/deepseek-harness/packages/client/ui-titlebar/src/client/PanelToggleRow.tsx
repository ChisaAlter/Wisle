/** Interface Settings rows for titlebar panel-toggle visibility. */
import { useId, type ChangeEvent } from 'react'
import type { ObservableSnapshot, SnapshotSelectorHook } from '@deepseek-ai/dsh-client-store'
import type { ShortcutCatalogEntry } from '@deepseek-ai/dsh-client-shortcuts/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { InfoTip, Switch } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { TitlebarKey } from './locales.ts'
import { NS } from './locales.ts'
import {
  formatShortcutKeys, resolveTitlebarShortcut, SURFACES_SHORTCUT_ID, TERMINAL_SHORTCUT_ID,
  type TitlebarShortcutAction,
} from './PanelToggles.tsx'
import css from './PanelToggleRow.module.css'

/** Registration-side visibility face shared by both panel-toggle rows. */
export interface PanelToggleRowInjected {
  hooks: {
    /** Persisted button visibility bound as useVisible. */
    visible: ObservableSnapshot<boolean>
    /** Host writability bound as useWritable. */
    writable: ObservableSnapshot<boolean>
    /** Effective shortcut catalog bound as useShortcuts. */
    shortcuts: ObservableSnapshot<readonly ShortcutCatalogEntry[]>
  }
  /** Change whether the matching titlebar button is drawn. */
  setVisible: (value: boolean) => void
}

/** Full Settings-row props. */
export type PanelToggleRowProps =
  PropsRuntime<'settings.interface.item'>
  & PropsLocale<typeof NS>
  & Omit<InjectFace<PanelToggleRowInjected>, 'useShortcuts'>
  & { useShortcuts?: SnapshotSelectorHook<readonly ShortcutCatalogEntry[]> | undefined }

const EMPTY_SHORTCUTS: readonly ShortcutCatalogEntry[] = []
const useEmptyShortcuts: SnapshotSelectorHook<readonly ShortcutCatalogEntry[]> = selector => selector(EMPTY_SHORTCUTS)

/* jscpd:ignore-start */
function PanelToggleRow({
  useVisible, useWritable, useShortcuts, setVisible, t, titleKey, descriptionKey, descriptionWithShortcutKey,
  action, shortcutId,
}: PanelToggleRowProps & {
  titleKey: TitlebarKey
  descriptionKey: TitlebarKey
  descriptionWithShortcutKey: TitlebarKey
  action: TitlebarShortcutAction
  shortcutId: string
}) {
  const visible = useVisible(value => value)
  const writable = useWritable(value => value)
  const useShortcutEntries = useShortcuts ?? useEmptyShortcuts
  const shortcut = useShortcutEntries(entries => entries.find(entry => entry.id === shortcutId))
  const shortcutText = formatShortcutKeys(resolveTitlebarShortcut(shortcut, action).keys)
  const description = shortcutText === ''
    ? t(descriptionKey)
    : t(descriptionWithShortcutKey).replace('{shortcut}', shortcutText)
  const titleId = useId()

  return (
    <div className={css.row}>
      <div className={css.rowText}>
        <div className={css.titleRow}>
          <div className={css.title} id={titleId}>{t(titleKey)}</div>
          <InfoTip content={description} subject={t(titleKey)} />
        </div>
      </div>
      <Switch
        checked={visible}
        disabled={!writable}
        aria-labelledby={titleId}
        onChange={(event: ChangeEvent<HTMLInputElement>) => {
          setVisible(event.target.checked)
        }}
      />
    </div>
  )
}

/**
 * Render the terminal-drawer titlebar Switch.
 * @param props - composed Settings slot props.
 * @returns the preference row.
 */
export function TerminalToggleRow(props: PanelToggleRowProps) {
  return (
    <PanelToggleRow
      {...props}
      titleKey="settings.terminalToggle.title"
      descriptionKey="settings.terminalToggle.description"
      descriptionWithShortcutKey="settings.terminalToggle.descriptionWithShortcut"
      action="terminal"
      shortcutId={TERMINAL_SHORTCUT_ID}
    />
  )
}

/**
 * Render the surfaces-column titlebar Switch.
 * @param props - composed Settings slot props.
 * @returns the preference row.
 */
export function SurfacesToggleRow(props: PanelToggleRowProps) {
  return (
    <PanelToggleRow
      {...props}
      titleKey="settings.surfacesToggle.title"
      descriptionKey="settings.surfacesToggle.description"
      descriptionWithShortcutKey="settings.surfacesToggle.descriptionWithShortcut"
      action="surfaces"
      shortcutId={SURFACES_SHORTCUT_ID}
    />
  )
}
/* jscpd:ignore-end */
