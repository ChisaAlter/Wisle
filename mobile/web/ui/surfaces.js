const FOCUSABLE = 'button:not([disabled]),input:not([disabled]),textarea:not([disabled]),select:not([disabled]),a[href],[tabindex="0"],details > summary:first-of-type';

export function createSurface(document, {
  title = '', task = false, variant, anchor = 'viewport', onClose, onBack, family = 'sheet',
}) {
  const surfaceVariant = variant || (task ? 'task' : family === 'dialog' ? 'modal' : 'menu');
  const layer = document.createElement('div');
  layer.className = `${family}-layer surface-layer ${surfaceVariant}-layer${task ? ' task-layer' : ''}`;
  layer.dataset.surface = surfaceVariant;
  layer.dataset.anchor = anchor;
  const mask = document.createElement('button');
  mask.type = 'button';
  mask.className = `${family}-mask`;
  mask.tabIndex = -1;
  mask.setAttribute('aria-label', '关闭');
  mask.addEventListener('click', onClose);
  const panel = document.createElement('section');
  panel.className = `${family} surface-panel`;
  panel.tabIndex = -1;
  panel.setAttribute('role', surfaceVariant === 'menu' ? 'menu' : 'dialog');
  panel.setAttribute('aria-label', title);
  if (surfaceVariant !== 'menu') panel.setAttribute('aria-modal', 'true');
  const header = document.createElement('header');
  header.className = 'surface-head';
  const heading = document.createElement('h2');
  heading.className = 'surface-title';
  heading.textContent = title;
  heading.tabIndex = -1;
  const icon = (label, path, action) => {
    const button = document.createElement('button');
    button.className = 'icon-btn surface-control';
    button.type = 'button';
    button.setAttribute('aria-label', label);
    button.title = label;
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('width', '16'); svg.setAttribute('height', '16');
    svg.setAttribute('aria-hidden', 'true');
    const line = document.createElementNS(svg.namespaceURI, 'path');
    line.setAttribute('d', path); line.setAttribute('stroke', 'currentColor');
    line.setAttribute('stroke-width', '1.4'); line.setAttribute('fill', 'none');
    line.setAttribute('stroke-linecap', 'round'); line.setAttribute('stroke-linejoin', 'round');
    svg.append(line); button.append(svg);
    button.addEventListener('click', action);
    return button;
  };
  if (surfaceVariant === 'menu') {
    if (onBack) {
      header.classList.add('menu-head');
      header.append(icon('返回', 'M10 3 5 8l5 5', onBack), heading);
    }
  } else {
    if (onBack) header.append(icon('返回', 'M10 3 5 8l5 5', onBack));
    header.append(heading, icon('关闭', 'M4 4l8 8M12 4l-8 8', onClose));
  }
  const content = document.createElement('div');
  content.className = 'surface-content';
  if (surfaceVariant === 'menu' && !onBack) panel.append(content);
  else panel.append(header, content);
  layer.append(mask, panel);
  return { layer, panel, content, heading };
}

/** Keep one visible menu next to its live trigger as the viewport and content change. */
export function createMenuPositioner(document, frame) {
  const view = document.defaultView;
  let current = null;
  const place = () => {
    if (!current?.layer.isConnected || !current.trigger?.isConnected) return;
    const { layer, trigger, preferAbove, alignEnd } = current;
    const panel = layer.querySelector('.surface-panel');
    const bounds = trigger.getBoundingClientRect();
    const area = frame.getBoundingClientRect();
    const viewport = view.visualViewport;
    const inset = view.getComputedStyle(frame);
    const top = Math.max(area.top, viewport?.offsetTop || 0) + (parseFloat(inset.paddingTop) || 0) + 12;
    const left = Math.max(area.left, viewport?.offsetLeft || 0) + (parseFloat(inset.paddingLeft) || 0) + 12;
    const bottom = Math.min(area.bottom, (viewport?.offsetTop || 0) + (viewport?.height || view.innerHeight)) - (parseFloat(inset.paddingBottom) || 0) - 12;
    const right = Math.min(area.right, (viewport?.offsetLeft || 0) + (viewport?.width || view.innerWidth)) - (parseFloat(inset.paddingRight) || 0) - 12;
    const aboveSpace = Math.max(0, bounds.top - 8 - top);
    const belowSpace = Math.max(0, bottom - bounds.bottom - 8);
    const above = preferAbove ? aboveSpace >= Math.min(120, belowSpace) : belowSpace < Math.min(120, aboveSpace);
    layer.dataset.placement = above ? 'above' : 'below';
    layer.style.setProperty('--menu-width', `${Math.min(280, Math.max(0, right - left))}px`);
    layer.style.setProperty('--menu-height', `${Math.min(480, above ? aboveSpace : belowSpace)}px`);
    const width = panel.offsetWidth;
    const height = panel.offsetHeight;
    const x = Math.max(left, Math.min(alignEnd ? bounds.right - width : bounds.left, right - width));
    const y = Math.max(top, Math.min(above ? bounds.top - 8 - height : bounds.bottom + 8, bottom - height));
    layer.style.setProperty('--menu-x', `${x - area.left}px`);
    layer.style.setProperty('--menu-y', `${y - area.top}px`);
  };
  const observer = new view.ResizeObserver(place);
  const listen = (method) => {
    view[method]('resize', place);
    view[method]('scroll', place, true);
    view.visualViewport?.[method]('resize', place);
    view.visualViewport?.[method]('scroll', place);
  };
  return {
    sync(layer, trigger, { preferAbove = false, alignEnd = false } = {}) {
      observer.disconnect();
      if (current) listen('removeEventListener');
      current = layer && trigger ? { layer, trigger, preferAbove, alignEnd } : null;
      if (!current) return;
      listen('addEventListener');
      observer.observe(frame);
      observer.observe(trigger);
      observer.observe(layer.querySelector('.surface-panel'));
      const composer = trigger.closest('.composer');
      if (composer) observer.observe(composer);
      place();
    },
  };
}

/**
 * Ensure a programmatically focused heading carries `tabindex="-1"` before calling `.focus()`.
 * @param {HTMLElement | null | undefined} target
 */
function focusProgrammaticTarget(target) {
  if (!target) return;
  const tag = target.tagName;
  const isHeading = tag === 'H1' || tag === 'H2' || tag === 'H3'
    || (typeof target.matches === 'function' && target.matches('.surface-title'));
  if (isHeading && (typeof target.hasAttribute !== 'function' || !target.hasAttribute('tabindex'))) {
    target.tabIndex = -1;
  }
  target.focus({ preventScroll: true });
}

/**
 * Create a semantic `<button type="button">` wrapping an `<img>` for opening a lightbox.
 * Keeps keyboard activation (Enter/Space) and screen-reader button semantics while
 * letting asynchronous image loaders enable the button once image data is ready.
 * @param {Document} document
 * @param {{
 *   src?: string,
 *   alt?: string,
 *   label: string,
 *   buttonClassName?: string,
 *   imageClassName?: string,
 *   disabled?: boolean,
 *   decoding?: 'async' | 'sync' | 'auto',
 *   loading?: 'eager' | 'lazy',
 *   onOpen?: (() => void) | null,
 * }} options
 */
export function createLightboxImageButton(document, {
  src = '',
  alt = '',
  label,
  buttonClassName = '',
  imageClassName = '',
  disabled = false,
  decoding,
  loading,
  onOpen = null,
}) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = buttonClassName ? `lightbox-image-btn ${buttonClassName}` : 'lightbox-image-btn';
  button.setAttribute('aria-label', label);
  const img = document.createElement('img');
  if (imageClassName) img.className = imageClassName;
  img.alt = alt;
  if (decoding) img.decoding = decoding;
  if (loading) img.loading = loading;
  if (src) img.src = src;
  button.append(img);

  /** @type {(() => void) | null} */
  let openHandler = typeof onOpen === 'function' ? onOpen : null;
  button.disabled = Boolean(disabled || !openHandler);
  button.addEventListener('click', () => {
    if (!button.disabled && openHandler) openHandler();
  });

  /**
   * Bind the loaded image source and lightbox opener, enabling the trigger button.
   * @param {string} nextSrc
   * @param {(() => void) | null} [nextOnOpen]
   */
  const setLoaded = (nextSrc, nextOnOpen = openHandler) => {
    img.src = nextSrc;
    openHandler = typeof nextOnOpen === 'function' ? nextOnOpen : null;
    button.disabled = !openHandler;
  };

  return { button, img, setLoaded };
}

/**
 * Check whether an element inside a screen is visible and eligible for programmatic focus.
 * @param {HTMLElement} node
 */
function isScreenTargetVisible(node) {
  if (node.hidden || node.classList?.contains('hidden')) return false;
  if (node.closest?.('[inert],.hidden,[hidden]')) return false;
  return !(/** @type {HTMLButtonElement} */ (node)).disabled;
}

/**
 * Move keyboard focus into a newly activated top-level screen.
 * Prefers an explicit `tabindex="-1"` heading (`h1`/`h2`), falling back to the first
 * visible heading or the first visible primary focusable control.
 * @param {HTMLElement | null | undefined} screenEl
 * @returns {HTMLElement | null}
 */
export function focusScreenRoot(screenEl) {
  if (!screenEl || !isScreenTargetVisible(screenEl)) return null;
  const explicit = [...screenEl.querySelectorAll('h1[tabindex="-1"], h2[tabindex="-1"]')]
    .find((node) => isScreenTargetVisible(/** @type {HTMLElement} */ (node)));
  const heading = explicit || [...screenEl.querySelectorAll('h1, h2')]
    .find((node) => isScreenTargetVisible(/** @type {HTMLElement} */ (node)));
  const target = /** @type {HTMLElement | null} */ (
    heading
    || [...screenEl.querySelectorAll(FOCUSABLE)].find((node) => isScreenTargetVisible(/** @type {HTMLElement} */ (node)))
    || null
  );
  if (!target) return null;
  focusProgrammaticTarget(target);
  return target;
}

/**
 * @typedef {{
 *   scrollSelector?: string,
 *   scrollTarget?: HTMLElement | null | (() => HTMLElement | null),
 *   preserveScroll?: boolean,
 *   fallbackKey?: string,
 *   fallbackElement?: HTMLElement | null | (() => HTMLElement | null),
 *   document?: Document,
 * }} FocusPreserveOptions
 */

/**
 * @typedef {{
 *   wasFocused: boolean,
 *   active: HTMLElement | null,
 *   scrollTop: number,
 *   focusKey: string,
 *   ariaLabel: string | null,
 *   textContent: string,
 *   editing: boolean,
 *   placeholder: string | null,
 *   selection: [number | null, number | null] | null,
 * }} FocusSnapshot
 */

/**
 * @param {HTMLElement | null | undefined} root
 * @param {FocusPreserveOptions} [options]
 * @returns {HTMLElement | null}
 */
function resolveScrollElement(root, options = {}) {
  if (!root) return null;
  if (typeof options.scrollTarget === 'function') return options.scrollTarget();
  if (options.scrollTarget) return options.scrollTarget;
  const selector = options.scrollSelector ?? '.surface-content';
  return selector ? /** @type {HTMLElement | null} */ (root.querySelector?.(selector) || null) : null;
}

/**
 * @param {HTMLElement} active
 * @returns {boolean}
 */
function isEditableTextControl(active) {
  if (active.tagName === 'TEXTAREA') return true;
  if (active.tagName !== 'INPUT') return false;
  const type = (/** @type {HTMLInputElement} */ (active).type || '').toLowerCase();
  return type !== 'checkbox' && type !== 'radio' && type !== 'range' && type !== 'button' && type !== 'submit';
}

/**
 * @param {HTMLElement} active
 * @param {number} scrollTop
 * @returns {FocusSnapshot}
 */
function buildActiveFocusSnapshot(active, scrollTop) {
  const editing = isEditableTextControl(active);
  const input = /** @type {HTMLInputElement} */ (active);
  const getAttr = (/** @type {string} */ name) => (
    typeof active.getAttribute === 'function' ? active.getAttribute(name) : null
  );
  const placeholder = editing ? getAttr('placeholder') : null;
  /** @type {[number | null, number | null] | null} */
  const selection = editing ? [input.selectionStart ?? null, input.selectionEnd ?? null] : null;
  return {
    wasFocused: true,
    active,
    scrollTop,
    focusKey: getAttr('data-focus-key') || '',
    ariaLabel: getAttr('aria-label'),
    textContent: active.textContent || '',
    editing,
    placeholder,
    selection,
  };
}

/**
 * Capture the active focus target and scroll offset inside `root` before a DOM re-render.
 * @param {HTMLElement | null | undefined} root
 * @param {FocusPreserveOptions} [options]
 * @returns {FocusSnapshot}
 */
export function captureFocusSnapshot(root, options = {}) {
  const scrollEl = resolveScrollElement(root, options);
  const scrollTop = scrollEl ? scrollEl.scrollTop : 0;
  const doc = options.document || (root && root.ownerDocument) || (typeof document !== 'undefined' ? document : null);
  const active = /** @type {HTMLElement | null} */ (doc ? doc.activeElement : null);
  if (!root || !active || !root.contains(active)) {
    return {
      wasFocused: false,
      active: null,
      scrollTop,
      focusKey: '',
      ariaLabel: null,
      textContent: '',
      editing: false,
      placeholder: null,
      selection: null,
    };
  }
  return buildActiveFocusSnapshot(active, scrollTop);
}

/**
 * @param {HTMLElement[]} candidates
 * @param {string} key
 * @returns {HTMLElement | null}
 */
function findEnabledByFocusKey(candidates, key) {
  if (!key) return null;
  return candidates.find((node) => (
    !(/** @type {HTMLButtonElement} */ (node)).disabled
    && typeof node.getAttribute === 'function'
    && node.getAttribute('data-focus-key') === key
  )) || null;
}

/**
 * @param {HTMLElement[]} controls
 * @param {FocusSnapshot} snapshot
 * @returns {HTMLElement | null}
 */
function findControlByLabelAndText(controls, snapshot) {
  return controls.find((node) => {
    if ((/** @type {HTMLButtonElement} */ (node)).disabled) return false;
    if (node.tabIndex !== undefined && node.tabIndex < 0) return false;
    const label = typeof node.getAttribute === 'function' ? node.getAttribute('aria-label') : null;
    return label === snapshot.ariaLabel && (node.textContent || '') === snapshot.textContent;
  }) || null;
}

/**
 * @param {HTMLElement} root
 * @param {FocusPreserveOptions} options
 * @returns {HTMLElement | null}
 */
function resolveFallbackFocusTarget(root, options) {
  const explicit = typeof options.fallbackElement === 'function'
    ? options.fallbackElement()
    : (options.fallbackElement || null);
  if (explicit) return explicit;
  if (typeof root.querySelector !== 'function') return null;
  return /** @type {HTMLElement | null} */ (root.querySelector('.surface-title') || root.querySelector('h2'));
}

/**
 * @param {HTMLElement} root
 * @param {FocusSnapshot} snapshot
 * @param {FocusPreserveOptions} options
 * @returns {HTMLElement | null}
 */
function matchRestoredFocusTarget(root, snapshot, options) {
  const scope = /** @type {HTMLElement} */ ((typeof root.querySelector === 'function' && root.querySelector('.surface-panel')) || root);
  const controls = /** @type {HTMLElement[]} */ (typeof scope.querySelectorAll === 'function' ? [...scope.querySelectorAll('button,[tabindex]')] : []);
  const inputs = /** @type {HTMLElement[]} */ (typeof root.querySelectorAll === 'function' ? [...root.querySelectorAll('input,textarea')] : []);
  const allCandidates = [...controls, ...inputs];

  const bySavedKey = findEnabledByFocusKey(allCandidates, snapshot.focusKey);
  if (bySavedKey) return bySavedKey;
  if (snapshot.editing) {
    const matchedInput = inputs.find((node) => (
      !(/** @type {HTMLButtonElement} */ (node)).disabled
      && node.getAttribute('placeholder') === snapshot.placeholder
    ));
    if (matchedInput) return matchedInput;
  }
  return findControlByLabelAndText(controls, snapshot)
    || findEnabledByFocusKey(allCandidates, options.fallbackKey || '')
    || resolveFallbackFocusTarget(root, options);
}

/**
 * Restore scroll offset and focus captured by `captureFocusSnapshot`.
 * @param {HTMLElement | null | undefined} root
 * @param {FocusSnapshot} snapshot
 * @param {FocusPreserveOptions} [options]
 * @returns {HTMLElement | null}
 */
export function restoreFocusSnapshot(root, snapshot, options = {}) {
  if (!root) return null;
  if (options.preserveScroll !== false) {
    const scrollEl = resolveScrollElement(root, options);
    if (scrollEl) scrollEl.scrollTop = snapshot.scrollTop;
  }
  if (!snapshot.wasFocused) return null;
  if (snapshot.active && snapshot.active.isConnected && root.contains(snapshot.active)) {
    return snapshot.active;
  }
  const next = matchRestoredFocusTarget(root, snapshot, options);
  if (!next || (/** @type {HTMLButtonElement} */ (next)).disabled || next.closest?.('[inert]')) return null;
  focusProgrammaticTarget(next);
  if (snapshot.editing && snapshot.selection && snapshot.selection[0] !== null) {
    const input = /** @type {HTMLInputElement} */ (next);
    if (typeof input.setSelectionRange === 'function') {
      input.setSelectionRange(snapshot.selection[0], snapshot.selection[1] ?? snapshot.selection[0]);
    }
  }
  return next;
}

/**
 * Run a DOM re-render (`renderFn`) while preserving keyboard focus and scroll position inside `root`.
 * Matches `data-focus-key` first, then editable input `placeholder` + selection, then `aria-label` + text,
 * then explicit fallbacks or the surface heading.
 * @param {HTMLElement | null | undefined} root
 * @param {() => void} renderFn
 * @param {FocusPreserveOptions} [options]
 * @returns {HTMLElement | null}
 */
export function preserveFocusAcrossRender(root, renderFn, options = {}) {
  const snapshot = captureFocusSnapshot(root, options);
  renderFn();
  return restoreFocusSnapshot(root, snapshot, options);
}

export function createFocusScope(document) {
  let current = null;
  let key = '';
  let origin = null;
  let openedByKeyboard = false;
  let lastModality = 'pointer';
  /** @param {Element} node */
  const inClosedDetails = (node) => {
    /** @type {Element | null} */
    let el = node;
    while (el) {
      /** @type {HTMLElement | null} */
      const parent = el.parentElement;
      if (!parent) break;
      if (parent.tagName === 'DETAILS' && !/** @type {HTMLDetailsElement} */ (parent).open) {
        const firstSummary = [...parent.children].find((child) => child.tagName === 'SUMMARY');
        if (el !== firstSummary) return true;
      }
      el = parent;
    }
    return false;
  };
  const visible = (node) => !node.closest('[inert],.hidden,[hidden]') && !inClosedDetails(node) && node.getClientRects().length > 0;
  const markPointer = () => { lastModality = 'pointer'; };
  document.addEventListener('pointerdown', markPointer, true);
  document.addEventListener('mousedown', markPointer, true);
  document.addEventListener('touchstart', markPointer, true);
  document.addEventListener('keydown', (/** @type {KeyboardEvent} */ event) => {
    if (event.key !== 'Shift' && event.key !== 'Control' && event.key !== 'Alt' && event.key !== 'Meta') {
      lastModality = 'keyboard';
    }
  }, true);
  document.addEventListener('keydown', (event) => {
    if (!current || event.key !== 'Tab') return;
    const panel = current.querySelector('.surface-panel') || current;
    const items = [...panel.querySelectorAll(FOCUSABLE), ...document.querySelectorAll('#toast-root button')]
      .filter((node) => !node.disabled && node.tabIndex >= 0 && visible(node));
    if (!items.length) { event.preventDefault(); return; }
    const index = items.indexOf(document.activeElement);
    const next = index < 0
      ? (event.shiftKey ? items.length - 1 : 0)
      : (index + (event.shiftKey ? -1 : 1) + items.length) % items.length;
    event.preventDefault();
    items[next].focus();
  });
  return {
    sync(next, nextKey) {
      if (!current && next) {
        origin = document.activeElement;
        openedByKeyboard = lastModality === 'keyboard';
      }
      const changed = key !== nextKey;
      const menu = next?.querySelector('[role="menu"]');
      const displaced = menu && !document.activeElement.closest('#toast-root')
        && (document.activeElement === document.body || !next.contains(document.activeElement));
      current = next;
      key = nextKey;
      if (next && (changed || displaced)) {
        const target = next.querySelector('.surface-title, [role="menu"] button:not([disabled]), h2')
          || next.querySelector('.surface-panel')
          || next;
        focusProgrammaticTarget(target);
      } else if (!next && origin) {
        const editable = origin.matches('input,textarea,[contenteditable]');
        if (origin.isConnected && (!editable || openedByKeyboard) && !origin.closest('[inert]')) {
          origin.focus({ preventScroll: true });
        }
        origin = null;
        openedByKeyboard = false;
      }
    },
  };
}
