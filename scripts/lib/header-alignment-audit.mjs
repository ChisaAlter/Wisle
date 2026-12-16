// Real-browser DOM geometry + rendered pixel ink-center alignment audit for
// compact single-row desktop header bars (zero third-party dependencies).
import zlib from 'node:zlib';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * @typedef {'control' | 'avatar' | 'icon' | 'text' | 'dot' | 'divider' | 'pill'} HeaderItemKind
 */

/**
 * @typedef {{
 *   label: string,
 *   kind: HeaderItemKind,
 *   x: number,
 *   y: number,
 *   width: number,
 *   height: number,
 *   centerY: number,
 *   insidePill?: { top: number, bottom: number } | null,
 * }} HeaderDomItem
 */

/**
 * @typedef {{
 *   ok: boolean,
 *   reason?: string,
 *   selector: string,
 *   dpr: number,
 *   dark: boolean,
 *   locale: string,
 *   desktopSingleHeader: boolean,
 *   headerRect: { left: number, top: number, right: number, bottom: number, width: number, height: number },
 *   innerTop: number,
 *   innerBottom: number,
 *   innerHeight: number,
 *   innerCenterY: number,
 *   borderTopWidth: number,
 *   borderBottomWidth: number,
 *   controls: HeaderDomItem[],
 *   items: HeaderDomItem[],
 * }} HeaderDomSnapshot
 */

/**
 * @typedef {{
 *   label: string,
 *   kind: HeaderItemKind,
 *   domX: number,
 *   domWidth: number,
 *   domCenterY: number,
 *   inkTop: number,
 *   inkBottom: number,
 *   inkHeight: number,
 *   inkCenterY: number,
 *   topClearance: number,
 *   bottomClearance: number,
 *   clearanceDiff: number,
 *   centerOffset: number,
 *   inkPixelCount: number,
 * }} HeaderInkMeasurement
 */

/**
 * @typedef {{
 *   expectedControlHeight?: number,
 *   maxControlHeightDeltaPx?: number,
 *   maxDomCenterOffsetPx?: number,
 *   maxDomTextOffsetPx?: number,
 *   maxDomSpreadPx?: number,
 *   maxIconClearanceAsymmetryPx?: number,
 *   maxTextClearanceAsymmetryPx?: number,
 *   maxRowInkSpreadPx?: number,
 *   maxAdjacentTextIconDeltaPx?: number,
 * }} HeaderAlignmentThresholds
 */

const DEFAULT_ALIGNMENT_THRESHOLDS = Object.freeze({
  expectedControlHeight: 30,
  maxControlHeightDeltaPx: 0.5,
  maxDomCenterOffsetPx: 0.5,
  maxDomTextOffsetPx: 1.0,
  maxDomSpreadPx: 1.0,
  maxIconClearanceAsymmetryPx: 1.0,
  maxTextClearanceAsymmetryPx: 1.25,
  maxRowInkSpreadPx: 1.5,
  maxAdjacentTextIconDeltaPx: 1.0,
});

/**
 * @param {number} a
 * @param {number} b
 * @param {number} c
 * @returns {number}
 */
function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/**
 * Parse PNG IHDR metadata and collect IDAT payload buffers.
 * @param {Buffer} pngBuf
 * @returns {{ width: number, height: number, colorType: number, idats: Buffer[] }}
 */
function parsePngChunks(pngBuf) {
  if (!Buffer.isBuffer(pngBuf) || pngBuf.length < 33 || !pngBuf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('Input is not a valid PNG buffer');
  }
  const width = pngBuf.readUInt32BE(16);
  const height = pngBuf.readUInt32BE(20);
  const bitDepth = pngBuf[24];
  const colorType = pngBuf[25];
  const interlace = pngBuf[28];
  if (bitDepth !== 8) throw new Error(`Unsupported PNG bit depth ${bitDepth}`);
  if (interlace !== 0) throw new Error(`Unsupported interlaced PNG (${interlace})`);
  if (![0, 2, 4, 6].includes(colorType)) {
    throw new Error(`Unsupported PNG color type ${colorType}`);
  }
  /** @type {Buffer[]} */
  const idats = [];
  let offset = 8;
  while (offset + 12 <= pngBuf.length) {
    const length = pngBuf.readUInt32BE(offset);
    const type = pngBuf.subarray(offset + 4, offset + 8).toString('ascii');
    const dataEnd = offset + 8 + length;
    if (dataEnd + 4 > pngBuf.length) throw new Error(`Truncated PNG chunk ${type}`);
    if (type === 'IDAT') idats.push(pngBuf.subarray(offset + 8, dataEnd));
    else if (type === 'IEND') break;
    offset = dataEnd + 4;
  }
  if (idats.length === 0) throw new Error('PNG contains no IDAT chunks');
  return { width, height, colorType, idats };
}

/**
 * Reverse PNG row scanline filter in place into `currRow`.
 * @param {number} filter
 * @param {Buffer} inflated
 * @param {number} srcOffset
 * @param {Uint8Array} currRow
 * @param {Uint8Array} prevRow
 * @param {number} stride
 * @param {number} bpp
 * @param {boolean} hasPrev
 */
function unfilterRow(filter, inflated, srcOffset, currRow, prevRow, stride, bpp, hasPrev) {
  for (let i = 0; i < stride; i += 1) {
    const raw = inflated[srcOffset + i];
    const a = i >= bpp ? currRow[i - bpp] : 0;
    const b = hasPrev ? prevRow[i] : 0;
    const c = i >= bpp && hasPrev ? prevRow[i - bpp] : 0;
    let delta = 0;
    if (filter === 1) delta = a;
    else if (filter === 2) delta = b;
    else if (filter === 3) delta = (a + b) >> 1;
    else if (filter === 4) delta = paethPredictor(a, b, c);
    else if (filter !== 0) throw new Error(`Unsupported PNG filter ${filter}`);
    currRow[i] = (raw + delta) & 0xff;
  }
}

/**
 * Copy one unfiltered row into RGBA output buffer.
 * @param {Uint8Array} row
 * @param {Uint8Array} rgba
 * @param {number} y
 * @param {number} width
 * @param {number} colorType
 */
function copyRowToRgba(row, rgba, y, width, colorType) {
  const dstBase = y * width * 4;
  if (colorType === 6) {
    rgba.set(row, dstBase);
    return;
  }
  for (let x = 0; x < width; x += 1) {
    const di = dstBase + x * 4;
    if (colorType === 2) {
      rgba[di] = row[x * 3];
      rgba[di + 1] = row[x * 3 + 1];
      rgba[di + 2] = row[x * 3 + 2];
      rgba[di + 3] = 255;
    } else if (colorType === 4) {
      rgba[di] = row[x * 2];
      rgba[di + 1] = row[x * 2];
      rgba[di + 2] = row[x * 2];
      rgba[di + 3] = row[x * 2 + 1];
    } else {
      rgba[di] = row[x];
      rgba[di + 1] = row[x];
      rgba[di + 2] = row[x];
      rgba[di + 3] = 255;
    }
  }
}

/**
 * Decode an 8-bit non-interlaced PNG buffer into tightly packed RGBA bytes.
 * @param {Buffer} pngBuf
 * @returns {{ width: number, height: number, data: Uint8Array }}
 */
export function decodePngRgba(pngBuf) {
  const { width, height, colorType, idats } = parsePngChunks(pngBuf);
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : 1;
  const stride = width * bpp;
  const inflated = zlib.inflateSync(Buffer.concat(idats));
  if (inflated.length < height * (stride + 1)) {
    throw new Error(`PNG image data truncated (${inflated.length} < ${height * (stride + 1)})`);
  }
  const rgba = new Uint8Array(width * height * 4);
  let prevRow = new Uint8Array(stride);
  let currRow = new Uint8Array(stride);
  for (let y = 0; y < height; y += 1) {
    const rowOffset = y * (stride + 1);
    unfilterRow(inflated[rowOffset], inflated, rowOffset + 1, currRow, prevRow, stride, bpp, y > 0);
    copyRowToRgba(currRow, rgba, y, width, colorType);
    const swap = prevRow;
    prevRow = currRow;
    currRow = swap;
  }
  return { width, height, data: rgba };
}

/**
 * Browser-side DOM measurement function for Playwright `page.evaluate(collectHeaderRowDomMetrics, opts)`
 * or Electron `pageEval(wc, collectHeaderRowDomMetrics, opts)`. Must remain self-contained (zero outer closures).
 * @param {{ headerSelector?: string }} [options]
 * @returns {HeaderDomSnapshot}
 */
export function collectHeaderRowDomMetrics(options = {}) {
  const selector = options?.headerSelector || '[data-dsh-header][data-desktop-single-header="true"], [data-dsh-header]';
  const isVisible = (/** @type {Element | null} */ el) => {
    if (!el) return false;
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || Number.parseFloat(style.opacity) <= 0.02) {
      return false;
    }
    const r = el.getBoundingClientRect();
    return r.width > 0.5 && r.height > 0.5;
  };
  const makeBox = (/** @type {string} */ label, /** @type {HeaderItemKind} */ kind, /** @type {DOMRect} */ r, /** @type {{ top: number, bottom: number } | null} */ insidePill = null) => ({
    label,
    kind,
    x: r.left,
    y: r.top,
    width: r.width,
    height: r.height,
    centerY: (r.top + r.bottom) / 2,
    ...(insidePill ? { insidePill } : {}),
  });
  const findEnclosingPill = (/** @type {Element[]} */ pillEls, /** @type {Element} */ el) => {
    for (const pill of pillEls) {
      if (pill.contains(el) && pill !== el) {
        const pr = pill.getBoundingClientRect();
        return { top: pr.top, bottom: pr.bottom };
      }
    }
    return null;
  };
  const collectControls = (/** @type {Element} */ header, /** @type {Element[]} */ pillEls) => {
    /** @type {HeaderDomItem[]} */
    const out = [];
    for (const pill of pillEls) {
      const label = pill.getAttribute('data-open-target') ? 'pill:open-target' : 'pill:git-toolbar';
      out.push(makeBox(label, 'control', pill.getBoundingClientRect()));
    }
    for (const btn of Array.from(header.querySelectorAll('button, [role="tab"], [role="button"]'))) {
      if (!isVisible(btn) || findEnclosingPill(pillEls, btn)) continue;
      const r = btn.getBoundingClientRect();
      if (r.height < 14 || r.width < 14) continue;
      const raw = btn.getAttribute('aria-label') || btn.getAttribute('title') || btn.textContent || 'button';
      out.push(makeBox(raw.trim().replace(/\s+/g, ' ').slice(0, 32), 'control', r));
    }
    return out.sort((a, b) => a.x - b.x);
  };
  const collectNonTextItems = (/** @type {Element} */ header, /** @type {Element[]} */ pillEls) => {
    /** @type {HeaderDomItem[]} */
    const out = [];
    for (const pill of pillEls) {
      const label = pill.getAttribute('data-open-target') ? 'pill:open-target' : 'pill:git-toolbar';
      out.push(makeBox(label, 'pill', pill.getBoundingClientRect()));
    }
    for (const av of Array.from(header.querySelectorAll('.dsh-bots-avatar-wrap, [data-dsh-session-tab-leading]'))) {
      if (isVisible(av)) out.push(makeBox('avatar', 'avatar', av.getBoundingClientRect()));
    }
    for (const sep of Array.from(header.querySelectorAll('.dsh-bots-conv-actions-sep, [class*="singleRowDivider"]'))) {
      if (isVisible(sep)) out.push(makeBox('divider', 'divider', sep.getBoundingClientRect()));
    }
    for (const svg of Array.from(header.querySelectorAll('svg'))) {
      if (!isVisible(svg)) continue;
      if (svg.closest('.dsh-bots-avatar-wrap, .dsh-bots-avatar-dot, .dsh-bots-conv-icon-badge')) continue;
      const r = svg.getBoundingClientRect();
      if (r.width < 6 || r.height < 6) continue;
      const owner = svg.closest('button, [role="button"]');
      const iconName = svg.getAttribute('data-icon')
        || owner?.getAttribute('data-panel-toggle')
        || owner?.getAttribute('data-dsh-bots-conv-action')
        || owner?.getAttribute('aria-label')
        || 'svg';
      out.push(makeBox(`icon:${String(iconName).trim().slice(0, 28)}`, 'icon', r, findEnclosingPill(pillEls, svg)));
    }
    return out;
  };
  const collectTextItems = (/** @type {Element} */ header, /** @type {DOMRect} */ hRect, /** @type {Element[]} */ pillEls) => {
    /** @type {HeaderDomItem[]} */
    const out = [];
    const walker = document.createTreeWalker(header, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const raw = (node.textContent || '').trim();
      const parent = node.parentElement;
      if (!raw || !parent || !isVisible(parent)) continue;
      if (parent.closest('.dsh-bots-avatar-wrap, .dsh-bots-conv-icon-badge')) continue;
      const pStyle = getComputedStyle(parent);
      const pRect = parent.getBoundingClientRect();
      if (pRect.width <= 2 || pRect.height <= 2 || pStyle.clipPath.includes('50%')) continue;
      if (Number.parseFloat(pStyle.fontSize) < 1 || pStyle.color === 'rgba(0, 0, 0, 0)') continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      const r = range.getBoundingClientRect();
      if (r.width < 1 || r.height < 4 || r.right <= hRect.left || r.left >= hRect.right) continue;
      const isDot = raw === '·' || raw === '•' || raw === '/';
      const label = isDot ? `dot:${raw}` : `text:${raw.slice(0, 24)}`;
      out.push(makeBox(label, isDot ? 'dot' : 'text', r, findEnclosingPill(pillEls, parent)));
    }
    return out;
  };

  const candidates = Array.from(document.querySelectorAll(selector));
  const header = candidates.find((el) => isVisible(el) && !el.parentElement?.closest('[data-dsh-header]'))
    || candidates.find((el) => isVisible(el))
    || null;
  const dpr = window.devicePixelRatio || 1;
  const dark = Boolean(document.body && document.body.hasAttribute('data-ds-dark-theme'));
  const locale = (document.documentElement?.getAttribute('lang') || navigator.language || '').trim();
  if (!header) {
    return {
      ok: false,
      reason: `header not found or hidden (${selector})`,
      selector,
      dpr,
      dark,
      locale,
      desktopSingleHeader: false,
      headerRect: { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 },
      innerTop: 0,
      innerBottom: 0,
      innerHeight: 0,
      innerCenterY: 0,
      borderTopWidth: 0,
      borderBottomWidth: 0,
      controls: [],
      items: [],
    };
  }

  const hRect = header.getBoundingClientRect();
  const hStyle = getComputedStyle(header);
  const borderTopWidth = Number.parseFloat(hStyle.borderTopWidth) || 0;
  const borderBottomWidth = Number.parseFloat(hStyle.borderBottomWidth) || 0;
  const innerTop = hRect.top + borderTopWidth;
  const innerBottom = hRect.bottom - borderBottomWidth;
  const pillEls = Array.from(header.querySelectorAll('[data-open-target], [data-git-toolbar]')).filter(isVisible);
  const items = [...collectNonTextItems(header, pillEls), ...collectTextItems(header, hRect, pillEls)]
    .sort((a, b) => a.x - b.x);
  return {
    ok: true,
    selector,
    dpr,
    dark,
    locale,
    desktopSingleHeader: header.getAttribute('data-desktop-single-header') === 'true',
    headerRect: {
      left: hRect.left,
      top: hRect.top,
      right: hRect.right,
      bottom: hRect.bottom,
      width: hRect.width,
      height: hRect.height,
    },
    innerTop,
    innerBottom,
    innerHeight: innerBottom - innerTop,
    innerCenterY: (innerTop + innerBottom) / 2,
    borderTopWidth,
    borderBottomWidth,
    controls: collectControls(header, pillEls),
    items,
  };
}

/**
 * Check control heights and DOM vertical centering for header controls.
 * @param {HeaderDomSnapshot} snapshot
 * @param {Required<HeaderAlignmentThresholds>} cfg
 * @param {string[]} violations
 */
function collectControlDomViolations(snapshot, cfg, violations) {
  for (const ctrl of snapshot.controls) {
    if (snapshot.desktopSingleHeader) {
      const strict30 = ctrl.label.startsWith('pill:')
        || ctrl.label.includes('·')
        || ctrl.height >= 29;
      if (strict30 && Math.abs(ctrl.height - cfg.expectedControlHeight) > cfg.maxControlHeightDeltaPx) {
        violations.push(
          `control "${ctrl.label}" height ${ctrl.height.toFixed(2)}px != ${cfg.expectedControlHeight}px (±${cfg.maxControlHeightDeltaPx}px)`,
        );
      } else if (ctrl.height < 26 || ctrl.height > 32) {
        violations.push(`control "${ctrl.label}" height ${ctrl.height.toFixed(2)}px outside 26..32px single-row band`);
      }
    }
    const offset = ctrl.centerY - snapshot.innerCenterY;
    if (Math.abs(offset) > cfg.maxDomCenterOffsetPx) {
      violations.push(
        `control "${ctrl.label}" DOM centerY offset ${offset.toFixed(2)}px exceeds ±${cfg.maxDomCenterOffsetPx}px`,
      );
    }
  }
}

/**
 * Evaluate DOM-level vertical alignment & uniform control geometry for a header snapshot.
 * @param {HeaderDomSnapshot} snapshot
 * @param {HeaderAlignmentThresholds} [thresholds]
 * @returns {{ ok: boolean, violations: string[] }}
 */
export function evaluateHeaderDomAlignment(snapshot, thresholds = {}) {
  const cfg = { ...DEFAULT_ALIGNMENT_THRESHOLDS, ...thresholds };
  /** @type {string[]} */
  const violations = [];
  if (!snapshot?.ok) {
    violations.push(snapshot?.reason || 'header DOM snapshot failed');
    return { ok: false, violations };
  }
  if (snapshot.innerHeight <= 0) {
    violations.push(`header innerHeight=${snapshot.innerHeight.toFixed(2)}px must be positive`);
    return { ok: false, violations };
  }
  if (snapshot.desktopSingleHeader && Math.abs(snapshot.borderTopWidth - snapshot.borderBottomWidth) > 0.01) {
    violations.push(
      `single-row header has asymmetric layout border (top=${snapshot.borderTopWidth}px, bottom=${snapshot.borderBottomWidth}px)`,
    );
  }
  collectControlDomViolations(snapshot, cfg, violations);
  /** @type {number[]} */
  const nonTextCenters = [];
  for (const item of snapshot.items) {
    const offset = item.centerY - snapshot.innerCenterY;
    if (item.kind === 'text') {
      if (Math.abs(offset) > cfg.maxDomTextOffsetPx) {
        violations.push(
          `${item.label} DOM text range centerY offset ${offset.toFixed(2)}px exceeds ±${cfg.maxDomTextOffsetPx}px`,
        );
      }
    } else if (item.kind !== 'dot') {
      nonTextCenters.push(item.centerY);
      if (Math.abs(offset) > cfg.maxDomCenterOffsetPx) {
        violations.push(
          `${item.label} DOM centerY offset ${offset.toFixed(2)}px exceeds ±${cfg.maxDomCenterOffsetPx}px`,
        );
      }
    }
  }
  if (nonTextCenters.length >= 2) {
    const spread = Math.max(...nonTextCenters) - Math.min(...nonTextCenters);
    if (spread > cfg.maxDomSpreadPx) {
      violations.push(`header DOM non-text centerY spread ${spread.toFixed(2)}px exceeds ${cfg.maxDomSpreadPx}px`);
    }
  }
  return { ok: violations.length === 0, violations };
}

/**
 * Compute median of a numeric array.
 * @param {number[]} values
 * @returns {number}
 */
function median(values) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

/**
 * Sample per-scanline background RGB from empty interior columns of the header bar
 * so both solid surfaces and subtle vertical gradient backdrops subtract cleanly.
 * @param {{ width: number, height: number, data: Uint8Array }} img
 * @param {HeaderDomSnapshot} snapshot
 * @param {number} originX
 * @param {number} originY
 * @param {number} dpr
 * @returns {{ rowBg: Array<[number, number, number]>, centerBg: [number, number, number], occupied: Uint8Array }}
 */
function sampleHeaderRowBackgrounds(img, snapshot, originX, originY, dpr) {
  const occupied = new Uint8Array(img.width);
  for (const item of [...snapshot.controls, ...snapshot.items]) {
    const x0 = Math.max(0, Math.floor((item.x - originX - 2) * dpr));
    const x1 = Math.min(img.width - 1, Math.ceil((item.x + item.width - originX + 2) * dpr));
    for (let x = x0; x <= x1; x += 1) occupied[x] = 1;
  }
  const margin = Math.round(4 * dpr);
  const step = Math.max(1, Math.floor(img.width / 160));
  /** @type {number[]} */
  const freeXs = [];
  for (let x = margin; x < img.width - margin; x += step) {
    if (!occupied[x]) freeXs.push(x);
  }
  if (freeXs.length === 0) {
    for (let x = 0; x < img.width; x += step) freeXs.push(x);
  }
  /** @type {Array<[number, number, number]>} */
  const rowBg = [];
  for (let y = 0; y < img.height; y += 1) {
    /** @type {number[]} */
    const rs = [];
    /** @type {number[]} */
    const gs = [];
    /** @type {number[]} */
    const bs = [];
    for (const x of freeXs) {
      const idx = (y * img.width + x) * 4;
      rs.push(img.data[idx]);
      gs.push(img.data[idx + 1]);
      bs.push(img.data[idx + 2]);
    }
    rowBg.push([Math.round(median(rs)), Math.round(median(gs)), Math.round(median(bs))]);
  }
  const midY = Math.max(0, Math.min(img.height - 1, Math.floor(img.height / 2)));
  return { rowBg, centerBg: rowBg[midY] ?? [255, 255, 255], occupied };
}

/**
 * Sample median RGB across clear flanking columns near `[px0, px1]` at scanline `y`.
 * @param {{ width: number, data: Uint8Array }} img
 * @param {Uint8Array} occupied
 * @param {number} px0
 * @param {number} px1
 * @param {number} dpr
 * @returns {number[]}
 */
function findLocalClearColumns(img, occupied, px0, px1, dpr) {
  const pad = Math.max(2, Math.round(2 * dpr));
  const reach = Math.max(12, Math.round(32 * dpr));
  /** @type {number[]} */
  const cols = [];
  for (let x = Math.max(0, px0 - pad); x >= Math.max(0, px0 - reach) && cols.length < 8; x -= 1) {
    if (!occupied[x]) cols.push(x);
  }
  for (let x = Math.min(img.width - 1, px1 + pad); x <= Math.min(img.width - 1, px1 + reach) && cols.length < 16; x += 1) {
    if (!occupied[x]) cols.push(x);
  }
  return cols;
}

/**
 * @param {{ width: number, data: Uint8Array }} img
 * @param {number[]} cols
 * @param {number} y
 * @param {[number, number, number]} fallback
 * @returns {[number, number, number]}
 */
function sampleColumnsBg(img, cols, y, fallback) {
  if (cols.length < 2) return fallback;
  const rs = [], gs = [], bs = [];
  for (const x of cols) {
    const idx = (y * img.width + x) * 4;
    rs.push(img.data[idx]); gs.push(img.data[idx + 1]); bs.push(img.data[idx + 2]);
  }
  return [Math.round(median(rs)), Math.round(median(gs)), Math.round(median(bs))];
}

/**
 * Measure the ink bounding box of one DOM item in the decoded header RGBA image.
 * @param {{ width: number, height: number, data: Uint8Array }} img
 * @param {HeaderDomItem} item
 * @param {Array<[number, number, number]>} rowBg
 * @param {Uint8Array} occupied
 * @param {{ originX: number, originY: number, dpr: number, innerTopPx: number, innerBottomPx: number }} geom
 * @returns {HeaderInkMeasurement | null}
 */
function measureItemInk(img, item, rowBg, occupied, geom) {
  const { originX, originY, dpr, innerTopPx, innerBottomPx } = geom;
  const xPad = item.kind === 'divider' || item.kind === 'pill' ? 1 : 0;
  const px0 = Math.max(0, Math.floor((item.x - originX - xPad) * dpr));
  const px1 = Math.min(img.width - 1, Math.ceil((item.x + item.width - originX + xPad) * dpr));
  if (px1 < px0) return null;

  const localCols = findLocalClearColumns(img, occupied, px0, px1, dpr);
  const yPadPx = Math.ceil(3 * dpr);
  let scanY0 = Math.max(innerTopPx, Math.floor((item.y - originY) * dpr) - yPadPx);
  let scanY1 = Math.min(innerBottomPx, Math.ceil((item.y + item.height - originY) * dpr) + yPadPx);
  if (item.kind === 'pill') {
    const edgePad = Math.ceil(2 * dpr);
    scanY0 = Math.max(innerTopPx + edgePad, Math.floor((item.y - originY) * dpr) - edgePad);
    scanY1 = Math.min(innerBottomPx - edgePad, Math.ceil((item.y + item.height - originY) * dpr) + edgePad);
  } else if (item.insidePill) {
    const borderMargin = Math.ceil(2 * dpr);
    const pillTop = Math.floor((item.insidePill.top - originY) * dpr) + borderMargin;
    const pillBot = Math.ceil((item.insidePill.bottom - originY) * dpr) - borderMargin;
    scanY0 = Math.max(scanY0, pillTop);
    scanY1 = Math.min(scanY1, pillBot);
  }
  if (scanY1 < scanY0) return null;

  const threshold = item.kind === 'pill' || item.kind === 'divider' ? 8 : 18;
  let minY = img.height;
  let maxY = -1;
  let inkPixelCount = 0;
  for (let y = scanY0; y <= scanY1; y += 1) {
    const bg = sampleColumnsBg(img, localCols, y, rowBg[y]);
    for (let x = px0; x <= px1; x += 1) {
      const idx = (y * img.width + x) * 4;
      const diff = Math.max(
        Math.abs(img.data[idx] - bg[0]),
        Math.abs(img.data[idx + 1] - bg[1]),
        Math.abs(img.data[idx + 2] - bg[2]),
      );
      if (diff >= threshold) {
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        inkPixelCount += 1;
      }
    }
  }
  if (maxY < minY || inkPixelCount === 0) return null;

  const innerTopCss = innerTopPx / dpr;
  const innerBottomCss = (innerBottomPx + 1) / dpr;
  const innerCenterCss = (innerTopCss + innerBottomCss) / 2;
  const inkTop = minY / dpr;
  const inkBottom = (maxY + 1) / dpr;
  const inkCenterY = (inkTop + inkBottom) / 2;
  const topClearance = inkTop - innerTopCss;
  const bottomClearance = innerBottomCss - inkBottom;
  return {
    label: item.label,
    kind: item.kind,
    domX: item.x - originX,
    domWidth: item.width,
    domCenterY: item.centerY - originY,
    inkTop,
    inkBottom,
    inkHeight: inkBottom - inkTop,
    inkCenterY,
    topClearance,
    bottomClearance,
    clearanceDiff: topClearance - bottomClearance,
    centerOffset: inkCenterY - innerCenterCss,
    inkPixelCount,
  };
}

/**
 * Evaluate ink-level alignment violations from measured header items.
 * @param {HeaderInkMeasurement[]} measurements
 * @param {Required<HeaderAlignmentThresholds>} cfg
 * @returns {string[]}
 */
function collectInkViolations(measurements, cfg) {
  /** @type {string[]} */
  const violations = [];
  const primary = measurements.filter((m) => m.kind !== 'dot');
  for (const m of primary) {
    const limit = m.kind === 'text' ? cfg.maxTextClearanceAsymmetryPx : cfg.maxIconClearanceAsymmetryPx;
    if (Math.abs(m.clearanceDiff) > limit) {
      violations.push(
        `${m.label} rendered ink clearance asymmetry ${m.clearanceDiff.toFixed(2)}px exceeds ±${limit}px (top=${m.topClearance.toFixed(2)}px, bot=${m.bottomClearance.toFixed(2)}px)`,
      );
    }
  }
  if (primary.length >= 2) {
    const centers = primary.map((m) => m.inkCenterY);
    const minC = Math.min(...centers);
    const maxC = Math.max(...centers);
    const spread = maxC - minC;
    if (spread > cfg.maxRowInkSpreadPx) {
      const high = primary.find((m) => m.inkCenterY === minC);
      const low = primary.find((m) => m.inkCenterY === maxC);
      violations.push(
        `row ink-center spread ${spread.toFixed(2)}px exceeds ${cfg.maxRowInkSpreadPx}px (highest=${high?.label}@${minC.toFixed(2)}, lowest=${low?.label}@${maxC.toFixed(2)})`,
      );
    }
  }
  for (const textItem of primary.filter((m) => m.kind === 'text')) {
    const neighbors = primary.filter((other) => (
      (other.kind === 'icon' || other.kind === 'avatar')
      && Math.min(
        Math.abs(textItem.domX - (other.domX + other.domWidth)),
        Math.abs(other.domX - (textItem.domX + textItem.domWidth)),
      ) <= 32
    ));
    for (const neighbor of neighbors) {
      const delta = textItem.inkCenterY - neighbor.inkCenterY;
      if (Math.abs(delta) > cfg.maxAdjacentTextIconDeltaPx) {
        violations.push(
          `adjacent text/icon mismatch: ${textItem.label} (inkCy=${textItem.inkCenterY.toFixed(2)}) vs ${neighbor.label} (inkCy=${neighbor.inkCenterY.toFixed(2)}) delta=${delta.toFixed(2)}px exceeds ±${cfg.maxAdjacentTextIconDeltaPx}px`,
        );
      }
    }
  }
  return violations;
}

/**
 * Analyze a PNG screenshot (header element capture by default, or full-viewport with `fullPage: true`)
 * together with its `HeaderDomSnapshot` for DOM + rendered pixel ink vertical alignment.
 * @param {Buffer} pngBuf
 * @param {HeaderDomSnapshot} snapshot
 * @param {{ fullPage?: boolean, thresholds?: HeaderAlignmentThresholds }} [options]
 * @returns {{
 *   ok: boolean,
 *   domViolations: string[],
 *   inkViolations: string[],
 *   violations: string[],
 *   backgroundRgb: [number, number, number],
 *   measurements: HeaderInkMeasurement[],
 * }}
 */
export function auditHeaderAlignment(pngBuf, snapshot, options = {}) {
  const cfg = { ...DEFAULT_ALIGNMENT_THRESHOLDS, ...(options.thresholds || {}) };
  const domResult = evaluateHeaderDomAlignment(snapshot, cfg);
  if (!snapshot?.ok) {
    return {
      ok: false,
      domViolations: domResult.violations,
      inkViolations: [],
      violations: domResult.violations,
      backgroundRgb: [0, 0, 0],
      measurements: [],
    };
  }
  const img = decodePngRgba(pngBuf);
  const fullPage = options.fullPage === true;
  const originX = fullPage ? 0 : snapshot.headerRect.left;
  const originY = fullPage ? 0 : snapshot.headerRect.top;
  const dpr = snapshot.dpr || (snapshot.headerRect.width > 0 ? img.width / snapshot.headerRect.width : 1);
  const { rowBg, centerBg: backgroundRgb, occupied } = sampleHeaderRowBackgrounds(img, snapshot, originX, originY, dpr);
  const innerTopPx = Math.max(0, Math.round((snapshot.innerTop - originY) * dpr));
  const innerBottomPx = Math.min(img.height - 1, Math.round((snapshot.innerBottom - originY) * dpr) - 1);
  const geom = { originX, originY, dpr, innerTopPx, innerBottomPx };

  /** @type {HeaderInkMeasurement[]} */
  const measurements = [];
  for (const item of snapshot.items) {
    const measured = measureItemInk(img, item, rowBg, occupied, geom);
    if (measured) measurements.push(measured);
  }
  /** @type {string[]} */
  const inkViolations = measurements.length === 0
    ? ['rendered header screenshot produced zero measurable ink items']
    : collectInkViolations(measurements, cfg);
  const violations = [...domResult.violations, ...inkViolations];
  return {
    ok: violations.length === 0,
    domViolations: domResult.violations,
    inkViolations,
    violations,
    backgroundRgb,
    measurements,
  };
}

/**
 * Format a compact diagnostic table for CI logs and local QA failures.
 * @param {string} title
 * @param {ReturnType<typeof auditHeaderAlignment>} result
 * @returns {string}
 */
export function formatHeaderAlignmentReport(title, result) {
  const lines = [
    `[${result.ok ? 'PASS' : 'FAIL'}] ${title} (bg=rgb(${result.backgroundRgb.join(',')}))`,
    '  Item                         | Kind    | domCy | inkCy | topClr | botClr |  T-B  |  dCtr',
    '  -----------------------------+---------+-------+-------+--------+--------+-------+------',
  ];
  for (const m of result.measurements) {
    lines.push(
      `  ${m.label.padEnd(28).slice(0, 28)} | ${m.kind.padEnd(7)} | ${m.domCenterY.toFixed(2).padStart(5)} | ${m.inkCenterY.toFixed(2).padStart(5)} | ${m.topClearance.toFixed(2).padStart(6)} | ${m.bottomClearance.toFixed(2).padStart(6)} | ${m.clearanceDiff.toFixed(2).padStart(5)} | ${m.centerOffset.toFixed(2).padStart(5)}`,
    );
  }
  if (result.violations.length > 0) {
    lines.push('  Violations:');
    for (const v of result.violations) lines.push(`    - ${v}`);
  }
  return lines.join('\n');
}
