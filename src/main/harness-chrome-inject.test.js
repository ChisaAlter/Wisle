const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('path');
const vm = require('node:vm');

const injectSource = fs.readFileSync(path.join(__dirname, 'harness-chrome-inject.js'), 'utf8');
// chrome.js concatenates src/shared/dom.js ahead of the inject source; the
// sandbox evaluations below mirror that (it publishes window.whaleDom).
const domSource = fs.readFileSync(path.join(__dirname, '../shared/dom.js'), 'utf8');

test('injected chrome script is a re-runnable IIFE with no Node exports', () => {
  assert.match(injectSource.trimStart(), /^\(\(\)\s*=>/);
  assert.doesNotMatch(injectSource, /module\.exports/);
  assert.doesNotMatch(injectSource, /^const /m);
  assert.doesNotMatch(injectSource, /^function /m);
});

test('injected window controls follow official label and hover tokens', () => {
  assert.match(injectSource, /color:\s*var\(--dsw-alias-label-primary\)/);
  assert.match(injectSource, /background:\s*var\(--dsw-alias-interactive-bg-hover\)/);
  assert.doesNotMatch(injectSource, /--dsh-ctrl-fg/);
  assert.doesNotMatch(injectSource, /--dsh-ctrl-hover/);
});

test('injected chrome script omits the marketplace window-control', () => {
  assert.doesNotMatch(injectSource, /插件市场/);
  assert.doesNotMatch(injectSource, /data-act="marketplace"/);
});

test('injected chrome owns only the window-control plate', () => {
  assert.match(injectSource, /const CAPTION_HEIGHT = 40/);
  assert.match(injectSource, /const CONTROL_WIDTH = 28/);
  assert.match(injectSource, /const CONTROL_HEIGHT = 28/);
  assert.doesNotMatch(injectSource, /CLASSIC_CAPTION_HEIGHT/);
  assert.doesNotMatch(injectSource, /CLASSIC_CONTROL_HEIGHT/);
  assert.doesNotMatch(injectSource, /CLASSIC_EDGE_Y/);
  assert.match(injectSource, /addEventListener\('pointerdown'/);
  assert.match(injectSource, /pointer-events:\s*none/);
  assert.match(injectSource, /--dshd-wco-controls/);
  assert.match(injectSource, /--dshd-wco-caption/);
  assert.doesNotMatch(injectSource, /--dshd-wco-pad/);
  assert.doesNotMatch(injectSource, /dshd-shell-drag-strip/);
  assert.doesNotMatch(injectSource, /data-dshd-shell-drag/);
  assert.doesNotMatch(injectSource, /data-dshd-shell-hit/);
  assert.doesNotMatch(injectSource, /findSessionLog/);
  assert.doesNotMatch(injectSource, /findTopBar/);
  assert.doesNotMatch(injectSource, /findCenterCol/);
  assert.doesNotMatch(injectSource, /findTitlebarRow/);
  assert.doesNotMatch(injectSource, /placeDragGutter/);
  assert.doesNotMatch(injectSource, /reservedRight/);
  assert.doesNotMatch(injectSource, /\[data-surfaces-collapsed\]/);
});

test('injected silhouette keeps a hairline ring element that maximization removes', () => {
  // The transparent window's bare alpha-AA edge reads as blur; an inset
  // hairline inside the rounded clip anchors the edge visually. The ring is
  // a real element (not body::after) so the self-heal observer can watch it
  // and no client stylesheet can collide with body's pseudo-elements.
  assert.match(injectSource, /FRAME_RING_ID = 'dshd-frame-ring'/);
  assert.match(injectSource, /box-shadow: inset 0 0 0 var\(--dsh-window-hairline, 1px\) var\(--dsh-window-ring, var\(--dsw-alias-border-l2\)\)/);
  assert.match(
    injectSource,
    /html\[data-window-material-supported\]\[data-dsh-backdrop="acrylic"\] #\$\{FRAME_CANVAS_ID\},\s*html\[data-window-crystal-supported\]\[data-dsh-backdrop="crystal"\] #\$\{FRAME_CANVAS_ID\} \{\s*background: transparent;/,
  );
  assert.doesNotMatch(
    injectSource,
    /html\[data-dsh-backdrop="(?:acrylic|crystal)"\] #\$\{FRAME_CANVAS_ID\}/,
  );
  assert.match(injectSource, /html\[data-window-maximized\] #\$\{FRAME_RING_ID\} \{\s*display: none;/);
  // The ring must live inside body: --dsw-alias-* tokens are declared on
  // body, so a sibling element would only ever resolve the fallback color.
  assert.match(injectSource, /document\.body\.appendChild\(el\)/);
  for (const id of ['FRAME_CANVAS_ID', 'FRAME_RING_ID']) {
    assert.match(injectSource, new RegExp(`el.id = ${id};\\s*el.setAttribute\\('aria-hidden', 'true'\\);\\s*el.setAttribute\\('data-window-decoration', ''\\);`));
  }
});

test('injected chrome seeds the maximized flag from getWindowState on first run', () => {
  // State pushes only arrive on transitions; a document injected while the
  // window is already maximized must query the current state once or it
  // draws the rounded silhouette at the screen edge indefinitely.
  assert.match(injectSource, /window\.shell\.getWindowState\(\)/);
  assert.match(injectSource, /window\.shell\.onWindowState\(/);
});

test('injected chrome regrows dropped nodes through a scoped self-heal observer', () => {
  assert.match(injectSource, /typeof MutationObserver === 'function'/);
  assert.match(injectSource, /healer\.observe\([^,]+,\s*\{\s*childList:\s*true\s*\}\)/);
  assert.match(injectSource, /getElementById\(STYLE_ID\)/);
  assert.match(injectSource, /getElementById\(CONTROLS_ID\)/);
  assert.match(injectSource, /getElementById\(FRAME_CANVAS_ID\)/);
  assert.match(injectSource, /getElementById\(FRAME_RING_ID\)/);
  assert.doesNotMatch(injectSource, /healer\.observe\([^)]*subtree/);
  assert.doesNotMatch(injectSource, /healer\.observe\([^)]*attributes/);
});

test('injected chrome script can be evaluated twice in one realm', () => {
  const context = vm.createContext(createInjectSandbox());
  assert.doesNotThrow(() => vm.runInContext(domSource, context));
  assert.doesNotThrow(() => vm.runInContext(injectSource, context));
  assert.doesNotThrow(() => vm.runInContext(injectSource, context));
  const hosts = context.document.querySelectorAll('#dshd-shell-controls');
  assert.equal(hosts.length, 1);
});

test('injected measure publishes Windows A insets (top 10, right 12, 28x28, 40px caption) with consistent CSS, inline style, and vars', () => {
  const cssVars = {};
  const context = vm.createContext(createInjectSandbox({ cssVars, platform: 'win32' }));
  vm.runInContext(domSource, context);
  vm.runInContext(injectSource, context);
  assert.equal(cssVars['--dshd-wco-controls'], '112px');
  assert.equal(cssVars['--dshd-wco-caption'], '40px');
  assert.equal(cssVars['--dshd-wco-pad'], undefined);
  const style = context.document.getElementById('dshd-shell-integrated-chrome');
  assert.ok(style);
  assert.match(style.textContent, /#dshd-shell-controls button\s*\{\s*width:\s*28px;\s*height:\s*28px;\s*flex:\s*none;/);
  assert.match(style.textContent, /#dshd-shell-controls button\s*\{[^}]*border-radius:\s*var\(--dsh-ctrl-radius, 8px\);/);
  assert.match(style.textContent, /--dsh-frame-top-clearance:\s*40px;/);
  assert.match(style.textContent, /--dsh-frame-overlay-top:\s*calc\(var\(--dsh-frame-top-clearance\) \+ 20px\);/);
  assert.match(style.textContent, /html\[data-fullscreen\]\s*\{\s*--dsh-frame-overlay-top:\s*20px;/);
  const plateRule = /#dshd-shell-controls\s*\{([^}]*)\}/.exec(style.textContent)?.[1] || '';
  assert.ok(plateRule, 'expected #dshd-shell-controls CSS rule');
  for (const decl of ['align-items: flex-start', 'justify-content: flex-end', 'padding: 10px 12px', 'gap: 4px', 'width: 112px', 'height: 40px', '-webkit-app-region: no-drag']) {
    assert.ok(plateRule.includes(decl), `plate stylesheet missing ${decl}`);
  }
  assert.match(style.textContent, /--dshd-wco-controls:\s*112px;/);
  const host = context.document.getElementById('dshd-shell-controls');
  assert.ok(host);
  assert.equal(host.style.top, '0px');
  assert.equal(host.style.right, '0px');
  assert.equal(host.style.width, '112px');
  assert.equal(host.style.height, '40px');
  assert.equal(host.style.padding, '10px 12px');
  assert.equal(host.style.gap, '4px');
  assert.equal(host.style.alignItems, 'flex-start');
  assert.deepEqual(derivePlateButtonLayout(host.style, 3), {
    buttonWidth: 28,
    buttonHeight: 28,
    top: 10,
    bottom: 38,
    right: 12,
    leftReservation: 8,
    gap: 4,
    paddingTop: 10,
    paddingBottom: 10,
    bottomClearanceToCaption: 2,
  }, 'Windows A target geometry derived from plate inline styles');
  assert.equal(context.document.getElementById('dshd-shell-drag-strip'), null);
  assert.equal(context.document.querySelector('[data-dshd-shell-drag]'), null);
  assert.equal(context.document.querySelector('[data-dshd-shell-hit]'), null);
});

test('Mac chrome leaves system controls native and returns the right inset to the client', () => {
  const cssVars = {};
  const context = vm.createContext(createInjectSandbox({ cssVars, platform: 'darwin' }));
  vm.runInContext(domSource, context);
  vm.runInContext(injectSource, context);
  vm.runInContext(injectSource, context);
  const host = context.document.getElementById('dshd-shell-controls');
  assert.equal(host.querySelectorAll('button').length, 0);
  assert.equal(cssVars['--dshd-wco-controls'], '8px');
  assert.equal(host.style.width, '8px');
  assert.equal(host.style.height, '40px');
  assert.equal(host.style.padding, '6px 8px');
  assert.equal(host.style.alignItems, 'center');
  assert.equal(context.document.querySelectorAll('#dshd-shell-controls').length, 1);
  assert.ok(context.document.getElementById('dshd-frame-ring'));
  const styleNode = context.document.getElementById('dshd-shell-integrated-chrome');
  assert.match(styleNode.textContent, /#dshd-shell-controls\s*\{[^}]*display:\s*none;/);
  assert.match(
    styleNode.textContent,
    /html\[data-window-material-supported\]\[data-dsh-backdrop="acrylic"\] #dshd-frame-canvas,\s*html\[data-window-crystal-supported\]\[data-dsh-backdrop="crystal"\] #dshd-frame-canvas \{\s*background: transparent;/,
  );
  assert.doesNotMatch(
    styleNode.textContent,
    /html\[data-dsh-backdrop="(?:acrylic|crystal)"\] #dshd-frame-canvas/,
  );
});

test('Windows injected controls fire minimize once on click completion (not press) while keeping maximize on press and close on release', () => {
  const actions = [];
  const prevented = [];
  const stopped = [];
  const context = vm.createContext(createInjectSandbox({
    platform: 'win32',
    shell: {
      windowAction(act) {
        actions.push(act);
      },
    },
  }));
  vm.runInContext(domSource, context);
  vm.runInContext(injectSource, context);
  const host = context.document.getElementById('dshd-shell-controls');
  assert.ok(host);
  const close = host.querySelector('[data-act="close"]');
  const minimize = host.querySelector('[data-act="minimize"]');
  const maximize = host.querySelector('[data-act="maximize"]');
  assert.ok(close && minimize && maximize);
  const pe = (type, target, extra = {}) => ({
    type,
    button: 0,
    detail: 1,
    target,
    preventDefault() { prevented.push(`${type}:${target.dataset?.act || 'other'}`); },
    stopPropagation() { stopped.push(`${type}:${target.dataset?.act || 'other'}`); },
    ...extra,
  });

  host.emit('pointerdown', pe('pointerdown', close));
  assert.deepEqual(actions, [], 'close must not fire on pointerdown');
  host.emit('click', pe('click', close));
  assert.deepEqual(actions, ['close'], 'close fires once on click release');

  host.emit('pointerdown', pe('pointerdown', minimize));
  assert.deepEqual(actions, ['close'], 'Windows minimize must not fire on pointerdown press');
  assert.deepEqual(prevented, ['pointerdown:minimize'], 'Windows minimize press still prevents default and stops propagation');
  host.emit('click', pe('click', minimize));
  assert.deepEqual(actions, ['close', 'minimize'], 'Windows minimize fires once on click completion');

  host.emit('pointerdown', pe('pointerdown', maximize));
  assert.deepEqual(actions, ['close', 'minimize', 'maximize'], 'maximize still fires immediately on pointerdown');
  host.emit('click', pe('click', maximize));
  assert.deepEqual(actions, ['close', 'minimize', 'maximize'], 'maximize pointer click must not fire a second time');

  host.emit('click', pe('click', minimize, { detail: 0 }));
  assert.deepEqual(actions, ['close', 'minimize', 'maximize', 'minimize'], 'keyboard/AT click (detail 0) fires Windows minimize once');
  host.emit('click', pe('click', maximize, { detail: 0 }));
  host.emit('click', pe('click', close, { detail: 0 }));
  assert.deepEqual(actions, ['close', 'minimize', 'maximize', 'minimize', 'maximize', 'close']);
  assert.ok(stopped.includes('pointerdown:close') && !prevented.includes('pointerdown:close'), 'close press stops propagation without preventDefault');
});

test('Windows minimize cancellation and hybrid activation never double-fire or fire on release outside the button', () => {
  const actions = [];
  const context = vm.createContext(createInjectSandbox({
    platform: 'win32',
    shell: { windowAction: (act) => actions.push(act) },
  }));
  vm.runInContext(domSource, context);
  vm.runInContext(injectSource, context);
  const host = context.document.getElementById('dshd-shell-controls');
  const minimize = host.querySelector('[data-act="minimize"]');
  assert.ok(host && minimize);
  const ev = (type, target, extra = {}) => ({ type, button: 0, detail: 1, target, preventDefault() {}, stopPropagation() {}, ...extra });

  // Press inside minimize, release outside so click targets a non-button ancestor: no minimize.
  host.emit('pointerdown', ev('pointerdown', minimize));
  host.emit('click', ev('click', host));
  assert.deepEqual(actions, [], 'press on minimize + release outside must not dispatch minimize');

  // Press on another button and release on minimize: click targets common ancestor, never minimize alone.
  const maximize = host.querySelector('[data-act="maximize"]');
  host.emit('pointerdown', ev('pointerdown', maximize));
  actions.length = 0;
  host.emit('click', ev('click', host));
  assert.deepEqual(actions, [], 'cross-button drag release does not emit a button click action');

  // Right / middle button press on minimize never dispatches.
  host.emit('pointerdown', ev('pointerdown', minimize, { button: 2 }));
  host.emit('pointerdown', ev('pointerdown', minimize, { button: 1 }));
  assert.deepEqual(actions, []);

  // Hybrid AT sequences that emit pointerdown followed by a detail 0 click still produce exactly one action.
  host.emit('pointerdown', ev('pointerdown', minimize));
  host.emit('click', ev('click', minimize, { detail: 0 }));
  assert.deepEqual(actions, ['minimize'], 'pointerdown + detail 0 click produces one minimize');

  // Inner SVG target delegates via closest('[data-act]') on click.
  const inner = minimize.children[0];
  assert.ok(inner, 'minimize renders an SVG child');
  host.emit('click', ev('click', inner, { detail: 0 }));
  assert.deepEqual(actions, ['minimize', 'minimize']);
});

test('non-Windows platforms (linux, darwin, missing platform) keep legacy minimize-on-press timing', () => {
  for (const platform of ['linux', 'darwin', null, '']) {
    const actions = [];
    const context = vm.createContext(createInjectSandbox({
      platform,
      shell: { windowAction: (act) => actions.push(act) },
    }));
    vm.runInContext(domSource, context);
    vm.runInContext(injectSource, context);
    const host = context.document.getElementById('dshd-shell-controls');
    if (platform === 'darwin') {
      assert.equal(host.querySelectorAll('button').length, 0, 'darwin mounts no custom buttons');
      continue;
    }
    const minimize = host.querySelector('[data-act="minimize"]');
    assert.ok(host && minimize);
    const ev = (type, extra = {}) => ({ type, button: 0, detail: 1, target: minimize, preventDefault() {}, stopPropagation() {}, ...extra });
    host.emit('pointerdown', ev('pointerdown'));
    assert.deepEqual(actions, ['minimize'], `${platform}: minimize still fires on pointerdown press`);
    host.emit('click', ev('click', { detail: 1 }));
    assert.deepEqual(actions, ['minimize'], `${platform}: pointer click does not double-fire minimize`);
    host.emit('click', ev('click', { detail: 0 }));
    assert.deepEqual(actions, ['minimize', 'minimize'], `${platform}: keyboard detail 0 click fires minimize`);
  }
});

test('injected window controls localize aria-labels across all 8+ locales and update dynamically on html[lang] changes', () => {
  const sandbox = createInjectSandbox();
  const context = vm.createContext(sandbox);
  vm.runInContext(domSource, context);
  vm.runInContext(injectSource, context);

  const host = context.document.getElementById('dshd-shell-controls');
  const minBtn = host.querySelector('[data-act="minimize"]');
  const maxBtn = host.querySelector('[data-act="maximize"]');
  const closeBtn = host.querySelector('[data-act="close"]');
  const themeObserver = sandbox.__test.observers[1];

  const cases = [
    ['zh-CN', '最小化', '最大化', '还原', '关闭'],
    ['zh-TW', '最小化', '最大化', '還原', '關閉'],
    ['en', 'Minimize', 'Maximize', 'Restore', 'Close'],
    ['ja', '最小化', '最大化', '元に戻す', '閉じる'],
    ['es', 'Minimizar', 'Maximizar', 'Restaurar', 'Cerrar'],
    ['fr', 'Réduire', 'Agrandir', 'Restaurer', 'Fermer'],
    ['de', 'Minimieren', 'Maximieren', 'Wiederherstellen', 'Schließen'],
    ['ru', 'Свернуть', 'Развернуть', 'Восстановить', 'Закрыть'],
    ['pt-BR', 'Minimizar', 'Maximizar', 'Restaurar', 'Fechar'],
    ['ko', 'Minimize', 'Maximize', 'Restore', 'Close'],
  ];

  for (const [lang, minLabel, maxLabel, restoreLabel, closeLabel] of cases) {
    context.window.__dshShellMaximized = false;
    context.document.documentElement.setAttribute('lang', lang);
    themeObserver.callback([], themeObserver);
    sandbox.__test.runTimers();
    assert.equal(minBtn.getAttribute('aria-label'), minLabel, `${lang} minimize`);
    assert.equal(maxBtn.getAttribute('aria-label'), maxLabel, `${lang} maximize`);
    assert.equal(closeBtn.getAttribute('aria-label'), closeLabel, `${lang} close`);

    context.window.__dshShellMaximized = true;
    themeObserver.callback([], themeObserver);
    sandbox.__test.runTimers();
    assert.equal(maxBtn.getAttribute('aria-label'), restoreLabel, `${lang} restore`);
  }
});

test('healer observes shallow container childList, heals all 4 nodes, ignores deep mutations, and rebinds on body replacement', () => {
  const sandbox = createInjectSandbox();
  const context = vm.createContext(sandbox);
  vm.runInContext(domSource, context);
  vm.runInContext(injectSource, context);

  const { observers, flushMutations, runTimers } = sandbox.__test;
  assert.equal(observers.length, 2);
  const observer = observers[0];
  const themeObserver = observers[1];
  assert.deepEqual(
    themeObserver.observed.map((entry) => entry.target),
    [context.document.documentElement, context.document.body],
  );
  assert.deepEqual(
    [...themeObserver.observed[0].opts.attributeFilter],
    ['data-dsh-theme', 'data-dsh-skin', 'data-dsh-backdrop', 'data-desktop-tabs', 'data-dsh-minimal', 'lang'],
    'ROOT_THEME_ATTRS must observe the complete theme attribute set including data-dsh-theme',
  );
  assert.deepEqual(
    [...themeObserver.observed[1].opts.attributeFilter],
    ['data-ds-dark-theme', 'style'],
  );
  for (const entry of themeObserver.observed) {
    assert.equal(entry.opts.attributes, true);
    assert.ok(Array.isArray(entry.opts.attributeFilter) && entry.opts.attributeFilter.length > 0);
    assert.equal('subtree' in entry.opts, false);
    assert.equal('childList' in entry.opts, false);
  }
  assert.deepEqual(
    observer.observed.map((entry) => entry.target),
    [context.document.documentElement, context.document.head, context.document.body],
  );
  for (const entry of observer.observed) {
    assert.deepEqual({ ...entry.opts }, { childList: true });
    assert.equal('subtree' in entry.opts, false);
    assert.equal('attributes' in entry.opts, false);
  }

  flushMutations();
  const appRoot = context.document.createElement('div');
  appRoot.id = 'app-root';
  context.document.body.appendChild(appRoot);
  flushMutations();
  const callsBeforeDeepMutations = observer.callbackCalls;
  for (let i = 0; i < 20; i += 1) {
    const chunk = context.document.createElement('span');
    appRoot.appendChild(chunk);
    chunk.appendChild(context.document.createElement('em'));
  }
  flushMutations();
  assert.equal(observer.callbackCalls, callsBeforeDeepMutations, 'deep app mutations must not wake the healer');

  const injectedIds = [
    'dshd-shell-integrated-chrome',
    'dshd-shell-controls',
    'dshd-frame-canvas',
    'dshd-frame-ring',
  ];
  for (const id of injectedIds) {
    const existing = context.document.getElementById(id);
    assert.ok(existing, `expected ${id} before removal`);
    const callsBeforeRemoval = observer.callbackCalls;
    existing.remove();
    assert.equal(context.document.getElementById(id), null);
    flushMutations();
    assert.equal(observer.callbackCalls, callsBeforeRemoval + 1, `removing ${id} must wake the healer`);
    runTimers();
    assert.ok(context.document.getElementById(id), `expected ${id} to regrow`);
    flushMutations();
  }

  const oldBody = context.document.body;
  const newBody = context.document.createElement('body');
  const disconnectsBeforeSwap = observer.disconnectCalls;
  oldBody.remove();
  context.document.documentElement.appendChild(newBody);
  context.document.body = newBody;
  flushMutations();

  assert.equal(observer.disconnectCalls, disconnectsBeforeSwap + 1, 'body swap must disconnect and rebind');
  assert.deepEqual(
    observer.observed.map((entry) => entry.target),
    [context.document.documentElement, context.document.head, newBody],
  );
  for (const entry of observer.observed) {
    assert.deepEqual({ ...entry.opts }, { childList: true });
    assert.equal('subtree' in entry.opts, false);
    assert.equal('attributes' in entry.opts, false);
  }

  runTimers();
  flushMutations();
  for (const id of ['dshd-shell-controls', 'dshd-frame-canvas', 'dshd-frame-ring']) {
    const regrown = context.document.getElementById(id);
    assert.ok(regrown, `expected ${id} after body swap`);
    assert.equal(regrown.parentElement, newBody);
  }

  const callsBeforePostSwapRemoval = observer.callbackCalls;
  context.document.getElementById('dshd-frame-ring').remove();
  flushMutations();
  assert.equal(observer.callbackCalls, callsBeforePostSwapRemoval + 1, 'new body must be actively observed');
  runTimers();
  assert.equal(context.document.getElementById('dshd-frame-ring')?.parentElement, newBody);
  flushMutations();

  const newAppRoot = context.document.createElement('div');
  newBody.appendChild(newAppRoot);
  flushMutations();
  const callsBeforePostSwapDeep = observer.callbackCalls;
  newAppRoot.appendChild(context.document.createElement('span'));
  flushMutations();
  assert.equal(observer.callbackCalls, callsBeforePostSwapDeep, 'deep mutations in swapped body must stay silent');
});

test('injected opaqueBg resolves color-mix() and dark theme fallback instead of #ffffff', () => {
  const reported = [];
  const context = vm.createContext(createInjectSandbox({
    shell: {
      reportChrome: (sample) => reported.push(sample),
    },
    getComputedStyle(target) {
      if (target?.tagName === 'BODY') {
        return {
          backgroundColor: 'rgba(0, 0, 0, 0)',
          getPropertyValue(prop) {
            if (prop === '--dsw-alias-bg-base') return 'color-mix(in srgb, #181a1f 29%, transparent)';
            return '';
          },
        };
      }
      return { backgroundColor: 'rgba(0, 0, 0, 0)', getPropertyValue: () => '' };
    },
  }));
  vm.runInContext(domSource, context);
  vm.runInContext(injectSource, context);
  assert.ok(reported.some((sample) => sample.bg === '#181a1f'));
  assert.equal(reported.some((sample) => sample.bg === '#ffffff'), false);

  const darkFallbackReported = [];
  const darkContext = vm.createContext(createInjectSandbox({
    shell: {
      reportChrome: (sample) => darkFallbackReported.push(sample),
    },
    getComputedStyle() {
      return { backgroundColor: 'rgba(0, 0, 0, 0)', getPropertyValue: () => '' };
    },
  }));
  darkContext.document.documentElement.setAttribute('data-theme', 'dark');
  vm.runInContext(domSource, darkContext);
  vm.runInContext(injectSource, darkContext);
  assert.ok(darkFallbackReported.some((sample) => sample.bg === '#151517'));
  const styleNode = darkContext.document.getElementById('dshd-shell-integrated-chrome');
  assert.ok(styleNode?.textContent.includes('html[data-dsh-backdrop="crystal"] #dshd-shell-controls button'));
});

test('native Windows frame skips frame-canvas and frame-ring injection while preserving controls', () => {
  const sandbox = createInjectSandbox();
  const context = vm.createContext(sandbox);
  context.document.documentElement.setAttribute('data-native-window-frame', '');
  vm.runInContext(domSource, context);
  vm.runInContext(injectSource, context);
  assert.ok(context.document.getElementById('dshd-shell-controls'));
  assert.equal(context.document.getElementById('dshd-frame-canvas'), null);
  assert.equal(context.document.getElementById('dshd-frame-ring'), null);
  const styleNode = context.document.getElementById('dshd-shell-integrated-chrome');
  assert.match(styleNode.textContent, /html\[data-native-window-frame\] body/);
  for (const backdrop of ['gradient', 'wallpaper', 'acrylic', 'crystal']) {
    assert.ok(
      styleNode.textContent.includes(`html[data-native-window-frame][data-dsh-backdrop="${backdrop}"] body`),
      `native Windows frame must keep ${backdrop} backdrop html/body transparent`,
    );
  }
});

test('injected opaqueBg parses modern color(srgb ...), color(srgb-linear ...), oklch(...), and nested var() in color-mix()', () => {
  const cases = [
    {
      label: 'color(srgb r g b / a) on backgroundColor (Amber Light #fbf6ee)',
      bgColor: 'color(srgb 0.984314 0.964706 0.933333 / 0.42)',
      props: {},
      expected: '#fbf6ee',
    },
    {
      label: 'opaque color(srgb r g b) without alpha (Amber Dark #14100b)',
      bgColor: 'color(srgb 0.078431 0.062745 0.043137)',
      props: {},
      expected: '#14100b',
    },
    {
      label: 'zero-alpha color(srgb ... / 0) falls back to --dsw-alias-bg-base color-mix with color(srgb)',
      bgColor: 'color(srgb 1 0 0 / 0)',
      props: { '--dsw-alias-bg-base': 'color-mix(in srgb, color(srgb 0.952941 0.980392 0.968627) 42%, transparent)' },
      expected: '#f3faf7',
    },
    {
      label: 'color-mix() containing var() resolves embedded token instead of falling back to #ffffff',
      bgColor: 'rgba(0, 0, 0, 0)',
      props: {
        '--dsw-alias-bg-base': 'color-mix(in srgb, var(--dsw-static-surface) 40%, transparent)',
        '--dsw-static-surface': 'rgb(18, 14, 24)',
      },
      expected: '#120e18',
    },
    {
      label: 'oklch() token resolves to accurate sRGB hex (pure dark/warm tone)',
      bgColor: 'rgba(0, 0, 0, 0)',
      props: { '--dsw-alias-bg-base': 'oklch(0.95 0.02 85)' },
      expected: '#f5eee0',
    },
    {
      label: 'color(srgb-linear ...) converts linear channels to sRGB hex',
      bgColor: 'color(srgb-linear 0.215861 0.215861 0.215861 / 0.8)',
      props: {},
      expected: '#808080',
    },
  ];
  for (const tc of cases) {
    const reported = [];
    const context = vm.createContext(createInjectSandbox({
      shell: { reportChrome: (sample) => reported.push(sample) },
      getComputedStyle(target) {
        if (target?.tagName === 'BODY') {
          return {
            backgroundColor: tc.bgColor,
            getPropertyValue: (prop) => tc.props[prop] || '',
          };
        }
        return { backgroundColor: 'rgba(0, 0, 0, 0)', getPropertyValue: () => '' };
      },
    }));
    vm.runInContext(domSource, context);
    vm.runInContext(injectSource, context);
    assert.equal(reported.at(-1)?.bg, tc.expected, tc.label);
  }
});

test('body[style] mutations debounce and report changed theme backgrounds while deduplicating unchanged colors', () => {
  const reported = [];
  let tokenBg = 'color-mix(in srgb, #fbf6ee 42%, transparent)';
  const sandbox = createInjectSandbox({
    shell: { reportChrome: (sample) => reported.push(sample) },
    getComputedStyle(target) {
      if (target?.tagName === 'BODY') {
        return {
          backgroundColor: 'rgba(0, 0, 0, 0)',
          getPropertyValue: (prop) => (prop === '--dsw-alias-bg-base' ? tokenBg : ''),
        };
      }
      return { backgroundColor: 'rgba(0, 0, 0, 0)', getPropertyValue: () => '' };
    },
  });
  const context = vm.createContext(sandbox);
  vm.runInContext(domSource, context);
  vm.runInContext(injectSource, context);
  assert.equal(reported.length, 1);
  assert.equal(reported[0].bg, '#fbf6ee');

  const themeObserver = sandbox.__test.observers[1];
  // Multiple rapid style mutations with unchanged bg produce zero extra IPC sends.
  themeObserver.callback([{ attributeName: 'style', target: context.document.body }], themeObserver);
  themeObserver.callback([{ attributeName: 'style', target: context.document.body }], themeObserver);
  sandbox.__test.runTimers();
  assert.equal(reported.length, 1, 'unchanged bg must deduplicate');

  // Changing inline theme token reports the new hex once after debounce.
  tokenBg = 'color-mix(in srgb, #f3faf7 42%, transparent)';
  themeObserver.callback([{ attributeName: 'style', target: context.document.body }], themeObserver);
  sandbox.__test.runTimers();
  assert.equal(reported.length, 2);
  assert.equal(reported[1].bg, '#f3faf7');
});

test('unchanged measure skips redundant DOM/CSS-var writes and defers getComputedStyle until theme change rAF', () => {
  let stateListener = null;
  let computedCalls = 0;
  let setPropCalls = 0;
  let rafQueue = [];
  const sandbox = createInjectSandbox({
    shell: {
      reportChrome() {},
      onWindowState(fn) { stateListener = fn; },
    },
    getComputedStyle() {
      computedCalls += 1;
      return { backgroundColor: 'rgb(255, 255, 255)', getPropertyValue: () => '' };
    },
  });
  sandbox.window.requestAnimationFrame = (fn) => {
    rafQueue.push(fn);
    return rafQueue.length;
  };
  sandbox.window.cancelAnimationFrame = () => { rafQueue = []; };
  const origSetProp = sandbox.document.documentElement.style.setProperty;
  sandbox.document.documentElement.style.setProperty = (name, value) => {
    setPropCalls += 1;
    origSetProp(name, value);
  };
  let removeAttrCalls = 0;
  const origRemoveAttr = sandbox.document.documentElement.removeAttribute;
  sandbox.document.documentElement.removeAttribute = (name) => {
    removeAttrCalls += 1;
    origRemoveAttr(name);
  };

  const context = vm.createContext(sandbox);
  vm.runInContext(domSource, context);
  vm.runInContext(injectSource, context);

  assert.equal(computedCalls, 1, 'initial mount computes chrome background once');
  const setPropsAfterInit = setPropCalls;
  const removeAttrsAfterInit = removeAttrCalls;

  stateListener({ maximized: false, fullscreen: false });
  assert.equal(setPropCalls, setPropsAfterInit, 'unchanged window state must not rewrite CSS custom properties');
  assert.equal(removeAttrCalls, removeAttrsAfterInit, 'absent attributes must not trigger redundant removeAttribute');
  assert.equal(computedCalls, 1, 'window state push must not call getComputedStyle');

  // Triggering theme observer should debounce and coalesce via requestAnimationFrame.
  const themeObserver = context.__test.observers[1];
  themeObserver.callback([{ attributeName: 'data-dsh-skin' }]);
  assert.equal(computedCalls, 1, 'theme change debounces before rAF');
  context.__test.runTimers();
  assert.equal(rafQueue.length, 1);
  assert.equal(computedCalls, 1);
  rafQueue.shift()();
  assert.equal(computedCalls, 2);
});

test('toggling data-desktop-tabs keeps unified 40px/28px chrome metrics across tabs and classic while reporting desktopTabs and data-dsh-theme updates', () => {
  const cssVars = {};
  const reported = [];
  let currentBg = 'rgb(255, 255, 255)';
  const sandbox = createInjectSandbox({
    cssVars,
    shell: {
      reportChrome: (sample) => reported.push(sample),
    },
    getComputedStyle() {
      return { backgroundColor: currentBg, getPropertyValue: () => '' };
    },
  });
  const context = vm.createContext(sandbox);
  vm.runInContext(domSource, context);
  vm.runInContext(injectSource, context);

  const host = context.document.getElementById('dshd-shell-controls');
  const style = context.document.getElementById('dshd-shell-integrated-chrome');
  const themeObserver = sandbox.__test.observers[1];
  assert.ok(themeObserver.observed[0].opts.attributeFilter.includes('data-dsh-theme'));
  assert.equal(host.style.height, '40px');
  assert.equal(host.style.padding, '10px 12px');
  assert.equal(host.style.width, '112px');
  assert.equal(host.style.alignItems, 'flex-start');
  assert.equal(cssVars['--dshd-wco-controls'], '112px');
  assert.equal(cssVars['--dshd-wco-caption'], '40px');
  assert.match(style.textContent, /--dsh-frame-top-clearance:\s*40px;/);
  assert.match(style.textContent, /height:\s*28px;/);
  assert.equal(reported.length, 1);
  assert.deepEqual({ ...reported.at(-1) }, { bg: '#ffffff', desktopTabs: true });

  context.document.documentElement.setAttribute('data-desktop-tabs', 'false');
  themeObserver.callback([{ attributeName: 'data-desktop-tabs' }], themeObserver);
  sandbox.__test.runTimers();
  assert.equal(host.style.height, '40px');
  assert.equal(host.style.padding, '10px 12px');
  assert.equal(host.style.width, '112px');
  assert.equal(host.style.alignItems, 'flex-start');
  assert.equal(cssVars['--dshd-wco-controls'], '112px');
  assert.equal(cssVars['--dshd-wco-caption'], '40px');
  assert.match(style.textContent, /--dsh-frame-top-clearance:\s*40px;/);
  assert.match(style.textContent, /height:\s*28px;/);
  assert.doesNotMatch(style.textContent, /height:\s*30px;/);
  assert.doesNotMatch(style.textContent, /--dsh-frame-top-clearance:\s*44px;/);
  assert.equal(reported.length, 2);
  assert.deepEqual({ ...reported.at(-1) }, { bg: '#ffffff', desktopTabs: false });

  currentBg = 'rgb(248, 244, 236)';
  context.document.documentElement.setAttribute('data-dsh-theme', 'amber');
  themeObserver.callback([{ attributeName: 'data-dsh-theme' }], themeObserver);
  sandbox.__test.runTimers();
  assert.equal(reported.length, 3);
  assert.deepEqual({ ...reported.at(-1) }, { bg: '#f8f4ec', desktopTabs: false });

  context.document.documentElement.setAttribute('data-desktop-tabs', 'true');
  themeObserver.callback([{ attributeName: 'data-desktop-tabs' }], themeObserver);
  sandbox.__test.runTimers();
  assert.equal(host.style.height, '40px');
  assert.equal(host.style.padding, '10px 12px');
  assert.equal(host.style.width, '112px');
  assert.equal(host.style.alignItems, 'flex-start');
  assert.equal(cssVars['--dshd-wco-controls'], '112px');
  assert.equal(cssVars['--dshd-wco-caption'], '40px');
  assert.match(style.textContent, /--dsh-frame-top-clearance:\s*40px;/);
  assert.match(style.textContent, /height:\s*28px;/);
  assert.equal(reported.length, 4);
  assert.deepEqual({ ...reported.at(-1) }, { bg: '#f8f4ec', desktopTabs: true });
});

test('Linux plate keeps legacy 6/8 geometry and 108px reservation while Windows keeps A across initial Classic mode, resize, and state pushes', () => {
  const linuxVars = {};
  const linuxContext = vm.createContext(createInjectSandbox({ cssVars: linuxVars, platform: 'linux' }));
  vm.runInContext(domSource, linuxContext);
  vm.runInContext(injectSource, linuxContext);
  const linuxHost = linuxContext.document.getElementById('dshd-shell-controls');
  assert.ok(linuxHost);
  assert.equal(linuxVars['--dshd-wco-controls'], '108px');
  assert.equal(linuxVars['--dshd-wco-caption'], '40px');
  assert.equal(linuxHost.style.width, '108px');
  assert.equal(linuxHost.style.height, '40px');
  assert.equal(linuxHost.style.padding, '6px 8px');
  assert.equal(linuxHost.style.alignItems, 'center');
  assert.equal(linuxHost.querySelectorAll('button').length, 3);
  const linuxStyle = linuxContext.document.getElementById('dshd-shell-integrated-chrome');
  assert.match(linuxStyle.textContent, /#dshd-shell-controls\s*\{[^}]*align-items:\s*center;/);
  assert.match(linuxStyle.textContent, /#dshd-shell-controls\s*\{[^}]*padding:\s*6px 8px;/);
  assert.deepEqual(derivePlateButtonLayout(linuxHost.style, 3), {
    buttonWidth: 28,
    buttonHeight: 28,
    top: 6,
    bottom: 34,
    right: 8,
    leftReservation: 8,
    gap: 4,
    paddingTop: 6,
    paddingBottom: 6,
    bottomClearanceToCaption: 6,
  });

  for (const initialTabs of ['false', 'true']) {
    let stateListener = null;
    const cssVars = {};
    const sandbox = createInjectSandbox({
      cssVars,
      platform: 'win32',
      shell: {
        onWindowState(fn) { stateListener = fn; },
      },
    });
    sandbox.document.documentElement.setAttribute('data-desktop-tabs', initialTabs);
    const context = vm.createContext(sandbox);
    vm.runInContext(domSource, context);
    vm.runInContext(injectSource, context);
    const host = context.document.getElementById('dshd-shell-controls');
    assert.ok(host && stateListener);
    const assertA = (label) => {
      assert.equal(host.style.top, '0px', label);
      assert.equal(host.style.right, '0px', label);
      assert.equal(host.style.width, '112px', label);
      assert.equal(host.style.height, '40px', label);
      assert.equal(host.style.padding, '10px 12px', label);
      assert.equal(host.style.gap, '4px', label);
      assert.equal(host.style.alignItems, 'flex-start', label);
      assert.equal(cssVars['--dshd-wco-controls'], '112px', label);
      assert.equal(cssVars['--dshd-wco-caption'], '40px', label);
      assert.equal(derivePlateButtonLayout(host.style, 3).top, 10, label);
      assert.equal(derivePlateButtonLayout(host.style, 3).bottom, 38, label);
      assert.equal(derivePlateButtonLayout(host.style, 3).right, 12, label);
      assert.equal(derivePlateButtonLayout(host.style, 3).leftReservation, 8, label);
    };
    assertA(`initial desktopTabs=${initialTabs}`);

    host.style.padding = '6px 8px';
    host.style.width = '108px';
    host.style.alignItems = 'center';
    sandbox.__test.emitWindow('resize');
    sandbox.__test.runTimers();
    assertA('after resize re-measure');

    stateListener({ maximized: true, fullscreen: false });
    assertA('maximized push');
    assert.equal(context.document.documentElement.hasAttribute('data-window-maximized'), true);
    assert.equal(host.querySelector('[data-act="maximize"]')?.getAttribute('aria-label'), '还原');

    stateListener({ maximized: false, fullscreen: true });
    assertA('fullscreen push');
    stateListener({ maximized: false, fullscreen: false });
    assertA('restored push');
  }
});

function derivePlateButtonLayout(style, count) {
  const px = (value) => Number.parseFloat(String(value));
  const width = px(style.width);
  const height = px(style.height);
  const parts = String(style.padding).trim().split(/\s+/).map(px);
  const [paddingTop, paddingRight, paddingBottom = paddingTop] =
    parts.length === 2 ? [parts[0], parts[1], parts[0]] : parts;
  const gap = px(style.gap);
  const buttonWidth = 28;
  const buttonHeight = 28;
  const buttonsTotalWidth = buttonWidth * count + gap * (count - 1);
  const top = style.alignItems === 'flex-start'
    ? paddingTop
    : paddingTop + (height - paddingTop - paddingBottom - buttonHeight) / 2;
  const leftReservation = width - paddingRight - buttonsTotalWidth;
  return {
    buttonWidth,
    buttonHeight,
    top,
    bottom: top + buttonHeight,
    right: paddingRight,
    leftReservation,
    gap,
    paddingTop,
    paddingBottom,
    bottomClearanceToCaption: height - (top + buttonHeight),
  };
}

function createInjectSandbox(options = {}) {
  const cssVars = options.cssVars ?? {};
  class HTMLElement {}
  const observers = [];
  const timers = new Map();
  let nextTimerId = 1;

  function matches(node, selector) {
    const trimmed = String(selector || '').trim();
    if (trimmed.includes(',')) {
      return trimmed.split(',').some((part) => matches(node, part.trim()));
    }
    if (!trimmed) {
      return false;
    }
    if (trimmed.startsWith('#')) {
      return node.id === trimmed.slice(1);
    }
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      const inner = trimmed.slice(1, -1);
      const equals = inner.match(/^(.*?)=['"]?(.*?)['"]?$/);
      if (equals) {
        return node.getAttribute(equals[1]) === equals[2];
      }
      return node.hasAttribute(inner);
    }
    return node.tagName === trimmed.toUpperCase();
  }

  function descendants(root) {
    const out = [];
    const walk = (node) => {
      for (const child of node.children) {
        out.push(child);
        walk(child);
      }
    };
    walk(root);
    return out;
  }

  function containsNode(ancestor, target) {
    let cursor = target;
    while (cursor) {
      if (cursor === ancestor) {
        return true;
      }
      cursor = cursor.parentElement;
    }
    return false;
  }

  function notifyChildList(parent) {
    for (const observer of observers) {
      for (const entry of observer.observed) {
        if (!entry.opts?.childList) {
          continue;
        }
        if (entry.target === parent || (entry.opts.subtree && containsNode(entry.target, parent))) {
          observer.pending = true;
          break;
        }
      }
    }
  }

  class FakeMutationObserver {
    constructor(callback) {
      this.callback = callback;
      this.observed = [];
      this.disconnectCalls = 0;
      this.callbackCalls = 0;
      this.pending = false;
      observers.push(this);
    }
    observe(target, opts) {
      this.observed.push({ target, opts });
    }
    disconnect() {
      this.observed = [];
      this.pending = false;
      this.disconnectCalls += 1;
    }
  }

  function flushMutations() {
    for (const observer of observers) {
      if (observer.pending) {
        observer.pending = false;
        observer.callbackCalls += 1;
        observer.callback([], observer);
      }
    }
  }

  function runTimers() {
    for (const [id, fn] of [...timers.entries()]) {
      timers.delete(id);
      fn();
    }
  }

  function makeElement(tag) {
    const attrs = new Map();
    const listeners = new Map();
    const node = Object.assign(Object.create(HTMLElement.prototype), {
      tagName: String(tag || 'DIV').toUpperCase(),
      _id: '',
      className: '',
      textContent: '',
      innerHTML: '',
      parentElement: null,
      children: [],
      dataset: {},
      style: {
        setProperty(name, value) {
          cssVars[name] = value;
        },
        alignItems: '',
        right: '',
        gap: '',
        height: '',
        padding: '',
        top: '',
        left: '',
        width: '',
      },
      appendChild(child) {
        if (child.parentElement && child.parentElement !== node && typeof child.parentElement.removeChild === 'function') {
          child.parentElement.removeChild(child);
        }
        child.parentElement = node;
        if (!node.children.includes(child)) {
          node.children.push(child);
        }
        notifyChildList(node);
        return child;
      },
      removeChild(child) {
        const idx = node.children.indexOf(child);
        if (idx !== -1) {
          node.children.splice(idx, 1);
          child.parentElement = null;
          notifyChildList(node);
        }
        return child;
      },
      remove() {
        if (node.parentElement && typeof node.parentElement.removeChild === 'function') {
          node.parentElement.removeChild(node);
        }
      },
      replaceChildren(...kids) {
        for (const child of node.children) {
          child.parentElement = null;
        }
        node.children = [];
        for (const child of kids) {
          node.appendChild(child);
        }
      },
      addEventListener(type, handler) {
        const list = listeners.get(type) || [];
        list.push(handler);
        listeners.set(type, list);
      },
      emit(type, event) {
        for (const handler of listeners.get(type) || []) {
          handler(event);
        }
      },
      setAttribute(name, value) {
        const next = value == null ? '' : String(value);
        attrs.set(name, next);
        if (name === 'id') {
          node.id = next;
        }
        if (name.startsWith('data-')) {
          node.dataset[name.slice(5).replace(/-([a-z])/g, (_m, c) => c.toUpperCase())] = next;
        }
      },
      removeAttribute(name) {
        attrs.delete(name);
      },
      getAttribute(name) {
        if (name === 'id') {
          return node.id || null;
        }
        return attrs.has(name) ? attrs.get(name) : null;
      },
      hasAttribute(name) {
        if (name === 'id') {
          return Boolean(node.id);
        }
        return attrs.has(name);
      },
      querySelector(selector) {
        return descendants(node).find((child) => matches(child, selector)) || null;
      },
      querySelectorAll(selector) {
        return descendants(node).filter((child) => matches(child, selector));
      },
      closest(selector) {
        let cursor = node;
        while (cursor) {
          if (matches(cursor, selector)) {
            return cursor;
          }
          cursor = cursor.parentElement;
        }
        return null;
      },
      getContext() {
        return { fillStyle: '#ffffff' };
      },
    });
    Object.defineProperty(node, 'id', {
      get() {
        return node._id;
      },
      set(value) {
        node._id = String(value || '');
      },
    });
    Object.defineProperty(node, 'innerHTML', {
      get() {
        return node._innerHTML || '';
      },
      set(value) {
        node._innerHTML = String(value || '');
        node.children = [];
        for (const match of node._innerHTML.matchAll(/<button\b([^>]*)>/gi)) {
          const button = makeElement('button');
          const act = /data-act="([^"]+)"/.exec(match[1] || '');
          if (act) {
            button.setAttribute('data-act', act[1]);
            button.dataset.act = act[1];
          }
          node.appendChild(button);
        }
      },
    });
    return node;
  }

  const html = makeElement('html');
  if (options.platform !== null) {
    html.dataset.platform = options.platform === undefined ? 'win32' : options.platform;
  }
  const head = options.head === null ? null : makeElement('head');
  if (head) {
    html.appendChild(head);
  }
  const body = options.body === null ? null : makeElement('body');
  if (body) {
    html.appendChild(body);
  }

  const document = {
    documentElement: html,
    head,
    body,
    getElementById(id) {
      return [html, ...descendants(html)].find((node) => node.id === id) || null;
    },
    createElement(tag) {
      return makeElement(tag);
    },
    createElementNS(_ns, tag) {
      return makeElement(tag);
    },
    createTextNode(text) {
      return {
        tagName: '#text',
        textContent: String(text),
        children: [],
        parentElement: null,
        getAttribute: () => null,
        hasAttribute: () => false,
      };
    },
    querySelector(selector) {
      return [html, ...descendants(html)].find((node) => matches(node, selector)) || null;
    },
    querySelectorAll(selector) {
      return [html, ...descendants(html)].filter((node) => matches(node, selector));
    },
  };

  const windowListeners = new Map();
  const window = {
    __dshShellChromeBound: false,
    __dshShellMaximized: false,
    innerWidth: 1280,
    shell: options.shell || null,
    addEventListener(type, fn) {
      const list = windowListeners.get(type) || [];
      list.push(fn);
      windowListeners.set(type, list);
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    setTimeout(fn) {
      const id = nextTimerId++;
      timers.set(id, fn);
      return id;
    },
  };

  return {
    document,
    window,
    HTMLElement,
    MutationObserver: FakeMutationObserver,
    getComputedStyle: options.getComputedStyle || (() => ({ backgroundColor: 'rgb(255, 255, 255)', getPropertyValue: () => '' })),
    __test: {
      observers,
      flushMutations,
      runTimers,
      emitWindow(type) {
        for (const fn of windowListeners.get(type) || []) fn({ type });
      },
    },
  };
}
