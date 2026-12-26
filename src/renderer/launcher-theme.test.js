'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const rendererDir = __dirname;
const html = fs.readFileSync(path.join(rendererDir, 'launcher.html'), 'utf8');
const uiDir = path.resolve(rendererDir, '../launcher-ui/src');
const tokensCss = fs.readFileSync(path.join(rendererDir, '../shared/dsh-webui-tokens.css'), 'utf8');
const domSrc = fs.readFileSync(path.join(rendererDir, '../shared/dom.js'), 'utf8');
const feedbackSrc = fs.readFileSync(path.join(rendererDir, 'feedback.js'), 'utf8');

test('launcher.html mounts the React + Base UI + Kubai Icons bundle under strict CSP', () => {
  assert.match(html, /data-shell-theme="official"/);
  assert.match(html, /style-src 'self'; script-src 'self'/);
  assert.match(html, /id="launcher-root"/);
  assert.match(html, /launcher-ui\/launcher-app\.css/);
  assert.match(html, /launcher-ui\/launcher-app\.js/);
  assert.match(html, /dsh-webui-tokens\.css/);
  assert.match(html, /src="theme\.js"/);
  assert.match(html, /shell-i18n\.js/);
  assert.doesNotMatch(html, /data-boot-theme/);
  assert.doesNotMatch(html, /boot-tokens\.css/);
});

test('launcher-ui uses design tokens with dark mode support and continuous squircle corners', () => {
  const launcherTokensCss = fs.readFileSync(path.join(uiDir, 'styles/tokens.css'), 'utf8');
  const globalsCss = fs.readFileSync(path.join(uiDir, 'styles/globals.css'), 'utf8');

  assert.match(launcherTokensCss, /--space-1:\s*4px/);
  assert.match(launcherTokensCss, /--space-2:\s*8px/);
  assert.match(launcherTokensCss, /--space-3:\s*12px/);
  assert.match(launcherTokensCss, /--space-4:\s*16px/);
  assert.match(launcherTokensCss, /--radius-window:\s*20px/);
  assert.match(launcherTokensCss, /--radius-surface:\s*16px/);
  assert.match(launcherTokensCss, /--radius-inset:\s*12px/);
  assert.match(launcherTokensCss, /--radius-control:\s*8px/);
  assert.match(launcherTokensCss, /html\[data-ds-dark-theme\]/);
  assert.match(globalsCss, /corner-shape:\s*var\(--launcher-corner-shape\)/);
  assert.match(launcherTokensCss, /superellipse\(1\.25\)/);
});

function parseCssBlockVars(source, selectorPattern) {
  const match = source.match(selectorPattern);
  assert.ok(match, `expected CSS block matching ${selectorPattern}`);
  const vars = {};
  for (const [, name, value] of match[1].matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
    vars[name] = value.trim();
  }
  return vars;
}

function parseRgbColor(value) {
  const m = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/i.exec(value.trim());
  assert.ok(m, `expected rgb()/rgba() color, got "${value}"`);
  let a = 1;
  if (m[4] !== undefined) a = m[4].endsWith('%') ? parseFloat(m[4]) / 100 : parseFloat(m[4]);
  return { r: parseFloat(m[1]), g: parseFloat(m[2]), b: parseFloat(m[3]), a };
}

function blendOver(fg, bg) {
  const a = fg.a + bg.a * (1 - fg.a);
  if (a === 0) return { r: 0, g: 0, b: 0, a: 0 };
  const mix = (f, b) => (f * fg.a + b * bg.a * (1 - fg.a)) / a;
  return { r: mix(fg.r, bg.r), g: mix(fg.g, bg.g), b: mix(fg.b, bg.b), a };
}

function wcagContrast(fg, bg) {
  const opaqueBg = bg.a < 1 ? blendOver(bg, { r: 255, g: 255, b: 255, a: 1 }) : bg;
  const opaqueFg = fg.a < 1 ? blendOver(fg, opaqueBg) : fg;
  const lin = (c) => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  const lum = (col) => 0.2126 * lin(col.r) + 0.7152 * lin(col.g) + 0.0722 * lin(col.b);
  const l1 = lum(opaqueFg);
  const l2 = lum(opaqueBg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

test('shared desktop, mobile, and boot semantic tokens meet WCAG 2.2 SC 1.4.3 and SC 1.4.11', () => {
  const mobileTokensCss = fs.readFileSync(path.join(rendererDir, '../../mobile/web/tokens.css'), 'utf8');
  const mobileAppCss = fs.readFileSync(path.join(rendererDir, '../../mobile/web/app.css'), 'utf8');
  const bootTokensCss = fs.readFileSync(path.join(rendererDir, 'boot-tokens.css'), 'utf8');
  const bootCss = fs.readFileSync(path.join(rendererDir, 'boot.css'), 'utf8');
  const whaleViewerCss = fs.readFileSync(path.join(rendererDir, '../whale-ui/viewer/styles.css'), 'utf8');
  const whaleComponentsCss = fs.readFileSync(path.join(rendererDir, '../whale-ui/components/styles.css'), 'utf8');

  const rootRe = /:root\s*\{([\s\S]*?)\n\}/;
  const darkRe = /html\[data-ds-dark-theme\],\s*body\[data-ds-dark-theme\]\s*\{([\s\S]*?)\n\}/;

  const desktopLight = parseCssBlockVars(tokensCss, rootRe);
  const desktopDark = parseCssBlockVars(tokensCss, darkRe);
  const mobileLight = parseCssBlockVars(mobileTokensCss, rootRe);
  const mobileDark = parseCssBlockVars(mobileTokensCss, darkRe);

  const syncedKeys = [
    '--dsw-alias-border-control',
    '--dsw-alias-label-caption',
    '--dsw-alias-state-business-primary',
    '--dsw-alias-state-success-primary',
    '--dsw-alias-state-success-text',
    '--dsw-alias-state-warn-label',
    '--dsw-alias-state-warn-primary',
  ];
  for (const key of syncedKeys) {
    assert.equal(mobileLight[key], desktopLight[key], `mobile light ${key} must match desktop`);
    assert.equal(mobileDark[key], desktopDark[key], `mobile dark ${key} must match desktop`);
  }

  const assertPair = (label, fgColor, bgColor, minRatio) => {
    const ratio = wcagContrast(fgColor, bgColor);
    assert.ok(ratio >= minRatio, `${label}: expected >= ${minRatio}:1, got ${ratio.toFixed(2)}:1`);
  };

  // Light mode text pairs (>= 4.5:1)
  const lightBase = parseRgbColor(desktopLight['--dsw-alias-bg-base']);
  const lightSidebar = parseRgbColor(desktopLight['--dsw-specific-sidebar-fill']);
  const lightWarnTint = parseRgbColor(desktopLight['--dsw-alias-state-warn-tertiary']);
  const lightSuccess = parseRgbColor(desktopLight['--dsw-alias-state-success-primary']);
  const lightSuccessTint = blendOver({ ...lightSuccess, a: 0.14 }, parseRgbColor('rgb(229, 239, 243)'));

  assertPair('light caption on base', parseRgbColor(desktopLight['--dsw-alias-label-caption']), lightBase, 4.5);
  assertPair('light caption on sidebar', parseRgbColor(desktopLight['--dsw-alias-label-caption']), lightSidebar, 4.5);
  assertPair('light warn-label on base', parseRgbColor(desktopLight['--dsw-alias-state-warn-label']), lightBase, 4.5);
  assertPair('light warn-label on sidebar', parseRgbColor(desktopLight['--dsw-alias-state-warn-label']), lightSidebar, 4.5);
  assertPair('light warn-label on warn-tertiary', parseRgbColor(desktopLight['--dsw-alias-state-warn-label']), lightWarnTint, 4.5);
  assertPair('light business-primary on base', parseRgbColor(desktopLight['--dsw-alias-state-business-primary']), lightBase, 4.5);
  assertPair('light business-primary on sidebar', parseRgbColor(desktopLight['--dsw-alias-state-business-primary']), lightSidebar, 4.5);
  assertPair('light avatar fg on business-primary', parseRgbColor(desktopLight['--dsw-alias-label-primary-foreground']), parseRgbColor(desktopLight['--dsw-alias-state-business-primary']), 4.5);
  assertPair('light success-primary on base', lightSuccess, lightBase, 4.5);
  assertPair('light success-text on 14% tint', parseRgbColor(desktopLight['--dsw-alias-state-success-text']), lightSuccessTint, 4.5);

  // Light mode non-text borders & status indicators (>= 3.0:1)
  const lightBorderControl = parseRgbColor(desktopLight['--dsw-alias-border-control']);
  assertPair('light border-control on base', lightBorderControl, lightBase, 3.0);
  assertPair('light border-control on sidebar', lightBorderControl, lightSidebar, 3.0);
  assertPair('light warn-primary on base', parseRgbColor(desktopLight['--dsw-alias-state-warn-primary']), lightBase, 3.0);
  assertPair('light warn-primary on sidebar', parseRgbColor(desktopLight['--dsw-alias-state-warn-primary']), lightSidebar, 3.0);
  assertPair('light success-primary indicator on base', lightSuccess, lightBase, 3.0);

  // Dark mode text pairs (>= 4.5:1)
  const darkBase = parseRgbColor(desktopDark['--dsw-alias-bg-base']);
  const darkLayer1 = parseRgbColor(desktopDark['--dsw-alias-bg-layer-1']);
  const darkLayer3 = parseRgbColor(desktopDark['--dsw-alias-bg-layer-3']);
  assertPair('dark caption on base', parseRgbColor(desktopDark['--dsw-alias-label-caption']), darkBase, 4.5);
  assertPair('dark caption on layer-1', parseRgbColor(desktopDark['--dsw-alias-label-caption']), darkLayer1, 4.5);
  assertPair('dark caption on layer-3', parseRgbColor(desktopDark['--dsw-alias-label-caption']), darkLayer3, 4.5);
  assertPair('dark warn-label on base', parseRgbColor(desktopDark['--dsw-alias-state-warn-label']), darkBase, 4.5);
  assertPair('dark warn-label on layer-1', parseRgbColor(desktopDark['--dsw-alias-state-warn-label']), darkLayer1, 4.5);
  assertPair('dark business-primary on base', parseRgbColor(desktopDark['--dsw-alias-state-business-primary']), darkBase, 4.5);
  assertPair('dark avatar fg on business-primary', parseRgbColor(desktopDark['--dsw-alias-label-primary-foreground']), parseRgbColor(desktopDark['--dsw-alias-state-business-primary']), 4.5);
  assertPair('dark success-primary on base', parseRgbColor(desktopDark['--dsw-alias-state-success-primary']), darkBase, 4.5);
  assertPair('dark success-text on base', parseRgbColor(desktopDark['--dsw-alias-state-success-text']), darkBase, 4.5);

  // Dark mode non-text borders & status indicators (>= 3.0:1)
  const darkBorderControl = parseRgbColor(desktopDark['--dsw-alias-border-control']);
  assertPair('dark border-control on base', darkBorderControl, darkBase, 3.0);
  assertPair('dark border-control on layer-1', darkBorderControl, darkLayer1, 3.0);
  assertPair('dark border-control on layer-3', darkBorderControl, darkLayer3, 3.0);
  assertPair('dark warn-primary on layer-1', parseRgbColor(desktopDark['--dsw-alias-state-warn-primary']), darkLayer1, 3.0);

  // Boot screen tokens (>= 4.5:1)
  const bootLight = parseCssBlockVars(bootTokensCss, rootRe);
  const bootDark = parseCssBlockVars(bootTokensCss, darkRe);
  const lightPillOverWhite = blendOver(parseRgbColor(bootLight['--boot-under-pill']), parseRgbColor('rgb(255, 255, 255)'));
  const lightPillOverOcean = blendOver(parseRgbColor(bootLight['--boot-under-pill']), parseRgbColor('rgb(84, 128, 152)'));
  const darkPillOverOcean = blendOver(parseRgbColor(bootDark['--boot-under-pill']), parseRgbColor('rgb(4, 13, 23)'));
  assertPair('boot light under on pill (white fallback)', parseRgbColor(bootLight['--boot-under']), lightPillOverWhite, 4.5);
  assertPair('boot light under on pill (ocean)', parseRgbColor(bootLight['--boot-under']), lightPillOverOcean, 4.5);
  assertPair('boot dark under on pill (ocean)', parseRgbColor(bootDark['--boot-under']), darkPillOverOcean, 4.5);
  assertPair('boot light alert-ink on alert', parseRgbColor(bootLight['--boot-alert-ink']), parseRgbColor(bootLight['--boot-alert']), 4.5);
  assertPair('boot dark alert-ink on alert', parseRgbColor(bootDark['--boot-alert-ink']), parseRgbColor(bootDark['--boot-alert']), 4.5);

  // Interactive control border & component contracts
  assert.match(mobileAppCss, /\.ghost-btn\s*\{[^}]*border:\s*1px solid var\(--dsw-alias-border-control\)/);
  assert.doesNotMatch(mobileAppCss, /\.connect-entry-hint\s*\{[^}]*opacity:/);
  assert.match(mobileAppCss, /\.cloud-badge\s*\{[^}]*color:\s*var\(--dsw-alias-state-success-text\)/);
  assert.match(mobileAppCss, /\.avatar\s*\{[^}]*color:\s*var\(--dsw-alias-label-primary-foreground\)/);
  assert.match(whaleViewerCss, /--whale-border-control:\s*var\(--dsw-alias-border-control\)/);
  assert.match(whaleComponentsCss, /\.whale-button\[data-variant=outline\]\s*\{[^}]*border-color:\s*var\(--whale-border-control\)/);
  assert.match(whaleComponentsCss, /\.whale-input\s*\{[^}]*border:\s*1px solid var\(--whale-border-control\)/);
  assert.match(whaleComponentsCss, /\.whale-segments\s*\{[^}]*border:\s*1px solid var\(--whale-border-control\)/);
  assert.match(whaleComponentsCss, /\.whale-radio-group\[data-variant=cards\]\s*>\s*\.whale-radio-option\s*\{[^}]*border:\s*1px solid var\(--whale-border-control\)/);
  assert.match(whaleComponentsCss, /\.whale-radio-group\[data-variant=pills\]\s*>\s*\.whale-radio-option\s*\{[^}]*border:\s*1px solid var\(--whale-border-control\)/);
  assert.match(bootCss, /\.ticker-inner\s*\{[^}]*background:\s*var\(--boot-under-pill\)/);
  assert.doesNotMatch(bootCss, /\.ticker-count\s*\{[^}]*opacity:/);
  assert.doesNotMatch(bootCss, /\.ticker-open\s*\{[^}]*opacity:/);
  assert.match(bootCss, /@media\s*\(forced-colors:\s*active\)[\s\S]*?\.brand\s*\{[\s\S]*?color:\s*CanvasText/);
});

function createMinimalDoc() {
  const nodes = [];
  const makeEl = (tag) => {
    const attrs = new Map();
    const classes = new Set();
    const style = { setProperty(k, v) { this[k] = v; }, removeProperty(k) { delete this[k]; } };
    const el = {
      tagName: String(tag).toUpperCase(),
      attrs,
      dataset: {},
      style,
      children: [],
      isConnected: true,
      textContent: '',
      classList: {
        add: (...names) => names.forEach((n) => classes.add(n)),
        remove: (...names) => names.forEach((n) => classes.delete(n)),
        contains: (n) => classes.has(n),
      },
      set className(val) {
        classes.clear();
        for (const c of String(val || '').split(/\s+/).filter(Boolean)) classes.add(c);
        attrs.set('class', [...classes].join(' '));
      },
      get className() {
        return [...classes].join(' ');
      },
      setAttribute(k, v) {
        attrs.set(k, String(v));
        if (k === 'class') this.className = v;
      },
      getAttribute(k) {
        return attrs.has(k) ? attrs.get(k) : null;
      },
      appendChild(child) {
        if (child) this.children.push(child);
        return child;
      },
      append(...items) {
        for (const item of items) if (item) this.children.push(item);
      },
      addEventListener() {},
      removeEventListener() {},
    };
    nodes.push(el);
    return el;
  };
  const body = makeEl('body');
  const documentElement = makeEl('html');
  return {
    body,
    documentElement,
    createElement: makeEl,
    addEventListener() {},
    removeEventListener() {},
    querySelectorAll(selector) {
      if (selector.startsWith('.')) {
        const cls = selector.slice(1);
        return nodes.filter((el) => el.classList.contains(cls));
      }
      return [];
    },
  };
}

test('feedback.js exposes announce(message, options) backed by persistent polite/assertive live regions', () => {
  const liveAnnouncerSrc = fs.readFileSync(path.join(__dirname, '../shared/live-announcer.js'), 'utf8');
  const doc = createMinimalDoc();
  const win = {
    innerWidth: 1000,
    innerHeight: 700,
    addEventListener() {},
  };
  const sandbox = {
    document: doc,
    window: win,
    MutationObserver: class { observe() {} disconnect() {} },
    ResizeObserver: class { observe() {} },
    requestAnimationFrame: () => 1,
    setTimeout,
    clearTimeout,
    innerWidth: 1000,
    innerHeight: 700,
    module: undefined,
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(`${domSrc}\n${liveAnnouncerSrc}\n${feedbackSrc}`, sandbox);

  assert.equal(typeof win.shellFeedback.announce, 'function');
  const regions = doc.querySelectorAll('.whale-live-region');
  assert.equal(regions.length, 2);
  assert.equal(regions[0].getAttribute('role'), 'status');
  assert.equal(regions[1].getAttribute('role'), 'alert');

  assert.equal(win.shellFeedback.announce('已保存设置'), true);
  assert.equal(regions[0].textContent, '已保存设置');
  assert.equal(win.shellFeedback.announce('已保存设置'), false);

  assert.equal(win.shellFeedback.announce('连接断开', { politeness: 'assertive' }), true);
  assert.equal(regions[1].textContent, '连接断开');
});
