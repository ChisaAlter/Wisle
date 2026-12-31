import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const clientSource = readFileSync(new URL('../client.js', import.meta.url), 'utf8');

function mountClient({ initialLive = null } = {}) {
  let loaded;
  const styleNodes = [];
  const doc = {
    documentElement: { lang: 'zh-CN' },
    hidden: false,
    getElementById: (id) => styleNodes.find((n) => n.id === id) || null,
    createElement: (tag) => {
      const node = { tag, id: '', textContent: '' };
      return node;
    },
    head: { appendChild: (n) => styleNodes.push(n) },
  };
  const h = (type, props, ...children) => ({
    type,
    props: props || {},
    children: children.flat().filter((item) => item !== null && item !== undefined && item !== false),
  });
  const react = {
    createElement: h,
    useState: (initial) => [initial === null ? initialLive : initial, () => {}],
    useEffect: () => {},
    useCallback: (fn) => fn,
    useRef: (current) => ({ current }),
  };

  vm.runInNewContext(clientSource, {
    window: {
      __ModuleLoader__: {
        load({ id, factory }) {
          loaded = { id, plugin: factory((mod) => (mod === 'react' ? react : null)) };
        },
      },
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() {},
    },
    document: doc,
    navigator: { language: 'zh-CN' },
    fetch: async () => ({ ok: true, json: async () => ({ ok: true, state: initialLive }) }),
    setTimeout,
    clearTimeout,
  });

  const registered = new Map();
  const ctx = {
    slots: {
      inject: (_name, fn) => fn(),
      register: (spec, component) => {
        registered.set(spec.name, { spec, component });
        return () => registered.delete(spec.name);
      },
    },
  };
  loaded.plugin.apply(ctx);
  return { loaded, registered, styleNodes };
}

test('v5 native client uses Wisle semantic tokens and removes slider/canvas/MutationObserver', () => {
  assert.doesNotMatch(clientSource, /font-weight\s*:\s*650/);
  assert.doesNotMatch(clientSource, /MutationObserver/);
  assert.doesNotMatch(clientSource, /paintCrystalGlass|CRYSTAL_DUST|crystal-canvas/);
  assert.doesNotMatch(clientSource, /dsh-continuous-chip__panel/);
  assert.doesNotMatch(clientSource, /:not\(\[data-dsh-skin\]\)/);
  assert.match(clientSource, /--dsw-alias-border-l3/);
  assert.match(clientSource, /--dsw-alias-switch-track-checked/);
  assert.match(clientSource, /--dsw-alias-switch-thumb/);
  assert.match(clientSource, /--dsw-alias-switch-thumb-checked/);
  assert.match(clientSource, /height:\s*34px/);
});

test('switch track and thumb match official capsule Switch and opt out of superellipse', () => {
  const ruleBody = (selector) => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = clientSource.match(new RegExp(`${escaped}\\{([^}]*)\\}`));
    assert.ok(match, `missing CSS rule for ${selector}`);
    return match[1];
  };

  const track = ruleBody('.dsh-cm-switch');
  for (const decl of ['width:36px', 'height:20px', 'padding:2px', 'border-radius:999px', 'corner-shape:round']) {
    assert.ok(track.includes(decl), `track missing ${decl}`);
  }
  assert.ok(track.includes('background:var(--dsw-alias-border-l3,rgba(20,22,26,.18))'));

  const thumb = ruleBody('.dsh-cm-switch__thumb');
  for (const decl of ['width:16px', 'height:16px', 'border-radius:50%', 'corner-shape:round']) {
    assert.ok(thumb.includes(decl), `thumb missing ${decl}`);
  }

  const checkedTrack = ruleBody('.dsh-cm-row[aria-checked="true"] .dsh-cm-switch');
  assert.ok(checkedTrack.includes('background:var(--dsw-alias-switch-track-checked,#14161a)'));

  const checkedThumb = ruleBody('.dsh-cm-row[aria-checked="true"] .dsh-cm-switch__thumb');
  assert.ok(checkedThumb.includes('transform:translateX(16px)'));
  assert.ok(checkedThumb.includes('background:var(--dsw-alias-switch-thumb-checked,#ffffff)'));
});

test('client registers native switch menu option and trigger model label slots', () => {
  const { loaded, registered, styleNodes } = mountClient({ initialLive: { enabled: true, phase: 'audit' } });
  assert.equal(loaded.id, 'dsh-continuous-mode');
  assert.deepEqual(Array.from(loaded.plugin.inject), ['slots']);
  assert.equal(styleNodes.length, 1);

  const optionSlot = registered.get('conversation.input.model.options');
  assert.equal(optionSlot.spec.id, 'dsh-continuous-mode');
  const rowEl = optionSlot.component({ sessionId: 's1', locked: false });
  assert.equal(typeof rowEl.type, 'function');
  const renderedRow = rowEl.type(rowEl.props);
  assert.equal(renderedRow.type, 'button');
  assert.equal(renderedRow.props.role, 'switch');
  assert.equal(renderedRow.props['aria-checked'], 'true');

  // Subagent sessions hide the root switch row.
  const subagentRow = optionSlot.component({
    sessionId: 'child-1',
    useSession: (selector) => selector({ subagent: { id: 'child-1' } }),
  });
  assert.equal(subagentRow, null);

  const labelSlot = registered.get('conversation.input.model.label');
  const triggerTree = labelSlot.component({
    placement: 'trigger',
    sessionId: 's1',
    model: { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner' },
  });
  const expandedTrigger = triggerTree.type(triggerTree.props);
  const triggerTexts = expandedTrigger.children.map((node) => node.children?.[0]).filter(Boolean);
  assert.deepEqual(triggerTexts, ['DeepSeek Reasoner', '∞ 复核']);

  const menuTree = labelSlot.component({
    placement: 'menu',
    sessionId: 's1',
    model: { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner' },
  });
  const menuTexts = menuTree.children.map((node) => node.children?.[0]).filter(Boolean);
  assert.deepEqual(menuTexts, ['DeepSeek Reasoner']);
});

test('trigger model label renders no extra badge while continuous mode is OFF', () => {
  const { registered } = mountClient({ initialLive: { enabled: false, phase: 'work' } });
  const labelSlot = registered.get('conversation.input.model.label');
  const triggerTree = labelSlot.component({
    placement: 'trigger',
    sessionId: 's1',
    model: { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner' },
  });
  const expanded = triggerTree.type(triggerTree.props);
  assert.equal(expanded.children.length, 1);
  assert.deepEqual(expanded.children[0].children, ['DeepSeek Reasoner']);
});
