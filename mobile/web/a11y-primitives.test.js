import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fieldInput, ghostButton, labeledFieldNode, primaryButton, switchNode, tabListNode } from './app/nodes.js';
import { renderCloudCredentialInputs, renderCloudServerSelector } from './cloud/cloud-panels.js';

function createFakeDom() {
  const byId = new Map();
  let focused = null;

  class FakeElement {
    constructor(tagName) {
      this.tagName = tagName.toUpperCase();
      this.children = [];
      this.attributes = new Map();
      this.listeners = new Map();
      this.style = {};
      this.dataset = {};
      this.className = '';
      this.textContent = '';
      this.value = '';
      this.placeholder = '';
      this.type = '';
      this.disabled = false;
      this.tabIndex = 0;
      this._id = '';
      this._htmlFor = '';
    }

    get id() { return this._id; }

    set id(val) {
      if (this._id && byId.get(this._id) === this) byId.delete(this._id);
      this._id = String(val);
      if (this._id) byId.set(this._id, this);
    }

    get htmlFor() { return this._htmlFor; }

    set htmlFor(val) {
      this._htmlFor = String(val);
      this.attributes.set('for', this._htmlFor);
    }

    setAttribute(name, value) {
      const str = String(value);
      this.attributes.set(name, str);
      if (name === 'id') this.id = str;
      if (name === 'for') this._htmlFor = str;
    }

    getAttribute(name) {
      return this.attributes.has(name) ? this.attributes.get(name) : null;
    }

    hasAttribute(name) {
      return this.attributes.has(name);
    }

    removeAttribute(name) {
      this.attributes.delete(name);
    }

    append(...nodes) {
      for (const node of nodes) {
        if (node) this.children.push(node);
      }
    }

    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }

    dispatchEvent(event) {
      const list = this.listeners.get(event.type) || [];
      for (const fn of list) fn(event);
    }

    focus() {
      focused = this;
    }
  }

  return {
    get focused() { return focused; },
    document: {
      createElement: (tag) => new FakeElement(tag),
      getElementById: (id) => byId.get(id) || null,
    },
  };
}

function withFakeDom(fn) {
  const prev = globalThis.document;
  const env = createFakeDom();
  globalThis.document = env.document;
  try {
    return fn(env);
  } finally {
    if (prev === undefined) delete globalThis.document;
    else globalThis.document = prev;
  }
}

test('fieldInput and labeledFieldNode expose programmatic accessible labels', () => {
  withFakeDom(() => {
    let seen = '';
    const input = fieldInput('abc', '占位', (val) => { seen = val; }, { label: '搜索分支', type: 'search' });
    assert.equal(input.getAttribute('aria-label'), '搜索分支');
    assert.equal(input.type, 'search');
    assert.equal(input.value, 'abc');
    input.value = 'main';
    input.dispatchEvent({ type: 'input' });
    assert.equal(seen, 'main');

    const labeled = labeledFieldNode({
      label: '分支名',
      value: 'feat/a11y',
      placeholder: '例如 feature/a11y',
      onInput: () => {},
    });
    assert.equal(labeled.label.tagName, 'LABEL');
    assert.equal(labeled.label.textContent, '分支名');
    assert.ok(labeled.input.id);
    assert.equal(labeled.label.htmlFor, labeled.input.id);
    assert.deepEqual(labeled.nodes, [labeled.label, labeled.input]);
  });
});

test('form actions preserve submit semantics and disable both controls while saving', () => {
  withFakeDom(() => {
    const save = primaryButton('创建定时任务', null, { type: 'submit', disabled: true });
    const cancel = ghostButton('取消', () => {}, { disabled: true });
    assert.equal(save.type, 'submit');
    assert.equal(cancel.type, 'button');
    assert.equal(save.disabled, true);
    assert.equal(cancel.disabled, true);
    assert.equal(primaryButton('刷新', () => {}).type, 'button');
  });
});

test('switchNode emits role=switch and aria-checked without aria-pressed', () => {
  withFakeDom(() => {
    let toggled = 0;
    const onSwitch = switchNode(true, () => { toggled += 1; });
    assert.equal(onSwitch.getAttribute('role'), 'switch');
    assert.equal(onSwitch.getAttribute('aria-checked'), 'true');
    assert.equal(onSwitch.hasAttribute('aria-pressed'), false);
    onSwitch.dispatchEvent({ type: 'click' });
    assert.equal(toggled, 1);

    const offSwitch = switchNode(false, () => {});
    assert.equal(offSwitch.getAttribute('aria-checked'), 'false');
    assert.equal(offSwitch.hasAttribute('aria-pressed'), false);
  });
});

test('tabListNode emits ARIA tablist/tab roles, roving tabindex, and arrow/Home/End navigation', () => {
  withFakeDom((env) => {
    const selected = [];
    const tabs = [
      { id: 'changes', label: '更改', idAttr: 't-changes', controls: 'panel' },
      { id: 'files', label: '文件', idAttr: 't-files', controls: 'panel' },
      { id: 'more', label: '更多', idAttr: 't-more', controls: 'panel' },
    ];
    const list = tabListNode({
      tabs,
      activeId: 'changes',
      label: '工作区视图',
      onSelect: (id) => selected.push(id),
    });

    assert.equal(list.getAttribute('role'), 'tablist');
    assert.equal(list.getAttribute('aria-label'), '工作区视图');
    assert.equal(list.children.length, 3);
    assert.equal(list.children[0].getAttribute('role'), 'tab');
    assert.equal(list.children[0].getAttribute('aria-selected'), 'true');
    assert.equal(list.children[0].tabIndex, 0);
    assert.equal(list.children[0].getAttribute('aria-controls'), 'panel');
    assert.equal(list.children[1].getAttribute('aria-selected'), 'false');
    assert.equal(list.children[1].tabIndex, -1);

    const press = (key, target) => {
      let prevented = false;
      list.dispatchEvent({ type: 'keydown', key, target, preventDefault: () => { prevented = true; } });
      assert.equal(prevented, true);
    };

    press('ArrowRight', list.children[0]);
    assert.equal(selected.at(-1), 'files');
    assert.equal(env.focused, list.children[1]);

    press('End', list.children[0]);
    assert.equal(selected.at(-1), 'more');
    assert.equal(env.focused, list.children[2]);

    press('ArrowLeft', list.children[0]);
    assert.equal(selected.at(-1), 'more');

    press('Home', list.children[2]);
    assert.equal(selected.at(-1), 'changes');
    assert.equal(env.focused, list.children[0]);
  });
});

test('cloud login server and credential inputs bind explicit sr-only labels', () => {
  withFakeDom(() => {
    const serverWrap = globalThis.document.createElement('div');
    renderCloudServerSelector({
      formWrap: serverWrap,
      serverKind: 'self-hosted',
      officialUrl: 'https://cloud.example.com',
      serverUrl: 'https://self.example.com',
      busy: false,
      probing: false,
      probeNote: '',
      onServerKindChange: () => {},
      onServerUrlInput: () => {},
      onProbe: () => {},
    });
    const serverRow = serverWrap.children[1];
    const urlLabel = serverRow.children.find((el) => el.tagName === 'LABEL');
    const urlInput = serverRow.children.find((el) => el.tagName === 'INPUT');
    assert.ok(urlLabel && urlInput);
    assert.equal(urlLabel.className, 'sr-only');
    assert.equal(urlLabel.htmlFor, urlInput.id);

    const pwWrap = globalThis.document.createElement('div');
    renderCloudCredentialInputs({
      formWrap: pwWrap,
      authKind: 'password',
      usernameOrEmail: '',
      password: '',
      token: '',
      busy: false,
      onAuthKindChange: () => {},
      onUsernameInput: () => {},
      onPasswordInput: () => {},
      onTokenInput: () => {},
    });
    const pwLabels = pwWrap.children.filter((el) => el.tagName === 'LABEL');
    const pwInputs = pwWrap.children.filter((el) => el.tagName === 'INPUT');
    assert.equal(pwLabels.length, 2);
    assert.equal(pwInputs.length, 2);
    assert.equal(pwLabels[0].htmlFor, pwInputs[0].id);
    assert.equal(pwLabels[1].htmlFor, pwInputs[1].id);

    const tokWrap = globalThis.document.createElement('div');
    renderCloudCredentialInputs({
      formWrap: tokWrap,
      authKind: 'token',
      usernameOrEmail: '',
      password: '',
      token: '',
      busy: false,
      onAuthKindChange: () => {},
      onUsernameInput: () => {},
      onPasswordInput: () => {},
      onTokenInput: () => {},
    });
    const tokLabel = tokWrap.children.find((el) => el.tagName === 'LABEL');
    const tokInput = tokWrap.children.find((el) => el.tagName === 'INPUT');
    assert.ok(tokLabel && tokInput);
    assert.equal(tokLabel.htmlFor, tokInput.id);
  });
});

test('mobile web index.html and app.css maintain label, combobox, and ARIA state selectors', () => {
  const webRoot = join(import.meta.dirname);
  const html = readFileSync(join(webRoot, 'index.html'), 'utf8');
  assert.match(html, /<label class="sr-only" for="paste">[^<]+<\/label>/);
  assert.match(html, /<label class="sr-only" for="draft">[^<]+<\/label>/);
  assert.match(html, /<label class="sr-only" for="search">[^<]+<\/label>/);
  assert.match(html, /id="slash-pop"[^>]*role="listbox"[^>]*aria-label="[^"]+"/);
  assert.match(html, /id="draft"[^>]*role="combobox"[^>]*aria-autocomplete="list"[^>]*aria-controls="slash-pop"[^>]*aria-expanded="false"/);

  const css = readFileSync(join(webRoot, 'app.css'), 'utf8');
  assert.match(css, /\.switch\[aria-checked="true"\]/);
  assert.match(css, /\.switch\[aria-checked="true"\]::after/);
  assert.doesNotMatch(css, /\.switch\[aria-pressed="true"\]/);
  assert.match(css, /\.tile\[aria-selected="true"\]/);
  assert.match(css, /\.slash-item\[aria-selected="true"\]/);
});

test('mobile web enforces semantic lightbox image buttons, focusable overlay/screen headings, and unified focus preservation', () => {
  const webRoot = join(import.meta.dirname);
  const html = readFileSync(join(webRoot, 'index.html'), 'utf8');
  assert.match(html, /<h2 id="sessions-title" tabindex="-1">/);
  assert.match(html, /<h2 id="settings-title" tabindex="-1">/);
  assert.match(html, /<h1 class="title" id="chat-title" tabindex="-1">/);
  assert.match(html, /<h1 tabindex="-1">扫描配对二维码<\/h1>/);
  assert.match(html, /<h2 tabindex="-1">让 Wisle 看见二维码<\/h2>/);

  const logRows = readFileSync(join(webRoot, 'app', 'log-rows.js'), 'utf8');
  const filesJs = readFileSync(join(webRoot, 'app', 'files.js'), 'utf8');
  assert.match(logRows, /createLightboxImageButton\(/);
  assert.match(filesJs, /createLightboxImageButton\(/);
  assert.doesNotMatch(logRows, /\bimg\.addEventListener\(\s*['"]click['"]/);
  assert.doesNotMatch(filesJs, /\bimg\.addEventListener\(\s*['"]click['"]/);

  const botsView = readFileSync(join(webRoot, 'app', 'bots-view.js'), 'utf8');
  assert.match(botsView, /h\('h2',\s*\{\s*tabindex:\s*'-1'\s*\},\s*'大肥鱼'\)/);
  assert.match(botsView, /preserveFocusAcrossRender\(/);

  const screensJs = readFileSync(join(webRoot, 'app', 'screens.js'), 'utf8');
  assert.match(screensJs, /focusScreenRoot\(/);

  const drawerJs = readFileSync(join(webRoot, 'app', 'drawer.js'), 'utf8');
  assert.match(drawerJs, /ws:toggle:/);
  assert.match(drawerJs, /sessions:view-toggle/);
  assert.match(drawerJs, /preserveFocusAcrossRender\(/);

  const settingsJs = readFileSync(join(webRoot, 'app', 'settings.js'), 'utf8');
  assert.match(settingsJs, /settings:scheme:/);
  assert.match(settingsJs, /preserveFocusAcrossRender\(/);
});
