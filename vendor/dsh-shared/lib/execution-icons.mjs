// Shared 24×24 outlines for session locations and teammate avatar badges.
export const cloudPath = 'M6.65 18.75h11.3a4.2 4.2 0 0 0 .04-8.4 6.05 6.05 0 0 0-11.86-1.23 4.83 4.83 0 0 0 .52 9.63Z';
export const laptopPath = 'M20 16V7a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v9m16 0H4m16 0 1.28 2.55a1 1 0 0 1-.9 1.45H3.62a1 1 0 0 1-.9-1.45L4 16';
export const smallLaptopPath = 'M4.2 16.4V6.6A1.6 1.6 0 0 1 5.8 5h12.4a1.6 1.6 0 0 1 1.6 1.6v9.8L22 19H2zM4.2 16.4h15.6';

export const ICON_VIEWBOX = '0 0 24 24';
export const ICON_STROKE_WIDTH = 1.5;
export const ICON_STROKE_LINECAP = 'round';
export const ICON_STROKE_LINEJOIN = 'round';
export const MICRO_BADGE_MAX_PX = 14;

/**
 * Canonical SVG attributes for Wisle-owned execution/status icons.
 * Uses 24x24 viewBox, round caps/joins, and 1.5px stroke.
 * Apply `executionIconPathProps` on child `<path>` elements for micro badges
 * (`vectorEffect: 'non-scaling-stroke'` does not inherit from `<svg>`).
 * @param {{ size?: number, strokeWidth?: number }} [options]
 */
export function executionIconSvgProps({ size = 16, strokeWidth = ICON_STROKE_WIDTH } = {}) {
  return {
    width: size,
    height: size,
    viewBox: ICON_VIEWBOX,
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth,
    strokeLinecap: ICON_STROKE_LINECAP,
    strokeLinejoin: ICON_STROKE_LINEJOIN,
  };
}

/**
 * Canonical `<path>` attributes for Wisle-owned execution/status icons.
 * Applies `non-scaling-stroke` on micro badges (<= 14px) so stroke outlines
 * remain crisp across DPRs without relying on non-inheriting `<svg>` attributes.
 * @param {{ size?: number, micro?: boolean }} [options]
 */
export function executionIconPathProps({ size = 16, micro = size <= MICRO_BADGE_MAX_PX } = {}) {
  return {
    vectorEffect: micro ? 'non-scaling-stroke' : undefined,
  };
}
