'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const CLIENT = path.join(__dirname, '..', '..', 'vendor', 'dsh-pad', 'lib', 'client.js');
const LAYOUT_KEY = 'dsh-pad:layout';
// Revealed desktop viewport; the default ball sits at the right edge at 42% height.
const VIEWPORT = { width: 1441, height: 912 };
const DEFAULT_BALL = { left: 1441 - 28 - 1, top: Math.round(912 * 0.42 - 14) };

// Just enough React for one render of the dock: effects never run, state keeps
// its initial value, and elements stay plain objects that the test can walk.
function reactStub() {
  const element = (type, props, ...children) => ({ type, props: { ...props, children: children.length ? children : props.children } });
  const react = {
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
    useRef: (current) => ({ current }),
    useMemo: (compute) => compute(),
    useEffect() {},
    useLayoutEffect() {},
    useCallback: (fn) => fn,
    useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
    createElement: element,
    Component: class { constructor(props) { this.props = props; } },
    Fragment: Symbol('Fragment'),
  };
  const jsx = (type, props) => ({ type, props });
  return { react, jsxRuntime: { jsx, jsxs: jsx, Fragment: react.Fragment } };
}

/**
 * Start the shipped pad client the way the desktop does: Harness boots in a
 * 0×0 view and only receives its real size when the boot page reveals it.
 */
function startPad(storedLayout) {
  const storage = new Map();
  if (storedLayout !== undefined) storage.set(LAYOUT_KEY, JSON.stringify(storedLayout));
  let factory;
  const window = {
    innerWidth: 0,
    innerHeight: 0,
    addEventListener() {},
    removeEventListener() {},
    __ModuleLoader__: { load: (entry) => { factory = entry.factory; } },
  };
  const localStorage = {
    getItem: (key) => (storage.has(key) ? storage.get(key) : null),
    setItem: (key, value) => { storage.set(key, String(value)); },
    removeItem: (key) => { storage.delete(key); },
  };
  let stream;
  class EventSource {
    constructor() { stream = this; }
    close() {}
  }
  vm.runInContext(fs.readFileSync(CLIENT, 'utf8'), vm.createContext({
    window, localStorage, console, EventSource, clearTimeout, setTimeout: () => 1,
  }));
  const { react, jsxRuntime } = reactStub();
  const pad = factory((name) => ({
    react, 'react/jsx-runtime': jsxRuntime,
    '@deepseek-ai/dsh-client-ui-primitives': { Button: 'button', Tooltip: 'tooltip' },
  })[name]);

  const overlays = [];
  pad.apply({
    locale: { register: () => () => {} },
    effect(fn, label) {
      if (label !== 'dsh-pad: styles') fn();
    },
    slots: {
      inject: (_name, register) => register(),
      entries: () => [],
      onEntryError: () => () => {},
      register: (meta, render) => { overlays.push({ meta, render }); return () => {}; },
    },
  });
  const overlay = overlays.find((entry) => entry.meta.name === 'shell.overlay');
  const canvas = overlays.find((entry) => entry.meta.name === 'conversation.session.panel.environment.row');
  const mark = overlays.find((entry) => entry.meta.name === 'conversation.session.panel.indicator');
  assert.ok(overlay && canvas && mark);
  assert.ok(!overlays.some((entry) => entry.meta.name === 'shell.titlebar.trailing'));
  const t = (key) => key;
  const publish = (...ids) => {
    const panels = ids.map((id) => ({ id, version: 1, definition: { title: id, sources: [] }, data: { sources: {}, agent: null } }));
    stream.onmessage({ data: JSON.stringify({ type: 'panels', panels }) });
  };
  const Dock = ({ blank = false } = {}) => {
    const useSessions = select => select({ byId: { active: { retainedBy: { mainView: 1 }, blank } } });
    const entrance = overlay.render({ t, useSessions });
    const active = entrance && !entrance.props?.children?.length && typeof entrance.type === 'function'
      ? entrance.type(entrance.props)
      : entrance;
    return active?.props.children[0].type({ t }) ?? null;
  };
  const button = (dismissOverlay = () => {}) => canvas.render({ t, dismissOverlay })?.props.children[0] ?? null;
  const indicator = (panelShown = false) => mark.render({ t, panelShown });
  return { window, Dock, button, indicator, publish };
}

function ballStyle(node) {
  if (node === null || typeof node !== 'object') return undefined;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = ballStyle(child);
      if (found) return found;
    }
    return undefined;
  }
  if (node.props?.id === 'dshpad-ball') return node.props.style;
  return ballStyle(node.props?.children);
}

function renderBall(storedLayout) {
  const { window, Dock, publish } = startPad(storedLayout);
  publish('panel');
  window.innerWidth = VIEWPORT.width;
  window.innerHeight = VIEWPORT.height;
  const style = ballStyle(Dock({ t: (key) => key }));
  assert.ok(style, 'dock renders the floating ball');
  return { left: style.left, top: style.top };
}

test('empty and loading canvases stay hidden and a new panel waits for a click', () => {
  const { window, Dock, button, indicator, publish } = startPad({ expanded: true });
  Object.assign(window, { innerWidth: VIEWPORT.width, innerHeight: VIEWPORT.height });
  assert.equal(Dock(), null);
  publish();
  assert.equal(Dock(), null);
  assert.equal(button(), null);
  publish('new');
  assert.equal(Dock({ blank: true }), null);
  assert.equal(indicator().props.hidden, false);
  assert.equal(indicator(true).props.hidden, true);
  let dismissed = false;
  const toggle = button(() => { dismissed = true; });
  assert.equal(toggle.props['aria-label'], 'canvas.unread');
  assert.equal(toggle.props['aria-expanded'], false);
  indicator().props.ref({ closest: () => ({ focus() {} }) });
  assert.equal(Dock(), null);
  toggle.props.onClick();
  assert.equal(dismissed, true);
  assert.equal(indicator().props.hidden, true);
  assert.equal(button().props['aria-expanded'], true);
  assert.ok(Dock());
  button().props.onClick();
  assert.equal(button().props['aria-label'], 'canvas.show');
  assert.equal(Dock(), null);
  publish('new', 'second');
  assert.equal(button().props['aria-expanded'], false);
  button().props.onClick();
  publish();
  assert.equal(button(), null);
  assert.equal(Dock(), null);
  publish('third');
  assert.equal(button().props['aria-expanded'], false);
});

test('a populated dock falls back to the edge when the conversation toolbar is absent', () => {
  assert.deepEqual(renderBall(), DEFAULT_BALL);
});

test('a saved ball position survives the 0×0 boot view', () => {
  assert.deepEqual(renderBall({ ball: { x: 100, y: 600 }, ballEdge: null }), { left: 100, top: 600 });
});

test('the corner left behind by earlier boots falls back to the default position', () => {
  assert.deepEqual(renderBall({ ball: { x: 1, y: 1 }, expanded: false }), DEFAULT_BALL);
});

test('a saved ball outside the revealed viewport is still kept fully visible', () => {
  assert.deepEqual(renderBall({ ball: { x: 3000, y: 3000 } }), { left: 1441 - 28 - 1, top: 912 - 28 - 1 });
});

test('BallDisc generates unique gradient ids across separate mounts', () => {
  function findGradientId(node) {
    if (node === null || typeof node !== 'object') return undefined;
    if (Array.isArray(node)) {
      for (const child of node) {
        const found = findGradientId(child);
        if (found) return found;
      }
      return undefined;
    }
    if (typeof node.type === 'function') return findGradientId(node.type(node.props ?? {}));
    if (node.type === 'linearGradient' && typeof node.props?.id === 'string') return node.props.id;
    return findGradientId(node.props?.children);
  }
  const first = startPad();
  first.publish('panel');
  first.window.innerWidth = VIEWPORT.width;
  first.window.innerHeight = VIEWPORT.height;
  const idA = findGradientId(first.Dock({ t: (k) => k }));
  const idB = findGradientId(first.Dock({ t: (k) => k }));
  assert.ok(idA && idB && idA !== idB, `expected distinct gradient ids, got ${idA} vs ${idB}`);
});
