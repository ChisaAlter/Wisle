'use strict';

/**
 * Convert host CSS pixels to Electron DIPs, independently of guest zoom and display DPI.
 * @param {Electron.WebContents} sender
 * @param {Electron.Rectangle & { radius?: number }} bounds
 */
function hostViewBounds(sender, bounds) {
  const zoom = sender.getZoomFactor?.() ?? 1;
  if (!bounds || zoom === 1) return bounds;
  const x = Math.round(bounds.x * zoom);
  const y = Math.round(bounds.y * zoom);
  return {
    x, y,
    width: Math.round((bounds.x + bounds.width) * zoom) - x,
    height: Math.round((bounds.y + bounds.height) * zoom) - y,
    ...(bounds.radius === undefined ? {} : { radius: Math.round(bounds.radius * zoom) }),
  };
}

module.exports = { hostViewBounds };
