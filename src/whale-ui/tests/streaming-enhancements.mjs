import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';

const base = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(import.meta.url);
const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://viewer.test/', pretendToBeVisual: true });
for (const key of ['window', 'document', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLSelectElement', 'Element', 'Node', 'Event', 'MouseEvent', 'KeyboardEvent', 'MessageEvent', 'MutationObserver', 'DOMException']) {
  Object.defineProperty(globalThis, key, { value: dom.window[key], configurable: true, writable: true });
}
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true });
globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.requestAnimationFrame = callback => setImmediate(() => callback(performance.now()));
globalThis.cancelAnimationFrame = clearImmediate;
let resizeCallbacks = [];
globalThis.ResizeObserver = class {
  constructor(cb) { this.cb = cb; resizeCallbacks.push(cb); }
  observe() {}
  disconnect() { resizeCallbacks = resizeCallbacks.filter(cb => cb !== this.cb); }
};
window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
window.fetch = globalThis.fetch;

const React = require('react');
const { act } = React;
const { createRoot } = require('react-dom/client');
const h = React.createElement;

const cssPlugin = {
  name: 'streaming-enhancements-css',
  setup(builder) {
    builder.onResolve({ filter: /\.css$/ }, args => ({ path: path.resolve(args.resolveDir, args.path), namespace: 'stream-css' }));
    builder.onLoad({ filter: /.*/, namespace: 'stream-css' }, () => ({ loader: 'js', contents: 'export default new Proxy({}, {get:(_,name)=>String(name)});' }));
    builder.onLoad({ filter: /[\\/]viewer[\\/]index\.tsx$/ }, async args => {
      const source = await readFile(args.path, 'utf8');
      const bootstrap = "createRoot(document.getElementById('root')!).render(<Viewer />);";
      return { contents: source.replace(bootstrap, "export { Viewer };"), loader: 'tsx', resolveDir: path.dirname(args.path) };
    });
  },
};

const bundled = await build({
  stdin: {
    contents: `
      export { createStore } from './language/index.ts';
      export { Renderer } from './react/index.ts';
      export { isLocalActionPlan } from './react/hooks/useOpenUIState.ts';
      export { createWhaleLibrary } from './library.ts';
      export { createPersistentStore } from './runtime/state.ts';
      export { genuiComponents, collectHeavyStreamingInfo } from './runtime/genui-adapter.tsx';
      export { setGenuiAssetLoader } from './genui/client/asset-loader.ts';
      export { Viewer } from './viewer/index.tsx';
    `,
    sourcefile: 'streaming-enhancements-entry.ts',
    resolveDir: base,
    loader: 'ts',
  },
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  target: 'node22',
  jsx: 'automatic',
  packages: 'external',
  tsconfigRaw: {},
  alias: {
    '@whale-ui/react': path.join(base, 'react/index.ts'),
    '@whale-ui/language': path.join(base, 'language/index.ts'),
  },
  plugins: [cssPlugin],
  logLevel: 'silent',
});
const loaded = { exports: {} };
new Function('require', 'module', 'exports', bundled.outputFiles[0].text)(require, loaded, loaded.exports);
const ui = loaded.exports;
const library = ui.createWhaleLibrary(ui.genuiComponents);
let nextInstance = 0;
const baseTheme = { appearance: 'light', variables: {} };

after(() => dom.window.close());

async function mountRenderer(source, options = {}) {
  const element = document.createElement('div');
  document.body.append(element);
  const root = createRoot(element);
  const store = options.store ?? ui.createPersistentStore(ui.createStore);
  const states = [], errors = [], actions = [];
  const props = {
    library,
    response: source,
    store,
    initialState: options.initialState ?? {},
    isStreaming: options.isStreaming ?? false,
    onStateUpdate: s => states.push(structuredClone(s)),
    onError: e => errors.push(e),
    onAction: async e => { actions.push(e); return options.onAction?.(e) ?? { ok: true }; },
  };
  await act(async () => root.render(h(ui.Renderer, props)));
  return {
    element,
    store,
    states,
    errors,
    actions,
    async update(next) {
      Object.assign(props, next);
      await act(async () => root.render(h(ui.Renderer, props)));
    },
    async close() {
      await act(async () => root.unmount());
      element.remove();
    },
  };
}

async function mountViewer() {
  const events = [], uncaught = [];
  const instanceId = `stream-ux-test-${++nextInstance}`;
  const parent = { postMessage: value => events.push(value) };
  Object.defineProperty(window, 'parent', { value: parent, configurable: true });
  window.name = `whale-ui:${instanceId}`;
  const element = document.createElement('div');
  document.body.append(element);
  const root = createRoot(element, { onUncaughtError: error => uncaught.push(error) });
  await act(async () => root.render(h(ui.Viewer)));
  const envelope = { channel: 'whale-ui', version: 2, instanceId };
  let current = { type: 'render', program: '', language: 'whale-ui', streaming: false, state: {}, theme: baseTheme, locale: 'en' };
  const dispatch = data => window.dispatchEvent(new window.MessageEvent('message', { source: parent, origin: 'https://host.test', data: { ...envelope, ...data } }));
  return {
    events,
    element,
    uncaught,
    diagnostics: () => events.filter(event => event.type === 'diagnostics'),
    heights: () => events.filter(event => event.type === 'height').map(event => event.height),
    async render(program, extra = {}) {
      current = { ...current, program, ...extra };
      await act(async () => dispatch(current));
    },
    async close() {
      await act(async () => root.unmount());
      element.remove();
    },
  };
}

const findButton = (element, text) => [...element.querySelectorAll('button')].find(btn => btn.textContent.trim() === text);
async function click(element) {
  assert.ok(element, 'click target exists');
  await act(async () => element.dispatchEvent(new MouseEvent('click', { bubbles: true })));
}
async function typeInput(input, value) {
  assert.ok(input, 'input target exists');
  const proto = input.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
}
async function selectOption(select, value) {
  assert.ok(select, 'select target exists');
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set.call(select, value);
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

// ─── Upgrade 1: Interactive while streaming ───

test('local controls, local @Set/@Reset plans, Timer, and Flashcard stay interactive while streaming and survive parser updates', async () => {
  const chunk1 = [
    'root = Col([',
    '  Input($name, "Name"),',
    '  TextArea($note, "Notes"),',
    '  Select($mode, ["fast", "deep"], "Mode"),',
    '  SegmentedControl($mode, ["fast", "deep"]),',
    '  Slider($level, 0, 10, 1, "Level"),',
    '  Checkbox($ok, "Ready"),',
    '  RadioGroup($mode, ["fast", "deep"], "Pick"),',
    '  DatePicker($day, "Day"),',
    '  Timer($secs, "Focus"),',
    '  Flashcard("Front Q", "Back A"),',
    '  Pressable([Text("Tile")], @Set($level, 8), $level == 8),',
    '  IconButton("plus", @Set($count, $count + 1), "Increment"),',
    '  Button("Bump", @Set($count, $count + 1)),',
    '  Button("Reset all", Action([@Set($name, "cleared"), @Reset($count)])),',
    '  Form([',
    '    Button("Plain submit"),',
    '    Button("Ask assistant", @ToAssistant("Submit form")),',
    '    Button("Open docs", @OpenUrl("https://example.com")),',
    '    Button("Copy value", @CopyToClipboard($name)),',
    '    Button("Mixed action", Action([@Set($count, 99), @ToAssistant("After set")]))',
    '  ]),',
    '  Text("Count=" + $count)',
    '])',
    '$name = "initial"',
    '$note = "draft"',
    '$mode = "fast"',
    '$level = 2',
    '$ok = false',
    '$day = "2026-01-01"',
    '$secs = 15',
    '$count = 1',
  ].join('\n');

  const app = await mountRenderer(chunk1, { isStreaming: true });
  try {
    // All local controls must be enabled while streaming
    const nameInput = app.element.querySelector('input[aria-label="Name"]');
    const noteArea = app.element.querySelector('textarea[aria-label="Notes"]');
    const select = app.element.querySelector('select[aria-label="Mode"]');
    const slider = app.element.querySelector('input[type="range"]');
    const checkbox = app.element.querySelector('input[type="checkbox"]');
    const dateInput = app.element.querySelector('input[type="date"]');
    const radios = [...app.element.querySelectorAll('input[type="radio"]')];
    const segments = [...app.element.querySelectorAll('[role="radio"]')];
    const flashcard = app.element.querySelector('.whale-flashcard');
    const pressable = app.element.querySelector('.whale-pressable');
    const iconBtn = app.element.querySelector('button[aria-label="Increment"]');
    const bumpBtn = findButton(app.element, 'Bump');
    const resetBtn = findButton(app.element, 'Reset all');
    const startBtn = findButton(app.element, 'Start');
    const timerResetBtn = findButton(app.element, 'Reset');

    for (const el of [nameInput, noteArea, select, slider, checkbox, dateInput, ...radios, ...segments, flashcard, iconBtn, bumpBtn, resetBtn, startBtn, timerResetBtn]) {
      assert.equal(el.disabled, false, `local control ${el.tagName} ${el.textContent || el.getAttribute('aria-label')} should be enabled while streaming`);
    }
    assert.equal(pressable.getAttribute('aria-disabled'), 'false');

    // All host-submitting / external actions must remain disabled while streaming
    const hostLabels = ['Plain submit', 'Ask assistant', 'Open docs', 'Copy value', 'Mixed action'];
    for (const label of hostLabels) {
      const btn = findButton(app.element, label);
      assert.ok(btn, `host button "${label}" exists`);
      assert.equal(btn.disabled, true, `host button "${label}" must stay disabled while streaming`);
      await click(btn);
    }
    assert.equal(app.actions.length, 0, 'host actions must never fire while streaming');

    // Operate local controls during streaming
    await typeInput(nameInput, 'Alice');
    await typeInput(noteArea, 'Updated notes');
    await selectOption(select, 'deep');
    await click(checkbox);
    await typeInput(dateInput, '2026-05-20');
    await click(flashcard);
    await click(pressable);
    await click(iconBtn);
    await click(bumpBtn);

    assert.equal(app.store.get('$name'), 'Alice');
    assert.equal(app.store.get('$note'), 'Updated notes');
    assert.equal(app.store.get('$mode'), 'deep');
    assert.equal(app.store.get('$ok'), true);
    assert.equal(app.store.get('$day'), '2026-05-20');
    assert.equal(app.store.get('$level'), 8);
    assert.equal(app.store.get('$count'), 3);
    assert.match(flashcard.textContent, /Back A/);
    assert.match(app.element.textContent, /Count=3/);

    // Subsequent streaming parser update changes declared defaults and appends content
    const chunk2 = chunk1
      .replace('$name = "initial"', '$name = "streamed-default"')
      .replace('$count = 1', '$count = 5')
      .replace('Text("Count=" + $count)', 'Text("Count=" + $count), Text("Tail arrived")');
    await app.update({ response: chunk2, isStreaming: true });

    // User edits & flipped flashcard survive streaming parser updates
    assert.equal(app.store.get('$name'), 'Alice');
    assert.equal(app.store.get('$count'), 3);
    assert.equal(app.element.querySelector('input[aria-label="Name"]').value, 'Alice');
    assert.match(app.element.querySelector('.whale-flashcard').textContent, /Back A/);
    assert.match(app.element.textContent, /Tail arrived/);

    // Compound local Action([@Set, @Reset]) works during streaming and marks @Reset pristine
    await click(findButton(app.element, 'Reset all'));
    assert.equal(app.store.get('$name'), 'cleared');
    assert.equal(app.store.get('$count'), 5);

    // Since $count was @Reset (pristine), a newer streaming default updates $count while keeping $name = "cleared"
    const chunk3 = chunk2.replace('$count = 5', '$count = 10');
    await app.update({ response: chunk3, isStreaming: false });
    assert.equal(app.store.get('$count'), 10);
    assert.equal(app.store.get('$name'), 'cleared');

    // Host buttons become enabled once streaming settles
    for (const label of hostLabels) {
      assert.equal(findButton(app.element, label).disabled, false, `host button "${label}" enables after streaming`);
    }
    await click(findButton(app.element, 'Ask assistant'));
    assert.equal(app.actions.length, 1);
    assert.equal(app.actions[0].humanFriendlyMessage, 'Submit form');
  } finally {
    await app.close();
  }
});

test('plain createStore preserves user streaming edits when new state declarations arrive even with initialState', async () => {
  const plainStore = ui.createStore();
  const app = await mountRenderer('root = Col([Input($a, "A"), Text($a)])\n$a = "one"', {
    store: plainStore,
    initialState: { $a: 'hydrated' },
    isStreaming: true,
  });
  try {
    assert.equal(plainStore.get('$a'), 'hydrated');
    await typeInput(app.element.querySelector('input[aria-label="A"]'), 'edited-during-stream');
    assert.equal(plainStore.get('$a'), 'edited-during-stream');
    await app.update({
      response: 'root = Col([Input($a, "A"), Input($b, "B")])\n$a = "one"\n$b = "two"',
      isStreaming: true,
    });
    assert.equal(plainStore.get('$a'), 'edited-during-stream');
    assert.equal(plainStore.get('$b'), 'two');
  } finally {
    await app.close();
  }
});

// ─── Upgrade 2: Streaming-time asset prefetch & SearchImage debounce ───

test('heavy streaming placeholders prefetch exact lazy engines (echarts-core, echarts-full, mermaid, three, maplibre) without mounting or faulting on rejection', async () => {
  const loads = [];
  ui.setGenuiAssetLoader(async name => {
    loads.push(name);
    if (name === 'three') throw new Error('simulated offline three');
    return {};
  });
  const source = [
    'root = Col([',
    '  EChart({ chart: "bar", height: 340, data: [{ label: "A", value: 1 }] }),',
    '  EChart({ preset: "radar", height: 410, data: [{ label: "X", value: 3 }] }),',
    '  Mermaid({ code: "graph TD; A-->B" }),',
    '  Scene3D({ height: 290, meshes: [{ shape: "box" }] }),',
    '  Plot({ series: [{ expr: "sin(x)" }] }),',
    '  Diagram({ kind: "flowchart", nodes: [{ id: "a", label: "Start" }] })',
    '])',
  ].join('\n');
  const app = await mountRenderer(source, { isStreaming: true });
  try {
    const placeholders = [...app.element.querySelectorAll('.whale-streaming-placeholder')];
    assert.equal(placeholders.length, 6);
    assert.equal(placeholders[0].dataset.whaleStreamingKind, 'echart');
    assert.equal(placeholders[0].style.minHeight, '340px');
    assert.equal(placeholders[1].style.minHeight, '410px');
    assert.equal(placeholders[2].dataset.whaleStreamingKind, 'mermaid');
    assert.equal(placeholders[2].style.minHeight, '200px');
    assert.equal(placeholders[3].dataset.whaleStreamingKind, 'scene3d');
    assert.equal(placeholders[3].style.minHeight, '290px');
    assert.equal(placeholders[4].dataset.whaleStreamingKind, 'plot');
    assert.equal(placeholders[4].style.minHeight, '220px');
    assert.equal(placeholders[5].dataset.whaleStreamingKind, 'diagram');
    assert.equal(placeholders[5].style.minHeight, '240px');

    assert.ok(loads.includes('echarts-core'), 'core preset prefetches echarts-core');
    assert.ok(loads.includes('echarts-full'), 'radar preset prefetches echarts-full');
    assert.ok(loads.includes('mermaid'), 'Mermaid prefetches mermaid');
    assert.ok(loads.includes('three'), 'Scene3D prefetches three (rejection swallowed)');
  } finally {
    await app.close();
  }
});

test('MapGate pre-warms /api/street-route once streaming markers stabilize and reuses route on settlement', async () => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  const maps = [];
  ui.setGenuiAssetLoader(async () => ({
    mountMap(_container, node, selected, options) {
      const entry = { node, selected, destroyed: false };
      maps.push(entry);
      options.onReady();
      return {
        update(next) { entry.node = next; },
        setStyle() {},
        select() {},
        reset() {},
        zoom() {},
        resize() {},
        destroy() { entry.destroyed = true; },
      };
    },
  }));
  globalThis.fetch = async (url, init) => {
    requests.push({ url, signal: init.signal });
    return { ok: true, json: async () => ({ points: [[31.2, 121.4], [31.3, 121.5]] }) };
  };
  const source = 'root = Col([Map([MapMarker("A", 31.2, 121.4), MapMarker("B", 31.3, 121.5)], true, null, 360)])';
  const app = await mountRenderer(source, { isStreaming: true });
  try {
    assert.equal(requests.length, 0, 'does not fetch route immediately');
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 460)); });
    assert.equal(requests.length, 1, 'pre-warms route after markers stabilize');
    assert.ok(requests[0].url.includes('/api/street-route'));
    assert.equal(maps.length, 0, 'map canvas still gated while streaming');

    await app.update({ isStreaming: false });
    assert.equal(maps.length, 1, 'map mounts after settlement');
    assert.equal(requests.length, 1, 'reuses pre-warmed route without duplicate fetch');
    assert.deepEqual(maps[0].node.routes?.[0]?.coordinates, [[121.4, 31.2], [121.5, 31.3]]);
  } finally {
    await app.close();
    globalThis.fetch = originalFetch;
  }
});

test('SearchImage debounces /api/image-search while streaming and avoids redundant fetches on settlement', async () => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, init) => {
    requests.push({ url, signal: init.signal });
    return { ok: true, json: async () => ({ images: ['https://images.test/kyoto.jpg'] }) };
  };
  const app = await mountRenderer('root = Col([SearchImage("K")])', { isStreaming: true });
  try {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 60)); });
    await app.update({ response: 'root = Col([SearchImage("Kyo")])', isStreaming: true });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 60)); });
    await app.update({ response: 'root = Col([SearchImage("Kyoto temple")])', isStreaming: true });
    assert.equal(requests.length, 0, 'rapid streaming prefixes do not spam /api/image-search');

    // Wait past debounce while still streaming
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 410)); });
    assert.equal(requests.length, 1, 'fires once after query stabilizes');
    assert.ok(requests[0].url.includes('Kyoto%20temple'));
    assert.equal(app.element.querySelector('img')?.src, 'https://images.test/kyoto.jpg');

    // Settling with the same query does not abort or duplicate the fetch
    await app.update({ response: 'root = Col([SearchImage("Kyoto temple")])', isStreaming: false });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].signal.aborted, false);
  } finally {
    await app.close();
    globalThis.fetch = originalFetch;
  }
});

// ─── Upgrade 3: Localized placeholder labels & smooth height reporting ───

test('streaming placeholders localize status labels in zh-CN and en', async () => {
  const prevLang = document.documentElement.lang;
  const source = 'root = Col([Map([MapMarker("X", 35, 139)]), EChart({ chart: "bar", data: [{ label: "A", value: 1 }] }), Plot({ series: [{ expr: "x" }] })])';
  try {
    document.documentElement.lang = 'en';
    const enApp = await mountRenderer(source, { isStreaming: true });
    try {
      const labels = [...enApp.element.querySelectorAll('.whale-streaming-placeholder-label')].map(el => el.textContent);
      assert.deepEqual(labels, ['Preparing map…', 'Preparing chart…', 'Preparing plot…']);
    } finally {
      await enApp.close();
    }

    document.documentElement.lang = 'zh-CN';
    const zhApp = await mountRenderer(source, { isStreaming: true });
    try {
      const labels = [...zhApp.element.querySelectorAll('.whale-streaming-placeholder-label')].map(el => el.textContent);
      assert.deepEqual(labels, ['正在准备地图…', '正在准备图表…', '正在准备函数图像…']);
    } finally {
      await zhApp.close();
    }
  } finally {
    document.documentElement.lang = prevLang;
  }
});

test('Viewer height reporting grows responsively while suppressing shrink-jitter during streaming and settles cleanly', async () => {
  const app = await mountViewer();
  try {
    const main = app.element.querySelector('main.whale-viewer-root');
    assert.ok(main);
    let simulatedHeight = 160;
    main.getBoundingClientRect = () => ({ width: 480, height: simulatedHeight, top: 0, left: 0, right: 480, bottom: simulatedHeight });
    const triggerMeasure = async () => {
      for (const cb of [...resizeCallbacks]) cb();
      await act(async () => { await new Promise(resolve => setImmediate(resolve)); });
    };

    await app.render('root = Col([Text("Step 1")])', { streaming: true });
    await triggerMeasure();
    assert.equal(app.heights().at(-1), 160);

    // Grow during streaming -> reported immediately
    simulatedHeight = 280;
    await triggerMeasure();
    assert.equal(app.heights().at(-1), 280);

    // Transient dip during streaming -> suppressed (no shrink-jitter)
    const countBeforeDip = app.heights().length;
    simulatedHeight = 210;
    await triggerMeasure();
    assert.equal(app.heights().length, countBeforeDip, 'shrink dip suppressed during active streaming');
    assert.equal(app.heights().at(-1), 280);

    // Settle -> reports true settled height cleanly
    await app.render('root = Col([Text("Step 1")])', { streaming: false });
    await triggerMeasure();
    assert.equal(app.heights().at(-1), 210, 'exact height reported once settled');

    // After settlement, interactive shrink is allowed
    simulatedHeight = 140;
    await triggerMeasure();
    assert.equal(app.heights().at(-1), 140);
  } finally {
    await app.close();
  }
});

// ─── Upgrade 4: Collapsed diagnostics & restrained graceful fallback ───

test('Viewer collapses diagnostics by default with inline count and renders graceful fallback card when completed fence fails', async () => {
  const app = await mountViewer();
  try {
    // While streaming broken JSON, do not flash fallback card or diagnostics prematurely
    await app.render('{ "type": "unknown", broken', { streaming: true, locale: 'en' });
    assert.equal(app.element.querySelector('.whale-viewer-fallback'), null);
    assert.equal(app.element.querySelector('.whale-viewer-diagnostics'), null);

    // Once completed and failed to compile -> clean fallback card + collapsed diagnostics with count
    await app.render('{ "type": "unknown", broken', { streaming: false, locale: 'en' });
    const fallback = app.element.querySelector('.whale-viewer-fallback');
    assert.ok(fallback, 'completed failed JSON fence renders restrained fallback card');
    assert.match(fallback.querySelector('.whale-viewer-fallback-title').textContent, /Unable to display/);
    assert.match(fallback.querySelector('.whale-viewer-fallback-excerpt').textContent, /"type": "unknown"/);

    const details = app.element.querySelector('details.whale-viewer-diagnostics');
    assert.ok(details, 'diagnostics container exists');
    assert.equal(details.hasAttribute('open'), false, 'diagnostics stay collapsed by default');
    const count = details.querySelector('.whale-viewer-diagnostics-count');
    assert.ok(count && Number(count.textContent) >= 1, 'inline diagnostic count is shown');

    // Broken DSL fence with no valid root -> Chinese localized fallback & collapsed diagnostics
    await app.render('{{{ invalid dsl without root', { streaming: false, locale: 'zh' });
    const zhFallback = app.element.querySelector('.whale-viewer-fallback');
    assert.ok(zhFallback, 'completed broken DSL renders fallback card');
    assert.match(zhFallback.querySelector('.whale-viewer-fallback-title').textContent, /无法完整显示/);
    assert.match(zhFallback.querySelector('.whale-viewer-fallback-excerpt').textContent, /invalid dsl/);
    const zhDetails = app.element.querySelector('details.whale-viewer-diagnostics');
    assert.ok(zhDetails);
    assert.equal(zhDetails.hasAttribute('open'), false);
    assert.match(zhDetails.querySelector('summary').textContent, /界面诊断/);

    // Valid source clears fallback and diagnostics cleanly
    await app.render('root = Col([Text("All good")])', { streaming: false, locale: 'en' });
    assert.equal(app.element.querySelector('.whale-viewer-fallback'), null);
    assert.equal(app.element.querySelector('.whale-viewer-diagnostics'), null);
  } finally {
    await app.close();
  }
});
