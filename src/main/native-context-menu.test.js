'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const {
  buildNativeContextMenuTemplate,
  attachNativeContextMenu,
} = require('./native-context-menu');
const { resolveDesktopLocale } = require('./desktop-locale');
const { getActiveDesktopLocale, setActiveDesktopLocale } = require('./desktop-locale-state');

test('buildNativeContextMenuTemplate returns editFlags-gated items for editable fields', () => {
  const template = buildNativeContextMenuTemplate(
    {
      isEditable: true,
      selectionText: 'hello',
      editFlags: {
        canUndo: true,
        canRedo: false,
        canCut: true,
        canCopy: true,
        canPaste: false,
        canSelectAll: true,
      },
    },
    { platform: 'darwin' },
  );

  assert.deepEqual(template, [
    { role: 'undo', enabled: true, accelerator: '' },
    { role: 'redo', enabled: false, accelerator: '' },
    { type: 'separator', accelerator: '' },
    { role: 'cut', enabled: true, accelerator: '' },
    { role: 'copy', enabled: true, accelerator: '' },
    { role: 'paste', enabled: false, accelerator: '' },
    { type: 'separator', accelerator: '' },
    { role: 'selectAll', enabled: true, accelerator: '' },
  ]);
});

test('buildNativeContextMenuTemplate safely degrades when editFlags is missing', () => {
  const editable = buildNativeContextMenuTemplate({ isEditable: true }, { platform: 'linux' });
  assert.equal(editable.length, 8);
  for (const item of editable) {
    assert.equal(item.accelerator, '');
    if (item.role) assert.equal(item.enabled, false);
  }

  const selection = buildNativeContextMenuTemplate({ isEditable: false, selectionText: 'abc' }, { platform: 'linux' });
  assert.deepEqual(selection, [{ role: 'copy', enabled: false, accelerator: '' }]);
});

test('buildNativeContextMenuTemplate returns copy-only for non-editable selection and empty for blank area', () => {
  const selected = buildNativeContextMenuTemplate(
    { isEditable: false, selectionText: 'selected text', editFlags: { canCopy: true } },
    { platform: 'darwin' },
  );
  assert.deepEqual(selected, [{ role: 'copy', enabled: true, accelerator: '' }]);

  assert.deepEqual(
    buildNativeContextMenuTemplate({ isEditable: false, selectionText: '', editFlags: { canCopy: true } }, { platform: 'win32' }),
    [],
  );
  assert.deepEqual(buildNativeContextMenuTemplate(null, { platform: 'win32' }), []);
});

test('buildNativeContextMenuTemplate localizes labels on Windows for Chinese and English and passes roles through on non-Windows', () => {
  const params = {
    isEditable: true,
    selectionText: '',
    editFlags: {
      canUndo: true,
      canRedo: true,
      canCut: true,
      canCopy: true,
      canPaste: true,
      canSelectAll: true,
    },
  };

  const zhTemplate = buildNativeContextMenuTemplate(params, { platform: 'win32', getLocale: () => 'zh' });
  const zh = resolveDesktopLocale('zh').messages;
  assert.deepEqual(
    zhTemplate.filter((item) => item.role).map((item) => [item.role, item.label, item.accelerator]),
    [
      ['undo', zh.undo, ''],
      ['redo', zh.redo, ''],
      ['cut', zh.cut, ''],
      ['copy', zh.copy, ''],
      ['paste', zh.paste, ''],
      ['selectAll', zh.selectAll, ''],
    ],
  );

  const enTemplate = buildNativeContextMenuTemplate(params, { platform: 'win32', getLocale: () => 'en' });
  const en = resolveDesktopLocale('en').messages;
  assert.deepEqual(
    enTemplate.filter((item) => item.role).map((item) => [item.role, item.label, item.accelerator]),
    [
      ['undo', en.undo, ''],
      ['redo', en.redo, ''],
      ['cut', en.cut, ''],
      ['copy', en.copy, ''],
      ['paste', en.paste, ''],
      ['selectAll', en.selectAll, ''],
    ],
  );

  const darwinTemplate = buildNativeContextMenuTemplate(params, { platform: 'darwin', getLocale: () => 'zh' });
  for (const item of darwinTemplate) {
    assert.equal('label' in item, false, 'non-Windows should let native roles provide labels');
    assert.equal(item.accelerator, '');
  }
});

test('buildNativeContextMenuTemplate falls back to active desktop locale on Windows', (t) => {
  const prev = getActiveDesktopLocale().id;
  t.after(() => { setActiveDesktopLocale(prev, { persist: false }); });

  setActiveDesktopLocale('zh', { persist: false });
  const zhCopy = buildNativeContextMenuTemplate(
    { isEditable: false, selectionText: 'hello', editFlags: { canCopy: true } },
    { platform: 'win32' },
  );
  assert.equal(zhCopy[0].label, resolveDesktopLocale('zh').messages.copy);

  setActiveDesktopLocale('en', { persist: false });
  const enCopy = buildNativeContextMenuTemplate(
    { isEditable: false, selectionText: 'hello', editFlags: { canCopy: true } },
    { platform: 'win32' },
  );
  assert.equal(enCopy[0].label, resolveDesktopLocale('en').messages.copy);
});

test('attachNativeContextMenu pops up menu on valid window, skips empty selection, destroyed window, and missing Menu', () => {
  const contents = new EventEmitter();
  let destroyed = false;
  const hostWindow = { isDestroyed: () => destroyed };
  const built = [];
  const popups = [];
  const fakeMenu = {
    buildFromTemplate(template) {
      built.push(template);
      return {
        popup(opts) { popups.push(opts); },
      };
    },
  };

  const dispose = attachNativeContextMenu(contents, {
    window: hostWindow,
    platform: 'win32',
    getMessages: () => resolveDesktopLocale('zh').messages,
    Menu: fakeMenu,
  });

  // Blank area does not pop up.
  contents.emit('context-menu', {}, { isEditable: false, selectionText: '', editFlags: { canCopy: false } });
  assert.equal(built.length, 0);
  assert.equal(popups.length, 0);

  // Selected text pops up localized Copy menu anchored to hostWindow.
  contents.emit('context-menu', {}, { isEditable: false, selectionText: 'token', editFlags: { canCopy: true } });
  assert.equal(built.length, 1);
  assert.equal(built[0][0].role, 'copy');
  assert.equal(built[0][0].label, resolveDesktopLocale('zh').messages.copy);
  assert.equal(built[0][0].accelerator, '');
  assert.deepEqual(popups, [{ window: hostWindow }]);

  // Destroyed host window does not pop up or throw.
  destroyed = true;
  contents.emit('context-menu', {}, { isEditable: true, selectionText: '', editFlags: { canPaste: true } });
  assert.equal(built.length, 1);
  assert.equal(popups.length, 1);

  // Dispose removes listener.
  destroyed = false;
  dispose();
  contents.emit('context-menu', {}, { isEditable: true, selectionText: '', editFlags: { canPaste: true } });
  assert.equal(built.length, 1);

  // Missing electron.Menu skips silently without throwing.
  const contentsNoMenu = new EventEmitter();
  attachNativeContextMenu(contentsNoMenu, {
    window: { isDestroyed: () => false },
    platform: 'win32',
  });
  assert.doesNotThrow(() => {
    contentsNoMenu.emit('context-menu', {}, { isEditable: true, selectionText: '', editFlags: { canCopy: true } });
  });
});
