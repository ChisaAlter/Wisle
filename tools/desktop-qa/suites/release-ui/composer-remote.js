'use strict';

const { REMOTE_FEATURE_ENABLED } = require('../../../../src/main/config');
const { recordDesktopTabsGeometry } = require('../../../../src/main/desktop-tabs-geometry-guard');
const { sleep, waitUntil, pageEval, pageEvalHelpers, summarizeRemoteQaDetail } = require('../../core');
const {
  typeIntoComposer,
  clickNewSession,
  clickNamed,
  pressEnter,
  openComposerModelMenu,
  closeComposerModelMenu,
  waitForComposerIdle,
  waitForComposerSubmission,
  clickComposerSend,
} = require('./workspace');
/** @import { QaWebContents, QaRecorder, ReleaseUiWalkHelpers } from '../../core/page-globals' */

/** @param {Electron.WebContents} wc */
function probeDesktopSessionMenus(wc) {
  return pageEvalHelpers(wc, ({ dshShown, dshFind }) => {
    const ordinary = Array.from(document.querySelectorAll('[data-chat-flow-kind="user"]')).some(dshShown);
    const bar = document.querySelector('#dshd-shell-titlebar-trailing');
    const headers = [bar, ...Array.from(document.querySelectorAll('header')).filter((header) =>
      header.querySelector('[data-conversation-header-leading]'))].filter(Boolean);
    const more = headers.some((header) => Boolean(dshFind('^more actions$|^更多操作$', header)));
    const extraShortcut = Boolean(bar && dshFind('session log|会话日志|Session 日志', bar));
    return { ordinary, more, extraShortcut };
  });
}

/** @param {Electron.WebContents} wc */
async function probeSessionExport(wc) {
  if (!await waitForComposerIdle(wc, 10_000, '/export')) return false;
  let started = false;
  const onDownload = (/** @type {Electron.Event} */ event, /** @type {Electron.DownloadItem} */ item,
    /** @type {Electron.WebContents} */ owner) => {
    if (owner !== wc || !new URL(item.getURL()).pathname.endsWith('/api/session.export')) return;
    event.preventDefault();
    started = /^dsh-session-.*\.zip$/.test(item.getFilename());
  };
  wc.session.on('will-download', onDownload);
  try {
    return Boolean(await clickComposerSend(wc) && await waitUntil(() => started, 5_000));
  } finally {
    wc.session.removeListener('will-download', onDownload);
  }
}

/** Verify the current account entry or its documented sidebar fallback. */
/** @param {QaWebContents} wc @param {number} [timeoutMs] */
async function probeRemoteEntry(wc, timeoutMs = 5_000) {
  const entry = await pageEvalHelpers(wc, ({ dshFind, dshShown }) => {
    const account = dshFind('^account menu|^account (?:&|and) settings menu|^账号菜单|^账号与设置菜单');
    const footer = /** @type {HTMLElement | null} */ (document.querySelector('[data-dsh-remote-trigger], [data-sidebar-action="remote"]'));
    const footerShown = Boolean(footer && dshShown(footer));
    /** @param {HTMLElement} button */
    function fitsDock(button) {
      const dock = button.closest('[data-dsh-sidebar-dock="true"]');
      if (!dock) return true;
      const bounds = dock.getBoundingClientRect();
      const box = button.getBoundingClientRect();
      const icon = button.querySelector('svg')?.getBoundingClientRect();
      return Boolean(button.getAttribute('aria-label')?.trim()
        && box.width === 28 && box.height === 28
        && box.x >= bounds.x && box.y >= bounds.y
        && box.x + box.width <= bounds.x + bounds.width && box.y + box.height <= bounds.y + bounds.height
        && icon && icon.width >= 16 && icon.height >= 16
        && icon.width <= box.width && icon.height <= box.height
        && Math.abs(icon.x + icon.width / 2 - box.x - box.width / 2) <= 0.5
        && Math.abs(icon.y + icon.height / 2 - box.y - box.height / 2) <= 0.5);
    }
    const dockFits = !footer || !footerShown || fitsDock(footer);
    if (account) account.click();
    else if (footer && footerShown) footer.click();
    return { account: Boolean(account), footerShown, dockFits };
  });
  let menuEntry = false;
  if (entry.account) {
    menuEntry = Boolean(await waitUntil(() => pageEvalHelpers(wc, ({ dshShown, dshFind }) => {
      const menu = Array.from(document.querySelectorAll('[role="menu"]')).find(dshShown);
      const remote = menu && dshFind('^remote connection$|^远程连接$', menu);
      if (!remote || remote.disabled) return null;
      remote.click();
      return true;
    }), timeoutMs));
  }
  const popup = Boolean((entry.account ? menuEntry : entry.footerShown) && await waitUntil(() =>
    pageEvalHelpers(wc, ({ dshShown, dshLabel, dshHeading }) => {
      const panel = document.querySelector('[data-dsh-remote-panel]');
      return panel && dshShown(panel) && panel.getAttribute('role') === 'dialog'
        && /^remote connection$|^远程连接$/i.test(dshLabel(panel)) && dshHeading('^remote connection$|^远程连接$', panel) ? true : null;
    }), timeoutMs));
  return {
    ok: REMOTE_FEATURE_ENABLED
      ? popup && (entry.account ? menuEntry && !entry.footerShown : entry.footerShown && entry.dockFits)
      : !menuEntry && !entry.footerShown && !popup,
    detail: `account=${entry.account} footer=${entry.footerShown} menu=${menuEntry} popup=${popup} dockFits=${entry.dockFits}`,
  };
}

/** @param {Electron.WebContents} wc @param {string} label */
async function pingComposerEffort(wc, label) {
  const menu = await openComposerModelMenu(wc);
  if (!menu) return `menu closed before ${label}`;
  const effortOpen = await pageEvalHelpers(wc, ({ dshShown, dshLabel }) => {
    const item = /** @type {HTMLButtonElement | undefined} */ (Array.from(document.querySelectorAll('[role="menu"] [role="menuitem"]')).find((el) =>
      dshShown(el) && /推理等级|^effort/i.test(dshLabel(el))));
    if (!item || item.disabled) return false;
    item.click();
    return true;
  });
  if (!effortOpen) return `effort pane missing before ${label}`;
  const clicked = await waitUntil(() => pageEvalHelpers(wc, ({ dshShown, dshLabel }, want) => {
    const radio = /** @type {HTMLButtonElement | undefined} */ (Array.from(document.querySelectorAll('[role="menu"] [role="menuitemradio"]')).find((el) =>
      dshShown(el) && dshLabel(el).replace(/\s+/g, ' ').trim() === want));
    if (!radio || radio.disabled) return null;
    radio.click();
    return true;
  }, label), 6_000);
  if (!clicked) return `effort ${label} not clickable`;
  const selected = await waitUntil(() => pageEvalHelpers(wc, ({ composerModelTrigger }, want) => {
    const trigger = composerModelTrigger();
    const aria = (trigger && trigger.getAttribute('aria-label')) || '';
    return aria.includes(want) ? true : null;
  }, label), 8_000);
  if (!selected) return `effort ${label} did not settle`;
  const pingText = `只回复一个词：ok（${label}）`;
  if (!await typeIntoComposer(wc, pingText)) return `composer rejected ping for ${label}`;
  const sent = await clickComposerSend(wc);
  if (!sent) await pressEnter(wc);
  const settled = await waitForComposerSubmission(wc, pingText);
  if (settled === 'engaged') {
    if (await waitForComposerIdle(wc, 20_000, pingText)) return '';
    await pageEvalHelpers(wc, ({ dshFind }) => {
      const stop = dshFind('stop generating|停止生成|deep diving|深潜');
      if (stop && !stop.disabled) stop.click();
      return true;
    });
    const idleAfterStop = await waitForComposerIdle(wc, 10_000, pingText);
    return idleAfterStop ? '' : `composer did not become idle after stopping ${label}`;
  }
  return settled === 'idle' ? '' : `ping for ${label} had no accepted user echo and ready composer`;
}

/**
 * TC-MODEL-004: open the composer Model / Effort menu and switch two reasoning levels.
 * @param {Electron.WebContents} wc
 * @param {{ pressEscape?: Function }} helpers
 * @returns {Promise<{ ok: boolean, detail: string }>}
 */
async function switchComposerThinking(wc, helpers) {
  if (!await openComposerModelMenu(wc)) {
    return { ok: true, detail: 'N/A: composer model menu missing' };
  }
  const effortRow = await pageEvalHelpers(wc, ({ dshLabel, dshShown }) => {
    const item = /** @type {HTMLButtonElement | undefined} */ (Array.from(document.querySelectorAll('[role="menu"] [role="menuitem"]')).find((el) => {
      const label = dshLabel(el);
      return dshShown(el) && /推理等级|^effort/i.test(label);
    }));
    if (!item || item.disabled) return '';
    item.click();
    return dshLabel(item).slice(0, 80);
  });
  if (!effortRow) {
    await closeComposerModelMenu(wc, helpers.pressEscape);
    return { ok: true, detail: 'N/A: gateway did not expose reasoning efforts' };
  }
  const choices = await waitUntil(() => pageEvalHelpers(wc, ({ dshShown, dshLabel }) => {
    const radios = Array.from(document.querySelectorAll('[role="menu"] [role="menuitemradio"]'))
      .filter(dshShown)
      .map((el) => ({
        label: dshLabel(el).replace(/\s+/g, ' ').trim(),
        checked: el.getAttribute('aria-checked') === 'true',
      }));
    return radios.length ? radios : null;
  }), 6_000);
  if (!choices || choices.length < 2) {
    await closeComposerModelMenu(wc, helpers.pressEscape);
    return { ok: true, detail: `N/A: fewer than two effort rows (${JSON.stringify(choices || [])})` };
  }
  const unchecked = choices.filter((row) => !row.checked);
  const first = unchecked[0] || choices[0];
  const second = choices.find((row) => row.label !== first.label) || choices[1];
  const picked = [first, second];
  await closeComposerModelMenu(wc, helpers.pressEscape);

  const errors = [];
  for (const row of picked) {
    const error = await pingComposerEffort(wc, row.label);
    if (error) errors.push(error);
  }
  await closeComposerModelMenu(wc, helpers.pressEscape);
  return {
    ok: errors.length === 0,
    detail: errors.length
      ? errors.join(' | ')
      : `switched ${picked.map((row) => row.label).join(' → ')}; accepted sends and idle verified; model inference unverified (MISSING_CREDENTIAL is not inference acceptance)`,
  };
}

/** @param {Electron.WebContents} wc @param {ReleaseUiWalkHelpers} helpers @param {() => Promise<void>} dismiss @param {QaRecorder} rec */
async function walkComposerAndFrame(wc, helpers, dismiss, rec) {
  const frame = await pageEval(wc, () => {
    const el = document.querySelector('[data-dsh-frame],[class*="frame"]');
    const grid = el ? getComputedStyle(el).gridTemplateColumns.trim() : '';
    const columns = grid ? grid.split(/\s+/).length : 0;
    const ok = columns === 4 || (Boolean(el?.hasAttribute('data-desktop-tabs')) && columns === 2 && Boolean(el?.querySelector('[class*="workspaceSurface"]')));
    return { ok, grid };
  });
  rec('frame.fourColumn', Boolean(frame?.ok), frame?.grid || 'missing frame');
  await recordDesktopTabsGeometry(pageEval, wc, rec, { expectedMode: 'blank', stepName: 'frame.desktopTabsGeometry' });

  const composer = await pageEvalHelpers(wc, ({ dshShown, dshComposerReady, dshFind }) => {
    const card = document.querySelector('[data-composer-card]');
    return {
      card: dshShown(card),
      textarea: Boolean(card && dshComposerReady()),
      commands: Boolean(dshFind('add files or run commands|添加文件或调用指令', card)),
      send: Boolean(dshFind('send message|发送消息')),
      access: Boolean(dshFind('access mode|访问模式')),
    };
  });
  rec('composer.card', Boolean(composer?.card), '');
  rec('composer.textarea', Boolean(composer?.textarea), '');
  rec('composer.commands', Boolean(composer?.commands), '');
  rec('composer.send', Boolean(composer?.send), composer?.send ? '' : 'no 发送消息 (likely 停止生成 leftover)');
  rec('composer.access', Boolean(composer?.access), '');

  const heroLayout = await pageEval(wc, () => {
    const root = document.querySelector('[data-phase="hero"]');
    const seat = document.querySelector('[data-composer-seat]');
    if (!root) {
      return { phase: document.querySelector('[data-phase]')?.getAttribute('data-phase') || 'none' };
    }
    if (!seat) return { phase: 'hero', ok: false, detail: 'missing composer seat' };
    const column = root.getBoundingClientRect();
    const box = seat.getBoundingClientRect();
    const slack = Math.max(80, column.height * 0.22);
    const delta = Math.abs((box.top + box.bottom) / 2 - (column.top + column.bottom) / 2);
    return {
      phase: 'hero',
      ok: column.height > 240 && delta <= slack,
      colH: Math.round(column.height),
      seatTop: Math.round(box.top),
      delta: Math.round(delta),
      slack: Math.round(slack),
    };
  });
  rec(
    'composer.heroCentered',
    heroLayout.phase !== 'hero' || heroLayout.ok === true,
    heroLayout.phase === 'hero'
      ? `colH=${heroLayout.colH}; seatTop=${heroLayout.seatTop}; delta=${heroLayout.delta}; slack=${heroLayout.slack}`
      : `phase=${heroLayout.phase}`,
  );
  const thinking = await switchComposerThinking(wc, helpers);
  rec('composer.thinkingSwitch', thinking.ok, thinking.detail);
  const hasUserMessage = await pageEvalHelpers(wc, ({ dshShown }) =>
    Array.from(document.querySelectorAll('[data-chat-flow-kind="user"]')).some(dshShown));
  if (!hasUserMessage) {
    const probeText = 'Desktop session export check';
    if (await typeIntoComposer(wc, probeText) && await clickComposerSend(wc)) {
      await waitUntil(() => pageEvalHelpers(wc, ({ dshShown }) =>
        Array.from(document.querySelectorAll('[data-chat-flow-kind="user"]')).some(dshShown)), 10_000);
    }
  }
  await recordDesktopTabsGeometry(pageEval, wc, rec, { expectedMode: 'active', stepName: 'frame.desktopTabsGeometry.active', probeOverflowMenu: true });
  const { ordinary, more, extraShortcut } = await probeDesktopSessionMenus(wc);
  const exportStarted = ordinary && await probeSessionExport(wc);
  rec('titlebar.sessionLog', ordinary && !more && !extraShortcut && exportStarted,
    `ordinary=${ordinary} more=${more} extraShortcut=${extraShortcut} exportStarted=${exportStarted}`);
  await dismiss();
  await clickNewSession(wc);
  await waitUntil(() => pageEvalHelpers(wc, ({ dshComposerReady, dshFind }) => (
    dshComposerReady() && dshFind('send message|发送消息') ? true : null
  )), 12_000);
}

/** @param {Electron.WebContents} wc @param {QaRecorder} rec */
async function walkComposerTriggerGuards(wc, rec) {
  await typeIntoComposer(wc, '$fo');
  await sleep(500);
  const skillMenu = await pageEvalHelpers(wc, ({ dshFind, dshShown, dshComposerText }) => ({
    foo: Boolean(dshFind('foo-skill')),
    menuitem: Boolean(document.querySelector('[role="menuitem"]') && dshShown(document.querySelector('[role="menuitem"]'))),
    typed: dshComposerText(),
  }));
  rec(
    'composer.skillMenuAbsent',
    !skillMenu?.foo && skillMenu?.typed === '$fo',
    skillMenu?.foo
      ? 'foo-skill menu opened'
      : `typed=${skillMenu?.typed || ''}; menuitem=${Boolean(skillMenu?.menuitem)}`,
  );

  await typeIntoComposer(wc, '@');
  await sleep(700);
  const pathSource = await pageEvalHelpers(wc, ({ dshComposerText }) => ({
    pathRows: document.querySelectorAll('[data-source="path"]').length,
    typed: dshComposerText(),
  }));
  rec(
    'composer.pathSourceAbsent',
    pathSource?.pathRows === 0,
    pathSource?.pathRows
      ? `desktop path source rows=${pathSource.pathRows}`
      : `typed=${pathSource?.typed || ''}`,
  );
  await typeIntoComposer(wc, '');
}

/** @param {Electron.WebContents} wc @param {ReleaseUiWalkHelpers} helpers @param {() => Promise<void>} dismiss @param {QaRecorder} rec */
async function walkComposerTriggersAndRemote(wc, helpers, dismiss, rec) {
  await walkComposerTriggerGuards(wc, rec);

  const remoteSnap = typeof helpers.probeRemote === 'function' ? await helpers.probeRemote() : null;
  rec(
    'remote.available',
    remoteSnap != null && remoteSnap.enabled === false && remoteSnap.listening !== true
      && (REMOTE_FEATURE_ENABLED ? remoteSnap.available === true : remoteSnap.available === false),
    remoteSnap ? summarizeRemoteQaDetail(remoteSnap) : 'helpers.probeRemote missing',
  );
  rec(
    'remote.notListening',
    remoteSnap != null && remoteSnap.listening !== true,
    remoteSnap ? `listening=${remoteSnap.listening}` : 'helpers.probeRemote missing',
  );
  const remoteEntry = await probeRemoteEntry(wc);
  rec(
    'remote.footerPresent',
    remoteEntry.ok,
    REMOTE_FEATURE_ENABLED ? remoteEntry.detail : `parked hidden; ${remoteEntry.detail}`,
  );
  await dismiss();

  const commandsClicked = await clickNamed(wc, 'add files or run commands|添加文件或调用指令');
  if (commandsClicked) {
    const menu = await waitUntil(() => pageEval(wc, () =>
      Boolean(document.querySelector('[role="listbox"], [role="menu"]'))), 3_000);
    rec('composer.commandsMenu', Boolean(menu), menu ? 'opened' : 'no menu', true);
    await dismiss();
  } else {
    rec('composer.commandsMenu', true, 'commands disabled or missing', true);
  }
}

module.exports = {
  probeDesktopSessionMenus,
  probeSessionExport,
  probeRemoteEntry,
  switchComposerThinking,
  walkComposerAndFrame,
  walkComposerTriggersAndRemote,
};
