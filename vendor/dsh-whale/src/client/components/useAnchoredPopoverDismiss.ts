// Shared outside-press and Escape dismissal hook for portaled popovers/menus.
// Excludes the popover's own trigger element from outside-press dismissal so
// clicking the trigger again toggles closed instead of closing on pointerdown/mousedown
// and immediately reopening on click.

import { useEffect, useRef, type RefObject } from 'react';

export interface AnchoredPopoverDismissOptions {
  open: boolean;
  popoverRef: RefObject<HTMLElement | null>;
  triggerRef?: RefObject<HTMLElement | null>;
  triggerEl?: HTMLElement | null;
  contextTriggerRef?: RefObject<HTMLElement | null>;
  contextTriggerEl?: HTMLElement | null;
  returnFocusRef?: RefObject<HTMLElement | null>;
  onClose: () => void;
  closeOnScroll?: boolean;
  /** CSS selector for portaled child menus/toasts whose presses must not dismiss this popover. */
  ignoreSelector?: string;
}

const MODAL_SURFACE_SELECTOR = [
  '[role="dialog"][aria-modal="true"]:not([aria-hidden="true"])',
  '[role="alertdialog"][aria-modal="true"]:not([aria-hidden="true"])',
  '[data-dsh-modal="true"]:not([aria-hidden="true"])',
  '.dsh-bots-modal:not([aria-hidden="true"])',
].join(', ');

const NODE_DOCUMENT_POSITION_FOLLOWING = 4;

/**
 * Whether an anchored popover sits behind a foreground modal dialog and must
 * yield outside-press and Escape dismissal so only the modal handles them.
 * Popovers opened by a trigger inside a modal sit ABOVE that modal and stay interactive.
 */
export function isPopoverBehindModal(
  popoverEl: HTMLElement | null,
  triggerEl?: HTMLElement | null,
): boolean {
  if (!popoverEl) {
    return false;
  }
  if (popoverEl.getAttribute('aria-hidden') === 'true' || popoverEl.closest?.('[aria-hidden="true"], [inert]')) {
    return true;
  }
  const doc = popoverEl.ownerDocument ?? (typeof document !== 'undefined' ? document : null);
  if (!doc || typeof doc.querySelectorAll !== 'function') {
    return false;
  }
  const modals = [...doc.querySelectorAll<HTMLElement>(MODAL_SURFACE_SELECTOR)];
  if (modals.length === 0) {
    return false;
  }
  for (let i = modals.length - 1; i >= 0; i -= 1) {
    const modal = modals[i];
    if (!modal || modal === popoverEl || modal.contains(popoverEl)) {
      continue;
    }
    if (triggerEl && modal.contains(triggerEl)) {
      continue;
    }
    if (typeof popoverEl.compareDocumentPosition === 'function') {
      const rel = popoverEl.compareDocumentPosition(modal);
      if ((rel & NODE_DOCUMENT_POSITION_FOLLOWING) !== 0) {
        return true;
      }
      continue;
    }
    return true;
  }
  return false;
}

function isDomNode(value: EventTarget | null): value is Node {
  return value !== null && typeof value === 'object' && 'nodeType' in value;
}

export function useAnchoredPopoverDismiss({
  open,
  popoverRef,
  triggerRef,
  triggerEl,
  contextTriggerRef,
  contextTriggerEl,
  returnFocusRef,
  onClose,
  closeOnScroll = false,
  ignoreSelector,
}: AnchoredPopoverDismissOptions): void {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open || typeof document === 'undefined') {
      return undefined;
    }

    const resolveTrigger = (): HTMLElement | null => triggerEl ?? triggerRef?.current ?? null;

    const isInside = (target: EventTarget | null, button?: number): boolean => {
      if (!isDomNode(target)) {
        return false;
      }
      if (popoverRef.current?.contains(target)) {
        return true;
      }
      const trigger = resolveTrigger();
      if (trigger?.contains(target)) {
        return true;
      }
      if (ignoreSelector) {
        const el = typeof (target as { closest?: unknown }).closest === 'function'
          ? (target as Element)
          : (target.parentElement ?? null);
        if (el && typeof el.closest === 'function' && el.closest(ignoreSelector)) {
          return true;
        }
      }
      if (button === 2) {
        const contextTrigger = contextTriggerEl ?? contextTriggerRef?.current ?? null;
        if (contextTrigger?.contains(target)) {
          return true;
        }
      }
      return false;
    };

    // Deduplicate a single outside press that fires `pointerdown` followed by `mousedown`
    // before React cleans up listeners, while still supporting `mousedown`-only environments.
    let suppressMouseDown = false;
    let suppressTimer: ReturnType<typeof setTimeout> | null = null;
    const clearSuppressTimer = () => {
      if (suppressTimer !== null) {
        clearTimeout(suppressTimer);
        suppressTimer = null;
      }
    };

    const handlePointerDown = (event: PointerEvent) => {
      if (isPopoverBehindModal(popoverRef.current, resolveTrigger())) {
        return;
      }
      if (isInside(event.target, event.button)) {
        return;
      }
      suppressMouseDown = true;
      clearSuppressTimer();
      suppressTimer = setTimeout(() => {
        suppressMouseDown = false;
        suppressTimer = null;
      }, 0);
      onCloseRef.current();
    };

    const handleMouseDown = (event: MouseEvent) => {
      if (suppressMouseDown) {
        suppressMouseDown = false;
        clearSuppressTimer();
        return;
      }
      if (isPopoverBehindModal(popoverRef.current, resolveTrigger())) {
        return;
      }
      if (isInside(event.target, event.button)) {
        return;
      }
      onCloseRef.current();
    };

    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) {
        return;
      }
      if (isPopoverBehindModal(popoverRef.current, resolveTrigger())) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      const active = document.activeElement;
      const focusWasInside = Boolean(active && popoverRef.current?.contains(active));
      onCloseRef.current();
      if (focusWasInside || active === document.body) {
        const focusTarget = triggerEl
          ?? triggerRef?.current
          ?? returnFocusRef?.current
          ?? contextTriggerEl
          ?? contextTriggerRef?.current
          ?? null;
        if (focusTarget && focusTarget.isConnected && typeof focusTarget.focus === 'function') {
          focusTarget.focus();
        }
      }
    };

    const handleScroll = () => {
      onCloseRef.current();
    };

    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('mousedown', handleMouseDown);
    document.addEventListener('keydown', handleKeyDown, true);
    if (closeOnScroll && typeof window !== 'undefined') {
      window.addEventListener('scroll', handleScroll, true);
    }

    return () => {
      clearSuppressTimer();
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('mousedown', handleMouseDown);
      document.removeEventListener('keydown', handleKeyDown, true);
      if (closeOnScroll && typeof window !== 'undefined') {
        window.removeEventListener('scroll', handleScroll, true);
      }
    };
  }, [open, popoverRef, triggerRef, triggerEl, contextTriggerRef, contextTriggerEl, returnFocusRef, closeOnScroll, ignoreSelector]);
}
