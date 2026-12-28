// The menu, inset and adjacent trigger follow the 3px spacing scale.
const EDGE = 12;
const GAP = 3;
const SUB_WIDTH = 196;

function clamp(value, min, max) {
  return Math.max(min, Math.min(value, max));
}

/** Keep the trigger clear. A long list scrolls on the side with the most space. */
export function targetMenuLayout({ anchor, width, height, viewportWidth, viewportHeight, above }) {
  const left = clamp(anchor.left, EDGE, viewportWidth - EDGE - width);
  const before = anchor.top - EDGE - GAP;
  const after = viewportHeight - EDGE - anchor.bottom - GAP;
  const upward = (above ? before : after) >= height ? above : before > after;
  const maxHeight = Math.max(0, upward ? before : after);
  const top = upward ? anchor.top - GAP - Math.min(maxHeight, height) : anchor.bottom + GAP;
  const right = left + width + GAP;
  const alternate = left - GAP - SUB_WIDTH;
  const side = right + SUB_WIDTH <= viewportWidth - EDGE ? right : alternate;
  return {
    primary: { left, top, maxHeight },
    side: side < EDGE ? null : side,
    bottom: upward ? anchor.top - GAP : null,
  };
}

export function targetSubmenuLayout({ primary, side, bottom }, rowOffset, height, viewportHeight) {
  // With no space beside the parent, replace its contents with one navigable level.
  if (side === null) {
    const top = bottom === null ? primary.top : bottom - Math.min(height, primary.maxHeight);
    return { ...primary, top };
  }
  const maxHeight = viewportHeight - 2 * EDGE;
  const top = clamp(primary.top + rowOffset - GAP, EDGE, viewportHeight - EDGE - Math.min(height, maxHeight));
  return { left: side, top, width: SUB_WIDTH, maxHeight };
}
