'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const {
  checkDesktopTabsGeometry,
  recordDesktopTabsGeometry,
} = require('./desktop-tabs-geometry-guard');

class FakeElement {
  constructor(opts = {}) {
    this.attrs = { ...(opts.attrs || {}) };
    this.dataset = { ...(opts.dataset || {}) };
    this.style = {
      visibility: 'visible',
      backgroundColor: 'rgba(255, 255, 255, 0.96)',
      display: 'flex',
      ...(opts.style || {}),
    };
    this.rect = { width: 252, height: 44, ...(opts.rect || {}) };
    this.visible = opts.visible !== false;
    this.childrenBySelector = opts.childrenBySelector || {};
    this.onClick = opts.onClick || null;
  }

  hasAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this.attrs, name) && this.attrs[name] !== undefined;
  }

  getAttribute(name) {
    return this.hasAttribute(name) ? String(this.attrs[name]) : null;
  }

  getClientRects() {
    return this.visible ? [this.rect] : [];
  }

  getBoundingClientRect() {
    return this.rect;
  }

  querySelector(selector) {
    const list = this.childrenBySelector[selector];
    return Array.isArray(list) ? (list[0] || null) : (list || null);
  }

  click() {
    if (typeof this.onClick === 'function') this.onClick();
  }
}

function makeSandbox(map, rootAttrs = {}, rootDataset = {}) {
  const rootEl = new FakeElement({ attrs: rootAttrs, dataset: rootDataset });
  const document = {
    documentElement: rootEl,
    querySelector(selector) {
      const value = map[selector];
      return Array.isArray(value) ? (value[0] || null) : (value || null);
    },
    querySelectorAll(selector) {
      const value = map[selector];
      if (!value) return [];
      return Array.isArray(value) ? value : [value];
    },
  };
  const pageEval = async (_wc, fn, ...args) => {
    const script = `(${fn.toString()})(...__args)`;
    return vm.runInNewContext(script, {
      document,
      HTMLElement: FakeElement,
      getComputedStyle: (el) => el.style,
      __args: args,
    });
  };
  return { pageEval, map };
}

function baseDesktopTabsMap() {
  return {
    '[data-dsh-frame]': new FakeElement({ attrs: { 'data-desktop-tabs': '' } }),
    '[data-dsh-shell-mode-toggle="true"]': new FakeElement(),
    '[data-workspace-surface]': new FakeElement({ style: { backgroundColor: 'rgba(255, 255, 255, 0.94)' } }),
    '[data-dsh-session-tab]': [
      new FakeElement({ childrenBySelector: { '[data-dsh-session-tab-close]': new FakeElement() } }),
    ],
  };
}

test('checkDesktopTabsGeometry rejects missing or unknown expectedMode instead of inferring from DOM', async () => {
  const { pageEval } = makeSandbox(baseDesktopTabsMap());
  const missing = await checkDesktopTabsGeometry(pageEval, {});
  assert.equal(missing.ok, false);
  assert.match(missing.detail, /invalid expectedMode/);
  const invalid = await checkDesktopTabsGeometry(pageEval, {}, { expectedMode: /** @type {any} */ ('auto') });
  assert.equal(invalid.ok, false);
});

test('active mode FAILS when single-row header and buttons are all missing (no false pass via orphan branch)', async () => {
  const { pageEval } = makeSandbox(baseDesktopTabsMap());
  const res = await checkDesktopTabsGeometry(pageEval, {}, { expectedMode: 'active' });
  assert.equal(res.skipped, false);
  assert.equal(res.ok, false);
  assert.match(res.detail, /missing active-session single-row header/);
});

test('active mode verifies 44px single-row header, display:contents, and command menu mount/unmount cycle', async () => {
  const map = baseDesktopTabsMap();
  let menuOpen = false;
  const syncMenu = () => {
    map['[data-desktop-header-overflow-menu="true"]'] = menuOpen
      ? new FakeElement({ attrs: { role: 'menu' }, rect: { width: 252, height: 220 } })
      : null;
  };
  const overflowBtn = new FakeElement({
    onClick: () => {
      menuOpen = !menuOpen;
      syncMenu();
    },
  });
  const rightbarBtn = new FakeElement();
  const innerHeader = new FakeElement({ style: { display: 'contents' } });
  const outerHeader = new FakeElement({
    rect: { width: 1000, height: 44 },
    childrenBySelector: {
      header: innerHeader,
      '[data-desktop-header-overflow-btn="true"]': overflowBtn,
      '[data-desktop-header-rightbar-btn="true"]': rightbarBtn,
    },
  });
  map['[data-dsh-header][data-desktop-single-header="true"]'] = outerHeader;
  map['[data-desktop-header-overflow-btn="true"]'] = overflowBtn;
  map['[data-desktop-header-rightbar-btn="true"]'] = rightbarBtn;

  const { pageEval } = makeSandbox(map);
  const res = await checkDesktopTabsGeometry(pageEval, {}, { expectedMode: 'active', probeOverflowMenu: true });
  assert.equal(res.ok, true, res.detail);
  assert.equal(menuOpen, false, 'probe must close and unmount the command menu');
});

test('active mode fails if overflow menu stays mounted after close', async () => {
  const map = baseDesktopTabsMap();
  const overflowBtn = new FakeElement({
    onClick: () => {
      map['[data-desktop-header-overflow-menu="true"]'] = new FakeElement({
        attrs: { role: 'menu' },
        rect: { width: 252, height: 220 },
      });
    },
  });
  const outerHeader = new FakeElement({
    rect: { width: 1000, height: 44 },
    childrenBySelector: {
      header: new FakeElement({ style: { display: 'contents' } }),
      '[data-desktop-header-overflow-btn="true"]': overflowBtn,
      '[data-desktop-header-rightbar-btn="true"]': new FakeElement(),
    },
  });
  map['[data-dsh-header][data-desktop-single-header="true"]'] = outerHeader;
  map['[data-desktop-header-overflow-btn="true"]'] = overflowBtn;

  const { pageEval } = makeSandbox(map);
  const res = await checkDesktopTabsGeometry(pageEval, {}, { expectedMode: 'active', probeOverflowMenu: true });
  assert.equal(res.ok, false);
  assert.match(res.detail, /stayed mounted after close/);
});

test('blank and secondary modes enforce zero orphan buttons and expected panel presence', async () => {
  const blankMap = baseDesktopTabsMap();
  const { pageEval: blankEval } = makeSandbox(blankMap);
  const okBlank = await checkDesktopTabsGeometry(blankEval, {}, { expectedMode: 'blank' });
  assert.equal(okBlank.ok, true, okBlank.detail);

  blankMap['[data-desktop-header-overflow-btn="true"]'] = new FakeElement();
  const orphanBlank = await checkDesktopTabsGeometry(blankEval, {}, { expectedMode: 'blank' });
  assert.equal(orphanBlank.ok, false);
  assert.match(orphanBlank.detail, /orphan header overflow button/);

  const secMap = baseDesktopTabsMap();
  const { pageEval: secEval } = makeSandbox(secMap);
  const missingSec = await checkDesktopTabsGeometry(secEval, {}, { expectedMode: 'secondary' });
  assert.equal(missingSec.ok, false);
  assert.match(missingSec.detail, /expected secondary panel missing/);

  secMap['[data-main-panel], [data-main-panel-full]'] = new FakeElement();
  const okSec = await checkDesktopTabsGeometry(secEval, {}, { expectedMode: 'secondary' });
  assert.equal(okSec.ok, true, okSec.detail);
});

test('missing frame or dropped data-desktop-tabs fails instead of falsely skipping as classic', async () => {
  const { pageEval: noFrameEval } = makeSandbox({});
  const noFrame = await checkDesktopTabsGeometry(noFrameEval, {}, { expectedMode: 'active' });
  assert.equal(noFrame.skipped, false);
  assert.equal(noFrame.ok, false);
  assert.match(noFrame.detail, /missing \[data-dsh-frame\]/);

  const { pageEval: droppedTabsEval } = makeSandbox(
    { '[data-dsh-frame]': new FakeElement() },
    {},
    { desktopTabs: 'true' },
  );
  const dropped = await checkDesktopTabsGeometry(droppedTabsEval, {}, { expectedMode: 'blank' });
  assert.equal(dropped.skipped, false);
  assert.equal(dropped.ok, false);
  assert.match(dropped.detail, /frame missing data-desktop-tabs/);
});

test('active mode rejects out-of-band widths including subpixel 247.6px and 256.4px outside strict 248..256px band', async () => {
  for (const badWidth of [220, 247.6, 256.4]) {
    const map = baseDesktopTabsMap();
    let menuOpen = false;
    const overflowBtn = new FakeElement({
      onClick: () => {
        menuOpen = !menuOpen;
        map['[data-desktop-header-overflow-menu="true"]'] = menuOpen
          ? new FakeElement({ attrs: { role: 'menu' }, rect: { width: badWidth, height: 220 } })
          : null;
      },
    });
    const outerHeader = new FakeElement({
      rect: { width: 1000, height: 44 },
      childrenBySelector: {
        header: new FakeElement({ style: { display: 'contents' } }),
        '[data-desktop-header-overflow-btn="true"]': overflowBtn,
        '[data-desktop-header-rightbar-btn="true"]': new FakeElement(),
      },
    });
    map['[data-dsh-header][data-desktop-single-header="true"]'] = outerHeader;
    map['[data-desktop-header-overflow-btn="true"]'] = overflowBtn;

    const { pageEval } = makeSandbox(map);
    const res = await checkDesktopTabsGeometry(pageEval, {}, { expectedMode: 'active', probeOverflowMenu: true });
    assert.equal(res.ok, false, `width ${badWidth} must fail strict 248..256px band`);
    assert.match(res.detail, /outside 248\.\.256px band/);
  }
});

test('confirmed classic mode skips geometry assertions cleanly and recordDesktopTabsGeometry names steps by mode', async () => {
  const { pageEval } = makeSandbox({
    '[data-dsh-frame]': new FakeElement(),
    '#dshd-shell-titlebar-trailing': new FakeElement(),
  });
  /** @type {Array<{ name: string, ok: boolean, detail: string }>} */
  const calls = [];
  await recordDesktopTabsGeometry(pageEval, {}, (name, ok, detail) => {
    calls.push({ name, ok, detail });
  }, { expectedMode: 'secondary' });
  assert.deepEqual(calls, [{ name: 'frame.desktopTabsGeometry.secondary', ok: true, detail: 'classic mode' }]);
});

test('translucent backdrops (gradient, wallpaper, acrylic, crystal) allow 0%-100% glass alpha with visible non-zero surface', async () => {
  for (const backdrop of ['gradient', 'wallpaper', 'acrylic', 'crystal']) {
    for (const bg of ['transparent', 'rgba(255, 255, 255, 0)', 'rgba(24, 26, 31, 0.18)', 'rgba(255, 255, 255, 0.52)', 'rgb(255, 255, 255)']) {
      const map = baseDesktopTabsMap();
      map['[data-workspace-surface]'] = new FakeElement({
        style: { backgroundColor: bg },
        rect: { width: 900, height: 600 },
      });
      const { pageEval } = makeSandbox(map, { 'data-dsh-backdrop': backdrop });
      const res = await checkDesktopTabsGeometry(pageEval, {}, { expectedMode: 'blank' });
      assert.equal(res.ok, true, `${backdrop} with ${bg} should pass: ${res.detail}`);
    }
  }
});

test('solid, minimal, and codex skin enforce opaque workspaceSurface while crystal/acrylic still reject hidden or malformed surfaces', async () => {
  for (const [label, rootAttrs] of [
    ['solid', { 'data-dsh-backdrop': 'solid' }],
    ['minimal over crystal', { 'data-dsh-backdrop': 'crystal', 'data-dsh-minimal': '' }],
    ['codex over wallpaper', { 'data-dsh-backdrop': 'wallpaper', 'data-dsh-skin': 'codex' }],
  ]) {
    const map = baseDesktopTabsMap();
    map['[data-workspace-surface]'] = new FakeElement({
      style: { backgroundColor: 'rgba(24, 26, 31, 0.35)' },
      rect: { width: 900, height: 600 },
    });
    const { pageEval } = makeSandbox(map, rootAttrs);
    const res = await checkDesktopTabsGeometry(pageEval, {}, { expectedMode: 'blank' });
    assert.equal(res.ok, false, `${label} must reject low alpha`);
    assert.match(res.detail, /workspaceSurface alpha too low/);
  }

  const zeroMap = baseDesktopTabsMap();
  zeroMap['[data-workspace-surface]'] = new FakeElement({
    style: { backgroundColor: 'rgba(24, 26, 31, 0.2)' },
    rect: { width: 0, height: 600 },
  });
  const { pageEval: zeroEval } = makeSandbox(zeroMap, { 'data-dsh-backdrop': 'crystal' });
  const zeroRes = await checkDesktopTabsGeometry(zeroEval, {}, { expectedMode: 'blank' });
  assert.equal(zeroRes.ok, false);
  assert.match(zeroRes.detail, /hidden or zero-sized/);

  const badBgMap = baseDesktopTabsMap();
  badBgMap['[data-workspace-surface]'] = new FakeElement({
    style: { backgroundColor: 'not-a-color' },
    rect: { width: 900, height: 600 },
  });
  const { pageEval: badBgEval } = makeSandbox(badBgMap, { 'data-dsh-backdrop': 'acrylic' });
  const badBgRes = await checkDesktopTabsGeometry(badBgEval, {}, { expectedMode: 'blank' });
  assert.equal(badBgRes.ok, false);
  assert.match(badBgRes.detail, /invalid backgroundColor/);
});
