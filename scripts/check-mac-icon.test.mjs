import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const {
  MIN_MAC_ICON_PX,
  MIN_MAC_ICON_MARGIN_RATIO,
  MAX_MAC_ICON_MARGIN_RATIO,
  inspectPng,
  inspectPngAlphaBounds,
  resolveConfiguredMacIcon,
  assertMacReleaseIcon,
  assertMacPaddedIcon,
} = require('./check-mac-icon');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Build a valid minimal 8-bit RGBA PNG buffer with an opaque inner rectangle.
 * @param {number} width
 * @param {number} height
 * @param {number} inset
 * @returns {Buffer}
 */
function makeRgbaPng(width, height, inset) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  /** @param {string} type @param {Buffer} data */
  function chunk(type, data) {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const t = Buffer.from(type, 'ascii');
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(Buffer.concat([t, data])) >>> 0, 0);
    return Buffer.concat([len, t, data, crc]);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const rowLen = 1 + width * 4;
  const raw = Buffer.alloc(height * rowLen);
  for (let y = 0; y < height; y += 1) {
    const row = y * rowLen;
    raw[row] = 0; // filter None
    if (y < inset || y >= height - inset) continue;
    for (let x = inset; x < width - inset; x += 1) {
      const p = row + 1 + x * 4;
      raw[p] = 255;
      raw[p + 1] = 255;
      raw[p + 2] = 255;
      raw[p + 3] = 255;
    }
  }
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}

test('package.json build.mac.icon resolves to assets/icon-mac.png and passes HIG margin checks', () => {
  const configured = resolveConfiguredMacIcon(ROOT);
  assert.equal(path.relative(ROOT, configured).replaceAll('\\', '/'), 'assets/icon-mac.png');
  const buf = fs.readFileSync(configured);
  const dim = inspectPng(buf);
  assert.equal(dim.width, 1024);
  assert.equal(dim.height, 1024);
  const info = assertMacPaddedIcon(buf, configured);
  assert.ok(info.width >= MIN_MAC_ICON_PX);
  assert.deepEqual(info.edgeMaxAlpha, { top: 0, right: 0, bottom: 0, left: 0 });
  assert.ok(info.margins);
  for (const side of ['top', 'right', 'bottom', 'left']) {
    const px = info.margins[/** @type {keyof typeof info.margins} */ (side)];
    assert.ok(px >= Math.floor(info.width * MIN_MAC_ICON_MARGIN_RATIO), `${side} margin >= 6%`);
    assert.ok(px <= Math.ceil(info.width * MAX_MAC_ICON_MARGIN_RATIO), `${side} margin <= 20%`);
  }
});

test('full-bleed assets/icon.png is rejected as a macOS padded icon while passing basic dimension check', () => {
  const fullBleed = fs.readFileSync(path.join(ROOT, 'assets', 'icon.png'));
  const size = assertMacReleaseIcon(fullBleed, 'assets/icon.png');
  assert.equal(size.width, 1024);
  assert.throws(
    () => assertMacPaddedIcon(fullBleed, 'assets/icon.png'),
    /non-transparent outer border/,
  );
});

test('assertMacPaddedIcon enforces dimensions, transparent borders, and HIG margin range', () => {
  const valid = makeRgbaPng(512, 512, 50);
  const bounds = inspectPngAlphaBounds(valid);
  assert.deepEqual(bounds.margins, { top: 50, right: 50, bottom: 50, left: 50 });
  assert.doesNotThrow(() => assertMacPaddedIcon(valid, 'valid-mac.png'));

  assert.throws(
    () => assertMacPaddedIcon(makeRgbaPng(384, 384, 40), 'small.png'),
    /384x384/,
  );
  assert.throws(
    () => assertMacPaddedIcon(makeRgbaPng(512, 512, 0), 'full-bleed.png'),
    /non-transparent outer border/,
  );
  assert.throws(
    () => assertMacPaddedIcon(makeRgbaPng(512, 512, 10), 'tight.png'),
    /margin is 10px/,
  );
  assert.throws(
    () => assertMacPaddedIcon(makeRgbaPng(512, 512, 160), 'tiny-body.png'),
    /margin is 160px/,
  );
});

test('electron-builder packaging configs wire assets/icon-mac.png for macOS', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.build.mac.icon, 'assets/icon-mac.png');
  assert.ok(pkg.build.files.includes('assets/icon-mac.png'));
  assert.ok(pkg.build.files.includes('assets/icon.png'));

  const launcherYml = fs.readFileSync(path.join(ROOT, 'electron-builder.launcher.yml'), 'utf8');
  assert.match(launcherYml, /^\s*-\s+assets\/icon-mac\.png\s*$/m);
  assert.match(launcherYml, /^mac:\r?\n\s+icon:\s+assets\/icon-mac\.png\s*$/m);
});

test('check-mac-icon CLI validates the configured macOS icon with zero exit code', () => {
  const stdout = execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'check-mac-icon.js')], {
    cwd: ROOT,
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.match(stdout, /icon-mac\.png: 1024x1024 margins\(t=\d+,r=\d+,b=\d+,l=\d+\)/);
});
