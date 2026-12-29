/** Localized two-column selector shared by Chat preference rows. */
import { useCallback, useRef } from 'react'
import { InfoTip, SettingsSelect } from '@deepseek-ai/dsh-client-ui-primitives/client'
import css from './PreferenceRow.module.css'

/**
 * Render a preference label and its selector; selection restores focus before publishing the new value.
 * @param props - localized copy, selected value, choices, and mutation callback.
 * @returns the settings row.
 */
export function PreferenceRow({ title, info, value, options, onSelect }: {
  title: string
  info?: string | undefined
  value: string
  options: readonly { id: string; label: string }[]
  onSelect: (value: string) => void
}) {
  const selectorRef = useRef<HTMLButtonElement>(null)
  const selectMode = useCallback((id: string) => {
    selectorRef.current?.focus({ preventScroll: true })
    onSelect(id)
  }, [onSelect])

  return (
    <div className={css.row}>
      <div className={css.rowText}>
        <div className={css.titleRow}>
          <div className={css.title}>{title}</div>
          {info !== undefined && <InfoTip content={info} subject={title} />}
        </div>
      </div>
      <SettingsSelect
        ref={selectorRef}
        align="end"
        aria-label={title}
        value={value}
        options={options}
        onChange={selectMode}
      />
    </div>
  )
}
