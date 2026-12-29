'use strict';

// Desktop shortcut ownership for the Harness view, mirroring the official
// apps/desktop keyboard bridge (vendor/deepseek-harness/apps/desktop/src/
// keybindings.ts + keyboard.ts) under the adopted local-first input policy.
//
// Bridge contract (upstream): the product main frame reads
// document.documentElement.dataset.platform for runtime detection and
// window.dshDesktop.{keyboard,shortcuts} for persistence + native input.
// We expose only that narrow pair — never the full official product API
// (browser/updates) — so other plugins cannot misdetect capabilities.
//
// Upstream-priority policy (user decision 2026-09-26): accepted bindings are
// intercepted by the main process before the page/guest sees them — bound
// keys inside a focused iframe and chord (second-code) bindings everywhere
// are preventDefault'd and dispatched natively. The vendored DOM dispatcher
// (packages/client/shortcuts/src/client/native.ts) still arbitrates
// region/modal after interception. This layer owns: the keybindings.json
// single writer, menu-accelerator suppression for bound chords, native
// interception + guest attach, explicit menu-click dispatch through the
// registry, recording suppression, overlay input blocking, and
// revision-checked closeWindow.

const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { atomicWriteFileSync } = require('../shared/fs-safe');
const { createRegisterIpc } = require('./ipc-register');
const { createChordTracker } = require('./shortcut-input');

/** @typedef {import('./shortcut-types').View} View */
/** @typedef {import('./shortcut-types').NormalizedBinding} Binding */
/** @typedef {import('./shortcut-types').MenuBinding} MenuBinding */
/** @typedef {import('./shortcut-types').Protocol} Protocol */
/** @typedef {import('./shortcut-types').Persistence} Persistence */
/** @typedef {import('./shortcut-types').ShortcutPlatform} Platform */

/** @type {Binding['modifiers']} */
const MODIFIERS = ['control', 'alt', 'shift', 'meta'];

// The vendored harness ships inside resources/vendor/deepseek-harness.tar in
// packaged builds, so the bridge binds a snapshot under src/main instead of
// importing the workspace lib (see shortcuts-protocol.mjs header).
const PROTOCOL_URL = pathToFileURL(path.join(__dirname, 'shortcuts-protocol.mjs')).href;

const CHANNELS = {
  input: 'shell:shortcuts-input',
  changed: 'shell:shortcuts-changed',
  get: 'shell:shortcuts-get',
  edit: 'shell:shortcuts-edit',
  recording: 'shell:shortcuts-recording',
  closeWindow: 'shell:shortcuts-close-window',
};

// presentBinding().aria segments → Electron accelerator tokens.
/** @type {Record<string, string | undefined>} */
const ARIA_MODIFIERS = { Control: 'CmdOrCtrl', Alt: 'Alt', Shift: 'Shift', Meta: 'Super' };
/** @type {Record<string, string | undefined>} */
const ARIA_KEYS = {
  ',': ',', '.': '.', '/': '/', '\\': '\\', '`': '`', '-': '-', '=': '=',
  ';': ';', "'": "'", '[': '[', ']': ']',
  Enter: 'Enter', Space: 'Space', Tab: 'Tab', Escape: 'Esc',
  ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right',
};

/**
 * @param {string | undefined} aria
 * @param {Platform} [platform]
 */
function ariaToAccelerator(aria, platform) {
  if (typeof aria !== 'string' || aria === '') return undefined;
  const parts = aria.split('+');
  const key = parts.pop() ?? '';
  const accelerator = parts.map((part) => {
    if (platform === 'macos' && part === 'Control') return 'Control';
    if (platform === 'macos' && part === 'Meta') return 'Command';
    return ARIA_MODIFIERS[part];
  });
  if (accelerator.some((part) => part === undefined)) return undefined;
  const suffix = Object.hasOwn(ARIA_KEYS, key) ? ARIA_KEYS[key]
    : /^(F\d{1,2}|[A-Z0-9])$/u.test(key) ? key : undefined;
  if (suffix === undefined) return undefined;
  return accelerator.length === 0 ? suffix : `${accelerator.join('+')}+${suffix}`;
}

const MENU_COMMAND_IDS = ['page.close', 'settings.open', 'workspace.add'];

/**
 * @param {MenuBinding} entry
 * @param {Electron.Input} input
 * @param {Binding['modifiers']} modifiers
 */
function matchesMenuKey({ binding, accelerator }, input, modifiers) {
  if (binding.secondCode !== undefined || modifiers.join('+') !== binding.modifiers.join('+')) return false;
  const inputKey = input.key;
  if (binding.code.startsWith('Key')) return inputKey.toUpperCase() === binding.code.slice(3);
  if (binding.code.startsWith('Digit')) return inputKey === binding.code.slice(5);
  const acceleratorKey = accelerator?.split('+').at(-1);
  return acceleratorKey !== undefined && acceleratorKey.length === 1
    ? inputKey.toUpperCase() === acceleratorKey.toUpperCase()
    : input.code === binding.code;
}

/** @param {string} file @param {string} raw */
function writeFileAtomic(file, raw) {
  atomicWriteFileSync(file, raw, { encoding: 'utf8', mode: 0o600 });
}

function matchesOrigin(/** @type {unknown} */ frameUrl, /** @type {unknown} */ expectedOrigin) {
  if (typeof expectedOrigin !== 'string' || expectedOrigin.trim() === '') return false;
  if (typeof frameUrl !== 'string' || frameUrl.trim() === '') return false;
  try {
    const actual = new URL(frameUrl).origin;
    const expected = new URL(expectedOrigin).origin;
    return actual !== 'null' && actual === expected;
  } catch {
    return false;
  }
}

/**
 * Install the desktop shortcut bridge.
 * @param {object} options
 * @param {Parameters<typeof createRegisterIpc>[0] & { removeHandler?: (channel: string) => void }} options.ipcMain - Electron ipcMain (or a compatible mock).
 * @param {string} options.userData - device preference directory (keybindings.json lives here).
 * @param {Platform} options.platform - 'windows' | 'macos' | 'linux'.
 * @param {() => View | null | undefined} options.getView - Harness BrowserView whose webContents owns the bridge.
 * @param {() => Electron.BrowserWindow | null | undefined} options.getWindow - owning product window.
 * @param {() => string} options.getOrigin - trusted harness origin ('http://127.0.0.1:port').
 * @param {(window: Electron.BrowserWindow) => {revision:number, blocked:boolean}} [options.overlayInput] - shell overlay blocking state.
 * @param {() => void} [options.onMenuChanged] - rebuild the application menu when accelerators change.
 * @param {Protocol} [options.protocol] - vendored shortcuts protocol module (tests inject; prod lazy-imports).
 */
function createShortcutService(options) {
  const {
    ipcMain, userData, platform, getView, getWindow, getOrigin,
    overlayInput = () => ({ revision: 0, blocked: false }),
    onMenuChanged = () => {},
    protocol: injectedProtocol,
  } = options;

  /** @type {Protocol | undefined} */
  let protocol;
  /** @type {Persistence | undefined} */
  let persistence;
  /** @type {readonly import('./shortcut-types').Definition[]} */
  let definitions = [];
  /** @type {string | undefined} */
  let revision;
  let disposed = false;
  let recording = false;
  /** @type {Map<string, string>} */
  let accelerators = new Map();
  /** @type {MenuBinding[]} */
  let menuBindings = [];
  /** @type {Set<string>} */
  const keys = new Set();
  /** @type {Map<Electron.WebContents, {window: Electron.BrowserWindow, reset: () => void, clearPresses: () => void, dispose: () => void}>} */
  const inputs = new Map();
  /** @type {Electron.WebContents | undefined} */
  let owner;

  const keybindingsPath = path.join(userData, 'keybindings.json');
  const migrationReceiptPath = path.join(userData, 'keybindings-migration.json');

  /**
   * Build the input index and the native menu together, once per accepted revision.
   * @param {Protocol} api
   * @param {import('./shortcut-types').Snapshot} snapshot
   */
  function publish(api, snapshot) {
    const enabled = definitions.length > 0 && snapshot.status !== 'loading';
    const wasEnabled = revision !== undefined;
    revision = enabled ? snapshot.revision : undefined;
    const next = new Map();
    keys.clear();
    menuBindings = [];
    const rows = enabled ? api.effectiveShortcuts(definitions, snapshot.document, 'desktop', platform) : [];
    for (const { id, binding, issue, conflicts } of rows) {
      if (!binding || issue !== null || conflicts.length) continue;
      keys.add(api.bindingKey(binding));
      const accelerator = ariaToAccelerator(api.presentBinding(binding, platform).aria, platform);
      if (accelerator !== undefined) next.set(id, accelerator);
      if (MENU_COMMAND_IDS.includes(id)) menuBindings.push({ binding, accelerator });
    }
    const changed = wasEnabled !== enabled || accelerators.size !== next.size
      || [...next].some(([id, value]) => accelerators.get(id) !== value);
    accelerators = next;
    if (changed) onMenuChanged();
    if (!definitions.length) return;
    const contents = trustedContents();
    contents?.send(CHANNELS.changed, snapshot);
  }

  /** @type {Promise<Protocol>} */
  const source = injectedProtocol ? Promise.resolve(injectedProtocol) : import(PROTOCOL_URL);
  const ready = source.then((api) => {
    protocol = api;
    persistence = new api.ShortcutPersistence({
      read: async () => {
        try {
          return await fs.promises.readFile(keybindingsPath, 'utf8');
        } catch (error) {
          if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
          throw error;
        }
      },
      write: async (raw) => writeFileAtomic(keybindingsPath, raw),
    }, 'desktop', platform, false, (snapshot) => publish(api, snapshot));
    return { api, store: persistence };
  });

  const view = () => {
    if (disposed) return;
    const target = getView();
    return target && !target.webContents.isDestroyed() ? target : undefined;
  };

  function focusedWindow() {
    if (disposed) return;
    const win = getWindow();
    return win && !win.isDestroyed() && win.isFocused() ? win : undefined;
  }

  /** @param {Electron.BrowserWindow} win */
  function blocked(win) {
    return recording || !win.isEnabled() || overlayInput(win).blocked;
  }

  function releaseCatalog() {
    recording = false;
    if (!definitions.length) return;
    definitions = [];
    persistence?.setDefinitions(null);
  }

  function trustedContents() {
    const contents = view()?.webContents;
    return contents && matchesOrigin(contents.mainFrame.url, getOrigin()) ? contents : undefined;
  }

  /** @param {Electron.IpcMainInvokeEvent} event */
  const assertSender = (event) => {
    const target = view();
    if (!target || event.sender !== target.webContents
      || event.senderFrame !== event.sender.mainFrame
      || !matchesOrigin(event.senderFrame?.url, getOrigin())) {
      throw new Error('desktop shortcuts: rejected sender');
    }
    return target;
  };

  // First-boot migration: accept a web-origin document only from the trusted
  // main frame, only when no device file exists yet, and only when it parses
  // as a current schema. The source localStorage entry stays as the backup;
  // a receipt records the mapping.
  /** @param {Protocol} api @param {string | null} raw */
  const migrateFromWeb = (api, raw) => {
    if (!raw || fs.existsSync(keybindingsPath)) return;
    if (typeof api.parseShortcutDocument(raw) === 'string') return;
    try {
      writeFileAtomic(keybindingsPath, raw);
      writeFileAtomic(migrationReceiptPath, `${JSON.stringify({
        migratedAt: new Date().toISOString(),
        source: 'web localStorage dsh.keybindings.v1',
        target: 'keybindings.json',
      }, null, 2)}\n`);
    } catch {
      // Never remove the source. A failed receipt write may still leave a valid device file.
    }
  };

  // The wrapper authorizes via assertSender and hands its return value (the
  // owning view) to the contract validate — `recording` needs it, so it
  // rides the normalized argument list.
  const register = createRegisterIpc(ipcMain);
  register({
    channel: CHANNELS.get,
    authorize: assertSender,
    /** @param {Electron.IpcMainInvokeEvent} event @param {unknown} input @param {string | null} webRaw */
    handler: async (event, input, webRaw) => {
      const { api, store } = await ready;
      // The requesting document can disappear while the protocol is loading.
      assertSender(event);
      definitions = api.parseShortcutDefinitions(input);
      migrateFromWeb(api, webRaw);
      store.setDefinitions(definitions);
      return store.readCurrent();
    },
  });
  register({
    channel: CHANNELS.edit,
    authorize: assertSender,
    /** @param {Electron.IpcMainInvokeEvent} event @param {unknown} input @param {string} expectedRevision */
    handler: async (event, input, expectedRevision) => {
      const { api, store } = await ready;
      assertSender(event);
      return store.edit(api.parseShortcutEdit(input), expectedRevision);
    },
  });
  register({
    channel: CHANNELS.recording,
    authorize: assertSender,
    /** @param {Electron.IpcMainInvokeEvent} _event @param {View} target @param {boolean} active */
    handler: (_event, target, active) => {
      for (const input of inputs.values()) input.clearPresses();
      recording = active;
      target.webContents.setIgnoreMenuShortcuts(active);
    },
  });
  register({
    channel: CHANNELS.closeWindow,
    authorize: assertSender,
    /** @param {Electron.IpcMainInvokeEvent} _event @param {string} expected */
    handler: (_event, expected) => {
      const win = focusedWindow();
      if (win && revision !== undefined && expected === revision && !blocked(win)) win.close();
    },
  });

  /** @param {string} commandId */
  const dispatchMenuCommand = (commandId) => {
    const win = focusedWindow();
    if (!win || revision === undefined || blocked(win)) return false;
    const contents = trustedContents();
    if (!contents) return false;
    contents.send(CHANNELS.input, { kind: 'menu', commandId, revision });
    return true;
  };

  const isInputBlocked = () => {
    const win = focusedWindow();
    return win ? blocked(win) : false;
  };

  /** @param {string} commandId */
  const acceleratorFor = (commandId) => accelerators.get(commandId);

  // Upstream attachInput: native interception for accepted bindings with
  // chord tracking; guest webview contents attach through the same path with
  // a lease name instead of main-frame semantics.
  const scopedDesktop = platform === 'windows' || platform === 'macos';
  /** @type {Electron.WebContents | undefined} */
  let editingInput;

  /**
   * @param {Electron.WebContents} contents
   * @param {string} [guestName]
   */
  function attachInput(contents, guestName) {
    if (disposed) throw new Error('desktop shortcuts: service disposed');
    const window = getWindow();
    if (!window) throw new Error('desktop shortcuts: missing owner window');
    inputs.get(contents)?.dispose();
    let deadKey = false;
    const chord = createChordTracker();
    let overlayRevision = overlayInput(window).revision;

    const clearPresses = () => {
      deadKey = false;
      chord.reset();
    };
    const resetInput = () => {
      clearPresses();
      if (!contents.isDestroyed()) contents.setIgnoreMenuShortcuts(false);
    };
    if (guestName === undefined) owner = contents;
    const resetWindow = () => {
      for (const input of inputs.values()) if (input.window === window) input.reset();
    };
    const clear = () => {
      resetInput();
      if (guestName === undefined) releaseCatalog();
    };
    /** @param {Electron.WebContentsDidStartNavigationEventParams} event */
    const navigation = (event) => {
      if (event.isMainFrame && !event.isSameDocument) clear();
    };

    /**
     * @param {Electron.Input} input
     * @param {Electron.WebFrameMain} frame
     * @param {Binding} binding
     */
    const dispatch = (input, frame, binding) => {
      const main = guestName === undefined && frame === contents.mainFrame;
      let embedding = frame;
      while (guestName === undefined && !main && embedding.parent && embedding.parent !== contents.mainFrame) {
        embedding = embedding.parent;
      }
      trustedContents()?.send(CHANNELS.input, {
        kind: guestName === undefined ? (main ? 'keyboard' : 'iframe') : 'webview',
        revision,
        frameName: guestName ?? (main ? '' : embedding.name),
        code: binding.code,
        ...(binding.secondCode === undefined ? {} : { secondCode: binding.secondCode }),
        repeat: input.isAutoRepeat,
        control: input.control,
        alt: input.alt,
        shift: input.shift,
        meta: input.meta,
      });
    };

    /** @param {Electron.Event} event @param {Electron.Input} input */
    const intercept = (event, input) => {
      const api = protocol;
      if (revision === undefined || !api) return resetInput();
      const modifiers = MODIFIERS.filter((modifier) => input[modifier]);
      const single = { code: input.code, modifiers };
      const match = keys.has(api.bindingKey(single));
      const menuMatch = menuBindings.some((entry) => matchesMenuKey(entry, input, modifiers));
      contents.setIgnoreMenuShortcuts(recording || match || menuMatch);
      const frame = contents.focusedFrame;
      const composing = input.isComposing || input.key === 'Dead' || deadKey || input.modifiers.includes('altgr');
      if (input.type === 'keyDown') deadKey = input.key === 'Dead';
      if (recording || composing || !frame) return chord.reset();
      const main = guestName === undefined && frame === contents.mainFrame;
      const binding = scopedDesktop
        ? chord.handle(event, input, frame, revision, single, match, (pair) => keys.has(api.bindingKey(pair)))
        : !main && match ? single : undefined;
      if (!binding) return;
      event.preventDefault();
      if (input.type === 'keyDown') dispatch(input, frame, binding);
    };

    /** @param {Electron.Event} event @param {Electron.Input} input */
    const beforeInput = (event, input) => {
      const overlay = overlayInput(window);
      if (overlay.revision !== overlayRevision) {
        resetInput();
        overlayRevision = overlay.revision;
      }
      if (overlay.blocked) {
        clearPresses();
        // The overlay owns every input path: page keys AND native menu
        // accelerators must not fire commands while it is up.
        contents.setIgnoreMenuShortcuts(true);
        event.preventDefault();
        return;
      }
      if (event.defaultPrevented) {
        resetInput();
        return;
      }
      if (editingInput === contents) {
        chord.reset();
        contents.setIgnoreMenuShortcuts(true);
        return;
      }
      if (window !== getWindow() || !window.isFocused() || !window.isEnabled()
        || (guestName !== undefined && !contents.isFocused())) return resetInput();
      intercept(event, input);
    };

    const dispose = () => {
      if (inputs.get(contents)?.dispose !== dispose) return;
      inputs.delete(contents);
      contents.off('did-start-navigation', navigation);
      contents.off('before-input-event', beforeInput);
      contents.off('blur', resetInput);
      contents.off('destroyed', dispose);
      if (guestName === undefined) {
        window.off('blur', resetWindow);
        window.off('closed', dispose);
        owner = undefined;
        for (const input of inputs.values()) input.dispose();
      }
      clear();
    };
    contents.on('did-start-navigation', navigation);
    contents.on('before-input-event', beforeInput);
    contents.on('blur', resetInput);
    contents.once('destroyed', dispose);
    if (guestName === undefined) {
      window.on('closed', dispose);
      window.on('blur', resetWindow);
    }
    inputs.set(contents, { window, dispose, reset: resetInput, clearPresses });
    return dispose;
  }

  /** @param {View | Electron.WebContents} targetView */
  function attach(targetView) {
    const contents = 'webContents' in targetView ? targetView.webContents : targetView;
    if (owner) {
      const previous = inputs.get(owner)?.dispose;
      if (owner === contents && previous) return previous;
      previous?.();
    }
    return attachInput(contents);
  }

  /**
   * Intercept an approved browser guest's keys until its lease ends.
   * @param {Electron.WebContents} guest - approved browser guest webContents.
   * @param {string} name - main-issued lease used as the webview element name.
   */
  function attachGuest(guest, name) {
    return attachInput(guest, name);
  }

  /**
   * Send a native Edit action to the focused editor without matching user
   * shortcuts (upstream sendEditingKey: interception bypasses the synthetic
   * pair so menu roles still reach inputs).
   * @param {string} keyCode - edit key.
   * @param {Electron.KeyboardInputEvent['modifiers']} modifiers - Electron edit modifiers.
   * @returns {boolean} whether the focused product window owns this action.
   */
  function sendEditingKey(keyCode, modifiers) {
    const window = focusedWindow();
    if (!window) return false;
    if (blocked(window)) return true;
    const focused = [...inputs].find(([guest, input]) => guest !== owner && input.window === window
      && !guest.isDestroyed() && guest.isFocused());
    const contents = focused?.[0] ?? trustedContents();
    if (!contents) return false;
    contents.focus();
    const previous = editingInput;
    editingInput = contents;
    try {
      contents.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
      contents.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
    } finally {
      editingInput = previous;
      if (!contents.isDestroyed()) contents.setIgnoreMenuShortcuts(recording);
    }
    return true;
  }

  return {
    attach,
    attachGuest,
    sendEditingKey,
    dispatchMenuCommand,
    isInputBlocked,
    acceleratorFor,
    currentRevision: () => revision,
    dispose() {
      if (disposed) return;
      disposed = true;
      releaseCatalog();
      persistence?.dispose();
      for (const input of inputs.values()) input.dispose();
      for (const channel of [CHANNELS.get, CHANNELS.edit, CHANNELS.recording, CHANNELS.closeWindow]) {
        ipcMain.removeHandler?.(channel);
      }
    },
  };
}

/** @type {ReturnType<typeof createShortcutService> | null} */
let shortcutService = null;

/** @param {Parameters<typeof createShortcutService>[0]} options */
function installShortcutService(options) {
  if (shortcutService) shortcutService.dispose();
  shortcutService = createShortcutService(options);
  return shortcutService;
}

function getShortcutService() {
  return shortcutService;
}

module.exports = {
  createShortcutService, installShortcutService, getShortcutService, ariaToAccelerator, CHANNELS,
};
