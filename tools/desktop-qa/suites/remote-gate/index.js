'use strict';

/**
 * Real-machine gate for Remote: parked TC-NEG-001, or unparked TC-NEG-001 + TC-REM-001.
 * Does not open the pairing URL / phone SPA (that is the scan-link path).
 */

const { makeRecorder } = require('../../core');
const {
  pairingOffer,
  pairingTransportReady,
  pairingChromeMatchesRelay,
  pairingControlsMatchRelay,
  clipboardOfferMatchesExpectedHost,
  probeRemoteTrigger,
  runParkedRemoteCases,
  runNegAndRemCases,
  runColdRemoteCases,
} = require('./flows');
/** @import { QaStep, QaWebContents, RemoteQaSnapshot } from '../../core/page-globals' */
/** @import { RemoteGateHelpers } from './flows' */

const REMOTE_GATE_NEG_REM_CASES = Object.freeze([
  { id: 'neg.available', title: 'Remote snapshot is available by default' },
  { id: 'neg.notEnabled', title: 'Remote stays off until the user turns it on' },
  { id: 'neg.notListening', title: 'Default config does not listen on the remote port' },
  { id: 'neg.footerPresent', title: 'Sidebar exposes the remote trigger' },
  { id: 'rem.enabledListening', title: 'Turning remote on opens the LAN listener' },
  { id: 'rem.pairingOffer', title: 'Enabled remote exposes a hash offer URL (not opened)' },
  { id: 'rem.qrVisible', title: 'Remote popup shows a QR face' },
  { id: 'rem.disabledStopped', title: 'Turning remote off stops the listener' },
]);

const REMOTE_GATE_COLD_CASES = Object.freeze([
  { id: 'cold.openShowsQr', title: 'Preset-on: open popup without toggling shows QR' },
  { id: 'cold.noBareOfferText', title: 'Popup text has no raw #offer= dump' },
  { id: 'cold.copyAndRotateControls', title: 'Popup exposes copy-link and rotate controls' },
]);

const REMOTE_GATE_PARKED_CASES = Object.freeze([
  { id: 'parked.unavailable', title: 'Parked remote snapshot is unavailable' },
  { id: 'parked.notListening', title: 'Parked remote does not listen' },
  { id: 'parked.noFooter', title: 'Parked remote has no sidebar trigger' },
]);

const REMOTE_GATE_CASES = Object.freeze([
  ...REMOTE_GATE_NEG_REM_CASES,
  ...REMOTE_GATE_COLD_CASES,
]);

/**
 * Assert that all required remote-gate cases passed.
 * @param {{ ok?: boolean, parked?: boolean, failed?: string[], steps?: QaStep[] } | null | undefined} qa
 * @param {{ required?: ReadonlyArray<{ id: string }> }} [options]
 */
function assertRemoteGateQaResult(qa, { required } = {}) {
  const expected = required || (qa && qa.parked === true ? REMOTE_GATE_PARKED_CASES : REMOTE_GATE_CASES);
  if (!qa || qa.ok !== true) {
    const failed = (qa?.failed && qa.failed.length > 0)
      ? qa.failed
      : (qa?.steps || []).filter((s) => !s.ok && !s.optional).map((s) => `${s.name}: ${s.detail || ''}`);
    throw new Error(`Remote gate QA failed:\n${failed.join('\n')}\n${JSON.stringify(qa)}`);
  }
  const names = new Set((qa.steps || []).map((s) => s.name));
  const missing = expected.map((c) => c.id).filter((id) => !names.has(id));
  if (missing.length > 0) {
    throw new Error(`Remote gate QA omitted required cases: ${missing.join(', ')}`);
  }
}

/**
 * Run the Remote gate QA suite in either full or cold-preset mode.
 * @param {QaWebContents} wc
 * @param {RemoteGateHelpers} helpers
 * @param {{ mode?: 'full' | 'cold' }} [options]
 */
async function runRemoteGateQa(wc, helpers, { mode = 'full' } = {}) {
  /** @type {QaStep[]} */
  const steps = [];
  const rec = makeRecorder(steps, { tag: '[DSH_QA_REMOTE]', maxDetail: 600 });
  const coldOnly = mode === 'cold';
  const { REMOTE_FEATURE_ENABLED } = require('../../../../src/main/config');

  await helpers.pressEscape(wc);

  /** @type {RemoteQaSnapshot | null} */
  const snap = await helpers.probeRemote().catch((error) => ({ error: String(error) }));
  const footer = await probeRemoteTrigger(wc, helpers);

  if (!REMOTE_FEATURE_ENABLED) {
    runParkedRemoteCases(snap, footer, rec);
    const failed = steps.filter((s) => !s.ok && !s.optional).map((s) => s.name);
    return {
      ok: failed.length === 0,
      parked: true,
      failed,
      steps,
      cases: REMOTE_GATE_PARKED_CASES.map((c) => c.id),
    };
  }

  if (coldOnly) {
    await runColdRemoteCases(wc, helpers, footer, snap, rec);
  } else {
    await runNegAndRemCases(wc, helpers, footer, snap, rec);
  }

  const failed = steps.filter((s) => !s.ok && !s.optional).map((s) => s.name);
  const cases = (coldOnly ? REMOTE_GATE_COLD_CASES : REMOTE_GATE_NEG_REM_CASES).map((c) => c.id);
  return {
    ok: failed.length === 0,
    failed,
    steps,
    cases,
  };
}

module.exports = {
  REMOTE_GATE_CASES,
  REMOTE_GATE_NEG_REM_CASES,
  REMOTE_GATE_COLD_CASES,
  REMOTE_GATE_PARKED_CASES,
  runRemoteGateQa,
  assertRemoteGateQaResult,
  pairingOffer,
  pairingTransportReady,
  clipboardOfferMatchesExpectedHost,
  pairingChromeMatchesRelay,
  pairingControlsMatchRelay,
};
