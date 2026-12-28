'use strict';

const { sleep, waitUntil, pageEval, pageEvalHelpers } = require('../../core');
const { clickNamed } = require('./workspace');
/** @import { QaWebContents, QaRecorder } from '../../core/page-globals' */

// Snapshot presence alone does not mean the controls have finished mounting.
/** @param {QaWebContents} wc @param {number} [timeoutMs] @param {'menu' | 'models'} [entry] */
function probeSignedOutAccountMenu(wc, timeoutMs = 5_000, entry = 'menu') {
  return waitUntil(() => pageEvalHelpers(wc, ({ dshShown, dshFind, dshDialogNamed }, source) => {
    const dialog = dshDialogNamed('^设置$|^settings$');
    const models = dialog?.querySelector('[data-dsh-settings-section="models"]');
    const menu = source === 'models'
      ? models?.getAttribute('aria-current') === 'true' && dialog?.querySelector('section[aria-label="DeepSeek 账号"], section[aria-label="DeepSeek account"]')
      : Array.from(document.querySelectorAll('[role="menu"]')).find((el) =>
        dshShown(el) && (dshFind('^account settings$|^账号设置$', el) || dshFind('^sign in$|^登录$|^contact us$|^联系我们$', el)));
    if (!menu || !dshShown(menu)) return null;
    const [accountManage, signIn, contact] = [
      '^account settings$|^账号设置$',
      '^sign in$|^登录$',
      '^contact us$|^联系我们$',
    ].map((re) => {
      const control = dshFind(re, menu);
      return Boolean(control && !control.disabled);
    });
    const settings = Boolean(dshFind('^settings|^设置', menu));
    const ok = (source === 'menu' && settings && accountManage) || (signIn && contact);
    const detail = accountManage ? `settings=${settings} accountManage=${accountManage}` : `signIn=${signIn} contact=${contact}`;
    return { ok, settings, accountManage, signIn, contact, detail };
  }, entry), timeoutMs, 200, (state) => Boolean(state?.ok));
}

/** @param {QaWebContents} wc @param {number} [timeoutMs] */
function probeAppearanceControls(wc, timeoutMs = 10_000) {
  return waitUntil(() => pageEvalHelpers(wc, ({ dshDialogNamed, dshHeading, dshFind }) => {
    const dialog = dshDialogNamed('^设置$|^settings$');
    if (!dialog) return null;
    const nav = document.querySelector('[data-dsh-settings-section="appearance"]');
    const text = dialog.innerText || '';
    return {
      nav: nav?.getAttribute('aria-current') === 'true',
      heading: Boolean(dshHeading('wallpaper|壁纸', dialog)),
      choose: Boolean(dshFind('choose image|选择图片', dialog)),
      browse: Boolean(dshFind('browse gallery|浏览图库', dialog)),
      bingDaily: /Bing daily wallpapers|Bing 每日壁纸/.test(text),
      catalogUrls: /Wallpaper catalog URLs|壁纸目录地址/.test(text),
      placeholder: Boolean(dialog.querySelector('input[placeholder="https://example.com/wallpapers.json"]')),
    };
  }), timeoutMs, 200, (state) => state?.nav && state?.heading && state?.choose && state?.browse);
}

/**
 * Wait for active wallpaper adjustment sliders (`Wallpaper blur` / `Pixelation`).
 * @param {QaWebContents} wc
 * @param {{ requirePixelation?: boolean, timeoutMs?: number }} [opts]
 * @returns {Promise<boolean>}
 */
async function probeWallpaperSliders(wc, { requirePixelation = true, timeoutMs = 8_000 } = {}) {
  const ready = await waitUntil(() => pageEvalHelpers(wc, ({ dshDialog, dshFind }, /** @type {boolean} */ needPixelation) => {
    const dialog = dshDialog();
    const hasBlur = Boolean(dialog && dshFind('壁纸柔焦|wallpaper blur|毛玻璃|frosted glass', dialog));
    return hasBlur && (!needPixelation || Boolean(dshFind('像素化|pixelation', dialog))) ? true : null;
  }, requirePixelation), timeoutMs);
  return Boolean(ready);
}

/** @param {Electron.WebContents} wc @param {QaRecorder} rec */
async function walkAppearanceThemeAndLocalCrop(wc, rec) {
  const lightClicked = await clickNamed(wc, '^浅色$|^light$');
  await sleep(250);
  const darkClicked = await clickNamed(wc, '^深色$|^dark$');
  await sleep(250);
  const scheme = await pageEvalHelpers(wc, ({ dshDialog, dshLabel, dshFind }) => {
    const dialog = dshDialog();
    const pressed = dialog
      ? Array.from(dialog.querySelectorAll('[aria-pressed="true"]')).map((el) => dshLabel(el)).slice(0, 4)
      : [];
    return { light: Boolean(dshFind('^浅色$|^light$', dialog)), dark: Boolean(dshFind('^深色$|^dark$', dialog)), pressed };
  });
  rec(
    'appearance.themeSwitch',
    Boolean(lightClicked && darkClicked && scheme?.dark),
    `light=${lightClicked}; dark=${darkClicked}; pressed=${(scheme?.pressed || []).join(',')}`,
  );

  const localPicked = await pageEvalHelpers(wc, ({ dshDialog, dshAssignFile, dshQaPngFile }) => {
    const dialog = dshDialog();
    const input = /** @type {HTMLInputElement | null} */ (dialog && dialog.querySelector('input[type="file"][accept*="image"]'));
    if (!input) return false;
    return dshAssignFile(input, dshQaPngFile());
  });
  const cropOpened = localPicked
    ? await waitUntil(() => pageEvalHelpers(wc, ({ dshDialogNamed }) => Boolean(dshDialogNamed('调整壁纸|adjust wallpaper|crop wallpaper|crop'))), 8_000)
    : false;
  if (cropOpened) {
    await clickNamed(wc, '使用此图片|use this image|^use$');
  }
  const frostAfterLocal = await probeWallpaperSliders(wc, { requirePixelation: false });
  rec(
    'appearance.localCrop',
    Boolean(localPicked && (cropOpened || frostAfterLocal)),
    localPicked ? (cropOpened ? 'crop confirmed' : (frostAfterLocal ? 'sliders without crop dialog' : 'file assigned, crop missing')) : 'file input missing',
  );
  return frostAfterLocal;
}

/** @param {Electron.WebContents} wc @param {(section: string) => Promise<unknown>} openSettings @param {() => Promise<void>} dismiss @param {QaRecorder} rec */
async function walkAccountAndAppearance(wc, openSettings, dismiss, rec) {
  await dismiss();
  // The official desktop profile presents its account card in Models. A
  // profile with a dedicated launcher must still provide the complete menu.
  const entry = await pageEvalHelpers(wc, ({ dshFind, dshShown }) => {
    const menu = dshFind('^account menu|^account (?:&|and) settings menu|^账号菜单|^账号与设置菜单');
    if (menu) {
      menu.click();
      return 'menu';
    }
    const settings = document.querySelector('[data-dsh-settings-trigger]');
    return settings && dshShown(settings) ? 'models' : null;
  });
  const accountLauncher = entry === 'menu' || (entry === 'models' && Boolean(await openSettings('models')));
  rec('account.launcher', accountLauncher, accountLauncher ? entry : 'desktop account launcher missing');
  const accountMenu = accountLauncher && entry ? await probeSignedOutAccountMenu(wc, 8_000, entry) : null;
  rec('account.signedOutMenu', Boolean(accountMenu?.ok), accountMenu?.detail || 'account menu missing');
  await dismiss();
  const settingsTrigger = await pageEval(wc, () =>
    Boolean(document.querySelector('[data-dsh-settings-trigger]')));
  rec('settings.trigger', settingsTrigger, '');

  const appearanceOpened = await openSettings('appearance');
  const appearance = await probeAppearanceControls(wc);
  rec('appearance.choose', Boolean(appearanceOpened && appearance?.choose), appearanceOpened ? '' : 'settings did not open');
  rec('appearance.browse', Boolean(appearance?.browse), '');
  const hasSourceDump = Boolean(appearance?.bingDaily || appearance?.catalogUrls || appearance?.placeholder);
  rec('appearance.noSourceDump', Boolean(appearance && !hasSourceDump), hasSourceDump ? 'Appearance still lists gallery sources' : '');

  const frostAfterLocal = await walkAppearanceThemeAndLocalCrop(wc, rec);
  return { appearance, frostAfterLocal };
}

/** @param {Electron.WebContents} wc @param {boolean} frostAfterLocal @param {QaRecorder} rec */
async function walkBingGallerySelection(wc, frostAfterLocal, rec) {
  await clickNamed(wc, '^必应$|^bing$');
  const thumbReady = await waitUntil(() => pageEvalHelpers(wc, ({ dshDialogNamed, dshShown }) => {
    const galleryDialog = dshDialogNamed('browse gallery|浏览图库');
    const img = galleryDialog && galleryDialog.querySelector('img');
    const btn = img && img.closest('button');
    return btn && !btn.disabled && dshShown(btn) ? true : null;
  }), 35_000);
  if (!thumbReady) {
    const status = await pageEvalHelpers(wc, ({ dshDialogNamed }) => {
      const galleryDialog = dshDialogNamed('browse gallery|浏览图库');
      const node = galleryDialog && galleryDialog.querySelector('[role="status"]');
      return node ? String(node.textContent || '').slice(0, 120) : 'no status';
    });
    rec('gallery.confirmSet', false, `Bing thumbnails did not load (${status || 'empty'})`);
    return;
  }
  await pageEvalHelpers(wc, ({ dshDialogNamed, dshFind }) => {
    const galleryDialog = dshDialogNamed('browse gallery|浏览图库');
    const star = galleryDialog && dshFind('收藏这张|favorite this image', galleryDialog);
    if (star) star.click();
    const card = galleryDialog && galleryDialog.querySelector('button img');
    const btn = card && card.closest('button');
    if (btn && !btn.disabled) btn.click();
    return Boolean(btn);
  });
  const confirm = await waitUntil(() => pageEvalHelpers(wc, ({ dshDialogNamed }) =>
    Boolean(dshDialogNamed('将这张图设为壁纸|set this image as wallpaper'))), 8_000);
  if (confirm) await clickNamed(wc, '设为壁纸|set wallpaper');
  const cropAfterGallery = await waitUntil(() => pageEvalHelpers(wc, ({ dshDialogNamed }) =>
    Boolean(dshDialogNamed('调整壁纸|adjust wallpaper|crop wallpaper|crop'))), 20_000);
  if (cropAfterGallery) await clickNamed(wc, '使用此图片|use this image|^use$');
  rec(
    'gallery.confirmSet',
    Boolean(confirm && (cropAfterGallery || frostAfterLocal)),
    confirm ? (cropAfterGallery ? 'Bing confirmed and cropped' : 'Bing confirmed') : 'confirm dialog missing',
  );
}

/** @param {Electron.WebContents} wc @param {QaRecorder} rec */
async function walkWallhavenSfwTab(wc, rec) {
  await clickNamed(wc, 'wallhaven|Wallhaven');
  const wallhaven = await waitUntil(() => pageEvalHelpers(wc, ({ dshDialogNamed, dshFind }) => {
    const galleryDialog = dshDialogNamed('browse gallery|浏览图库');
    if (!galleryDialog) return null;
    const text = galleryDialog.innerText || '';
    return {
      tab: /wallhaven/i.test(text),
      sfw: Boolean(dshFind('常规|general', galleryDialog)),
      r18: /R18|NSFW|purity/i.test(text),
    };
  }), 8_000, 200, (state) => state?.tab || state?.sfw || state?.r18);
  rec(
    'gallery.wallhavenSfw',
    Boolean(wallhaven?.tab || wallhaven?.sfw) && !wallhaven?.r18,
    wallhaven?.r18 ? 'R18/NSFW copy present' : (wallhaven?.sfw ? 'SFW chips' : 'Wallhaven tab missing'),
  );
}

/** @param {Electron.WebContents} wc @param {(section: string) => Promise<unknown>} openSettings @param {() => Promise<void>} dismiss @param {{ browse?: boolean } | null} appearance @param {boolean} frostAfterLocal @param {QaRecorder} rec */
async function walkGalleryAndFrost(wc, openSettings, dismiss, appearance, frostAfterLocal, rec) {
  if (appearance?.browse) {
    await clickNamed(wc, 'browse gallery|浏览图库');
  }
  const gallery = await waitUntil(() => pageEvalHelpers(wc, ({ dshDialogNamed, dshFind }) => {
    const galleryDialog = dshDialogNamed('browse gallery|浏览图库');
    if (!galleryDialog) return null;
    return {
      sources: Boolean(dshFind('^sources$|^图源$', galleryDialog)),
      items: (galleryDialog.innerText || '').slice(0, 80),
    };
  }), 15_000, 200, (state) => state?.sources);
  rec('gallery.dialog', Boolean(gallery), gallery ? '' : 'browse gallery dialog missing');
  rec('gallery.sources', Boolean(gallery?.sources), gallery?.sources ? '' : 'Sources missing — wallpaper shell inject?');

  if (gallery?.sources) {
    await clickNamed(wc, '^sources$|^图源$');
    const sourcesPane = await waitUntil(() => pageEvalHelpers(wc, ({ dshDialogNamed, dshFind }) => {
      const galleryDialog = dshDialogNamed('browse gallery|浏览图库');
      if (!galleryDialog) return null;
      return {
        addSource: Boolean(dshFind('add source|新增图源', galleryDialog)),
        hint: /Categories come from here|分类来自这里/i.test(galleryDialog.innerText || ''),
      };
    }), 8_000, 200, (state) => state?.addSource);
    rec('gallery.addSource', Boolean(sourcesPane?.addSource), sourcesPane?.hint ? 'hint visible' : '');
    await clickNamed(wc, 'back to gallery|返回图库');
    await sleep(300);
  } else {
    rec('gallery.addSource', false, 'sources control missing');
  }

  await walkWallhavenSfwTab(wc, rec);
  await walkBingGallerySelection(wc, frostAfterLocal, rec);

  await dismiss();
  await sleep(400);
  await openSettings('appearance');
  const frost = await probeWallpaperSliders(wc, { requirePixelation: true });
  rec(
    'appearance.frost',
    Boolean(frost || frostAfterLocal),
    frost ? 'frost+pixelate after wallpaper' : (frostAfterLocal ? 'frost after local crop' : 'sliders missing'),
  );
  await dismiss();
  await sleep(300);
}

module.exports = {
  probeSignedOutAccountMenu,
  probeAppearanceControls,
  probeWallpaperSliders,
  walkAccountAndAppearance,
  walkGalleryAndFrost,
};
