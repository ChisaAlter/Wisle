(function () {
  'use strict';

  /**
   * @typedef {'tool-approval' | 'permission-approval' | 'plan-review'} ApprovalKind
   * @typedef {'allow-once' | 'allow-always' | 'reject' | 'request-changes'} ApprovalAction
   * @typedef {{ scheme?: string, minimalMode?: boolean }} ThemePayload
   * @typedef {{
   *   eventId: string,
   *   kind: ApprovalKind,
   *   sessionId: string,
   *   sessionTitle: string | null,
   *   title: string,
   *   description: string | null,
   *   toolName: string | null,
   *   commandPreview: string | null,
   *   planSummary: string | null,
   *   subject: { name: string, icon?: string } | null,
   *   requester: { sessionId: string, label: string } | null,
   *   approveLabel: string | null,
   *   capabilities: { allowOnce: boolean, allowAlways: boolean, reject: boolean, requestChanges: boolean },
   *   busyAction: ApprovalAction | null,
   * }} ProjectedItem
   * @typedef {{
   *   visible: boolean,
   *   locale: 'zh' | 'en',
   *   theme?: ThemePayload,
   *   total: number,
   *   selectedIndex: number,
   *   activeItem: ProjectedItem | null,
   *   items: { eventId: string, kind: ApprovalKind }[],
   *   error: { eventId: string, message: string, at: number } | null,
   * }} PopupSnapshot
   * @typedef {{
   *   getState: () => Promise<PopupSnapshot>,
   *   decide: (eventId: string, action: ApprovalAction) => Promise<{ ok?: boolean, error?: string }>,
   *   select: (eventId: string) => void,
   *   openSession: (sessionId: string) => Promise<unknown>,
   *   dismiss: () => void,
   *   onState: (listener: (view: PopupSnapshot) => void) => () => void,
   *   onTheme: (listener: (theme: ThemePayload) => void) => () => void,
   * }} ApprovalPopupBridge
   */

  const rawBridge = /** @type {ApprovalPopupBridge | undefined} */ (
    /** @type {any} */ (window).dshApprovalPopup
  );
  if (!rawBridge) return;
  /** @type {ApprovalPopupBridge} */
  const bridge = rawBridge;

  const COPY = {
    zh: {
      'tool-approval': '工具审批',
      'permission-approval': '权限审批',
      'plan-review': '计划审阅',
      viewSession: '查看会话',
      dismiss: '暂时收起',
      prev: '上一项',
      next: '下一项',
      reject: '拒绝',
      allowOnce: '允许一次',
      allowAlways: '始终允许',
      approvePlan: '批准执行',
      requestChanges: '修改建议',
      busy: '处理中…',
      untitledSession: '当前会话',
      delegatedBy: (/** @type {string} */ label) => `由 ${label} 委托`,
      actionFailed: '操作失败，请重试',
    },
    en: {
      'tool-approval': 'Tool approval',
      'permission-approval': 'Permission approval',
      'plan-review': 'Plan review',
      viewSession: 'View session',
      dismiss: 'Dismiss for now',
      prev: 'Previous',
      next: 'Next',
      reject: 'Reject',
      allowOnce: 'Allow once',
      allowAlways: 'Always allow',
      approvePlan: 'Approve',
      requestChanges: 'Request changes',
      busy: 'Working…',
      untitledSession: 'Current session',
      delegatedBy: (/** @type {string} */ label) => `Delegated by ${label}`,
      actionFailed: 'Action failed. Please try again.',
    },
  };

  const els = {
    card: document.getElementById('card'),
    kindLabel: document.getElementById('kind-label'),
    pager: document.getElementById('pager'),
    pagerCount: document.getElementById('pager-count'),
    prevBtn: /** @type {HTMLButtonElement | null} */ (document.getElementById('prev-btn')),
    nextBtn: /** @type {HTMLButtonElement | null} */ (document.getElementById('next-btn')),
    dismissBtn: /** @type {HTMLButtonElement | null} */ (document.getElementById('dismiss-btn')),
    body: document.getElementById('body'),
    metaRow: document.getElementById('meta-row'),
    sessionName: document.getElementById('session-name'),
    requesterTag: document.getElementById('requester-tag'),
    subjectRow: document.getElementById('subject-row'),
    subjectIcon: /** @type {HTMLImageElement | null} */ (document.getElementById('subject-icon')),
    subjectName: document.getElementById('subject-name'),
    title: document.getElementById('card-title'),
    description: document.getElementById('card-description'),
    preview: document.getElementById('card-preview'),
    openSessionBtn: /** @type {HTMLButtonElement | null} */ (document.getElementById('open-session-btn')),
    actions: document.getElementById('actions'),
    toast: document.getElementById('toast'),
    toastText: document.getElementById('toast-text'),
  };

  /** @type {PopupSnapshot | null} */
  let currentView = null;
  let lastErrorAt = 0;
  let lastAnnouncedEventId = '';
  let lastAnnouncedPager = '';
  let wasVisible = false;
  const announcerApi = /** @type {{ whaleLiveAnnouncer?: { createLiveAnnouncer?: (opts?: Record<string, unknown>) => { announce: (msg: string, opts?: Record<string, unknown>) => boolean } } }} */ (
    /** @type {unknown} */ (window)
  ).whaleLiveAnnouncer;
  const announcer = announcerApi && typeof announcerApi.createLiveAnnouncer === 'function'
    ? announcerApi.createLiveAnnouncer({ doc: document })
    : null;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let toastTimer = null;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let toastHideTimer = null;
  /** @type {Map<string, number>} */
  const lockedWidths = new Map();

  /** @param {ThemePayload | undefined} theme */
  function applyTheme(theme) {
    if (!theme) return;
    if (typeof theme.scheme === 'string') {
      const isDark = theme.scheme === 'dark';
      document.documentElement.toggleAttribute('data-ds-dark-theme', isDark);
      document.documentElement.style.colorScheme = isDark ? 'dark' : 'light';
    }
    const applyShellTheme = /** @type {{ applyShellTheme?: (theme: unknown) => void }} */ (/** @type {unknown} */ (window)).applyShellTheme;
    if (typeof applyShellTheme === 'function' && typeof theme.scheme === 'string') {
      applyShellTheme(theme);
    }
    if (typeof theme.minimalMode === 'boolean') {
      document.documentElement.toggleAttribute('data-dsh-minimal', theme.minimalMode);
    }
  }

  /** @param {string} message */
  function showToast(message) {
    const toast = els.toast;
    if (!toast || !message) return;
    if (toastTimer !== null) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }
    if (toastHideTimer !== null) {
      clearTimeout(toastHideTimer);
      toastHideTimer = null;
    }
    (els.toastText || toast).textContent = message;
    toast.hidden = false;
    requestAnimationFrame(() => {
      toast.setAttribute('data-visible', 'true');
    });
    toastTimer = setTimeout(() => {
      toastTimer = null;
      toast.removeAttribute('data-visible');
      toastHideTimer = setTimeout(() => {
        toastHideTimer = null;
        if (!toast.hasAttribute('data-visible')) toast.hidden = true;
      }, 200);
    }, 4000);
  }

  /**
   * @typedef {{ action: ApprovalAction, label: string, variant: 'primary' | 'outline' | 'danger', shortcut: string | null }} ActionSpec
   * @typedef {HTMLButtonElement & {
   *   _actionCtx?: { eventId: string, action: ApprovalAction },
   *   _copy?: typeof COPY.zh,
   *   _labelEl?: HTMLSpanElement,
   *   _kbdEl?: HTMLElement,
   * }} ActionButton
   */

  /**
   * @param {ProjectedItem} item
   * @param {typeof COPY.zh} copy
   * @returns {ActionSpec[]}
   */
  function buildActionSpecs(item, copy) {
    /** @type {ActionSpec[]} */
    const specs = [];
    const caps = item.capabilities;
    if (caps.reject) {
      specs.push({ action: 'reject', label: copy.reject, variant: 'danger', shortcut: 'R' });
    }
    if (caps.requestChanges) {
      specs.push({ action: 'request-changes', label: copy.requestChanges, variant: 'outline', shortcut: null });
    }
    if (caps.allowOnce) {
      const label = item.kind === 'plan-review'
        ? copy.approvePlan
        : (item.approveLabel || copy.allowOnce);
      specs.push({
        action: 'allow-once',
        label,
        variant: caps.allowAlways ? 'outline' : 'primary',
        shortcut: '↵',
      });
    }
    if (caps.allowAlways) {
      specs.push({ action: 'allow-always', label: copy.allowAlways, variant: 'primary', shortcut: '⇧↵' });
    }
    return specs;
  }

  /**
   * @param {ProjectedItem} item
   * @param {ApprovalAction} action
   * @returns {boolean}
   */
  function isActionAllowed(item, action) {
    const caps = item.capabilities;
    if (action === 'allow-once') return Boolean(caps.allowOnce);
    if (action === 'allow-always') return Boolean(caps.allowAlways);
    if (action === 'reject') return Boolean(caps.reject);
    if (action === 'request-changes') return Boolean(caps.requestChanges);
    return false;
  }

  /**
   * @param {string} key
   * @returns {ActionButton | null}
   */
  function findActionButton(key) {
    const container = els.actions;
    if (!container) return null;
    const children = /** @type {ActionButton[]} */ ([...container.children]);
    return children.find((child) => child.dataset?.actionKey === key) || null;
  }

  /**
   * @param {ApprovalAction} action
   * @param {ActionButton | null} [sourceBtn]
   * @returns {boolean}
   */
  function triggerAction(action, sourceBtn = null) {
    const item = currentView?.activeItem;
    if (!item || item.busyAction !== null) return false;
    if (sourceBtn?._actionCtx && sourceBtn._actionCtx.eventId !== item.eventId) return false;
    if (!isActionAllowed(item, action)) return false;

    const key = `${item.eventId}:${action}`;
    const btn = sourceBtn || findActionButton(key);
    if (btn) {
      lockedWidths.set(key, Math.ceil(btn.getBoundingClientRect().width));
    }
    const locale = currentView?.locale === 'en' ? 'en' : 'zh';
    const activeCopy = btn?._copy || COPY[locale];
    void bridge.decide(item.eventId, action).then((result) => {
      if (result && result.ok === false && result.error) {
        showToast(result.error);
      }
    }).catch(() => {
      showToast(activeCopy.actionFailed);
    });
    return true;
  }

  /**
   * @param {ActionButton} btn
   * @param {ProjectedItem} item
   * @param {ActionSpec} spec
   * @param {typeof COPY.zh} copy
   * @param {boolean} isBusy
   */
  function updateActionButton(btn, item, spec, copy, isBusy) {
    btn.className = spec.variant === 'primary'
      ? 'action-btn action-btn-primary'
      : spec.variant === 'danger'
        ? 'action-btn action-btn-outline action-btn-danger'
        : 'action-btn action-btn-outline';
    const key = `${item.eventId}:${spec.action}`;
    const activeBusy = item.busyAction === spec.action;
    const label = activeBusy ? copy.busy : spec.label;
    if (!btn._labelEl) {
      const labelEl = document.createElement('span');
      labelEl.className = 'action-label';
      btn.appendChild(labelEl);
      btn._labelEl = labelEl;
    }
    if (btn._labelEl.textContent !== label) btn._labelEl.textContent = label;
    if (spec.shortcut) {
      if (!btn._kbdEl) {
        const kbdEl = document.createElement('kbd');
        kbdEl.className = 'action-kbd';
        kbdEl.setAttribute('aria-hidden', 'true');
        btn.appendChild(kbdEl);
        btn._kbdEl = kbdEl;
      }
      if (btn._kbdEl.textContent !== spec.shortcut) btn._kbdEl.textContent = spec.shortcut;
      btn._kbdEl.hidden = isBusy;
    } else if (btn._kbdEl) {
      btn._kbdEl.hidden = true;
    }
    btn.disabled = isBusy;
    btn.setAttribute('aria-label', spec.label);
    btn.dataset.action = spec.action;
    btn.dataset.actionKey = key;
    btn._actionCtx = { eventId: item.eventId, action: spec.action };
    btn._copy = copy;
    if (activeBusy) {
      btn.setAttribute('aria-busy', 'true');
      const locked = lockedWidths.get(key);
      btn.style.minWidth = locked ? `${locked}px` : '';
    } else {
      btn.removeAttribute('aria-busy');
      btn.style.minWidth = '';
    }
  }

  /**
   * @param {ProjectedItem} item
   * @param {typeof COPY.zh} copy
   */
  function renderActions(item, copy) {
    const container = els.actions;
    if (!container) return;
    const specs = buildActionSpecs(item, copy);
    const isBusy = item.busyAction !== null;
    const existing = /** @type {ActionButton[]} */ ([...container.children]);
    const sameShape = existing.length === specs.length
      && specs.every((spec, idx) => existing[idx]?.dataset?.actionKey === `${item.eventId}:${spec.action}`);
    if (sameShape) {
      specs.forEach((spec, idx) => updateActionButton(existing[idx], item, spec, copy, isBusy));
      return;
    }
    const replace = () => {
      const fragment = document.createDocumentFragment();
      for (const spec of specs) {
        const btn = /** @type {ActionButton} */ (document.createElement('button'));
        btn.type = 'button';
        updateActionButton(btn, item, spec, copy, isBusy);
        btn.addEventListener('click', () => {
          const ctx = btn._actionCtx;
          if (!ctx) return;
          triggerAction(ctx.action, btn);
        });
        fragment.appendChild(btn);
      }
      container.replaceChildren(fragment);
    };
    const preserveFocus = (/** @type {any} */ (window)).whaleFocus?.preserveFocus;
    if (typeof preserveFocus === 'function') {
      preserveFocus(container, replace, {
        getKey: (/** @type {Element} */ el) => /** @type {any} */ (el).dataset?.action || el.getAttribute?.('data-action') || null,
        fallback: () => els.card,
      });
    } else {
      replace();
    }
  }

  const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i;

  /**
   * @param {unknown} raw
   * @param {unknown} harnessOrigin
   * @returns {string | null}
   */
  function sanitizeSubjectIcon(raw, harnessOrigin) {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (SAFE_DATA_IMAGE_RE.test(trimmed)) return trimmed;
    if (typeof harnessOrigin !== 'string' || !harnessOrigin.trim()) return null;
    try {
      const iconUrl = new URL(trimmed);
      const originUrl = new URL(harnessOrigin);
      if (iconUrl.protocol !== 'http:' && iconUrl.protocol !== 'https:') return null;
      return iconUrl.origin === originUrl.origin ? iconUrl.href : null;
    } catch {
      return null;
    }
  }

  /**
   * @param {ProjectedItem} item
   * @param {typeof COPY.zh} copy
   * @param {string} [harnessOrigin]
   */
  function renderItemBody(item, copy, harnessOrigin) {
    if (els.metaRow && els.sessionName && els.requesterTag) {
      els.metaRow.hidden = false;
      els.sessionName.textContent = item.sessionTitle || copy.untitledSession;
      if (item.requester) {
        els.requesterTag.textContent = copy.delegatedBy(item.requester.label);
        els.requesterTag.hidden = false;
      } else {
        els.requesterTag.hidden = true;
      }
    }

    if (els.subjectRow && els.subjectIcon && els.subjectName) {
      if (item.subject) {
        els.subjectRow.hidden = false;
        els.subjectName.textContent = item.subject.name;
        const safeIcon = sanitizeSubjectIcon(item.subject.icon, harnessOrigin);
        if (safeIcon) {
          els.subjectIcon.src = safeIcon;
          els.subjectIcon.hidden = false;
        } else {
          els.subjectIcon.removeAttribute('src');
          els.subjectIcon.hidden = true;
        }
      } else {
        els.subjectRow.hidden = true;
      }
    }

    if (els.title) els.title.textContent = item.title;
    if (els.description) {
      const hasDesc = Boolean(item.description);
      els.description.hidden = !hasDesc;
      els.description.textContent = item.description || '';
    }
    if (els.preview) {
      const previewText = item.commandPreview || item.planSummary || '';
      els.preview.hidden = !previewText;
      els.preview.textContent = previewText;
    }
  }

  /** @param {readonly { eventId: string }[]} items */
  function pruneLockedWidths(items) {
    const activeIds = new Set(items.map((entry) => entry.eventId));
    for (const key of lockedWidths.keys()) {
      const eventId = key.slice(0, key.lastIndexOf(':'));
      if (!activeIds.has(eventId)) lockedWidths.delete(key);
    }
  }

  function resetAnnouncementState() {
    wasVisible = false;
    lastAnnouncedEventId = '';
    lastAnnouncedPager = '';
  }

  /**
   * @param {PopupSnapshot} view
   * @param {ProjectedItem} item
   * @param {string} kindText
   * @param {string} pagerText
   */
  function announceActiveItem(view, item, kindText, pagerText) {
    if (!view.visible) {
      resetAnnouncementState();
      return;
    }
    const itemChanged = !wasVisible || item.eventId !== lastAnnouncedEventId;
    const pagerChanged = pagerText !== lastAnnouncedPager;
    if (announcer && (itemChanged || pagerChanged)) {
      const parts = [kindText, item.title];
      if (pagerText) parts.push(pagerText);
      announcer.announce(parts.filter(Boolean).join(' · '), {
        politeness: itemChanged ? 'assertive' : 'polite',
        dedupeKey: `${item.eventId}:${pagerText}`,
      });
    }
    wasVisible = true;
    lastAnnouncedEventId = item.eventId;
    lastAnnouncedPager = pagerText;
  }

  /**
   * @param {typeof COPY.zh} copy
   */
  function syncChromeLabels(copy) {
    if (els.dismissBtn) {
      els.dismissBtn.title = `${copy.dismiss} (Esc)`;
      els.dismissBtn.setAttribute('aria-label', copy.dismiss);
    }
    if (els.prevBtn) {
      els.prevBtn.title = `${copy.prev} (←)`;
      els.prevBtn.setAttribute('aria-label', copy.prev);
    }
    if (els.nextBtn) {
      els.nextBtn.title = `${copy.next} (→)`;
      els.nextBtn.setAttribute('aria-label', copy.next);
    }
    if (els.openSessionBtn) {
      els.openSessionBtn.textContent = copy.viewSession;
    }
  }

  /** @param {PopupSnapshot} view */
  function syncPager(view) {
    if (!els.pager || !els.pagerCount || !els.prevBtn || !els.nextBtn) return;
    const multi = view.total > 1;
    els.pager.hidden = !multi;
    if (multi) {
      els.pagerCount.textContent = `${view.selectedIndex + 1} / ${view.total}`;
      els.prevBtn.disabled = view.selectedIndex <= 0;
      els.nextBtn.disabled = view.selectedIndex >= view.total - 1;
    }
  }

  /** @param {PopupSnapshot} view */
  function render(view) {
    const previousEventId = currentView?.activeItem?.eventId;
    currentView = view;
    applyTheme(view.theme);
    const locale = view.locale === 'en' ? 'en' : 'zh';
    document.documentElement.lang = locale;
    const copy = COPY[locale];

    const prevState = els.card?.getAttribute('data-state') || 'closed';
    const nextState = view.visible && view.activeItem ? 'open' : 'closed';
    if (els.card) els.card.setAttribute('data-state', nextState);
    syncChromeLabels(copy);
    pruneLockedWidths(view.items);

    const item = view.activeItem;
    if (!item) {
      resetAnnouncementState();
      return;
    }

    const kindText = copy[item.kind] || copy['tool-approval'];
    if (els.kindLabel) els.kindLabel.textContent = kindText;
    const pagerText = view.total > 1 ? `${view.selectedIndex + 1} / ${view.total}` : '';
    syncPager(view);
    renderItemBody(item, copy, /** @type {any} */ (view).harnessOrigin);
    if (els.body && item.eventId !== previousEventId) els.body.scrollTop = 0;
    renderActions(item, copy);
    announceActiveItem(view, item, kindText, pagerText);

    if (prevState !== 'open' && nextState === 'open' && els.card) {
      els.card.focus({ preventScroll: true });
    }

    if (view.error && view.error.at > lastErrorAt) {
      lastErrorAt = view.error.at;
      showToast(view.error.message);
    }
  }

  /** @param {number} delta */
  function stepSelection(delta) {
    if (!currentView || currentView.items.length <= 1) return;
    const targetIndex = currentView.selectedIndex + delta;
    if (targetIndex < 0 || targetIndex >= currentView.items.length) return;
    bridge.select(currentView.items[targetIndex].eventId);
  }

  els.prevBtn?.addEventListener('click', () => stepSelection(-1));
  els.nextBtn?.addEventListener('click', () => stepSelection(1));
  els.dismissBtn?.addEventListener('click', () => bridge.dismiss());
  els.openSessionBtn?.addEventListener('click', () => {
    const sessionId = currentView?.activeItem?.sessionId;
    if (!sessionId) return;
    void bridge.openSession(sessionId).catch(() => {
      const copy = COPY[currentView?.locale === 'en' ? 'en' : 'zh'];
      showToast(copy.actionFailed);
    });
  });

  let isComposing = false;
  let compositionEnded = false;

  window.addEventListener('compositionstart', () => {
    isComposing = true;
  }, true);
  window.addEventListener('compositionend', () => {
    isComposing = false;
    compositionEnded = true;
  }, true);
  window.addEventListener('keyup', () => {
    compositionEnded = false;
  }, true);

  /**
   * @param {EventTarget | null} target
   * @param {string} selector
   * @returns {boolean}
   */
  function matchesTarget(target, selector) {
    if (!target || typeof (/** @type {any} */ (target)).closest !== 'function') return false;
    return /** @type {Element} */ (target).closest(selector) !== null;
  }

  /**
   * @param {EventTarget | null} target
   * @returns {boolean}
   */
  function isEditableTarget(target) {
    if (!target) return false;
    if (/** @type {any} */ (target).isContentEditable) return true;
    return matchesTarget(target, 'input, textarea, select, [contenteditable="true"], [contenteditable=""]');
  }

  /**
   * @param {KeyboardEvent} event
   * @returns {boolean}
   */
  function shouldIgnoreKeydown(event) {
    if (event.defaultPrevented) return true;
    if (event.ctrlKey || event.metaKey || event.altKey) return true;
    if (event.repeat || isComposing || compositionEnded || event.isComposing || event.keyCode === 229) return true;
    return isEditableTarget(event.target || document.activeElement);
  }

  /**
   * @param {KeyboardEvent} event
   * @returns {boolean}
   */
  function handlePagingKey(event) {
    if (event.shiftKey) return false;
    const delta = event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : 0;
    if (delta === 0) return false;
    if (currentView && currentView.items.length > 1) {
      event.preventDefault();
      stepSelection(delta);
    }
    return true;
  }

  /**
   * @param {KeyboardEvent} event
   * @param {EventTarget | null} target
   */
  function handleDecisionKey(event, target) {
    if (event.key === 'Enter') {
      if (matchesTarget(target, 'button, a[href], [role="button"]')) return;
      const action = event.shiftKey ? 'allow-always' : 'allow-once';
      if (triggerAction(action)) event.preventDefault();
      return;
    }
    const isRejectKey = (event.key === 'Backspace' && !event.shiftKey)
      || event.key === 'r'
      || event.key === 'R';
    if (isRejectKey && triggerAction('reject')) {
      event.preventDefault();
    }
  }

  window.addEventListener('keydown', (event) => {
    if (shouldIgnoreKeydown(event)) return;

    if (event.key === 'Escape' && !event.shiftKey) {
      event.preventDefault();
      bridge.dismiss();
      return;
    }

    if (!currentView || !currentView.visible || !currentView.activeItem) return;
    if (handlePagingKey(event)) return;
    handleDecisionKey(event, event.target || document.activeElement);
  });

  bridge.onState(render);
  bridge.onTheme(applyTheme);
  void bridge.getState().then(render).catch(() => {
    // Window teardown can cancel the initial IPC fetch; push events stay authoritative.
  });
})();
