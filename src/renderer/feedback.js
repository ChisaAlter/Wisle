'use strict';

// Shell surfaces use the same floating feedback contract as ui-primitives Toast.
(function () {
  const { h, mount } = (typeof module !== 'undefined' && module.exports)
    ? require('../shared/dom')
    : window.whaleDom;
  const liveAnnouncerApi = (typeof module !== 'undefined' && module.exports)
    ? require('../shared/live-announcer')
    : (/** @type {{ whaleLiveAnnouncer?: { createLiveAnnouncer?: (opts?: Record<string, unknown>) => { announce: (message: string, options?: Record<string, unknown>) => boolean } } }} */ (/** @type {unknown} */ (window))).whaleLiveAnnouncer;

  /** @type {{ announce: (message: string, options?: Record<string, unknown>) => boolean } | null} */
  let announcer = null;
  /** @type {{ polite: HTMLElement | null, assertive: HTMLElement | null }} */
  const fallbackRegions = { polite: null, assertive: null };

  /** @param {'polite' | 'assertive'} politeness */
  function ensureFallbackRegion(politeness) {
    if (fallbackRegions[politeness] && fallbackRegions[politeness].isConnected !== false) return fallbackRegions[politeness];
    const target = document.body || document.documentElement;
    if (!target) return null;
    const node = document.createElement('div');
    node.className = 'whale-live-region sr-only';
    node.dataset.whaleLiveRegion = politeness;
    node.setAttribute('role', politeness === 'assertive' ? 'alert' : 'status');
    node.setAttribute('aria-live', politeness);
    node.setAttribute('aria-atomic', 'true');
    Object.assign(node.style, {
      position: 'fixed', width: '1px', height: '1px', padding: '0', margin: '-1px',
      overflow: 'hidden', clip: 'rect(0, 0, 0, 0)', whiteSpace: 'nowrap', border: '0', pointerEvents: 'none',
    });
    target.append(node);
    fallbackRegions[politeness] = node;
    return node;
  }

  function ensureAnnouncer() {
    if (announcer) return announcer;
    if (liveAnnouncerApi && typeof liveAnnouncerApi.createLiveAnnouncer === 'function') {
      announcer = liveAnnouncerApi.createLiveAnnouncer({ doc: document });
      return announcer;
    }
    ensureFallbackRegion('polite');
    ensureFallbackRegion('assertive');
    announcer = {
      announce(message, options = {}) {
        const text = String(message ?? '').replace(/\s+/g, ' ').trim();
        if (!text) return false;
        const politeness = options && options.politeness === 'assertive' ? 'assertive' : 'polite';
        const node = ensureFallbackRegion(politeness);
        if (!node) return false;
        if (node.textContent === text) node.textContent = '';
        node.textContent = text;
        return true;
      },
    };
    return announcer;
  }

  // Mount persistent live regions up front when the shared module is loaded (F103).
  if (liveAnnouncerApi && typeof liveAnnouncerApi.createLiveAnnouncer === 'function' && (document.body || document.documentElement)) {
    ensureAnnouncer();
  }

  /**
   * Announce a status or alert message via persistent visually hidden live regions.
   * @param {string} message
   * @param {{ politeness?: 'polite' | 'assertive', dedupeKey?: string, force?: boolean, throttleMs?: number }} [options]
   * @returns {boolean}
   */
  function announce(message, options) {
    return ensureAnnouncer().announce(message, options);
  }

  let stack;
  let placementFrame = 0;
  /** @type {MutationObserver | undefined} */
  let cardObserver;
  const observedNodes = new WeakSet();

  /**
   * @param {Element | null | undefined} el
   * @param {MutationObserverInit} options
   */
  function observeMutation(el, options) {
    if (!el || typeof MutationObserver !== 'function' || observedNodes.has(el)) return;
    if (!cardObserver) {
      cardObserver = new MutationObserver(schedulePlacement);
    }
    observedNodes.add(el);
    cardObserver.observe(el, options);
  }

  function schedulePlacement() {
    if (placementFrame) return;
    placementFrame = requestAnimationFrame(() => {
      placementFrame = 0;
      placeStack();
    });
  }

  /**
   * @param {Element} el
   * @returns {boolean}
   */
  function isVisibleNode(el) {
    if (typeof el.checkVisibility === 'function') return el.checkVisibility();
    return !el.hasAttribute('hidden');
  }

  /**
   * @param {Element} el
   * @returns {boolean}
   */
  function isInsideFeedbackStack(el) {
    if (typeof el.closest === 'function') return Boolean(el.closest('.shell-feedback-stack'));
    /** @type {Element | null} */
    let cur = el;
    while (cur) {
      if (cur.classList?.contains('shell-feedback-stack')) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  /**
   * @param {HTMLElement} hostNode
   * @returns {DOMRect[]}
   */
  function collectStackBoxes(hostNode) {
    /** @type {DOMRect[]} */
    const boxes = [];
    const items = [...(hostNode.children || hostNode.childNodes || [])].filter((n) => n.nodeType === 1);
    for (const node of items) {
      const el = /** @type {HTMLElement} */ (node);
      if (!isVisibleNode(el)) continue;
      let target = el;
      if (el.classList?.contains('shell-feedback-task')) {
        const sub = [...(el.children || el.childNodes || [])].find((c) => c.nodeType === 1 && isVisibleNode(/** @type {Element} */ (c)));
        if (!sub) continue;
        target = /** @type {HTMLElement} */ (sub);
      }
      if (typeof target.getBoundingClientRect !== 'function') continue;
      const rect = target.getBoundingClientRect();
      if (rect && rect.width > 0 && rect.height > 0) boxes.push(rect);
    }
    return boxes;
  }

  /**
   * @param {DOMRect[]} boxes
   * @returns {DOMRect[]}
   */
  function collectObstacleRects(boxes) {
    const modal = document.querySelector('#app-confirm:not([hidden]) .modal-card');
    const activePage = document.querySelector('.panel.is-active') || document;
    const controls = modal
      ? [modal, ...document.querySelectorAll('.window-controls button')]
      : [
          ...activePage.querySelectorAll('header, button, input, select, textarea, summary, [role="button"], .scene .brand, .scene .status'),
          ...document.querySelectorAll('.window-controls button, nav.tabs button'),
        ];
    /** @type {DOMRect[]} */
    const rects = [];
    for (const node of controls) {
      if (!isVisibleNode(node) || isInsideFeedbackStack(node) || typeof node.getBoundingClientRect !== 'function') continue;
      const rect = node.getBoundingClientRect();
      if (!rect || !rect.width || !rect.height) continue;
      if (!boxes.some((box) => box.left < rect.right && box.right > rect.left)) continue;
      rects.push(rect);
    }
    return rects;
  }

  /**
   * @param {DOMRect[]} rects
   * @param {number} minTop
   * @param {number} maxBottom
   * @returns {Array<[number, number]>}
   */
  function rectsToIntervals(rects, minTop, maxBottom) {
    /** @type {Array<[number, number]>} */
    const intervals = [];
    for (const rect of rects) {
      const start = Math.max(minTop, rect.top - 8);
      const end = Math.min(maxBottom, rect.bottom + 8);
      if (end > start) intervals.push([start, end]);
    }
    return intervals.sort((a, b) => a[0] - b[0]);
  }

  /**
   * @param {Array<[number, number]>} intervals
   * @param {number} minTop
   * @param {number} maxBottom
   * @returns {Array<[number, number]>}
   */
  function computeFreeBands(intervals, minTop, maxBottom) {
    /** @type {Array<[number, number]>} */
    const bands = [];
    let cursor = minTop;
    for (const [start, end] of intervals) {
      if (start > cursor) bands.push([cursor, start]);
      cursor = Math.max(cursor, end);
    }
    if (cursor < maxBottom) bands.push([cursor, maxBottom]);
    return bands;
  }

  /**
   * @param {Array<[number, number]>} bands
   * @param {number} renderedHeight
   * @returns {{ start: number, end: number } | null}
   */
  function pickFittingAvoidanceSlot(bands, renderedHeight) {
    const fitting = bands
      .filter(([start, end]) => end - start >= renderedHeight)
      .map(([start, end]) => ({ start, end }))
      .sort((a, b) => b.end - a.end);
    return fitting[0] || null;
  }

  /**
   * @param {Array<[number, number]>} bands
   * @returns {{ start: number, end: number } | null}
   */
  function pickLargestAvoidanceSlot(bands) {
    const largest = bands
      .map(([start, end]) => ({ start, end, height: end - start }))
      .sort((a, b) => (b.height - a.height) || (b.end - a.end))[0];
    return largest ? { start: largest.start, end: largest.end } : null;
  }

  /**
   * @param {DOMRect[]} obstacleRects @param {number} minTop @param {number} maxBottom
   * @param {number} renderedHeight @param {number} maxAllowedHeight @param {boolean} hasPane
   * @param {Array<[number, number]>} [bands]
   * @returns {{ side?: 'left' | 'right', gutter?: number, end?: number, maxHeight: number } | null}
   */
  function pickGutterOrActionAvoidance(obstacleRects, minTop, maxBottom, renderedHeight, maxAllowedHeight, hasPane, bands = []) {
    const minLeft = Math.min(...obstacleRects.map((r) => r.left));
    const maxRight = Math.max(...obstacleRects.map((r) => r.right));
    const fullBandHeight = Math.max(0, maxBottom - minTop);
    const gutterHeight = hasPane ? Math.min(maxAllowedHeight, fullBandHeight) : fullBandHeight;
    const rightGutter = Math.max(0, innerWidth - 20 - (maxRight + 8));
    if (rightGutter >= 140) {
      return { side: 'right', gutter: Math.min(rightGutter, 440), maxHeight: gutterHeight };
    }
    const leftGutter = Math.max(0, (minLeft - 8) - 20);
    if (leftGutter >= 140) {
      return { side: 'left', gutter: Math.min(leftGutter, 440), maxHeight: gutterHeight };
    }
    const narrowBand = pickLargestAvoidanceSlot(bands);
    if (narrowBand) {
      return { end: narrowBand.end, maxHeight: Math.min(maxAllowedHeight, Math.max(0, narrowBand.end - narrowBand.start)) };
    }
    const actions = document.querySelector('#app-confirm:not([hidden]) .modal-actions');
    if (actions && isVisibleNode(actions) && typeof actions.getBoundingClientRect === 'function') {
      const actionRect = actions.getBoundingClientRect();
      if (actionRect && actionRect.width && actionRect.height) {
        const actionBands = computeFreeBands(rectsToIntervals([actionRect], minTop, maxBottom), minTop, maxBottom);
        const slot = pickFittingAvoidanceSlot(actionBands, renderedHeight) || pickLargestAvoidanceSlot(actionBands);
        if (slot) return { end: slot.end, maxHeight: Math.min(maxAllowedHeight, Math.max(0, slot.end - slot.start)) };
      }
    }
    return null;
  }

  // Keep bottom-right docking by default, but anchor/clamp into an obstacle-free
  // vertical band (or side gutter before squeezing below renderedHeight).
  function placeStack() {
    if (!stack) return;
    stack.style.removeProperty('left');
    stack.style.removeProperty('right');
    stack.style.removeProperty('top');
    stack.style.removeProperty('bottom');
    stack.style.removeProperty('width');
    stack.style.removeProperty('max-width');
    delete stack.dataset.avoidGutter;
    const hasPane = Boolean(stack.querySelector('.shell-feedback-pane:not([hidden])'));
    const defaultMaxHeight = hasPane
      ? Math.max(0, Math.min(420, innerHeight - 96))
      : Math.max(0, Math.min(Math.round(innerHeight * 0.42), innerHeight - 96));
    stack.style.maxHeight = defaultMaxHeight + 'px';
    const boxes = collectStackBoxes(stack);
    if (!boxes.length) return;
    const minTop = 24;
    const maxBottom = Math.max(minTop, innerHeight - 20);
    const obstacleRects = collectObstacleRects(boxes);
    if (!obstacleRects.length) return;
    const intervals = rectsToIntervals(obstacleRects, minTop, maxBottom);
    const minBoxTop = Math.min(...boxes.map((b) => b.top));
    const maxBoxBottom = Math.max(...boxes.map((b) => b.bottom));
    const naturalHeight = stack.scrollHeight > 0 ? stack.scrollHeight : (maxBoxBottom - minBoxTop);
    const renderedHeight = Math.min(defaultMaxHeight, Math.max(0, naturalHeight));
    const preferredTop = Math.max(minTop, maxBottom - renderedHeight);
    if (!intervals.some(([start, end]) => start < maxBottom && end > preferredTop)) return;
    const bands = computeFreeBands(intervals, minTop, maxBottom);
    const best = pickFittingAvoidanceSlot(bands, renderedHeight);
    if (best) {
      stack.style.top = 'auto';
      stack.style.bottom = Math.max(0, innerHeight - best.end) + 'px';
      const bandHeight = Math.max(0, best.end - best.start);
      stack.style.maxHeight = (hasPane ? Math.min(defaultMaxHeight, bandHeight) : bandHeight) + 'px';
      return;
    }
    const fallback = pickGutterOrActionAvoidance(obstacleRects, minTop, maxBottom, renderedHeight, defaultMaxHeight, hasPane, bands);
    if (!fallback) return;
    stack.style.top = 'auto';
    if ((fallback.side === 'right' || fallback.side === 'left') && fallback.gutter) {
      stack.dataset.avoidGutter = 'true';
      stack.style.right = fallback.side === 'right' ? '20px' : 'auto';
      stack.style.left = fallback.side === 'left' ? '20px' : 'auto';
      stack.style.bottom = '20px';
      stack.style.width = fallback.gutter + 'px';
      stack.style.maxWidth = fallback.gutter + 'px';
      stack.style.maxHeight = fallback.maxHeight + 'px';
    } else if (typeof fallback.end === 'number') {
      stack.style.bottom = Math.max(0, innerHeight - fallback.end) + 'px';
      stack.style.maxHeight = fallback.maxHeight + 'px';
    }
  }

  function host() {
    if (!stack) {
      stack = document.createElement('div');
      stack.id = 'shell-feedback-stack';
      stack.className = 'shell-feedback-stack';
      document.body.append(stack);
      new ResizeObserver(schedulePlacement).observe(stack);
      // Observe only the stack, modal mask, and top-level panel switches — never
      // the full document.body subtree (avoids re-layout work on long lists).
      observeMutation(stack, { childList: true });
      const confirmEl = document.getElementById('app-confirm');
      if (confirmEl) observeMutation(confirmEl, { attributes: true, attributeFilter: ['hidden'] });
      document.querySelectorAll('.panel').forEach((panel) => {
        observeMutation(panel, { attributes: true, attributeFilter: ['hidden', 'class'] });
      });
      window.addEventListener('resize', schedulePlacement);
      document.addEventListener('toggle', schedulePlacement, true);
      document.addEventListener('scroll', schedulePlacement, true);
    }
    return stack;
  }

  function closeButton(label, close) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'shell-feedback-close';
    button.setAttribute('aria-label', label);
    mount(button, h('svg', { viewBox: '0 0 16 16', width: '16', height: '16', 'aria-hidden': 'true' },
      h('path', { d: 'm4 4 8 8M12 4l-8 8', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.5', 'stroke-linecap': 'round' })));
    button.addEventListener('click', close);
    return button;
  }

  /**
   * @param {string} tone
   * @returns {HTMLSpanElement | null}
   */
  function createNoticeIcon(tone) {
    if (tone === 'success') {
      const icon = document.createElement('span');
      icon.className = 'shell-feedback-icon shell-feedback-success';
      mount(icon, h('svg', { viewBox: '0 0 16 16', width: '14', height: '14', 'aria-hidden': 'true' },
        h('circle', { cx: '8', cy: '8', r: '6', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.5' }),
        h('path', { d: 'm5 8 2 2 4-4', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.5', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' })));
      return icon;
    }
    if (tone === 'error' || tone === 'warning') {
      const icon = document.createElement('span');
      icon.className = `shell-feedback-icon ${tone === 'error' ? 'shell-feedback-error' : 'shell-feedback-warning'}`;
      mount(icon, h('svg', { viewBox: '0 0 16 16', width: '14', height: '14', 'aria-hidden': 'true' },
        h('circle', { cx: '8', cy: '8', r: '6', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.5' }),
        h('path', { d: 'M8 5v3.5M8 10.9h.01', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.5', 'stroke-linecap': 'round' })));
      return icon;
    }
    const icon = document.createElement('span');
    icon.className = 'shell-feedback-icon shell-feedback-info';
    mount(icon, h('svg', { viewBox: '0 0 16 16', width: '14', height: '14', 'aria-hidden': 'true' },
      h('circle', { cx: '8', cy: '8', r: '6', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.5' }),
      h('path', { d: 'M8 7.5v3.5M8 5.1h.01', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.5', 'stroke-linecap': 'round' })));
    return icon;
  }

  /**
   * @param {number | null | undefined} holdMs
   * @param {string} tone
   * @param {Array<unknown>} actions
   * @returns {number}
   */
  function resolveNoticeHold(holdMs, tone, actions) {
    if (holdMs === null || holdMs === 0) return 0;
    if (typeof holdMs === 'number' && Number.isFinite(holdMs) && holdMs > 0) return holdMs;
    if (tone === 'error') return 8000;
    return actions.length ? 6000 : 4200;
  }

  /** @type {Array<{ node: HTMLElement, close: () => void }>} */
  const activeToasts = [];
  let escapeListenerBound = false;

  function pruneDisconnectedToasts() {
    for (let i = activeToasts.length - 1; i >= 0; i -= 1) {
      if (activeToasts[i].node.isConnected === false) {
        activeToasts.splice(i, 1);
      }
    }
  }

  /** @param {KeyboardEvent} event */
  function onDocumentToastEscape(event) {
    if (event.key !== 'Escape') return;
    pruneDisconnectedToasts();
    if (!activeToasts.length) {
      syncToastEscapeListener();
      return;
    }
    const newest = activeToasts[activeToasts.length - 1];
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
    newest.close();
  }

  function syncToastEscapeListener() {
    if (activeToasts.length > 0 && !escapeListenerBound) {
      document.addEventListener('keydown', onDocumentToastEscape, true);
      escapeListenerBound = true;
    } else if (activeToasts.length === 0 && escapeListenerBound) {
      document.removeEventListener('keydown', onDocumentToastEscape, true);
      escapeListenerBound = false;
    }
  }

  // Every notice fades on its own unless the caller explicitly requests a
  function fbI18n() {
    return typeof window !== 'undefined'
      ? (/** @type {any} */ (window)).shellI18n
      : (/** @type {any} */ (globalThis)).shellI18n;
  }

  function fbLocale() {
    const i18n = fbI18n();
    if (i18n && typeof i18n.getLocale === 'function') {
      return i18n.getLocale();
    }
    const raw = String(document.documentElement?.getAttribute?.('lang') || document.documentElement?.lang || '').trim().toLowerCase();
    return raw === 'en' || raw.startsWith('en-') ? 'en' : 'zh';
  }

  const FB_FALLBACK_EN = {
    noticeTitle: 'Notice', closeNotice: 'Close notice', progressTitle: 'Operation progress',
    closeProgress: 'Close progress', showDetails: 'Details', hideDetails: 'Hide details', copyError: 'Copy', copied: 'Copied',
  };
  const FB_FALLBACK_ZH = {
    noticeTitle: '提示', closeNotice: '关闭提示', progressTitle: '操作进度',
    closeProgress: '关闭进度提示', showDetails: '查看详情', hideDetails: '收起详情', copyError: '复制', copied: '已复制',
  };

  /**
   * @param {'noticeTitle' | 'closeNotice' | 'progressTitle' | 'closeProgress' | 'viewPrefix' | 'showDetails' | 'hideDetails' | 'copyError' | 'copied'} key
   * @param {Record<string, unknown>} [vars]
   */
  function fbText(key, vars) {
    const i18n = fbI18n();
    if (i18n && typeof i18n.t === 'function') return i18n.t(`feedback.${key}`, vars);
    const en = fbLocale() === 'en';
    if (key === 'viewPrefix') return en ? `View ${vars?.label ?? ''}` : `查看${vars?.label ?? ''}`;
    return (en ? FB_FALLBACK_EN : FB_FALLBACK_ZH)[key];
  }

  /** @param {string} rawBody @param {string} [explicitDetail] */
  function splitNoticeContent(rawBody, explicitDetail = '') {
    const cleaned = String(rawBody ?? '').replace(/\r\n/g, '\n')
      .replace(/^Error invoking remote method '[^']*':\s*/i, '').replace(/^Error:\s*/i, '').trim();
    const explicit = String(explicitDetail ?? '').replace(/\r\n/g, '\n').trim();
    if (!cleaned) return { summary: '', detail: '' };
    const lines = cleaned.split('\n');
    const isVerbose = /\n\s*at\s+\S/.test(cleaned) || lines.length > 3 || cleaned.length > 180;
    if (!isVerbose) return { summary: cleaned, detail: explicit && explicit !== cleaned ? explicit : '' };
    const head = (lines.map((l) => l.trim()).find((l) => l && !/^at\s+\S/.test(l)) || cleaned).replace(/\s+/g, ' ').trim();
    return { summary: head.length > 160 ? `${head.slice(0, 159).trimEnd()}…` : head, detail: explicit || cleaned };
  }

  /** @param {HTMLElement} content @param {string} detailText @param {{ node: HTMLElement, onExpandChange: (expanded: boolean) => void, isClosed: () => boolean }} ctx */
  function attachNoticeDetails(content, detailText, ctx) {
    let expanded = false;
    const detailPre = document.createElement('pre');
    detailPre.className = 'shell-feedback-detail';
    detailPre.hidden = true;
    detailPre.tabIndex = 0;
    detailPre.textContent = detailText;
    const bar = document.createElement('div');
    bar.className = 'shell-feedback-detail-bar';
    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = 'shell-feedback-detail-btn';
    toggleBtn.setAttribute('aria-expanded', 'false');
    toggleBtn.textContent = fbText('showDetails');
    toggleBtn.addEventListener('click', () => {
      expanded = !expanded;
      detailPre.hidden = !expanded;
      toggleBtn.setAttribute('aria-expanded', String(expanded));
      toggleBtn.textContent = fbText(expanded ? 'hideDetails' : 'showDetails');
      if (expanded) ctx.node.dataset.expanded = 'true';
      else delete ctx.node.dataset.expanded;
      ctx.onExpandChange(expanded);
      schedulePlacement();
    });
    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'shell-feedback-detail-btn';
    copyBtn.textContent = fbText('copyError');
    copyBtn.addEventListener('click', () => {
      const clip = typeof navigator !== 'undefined' ? navigator.clipboard : null;
      if (clip && typeof clip.writeText === 'function') {
        void clip.writeText(detailText).then(() => {
          copyBtn.textContent = fbText('copied');
          setTimeout(() => { if (!ctx.isClosed()) copyBtn.textContent = fbText('copyError'); }, 1600);
        }, () => {});
      }
    });
    bar.append(toggleBtn, copyBtn);
    content.append(detailPre, bar);
  }

  /** @param {Array<{ label: string, onClick: () => void }>} actions */
  function buildNoticeActions(actions) {
    const actionGroup = document.createElement('span');
    actionGroup.className = 'shell-feedback-actions';
    for (const action of actions) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'shell-feedback-action';
      button.textContent = action.label;
      button.addEventListener('click', action.onClick);
      actionGroup.append(button);
    }
    return actionGroup;
  }

  /**
   * @param {{ title?: string, body: string, detail?: string, tone?: string, holdMs?: number | null, actions?: Array<{ label: string, onClick: () => void }> }} options
   */
  function notice({ title = '', body, detail = '', tone = 'info', holdMs, actions = [] }) {
    const parsed = splitNoticeContent(body, detail);
    if (!parsed.summary) return { close() {} };
    const hold = resolveNoticeHold(holdMs, tone, actions);
    const persistent = hold === 0;
    const node = document.createElement('div');
    node.className = 'shell-feedback-toast';
    node.dataset.tone = tone;
    node.setAttribute('role', tone === 'error' ? 'alert' : 'status');
    const icon = createNoticeIcon(tone);
    if (icon) node.append(icon);
    const content = document.createElement('div');
    content.className = 'shell-feedback-content';
    const text = document.createElement('span');
    text.className = 'shell-feedback-text';
    const hasTitle = Boolean(title && title !== '提示' && title !== 'Notice');
    text.textContent = hasTitle ? `${title}${fbLocale() === 'en' ? ': ' : '：'}${parsed.summary}` : parsed.summary;
    content.append(text);
    /** @type {ReturnType<typeof setTimeout> | undefined} */ let timer;
    let closed = false; let remainingMs = hold + 1000; let timerStartedAt = 0;
    let hovered = false; let focused = false; let expanded = false; let paused = false;
    const entry = { node, close: () => {} };
    const close = () => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      const idx = activeToasts.indexOf(entry);
      if (idx >= 0) activeToasts.splice(idx, 1);
      pruneDisconnectedToasts();
      syncToastEscapeListener();
      node.remove();
    };
    entry.close = close;
    const pauseTimer = () => {
      if (persistent || closed || paused) return;
      paused = true;
      clearTimeout(timer);
      timer = undefined;
      if (timerStartedAt > 0) remainingMs = Math.max(0, remainingMs - (Date.now() - timerStartedAt));
      node.classList.add('shell-feedback-paused');
    };
    const resumeTimer = () => {
      if (persistent || closed || !paused || hovered || focused || expanded) return;
      paused = false;
      node.classList.remove('shell-feedback-paused');
      timerStartedAt = Date.now();
      timer = setTimeout(close, Math.max(1000, remainingMs));
    };
    if (parsed.detail) {
      attachNoticeDetails(content, parsed.detail, {
        node,
        isClosed: () => closed,
        onExpandChange: (on) => { expanded = on; if (on) pauseTimer(); else resumeTimer(); },
      });
    }
    node.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); }
    });
    if (!persistent) {
      node.addEventListener('mouseenter', () => { hovered = true; pauseTimer(); });
      node.addEventListener('mouseleave', () => { hovered = false; resumeTimer(); });
      node.addEventListener('focusin', () => { focused = true; pauseTimer(); });
      node.addEventListener('focusout', (event) => {
        if (event.relatedTarget && node.contains(/** @type {Node} */ (event.relatedTarget))) return;
        focused = false;
        resumeTimer();
      });
    }
    node.append(content);
    if (actions.length) node.append(buildNoticeActions(actions));
    if (persistent || tone === 'error' || actions.length > 0 || Boolean(parsed.detail)) {
      node.append(closeButton(fbText('closeNotice'), close));
    }
    host().append(node);
    activeToasts.push(entry);
    syncToastEscapeListener();
    if (!persistent) {
      node.style.setProperty('--dsh-toast-hold', hold + 'ms');
      node.classList.add('shell-feedback-transient');
      timerStartedAt = Date.now();
      timer = setTimeout(close, remainingMs);
    }
    schedulePlacement();
    return { close };
  }

  // Closing a live progress panel keeps a floating entry to its state and cancel action.
  /**
   * @param {HTMLElement} node
   * @param {{ title?: string, panel?: string | HTMLElement | null }} [options]
   */
  function mountProgress(node, { title, panel = undefined } = {}) {
    const hasExplicitTitle = title !== undefined && title !== null && title !== '';
    const resolveTitle = () => (hasExplicitTitle ? String(title) : fbText('progressTitle'));
    const resolvedPanel = panel === undefined
      ? (node.id === 'home-update'
        ? node.closest('.panel')
        : (node.dataset?.feedbackPanel ? document.getElementById(node.dataset.feedbackPanel) : null))
      : (typeof panel === 'string' ? document.getElementById(panel) : panel);
    const ownerPanel = /** @type {HTMLElement | null} */ (resolvedPanel);
    const wrapper = document.createElement('section');
    wrapper.className = 'shell-feedback-task';
    wrapper.hidden = true;
    node.classList.add('shell-feedback-pane');
    node.setAttribute('role', 'status');
    const summary = document.createElement('button');
    summary.type = 'button';
    summary.className = 'shell-feedback-task-summary';
    summary.hidden = true;
    let shown = false;
    let pending = false;
    let dismissed = false;
    let dismissedAfterCompletion = false;
    /** @type {string | undefined} */
    let explicitLabel;
    const isPanelVisible = () => !ownerPanel || (!ownerPanel.hidden && ownerPanel.classList.contains('is-active'));
    const syncVisibility = () => {
      const visible = shown && !dismissedAfterCompletion && isPanelVisible();
      wrapper.hidden = !visible;
      node.hidden = !visible || dismissed;
      summary.hidden = !visible || !dismissed;
    };
    const dismiss = () => {
      dismissed = true;
      dismissedAfterCompletion = !pending;
      syncVisibility();
      schedulePlacement();
    };
    const close = closeButton(fbText('closeProgress'), dismiss);
    const syncLocale = () => {
      close.setAttribute('aria-label', fbText('closeProgress'));
      if (shown) {
        const currentLabel = explicitLabel !== undefined ? explicitLabel : resolveTitle();
        summary.textContent = fbText('viewPrefix', { label: currentLabel });
      }
    };
    const i18n = fbI18n();
    const unsubLocale = i18n && typeof i18n.subscribe === 'function' ? i18n.subscribe(syncLocale) : null;
    wrapper.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') { event.stopPropagation(); dismiss(); }
    });
    close.classList.add('shell-feedback-pane-close');
    node.append(close);
    summary.addEventListener('click', () => {
      dismissed = false;
      dismissedAfterCompletion = false;
      syncVisibility();
      schedulePlacement();
    });
    wrapper.append(node, summary);
    host().append(wrapper);
    observeMutation(wrapper, { attributes: true, attributeFilter: ['hidden'] });
    observeMutation(node, { attributes: true, attributeFilter: ['hidden'] });
    observeMutation(summary, { attributes: true, attributeFilter: ['hidden'] });
    let panelObserver = null;
    if (ownerPanel && typeof MutationObserver === 'function') {
      observeMutation(ownerPanel, { attributes: true, attributeFilter: ['hidden', 'class'] });
      panelObserver = new MutationObserver(() => {
        syncVisibility();
        schedulePlacement();
      });
      panelObserver.observe(ownerPanel, { attributes: true, attributeFilter: ['hidden', 'class'] });
    }
    return {
      /** @param {{ reset?: boolean, active?: boolean, label?: string }} [showOpts] */
      show({ reset = false, active = true, label } = {}) {
        shown = true;
        pending = active;
        explicitLabel = label;
        node.setAttribute('aria-busy', active ? 'true' : 'false');
        if (reset) {
          dismissed = false;
          dismissedAfterCompletion = false;
        }
        const currentLabel = label !== undefined ? label : resolveTitle();
        summary.textContent = fbText('viewPrefix', { label: currentLabel });
        summary.setAttribute('aria-busy', active ? 'true' : 'false');
        syncVisibility();
        schedulePlacement();
      },
      hide() {
        shown = false;
        syncVisibility();
        schedulePlacement();
      },
      sync: syncVisibility,
      dispose() {
        unsubLocale?.();
        panelObserver?.disconnect();
        wrapper.remove();
        schedulePlacement();
      },
    };
  }

  // A pending action reports on the button that started it: the caption keeps
  // its place but turns transparent, and a spinner and short label are drawn
  // over the whole button, so neither the button nor its neighbours move.
  function setButtonLabel(button, label, busy) {
    button.querySelector(':scope > .shell-button-overlay')?.remove();
    const overlay = document.createElement('span');
    overlay.className = 'shell-button-overlay';
    const text = document.createElement('span');
    text.className = 'shell-button-label';
    const track = document.createElement('span');
    track.className = 'shell-button-label-text';
    text.append(track);
    if (busy) {
      const spinner = document.createElement('span');
      spinner.className = 'shell-button-spinner';
      spinner.setAttribute('aria-hidden', 'true');
      overlay.append(spinner);
    }
    overlay.append(text);
    button.append(overlay);
    const measure = () => {
      const distance = Math.max(0, track.scrollWidth - text.clientWidth);
      text.style.setProperty('--shell-button-scroll-distance', `${-distance}px`);
      text.style.setProperty('--shell-button-scroll-duration', `${Math.max(3600, distance / 24 * 2000 + 1600)}ms`);
      text.classList.toggle('is-scrolling', text.clientWidth > 0 && distance > 1);
    };
    const update = value => {
      if (track.textContent !== value) track.textContent = value;
      measure();
    };
    update(label);
    // Hidden component controls are measured again when their tab is shown.
    const observer = new ResizeObserver(measure);
    observer.observe(text);
    button.dataset.buttonLabel = busy ? 'busy' : 'done';
    const restore = () => {
      observer.disconnect();
      overlay.remove();
      if (!button.querySelector(':scope > .shell-button-overlay')) delete button.dataset.buttonLabel;
    };
    // Keep the text node and its animation alive across progress updates.
    restore.update = update;
    return restore;
  }

  function buttonBusy(button, label) {
    return setButtonLabel(button, label, true);
  }

  // A finished action that needs no follow-up says so on its own button.
  function buttonDone(button, label, holdMs = 1800) {
    const restore = setButtonLabel(button, label, false);
    const timer = setTimeout(restore, holdMs);
    return () => { clearTimeout(timer); restore(); };
  }

  window.shellFeedback = { notice, mountProgress, buttonBusy, buttonDone, announce };
})();
