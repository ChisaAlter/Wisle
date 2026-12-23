'use strict';

/**
 * Mechanical geometry & surface guard for both Desktop Tabs and Classic shell modes.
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
 * Run static DOM geometry & surface assertions for both Tabs and Classic shell modes.
 * @param {(wc: any, fn: (mode: string, requireTabs: boolean) => any, ...args: any[]) => Promise<any>} pageEval
 * @param {any} wc
 * @param {'active' | 'blank' | 'secondary'} expectedMode
 * @param {boolean} requireDesktopTabs
 * @returns {Promise<{ skipped: boolean, ok: boolean, detail?: string, issues?: string[], hasOverflowBtn?: boolean, layoutMode?: 'tabs' | 'classic' }>}
 */
async function runStaticGeometryCheck(pageEval, wc, expectedMode, requireDesktopTabs) {
  return pageEval(wc, (mode, mustBeTabs) => {
    const frameEl = document.querySelector('[data-dsh-frame]');
    if (!frameEl) {
      return { skipped: false, ok: false, issues: ['missing [data-dsh-frame]'], hasOverflowBtn: false };
    }
    const root = document.documentElement;
    const isDesktopTabs = frameEl.hasAttribute('data-desktop-tabs');
    if (!isDesktopTabs && (mustBeTabs || root?.dataset?.desktopTabs === 'true')) {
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
    const DEEPSEEK_GRADIENT_LEAK_RE = /(?:226,\s*238,\s*255|235,\s*243,\s*255|47,\s*107,\s*255|59,\s*130,\s*246|99,\s*102,\s*241|241,\s*244,\s*249|230,\s*236,\s*246|18,\s*23,\s*34|10,\s*13,\s*20)/i;
    const isFrameRingActive = () => Boolean(
      root
      && !root.hasAttribute('data-window-maximized')
      && !root.hasAttribute('data-fullscreen')
      && !root.hasAttribute('data-native-window-frame'),
    );
    const readSurfacePolicy = () => {
      const backdrop = (root.getAttribute('data-dsh-backdrop') || 'solid').trim();
      const minimal = root.hasAttribute('data-dsh-minimal');
      const skin = (root.getAttribute('data-dsh-skin') || '').trim();
      const themeFamily = (root.getAttribute('data-dsh-theme') || '').trim().toLowerCase();
      const transparent = root.hasAttribute('data-dsh-transparent');
      const isDarwin = root.getAttribute('data-platform') === 'darwin';
      const translucentBackdrop = backdrop === 'gradient'
        || backdrop === 'wallpaper'
        || backdrop === 'acrylic'
        || backdrop === 'crystal';
      const requireOpaque = !transparent
        && (backdrop === 'solid' || minimal || skin === 'codex' || !translucentBackdrop);
      return { backdrop, skin, themeFamily, isDarwin, requireOpaque };
    };
    const checkChromeNodeColor = (
      /** @type {string | undefined} */ bgColor,
      /** @type {string} */ label,
      /** @type {boolean} */ requireMinAlpha,
      /** @type {{ isDarwin: boolean, requireOpaque: boolean }} */ policy,
    ) => {
      if (bgColor === undefined || bgColor === '') return;
      const alpha = parseSurfaceAlpha(bgColor);
      if (!Number.isFinite(alpha) || alpha < 0 || alpha > 1) {
        issues.push(`${label} invalid backgroundColor (${bgColor})`);
      } else if (requireMinAlpha && policy.requireOpaque && !policy.isDarwin && alpha < 0.7) {
        issues.push(`${label} alpha too low (${alpha})`);
      }
    };
    const checkChromeNodeImage = (
      /** @type {string} */ bgImage,
      /** @type {string} */ label,
      /** @type {{ backdrop: string, skin: string, themeFamily: string }} */ policy,
    ) => {
      if (!bgImage || bgImage === 'none') return;
      const nonDeepSeek = Boolean(policy.themeFamily && policy.themeFamily !== 'deepseek');
      if (!nonDeepSeek) return;
      if (DEEPSEEK_GRADIENT_LEAK_RE.test(bgImage)) {
        issues.push(`${label} leaked DeepSeek backgroundImage under theme "${policy.themeFamily}" (${bgImage})`);
      } else if (policy.backdrop === 'solid' && !policy.skin) {
        issues.push(`${label} unexpected backgroundImage in solid non-deepseek theme "${policy.themeFamily}" (${bgImage})`);
      }
    };
    const checkChromeSurfaceNode = (
      /** @type {Element | null} */ el,
      /** @type {string} */ label,
      /** @type {boolean} */ requireMinAlpha,
      /** @type {ReturnType<typeof readSurfacePolicy>} */ policy,
    ) => {
      if (!el) return;
      const style = getComputedStyle(el);
      checkChromeNodeColor(style?.backgroundColor, label, requireMinAlpha, policy);
      checkChromeNodeImage(String(style?.backgroundImage || 'none').trim(), label, policy);
    };
    const resolveWorkspaceSurface = () => {
      const rawSurface = document.querySelector('[data-workspace-surface]');
      if (isDesktopTabs) return rawSurface;
      const flattened = Boolean(rawSurface && getComputedStyle(rawSurface).display === 'contents');
      return (!flattened && rawSurface)
        ? rawSurface
        : (document.querySelector('[data-dsh-frame-region="center"]') || rawSurface);
    };
    const checkSurface = () => {
      const policy = readSurfacePolicy();
      checkChromeSurfaceNode(frameEl, '[data-dsh-frame]', true, policy);
      checkChromeSurfaceNode(document.querySelector('[data-dsh-sidebar]'), '[data-dsh-sidebar]', false, policy);
      checkChromeSurfaceNode(document.querySelector('[data-dsh-frame-region="sidebar"]'), '[data-dsh-frame-region="sidebar"]', false, policy);

      const surface = resolveWorkspaceSurface();
      if (!surface) {
        issues.push('missing workspaceSurface');
        return;
      }
      if (!isDesktopTabs && getComputedStyle(surface).display === 'contents') return;
      const rect = surface.getBoundingClientRect();
      if (!shown(surface) || rect.width <= 0 || rect.height <= 0) {
        issues.push('workspaceSurface is hidden or zero-sized');
        return;
      }
      const bg = getComputedStyle(surface).backgroundColor;
      const alpha = parseSurfaceAlpha(bg);
      if (!Number.isFinite(alpha) || alpha < 0 || alpha > 1) {
        issues.push(`workspaceSurface invalid backgroundColor (${bg})`);
        return;
      }
      if (policy.requireOpaque && alpha < 0.7) {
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
      const frameRingActive = isFrameRingActive();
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
    const visibleRect = (/** @type {Element | null} */ el) => (el && shown(el) ? el.getBoundingClientRect() : null);
    const checkClassicTopHeights = (
      /** @type {boolean} */ collapsed,
      /** @type {Element | null} */ topStrip,
      /** @type {DOMRect | null} */ topStripRect,
      /** @type {DOMRect | null} */ captionRect,
    ) => {
      if (!collapsed) {
        if (!topStrip || !shown(topStrip)) {
          issues.push('missing classic sidebar top strip ([data-dsh-sidebar-top-strip="true"])');
        } else if (hasRealRect(topStripRect) && Math.abs(topStripRect.height - 40) > 1.5) {
          issues.push(`classic top strip height ${topStripRect.height.toFixed(1)}px != 40px`);
        }
      }
      if (!hasRealRect(captionRect)) return;
      if (Math.abs(captionRect.height - 40) > 1.5) {
        issues.push(`classic caption drag band height ${captionRect.height.toFixed(1)}px != 40px`);
      }
      if (hasRealRect(topStripRect) && captionRect.bottom > topStripRect.bottom + 1.5) {
        issues.push(
          `classic caption drag band bottom (${captionRect.bottom.toFixed(1)}px) exceeds top strip bottom (${topStripRect.bottom.toFixed(1)}px)`,
        );
      }
    };
    const collectClassicLeadingButtons = () => {
      /** @type {Element[]} */
      const buttons = [];
      const seen = new Set();
      for (const sel of ['[data-dsh-sidebar-search="true"]', '[data-dsh-sidebar-toggle]', '[data-sidebar-toggle]']) {
        for (const el of Array.from(document.querySelectorAll(sel))) {
          if (!seen.has(el) && shown(el)) {
            seen.add(el);
            buttons.push(el);
          }
        }
      }
      return buttons;
    };
    const checkClassicLeadingAlignment = (
      /** @type {Element[]} */ leadingButtons,
      /** @type {DOMRect | null} */ anchorRect,
    ) => {
      if (!hasRealRect(anchorRect)) return;
      const innerMid = (anchorRect.top + (isFrameRingActive() ? 1 : 0) + anchorRect.bottom) / 2;
      /** @type {number[]} */
      const mids = [];
      leadingButtons.forEach((btn, index) => {
        const r = btn.getBoundingClientRect();
        if (!hasRealRect(r)) return;
        if (Math.abs(r.height - 28) > 1.5) {
          issues.push(`classic leading control[${index}] height ${r.height.toFixed(1)}px != 28px`);
        }
        const mid = (r.top + r.bottom) / 2;
        mids.push(mid);
        const offset = Math.abs(mid - innerMid);
        if (offset > 1.5) {
          issues.push(
            `classic leading control[${index}] vertical midpoint offset ${offset.toFixed(1)}px > 1.5px (mid=${mid.toFixed(1)}, stripMid=${innerMid.toFixed(1)})`,
          );
        }
      });
      if (mids.length >= 2) {
        const spread = Math.max(...mids) - Math.min(...mids);
        if (spread > 1.5) {
          issues.push(`classic leading controls vertical center spread ${spread.toFixed(1)}px > 1.5px`);
        }
      }
    };
    const checkControlOcclusion = (
      /** @type {Element} */ ctrl,
      /** @type {Element | null} */ captionBand,
      /** @type {string} */ modeLabel = 'classic',
    ) => {
      const ctrlStyle = /** @type {any} */ (getComputedStyle(ctrl));
      const appRegion = String(ctrlStyle?.webkitAppRegion || ctrlStyle?.appRegion || '').trim().toLowerCase();
      if (appRegion === 'drag') {
        issues.push(`${modeLabel} interactive control must not inherit app-region: drag`);
      }
      if (!captionBand || typeof document.elementFromPoint !== 'function') return;
      const r = ctrl.getBoundingClientRect();
      if (!hasRealRect(r) || !Number.isFinite(r.left) || !Number.isFinite(r.right) || r.width <= 0) return;
      const cx = (r.left + r.right) / 2;
      const cy = (r.top + r.bottom) / 2;
      const hit = document.elementFromPoint(cx, cy);
      if (hit === captionBand || (hit && typeof captionBand.contains === 'function' && captionBand.contains(hit))) {
        issues.push(`${modeLabel} caption drag band occludes interactive control at (${cx.toFixed(0)}, ${cy.toFixed(0)})`);
      }
    };
    const checkClassicDragBandOcclusion = (
      /** @type {Element | null} */ captionBand,
      /** @type {DOMRect | null} */ captionRect,
      /** @type {Element[]} */ leadingButtons,
    ) => {
      if (!captionBand || !hasRealRect(captionRect)) return;
      const newSessionBtn = document.querySelector('[data-dsh-sidebar-new]');
      const newRect = visibleRect(newSessionBtn);
      if (hasRealRect(newRect)) {
        const bandLeft = Number.isFinite(captionRect.left) ? captionRect.left : 0;
        const bandRight = Number.isFinite(captionRect.right) ? captionRect.right : Infinity;
        const newLeft = Number.isFinite(newRect.left) ? newRect.left : 0;
        const newRight = Number.isFinite(newRect.right) ? newRect.right : Infinity;
        const horizontalOverlap = Math.min(bandRight, newRight) - Math.max(bandLeft, newLeft) > 0;
        if (horizontalOverlap && captionRect.bottom > newRect.top + 0.5) {
          issues.push(
            `classic caption drag band (bottom=${captionRect.bottom.toFixed(1)}px) overlaps new-session control (top=${newRect.top.toFixed(1)}px)`,
          );
        }
      }
      const interactiveControls = [...leadingButtons, ...(newRect && newSessionBtn ? [newSessionBtn] : [])];
      for (const ctrl of interactiveControls) {
        checkControlOcclusion(ctrl, captionBand);
      }
    };
    const checkClassicModePanels = () => {
      const secondaryVisible = hasVisibleSecondary();
      const dialogVisible = Array.from(document.querySelectorAll('[role="dialog"]')).some((el) => shown(el));
      if (mode === 'active' && secondaryVisible) issues.push('unexpected secondary panel during active check');
      if (mode === 'blank' && secondaryVisible) issues.push('unexpected secondary panel during blank check');
      if (mode === 'secondary' && !secondaryVisible && !dialogVisible) issues.push('expected secondary panel missing');
    };
    const checkClassicGeometry = () => {
      const collapsed = frameEl.hasAttribute('data-sidebar-collapsed');
      if (!collapsed && !shown(document.querySelector('[data-dsh-shell-mode-toggle="true"]'))) {
        issues.push('missing sidebar dock shell mode switch');
      }
      checkSurface();
      const topStrip = document.querySelector('[data-dsh-sidebar-top-strip="true"]');
      const captionBand = document.querySelector('[data-dshd-caption="band"]');
      const topStripRect = visibleRect(topStrip);
      const captionRect = visibleRect(captionBand);
      checkClassicTopHeights(collapsed, topStrip, topStripRect, captionRect);
      const leadingButtons = collectClassicLeadingButtons();
      const anchorRect = (hasRealRect(topStripRect) && topStripRect)
        || visibleRect(document.querySelector('[data-shell-leading-band]'))
        || captionRect;
      checkClassicLeadingAlignment(leadingButtons, anchorRect);
      checkClassicDragBandOcclusion(captionBand, captionRect, leadingButtons);
      checkClassicModePanels();
    };
    const checkCommon = () => {
      if (!frameEl.hasAttribute('data-sidebar-collapsed') && !shown(document.querySelector('[data-dsh-shell-mode-toggle="true"]'))) {
        issues.push('missing sidebar dock shell mode switch');
      }
      checkSurface();
      const sessionTabsEl = document.querySelector('[data-dsh-session-tabs]');
      if (!sessionTabsEl || !shown(sessionTabsEl)) {
        issues.push('missing visible session tab bar ([data-dsh-session-tabs])');
      } else {
        const tabsRect = sessionTabsEl.getBoundingClientRect();
        if (tabsRect && Number.isFinite(tabsRect.width) && tabsRect.width < 80) {
          issues.push(`session tab bar collapsed to width ${tabsRect.width.toFixed(1)}px < 80px`);
        }
      }
      const tabs = Array.from(document.querySelectorAll('[data-dsh-session-tab]'));
      if (tabs.length === 1 && !tabs[0].querySelector('[data-dsh-session-tab-close]')) {
        issues.push('single tab missing close button');
      }
      checkTabVerticalSymmetry(tabs);
      const captionBand = document.querySelector('[data-dshd-caption="band"]');
      const interactiveTopControls = [
        ...tabs.filter((el) => shown(el)),
        ...Array.from(document.querySelectorAll('[data-dsh-session-tab-new]')).filter((el) => shown(el)),
      ];
      for (const ctrl of interactiveTopControls) {
        checkControlOcclusion(ctrl, captionBand, 'desktopTabs');
      }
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
      const taskDeckToggle = outerHeader.querySelector('[data-bot-task-deck-toggle="true"]');
      const isRightbarNoneBotSession = Boolean(
        outerHeader.querySelector('[data-dsh-bots-conv-leading]')
        || document.querySelector('[data-dsh-bot-rightbar="none"]'),
      );
      const hasOverflow = shown(overflowBtn);
      if (!hasOverflow && !shown(outerHeader.querySelector('[data-desktop-trailing-bar]'))) {
        issues.push('missing active-session toolbar');
      }
      if (isRightbarNoneBotSession) {
        if (!shown(taskDeckToggle)) {
          issues.push('missing active bot session task deck toggle');
        }
        if (shown(rightbarBtn)) {
          issues.push('unexpected active-session header rightbar button on rightbar=none bot session');
        }
        const rightbarRegion = document.querySelector('[data-dsh-frame-region="rightbar"]');
        if (rightbarRegion) {
          const rbRect = rightbarRegion.getBoundingClientRect();
          if (shown(rightbarRegion) && rbRect && Number.isFinite(rbRect.width) && rbRect.width > 1) {
            issues.push(`rightbar=none bot session kept fixed rightbar track open (${rbRect.width.toFixed(1)}px)`);
          }
        }
      } else if (!shown(rightbarBtn)) {
        issues.push('missing active-session header rightbar button');
      }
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
      if (shown(document.querySelector('[data-bot-task-deck-toggle="true"]'))) {
        issues.push(`orphan bot task deck toggle visible in ${mode} mode`);
      }
      if (document.querySelector('[data-desktop-header-overflow-menu="true"]')) {
        issues.push(`orphan header overflow menu mounted in ${mode} mode`);
      }
      return false;
    };

    if (!isDesktopTabs) {
      checkClassicGeometry();
      return { skipped: false, ok: issues.length === 0, issues, hasOverflowBtn: false, layoutMode: 'classic' };
    }
    checkCommon();
    const hasOverflowBtn = mode === 'active' ? checkActive() : checkInactive();
    return { skipped: false, ok: issues.length === 0, issues, hasOverflowBtn, layoutMode: 'tabs' };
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
  const issues = Array.isArray(staticResult.issues) ? [...staticResult.issues] : [];
  const shouldProbeMenu = staticResult.layoutMode !== 'classic'
    && expectedMode === 'active'
    && options?.probeOverflowMenu !== false
    && staticResult.hasOverflowBtn === true;
  if (shouldProbeMenu) {
    const menuIssues = await probeOverflowCommandMenu(pageEval, wc);
    issues.push(...menuIssues);
  }
  const okLabel = staticResult.layoutMode === 'classic' ? `classic ${expectedMode} ok` : `${expectedMode} ok`;
  return {
    skipped: false,
    ok: issues.length === 0,
    detail: issues.join('; ') || okLabel,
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
