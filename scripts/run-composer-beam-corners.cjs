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

const paletteColors = {
  legacy: ['#ff3264', '#288cff', '#32c850', '#1eb9aa', '#6446ff', '#ff7828', '#f032b4'],
  warm: ['#ff4d6d', '#ff8c42', '#ffd166', '#ef476f', '#ff4d6d'],
  aurora: ['#42e8c8', '#3f8cff', '#8a5cf6', '#e45bff', '#42e8c8'],
  rose: ['#ff4f81', '#ff79c6', '#c77dff', '#7b61ff', '#ff4f81'],
  glacier: ['#d9f7ff', '#6edff6', '#328bff', '#5b6dff', '#d9f7ff'],
  cyber: ['#00f0ff', '#00ff8f', '#b6ff00', '#ffed00', '#00f0ff'],
  sunset: ['#ff5f6d', '#ffc371', '#ff9a8b', '#ff6a88', '#ff5f6d'],
  cyan: ['#31d7ff', '#1eb9aa', '#64a8ff', '#31d7ff'],
};

const beamVariableNames = [
  '--dsh-composer-beam-palette-gradient',
  '--dsh-composer-beam-inner-gradient',
  '--dsh-composer-beam-bloom-gradient',
  '--dsh-composer-beam-track-width',
  '--dsh-composer-beam-halo-outset',
  '--dsh-composer-beam-halo-feather',
  '--dsh-composer-beam-stroke-opacity',
  '--dsh-composer-beam-inner-opacity',
  '--dsh-composer-beam-bloom-opacity',
  '--dsh-composer-beam-night-factor',
  '--dsh-composer-beam-easing',
];

function strokeGradient(colors) {
  const count = Math.max(1, colors.length);
  const pick = (index) => colors[index % count] || '#3b82f6';
  const headColor = pick(0);
  const midColor = pick(1);
  const tailColor = pick(Math.min(2, count - 1));
  const farColor = pick(Math.min(3, count - 1));
  const cometLayer = [
    'conic-gradient(from 0deg, ',
    'transparent 0%, transparent 62%, ',
    'rgba(255, 255, 255, 0.14) 66%, ',
    'rgba(255, 255, 255, 0.56) 69.5%, ',
    'rgba(255, 255, 255, 0.92) 71.5%, ',
    'rgba(255, 255, 255, 0.42) 74.5%, ',
    'transparent 79%, transparent 100%)',
  ].join('');
  const spectrumLayer = [
    'conic-gradient(from 0deg, ',
    `${farColor}2b 0%, ${tailColor}22 22%, ${midColor}30 42%, `,
    `${farColor}66 52%, ${tailColor}cc 61%, ${midColor}f2 69%, `,
    `${headColor}ff 73%, ${pick(count - 1)}b8 82%, ${farColor}40 91%, ${farColor}2b 100%)`,
  ].join('');
  return `${cometLayer}, ${spectrumLayer}`;
}

function innerGradient(colors) {
  const count = Math.max(1, colors.length);
  const first = colors[0] || '#3b82f6';
  const second = colors[1 % count] || first;
  const third = colors[2 % count] || second;
  const fourth = colors[3 % count] || first;
  return [
    'conic-gradient(from 0deg, ',
    `${fourth}14 0%, transparent 18%, transparent 38%, `,
    `${third}30 50%, ${second}61 62%, ${first}78 71.5%, `,
    `${second}52 80%, ${fourth}24 90%, ${fourth}14 100%)`,
  ].join('');
}

function haloGradient(colors) {
  const count = Math.max(1, colors.length);
  const first = colors[0] || '#3b82f6';
  const second = colors[1 % count] || first;
  const third = colors[2 % count] || second;
  return [
    'conic-gradient(from 0deg, ',
    'transparent 0%, transparent 46%, ',
    `${third}1f 56%, ${second}52 64%, ${first}94 70%, `,
    'rgba(255, 255, 255, 0.72) 71.5%, ',
    `${second}7a 74%, ${third}33 83%, transparent 92%, transparent 100%)`,
  ].join('');
}

function customBeamOptions(colors) {
  return {
    direction: 'pingPong',
    breathing: 'off',
    hueCycle: 'off',
    variables: {
      '--dsh-composer-beam-palette-gradient': strokeGradient(colors),
      '--dsh-composer-beam-inner-gradient': innerGradient(colors),
      '--dsh-composer-beam-bloom-gradient': haloGradient(colors),
      '--dsh-composer-beam-track-width': '3px',
      '--dsh-composer-beam-halo-outset': '10px',
      '--dsh-composer-beam-halo-feather': '12px',
      '--dsh-composer-beam-stroke-opacity': '0.88',
      '--dsh-composer-beam-inner-opacity': '0.36',
      '--dsh-composer-beam-bloom-opacity': '0.62',
      '--dsh-composer-beam-night-factor': '0.8',
      '--dsh-composer-beam-easing': 'ease-in-out',
    },
  };
}

app.disableHardwareAcceleration();

function pixel(buffer, width, x, y) {
  const px = Math.max(0, Math.min(width - 1, Math.round(x * pixelScale)));
  const py = Math.max(0, Math.round(y * pixelScale));
  const offset = (py * width + px) * 4;
  return [buffer[offset + 2], buffer[offset + 1], buffer[offset]];
}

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

async function capture(window, angle, active, mode, options = {}) {
  const styleReset = beamVariableNames.map((name) => `beam.style.removeProperty(${JSON.stringify(name)});`).join('');
  const styleSet = Object.entries(options.variables || {})
    .map(([name, value]) => `beam.style.setProperty(${JSON.stringify(name)}, ${JSON.stringify(value)});`)
    .join('');
  const failure = await window.webContents.executeJavaScript(`
    (() => {
      try {
        document.documentElement.style.setProperty('--test-angle', '${angle}deg');
        document.body.dataset.mode = '${mode}';
        const beam = document.querySelector('[data-composer-beam]');
        ${styleReset}
        ${styleSet}
        beam.dataset.beamPhase = ${JSON.stringify(active ? 'active' : 'entering')};
        beam.dataset.beamDirection = ${JSON.stringify(options.direction || 'clockwise')};
        beam.dataset.beamBreathing = ${JSON.stringify(options.breathing || 'off')};
        beam.dataset.beamHueCycle = ${JSON.stringify(options.hueCycle || 'off')};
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
          .card { width: ${cardWidth}px; max-width: ${cardWidth}px; }
          .cardBody { height: ${cardHeight - 10}px; }
          .beamLayer, .beamHalo, .beamInner, .beamStroke { transition: none !important; }
          .beamHaloRotor, .beamInnerRotor, .beamRotor {
            animation: none !important;
            transform: translate(-50%, -50%) rotate(var(--test-angle, 0deg)) !important;
          }
          body[data-mode='stroke'] .beamInner, body[data-mode='stroke'] .beamHalo { display: none !important; }
          body[data-mode='halo'] .beamInner, body[data-mode='halo'] .beamStroke { display: none !important; }
          body[data-mode='inner'] .beamHalo, body[data-mode='inner'] .beamStroke { display: none !important; }
        </style>
      </head>
      <body data-ds-dark-theme="">
        <div class="card" data-composer-card="">
          <div
            class="beamLayer cardBeam"
            data-composer-beam=""
            data-beam-phase="active"
            data-beam-direction="clockwise"
            data-beam-mode="legacy"
            data-beam-breathing="off"
            data-beam-hue-cycle="off"
          >
            <span class="beamBreathingEnvelope">
              <span class="beamHalo"><span class="beamHaloRotor"></span></span>
              <span class="beamInner"><span class="beamInnerRotor"></span></span>
              <span class="beamStroke"><span class="beamRotor"></span></span>
            </span>
          </div>
          <div class="cardBody"></div>
        </div>
      </body>
    </html>`;
}

/**
 * @param {Electron.BrowserWindow} window
 * @returns {Promise<{
 *   rect: { x: number, y: number, width: number, height: number },
 *   cardRadius: number,
 *   expectedCornerShape: string,
 *   layers: Array<{ selector: string, corner: string, filter: string }>,
 *   failures: Array<{ selector: string, corner: string, filter: string }>,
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
        cardRadius: Number.parseFloat(computed.borderTopLeftRadius) || 20,
        expectedCornerShape: computed.cornerShape || token || '',
      };
    })()
  `);
  /** @type {Array<{ selector: string, corner: string, filter: string }>} */
  const layers = await window.webContents.executeJavaScript(`
    ['.card', '.beamLayer', '.beamHalo', '.beamInner', '.beamStroke'].map((selector) => {
      const el = document.querySelector(selector);
      const computed = getComputedStyle(el);
      return {
        selector,
        corner: computed.cornerShape || '',
        filter: computed.filter,
      };
    })
  `);
  const failures = layers.filter((/** @type {{ corner: string, filter: string }} */ { corner, filter }) =>
    (expectedCornerShape && corner !== expectedCornerShape)
    || (filter && filter !== 'none'),
  );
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
  for (const [name, colors] of Object.entries(paletteColors)) {
    const palette = (await capture(window, 135, true, 'palette', customBeamOptions(colors))).toBitmap({ scaleFactor: 1 });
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
  // 2. Exterior feathered halo (.beamHalo) visibility outside each corner without blur filters.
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
