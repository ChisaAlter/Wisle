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

  querySelectorAll(selector) {
    const list = this.childrenBySelector[selector];
    if (!list) return [];
    return Array.isArray(list) ? list : [list];
  }

  click() {
    if (typeof this.onClick === 'function') this.onClick();
  }
}

function makeSandbox(map, rootAttrs = {}, rootDataset = {}, extraDocument = {}) {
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
    ...extraDocument,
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

function baseClassicMap() {
  return {
    '[data-dsh-frame]': new FakeElement({
      style: { backgroundColor: 'rgb(240, 242, 245)', backgroundImage: 'none' },
      rect: { top: 0, bottom: 800, left: 0, right: 1200, width: 1200, height: 800 },
    }),
    '[data-dsh-sidebar]': new FakeElement({
      style: { backgroundColor: 'rgba(0, 0, 0, 0)', backgroundImage: 'none' },
      rect: { top: 0, bottom: 800, left: 0, right: 260, width: 260, height: 800 },
    }),
    '[data-dsh-frame-region="sidebar"]': new FakeElement({
      style: { backgroundColor: 'rgb(240, 242, 245)', backgroundImage: 'none' },
      rect: { top: 0, bottom: 800, left: 0, right: 260, width: 260, height: 800 },
    }),
    '[data-workspace-surface]': new FakeElement({
      style: { display: 'contents', backgroundColor: 'rgba(0, 0, 0, 0)' },
      visible: false,
      rect: { top: 0, bottom: 0, width: 0, height: 0 },
    }),
    '[data-dsh-frame-region="center"]': new FakeElement({
      style: { backgroundColor: 'rgb(255, 255, 255)', backgroundImage: 'none' },
      rect: { top: 0, bottom: 800, left: 260, right: 1200, width: 940, height: 800 },
    }),
    '[data-dsh-shell-mode-toggle="true"]': new FakeElement(),
    '[data-dsh-sidebar-top-strip="true"]': new FakeElement({
      rect: { top: 0, bottom: 40, left: 0, right: 260, width: 260, height: 40 },
    }),
    '[data-dshd-caption="band"]': new FakeElement({
      rect: { top: 0, bottom: 40, left: 0, right: 1200, width: 1200, height: 40 },
    }),
    '[data-dsh-sidebar-search="true"]': new FakeElement({
      style: { webkitAppRegion: 'no-drag' },
      rect: { top: 6.5, bottom: 34.5, left: 186, right: 214, width: 28, height: 28 },
    }),
    '[data-dsh-sidebar-toggle]': new FakeElement({
      style: { webkitAppRegion: 'no-drag' },
      rect: { top: 6.5, bottom: 34.5, left: 220, right: 248, width: 28, height: 28 },
    }),
    '[data-dsh-sidebar-new]': new FakeElement({
      style: { webkitAppRegion: 'no-drag' },
      rect: { top: 46, bottom: 78, left: 8, right: 252, width: 244, height: 32 },
    }),
  };
}

function baseDesktopTabsMap() {
  return {
    '[data-dsh-frame]': new FakeElement({ attrs: { 'data-desktop-tabs': '' } }),
    '[data-dsh-shell-mode-toggle="true"]': new FakeElement(),
    '[data-workspace-surface]': new FakeElement({ style: { backgroundColor: 'rgba(255, 255, 255, 0.94)' } }),
    '[data-dsh-session-tabs]': new FakeElement({ rect: { top: 0, bottom: 40, width: 600, height: 40 } }),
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

test('classic mode enforces unified 40px topbar, 28px centered leading controls, non-occluding drag band, and never skips', async () => {
  const okMap = baseClassicMap();
  okMap['[data-main-panel], [data-main-panel-full]'] = new FakeElement();
  const { pageEval: okEval } = makeSandbox(okMap, { 'data-dsh-theme': 'amber', 'data-dsh-backdrop': 'solid' }, { desktopTabs: 'false' }, {
    elementFromPoint: () => okMap['[data-dsh-sidebar-toggle]'],
  });
  /** @type {Array<{ name: string, ok: boolean, detail: string }>} */
  const calls = [];
  await recordDesktopTabsGeometry(okEval, {}, (name, ok, detail) => {
    calls.push({ name, ok, detail });
  }, { expectedMode: 'secondary' });
  assert.deepEqual(calls, [{ name: 'frame.desktopTabsGeometry.secondary', ok: true, detail: 'classic secondary ok' }]);

  const bareClassic = makeSandbox({
    '[data-dsh-frame]': new FakeElement(),
    '#dshd-shell-titlebar-trailing': new FakeElement(),
  }, {}, { desktopTabs: 'false' });
  const bareRes = await checkDesktopTabsGeometry(bareClassic.pageEval, {}, { expectedMode: 'blank' });
  assert.equal(bareRes.skipped, false, 'classic mode must never silently skip');
  assert.equal(bareRes.ok, false);
  assert.match(bareRes.detail, /missing classic sidebar top strip/);

  const badHeightMap = baseClassicMap();
  badHeightMap['[data-dsh-sidebar-top-strip="true"]'] = new FakeElement({
    rect: { top: 0, bottom: 44, left: 0, right: 260, width: 260, height: 44 },
  });
  badHeightMap['[data-dshd-caption="band"]'] = new FakeElement({
    rect: { top: 0, bottom: 48, left: 0, right: 1200, width: 1200, height: 48 },
  });
  badHeightMap['[data-dsh-sidebar-search="true"]'] = new FakeElement({
    rect: { top: 10, bottom: 40, left: 186, right: 216, width: 30, height: 30 },
  });
  const { pageEval: badHeightEval } = makeSandbox(badHeightMap, {}, { desktopTabs: 'false' });
  const badHeightRes = await checkDesktopTabsGeometry(badHeightEval, {}, { expectedMode: 'blank' });
  assert.equal(badHeightRes.ok, false);
  assert.match(badHeightRes.detail, /classic top strip height 44\.0px != 40px/);
  assert.match(badHeightRes.detail, /classic caption drag band height 48\.0px != 40px/);
  assert.match(badHeightRes.detail, /classic leading control\[0\] height 30\.0px != 28px/);
  assert.match(badHeightRes.detail, /overlaps new-session control/);

  const occludedMap = baseClassicMap();
  const captionBand = occludedMap['[data-dshd-caption="band"]'];
  const { pageEval: occludedEval } = makeSandbox(occludedMap, {}, { desktopTabs: 'false' }, {
    elementFromPoint: () => captionBand,
  });
  const occludedRes = await checkDesktopTabsGeometry(occludedEval, {}, { expectedMode: 'blank' });
  assert.equal(occludedRes.ok, false);
  assert.match(occludedRes.detail, /occludes interactive control/);
});

test('checkSurface validates [data-dsh-frame] and [data-dsh-sidebar] backgroundColor and backgroundImage across tabs and classic', async () => {
  const leakedTabsMap = baseDesktopTabsMap();
  leakedTabsMap['[data-dsh-frame]'] = new FakeElement({
    attrs: { 'data-desktop-tabs': '' },
    style: {
      backgroundColor: 'rgb(248, 244, 236)',
      backgroundImage: 'radial-gradient(circle at 20% 0%, rgba(226, 238, 255, 0.9), transparent)',
    },
  });
  leakedTabsMap['[data-dsh-sidebar]'] = new FakeElement({
    style: {
      backgroundColor: 'not-a-color',
      backgroundImage: 'linear-gradient(180deg, rgb(241, 244, 249), rgb(230, 236, 246))',
    },
  });
  const { pageEval: leakedTabsEval } = makeSandbox(leakedTabsMap, {
    'data-dsh-theme': 'amber',
    'data-dsh-backdrop': 'solid',
  });
  const leakedTabsRes = await checkDesktopTabsGeometry(leakedTabsEval, {}, { expectedMode: 'blank' });
  assert.equal(leakedTabsRes.ok, false);
  assert.match(leakedTabsRes.detail, /\[data-dsh-frame\] leaked DeepSeek backgroundImage under theme "amber"/);
  assert.match(leakedTabsRes.detail, /\[data-dsh-sidebar\] invalid backgroundColor/);
  assert.match(leakedTabsRes.detail, /\[data-dsh-sidebar\] leaked DeepSeek backgroundImage under theme "amber"/);

  const leakedClassicMap = baseClassicMap();
  leakedClassicMap['[data-dsh-sidebar]'] = new FakeElement({
    style: {
      backgroundColor: 'rgba(0, 0, 0, 0)',
      backgroundImage: 'linear-gradient(90deg, rgba(100, 120, 140, 0.2), transparent)',
    },
  });
  const { pageEval: leakedClassicEval } = makeSandbox(leakedClassicMap, {
    'data-dsh-theme': 'celadon',
    'data-dsh-backdrop': 'solid',
  }, { desktopTabs: 'false' });
  const leakedClassicRes = await checkDesktopTabsGeometry(leakedClassicEval, {}, { expectedMode: 'blank' });
  assert.equal(leakedClassicRes.ok, false);
  assert.match(leakedClassicRes.detail, /\[data-dsh-sidebar\] unexpected backgroundImage in solid non-deepseek theme "celadon"/);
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

test('session tab vertical symmetry passes when 30px tab and 18px leading icon center between 1px frame ring and workspace surface', async () => {
  const map = baseDesktopTabsMap();
  map['[data-workspace-surface]'] = new FakeElement({
    style: { backgroundColor: 'rgba(255, 255, 255, 0.94)' },
    rect: { top: 40, bottom: 800, width: 1000, height: 760 },
  });
  const leading = new FakeElement({ rect: { top: 11.5, bottom: 29.5, width: 18, height: 18 } });
  map['[data-dsh-session-tab]'] = [
    new FakeElement({
      rect: { top: 5.5, bottom: 35.5, width: 180, height: 30 },
      childrenBySelector: {
        '[data-dsh-session-tab-close]': new FakeElement(),
        '[data-dsh-session-tab-leading]': leading,
      },
    }),
  ];
  const { pageEval } = makeSandbox(map);
  const res = await checkDesktopTabsGeometry(pageEval, {}, { expectedMode: 'blank' });
  assert.equal(res.ok, true, res.detail);
});

test('session tab vertical symmetry flags outer asymmetry > 1.5px and accounts for window-maximized/fullscreen/native-frame states', async () => {
  const asymMap = baseDesktopTabsMap();
  asymMap['[data-workspace-surface]'] = new FakeElement({
    style: { backgroundColor: 'rgba(255, 255, 255, 0.94)' },
    rect: { top: 40, bottom: 800, width: 1000, height: 760 },
  });
  asymMap['[data-dsh-session-tab]'] = [
    new FakeElement({
      rect: { top: 1, bottom: 31, width: 180, height: 30 },
      childrenBySelector: { '[data-dsh-session-tab-close]': new FakeElement() },
    }),
  ];
  const { pageEval: asymEval } = makeSandbox(asymMap);
  const asymRes = await checkDesktopTabsGeometry(asymEval, {}, { expectedMode: 'blank' });
  assert.equal(asymRes.ok, false);
  assert.match(asymRes.detail, /outer vertical asymmetry 9\.0px > 1\.5px/);

  for (const attr of ['data-window-maximized', 'data-fullscreen', 'data-native-window-frame']) {
    const noRingMap = baseDesktopTabsMap();
    noRingMap['[data-workspace-surface]'] = new FakeElement({
      style: { backgroundColor: 'rgba(255, 255, 255, 0.94)' },
      rect: { top: 40, bottom: 800, width: 1000, height: 760 },
    });
    noRingMap['[data-dsh-session-tab]'] = [
      new FakeElement({
        rect: { top: 5, bottom: 35, width: 180, height: 30 },
        childrenBySelector: { '[data-dsh-session-tab-close]': new FakeElement() },
      }),
    ];
    const { pageEval: noRingEval } = makeSandbox(noRingMap, { [attr]: '' });
    const okRes = await checkDesktopTabsGeometry(noRingEval, {}, { expectedMode: 'blank' });
    assert.equal(okRes.ok, true, `${attr} should use 0px top ring boundary: ${okRes.detail}`);

    noRingMap['[data-dsh-session-tab]'] = [
      new FakeElement({
        rect: { top: 6, bottom: 36, width: 180, height: 30 },
        childrenBySelector: { '[data-dsh-session-tab-close]': new FakeElement() },
      }),
    ];
    const badRes = await checkDesktopTabsGeometry(noRingEval, {}, { expectedMode: 'blank' });
    assert.equal(badRes.ok, false, `${attr} should fail when offset by 2px asymmetry`);
    assert.match(badRes.detail, /outer vertical asymmetry 2\.0px > 1\.5px/);
  }
});

test('session tab vertical symmetry falls back to session-tabs bottom edge, checks leading midpoint offset, and skips 0-height mocks', async () => {
  const fallbackMap = baseDesktopTabsMap();
  fallbackMap['[data-dsh-session-tabs]'] = new FakeElement({
    rect: { top: 0, bottom: 40, width: 600, height: 40 },
  });
  fallbackMap['[data-dsh-session-tab]'] = [
    new FakeElement({
      rect: { top: 2, bottom: 32, width: 180, height: 30 },
      childrenBySelector: { '[data-dsh-session-tab-close]': new FakeElement() },
    }),
  ];
  const { pageEval: fallbackEval } = makeSandbox(fallbackMap);
  const fallbackRes = await checkDesktopTabsGeometry(fallbackEval, {}, { expectedMode: 'blank' });
  assert.equal(fallbackRes.ok, false);
  assert.match(fallbackRes.detail, /outer vertical asymmetry 7\.0px > 1\.5px/);

  const leadingOffsetMap = baseDesktopTabsMap();
  leadingOffsetMap['[data-workspace-surface]'] = new FakeElement({
    style: { backgroundColor: 'rgba(255, 255, 255, 0.94)' },
    rect: { top: 40, bottom: 800, width: 1000, height: 760 },
  });
  leadingOffsetMap['[data-dsh-session-tab]'] = [
    new FakeElement({
      rect: { top: 5.5, bottom: 35.5, width: 180, height: 30 },
      childrenBySelector: {
        '[data-dsh-session-tab-close]': new FakeElement(),
        '[data-dsh-session-tab-leading]': new FakeElement({
          rect: { top: 14, bottom: 32, width: 18, height: 18 },
        }),
      },
    }),
  ];
  const { pageEval: leadingEval } = makeSandbox(leadingOffsetMap);
  const leadingRes = await checkDesktopTabsGeometry(leadingEval, {}, { expectedMode: 'blank' });
  assert.equal(leadingRes.ok, false);
  assert.match(leadingRes.detail, /leading vertical midpoint offset 2\.5px > 1\.5px/);

  const zeroHeightMap = baseDesktopTabsMap();
  zeroHeightMap['[data-workspace-surface]'] = new FakeElement({
    style: { backgroundColor: 'rgba(255, 255, 255, 0.94)' },
    rect: { top: 40, bottom: 800, width: 1000, height: 760 },
  });
  zeroHeightMap['[data-dsh-session-tab]'] = [
    new FakeElement({
      rect: { top: 0, bottom: 0, width: 180, height: 0 },
      childrenBySelector: {
        '[data-dsh-session-tab-close]': new FakeElement(),
        '[data-dsh-session-tab-leading]': new FakeElement({
          rect: { top: 0, bottom: 0, width: 18, height: 0 },
        }),
      },
    }),
  ];
  const { pageEval: zeroEval } = makeSandbox(zeroHeightMap);
  const zeroRes = await checkDesktopTabsGeometry(zeroEval, {}, { expectedMode: 'blank' });
  assert.equal(zeroRes.ok, true, zeroRes.detail);
});

test('active single-row header vertical symmetry enforces child centering, row spread, and symmetric header border', async () => {
  const HEADER_CHILDREN_SEL = 'button, [role="tab"], [data-open-target], [data-git-toolbar], .dsh-bots-avatar-wrap, svg';
  const makeActiveHeader = (headerStyle, headerChildren) => {
    const map = baseDesktopTabsMap();
    const trailing = new FakeElement();
    const rightbarBtn = new FakeElement();
    map['[data-dsh-header][data-desktop-single-header="true"]'] = new FakeElement({
      style: { display: 'flex', borderTopWidth: '0px', borderBottomWidth: '0px', ...headerStyle },
      rect: { top: 40, bottom: 84, width: 1000, height: 44 },
      childrenBySelector: {
        header: new FakeElement({ style: { display: 'contents' } }),
        '[data-desktop-trailing-bar]': trailing,
        '[data-desktop-header-rightbar-btn="true"]': rightbarBtn,
        [HEADER_CHILDREN_SEL]: headerChildren,
      },
    });
    return makeSandbox(map);
  };

  const centered = makeActiveHeader({}, [
    new FakeElement({ attrs: { 'aria-label': '鱼鱼 · 主对话' }, rect: { top: 47, bottom: 77, width: 140, height: 30 } }),
    new FakeElement({ attrs: { 'aria-label': '工作台' }, rect: { top: 47, bottom: 77, width: 80, height: 30 } }),
    new FakeElement({ attrs: { 'data-panel-toggle': 'rightbar' }, rect: { top: 47, bottom: 77, width: 30, height: 30 } }),
  ]);
  const okRes = await checkDesktopTabsGeometry(centered.pageEval, {}, { expectedMode: 'active', probeOverflowMenu: false });
  assert.equal(okRes.ok, true, okRes.detail);

  const misaligned = makeActiveHeader({ borderBottomWidth: '0.5px' }, [
    new FakeElement({ attrs: { 'aria-label': '鱼鱼 · 主对话' }, rect: { top: 45, bottom: 75, width: 140, height: 30 } }),
    new FakeElement({ attrs: { 'data-panel-toggle': 'rightbar' }, rect: { top: 47.5, bottom: 77.5, width: 30, height: 30 } }),
  ]);
  const badRes = await checkDesktopTabsGeometry(misaligned.pageEval, {}, { expectedMode: 'active', probeOverflowMenu: false });
  assert.equal(badRes.ok, false);
  assert.match(badRes.detail, /asymmetric layout border/);
  assert.match(badRes.detail, /鱼鱼 · 主对话 vertical midpoint offset 1\.8px > 1\.0px/);
  assert.match(badRes.detail, /child vertical center spread 2\.5px > 1\.5px/);
});

test('active mode keeps rightbar button strict on ordinary sessions and enforces Task Deck toggle + 0px rightbar on rightbar=none bot sessions', async () => {
  // 1. Ordinary active session missing rightbar button must FAIL even if task deck toggle is absent.
  {
    const map = baseDesktopTabsMap();
    map['[data-dsh-header][data-desktop-single-header="true"]'] = new FakeElement({
      rect: { top: 40, bottom: 84, width: 1000, height: 44 },
      childrenBySelector: {
        header: new FakeElement({ style: { display: 'contents' } }),
        '[data-desktop-trailing-bar]': new FakeElement(),
      },
    });
    const { pageEval } = makeSandbox(map);
    const res = await checkDesktopTabsGeometry(pageEval, {}, { expectedMode: 'active', probeOverflowMenu: false });
    assert.equal(res.ok, false);
    assert.match(res.detail, /missing active-session header rightbar button/);
  }

  // 2. Active rightbar=none bot session passes with visible task deck toggle, hidden rightbar btn, and 0px rightbar track.
  {
    const map = baseDesktopTabsMap();
    map['[data-dsh-bot-rightbar="none"]'] = new FakeElement();
    map['[data-dsh-frame-region="rightbar"]'] = new FakeElement({ rect: { width: 0, height: 800 } });
    map['[data-dsh-header][data-desktop-single-header="true"]'] = new FakeElement({
      rect: { top: 40, bottom: 84, width: 1000, height: 44 },
      childrenBySelector: {
        header: new FakeElement({ style: { display: 'contents' } }),
        '[data-dsh-bots-conv-leading]': new FakeElement(),
        '[data-desktop-trailing-bar]': new FakeElement(),
        '[data-bot-task-deck-toggle="true"]': new FakeElement({ rect: { top: 48, bottom: 76, width: 72, height: 28 } }),
      },
    });
    const { pageEval } = makeSandbox(map);
    const res = await checkDesktopTabsGeometry(pageEval, {}, { expectedMode: 'active', probeOverflowMenu: false });
    assert.equal(res.ok, true, res.detail);
  }

  // 3. Active rightbar=none bot session FAILS if task deck toggle is missing, rightbar button leaks, or fixed rightbar track > 0px.
  {
    const map = baseDesktopTabsMap();
    map['[data-dsh-bot-rightbar="none"]'] = new FakeElement();
    map['[data-dsh-frame-region="rightbar"]'] = new FakeElement({ rect: { width: 320, height: 800 } });
    map['[data-dsh-header][data-desktop-single-header="true"]'] = new FakeElement({
      rect: { top: 40, bottom: 84, width: 1000, height: 44 },
      childrenBySelector: {
        header: new FakeElement({ style: { display: 'contents' } }),
        '[data-dsh-bots-conv-leading]': new FakeElement(),
        '[data-desktop-trailing-bar]': new FakeElement(),
        '[data-desktop-header-rightbar-btn="true"]': new FakeElement(),
      },
    });
    const { pageEval } = makeSandbox(map);
    const res = await checkDesktopTabsGeometry(pageEval, {}, { expectedMode: 'active', probeOverflowMenu: false });
    assert.equal(res.ok, false);
    assert.match(res.detail, /missing active bot session task deck toggle/);
    assert.match(res.detail, /unexpected active-session header rightbar button/);
    assert.match(res.detail, /fixed rightbar track open/);
  }

  // 4. Blank mode fails on orphan bot task deck toggle.
  {
    const map = baseDesktopTabsMap();
    map['[data-bot-task-deck-toggle="true"]'] = new FakeElement();
    const { pageEval } = makeSandbox(map);
    const res = await checkDesktopTabsGeometry(pageEval, {}, { expectedMode: 'blank' });
    assert.equal(res.ok, false);
    assert.match(res.detail, /orphan bot task deck toggle/);
  }
});

test('desktopTabs mode rejects collapsed session tab bar and occluded or drag-inheriting tab controls', async () => {
  // 1. Missing or collapsed (e.g. 4px 0-tab) [data-dsh-session-tabs] must fail.
  {
    const collapsedMap = baseDesktopTabsMap();
    collapsedMap['[data-dsh-session-tabs]'] = new FakeElement({ rect: { top: 0, bottom: 40, width: 4, height: 40 } });
    const { pageEval } = makeSandbox(collapsedMap);
    const res = await checkDesktopTabsGeometry(pageEval, {}, { expectedMode: 'blank' });
    assert.equal(res.ok, false);
    assert.match(res.detail, /session tab bar collapsed to width 4\.0px < 80px/);
  }

  {
    const missingMap = baseDesktopTabsMap();
    delete missingMap['[data-dsh-session-tabs]'];
    const { pageEval } = makeSandbox(missingMap);
    const res = await checkDesktopTabsGeometry(pageEval, {}, { expectedMode: 'blank' });
    assert.equal(res.ok, false);
    assert.match(res.detail, /missing visible session tab bar/);
  }

  // 2. Visible tab or '+' inheriting app-region: drag or occluded by captionBand must fail.
  {
    const occludedMap = baseDesktopTabsMap();
    const captionBand = new FakeElement({ rect: { top: 0, bottom: 40, left: 0, right: 1200, width: 1200, height: 40 } });
    occludedMap['[data-dshd-caption="band"]'] = captionBand;
    occludedMap['[data-dsh-session-tab]'] = [
      new FakeElement({
        style: { webkitAppRegion: 'drag' },
        rect: { top: 5, bottom: 35, left: 260, right: 440, width: 180, height: 30 },
        childrenBySelector: { '[data-dsh-session-tab-close]': new FakeElement() },
      }),
    ];
    occludedMap['[data-dsh-session-tab-new]'] = new FakeElement({
      style: { webkitAppRegion: 'no-drag' },
      rect: { top: 6, bottom: 34, left: 448, right: 476, width: 28, height: 28 },
    });
    const { pageEval } = makeSandbox(occludedMap, {}, {}, {
      elementFromPoint: () => captionBand,
    });
    const res = await checkDesktopTabsGeometry(pageEval, {}, { expectedMode: 'blank' });
    assert.equal(res.ok, false);
    assert.match(res.detail, /desktopTabs interactive control must not inherit app-region: drag/);
    assert.match(res.detail, /desktopTabs caption drag band occludes interactive control/);
  }
});
