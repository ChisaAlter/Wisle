const { BrowserWindow, Menu, shell, app, webContents } = require('electron');
const { openHarnessSettings, openMarketplace } = require('./window');
const { loadConfig } = require('./config');
const { formatDesktopMessage } = require('./desktop-locale');
const { getActiveDesktopLocale } = require('./desktop-locale-state');

/**
 * @param {object} options
 * @param {() => void} options.onOpenWorkspace
 * @param {() => void} options.onOpenLauncher
 * @param {() => void} options.onRestart
 * @param {() => void} options.onReload
 * @param {() => void} [options.onOpenBgDesktop]
 * @param {() => void} [options.onManageCommand]
 * @param {string} [options.manageCommandLabel]
 * @param {ReturnType<typeof import('./shortcuts').createShortcutService>} [options.shortcuts]
 * @param {import('./desktop-locale').DesktopLocale} [options.locale]
 */
function buildMenu({
  onOpenWorkspace,
  onOpenLauncher,
  onRestart,
  onReload,
  onOpenBgDesktop,
  onManageCommand,
  manageCommandLabel,
  shortcuts,
  locale = getActiveDesktopLocale(),
}) {
  const { messages } = locale;
  const t = (/** @type {string} */ template, /** @type {Record<string, string | number>} */ values) => (
    formatDesktopMessage(template, values)
  );
  // Native clicks can arrive without a key event, even while accelerators
  // are suppressed. Keep fallback actions under the same window policy.
  /** @param {() => void} action */
  const windowAction = (action) => () => {
    if (!shortcuts?.isInputBlocked()) action();
  };
  // Commands with a registry owner dispatch by command id so the accepted
  // configuration, modal policy, and revision checks all apply; their menu
  // keycaps mirror the effective binding and refresh on config change.
  /** @param {string} id @param {string} fallbackAccelerator @param {() => void} fallbackClick */
  const commandItem = (id, fallbackAccelerator, fallbackClick) => {
    // Once a config revision is accepted the registry binding is the only
    // keycap — an unbound command shows none. Before the first snapshot
    // (loading/unreadable) the shipped default keeps the menu usable.
    const resolved = shortcuts?.currentRevision() !== undefined
      ? shortcuts.acceleratorFor(id) : fallbackAccelerator;
    const fallback = windowAction(fallbackClick);
    return {
      ...(resolved ? { accelerator: resolved } : {}),
      click: () => { if (!shortcuts?.dispatchMenuCommand(id)) fallback(); },
    };
  };
  const isMac = process.platform === 'darwin';
  const isWindows = process.platform === 'win32';
  /** @param {Electron.MenuItemConstructorOptions} entry */
  const macOnly = (entry) => isMac ? [entry] : [];
  const settingsItem = {
    label: messages.settingsMenu,
    ...commandItem('settings.open', 'CmdOrCtrl+,', () => { openHarnessSettings(); }),
  };
  const manageCommandItems = (isMac || isWindows) && typeof onManageCommand === 'function'
    ? [{ label: manageCommandLabel || messages.cliCommandMenu, click: () => onManageCommand() }]
    : [];

  /** @type {Electron.MenuItemConstructorOptions[]} */
  const backgroundItems = onOpenBgDesktop
    ? [{ type: 'separator' }, { label: messages.menuBgDesktop, click: windowAction(onOpenBgDesktop) }]
    : [];
  /** @type {Electron.MenuItemConstructorOptions[]} */
  const template = [
    ...macOnly({
      label: app.name,
      submenu: [
        { role: 'about', label: t(messages.menuAboutApp, { app: app.name }) },
        { type: 'separator' },
        settingsItem,
        ...manageCommandItems,
        { type: 'separator' },
        { role: 'services', label: messages.menuServices },
        { type: 'separator' },
        { role: 'hide', label: t(messages.menuHideApp, { app: app.name }) },
        { role: 'hideOthers', label: messages.hideOtherApplications },
        { role: 'unhide', label: messages.showAllApplications },
        { type: 'separator' },
        { role: 'quit', label: t(messages.menuQuitApp, { app: app.name }) },
      ],
    }),
    {
      label: messages.fileMenu,
      submenu: [
        {
          label: messages.menuOpenWorkspace,
          ...commandItem('workspace.add', 'CmdOrCtrl+O', onOpenWorkspace),
        },
        {
          label: messages.menuOpenLauncher,
          click: windowAction(onOpenLauncher),
        },
        {
          label: isMac ? messages.menuRevealWorkspaceMac : messages.menuRevealWorkspaceOther,
          click: () => {
            if (isMac && shortcuts?.currentRevision() !== undefined) {
              shortcuts.dispatchMenuCommand('workspace.reveal');
              return;
            }
            if (shortcuts?.isInputBlocked()) return;
            const { workspace } = loadConfig();
            if (workspace) {
              shell.openPath(workspace);
            }
          },
        },
        { type: 'separator' },
        ...(!isMac ? [settingsItem, ...manageCommandItems] : []),
        {
          label: messages.menuMarketplace,
          accelerator: 'CmdOrCtrl+Shift+M',
          click: windowAction(openMarketplace),
        },
        {
          label: messages.menuMcp,
          click: windowAction(() => openHarnessSettings('mcp')),
        },
        {
          label: messages.menuSkills,
          click: windowAction(() => openHarnessSettings('skills')),
        },
        { type: 'separator' },
        isMac
          ? {
            label: messages.menuCloseWindow,
            ...commandItem('page.close', 'Command+W', () => BrowserWindow.getFocusedWindow()?.close()),
          }
          : { role: 'quit', label: messages.quit },
      ],
    },
    isMac ? {
      role: 'editMenu', label: messages.edit, submenu: [
        { role: 'undo' },
        {
          label: messages.redo, accelerator: 'Command+Shift+Z',
          click: () => {
            if (!shortcuts?.sendEditingKey('Z', ['meta', 'shift'])) {
              webContents.getFocusedWebContents()?.redo();
            }
          },
        },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'pasteAndMatchStyle', accelerator: 'Shift+Command+V' },
        { role: 'pasteAndMatchStyle', accelerator: 'Option+Shift+Command+V', visible: false, acceleratorWorksWhenHidden: true },
        { role: 'delete' },
        { role: 'selectAll' },
        { type: 'separator' },
        {
          label: messages.substitutionsMenu,
          submenu: [
            { role: 'showSubstitutions' },
            { type: 'separator' },
            { role: 'toggleSmartQuotes' },
            { role: 'toggleSmartDashes' },
            { role: 'toggleTextReplacement' },
          ],
        },
        { label: messages.speechMenu, submenu: [{ role: 'startSpeaking' }, { role: 'stopSpeaking' }] },
      ],
    } : { role: 'editMenu', label: messages.edit },
    {
      label: messages.menuRun,
      submenu: [
        {
          label: messages.menuRestartHarness,
          accelerator: 'CmdOrCtrl+Shift+R',
          click: windowAction(onRestart),
        },
        {
          // Ctrl+R is the registry's page.refresh on desktop; window reload
          // moves to F5 so one chord never has two owners.
          label: messages.menuReloadInterface,
          accelerator: 'CmdOrCtrl+F5',
          click: windowAction(onReload),
        },
        ...backgroundItems,
      ],
    },
    {
      label: messages.menuView,
      submenu: [
        { role: 'resetZoom', label: messages.menuActualSize },
        { role: 'zoomIn', label: messages.menuZoomIn },
        { role: 'zoomOut', label: messages.menuZoomOut },
        { type: 'separator' },
        { role: 'togglefullscreen', label: messages.menuToggleFullscreen },
        { role: 'toggleDevTools', label: messages.menuDevTools },
      ],
    },
    ...macOnly({
      role: 'windowMenu',
      label: messages.menuWindow,
      submenu: [
        { role: 'minimize', label: messages.menuMinimize },
        { role: 'zoom', label: messages.menuZoom },
        { type: 'separator' },
        { role: 'front', label: messages.menuBringAllToFront },
      ],
    }),
    {
      label: messages.menuHelp,
      submenu: [
        {
          label: messages.menuWebUiGuide,
          click: () => shell.openExternal('https://deepseek-harness.github.io/deepseek-harness/guide/'),
        },
        {
          label: messages.menuPythonSdk,
          click: () => shell.openExternal('https://deepseek-harness.github.io/deepseek-harness/guide/python-sdk'),
        },
        { type: 'separator' },
        {
          label: messages.menuAbout,
          click: windowAction(() => openHarnessSettings('about')),
        },
      ],
    },
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
  if (isMac) {
    app.dock?.setMenu(Menu.buildFromTemplate([
      { label: messages.menuOpenWorkspace, click: windowAction(onOpenWorkspace) },
      { label: messages.menuOpenLauncher, click: windowAction(onOpenLauncher) },
    ]));
  }
}

module.exports = { buildMenu };
