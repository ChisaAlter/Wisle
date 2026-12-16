import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import {
  auditHeaderAlignment,
  collectHeaderRowDomMetrics,
  decodePngRgba,
  evaluateHeaderDomAlignment,
  formatHeaderAlignmentReport,
} from './header-alignment-audit.mjs';

/**
 * Build an uncompressed-filter PNG buffer from raw RGBA pixel data for synthetic tests.
 * @param {number} width
 * @param {number} height
 * @param {Uint8Array} rgba
 * @returns {Buffer}
 */
function encodeSyntheticPng(width, height, rgba) {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[n] = c >>> 0;
  }
  const crc32 = (/** @type {Buffer} */ buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i += 1) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (/** @type {string} */ type, /** @type {Buffer} */ data) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 4, 'ascii');
    data.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // 8-bit
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc(height * (width * 4 + 1));
  for (let y = 0; y < height; y += 1) {
    raw[y * (width * 4 + 1)] = 0;
    Buffer.from(rgba.buffer, rgba.byteOffset + y * width * 4, width * 4).copy(raw, y * (width * 4 + 1) + 1);
  }
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * Paint a solid RGBA rectangle onto a pixel canvas.
 * @param {Uint8Array} rgba
 * @param {number} width
 * @param {number} x0
 * @param {number} y0
 * @param {number} x1
 * @param {number} y1
 * @param {[number, number, number, number]} color
 */
function fillRect(rgba, width, x0, y0, x1, y1, color) {
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      const idx = (y * width + x) * 4;
      rgba[idx] = color[0];
      rgba[idx + 1] = color[1];
      rgba[idx + 2] = color[2];
      rgba[idx + 3] = color[3];
    }
  }
}

/**
 * Create a synthetic 44px header snapshot (at 2x DPR = 88px tall canvas).
 * @param {{ textShiftCssPx?: number, iconShiftCssPx?: number, borderBottomWidth?: number, dark?: boolean }} [opts]
 */
function makeSyntheticHeaderFixture(opts = {}) {
  const dpr = 2;
  const cssW = 320;
  const cssH = 44;
  const textShift = opts.textShiftCssPx ?? 0;
  const iconShift = opts.iconShiftCssPx ?? 0;
  const borderBottomWidth = opts.borderBottomWidth ?? 0;
  const dark = opts.dark === true;
  const bg = /** @type {[number, number, number, number]} */ (dark ? [24, 26, 31, 255] : [255, 255, 255, 255]);
  const fg = /** @type {[number, number, number, number]} */ (dark ? [232, 236, 244, 255] : [26, 29, 36, 255]);
  const borderCol = /** @type {[number, number, number, number]} */ (dark ? [60, 65, 76, 255] : [220, 224, 232, 255]);
  const rgba = new Uint8Array(cssW * dpr * cssH * dpr * 4);
  fillRect(rgba, cssW * dpr, 0, 0, cssW * dpr, cssH * dpr, bg);

  // Avatar: x=16..36, y=12..32 (20px centered at 22)
  fillRect(rgba, cssW * dpr, 16 * dpr, 12 * dpr, 36 * dpr, 32 * dpr, [90, 140, 240, 255]);
  // Text "鱼鱼": x=44..72, 12px tall centered at 22 + textShift
  const textTop = Math.round((16 + textShift) * dpr);
  const textBot = Math.round((28 + textShift) * dpr);
  fillRect(rgba, cssW * dpr, 44 * dpr, textTop, 72 * dpr, textBot, fg);
  // Adjacent chevron icon: x=80..94, 6px tall centered at 22 + iconShift
  const chevTop = Math.round((19 + iconShift) * dpr);
  const chevBot = Math.round((25 + iconShift) * dpr);
  fillRect(rgba, cssW * dpr, 80 * dpr, chevTop, 94 * dpr, chevBot, fg);
  // Right split pill border: x=240..294, y=7..37 (30px centered at 22)
  fillRect(rgba, cssW * dpr, 240 * dpr, 7 * dpr, 294 * dpr, 8 * dpr, borderCol);
  fillRect(rgba, cssW * dpr, 240 * dpr, 36 * dpr, 294 * dpr, 37 * dpr, borderCol);
  fillRect(rgba, cssW * dpr, 240 * dpr, 7 * dpr, 241 * dpr, 37 * dpr, borderCol);
  fillRect(rgba, cssW * dpr, 293 * dpr, 7 * dpr, 294 * dpr, 37 * dpr, borderCol);
  // Folder icon inside pill: x=250..264, y=15..29 (14px centered at 22)
  fillRect(rgba, cssW * dpr, 250 * dpr, 15 * dpr, 264 * dpr, 29 * dpr, fg);

  const png = encodeSyntheticPng(cssW * dpr, cssH * dpr, rgba);
  const innerBottom = cssH - borderBottomWidth;
  const innerCenterY = innerBottom / 2;
  /** @type {import('./header-alignment-audit.mjs').HeaderDomSnapshot} */
  const snapshot = {
    ok: true,
    selector: '[data-dsh-header][data-desktop-single-header="true"]',
    dpr,
    dark,
    locale: 'zh-CN',
    desktopSingleHeader: true,
    headerRect: { left: 0, top: 0, right: cssW, bottom: cssH, width: cssW, height: cssH },
    innerTop: 0,
    innerBottom,
    innerHeight: innerBottom,
    innerCenterY,
    borderTopWidth: 0,
    borderBottomWidth,
    controls: [
      { label: '鱼鱼 · 主对话', kind: 'control', x: 12, y: 7, width: 88, height: 30, centerY: 22 },
      { label: 'pill:open-target', kind: 'control', x: 240, y: 7, width: 54, height: 30, centerY: 22 },
    ],
    items: [
      { label: 'avatar', kind: 'avatar', x: 16, y: 12, width: 20, height: 20, centerY: 22 },
      { label: 'text:鱼鱼', kind: 'text', x: 44, y: 13 + textShift, width: 28, height: 18, centerY: 22 + textShift },
      { label: 'icon:chevron', kind: 'icon', x: 80, y: 15 + iconShift, width: 14, height: 14, centerY: 22 + iconShift },
      { label: 'pill:open-target', kind: 'pill', x: 240, y: 7, width: 54, height: 30, centerY: 22 },
      {
        label: 'icon:folder',
        kind: 'icon',
        x: 250,
        y: 14,
        width: 14,
        height: 16,
        centerY: 22,
        insidePill: { top: 7, bottom: 37 },
      },
    ],
  };
  return { png, snapshot };
}

test('decodePngRgba decodes synthetic RGBA PNG buffers and rejects corrupt signatures', () => {
  const { png } = makeSyntheticHeaderFixture();
  const decoded = decodePngRgba(png);
  assert.equal(decoded.width, 640);
  assert.equal(decoded.height, 88);
  assert.equal(decoded.data.length, 640 * 88 * 4);
  assert.throws(() => decodePngRgba(Buffer.from('not-a-png')), /valid PNG/i);
});

test('auditHeaderAlignment passes symmetric 44px light and dark header rows', () => {
  for (const dark of [false, true]) {
    const { png, snapshot } = makeSyntheticHeaderFixture({ dark });
    const result = auditHeaderAlignment(png, snapshot);
    assert.equal(result.ok, true, formatHeaderAlignmentReport(dark ? 'dark' : 'light', result));
    assert.equal(result.measurements.length, 5);
    assert.match(formatHeaderAlignmentReport('symmetric', result), /\[PASS\] symmetric/);
  }
});

test('auditHeaderAlignment catches upward CJK text overshoot (-1.5px / T-B=-3px) and adjacent text-vs-icon step', () => {
  // Mirrors the exact user screenshot regression: text shifted 1.5 CSS px upward while avatar & chevron stay centered.
  const { png, snapshot } = makeSyntheticHeaderFixture({ textShiftCssPx: -1.5 });
  const result = auditHeaderAlignment(png, snapshot);
  assert.equal(result.ok, false);
  const report = formatHeaderAlignmentReport('cjk-overshoot', result);
  assert.match(report, /\[FAIL\] cjk-overshoot/);
  assert.match(result.inkViolations.join('\n'), /text:鱼鱼 rendered ink clearance asymmetry -3\.00px/);
  assert.match(result.inkViolations.join('\n'), /adjacent text\/icon mismatch: text:鱼鱼 .* vs icon:chevron/);
});

test('auditHeaderAlignment catches row-wide ink-center spread and layout-eating one-sided border-bottom', () => {
  const { png: spreadPng, snapshot: spreadSnap } = makeSyntheticHeaderFixture({
    textShiftCssPx: -1.0,
    iconShiftCssPx: 1.0,
  });
  const spreadRes = auditHeaderAlignment(spreadPng, spreadSnap);
  assert.equal(spreadRes.ok, false);
  assert.match(spreadRes.inkViolations.join('\n'), /row ink-center spread 2\.00px exceeds 1\.5px/);

  const { snapshot: borderSnap } = makeSyntheticHeaderFixture({ borderBottomWidth: 0.5 });
  const domRes = evaluateHeaderDomAlignment(borderSnap);
  assert.equal(domRes.ok, false);
  assert.match(domRes.violations.join('\n'), /asymmetric layout border/);
});

test('collectHeaderRowDomMetrics is a self-contained browser evaluation function', () => {
  assert.equal(typeof collectHeaderRowDomMetrics, 'function');
  assert.doesNotMatch(collectHeaderRowDomMetrics.toString(), /decodePngRgba|evaluateHeaderDomAlignment/);
});

test('auditHeaderAlignment subtracts local background on horizontally varying dark gradients', () => {
  const { snapshot } = makeSyntheticHeaderFixture({ dark: true });
  const dpr = 2;
  const w = 320 * dpr;
  const h = 44 * dpr;
  const rgba = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const idx = (y * w + x) * 4;
      const t = x / Math.max(1, w - 1);
      // Strong dark horizontal+vertical gradient (varies >24 RGB across width).
      rgba[idx] = Math.round(32 + 28 * t + (y / h) * 6);
      rgba[idx + 1] = Math.round(52 + 26 * t + (y / h) * 6);
      rgba[idx + 2] = Math.round(76 + 24 * t + (y / h) * 6);
      rgba[idx + 3] = 255;
    }
  }
  const fg = /** @type {[number, number, number, number]} */ ([232, 236, 244, 255]);
  const borderCol = /** @type {[number, number, number, number]} */ ([108, 128, 152, 255]);
  fillRect(rgba, w, 16 * dpr, 12 * dpr, 36 * dpr, 32 * dpr, [90, 140, 240, 255]);
  fillRect(rgba, w, 44 * dpr, 16 * dpr, 72 * dpr, 28 * dpr, fg);
  fillRect(rgba, w, 80 * dpr, 19 * dpr, 94 * dpr, 25 * dpr, fg);
  fillRect(rgba, w, 240 * dpr, 7 * dpr, 294 * dpr, 8 * dpr, borderCol);
  fillRect(rgba, w, 240 * dpr, 36 * dpr, 294 * dpr, 37 * dpr, borderCol);
  fillRect(rgba, w, 240 * dpr, 7 * dpr, 241 * dpr, 37 * dpr, borderCol);
  fillRect(rgba, w, 293 * dpr, 7 * dpr, 294 * dpr, 37 * dpr, borderCol);
  fillRect(rgba, w, 250 * dpr, 15 * dpr, 264 * dpr, 29 * dpr, fg);
  const png = encodeSyntheticPng(w, h, rgba);
  const result = auditHeaderAlignment(png, snapshot);
  assert.equal(result.ok, true, formatHeaderAlignmentReport('dark-gradient', result));
  const pill = result.measurements.find((m) => m.label === 'pill:open-target');
  assert.ok(pill);
  assert.equal(pill.topClearance, 7);
  assert.equal(pill.bottomClearance, 7);
});
