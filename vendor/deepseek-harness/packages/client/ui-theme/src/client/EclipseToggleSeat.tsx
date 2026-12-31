/**
 * Slot seat for `theme.eclipse-toggle` (`ui-theme` domain). Renders the exact
 * 3D WebGL `<EclipseToggle>` used on the Appearance settings page, backed by the
 * shared theme snapshot and `ThemeRuntime.setTheme` runtime state, so external
 * hosts (such as the account launcher) compose it via `renderSlot` without any
 * cross-plugin value import.
 */
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { ThemePreference } from '../theme-settings.ts'
import { EclipseToggle } from './EclipseToggle.tsx'

/** Injected face for the theme eclipse switch seat. */
export interface ThemeEclipseToggleSeatInjected {
  /** Commit a color-scheme preference into the shared theme runtime. */
  setTheme: (id: ThemePreference) => void
}

/** Full props of the theme eclipse switch slot seat. */
export type ThemeEclipseToggleSeatProps = PropsRuntime<'theme.eclipse-toggle'>
  & PropsLocale<'settings.theme'> & ThemeEclipseToggleSeatInjected

/** Render the shared 3D eclipse planet switch synchronized with the active theme snapshot. */
export function ThemeEclipseToggleSeat({ useTheme, setTheme, t }: ThemeEclipseToggleSeatProps) {
  const resolvedMode = useTheme(snapshot => snapshot.active.colorScheme)
  const minimalMode = useTheme(snapshot => snapshot.minimalMode === true)
  return (
    <EclipseToggle
      resolvedMode={resolvedMode}
      minimalMode={minimalMode}
      t={t}
      onToggle={setTheme}
    />
  )
}
