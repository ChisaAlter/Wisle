import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';

const base = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(import.meta.url);
const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://viewer.test/', pretendToBeVisual: true });
for (const key of ['window','document','HTMLElement','HTMLInputElement','Element','Node','Event','MouseEvent','MessageEvent','MutationObserver','DOMException']) Object.defineProperty(globalThis, key, { value: dom.window[key], configurable: true, writable: true });
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true });
globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.requestAnimationFrame = callback => setImmediate(() => callback(performance.now()));
globalThis.cancelAnimationFrame = clearImmediate;
globalThis.ResizeObserver = class { observe() {} disconnect() {} };
window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
window.fetch = globalThis.fetch;
const React = require('react');
const { act } = React;
const { createRoot } = require('react-dom/client');

// Exercise the actual Viewer body; only the automatic root creation is replaced so tests own teardown.
const viewerPath = path.join(base, 'viewer/index.tsx');
const css = { name: 'integration-viewer-css', setup(builder) {
  builder.onResolve({ filter: /\.css$/ }, args => ({ path: path.resolve(args.resolveDir, args.path), namespace: 'viewer-css' }));
  builder.onLoad({ filter: /.*/, namespace: 'viewer-css' }, () => ({ loader: 'js', contents: 'export default new Proxy({}, {get:(_,name)=>String(name)});' }));
  builder.onLoad({ filter: /[\\/]viewer[\\/]index\.tsx$/ }, async args => {
    const source = await readFile(args.path, 'utf8');
    const bootstrap = "createRoot(document.getElementById('root')!).render(<Viewer />);";
    assert.ok(source.includes(bootstrap), 'Viewer bootstrap is recognizable');
    return { contents: source.replace(bootstrap, "export { Viewer }; export { useGenuiMapConfig } from '../genui/client/map-config.ts';"), loader: 'tsx', resolveDir: path.dirname(args.path) };
  });
} };
const bundled = await build({ entryPoints: [viewerPath], bundle: true, write: false, format: 'cjs', platform: 'node', jsx: 'automatic', packages: 'external', tsconfigRaw: {},
  alias: { '@whale-ui/react': path.join(base, 'react/index.ts'), '@whale-ui/language': path.join(base, 'language/index.ts') }, plugins: [css], logLevel: 'silent' });
const loaded = { exports: {} };
new Function('require', 'module', 'exports', bundled.outputFiles[0].text)(require, loaded, loaded.exports);
const { Viewer, useGenuiMapConfig } = loaded.exports;
let nextInstance = 0;
const baseTheme = { appearance: 'light', variables: {} };
const h = React.createElement;
after(() => dom.window.close());

async function mount() {
  const events = [], uncaught = [];
  const instanceId = `viewer-test-${++nextInstance}`;
  const parent = { postMessage: value => events.push(value) };
  Object.defineProperty(window, 'parent', { value: parent, configurable: true });
  window.name = `whale-ui:${instanceId}`;
  const element = document.createElement('div'); document.body.append(element);
  const root = createRoot(element, { onUncaughtError: error => uncaught.push(error) });
  await act(async () => root.render(h(Viewer)));
  const envelope = { channel: 'whale-ui', version: 2, instanceId };
  let current = { type: 'render', program: '', language: 'whale-ui', streaming: false, state: {}, theme: baseTheme, locale: 'en' };
  const dispatch = data => window.dispatchEvent(new window.MessageEvent('message', { source: parent, origin: 'https://host.test', data: { ...envelope, ...data } }));
  return { events, element, uncaught,
    diagnostics: () => events.filter(event => event.type === 'diagnostics'),
    async render(program, extra = {}) { current = { ...current, program, ...extra }; await act(async () => dispatch(current)); },
    async context(payload) { await act(async () => dispatch({ type: 'context', ...payload })); },
    async statePatch(patch) { await act(async () => dispatch({ type: 'state-patch', patch })); },
    async respond(request, result) { await act(async () => dispatch({ type: 'action-response', requestId: request.requestId, result })); },
    async resourceError(request, error) { await act(async () => dispatch({ type: 'bundle-response', requestId: request.requestId, name: request.name, error })); },
    async close() { await act(async () => root.unmount()); element.remove(); },
  };
}
async function click(element) { assert.ok(element); await act(async () => element.click()); }
const good = 'root = Col([Text("valid")])';

test('actual Viewer never labels a new broken source complete using the previous parse', async () => {
  const app = await mount();
  try {
    await app.render(good);
    assert.equal(app.diagnostics().at(-1).complete, true);
    const bad = 'root = Col([Text("unterminated';
    app.events.length = 0;
    await app.render(bad);
    const receipts = app.diagnostics();
    assert.ok(receipts.length > 0);
    assert.ok(receipts.every(event => event.program === bad && event.complete === false));
    assert.ok(receipts.at(-1).diagnostics.some(error => error.code === 'incomplete-input'));
    await app.render('root = Col([Text("repaired")])');
    assert.equal(app.diagnostics().at(-1).complete, true);
    assert.deepEqual(app.diagnostics().at(-1).diagnostics, []);
  } finally { await app.close(); }
});

test('actual Viewer reports changing content titles and clears the heading on source replacement', async () => {
  const app = await mount();
  const title = () => app.events.findLast(event => event.type === 'title')?.title;
  try {
    await app.render('root = Col([Title("First page"),Button("Rename",@Set($heading,"Other page")),Title($heading)])\n$heading = "Other heading"');
    await act(async () => { await new Promise(resolve => setImmediate(resolve)); });
    assert.equal(title(), 'First page');
    await app.render('root = Col([Title($heading),Button("Rename",@Set($heading,"Other page"))])\n$heading = "First page"');
    await act(async () => { await new Promise(resolve => setImmediate(resolve)); });
    assert.equal(title(), 'First page');
    await click(app.element.querySelector('button'));
    await act(async () => { await new Promise(resolve => setImmediate(resolve)); });
    assert.equal(title(), 'Other page');
    await app.render(good);
    await act(async () => { await new Promise(resolve => setImmediate(resolve)); });
    assert.equal(title(), '');
  } finally { await app.close(); }
});

test('transparent host surfaces keep neutral primary actions distinct from business accents across themes', async () => {
  const app = await mount();
  try {
    const program = 'root = Col([Input($count,"Count","number"),Button("Add",@Set($count,$count+1))])\n$count = 2';
    for (const [appearance, accent, foreground] of [['light','#101116','#ffffff'], ['dark','#f1f2f4','#101116']]) {
      await app.render(program, { theme: { appearance, variables: { '--dsw-alias-bg-base': 'transparent', '--dsw-alias-brand-primary': accent, '--dsw-alias-state-business-primary': '#4176e6', '--dsw-alias-label-primary-foreground': foreground } } });
      assert.equal(document.documentElement.style.getPropertyValue('--whale-on-accent'), foreground);
      assert.equal(document.documentElement.style.getPropertyValue('--whale-accent'), '#4176e6');
      assert.equal(document.documentElement.style.getPropertyValue('--whale-button'), accent);
      assert.equal(document.body.style.getPropertyValue('--whale-button'), accent);
      assert.equal(document.documentElement.style.getPropertyValue('--whale-bg'), 'transparent');
    }
    await click(app.element.querySelector('button'));
    assert.equal(app.element.querySelector('input').value, '3');
    await app.render(program, { theme: baseTheme });
    assert.equal(document.documentElement.style.getPropertyValue('--whale-on-accent'), '');
    assert.equal(app.element.querySelector('input').value, '3');
  } finally { await app.close(); }
});

test('actual Viewer reports unsupported business operations even when their results are unused', async () => {
  const app = await mount();
  try {
    for (const declaration of ['q = Query("some_tool")', 'm = Mutation("some_tool")']) {
      await app.render(`${good}\n${declaration}`);
      assert.equal(app.diagnostics().at(-1).complete, false);
      assert.ok(app.diagnostics().at(-1).diagnostics.some(error => error.code === 'unsupported-business-provider'));
      assert.match(app.element.querySelector('.whale-viewer-diagnostics').textContent, /no business-tool provider/);
    }
    assert.equal(app.events.filter(event => event.type === 'action').length, 0);
    await app.render(good);
    assert.equal(app.diagnostics().at(-1).complete, true);
    assert.deepEqual(app.diagnostics().at(-1).diagnostics, []);
  } finally { await app.close(); }
});

test('actual Viewer updates fallback and diagnostic copy when the host locale changes', async () => {
  const app = await mount();
  try {
    const source = `${good}\nvalue = Query("some_tool")`;
    await app.render(source, { locale: 'en' });
    assert.match(app.element.querySelector('.whale-viewer-diagnostics').textContent, /no business-tool provider/);
    await app.context({ locale: 'zh' });
    assert.match(app.element.querySelector('.whale-viewer-diagnostics').textContent, /不支持直接调用业务工具/);
    assert.match(app.element.querySelector('.whale-viewer-diagnostics-count').getAttribute('aria-label'), /项诊断/);
    await app.context({ locale: 'en' });
    assert.match(app.element.querySelector('.whale-viewer-diagnostics').textContent, /no business-tool provider/);
    assert.match(app.element.querySelector('.whale-viewer-diagnostics-count').getAttribute('aria-label'), /diagnostics/);
  } finally { await app.close(); }
});

test('valid streaming source receives complete success on settlement without changing text', async () => {
  const app = await mount();
  try {
    await app.render(good, { streaming: true });
    assert.equal(app.diagnostics().at(-1).complete, false);
    await app.render(good, { streaming: false });
    assert.equal(app.diagnostics().at(-1).complete, true);
  } finally { await app.close(); }
});

test('equivalent raw historical JSON retains current compiled diagnostics and component identity', async () => {
  const app = await mount();
  try {
    const spec = { items: [{ type: 'input', id: 'note', label: 'Note', value: 'draft' }] };
    await app.render(JSON.stringify(spec), { language: 'whale-ui' });
    assert.equal(app.diagnostics().at(-1).complete, true);
    const input = app.element.querySelector('input');
    assert.ok(input);
    const pretty = JSON.stringify(spec, null, 2);
    await app.render(pretty);
    assert.equal(app.element.querySelector('input'), input);
    assert.equal(app.diagnostics().at(-1).program, pretty);
    assert.equal(app.diagnostics().at(-1).complete, true);
  } finally { await app.close(); }
});

test('invalid saved state stays visible as a state diagnostic and is never replaced by an empty snapshot', async () => {
  const app = await mount();
  try {
    await app.render(good, { state: { format: 'whale-ui-state', version: 999, values: {} } });
    assert.deepEqual(app.uncaught, []);
    assert.equal(app.diagnostics().at(-1).complete, false);
    assert.ok(app.diagnostics().at(-1).diagnostics.some(error => error.phase === 'state' && error.code === 'invalid-state'));
    assert.match(app.element.textContent, /Unsupported Whale UI interaction state/);
    assert.equal(app.events.filter(event => event.type === 'state').length, 0);
  } finally { await app.close(); }
});

test('an old link failure arriving after source replacement cannot poison the new source', async () => {
  const app = await mount();
  try {
    await app.render('root = Col([Link("Old link","https://example.com")])');
    await click(app.element.querySelector('a'));
    const request = app.events.findLast(event => event.type === 'action');
    await app.render(good);
    assert.equal(app.diagnostics().at(-1).complete, true);
    await app.respond(request, { ok: false, error: 'old host link rejected' });
    assert.equal(app.diagnostics().at(-1).complete, true);
    assert.deepEqual(app.diagnostics().at(-1).diagnostics, []);
  } finally { await app.close(); }
});

test('rejected EChart bundle marks Viewer incomplete and a valid source recovers without losing input state', async () => {
  const app = await mount();
  try {
    const source = 'root = Col([Input($n,"Amount","number"),chart])\nchart = EChart({chart:"bar",data:[{label:"A",value:1}]})\n$n = 1';
    await app.render(source);
    const input = app.element.querySelector('input[type="number"]');
    assert.ok(input);
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(input, '7');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const request = app.events.findLast(event => event.type === 'bundle' && event.name === 'echarts-core.js');
    assert.ok(request, 'actual EChart requests the host engine bundle');
    await app.resourceError(request, 'integration chart engine is unavailable');
    assert.equal(app.diagnostics().at(-1).complete, false);
    assert.ok(app.diagnostics().at(-1).diagnostics.some(error => error.phase === 'render'));
    assert.ok(app.element.querySelector('.whale-viewer-diagnostics'), 'async failure is visible in Viewer diagnostics');
    assert.equal(app.element.querySelector('input[type="number"]'), input, 'render diagnostics provider preserves mounted inputs');
    assert.equal(input.value, '7');
    assert.equal(app.events.findLast(event => event.type === 'state').state.values.$n, 7);
    await app.render('root = Col([Input($n,"Amount","number"),Text("recovered")])\n$n = 2');
    assert.equal(app.diagnostics().at(-1).complete, true);
    assert.deepEqual(app.diagnostics().at(-1).diagnostics, []);
    assert.equal(app.element.querySelector('input[type="number"]'), input);
    assert.equal(input.value, '7');
  } finally { await app.close(); }
});

test('link failure follows source identity and pending actions ignore theme and locale changes', async () => {
  const app = await mount();
  try {
    const source = 'root = Col([Link("Open","https://example.com")])';
    await app.render(source);
    await click(app.element.querySelector('a'));
    const request = app.events.findLast(event => event.type === 'action');
    await app.respond(request, { ok: false, error: 'host link rejected' });
    assert.ok(app.diagnostics().at(-1).diagnostics.some(error => error.message.includes('host link rejected')));
    await app.render(good);
    assert.equal(app.diagnostics().at(-1).complete, true);
    assert.deepEqual(app.diagnostics().at(-1).diagnostics, []);
    const plan = 'root = Col([Button("Copy",Action([@CopyToClipboard("a"),@ToAssistant("still current")]))])';
    await app.render(plan);
    await click(app.element.querySelector('button'));
    const copy = app.events.findLast(event => event.type === 'action');
    assert.equal(copy.action, 'clipboard');
    await app.render(plan, { theme: { appearance: 'dark', variables: {} }, locale: 'zh' });
    await app.respond(copy, { ok: true });
    const assistant = app.events.findLast(event => event.type === 'action');
    assert.equal(assistant.action, 'assistant');
    assert.equal(assistant.message, 'still current');
    await app.respond(assistant, { ok: true });
  } finally { await app.close(); }
});

test('Viewer switches genui Carto raster basemap config between light and dark themes', async () => {
  let observedConfig;
  function MapConfigProbe() {
    observedConfig = useGenuiMapConfig();
    return null;
  }
  const app = await mount();
  const probeEl = document.createElement('div');
  document.body.append(probeEl);
  const probeRoot = createRoot(probeEl);
  try {
    await act(async () => probeRoot.render(h(MapConfigProbe)));
    await app.render(good, { theme: { appearance: 'light', variables: {} } });
    const lightConfig = observedConfig;
    assert.deepEqual(lightConfig?.style?.sources?.carto?.tiles, ['https://basemaps.cartocdn.com/light_all/{z}/{x}/{y}.png']);

    await app.render(good, { theme: { appearance: 'dark', variables: {} } });
    const darkConfig = observedConfig;
    assert.deepEqual(darkConfig?.style?.sources?.carto?.tiles, ['https://basemaps.cartocdn.com/dark_all/{z}/{x}/{y}.png']);
    assert.equal(document.documentElement.dataset.theme, 'dark');
    assert.equal(document.body.hasAttribute('data-ds-dark-theme'), true);

    // Changing locale without changing appearance keeps the cached dark config reference.
    await app.render(good, { theme: { appearance: 'dark', variables: {} }, locale: 'zh' });
    assert.equal(observedConfig, darkConfig);

    // Switching back to light restores the cached light config reference.
    await app.render(good, { theme: { appearance: 'light', variables: {} }, locale: 'en' });
    assert.equal(observedConfig, lightConfig);
  } finally {
    await act(async () => probeRoot.unmount());
    probeEl.remove();
    await app.close();
  }
});

test('context incremental message updates theme, locale, density, and offline without recompiling or losing input state', async () => {
  const app = await mount();
  try {
    const program = 'root = Col([Input($count,"Count","number"),Button("Add",@Set($count,$count+1))])\n$count = 2';
    await app.render(program);
    const input = app.element.querySelector('input[type="number"]');
    assert.ok(input);
    await click(app.element.querySelector('button'));
    assert.equal(input.value, '3');

    const beforeDiagnostics = app.diagnostics().length;
    await app.context({
      theme: { appearance: 'dark', variables: { '--dsw-alias-brand-primary': '#f1f2f4' } },
      locale: 'zh',
      density: 'coarse',
      capabilities: { actions: ['clipboard', 'download'], resources: [], offline: true },
    });

    assert.equal(app.element.querySelector('input[type="number"]'), input, 'input node stays mounted across context update');
    assert.equal(input.value, '3');
    assert.equal(document.documentElement.dataset.theme, 'dark');
    assert.equal(document.documentElement.lang, 'zh-CN');
    assert.equal(document.documentElement.hasAttribute('data-density-coarse'), true);
    assert.equal(document.documentElement.hasAttribute('data-offline'), true);
    assert.equal(app.diagnostics().length, beforeDiagnostics, 'context update does not emit a redundant diagnostics cycle');
  } finally { await app.close(); }
});

test('state-patch updates mutable $variables in place, preserves other dirty state, and rejects invalid non-$ keys', async () => {
  const app = await mount();
  try {
    const program = 'root = Col([Input($budget,"Budget","number"),Input($note,"Note","text"),Text("Total: " + $budget)])\n$budget = 100\n$note = "initial"';
    await app.render(program);
    const noteInput = app.element.querySelector('input[type="text"]');
    assert.ok(noteInput);
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(noteInput, 'user-edit');
      noteInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    assert.equal(noteInput.value, 'user-edit');

    await app.statePatch({ $budget: 5000 });
    assert.match(app.element.textContent, /Total: 5000/);
    assert.equal(app.element.querySelector('input[type="text"]'), noteInput);
    assert.equal(noteInput.value, 'user-edit');
    const lastState = app.events.findLast(event => event.type === 'state');
    assert.equal(lastState?.state?.values?.$budget, 5000);
    assert.equal(lastState?.state?.values?.$note, 'user-edit');

    // Non-$ keys and empty patches are rejected at the protocol boundary without altering state.
    const stateCount = app.events.filter(event => event.type === 'state').length;
    await app.statePatch({ budget: 9999 });
    await app.statePatch({});
    assert.equal(app.events.filter(event => event.type === 'state').length, stateCount);
    assert.match(app.element.textContent, /Total: 5000/);
  } finally { await app.close(); }
});

test('capabilities gate disallowed actions and offline host resources before posting to host', async () => {
  const app = await mount();
  try {
    await app.render('root = Col([Link("External","https://example.com")])', {
      capabilities: { actions: ['clipboard', 'download'], resources: [], offline: true },
    });
    const actionsBefore = app.events.filter(event => event.type === 'action').length;
    await click(app.element.querySelector('a'));
    await act(async () => { await new Promise(resolve => setImmediate(resolve)); });
    assert.equal(app.events.filter(event => event.type === 'action').length, actionsBefore, 'disallowed open-url never posts an action');
    assert.ok(app.diagnostics().at(-1).diagnostics.some(error => /Action "open-url" is not supported/.test(error.message)));

    const resourcesBefore = app.events.filter(event => event.type === 'resource').length;
    const response = await window.fetch('/api/wiki?title=Shanghai');
    assert.equal(response.status, 503);
    assert.equal(app.events.filter(event => event.type === 'resource').length, resourcesBefore, 'offline resource fetch fails locally');
  } finally { await app.close(); }
});

test('heavy visualization nodes render streaming placeholder until settled', async () => {
  const app = await mount();
  try {
    const program = 'root = Col([Title("Chart"),EChart({chart:"bar",height:360,data:[{label:"A",value:1}]})])';
    await app.render(program, { streaming: true });
    const placeholder = app.element.querySelector('.whale-streaming-placeholder');
    assert.ok(placeholder, 'streaming EChart shows placeholder skeleton');
    assert.equal(placeholder.getAttribute('aria-busy'), 'true');
    assert.equal(placeholder.style.minHeight, '360px');
    assert.equal(app.element.querySelector('[data-genui-echart]'), null, 'streaming placeholder keeps EChart canvas unmounted');
    assert.equal(app.events.filter(event => event.type === 'bundle' && event.name === 'echarts-core.js').length, 1, 'streaming placeholder proactively prefetches echarts-core bundle');

    await app.render(program, { streaming: false });
    assert.equal(app.element.querySelector('.whale-streaming-placeholder'), null, 'placeholder clears after settlement');
    assert.equal(app.events.filter(event => event.type === 'bundle' && event.name === 'echarts-core.js').length, 1, 'settled EChart reuses prefetched bundle without duplicate fetch');
  } finally { await app.close(); }
});

test('workspace file links require explicit open-file capability, toggle at runtime, work offline, and preserve form state on failure', async () => {
  const app = await mount();
  try {
    const program = JSON.stringify({
      items: [
        { type: 'input', id: 'note', label: 'Note', value: '' },
        { type: 'link', label: 'app.ts:42', href: 'src/app.ts#L42' },
        { type: 'link', label: 'README.md', href: 'README.md' },
      ],
    });
    // Without capabilities, DEFAULT_WHALE_CAPABILITIES excludes open-file -> plain non-focusable span.
    await app.render(program);
    assert.equal(app.element.querySelector('button[aria-label*="src/app.ts"]'), null);
    const plainSpan = app.element.querySelector('span[title="src/app.ts"]');
    assert.ok(plainSpan, 'renders plain span when open-file is omitted');
    assert.equal(plainSpan.getAttribute('tabindex'), null);

    // Fill an input to confirm runtime capability changes and failed opens never lose form state.
    const input = app.element.querySelector('input[type="text"]');
    assert.ok(input);
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(input, 'keep-me');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    assert.equal(input.value, 'keep-me');

    // Enabling open-file at runtime (even offline) promotes file links to buttons.
    await app.context({
      capabilities: { actions: ['assistant', 'clipboard', 'download', 'open-file'], resources: [], offline: true },
    });
    const fileBtn = app.element.querySelector('button[aria-label*="src/app.ts"]');
    const readmeBtn = app.element.querySelector('button[aria-label*="README.md"]');
    assert.ok(fileBtn, 'open-file capability renders file link as button');
    assert.ok(readmeBtn, 'file link without line renders as button');
    assert.equal(app.element.querySelector('input[type="text"]'), input);
    assert.equal(input.value, 'keep-me');

    await click(fileBtn);
    const openWithLine = app.events.findLast(event => event.type === 'action');
    assert.equal(openWithLine?.action, 'open-file');
    assert.equal(openWithLine?.path, 'src/app.ts');
    assert.equal(openWithLine?.line, 42);
    await app.respond(openWithLine, { ok: true });

    await click(readmeBtn);
    const openNoLine = app.events.findLast(event => event.type === 'action');
    assert.equal(openNoLine?.action, 'open-file');
    assert.equal(openNoLine?.path, 'README.md');
    assert.equal('line' in openNoLine, false);
    await app.respond(openNoLine, { ok: false, error: 'Outside workspace' });
    await act(async () => { await new Promise(resolve => setImmediate(resolve)); });
    assert.ok(app.diagnostics().at(-1).diagnostics.some(error => error.phase === 'action' && error.message.includes('Outside workspace')));
    assert.equal(app.element.querySelector('input[type="text"]'), input, 'failed open-file preserves card inputs');
    assert.equal(input.value, 'keep-me');

    // Removing open-file at runtime reverts buttons back to plain spans.
    await app.context({
      capabilities: { actions: ['assistant', 'clipboard', 'download'], resources: [], offline: false },
    });
    assert.equal(app.element.querySelector('button[aria-label*="src/app.ts"]'), null);
    assert.ok(app.element.querySelector('span[title="src/app.ts"]'));
    assert.equal(input.value, 'keep-me');
  } finally { await app.close(); }
});
