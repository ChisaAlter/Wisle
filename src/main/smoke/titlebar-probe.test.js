'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const {
  SMOKE_SURFACES,
  SMOKE_BRANCH,
  SMOKE_GIT,
  SMOKE_TERMINAL,
  inspectSmokeTitlebar,
  buildSmokeTitlebarFields,
  titlebarButtonRect,
  titlebarMenuSnapshot,
  clickTitlebarButton,
  restoreDesktopTabsAfterProbe,
  finalizeTitlebarHitsAfterProbe,
  openActiveSessionForWalk,
  probeActiveTitlebarControls,
  ensureTitlebarReadyForSmokeProbe,
} = require('./titlebar-probe');

class MockEl {
  constructor(opts = {}) {
    this.attrs = { ...(opts.attrs || {}) };
    this.textContent = opts.text || '';
    this.disabled = Boolean(opts.disabled);
    this.rect = { x: 100, y: 12, width: 32, height: 28, ...(opts.rect || {}) };
    this.style = { display: 'flex', visibility: 'visible', ...(opts.style || {}) };
    this.children = opts.children || [];
    this.selectorMap = opts.selectorMap || {};
    this.onClick = opts.onClick || null;
  }

  hasAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this.attrs, name) && this.attrs[name] !== undefined;
  }

  getAttribute(name) {
    return this.hasAttribute(name) ? String(this.attrs[name]) : null;
  }

  matches(selector) {
    if (selector === '[data-desktop-header-overflow-menu="true"]') {
      return this.getAttribute('data-desktop-header-overflow-menu') === 'true';
    }
    return false;
  }

  getBoundingClientRect() {
    return this.rect;
  }

  querySelector(selector) {
    if (this.selectorMap[selector]) return this.selectorMap[selector];
    return this.querySelectorAll(selector)[0] || null;
  }

  querySelectorAll(selector) {
    if (Array.isArray(this.selectorMap[selector])) return this.selectorMap[selector];
    if (selector === 'button' || selector === 'button, [role="menuitem"]') {
      return this.children;
    }
    return [];
  }

  click() {
    if (typeof this.onClick === 'function') this.onClick();
  }
}

function makeWebContents(state) {
  const document = {
    querySelector(selector) {
      const value = state.query(selector);
      return Array.isArray(value) ? (value[0] || null) : (value || null);
    },
    querySelectorAll(selector) {
      const value = state.query(selector);
      if (!value) return [];
      return Array.isArray(value) ? value : [value];
    },
  };
  return {
    debugger: { isAttached: () => false },
    async executeJavaScript(script) {
      return vm.runInNewContext(script, {
        document,
        HTMLElement: MockEl,
        getComputedStyle: (el) => el.style,
      });
    },
  };
}

test('Scheme 2A active session collects visible controls from trailing bar + overflow menu and excludes outer menu from submenu count', async () => {
  let overflowOpen = false;
  let branchSubmenuOpen = false;
  let gitClicked = false;
  let terminalClicked = false;

  const branchBtn = new MockEl({
    attrs: { 'aria-label': '切换分支', 'aria-expanded': 'false' },
    onClick: () => {
      branchSubmenuOpen = true;
      branchBtn.attrs['aria-expanded'] = 'true';
    },
  });
  const gitBtn = new MockEl({
    attrs: { 'aria-label': 'Git 操作' },
    onClick: () => { gitClicked = true; },
  });
  const terminalCmd = new MockEl({
    attrs: { role: 'menuitem', 'data-desktop-command': 'terminal' },
    text: '底部终端抽屉',
    onClick: () => { terminalClicked = true; },
  });
  const inspectorCmd = new MockEl({
    attrs: { role: 'menuitem', 'data-desktop-command': 'inspector' },
    text: '右侧代码差异与预览',
  });
  const hiddenDup = new MockEl({
    attrs: { 'aria-label': '右侧栏' },
    rect: { width: 0, height: 0 },
    style: { display: 'none', visibility: 'visible' },
  });
  const overflowBtn = new MockEl({
    attrs: { 'data-desktop-header-overflow-btn': 'true', 'aria-label': '工作区操作' },
    onClick: () => { overflowOpen = !overflowOpen; },
  });
  const rightbarBtn = new MockEl({
    attrs: { 'data-desktop-header-rightbar-btn': 'true', 'aria-label': '展开右侧检查器' },
    rect: { x: 1120, y: 48, width: 28, height: 28 },
  });
  const trailingBar = new MockEl({ children: [overflowBtn, rightbarBtn] });
  const overflowMenu = new MockEl({
    attrs: { role: 'menu', 'data-desktop-header-overflow-menu': 'true' },
    children: [hiddenDup, branchBtn, gitBtn, terminalCmd, inspectorCmd],
    selectorMap: {
      '[data-desktop-command="terminal"]': terminalCmd,
      '[data-desktop-command="inspector"]': inspectorCmd,
    },
  });
  const branchSubmenu = new MockEl({ attrs: { role: 'menu' } });

  const wc = makeWebContents({
    query(selector) {
      if (selector === '[data-desktop-header-overflow-btn="true"]') return overflowBtn;
      if (selector === '[data-desktop-header-rightbar-btn="true"]') return rightbarBtn;
      if (selector === '[data-desktop-trailing-bar]') return trailingBar;
      if (selector === '[data-desktop-header-overflow-menu="true"]') return overflowOpen ? overflowMenu : null;
      if (selector === '[role="menu"], [data-dsh-motion="popover"][data-state="open"]') {
        const list = [];
        if (overflowOpen) list.push(overflowMenu);
        if (branchSubmenuOpen) list.push(branchSubmenu);
        return list;
      }
      return null;
    },
  });

  const inspected = await inspectSmokeTitlebar(wc);
  assert.equal(inspected.hasTitlebar, true);
  assert.equal(inspected.titlebarMode, 'desktop-tabs-active');
  assert.equal(inspected.switchedFromDesktopHero, false);
  assert.equal(overflowOpen, false, 'inspectSmokeTitlebar must close the overflow menu after collecting buttons');
  assert.ok(inspected.titlebarButtons.some((label) => new RegExp(SMOKE_SURFACES, 'i').test(label)));
  assert.ok(inspected.titlebarButtons.some((label) => new RegExp(SMOKE_TERMINAL, 'i').test(label)));
  assert.ok(inspected.titlebarButtons.some((label) => new RegExp(SMOKE_BRANCH, 'i').test(label)));
  assert.ok(inspected.titlebarButtons.some((label) => new RegExp(SMOKE_GIT, 'i').test(label)));

  const rightbarPoint = await titlebarButtonRect(wc, SMOKE_SURFACES);
  assert.deepEqual({ x: rightbarPoint?.x, y: rightbarPoint?.y }, { x: 1134, y: 62 });

  // Open overflow menu: outer role="menu" must NOT count as an open branch submenu.
  overflowOpen = true;
  const beforeBranch = await titlebarMenuSnapshot(wc, SMOKE_BRANCH);
  assert.equal(beforeBranch.found, true);
  assert.equal(beforeBranch.menuCount, 0);
  assert.equal(beforeBranch.expanded, 'false');

  assert.equal(await clickTitlebarButton(wc, SMOKE_BRANCH), true);
  const afterBranch = await titlebarMenuSnapshot(wc, SMOKE_BRANCH);
  assert.equal(afterBranch.menuCount, 1);
  assert.equal(afterBranch.expanded, 'true');

  overflowOpen = false;
  assert.equal(await clickTitlebarButton(wc, SMOKE_GIT), true);
  assert.equal(gitClicked, true, 'clickTitlebarButton must auto-open overflow menu for Git');
  assert.equal(await clickTitlebarButton(wc, SMOKE_TERMINAL), true);
  assert.equal(terminalClicked, true, 'clickTitlebarButton must locate Scheme 2A terminal drawer item');
});

test('Desktop Tabs Hero blank launch round-trips cleanly through Classic titlebar and restores Desktop Tabs', async () => {
  let desktopTabs = true;
  const toggleBtn = new MockEl({
    attrs: { 'data-dsh-shell-mode-toggle': 'true' },
    onClick: () => { desktopTabs = !desktopTabs; },
  });
  const classicButtons = [
    new MockEl({ attrs: { 'aria-label': '切换分支' } }),
    new MockEl({ attrs: { 'aria-label': 'Git 操作' } }),
    new MockEl({ attrs: { 'aria-label': '终端' } }),
    new MockEl({ attrs: { 'aria-label': '右侧栏' } }),
  ];
  const classicBar = new MockEl({ children: classicButtons });
  const topbar = new MockEl();
  const wc = makeWebContents({
    query(selector) {
      if (selector === '[data-dsh-frame]') {
        return new MockEl({ attrs: desktopTabs ? { 'data-desktop-tabs': '' } : {} });
      }
      if (selector === '[data-dsh-shell-mode-toggle="true"]') return toggleBtn;
      if (selector === '[data-desktop-topbar]') return desktopTabs ? topbar : null;
      if (selector === '#dshd-shell-titlebar-trailing') return desktopTabs ? null : classicBar;
      return null;
    },
  });

  const inspected = await inspectSmokeTitlebar(wc);
  assert.equal(inspected.hasTitlebar, true);
  assert.equal(inspected.titlebarMode, 'desktop-tabs-hero-via-classic');
  assert.equal(inspected.switchedFromDesktopHero, true);
  assert.equal(desktopTabs, false);
  assert.equal(inspected.titlebarButtons.length, 4);

  const restored = await restoreDesktopTabsAfterProbe(wc, async () => {}, inspected.switchedFromDesktopHero);
  assert.equal(restored, true);
  assert.equal(desktopTabs, true, 'must restore Desktop Tabs after Hero blank probe');

  const fields = buildSmokeTitlebarFields(inspected);
  assert.equal(fields.hasTitlebar, true);
  assert.equal(fields.hasTerminalToggle, true);
  assert.equal(fields.hasSurfacesToggle, true);
});

test('finalizeTitlebarHitsAfterProbe records an error if Desktop Tabs restoration fails', async () => {
  const stuckWc = makeWebContents({
    query(selector) {
      if (selector === '[data-dsh-frame]') return new MockEl({ attrs: {} });
      return null;
    },
  });
  const finalized = await finalizeTitlebarHitsAfterProbe(
    stuckWc,
    { hits: { surfaces: 1, branch: 1, git: 1 }, error: null },
    async () => {},
    true,
  );
  assert.match(String(finalized.error || ''), /failed to restore desktop tabs layout/);
});

test('inspectSmokeTitlebar preserves switchedFromDesktopHero=true when classic toggle clicks but buttons time out', async () => {
  let desktopTabs = true;
  const toggleBtn = new MockEl({
    attrs: { 'data-dsh-shell-mode-toggle': 'true' },
    onClick: () => { desktopTabs = !desktopTabs; },
  });
  const topbar = new MockEl();
  const wc = makeWebContents({
    query(selector) {
      if (selector === '[data-dsh-frame]') {
        return new MockEl({ attrs: desktopTabs ? { 'data-desktop-tabs': '' } : {} });
      }
      if (selector === '[data-dsh-shell-mode-toggle="true"]') return toggleBtn;
      if (selector === '[data-desktop-topbar]') return desktopTabs ? topbar : null;
      return null;
    },
  });
  // setShellLayoutMode waits 5s when classic trailing buttons never mount; run with real timer.
  const inspected = await inspectSmokeTitlebar(wc);
  assert.equal(inspected.hasTitlebar, false);
  assert.equal(inspected.titlebarMode, 'desktop-tabs-hero-switch-timeout');
  assert.equal(inspected.switchedFromDesktopHero, true, 'must retain changed=true so Desktop Tabs gets restored');
  assert.equal(desktopTabs, false);
  const restored = await restoreDesktopTabsAfterProbe(wc, async () => {}, inspected.switchedFromDesktopHero);
  assert.equal(restored, true);
  assert.equal(desktopTabs, true);
});

test('openActiveSessionForWalk clicks back from Hero blank into an active session and probeActiveTitlebarControls reads Scheme 2A controls cleanly', async () => {
  let phase = 'hero';
  let overflowOpen = false;
  let classicClicks = 0;

  const toggleBtn = new MockEl({
    attrs: { 'data-dsh-shell-mode-toggle': 'true' },
    onClick: () => { classicClicks += 1; },
  });
  const heroRow = new MockEl({ attrs: { 'data-row-key': 'session:s-new', 'aria-selected': 'true' }, text: '新会话' });
  const activeRow = new MockEl({
    attrs: { 'data-row-key': 'session:s-sent', 'aria-selected': 'false' },
    text: 'Desktop session export check',
    onClick: () => {
      phase = 'active';
      heroRow.attrs['aria-selected'] = 'false';
      activeRow.attrs['aria-selected'] = 'true';
    },
  });
  const overflowBtn = new MockEl({
    attrs: { 'data-desktop-header-overflow-btn': 'true' },
    onClick: () => { overflowOpen = !overflowOpen; },
  });
  const rightbarBtn = new MockEl({ attrs: { 'data-desktop-header-rightbar-btn': 'true', 'aria-label': '展开右侧检查器' } });
  const trailingBar = new MockEl({ children: [overflowBtn, rightbarBtn] });
  const overflowMenu = new MockEl({
    attrs: { 'data-desktop-header-overflow-menu': 'true', role: 'menu' },
    children: [
      new MockEl({ attrs: { 'aria-label': '切换分支' } }),
      new MockEl({ attrs: { 'aria-label': 'Git 操作' } }),
      new MockEl({ attrs: { 'data-desktop-command': 'terminal' }, text: '底部终端抽屉' }),
      new MockEl({ attrs: { 'data-desktop-command': 'inspector' }, text: '右侧代码差异与预览' }),
    ],
  });
  const composer = new MockEl({ attrs: { contenteditable: 'true' } });
  const wc = makeWebContents({
    query(selector) {
      if (selector === '[data-dsh-shell-mode-toggle="true"]') return toggleBtn;
      if (selector === '[data-phase]') return new MockEl({ attrs: { 'data-phase': phase } });
      if (selector === '[data-row-key^="session:"][role="treeitem"]') return [heroRow, activeRow];
      if (selector === '[data-desktop-header-overflow-btn="true"]') return phase === 'active' ? overflowBtn : null;
      if (selector === '[data-desktop-header-rightbar-btn="true"]') return phase === 'active' ? rightbarBtn : null;
      if (selector === '[data-desktop-trailing-bar]') return phase === 'active' ? trailingBar : null;
      if (selector === '[data-desktop-header-overflow-menu="true"]') return overflowOpen ? overflowMenu : null;
      if (selector === '[data-desktop-command="terminal"]') return overflowOpen ? overflowMenu.children[2] : null;
      if (selector === '[data-desktop-command="inspector"]') return overflowOpen ? overflowMenu.children[3] : null;
      if (selector === '[data-composer-input]') return composer;
      return null;
    },
  });

  const switched = await openActiveSessionForWalk(wc, 1_000);
  assert.equal(switched.ok, true);
  assert.equal(switched.clicked, true);
  assert.equal(phase, 'active');
  assert.equal(classicClicks, 0, 'must open active session directly instead of toggling to Classic');

  const controls = await probeActiveTitlebarControls(wc, 1_000);
  assert.equal(controls.mode, 'desktop-tabs-active');
  assert.equal(controls.branch, true);
  assert.equal(controls.git, true);
  assert.equal(controls.terminal, true);
  assert.equal(controls.surfaces, true);
  assert.equal(overflowOpen, false, 'overflow menu must be closed cleanly after probe');
});

test('ensureTitlebarReadyForSmokeProbe opens persisted session in Scheme 2A after workspace switch, and only falls back to Classic when no session exists', async () => {
  let phase = 'hero';
  let desktopTabs = true;
  let classicClicks = 0;

  const toggleBtn = new MockEl({
    attrs: { 'data-dsh-shell-mode-toggle': 'true' },
    onClick: () => {
      classicClicks += 1;
      desktopTabs = !desktopTabs;
    },
  });
  const savedRow = new MockEl({
    attrs: { 'data-row-key': 'session:saved-1', 'aria-selected': 'false' },
    text: 'Desktop session export check',
    onClick: () => { phase = 'active'; },
  });
  const overflowBtn = new MockEl({ attrs: { 'data-desktop-header-overflow-btn': 'true' } });
  const composer = new MockEl({ attrs: { contenteditable: 'true' } });
  const topbar = new MockEl();
  const classicBar = new MockEl({ children: [new MockEl({ attrs: { 'aria-label': '右侧栏' } })] });

  let hasSavedRow = true;
  const wc = makeWebContents({
    query(selector) {
      if (selector === '[data-dsh-frame]') return new MockEl({ attrs: desktopTabs ? { 'data-desktop-tabs': '' } : {} });
      if (selector === '[data-desktop-topbar]') return desktopTabs ? topbar : null;
      if (selector === '[data-dsh-shell-mode-toggle="true"]') return toggleBtn;
      if (selector === '#dshd-shell-titlebar-trailing') return desktopTabs ? null : classicBar;
      if (selector === '[data-phase]') return new MockEl({ attrs: { 'data-phase': phase } });
      if (selector === '[data-row-key^="session:"][role="treeitem"]') return hasSavedRow ? [savedRow] : [];
      if (selector === '[data-desktop-header-overflow-btn="true"]') return phase === 'active' ? overflowBtn : null;
      if (selector === '[data-composer-input]') return composer;
      return null;
    },
  });

  const withSaved = await ensureTitlebarReadyForSmokeProbe(wc);
  assert.equal(withSaved.ok, true);
  assert.equal(withSaved.mode, 'desktop-tabs-active');
  assert.equal(withSaved.switchedToClassic, false);
  assert.equal(classicClicks, 0);

  phase = 'hero';
  hasSavedRow = false;
  const freshHero = await ensureTitlebarReadyForSmokeProbe(wc);
  assert.equal(freshHero.ok, true);
  assert.equal(freshHero.mode, 'desktop-tabs-hero-via-classic');
  assert.equal(freshHero.switchedToClassic, true);
  assert.equal(classicClicks, 1);

  // When already in Classic Hero (where Branch/Git live on active session headers),
  // ensureTitlebarReadyForSmokeProbe opens a persisted session before probing.
  phase = 'hero';
  hasSavedRow = true;
  const classicHero = await ensureTitlebarReadyForSmokeProbe(wc);
  assert.equal(classicHero.ok, true);
  assert.equal(classicHero.mode, 'classic');
  assert.equal(classicHero.switchedToClassic, false);
  assert.equal(phase, 'active');
});

test('SMOKE_SURFACES and isSurfaces matcher recognize renamed right sidebar toggle labels', async () => {
  const surfacesRe = new RegExp(SMOKE_SURFACES, 'i');
  assert.equal(surfacesRe.test('Toggle right sidebar'), true);
  assert.equal(surfacesRe.test('切换右侧边栏'), true);
  assert.equal(surfacesRe.test('Something unrelated'), false);

  const fieldsEn = buildSmokeTitlebarFields({
    hasTitlebar: true,
    titlebarMode: 'classic',
    titlebarButtons: ['Toggle terminal drawer', 'Toggle right sidebar'],
  });
  assert.equal(fieldsEn.hasTerminalToggle, true);
  assert.equal(fieldsEn.hasSurfacesToggle, true);

  const fieldsZh = buildSmokeTitlebarFields({
    hasTitlebar: true,
    titlebarMode: 'classic',
    titlebarButtons: ['切换终端抽屉', '切换右侧边栏'],
  });
  assert.equal(fieldsZh.hasTerminalToggle, true);
  assert.equal(fieldsZh.hasSurfacesToggle, true);

  const rightbarBtn = new MockEl({
    attrs: { 'data-desktop-header-rightbar-btn': 'true', 'aria-label': 'Unlabeled button' },
    rect: { x: 1000, y: 40, width: 28, height: 28 },
  });
  const wc = makeWebContents({
    query(selector) {
      if (selector === '[data-desktop-header-rightbar-btn="true"]') return rightbarBtn;
      return null;
    },
  });
  const point = await titlebarButtonRect(wc, 'right sidebar');
  assert.deepEqual({ x: point?.x, y: point?.y }, { x: 1014, y: 54 });
});
