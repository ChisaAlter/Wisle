'use strict';

const { buildSettingsSectionScript } = require('../../../../src/main/settings-jump');
const { ensureDesktopOverflowMenu } = require('../../../../src/main/smoke/titlebar-probe');
const {
  PAGE_HELPERS,
  sleep,
  waitUntil,
  pageEvalHelpers,
  makeRecorder,
  summarizeRemoteQaDetail,
} = require('../../core');
const {
  typeIntoComposer,
  clickNewSession,
  waitForComposerIdle,
  waitForComposerSubmission,
  connectConfiguredWorkspace,
} = require('./workspace');
const {
  probeDesktopSessionMenus,
  probeRemoteEntry,
  walkComposerAndFrame,
  walkComposerTriggersAndRemote,
} = require('./composer-remote');
const {
  probeGitCommitMenu,
  walkTitlebarAndTerminal,
} = require('./titlebar-terminal');
const {
  walkRightbarAndFiles,
  walkGitCommit,
  walkSecondaryRightTabs,
} = require('./rightbar-surfaces');
const {
  probeSignedOutAccountMenu,
  probeAppearanceControls,
  probeWallpaperSliders,
  walkAccountAndAppearance,
  walkGalleryAndFrost,
} = require('./appearance-gallery');
const {
  walkCloudAccount,
  walkModelsSection,
  walkMcpAndSkills,
  walkPluginsAndMarket,
  walkUsageFeaturesInterface,
} = require('./settings-sections');
/** @import { QaStep, ReleaseUiWalkHelpers, ReleaseUiWalkResult } from '../../core/page-globals' */

const QA_REQUIRED_STEPS = [
  'workspace.picker',
  'workspace.connected',
  'frame.fourColumn',
  'composer.card',
  'composer.textarea',
  'composer.commands',
  'composer.send',
  'composer.access',
  'composer.heroCentered',
  'composer.thinkingSwitch',
  'composer.skillMenuAbsent',
  'composer.pathSourceAbsent',
  'remote.available',
  'remote.notListening',
  'remote.footerPresent',
  'titlebar.sessionLog',
  'titlebar.branch',
  'titlebar.commit',
  'titlebar.git',
  'titlebar.terminal',
  'titlebar.surfaces',
  'titlebar.windowControls',
  'titlebar.branchMenu',
  'titlebar.gitMenu',
  'terminal.drawer',
  'terminal.new',
  'rightbar.open',
  'rightbar.legacyDormant',
  'files.panel',
  'files.tabCloseRight',
  'files.search',
  'files.readme',
  'files.note',
  'files.mentionVisible',
  'files.mentionAppended',
  'git.commit',
  'agents.panel',
  'agents.empty',
  'diff.panel',
  'browser.panel',
  'browser.url',
  'terminal.surface',
  'account.launcher',
  'account.signedOutMenu',
  'cloud.signIn',
  'cloud.external',
  'settings.trigger',
  'models.heading',
  'models.customAdd',
  'models.customForm',
  'models.visionPicker',
  'appearance.choose',
  'appearance.browse',
  'appearance.noSourceDump',
  'appearance.themeSwitch',
  'appearance.localCrop',
  'appearance.frost',
  'gallery.dialog',
  'gallery.sources',
  'gallery.addSource',
  'gallery.wallhavenSfw',
  'gallery.confirmSet',
  'mcp.heading',
  'mcp.search',
  'mcp.add',
  'skills.heading',
  'skills.add',
  'plugins.heading',
  'market.section',
  'market.discover',
  'market.installed',
  'usage-stats.section',
  'features.botsRemoved',
  'interface.sessionLogMenu',
  'plugin.botsRemoved',
];

/**
 * Drive one assembled-desktop UI walk against a live harness webContents.
 * Callers must attach the CDP debugger when they need Escape via pressEscape.
 *
 * @param {Electron.WebContents} wc - harness page (BrowserView), not the boot shell.
 * @param {ReleaseUiWalkHelpers} helpers
 * @returns {Promise<ReleaseUiWalkResult>}
 */
async function runReleaseUiWalk(wc, helpers) {
  /** @type {QaStep[]} */
  const steps = [];
  const rec = makeRecorder(steps, { tag: '[DSH_QA]', maxDetail: 400 });

  const dismiss = async () => {
    for (let i = 0; i < 4; i += 1) {
      await helpers.pressEscape(wc);
      await sleep(120);
    }
  };
  const dismissMenu = async () => {
    await dismiss();
    await ensureDesktopOverflowMenu(wc, false);
  };
  const openSettings = async (/** @type {string} */ section) => {
    const opened = await wc.executeJavaScript(buildSettingsSectionScript(section));
    await sleep(400);
    return opened;
  };

  try {
    await dismiss();
    if (helpers.skipWorkspaceConnect) {
      rec('workspace.picker', true, 'connected before titlebar hits');
      rec('workspace.connected', true, helpers.workspacePath || '');
    } else {
      await connectConfiguredWorkspace(wc, helpers, rec);
    }
    await clickNewSession(wc);
    await pageEvalHelpers(wc, ({ dshFind }) => {
      const btn = dshFind('stop generating|停止生成');
      if (btn && !btn.disabled) btn.click();
      return true;
    });
    await waitUntil(() => pageEvalHelpers(wc, ({ dshComposerReady, dshFind }) => (
      dshComposerReady() && dshFind('send message|发送消息') ? true : null
    )), 12_000);

    await walkComposerAndFrame(wc, helpers, dismiss, rec);
    await walkComposerTriggersAndRemote(wc, helpers, dismiss, rec);
    await walkTitlebarAndTerminal(wc, helpers, dismissMenu, rec);
    const filesSnap = await walkRightbarAndFiles(wc, helpers, rec);
    await walkGitCommit(wc, helpers, dismiss, dismissMenu, rec);
    await walkSecondaryRightTabs(wc, filesSnap, rec);
    const { appearance, frostAfterLocal } = await walkAccountAndAppearance(wc, openSettings, dismiss, rec);
    await walkGalleryAndFrost(wc, openSettings, dismiss, appearance, frostAfterLocal, rec);
    await walkModelsSection(wc, helpers, openSettings, dismiss, rec);
    await walkCloudAccount(wc, openSettings, rec);
    await walkMcpAndSkills(wc, openSettings, rec);
    await walkPluginsAndMarket(wc, dismiss, rec);
    await walkUsageFeaturesInterface(wc, openSettings, dismiss, rec);
  } catch (error) {
    const err = /** @type {{ stack?: string } | null} */ (error);
    rec('walk.uncaught', false, err && err.stack ? err.stack : String(error));
  }

  const failed = steps.filter((s) => !s.ok && !s.optional).map((s) => s.name);
  return { ok: failed.length === 0, failed, steps };
}

/**
 * Fail a QA run when required assembled-UI steps did not pass.
 *
 * @param {{ qa?: { ok?: boolean, failed?: string[], steps?: Array<{ name: string, ok: boolean, optional?: boolean, detail?: string }> } }} result
 */
function assertReleaseQaResult(result) {
  const qa = result?.qa;
  if (!qa || qa.ok !== true) {
    const failed = (qa?.failed && qa.failed.length > 0)
      ? qa.failed
      : (qa?.steps || []).filter((s) => !s.ok && !s.optional).map((s) => `${s.name}: ${s.detail || ''}`);
    throw new Error(`Release QA failed:\n${failed.join('\n')}\n${JSON.stringify(qa)}`);
  }
  const names = new Set((qa.steps || []).map((s) => s.name));
  const missing = QA_REQUIRED_STEPS.filter((name) => !names.has(name));
  if (missing.length > 0) {
    throw new Error(`Release QA omitted required steps: ${missing.join(', ')}`);
  }
}

module.exports = {
  runReleaseUiWalk,
  connectConfiguredWorkspace,
  makeRecorder,
  assertReleaseQaResult,
  QA_REQUIRED_STEPS,
  PAGE_HELPERS,
  summarizeRemoteQaDetail,
  typeIntoComposer,
  clickNewSession,
  waitForComposerIdle,
  waitForComposerSubmission,
  probeDesktopSessionMenus,
  probeGitCommitMenu,
  probeRemoteEntry,
  probeSignedOutAccountMenu,
  probeAppearanceControls,
  probeWallpaperSliders,
};
