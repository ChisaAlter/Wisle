'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { preserveFocus, setModalInert, syncDisabledSubtree } = require('./focus');

function makeDom() {
  const doc = { activeElement: null, body: null };
  class FakeEl {
    constructor(tag = 'div', id = '') {
      this.tagName = tag.toUpperCase();
      this.id = id;
      this.ownerDocument = doc;
      this.parentNode = null;
      this.children = [];
      this.dataset = {};
      this.attrs = new Map();
      this.hidden = false;
      this.disabled = false;
      this._inert = false;
    }
    get parentElement() { return this.parentNode; }
    get inert() { return this._inert; }
    set inert(v) {
      this._inert = Boolean(v);
      if (this._inert) this.attrs.set('inert', '');
      else this.attrs.delete('inert');
    }
    setAttribute(k, v) { this.attrs.set(k, String(v)); }
    getAttribute(k) { return this.attrs.get(k) ?? null; }
    hasAttribute(k) { return this.attrs.has(k); }
    removeAttribute(k) { this.attrs.delete(k); }
    toggleAttribute(k, force) {
      const on = force === undefined ? !this.attrs.has(k) : Boolean(force);
      if (on) this.attrs.set(k, '');
      else this.attrs.delete(k);
      return on;
    }
    contains(target) {
      for (let cur = target; cur; cur = cur.parentNode) {
        if (cur === this) return true;
      }
      return false;
    }
    closest(sel) {
      for (let cur = this; cur; cur = cur.parentNode) {
        if (sel === '[inert]' && (cur.inert || cur.hasAttribute('inert'))) return cur;
        if (sel === '[hidden]' && cur.hidden) return cur;
      }
      return null;
    }
    append(...nodes) {
      for (const n of nodes) {
        n.parentNode = this;
        this.children.push(n);
      }
    }
    replaceChildren(...nodes) {
      for (const c of this.children) c.parentNode = null;
      this.children = [];
      this.append(...nodes);
      if (doc.activeElement && !doc.body.contains(doc.activeElement)) {
        doc.activeElement = doc.body;
      }
    }
    focus() { doc.activeElement = this; }
    blur() { if (doc.activeElement === this) doc.activeElement = doc.body; }
  }
  doc.body = new FakeEl('body');
  doc.activeElement = doc.body;
  return { doc, FakeEl };
}

test('preserveFocus restores focus to matching keyed button across replaceChildren', () => {
  const { doc, FakeEl } = makeDom();
  const dialog = new FakeEl('main', 'dialog');
  const actions = new FakeEl('div', 'actions');
  const btnCancel = new FakeEl('button');
  btnCancel.dataset.actionKey = 'cancel:';
  const btnPause = new FakeEl('button');
  btnPause.dataset.actionKey = 'pause:';
  actions.append(btnCancel, btnPause);
  dialog.append(actions);
  doc.body.append(dialog);

  btnCancel.focus();
  assert.equal(doc.activeElement, btnCancel);

  let nextCancel;
  preserveFocus(actions, () => {
    nextCancel = new FakeEl('button');
    nextCancel.dataset.actionKey = 'cancel:';
    const nextResume = new FakeEl('button');
    nextResume.dataset.actionKey = 'resume:';
    actions.replaceChildren(nextCancel, nextResume);
  }, { fallback: dialog });

  assert.equal(doc.activeElement, nextCancel);
});

test('preserveFocus falls back to dialog container when previous button disappears and remaining button is disabled', () => {
  const { doc, FakeEl } = makeDom();
  const dialog = new FakeEl('main', 'dialog');
  const actions = new FakeEl('div', 'actions');
  const btnPause = new FakeEl('button');
  btnPause.dataset.actionKey = 'pause:';
  actions.append(btnPause);
  dialog.append(actions);
  doc.body.append(dialog);

  btnPause.focus();
  preserveFocus(actions, () => {
    const disabledInstall = new FakeEl('button');
    disabledInstall.dataset.actionKey = 'install:';
    disabledInstall.disabled = true;
    actions.replaceChildren(disabledInstall);
  }, { fallback: dialog });

  assert.equal(doc.activeElement, dialog);
});

test('setModalInert marks all ancestor siblings up to body and restores prior inert state on close', () => {
  const { doc, FakeEl } = makeDom();
  const winControls = new FakeEl('div', 'window-controls');
  const feedbackStack = new FakeEl('div', 'shell-feedback-stack');
  const preInertBanner = new FakeEl('div', 'pre-inert');
  preInertBanner.inert = true;

  const scene = new FakeEl('main', 'scene');
  const core = new FakeEl('div', 'core');
  const drawer = new FakeEl('div', 'logdrawer');
  scene.append(core, drawer);
  doc.body.append(winControls, scene, feedbackStack, preInertBanner);

  setModalInert(drawer, true);
  assert.equal(core.inert, true);
  assert.equal(winControls.inert, true);
  assert.equal(feedbackStack.inert, true);
  assert.equal(preInertBanner.inert, true);
  assert.equal(drawer.inert, false);
  assert.equal(scene.inert, false);

  setModalInert(drawer, false);
  assert.equal(core.inert, false);
  assert.equal(winControls.inert, false);
  assert.equal(feedbackStack.inert, false);
  assert.equal(preInertBanner.inert, true, 'restores prior inert state instead of clearing pre-existing inert');
});

test('syncDisabledSubtree moves active focus out before setting inert and aria-disabled', () => {
  const { doc, FakeEl } = makeDom();
  const fallback = new FakeEl('button', 'back-home');
  const zone = new FakeEl('div', 'route-picker');
  const radio = new FakeEl('button', 'route-cnb');
  zone.append(radio);
  doc.body.append(fallback, zone);

  radio.focus();
  assert.equal(doc.activeElement, radio);

  syncDisabledSubtree(zone, true, { fallbackFocus: fallback });
  assert.equal(doc.activeElement, fallback, 'moves focus to fallback before inerting subtree');
  assert.equal(zone.inert, true);
  assert.equal(zone.getAttribute('aria-disabled'), 'true');

  syncDisabledSubtree(zone, false, { fallbackFocus: fallback });
  assert.equal(zone.inert, false);
  assert.equal(zone.getAttribute('aria-disabled'), null);
});
