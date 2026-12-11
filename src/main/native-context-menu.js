'use strict';

/**
 * Shared Electron native context menu for main-process windows and views.
 * Mirrors upstream DSH desktop (`apps/desktop/src/main.ts`) editFlags gating,
 * Windows localized role labels, and empty accelerators.
 */

const { resolveDesktopLocale } = require('./desktop-locale');
const { getActiveDesktopLocale } = require('./desktop-locale-state');

/**
 * @typedef {{
 *   canUndo?: boolean,
 *   canRedo?: boolean,
 *   canCut?: boolean,
 *   canCopy?: boolean,
 *   canPaste?: boolean,
 *   canSelectAll?: boolean,
 * }} ContextMenuEditFlags
 *
 * @typedef {{
 *   isEditable?: boolean,
 *   selectionText?: string,
 *   editFlags?: ContextMenuEditFlags | null,
 * }} NativeContextMenuParams
 *
 * @typedef {{
 *   window?: { isDestroyed?: () => boolean } | null,
 *   getWindow?: () => ({ isDestroyed?: () => boolean } | null | undefined),
 *   platform?: string,
 *   messages?: Record<string, string> | null,
 *   getMessages?: () => (Record<string, string> | null | undefined),
 *   locale?: string | { messages?: Record<string, string> } | null,
 *   getLocale?: () => (string | { messages?: Record<string, string> } | null | undefined),
 *   Menu?: {
 *     buildFromTemplate: (template: Electron.MenuItemConstructorOptions[]) => {
 *       popup: (options?: Record<string, unknown>) => void,
 *     },
 *   } | null,
 * }} NativeContextMenuOptions
 */

/**
 * Resolve a desktop message dictionary for localizing native menu labels.
 * @param {NativeContextMenuOptions} options
 * @returns {Record<string, string>}
 */
function resolveMessages(options) {
  if (options.messages && typeof options.messages === 'object') {
    return options.messages;
  }
  if (typeof options.getMessages === 'function') {
    try {
      const resolved = options.getMessages();
      if (resolved && typeof resolved === 'object') return resolved;
    } catch { /* fall through to locale resolution */ }
  }
  let localeInput = options.locale;
  if (localeInput === undefined && typeof options.getLocale === 'function') {
    try {
      localeInput = options.getLocale();
    } catch { /* fall through to active locale */ }
  }
  if (localeInput && typeof localeInput === 'object' && localeInput.messages && typeof localeInput.messages === 'object') {
    return localeInput.messages;
  }
  if (typeof localeInput === 'string' && localeInput.trim() !== '') {
    return resolveDesktopLocale(localeInput).messages;
  }
  return getActiveDesktopLocale().messages;
}

/**
 * Build an Electron MenuItemConstructorOptions template for a context-menu event.
 * Returns an empty array when neither editable nor carrying selected text.
 * @param {NativeContextMenuParams | null | undefined} params
 * @param {NativeContextMenuOptions} [options]
 * @returns {Electron.MenuItemConstructorOptions[]}
 */
function buildNativeContextMenuTemplate(params, options = {}) {
  const safeParams = params && typeof params === 'object' ? params : {};
  const editFlags = safeParams.editFlags && typeof safeParams.editFlags === 'object'
    ? safeParams.editFlags
    : {};
  const selectionText = typeof safeParams.selectionText === 'string' ? safeParams.selectionText : '';

  /** @type {Electron.MenuItemConstructorOptions[]} */
  const items = [];
  if (safeParams.isEditable) {
    items.push(
      { role: 'undo', enabled: Boolean(editFlags.canUndo) },
      { role: 'redo', enabled: Boolean(editFlags.canRedo) },
      { type: 'separator' },
      { role: 'cut', enabled: Boolean(editFlags.canCut) },
      { role: 'copy', enabled: Boolean(editFlags.canCopy) },
      { role: 'paste', enabled: Boolean(editFlags.canPaste) },
      { type: 'separator' },
      { role: 'selectAll', enabled: Boolean(editFlags.canSelectAll) },
    );
  } else if (selectionText.length > 0) {
    items.push({ role: 'copy', enabled: Boolean(editFlags.canCopy) });
  }

  if (items.length === 0) return [];

  const platform = options.platform ?? process.platform;
  const messages = platform === 'win32' ? resolveMessages(options) : null;

  // Empty accelerators suppress Electron's default shortcut labels for native roles.
  return items.map((item) => {
    const role = typeof item.role === 'string' ? item.role : undefined;
    const localizedLabel = messages && role !== undefined && Object.hasOwn(messages, role) && typeof messages[role] === 'string'
      ? { label: messages[role] }
      : {};
    return {
      ...item,
      ...localizedLabel,
      accelerator: '',
    };
  });
}

/**
 * Resolve Electron's Menu lazily so test stubs omitting Menu never fail at load time.
 * @param {NativeContextMenuOptions} options
 */
function resolveMenu(options) {
  if (options.Menu) return options.Menu;
  try {
    return require('electron')?.Menu || null;
  } catch {
    return null;
  }
}

/**
 * Attach a native context-menu listener to an Electron WebContents instance.
 * @param {Pick<Electron.WebContents, 'on'> & { removeListener?: Electron.WebContents['removeListener'] } | null | undefined} contents
 * @param {NativeContextMenuOptions} [options]
 * @returns {() => void}
 */
function attachNativeContextMenu(contents, options = {}) {
  if (!contents || typeof contents.on !== 'function') {
    return () => {};
  }

  /** @param {unknown} _event @param {NativeContextMenuParams} params */
  const onContextMenu = (_event, params) => {
    const hasWindowOption = options.window !== undefined || typeof options.getWindow === 'function';
    const hostWindow = typeof options.getWindow === 'function' ? options.getWindow() : options.window;
    if (hasWindowOption && (!hostWindow || (typeof hostWindow.isDestroyed === 'function' && hostWindow.isDestroyed()))) {
      return;
    }

    const template = buildNativeContextMenuTemplate(params, options);
    if (template.length === 0) return;

    const Menu = resolveMenu(options);
    if (!Menu || typeof Menu.buildFromTemplate !== 'function') return;

    const menu = Menu.buildFromTemplate(template);
    if (!menu || typeof menu.popup !== 'function') return;

    menu.popup(/** @type {any} */ (hostWindow ? { window: hostWindow } : {}));
  };

  contents.on('context-menu', onContextMenu);
  return () => {
    if (typeof contents.removeListener === 'function') {
      contents.removeListener('context-menu', onContextMenu);
    }
  };
}

module.exports = {
  buildNativeContextMenuTemplate,
  attachNativeContextMenu,
};
