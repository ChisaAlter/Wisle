'use strict';

// Shared focus and inert lifecycle helpers for classic-script Electron
// renderer windows. Loaded as ../shared/renderer-a11y.js on file:// pages
// and required directly by Node tests, following the src/shared/dom.js
// dual-export pattern.
//
//   setRegionInert(targets, inert, fallbackFocus?) — toggle inert property
//     and attribute on one or more elements, moving focus to fallbackFocus
//     when document.activeElement was trapped inside a newly inert target.
//   syncDialogState(dialogEl, options)             — toggle inert on a
//     dialog surface and move focus into it only on closed -> open
//     transitions, preserving focus during in-place updates while open.

/**
 * Focus target specification accepted by setRegionInert and syncDialogState:
 * a single element, an iterable of candidate elements, or a zero-arg factory
 * returning one of those.
 * @typedef {Element | Iterable<Element | null | undefined> | (() => Element | Iterable<Element | null | undefined> | null | undefined) | null | undefined} FocusTargetSpec
 */

/**
 * Options accepted by syncDialogState().
 * @typedef {Object} SyncDialogOptions
 * @property {boolean} open Whether the dialog surface is currently open.
 * @property {FocusTargetSpec} [initialFocus] Element (or candidate list / resolver) to focus on closed -> open. Defaults to dialogEl.
 * @property {FocusTargetSpec} [fallbackFocus] Element (or candidate list / resolver) to focus if focus was trapped when closing.
 */

/**
 * The {setRegionInert, syncDialogState} pair published to classic-script
 * consumers as window.rendererA11y / globalThis.rendererA11y.
 * @typedef {Object} RendererA11y
 * @property {(targets: Element | Iterable<Element | null | undefined> | null | undefined, inert: boolean, fallbackFocus?: FocusTargetSpec) => boolean} setRegionInert
 * @property {(dialogEl: Element | null | undefined, options: SyncDialogOptions) => boolean} syncDialogState
 */

const rendererA11y = (() => {
  /** @type {WeakMap<Element, boolean>} */
  const dialogOpenState = new WeakMap();

  /**
   * @param {Element | Iterable<Element | null | undefined> | null | undefined} input
   * @returns {Element[]}
   */
  function normalizeElements(input) {
    if (!input) {
      return [];
    }
    if (typeof input === 'object' && Symbol.iterator in input) {
      /** @type {Element[]} */
      const list = [];
      for (const item of /** @type {Iterable<Element | null | undefined>} */ (input)) {
        if (item && typeof item === 'object') {
          list.push(item);
        }
      }
      return list;
    }
    if (typeof input === 'object') {
      return [/** @type {Element} */ (input)];
    }
    return [];
  }

  /**
   * @param {Element} el
   * @returns {boolean}
   */
  function isInertElement(el) {
    const anyEl = /** @type {any} */ (el);
    if (anyEl.inert === true) {
      return true;
    }
    if (typeof el.hasAttribute === 'function' && el.hasAttribute('inert')) {
      return true;
    }
    if (typeof el.closest === 'function' && el.closest('[inert]')) {
      return true;
    }
    return false;
  }

  /**
   * @param {Element} el
   * @returns {boolean}
   */
  function isUsableFocusTarget(el) {
    const anyEl = /** @type {any} */ (el);
    if (typeof anyEl.focus !== 'function') {
      return false;
    }
    if (anyEl.isConnected === false || anyEl.hidden === true || anyEl.disabled === true) {
      return false;
    }
    if (isInertElement(el)) {
      return false;
    }
    if (typeof anyEl.checkVisibility === 'function' && !anyEl.checkVisibility()) {
      return false;
    }
    return true;
  }

  /**
   * @param {FocusTargetSpec} spec
   * @returns {Element | null}
   */
  function resolveFocusTarget(spec) {
    const raw = typeof spec === 'function' ? spec() : spec;
    const candidates = normalizeElements(raw);
    for (const candidate of candidates) {
      if (isUsableFocusTarget(candidate)) {
        return candidate;
      }
    }
    return null;
  }

  /**
   * @param {Element} el
   * @param {boolean} makeInert
   */
  function applyInert(el, makeInert) {
    const anyEl = /** @type {any} */ (el);
    anyEl.inert = makeInert;
    if (makeInert) {
      if (typeof el.setAttribute === 'function' && (typeof el.hasAttribute !== 'function' || !el.hasAttribute('inert'))) {
        el.setAttribute('inert', '');
      }
    } else if (typeof el.removeAttribute === 'function' && (typeof el.hasAttribute !== 'function' || el.hasAttribute('inert'))) {
      el.removeAttribute('inert');
    }
  }

  /**
   * @param {Element} target
   * @param {Element | null} activeEl
   * @returns {boolean}
   */
  function containsActiveElement(target, activeEl) {
    if (!activeEl) {
      return false;
    }
    if (target === activeEl) {
      return true;
    }
    return typeof target.contains === 'function' && target.contains(activeEl);
  }

  /**
   * Set the inert property and attribute on each target element. When making
   * targets inert and document.activeElement lies inside one of them, move
   * focus to fallbackFocus (or blur the trapped element if none is usable).
   * @param {Element | Iterable<Element | null | undefined> | null | undefined} targets
   * @param {boolean} inert
   * @param {FocusTargetSpec} [fallbackFocus]
   * @returns {boolean} true if focus was trapped inside a newly inert target.
   */
  function setRegionInert(targets, inert, fallbackFocus) {
    const list = normalizeElements(targets);
    if (!list.length) {
      return false;
    }
    const makeInert = Boolean(inert);
    const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
    let focusTrapped = false;

    for (const target of list) {
      if (makeInert && containsActiveElement(target, activeEl)) {
        focusTrapped = true;
      }
      applyInert(target, makeInert);
    }

    if (focusTrapped) {
      const next = resolveFocusTarget(fallbackFocus);
      if (next) {
        (/** @type {any} */ (next)).focus();
      } else if (activeEl && typeof (/** @type {any} */ (activeEl)).blur === 'function') {
        (/** @type {any} */ (activeEl)).blur();
      }
    }

    return focusTrapped;
  }

  /**
   * Synchronize a dialog element's inert state with its open state. Moves
   * focus into the dialog only on closed -> open transitions so repeated
   * in-place renders while open preserve the user's current focus.
   * @param {Element | null | undefined} dialogEl
   * @param {SyncDialogOptions} options
   * @returns {boolean} true if a closed -> open focus transition occurred.
   */
  function syncDialogState(dialogEl, options) {
    if (!dialogEl) {
      return false;
    }
    const isOpen = Boolean(options?.open);
    const wasOpen = dialogOpenState.get(dialogEl) === true;

    setRegionInert(dialogEl, !isOpen, isOpen ? undefined : options?.fallbackFocus);
    dialogOpenState.set(dialogEl, isOpen);

    if (!wasOpen && isOpen) {
      const target = resolveFocusTarget(options?.initialFocus !== undefined ? options.initialFocus : dialogEl)
        || (isUsableFocusTarget(dialogEl) ? dialogEl : null);
      if (target) {
        (/** @type {any} */ (target)).focus();
      }
      return true;
    }
    return false;
  }

  return { setRegionInert, syncDialogState };
})();

if (typeof module !== 'undefined' && module.exports) {
  module.exports = rendererA11y;
}
if (typeof window !== 'undefined') {
  (/** @type {Window & { rendererA11y?: RendererA11y }} */ (window)).rendererA11y = rendererA11y;
}
if (typeof globalThis !== 'undefined') {
  (/** @type {typeof globalThis & { rendererA11y?: RendererA11y }} */ (globalThis)).rendererA11y = rendererA11y;
}
