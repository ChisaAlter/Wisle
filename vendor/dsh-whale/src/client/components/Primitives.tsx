// Shared wrappers over @deepseek-ai/dsh-client-ui-primitives with safe DOM
// fallbacks when unit tests stub ui-primitives as {}.
import {
  forwardRef,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type ComponentType,
  type CSSProperties,
  type FocusEvent as ReactFocusEvent,
  type ForwardRefExoticComponent,
  type HTMLAttributes,
  type InputHTMLAttributes,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type Ref,
  type RefAttributes,
  type RefObject,
  type TextareaHTMLAttributes,
} from 'react';
import { createPortal } from 'react-dom';
import * as UiPrimitives from '@deepseek-ai/dsh-client-ui-primitives';
import { useAnchoredPopoverDismiss } from './useAnchoredPopoverDismiss';
import { IconInfo } from './Icons';
import { BOT_CLOSE_POPOVERS_EVENT, dispatchCloseAllBotPopovers, isImeComposing } from './bot-ui-helpers';

function resolvePrimitive<P>(name: string): ComponentType<P> | null {
  const candidate = (UiPrimitives as Record<string, unknown>)[name];
  if (typeof candidate === 'function') {
    return candidate as ComponentType<P>;
  }
  if (typeof candidate === 'object' && candidate !== null && ('render' in candidate || '$$typeof' in candidate)) {
    return candidate as ComponentType<P>;
  }
  return null;
}

function resolveForwardRefPrimitive<El, P>(
  name: string,
): ForwardRefExoticComponent<P & RefAttributes<El>> | null {
  const candidate = (UiPrimitives as Record<string, unknown>)[name];
  if (typeof candidate === 'function') {
    return candidate as ForwardRefExoticComponent<P & RefAttributes<El>>;
  }
  if (typeof candidate === 'object' && candidate !== null && ('render' in candidate || '$$typeof' in candidate)) {
    return candidate as ForwardRefExoticComponent<P & RefAttributes<El>>;
  }
  return null;
}

export interface SwitchProps {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
  disabled?: boolean;
  loading?: boolean;
  title?: string;
  className?: string;
  autoFocus?: boolean;
  describedBy?: string;
  dataVoiceSwitch?: boolean;
}

export function Switch({
  checked,
  onChange,
  label,
  disabled,
  loading,
  title,
  className,
  autoFocus,
  describedBy,
  dataVoiceSwitch,
}: SwitchProps) {
  const Primitive = resolvePrimitive<Omit<SwitchProps, 'dataVoiceSwitch'>>('Switch');
  if (Primitive) {
    const node = (
      <Primitive
        checked={checked}
        onChange={onChange}
        label={label}
        disabled={disabled}
        loading={loading}
        title={title}
        className={className}
        autoFocus={autoFocus}
        describedBy={describedBy}
      />
    );
    return dataVoiceSwitch ? <span data-dsh-bots-voice-switch="">{node}</span> : node;
  }
  return (
    <button
      type="button"
      role="switch"
      className={className ? `dsh-bots-switch ${className}` : 'dsh-bots-switch'}
      aria-checked={checked}
      aria-label={label}
      aria-describedby={describedBy}
      title={title}
      autoFocus={autoFocus}
      disabled={Boolean(disabled || loading)}
      {...(dataVoiceSwitch ? { 'data-dsh-bots-voice-switch': '' } : undefined)}
      onClick={() => onChange(!checked)}
    >
      <span className="dsh-bots-switch-thumb" />
    </button>
  );
}

export interface SettingsSelectOption {
  readonly id?: string;
  readonly value?: string;
  readonly label: string;
  readonly disabled?: boolean;
}

interface PrimitiveSettingsSelectOption {
  readonly id: string;
  readonly label: string;
  readonly disabled?: boolean;
}

export interface SettingsSelectProps {
  value: string;
  options: readonly SettingsSelectOption[];
  onChange: (id: string) => void;
  'aria-label': string;
  id?: string;
  disabled?: boolean;
  loading?: boolean;
  placeholder?: string;
  variant?: 'inline' | 'block';
  size?: 'md' | 'sm';
  align?: 'start' | 'end';
  className?: string;
  fallbackClassName?: string;
  'data-dsh-bots-channel-route'?: string;
}

export function SettingsSelect({
  value,
  options,
  onChange,
  'aria-label': ariaLabel,
  id,
  disabled,
  loading,
  placeholder,
  variant = 'inline',
  size = 'sm',
  align = 'end',
  className,
  fallbackClassName,
  'data-dsh-bots-channel-route': channelRoute,
}: SettingsSelectProps) {
  const normalizedOptions = useMemo<PrimitiveSettingsSelectOption[]>(
    () => options.map((opt) => {
      const resolvedId = opt.id ?? opt.value ?? '';
      return {
        id: resolvedId,
        label: opt.label || resolvedId,
        ...(opt.disabled !== undefined ? { disabled: opt.disabled } : {}),
      };
    }),
    [options],
  );
  const Primitive = resolvePrimitive<
    Omit<SettingsSelectProps, 'options' | 'fallbackClassName' | 'data-dsh-bots-channel-route'> & {
      options: readonly PrimitiveSettingsSelectOption[];
    }
  >('SettingsSelect');
  const mergedClassName = variant === 'inline'
    ? ['dsh-bots-select-inline', className ?? ''].filter(Boolean).join(' ')
    : className;
  if (Primitive) {
    const node = (
      <Primitive
        value={value}
        options={normalizedOptions}
        onChange={onChange}
        aria-label={ariaLabel}
        id={id}
        disabled={disabled}
        loading={loading}
        placeholder={placeholder}
        variant={variant}
        size={size}
        align={align}
        className={mergedClassName}
      />
    );
    return channelRoute ? (
      <span style={{ display: 'inline-flex', minWidth: 0, flex: '0 0 auto' }} data-dsh-bots-channel-route={channelRoute}>
        {node}
      </span>
    ) : node;
  }
  const selectClass = [
    fallbackClassName ?? className ?? (variant === 'block' ? 'dsh-bots-select' : 'dsh-bots-pselect'),
    variant === 'inline' ? 'dsh-bots-select-inline' : '',
  ].filter(Boolean).join(' ');
  return (
    <select
      id={id}
      className={selectClass}
      aria-label={ariaLabel}
      value={value}
      disabled={Boolean(disabled || loading)}
      {...(channelRoute ? { 'data-dsh-bots-channel-route': channelRoute } : undefined)}
      onChange={(e) => onChange(e.target.value)}
    >
      {placeholder !== undefined && value === '' && !normalizedOptions.some((opt) => opt.id === '') ? (
        <option value="" disabled>{placeholder}</option>
      ) : null}
      {normalizedOptions.map((opt) => (
        <option key={opt.id} value={opt.id} disabled={opt.disabled}>
          {opt.label}
        </option>
      ))}
    </select>
  );
}


export interface InfoTipProps {
  content: ReactNode;
  subject?: string;
  ariaLabel?: string;
  title?: string;
  side?: 'top' | 'bottom' | 'left' | 'right';
  align?: 'center' | 'end';
  className?: string;
  iconSize?: number;
  disabled?: boolean;
}

function defaultInfoAriaLabel(subject?: string): string {
  if (!subject) return '说明';
  return /[\u4e00-\u9fff]/.test(subject) ? `关于「${subject}」的说明` : `About ${subject}`;
}

function renderInfoTipBlocks(content: ReactNode): ReactNode {
  if (typeof content !== 'string') return content;
  const blocks: Array<{ kind: 'p'; text: string } | { kind: 'list'; items: string[] }> = [];
  let list: string[] | null = null;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) { list = null; continue; }
    const bullet = /^(?:[•·●▪]|-)\s+(.+)$/.exec(line);
    if (bullet) {
      if (list === null) { list = []; blocks.push({ kind: 'list', items: list }); }
      list.push(bullet[1]!);
    } else {
      list = null;
      blocks.push({ kind: 'p', text: line });
    }
  }
  if (blocks.length === 0) return null;
  return blocks.map((block, index) => (
    block.kind === 'list'
      ? (
        <ul key={index} className="dsh-bots-infotip-list">
          {block.items.map((item, itemIndex) => (
            <li key={itemIndex} className="dsh-bots-infotip-list-item">{item}</li>
          ))}
        </ul>
      )
      : <p key={index} className="dsh-bots-infotip-p">{block.text}</p>
  ));
}

/**
 * Progressive-disclosure info icon (ⓘ) with a portaled detail popover.
 * Uses the host ui-primitives InfoTip when available; otherwise provides an
 * equivalent local implementation for standalone/headless bundles.
 */
export function InfoTip({
  content,
  subject,
  ariaLabel,
  title,
  side = 'bottom',
  align = 'center',
  className,
  iconSize = 13,
  disabled = false,
}: InfoTipProps) {
  const Primitive = resolvePrimitive<InfoTipProps>('InfoTip');
  if (Primitive) {
    return <Primitive content={content} subject={subject} ariaLabel={ariaLabel} title={title} side={side} align={align} className={className} iconSize={iconSize} disabled={disabled} />;
  }
  return <InfoTipFallback content={content} subject={subject} ariaLabel={ariaLabel} title={title} side={side} align={align} className={className} iconSize={iconSize} disabled={disabled} />;
}

function InfoTipFallback({
  content,
  subject,
  ariaLabel,
  title,
  side = 'bottom',
  align = 'center',
  className,
  iconSize = 13,
  disabled = false,
}: InfoTipProps) {
  const id = useId();
  const anchorRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const [visible, setVisible] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null);
  const openTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hover = useRef({ anchor: false, popover: false, focus: false });

  const clearTimers = useCallback(() => {
    if (openTimer.current !== null) { clearTimeout(openTimer.current); openTimer.current = null; }
    if (closeTimer.current !== null) { clearTimeout(closeTimer.current); closeTimer.current = null; }
  }, []);

  const openNow = useCallback(() => {
    if (disabled) return;
    clearTimers();
    setVisible(true);
  }, [clearTimers, disabled]);

  const dismiss = useCallback(() => {
    clearTimers();
    hover.current = { anchor: false, popover: false, focus: false };
    setPinned(false);
    setVisible(false);
  }, [clearTimers]);

  const scheduleClose = useCallback(() => {
    if (closeTimer.current !== null) clearTimeout(closeTimer.current);
    closeTimer.current = setTimeout(() => {
      closeTimer.current = null;
      if (!pinned && !hover.current.anchor && !hover.current.popover && !hover.current.focus) setVisible(false);
    }, 160);
  }, [pinned]);

  useEffect(() => () => clearTimers(), [clearTimers]);

  useEffect(() => {
    if (!visible || typeof document === 'undefined') return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' && event.key !== 'Tab') return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
      }
      dismiss();
    };
    const onPointerDown = (event: PointerEvent | MouseEvent) => {
      const target = event.target as Node | null;
      if (target && (anchorRef.current?.contains(target) || popoverRef.current?.contains(target))) return;
      dismiss();
    };
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('mousedown', onPointerDown, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('mousedown', onPointerDown, true);
    };
  }, [dismiss, visible]);

  useLayoutEffect(() => {
    if (!visible) return undefined;
    const fit = () => {
      const anchor = anchorRef.current;
      const popover = popoverRef.current;
      if (!anchor) return;
      const rect = anchor.getBoundingClientRect();
      const width = popover?.offsetWidth ?? 320;
      const height = popover?.offsetHeight ?? 120;
      const viewportW = typeof window !== 'undefined' ? window.innerWidth : 1024;
      const viewportH = typeof window !== 'undefined' ? window.innerHeight : 768;
      let left = align === 'end' ? rect.right - width : rect.left + rect.width / 2 - width / 2;
      left = Math.max(12, Math.min(left, viewportW - width - 12));
      let top = side === 'top' ? rect.top - height - 8 : rect.bottom + 8;
      if (top + height > viewportH - 12) top = Math.max(12, rect.top - height - 8);
      if (top < 12) top = Math.min(viewportH - height - 12, rect.bottom + 8);
      setPosition({ left, top });
    };
    fit();
    if (typeof window !== 'undefined') {
      window.addEventListener('resize', fit);
      window.addEventListener('scroll', fit, true);
    }
    return () => {
      if (typeof window !== 'undefined') {
        window.removeEventListener('resize', fit);
        window.removeEventListener('scroll', fit, true);
      }
    };
  }, [visible, align, side, content]);

  if (content == null || (typeof content === 'string' && content.trim() === '')) return null;
  const resolvedAriaLabel = ariaLabel ?? defaultInfoAriaLabel(subject ?? title);
  const popover = visible && typeof document !== 'undefined'
    ? createPortal(
      <div
        ref={popoverRef}
        id={id}
        role="tooltip"
        className="dsh-bots-infotip-popover"
        data-side={side}
        data-pinned={pinned ? 'true' : undefined}
        style={{ left: position?.left ?? 0, top: position?.top ?? 0, visibility: position ? 'visible' : 'hidden' }}
        onPointerEnter={() => { hover.current.popover = true; }}
        onPointerLeave={() => { hover.current.popover = false; if (!pinned) scheduleClose(); }}
        onClick={(event) => event.stopPropagation()}
      >
        {title ? <div className="dsh-bots-infotip-title">{title}</div> : null}
        <div className="dsh-bots-infotip-body">{renderInfoTipBlocks(content)}</div>
      </div>,
      document.body,
    )
    : null;

  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        className={className ? `dsh-bots-infotip-trigger ${className}` : 'dsh-bots-infotip-trigger'}
        aria-label={resolvedAriaLabel}
        aria-expanded={visible}
        aria-describedby={visible ? id : undefined}
        disabled={disabled}
        onPointerEnter={(event) => {
          if (disabled || event.pointerType === 'touch') return;
          hover.current.anchor = true;
          if (visible) return;
          if (openTimer.current !== null) clearTimeout(openTimer.current);
          openTimer.current = setTimeout(() => { openTimer.current = null; openNow(); }, 220);
        }}
        onPointerLeave={() => {
          hover.current.anchor = false;
          if (openTimer.current !== null) { clearTimeout(openTimer.current); openTimer.current = null; }
          if (!pinned) scheduleClose();
        }}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          if (disabled) return;
          clearTimers();
          hover.current.focus = false;
          if (pinned) {
            setPinned(false);
            setVisible(false);
          } else {
            setPinned(true);
            openNow();
          }
        }}
        onFocus={() => { if (!disabled) { hover.current.focus = true; openNow(); } }}
        onBlur={() => {
          hover.current.focus = false;
          if (!pinned && !hover.current.anchor && !hover.current.popover) setVisible(false);
        }}
      >
        <IconInfo size={iconSize} />
      </button>
      {popover}
    </>
  );
}

export interface SettingsGroupProps {
  title?: ReactNode;
  info?: ReactNode;
  infoLabel?: string;
  action?: ReactNode;
  description?: ReactNode;
  children: ReactNode;
  className?: string;
}

export function SettingsGroup({ title, info, infoLabel, action, description, children, className }: SettingsGroupProps) {
  const Primitive = resolvePrimitive<SettingsGroupProps>('SettingsGroup');
  if (Primitive) {
    return (
      <Primitive title={title} info={info} infoLabel={infoLabel} action={action} description={description} className={className}>
        {children}
      </Primitive>
    );
  }
  return (
    <section className={className ? `dsh-bots-ui-group ${className}` : 'dsh-bots-ui-group'}>
      {(title !== undefined || action !== undefined) && (
        <div className="dsh-bots-ui-group-header">
          {title !== undefined ? (
            <div className="dsh-bots-ui-group-title">
              <span>{title}</span>
              {info !== undefined && info !== null && (
                <InfoTip content={info} subject={typeof title === 'string' ? title : undefined} ariaLabel={infoLabel} />
              )}
            </div>
          ) : <span />}
          {action !== undefined && <div className="dsh-bots-ui-group-action">{action}</div>}
        </div>
      )}
      <div className="dsh-bots-ui-card">{children}</div>
      {description !== undefined && <p className="dsh-bots-ui-group-desc">{description}</p>}
    </section>
  );
}

export interface SettingsRowProps {
  title: ReactNode;
  info?: ReactNode;
  infoLabel?: string;
  badge?: ReactNode;
  description?: ReactNode;
  control?: ReactNode;
  children?: ReactNode;
  alignTop?: boolean;
  className?: string;
}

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
}: SettingsRowProps) {
  const Primitive = resolvePrimitive<SettingsRowProps>('SettingsRow');
  if (Primitive) {
    return (
      <Primitive
        title={title}
        info={info}
        infoLabel={infoLabel}
        badge={badge}
        description={description}
        control={control}
        alignTop={alignTop}
        className={className}
      >
        {children}
      </Primitive>
    );
  }
  const rowCls = ['dsh-bots-ui-row', alignTop ? 'dsh-bots-ui-row-top' : '', className ?? ''].filter(Boolean).join(' ');
  return (
    <div className={rowCls}>
      <div className="dsh-bots-ui-row-main">
        <div className="dsh-bots-ui-row-text">
          <div className="dsh-bots-ui-row-title-line">
            <span className="dsh-bots-ui-row-title">{title}</span>
            {info !== undefined && info !== null && (
              <InfoTip content={info} subject={typeof title === 'string' ? title : undefined} ariaLabel={infoLabel} />
            )}
            {badge !== undefined && badge !== null && <span className="dsh-bots-ui-row-badge">{badge}</span>}
          </div>
          {description !== undefined && description !== null && (
            <div className="dsh-bots-ui-row-desc">{description}</div>
          )}
        </div>
        {control !== undefined && control !== null && <div className="dsh-bots-ui-row-control">{control}</div>}
      </div>
      {children !== undefined && children !== null && <div className="dsh-bots-ui-row-extra">{children}</div>}
    </div>
  );
}

export interface SettingsDirtyBarProps {
  dirty?: boolean;
  visible?: boolean;
  message?: ReactNode;
  discardLabel?: string;
  saveLabel?: string;
  savingLabel?: string;
  feedback?: string;
  onDiscard?: () => void;
  onSave: () => void;
  busy?: boolean;
  disabled?: boolean;
  saveDisabled?: boolean;
  className?: string;
}

export function SettingsDirtyBar(props: SettingsDirtyBarProps) {
  const Primitive = resolvePrimitive<SettingsDirtyBarProps>('SettingsDirtyBar');
  if (Primitive) {
    return <Primitive {...props} />;
  }
  const shown = props.visible ?? props.dirty ?? false;
  if (!shown) return null;
  const saveLabel = props.saveLabel ?? '保存更改';
  const discardLabel = props.discardLabel ?? '放弃';
  const message = props.message ?? '有未保存的更改';
  return (
    <div
      className={props.className ? `dsh-bots-ui-dirty-bar ${props.className}` : 'dsh-bots-ui-dirty-bar'}
      role="region"
      aria-label={typeof message === 'string' ? message : saveLabel}
    >
      <div className="dsh-bots-ui-dirty-bar-status">
        <span className="dsh-bots-ui-dirty-bar-dot" aria-hidden="true" />
        <span className="dsh-bots-ui-dirty-bar-msg">{message}</span>
      </div>
      <div className="dsh-bots-ui-dirty-bar-actions">
        {props.onDiscard && (
          <button
            type="button"
            className="dsh-bots-pbtn dsh-bots-pbtn-xs"
            disabled={Boolean(props.disabled || props.busy)}
            onClick={props.onDiscard}
          >
            {discardLabel}
          </button>
        )}
        <button
          type="button"
          className="dsh-bots-pbtn dsh-bots-pbtn-xs dsh-bots-pbtn-primary"
          disabled={Boolean(props.disabled || props.saveDisabled || props.busy)}
          onClick={props.onSave}
        >
          {saveLabel}
        </button>
      </div>
    </div>
  );
}

export type InputProps = {
  variant?: 'default' | 'form';
  icon?: ReactNode;
  className?: string;
  fallbackClassName?: string;
} & InputHTMLAttributes<HTMLInputElement>;

export const Input = forwardRef<HTMLInputElement, InputProps>(function Input(
  { variant = 'default', icon, className, fallbackClassName, ...rest },
  ref,
) {
  const Primitive = resolveForwardRefPrimitive<HTMLInputElement, Omit<InputProps, 'fallbackClassName'>>('Input');
  if (Primitive) {
    return <Primitive ref={ref} variant={variant} icon={icon} className={className} {...rest} />;
  }
  const cls = fallbackClassName ?? className ?? (variant === 'form' ? 'dsh-bots-input' : 'dsh-bots-pinput');
  return <input ref={ref} className={cls} {...rest} />;
});

export type SettingsTextareaProps = {
  mono?: boolean;
  className?: string;
} & TextareaHTMLAttributes<HTMLTextAreaElement>;

export const SettingsTextarea = forwardRef<HTMLTextAreaElement, SettingsTextareaProps>(
  function SettingsTextarea({ mono, className, ...rest }, ref) {
    const Primitive = resolveForwardRefPrimitive<HTMLTextAreaElement, SettingsTextareaProps>('SettingsTextarea');
    if (Primitive) {
      return <Primitive ref={ref} mono={mono} className={className} {...rest} />;
    }
    const cls = ['dsh-bots-ptextarea', mono ? 'dsh-bots-ptextarea-mono' : '', className ?? ''].filter(Boolean).join(' ');
    return <textarea ref={ref} className={cls} {...rest} />;
  },
);

export type ButtonVariant = 'primary' | 'ghost' | 'outline' | 'toolbar';

export type ButtonProps = {
  variant?: ButtonVariant;
  size?: 'md' | 'sm';
  shape?: 'rounded' | 'pill';
  icon?: ReactNode;
  className?: string;
  fallbackClassName?: string;
  loading?: boolean;
  feedback?: string;
} & ButtonHTMLAttributes<HTMLButtonElement>;

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = 'ghost', size = 'md', shape, icon, className, fallbackClassName, loading, feedback, disabled, children, type = 'button', ...rest },
  ref,
) {
  const Primitive = resolveForwardRefPrimitive<HTMLButtonElement, Omit<ButtonProps, 'fallbackClassName'>>('Button');
  if (Primitive) {
    return (
      <Primitive
        ref={ref}
        type={type}
        variant={variant}
        size={size}
        shape={shape}
        icon={icon}
        className={className}
        loading={loading}
        feedback={feedback}
        disabled={disabled}
        {...rest}
      >
        {children}
      </Primitive>
    );
  }
  const baseCls = fallbackClassName
    ?? [
      size === 'sm' ? 'dsh-bots-pbtn dsh-bots-pbtn-xs' : 'dsh-bots-btn',
      variant === 'primary' ? (size === 'sm' ? 'dsh-bots-pbtn-primary' : '') : '',
      className ?? '',
    ].filter(Boolean).join(' ');
  return (
    <button
      ref={ref}
      type={type}
      className={baseCls}
      data-variant={variant === 'primary' ? 'primary' : undefined}
      disabled={Boolean(disabled || loading)}
      {...rest}
    >
      {icon}
      {feedback ?? children}
    </button>
  );
});

export interface ToastPrimitiveProps {
  text: string;
  icon?: ReactNode;
  tone?: 'success' | 'error' | 'warning';
  anchor?: HTMLElement | null;
  holdMs?: number | null;
  actions?: readonly { label: string; prefix?: string; disabled?: boolean; onClick: () => void }[];
  onDone: () => void;
}

export function resolveUiToast(): ComponentType<ToastPrimitiveProps> | null {
  return resolvePrimitive<ToastPrimitiveProps>('Toast');
}

// ---- Shared Accessible Primitives (SplitRow, AccessibleMenu, ModalDialog, TabList/TabPanel) ----

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

const MENU_ITEM_SELECTOR = [
  '[role="menuitem"]:not([disabled]):not([aria-disabled="true"])',
  '[role="menuitemradio"]:not([disabled]):not([aria-disabled="true"])',
  '[role="menuitemcheckbox"]:not([disabled]):not([aria-disabled="true"])',
].join(', ');

function isHtmlElement(node: unknown): node is HTMLElement {
  return Boolean(node && typeof node === 'object' && (node as Node).nodeType === 1 && typeof (node as HTMLElement).focus === 'function');
}

function isElementFocusable(el: HTMLElement): boolean {
  if (el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true') {
    return false;
  }
  if (el.getAttribute('aria-hidden') === 'true' || el.hidden) {
    return false;
  }
  if (el.style?.display === 'none' || el.style?.visibility === 'hidden') {
    return false;
  }
  if (el.closest('[hidden], [inert], [aria-hidden="true"]')) {
    return false;
  }
  return typeof el.focus === 'function';
}

export function getFocusableDescendants(container: HTMLElement | null): HTMLElement[] {
  if (!container) return [];
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(isElementFocusable);
}

function getEnabledMenuItems(container: HTMLElement | null): HTMLElement[] {
  if (!container) return [];
  return Array.from(container.querySelectorAll<HTMLElement>(MENU_ITEM_SELECTOR)).filter(isElementFocusable);
}

function assignRef<T>(ref: Ref<T> | undefined, value: T | null): void {
  if (!ref) return;
  if (typeof ref === 'function') {
    ref(value);
  } else {
    (ref as { current: T | null }).current = value;
  }
}

export interface SplitRowProps extends Omit<HTMLAttributes<HTMLDivElement>, 'children'> {
  leading?: ReactNode;
  trailing?: ReactNode;
  children: ReactNode;
  onPrimaryClick?: (event: ReactMouseEvent<HTMLElement>) => void;
  onPrimaryKeyDown?: (event: ReactKeyboardEvent<HTMLButtonElement>) => void;
  onPrimaryFocus?: (event: ReactFocusEvent<HTMLButtonElement>) => void;
  onPrimaryBlur?: (event: ReactFocusEvent<HTMLButtonElement>) => void;
  primaryRef?: Ref<HTMLButtonElement>;
  primaryClassName?: string;
  primaryAriaLabel?: string;
  primaryAriaCurrent?: ButtonHTMLAttributes<HTMLButtonElement>['aria-current'];
  primaryAriaDescribedBy?: string;
  primaryTitle?: string;
  primaryDisabled?: boolean;
  /** Set false when rendering an inline <input> (e.g. rename) so no interactive control nests inside a <button>. */
  primaryInteractive?: boolean;
}

export const SplitRow = forwardRef<HTMLDivElement, SplitRowProps>(function SplitRow(
  {
    leading,
    trailing,
    children,
    onPrimaryClick,
    onPrimaryKeyDown,
    onPrimaryFocus,
    onPrimaryBlur,
    primaryRef,
    primaryClassName,
    primaryAriaLabel,
    primaryAriaCurrent,
    primaryAriaDescribedBy,
    primaryTitle,
    primaryDisabled = false,
    primaryInteractive = true,
    className,
    onClick,
    ...rest
  },
  ref,
) {
  const handleContainerClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    onClick?.(event);
    if (event.defaultPrevented) return;
    if (event.target === event.currentTarget && primaryInteractive && !primaryDisabled && onPrimaryClick) {
      onPrimaryClick(event);
    }
  };

  const primaryCls = ['dsh-bots-split-row-primary', primaryClassName ?? ''].filter(Boolean).join(' ');

  return (
    <div
      ref={ref}
      className={className}
      onClick={handleContainerClick}
      {...rest}
    >
      {leading}
      {primaryInteractive ? (
        <button
          ref={primaryRef}
          type="button"
          className={primaryCls}
          aria-label={primaryAriaLabel}
          aria-current={primaryAriaCurrent}
          aria-describedby={primaryAriaDescribedBy}
          title={primaryTitle}
          disabled={primaryDisabled}
          onClick={(event) => {
            event.stopPropagation();
            onPrimaryClick?.(event);
          }}
          onKeyDown={onPrimaryKeyDown}
          onFocus={onPrimaryFocus}
          onBlur={onPrimaryBlur}
        >
          {children}
        </button>
      ) : (
        <div className={primaryCls}>
          {children}
        </div>
      )}
      {trailing}
    </div>
  );
});

export interface AccessibleMenuProps {
  open: boolean;
  onClose: () => void;
  ariaLabel: string;
  triggerRef?: RefObject<HTMLElement | null>;
  triggerEl?: HTMLElement | null;
  contextTriggerRef?: RefObject<HTMLElement | null>;
  contextTriggerEl?: HTMLElement | null;
  closeOnScroll?: boolean;
  className?: string;
  style?: CSSProperties;
  children: ReactNode;
  'data-dsh-bots-popover'?: string;
  'data-motion'?: string;
  'data-state'?: string;
  onClick?: (event: ReactMouseEvent<HTMLDivElement>) => void;
}

export function AccessibleMenu({
  open,
  onClose,
  ariaLabel,
  triggerRef,
  triggerEl,
  contextTriggerRef,
  contextTriggerEl,
  closeOnScroll = false,
  className,
  style,
  children,
  'data-dsh-bots-popover': dataPopover,
  'data-motion': dataMotion,
  'data-state': dataState,
  onClick,
}: AccessibleMenuProps) {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);

  useAnchoredPopoverDismiss({
    open,
    popoverRef: menuRef,
    triggerRef,
    triggerEl,
    contextTriggerRef,
    contextTriggerEl,
    returnFocusRef,
    onClose,
    closeOnScroll,
  });

  useEffect(() => {
    if (!open || typeof window === 'undefined') {
      return undefined;
    }
    const handleGlobalClose = () => {
      onClose();
    };
    window.addEventListener(BOT_CLOSE_POPOVERS_EVENT, handleGlobalClose);
    return () => window.removeEventListener(BOT_CLOSE_POPOVERS_EVENT, handleGlobalClose);
  }, [open, onClose]);

  useLayoutEffect(() => {
    if (!open || typeof window === 'undefined') {
      return;
    }
    const el = menuRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (!rect.width && !rect.height) return;
    const pad = 8;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let nextLeft = rect.left;
    let nextTop = rect.top;
    if (rect.right > vw - pad) {
      nextLeft = Math.max(pad, vw - pad - rect.width);
    }
    if (nextLeft < pad) {
      nextLeft = pad;
    }
    if (rect.bottom > vh - pad) {
      const trigger = triggerEl ?? triggerRef?.current ?? null;
      const triggerRect = trigger?.getBoundingClientRect();
      if (triggerRect && triggerRect.top - pad >= Math.min(rect.height, vh - pad * 2)) {
        nextTop = Math.max(pad, triggerRect.top - rect.height - 4);
      } else {
        nextTop = Math.max(pad, vh - pad - rect.height);
      }
    }
    if (nextTop < pad) {
      nextTop = pad;
    }
    if (Math.abs(nextLeft - rect.left) > 1) {
      el.style.left = `${Math.round(nextLeft)}px`;
      el.style.right = 'auto';
    }
    if (Math.abs(nextTop - rect.top) > 1) {
      el.style.top = `${Math.round(nextTop)}px`;
      el.style.bottom = 'auto';
    }
  }, [open, style, triggerEl, triggerRef]);

  useEffect(() => {
    if (!open || typeof document === 'undefined') {
      return undefined;
    }
    const active = isHtmlElement(document.activeElement) ? document.activeElement : null;
    const explicitTrigger = triggerEl ?? triggerRef?.current ?? null;
    if (explicitTrigger) {
      returnFocusRef.current = explicitTrigger;
    } else if (active && !menuRef.current?.contains(active)) {
      returnFocusRef.current = active;
    }

    const items = getEnabledMenuItems(menuRef.current);
    if (items.length > 0) {
      items[0].focus();
    } else if (menuRef.current) {
      menuRef.current.focus();
    }
    return undefined;
  }, [open, triggerEl, triggerRef]);

  const handleKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!open) return;
    if (event.key === 'Tab') {
      onClose();
      return;
    }
    const items = getEnabledMenuItems(menuRef.current);
    if (items.length === 0) return;

    const currentIndex = items.indexOf(document.activeElement as HTMLElement);
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      event.stopPropagation();
      const next = currentIndex >= 0 ? (currentIndex + 1) % items.length : 0;
      items[next]?.focus();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      event.stopPropagation();
      const prev = currentIndex >= 0 ? (currentIndex - 1 + items.length) % items.length : items.length - 1;
      items[prev]?.focus();
    } else if (event.key === 'Home') {
      event.preventDefault();
      event.stopPropagation();
      items[0]?.focus();
    } else if (event.key === 'End') {
      event.preventDefault();
      event.stopPropagation();
      items[items.length - 1]?.focus();
    }
  }, [onClose, open]);

  if (typeof document === 'undefined') {
    return null;
  }

  const mergedStyle: CSSProperties = {
    maxHeight: 'min(60vh, 420px)',
    overflowY: 'auto',
    ...style,
  };

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      aria-label={ariaLabel}
      aria-hidden={open ? undefined : true}
      tabIndex={-1}
      className={className ? `dsh-bots-popover ${className}` : 'dsh-bots-popover'}
      style={mergedStyle}
      data-dsh-bots-popover={dataPopover}
      data-motion={dataMotion}
      data-state={dataState}
      onKeyDown={handleKeyDown}
      onClick={onClick}
    >
      {children}
    </div>,
    document.body,
  );
}

interface BackgroundHideRecord {
  el: HTMLElement;
  prevAriaHidden: string | null;
  prevInert: boolean;
}

const activeModalBackdrops = new Set<HTMLElement>();
let hiddenBackgroundRecords: BackgroundHideRecord[] = [];

function shouldKeepActiveDuringModal(child: HTMLElement): boolean {
  if (activeModalBackdrops.has(child)) return true;
  if (child.id === 'dshd-shell-controls' || child.hasAttribute('data-window-decoration')) return true;
  if (
    child.classList.contains('dsh-bots-backdrop')
    || child.classList.contains('dsh-bots-toasts')
    || child.classList.contains('dsh-bots-popover')
    || child.hasAttribute('data-dsh-toast-stack')
    || child.hasAttribute('data-dsh-bots-toast-host')
  ) {
    return true;
  }
  const role = child.getAttribute('role');
  if (role === 'menu' || role === 'status' || role === 'alert') return true;
  if (child.getAttribute('aria-modal') === 'true') return true;
  if (role === 'presentation' && child.getAttribute('data-dsh-motion') === 'overlay') return true;
  return false;
}

function syncModalBackgroundInert(): void {
  if (typeof document === 'undefined' || !document.body) return;
  if (activeModalBackdrops.size === 0) {
    for (const rec of hiddenBackgroundRecords) {
      if (rec.prevAriaHidden === null) {
        rec.el.removeAttribute('aria-hidden');
      } else {
        rec.el.setAttribute('aria-hidden', rec.prevAriaHidden);
      }
      if ('inert' in rec.el) {
        rec.el.inert = rec.prevInert;
      }
    }
    hiddenBackgroundRecords = [];
    return;
  }
  const tracked = new Set(hiddenBackgroundRecords.map((r) => r.el));
  for (const child of Array.from(document.body.children)) {
    if (!isHtmlElement(child)) continue;
    if (shouldKeepActiveDuringModal(child)) continue;
    if (tracked.has(child)) continue;
    hiddenBackgroundRecords.push({
      el: child,
      prevAriaHidden: child.getAttribute('aria-hidden'),
      prevInert: 'inert' in child ? Boolean(child.inert) : false,
    });
    child.setAttribute('aria-hidden', 'true');
    if ('inert' in child) {
      child.inert = true;
    }
  }
}

export interface ModalDialogRenderIds {
  titleId: string;
  descriptionId: string;
}

export interface ModalDialogProps {
  open: boolean;
  onClose: () => void;
  role?: 'dialog' | 'alertdialog';
  ariaLabel?: string;
  hasDescription?: boolean;
  dialogClassName?: string;
  closeDisabled?: boolean;
  closeOnBackdropClick?: boolean;
  initialFocusRef?: RefObject<HTMLElement | null>;
  dialogRef?: Ref<HTMLDivElement>;
  dialogProps?: HTMLAttributes<HTMLDivElement> & Record<`data-${string}`, string | undefined>;
  children: ReactNode | ((ids: ModalDialogRenderIds) => ReactNode);
}

export function ModalDialog({
  open,
  onClose,
  role = 'dialog',
  ariaLabel,
  hasDescription = false,
  dialogClassName,
  closeDisabled = false,
  closeOnBackdropClick = true,
  initialFocusRef,
  dialogRef,
  dialogProps,
  children,
}: ModalDialogProps) {
  const titleId = useId();
  const descriptionId = useId();
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const internalDialogRef = useRef<HTMLDivElement | null>(null);
  const previousActiveRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const closeDisabledRef = useRef(closeDisabled);
  closeDisabledRef.current = closeDisabled;

  const setDialogElement = useCallback((el: HTMLDivElement | null) => {
    internalDialogRef.current = el;
    assignRef(dialogRef, el);
  }, [dialogRef]);

  useEffect(() => {
    if (!open || typeof document === 'undefined') {
      return undefined;
    }
    dispatchCloseAllBotPopovers();
    const prev = isHtmlElement(document.activeElement) ? document.activeElement : null;
    previousActiveRef.current = prev;

    const backdrop = backdropRef.current;
    if (backdrop) {
      activeModalBackdrops.add(backdrop);
      syncModalBackgroundInert();
    }

    const dialog = internalDialogRef.current;
    if (dialog) {
      const currentActive = document.activeElement;
      if (!currentActive || !dialog.contains(currentActive)) {
        const preferred = initialFocusRef?.current;
        if (preferred && dialog.contains(preferred) && isElementFocusable(preferred)) {
          preferred.focus();
        } else {
          const autoFocusEl = dialog.querySelector<HTMLElement>('[autofocus]');
          if (autoFocusEl && isElementFocusable(autoFocusEl)) {
            autoFocusEl.focus();
          } else {
            const focusables = getFocusableDescendants(dialog);
            if (focusables.length > 0) {
              focusables[0].focus();
            } else {
              dialog.focus();
            }
          }
        }
      }
    }

    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || isImeComposing(event) || [...activeModalBackdrops].at(-1) !== backdrop) return;
      if (event.key === 'Escape') {
        if (!event.repeat && !closeDisabledRef.current) {
          event.preventDefault();
          event.stopPropagation();
          onCloseRef.current();
        }
        return;
      }
      if (event.key === 'Tab') {
        const currentDialog = internalDialogRef.current;
        if (!currentDialog) return;
        const focusables = getFocusableDescendants(currentDialog);
        if (focusables.length === 0) {
          event.preventDefault();
          currentDialog.focus();
          return;
        }
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement as HTMLElement | null;
        if (event.shiftKey) {
          if (!active || active === first || !currentDialog.contains(active)) {
            event.preventDefault();
            last.focus();
          }
        } else if (!active || active === last || !currentDialog.contains(active)) {
          event.preventDefault();
          first.focus();
        }
      }
    };

    document.addEventListener('keydown', handleKeyDown);

    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      if (backdrop) {
        activeModalBackdrops.delete(backdrop);
      }
      syncModalBackgroundInert();

      const parent = [...document.querySelectorAll('[aria-modal="true"]')].at(-1);
      const target = previousActiveRef.current;
      if (target && target.isConnected && (!parent || parent.contains(target)) && isElementFocusable(target)) {
        target.focus();
      } else if (!parent) {
        const fallback = document.querySelector<HTMLElement>('.dsh-bots-header-toggle, button:not([disabled])');
        if (fallback && isElementFocusable(fallback)) fallback.focus();
      }
    };
  }, [initialFocusRef, open]);

  if (!open || typeof document === 'undefined') {
    return null;
  }

  const content = typeof children === 'function' ? children({ titleId, descriptionId }) : children;
  const mergedClassName = [
    'dsh-bots-modal',
    dialogClassName ?? '',
    dialogProps?.className ?? '',
  ].filter(Boolean).join(' ');

  return createPortal(
    <div
      ref={backdropRef}
      className="dsh-bots-backdrop"
      onMouseDown={(event) => {
        if (closeOnBackdropClick && !closeDisabled && event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        {...dialogProps}
        ref={setDialogElement}
        role={role}
        aria-modal="true"
        aria-labelledby={ariaLabel ? undefined : titleId}
        aria-label={ariaLabel}
        aria-describedby={hasDescription ? descriptionId : dialogProps?.['aria-describedby']}
        tabIndex={-1}
        className={mergedClassName}
      >
        {content}
      </div>
    </div>,
    document.body,
  );
}

export interface TabListItem<T extends string = string> {
  readonly id: T;
  readonly label: ReactNode;
  readonly icon?: ReactNode;
  readonly badge?: ReactNode;
  readonly disabled?: boolean;
}

export interface TabListProps<T extends string = string> {
  idPrefix: string;
  ariaLabel: string;
  tabs: readonly TabListItem<T>[];
  activeId: T;
  onSelect: (id: T) => void;
  className?: string;
  tabClassName?: string;
}

export function TabList<T extends string>({
  idPrefix,
  ariaLabel,
  tabs,
  activeId,
  onSelect,
  className = 'dsh-bots-panel-tabs',
  tabClassName = 'dsh-bots-panel-tab',
}: TabListProps<T>) {
  const tabRefs = useRef<Record<string, HTMLButtonElement | null>>({});

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>, currentId: T) => {
    const enabled = tabs.filter((tab) => !tab.disabled);
    if (enabled.length === 0) return;
    const currentIndex = enabled.findIndex((tab) => tab.id === currentId);
    if (currentIndex < 0) return;

    let nextTab: TabListItem<T> | undefined;
    if (event.key === 'ArrowRight') {
      nextTab = enabled[(currentIndex + 1) % enabled.length];
    } else if (event.key === 'ArrowLeft') {
      nextTab = enabled[(currentIndex - 1 + enabled.length) % enabled.length];
    } else if (event.key === 'Home') {
      nextTab = enabled[0];
    } else if (event.key === 'End') {
      nextTab = enabled[enabled.length - 1];
    }

    if (nextTab) {
      event.preventDefault();
      onSelect(nextTab.id);
      tabRefs.current[nextTab.id]?.focus();
    }
  };

  return (
    <div className={className} role="tablist" aria-label={ariaLabel}>
      {tabs.map((tab) => {
        const selected = tab.id === activeId;
        return (
          <button
            key={tab.id}
            ref={(el) => { tabRefs.current[tab.id] = el; }}
            type="button"
            role="tab"
            id={`${idPrefix}-tab-${tab.id}`}
            aria-selected={selected}
            aria-controls={`${idPrefix}-panel-${tab.id}`}
            tabIndex={selected ? 0 : -1}
            disabled={tab.disabled}
            className={tabClassName}
            onClick={() => onSelect(tab.id)}
            onKeyDown={(event) => handleKeyDown(event, tab.id)}
          >
            {tab.icon}
            <span>{tab.label}</span>
            {tab.badge}
          </button>
        );
      })}
    </div>
  );
}

export interface TabPanelProps {
  idPrefix: string;
  tabId: string;
  active: boolean;
  className?: string;
  children: ReactNode;
}

export function TabPanel({
  idPrefix,
  tabId,
  active,
  className,
  children,
}: TabPanelProps) {
  if (!active) return null;
  return (
    <div
      role="tabpanel"
      id={`${idPrefix}-panel-${tabId}`}
      aria-labelledby={`${idPrefix}-tab-${tabId}`}
      className={className ? `dsh-bots-tabpanel ${className}` : 'dsh-bots-tabpanel'}
    >
      {children}
    </div>
  );
}
