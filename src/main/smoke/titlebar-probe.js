'use strict';

/**
 * Shared titlebar & Scheme 2A overflow-menu probe helpers for Electron smoke / QA runs.
 * Supports both Classic (`#dshd-shell-titlebar-trailing`) and Desktop Tabs Scheme 2A
 * (`[data-desktop-trailing-bar]` + `[data-desktop-header-overflow-menu="true"]`), and
 * cleanly round-trips through the top-left shell mode toggle when a fresh launch lands
 * on the orphan-free Desktop Tabs Hero blank screen.
 */

const { titlebarMenuLooksOpen } = require('./titlebar-menu');

const SMOKE_SURFACES = 'right sidebar|right panel|surfaces|inspector|\\u53f3\\u4fa7\\u8fb9\\u680f|\\u53f3\\u4fa7\\u680f|\\u53f3\\u4fa7\\u68c0\\u67e5\\u5668|\\u68c0\\u67e5\\u5668';
const SMOKE_BRANCH = 'switch branch|\\u5207\\u6362\\u5206\\u652f';
const SMOKE_GIT = 'git actions|git \\u64cd\\u4f5c';
const SMOKE_TERMINAL = 'terminal|\\u7ec8\\u7aef';
const BLANK_SESSION_TITLE_PATTERN = '^(?:\\u65b0\\u4f1a\\u8bdd|\\u65b0\\u5bf9\\u8bdd|new session|new conversation)\\b';

/** @param {number} ms */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Poll a probe until it returns a truthy value or times out.
 * @param {() => Promise<any>} probe
 * @param {number} timeoutMs
 * @returns {Promise<any>}
 */
async function waitUntil(probe, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value) {
      return value;
    }
    await sleep(200);
  }
  return null;
}

/**
 * Build the inline DOM matcher script shared by rect, click and snapshot probes.
 * Excludes hidden elements (such as suppressed duplicate PanelToggles inside Scheme 2A's
 * overflow stack) so probes always target real, user-clickable controls.
 * @param {string} pattern
 * @returns {string}
 */
function buildFindTitlebarButtonExpr(pattern) {
  return `(() => {
    const match = new RegExp(${JSON.stringify(pattern)}, 'i');
    const visible = (el) => {
      if (!el) return false;
      const box = el.getBoundingClientRect();
      if (box.width < 1 || box.height < 1) return false;
      const st = getComputedStyle(el);
      return st.display !== 'none' && st.visibility !== 'hidden';
    };
    const labelOf = (el) => (el.getAttribute('aria-label') || el.textContent || '').trim();
    const isSurfaces = match.test('right sidebar') || match.test('right panel') || match.test('inspector');
    const isTerminal = match.test('terminal');
    const classic = document.querySelector('#dshd-shell-titlebar-trailing');
    const tools = document.querySelector('[data-workspace-tools="inline"]');
    if (tools) {
      const hit = Array.from(tools.querySelectorAll('button')).find(el => visible(el) && match.test(labelOf(el)));
      if (hit) return hit;
    }
    if (classic) {
      const buttons = Array.from(classic.querySelectorAll('button')).filter(visible);
      const hit = buttons.find((el) => match.test(labelOf(el)))
        || (isSurfaces ? classic.querySelector('[data-panel-layout-controls] button:nth-of-type(2)') : null);
      if (hit) return hit;
    }
    const rightbarBtn = document.querySelector('[data-desktop-header-rightbar-btn="true"]');
    if (isSurfaces && visible(rightbarBtn)) return rightbarBtn;
    const menu = document.querySelector('[data-desktop-header-overflow-menu="true"]');
    if (menu) {
      if (isTerminal) {
        const cmd = menu.querySelector('[data-desktop-command="terminal"]');
        if (visible(cmd)) return cmd;
      }
      if (isSurfaces) {
        const cmd = menu.querySelector('[data-desktop-command="inspector"]');
        if (visible(cmd)) return cmd;
      }
      const menuButtons = Array.from(menu.querySelectorAll('button, [role="menuitem"]')).filter(visible);
      const hit = menuButtons.find((el) => match.test(labelOf(el)));
      if (hit) return hit;
    }
    const trailingBar = document.querySelector('[data-desktop-trailing-bar]');
    if (trailingBar) {
      const barButtons = Array.from(trailingBar.querySelectorAll('button')).filter(visible);
      const hit = barButtons.find((el) => match.test(labelOf(el)));
      if (hit) return hit;
    }
    return null;
  })()`;
}

/**
 * Open or close Scheme 2A's overflow command menu when active-session controls are present.
 * Returns true immediately in Classic mode (no overflow wrapper needed).
 * @param {any} wc
 * @param {boolean} [wantOpen]
 * @returns {Promise<boolean>}
 */
async function ensureDesktopOverflowMenu(wc, wantOpen = true) {
  const state = await wc.executeJavaScript(`(() => {
    const btn = document.querySelector('[data-desktop-header-overflow-btn="true"]');
    if (!btn && (document.querySelector('#dshd-shell-titlebar-trailing') || document.querySelector('[data-desktop-trailing-bar]'))) {
      return { mode: 'inline' };
    }
    const menu = document.querySelector('[data-desktop-header-overflow-menu="true"]');
    return { mode: btn ? 'tabs-active' : 'tabs-blank', open: Boolean(menu) };
  })()`);
  if (!state || state.mode === 'inline') return true;
  if (state.mode !== 'tabs-active') return false;
  if (state.open === wantOpen) return true;
  await wc.executeJavaScript(`(() => {
    const btn = document.querySelector('[data-desktop-header-overflow-btn="true"]');
    if (btn instanceof HTMLElement && !btn.disabled) btn.click();
    return Boolean(btn);
  })()`);
  const settled = await waitUntil(() => wc.executeJavaScript(`(() => (
    Boolean(document.querySelector('[data-desktop-header-overflow-menu="true"]')) === ${JSON.stringify(wantOpen)}
  ))()`), 3_000);
  return Boolean(settled);
}

/**
 * Toggle between Desktop Tabs and Classic shell modes via the sidebar dock mode button.
 * @param {any} wc
 * @param {'classic' | 'tabs'} targetMode
 * @returns {Promise<{ changed: boolean, ok: boolean }>}
 */
async function setShellLayoutMode(wc, targetMode) {
  const wantTabs = targetMode === 'tabs';
  const before = await wc.executeJavaScript(`(() => {
    const frame = document.querySelector('[data-dsh-frame]');
    const hasTabs = Boolean(frame && frame.hasAttribute('data-desktop-tabs'));
    const toggle = document.querySelector('[data-dsh-shell-mode-toggle="true"]');
    return { hasTabs, hasToggle: Boolean(toggle && !toggle.disabled) };
  })()`);
  if (!before) return { changed: false, ok: false };
  if (before.hasTabs === wantTabs) return { changed: false, ok: true };
  if (!before.hasToggle) return { changed: false, ok: false };
  await wc.executeJavaScript(`(() => {
    const toggle = document.querySelector('[data-dsh-shell-mode-toggle="true"]');
    if (toggle instanceof HTMLElement && !toggle.disabled) toggle.click();
    return Boolean(toggle);
  })()`);
  const switched = await waitUntil(() => wc.executeJavaScript(`(() => {
    const frame = document.querySelector('[data-dsh-frame]');
    if (!frame) return false;
    const isTabs = frame.hasAttribute('data-desktop-tabs');
    if (isTabs !== ${JSON.stringify(wantTabs)}) return false;
    if (${JSON.stringify(!wantTabs)}) {
      const bar = document.querySelector('#dshd-shell-titlebar-trailing');
      return Boolean(bar && bar.querySelectorAll('button').length > 0);
    }
    return Boolean(document.querySelector('[data-desktop-topbar]'));
  })()`), 5_000);
  return { changed: true, ok: Boolean(switched) };
}

/**
 * Read visible titlebar button labels from Classic or Scheme 2A (active session).
 * @param {any} wc
 * @returns {Promise<{ mode: string, hasTitlebar: boolean, buttons: string[], orphanInHero: boolean }>}
 */
async function readVisibleTitlebarButtons(wc) {
  return wc.executeJavaScript(`(() => {
    const visible = (el) => {
      if (!el) return false;
      const box = el.getBoundingClientRect();
      if (box.width < 1 || box.height < 1) return false;
      const st = getComputedStyle(el);
      return st.display !== 'none' && st.visibility !== 'hidden';
    };
    const labelOf = (el) => (el.getAttribute('aria-label') || el.textContent || '').trim();
    const classic = document.querySelector('#dshd-shell-titlebar-trailing');
    if (classic) {
      const tools = document.querySelector('[data-workspace-tools="inline"]');
      const buttons = [tools, classic].filter(Boolean).flatMap(root => Array.from(root.querySelectorAll('button')))
        .filter(visible).map(labelOf).filter(Boolean);
      return { mode: 'classic', hasTitlebar: true, buttons, orphanInHero: false };
    }
    const overflowBtn = document.querySelector('[data-desktop-header-overflow-btn="true"]');
    const rightbarBtn = document.querySelector('[data-desktop-header-rightbar-btn="true"]');
    const menu = document.querySelector('[data-desktop-header-overflow-menu="true"]');
    const trailingBar = document.querySelector('[data-desktop-trailing-bar]');
    if (visible(trailingBar) || visible(overflowBtn) || visible(rightbarBtn)) {
      const roots = [trailingBar, menu].filter(Boolean);
      const seen = new Set();
      const buttons = [];
      for (const root of roots) {
        for (const el of Array.from(root.querySelectorAll('button, [role="menuitem"]'))) {
          if (!visible(el)) continue;
          const label = labelOf(el);
          if (label && !seen.has(label)) {
            seen.add(label);
            buttons.push(label);
          }
        }
      }
      return { mode: 'desktop-tabs-active', hasTitlebar: true, buttons, orphanInHero: false };
    }
    const frame = document.querySelector('[data-dsh-frame]');
    const isDesktopTabs = Boolean(frame && frame.hasAttribute('data-desktop-tabs'));
    const hasTopbar = Boolean(document.querySelector('[data-desktop-topbar]'));
    const hasToggle = visible(document.querySelector('[data-dsh-shell-mode-toggle="true"]'));
    return {
      mode: isDesktopTabs && hasTopbar && hasToggle ? 'desktop-tabs-hero' : 'missing',
      hasTitlebar: false,
      buttons: [],
      orphanInHero: Boolean(overflowBtn || rightbarBtn),
    };
  })()`);
}

/**
 * Inspect the live titlebar inventory across Classic, Scheme 2A active session,
 * and orphan-free Scheme 2A Hero blank launches.
 * @param {any} wc
 * @returns {Promise<{ hasTitlebar: boolean, titlebarButtons: string[], titlebarMode: string, switchedFromDesktopHero: boolean }>}
 */
async function inspectSmokeTitlebar(wc) {
  const initial = await readVisibleTitlebarButtons(wc);
  if (initial.mode === 'classic') {
    return {
      hasTitlebar: initial.hasTitlebar,
      titlebarButtons: initial.buttons,
      titlebarMode: 'classic',
      switchedFromDesktopHero: false,
    };
  }
  if (initial.mode === 'desktop-tabs-active') {
    await ensureDesktopOverflowMenu(wc, true);
    const expanded = await readVisibleTitlebarButtons(wc);
    await ensureDesktopOverflowMenu(wc, false);
    return {
      hasTitlebar: expanded.hasTitlebar,
      titlebarButtons: expanded.buttons,
      titlebarMode: 'desktop-tabs-active',
      switchedFromDesktopHero: false,
    };
  }
  if (initial.mode === 'desktop-tabs-hero' && !initial.orphanInHero) {
    // Fresh Desktop Tabs launches land on an orphan-free Hero blank screen.
    // Click the real top-left shell mode switch to exercise the full titlebar
    // controls without weakening coverage, then restore Desktop Tabs afterward.
    const switched = await setShellLayoutMode(wc, 'classic');
    if (switched.ok) {
      const classic = await readVisibleTitlebarButtons(wc);
      return {
        hasTitlebar: classic.hasTitlebar,
        titlebarButtons: classic.buttons,
        titlebarMode: 'desktop-tabs-hero-via-classic',
        switchedFromDesktopHero: switched.changed,
      };
    }
    return {
      hasTitlebar: false,
      titlebarButtons: [],
      titlebarMode: 'desktop-tabs-hero-switch-timeout',
      switchedFromDesktopHero: switched.changed,
    };
  }
  return {
    hasTitlebar: false,
    titlebarButtons: [],
    titlebarMode: initial.mode || 'missing',
    switchedFromDesktopHero: false,
  };
}

/**
 * Return the viewport center of a matched visible titlebar button (Classic or Scheme 2A).
 * @param {any} wc
 * @param {string} pattern
 * @returns {Promise<{ x: number, y: number } | null>}
 */
async function titlebarButtonRect(wc, pattern) {
  return wc.executeJavaScript(`(() => {
    const button = ${buildFindTitlebarButtonExpr(pattern)};
    if (!button) return null;
    const box = button.getBoundingClientRect();
    if (box.width < 1 || box.height < 1) return null;
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  })()`);
}

/**
 * Snapshot button and submenu open state, excluding Scheme 2A's outer overflow menu
 * container so branch/git submenu detection cannot produce false positives.
 * @param {any} wc
 * @param {string} pattern
 * @returns {Promise<{ found: boolean, disabled: boolean, expanded: string | null, menuCount: number, hasOpenPopover: boolean }>}
 */
async function titlebarMenuSnapshot(wc, pattern) {
  return wc.executeJavaScript(`(() => {
    const button = ${buildFindTitlebarButtonExpr(pattern)};
    const menus = Array.from(document.querySelectorAll('[role="menu"], [data-dsh-motion="popover"][data-state="open"]'))
      .filter((el) => !el.matches('[data-desktop-header-overflow-menu="true"]'));
    return {
      found: Boolean(button),
      disabled: Boolean(button && button.disabled),
      expanded: button ? button.getAttribute('aria-expanded') : null,
      menuCount: menus.length,
      hasOpenPopover: Boolean(document.querySelector('[data-dsh-motion="popover"][data-state="open"]:not([data-desktop-header-overflow-menu="true"])')),
    };
  })()`);
}

/**
 * Check whether the matched titlebar submenu is currently open.
 * @param {any} wc
 * @param {string} pattern
 * @returns {Promise<boolean>}
 */
async function titlebarMenuOpen(wc, pattern) {
  return titlebarMenuLooksOpen(await titlebarMenuSnapshot(wc, pattern));
}

/**
 * Click a matched titlebar button (opening Scheme 2A's overflow menu first when needed).
 * @param {any} wc
 * @param {string} pattern
 * @returns {Promise<boolean>}
 */
async function clickTitlebarButton(wc, pattern) {
  const clickedDirect = await wc.executeJavaScript(`(() => {
    const button = ${buildFindTitlebarButtonExpr(pattern)};
    if (!button || button.disabled) return false;
    button.click();
    return true;
  })()`);
  if (clickedDirect) return true;
  if (!await ensureDesktopOverflowMenu(wc, true)) return false;
  return wc.executeJavaScript(`(() => {
    const button = ${buildFindTitlebarButtonExpr(pattern)};
    if (!button || button.disabled) return false;
    button.click();
    return true;
  })()`);
}

/**
 * Close any open submenu/overflow menu and restore Desktop Tabs if the probe
 * temporarily switched from the Hero blank screen to Classic.
 * @param {any} wc
 * @param {(wc: any) => Promise<void>} pressEscape
 * @param {boolean} switchedFromDesktopHero
 * @returns {Promise<boolean>}
 */
async function restoreDesktopTabsAfterProbe(wc, pressEscape, switchedFromDesktopHero) {
  if (typeof pressEscape === 'function') {
    const wasAttached = Boolean(wc?.debugger?.isAttached?.());
    if (wasAttached) {
      await pressEscape(wc).catch(() => { /* Best-effort menu dismissal before layout restore. */ });
      await sleep(120);
    }
  }
  await ensureDesktopOverflowMenu(wc, false).catch(() => { /* Overflow menu may already be unmounted. */ });
  if (!switchedFromDesktopHero) return true;
  const restored = await setShellLayoutMode(wc, 'tabs');
  return restored.ok;
}

/**
 * Build the summary fields merged into `[DSH_SMOKE]` result payload.
 * @param {{ hasTitlebar: boolean, titlebarButtons: string[], titlebarMode: string }} state
 */
function buildSmokeTitlebarFields(state) {
  const buttons = Array.isArray(state.titlebarButtons) ? state.titlebarButtons : [];
  const surfacesRe = new RegExp(SMOKE_SURFACES, 'i');
  const terminalRe = new RegExp(SMOKE_TERMINAL, 'i');
  return {
    hasTitlebar: state.hasTitlebar,
    titlebarMode: state.titlebarMode,
    titlebarButtons: buttons,
    hasTerminalToggle: buttons.some((label) => terminalRe.test(label)),
    hasSurfacesToggle: buttons.some((label) => surfacesRe.test(label)),
  };
}

/**
 * Restore Desktop Tabs if needed and record a failure on titlebarHits when restoration fails.
 * @param {any} wc
 * @param {{ hits: { surfaces: number, branch: number, git: number }, error: string | null, deferredWorkspaceTools?: boolean }} titlebarHits
 * @param {(wc: any) => Promise<void>} pressEscape
 * @param {boolean} switchedFromDesktopHero
 */
async function finalizeTitlebarHitsAfterProbe(wc, titlebarHits, pressEscape, switchedFromDesktopHero) {
  const restored = await restoreDesktopTabsAfterProbe(wc, pressEscape, switchedFromDesktopHero);
  if (restored) return titlebarHits;
  return {
    ...titlebarHits,
    error: titlebarHits.error || 'failed to restore desktop tabs layout after titlebar probe',
  };
}

/**
 * Return match flags for branch / git / terminal / surfaces from a visible button list
 * plus explicit Scheme 2A / Classic layout button fallbacks.
 * @param {string[]} buttons
 * @param {{ hasRightbarBtn?: boolean, hasTerminalCmd?: boolean, hasInspectorCmd?: boolean, hasClassicSurfaces?: boolean }} [fallbacks]
 * @returns {{ branch: boolean, git: boolean, terminal: boolean, surfaces: boolean }}
 */
function summarizeTitlebarControls(buttons, fallbacks = {}) {
  const list = Array.isArray(buttons) ? buttons : [];
  return {
    branch: list.some((label) => new RegExp(SMOKE_BRANCH, 'i').test(label)),
    git: list.some((label) => new RegExp(SMOKE_GIT, 'i').test(label)),
    terminal: Boolean(fallbacks.hasTerminalCmd) || list.some((label) => new RegExp(SMOKE_TERMINAL, 'i').test(label)),
    surfaces: Boolean(fallbacks.hasRightbarBtn || fallbacks.hasInspectorCmd || fallbacks.hasClassicSurfaces)
      || list.some((label) => new RegExp(SMOKE_SURFACES, 'i').test(label)),
  };
}

/**
 * Read active titlebar mode + control match booleans from the current DOM without side effects.
 * @param {any} wc
 * @returns {Promise<{ mode: string, branch: boolean, git: boolean, terminal: boolean, surfaces: boolean, buttons: string[] }>}
 */
async function readActiveTitlebarSnapshot(wc) {
  const state = await readVisibleTitlebarButtons(wc);
  const fallbacks = await wc.executeJavaScript(`(() => {
    const visible = (el) => {
      if (!el) return false;
      const box = el.getBoundingClientRect();
      if (box.width < 1 || box.height < 1) return false;
      const st = getComputedStyle(el);
      return st.display !== 'none' && st.visibility !== 'hidden';
    };
    return {
      hasRightbarBtn: visible(document.querySelector('[data-desktop-header-rightbar-btn="true"]')),
      hasTerminalCmd: visible(document.querySelector('[data-desktop-command="terminal"]')),
      hasInspectorCmd: visible(document.querySelector('[data-desktop-command="inspector"]')),
      hasClassicSurfaces: visible(document.querySelector('#dshd-shell-titlebar-trailing [data-panel-layout-controls] button:nth-of-type(2)')),
    };
  })()`);
  return {
    mode: state.mode,
    buttons: state.buttons || [],
    ...summarizeTitlebarControls(state.buttons, fallbacks || {}),
  };
}

/**
 * Return from a Hero blank composer view into a real active session by clicking a
 * sidebar session row or topbar session tab (never bypassing via Classic mode toggle).
 * When Classic already shows an active/ready titlebar and no switchable row exists,
 * returns immediately as ok.
 * @param {any} wc
 * @param {number} [timeoutMs]
 * @returns {Promise<{ ok: boolean, clicked: boolean, mode: string, label?: string, reason?: string }>}
 */
async function openActiveSessionForWalk(wc, timeoutMs = 8_000) {
  const pick = await wc.executeJavaScript(`(() => {
    const visible = (el) => {
      if (!el) return false;
      const box = el.getBoundingClientRect();
      if (box.width < 1 || box.height < 1) return false;
      const st = getComputedStyle(el);
      return st.display !== 'none' && st.visibility !== 'hidden';
    };
    const alreadyActiveTabs = (visible(document.querySelector('[data-desktop-trailing-bar]'))
      || visible(document.querySelector('[data-desktop-header-overflow-btn="true"]')))
      && document.querySelector('[data-phase]')?.getAttribute('data-phase') !== 'hero';
    if (alreadyActiveTabs) {
      return { ok: true, clicked: false, mode: 'desktop-tabs-active' };
    }
    const blankRe = new RegExp(${JSON.stringify(BLANK_SESSION_TITLE_PATTERN)}, 'i');
    const isBlankTitle = (el) => {
      const text = (el.textContent || '').replace(/\\s+/g, ' ').trim();
      return !text || blankRe.test(text);
    };
    const notArchived = (el) => typeof el.closest !== 'function' || !el.closest('[data-row-key="archived-section"]');
    const sidebarRows = Array.from(document.querySelectorAll('[data-row-key^="session:"][role="treeitem"]'))
      .filter((el) => visible(el) && notArchived(el));
    const tabRows = Array.from(document.querySelectorAll('[data-dsh-session-tabs] [role="tab"][data-dsh-session-tab], [role="tab"][data-dsh-session-tab]'))
      .filter(visible);
    const pickTarget = (list) => {
      const unselected = list.filter((el) => el.getAttribute('aria-selected') !== 'true');
      return unselected.find((el) => (el.textContent || '').includes('Desktop session export check'))
        || unselected.find((el) => !isBlankTitle(el))
        || unselected[0]
        || null;
    };
    const target = pickTarget(sidebarRows) || pickTarget(tabRows);
    if (!target) {
      if (document.querySelector('#dshd-shell-titlebar-trailing')) {
        return { ok: true, clicked: false, mode: 'classic' };
      }
      return { ok: false, clicked: false, mode: 'desktop-tabs-hero', reason: 'no active session row or tab found' };
    }
    if (typeof target.click === 'function') target.click();
    return {
      ok: false,
      clicked: true,
      mode: 'switching',
      label: (target.textContent || '').replace(/\\s+/g, ' ').trim(),
    };
  })()`);
  if (!pick || pick.ok || !pick.clicked) {
    return pick || { ok: false, clicked: false, mode: 'missing', reason: 'DOM evaluation returned null' };
  }
  const settled = await waitUntil(() => wc.executeJavaScript(`(() => {
    const visible = (el) => {
      if (!el) return false;
      const box = el.getBoundingClientRect();
      if (box.width < 1 || box.height < 1) return false;
      const st = getComputedStyle(el);
      return st.display !== 'none' && st.visibility !== 'hidden';
    };
    const composer = document.querySelector('[data-composer-input]');
    const composerReady = Boolean(
      composer && visible(composer)
      && composer.getAttribute('contenteditable') === 'true'
      && composer.getAttribute('aria-disabled') !== 'true',
    );
    const hasTitlebar = Boolean(document.querySelector('#dshd-shell-titlebar-trailing'))
      || visible(document.querySelector('[data-desktop-trailing-bar]'))
      || visible(document.querySelector('[data-desktop-header-overflow-btn="true"]'));
    const leftHero = document.querySelector('[data-phase]')?.getAttribute('data-phase') !== 'hero';
    return composerReady && hasTitlebar && leftHero;
  })()`), timeoutMs);
  return settled
    ? { ok: true, clicked: true, mode: 'active', label: pick.label }
    : { ok: false, clicked: true, mode: 'timeout', label: pick.label, reason: 'timed out waiting for active session titlebar and composer' };
}

/**
 * Verify presence of active-session titlebar controls across Classic and Scheme 2A.
 * In Scheme 2A, temporarily opens `...` overflow menu to wait for all controls and
 * closes it afterward so subsequent interactions start from a clean UI state.
 * @param {any} wc
 * @param {number} [timeoutMs]
 * @returns {Promise<{ mode: string, branch: boolean, git: boolean, terminal: boolean, surfaces: boolean, buttons: string[] }>}
 */
async function probeActiveTitlebarControls(wc, timeoutMs = 3_000) {
  const initial = await readActiveTitlebarSnapshot(wc);
  if (initial.mode === 'classic' || initial.mode !== 'desktop-tabs-active') return initial;
  if (!await ensureDesktopOverflowMenu(wc, true)) return initial;
  try {
    const settled = await waitUntil(async () => {
      const snap = await readActiveTitlebarSnapshot(wc);
      return snap.branch && snap.git && snap.terminal && snap.surfaces ? snap : null;
    }, timeoutMs);
    return settled || await readActiveTitlebarSnapshot(wc);
  } finally {
    await ensureDesktopOverflowMenu(wc, false).catch(() => {
      /* Overflow menu may already be unmounted when session closes. */
    });
  }
}

/**
 * Ensure active titlebar controls are reachable before `probeTitlebarHits` runs
 * (for example after `connectConfiguredWorkspace` lands on Desktop Tabs Hero).
 * Prefers clicking back into a persisted active session under Scheme 2A, falling back
 * to a temporary Classic shell toggle only when no prior session exists.
 * @param {any} wc
 * @returns {Promise<{ ok: boolean, mode: string, switchedToClassic: boolean }>}
 */
async function ensureTitlebarReadyForSmokeProbe(wc) {
  const initial = await readVisibleTitlebarButtons(wc);
  if (initial.mode === 'desktop-tabs-active') {
    return { ok: true, mode: initial.mode, switchedToClassic: false };
  }
  if (initial.mode === 'classic') {
    const summary = summarizeTitlebarControls(initial.buttons);
    if (summary.branch && summary.git) {
      return { ok: true, mode: 'classic', switchedToClassic: false };
    }
    const active = await openActiveSessionForWalk(wc, 6_000);
    return { ok: active.ok, mode: 'classic', switchedToClassic: false };
  }
  if (initial.mode === 'desktop-tabs-hero' && !initial.orphanInHero) {
    const active = await openActiveSessionForWalk(wc, 6_000);
    if (active.ok) {
      return { ok: true, mode: 'desktop-tabs-active', switchedToClassic: false };
    }
    const switched = await setShellLayoutMode(wc, 'classic');
    return {
      ok: switched.ok,
      mode: switched.ok ? 'desktop-tabs-hero-via-classic' : 'desktop-tabs-hero',
      switchedToClassic: switched.changed,
    };
  }
  return { ok: false, mode: initial.mode || 'missing', switchedToClassic: false };
}

/**
 * Submit a lightweight smoke prompt on a blank Hero so desktop Classic/Tabs mounts
 * the active session header (`[data-workspace-tools]`) for Branch/Git menu probes.
 * @param {any} wc
 * @param {(wc: any, x: number, y: number) => Promise<void>} clickClientCenter
 * @param {number} [timeoutMs]
 * @returns {Promise<boolean>}
 */
async function activateBlankHeroForWorkspaceTools(wc, clickClientCenter, timeoutMs = 10_000) {
  const inputBox = await waitUntil(() => wc.executeJavaScript(`(() => {
    const root = document.querySelector('[data-composer-card], [data-composer-seat]') || document;
    const el = root.querySelector('textarea, [contenteditable="true"], [role="textbox"]');
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) return null;
    el.focus();
    return { x: Math.round(rect.x + Math.min(40, rect.width / 2)), y: Math.round(rect.y + rect.height / 2) };
  })()`), 4_000);
  if (!inputBox) return false;
  await clickClientCenter(wc, inputBox.x, inputBox.y);
  await wc.executeJavaScript(`(() => {
    const root = document.querySelector('[data-composer-card], [data-composer-seat]') || document;
    const el = root.querySelector('textarea, [contenteditable="true"], [role="textbox"]');
    if (el) el.focus();
  })()`);
  if (typeof wc.insertText === 'function') {
    await Promise.resolve(wc.insertText('smoke titlebar check'));
  } else if (wc.debugger && wc.debugger.isAttached()) {
    await wc.debugger.sendCommand('Input.insertText', { text: 'smoke titlebar check' });
  }
  await sleep(120);
  const clicked = await wc.executeJavaScript(`(() => {
    const buttons = Array.from(document.querySelectorAll('button'));
    const send = buttons.find((el) => {
      const label = (el.getAttribute('aria-label') || el.textContent || '').trim();
      return /^(?:send message|\u53d1\u9001\u6d88\u606f)$/i.test(label) && !el.disabled;
    });
    if (!send) return false;
    send.click();
    return true;
  })()`);
  if (!clicked && wc.debugger && wc.debugger.isAttached()) {
    await wc.debugger.sendCommand('Input.dispatchKeyEvent', {
      type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13,
    });
    await wc.debugger.sendCommand('Input.dispatchKeyEvent', {
      type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13,
    });
  }
  return Boolean(await waitUntil(async () => {
    const snap = await titlebarMenuSnapshot(wc, SMOKE_BRANCH).catch(() => null);
    return snap?.found ? true : null;
  }, timeoutMs));
}

module.exports = {
  SMOKE_SURFACES,
  SMOKE_BRANCH,
  SMOKE_GIT,
  SMOKE_TERMINAL,
  sleep,
  waitUntil,
  ensureDesktopOverflowMenu,
  setShellLayoutMode,
  inspectSmokeTitlebar,
  buildSmokeTitlebarFields,
  titlebarButtonRect,
  titlebarMenuSnapshot,
  titlebarMenuOpen,
  clickTitlebarButton,
  restoreDesktopTabsAfterProbe,
  finalizeTitlebarHitsAfterProbe,
  openActiveSessionForWalk,
  probeActiveTitlebarControls,
  ensureTitlebarReadyForSmokeProbe,
  activateBlankHeroForWorkspaceTools,
};
