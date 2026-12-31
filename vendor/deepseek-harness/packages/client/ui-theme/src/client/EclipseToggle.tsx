/** Compact light/dark switch rendered in the Appearance scheme header. */
import { IconDarkOutline16, IconLightOutline16 } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ThemeKey } from './locales.ts'
import css from './EclipseToggle.module.css'

/**
 * Render the light/dark switch; preference writes transition through `setTheme`.
 * @param props.resolvedMode - resolved light/dark scheme currently displayed.
 * @param props.t - localized copy binder for `settings.theme`.
 * @param props.onToggle - invoked with the next scheme (`light` or `dark`).
 * @returns the rendered switch button.
 */
export function EclipseToggle({
  resolvedMode,
  t,
  onToggle,
}: {
  resolvedMode: 'light' | 'dark'
  t: (key: ThemeKey) => string
  onToggle: (next: 'light' | 'dark') => void
}) {
  const dark = resolvedMode === 'dark'
  return (
    <button
      type="button"
      role="switch"
      className={css.toggle}
      data-scheme={resolvedMode}
      aria-checked={dark}
      aria-label={t('appearance.eclipseToggle')}
      onClick={() => { onToggle(dark ? 'light' : 'dark') }}
    >
      <span className={css.thumb} aria-hidden="true">
        {dark ? <IconDarkOutline16 size={14} /> : <IconLightOutline16 size={14} />}
      </span>
    </button>
  )
}
