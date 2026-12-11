'use strict';

/**
 * Shared main-process window geometry guard: display visibility checks,
 * off-screen bounds clamping, display topology/metrics subscriptions, and
 * minimized-safe window presentation.
 */

const DISPLAY_CHANGE_EVENTS = Object.freeze([
  'display-metrics-changed',
  'display-removed',
  'display-added',
]);

const DEFAULT_MIN_VISIBLE_PX = 48;

/**
 * @typedef {{ x: number, y: number, width: number, height: number }} Rect
 */

/**
 * Check whether `rect` has finite coordinates and positive dimensions.
 * @param {unknown} rect
 * @returns {rect is Rect}
 */
function isValidRect(rect) {
  if (!rect || typeof rect !== 'object') {
    return false;
  }
  const candidate = /** @type {Record<string, unknown>} */ (rect);
  return Number.isFinite(candidate.x)
    && Number.isFinite(candidate.y)
    && Number.isFinite(candidate.width)
    && Number.isFinite(candidate.height)
    && /** @type {number} */ (candidate.width) > 0
    && /** @type {number} */ (candidate.height) > 0;
}

/**
 * Extract a valid workArea rectangle from an Electron Display object.
 * @param {any} display
 * @returns {Rect | null}
 */
function workAreaFromDisplay(display) {
  if (!display || typeof display !== 'object') {
    return null;
  }
  if (isValidRect(display.workArea)) {
    return {
      x: display.workArea.x,
      y: display.workArea.y,
      width: display.workArea.width,
      height: display.workArea.height,
    };
  }
  if (display.workAreaSize && Number.isFinite(display.workAreaSize.width) && Number.isFinite(display.workAreaSize.height)
    && display.workAreaSize.width > 0 && display.workAreaSize.height > 0) {
    return {
      x: 0,
      y: 0,
      width: display.workAreaSize.width,
      height: display.workAreaSize.height,
    };
  }
  return null;
}

/**
 * Collect active display work areas from Electron's `screen` module.
 * @param {any} screenApi
 * @param {Rect | null} [referenceRect]
 * @returns {Rect[]}
 */
function getDisplayWorkAreas(screenApi, referenceRect = null) {
  if (!screenApi || typeof screenApi !== 'object') {
    return [];
  }
  if (typeof screenApi.getAllDisplays === 'function') {
    const displays = screenApi.getAllDisplays();
    if (Array.isArray(displays)) {
      /** @type {Rect[]} */
      const areas = [];
      for (const display of displays) {
        const area = workAreaFromDisplay(display);
        if (area) areas.push(area);
      }
      return areas;
    }
  }
  const primary = typeof screenApi.getPrimaryDisplay === 'function'
    ? workAreaFromDisplay(screenApi.getPrimaryDisplay())
    : null;
  if (primary) {
    return [primary];
  }
  if (referenceRect && typeof screenApi.getDisplayMatching === 'function') {
    const matching = workAreaFromDisplay(screenApi.getDisplayMatching(referenceRect));
    if (matching) {
      return [matching];
    }
  }
  return [];
}

/**
 * Compute overlapping width and height between two rectangles.
 * @param {Rect} a
 * @param {Rect} b
 * @returns {{ width: number, height: number, area: number }}
 */
function rectIntersection(a, b) {
  const width = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x));
  const height = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
  return { width, height, area: width * height };
}

/**
 * Check whether `rect` has a meaningful visible intersection with at least one
 * active display work area.
 * @param {unknown} rect
 * @param {any} screenApi
 * @param {{ minVisiblePx?: number }} [options]
 * @returns {boolean}
 */
function isRectVisibleOnDisplays(rect, screenApi, options = {}) {
  if (!isValidRect(rect)) {
    return false;
  }
  const minVisiblePx = typeof options.minVisiblePx === 'number' && options.minVisiblePx > 0
    ? options.minVisiblePx
    : DEFAULT_MIN_VISIBLE_PX;
  const areas = getDisplayWorkAreas(screenApi, rect);
  for (const area of areas) {
    const overlap = rectIntersection(rect, area);
    const minW = Math.min(minVisiblePx, rect.width, area.width);
    const minH = Math.min(minVisiblePx, rect.height, area.height);
    if (overlap.width >= minW && overlap.height >= minH && overlap.area > 0) {
      return true;
    }
  }
  return false;
}

/**
 * Squared distance from a point to the nearest point inside a rectangle.
 * @param {number} px
 * @param {number} py
 * @param {Rect} area
 * @returns {number}
 */
function pointToRectDistanceSq(px, py, area) {
  const dx = Math.max(area.x - px, 0, px - (area.x + area.width));
  const dy = Math.max(area.y - py, 0, py - (area.y + area.height));
  return dx * dx + dy * dy;
}

/**
 * Pick the nearest active display work area for `rect` (preferring largest
 * intersection, then shortest distance from `rect`'s center).
 * @param {Rect} rect
 * @param {any} screenApi
 * @param {Rect | null} [fallbackWorkArea]
 * @returns {Rect | null}
 */
function findNearestWorkArea(rect, screenApi, fallbackWorkArea = null) {
  const areas = getDisplayWorkAreas(screenApi, rect);
  if (areas.length === 0) {
    const primary = typeof screenApi?.getPrimaryDisplay === 'function'
      ? workAreaFromDisplay(screenApi.getPrimaryDisplay())
      : null;
    if (primary) return primary;
    return isValidRect(fallbackWorkArea) ? fallbackWorkArea : null;
  }
  let bestOverlapArea = 0;
  /** @type {Rect | null} */
  let bestOverlap = null;
  for (const area of areas) {
    const overlap = rectIntersection(rect, area);
    if (overlap.area > bestOverlapArea) {
      bestOverlapArea = overlap.area;
      bestOverlap = area;
    }
  }
  if (bestOverlap) {
    return bestOverlap;
  }
  const cx = rect.x + rect.width / 2;
  const cy = rect.y + rect.height / 2;
  let nearest = areas[0];
  let bestDistSq = pointToRectDistanceSq(cx, cy, nearest);
  for (let i = 1; i < areas.length; i += 1) {
    const distSq = pointToRectDistanceSq(cx, cy, areas[i]);
    if (distSq < bestDistSq) {
      bestDistSq = distSq;
      nearest = areas[i];
    }
  }
  return nearest;
}

/**
 * Clamp a rectangle so it fits completely within `area`.
 * @param {Rect} rect
 * @param {Rect} area
 * @returns {Rect}
 */
function clampRectToWorkArea(rect, area) {
  const width = Math.min(Math.round(rect.width), Math.round(area.width));
  const height = Math.min(Math.round(rect.height), Math.round(area.height));
  const maxX = area.x + area.width - width;
  const maxY = area.y + area.height - height;
  const x = Math.min(Math.max(Math.round(rect.x), area.x), maxX);
  const y = Math.min(Math.max(Math.round(rect.y), area.y), maxY);
  return { x, y, width, height };
}

/**
 * Return `rect` if visible on an active display, or clamp it into the nearest
 * active display work area. Returns `null` when `rect` is invalid or no work
 * area can be resolved.
 * @param {unknown} rect
 * @param {any} screenApi
 * @param {{ fallbackWorkArea?: Rect | null, minVisiblePx?: number }} [options]
 * @returns {Rect | null}
 */
function clampRectToDisplays(rect, screenApi, options = {}) {
  if (!isValidRect(rect)) {
    return null;
  }
  if (isRectVisibleOnDisplays(rect, screenApi, options)) {
    return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
  }
  const area = findNearestWorkArea(rect, screenApi, options.fallbackWorkArea ?? null);
  if (!area) {
    return null;
  }
  return clampRectToWorkArea(rect, area);
}

/**
 * Reposition an off-screen BrowserWindow back into the nearest active display
 * work area. Returns `true` when `setBounds` was called.
 * @param {any} win
 * @param {any} screenApi
 * @param {{ fallbackWorkArea?: Rect | null, minVisiblePx?: number }} [options]
 * @returns {boolean}
 */
function clampWindowToDisplays(win, screenApi, options = {}) {
  if (!win || win.isDestroyed?.() || win.isMinimized?.() || win.isFullScreen?.()) {
    return false;
  }
  if (typeof win.getBounds !== 'function' || typeof win.setBounds !== 'function') {
    return false;
  }
  const bounds = win.getBounds();
  if (!isValidRect(bounds) || isRectVisibleOnDisplays(bounds, screenApi, options)) {
    return false;
  }
  const clamped = clampRectToDisplays(bounds, screenApi, options);
  if (!clamped) {
    return false;
  }
  win.setBounds(clamped);
  return true;
}

/**
 * Return true only when the window is in a normal visible state suitable for
 * recording `_dshNormalBounds`.
 * @param {any} win
 * @returns {boolean}
 */
function canCaptureNormalBounds(win) {
  if (!win || win.isDestroyed?.()) {
    return false;
  }
  if (win.isMinimized?.() || win.isFullScreen?.()) {
    return false;
  }
  if (typeof win.isVisible === 'function' && !win.isVisible()) {
    return false;
  }
  return true;
}

/**
 * Subscribe to `display-metrics-changed`, `display-removed`, and `display-added`
 * on Electron's `screen` module and return one idempotent cleanup function.
 * @param {any} screenApi
 * @param {(eventName: string, ...args: any[]) => void} onChange
 * @returns {() => void}
 */
function watchDisplayChanges(screenApi, onChange) {
  if (!screenApi || typeof screenApi.on !== 'function' || typeof onChange !== 'function') {
    return () => {};
  }
  /** @type {Array<[string, (...args: any[]) => void]>} */
  const subscriptions = [];
  for (const eventName of DISPLAY_CHANGE_EVENTS) {
    const listener = (/** @type {any[]} */ ...args) => onChange(eventName, ...args);
    screenApi.on(eventName, listener);
    subscriptions.push([eventName, listener]);
  }
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    for (const [eventName, listener] of subscriptions) {
      if (typeof screenApi.removeListener === 'function') {
        screenApi.removeListener(eventName, listener);
      } else if (typeof screenApi.off === 'function') {
        screenApi.off(eventName, listener);
      }
    }
  };
}

/**
 * Restore a minimized window before showing and focusing it.
 * @param {any} win
 * @param {{ activate?: boolean }} [options]
 * @returns {boolean}
 */
function presentWindow(win, { activate = true } = {}) {
  if (!win || win.isDestroyed?.()) {
    return false;
  }
  if (activate) {
    if (win.isMinimized?.()) {
      win.restore?.();
    }
    win.show?.();
    win.focus?.();
  } else {
    win.showInactive?.();
  }
  return true;
}

module.exports = {
  isValidRect,
  isRectVisibleOnDisplays,
  clampRectToDisplays,
  clampWindowToDisplays,
  canCaptureNormalBounds,
  watchDisplayChanges,
  presentWindow,
};
