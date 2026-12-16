const { Tray, Menu, nativeImage } = require('electron');
const { showMain, iconImage, openHarnessSettings, openMarketplace } = require('./window');
const { assetFile } = require('./paths');
const { trayMenuTemplate } = require('./tray-menu');

const DARWIN_TRAY_ICON_SIZE = 18;
const WIN32_TRAY_ICON_SIZE = 24;

/** @type {Electron.Tray | null} */
let tray = null;
let trayActions = null;
let trayMenuParams = null;
/** @type {Electron.NativeImage | null} */
let baseTrayImage = null;
/** @type {{ width: number, height: number, bgra: Buffer } | null} */
let baseTrayBitmap = null;
/** @type {{ image?: Electron.NativeImage, tooltip?: string } | null | undefined} */
let pendingTrayBadge;

/** @param {{ image?: Electron.NativeImage, tooltip?: string } | null} indicator */
function applyTrayBadge(indicator) {
  if (!tray) return;
  if (!indicator) {
    if (baseTrayImage && !baseTrayImage.isEmpty()) {
      tray.setImage(baseTrayImage);
    }
    tray.setToolTip('Wisle');
    return;
  }
  if (indicator.image && !indicator.image.isEmpty()) {
    tray.setImage(indicator.image);
  } else if (baseTrayImage && !baseTrayImage.isEmpty()) {
    tray.setImage(baseTrayImage);
  }
  tray.setToolTip(typeof indicator.tooltip === 'string' && indicator.tooltip ? indicator.tooltip : 'Wisle');
}

/**
 * Size a full-bleed source icon for the platform's system tray / menu bar.
 * On macOS, builds a multi-representation 18x18 pt NativeImage (1x 18px + 2x 36px)
 * so the menu bar icon stays properly proportioned and crisp on Retina displays.
 * @param {Electron.NativeImage | null | undefined} image
 * @param {{ platform?: string, nativeImageModule?: typeof nativeImage }} [options]
 * @returns {Electron.NativeImage | null}
 */
function resizeTrayImage(image, { platform = process.platform, nativeImageModule = nativeImage } = {}) {
  if (!image || image.isEmpty()) {
    return null;
  }
  if (platform === 'win32') {
    const resized = image.resize({ width: WIN32_TRAY_ICON_SIZE, height: WIN32_TRAY_ICON_SIZE });
    return resized && !resized.isEmpty() ? resized : null;
  }
  if (platform === 'darwin') {
    const img1x = image.resize({
      width: DARWIN_TRAY_ICON_SIZE,
      height: DARWIN_TRAY_ICON_SIZE,
      quality: 'best',
    });
    if (!img1x || img1x.isEmpty()) {
      return null;
    }
    if (
      typeof nativeImageModule?.createEmpty === 'function'
      && typeof img1x.toPNG === 'function'
    ) {
      const img2x = image.resize({
        width: DARWIN_TRAY_ICON_SIZE * 2,
        height: DARWIN_TRAY_ICON_SIZE * 2,
        quality: 'best',
      });
      const multi = nativeImageModule.createEmpty();
      if (multi && typeof multi.addRepresentation === 'function' && img2x && !img2x.isEmpty()) {
        multi.addRepresentation({
          scaleFactor: 1,
          width: DARWIN_TRAY_ICON_SIZE,
          height: DARWIN_TRAY_ICON_SIZE,
          buffer: img1x.toPNG(),
        });
        multi.addRepresentation({
          scaleFactor: 2,
          width: DARWIN_TRAY_ICON_SIZE * 2,
          height: DARWIN_TRAY_ICON_SIZE * 2,
          buffer: img2x.toPNG(),
        });
        if (!multi.isEmpty()) {
          return multi;
        }
      }
    }
    return img1x;
  }
  return image;
}

function loadBaseTrayImage() {
  let image = iconImage();
  if (!image || image.isEmpty()) {
    image = nativeImage.createFromPath(assetFile('icon.svg'));
  }
  baseTrayImage = resizeTrayImage(image);
  baseTrayBitmap = null;
  if (baseTrayImage && typeof baseTrayImage.getSize === 'function' && typeof baseTrayImage.toBitmap === 'function') {
    const size = baseTrayImage.getSize();
    const bgra = baseTrayImage.toBitmap();
    if (size.width > 0 && size.height > 0 && bgra.length === size.width * size.height * 4) {
      baseTrayBitmap = { width: size.width, height: size.height, bgra };
    }
  }
}

function createTray({
  onShow,
  onOpenLauncher,
  onRestart,
  onQuit,
  onPetToggle,
  petEnabled,
  onBgDesktop = /** @type {(() => void) | undefined} */ (undefined),
  onManageCommand = /** @type {(() => void) | undefined} */ (undefined),
  manageCommandLabel = /** @type {string | (() => string) | undefined} */ (undefined),
  updateLabel,
  onUpdate,
}) {
  if (tray) {
    return tray;
  }

  loadBaseTrayImage();

  trayActions = {
    show: onShow || (() => showMain()),
    openLauncher: onOpenLauncher || (() => {}),
    settings: () => { openHarnessSettings(); },
    marketplace: () => { openMarketplace(); },
    restart: onRestart,
    quit: onQuit,
    petToggle: onPetToggle || (() => {}),
    ...(typeof onManageCommand === 'function' ? { manageCommand: onManageCommand } : {}),
  };
  tray = new Tray(baseTrayImage || nativeImage.createEmpty());
  tray.setToolTip('Wisle');
  trayMenuParams = {
    onShow: trayActions.show,
    onOpenLauncher: trayActions.openLauncher,
    onSettings: trayActions.settings,
    onMarketplace: trayActions.marketplace,
    onRestart,
    onQuit,
    onPetToggle: trayActions.petToggle,
    petEnabled,
    onBgDesktop,
    onManageCommand,
    manageCommandLabel,
    updateLabel,
    onUpdate,
  };
  refreshTrayMenu();
  tray.on('click', () => trayActions.show());
  if (pendingTrayBadge !== undefined) {
    applyTrayBadge(pendingTrayBadge);
    pendingTrayBadge = undefined;
  }
  return tray;
}

function getBaseTrayIcon() {
  return baseTrayBitmap;
}

/** @param {{ image?: Electron.NativeImage, tooltip?: string } | null} indicator */
function setTrayBadge(indicator) {
  if (!tray) {
    pendingTrayBadge = indicator ?? null;
    return;
  }
  applyTrayBadge(indicator ?? null);
}

// The template's `checked: petEnabled()` is a build-time snapshot — toggles
// that bypass this menu (the pet's own 隐藏 row, the settings page) leave a
// stale check behind, so the pet manager pings us to rebuild on every flip.
function refreshTrayMenu() {
  if (!tray || !trayMenuParams) {
    return;
  }
  tray.setContextMenu(Menu.buildFromTemplate(trayMenuTemplate(trayMenuParams)));
}

function invokeTrayAction(name) {
  const action = trayActions && trayActions[name];
  if (typeof action !== 'function') {
    throw new Error(`Tray action is not registered: ${name}`);
  }
  return action();
}

function destroyTray() {
  if (!tray) return;
  try {
    tray.destroy();
  } catch {
    // Tray already destroyed during app shutdown.
  }
  tray = null;
  trayActions = null;
  trayMenuParams = null;
  baseTrayImage = null;
  baseTrayBitmap = null;
  pendingTrayBadge = undefined;
}

module.exports = {
  DARWIN_TRAY_ICON_SIZE,
  WIN32_TRAY_ICON_SIZE,
  resizeTrayImage,
  createTray,
  destroyTray,
  getBaseTrayIcon,
  setTrayBadge,
  refreshTrayMenu,
  invokeTrayAction,
};
