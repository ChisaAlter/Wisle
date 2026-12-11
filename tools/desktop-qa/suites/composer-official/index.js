'use strict';

/**
 * Real-machine Electron cases for the composer draft crash fix and the
 * official-@ / official-/ / no-local-$ / Remote-gateway-on decisions.
 */

const {
  sleep,
  waitUntil,
  pageEvalHelpers,
  makeRecorder,
  remoteHasError,
  summarizeRemoteQaDetail,
} = require('../../core');
const { clickNewSession } = require('../release-ui/workspace');
const {
  SESSIONS_INJECT_TRIPWIRE,
  runMentionCase,
  runPreviewCase,
  runTriggerGuards,
  runTerminalCase,
  pairingUrlAndPort,
  runComposerRemoteCases,
} = require('./cases');
/** @import { QaStep, QaWebContents } from '../../core/page-globals' */
/** @import { ComposerQaHelpers } from './cases' */

/**
 * Ordered real-machine cases. Ids are the required step names in the QA result.
 * @type {ReadonlyArray<{ id: string, title: string }>}
 */
const COMPOSER_OFFICIAL_CASES = Object.freeze([
  { id: 'case.workspace.ready', title: 'Workspace connected and composer unlocked' },
  { id: 'case.mention.writesMarkdown', title: 'Files Mention writes a markdown link into an empty draft' },
  { id: 'case.mention.noSessionsCrash', title: 'Mention does not trip sessions-without-inject' },
  { id: 'case.preview.addToChat', title: 'File preview Add to chat appends an L-range fence' },
  { id: 'case.preview.noSessionsCrash', title: 'Preview Add to chat does not trip sessions-without-inject' },
  { id: 'case.dollar.noLocalSkillMenu', title: 'Typing $fo does not open a local skill menu' },
  { id: 'case.at.noDesktopPathSource', title: 'Typing @ does not register a desktop path source' },
  { id: 'case.terminal.addToChat', title: 'Terminal selection Add to chat writes a terminal fence' },
  { id: 'case.terminal.noSessionsCrash', title: 'Terminal Add to chat does not trip sessions-without-inject' },
  { id: 'case.remote.available', title: 'Remote snapshot is parked (unavailable) after Harness is ready' },
  { id: 'case.remote.listening', title: 'Parked remote does not open a listener' },
  { id: 'case.remote.spa', title: 'Parked remote has no pairing SPA' },
  { id: 'case.remote.pairingSpa', title: 'Parked remote has no phone pairing session' },
]);

/**
 * Assert every required composer-official case is present and passing.
 * @param {{ ok?: boolean, failed?: string[], steps?: QaStep[] } | null | undefined} qa
 */
function assertComposerOfficialQaResult(qa) {
  if (!qa || qa.ok !== true) {
    const failed = (qa?.failed && qa.failed.length > 0)
      ? qa.failed
      : (qa?.steps || []).filter((s) => !s.ok && !s.optional).map((s) => `${s.name}: ${s.detail || ''}`);
    throw new Error(`Composer official QA failed:\n${failed.join('\n')}\n${JSON.stringify(qa)}`);
  }
  const names = new Set((qa.steps || []).map((s) => s.name));
  const missing = COMPOSER_OFFICIAL_CASES.map((c) => c.id).filter((id) => !names.has(id));
  if (missing.length > 0) {
    throw new Error(`Composer official QA omitted required cases: ${missing.join(', ')}`);
  }
}

/**
 * Run the composer / official-trigger / Remote-stopped suite on a live harness page.
 * @param {QaWebContents} wc
 * @param {ComposerQaHelpers} helpers
 */
async function runComposerOfficialQa(wc, helpers) {
  /** @type {QaStep[]} */
  const steps = [];
  const rec = makeRecorder(steps, { tag: '[DSH_QA_COMPOSER]', maxDetail: 600 });
  const pageErrors = helpers.pageErrors || [];
  const dismiss = async () => {
    for (let i = 0; i < 6; i += 1) {
      await helpers.pressEscape(wc);
      await sleep(120);
    }
  };

  await dismiss();
  await clickNewSession(wc);

  const composerReady = await waitUntil(() => pageEvalHelpers(wc, ({ dshComposerReady }) => (
    dshComposerReady() ? true : null
  )), 20_000);
  const workspaceOk = helpers.workspaceConnected !== false && Boolean(composerReady);
  rec(
    'case.workspace.ready',
    workspaceOk,
    workspaceOk
      ? (helpers.workspacePath || 'ready')
      : (composerReady ? 'workspace connect incomplete' : 'composer locked'),
  );
  if (!workspaceOk) {
    return {
      ok: false,
      failed: steps.filter((s) => !s.ok && !s.optional).map((s) => s.name),
      steps,
      cases: COMPOSER_OFFICIAL_CASES.map((c) => c.id),
    };
  }

  await runMentionCase(wc, helpers, pageErrors, rec);
  await runPreviewCase(wc, helpers, pageErrors, rec);
  await runTriggerGuards(wc, dismiss, rec);
  await runTerminalCase(wc, helpers, dismiss, pageErrors, rec);
  await runComposerRemoteCases(helpers, rec);

  const failed = steps.filter((s) => !s.ok && !s.optional).map((s) => s.name);
  return {
    ok: failed.length === 0,
    failed,
    steps,
    cases: COMPOSER_OFFICIAL_CASES.map((c) => c.id),
  };
}

module.exports = {
  COMPOSER_OFFICIAL_CASES,
  SESSIONS_INJECT_TRIPWIRE,
  runComposerOfficialQa,
  assertComposerOfficialQaResult,
  remoteHasError,
  summarizeRemoteQaDetail,
  pairingUrlAndPort,
};
