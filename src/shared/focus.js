'use strict';

// Shared focus and inertness helpers for Wisle renderer surfaces: file://
// pages load it as ../shared/focus.js and Node tests require it directly.
// Wrapped in an IIFE like src/shared/dom.js so internal helpers never leak
// top-level bindings into classic-script scopes.

/**
 * @typedef {Object} PreserveFocusOptions
 * @property {(el: Element) => string | null} [getKey]
 * @property {(container: Element, key: string) => Element | null} [findByKey]
 * @property {Element | (() => Element | null) | null} [fallback]
 * @property {Document | null} [doc]
 */

/**
 * @typedef {Object} SetModalInertOptions
 * @property {Element | null} [root]
 * @property {Document | null} [doc]
 */

/**
 * @typedef {Object} SyncDisabledSubtreeOptions
 * @property {Element | (() => Element | null) | null} [fallbackFocus]
 * @property {Document | null} [doc]
 */

/**
 * @typedef {Object} WhaleFocus
 * @property {<T>(container: Element | null, updateFn: () => T, options?: PreserveFocusOptions) => T} preserveFocus
 * @property {(modalEl: Element | null, inert: boolean, options?: SetModalInertOptions) => void} setModalInert
 * @property {(el: Element | null, disabled: boolean, options?: SyncDisabledSubtreeOptions) => void} syncDisabledSubtree
 */

const whaleFocus = (() => {
  /** @type {WeakMap<Element, Array<{ el: Element, prevInert: boolean }>>} */
  const modalInertRecords = new WeakMap();

  /**
   * @param {Element | null | undefined} el
   * @param {Document | null | undefined} [explicitDoc]
   * @returns {Document | null}
   */
  function resolveDocument(el, explicitDoc) {
    if (explicitDoc) return explicitDoc;
    if (el && el.ownerDocument) return el.ownerDocument;
    if (typeof document !== 'undefined') return document;
    return null;
  }

  /**
   * Checks containment across both real DOM nodes and lightweight fake DOM
   * trees used in Node unit tests (which may only expose `.children`).
   * @param {Element | null | undefined} container
   * @param {Element | null | undefined} target
   * @returns {boolean}
   */
  function containsNode(container, target) {
    if (!container || !target) return false;
    if (container === target) return true;
    if (typeof container.contains === 'function') {
      return container.contains(target);
    }
    const children = /** @type {ArrayLike<Element> | undefined} */ (container.children);
    if (!children) return false;
    for (let i = 0; i < children.length; i += 1) {
      if (containsNode(children[i], target)) return true;
    }
    return false;
  }

  /**
   * @param {Element} el
   * @returns {boolean}
   */
  function isNodeInert(el) {
    const anyEl = /** @type {any} */ (el);
    if (anyEl.inert === true) return true;
    if (typeof el.hasAttribute === 'function' && el.hasAttribute('inert')) return true;
    if (typeof el.closest === 'function' && el.closest('[inert]')) return true;
    return false;
  }

  /**
   * @param {Element | null | undefined} el
   * @returns {boolean}
   */
  function isFocusableElement(el) {
    if (!el) return false;
    const anyEl = /** @type {any} */ (el);
    if (typeof anyEl.focus !== 'function') return false;
    if (anyEl.disabled === true || anyEl.hidden === true) return false;
    if (typeof el.closest === 'function' && el.closest('[hidden]')) return false;
    if (isNodeInert(el)) return false;
    return true;
  }

  /**
   * @param {Element | null | undefined} el
   * @returns {boolean}
   */
  function focusSafely(el) {
    if (!isFocusableElement(el)) return false;
    const anyEl = /** @type {any} */ (el);
    try {
      anyEl.focus({ preventScroll: true });
    } catch {
      anyEl.focus();
    }
    return true;
  }

  /**
   * @param {Element} el
   * @returns {string | null}
   */
  function defaultGetKey(el) {
    const anyEl = /** @type {any} */ (el);
    const key = anyEl.dataset?.focusKey || anyEl.dataset?.actionKey || null;
    if (key) return String(key);
    if (typeof el.getAttribute === 'function') {
      const attr = el.getAttribute('data-focus-key') || el.getAttribute('data-action-key');
      if (attr) return attr;
    }
    return el.id ? String(el.id) : null;
  }

  /**
   * @param {Element} root
   * @param {(el: Element) => boolean} predicate
   * @returns {Element | null}
   */
  function findDescendant(root, predicate) {
    const children = /** @type {ArrayLike<Element> | undefined} */ (root.children);
    if (!children) return null;
    for (let i = 0; i < children.length; i += 1) {
      const child = children[i];
      if (predicate(child)) return child;
      const nested = findDescendant(child, predicate);
      if (nested) return nested;
    }
    return null;
  }

  /**
   * @param {Element} el
   * @param {boolean} on
   */
  function applyInert(el, on) {
    const anyEl = /** @type {any} */ (el);
    if ('inert' in anyEl) {
      anyEl.inert = on;
    }
    if (typeof el.toggleAttribute === 'function') {
      el.toggleAttribute('inert', on);
    } else if (on && typeof el.setAttribute === 'function') {
      el.setAttribute('inert', '');
    } else if (!on && typeof el.removeAttribute === 'function') {
      el.removeAttribute('inert');
    }
  }

  /**
   * @param {Element} el
   * @returns {boolean}
   */
  function readInert(el) {
    const anyEl = /** @type {any} */ (el);
    if ('inert' in anyEl) return Boolean(anyEl.inert);
    return typeof el.hasAttribute === 'function' ? el.hasAttribute('inert') : false;
  }

  /**
   * @param {Element | (() => Element | null) | null | undefined} target
   * @returns {Element | null}
   */
  function resolveTarget(target) {
    if (typeof target === 'function') return target() || null;
    return target || null;
  }

  /**
   * Preserves keyboard focus across DOM mutations (such as replaceChildren)
   * inside `container`. Restores focus to the matching keyed element, or to
   * `options.fallback` / first enabled control if the previous element was
   * removed or disabled.
   * @template T
   * @param {Element | null} container
   * @param {() => T} updateFn
   * @param {PreserveFocusOptions} [options]
   * @returns {T}
   */
  function preserveFocus(container, updateFn, options = {}) {
    if (!container) return updateFn();
    const doc = resolveDocument(container, options.doc);
    const active = doc ? doc.activeElement : null;
    const wasInside = containsNode(container, active);
    const getKey = options.getKey || defaultGetKey;
    const key = wasInside && active ? getKey(active) : null;

    const result = updateFn();

    if (!wasInside) return result;
    if (active && containsNode(container, active) && isFocusableElement(active)) {
      if (doc && doc.activeElement !== active) focusSafely(active);
      return result;
    }

    const match = key
      ? (options.findByKey
        ? options.findByKey(container, key)
        : findDescendant(container, (node) => getKey(node) === key))
      : null;

    if (focusSafely(match)) return result;

    const firstEnabled = findDescendant(container, (node) => {
      const tag = String(node.tagName || '').toUpperCase();
      return (tag === 'BUTTON' || tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' || tag === 'A')
        && isFocusableElement(node);
    });
    if (focusSafely(firstEnabled)) return result;

    focusSafely(resolveTarget(options.fallback));
    return result;
  }

  /**
   * Walks ancestor siblings of `modalEl` up to `root`.
   * @param {Element} modalEl
   * @param {Element | null} root
   * @param {(sibling: Element) => void} visitor
   */
  function forEachAncestorSibling(modalEl, root, visitor) {
    /** @type {Element | null} */
    let cur = modalEl;
    while (cur && cur !== root) {
      const parent = /** @type {Element | null} */ (cur.parentElement || cur.parentNode);
      if (!parent || !parent.children) break;
      const siblings = /** @type {ArrayLike<Element>} */ (parent.children);
      for (let i = 0; i < siblings.length; i += 1) {
        if (siblings[i] !== cur) visitor(siblings[i]);
      }
      if (parent === root) break;
      cur = parent;
    }
  }

  /**
   * Marks every ancestor sibling of `modalEl` up to `document.body` (or
   * `options.root`) as inert when `inert` is true, and restores each
   * element's prior inert state when `inert` is false.
   * @param {Element | null} modalEl
   * @param {boolean} inert
   * @param {SetModalInertOptions} [options]
   */
  function setModalInert(modalEl, inert, options = {}) {
    if (!modalEl) return;
    const doc = resolveDocument(modalEl, options.doc);
    const root = options.root || (doc ? doc.body : null);

    if (inert) {
      if (modalInertRecords.has(modalEl)) return;
      /** @type {Array<{ el: Element, prevInert: boolean }>} */
      const records = [];
      forEachAncestorSibling(modalEl, root, (sibling) => {
        records.push({ el: sibling, prevInert: readInert(sibling) });
        applyInert(sibling, true);
      });
      modalInertRecords.set(modalEl, records);
      return;
    }

    const saved = modalInertRecords.get(modalEl);
    if (saved) {
      modalInertRecords.delete(modalEl);
      for (const entry of saved) {
        applyInert(entry.el, entry.prevInert);
      }
      return;
    }

    forEachAncestorSibling(modalEl, root, (sibling) => {
      applyInert(sibling, false);
    });
  }

  /**
   * Synchronizes programmatic disabled state on an interactive subtree using
   * `inert` and `aria-disabled="true"`. If `document.activeElement` is inside
   * the subtree when disabling, moves focus to `options.fallbackFocus` first
   * so focus does not drop to `document.body`.
   * @param {Element | null} el
   * @param {boolean} disabled
   * @param {SyncDisabledSubtreeOptions} [options]
   */
  function syncDisabledSubtree(el, disabled, options = {}) {
    if (!el) return;
    const off = Boolean(disabled);
    if (off) {
      const doc = resolveDocument(el, options.doc);
      const active = doc ? doc.activeElement : null;
      if (active && containsNode(el, active)) {
        const fallback = resolveTarget(options.fallbackFocus);
        if (!focusSafely(fallback)) {
          const anyActive = /** @type {any} */ (active);
          if (typeof anyActive.blur === 'function') anyActive.blur();
        }
      }
      applyInert(el, true);
      if (typeof el.setAttribute === 'function') {
        el.setAttribute('aria-disabled', 'true');
      }
      return;
    }

    applyInert(el, false);
    if (typeof el.removeAttribute === 'function') {
      el.removeAttribute('aria-disabled');
    }
  }

  return { preserveFocus, setModalInert, syncDisabledSubtree };
})();

if (typeof module !== 'undefined' && module.exports) {
  module.exports = whaleFocus;
}
if (typeof window !== 'undefined') {
  (/** @type {Window & { whaleFocus?: WhaleFocus }} */ (window)).whaleFocus = whaleFocus;
}
if (typeof globalThis !== 'undefined') {
  (/** @type {typeof globalThis & { whaleFocus?: WhaleFocus }} */ (globalThis)).whaleFocus = whaleFocus;
}
