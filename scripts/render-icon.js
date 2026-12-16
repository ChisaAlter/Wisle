const { app, BrowserWindow, nativeImage } = require('electron');
const fs = require('fs');
const path = require('path');
const { assertMacReleaseIcon, assertMacPaddedIcon } = require('./check-mac-icon');

const root = path.join(__dirname, '..');
const assetsDir = path.join(root, 'assets');
const svgPath = path.join(assetsDir, 'icon.svg');
const pngPath = path.join(root, 'assets', 'icon.png');
const macPngPath = path.join(root, 'assets', 'icon-mac.png');
const icoPath = path.join(root, 'assets', 'icon.ico');
const PNG_SIZE = 1024;
const MAC_BODY_SIZE = 824;
const MAC_BODY_OFFSET = (PNG_SIZE - MAC_BODY_SIZE) / 2;
const MAC_CORNER_RADIUS = 185.4;
const SIZES = [16, 24, 32, 48, 64, 256];

function icoFromPngs(entries) {
  const count = entries.length;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(count, 4);
  let offset = 6 + 16 * count;
  const dir = [];
  for (const entry of entries) {
    const item = Buffer.alloc(16);
    item.writeUInt8(entry.width >= 256 ? 0 : entry.width, 0);
    item.writeUInt8(entry.height >= 256 ? 0 : entry.height, 1);
    item.writeUInt32LE(entry.png.length, 8);
    item.writeUInt32LE(offset, 12);
    item.writeUInt16LE(1, 4);
    item.writeUInt16LE(32, 6);
    dir.push(item);
    offset += entry.png.length;
  }
  return Buffer.concat([header, ...dir, ...entries.map((entry) => entry.png)]);
}

/**
 * Wrap the full-bleed SVG in a 1024x1024 macOS HIG canvas (824x824 centered body,
 * 100px outer transparent margin, Apple ~22.5% squircle radius, and subtle drop shadow).
 * @param {string} inlinedSvg
 * @returns {string}
 */
function buildMacIconSvg(inlinedSvg) {
  const nestedSvg = inlinedSvg.replace(
    /<svg\b/,
    `<svg x="${MAC_BODY_OFFSET}" y="${MAC_BODY_OFFSET}" width="${MAC_BODY_SIZE}" height="${MAC_BODY_SIZE}"`,
  );
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${PNG_SIZE}" height="${PNG_SIZE}" viewBox="0 0 ${PNG_SIZE} ${PNG_SIZE}">
  <defs>
    <clipPath id="mac-icon-clip">
      <rect x="${MAC_BODY_OFFSET}" y="${MAC_BODY_OFFSET}" width="${MAC_BODY_SIZE}" height="${MAC_BODY_SIZE}" rx="${MAC_CORNER_RADIUS}" ry="${MAC_CORNER_RADIUS}"/>
    </clipPath>
    <filter id="mac-icon-shadow" x="-15%" y="-15%" width="130%" height="130%" color-interpolation-filters="sRGB">
      <feDropShadow dx="0" dy="10" stdDeviation="12" flood-color="#000000" flood-opacity="0.24"/>
    </filter>
  </defs>
  <rect x="${MAC_BODY_OFFSET}" y="${MAC_BODY_OFFSET}" width="${MAC_BODY_SIZE}" height="${MAC_BODY_SIZE}" rx="${MAC_CORNER_RADIUS}" ry="${MAC_CORNER_RADIUS}" fill="#ffffff" filter="url(#mac-icon-shadow)"/>
  <g clip-path="url(#mac-icon-clip)">${nestedSvg}</g>
</svg>`;
}

/**
 * Render an SVG markup string to a display-independent PNG_SIZE x PNG_SIZE NativeImage.
 * @param {string} svgMarkup
 * @returns {Promise<Electron.NativeImage>}
 */
async function renderSvgToImage(svgMarkup) {
  const html = `<!DOCTYPE html><html><head><style>
    html,body{margin:0;width:${PNG_SIZE}px;height:${PNG_SIZE}px;background:transparent;overflow:hidden}
    svg{display:block;width:${PNG_SIZE}px;height:${PNG_SIZE}px}
  </style></head><body>${svgMarkup}</body></html>`;
  const win = new BrowserWindow({
    width: PNG_SIZE,
    height: PNG_SIZE,
    useContentSize: true,
    enableLargerThanScreen: true,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    webPreferences: { offscreen: true },
  });
  try {
    await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const image = await win.webContents.capturePage();
    return nativeImage.createFromBuffer(image.toPNG()).resize({
      width: PNG_SIZE,
      height: PNG_SIZE,
    });
  } finally {
    if (!win.isDestroyed()) win.destroy();
  }
}

app.whenReady().then(async () => {
try {
  const macOnly = process.argv.includes('--mac-only');
  // Relative raster refs inside the svg (whale-head.png) are inlined as
  // data URIs — a data: document cannot reach back out to file://.
  const svg = fs.readFileSync(svgPath, 'utf8').replace(
    /href="([^"]+\.png)"/g,
    (match, rel) => `href="data:image/png;base64,${fs.readFileSync(path.join(assetsDir, rel)).toString('base64')}"`
  );
  if (!macOnly) {
    const source = await renderSvgToImage(svg);
    const png = source.toPNG();
    assertMacReleaseIcon(png, pngPath);
    fs.writeFileSync(pngPath, png);
    const entries = SIZES.map((size) => ({
      width: size,
      height: size,
      png: source.resize({ width: size, height: size }).toPNG(),
    }));
    fs.writeFileSync(icoPath, icoFromPngs(entries));
    process.stdout.write(`wrote ${pngPath}\nwrote ${icoPath}\n`);
  }
  const macSource = await renderSvgToImage(buildMacIconSvg(svg));
  const macPng = macSource.toPNG();
  assertMacPaddedIcon(macPng, macPngPath);
  fs.writeFileSync(macPngPath, macPng);
  process.stdout.write(`wrote ${macPngPath}\n`);
  app.quit();
} catch (err) {
  console.error(err);
  app.exit(1);
}
});
