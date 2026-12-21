// Off-screen Whale UI iframe hibernation and LRU memory budget controller.

export const WHALE_UI_HIBERNATE_ROOT_MARGIN = '600px 0px';

export const WHALE_UI_MAX_ACTIVE_FRAMES = 6;

export const DEFAULT_WHALE_UI_HEIGHT = 180;

const MIN_WHALE_UI_HEIGHT = 60;

/**
 * @typedef {{
 *   instanceId: string,
 *   cardEl: HTMLElement,
 *   previewWrap: HTMLElement,
 *   iframe: HTMLIFrameElement | null,
 *   placeholderEl?: HTMLElement | null,
 *   placeholderBtn?: HTMLButtonElement | null,
 *   detachFrameListeners?: (() => void) | null,
 *   explicitTitle: string,
 *   viewerTitle: string,
 *   streaming: boolean,
 *   ready: boolean,
 *   focused?: boolean,
 *   pendingRequests?: number,
 *   hibernated?: boolean,
 *   inViewportRange?: boolean,
 *   lastHeight?: number,
 *   lastUsedAt?: number,
 *   focusOnReady?: boolean,
 *   mode?: string,
 * }} HibernatableWhaleUiEntry
 */

/**
 * @param {HibernatableWhaleUiEntry} entry
 * @returns {boolean}
 */
function isFrameFocused(entry) {
  if (!entry.iframe) return false;
  if (entry.focused) return true;
  return typeof document !== 'undefined' && document.activeElement === entry.iframe;
}

/**
 * @param {HibernatableWhaleUiEntry} entry
 * @returns {boolean}
 */
function isEntryProtected(entry) {
  return Boolean(entry.streaming)
    || isFrameFocused(entry)
    || (Number(entry.pendingRequests) || 0) > 0;
}

/**
 * Resolve the best known height for a live card so hibernation never shifts scroll position.
 * @param {HibernatableWhaleUiEntry} entry
 * @returns {number}
 */
function resolveCardHeight(entry) {
  const iframe = entry.iframe;
  const rect = typeof iframe?.getBoundingClientRect === 'function'
    ? iframe.getBoundingClientRect()
    : null;
  const rectHeight = rect && Number.isFinite(rect.height) ? Math.ceil(rect.height) : 0;
  const offsetHeight = Number(iframe?.offsetHeight) || 0;
  const styleHeight = parseInt(String(iframe?.style?.height || ''), 10) || 0;
  const fallback = Number(entry.lastHeight) || DEFAULT_WHALE_UI_HEIGHT;
  return Math.max(MIN_WHALE_UI_HEIGHT, rectHeight || offsetHeight || styleHeight || fallback);
}

/**
 * @returns {typeof IntersectionObserver | null}
 */
function getIntersectionObserverCtor() {
  if (typeof window !== 'undefined' && typeof window.IntersectionObserver === 'function') {
    return window.IntersectionObserver;
  }
  if (typeof IntersectionObserver === 'function') return IntersectionObserver;
  return null;
}

/**
 * Create an IntersectionObserver + LRU hibernation controller for Whale UI cards.
 * @param {{
 *   getRoot?: () => Element | null,
 *   locale: () => string,
 *   framePrefix: string,
 *   viewerSrc: string,
 *   onTouch?: (entry: HibernatableWhaleUiEntry) => void,
 *   rootMargin?: string,
 *   maxActiveFrames?: number,
 * }} options
 */
export function createWhaleUiHibernationController({
  getRoot,
  locale,
  framePrefix,
  viewerSrc,
  onTouch,
  rootMargin = WHALE_UI_HIBERNATE_ROOT_MARGIN,
  maxActiveFrames = WHALE_UI_MAX_ACTIVE_FRAMES,
}) {
  /** @type {Set<HibernatableWhaleUiEntry>} */
  const entries = new Set();
  /** @type {WeakMap<Element, HibernatableWhaleUiEntry>} */
  const targetToEntry = new WeakMap();
  /** @type {IntersectionObserver | null} */
  let observer = null;
  /** @type {(() => void) | null} */
  let detachGlobalFocusListeners = null;
  let clock = 0;

  /** @param {HibernatableWhaleUiEntry} entry */
  function touch(entry) {
    entry.lastUsedAt = ++clock;
  }

  /** @param {HibernatableWhaleUiEntry} entry */
  function effectiveTitle(entry) {
    const isEn = locale() === 'en';
    return entry.explicitTitle || entry.viewerTitle || (isEn ? 'Interactive view' : '交互界面');
  }

  /** @param {HibernatableWhaleUiEntry} entry */
  function syncTitle(entry) {
    const title = effectiveTitle(entry);
    if (entry.iframe) entry.iframe.title = title;
    if (entry.placeholderBtn) {
      const label = locale() === 'en' ? 'Resume interactive view' : '点击恢复交互界面';
      entry.placeholderBtn.textContent = label;
      entry.placeholderBtn.setAttribute('aria-label', `${title}: ${label}`);
    }
  }

  /**
   * @param {HibernatableWhaleUiEntry} entry
   * @param {number} height
   * @returns {HTMLIFrameElement}
   */
  function mountIframe(entry, height) {
    const iframe = document.createElement('iframe');
    iframe.className = 'whale-ui-frame';
    iframe.setAttribute('sandbox', 'allow-scripts');
    iframe.setAttribute('referrerpolicy', 'no-referrer');
    iframe.name = `${framePrefix}${entry.instanceId}`;
    iframe.title = effectiveTitle(entry);
    iframe.style.height = `${height}px`;
    iframe.src = viewerSrc;
    const onFocus = () => {
      entry.focused = true;
      touch(entry);
      onTouch?.(entry);
    };
    const onBlur = () => {
      entry.focused = false;
      reconcile(entry);
    };
    iframe.addEventListener('focus', onFocus);
    iframe.addEventListener('blur', onBlur);
    entry.detachFrameListeners = () => {
      iframe.removeEventListener('focus', onFocus);
      iframe.removeEventListener('blur', onBlur);
    };
    return iframe;
  }

  /**
   * @param {HibernatableWhaleUiEntry} entry
   * @param {HTMLIFrameElement} iframe
   */
  function unmountIframe(entry, iframe) {
    entry.detachFrameListeners?.();
    entry.detachFrameListeners = null;
    try {
      iframe.src = 'about:blank';
    } catch { /* ignore */ }
    iframe.remove();
  }

  /** @param {HibernatableWhaleUiEntry} entry */
  function createPlaceholder(entry) {
    const placeholder = document.createElement('div');
    placeholder.className = 'whale-ui-placeholder';
    placeholder.dataset.hibernated = 'true';
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'whale-ui-placeholder-btn';
    placeholder.append(button);
    entry.placeholderEl = placeholder;
    entry.placeholderBtn = button;
    syncTitle(entry);
    const resume = () => {
      wake(entry, { focus: true });
    };
    placeholder.addEventListener('click', resume);
    button.addEventListener('click', resume);
    placeholder.addEventListener('focus', resume);
    button.addEventListener('focus', resume);
    return placeholder;
  }

  /**
   * @param {HibernatableWhaleUiEntry} entry
   * @returns {boolean}
   */
  function hibernate(entry) {
    if (entry.hibernated || isEntryProtected(entry)) return false;
    const height = resolveCardHeight(entry);
    entry.lastHeight = height;
    entry.previewWrap.style.height = `${height}px`;
    entry.previewWrap.style.minHeight = `${height}px`;
    const oldIframe = entry.iframe;
    entry.iframe = null;
    entry.ready = false;
    entry.focused = false;
    entry.focusOnReady = false;
    entry.hibernated = true;
    entry.cardEl.dataset.hibernated = 'true';
    if (oldIframe) unmountIframe(entry, oldIframe);
    const placeholder = entry.placeholderEl || createPlaceholder(entry);
    syncTitle(entry);
    entry.previewWrap.replaceChildren(placeholder);
    return true;
  }

  /**
   * @param {HibernatableWhaleUiEntry | null} [keepEntry]
   */
  function enforceCap(keepEntry = null) {
    if (maxActiveFrames <= 0) return;
    /** @type {HibernatableWhaleUiEntry[]} */
    const active = [];
    for (const entry of entries) {
      if (!entry.hibernated && entry.iframe) active.push(entry);
    }
    if (active.length <= maxActiveFrames) return;
    const excess = active.length - maxActiveFrames;
    const candidates = active
      .filter((entry) => entry !== keepEntry && !isEntryProtected(entry))
      .sort((a, b) => {
        const aVisible = a.inViewportRange !== false ? 1 : 0;
        const bVisible = b.inViewportRange !== false ? 1 : 0;
        if (aVisible !== bVisible) return aVisible - bVisible;
        return (a.lastUsedAt || 0) - (b.lastUsedAt || 0);
      });
    let evicted = 0;
    for (const candidate of candidates) {
      if (evicted >= excess) break;
      if (hibernate(candidate)) evicted += 1;
    }
  }

  /**
   * @param {HibernatableWhaleUiEntry} entry
   * @param {{ focus?: boolean }} [opts]
   * @returns {boolean}
   */
  function wake(entry, { focus = false } = {}) {
    touch(entry);
    onTouch?.(entry);
    if (!entry.hibernated) {
      if (focus && entry.iframe && entry.mode !== 'source') entry.iframe.focus();
      return false;
    }
    const height = Math.max(MIN_WHALE_UI_HEIGHT, Number(entry.lastHeight) || DEFAULT_WHALE_UI_HEIGHT);
    if (entry.placeholderEl) {
      entry.placeholderEl.remove();
      entry.placeholderEl = null;
      entry.placeholderBtn = null;
    }
    entry.hibernated = false;
    entry.ready = false;
    entry.focused = false;
    entry.focusOnReady = Boolean(focus);
    delete entry.cardEl.dataset.hibernated;
    const iframe = mountIframe(entry, height);
    entry.iframe = iframe;
    entry.previewWrap.replaceChildren(iframe);
    entry.previewWrap.style.height = '';
    entry.previewWrap.style.minHeight = `${height}px`;
    enforceCap(entry);
    return true;
  }

  /** @param {HibernatableWhaleUiEntry} entry */
  function reconcile(entry) {
    if (!entry || !entries.has(entry)) return;
    if (entry.streaming && entry.hibernated) {
      wake(entry);
      return;
    }
    if (!entry.hibernated && entry.inViewportRange === false) {
      hibernate(entry);
      return;
    }
    if (!entry.hibernated) {
      enforceCap(isEntryProtected(entry) ? entry : null);
    }
  }

  /** @param {IntersectionObserverEntry[]} ioEntries */
  function handleIntersections(ioEntries) {
    for (const ioEntry of ioEntries) {
      const entry = targetToEntry.get(ioEntry.target);
      if (!entry || !entries.has(entry)) continue;
      const wasIntersecting = entry.inViewportRange !== false;
      const intersecting = Boolean(ioEntry.isIntersecting);
      entry.inViewportRange = intersecting;
      if (intersecting) {
        if (entry.hibernated) wake(entry);
        else if (!wasIntersecting) touch(entry);
      } else {
        hibernate(entry);
      }
    }
  }

  function ensureObserver() {
    if (observer) return observer;
    const ObserverCtor = getIntersectionObserverCtor();
    if (!ObserverCtor) return null;
    const root = typeof getRoot === 'function' ? getRoot() : null;
    try {
      observer = new ObserverCtor(handleIntersections, { root, rootMargin });
    } catch {
      observer = new ObserverCtor(handleIntersections, { root: null, rootMargin });
    }
    return observer;
  }

  function handleParentFocusChange() {
    const active = typeof document !== 'undefined' ? document.activeElement : null;
    for (const entry of [...entries]) {
      if (!entry.iframe || entry.iframe === active) continue;
      entry.focused = false;
      reconcile(entry);
    }
  }

  function ensureFocusListeners() {
    if (detachGlobalFocusListeners) return;
    const doc = typeof document !== 'undefined' ? document : null;
    const win = typeof window !== 'undefined' ? window : null;
    doc?.addEventListener?.('focusin', handleParentFocusChange);
    win?.addEventListener?.('focus', handleParentFocusChange);
    detachGlobalFocusListeners = () => {
      doc?.removeEventListener?.('focusin', handleParentFocusChange);
      win?.removeEventListener?.('focus', handleParentFocusChange);
    };
  }

  /** @param {HibernatableWhaleUiEntry} entry */
  function register(entry) {
    const height = Math.max(MIN_WHALE_UI_HEIGHT, Number(entry.lastHeight) || DEFAULT_WHALE_UI_HEIGHT);
    entry.lastHeight = height;
    entry.hibernated = false;
    entry.inViewportRange = true;
    entry.focused = false;
    entry.pendingRequests = 0;
    entry.focusOnReady = false;
    entry.placeholderEl = null;
    entry.placeholderBtn = null;
    if (!entry.iframe) {
      const iframe = mountIframe(entry, height);
      entry.iframe = iframe;
      entry.previewWrap.replaceChildren(iframe);
    }
    entries.add(entry);
    targetToEntry.set(entry.cardEl, entry);
    touch(entry);
    ensureFocusListeners();
    ensureObserver()?.observe(entry.cardEl);
    enforceCap(entry);
  }

  function reset() {
    if (observer) {
      observer.disconnect();
      observer = null;
    }
    if (detachGlobalFocusListeners) {
      detachGlobalFocusListeners();
      detachGlobalFocusListeners = null;
    }
    for (const entry of entries) {
      entry.detachFrameListeners?.();
      entry.detachFrameListeners = null;
    }
    entries.clear();
    clock = 0;
  }

  /** @param {HibernatableWhaleUiEntry} entry @param {Promise<any>} task */
  function trackPending(entry, task) {
    entry.pendingRequests = (entry.pendingRequests || 0) + 1;
    return task.finally(() => {
      entry.pendingRequests = Math.max(0, (entry.pendingRequests || 1) - 1);
      reconcile(entry);
    });
  }

  /** @param {HibernatableWhaleUiEntry} entry @param {unknown} rawHeight */
  function recordHeight(entry, rawHeight) {
    const height = Math.max(MIN_WHALE_UI_HEIGHT, Math.ceil(Number(rawHeight) || 0));
    if (!Number.isFinite(height) || height <= 0) return;
    entry.lastHeight = height;
    if (entry.iframe) entry.iframe.style.height = `${height}px`;
    entry.previewWrap.style.minHeight = '';
  }

  /** @param {HibernatableWhaleUiEntry} entry */
  function finishReadyFocus(entry) {
    if (!entry.focusOnReady) return;
    entry.focusOnReady = false;
    if (entry.mode !== 'source') entry.iframe?.focus();
  }

  /** @param {HibernatableWhaleUiEntry} entry @param {boolean} [changed] */
  function onCardUpdated(entry, changed = false) {
    syncTitle(entry);
    if (entry.hibernated) {
      if (entry.streaming) wake(entry);
      return false;
    }
    if (changed) touch(entry);
    reconcile(entry);
    return !entry.hibernated;
  }

  return {
    register,
    touch,
    wake,
    reconcile,
    syncTitle,
    trackPending,
    recordHeight,
    finishReadyFocus,
    onCardUpdated,
    reset,
  };
}
