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
    const checkCommon = () => {
      if (!frameEl.hasAttribute('data-sidebar-collapsed') && !shown(document.querySelector('[data-dsh-shell-mode-toggle="true"]'))) {
        issues.push('missing sidebar dock shell mode switch');
      }
      checkSurface();
      const tabs = Array.from(document.querySelectorAll('[data-dsh-session-tab]'));
      if (tabs.length === 1 && !tabs[0].querySelector('[data-dsh-session-tab-close]')) {
        issues.push('single tab missing close button');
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
      const innerHeader = outerHeader.querySelector('header');
      if (!innerHeader || innerHeader.getAttribute('aria-hidden') === 'true') {
        issues.push('missing visible nested session header');
      } else if (getComputedStyle(innerHeader).display !== 'contents') {
        issues.push(`nested header display=${getComputedStyle(innerHeader).display}`);
      }
      const overflowBtn = outerHeader.querySelector('[data-desktop-header-overflow-btn="true"]');
      const rightbarBtn = outerHeader.querySelector('[data-desktop-header-rightbar-btn="true"]');
      const hasOverflow = shown(overflowBtn);
      if (!hasOverflow) issues.push('missing active-session header overflow button');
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
