'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {
  assertReleaseQaResult,
  connectConfiguredWorkspace,
  makeRecorder,
  QA_REQUIRED_STEPS,
  PAGE_HELPERS,
  waitForComposerIdle,
  waitForComposerSubmission,
  probeDesktopSessionMenus,
  probeGitCommitMenu,
  probeRemoteEntry,
  probeSignedOutAccountMenu,
  probeAppearanceControls,
  probeWallpaperSliders,
} = require('.');

/** Small DOM face: execute the real injected helpers and click callbacks. */
function pageNode(attributes = {}, text = '', queries = {}) {
  return {
    disabled: false,
    textContent: text,
    innerText: text,
    getAttribute: (name) => attributes[name] ?? null,
    closest: () => null,
    getBoundingClientRect: () => ({ x: 0, y: 0, width: 100, height: 30 }),
    querySelector: (selector) => (queries[selector] || [])[0] || null,
    querySelectorAll: (selector) => queries[selector] || (selector.startsWith('button, ') ? queries.controls || [] : []),
    click() {},
    focus() {},
    scrollIntoView() {},
    dispatchEvent() {},
  };
}

function pageWorld(queries = {}, ids = {}) {
  const document = pageNode({}, '', queries);
  document.getElementById = (id) => ids[id] || null;
  const context = vm.createContext({
    document,
    window: { getSelection: () => null },
    KeyboardEvent: class {},
    getComputedStyle: () => ({ visibility: 'visible', display: 'block' }),
  });
  vm.runInContext(PAGE_HELPERS, context);
  return {
    eval: (script) => vm.runInContext(script, context),
    wc: { executeJavaScript: async (script) => vm.runInContext(script, context) },
  };
}

function readReleaseUiSources() {
  const suiteFiles = [
    'index.js',
    'models.js',
    'window-controls.js',
    'workspace.js',
    'workspace-connect.js',
    'composer-remote.js',
    'titlebar-terminal.js',
    'rightbar-surfaces.js',
    'appearance-gallery.js',
    'settings-sections.js',
  ].map((name) => path.join(__dirname, name));
  const coreFiles = [
    path.join(__dirname, '..', '..', 'core', 'page-helpers.js'),
    path.join(__dirname, '..', '..', 'core', 'index.js'),
  ];
  return [...suiteFiles, ...coreFiles]
    .map((file) => fs.readFileSync(file, 'utf8'))
    .join('\n');
}

test('account probe waits for both signed-out actions and ignores another open menu', async () => {
  const unrelated = pageNode({}, '', { controls: [pageNode({}, 'Settings')] });
  const accountControls = [pageNode({}, 'Sign in')];
  const account = pageNode({}, '', { controls: accountControls });
  const world = pageWorld({ '[role="menu"]': [unrelated, account] });
  let reads = 0;
  const wc = {
    executeJavaScript: async (script) => {
      const value = await world.wc.executeJavaScript(script);
      reads++;
      if (reads === 1) accountControls.push(pageNode({}, 'Contact us'));
      return value;
    },
  };
  const result = await probeSignedOutAccountMenu(wc, 2_000);
  assert.equal(reads, 2, 'a menu with only Sign in is not ready');
  assert.equal(result.signIn, true);
  assert.equal(result.contact, true);
});

test('Models account actions must belong to the visible account card in the active section', async () => {
  const nav = { 'aria-current': 'true' };
  const signIn = pageNode({}, '登录');
  const contact = pageNode({}, '联系我们');
  const card = pageNode({}, '', { controls: [signIn, contact] });
  const dialog = pageNode({ 'aria-label': '设置' }, '', {
    '[data-dsh-settings-section="models"]': [pageNode(nav)],
    'section[aria-label="DeepSeek 账号"], section[aria-label="DeepSeek account"]': [card],
  });
  const { wc } = pageWorld({ '[role="dialog"]': [dialog] });
  assert.equal((await probeSignedOutAccountMenu(wc, 100, 'models'))?.ok, true);
  nav['aria-current'] = 'false';
  assert.equal(await probeSignedOutAccountMenu(wc, 10, 'models'), null);
  nav['aria-current'] = 'true';
  signIn.disabled = true;
  assert.equal(await probeSignedOutAccountMenu(wc, 10, 'models'), null);
});

test('account probe reports failure when the missing signed-out action never mounts', async () => {
  const account = pageNode({}, '', { controls: [pageNode({}, 'Sign in')] });
  const world = pageWorld({ '[role="menu"]': [account] });
  assert.equal(
    await probeSignedOutAccountMenu(world.wc, 10),
    null,
    'a partial snapshot cannot become success at the deadline',
  );
});

test('account probe matches Account settings / 账号设置 and rejects retired Manage accounts / 账号管理', async () => {
  const cloudZh = pageWorld({ '[role="menu"]': [pageNode({}, '', { controls: [pageNode({}, '设置'), pageNode({}, '账号设置')] })] });
  const zhRes = await probeSignedOutAccountMenu(cloudZh.wc, 20);
  assert.equal(zhRes?.ok, true);
  assert.equal(zhRes?.accountManage, true);

  const cloudEn = pageWorld({ '[role="menu"]': [pageNode({}, '', { controls: [pageNode({}, 'Settings'), pageNode({}, 'Account settings')] })] });
  const enRes = await probeSignedOutAccountMenu(cloudEn.wc, 20);
  assert.equal(enRes?.ok, true);
  assert.equal(enRes?.accountManage, true);

  const staleZh = pageWorld({ '[role="menu"]': [pageNode({}, '', { controls: [pageNode({}, '设置'), pageNode({}, '账号管理')] })] });
  assert.equal(await probeSignedOutAccountMenu(staleZh.wc, 20), null);

  const staleEn = pageWorld({ '[role="menu"]': [pageNode({}, '', { controls: [pageNode({}, 'Settings'), pageNode({}, 'Manage accounts')] })] });
  assert.equal(await probeSignedOutAccountMenu(staleEn.wc, 20), null);
});

test('appearance probe waits for the active Settings page and both wallpaper controls', async () => {
  const navAttrs = { 'aria-current': 'false' };
  const controls = [];
  const settingsQueries = { controls, 'h1, h2, h3': [] };
  const otherDialog = pageNode({ 'aria-label': 'Other dialog' }, '', {
    controls: [pageNode({}, 'Choose image'), pageNode({}, 'Browse gallery')],
    'h1, h2, h3': [pageNode({}, 'Wallpaper')],
  });
  const settings = pageNode({ 'aria-label': 'Settings' }, '', settingsQueries);
  const world = pageWorld({
    '[role="dialog"]': [otherDialog, settings],
    '[data-dsh-settings-section="appearance"]': [pageNode(navAttrs)],
  });
  let reads = 0;
  const wc = {
    executeJavaScript: async (script) => {
      const value = await world.wc.executeJavaScript(script);
      reads++;
      if (reads === 1) {
        navAttrs['aria-current'] = 'true';
        settingsQueries['h1, h2, h3'] = [pageNode({}, 'Wallpaper')];
        controls.push(pageNode({}, 'Choose image'));
      } else if (reads === 2) {
        controls.push(pageNode({}, 'Browse gallery'));
      }
      return value;
    },
  };
  const result = await probeAppearanceControls(wc, 2_000);
  assert.equal(reads, 3, 'all-false and partially loaded snapshots keep waiting');
  assert.equal(result.nav, true);
  assert.equal(result.choose, true);
  assert.equal(result.browse, true);
});

test('appearance readiness does not hide forbidden gallery-source content', async () => {
  const dialog = pageNode({ 'aria-label': 'Settings' }, 'Bing daily wallpapers', {
    controls: [pageNode({}, 'Choose image'), pageNode({}, 'Browse gallery')],
    'h1, h2, h3': [pageNode({}, 'Wallpaper')],
  });
  const world = pageWorld({
    '[role="dialog"]': [dialog],
    '[data-dsh-settings-section="appearance"]': [pageNode({ 'aria-current': 'true' })],
  });
  const result = await probeAppearanceControls(world.wc, 10);
  assert.equal(result.bingDaily, true, 'the existing noSourceDump verdict must still reject this copy');
});

test('appearance probe never accepts controls under another active settings section', async () => {
  const dialog = pageNode({ 'aria-label': 'Settings' }, '', {
    controls: [pageNode({}, 'Choose image'), pageNode({}, 'Browse gallery')],
    'h1, h2, h3': [pageNode({}, 'Wallpaper')],
  });
  const world = pageWorld({
    '[role="dialog"]': [dialog],
    '[data-dsh-settings-section="appearance"]': [pageNode({ 'aria-current': 'false' })],
  });
  assert.equal(await probeAppearanceControls(world.wc, 10), null);
});

test('appearance probe matches localized Chinese 壁纸 heading instead of retired 背景图', async () => {
  const currentDialog = pageNode({ 'aria-label': '设置' }, '', {
    controls: [pageNode({}, '选择图片'), pageNode({}, '浏览图库')],
    'h1, h2, h3': [pageNode({}, '壁纸')],
  });
  const world = pageWorld({
    '[role="dialog"]': [currentDialog],
    '[data-dsh-settings-section="appearance"]': [pageNode({ 'aria-current': 'true' })],
  });
  const result = await probeAppearanceControls(world.wc, 10);
  assert.equal(result?.heading, true);
  assert.equal(result?.choose, true);
  assert.equal(result?.browse, true);

  const staleDialog = pageNode({ 'aria-label': '设置' }, '', {
    controls: [pageNode({}, '选择图片'), pageNode({}, '浏览图库')],
    'h1, h2, h3': [pageNode({}, '背景图')],
  });
  const staleWorld = pageWorld({
    '[role="dialog"]': [staleDialog],
    '[data-dsh-settings-section="appearance"]': [pageNode({ 'aria-current': 'true' })],
  });
  assert.equal(await probeAppearanceControls(staleWorld.wc, 10), null);
});

test('page names resolve ordered aria-labelledby references before label or text', () => {
  const control = pageNode({ 'aria-labelledby': 'title detail', 'aria-label': 'outdated' });
  const labelledWorld = pageWorld({ controls: [control] }, {
    title: pageNode({}, '会话日志导出'), detail: pageNode({}, '开关'),
  });
  assert.equal(labelledWorld.eval("dshLabel(document.querySelectorAll('button, ')[0])"), '会话日志导出 开关');
  assert.equal(labelledWorld.eval("Boolean(dshFind('会话日志'))"), true);
  const fallback = pageWorld({ controls: [pageNode({ 'aria-labelledby': 'missing', 'aria-label': 'Contact us' }, 'other')] });
  assert.equal(fallback.eval("Boolean(dshFind('^contact us$'))"), true);
  assert.equal(fallback.eval("Boolean(dshFind('^feedback$'))"), false);
});

test('switch state reads native checked and controlled aria state without guessing unknown controls', () => {
  const native = pageNode({ 'aria-labelledby': 'log-title' });
  native.tagName = 'INPUT';
  native.type = 'checkbox';
  native.checked = false;
  native.click = () => { native.checked = !native.checked; };
  const world = pageWorld({ '[role="switch"]': [native] }, { 'log-title': pageNode({}, '会话日志导出') });
  const state = () => world.eval("dshSwitchChecked(document.querySelector('[role=\"switch\"]'))");
  assert.equal(state(), false);
  native.click();
  assert.equal(state(), true);
  native.click();
  assert.equal(state(), false);
  const controlledAttrs = { 'aria-checked': 'false' };
  const controlled = pageWorld({ '[role="switch"]': [pageNode(controlledAttrs)] });
  assert.equal(controlled.eval("dshSwitchChecked(document.querySelector('[role=\"switch\"]'))"), false);
  controlledAttrs['aria-checked'] = 'true';
  assert.equal(controlled.eval("dshSwitchChecked(document.querySelector('[role=\"switch\"]'))"), true);
  delete controlledAttrs['aria-checked'];
  assert.equal(controlled.eval("dshSwitchChecked(document.querySelector('[role=\"switch\"]'))"), null);
});

test('MCP readiness waits for the loaded search control and active target navigation', () => {
  const navAttrs = { 'aria-current': 'true' };
  const dialogQueries = {
    'h1, h2, h3': [pageNode({}, 'MCP 服务器')],
    controls: [pageNode({ 'aria-label': '添加服务器' })],
  };
  const world = pageWorld({
    '[role="dialog"]': [pageNode({ 'aria-label': '设置' }, '', dialogQueries)],
    '[data-dsh-settings-section="mcp"]': [pageNode(navAttrs)],
  });
  const ready = () => world.eval('(() => { const s = dshMcpSnapshot(); return s.active && s.heading && s.search && s.add; })()');
  assert.equal(ready(), false, 'the loading page has heading and Add but no search');
  dialogQueries['input[type="search"], [role="searchbox"]'] = [pageNode({ 'aria-label': '搜索名称、ID、命令或 URL' })];
  assert.equal(ready(), true);
  navAttrs['aria-current'] = 'false';
  assert.equal(ready(), false);
});

test('skills readiness rejects content from another active settings section', () => {
  const attrs = { 'aria-label': '设置' };
  const navAttrs = { 'aria-current': 'false' };
  const dialogQueries = { 'h1, h2, h3': [pageNode({}, '技能')], controls: [pageNode({ 'aria-label': '添加技能' })] };
  const world = pageWorld({
    '[role="dialog"]': [pageNode(attrs, '', dialogQueries)],
    '[data-dsh-settings-section="skills"]': [pageNode(navAttrs)],
  });
  const ready = () => world.eval('(() => { const s = dshSkillsSnapshot(); return s.active && s.heading && s.add; })()');
  assert.equal(ready(), false);
  navAttrs['aria-current'] = 'true';
  assert.equal(ready(), true);
  dialogQueries.controls = [];
  assert.equal(ready(), false);
  assert.equal(world.eval('dshSkillsSnapshot().heading'), true);
});

test('custom provider confirmation requires a saved row and configured credential accessible name', () => {
  const rowQueries = { '[role="img"]': [] };
  const dialogQueries = { li: [pageNode({}, 'Dshd QA 自定义', rowQueries)] };
  const dialog = pageNode({ 'aria-label': '设置' }, 'Dshd QA', dialogQueries);
  const world = pageWorld({
    '[role="dialog"]': [dialog],
    '[data-dsh-settings-section="models"]': [pageNode({ 'aria-current': 'true' })],
  });
  const saved = () => world.eval("dshSavedCustomProvider('dshdqa', 'Dshd QA')");
  assert.equal(saved().listed, true);
  assert.equal(saved().configured, false);
  rowQueries['[role="img"]'] = [pageNode({ 'aria-label': 'API 密钥已配置' })];
  assert.equal(saved().configured, true);
  dialog.innerText = 'Dshd QA\nstatus elsewhere: sk-dshd-qa-placeholder';
  assert.equal(saved().leak, true, 'plaintext outside the provider row must still fail');
  dialog.innerText = 'Dshd QA';
  assert.equal(saved().leak, false);
  rowQueries['[role="img"]'] = [pageNode({ 'aria-label': 'API key missing' })];
  assert.equal(saved().configured, false);
  dialogQueries.li = [];
  assert.equal(saved(), null, 'a draft name elsewhere in the dialog is not persistence');
});

test('custom provider card stays present through the real busy labels until its Provider ID field leaves', () => {
  const button = pageNode({}, 'Create provider');
  const card = pageNode({}, '', { button: [button] });
  const fieldRow = pageNode();
  fieldRow.parentElement = card;
  const route = pageNode({ 'aria-label': 'Provider ID' });
  route.parentElement = fieldRow;
  const queries = { 'input, textarea': [route], button: [button] };
  const dialog = pageNode({}, '', queries);
  const world = pageWorld({ '[role="dialog"]': [dialog] });
  const present = () => world.eval('dshCustomProviderCard(document.querySelector(\'[role="dialog"]\'))');
  assert.equal(present(), card);
  button.disabled = true;
  for (const label of ['Creating\u2026', '创建中\u2026']) {
    button.textContent = label;
    assert.equal(present(), card, 'busy submit text must not be mistaken for form closure');
  }
  queries['input, textarea'] = [];
  assert.equal(present(), null, 'a detached Provider ID is actual closure');
  queries['input, textarea'] = [pageNode({ 'aria-label': 'Provider' })];
  button.textContent = 'Create provider';
  assert.equal(present(), null, 'a different provider editor cannot become a custom creation card');
});

test('composer idle waits reject disabled send, disabled editor and an active turn', async () => {
  const editorAttrs = { contenteditable: 'true', 'aria-disabled': 'false' };
  const editor = pageNode(editorAttrs);
  const send = pageNode({ 'aria-label': '发送消息' });
  const cardQueries = { controls: [send] };
  const queries = { '[data-composer-card]': [pageNode({}, '', cardQueries)], '[data-composer-input]': [editor], controls: [send] };
  const world = pageWorld(queries);
  assert.equal(await waitForComposerIdle(world.wc, 20), true);
  send.disabled = true;
  assert.equal(await waitForComposerIdle(world.wc, 20), false);
  send.disabled = false;
  editorAttrs.contenteditable = 'false';
  assert.equal(await waitForComposerIdle(world.wc, 20), false);
  editorAttrs.contenteditable = 'true';
  queries.controls = [send, pageNode({ 'aria-label': '停止生成' })];
  assert.equal(await waitForComposerIdle(world.wc, 20), false);
});

test('stopped empty composers prove enabled Send with an unsent readiness draft', async () => {
  const editor = pageNode({ contenteditable: 'true', 'aria-disabled': 'false' });
  const send = pageNode({ 'aria-label': '发送消息' });
  send.disabled = true;
  const queries = {
    '[data-composer-card]': [pageNode({}, '', { controls: [send] })],
    '[data-composer-input]': [editor],
    controls: [send],
  };
  const world = pageWorld(queries);
  let writes = 0;
  world.wc.insertText = (text) => { writes += 1; editor.innerText = text; send.disabled = false; };
  assert.equal(await waitForComposerIdle(world.wc, 1_000, 'QA readiness'), true);
  assert.equal(editor.innerText, 'QA readiness');
  assert.equal(writes, 1);
  editor.innerText = '';
  send.disabled = true;
  queries.controls = [send, pageNode({ 'aria-label': '停止生成' })];
  assert.equal(await waitForComposerIdle(world.wc, 20, 'QA readiness'), false);
  assert.equal(writes, 1, 'do not hide an active turn by typing into its composer');
});

test('submission waits for its user echo and cleared draft even when the fast turn already ended', async () => {
  const editor = pageNode({ contenteditable: 'true' }, 'ping Off');
  const send = pageNode({ 'aria-label': 'Send message' });
  send.disabled = true;
  const queries = {
    '[data-composer-card]': [pageNode({}, '', { controls: [send] })],
    '[data-composer-input]': [editor],
    '[data-chat-flow-kind="user"]': [pageNode({}, 'other ping')],
  };
  const world = pageWorld(queries);
  let reads = 0;
  const wc = {
    executeJavaScript: async (script) => {
      const value = await world.wc.executeJavaScript(script);
      reads++;
      if (reads === 1) queries['[data-chat-flow-kind="user"]'].push(pageNode({}, 'ping Off'));
      if (reads === 2) editor.innerText = editor.textContent = '';
      return value;
    },
  };
  assert.equal(await waitForComposerSubmission(wc, 'ping Off', 2_000), 'idle');
  assert.equal(reads, 3, 'neither an unrelated bubble nor the still-typed draft proves submission');
  assert.equal(send.disabled, true, 'a valid empty draft keeps Send disabled');
});

test('submission does not accept Stop without the matching user echo, or a disabled composer', async () => {
  const attrs = { contenteditable: 'true' };
  const queries = {
    '[data-composer-input]': [pageNode(attrs)],
    controls: [pageNode({ 'aria-label': 'Stop generating' })],
    '[data-chat-flow-kind="user"]': [],
  };
  const world = pageWorld(queries);
  assert.equal(await waitForComposerSubmission(world.wc, 'ping Low', 10), null);
  queries['[data-chat-flow-kind="user"]'].push(pageNode({}, 'ping Low'));
  assert.equal(await waitForComposerSubmission(world.wc, 'ping Low', 10), 'engaged');
  attrs['aria-disabled'] = 'true';
  assert.equal(await waitForComposerSubmission(world.wc, 'ping Low', 10), null);
});

test('desktop session menu probe checks both headers without counting sidebar controls', async () => {
  const more = pageNode({ 'aria-label': 'More actions' });
  const header = { '[data-conversation-header-leading]': [pageNode()], controls: [] };
  const trailing = { controls: [pageNode({}, 'Session log')] };
  const queries = {
    controls: [more],
    header: [pageNode({}, '', header)],
    '[data-chat-flow-kind="user"]': [pageNode({}, 'sent ping')],
    '#dshd-shell-titlebar-trailing': [pageNode({}, '', trailing)],
  };
  const { wc } = pageWorld(queries);
  const probe = async () => JSON.parse(JSON.stringify(await probeDesktopSessionMenus(wc)));
  assert.deepEqual(await probe(), { ordinary: true, more: false, extraShortcut: true });
  trailing.controls = [more];
  assert.deepEqual(await probe(), { ordinary: true, more: true, extraShortcut: false });
  trailing.controls = [];
  header.controls = [more];
  assert.equal((await probe()).more, true);
  header.controls = [];
  assert.deepEqual(await probe(), { ordinary: true, more: false, extraShortcut: false });
});

test('Git Commit entry is reachable through the menu when the primary action is Publish', async () => {
  const commit = pageNode({ 'aria-disabled': 'true' }, 'Commit');
  const world = pageWorld({
    controls: [pageNode({}, 'Publish repository')],
    '[role="menu"]': [pageNode({}, '', { controls: [commit] })],
  });
  const result = await probeGitCommitMenu(world.wc, 10);
  assert.equal(result.present, true);
  assert.equal(result.enabled, false, 'clean-repository disabling must remain visible to QA');
  commit.getAttribute = () => null;
  assert.equal((await probeGitCommitMenu(world.wc, 10)).enabled, true);
});

test('Git Commit probe cannot be satisfied by a primary button or Commit and push', async () => {
  const world = pageWorld({
    controls: [pageNode({}, 'Commit')],
    '[role="menu"]': [pageNode({}, '', { controls: [pageNode({}, 'Commit & push')] })],
  });
  assert.equal(await probeGitCommitMenu(world.wc, 10), null);
});

test('Git Commit probe ignores outer Scheme 2A overflow menu even if it contains Commit text', async () => {
  const outerMenu = pageNode({ 'data-desktop-header-overflow-menu': 'true' }, '', {
    controls: [pageNode({}, 'Commit')],
  });
  const world = pageWorld({ '[role="menu"]': [outerMenu] });
  assert.equal(await probeGitCommitMenu(world.wc, 10), null);

  let clicked = false;
  const commitItem = pageNode({}, '提交');
  commitItem.click = () => { clicked = true; };
  const gitMenu = pageNode({}, '', { controls: [commitItem] });
  const nestedWorld = pageWorld({ '[role="menu"]': [outerMenu, gitMenu] });
  const hit = await probeGitCommitMenu(nestedWorld.wc, 10, true);
  assert.equal(hit?.present, true);
  assert.equal(clicked, true);
});

test('remote gate clicks the account menu and requires its actual pairing dialog', async () => {
  const queries = { controls: [], '[role="menu"]': [], '[data-dsh-remote-panel]': [] };
  const account = pageNode({ 'aria-label': '账号菜单' });
  const remote = pageNode({}, '远程连接');
  const panel = pageNode({ role: 'dialog', 'aria-label': '远程连接' }, '', { 'h1, h2, h3': [pageNode({}, '远程连接')] });
  let accountClicks = 0;
  let remoteClicks = 0;
  account.click = () => { accountClicks += 1; queries['[role="menu"]'] = [pageNode({}, '', { controls: [remote] })]; };
  remote.click = () => { remoteClicks += 1; queries['[data-dsh-remote-panel]'] = [panel]; };
  queries.controls = [account];
  const world = pageWorld(queries);
  assert.equal((await probeRemoteEntry(world.wc, 20)).ok, true);
  assert.equal(accountClicks, 1);
  assert.equal(remoteClicks, 1);
  queries['[data-dsh-remote-panel]'] = [];
  remote.click = () => { remoteClicks += 1; };
  assert.equal((await probeRemoteEntry(world.wc, 20)).ok, false, 'the menu label alone cannot pass');
  remote.click = () => { queries['[data-dsh-remote-panel]'] = [panel]; };
  queries['[data-dsh-remote-trigger], [data-sidebar-action="remote"]'] = [pageNode()];
  assert.equal((await probeRemoteEntry(world.wc, 20)).ok, false, 'duplicate standalone footer violates the account contract');
  queries.controls = [];
  queries['[role="menu"]'] = [];
  const footer = pageNode();
  footer.click = () => { queries['[data-dsh-remote-panel]'] = [panel]; };
  queries['[data-dsh-remote-trigger], [data-sidebar-action="remote"]'] = [footer];
  assert.equal((await probeRemoteEntry(world.wc, 20)).ok, true, 'account-absent sidebar fallback still opens the pairing popup');
  queries['[data-dsh-remote-trigger], [data-sidebar-action="remote"]'] = [];
  assert.equal((await probeRemoteEntry(world.wc, 20)).ok, false, 'missing every launcher must fail');
  const cloudAccount = pageNode({ 'aria-label': '账号与设置菜单' });
  let cloudClicks = 0;
  cloudAccount.click = () => {
    cloudClicks += 1;
    queries['[role="menu"]'] = [pageNode({}, '', { controls: [remote] })];
  };
  remote.click = () => { queries['[data-dsh-remote-panel]'] = [panel]; };
  queries.controls = [cloudAccount];
  queries['[role="menu"]'] = [];
  queries['[data-dsh-remote-panel]'] = [];
  assert.equal((await probeRemoteEntry(world.wc, 20)).ok, true);
  assert.equal(cloudClicks, 1);
});

test('remote dock gate requires a named button with a full centered icon even if pairing opens', async () => {
  const dock = pageNode();
  const icon = pageNode();
  const label = { 'aria-label': '远程' };
  const footer = pageNode(label, '', { svg: [icon] });
  const queries = { '[data-dsh-remote-trigger], [data-sidebar-action="remote"]': [footer] };
  footer.closest = (selector) => selector === '[data-dsh-sidebar-dock="true"]' ? dock : null;
  footer.getBoundingClientRect = () => ({ x: 70, y: 1, width: 28, height: 28 });
  footer.click = () => {
    queries['[data-dsh-remote-panel]'] = [pageNode({ role: 'dialog', 'aria-label': '远程连接' }, '', { 'h1, h2, h3': [pageNode({}, '远程连接')] })];
  };
  const world = pageWorld(queries);
  const probe = async (x, width) => {
    icon.getBoundingClientRect = () => ({ x, y: 7, width, height: 16 });
    return (await probeRemoteEntry(world.wc, 20)).ok;
  };
  assert.equal(await probe(82, 4), false, 'the label compressed the phone glyph');
  assert.equal(await probe(70, 16), false, 'the glyph is off center');
  assert.equal(await probe(76, 16), true);
  label['aria-label'] = '';
  assert.equal(await probe(76, 16), false, 'icon actions need a name');
  label['aria-label'] = 'Remote';
  dock.getBoundingClientRect = () => ({ x: 0, y: 0, width: 96, height: 30 });
  assert.equal(await probe(76, 16), false, 'the action extends outside the dock');
});

test('assertReleaseQaResult passes when every required step is present and ok', () => {
  const steps = QA_REQUIRED_STEPS.map((name) => ({ name, ok: true, detail: '' }));
  steps.push({ name: 'gallery.items', ok: false, optional: true, detail: 'network' });
  assert.doesNotThrow(() => assertReleaseQaResult({
    qa: { ok: true, failed: [], steps },
  }));
});

test('assertReleaseQaResult fails on a required step miss or omission', () => {
  assert.throws(
    () => assertReleaseQaResult({ qa: { ok: false, failed: ['files.panel'], steps: [] } }),
    /files\.panel/,
  );
  const steps = QA_REQUIRED_STEPS
    .filter((name) => name !== 'market.installed')
    .map((name) => ({ name, ok: true, detail: '' }));
  assert.throws(
    () => assertReleaseQaResult({ qa: { ok: true, failed: [], steps } }),
    /market\.installed/,
  );
});

test('release walk helpers stay injectable into the harness page', () => {
  assert.match(PAGE_HELPERS, /function dshShown/);
  assert.match(PAGE_HELPERS, /function dshFind/);
  assert.match(PAGE_HELPERS, /function dshAssignFile/);
  assert.match(PAGE_HELPERS, /function dshQaPngFile/);
  assert.match(PAGE_HELPERS, /send message\|发送消息/);
  assert.match(PAGE_HELPERS, /function dshSetValue/);
  assert.match(PAGE_HELPERS, /function dshField/);
  assert.match(PAGE_HELPERS, /insertText/);
  assert.match(PAGE_HELPERS, /execCommand/);
  assert.match(PAGE_HELPERS, /function dshDialogNamed/);
  assert.ok(QA_REQUIRED_STEPS.includes('workspace.connected'));
  assert.ok(QA_REQUIRED_STEPS.includes('workspace.picker'));
  assert.ok(QA_REQUIRED_STEPS.includes('gallery.sources'));
  assert.ok(QA_REQUIRED_STEPS.includes('market.discover'));
  assert.ok(QA_REQUIRED_STEPS.includes('browser.url'));
  assert.ok(QA_REQUIRED_STEPS.includes('features.botsRemoved'));
  assert.ok(QA_REQUIRED_STEPS.includes('plugin.botsRemoved'));
  assert.ok(QA_REQUIRED_STEPS.includes('rightbar.open'));
  assert.ok(QA_REQUIRED_STEPS.includes('rightbar.legacyDormant'));
  assert.ok(QA_REQUIRED_STEPS.includes('market.installed'));
  assert.ok(QA_REQUIRED_STEPS.includes('usage-stats.section'));
  assert.ok(QA_REQUIRED_STEPS.includes('files.mentionAppended'));
  assert.ok(QA_REQUIRED_STEPS.includes('files.mentionVisible'));
  assert.ok(QA_REQUIRED_STEPS.includes('composer.skillMenuAbsent'));
  assert.ok(QA_REQUIRED_STEPS.includes('composer.pathSourceAbsent'));
  assert.ok(QA_REQUIRED_STEPS.includes('remote.available'));
  assert.ok(QA_REQUIRED_STEPS.includes('remote.notListening'));
  assert.ok(QA_REQUIRED_STEPS.includes('remote.footerPresent'));
  assert.ok(QA_REQUIRED_STEPS.includes('titlebar.windowControls'));
  assert.ok(QA_REQUIRED_STEPS.includes('files.tabCloseRight'));
  assert.ok(QA_REQUIRED_STEPS.includes('account.launcher'));
  assert.ok(QA_REQUIRED_STEPS.includes('account.signedOutMenu'));
  assert.ok(QA_REQUIRED_STEPS.includes('cloud.signIn'));
  assert.ok(QA_REQUIRED_STEPS.includes('cloud.external'));
  assert.ok(QA_REQUIRED_STEPS.includes('git.commit'));
  assert.ok(QA_REQUIRED_STEPS.includes('models.heading'));
  assert.ok(QA_REQUIRED_STEPS.includes('models.customAdd'));
  assert.ok(QA_REQUIRED_STEPS.includes('models.visionPicker'));
  assert.ok(QA_REQUIRED_STEPS.includes('appearance.themeSwitch'));
  assert.ok(QA_REQUIRED_STEPS.includes('appearance.localCrop'));
  assert.ok(QA_REQUIRED_STEPS.includes('appearance.frost'));
  assert.ok(QA_REQUIRED_STEPS.includes('gallery.wallhavenSfw'));
  assert.ok(QA_REQUIRED_STEPS.includes('gallery.confirmSet'));
  assert.ok(QA_REQUIRED_STEPS.includes('composer.thinkingSwitch'));
  assert.ok(QA_REQUIRED_STEPS.includes('models.customForm'));
});

test('release walk source clicks Mention and asserts the composer markdown link', () => {
  const walk = readReleaseUiSources();
  assert.match(walk, /files\.mentionAppended/);
  assert.match(walk, /mention in composer\|引用到输入框\|add reference\|引用到对话\|引用到会话/);
  assert.match(walk, /typeIntoComposer\(wc, ''\)/);
  assert.match(walk, /\\\[note\\\.md\\\]\\\(note\\\.md\\\)/);
  assert.match(walk, /mention click missed/);
  assert.match(walk, /composer\.skillMenuAbsent/);
  assert.match(walk, /composer\.pathSourceAbsent/);
  assert.match(walk, /data-source="path"/);
  assert.match(walk, /probeRemote/);
  assert.match(walk, /remote\.available/);
  assert.match(walk, /remoteSnap\.available === false/);
  assert.match(walk, /remote\.footerPresent/);
  assert.match(walk, /parked hidden/);
  assert.match(walk, /titlebar\.windowControls/);
  assert.match(walk, /files\.tabCloseRight/);
  assert.match(walk, /data-sidebar-right-panel/);
  assert.match(walk, /data-sidebar-right-guide-entry/);
  assert.match(walk, /data-dockkit-tab-close/);
  assert.match(walk, /data-sidebar-terminal/);
  assert.match(walk, /account\.signedOutMenu/);
  assert.match(walk, /add provider\|添加提供商/);
  assert.match(walk, /custom\(\?: model\)\? api\|自定义\(\?:模型\)\?\\s\*api/);
  assert.doesNotMatch(walk, /dshd-open-surface', \{ detail/);
  assert.match(walk, /git\.commitDialog/);
  assert.match(walk, /gitHeadSubject/);
  assert.match(walk, /dirtyQaNote/);
  assert.match(walk, /qa: commit note\.md \$\{Date\.now\(\)\}/);
  assert.match(walk, /git actions\|git 操作/);
  assert.match(walk, /\^commit\$/);
  assert.match(walk, /note\\.md/);
  assert.match(walk, /models\.visionPicker/);
  assert.match(walk, /appearance\.themeSwitch/);
  assert.match(walk, /appearance\.localCrop/);
  assert.match(walk, /gallery\.confirmSet/);
  assert.match(walk, /\^必应\$\|\^bing\$/);
  assert.match(walk, /Bing thumbnails did not load/);
  assert.match(walk, /models\.customForm/);
  assert.match(walk, /usage-stats\.section/);
  assert.match(walk, /data-dsh-settings-section="usage-stats"/);
  assert.match(walk, /dshCustomProviderCard/);
  assert.match(walk, /\^显示名称\$\|\^display name\$/);
  assert.match(walk, /typeIntoAriaField/);
  assert.match(walk, /Input\.insertText/);
  assert.doesNotMatch(walk, /未选择\|api 协议\|protocol/);
  assert.match(walk, /summarizeRemoteQaDetail/);
  assert.doesNotMatch(walk, /JSON\.stringify\(remoteSnap\)/);
  assert.match(walk, /composer\.thinkingSwitch/);
  assert.match(walk, /推理等级\|\^effort/);
  assert.match(walk, /gateway did not expose reasoning efforts/);
  assert.match(walk, /\$fo/);
});

test('release walk types into Lexical composer and matches 0.1.2 chrome copy', () => {
  const walk = readReleaseUiSources();
  assert.match(PAGE_HELPERS, /function dshComposerInput/);
  assert.match(PAGE_HELPERS, /function dshComposerReady/);
  assert.match(PAGE_HELPERS, /function dshComposerText/);
  assert.match(PAGE_HELPERS, /function dshSetComposerText/);
  assert.match(PAGE_HELPERS, /data-composer-input/);
  assert.match(walk, /dshComposerReady/);
  assert.match(walk, /dshSetComposerText/);
  assert.match(walk, /dshComposerText/);
  assert.match(walk, /typeIntoComposer/);
  assert.match(walk, /clickNewSession/);
  assert.match(walk, /sendInputEvent/);
  assert.match(walk, /insertText/);
  assert.match(walk, /Input\.insertText/);
  assert.match(walk, /dshSelectComposerAll/);
  assert.match(walk, /insertReplacementText/);
  assert.match(walk, /stop generating\|停止生成/);
  assert.match(walk, /no 发送消息 \(likely 停止生成 leftover\)/);
  assert.match(walk, /Session 日志/);
  assert.match(walk, /buildMarketplaceScript/);
  assert.match(walk, /market-tab-discover/);
  assert.match(walk, /market-panel-installed/);
  assert.match(walk, /data-dsh-settings-section="market"/);
  assert.match(walk, /识图模型/);
  assert.match(walk, /add files or run commands\|添加文件或调用指令/);
  assert.match(PAGE_HELPERS, /function composerModelTrigger/);
  assert.match(PAGE_HELPERS, /选择模型\|select model/);
  assert.match(PAGE_HELPERS, /selectNodeContents/);
  assert.ok(QA_REQUIRED_STEPS.includes('composer.heroCentered'));
  assert.match(walk, /composer\.heroCentered/);
  assert.match(walk, /data-phase/);
});

test('hero conversation root nests in the AppFrame center subgrid', () => {
  const css = fs.readFileSync(
    path.join(__dirname, '../../../../vendor/deepseek-harness/packages/client/ui-conversation/src/client/skeleton/ConversationRoot.module.css'),
    'utf8',
  );
  const rootBlock = css.slice(css.indexOf('.root {'), css.indexOf('\n.header {'));
  assert.match(rootBlock, /display:\s*grid/);
  assert.match(rootBlock, /grid-template-rows:\s*subgrid/);
  assert.match(rootBlock, /grid-row:\s*1\s*\/\s*-1/);
  assert.match(rootBlock, /min-height:\s*0/);
  assert.match(css, /\.header \{[\s\S]*?grid-row:\s*1/);
  assert.match(css, /\.body \{[\s\S]*?grid-row:\s*2/);
});

test('selectCustomModelInComposer drills into Model pane and switches composer trigger to grok-4.6', async () => {
  const { selectCustomModelInComposer } = require('./models');
  let pane = 'root';
  let currentAria = '选择模型，当前 DeepSeek Flash';
  let closed = false;
  const trigger = pageNode({ 'aria-label': currentAria });
  trigger.getAttribute = (name) => (name === 'aria-label' ? currentAria : null);

  const modelMenuRow = pageNode({}, '模型DeepSeek Flash');
  modelMenuRow.click = () => { pane = 'model'; };
  const grokRow = pageNode({ 'aria-label': 'grok-4.6' }, 'grok-4.6');
  grokRow.click = () => { currentAria = '选择模型，当前 grok-4.6'; };

  const menuRoot = {
    querySelectorAll: (selector) => {
      if (selector === '[role="menuitem"]') return pane === 'root' ? [modelMenuRow] : [];
      if (selector === '[role="menuitemradio"], [role="menuitem"]') return pane === 'model' ? [grokRow] : [];
      return [];
    },
  };
  const world = pageWorld({
    '[data-composer-input]': [pageNode({ contenteditable: 'true' })],
    '[data-composer-card]': [pageNode({}, '', { 'button[aria-haspopup="menu"]': [trigger], controls: [trigger] })],
    '[data-model-menu]': [menuRoot],
  });
  const res = await selectCustomModelInComposer(world.wc, {
    dismiss: async () => {},
    waitUntil: async (probe) => probe(),
    pageScript: (wc, body, args = {}) => wc.executeJavaScript(`(() => { const args = ${JSON.stringify(args)}; ${body} })()`),
    openComposerModelMenu: async () => true,
    closeComposerModelMenu: async () => { closed = true; },
  });
  assert.equal(res.ok, true);
  assert.match(currentAria, /grok-4\.6/);
  assert.equal(closed, true);
});

test('probeWallpaperSliders accepts English Wallpaper blur + Pixelation, Chinese 壁纸柔焦, and rejects Acrylic blur alone', async () => {
  const englishDialog = pageNode({ 'aria-label': 'Settings' }, '', {
    controls: [pageNode({}, 'Wallpaper blur'), pageNode({}, 'Pixelation')],
  });
  const englishWorld = pageWorld({ '[role="dialog"]': [englishDialog] });
  assert.equal(await probeWallpaperSliders(englishWorld.wc, { requirePixelation: true, timeoutMs: 20 }), true);

  const chineseDialog = pageNode({ 'aria-label': '设置' }, '', {
    controls: [pageNode({}, '壁纸柔焦'), pageNode({}, '像素化程度')],
  });
  const chineseWorld = pageWorld({ '[role="dialog"]': [chineseDialog] });
  assert.equal(await probeWallpaperSliders(chineseWorld.wc, { requirePixelation: true, timeoutMs: 20 }), true);

  const acrylicOnlyDialog = pageNode({ 'aria-label': 'Settings' }, '', {
    controls: [pageNode({}, 'Acrylic blur'), pageNode({}, 'Pixelation')],
  });
  const acrylicOnlyWorld = pageWorld({ '[role="dialog"]': [acrylicOnlyDialog] });
  assert.equal(await probeWallpaperSliders(acrylicOnlyWorld.wc, { requirePixelation: true, timeoutMs: 20 }), false);
});

test('selectCustomModelInComposer handles ModelSelect opening directly into MODEL_PANE without ROOT_PANE drill', async () => {
  const { selectCustomModelInComposer } = require('./models');
  let currentAria = '请选择模型';
  let closed = false;
  const trigger = pageNode({ 'aria-label': currentAria });
  trigger.getAttribute = (name) => (name === 'aria-label' ? currentAria : null);
  const grokRadio = pageNode({ 'aria-label': 'grok-4.6', role: 'menuitemradio' }, 'grok-4.6');
  grokRadio.click = () => { currentAria = '选择模型，当前 grok-4.6'; };

  const menuRoot = {
    querySelectorAll: (selector) => (selector.includes('[role="menuitemradio"]') ? [grokRadio] : []),
  };
  const world = pageWorld({
    '[data-composer-input]': [pageNode({ contenteditable: 'true' })],
    '[data-composer-card]': [pageNode({}, '', { 'button[aria-haspopup="menu"]': [trigger], controls: [trigger] })],
    '[data-model-menu]': [menuRoot],
  });
  const res = await selectCustomModelInComposer(world.wc, {
    dismiss: async () => {},
    waitUntil: async (probe) => probe(),
    pageScript: (wc, body, args = {}) => wc.executeJavaScript(`(() => { const args = ${JSON.stringify(args)}; ${body} })()`),
    openComposerModelMenu: async () => true,
    closeComposerModelMenu: async () => { closed = true; },
  });
  assert.equal(res.ok, true);
  assert.match(currentAria, /grok-4\.6/);
  assert.equal(closed, true);
});
/** Build a minimal directory-picker DOM harness for `connectConfiguredWorkspace` tests. */
function makeDirectoryPickerHarness({ landOnTargetAtAttempt }) {
  let pickerOpen = false;
  let editorOpen = false;
  let currentCrumb = 'Home';
  let enterAttempts = 0;
  const openedAtCrumbs = [];

  class FakeInput {
    constructor() {
      this._value = '';
      this.disabled = false;
    }
    get value() { return this._value; }
    set value(next) { this._value = String(next); }
    getAttribute(name) { return name === 'aria-label' ? 'Edit path' : null; }
    closest() { return null; }
    getBoundingClientRect() { return { x: 0, y: 0, width: 200, height: 28 }; }
    focus() {}
    select() {}
    dispatchEvent(event) {
      if (event && event.key === 'Enter') {
        enterAttempts += 1;
        editorOpen = false;
        if (landOnTargetAtAttempt !== null && enterAttempts >= landOnTargetAtAttempt) {
          const parts = this._value.split(/[\\/]+/).filter(Boolean);
          currentCrumb = parts[parts.length - 1] || currentCrumb;
        } else {
          currentCrumb = 'Home';
        }
      }
    }
  }

  const pathInput = new FakeInput();
  const addWorkspaceBtn = pageNode({}, 'Add workspace');
  addWorkspaceBtn.click = () => { pickerOpen = true; };

  const editPathBtn = pageNode({ 'aria-label': 'Edit path' }, '');
  editPathBtn.click = () => { editorOpen = true; };

  const openBtn = pageNode({}, 'Open');
  openBtn.click = () => {
    openedAtCrumbs.push(currentCrumb);
    pickerOpen = false;
  };

  const navNode = {
    querySelectorAll: (selector) => (selector === 'button' ? [pageNode({}, currentCrumb)] : []),
  };

  const dialog = {
    getAttribute: (name) => (name === 'aria-label' ? 'Select workspace folder' : null),
    closest: () => null,
    getBoundingClientRect: () => ({ x: 0, y: 0, width: 680, height: 500 }),
    querySelector: (selector) => (selector === '[role="navigation"]' ? navNode : null),
    querySelectorAll: (selector) => {
      if (selector === 'input, textarea') return editorOpen ? [pathInput] : [];
      if (selector === 'button') {
        openBtn.disabled = editorOpen;
        return editorOpen ? [openBtn] : [editPathBtn, openBtn];
      }
      return [];
    },
  };

  const composer = pageNode({ contenteditable: 'true' });
  const document = {
    getElementById: () => null,
    querySelector: (selector) => (selector === '[data-composer-input]' ? composer : null),
    querySelectorAll: (selector) => {
      if (selector === '[role="dialog"]') return pickerOpen ? [dialog] : [];
      if (selector === '[role="menuitem"]') return [];
      if (selector.startsWith('button, ')) return [addWorkspaceBtn];
      return [];
    },
  };

  const context = vm.createContext({
    document,
    window: { getSelection: () => null },
    HTMLInputElement: FakeInput,
    HTMLTextAreaElement: class {},
    InputEvent: class { constructor(type, init = {}) { this.type = type; Object.assign(this, init); } },
    Event: class { constructor(type, init = {}) { this.type = type; Object.assign(this, init); } },
    KeyboardEvent: class { constructor(type, init = {}) { this.type = type; Object.assign(this, init); } },
    getComputedStyle: () => ({ visibility: 'visible', display: 'block' }),
  });
  vm.runInContext(PAGE_HELPERS, context);

  return {
    wc: { executeJavaScript: async (script) => vm.runInContext(script, context) },
    getEnterAttempts: () => enterAttempts,
    getOpenedAtCrumbs: () => openedAtCrumbs,
  };
}

test('connectConfiguredWorkspace refuses Open on Home/runneradmin, retries path submit, and opens target folder', async () => {
  const harness = makeDirectoryPickerHarness({ landOnTargetAtAttempt: 2 });
  const steps = [];
  const ok = await connectConfiguredWorkspace(
    harness.wc,
    {
      workspacePath: 'C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\dsh-source-qa-abc\\workspace',
      maxAttempts: 3,
      editorTimeoutMs: 500,
      navigateTimeoutMs: 500,
    },
    makeRecorder(steps),
  );
  assert.equal(ok, true);
  assert.equal(harness.getEnterAttempts(), 2, 'must retry after attempt 1 landed on Home instead of workspace');
  assert.deepEqual(harness.getOpenedAtCrumbs(), ['workspace'], 'Open must only be clicked after breadcrumb matches target');
  const connectedStep = steps.find((s) => s.name === 'workspace.connected');
  assert.equal(connectedStep?.ok, true);
});

test('connectConfiguredWorkspace fails closed instead of connecting Home when picker never lands on target', async () => {
  const harness = makeDirectoryPickerHarness({ landOnTargetAtAttempt: null });
  const steps = [];
  const ok = await connectConfiguredWorkspace(
    harness.wc,
    {
      workspacePath: 'C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\dsh-source-qa-abc\\workspace',
      maxAttempts: 2,
      editorTimeoutMs: 200,
      navigateTimeoutMs: 200,
    },
    makeRecorder(steps),
  );
  assert.equal(ok, false);
  assert.deepEqual(harness.getOpenedAtCrumbs(), [], 'Open must never be clicked while picker sits on Home');
  const connectedStep = steps.find((s) => s.name === 'workspace.connected');
  assert.equal(connectedStep?.ok, false);
  assert.match(String(connectedStep?.detail || ''), /Home.*workspace/);
});
