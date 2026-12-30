'use strict';

const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const baseCss = fs.readFileSync(path.join(
  root,
  'vendor/deepseek-harness/packages/client/ui-theme/src/styles/base.css',
), 'utf8');
const inputCss = fs.readFileSync(path.join(
  root,
  'vendor/deepseek-harness/packages/client/ui-conversation/src/client/skeleton/InputBar.module.css',
), 'utf8');
const beamCss = fs.readFileSync(path.join(
  root,
  'vendor/deepseek-harness/packages/client/ui-conversation/src/client/ComposerBeam.module.css',
), 'utf8');
const cornerCss = fs.readFileSync(path.join(
  root,
  'vendor/deepseek-harness/packages/client/ui-theme/src/styles/corner-shape.css',
), 'utf8');
const elevationCss = fs.readFileSync(path.join(
  root,
  'vendor/deepseek-harness/packages/client/ui-theme/src/styles/gradient-shadow-text.css',
), 'utf8');

/**
 * Unwrap CSS-module `:global(...)` syntax so stylesheets apply verbatim in a standalone page.
 * @param {string} css
 * @returns {string}
 */
function unwrapGlobalSelectors(css) {
  return css.replace(/:global\(([^)]+)\)/g, '$1');
}

const angles = Array.from({ length: 24 }, (_, index) => index * 15);
const cornerNames = ['top-left', 'top-right', 'bottom-right', 'bottom-left'];
const strokePixelThreshold = 32;
const strokePeakCoverageThreshold = 0.85;
const strokeCometPeakThreshold = 72;
const strokeCometDarkCoverageThreshold = 0.35;
const haloPixelThreshold = 4;
const innerCornerThreshold = 6;
const innerCenterMaxThreshold = 3;
const cardWidth = Number(app.commandLine.getSwitchValue('card-width') || 654);
const cardHeight = Number(app.commandLine.getSwitchValue('card-height') || 193);
const viewportWidth = Number(app.commandLine.getSwitchValue('viewport-width') || 1000);
let pixelScale = 1;

/**
 * Mount the actual component so class toggles, settings, palettes and layers
 * cannot drift from the renderer. The fixture injects the unscoped CSS above.
 * @param {Electron.BrowserWindow} window
 */
async function mountBeam(window) {
  const client = path.join(root, 'vendor/deepseek-harness/packages/client');
  const { outputFiles } = await require('esbuild').build({
    stdin: {
      resolveDir: path.join(client, 'ui-conversation/src/client'),
      loader: 'jsx',
      contents: `
        import { createRoot } from 'react-dom/client'
        import { flushSync } from 'react-dom'
        import { ComposerBeam } from './ComposerBeam.tsx'
        import { COMPOSER_BEAM_PALETTE_COLORS, DEFAULT_COMPOSER_BEAM_STYLE } from '../submission-settings.ts'

        const root = createRoot(document.querySelector('[data-composer-card]'))
        window.beamPalettes = Object.keys(COMPOSER_BEAM_PALETTE_COLORS)
        window.renderBeam = (active, palette) => {
          // Isolate angular coverage from the independent 12-second hue cycle.
          const base = {
            ...DEFAULT_COMPOSER_BEAM_STYLE,
            hueCycle: { ...DEFAULT_COMPOSER_BEAM_STYLE.hueCycle, enabled: false },
          }
          const appearance = palette ? {
            ...base,
            palette: { kind: 'preset', id: palette },
            direction: 'pingPong',
            trackWidth: 3,
            easing: 'ease-in-out',
            night: { enabled: true, fromMinute: 0, toMinute: 0, dim: 20 },
          } : base
          flushSync(() => root.render(<>
            <ComposerBeam active={active} appearance={appearance} />
            <div className="cardBody" />
          </>))
        }
        window.renderBeam(true)
      `,
    },
    alias: {
      '@deepseek-ai/dsh-client-ui-primitives/client': path.join(client, 'ui-primitives/src/client/reduced-effects.ts'),
    },
    plugins: [{
      name: 'unscoped-beam-css',
      setup(build) {
        build.onLoad({ filter: /ComposerBeam\.module\.css$/ }, () => ({
          contents: 'export default new Proxy({}, { get: (_, name) => name })',
        }));
      },
    }],
    bundle: true,
    write: false,
    jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  await window.webContents.executeJavaScript(outputFiles[0].text);
}

app.disableHardwareAcceleration();

/** @param {Buffer} buffer @param {number} width @param {number} x @param {number} y */
function pixel(buffer, width, x, y) {
  const px = Math.max(0, Math.min(width - 1, Math.round(x * pixelScale)));
  const py = Math.max(0, Math.round(y * pixelScale));
  const offset = (py * width + px) * 4;
  return [buffer[offset + 2], buffer[offset + 1], buffer[offset]];
}

/** @param {number[]} a @param {number[]} b */
function difference(a, b) {
  return Math.max(
    Math.abs(a[0] - b[0]),
    Math.abs(a[1] - b[1]),
    Math.abs(a[2] - b[2]),
  );
}

/**
 * @param {string} corner
 * @returns {number[]}
 */
function cornerAngles(corner) {
  const start = corner === 'top-left' ? 185
    : corner === 'top-right' ? 275
      : corner === 'bottom-right' ? 5
        : 95;
  return Array.from({ length: 17 }, (_, index) => start + index * 5);
}

/**
 * @param {{ x: number, y: number, width: number, height: number }} rect
 * @param {string} corner
 * @param {number} radius
 * @returns {{ x: number, y: number }}
 */
function cornerCenter(rect, corner, radius) {
  return {
    x: corner.includes('left') ? rect.x + radius : rect.x + rect.width - radius,
    y: corner.includes('top') ? rect.y + radius : rect.y + rect.height - radius,
  };
}

/**
 * @param {{ x: number, y: number, width: number, height: number }} rect
 * @param {string} corner
 * @param {number} radius
 * @returns {Array<Array<[number, number]>>}
 */
function cornerArcSamples(rect, corner, radius) {
  const center = cornerCenter(rect, corner, radius);
  // Radial offsets cover both circular arcs and superellipse(1.5) corners cleanly.
  return cornerAngles(corner).map((angle) => {
    const radians = angle * Math.PI / 180;
    return [-2.5, -1.5, -0.5, 0.5, 1.5, 2.5].map((offset) => [
      center.x + (radius + offset) * Math.cos(radians),
      center.y + (radius + offset) * Math.sin(radians),
    ]);
  });
}

/**
 * @param {{ x: number, y: number, width: number, height: number }} rect
 * @param {string} corner
 * @param {number} radius
 * @returns {Array<[number, number]>}
 */
function cornerInnerSamples(rect, corner, radius) {
  const center = cornerCenter(rect, corner, radius);
  /** @type {Array<[number, number]>} */
  const points = [];
  for (const angle of cornerAngles(corner)) {
    const radians = angle * Math.PI / 180;
    for (const inset of [5, 9, 13]) {
      points.push([
        center.x + Math.max(2, radius - inset) * Math.cos(radians),
        center.y + Math.max(2, radius - inset) * Math.sin(radians),
      ]);
    }
  }
  return points;
}

/**
 * @param {{ x: number, y: number, width: number, height: number }} rect
 * @param {string} corner
 * @param {number} radius
 * @returns {Array<[number, number]>}
 */
function cornerExteriorSamples(rect, corner, radius) {
  const center = cornerCenter(rect, corner, radius);
  /** @type {Array<[number, number]>} */
  const points = [];
  for (const angle of cornerAngles(corner)) {
    const radians = angle * Math.PI / 180;
    for (let offset = 2; offset <= 8; offset += 2) {
      points.push([
        center.x + (radius + offset) * Math.cos(radians),
        center.y + (radius + offset) * Math.sin(radians),
      ]);
    }
  }
  return points;
}

/** @param {Electron.BrowserWindow} window */
async function capturePage(window) {
  let lastError;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      return await window.webContents.capturePage();
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  throw lastError;
}

/**
 * @param {Electron.BrowserWindow} window
 * @param {number} angle
 * @param {boolean} active
 * @param {string} mode
 * @param {string} [palette]
 */
async function capture(window, angle, active, mode, palette) {
  const failure = await window.webContents.executeJavaScript(`
    (() => {
      try {
        document.documentElement.style.setProperty('--test-angle', '${angle}deg');
        document.body.dataset.mode = '${mode}';
        window.renderBeam(${JSON.stringify(active)}, ${JSON.stringify(palette)});
        return null;
      } catch (error) {
        return { message: String(error), stack: error instanceof Error ? error.stack : '' };
      }
    })()
  `);
  if (failure !== null) throw new Error(`capture fixture failed: ${failure.message}\n${failure.stack || ''}`);
  await new Promise((resolve) => setTimeout(resolve, 60));
  return capturePage(window);
}

/** @returns {string} */
function buildFixtureHtml() {
  return `<!doctype html>
    <html>
      <head>
        <meta charset="utf-8">
        <style>
          ${baseCss}
          :root {
            --dsh-composer-card-max-width: ${cardWidth}px;
            --dsh-composer-bg: rgba(30, 33, 41, 0.86);
            --dsw-specific-input-major: rgba(30, 33, 41, 0.86);
            --dsw-alias-border-l2: rgba(255, 255, 255, 0.14);
            --dsw-font-family: sans-serif;
            --dsw-alias-scrollbar-bg-l2: rgba(255, 255, 255, 0.12);
            --dsw-alias-scrollbar-hover-l2: rgba(255, 255, 255, 0.2);
          }
          html, body {
            margin: 0;
            width: 100%;
            height: 100%;
            background:
              linear-gradient(118deg, rgb(22, 24, 32) 0 30%, rgb(18, 32, 46) 30% 62%, rgb(28, 22, 36) 62% 100%);
          }
          body { display: grid; place-items: center; }
          ${cornerCss}
          ${elevationCss}
          ${unwrapGlobalSelectors(inputCss)}
          ${unwrapGlobalSelectors(beamCss)}
          .card { box-sizing: border-box; width: ${cardWidth}px; height: ${cardHeight}px; }
          .beamLayer { transition: none !important; }
          body[data-mode] .beamMotion {
            animation: none !important;
            --dsh-composer-beam-angle: var(--test-angle, 0deg) !important;
          }
          body[data-mode='stroke'] .beamInner, body[data-mode='stroke'] .beamBloom { display: none !important; }
          body[data-mode='halo'] .beamInner, body[data-mode='halo'] .beamStroke { display: none !important; }
          body[data-mode='inner'] .beamBloom, body[data-mode='inner'] .beamStroke { display: none !important; }
        </style>
      </head>
      <body data-ds-dark-theme="">
        <div class="card" data-composer-card=""></div>
      </body>
    </html>`;
}

/**
 * @typedef {{ selector: string, corner: string, filter: string, radius: number, pointerEvents: string }} BeamLayer
 */

/**
 * @param {Electron.BrowserWindow} window
 * @returns {Promise<{
 *   rect: { x: number, y: number, width: number, height: number },
 *   cardRadius: number,
 *   expectedCornerShape: string,
 *   layers: BeamLayer[],
 *   failures: BeamLayer[],
 * }>}
 */
async function probeBeamGeometry(window) {
  const { rect, cardRadius, expectedCornerShape } = await window.webContents.executeJavaScript(`
    (() => {
      const card = document.querySelector('.card');
      const { x, y, width, height } = card.getBoundingClientRect();
      const computed = getComputedStyle(card);
      const token = getComputedStyle(document.documentElement).getPropertyValue('--dsw-corner-shape').trim();
      return {
        rect: { x, y, width, height },
        cardRadius: Number.parseFloat(computed.borderTopLeftRadius),
        expectedCornerShape: computed.cornerShape || token || '',
      };
    })()
  `);
  /** @type {BeamLayer[]} */
  const layers = await window.webContents.executeJavaScript(`
    ['.card', '.beamLayer', '.beamBloom', '.beamBloom::before', '.beamInner', '.beamStroke'].map((selector) => {
      const [base, pseudo] = selector.split('::');
      const el = document.querySelector(base);
      const computed = getComputedStyle(el, pseudo ? '::' + pseudo : null);
      return {
        selector,
        corner: computed.cornerShape || '',
        filter: computed.filter,
        radius: Number.parseFloat(computed.borderTopLeftRadius),
        pointerEvents: computed.pointerEvents,
      };
    })
  `);
  const failures = layers.filter(({ selector, corner, filter, radius, pointerEvents }) => {
    if (selector !== '.card' && pointerEvents !== 'none') return true;
    // Only the bloom container may blur. Its masked source follows the card rim.
    if (selector === '.beamBloom') return filter !== 'blur(8px) brightness(1.3) saturate(1.2)';
    const expectedRadius = selector === '.beamLayer' ? cardRadius + 4 : cardRadius;
    return corner !== expectedCornerShape || filter !== 'none' || radius !== expectedRadius;
  });
  if (rect.width !== cardWidth || rect.height !== cardHeight || !cardRadius) {
    throw new Error('Beam fixture did not render the requested card size and radius');
  }
  return { rect, cardRadius, expectedCornerShape, layers, failures };
}

/**
 * @param {Electron.BrowserWindow} window
 * @param {{ x: number, y: number, width: number, height: number }} rect
 * @param {number} cardRadius
 * @param {number} captureWidth
 * @param {Buffer} baseline
 */
async function measureStrokeCorners(window, rect, cardRadius, captureWidth, baseline) {
  /** @type {Record<string, number>} */
  const minimumCometCoverage = Object.fromEntries(cornerNames.map((name) => [name, 1]));
  /** @type {Record<string, number>} */
  const maximumCoverage = Object.fromEntries(cornerNames.map((name) => [name, 0]));
  /** @type {Record<string, number>} */
  const minimumAngles = Object.fromEntries(cornerNames.map((name) => [name, 0]));
  /** @type {Record<string, number>} */
  const maximumAngles = Object.fromEntries(cornerNames.map((name) => [name, 0]));

  for (const angle of angles) {
    const active = (await capture(window, angle, true, 'stroke')).toBitmap({ scaleFactor: 1 });
    for (const corner of cornerNames) {
      const arcs = cornerArcSamples(rect, corner, cardRadius);
      let visible = 0;
      let cometBright = 0;
      for (const points of arcs) {
        let bestDelta = 0;
        for (const [x, y] of points) {
          bestDelta = Math.max(bestDelta, difference(
            pixel(active, captureWidth, x, y),
            pixel(baseline, captureWidth, x, y),
          ));
        }
        if (bestDelta >= strokePixelThreshold) visible += 1;
        if (bestDelta >= strokeCometPeakThreshold) cometBright += 1;
      }
      const coverage = visible / arcs.length;
      const cometCoverage = cometBright / arcs.length;
      if (cometCoverage < minimumCometCoverage[corner]) {
        minimumCometCoverage[corner] = cometCoverage;
        minimumAngles[corner] = angle;
      }
      if (coverage > maximumCoverage[corner]) {
        maximumCoverage[corner] = coverage;
        maximumAngles[corner] = angle;
      }
    }
  }
  const peakFailures = cornerNames.filter((name) => maximumCoverage[name] < strokePeakCoverageThreshold);
  const motionFailures = cornerNames.filter((name) => minimumCometCoverage[name] > strokeCometDarkCoverageThreshold);
  return {
    pixelThreshold: strokePixelThreshold,
    peakCoverageThreshold: strokePeakCoverageThreshold,
    cometPeakThreshold: strokeCometPeakThreshold,
    cometDarkCoverageThreshold: strokeCometDarkCoverageThreshold,
    minimumCometCoverage,
    maximumCoverage,
    minimumAngles,
    maximumAngles,
    peakFailures,
    motionFailures,
  };
}

/**
 * @param {Electron.BrowserWindow} window
 * @param {{ x: number, y: number, width: number, height: number }} rect
 * @param {number} cardRadius
 * @param {number} captureWidth
 */
async function measureHaloCorners(window, rect, cardRadius, captureWidth) {
  const haloBaseline = (await capture(window, 0, false, 'halo')).toBitmap({ scaleFactor: 1 });
  /** @type {Record<string, number>} */
  const maxima = Object.fromEntries(cornerNames.map((name) => [name, 0]));
  for (const angle of angles) {
    const active = (await capture(window, angle, true, 'halo')).toBitmap({ scaleFactor: 1 });
    for (const corner of cornerNames) {
      for (const [x, y] of cornerExteriorSamples(rect, corner, cardRadius)) {
        const delta = difference(
          pixel(active, captureWidth, x, y),
          pixel(haloBaseline, captureWidth, x, y),
        );
        maxima[corner] = Math.max(maxima[corner], delta);
      }
    }
  }
  const failures = cornerNames.filter((name) => maxima[name] < haloPixelThreshold);
  return { pixelThreshold: haloPixelThreshold, maxima, failures };
}

/**
 * @param {Electron.BrowserWindow} window
 * @param {{ x: number, y: number, width: number, height: number }} rect
 * @param {number} cardRadius
 * @param {number} captureWidth
 */
async function measureInnerReflection(window, rect, cardRadius, captureWidth) {
  const innerBaseline = (await capture(window, 0, false, 'inner')).toBitmap({ scaleFactor: 1 });
  /** @type {Record<string, number>} */
  const cornerMaxima = Object.fromEntries(cornerNames.map((name) => [name, 0]));
  let centerMaxDelta = 0;
  const centerX = rect.x + rect.width / 2;
  const centerY = rect.y + rect.height / 2;
  for (const angle of angles) {
    const active = (await capture(window, angle, true, 'inner')).toBitmap({ scaleFactor: 1 });
    for (const corner of cornerNames) {
      for (const [x, y] of cornerInnerSamples(rect, corner, cardRadius)) {
        const delta = difference(
          pixel(active, captureWidth, x, y),
          pixel(innerBaseline, captureWidth, x, y),
        );
        cornerMaxima[corner] = Math.max(cornerMaxima[corner], delta);
      }
    }
    centerMaxDelta = Math.max(
      centerMaxDelta,
      difference(pixel(active, captureWidth, centerX, centerY), pixel(innerBaseline, captureWidth, centerX, centerY)),
    );
  }
  const failures = [
    ...cornerNames.filter((name) => cornerMaxima[name] < innerCornerThreshold),
    ...(centerMaxDelta > innerCenterMaxThreshold ? ['center-not-clean'] : []),
  ];
  return {
    cornerThreshold: innerCornerThreshold,
    centerMaxThreshold: innerCenterMaxThreshold,
    cornerMaxima,
    centerMaxDelta,
    failures,
  };
}

/**
 * @param {Electron.BrowserWindow} window
 * @param {{ x: number, y: number, width: number, height: number }} rect
 * @param {{ width: number, height: number }} captureSize
 * @param {Buffer} baseline
 */
async function measureBuiltinPalettes(window, rect, captureSize, baseline) {
  /** @type {Record<string, number>} */
  const visibility = {};
  /** @type {string[]} */
  const palettes = await window.webContents.executeJavaScript('window.beamPalettes');
  for (const id of ['legacy', 'warm', 'aurora', 'rose', 'glacier', 'cyber', 'sunset', 'cyan']) {
    if (!palettes.includes(id)) throw new Error(`Missing built-in palette: ${id}`);
  }
  for (const name of palettes) {
    const palette = (await capture(window, 135, true, 'palette', name)).toBitmap({ scaleFactor: 1 });
    let maximumDelta = 0;
    for (let y = Math.max(0, Math.floor(rect.y - 6)); y < Math.min(captureSize.height, Math.ceil(rect.y + rect.height + 6)); y += 2) {
      for (let x = Math.max(0, Math.floor(rect.x - 6)); x < Math.min(captureSize.width, Math.ceil(rect.x + rect.width + 6)); x += 2) {
        maximumDelta = Math.max(maximumDelta, difference(
          pixel(palette, captureSize.width, x, y),
          pixel(baseline, captureSize.width, x, y),
        ));
      }
    }
    visibility[name] = maximumDelta;
  }
  const failures = Object.keys(visibility).filter((name) => visibility[name] < strokePixelThreshold);
  return { visibility, failures };
}

async function runBeamCornersAudit() {
  const window = new BrowserWindow({
    width: viewportWidth,
    height: 420,
    frame: false,
    useContentSize: true,
    show: false,
    webPreferences: {
      backgroundThrottling: false,
      partition: 'composer-beam-corners',
    },
  });
  await window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(buildFixtureHtml())}`);
  await mountBeam(window);
  const spins = await window.webContents.executeJavaScript(`
    document.querySelector('[data-composer-beam]').getAnimations({ subtree: true })
      .some(animation => animation.animationName === 'dsh-composer-beam-spin' && animation.playState === 'running')
  `);
  if (!spins) throw new Error('The active beam did not start its rotation');
  const geometry = await probeBeamGeometry(window);
  const baselineImage = await capture(window, 0, false, 'stroke');
  const baseline = baselineImage.toBitmap({ scaleFactor: 1 });
  const captureSize = baselineImage.getSize(1);
  pixelScale = captureSize.width / window.getContentSize()[0];
  if (baseline.length !== captureSize.width * captureSize.height * 4) {
    throw new Error('Capture dimensions do not match the pixel buffer');
  }

  // 1. Stroke corner coverage + comet modulation across 360deg rotation.
  const stroke = await measureStrokeCorners(window, geometry.rect, geometry.cardRadius, captureSize.width, baseline);
  // 2. The masked bloom source must produce visible light outside every corner.
  const halo = await measureHaloCorners(window, geometry.rect, geometry.cardRadius, captureSize.width);
  // 3. Inner glass wall reflection (.beamInner): visible at corners, clean at central editor body.
  const inner = await measureInnerReflection(window, geometry.rect, geometry.cardRadius, captureSize.width);

  const finalImage = await capture(window, 0, true, 'full');
  fs.mkdirSync(path.join(root, '.tmp'), { recursive: true });
  fs.writeFileSync(path.join(root, '.tmp', 'composer-beam-corners.png'), finalImage.toPNG());

  // 4. All 8 built-in palettes render vividly through the compositor pipeline.
  const palettes = await measureBuiltinPalettes(window, geometry.rect, captureSize, baseline);
  const report = {
    card: geometry.rect,
    cardRadius: geometry.cardRadius,
    pixelScale,
    geometry: { expectedCornerShape: geometry.expectedCornerShape, layers: geometry.layers, failures: geometry.failures },
    inner,
    stroke,
    halo,
    palettes,
  };
  fs.writeFileSync(path.join(root, '.tmp', 'composer-beam-corners.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  const passed =
    geometry.failures.length === 0
    && inner.failures.length === 0
    && stroke.peakFailures.length === 0
    && stroke.motionFailures.length === 0
    && halo.failures.length === 0
    && palettes.failures.length === 0;
  app.exit(passed ? 0 : 1);
}

app.whenReady().then(runBeamCornersAudit).catch((error) => {
  console.error(error);
  app.exit(2);
});
