import { forwardRef, type CSSProperties, type ReactElement, type ReactNode, type TextareaHTMLAttributes } from 'react'
import clsx from 'clsx'
import { Button } from '../Button.tsx'
import { InfoTip } from '../InfoTip.tsx'
import { StateDot } from '../StateDot.tsx'
import css from './SettingsLayout.module.css'

/** Props for {@link SettingsPage}. */
export interface SettingsPageProps {
  children: ReactNode
  maxWidth?: number | string | undefined
  className?: string | undefined
}

/**
 * Root column container for settings sections with a bounded 720px default width.
 * @param props - layout children and optional maxWidth/className overrides.
 * @returns settings page wrapper.
 */
export function SettingsPage({ children, maxWidth, className }: SettingsPageProps): ReactElement {
  const style: CSSProperties | undefined = maxWidth === undefined ? undefined : { maxWidth }
  return (
    <div className={clsx(css.page, className)} data-settings-page="" style={style}>
      {children}
    </div>
  )
}

/** Props for {@link SettingsPageHeader}. */
export interface SettingsPageHeaderProps {
  title: ReactNode
  info?: ReactNode | undefined
  infoLabel?: string | undefined
  description?: ReactNode | undefined
  badges?: ReactNode | undefined
  actions?: ReactNode | undefined
  className?: string | undefined
}

/**
 * Standard settings section header with 18/26 title, optional info popover, badges, description, and trailing actions.
 * @param props - title, info, description, badges, and actions.
 * @returns section header element.
 */
export function SettingsPageHeader({ title, info, infoLabel, description, badges, actions, className }: SettingsPageHeaderProps): ReactElement {
  return (
    <header className={clsx(css.pageHeader, className)}>
      <div className={css.pageHeaderMain}>
        <div className={css.pageHeaderTitleRow}>
          <h2 className={css.pageTitle}>{title}</h2>
          {info != null && <InfoTip content={info} subject={typeof title === 'string' ? title : undefined} ariaLabel={infoLabel} />}
          {badges != null && <div className={css.pageBadges}>{badges}</div>}
        </div>
        {description != null && <p className={css.pageDescription}>{description}</p>}
      </div>
      {actions != null && <div className={css.pageActions}>{actions}</div>}
    </header>
  )
}

/** Props for {@link SettingsGroup}. */
export interface SettingsGroupProps {
  title?: ReactNode | undefined
  info?: ReactNode | undefined
  infoSubject?: string | undefined
  infoLabel?: string | undefined
  action?: ReactNode | undefined
  description?: ReactNode | undefined
  'aria-labelledby'?: string | undefined
  children: ReactNode
  className?: string | undefined
}

/**
 * Grouped settings card with optional section heading, info popover, trailing header action, and hairline child dividers.
 * @param props - optional heading/info/action/description and grouped row children.
 * @returns grouped settings section.
 */
export function SettingsGroup({ title, info, infoSubject, infoLabel, action, description, 'aria-labelledby': ariaLabelledBy, children, className }: SettingsGroupProps): ReactElement {
  return (
    <section className={clsx(css.group, className)} aria-labelledby={ariaLabelledBy}>
      {(title != null || action != null) && (
        <div className={css.groupHeader}>
          {title != null ? (
            <div className={css.groupTitle}>
              <span>{title}</span>
              {info != null && <InfoTip content={info} subject={infoSubject ?? (typeof title === 'string' ? title : undefined)} ariaLabel={infoLabel} />}
            </div>
          ) : <span />}
          {action != null && <div className={css.groupAction}>{action}</div>}
        </div>
      )}
      <div className={css.card}>{children}</div>
      {description != null && <p className={css.groupDescription}>{description}</p>}
    </section>
  )
}

/** Props for {@link SettingsRow}. */
export interface SettingsRowProps {
  title: ReactNode
  info?: ReactNode | undefined
  infoLabel?: string | undefined
  badge?: ReactNode | undefined
  description?: ReactNode | undefined
  control?: ReactNode | undefined
  children?: ReactNode | undefined
  alignTop?: boolean | undefined
  className?: string | undefined
}

/**
 * Horizontal settings row with title, optional info popover, badge and description, trailing control, and optional detail body.
 * @param props - row copy, trailing control, alignment, and extra content.
 * @returns settings row element.
 */
export function SettingsRow({
  title,
  info,
  infoLabel,
  badge,
  description,
  control,
  children,
  alignTop = false,
  className,
}: SettingsRowProps): ReactElement {
  return (
    <div className={clsx(css.row, alignTop && css.rowTop, className)}>
      <div className={css.rowMain}>
        <div className={css.rowText}>
          <div className={css.rowTitleLine}>
            <span className={css.rowTitle}>{title}</span>
            {info != null && <InfoTip content={info} subject={typeof title === 'string' ? title : undefined} ariaLabel={infoLabel} />}
            {badge != null && <span className={css.rowBadge}>{badge}</span>}
          </div>
          {description != null && <div className={css.rowDescription}>{description}</div>}
        </div>
        {control != null && <div className={css.rowControl}>{control}</div>}
      </div>
      {children != null && <div className={css.rowExtra}>{children}</div>}
    </div>
  )
}

/** Props for {@link SettingsFieldRow}. */
export interface SettingsFieldRowProps {
  label: ReactNode
  info?: ReactNode | undefined
  infoLabel?: string | undefined
  htmlFor?: string | undefined
  badge?: ReactNode | undefined
  reset?: ReactNode | undefined
  hint?: ReactNode | undefined
  description?: ReactNode | undefined
  error?: ReactNode | undefined
  children: ReactNode
  className?: string | undefined
}

/**
 * Vertical settings form field row with label, optional info popover/badge/reset action, control body, error, and hint.
 * @param props - label metadata, field body, error, and hint copy.
 * @returns vertical settings field row.
 */
export function SettingsFieldRow({
  label,
  info,
  infoLabel,
  htmlFor,
  badge,
  reset,
  hint,
  description,
  error,
  children,
  className,
}: SettingsFieldRowProps): ReactElement {
  const supporting = hint ?? description
  return (
    <div className={clsx(css.fieldRow, className)}>
      <div className={css.fieldHead}>
        <div className={css.fieldLabelGroup}>
          {htmlFor !== undefined
            ? <label className={css.fieldLabel} htmlFor={htmlFor}>{label}</label>
            : <span className={css.fieldLabel}>{label}</span>}
          {info != null && <InfoTip content={info} subject={typeof label === 'string' ? label : undefined} ariaLabel={infoLabel} />}
          {badge != null && <span className={css.fieldBadge}>{badge}</span>}
        </div>
        {reset != null && <div className={css.fieldReset}>{reset}</div>}
      </div>
      <div className={css.fieldBody}>{children}</div>
      {error != null && <div className={css.fieldError} role="alert">{error}</div>}
      {supporting != null && <div className={css.fieldHint}>{supporting}</div>}
    </div>
  )
}

/** Props for {@link SettingsTextarea}. */
export interface SettingsTextareaProps extends TextareaHTMLAttributes<HTMLTextAreaElement> {
  mono?: boolean | undefined
  className?: string | undefined
}

/**
 * Multi-line form textarea matching `<Input variant="form" />` field geometry and error states.
 */
export const SettingsTextarea = forwardRef<HTMLTextAreaElement, SettingsTextareaProps>(function SettingsTextarea({
  mono = false,
  className,
  ...rest
}, ref) {
  return <textarea ref={ref} className={clsx(css.textarea, mono && css.textareaMono, className)} {...rest} />
})

/** Props for {@link SettingsDirtyBar}. */
export interface SettingsDirtyBarProps {
  dirty?: boolean | undefined
  visible?: boolean | undefined
  message?: ReactNode | undefined
  discardLabel?: string | undefined
  saveLabel?: string | undefined
  savingLabel?: string | undefined
  feedback?: string | undefined
  saveAriaLabel?: string | undefined
  onDiscard?: (() => void) | undefined
  onSave: () => void
  busy?: boolean | undefined
  disabled?: boolean | undefined
  saveDisabled?: boolean | undefined
  className?: string | undefined
}

function defaultSavingLabel(saveLabel: string): string {
  return /[\u4e00-\u9fff]/.test(saveLabel) ? '保存中…' : 'Saving…'
}

function defaultDiscardLabel(saveLabel: string): string {
  return /[\u4e00-\u9fff]/.test(saveLabel) ? '丢弃' : 'Discard'
}

/**
 * Sticky frosted bottom action bar rendered only while a settings form has unsaved edits.
 * @param props - visibility, localized labels, and discard/save callbacks.
 * @returns sticky dirty bar or null when clean.
 */
export function SettingsDirtyBar({
  dirty,
  visible,
  message = '有未保存的更改',
  discardLabel,
  saveLabel = '保存更改',
  savingLabel,
  feedback,
  saveAriaLabel,
  onDiscard,
  onSave,
  busy = false,
  disabled = false,
  saveDisabled = false,
  className,
}: SettingsDirtyBarProps): ReactElement | null {
  const shown = visible ?? dirty ?? false
  if (!shown) return null
  const shownDiscardLabel = discardLabel ?? defaultDiscardLabel(saveLabel)
  const busyFeedback = feedback ?? (busy ? (savingLabel ?? (saveAriaLabel !== undefined && saveAriaLabel !== saveLabel ? saveAriaLabel : defaultSavingLabel(saveLabel))) : undefined)
  return (
    <div className={clsx(css.dirtyBar, className)} role="region" aria-label={typeof message === 'string' ? message : saveLabel}>
      <div className={css.dirtyBarStatus}>
        <StateDot state="warning" />
        <span className={css.dirtyBarMessage}>{message}</span>
      </div>
      <div className={css.dirtyBarActions}>
        {onDiscard !== undefined && (
          <Button variant="ghost" size="sm" shape="pill" disabled={disabled || busy} onClick={onDiscard}>
            {shownDiscardLabel}
          </Button>
        )}
        <Button
          variant="primary"
          size="sm"
          shape="pill"
          aria-label={saveAriaLabel}
          loading={busy}
          feedback={busyFeedback}
          disabled={disabled || saveDisabled}
          onClick={onSave}
        >
          {saveLabel}
        </Button>
      </div>
    </div>
  )
}
