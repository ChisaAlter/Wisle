'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

function fakeText(text) {
  return { nodeType: 3, textContent: String(text), children: [] };
}

function fakeElement(tag, namespaceURI = null) {
  return {
    nodeType: 1,
    tagName: String(tag).toUpperCase(),
    namespaceURI,
    children: [],
    attrs: {},
    appendChild(child) { this.children.push(child); return child; },
    setAttribute(name, value) { this.attrs[name] = String(value); },
    getAttribute(name) { return this.attrs[name] ?? null; },
  };
}

function serialize(node) {
  if (node.nodeType === 3) {
    return node.textContent.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
  const open = Object.entries(node.attrs).map(([name, value]) => ` ${name}="${value}"`).join('');
  return `<${node.tagName.toLowerCase()}${open}>${node.children.map(serialize).join('')}</${node.tagName.toLowerCase()}>`;
}

global.document = {
  createElement: (tag) => fakeElement(tag),
  createElementNS: (ns, tag) => fakeElement(tag, ns),
  createTextNode: fakeText,
};

// Statically require both copies (just like src/shared/dom.test.js) so knip
// sees every export consumed and both copies stay strictly identical.
const sharedStatus = require('./status-indicator');
const mobileStatus = require('../../mobile/web/ui/status-indicator.js');

const IMPLEMENTATIONS = [
  ['src/shared/status-indicator.js', sharedStatus],
  ['mobile/web/ui/status-indicator.js', mobileStatus],
];

for (const [name, api] of IMPLEMENTATIONS) {
  describe(name, () => {
    test('exposes all required semantic status states with distinct SVG glyphs', () => {
      assert.deepEqual(
        [...api.STATUS_STATES],
        ['done', 'active', 'pending', 'ok', 'error', 'warn', 'run', 'wait'],
      );
      const rendered = new Map();
      for (const state of api.STATUS_STATES) {
        const meta = api.getStatusMeta(state);
        assert.ok(meta.label.length > 0, `${state} has non-empty label`);
        const svg = api.createStatusGlyph(state, { size: 14, className: 'glyph' });
        assert.equal(svg.tagName, 'SVG');
        assert.equal(svg.namespaceURI, 'http://www.w3.org/2000/svg');
        assert.equal(svg.getAttribute('aria-hidden'), 'true');
        assert.ok(svg.children.length > 0, `${state} renders SVG shapes`);
        rendered.set(state, serialize(svg));
      }
      // Every distinct visual pair must have non-identical SVG markup so state
      // is distinguishable without color (WCAG 1.4.1).
      assert.notEqual(rendered.get('done'), rendered.get('active'));
      assert.notEqual(rendered.get('done'), rendered.get('pending'));
      assert.notEqual(rendered.get('active'), rendered.get('pending'));
      assert.notEqual(rendered.get('ok'), rendered.get('error'));
      assert.notEqual(rendered.get('error'), rendered.get('warn'));
      assert.notEqual(rendered.get('run'), rendered.get('wait'));
      assert.notEqual(rendered.get('ok'), rendered.get('run'));
    });

    test('createStatusIndicator exposes accessible labels or visible text', () => {
      const iconOnly = api.createStatusIndicator('error');
      assert.equal(iconOnly.getAttribute('role'), 'img');
      assert.equal(iconOnly.getAttribute('aria-label'), '错误');
      assert.equal(iconOnly.getAttribute('data-status'), 'error');

      const withLabel = api.createStatusIndicator('warn', { showLabel: true });
      assert.equal(withLabel.getAttribute('role'), null);
      assert.match(serialize(withLabel), /警告/);

      const decorative = api.createStatusIndicator('run', { decorative: true });
      assert.equal(decorative.getAttribute('aria-hidden'), 'true');
    });

    test('resolves aliases (running, stopped, warning) consistently', () => {
      assert.equal(api.getStatusMeta('running').state, 'run');
      assert.equal(api.getStatusMeta('stopped').state, 'pending');
      assert.equal(api.getStatusMeta('warning').state, 'warn');
    });
  });
}

test('desktop and mobile status-indicator copies produce identical output', () => {
  assert.deepEqual([...sharedStatus.STATUS_STATES], [...mobileStatus.STATUS_STATES]);
  for (const state of sharedStatus.STATUS_STATES) {
    assert.deepEqual(sharedStatus.getStatusMeta(state), mobileStatus.getStatusMeta(state));
    assert.equal(
      serialize(sharedStatus.createStatusGlyph(state)),
      serialize(mobileStatus.createStatusGlyph(state)),
    );
    assert.equal(
      serialize(sharedStatus.createStatusIndicator(state, { showLabel: true })),
      serialize(mobileStatus.createStatusIndicator(state, { showLabel: true })),
    );
  }
});
