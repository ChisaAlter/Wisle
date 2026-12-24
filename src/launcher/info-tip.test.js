'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { loadLauncherPage, dispatch } = require('../renderer/launcher-test-kit.cjs');

function setup() {
  const page = loadLauncherPage({ api: {} });
  const { document: doc, window: win, context } = page;
  const InfoTip = context.InfoTip;
  assert.equal(typeof InfoTip?.create, 'function');
  return { ...page, InfoTip, doc, win };
}

function makeTrigger(InfoTip, doc, options = {}) {
  const trigger = InfoTip.create({
    label: '下载线路',
    text: '说明第一段\n• 第一条\n• 第二条\n说明第二段',
    delayMs: 0,
    ...options,
  });
  doc.body.appendChild(trigger);
  return trigger;
}

test('InfoTip attaches static launcher triggers with localized labels and localized detail text', () => {
  const { context, doc, window: win } = setup();
  const triggers = doc.querySelectorAll('details') && doc.querySelectorAll('[data-info-tip]');
  assert.ok(triggers.length >= 5, 'launcher settings rows ship info triggers');
  const route = doc.querySelector('[data-info-tip-text-key="launcher.settings.routeInfo"]');
  assert.ok(route);
  assert.equal(route.getAttribute('aria-label'), '关于「下载线路」的说明');

  win.shellI18n.setLocale('en');
  context.InfoTip.refresh(doc);
  assert.equal(route.getAttribute('aria-label'), 'About Download route');
  assert.match(win.shellI18n.t(route.getAttribute('data-info-tip-text-key')), /Choose the download mirror/);
});

test('InfoTip click pins open, second click closes, and multiline bullet copy renders as paragraphs and a list', () => {
  const { InfoTip, doc } = setup();
  const trigger = makeTrigger(InfoTip, doc);
  trigger.click();
  assert.equal(trigger.getAttribute('aria-expanded'), 'true');
  const popover = doc.querySelector('.info-tip-popover');
  assert.ok(popover);
  assert.equal(popover.hidden, false);
  assert.match(popover.textContent, /下载线路/);
  assert.equal(popover.querySelectorAll('.info-tip-paragraph').length, 2);
  assert.equal(popover.querySelectorAll('.info-tip-list li').length, 2);
  assert.deepEqual(popover.querySelectorAll('.info-tip-list li').map((li) => li.textContent), ['第一条', '第二条']);

  trigger.click();
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');
  assert.equal(popover.hidden, true);
  assert.equal(trigger.getAttribute('aria-describedby'), null);
});

test('InfoTip opens on hover and keyboard focus, closes on Escape, outside click, and blur', () => {
  const { InfoTip, doc } = setup();
  const trigger = makeTrigger(InfoTip, doc);
  const popover = doc.querySelector('.info-tip-popover');
  assert.equal(popover, null, 'popover is created lazily');

  dispatch(trigger, { type: 'pointerenter', pointerType: 'mouse' });
  assert.equal(trigger.getAttribute('aria-expanded'), 'true');
  assert.ok(doc.querySelector('.info-tip-popover'));
  dispatch(doc, { type: 'keydown', key: 'Escape' });
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');

  trigger.focus();
  assert.equal(trigger.getAttribute('aria-expanded'), 'true');
  dispatch(doc.body, { type: 'click' });
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');

  trigger.blur();
  trigger.focus();
  assert.equal(trigger.getAttribute('aria-expanded'), 'true');
  trigger.blur();
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');
});

test('InfoTip keeps the popover inside the viewport at the bottom-right edge', () => {
  const { InfoTip, doc, window: win } = setup();
  win.innerWidth = 1280;
  win.innerHeight = 800;
  const trigger = makeTrigger(InfoTip, doc);
  trigger.getBoundingClientRect = () => ({ top: 770, bottom: 790, left: 1250, right: 1270, width: 20, height: 20 });
  trigger.click();
  const popover = doc.querySelector('.info-tip-popover');
  popover.getBoundingClientRect = () => ({ top: 0, bottom: 100, left: 0, right: 300, width: 300, height: 100 });
  InfoTip.closeAll();
  trigger.click();
  assert.match(popover.style.left, /px$/);
  assert.match(popover.style.top, /px$/);
  const left = Number.parseFloat(popover.style.left);
  const top = Number.parseFloat(popover.style.top);
  assert.ok(left >= 8 && left + 300 <= 1280 - 8, `left ${left} stays within horizontal bounds`);
  assert.ok(top >= 8 && top + 100 <= 800 - 8, `top ${top} stays within vertical bounds`);
});

test('InfoTip stylesheet uses theme tokens for dark/light adaptation', () => {
  const css = fs.readFileSync(path.join(__dirname, 'info-tip.css'), 'utf8');
  assert.match(css, /var\(--dsw-alias-bg-layer-1/);
  assert.match(css, /var\(--dsw-alias-label-primary\)/);
  assert.match(css, /var\(--dsw-alias-border-l2/);
  assert.doesNotMatch(css, /prefers-color-scheme/);
  assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\b/);
});
