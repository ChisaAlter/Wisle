'use strict';

/**
 * Mechanical geometry & material guard for the desktop top-tabs shell (Scheme 2A).
 * Callers must explicitly pass `expectedMode` (`active` | `blank` | `secondary`)
 * so a missing header or button in an active conversation can never be misclassified
 * as a blank/secondary surface and falsely pass.
 */

const DESKTOP_TABS_MODES = Object.freeze(new Set(['active', 'blank', 'secondary']));

/** @param {number} ms */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Poll a probe until it returns a truthy result or times out.
 * @param {() => Promise<any>} probe
 * @param {number} timeoutMs
 * @returns {Promise<any>}
 */
async function waitUntil(probe, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value) return value;
    await sleep(60);
  }
  return null;
}

/**
 * Run static DOM geometry assertions for the declared desktop-tabs mode.
 * @param {(wc: any, fn: (mode: string, requireTabs: boolean) => any, ...args: any[]) => Promise<any>} pageEval
 * @param {any} wc
 * @param {'active' | 'blank' | 'secondary'} expectedMode
 * @param {boolean} requireDesktopTabs
 * @returns {Promise<{ skipped: boolean, ok: boolean, detail?: string, issues?: string[], hasOverflowBtn?: boolean }>}
 */
async function runStaticGeometryCheck(pageEval, wc, expectedMode, requireDesktopTabs) {
  return pageEval(wc, (mode, mustBeTabs) => {
    const frameEl = document.querySelector('[data-dsh-frame]');
    if (!frameEl) {
      return { skipped: false, ok: false, issues: ['missing [data-dsh-frame]'], hasOverflowBtn: false };
    }
    if (!frameEl.hasAttribute('data-desktop-tabs')) {
      const root = document.documentElement;
      const classicConfirmed = !mustBeTabs
        && root?.dataset?.desktopTabs !== 'true'
        && Boolean(
          document.querySelector('#dshd-shell-titlebar-trailing')
          || root?.hasAttribute('data-windows-titlebar'),
        );
      if (classicConfirmed) {
        return { skipped: true, ok: true, detail: 'classic mode', hasOverflowBtn: false };
      }
      return { skipped: false, ok: false, issues: ['frame missing data-desktop-tabs attribute'], hasOverflowBtn: false };
    }
    /** @type {string[]} */
    const issues = [];
    const shown = (/** @type {Element | null} */ el) => Boolean(
      el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden',
    );
    const hasVisibleSecondary = () => {
      const panels = Array.from(document.querySelectorAll('[data-main-panel], [data-main-panel-full]'));
      return panels.some((el) => shown(el));
    };
    const parseSurfaceAlpha = (/** @type {string} */ bg) => {
      const raw = String(bg || '').trim().toLowerCase();
      if (!raw || raw === 'transparent') return 0;
      const rgbaMatch = raw.match(/^rgba?\(\s*[^,/\s]+(?:\s*,\s*|\s+)[^,/\s]+(?:\s*,\s*|\s+)[^,/\s]+(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/);
      if (rgbaMatch) {
        if (rgbaMatch[1] === undefined) return 1;
        const val = rgbaMatch[1].endsWith('%')
          ? Number.parseFloat(rgbaMatch[1].slice(0, -1)) / 100
          : Number.parseFloat(rgbaMatch[1]);
        return Number.isFinite(val) ? val : NaN;
      }
      const colorFnMatch = raw.match(/^color\([^/]+(?:\/\s*([\d.]+%?))?\s*\)$/);
      if (colorFnMatch) {
        if (colorFnMatch[1] === undefined) return 1;
        const val = colorFnMatch[1].endsWith('%')
          ? Number.parseFloat(colorFnMatch[1].slice(0, -1)) / 100
          : Number.parseFloat(colorFnMatch[1]);
        return Number.isFinite(val) ? val : NaN;
      }
      return NaN;
    };
    const checkSurface = () => {
      const surface = document.querySelector('[data-workspace-surface]');
      if (!surface) {
        issues.push('missing workspaceSurface');
        return;
      }
      const rect = surface.getBoundingClientRect();
      if (!shown(surface) || rect.width <= 0 || rect.height <= 0) {
        issues.push('workspaceSurface is hidden or zero-sized');
        return;
      }
      const root = document.documentElement;
      const backdrop = (root.getAttribute('data-dsh-backdrop') || 'solid').trim();
      const minimal = root.hasAttribute('data-dsh-minimal');
      const skin = (root.getAttribute('data-dsh-skin') || '').trim();
      const transparent = root.hasAttribute('data-dsh-transparent');
      const bg = getComputedStyle(surface).backgroundColor;
      const alpha = parseSurfaceAlpha(bg);
      if (!Number.isFinite(alpha) || alpha < 0 || alpha > 1) {
        issues.push(`workspaceSurface invalid backgroundColor (${bg})`);
        return;
      }
      const translucentBackdrop = backdrop === 'gradient'
        || backdrop === 'wallpaper'
        || backdrop === 'acrylic'
        || backdrop === 'crystal';
      const requireOpaque = !transparent
        && (backdrop === 'solid' || minimal || skin === 'codex' || !translucentBackdrop);
      if (requireOpaque && alpha < 0.7) {
        issues.push(`workspaceSurface alpha too low (${alpha})`);
      }
    };
    /**
     * @param {DOMRect | { top?: number, bottom?: number, height?: number } | null | undefined} r
     * @returns {r is DOMRect}
     */
    const hasRealRect = (r) => Boolean(
      r && typeof r.height === 'number' && r.height > 0 && Number.isFinite(r.top) && Number.isFinite(r.bottom),
    );
    const checkTabVerticalSymmetry = (/** @type {Element[]} */ tabs) => {
      const visibleTabs = tabs.filter((el) => shown(el));
      if (visibleTabs.length === 0) return;
      const root = document.documentElement;
      const frameRingActive = Boolean(
        root
        && !root.hasAttribute('data-window-maximized')
        && !root.hasAttribute('data-fullscreen')
        && !root.hasAttribute('data-native-window-frame'),
      );
      const surface = document.querySelector('[data-workspace-surface]');
      const surfaceRect = surface && shown(surface) ? surface.getBoundingClientRect() : null;
      const topbarEl = document.querySelector('[data-desktop-topbar], .desktopTopbar');
      const topbarRect = topbarEl && shown(topbarEl) ? topbarEl.getBoundingClientRect() : null;
      const stripEl = document.querySelector('[data-dsh-session-tabs]');
      const stripRect = stripEl && shown(stripEl) ? stripEl.getBoundingClientRect() : null;
      const bottomBoundary = hasRealRect(surfaceRect)
        ? surfaceRect.top
        : (hasRealRect(topbarRect)
          ? topbarRect.bottom
          : (hasRealRect(stripRect) ? stripRect.bottom : null));
      const topOrigin = hasRealRect(topbarRect) ? topbarRect.top : 0;
      const topClearBoundary = topOrigin + (frameRingActive ? 1 : 0);

      visibleTabs.forEach((tab, index) => {
        const tabRect = tab.getBoundingClientRect();
        if (!hasRealRect(tabRect)) return;
        if (bottomBoundary !== null) {
          const topClearGap = tabRect.top - topClearBoundary;
          const bottomClearGap = bottomBoundary - tabRect.bottom;
          const asymmetry = Math.abs(topClearGap - bottomClearGap);
          if (asymmetry > 1.5) {
            issues.push(
              `session tab[${index}] outer vertical asymmetry ${asymmetry.toFixed(1)}px > 1.5px (topClearGap=${topClearGap.toFixed(1)}px, bottomClearGap=${bottomClearGap.toFixed(1)}px)`,
            );
          }
        }
        const leading = tab.querySelector('[data-dsh-session-tab-leading]');
        if (leading && shown(leading)) {
          const leadingRect = leading.getBoundingClientRect();
          if (hasRealRect(leadingRect)) {
            const tabMid = (tabRect.top + tabRect.bottom) / 2;
            const leadingMid = (leadingRect.top + leadingRect.bottom) / 2;
            const midOffset = Math.abs(leadingMid - tabMid);
            if (midOffset > 1.5) {
              issues.push(
                `session tab[${index}] leading vertical midpoint offset ${midOffset.toFixed(1)}px > 1.5px`,
              );
            }
          }
        }
      });
    };
    const checkCommon = () => {
      if (!frameEl.hasAttribute('data-sidebar-collapsed') && !shown(document.querySelector('[data-dsh-shell-mode-toggle="true"]'))) {
        issues.push('missing sidebar dock shell mode switch');
      }
      checkSurface();
      const tabs = Array.from(document.querySelectorAll('[data-dsh-session-tab]'));
      if (tabs.length === 1 && !tabs[0].querySelector('[data-dsh-session-tab-close]')) {
        issues.push('single tab missing close button');
      }
      checkTabVerticalSymmetry(tabs);
    };
    const checkSingleHeaderVerticalSymmetry = (/** @type {Element} */ outerHeader, /** @type {DOMRect} */ headerRect) => {
      if (!hasRealRect(headerRect)) return;
      const hStyle = getComputedStyle(outerHeader);
      const bt = Number.parseFloat(hStyle.borderTopWidth) || 0;
      const bb = Number.parseFloat(hStyle.borderBottomWidth) || 0;
      if (Math.abs(bt - bb) > 0.01) {
        issues.push(`single-row header asymmetric layout border (top=${bt}px, bottom=${bb}px)`);
      }
      if (typeof outerHeader.querySelectorAll !== 'function') return;
      const innerTop = headerRect.top + bt;
      const innerBottom = headerRect.bottom - bb;
      const innerMid = (innerTop + innerBottom) / 2;
      const nodes = Array.from(outerHeader.querySelectorAll(
        'button, [role="tab"], [data-open-target], [data-git-toolbar], .dsh-bots-avatar-wrap, svg',
      ));
      /** @type {number[]} */
      const mids = [];
      nodes.forEach((el, index) => {
        if (!shown(el)) return;
        const r = el.getBoundingClientRect();
        if (!hasRealRect(r) || r.height < 8 || r.width < 8) return;
        const mid = (r.top + r.bottom) / 2;
        mids.push(mid);
        const offset = Math.abs(mid - innerMid);
        if (offset > 1.0) {
          const label = el.getAttribute('aria-label') || el.getAttribute('data-panel-toggle') || `child[${index}]`;
          issues.push(
            `single-row header ${label} vertical midpoint offset ${offset.toFixed(1)}px > 1.0px (top=${r.top.toFixed(1)}, bot=${r.bottom.toFixed(1)}, headerMid=${innerMid.toFixed(1)})`,
          );
        }
      });
      if (mids.length >= 2) {
        const spread = Math.max(...mids) - Math.min(...mids);
        if (spread > 1.5) {
          issues.push(`single-row header child vertical center spread ${spread.toFixed(1)}px > 1.5px`);
        }
      }
    };
    const checkActive = () => {
      if (hasVisibleSecondary()) {
        issues.push('unexpected secondary panel during active check');
      }
      const outerHeader = document.querySelector('[data-dsh-header][data-desktop-single-header="true"]');
      if (!outerHeader || !shown(outerHeader)) {
        issues.push('missing active-session single-row header');
        return false;
      }
      const rect = outerHeader.getBoundingClientRect();
      if (Math.abs(rect.height - 44) > 2) {
        issues.push(`header height ${Math.round(rect.height)} != 44`);
      }
      checkSingleHeaderVerticalSymmetry(outerHeader, rect);
      const innerHeader = outerHeader.querySelector('header');
      if (!innerHeader || innerHeader.getAttribute('aria-hidden') === 'true') {
        issues.push('missing visible nested session header');
      } else if (getComputedStyle(innerHeader).display !== 'contents') {
        issues.push(`nested header display=${getComputedStyle(innerHeader).display}`);
      }
      const overflowBtn = outerHeader.querySelector('[data-desktop-header-overflow-btn="true"]');
      const rightbarBtn = outerHeader.querySelector('[data-desktop-header-rightbar-btn="true"]');
      const hasOverflow = shown(overflowBtn);
      if (!hasOverflow && !shown(outerHeader.querySelector('[data-desktop-trailing-bar]'))) {
        issues.push('missing active-session toolbar');
      }
      if (!shown(rightbarBtn)) issues.push('missing active-session header rightbar button');
      return hasOverflow;
    };
    const checkInactive = () => {
      const secondaryVisible = hasVisibleSecondary();
      const dialogVisible = Array.from(document.querySelectorAll('[role="dialog"]')).some((el) => shown(el));
      if (mode === 'blank' && secondaryVisible) {
        issues.push('unexpected secondary panel during blank check');
      }
      if (mode === 'secondary' && !secondaryVisible && !dialogVisible) {
        issues.push('expected secondary panel missing');
      }
      if (shown(document.querySelector('[data-desktop-header-overflow-btn="true"]'))) {
        issues.push(`orphan header overflow button visible in ${mode} mode`);
      }
      if (shown(document.querySelector('[data-desktop-header-rightbar-btn="true"]'))) {
        issues.push(`orphan header rightbar button visible in ${mode} mode`);
      }
      if (document.querySelector('[data-desktop-header-overflow-menu="true"]')) {
        issues.push(`orphan header overflow menu mounted in ${mode} mode`);
      }
      return false;
    };

    checkCommon();
    const hasOverflowBtn = mode === 'active' ? checkActive() : checkInactive();
    return { skipped: false, ok: issues.length === 0, issues, hasOverflowBtn };
  }, expectedMode, requireDesktopTabs);
}

/**
 * Click the Scheme 2A overflow button to prove the 252px command menu mounts on open
 * and completely unmounts from the DOM on close.
 * @param {(wc: any, fn: () => any) => Promise<any>} pageEval
 * @param {any} wc
 * @returns {Promise<string[]>}
 */
async function probeOverflowCommandMenu(pageEval, wc) {
  /** @type {string[]} */
  const issues = [];
  const initiallyMounted = await pageEval(wc, () => Boolean(
    document.querySelector('[data-desktop-header-overflow-menu="true"]'),
  ));
  if (initiallyMounted) {
    issues.push('overflow command menu mounted while closed');
  }
  const clickToggle = () => pageEval(wc, () => {
    const btn = document.querySelector('[data-desktop-header-overflow-btn="true"]');
    if (!(btn instanceof HTMLElement)) return false;
    btn.click();
    return true;
  });
  if (!await clickToggle()) {
    issues.push('overflow toggle click failed');
    return issues;
  }
  const opened = await waitUntil(() => pageEval(wc, () => {
    const menu = document.querySelector('[data-desktop-header-overflow-menu="true"]');
    if (!menu || menu.getClientRects().length === 0) return null;
    const rect = menu.getBoundingClientRect();
    return {
      role: menu.getAttribute('role') || '',
      width: rect.width,
      height: rect.height,
    };
  }), 1_500);
  if (!opened) {
    issues.push('overflow command menu did not mount on click');
    return issues;
  }
  if (opened.role !== 'menu') {
    issues.push(`overflow command menu role=${opened.role}`);
  }
  if (opened.width < 248 || opened.width > 256) {
    issues.push(`overflow command menu width=${opened.width.toFixed(1)} outside 248..256px band (expected 252px)`);
  }
  await clickToggle();
  const unmounted = await waitUntil(() => pageEval(wc, () => (
    document.querySelector('[data-desktop-header-overflow-menu="true"]') === null
  )), 1_500);
  if (!unmounted) {
    issues.push('overflow command menu stayed mounted after close');
  }
  return issues;
}

/**
 * Evaluate the desktop top-tabs geometry invariants inside a live page.
 * @param {(wc: any, fn: (...args: any[]) => any, ...args: any[]) => Promise<any>} pageEval
 * @param {any} wc
 * @param {{ expectedMode?: 'active' | 'blank' | 'secondary', probeOverflowMenu?: boolean, requireDesktopTabs?: boolean }} [options]
 * @returns {Promise<{ skipped: boolean, ok: boolean, detail: string }>}
 */
async function checkDesktopTabsGeometry(pageEval, wc, options = {}) {
  const expectedMode = options?.expectedMode;
  if (typeof expectedMode !== 'string' || !DESKTOP_TABS_MODES.has(expectedMode)) {
    return {
      skipped: false,
      ok: false,
      detail: `invalid expectedMode (${String(expectedMode)})`,
    };
  }
  const staticResult = await runStaticGeometryCheck(pageEval, wc, expectedMode, options?.requireDesktopTabs === true);
  if (!staticResult) {
    return { skipped: false, ok: false, detail: 'geometry probe returned empty result' };
  }
  if (staticResult.skipped) {
    return {
      skipped: true,
      ok: true,
      detail: staticResult.detail || 'classic mode',
    };
  }
  const issues = Array.isArray(staticResult.issues) ? [...staticResult.issues] : [];
  const shouldProbeMenu = expectedMode === 'active'
    && options?.probeOverflowMenu !== false
    && staticResult.hasOverflowBtn === true;
  if (shouldProbeMenu) {
    const menuIssues = await probeOverflowCommandMenu(pageEval, wc);
    issues.push(...menuIssues);
  }
  return {
    skipped: false,
    ok: issues.length === 0,
    detail: issues.join('; ') || `${expectedMode} ok`,
  };
}

/**
 * Evaluate and record the desktop top-tabs geometry invariants inside a live page.
 * @param {(wc: any, fn: (...args: any[]) => any, ...args: any[]) => Promise<any>} pageEval
 * @param {any} wc
 * @param {(name: string, ok: boolean, detail: string) => void} rec
 * @param {{ expectedMode?: 'active' | 'blank' | 'secondary', probeOverflowMenu?: boolean, stepName?: string }} [options]
 */
async function recordDesktopTabsGeometry(pageEval, wc, rec, options = {}) {
  const expectedMode = options?.expectedMode;
  const stepName = options?.stepName
    || (expectedMode === 'blank' ? 'frame.desktopTabsGeometry' : `frame.desktopTabsGeometry.${String(expectedMode || 'unknown')}`);
  const result = await checkDesktopTabsGeometry(pageEval, wc, options);
  rec(stepName, Boolean(result?.ok), result?.detail || '');
}

module.exports = {
  checkDesktopTabsGeometry,
  recordDesktopTabsGeometry,
};
