/**
 * Progressive-disclosure info trigger (ⓘ) for dsh-im and dsh-remote settings,
 * actions, and feature descriptions.
 *
 * Prefers `ui-primitives` `InfoTip` when the runtime exposes it, and keeps a
 * complete local fallback with the same interaction contract: hover with
 * pointer grace, click-to-pin / second click to dismiss, keyboard focus,
 * Escape/Tab/outside-pointer dismissal, multiline paragraphs, `• ` lists,
 * dark/light theme tokens, and narrow-viewport clamping.
 */

// @ts-ignore -- bundled by dsh-remote esbuild with external host runtime modules
import * as React from 'react';
// @ts-ignore -- bundled by dsh-remote esbuild with external host runtime modules
import * as Primitives from '@deepseek-ai/dsh-client-ui-primitives';

const h = React.createElement;
const HOVER_CLOSE_GRACE_MS = 160;
const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff]/;
const isComponentType = (/** @type {any} */ comp) => typeof comp === 'function'
  || (typeof comp === 'object' && comp !== null && '$$typeof' in comp);

let fallbackTipSeq = 0;
const fallbackTipMeta = typeof WeakMap === 'function' ? new WeakMap() : new Map();

/** @param {any} element */
function metaForElement(element) {
  if (!element) return { hoverAnchor: false, hoverPopover: false, focus: false, pinned: false, openTimer: null, closeTimer: null, popover: null, cleanup: null };
  let meta = fallbackTipMeta.get(element);
  if (!meta) {
    meta = { hoverAnchor: false, hoverPopover: false, focus: false, pinned: false, openTimer: null, closeTimer: null, popover: null, cleanup: null };
    fallbackTipMeta.set(element, meta);
  }
  return meta;
}

/** @param {unknown} subject */
export function infoTipAriaLabel(subject) {
  const text = typeof subject === 'string' ? subject.trim() : '';
  if (!text) return '说明';
  return CJK_RE.test(text) ? `关于「${text}」的说明` : `About ${text}`;
}

/** @param {unknown} content */
function normalizeInfoContent(content) {
  return typeof content === 'string' ? content.replace(/⏎/g, '\n') : content;
}

/** @param {string} text */
function parseInfoBlocks(text) {
  /** @type {Array<{ kind: 'paragraph', text: string } | { kind: 'list', items: string[] }>} */
  const blocks = [];
  /** @type {string[] | null} */
  let currentList = null;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      currentList = null;
      continue;
    }
    const bullet = /^(?:[•·●▪]|-)\s+(.+)$/.exec(line);
    if (bullet) {
      if (currentList === null) {
        currentList = [];
        blocks.push({ kind: 'list', items: currentList });
      }
      currentList.push(bullet[1]);
    } else {
      currentList = null;
      blocks.push({ kind: 'paragraph', text: line });
    }
  }
  return blocks;
}

/** @param {unknown} content */
function renderInfoContent(content) {
  if (typeof content !== 'string') return content;
  const blocks = parseInfoBlocks(content);
  if (blocks.length === 0) return null;
  return blocks.map((block, index) => {
    if (block.kind === 'list') {
      return h(
        'ul',
        { key: index, className: 'dsr-infoTipList' },
        block.items.map((item, itemIndex) => h('li', { key: itemIndex, className: 'dsr-infoTipItem' }, item)),
      );
    }
    return h('p', { key: index, className: 'dsr-infoTipParagraph' }, block.text);
  });
}

function InfoIcon({ size = 14 }) {
  const Icon = Primitives.IconInfoOutline14 || Primitives.IconInfoOutlineRegular;
  if (isComponentType(Icon)) return h(Icon, { size });
  return h(
    'svg',
    { width: 13, height: 13, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
    h('circle', { cx: 8, cy: 8, r: 6.25, stroke: 'currentColor', strokeWidth: 1.25 }),
    h('path', { d: 'M8 7.2v3.6M8 5.1h.01', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round' }),
  );
}

/**
 * Local full-contract fallback used when `ui-primitives` does not export `InfoTip`.
 * Uses a single state hook so test harnesses with shared hook indices stay stable;
 * transient timers/listeners live on per-trigger metadata.
 * @param {{ content: any, title?: string, subject?: string, ariaLabel?: string, side?: string, align?: string, delayMs?: number, maxWidth?: number, iconSize?: number, className?: string, disabled?: boolean }} props
 */
/** @param {any} props */
function FallbackInfoTipPopover({ tip, tipId, side, pinned, maxWidth, title, content, clearTimers, scheduleClose }) {
  const pos = tip;
  return h(
    'div',
    {
      ref: (/** @type {any} */ el) => {
        if (el) metaForElement(tip.anchor).popover = el;
      },
      id: tipId,
      className: 'dsr-infoTipPopover',
      role: 'tooltip',
      'data-side': side,
      'data-pinned': pinned ? 'true' : undefined,
      style: {
        left: `${pos.left}px`,
        ...(pos.top !== undefined ? { top: `${pos.top}px` } : {}),
        ...(pos.bottom !== undefined ? { bottom: `${pos.bottom}px` } : {}),
        maxWidth: `min(${maxWidth}px, calc(100vw - 24px))`,
      },
      onPointerEnter: () => {
        const meta = metaForElement(tip.anchor);
        meta.hoverPopover = true;
        clearTimers(meta);
      },
      onPointerLeave: () => {
        const meta = metaForElement(tip.anchor);
        meta.hoverPopover = false;
        if (!meta.pinned) scheduleClose(tip.anchor);
      },
      onClick: (/** @type {any} */ event) => event?.stopPropagation?.(),
    },
    title ? h('div', { className: 'dsr-infoTipTitle' }, title) : null,
    h('div', { className: 'dsr-infoTipBody' }, renderInfoContent(content)),
  );
}

function FallbackInfoTip({
  content,
  title,
  subject,
  ariaLabel,
  side = 'bottom',
  delayMs = 220,
  maxWidth = 320,
  iconSize = 14,
  className,
  disabled = false,
}) {
  const [tip, setTip] = React.useState(/** @type {false | { anchor: any, pinned: boolean, left: number, top?: number, bottom?: number }} */ (false));
  const open = tip !== false;
  const pinned = open && tip.pinned;
  const pos = open ? tip : null;

  /** @param {any} meta */
  function clearTimers(meta) {
    if (!meta) return;
    if (meta.openTimer !== null) {
      clearTimeout(meta.openTimer);
      meta.openTimer = null;
    }
    if (meta.closeTimer !== null) {
      clearTimeout(meta.closeTimer);
      meta.closeTimer = null;
    }
  }

  /** @param {any} anchor */
  function computePosition(anchor) {
    const rect = anchor?.getBoundingClientRect?.() || { left: 0, top: 0, bottom: 0, width: 0 };
    const vw = typeof window !== 'undefined' && Number.isFinite(window.innerWidth) && window.innerWidth > 0
      ? window.innerWidth
      : 1024;
    const vh = typeof window !== 'undefined' && Number.isFinite(window.innerHeight) && window.innerHeight > 0
      ? window.innerHeight
      : 768;
    const maxW = Math.min(maxWidth, Math.max(180, vw - 24));
    const anchorCenter = (Number(rect.left) || 0) + ((Number(rect.width) || 0) / 2);
    const left = Math.max(12, Math.min(anchorCenter - (maxW / 2), vw - maxW - 12));
    if (side === 'top') {
      return { left, bottom: Math.max(12, vh - (Number(rect.top) || 0) + 8) };
    }
    return { left, top: Math.max(12, Math.min((Number(rect.bottom) || 0) + 8, vh - 64)) };
  }

  /** @param {any} meta */
  function detachDocumentListeners(meta) {
    if (meta?.cleanup) {
      meta.cleanup();
      meta.cleanup = null;
    }
  }

  /** @param {any} anchor */
  function hideTip(anchor) {
    const targetAnchor = anchor || (tip !== false ? tip.anchor : null);
    const meta = targetAnchor ? metaForElement(targetAnchor) : null;
    clearTimers(meta);
    if (meta) {
      meta.hoverAnchor = false;
      meta.hoverPopover = false;
      meta.focus = false;
      meta.pinned = false;
      detachDocumentListeners(meta);
    }
    setTip(false);
  }

  /** @param {any} anchor @param {boolean} nextPinned @param {boolean} [fromHover] */
  function showTip(anchor, nextPinned, fromHover = false) {
    if (disabled || !anchor) return;
    const meta = metaForElement(anchor);
    clearTimers(meta);
    meta.hoverAnchor = Boolean(fromHover);
    meta.pinned = Boolean(nextPinned);
    if (typeof document !== 'undefined') {
      detachDocumentListeners(meta);
      const onKeyDown = (/** @type {any} */ event) => {
        if (event?.key !== 'Escape' && event?.key !== 'Tab') return;
        if (event.key === 'Escape') {
          event.preventDefault?.();
          event.stopPropagation?.();
        }
        hideTip(anchor);
      };
      const onOutsidePointer = (/** @type {any} */ event) => {
        const target = event?.target;
        const popover = meta.popover;
        if (anchor?.contains?.(target) || popover?.contains?.(target)) return;
        hideTip(anchor);
      };
      document.addEventListener('keydown', onKeyDown, true);
      document.addEventListener('pointerdown', onOutsidePointer, true);
      document.addEventListener('mousedown', onOutsidePointer, true);
      meta.cleanup = () => {
        document.removeEventListener('keydown', onKeyDown, true);
        document.removeEventListener('pointerdown', onOutsidePointer, true);
        document.removeEventListener('mousedown', onOutsidePointer, true);
      };
    }
    setTip({ anchor, pinned: Boolean(nextPinned), ...computePosition(anchor) });
  }

  /** @param {any} anchor */
  function scheduleClose(anchor) {
    const meta = metaForElement(anchor);
    if (meta.closeTimer !== null) clearTimeout(meta.closeTimer);
    meta.closeTimer = setTimeout(() => {
      meta.closeTimer = null;
      if (!meta.hoverAnchor && !meta.hoverPopover && !meta.focus && !meta.pinned) {
        hideTip(anchor);
        clearTimers(meta);
      }
    }, HOVER_CLOSE_GRACE_MS);
  }

  const resolvedLabel = ariaLabel || infoTipAriaLabel(subject ?? title);
  if (content == null || (typeof content === 'string' && content.trim() === '')) return null;
  const tipId = `dsr-info-tip-${++fallbackTipSeq}`;

  const trigger = h(
    'button',
    {
      type: 'button',
      className: ['dsr-infoTipTrigger', 'dsr-extrasTip', className].filter(Boolean).join(' '),
      'data-dsr-info-tip': 'true',
      'aria-label': resolvedLabel,
      'aria-expanded': Boolean(open && !disabled),
      'aria-describedby': open && !disabled ? tipId : undefined,
      disabled: Boolean(disabled),
      onPointerEnter: (/** @type {any} */ event) => {
        if (disabled || event?.pointerType === 'touch') return;
        const anchor = event?.currentTarget;
        if (!anchor) return;
        const meta = metaForElement(anchor);
        meta.hoverAnchor = true;
        clearTimers(meta);
        if (open) return;
        if (delayMs <= 0) {
          showTip(anchor, false, true);
          return;
        }
        meta.openTimer = setTimeout(() => {
          meta.openTimer = null;
          showTip(anchor, false, true);
        }, delayMs);
      },
      onPointerLeave: (/** @type {any} */ event) => {
        const anchor = event?.currentTarget;
        if (!anchor) return;
        const meta = metaForElement(anchor);
        meta.hoverAnchor = false;
        clearTimers(meta);
        if (!meta.pinned) scheduleClose(anchor);
      },
      onClick: (/** @type {any} */ event) => {
        event?.preventDefault?.();
        event?.stopPropagation?.();
        if (disabled) return;
        const anchor = event?.currentTarget;
        if (!anchor) return;
        const meta = metaForElement(anchor);
        clearTimers(meta);
        meta.focus = false;
        if (meta.pinned) {
          hideTip(anchor);
        } else {
          showTip(anchor, true);
        }
      },
      onFocus: (/** @type {any} */ event) => {
        if (disabled) return;
        const anchor = event?.currentTarget;
        if (!anchor) return;
        const meta = metaForElement(anchor);
        meta.focus = true;
        if (!open) showTip(anchor, false);
      },
      onBlur: (/** @type {any} */ event) => {
        const anchor = event?.currentTarget;
        if (!anchor) return;
        const meta = metaForElement(anchor);
        meta.focus = false;
        if (!meta.pinned && !meta.hoverAnchor && !meta.hoverPopover) hideTip(anchor);
      },
      onKeyDown: (/** @type {any} */ event) => {
        if (event?.key !== 'Escape') return;
        event.preventDefault?.();
        event.stopPropagation?.();
        hideTip(event?.currentTarget);
      },
    },
    h(InfoIcon, { size: iconSize }),
  );

  const popover = open && !disabled && pos !== null
    ? h(FallbackInfoTipPopover, { tip, tipId, side, pinned, maxWidth, title, content, clearTimers, scheduleClose })
    : null;

  return h(React.Fragment, null, trigger, popover);
}


const INFO_TIP_CSS = `
.dsr-infoTipTrigger {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 16px;
  height: 16px;
  padding: 0;
  border: 0;
  border-radius: var(--dsw-radius-xs, 4px);
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  cursor: help;
  vertical-align: middle;
}
.dsr-infoTipTrigger:hover {
  color: var(--dsw-alias-label-secondary);
}
.dsr-infoTipTrigger[aria-expanded='true'] {
  color: var(--dsw-alias-label-primary);
}
.dsr-infoTipTrigger:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 1px;
}
.dsr-infoTipPopover {
  position: fixed;
  z-index: 1000;
  box-sizing: border-box;
  max-width: min(320px, calc(100vw - 24px));
  padding: 10px 12px;
  border-radius: var(--dsw-radius-md, 8px);
  border: 0.5px solid var(--dsw-alias-border-l2);
  background: var(--dsw-specific-menu, var(--dsw-alias-bg-layer-1));
  color: var(--dsw-alias-label-primary);
  box-shadow: var(--dsh-popover-shadow, var(--dsw-elevation-stroke, 0 4px 16px rgba(0, 0, 0, 0.16)));
  font-size: 12px;
  line-height: 18px;
  overflow-wrap: anywhere;
}
.dsr-infoTipTitle {
  margin: 0 0 4px;
  color: var(--dsw-alias-label-primary);
  font-weight: 600;
}
.dsr-infoTipBody {
  display: flex;
  flex-direction: column;
  gap: 6px;
  color: var(--dsw-alias-label-secondary);
}
.dsr-infoTipParagraph {
  margin: 0;
}
.dsr-infoTipList {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin: 0;
  padding-left: 14px;
}
.dsr-infoTipItem {
  margin: 0;
}
`;
let infoTipStylesInstalled = false;
function ensureInfoTipStyles() {
  if (infoTipStylesInstalled || typeof document === 'undefined') return;
  infoTipStylesInstalled = true;
  if (document.querySelector('style[data-dsr-info-tip-style]')) return;
  const style = document.createElement('style');
  style.dataset.plugin = 'dsh-remote';
  style.dataset.pluginCss = 'dsh-remote-info-tip';
  style.setAttribute('data-dsr-info-tip-style', 'true');
  style.textContent = INFO_TIP_CSS;
  document.head.appendChild(style);
}

/**
 * Shared ⓘ detail trigger.
 * @param {{ content: any, title?: string, subject?: string, ariaLabel?: string, side?: string, align?: string, delayMs?: number, maxWidth?: number, iconSize?: number, className?: string, disabled?: boolean }} props
 */
export function InfoTip(props) {
  ensureInfoTipStyles();
  const content = normalizeInfoContent(props.content);
  if (content == null || (typeof content === 'string' && content.trim() === '')) return null;
  const subject = props.subject ?? props.title;
  const ariaLabel = props.ariaLabel || infoTipAriaLabel(subject);
  const PrimitiveInfoTip = Primitives.InfoTip;
  if (isComponentType(PrimitiveInfoTip)) {
    return h(PrimitiveInfoTip, {
      ...props,
      content,
      subject,
      ariaLabel,
      className: props.className ? `dsr-infoTipTrigger ${props.className}` : 'dsr-infoTipTrigger',
    });
  }
  return h(FallbackInfoTip, { ...props, content, subject, ariaLabel });
}

export default InfoTip;
