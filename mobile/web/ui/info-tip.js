// Reusable progressive-disclosure info icon (ⓘ) for mobile web.
// Desktop hover opens the popover, hover stays transient until clicked to pin,
// and a second click dismisses it. Narrow viewports (<= 600px) present the
// detail in a bottom sheet with a backdrop. Clicking outside or pressing
// Escape closes any open tip without shifting the surrounding layout.

const HOVER_DELAY_MS = 220;
const HOVER_CLOSE_GRACE_MS = 160;
const EDGE_MARGIN = 8;
const NARROW_WIDTH = 600;

/** @type {WeakMap<Element, any>} */
const states = new WeakMap();
/** @type {Set<{ state: any, trigger: Element }>} */
const active = new Set();
let sequence = 0;
/** @type {Document | null} */
let boundDocument = null;

/** @returns {Document | null} */
function doc() {
  return typeof document !== 'undefined' ? document : null;
}

/** @returns {any} */
function win() {
  return typeof window !== 'undefined' ? window : null;
}

/** @param {string} subject */
function hasCjk(subject) {
  return /[\u3400-\u9fff]/.test(subject);
}

/**
 * Accessible trigger label for an info tip subject.
 * @param {string} subject
 * @param {'zh' | 'en'} [locale]
 */
export function infoTipAriaLabel(subject, locale) {
  const text = String(subject || '').trim();
  if (!text) return locale === 'en' ? 'Info' : '说明';
  const lang = locale || (hasCjk(text) ? 'zh' : 'en');
  return lang === 'en' ? `About ${text}` : `关于「${text}」的说明`;
}

/**
 * Split detail text into paragraphs and bullet lists. Supports explicit
 * newline-separated paragraphs and lines beginning with `• ` or `- `.
 * @param {string} text
 * @returns {Array<{ kind: 'paragraph', text: string } | { kind: 'list', items: string[] }>}
 */
export function parseInfoBlocks(text) {
  /** @type {Array<{ kind: 'paragraph', text: string } | { kind: 'list', items: string[] }>} */
  const blocks = [];
  /** @type {string[] | null} */
  let list = null;
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      list = null;
      continue;
    }
    const bullet = /^(?:[•·●▪]|-)\s+(.+)$/.exec(line);
    if (bullet) {
      if (!list) {
        list = [];
        blocks.push({ kind: 'list', items: list });
      }
      list.push(bullet[1]);
    } else {
      list = null;
      blocks.push({ kind: 'paragraph', text: line });
    }
  }
  return blocks;
}

/** @returns {boolean} */
function isNarrowViewport() {
  const w = win();
  const width = Number(w?.innerWidth) || 0;
  if (width > 0) return width <= NARROW_WIDTH;
  if (w && typeof w.matchMedia === 'function') {
    try { return Boolean(w.matchMedia(`(max-width: ${NARROW_WIDTH}px)`).matches); } catch { /* ignore */ }
  }
  return false;
}

/** @param {Element} trigger @param {string} name */
function attr(trigger, name) {
  return typeof trigger.getAttribute === 'function' ? (trigger.getAttribute(name) ?? '') : '';
}

/** @param {any} popover @param {string} label @param {string} text */
function setContent(popover, label, text) {
  const d = doc();
  if (!d || !popover) return;
  const header = d.createElement('div');
  header.className = 'info-tip-header';
  const title = d.createElement('div');
  title.className = 'info-tip-title';
  title.textContent = label;
  header.append(title);
  const close = d.createElement('button');
  close.type = 'button';
  close.className = 'info-tip-close';
  close.setAttribute('aria-label', '关闭');
  close.textContent = '×';
  close.addEventListener('click', (/** @type {any} */ event) => {
    if (event?.preventDefault) event.preventDefault();
    if (event?.stopPropagation) event.stopPropagation();
    closeAllInfoTips();
  });
  header.append(close);
  popover.replaceChildren();
  popover.append(header);
  const body = d.createElement('div');
  body.className = 'info-tip-body';
  for (const block of parseInfoBlocks(text)) {
    if (block.kind === 'paragraph') {
      const p = d.createElement('p');
      p.className = 'info-tip-paragraph';
      p.textContent = block.text;
      body.append(p);
    } else {
      const ul = d.createElement('ul');
      ul.className = 'info-tip-list';
      for (const item of block.items) {
        const li = d.createElement('li');
        li.textContent = item;
        ul.append(li);
      }
      body.append(ul);
    }
  }
  popover.append(body);
}

/** @param {any} state */
function ensureBackdrop(state) {
  const d = doc();
  if (!d || state.backdrop) return state.backdrop;
  const backdrop = d.createElement('div');
  backdrop.className = 'info-tip-backdrop';
  backdrop.hidden = true;
  backdrop.addEventListener('click', () => closeAllInfoTips());
  d.body.append(backdrop);
  state.backdrop = backdrop;
  return backdrop;
}

/** @param {Element} trigger @param {any} state */
function ensurePopover(trigger, state) {
  const d = doc();
  if (state.popover || !d) return state.popover;
  const popover = d.createElement('div');
  state.id = `info-tip-popover-${++sequence}`;
  popover.id = state.id;
  popover.className = 'info-tip-popover';
  popover.setAttribute('role', 'dialog');
  popover.setAttribute('aria-label', state.label || '说明');
  popover.hidden = true;
  popover.addEventListener('pointerenter', () => {
    state.popoverHover = true;
    clearTimer(state, 'close');
  });
  popover.addEventListener('pointerleave', () => {
    state.popoverHover = false;
    if (!state.pinned) scheduleHoverClose(trigger, state);
  });
  d.body.append(popover);
  state.popover = popover;
  return popover;
}

/** @param {any} state @param {'open' | 'close'} which */
function clearTimer(state, which) {
  const key = which === 'open' ? 'openTimer' : 'closeTimer';
  if (state[key] !== null && state[key] !== undefined) {
    clearTimeout(state[key]);
    state[key] = null;
  }
}

/** @param {Element} trigger @param {any} state */
function positionPopover(trigger, state) {
  const popover = state.popover;
  if (!popover) return;
  const w = win();
  const width = Number(w?.innerWidth) || 1280;
  const height = Number(w?.innerHeight) || 800;
  const rect = typeof trigger.getBoundingClientRect === 'function'
    ? trigger.getBoundingClientRect()
    : { top: 0, right: 0, bottom: 0, left: 0, width: 0, height: 0 };
  const popRect = typeof popover.getBoundingClientRect === 'function'
    ? popover.getBoundingClientRect()
    : { width: 0, height: 0 };
  const popWidth = popRect.width || Math.min(320, Math.max(160, width - EDGE_MARGIN * 2));
  const popHeight = popRect.height || 0;
  let left = rect.left + (rect.width || 0) / 2 - popWidth / 2;
  left = Math.max(EDGE_MARGIN, Math.min(left, width - EDGE_MARGIN - popWidth));
  let top = (rect.bottom || 0) + 8;
  let side = 'bottom';
  if (top + popHeight > height - EDGE_MARGIN && (rect.top || 0) - 8 - popHeight >= EDGE_MARGIN) {
    top = (rect.top || 0) - 8 - popHeight;
    side = 'top';
  }
  top = Math.max(EDGE_MARGIN, Math.min(top, height - EDGE_MARGIN - popHeight));
  if (popover.style) {
    popover.style.left = `${Math.round(left)}px`;
    popover.style.top = `${Math.round(top)}px`;
  }
  if (popover.dataset) popover.dataset.side = side;
}

/** @param {Element} trigger @param {any} state */
function applyPresentation(trigger, state) {
  const popover = state.popover;
  if (!popover) return;
  const sheet = isNarrowViewport();
  if (hasClass(popover, 'is-sheet') !== sheet) toggleClass(popover, 'is-sheet', sheet);
  if (popover.dataset) popover.dataset.mode = sheet ? 'sheet' : 'popover';
  popover.setAttribute('aria-modal', sheet ? 'true' : 'false');
  if (sheet) {
    const backdrop = ensureBackdrop(state);
    if (backdrop) backdrop.hidden = false;
    if (popover.style) {
      popover.style.left = '';
      popover.style.top = '';
    }
    return;
  }
  const backdrop = ensureBackdrop(state);
  if (backdrop) backdrop.hidden = true;
  positionPopover(trigger, state);
}

/** @param {any} el @param {string} cls @returns {boolean} */
function hasClass(el, cls) {
  if (el.classList && typeof el.classList.contains === 'function') return el.classList.contains(cls);
  return String(el.className || '').split(/\s+/).includes(cls);
}

/** @param {any} el @param {string} cls @param {boolean} on */
function toggleClass(el, cls, on) {
  if (el.classList && typeof el.classList.add === 'function' && typeof el.classList.remove === 'function') {
    if (on) el.classList.add(cls);
    else el.classList.remove(cls);
    return;
  }
  const classes = new Set(String(el.className || '').split(/\s+/).filter(Boolean));
  if (on) classes.add(cls);
  else classes.delete(cls);
  el.className = [...classes].join(' ');
}

/** @param {Element} trigger */
function closeTrigger(trigger) {
  const state = states.get(trigger);
  if (!state) return;
  clearTimer(state, 'open');
  clearTimer(state, 'close');
  state.triggerHover = false;
  state.popoverHover = false;
  state.focus = false;
  state.pinned = false;
  state.visible = false;
  if (state.popover) state.popover.hidden = true;
  if (state.backdrop) state.backdrop.hidden = true;
  trigger.setAttribute('aria-expanded', 'false');
  if (typeof trigger.removeAttribute === 'function') trigger.removeAttribute('aria-describedby');
  for (const item of [...active]) {
    if (item.state === state) active.delete(item);
  }
}

/** @param {any} exceptState */
function closeOther(exceptState) {
  for (const item of [...active]) {
    if (item.state !== exceptState) closeTrigger(item.trigger);
  }
}

/** @param {Element} trigger */
function openTrigger(trigger) {
  const state = states.get(trigger);
  if (!state) return;
  clearTimer(state, 'open');
  clearTimer(state, 'close');
  const text = String(state.options.text || attr(trigger, 'data-info-tip-text') || '');
  if (!text.trim()) return;
  const label = String(state.options.subject || state.options.label || attr(trigger, 'data-info-tip-label') || '');
  state.label = label;
  closeOther(state);
  const popover = ensurePopover(trigger, state);
  if (!popover) return;
  state.visible = true;
  setContent(popover, label, text);
  popover.setAttribute('aria-label', state.ariaLabel || infoTipAriaLabel(label));
  popover.hidden = false;
  const aria = state.ariaLabel || infoTipAriaLabel(label);
  trigger.setAttribute('aria-label', aria);
  trigger.setAttribute('aria-expanded', 'true');
  trigger.setAttribute('aria-describedby', state.id);
  active.add({ state, trigger });
  applyPresentation(trigger, state);
}

/** @param {Element} trigger @param {any} state */
function scheduleHoverClose(trigger, state) {
  clearTimer(state, 'close');
  state.closeTimer = setTimeout(() => {
    state.closeTimer = null;
    if (!state.pinned && !state.triggerHover && !state.popoverHover && !state.focus) closeTrigger(trigger);
  }, HOVER_CLOSE_GRACE_MS);
}

/** @param {Element} trigger @param {any} state */
function scheduleHoverOpen(trigger, state) {
  if (state.pinned || state.visible) {
    clearTimer(state, 'close');
    return;
  }
  if (state.openTimer || isNarrowViewport()) return;
  const delay = Number(state.options.delayMs);
  const wait = Number.isFinite(delay) && delay >= 0 ? delay : HOVER_DELAY_MS;
  if (wait === 0) {
    openTrigger(trigger);
    return;
  }
  state.openTimer = setTimeout(() => {
    state.openTimer = null;
    if (state.triggerHover) openTrigger(trigger);
  }, wait);
}

function bindGlobal() {
  const d = doc();
  if (!d || boundDocument === d || typeof d.addEventListener !== 'function') return;
  boundDocument = d;
  d.addEventListener('click', (/** @type {any} */ event) => {
    const target = event?.target;
    for (const item of [...active]) {
      const popover = item.state.popover;
      const backdrop = item.state.backdrop;
      const insideTrigger = target && typeof item.trigger.contains === 'function' && item.trigger.contains(target);
      const insidePopover = popover && target && typeof popover.contains === 'function' && popover.contains(target);
      const insideBackdrop = backdrop && target === backdrop;
      if (!insideTrigger && !insidePopover && !insideBackdrop) closeTrigger(item.trigger);
    }
  });
  d.addEventListener('keydown', (/** @type {any} */ event) => {
    if (event?.key !== 'Escape' && event?.key !== 'Esc') return;
    for (const item of [...active]) closeTrigger(item.trigger);
  });
  const w = win();
  if (w && typeof w.addEventListener === 'function') {
    w.addEventListener('resize', () => {
      for (const item of [...active]) applyPresentation(item.trigger, item.state);
    });
  }
}

/** @param {Element} trigger @param {any} state */
function bindTriggerEvents(trigger, state) {
  trigger.addEventListener('pointerenter', (/** @type {any} */ event) => {
    if (event && event.pointerType === 'touch') return;
    state.triggerHover = true;
    clearTimer(state, 'close');
    scheduleHoverOpen(trigger, state);
  });
  trigger.addEventListener('pointerleave', () => {
    state.triggerHover = false;
    clearTimer(state, 'open');
    if (!state.pinned) scheduleHoverClose(trigger, state);
  });
  trigger.addEventListener('click', (/** @type {any} */ event) => {
    if (event?.preventDefault) event.preventDefault();
    if (event?.stopPropagation) event.stopPropagation();
    clearTimer(state, 'open');
    clearTimer(state, 'close');
    if (state.pinned) {
      closeTrigger(trigger);
    } else {
      state.pinned = true;
      openTrigger(trigger);
    }
  });
  trigger.addEventListener('focus', () => {
    state.focus = true;
    openTrigger(trigger);
  });
  trigger.addEventListener('blur', () => {
    state.focus = false;
    if (!state.pinned && !state.triggerHover && !state.popoverHover) closeTrigger(trigger);
  });
}

/**
 * Attach info-tip behavior to an existing trigger element.
 * @param {Element} trigger
 * @param {{ text?: string, subject?: string, label?: string, ariaLabel?: string, delayMs?: number, className?: string }} [options]
 * @returns {Element | null}
 */
export function attachInfoTip(trigger, options = {}) {
  if (!trigger || typeof trigger.addEventListener !== 'function') return null;
  if (states.has(trigger)) return trigger;
  const text = String(options.text || attr(trigger, 'data-info-tip-text') || '');
  const subject = String(options.subject || options.label || attr(trigger, 'data-info-tip-label') || '');
  if (!text && !subject) return null;
  bindGlobal();
  const state = {
    options: { ...options, text, subject },
    label: subject,
    ariaLabel: options.ariaLabel || infoTipAriaLabel(subject),
    triggerHover: false,
    popoverHover: false,
    focus: false,
    pinned: false,
    visible: false,
    openTimer: null,
    closeTimer: null,
    popover: null,
    backdrop: null,
    id: '',
  };
  states.set(trigger, state);
  if (typeof trigger.hasAttribute !== 'function' || !trigger.hasAttribute('role')) {
    if (typeof trigger.setAttribute === 'function') trigger.setAttribute('role', 'button');
  }
  trigger.setAttribute('aria-expanded', 'false');
  trigger.setAttribute('aria-label', state.ariaLabel);
  bindTriggerEvents(trigger, state);
  return trigger;
}

/**
 * Build a new ⓘ trigger button for a short function label and full detail text.
 * @param {{ subject: string, text: string, ariaLabel?: string, locale?: 'zh' | 'en', className?: string, delayMs?: number }} options
 * @returns {HTMLButtonElement | null}
 */
export function createInfoTip(options) {
  const d = doc();
  if (!d) return null;
  const subject = String(options.subject || '');
  const trigger = /** @type {HTMLButtonElement} */ (d.createElement('button'));
  trigger.type = 'button';
  trigger.className = `info-tip-trigger${options.className ? ` ${options.className}` : ''}`;
  trigger.setAttribute('data-info-tip', '');
  const glyph = d.createElement('span');
  glyph.className = 'info-tip-glyph';
  glyph.setAttribute('aria-hidden', 'true');
  glyph.textContent = 'i';
  trigger.append(glyph);
  attachInfoTip(trigger, {
    subject,
    text: String(options.text || ''),
    ariaLabel: options.ariaLabel || infoTipAriaLabel(subject, options.locale),
    delayMs: options.delayMs,
  });
  return trigger;
}

/**
 * Create a standalone info tip node for section descriptions and row titles.
 * @param {string} subject
 * @param {string} text
 * @param {{ className?: string, delayMs?: number }} [options]
 */
export function infoTipNode(subject, text, options = {}) {
  return createInfoTip({ subject, text, ...options });
}

/** Close every open info tip. */
export function closeAllInfoTips() {
  for (const item of [...active]) closeTrigger(item.trigger);
}
