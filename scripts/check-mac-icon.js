'use strict';

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const MIN_MAC_ICON_PX = 512;
const MIN_MAC_ICON_MARGIN_RATIO = 0.06;
const MAX_MAC_ICON_MARGIN_RATIO = 0.2;
const OPAQUE_ALPHA_THRESHOLD = 200;
const REPO_ROOT = path.join(__dirname, '..');
const DEFAULT_MAC_ICON_REL = path.join('assets', 'icon-mac.png');

function inspectPng(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 24 || buf.subarray(1, 4).toString('ascii') !== 'PNG') {
    throw new Error('file is not a PNG');
  }
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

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
 * Collect IDAT chunk payloads from a PNG buffer.
 * @param {Buffer} pngBuf
 * @returns {Buffer[]}
 */
function extractPngIdatBuffers(pngBuf) {
  /** @type {Buffer[]} */
  const idats = [];
  let offset = 8;
  while (offset + 12 <= pngBuf.length) {
    const length = pngBuf.readUInt32BE(offset);
    const type = pngBuf.subarray(offset + 4, offset + 8).toString('ascii');
    const dataEnd = offset + 8 + length;
    if (dataEnd + 4 > pngBuf.length) {
      throw new Error(`PNG chunk ${type} is truncated`);
    }
    if (type === 'IDAT') {
      idats.push(pngBuf.subarray(offset + 8, dataEnd));
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4;
  }
  if (idats.length === 0) {
    throw new Error('PNG contains no IDAT image data');
  }
  return idats;
}

/**
 * Apply PNG scanline reverse filter for a single row.
 * @param {number} filter
 * @param {Buffer} inflated
 * @param {number} srcOffset
 * @param {Buffer} currRow
 * @param {Buffer} prevRow
 * @param {number} stride
 * @param {number} bpp
 * @param {boolean} hasPrev
 */
function unfilterPngScanline(filter, inflated, srcOffset, currRow, prevRow, stride, bpp, hasPrev) {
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
    else if (filter !== 0) throw new Error(`unsupported PNG scanline filter ${filter}`);
    currRow[i] = (raw + delta) & 0xff;
  }
}

/**
 * Update edge alpha maxima and opaque bounding box for one decoded RGBA row.
 * @param {Buffer} currRow
 * @param {number} width
 * @param {number} y
 * @param {number} height
 * @param {{
 *   topMax: number,
 *   bottomMax: number,
 *   leftMax: number,
 *   rightMax: number,
 *   minX: number,
 *   minY: number,
 *   maxX: number,
 *   maxY: number,
 * }} stats
 */
function scanRowAlpha(currRow, width, y, height, stats) {
  const isTop = y === 0;
  const isBottom = y === height - 1;
  for (let x = 0; x < width; x += 1) {
    const alpha = currRow[x * 4 + 3];
    if (isTop && alpha > stats.topMax) stats.topMax = alpha;
    if (isBottom && alpha > stats.bottomMax) stats.bottomMax = alpha;
    if (x === 0 && alpha > stats.leftMax) stats.leftMax = alpha;
    if (x === width - 1 && alpha > stats.rightMax) stats.rightMax = alpha;
    if (alpha >= OPAQUE_ALPHA_THRESHOLD) {
      if (x < stats.minX) stats.minX = x;
      if (x > stats.maxX) stats.maxX = x;
      if (y < stats.minY) stats.minY = y;
      if (y > stats.maxY) stats.maxY = y;
    }
  }
}

/**
 * Decode an 8-bit non-interlaced RGBA PNG and measure edge transparency plus
 * opaque-body outer margins.
 * @param {Buffer} pngBuf
 * @returns {{
 *   width: number,
 *   height: number,
 *   bitDepth: number,
 *   colorType: number,
 *   edgeMaxAlpha: { top: number, right: number, bottom: number, left: number },
 *   opaqueBbox: { minX: number, minY: number, maxX: number, maxY: number } | null,
 *   margins: { top: number, right: number, bottom: number, left: number } | null,
 * }}
 */
function inspectPngAlphaBounds(pngBuf) {
  const { width, height } = inspectPng(pngBuf);
  if (pngBuf.length < 33) {
    throw new Error('PNG is truncated before IHDR completion');
  }
  const bitDepth = pngBuf[24];
  const colorType = pngBuf[25];
  const interlace = pngBuf[28];
  if (colorType !== 6 || bitDepth !== 8 || interlace !== 0) {
    throw new Error(
      `macOS icon PNG must be 8-bit non-interlaced RGBA (got colorType=${colorType}, bitDepth=${bitDepth}, interlace=${interlace})`,
    );
  }
  const inflated = zlib.inflateSync(Buffer.concat(extractPngIdatBuffers(pngBuf)));
  const bpp = 4;
  const stride = width * bpp;
  const expectedLen = height * (stride + 1);
  if (inflated.length < expectedLen) {
    throw new Error(`PNG image data is shorter than expected (${inflated.length} < ${expectedLen})`);
  }
  const prevRow = Buffer.alloc(stride);
  const currRow = Buffer.alloc(stride);
  const stats = {
    topMax: 0,
    bottomMax: 0,
    leftMax: 0,
    rightMax: 0,
    minX: width,
    minY: height,
    maxX: -1,
    maxY: -1,
  };

  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1);
    unfilterPngScanline(inflated[rowStart], inflated, rowStart + 1, currRow, prevRow, stride, bpp, y > 0);
    scanRowAlpha(currRow, width, y, height, stats);
    currRow.copy(prevRow);
  }

  const opaqueBbox = stats.maxX >= stats.minX && stats.maxY >= stats.minY
    ? { minX: stats.minX, minY: stats.minY, maxX: stats.maxX, maxY: stats.maxY }
    : null;
  const margins = opaqueBbox
    ? {
      top: opaqueBbox.minY,
      right: width - 1 - opaqueBbox.maxX,
      bottom: height - 1 - opaqueBbox.maxY,
      left: opaqueBbox.minX,
    }
    : null;
  return {
    width,
    height,
    bitDepth,
    colorType,
    edgeMaxAlpha: {
      top: stats.topMax,
      right: stats.rightMax,
      bottom: stats.bottomMax,
      left: stats.leftMax,
    },
    opaqueBbox,
    margins,
  };
}

function assertMacReleaseIcon(buf, label = 'icon PNG') {
  const { width, height } = inspectPng(buf);
  if (width < MIN_MAC_ICON_PX || height < MIN_MAC_ICON_PX) {
    throw new Error(
      `${label} is ${width}x${height}; electron-builder requires at least ${MIN_MAC_ICON_PX}x${MIN_MAC_ICON_PX} for macOS`,
    );
  }
  return { width, height };
}

/**
 * Validate that a macOS release icon meets minimum size AND Apple HIG outer
 * transparent padding (transparent outer border + centered opaque body inset).
 * @param {Buffer} pngBuf
 * @param {string} [label]
 */
function assertMacPaddedIcon(pngBuf, label = 'macOS icon PNG') {
  assertMacReleaseIcon(pngBuf, label);
  const info = inspectPngAlphaBounds(pngBuf);
  if (info.width !== info.height) {
    throw new Error(`${label} must be square (got ${info.width}x${info.height})`);
  }
  const { edgeMaxAlpha, margins, opaqueBbox } = info;
  if (
    edgeMaxAlpha.top > 0
    || edgeMaxAlpha.right > 0
    || edgeMaxAlpha.bottom > 0
    || edgeMaxAlpha.left > 0
  ) {
    throw new Error(
      `${label} has non-transparent outer border pixels (max alpha top=${edgeMaxAlpha.top}, right=${edgeMaxAlpha.right}, bottom=${edgeMaxAlpha.bottom}, left=${edgeMaxAlpha.left}); macOS icons require transparent outer padding`,
    );
  }
  if (!margins || !opaqueBbox) {
    throw new Error(`${label} has no opaque icon body`);
  }
  const minPx = Math.floor(info.width * MIN_MAC_ICON_MARGIN_RATIO);
  const maxPx = Math.ceil(info.width * MAX_MAC_ICON_MARGIN_RATIO);
  for (const [side, px] of Object.entries(margins)) {
    if (px < minPx || px > maxPx) {
      throw new Error(
        `${label} ${side} margin is ${px}px on a ${info.width}px canvas (expected ${minPx}..${maxPx}px for macOS HIG padding)`,
      );
    }
  }
  return info;
}

/**
 * Resolve the configured `build.mac.icon` path from package.json.
 * @param {string} [rootDir]
 * @returns {string}
 */
function resolveConfiguredMacIcon(rootDir = REPO_ROOT) {
  const pkgPath = path.join(rootDir, 'package.json');
  if (fs.existsSync(pkgPath)) {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    const configured = pkg?.build?.mac?.icon;
    if (typeof configured === 'string' && configured.trim()) {
      return path.resolve(rootDir, configured);
    }
  }
  return path.join(rootDir, DEFAULT_MAC_ICON_REL);
}

/**
 * @param {string} [file]
 */
function main(file = resolveConfiguredMacIcon()) {
  const info = assertMacPaddedIcon(fs.readFileSync(file), file);
  const m = info.margins;
  const marginText = m ? ` margins(t=${m.top},r=${m.right},b=${m.bottom},l=${m.left})` : '';
  process.stdout.write(`${file}: ${info.width}x${info.height}${marginText}\n`);
}

if (require.main === module) {
  try {
    main(process.argv[2]);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  }
}

module.exports = {
  MIN_MAC_ICON_PX,
  MIN_MAC_ICON_MARGIN_RATIO,
  MAX_MAC_ICON_MARGIN_RATIO,
  inspectPng,
  inspectPngAlphaBounds,
  resolveConfiguredMacIcon,
  assertMacReleaseIcon,
  assertMacPaddedIcon,
};
