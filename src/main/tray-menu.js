'use strict';

const { getActiveDesktopLocale } = require('./desktop-locale-state');

/** @type {Electron.MenuItemConstructorOptions} */
const SEPARATOR = { type: 'separator' };

/**
 * Tray context-menu rows. Labels are resolved from the active desktop locale.
 * @param {{
 *   onShow: () => void,
 *   onOpenLauncher: () => void,
 *   onSettings: () => void,
 *   onMarketplace: () => void,
 *   onRestart: () => void,
 *   onQuit: () => void,
 *   onPetToggle?: (enabled: boolean) => void,
 *   petEnabled?: () => boolean,
 *   onBgDesktop?: () => void,
 *   onManageCommand?: () => void,
 *   manageCommandLabel?: string | (() => string),
 *   updateLabel?: () => string,
 *   onUpdate?: () => void,
 *   locale?: import('./desktop-locale').DesktopLocale,
 * }} actions
 * @returns {Electron.MenuItemConstructorOptions[]}
 */
function trayMenuTemplate({
  onShow,
  onOpenLauncher,
  onSettings,
  onMarketplace,
  onRestart,
  onQuit,
  onPetToggle,
  petEnabled,
  onBgDesktop,
  onManageCommand,
  manageCommandLabel,
  updateLabel,
  onUpdate,
  locale,
}) {
  const messages = (locale || getActiveDesktopLocale()).messages;
  /** @type {Electron.MenuItemConstructorOptions[]} */
  const bgDesktopItem = typeof onBgDesktop === 'function'
    ? [{ label: messages.menuBgDesktop, click: () => onBgDesktop() }]
    : [];
  /** @type {Electron.MenuItemConstructorOptions[]} */
  const manageCommandItem = typeof onManageCommand === 'function'
    ? [{
        label: typeof manageCommandLabel === 'function'
          ? manageCommandLabel()
          : (manageCommandLabel || messages.cliCommandMenu),
        click: () => onManageCommand(),
      }]
    : [];
  /** @type {Electron.MenuItemConstructorOptions[]} */
  const petItem = typeof onPetToggle === 'function' && typeof petEnabled === 'function'
    ? [{
        label: messages.trayDesktopPet,
        type: 'checkbox',
        checked: petEnabled(),
        click: (/** @type {Electron.MenuItem} */ item) => onPetToggle(typeof item?.checked === 'boolean' ? item.checked : !petEnabled()),
      }]
    : [];
  return [
    { label: messages.trayShowWindow, click: () => onShow() },
    { label: messages.menuOpenLauncher, click: () => onOpenLauncher() },
    { label: messages.settingsMenu, click: () => onSettings() },
    { label: messages.trayMarketplace, click: () => onMarketplace() },
    { label: messages.menuRestartHarness, click: () => onRestart() },
    ...manageCommandItem,
    ...bgDesktopItem,
    ...petItem,
    ...(typeof updateLabel === 'function' && typeof onUpdate === 'function'
      ? [SEPARATOR, { label: updateLabel(), click: () => onUpdate() }]
      : []),
    SEPARATOR,
    { label: messages.quit, click: () => onQuit() },
  ];
}

module.exports = { trayMenuTemplate };
