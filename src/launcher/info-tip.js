'use strict';

// Lightweight progressive-disclosure info icon (ⓘ) for the Launcher and
// desktop shell windows. Hover or focus opens the detail popover; clicking
// pins it and clicking again dismisses it. Escape and outside clicks close it.
// The popover renders paragraphs and `• ` / `- ` bullet lists, stays inside
// the window edges, and follows the active light/dark theme tokens.
(function () {
  const HOVER_DELAY_MS = 220;
  const HOVER_CLOSE_GRACE_MS = 160;
  const EDGE_MARGIN = 8;

  /** @type {WeakMap<Element, { options: any, triggerHover: boolean, popoverHover: boolean, focus: boolean, pinned: boolean, visible: boolean, openTimer: any, closeTimer: any, popover: HTMLElement | null, id: string }>} */
  const states = new WeakMap();
  /** @type {Set<{ state: any, trigger: Element }>} */
  const active = new Set();
  let sequence = 0;
  let globalBound = false;

  const doc = () => (typeof document !== 'undefined' ? document : null);

  function getLocale() {
    const i18n = /** @type {any} */ (globalThis).shellI18n;
    if (i18n && typeof i18n.getLocale === 'function') {
      try { return i18n.getLocale() === 'en' ? 'en' : 'zh'; } catch { /* fall back */ }
    }
    return (doc()?.documentElement?.getAttribute?.('lang') || '').toLowerCase().startsWith('en') ? 'en' : 'zh';
  }

  /** @param {string} key @param {any} [vars] */
  function t(key, vars) {
    const i18n = /** @type {any} */ (globalThis).shellI18n;
    if (i18n && typeof i18n.t === 'function') {
      const value = i18n.t(key, vars);
      if (value && value !== key) return value;
    }
    if (key === 'infoTip.about') {
      const label = vars && vars.label ? String(vars.label) : '';
      return /[\u4e00-\u9fff]/.test(label) || getLocale() === 'zh'
        ? `关于「${label}」的说明`
        : `About ${label}`;
    }
    return '';
  }

  /** @param {string} subject @param {string} [explicitLocale] */
  function defaultLabel(subject, explicitLocale) {
    if (!subject) return explicitLocale === 'en' ? 'Info' : '说明';
    if (explicitLocale === 'en') return `About ${subject}`;
    if (explicitLocale === 'zh') return `关于「${subject}」的说明`;
    return /[\u4e00-\u9fff]/.test(subject) ? `关于「${subject}」的说明` : `About ${subject}`;
  }

  /** @param {any} trigger @param {string} name */
  function attr(trigger, name) {
    return trigger.getAttribute?.(name) ?? '';
  }

  /** @param {any} options @param {string} locale @param {any} trigger */
  function localizedContent(options, locale, trigger) {
    const locales = options.locales || {};
    const entry = locales[locale] || locales.zh || {};
    return {
      label: String(entry.label ?? options.label ?? attr(trigger, 'data-info-tip-label')),
      text: String(entry.text ?? options.text ?? attr(trigger, 'data-info-tip-text')),
    };
  }

  /** @param {string} key @param {any} fallback @param {any} trigger @param {string} name */
  function keyedText(key, fallback, trigger, name) {
    if (key) return t(key) || String(fallback || attr(trigger, name));
    return String(fallback ?? attr(trigger, name));
  }

  /** @param {any} trigger */
  function resolveContent(trigger) {
    const options = states.get(trigger)?.options || {};
    if (options.locales) return localizedContent(options, getLocale(), trigger);
    if (options.getContent) {
      const resolved = options.getContent(getLocale()) || {};
      return { label: String(resolved.label || ''), text: String(resolved.text || '') };
    }
    const labelKey = options.labelKey || attr(trigger, 'data-info-tip-label-key');
    const textKey = options.textKey || attr(trigger, 'data-info-tip-text-key');
    return {
      label: keyedText(labelKey, options.label, trigger, 'data-info-tip-label'),
      text: keyedText(textKey, options.text, trigger, 'data-info-tip-text'),
    };
  }

  /** @param {string} text */
  function parseBlocks(text) {
    /** @type {Array<{ kind: 'paragraph', text: string } | { kind: 'list', items: string[] }>} */
    const blocks = [];
    /** @type {string[] | null} */
    let list = null;
    for (const rawLine of String(text || '').split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) { list = null; continue; }
      const bullet = /^(?:[•·●▪]|-)\s+(.+)$/.exec(line);
      if (bullet) {
        if (!list) { list = []; blocks.push({ kind: 'list', items: list }); }
        list.push(bullet[1]);
      } else {
        list = null;
        blocks.push({ kind: 'paragraph', text: line });
      }
    }
    return blocks;
  }

  /** @param {any} popover @param {string} label @param {string} text */
  function setContent(popover, label, text) {
    const d = doc();
    if (!d || !popover) return;
    popover.replaceChildren();
    if (label) {
      const title = d.createElement('div');
      title.className = 'info-tip-title';
      title.textContent = label;
      popover.appendChild(title);
    }
    const body = d.createElement('div');
    body.className = 'info-tip-body';
    for (const block of parseBlocks(text)) {
      if (block.kind === 'paragraph') {
        const p = d.createElement('p');
        p.className = 'info-tip-paragraph';
        p.textContent = block.text;
        body.appendChild(p);
      } else {
        const ul = d.createElement('ul');
        ul.className = 'info-tip-list';
        for (const item of block.items) {
          const li = d.createElement('li');
          li.textContent = item;
          ul.appendChild(li);
        }
        body.appendChild(ul);
      }
    }
    popover.appendChild(body);
  }

  /** @param {any} trigger @param {any} state */
  function ensurePopover(trigger, state) {
    const d = doc();
    if (state.popover || !d) return state.popover;
    const popover = d.createElement('div');
    state.id = `info-tip-popover-${++sequence}`;
    popover.id = state.id;
    popover.className = 'info-tip-popover';
    popover.setAttribute('role', 'tooltip');
    popover.hidden = true;
    popover.addEventListener('pointerenter', () => {
      state.popoverHover = true;
      clearTimer(state, 'close');
    });
    popover.addEventListener('pointerleave', () => {
      state.popoverHover = false;
      if (!state.pinned) scheduleHoverClose(trigger, state);
    });
    d.body.appendChild(popover);
    state.popover = popover;
    return popover;
  }

  /** @param {any} trigger @param {any} popover */
  function positionPopover(trigger, popover) {
    if (!popover) return;
    const win = typeof window !== 'undefined' ? window : null;
    const width = Number(win?.innerWidth) || 1280;
    const height = Number(win?.innerHeight) || 800;
    const rect = trigger.getBoundingClientRect?.() || { top: 0, right: 0, bottom: 0, left: 0, width: 0, height: 0 };
    const popRect = popover.getBoundingClientRect?.() || { width: 0, height: 0 };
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
    popover.style.left = `${Math.round(left)}px`;
    popover.style.top = `${Math.round(top)}px`;
    popover.dataset.side = side;
  }

  /** @param {any} state @param {string} which */
  function clearTimer(state, which) {
    const key = which === 'open' ? 'openTimer' : 'closeTimer';
    if (state[key] !== null && state[key] !== undefined) {
      clearTimeout(state[key]);
      state[key] = null;
    }
  }

  /** @param {any} trigger @param {{ keepFocus?: boolean }} [options] */
  function closeTrigger(trigger, options = {}) {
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
    trigger.setAttribute('aria-expanded', 'false');
    trigger.removeAttribute('aria-describedby');
    active.delete({ state, trigger });
    for (const item of [...active]) {
      if (item.state === state) active.delete(item);
    }
    if (!options.keepFocus) trigger.removeAttribute('data-info-tip-open');
  }

  /** @param {any} exceptState */
  function closeOther(exceptState) {
    for (const item of [...active]) {
      if (item.state !== exceptState) closeTrigger(item.trigger);
    }
  }

  /** @param {any} trigger */
  function openTrigger(trigger) {
    const state = states.get(trigger);
    if (!state) return;
    clearTimer(state, 'open');
    clearTimer(state, 'close');
    const { label, text } = resolveContent(trigger);
    if (!text.trim()) return;
    closeOther(state);
    const popover = ensurePopover(trigger, state);
    if (!popover) return;
    state.visible = true;
    if (!popover.hidden) { /* already visible: just refresh content */ }
    setContent(popover, label, text);
    popover.hidden = false;
    const aria = trigger.getAttribute('data-info-tip-aria-label') || defaultLabel(label);
    trigger.setAttribute('aria-label', aria);
    trigger.setAttribute('aria-expanded', 'true');
    trigger.setAttribute('aria-describedby', state.id);
    trigger.setAttribute('data-info-tip-open', '');
    active.add({ state, trigger });
    positionPopover(trigger, popover);
  }

  /** @param {any} trigger @param {any} state */
  function scheduleHoverClose(trigger, state) {
    clearTimer(state, 'close');
    state.closeTimer = setTimeout(() => {
      state.closeTimer = null;
      if (!state.pinned && !state.triggerHover && !state.popoverHover && !state.focus) closeTrigger(trigger);
    }, HOVER_CLOSE_GRACE_MS);
  }

  /** @param {any} trigger @param {any} state */
  function scheduleHoverOpen(trigger, state) {
    if (state.pinned || state.visible) { clearTimer(state, 'close'); return; }
    if (state.openTimer) return;
    const delay = Number(state.options?.delayMs);
    const wait = Number.isFinite(delay) && delay >= 0 ? delay : HOVER_DELAY_MS;
    if (wait === 0) { openTrigger(trigger); return; }
    state.openTimer = setTimeout(() => {
      state.openTimer = null;
      if (state.triggerHover) openTrigger(trigger);
    }, wait);
  }

  function bindGlobal() {
    if (globalBound) return;
    const d = doc();
    if (!d) return;
    globalBound = true;
    d.addEventListener('click', (event) => {
      const target = /** @type {any} */ (event.target);
      for (const item of [...active]) {
        const popover = item.state.popover;
        const insideTrigger = target && typeof item.trigger.contains === 'function' && item.trigger.contains(target);
        const insidePopover = popover && target && typeof popover.contains === 'function' && popover.contains(target);
        if (!insideTrigger && !insidePopover) closeTrigger(item.trigger);
      }
    });
    d.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' && event.key !== 'Esc') return;
      for (const item of [...active]) closeTrigger(item.trigger);
    });
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('resize', () => {
        for (const item of [...active]) positionPopover(item.trigger, item.state.popover);
      });
    }
  }

  /** @param {any} trigger @param {any} state */
  function bindTriggerEvents(trigger, state) {
    trigger.addEventListener('pointerenter', (/** @type {any} */ event) => {
      if (event && event.pointerType === 'touch') return;
      const win = typeof window !== 'undefined' ? window : null;
      if (win && typeof win.matchMedia === 'function' && event?.pointerType === 'mouse' && !win.matchMedia('(any-hover: hover)').matches) return;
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

  /** @param {any} trigger @param {any} options */
  function hasContent(trigger, options) {
    if (options !== undefined) return true;
    if (trigger.getAttribute?.('data-info-tip-label-key') || trigger.getAttribute?.('data-info-tip-text-key')) return true;
    return Boolean(trigger.getAttribute?.('data-info-tip-label') || trigger.getAttribute?.('data-info-tip-text'));
  }

  /** @param {any} trigger */
  function refreshLabel(trigger) {
    const { label } = resolveContent(trigger);
    if (label) trigger.setAttribute('aria-label', trigger.getAttribute('data-info-tip-aria-label') || defaultLabel(label));
  }

  /**
   * Attach behavior and content lookup to an existing trigger button.
   * @param {Element} trigger
   * @param {Record<string, any>} [options]
   * @param {boolean} [force]
   */
  function attach(trigger, options, force = false) {
    if (!trigger || typeof trigger.addEventListener !== 'function') return null;
    if (states.has(trigger) && !force) return trigger;
    if (!hasContent(trigger, options)) return null;
    bindGlobal();
    const state = {
      options: options || {}, triggerHover: false, popoverHover: false, focus: false, pinned: false,
      visible: false, openTimer: null, closeTimer: null, popover: null, id: '',
    };
    states.set(trigger, state);
    if (!trigger.hasAttribute('role')) trigger.setAttribute('role', 'button');
    trigger.setAttribute('tabindex', trigger.getAttribute('tabindex') ?? '0');
    trigger.setAttribute('aria-expanded', 'false');
    bindTriggerEvents(trigger, state);
    refreshLabel(trigger);
    return trigger;
  }

  /**
   * Create a new trigger button and attach the popover behavior.
   * @param {Record<string, any>} options
   * @returns {Element | null}
   */
  function create(options = {}) {
    const d = doc();
    if (!d) return null;
    const trigger = d.createElement('button');
    trigger.type = 'button';
    trigger.className = `info-tip-trigger${options.className ? ` ${options.className}` : ''}`;
    trigger.setAttribute('data-info-tip', '');
    const glyph = d.createElement('span');
    glyph.className = 'info-tip-glyph';
    glyph.setAttribute('aria-hidden', 'true');
    glyph.textContent = 'i';
    trigger.appendChild(glyph);
    if (options.label) trigger.setAttribute('data-info-tip-label', String(options.label));
    if (options.text) trigger.setAttribute('data-info-tip-text', String(options.text));
    attach(trigger, options, true);
    return trigger;
  }

  /**
   * Attach any unattached `[data-info-tip]` triggers and refresh localized labels.
   * @param {ParentNode | Document | null} [root]
   */
  function refresh(root) {
    const target = root || doc();
    if (!target || typeof target.querySelectorAll !== 'function') return;
    for (const node of target.querySelectorAll('[data-info-tip]')) {
      const trigger = /** @type {Element} */ (node);
      if (!states.has(trigger)) attach(trigger);
      const state = states.get(trigger);
      if (!state) continue;
      const { label } = resolveContent(trigger);
      trigger.setAttribute('aria-label', trigger.getAttribute('data-info-tip-aria-label') || defaultLabel(label));
      if (state.visible && state.popover && !state.popover.hidden) openTrigger(trigger);
    }
  }

  function closeAll() {
    for (const item of [...active]) closeTrigger(item.trigger);
  }

  const api = { attach, create, refresh, closeAll, _state: states };
  if (typeof window !== 'undefined') /** @type {any} */ (window).InfoTip = api;
  if (typeof globalThis !== 'undefined') /** @type {any} */ (globalThis).InfoTip = api;
  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading' && typeof document.addEventListener === 'function') {
      document.addEventListener('DOMContentLoaded', () => refresh(document), { once: true });
    } else {
      refresh(document);
    }
  }
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
