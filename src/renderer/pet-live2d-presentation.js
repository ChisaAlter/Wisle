'use strict';

/** @type {{ x: number, y: number, w: number, h: number } | null} */
let lastPaintRect = null;
let lastFeedRect = null;
let lastParticleRect = null;
let lastBubbleRect = null;
let lastPanelRect = null;
let lastRigRect = null;
let lastFullClear = 0;
let needsFullClear = false;
/** @type {string | null | undefined} */
let lastPaintedStillName = undefined;
let renderLoopActive = false;
let paintRequested = false;
let windowOccluded = false;
/** @type {(() => void) | null} */
let wakeLoopFn = null;

// ── presentation scheduler ──
// Producers (inference completion, event handlers, settings pushes) mark the
// scene dirty instead of compositing it themselves. ONE owner decides when a
// presentation actually happens, so a presentation ceiling cannot be
// bypassed by a producer calling the painter directly — the exact defect
// that let the pet composite 87 times a second under a 15 ms budget.
function invalidate() {
  paintRequested = true;
  petPerf.bump('invalidate');
}

// Presentation budgets are diagnostics first: `null` means "use the shipped
// default". They are never persisted — a restart always returns to product
// behavior. The measurement script overrides them for one window and the
// script's `finally` restores them.
let presentCeilingOverride = null;   // presentations/second
let inferCeilingOverride = null;     // inference STARTS/second
let srEnabledOverride = null;        // boolean
function presentCeilingMs(/** @type {any} */ _now) {
  if (presentCeilingOverride !== null && presentCeilingOverride > 0) {
    return 1000 / presentCeilingOverride;
  }
  // Animation follows every display refresh. Only a deliberately applied
  // diagnostic override adds a presentation ceiling; power saving paces
  // inference without lowering animation quality.
  return 0;
}

// Inference START budget. At most one run is ever in flight; a skipped slot
// is dropped rather than queued, so a slow backend stays responsive instead
// of accumulating a backlog of catch-up frames.
function inferenceGapMs(now) {
  if (typeof sleeping === 'boolean' && sleeping) { return 1000; }
  if (powerSaving(now)) { return 110; }
  if (inferCeilingOverride !== null && inferCeilingOverride > 0) {
    return 1000 / inferCeilingOverride;
  }
  return 50;
}

// Diagnostic overrides for one measurement window. Never persisted; the
// caller restores them in a `finally`. Returns the applied values so the
// caller can prove restoration happened.
function __setPerfOverrides({ presentPerSecond, inferPerSecond, superResolution } = {}) {
  presentCeilingOverride = Number.isFinite(presentPerSecond) && presentPerSecond > 0
    ? presentPerSecond : null;
  inferCeilingOverride = Number.isFinite(inferPerSecond) && inferPerSecond > 0
    ? inferPerSecond : null;
  srEnabledOverride = typeof superResolution === 'boolean' ? superResolution : null;
  return {
    presentPerSecond: presentCeilingOverride,
    inferPerSecond: inferCeilingOverride,
    superResolution: srEnabledOverride,
    srReady,
  };
}

// ONE pending presentation, at most. `requestFrame()` is the only public way
// to ask for a paint; it never composites inline, so a burst of producers
// collapses into a single presentation on the next opportunity.
let presentScheduled = false;
function requestFrame() {
  invalidate();
  if (renderLoopActive) {
    if (wakeLoopFn) { wakeLoopFn(); }
    return;
  }
  if (presentScheduled) { return; }
  presentScheduled = true;
  const run = (now) => {
    presentScheduled = false;
    // Once mounted, the display loop owns the commit after state ticking.
    if (renderLoopActive) { return; }
    maybePresent(Number.isFinite(now) ? now : performance.now());
    if (paintRequested) { requestFrame(); }
  };
  if (typeof requestAnimationFrame === 'function') { petLifetime.frame(run); }
  else { petLifetime.timeout(run, 16); }
}

/**
 * True when an interactive or kinetic gesture demands 60fps updates.
 * @param {number} now
 * @returns {boolean}
 */
function hasActiveGestureCadence(now) {
  if (interactive || dragging || dragMoved || thrown) { return true; }
  if (stillAnimatingNow) { return true; }
  if (typeof sleeping === 'boolean' && sleeping) { return false; }
  if (stillCtl.entry && stillCtl.alpha > 0.01) { return true; }
  return (now - landT < 600) || (now - throwT < 950) || (now - idle.lastInteract < 3000);
}

/**
 * Determine active RAF tier: 60fps interactive active, 30fps normal idle,
 * 15fps sleeping/powerSave/occluded, or 0fps standby when static/hidden/paused.
 * @param {number} now
 * @param {boolean} paused
 * @param {boolean} [hasAvatarEngine]
 * @returns {{ fps: number, intervalMs: number, tier: 'standby' | 'low' | 'idle' | 'active' }}
 */
function resolveLoopCadence(now, paused, hasAvatarEngine) {
  if (paused || (typeof document !== 'undefined' && document.hidden)) {
    return { fps: 0, intervalMs: 0, tier: 'standby' };
  }
  if (hasActiveGestureCadence(now)) {
    return { fps: 60, intervalMs: 1000 / 60, tier: 'active' };
  }
  if (hasAvatarEngine === false && !paintRequested && !hasPendingDirtyRect()) {
    return { fps: 0, intervalMs: 0, tier: 'standby' };
  }
  if ((typeof sleeping === 'boolean' && sleeping) || powerSaving(now) || windowOccluded) {
    return { fps: 15, intervalMs: 1000 / 15, tier: 'low' };
  }
  return { fps: 30, intervalMs: 1000 / 30, tier: 'idle' };
}

// The single presentation gate. `now` is the rAF timestamp when available.
let lastPresentAt = -Infinity;
let presentSuppressed = 0;
function maybePresent(now) {
  if (!paintRequested) { return; }
  const gap = presentCeilingMs(now);
  if (now - lastPresentAt < gap) {
    // Too soon: remember that it is due so the rAF loop presents it as soon
    // as the budget allows, instead of dropping the request.
    presentSuppressed += 1;
    petPerf.bump('presentSuppressed');
    return;
  }
  lastPresentAt = now;
  paintRequested = false;
  paintFrame();
}

/** @returns {boolean} */
function hasPendingDirtyRect() {
  return Boolean(lastPaintRect || lastFeedRect || lastParticleRect || lastBubbleRect || lastPanelRect);
}

/** @param {any} activeStill */
function hasVisibleCanvasState(activeStill) {
  return Boolean(painted || activeStill || feed || particles.length || bubble || panel
    || hasPendingDirtyRect());
}

function syncIdleSurfaceRegions() {
  if (chatRect || chatFeedbackRect || surfaceRegionKey) {
    reportSurfaceRegions();
  }
}

/**
 * Compute tight character dirty rect clamped to the viewport.
 * @returns {{ x: number, y: number, w: number, h: number }}
 */
function characterDirtyRect() {
  const b = petBodyBounds();
  const pad = 24;
  const x = Math.floor(Math.min(drawPos.x, b.x)) - pad;
  const y = Math.floor(Math.min(drawPos.y, b.y)) - pad;
  const right = Math.ceil(Math.max(drawPos.x + petW(), b.right)) + pad;
  const bottom = Math.ceil(Math.max(drawPos.y + petH(), b.bottom)) + pad;
  const vw = window.innerWidth || (x + 1);
  const vh = window.innerHeight || (y + 1);
  const cx0 = Math.max(0, x);
  const cy0 = Math.max(0, y);
  const cx1 = Math.min(vw, right);
  const cy1 = Math.min(vh, bottom);
  return { x: cx0, y: cy0, w: Math.max(1, cx1 - cx0), h: Math.max(1, cy1 - cy0) };
}

/**
 * Compare two integer rectangles to avoid duplicate clearRect passes.
 * @param {{ x: number, y: number, w: number, h: number } | null} a
 * @param {{ x: number, y: number, w: number, h: number } | null} b
 * @returns {boolean}
 */
function sameDirtyRect(a, b) {
  return Boolean(a && b && a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h);
}

/**
 * @param {{ x: number, y: number, w: number, h: number }} target
 * @param {{ x: number, y: number, right: number, bottom: number }} bounds
 */
function unionClearBounds(target, bounds) {
  const ux = Math.min(target.x, Math.floor(bounds.x));
  const uy = Math.min(target.y, Math.floor(bounds.y));
  target.w = Math.max(target.x + target.w, Math.ceil(bounds.right)) - ux;
  target.h = Math.max(target.y + target.h, Math.ceil(bounds.bottom)) - uy;
  target.x = ux;
  target.y = uy;
}

/**
 * @param {boolean} didFullClear
 * @param {{ x: number, y: number, w: number, h: number }} clearBox
 */
function clearDirtyRegions(didFullClear, clearBox) {
  if (didFullClear) {
    lastFeedRect = null;
    lastParticleRect = null;
    lastBubbleRect = null;
    lastPanelRect = null;
    return;
  }
  const prevPaint = lastPaintRect;
  let clearedSame = false;
  if (rig.ready && prevPaint) {
    unionClearBounds(clearBox, {
      x: prevPaint.x,
      y: prevPaint.y,
      right: prevPaint.x + prevPaint.w,
      bottom: prevPaint.y + prevPaint.h,
    });
  } else if (prevPaint) {
    ctx2d.clearRect(prevPaint.x, prevPaint.y, prevPaint.w, prevPaint.h);
    clearedSame = sameDirtyRect(prevPaint, clearBox);
  }
  if (lastFeedRect) {
    ctx2d.clearRect(lastFeedRect.x, lastFeedRect.y, lastFeedRect.w, lastFeedRect.h);
    lastFeedRect = null;
  }
  if (lastParticleRect) {
    ctx2d.clearRect(lastParticleRect.x, lastParticleRect.y, lastParticleRect.w, lastParticleRect.h);
    lastParticleRect = null;
  }
  if (lastBubbleRect) {
    ctx2d.clearRect(lastBubbleRect.x, lastBubbleRect.y, lastBubbleRect.w, lastBubbleRect.h);
    lastBubbleRect = null;
  }
  if (lastPanelRect) {
    ctx2d.clearRect(lastPanelRect.x, lastPanelRect.y, lastPanelRect.w, lastPanelRect.h);
    lastPanelRect = null;
  }
  if (!clearedSame) {
    ctx2d.clearRect(clearBox.x, clearBox.y, clearBox.w, clearBox.h);
  }
}

function paintFrame() {
  const perfStart = petPerf.enabled ? performance.now() : 0;
  const liveAlpha = (session || rig.ready) ? 1 : 1 - stillCtl.alpha;
  // A mount/resize invalidation can arrive before the first model image.
  // Commit only visible ink or cleanup; an empty live scene has nothing to
  // upload while that first inference is still in flight.
  const activeStill = stillCtl.entry && stillCtl.alpha > 0.01;
  if (!hasVisibleCanvasState(activeStill)) {
    syncIdleSurfaceRegions();
    return;
  }
  const nowMs = performance.now();
  // Full-surface clear only on state swaps (`stillCtl.name` change) or
  // explicit recovery (and canvas resize in `resizeCanvas`). Steady animation
  // on both live and rig paths clears only the tight unioned dirty regions.
  if (lastPaintedStillName === undefined) {
    lastPaintedStillName = stillCtl.name;
  } else if (stillCtl.name !== lastPaintedStillName) {
    lastPaintedStillName = stillCtl.name;
    needsFullClear = true;
  }
  let didFullClear = false;
  if (needsFullClear) {
    needsFullClear = false;
    lastFullClear = nowMs;
    didFullClear = true;
    const clearStart = petPerf.enabled ? performance.now() : 0;
    ctx2d.clearRect(0, 0, window.innerWidth, window.innerHeight);
    petPerf.bump('fullSurfaceClear');
    if (petPerf.enabled) { petPerf.record('fullClear', performance.now() - clearStart); }
  }
  // Compute tight character bounding rect (rig AABB or body bounds) so only
  // the dirty character region is cleared and redrawn — zero blind full clears.
  const rect = rig.ready ? rigDirtyRect() : characterDirtyRect();
  // A hanging still is drawn at the cursor, which can sit far from drawPos
  // — union its real rect into the clear region or it smears.
  if (stillCtl.entry && stillCtl.alpha > 0.01) {
    const sb = stillDrawRect();
    const ux = Math.min(rect.x, Math.floor(sb.x) - 4);
    const uy = Math.min(rect.y, Math.floor(sb.y) - 4);
    rect.w = Math.max(rect.x + rect.w, Math.ceil(sb.right) + 4) - ux;
    rect.h = Math.max(rect.y + rect.h, Math.ceil(sb.bottom) + 4) - uy;
    rect.x = ux;
    rect.y = uy;
  }
  // Union previous rig/paint bounds into the dirty clear region without
  // mutating `rect` itself so `lastPaintRect` does not grow across frames.
  const clearBox = { x: rect.x, y: rect.y, w: rect.w, h: rect.h };
  if (rig.ready && lastRigRect) {
    unionClearBounds(clearBox, lastRigRect);
  }
  // ALL clears first, then all draws — a clear after a draw erases part of
  // the character (the spray band once cut her in half).
  clearDirtyRegions(didFullClear, clearBox);
  // The falling bowl lives outside the pet rect — it needs its own cleared
  // column spanning the whole drop path, or each frame's bowl smears down
  // the screen into a capsule-shaped streak.
  if (feed) {
    const fr = {
      x: Math.floor(feed.bowlX) - 32,
      y: Math.floor(feed.groundY) - 300,
      w: 64,
      h: 340,
    };
    if (!didFullClear) {
      ctx2d.clearRect(fr.x, fr.y, fr.w, fr.h);
    }
    lastFeedRect = fr;
  }
  // Particles roam beyond the pet rect — same rule: their union rect must
  // be cleared up front or they streak.
  if (particles.length) {
    let px0 = 1e9; let py0 = 1e9; let px1 = -1e9; let py1 = -1e9;
    for (const p of particles) {
      if (p.x < px0) { px0 = p.x; }
      if (p.x > px1) { px1 = p.x; }
      if (p.y < py0) { py0 = p.y; }
      if (p.y > py1) { py1 = p.y; }
    }
    // Stars sway 18px then draw a 14px glyph to its right; include that
    // entire ink and antialiasing, not just the particle's nominal center.
    lastParticleRect = {
      x: Math.floor(px0) - 36, y: Math.floor(py0) - 36,
      w: Math.ceil(px1 - px0) + 72, h: Math.ceil(py1 - py0) + 72,
    };
    if (!didFullClear) {
      ctx2d.clearRect(lastParticleRect.x, lastParticleRect.y, lastParticleRect.w, lastParticleRect.h);
    }
  }
  if (feed) {
    (feed.kind === 'token' ? drawToken : drawBowl)(feed.bowlX, feed.bowlY, 1);
  }
  if (session) {
    // Live path: every state rides the THA4 frame — face deforms for real,
    // poses are whole-frame transforms, and there is no seam to show.
    if (painted) {
      drawLive();
    }
  } else if (rig.ready) {
    blitRig();
  } else {
    if (painted && liveAlpha > 0.01) {
      const opacity = Math.max(0.3, Math.min(1, settings.opacity || 1));
      ctx2d.globalAlpha = liveAlpha * opacity;
      if (facing < 0) {
        // Wander facing: mirror her about the draw rect's own center.
        ctx2d.save();
        ctx2d.translate(drawPos.x + petW(), drawPos.y);
        ctx2d.scale(-1, 1);
        ctx2d.drawImage(outCanvas, CROP.x, CROP.y, CROP.w, CROP.h, 0, 0, petW(), petH());
        ctx2d.restore();
      } else {
        ctx2d.drawImage(outCanvas, CROP.x, CROP.y, CROP.w, CROP.h, drawPos.x, drawPos.y, petW(), petH());
      }
      ctx2d.globalAlpha = 1;
    }
    if (stillCtl.entry && stillCtl.entry.img && stillCtl.alpha > 0.01) {
      drawStill(stillCtl.entry, stillCtl.alpha * Math.max(0.3, Math.min(1, settings.opacity || 1)),
        performance.now() / 1000);
    }
  }
  if (particles.length) {
    drawParticles(performance.now());
  }
  lastBubbleRect = blitBubble(performance.now()) || null;
  // The card rides a cached raster — one clearRect + one drawImage per frame
  // instead of ~270 lines of text metrics and gradient fills.
  lastPanelRect = blitPanel() || null;
  lastPaintRect = rect;
  lastRigRect = rig.ready && stillCtl.entry && stillCtl.alpha > 0.01
    ? stillDrawRect()
    : null;
  reportSurfaceRegions();
  if (petPerf.enabled) { petPerf.record('paint', performance.now() - perfStart); }
}

