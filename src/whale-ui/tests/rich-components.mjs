import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { findAsymmetricSingleLinePadding } from '../../../scripts/lib/css-vertical-symmetry-guard.mjs';
import { findBareOutlineSuppressions } from '../../../scripts/lib/css-outline-guard.mjs';

const base = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const bundle = await build({
  stdin: {
    contents: `
      export * from './library';
      export * from './react';
      export { generateCompactWhaleGuide, generateWhaleGuide as generateFullGuide } from './runtime/guide.ts';
      export { parseSortableNumber, extractCellText, compareTableCells } from './components/table';
      export { formatStepperValue } from './components/stepper';
      export { hostPalette, resolvePalette, isDarkHost } from './genui/client/blocks/diagram/theme.ts';
      export { DiagramNode } from './genui/client/blocks/diagram/index.tsx';
      export { compileMathExpr, sampleExpr } from './genui/client/safe-math.ts';
      export { JsonTree } from './genui/client/standalone/primitive-adapter.tsx';
      export { jsonTreeLabels } from './genui/client/primitive-labels.ts';
      export { setLocale } from './genui/client/i18n/runtime.ts';
    `,
    sourcefile: 'rich-components-tests.ts',
    resolveDir: base,
    loader: 'ts',
  },
  write: false,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  jsx: 'automatic',
  packages: 'external',
  tsconfigRaw: { compilerOptions: { jsx: 'react-jsx' } },
  alias: { '@whale-ui/react': path.join(base, 'react/index.ts') },
  plugins: [{ name: 'ignore-css', setup(b) { b.onLoad({ filter: /\.css$/ }, () => ({ contents: 'export default {}', loader: 'js' })); } }],
  logLevel: 'silent',
});
const loaded = { exports: {} };
new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(require, loaded, loaded.exports);
const ui = loaded.exports;

const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'https://whale.test/',
  pretendToBeVisual: true,
});
for (const name of ['window', 'document', 'HTMLElement', 'Element', 'Node', 'Event', 'MouseEvent', 'KeyboardEvent', 'MutationObserver']) {
  Object.defineProperty(globalThis, name, { value: dom.window[name], configurable: true, writable: true });
}
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true });
globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const { createRoot } = await import('react-dom/client');
window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });

async function mounted(source, options = {}) {
  const element = document.createElement('div');
  document.body.append(element);
  const root = createRoot(element);
  const states = [];
  const errors = [];
  const actions = [];
  const props = {
    response: source,
    library: ui.library,
    onStateUpdate: state => states.push(structuredClone(state)),
    onError: error => errors.push(error),
    onAction: event => {
      actions.push(event);
      return options.onAction?.(event);
    },
    ...options,
  };
  await act(async () => root.render(React.createElement(ui.Renderer, props)));
  return {
    element,
    root,
    states,
    errors,
    actions,
    props,
    async change(next) {
      await act(async () => root.render(React.createElement(ui.Renderer, { ...props, ...next })));
    },
    async close() {
      await act(async () => root.unmount());
      element.remove();
    },
  };
}

const click = async target => {
  assert.ok(target, 'click target must exist');
  await act(async () => target.dispatchEvent(new MouseEvent('click', { bubbles: true })));
};

const keyDown = async (target, key) => {
  assert.ok(target, 'keydown target must exist');
  await act(async () => target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })));
};

async function typeInput(input, value) {
  const prototype = window.HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(prototype, 'value').set.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

test('Table and Stepper schemas, groups, and compact/full model guides stay consistent and within bounds', () => {
  assert.deepEqual(Object.keys(ui.library.components.Table.props.shape), ['columns', 'rows', 'sortable', 'searchable', 'pageSize']);
  assert.deepEqual(Object.keys(ui.library.components.Stepper.props.shape), ['value', 'min', 'max', 'step', 'label', 'unit']);

  const inputsGroup = ui.componentGroups.find(group => group.name === 'Inputs');
  const mediaGroup = ui.componentGroups.find(group => group.name === 'Media and data');
  assert.ok(inputsGroup?.components.includes('Stepper'));
  assert.ok(mediaGroup?.components.includes('Table'));

  const compact = ui.generateCompactWhaleGuide();
  assert.ok(compact.length <= 1500, `compact guide exceeded 1500 chars: ${compact.length}`);
  assert.match(compact, /\bStepper\b/);
  assert.match(compact, /\bTable\b/);

  const full = ui.generateFullGuide();
  assert.match(full, /Table\(columns: string\[\], rows: any\[\]\[\], sortable\?: boolean, searchable\?: boolean, pageSize\?: number\)/);
  assert.match(full, /Stepper\(value: \$binding<number>, min\?: number, max\?: number, step\?: number, label\?: string, unit\?: string\)/);
  assert.match(full, /Table\(columns, rows, true, true\)/);
});

test('Table helper parses numbers, currencies, percentages, accounting negatives, and ElementNodes cleanly', () => {
  assert.equal(ui.parseSortableNumber(42), 42);
  assert.equal(ui.parseSortableNumber('$1,250.50'), 1250.5);
  assert.equal(ui.parseSortableNumber('($42.00)'), -42);
  assert.equal(ui.parseSortableNumber('-$19.5'), -19.5);
  assert.equal(ui.parseSortableNumber('¥3,200'), 3200);
  assert.equal(ui.parseSortableNumber('45.5%'), 45.5);
  assert.equal(ui.parseSortableNumber('-12%'), -12);
  assert.equal(ui.parseSortableNumber('+8.25%'), 8.25);
  assert.equal(ui.parseSortableNumber('2026-04-01'), null);
  assert.equal(ui.parseSortableNumber('Plan 2'), null);
  assert.equal(ui.parseSortableNumber(''), null);

  const badgeNode = { type: 'element', typeName: 'Badge', props: { text: 'High' }, partial: false };
  assert.equal(ui.extractCellText(badgeNode), 'High');
  assert.ok(ui.compareTableCells('$99', '$1,200', 'asc') < 0);
  assert.ok(ui.compareTableCells('Plan 2', 'Plan 10', 'asc') < 0);
  assert.ok(ui.compareTableCells('', 'Alpha', 'asc') > 0, 'empty cells sort last in asc');
  assert.ok(ui.compareTableCells('', 'Alpha', 'desc') > 0, 'empty cells sort last in desc');
});

test('Table remains 100% backward compatible with positional Table(columns, rows)', async () => {
  const app = await mounted('root = Col([Table(["Name", "Score"], [["Beta", 10], ["Alpha", 20]])])');
  try {
    assert.equal(app.element.querySelector('.whale-table-toolbar'), null);
    assert.equal(app.element.querySelector('.whale-table-pager'), null);
    assert.equal(app.element.querySelector('.whale-table-sort'), null);
    const headers = [...app.element.querySelectorAll('th')];
    assert.equal(headers[0].getAttribute('aria-sort'), null);
    assert.equal(headers[1].style.textAlign, 'right');
    const firstCol = [...app.element.querySelectorAll('tbody tr td:first-child')].map(td => td.textContent);
    assert.deepEqual(firstCol, ['Beta', 'Alpha']);
    assert.deepEqual(app.errors.at(-1), []);
  } finally {
    await app.close();
  }
});

test('Table sortable cycles asc -> desc -> default with aria-sort, Lucide icons, numeric/ElementNode sorting, and state persistence', async () => {
  const source = 'root = Col([Table(["Plan", "Price", "Growth", "Tier"], [["Scale", "$129", "12.5%", Badge("Pro", "info")], ["Starter", "$19", "-4%", Badge("Basic", "neutral")], ["Team", "$49", "105%", Badge("Growth", "success")]], true)])';
  let app = await mounted(source);
  try {
    const headers = () => [...app.element.querySelectorAll('th')];
    const rowFirstCells = () => [...app.element.querySelectorAll('tbody tr td:first-child')].map(td => td.textContent);

    assert.equal(headers()[1].getAttribute('aria-sort'), 'none');
    assert.ok(headers()[1].querySelector('svg.lucide-arrow-up-down'));

    // Click Price -> ascending ($19, $49, $129)
    await click(headers()[1].querySelector('button.whale-table-sort'));
    assert.equal(headers()[1].getAttribute('aria-sort'), 'ascending');
    assert.equal(headers()[0].getAttribute('aria-sort'), 'none');
    assert.ok(headers()[1].querySelector('svg.lucide-arrow-up'));
    assert.deepEqual(rowFirstCells(), ['Starter', 'Team', 'Scale']);

    // Click Price again -> descending ($129, $49, $19)
    await click(headers()[1].querySelector('button.whale-table-sort'));
    assert.equal(headers()[1].getAttribute('aria-sort'), 'descending');
    assert.ok(headers()[1].querySelector('svg.lucide-arrow-down'));
    assert.deepEqual(rowFirstCells(), ['Scale', 'Team', 'Starter']);

    // Persists sort across unmount/remount hydration
    const snapshot = app.states.at(-1);
    await app.close();
    app = await mounted(source, { initialState: snapshot });
    assert.equal(headers()[1].getAttribute('aria-sort'), 'descending');
    assert.deepEqual(rowFirstCells(), ['Scale', 'Team', 'Starter']);

    // Third click -> default original order
    await click(headers()[1].querySelector('button.whale-table-sort'));
    assert.equal(headers()[1].getAttribute('aria-sort'), 'none');
    assert.deepEqual(rowFirstCells(), ['Scale', 'Starter', 'Team']);

    // Sort by percentage column (-4%, 12.5%, 105%)
    await click(headers()[2].querySelector('button.whale-table-sort'));
    assert.deepEqual(rowFirstCells(), ['Starter', 'Scale', 'Team']);

    // Sort by ElementNode Badge column (Basic, Growth, Pro)
    await click(headers()[3].querySelector('button.whale-table-sort'));
    assert.deepEqual(rowFirstCells(), ['Starter', 'Team', 'Scale']);
  } finally {
    await app.close();
  }
});

test('Table searchable filters primitives and ElementNodes locally in en and zh-CN, supports pagination, and works during streaming', async () => {
  const prevLang = document.documentElement.lang;
  const source = 'root = Col([Table(["City", "Temp", "Status"], [["Tokyo", 18, Badge("Clear", "success")], ["Kyoto", 16, Badge("Rain", "info")], ["Osaka", 20, Badge("Sunny", "success")], ["Sapporo", 7, Badge("Snow", "neutral")], ["Naha", 26, Badge("Warm", "warning")]], true, true, 2)])';
  let app;
  try {
    document.documentElement.lang = 'zh-CN';
    app = await mounted(source, { isStreaming: true });
    const searchInput = app.element.querySelector('.whale-table-search-input');
    assert.ok(searchInput);
    assert.equal(searchInput.placeholder, '搜索表格…');
    assert.equal(searchInput.disabled, false, 'table search works locally during streaming');

    // Pagination initially shows 2 of 5 rows
    assert.equal(app.element.querySelectorAll('tbody tr').length, 2);
    assert.match(app.element.querySelector('.whale-table-pager').textContent, /1 \/ 3/);

    // Next page advances to rows 3..4
    const nextBtn = app.element.querySelector('button[aria-label="下一页"]');
    const prevBtn = app.element.querySelector('button[aria-label="上一页"]');
    assert.equal(prevBtn.disabled, true);
    assert.equal(nextBtn.disabled, false);
    await click(nextBtn);
    assert.deepEqual([...app.element.querySelectorAll('tbody tr td:first-child')].map(td => td.textContent), ['Osaka', 'Sapporo']);

    // Filtering by Badge text ("rain") matches Kyoto and hides pager
    await typeInput(searchInput, 'rain');
    assert.deepEqual([...app.element.querySelectorAll('tbody tr td:first-child')].map(td => td.textContent), ['Kyoto']);
    assert.equal(app.element.querySelector('.whale-table-pager'), null);
    assert.match(app.element.querySelector('.whale-table-count').textContent, /1 \/ 5/);

    // No matches shows localized Chinese empty state
    await typeInput(searchInput, 'zzzzzz');
    assert.equal(app.element.querySelector('.whale-table-empty')?.textContent, '没有匹配的数据');

    // Clear search button restores rows
    await click(app.element.querySelector('.whale-table-search-clear'));
    assert.equal(searchInput.value, '');
    assert.equal(app.element.querySelectorAll('tbody tr').length, 2);

    // Switch to English locale
    await app.close();
    document.documentElement.lang = 'en';
    app = await mounted(source);
    assert.equal(app.element.querySelector('.whale-table-search-input').placeholder, 'Filter rows…');
    await typeInput(app.element.querySelector('.whale-table-search-input'), 'nomatch');
    assert.equal(app.element.querySelector('.whale-table-empty')?.textContent, 'No matching rows');
  } finally {
    if (app) await app.close();
    document.documentElement.lang = prevLang;
  }
});

test('Stepper updates bound state via buttons and keyboard arrows, clamps min/max, avoids float drift, formats units, and works while streaming', async () => {
  const prevLang = document.documentElement.lang;
  const source = [
    'root = Col([',
    '  Form([',
    '    Stepper($guests, 1, 5, 1, "Guests", "guests"),',
    '    Stepper($rate, 0, 1, 0.1, "Rate"),',
    '    Button("Reset", @Reset($guests, $rate), "outline"),',
    '    Button("Submit")',
    '  ]),',
    '  Text("Total: " + $guests + " / " + $rate)',
    '])',
    '$guests = 2',
    '$rate = 0.1',
  ].join('\n');

  let app;
  try {
    document.documentElement.lang = 'en';
    app = await mounted(source, { isStreaming: true });
    const [guestsStepper, rateStepper] = [...app.element.querySelectorAll('.whale-stepper')];
    const [decGuests, incGuests] = [...guestsStepper.querySelectorAll('button.whale-stepper-btn')];
    const guestsOutput = guestsStepper.querySelector('output[role="spinbutton"]');

    assert.equal(guestsOutput.textContent, '2 guests');
    assert.equal(guestsOutput.getAttribute('aria-valuenow'), '2');
    assert.equal(guestsOutput.getAttribute('aria-valuemin'), '1');
    assert.equal(guestsOutput.getAttribute('aria-valuemax'), '5');
    assert.equal(decGuests.disabled, false, 'Stepper remains interactive during streaming');
    assert.equal(incGuests.disabled, false, 'Stepper remains interactive during streaming');

    // Click - down to min (1) -> disables decrement
    await click(decGuests);
    assert.equal(guestsOutput.textContent, '1 guests');
    assert.equal(decGuests.disabled, true);

    // Keyboard End jumps to max (5) -> disables increment
    await keyDown(guestsOutput, 'End');
    assert.equal(guestsOutput.textContent, '5 guests');
    assert.equal(incGuests.disabled, true);

    // Keyboard ArrowDown steps back to 4
    await keyDown(guestsOutput, 'ArrowDown');
    assert.equal(guestsOutput.textContent, '4 guests');
    assert.equal(incGuests.disabled, false);

    // Keyboard Home jumps to min (1), ArrowRight steps to 2
    await keyDown(guestsOutput, 'Home');
    assert.equal(guestsOutput.textContent, '1 guests');
    await keyDown(guestsOutput, 'ArrowRight');
    assert.equal(guestsOutput.textContent, '2 guests');

    // Decimal step avoids float drift: 0.1 + 0.1 + 0.1 === 0.3
    const [, incRate] = [...rateStepper.querySelectorAll('button.whale-stepper-btn')];
    const rateOutput = rateStepper.querySelector('output[role="spinbutton"]');
    await click(incRate);
    await click(incRate);
    assert.equal(app.states.at(-1)?.$rate, 0.3);
    assert.equal(rateOutput.textContent, '0.3');

    // Finish streaming and verify Reset + Form submission
    await app.change({ isStreaming: false });
    await click([...app.element.querySelectorAll('button')].find(b => b.textContent.trim() === 'Submit'));
    assert.equal(app.actions.length, 1);
    assert.equal(app.actions[0].formState?.$guests, 2);
    assert.equal(app.actions[0].formState?.$rate, 0.3);

    await click([...app.element.querySelectorAll('button')].find(b => b.textContent.trim() === 'Reset'));
    assert.equal(rateOutput.textContent, '0.1');

    // Unit formatting helper checks (including fractional percentages)
    assert.equal(ui.formatStepperValue(4, '人'), '4人');
    assert.equal(ui.formatStepperValue(3, 'nights'), '3 nights');
    assert.equal(ui.formatStepperValue(25, '%'), '25%');
    assert.equal(ui.formatStepperValue(4.5, '%'), '4.5%');
    assert.equal(ui.formatStepperValue(4.25, '%'), '4.25%');
    assert.match(ui.formatStepperValue(12, '$'), /\$12/);
  } finally {
    if (app) await app.close();
    document.documentElement.lang = prevLang;
  }
});

test('Stepper renders fractional percent steps accurately and Table handles malformed/partial rows defensively', async () => {
  const source = [
    'root = Col([',
    '  Stepper($tax, 0, 10, 0.25, "Tax", "%"),',
    '  Table(["Name", "Amount"], [["Alpha", 10], null, ["Beta"]], true, true)',
    '])',
    '$tax = 4.5',
  ].join('\n');
  const app = await mounted(source);
  try {
    const output = app.element.querySelector('.whale-stepper-value');
    assert.equal(output.textContent, '4.5%');
    const [, incBtn] = [...app.element.querySelectorAll('.whale-stepper-btn')];
    await click(incBtn);
    assert.equal(output.textContent, '4.75%');
    await click(incBtn);
    assert.equal(output.textContent, '5%');

    // Table with null/partial rows renders, sorts, and searches without throwing
    assert.equal(app.element.querySelectorAll('tbody tr').length, 3);
    await click(app.element.querySelector('button.whale-table-sort'));
    assert.equal(app.element.querySelectorAll('tbody tr td:first-child')[0].textContent, 'Alpha');
    assert.equal(app.element.querySelectorAll('tbody tr td:first-child')[2].textContent, '');
    await typeInput(app.element.querySelector('.whale-table-search-input'), 'beta');
    assert.equal(app.element.querySelectorAll('tbody tr').length, 1);
    assert.equal(app.element.querySelector('tbody tr td:first-child').textContent, 'Beta');
  } finally {
    await app.close();
  }
});

test('styles.css passes vertical-symmetry and focus-outline guards and preserves 44px coarse targets', () => {
  const css = readFileSync(path.join(base, 'components/styles.css'), 'utf8');
  assert.deepEqual(findAsymmetricSingleLinePadding(css), []);
  assert.deepEqual(findBareOutlineSuppressions(css), []);
  assert.match(css, /:root\[data-density-coarse\] \.whale-stepper-btn \{[^}]*min-height:\s*44px/);
  assert.match(css, /:root\[data-density-coarse\] \.whale-table-sort \{[^}]*min-height:\s*44px/);
  assert.match(css, /:root\[data-density-coarse\] \.whale-table-page-btn \{[^}]*min-height:\s*44px/);
});

test('Diagram theme follows dark host tokens and editorial variant flips cleanly on live theme changes', async () => {
  const prevTheme = document.documentElement.dataset.theme;
  const hadBodyDark = document.body.hasAttribute('data-ds-dark-theme');
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  try {
    delete document.documentElement.dataset.theme;
    document.body.removeAttribute('data-ds-dark-theme');
    assert.equal(ui.isDarkHost(), false);
    const lightHost = ui.hostPalette(false);
    const darkHost = ui.hostPalette(true);
    assert.match(darkHost.paper, /--whale-panel/);
    assert.doesNotMatch(darkHost.paper, /#ffffff/i, 'dark host fallback must never be white');
    assert.match(darkHost.paper, /#2d3142/i);
    assert.match(lightHost.paper, /--whale-panel/);

    assert.equal(ui.resolvePalette('editorial', undefined, false).paper, '#f5f5f5');
    assert.equal(ui.resolvePalette('editorial', undefined, true).paper, '#2d3142');
    assert.equal(ui.resolvePalette('editorial', undefined, true).ink, '#f5f5f5');

    const node = {
      type: 'diagram',
      kind: 'architecture',
      variant: 'editorial',
      nodes: [{ id: 'a', label: 'Gateway', x: 40, y: 40 }],
      edges: [],
    };
    await act(async () => root.render(React.createElement(ui.DiagramNode, { node })));
    assert.equal(container.querySelector('svg')?.style.background, 'rgb(245, 245, 245)');

    await act(async () => {
      document.documentElement.dataset.theme = 'dark';
      await new Promise(resolve => queueMicrotask(resolve));
    });
    assert.equal(container.querySelector('svg')?.style.background, 'rgb(45, 49, 66)');
  } finally {
    await act(async () => root.unmount());
    container.remove();
    if (prevTheme === undefined) delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = prevTheme;
    if (hadBodyDark) document.body.setAttribute('data-ds-dark-theme', '');
    else document.body.removeAttribute('data-ds-dark-theme');
  }
});

test('SafeMath supports hyperbolic sinh, cosh, and tanh with finite guards', () => {
  const tanhFn = ui.compileMathExpr('tanh(x)');
  const sinhFn = ui.compileMathExpr('sinh(x)');
  const coshFn = ui.compileMathExpr('cosh(x)');
  assert.ok(tanhFn && sinhFn && coshFn);
  assert.equal(tanhFn(0), 0);
  assert.equal(sinhFn(0), 0);
  assert.equal(coshFn(0), 1);
  assert.ok(Math.abs(tanhFn(1) - Math.tanh(1)) < 1e-12);
  assert.ok(Math.abs(sinhFn(1.5) - Math.sinh(1.5)) < 1e-12);
  assert.ok(Math.abs(coshFn(-1.5) - Math.cosh(-1.5)) < 1e-12);
  assert.ok(Number.isNaN(sinhFn(1000)), 'overflow sinh returns NaN instead of Infinity');
  assert.ok(Number.isNaN(coshFn(1000)), 'overflow cosh returns NaN instead of Infinity');
  assert.ok(Number.isNaN(tanhFn(Infinity)), 'non-finite tanh input returns NaN');

  const points = ui.sampleExpr('tanh(x)', -4, 4, 50);
  assert.equal(points.length, 50);
  assert.ok(points.every(([x, y]) => Number.isFinite(x) && Number.isFinite(y) && y > -1 && y < 1));
});

test('JsonTree avoids duplicate JSON label in zh and en while preserving custom labels', async () => {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  try {
    ui.setLocale('zh');
    await act(async () => root.render(React.createElement(ui.JsonTree, { data: { ok: true }, label: 'JSON', labels: ui.jsonTreeLabels() })));
    const zhBtn = container.querySelector('button[aria-expanded]');
    assert.equal(zhBtn?.textContent, '收起 JSON 节点');
    await click(zhBtn);
    assert.equal(zhBtn?.textContent, '展开 JSON 节点');

    ui.setLocale('en');
    await act(async () => root.render(React.createElement(ui.JsonTree, { data: { ok: true }, label: 'JSON', labels: ui.jsonTreeLabels() })));
    const enBtn = container.querySelector('button[aria-expanded]');
    assert.equal(enBtn?.textContent, 'Expand JSON node');
    await click(enBtn);
    assert.equal(enBtn?.textContent, 'Collapse JSON node');

    await act(async () => root.render(React.createElement(ui.JsonTree, { data: { ok: true }, label: 'Payload', labels: { ...ui.jsonTreeLabels(), collapseNode: 'Hide', expandNode: 'Show' } })));
    assert.equal(container.querySelector('button[aria-expanded]')?.textContent, 'Hide Payload');
  } finally {
    ui.setLocale('en');
    await act(async () => root.unmount());
    container.remove();
  }
});

test('WHALE_UI_GUIDE includes Scene3D.meshes and Blocks.rows nested hints while compact guide stays <= 1500 chars', () => {
  const compact = ui.generateCompactWhaleGuide();
  assert.ok(compact.length <= 1500, `compact guide too long: ${compact.length}`);
  const full = ui.generateFullGuide();
  assert.match(full, /scene3d:.*meshes:.*shape:"box"\|"sphere"\|"cone"\|"cylinder"\|"torus"/);
  assert.match(full, /blocks:.*rows:.*cells:\(string\|null\|\{text:string/);
});
