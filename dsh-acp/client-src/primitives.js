import * as react from 'react';
import { createPortal } from 'react-dom';
import * as primitives from '@deepseek-ai/dsh-client-ui-primitives';

export const {
  createElement: h,
  Fragment,
  useState,
  useEffect,
  useLayoutEffect,
  useId,
  useMemo,
  useCallback,
  useRef,
  useSyncExternalStore,
} = react;

export { createPortal };

const EmptyIcon = () => null;

function fallbackRankByName(items, query) {
  const needle = String(query || '').trim().toLowerCase();
  const list = Array.isArray(items) ? items : [];
  if (!needle) return list;
  const prefix = [];
  const contains = [];
  for (const item of list) {
    const name = String(item?.name || '').toLowerCase();
    const id = String(item?.id || '').toLowerCase();
    if (name.startsWith(needle) || id.startsWith(needle)) prefix.push(item);
    else if (name.includes(needle) || id.includes(needle)) contains.push(item);
  }
  return [...prefix, ...contains];
}

export const {
  Button: HostButton,
  Input,
  MenuSurface,
  Toast,
  IconCloseFillRegular,
  IconWarningOutlineRegular,
  Modal,
  StateDot,
  Switch: HostSwitch,
  IconCheckOutlineRegular,
  IconChevronDownOutlineRegular,
  IconChevronRightOutlineRegular,
  IconAgentPresetOutlineRegular,
} = primitives;

export const rankByName = typeof primitives.rankByName === 'function' ? primitives.rankByName : fallbackRankByName;

export function Button({ loading, disabled, icon, ...props }) {
  // aria-busy is understood by both hosts; `loading` is desktop-only and
  // otherwise leaks onto a native button without blocking repeat submits.
  return h(HostButton, {
    ...props,
    disabled: Boolean(disabled || loading),
    'aria-busy': loading || props['aria-busy'],
    icon: loading ? h(StateDot, { state: 'ongoing', size: 14 }) : icon,
  });
}

export function Switch({ loading, disabled, ...props }) {
  // Strip desktop-only `loading` so standard Web hosts never leak it onto DOM.
  return h(HostSwitch, {
    ...props,
    disabled: Boolean(disabled || loading),
    'aria-busy': loading || props['aria-busy'],
  });
}

// The desktop shell extends the standard DSH primitives namespace. Keep
// those implementations when present without requiring them for activation.
export const SettingsSelect =
  primitives.SettingsSelect
  ?? function NativeSettingsSelect({ options, onChange, variant, className, ...props }) {
    return h(
      'select',
      {
        ...props,
        className: ['dsh-acp-settings-select', className].filter(Boolean).join(' '),
        onChange: (event) => onChange?.(event.currentTarget.value),
      },
      options.map((option) =>
        h('option', { key: option.id, value: option.id, disabled: option.disabled }, option.label),
      ),
    );
  };

export const IconPlusOutline16 =
  primitives.IconPlusOutline16 ?? primitives.IconPlusOutlineRegular ?? EmptyIcon;
export const IconRefreshOutline16 =
  primitives.IconRefreshOutline16 ?? primitives.IconRefreshOutlineRegular ?? EmptyIcon;
export const IconSettingsOutline16 =
  primitives.IconSettingsOutline16 ?? primitives.IconSettingsOutlineRegular ?? EmptyIcon;
export const IconTrashOutline16 =
  primitives.IconTrashOutline16 ?? primitives.IconTrashOutlineRegular ?? EmptyIcon;


function IconInfoGlyph({ size = 13 }) {
  return h(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.75,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
      style: { flexShrink: 0, display: 'block' },
    },
    h('circle', { cx: 12, cy: 12, r: 9 }),
    h('path', { d: 'M12 16v-4' }),
    h('path', { d: 'M12 8h.01' }),
  );
}

function defaultInfoAriaLabel(subject) {
  if (!subject) return '说明';
  return /[\u4e00-\u9fff]/.test(subject) ? `关于「${subject}」的说明` : `About ${subject}`;
}

function renderInfoTipBlocks(content) {
  if (typeof content !== 'string') return content;
  const blocks = [];
  let list = null;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) { list = null; continue; }
    const bullet = /^(?:[•·●▪]|-)\s+(.+)$/.exec(line);
    if (bullet) {
      if (list === null) { list = []; blocks.push({ kind: 'list', items: list }); }
      list.push(bullet[1]);
    } else {
      list = null;
      blocks.push({ kind: 'p', text: line });
    }
  }
  if (!blocks.length) return null;
  return blocks.map((block, index) =>
    block.kind === 'list'
      ? h('ul', { key: index, className: 'dsh-acp-infotip-list' }, block.items.map((item, itemIndex) => h('li', { key: itemIndex, className: 'dsh-acp-infotip-list-item' }, item)))
      : h('p', { key: index, className: 'dsh-acp-infotip-p' }, block.text),
  );
}

/** @param {any} props */
function FallbackInfoTipPopover({ popoverRef, id, side, pinned, position, hover, scheduleClose, title, content }) {
  return createPortal(
    h(
      'div',
      {
        ref: popoverRef,
        id,
        role: 'tooltip',
        className: 'dsh-acp-infotip-popover',
        'data-side': side,
        'data-pinned': pinned ? 'true' : undefined,
        style: { left: position?.left ?? 0, top: position?.top ?? 0, visibility: position ? 'visible' : 'hidden' },
        onPointerEnter: () => { hover.current.popover = true; },
        onPointerLeave: () => { hover.current.popover = false; if (!pinned) scheduleClose(); },
        onClick: (event) => event.stopPropagation(),
      },
      title ? h('div', { className: 'dsh-acp-infotip-title' }, title) : null,
      h('div', { className: 'dsh-acp-infotip-body' }, renderInfoTipBlocks(content)),
    ),
    document.body,
  );
}

function FallbackInfoTip({
  content,
  subject,
  ariaLabel,
  title,
  side = 'bottom',
  align = 'center',
  className,
  iconSize = 13,
  disabled = false,
}) {
  const id = useId();
  const anchorRef = useRef(null);
  const popoverRef = useRef(null);
  const [visible, setVisible] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [position, setPosition] = useState(null);
  const openTimer = useRef(null);
  const closeTimer = useRef(null);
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
    const onKeyDown = (event) => {
      if (event.key !== 'Escape' && event.key !== 'Tab') return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
      }
      dismiss();
    };
    const onPointerDown = (event) => {
      const target = event.target;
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
    ? h(FallbackInfoTipPopover, { popoverRef, id, side, pinned, position, hover, scheduleClose, title, content })
    : null;

  return h(
    Fragment,
    null,
    h(
      'button',
      {
        ref: anchorRef,
        type: 'button',
        className: className ? `dsh-acp-infotip-trigger ${className}` : 'dsh-acp-infotip-trigger',
        'aria-label': resolvedAriaLabel,
        'aria-expanded': visible,
        'aria-describedby': visible ? id : undefined,
        disabled,
        onPointerEnter: (event) => {
          if (disabled || event.pointerType === 'touch') return;
          hover.current.anchor = true;
          if (visible) return;
          if (openTimer.current !== null) clearTimeout(openTimer.current);
          openTimer.current = setTimeout(() => { openTimer.current = null; openNow(); }, 220);
        },
        onPointerLeave: () => {
          hover.current.anchor = false;
          if (openTimer.current !== null) { clearTimeout(openTimer.current); openTimer.current = null; }
          if (!pinned) scheduleClose();
        },
        onClick: (event) => {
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
        },
        onFocus: () => { if (!disabled) { hover.current.focus = true; openNow(); } },
        onBlur: () => {
          hover.current.focus = false;
          if (!pinned && !hover.current.anchor && !hover.current.popover) setVisible(false);
        },
      },
      h(IconInfoGlyph, { size: iconSize }),
    ),
    popover,
  );
}

export const InfoTip = typeof primitives.InfoTip === 'function' ? primitives.InfoTip : FallbackInfoTip;

export const FlipText = primitives.FlipText ?? (({ text, ...props }) => h('span', props, text));
export const usePresence =
  primitives.usePresence ?? ((open) => ({ mounted: open, state: open ? 'open' : 'closed' }));
