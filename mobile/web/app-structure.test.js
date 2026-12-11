import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const webDir = dirname(fileURLToPath(import.meta.url));
const appDir = join(webDir, 'app');
const appFiles = existsSync(appDir)
  ? readdirSync(appDir).filter((f) => f.endsWith('.js')).sort()
  : [];
const sources = new Map(
  ['app.js', ...appFiles.map((f) => join('app', f))].map((f) => [
    f,
    readFileSync(join(webDir, f), 'utf8'),
  ]),
);
const indexHtml = readFileSync(join(webDir, 'index.html'), 'utf8');

// #442: the monolith is split by page/feature; no single file may grow back
// past the 800-line ceiling the split guarantees.
test('app.js and every mobile/web/app module stay within the 800-line ceiling', () => {
  assert.ok(appFiles.length > 0, 'expected split modules under mobile/web/app/');
  const oversized = [...sources.entries()]
    .map(([f, text]) => [f, text.split('\n').length - 1])
    .filter(([, lines]) => lines > 800);
  assert.deepEqual(oversized, []);
});

// Split modules must keep using the same DOM ids; a typo in a moved el() call
// silently renders nothing, so pin every literal lookup against index.html.
test('every literal el() id used by the app exists in index.html', () => {
  const ids = new Set();
  for (const text of sources.values()) {
    for (const m of text.matchAll(/\bel\('([^']+)'\)/g)) ids.add(m[1]);
  }
  const missing = [...ids].filter((id) => !indexHtml.includes(`id="${id}"`));
  assert.deepEqual(missing, []);
});

// Storage keys are part of the user-data contract; the split must not rename
// or drop any of them.
test('phone preference storage keys are unchanged', () => {
  const text = [...sources.values()].join('\n');
  const keys = [...text.matchAll(/'(dsh-phone-[a-z-]+)'/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(keys)].sort(), [
    'dsh-phone-enter-send',
    'dsh-phone-expand-tools',
    'dsh-phone-git-title',
    'dsh-phone-glass',
    'dsh-phone-message-scale',
    'dsh-phone-running-send',
    'dsh-phone-scheme',
    'dsh-phone-show-reasoning',
    'dsh-phone-ui-font',
  ]);
});

// deploy-dshd-public-spa.mjs stamps ?v= on every relative module specifier;
// sibling imports inside app/*.js also carry the source-level stamp used by
// index.html so installed clients cannot mix a new parent with an old child.
test('split modules only import resolvable files and keep ?v= stamps on sibling modules', () => {
  assert.ok(appFiles.length > 0, 'expected split modules under mobile/web/app/');
  for (const f of appFiles) {
    const text = sources.get(join('app', f));
    for (const m of text.matchAll(/from '([^']+)'|import\('([^']+)'\)/g)) {
      const spec = m[1] || m[2];
      assert.match(spec, /^\.{1,2}\//, `${f}: unexpected bare specifier ${spec}`);
      const [path, query] = spec.split('?v=');
      const target = join(appDir, path);
      assert.ok(existsSync(target), `${f}: ${spec} does not resolve inside mobile/web`);
      if (path.startsWith('./')) assert.ok(query, `${f}: sibling import ${spec} missing ?v= stamp`);
    }
  }
});

test('mobile bots-view preserves focus on the active tab across overlay.replaceChildren', async () => {
  const { renderBotsOverlay } = await import('./app/bots-view.js');
  const makeFakeDom = () => {
    const doc = { activeElement: null, body: null };
    class FakeEl {
      constructor(tag = 'div') {
        this.tagName = tag.toUpperCase();
        this.ownerDocument = doc;
        this.parentNode = null;
        this.childNodes = [];
        this.attrs = new Map();
        this.listeners = new Map();
        this.disabled = false;
        this.scrollTop = 0;
        const classes = new Set();
        this.classList = {
          add: (...n) => n.forEach((c) => classes.add(c)),
          remove: (...n) => n.forEach((c) => classes.delete(c)),
          contains: (c) => classes.has(c),
        };
        const self = this;
        this.dataset = new Proxy({}, {
          get(_t, k) { return self.getAttribute(`data-${String(k).replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`); },
          set(_t, k, v) { self.setAttribute(`data-${String(k).replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`, String(v)); return true; },
        });
      }
      get children() { return this.childNodes.filter((n) => n.tagName); }
      get textContent() { return this.childNodes.map((n) => n.textContent ?? n.nodeValue ?? '').join(''); }
      set textContent(v) { this.childNodes = [{ nodeValue: String(v), textContent: String(v) }]; }
      setAttribute(k, v) { this.attrs.set(k, String(v)); }
      getAttribute(k) { return this.attrs.get(k) ?? null; }
      hasAttribute(k) { return this.attrs.has(k); }
      addEventListener(t, fn) {
        if (!this.listeners.has(t)) this.listeners.set(t, []);
        this.listeners.get(t).push(fn);
      }
      click() { for (const fn of this.listeners.get('click') || []) fn({ preventDefault() {} }); }
      appendChild(n) { n.parentNode = this; this.childNodes.push(n); return n; }
      append(...nodes) { for (const n of nodes) this.appendChild(typeof n === 'string' ? { nodeValue: n, textContent: n } : n); }
      replaceChildren(...nodes) {
        for (const c of this.childNodes) c.parentNode = null;
        this.childNodes = [];
        this.append(...nodes);
        if (doc.activeElement && !doc.body.contains(doc.activeElement)) doc.activeElement = doc.body;
      }
      contains(target) {
        for (let cur = target; cur; cur = cur.parentNode) if (cur === this) return true;
        return false;
      }
      closest() { return null; }
      querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
      querySelectorAll(sel) {
        const out = [];
        const walk = (n) => {
          for (const c of n.children || []) {
            const match = (sel === '[data-bots-overlay="true"]' && c.getAttribute('data-bots-overlay') === 'true')
              || (sel === '.surface-content' && (c.getAttribute('class') || '').includes('surface-content'))
              || (sel === 'button,[tabindex]' && (c.tagName === 'BUTTON' || c.hasAttribute('tabindex')))
              || (sel === 'input,textarea' && (c.tagName === 'INPUT' || c.tagName === 'TEXTAREA'));
            if (match) out.push(c);
            walk(c);
          }
        };
        walk(this);
        return out;
      }
      focus() { doc.activeElement = this; }
    }
    doc.body = new FakeEl('body');
    doc.activeElement = doc.body;
    doc.createElement = (tag) => new FakeEl(tag);
    doc.createTextNode = (text) => ({ nodeValue: String(text), textContent: String(text) });
    return { doc, FakeEl };
  };
  const { doc, FakeEl } = makeFakeDom();
  const prevDoc = globalThis.document;
  globalThis.document = doc;
  try {
    const phone = new FakeEl('div');
    doc.body.append(phone);
    const state = { botsOpen: true, bots: { tab: 'digest', overview: { bots: [], items: [], access: [], groups: [] } } };
    renderBotsOverlay({ phone, state, visible: true, onBack: () => {} });
    const overlay = phone.querySelector('[data-bots-overlay="true"]');
    const accessTab = overlay.querySelectorAll('button,[tabindex]').find((b) => b.getAttribute('data-focus-key') === 'bots:tab:access');
    assert.ok(accessTab, 'renders access tab with stable focus key');
    accessTab.focus();
    accessTab.click();
    assert.equal(doc.activeElement.getAttribute('data-focus-key'), 'bots:tab:access', 'focus stays on selected tab after replaceChildren');
    assert.equal(doc.activeElement.getAttribute('role'), 'tab', 'selected tab exposes tab role');
    assert.equal(doc.activeElement.getAttribute('aria-selected'), 'true', 'selected tab becomes selected');
    assert.notEqual(doc.activeElement, doc.body);
  } finally {
    globalThis.document = prevDoc;
  }
});

test('mobile surfaces createFocusScope restores input focus on keyboard open and skips on pointer open', async () => {
  const { createFocusScope } = await import('./ui/surfaces.js');
  const listeners = new Map();
  const makeNode = (tag, editable = false) => ({
    tagName: tag.toUpperCase(),
    isConnected: true,
    disabled: false,
    tabIndex: 0,
    matches: (sel) => editable && sel.includes('input'),
    closest: () => null,
    contains: () => false,
    querySelector: () => null,
    querySelectorAll: () => [],
    getClientRects: () => [{}],
    focus() { doc.activeElement = this; },
  });
  const body = makeNode('body', false);
  const input = makeNode('input', true);
  const surface = makeNode('div', false);
  const doc = {
    body,
    activeElement: input,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    querySelectorAll: () => [],
  };
  const fire = (type, ev = {}) => {
    for (const fn of listeners.get(type) || []) fn({ preventDefault() {}, ...ev });
  };

  const scope = createFocusScope(doc);

  // 1. Opened via keyboard from an input: closing restores focus to that input.
  input.focus();
  fire('keydown', { key: 'Enter' });
  scope.sync(surface, 'picker:model');
  assert.equal(doc.activeElement, surface);
  scope.sync(null, '');
  assert.equal(doc.activeElement, input, 'restores focus to input when opened via keyboard');

  // 2. Opened via pointer from an input: closing skips restoring focus to input to avoid popping virtual keyboard.
  input.focus();
  fire('pointerdown', {});
  scope.sync(surface, 'picker:model');
  assert.equal(doc.activeElement, surface);
  scope.sync(null, '');
  assert.equal(doc.activeElement, surface, 'skips restoring focus to input when opened via pointer');
});

test('mobile/web/index.html exposes a non-empty <title>, <main> landmark, and single visible <h1> on load', () => {
  const titleMatch = indexHtml.match(/<title>([^<]*)<\/title>/i);
  assert.ok(titleMatch && titleMatch[1].trim().length > 0, 'index.html must have a non-empty <title>');
  assert.match(indexHtml, /<main\b[^>]*>[\s\S]*?<\/main>/i, 'index.html must wrap primary screens in <main>');
  assert.match(indexHtml, /<h1\b[^>]*id="chat-title"/i, '#chat-title must be an <h1> heading');

  // Every inactive screen in initial markup must carry `hidden` so hidden
  // screens do not expose duplicate <h1> headings to assistive tech.
  const screenMatches = [...indexHtml.matchAll(/<section\b([^>]*\bclass="[^"]*\bscreen\b[^"]*"[^>]*)>([\s\S]*?)<\/section>/gi)];
  assert.ok(screenMatches.length >= 4, 'expected connect, scan, permission, and chat screens');
  const visibleH1Screens = screenMatches.filter(([, attrs, body]) => !/\bhidden\b/i.test(attrs) && /<h1\b/i.test(body));
  assert.equal(visibleH1Screens.length, 1, 'exactly one visible screen should expose an <h1> on initial load');
});

test('mobile/web/ui/status-indicator.js exists and exports canonical status states', async () => {
  const statusPath = join(webDir, 'ui', 'status-indicator.js');
  assert.ok(existsSync(statusPath), 'mobile/web/ui/status-indicator.js must exist');
  const mod = await import(new URL('./ui/status-indicator.js', import.meta.url));
  assert.deepEqual([...mod.STATUS_STATES], ['done', 'active', 'pending', 'ok', 'error', 'warn', 'run', 'wait']);
  assert.equal(typeof mod.createStatusGlyph, 'function');
  assert.equal(typeof mod.getStatusMeta, 'function');
});
