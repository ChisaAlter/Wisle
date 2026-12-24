/** Staged settings value field whose explanatory copy lives in an InfoTip beside the label. */
import type { ReactNode } from 'react'
import { Button, Input, SettingsFieldRow, Tag } from '@deepseek-ai/dsh-client-ui-primitives/client'

/** Props of {@link InfoValueField}. */
export interface InfoValueFieldProps {
  id: string
  label: string
  info: ReactNode
  text: string
  invalid: boolean
  overridden: boolean
  overriddenLabel: string
  resetLabel: string
  invalidLabel: string
  numeric?: boolean
  disabled: boolean
  onEdit: (text: string) => void
  onReset: () => void
}

/**
 * Render one staged plugin-settings value field.
 * @param props - field copy, staged value, and edit/reset actions.
 * @returns the labelled control with its info trigger.
 */
export function InfoValueField(props: InfoValueFieldProps) {
  return (
    <SettingsFieldRow
      label={props.label}
      info={props.info}
      htmlFor={props.id}
      badge={props.overridden ? <Tag tone="neutral">{props.overriddenLabel}</Tag> : undefined}
      reset={props.overridden
        ? (
          <Button variant="ghost" size="sm" shape="pill" disabled={props.disabled} onClick={props.onReset}>
            {props.resetLabel}
          </Button>
        )
        : undefined}
      error={props.invalid ? props.invalidLabel : undefined}
    >
      <Input
        id={props.id}
        variant="form"
        type="text"
        inputMode={props.numeric === true ? 'numeric' : undefined}
        aria-invalid={props.invalid || undefined}
        value={props.text}
        disabled={props.disabled}
        onChange={(event) => { props.onEdit(event.currentTarget.value) }}
      />
    </SettingsFieldRow>
  )
}
