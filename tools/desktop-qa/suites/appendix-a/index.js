'use strict';

const {
  waitUntil,
  pageEvalHelpers,
  makeRecorder,
} = require('../../core');
const {
  APPENDIX_TURNS,
  extractCode,
  pinAgentDefaultModel,
  stripVisionFallback,
  ensureGrokModel,
  clickStopGenerating,
  setWorkspaceWriteAccess,
  openFreshSession,
  runTurn,
} = require('./turns');
const {
  APPENDIX_EXTRA_STEPS,
  runAppendixExtras,
} = require('./extras');
/** @import { QaRecorder, QaStep, QaWebContents } from '../../core/page-globals' */

/**
 * Execute the five core Appendix A turns and the follow-up extra checks.
 * @param {QaWebContents} wc
 * @param {{ workspaceConnected?: boolean, workspacePath?: string }} helpers
 * @param {QaStep[]} steps
 * @param {QaRecorder} rec
 * @param {{ code: string }} ctx
 */
async function runAppendixSession(wc, helpers, steps, rec, ctx) {
  await openFreshSession(wc);
  const model = await ensureGrokModel(wc);
  rec('appendix.model', /grok-4\.6/i.test(model), model || 'model trigger missing');
  await setWorkspaceWriteAccess(wc);
  for (const turn of APPENDIX_TURNS) {
    const result = await runTurn(wc, turn, ctx);
    if (turn.id === 'appendix.turn1.connect' && result.text) {
      ctx.code = extractCode(result.text);
    }
    rec(turn.id, result.ok, result.detail);
    if (!result.ok) {
      await clickStopGenerating(wc);
      return;
    }
  }
  const turnsOk = APPENDIX_TURNS.every((turn) => steps.some((step) => step.name === turn.id && step.ok));
  if (!turnsOk) return;
  /** @type {QaStep[]} */
  let extras = [];
  try {
    extras = await runAppendixExtras(wc, helpers);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    extras = APPENDIX_EXTRA_STEPS.map((name) => ({ name, ok: false, detail: detail.slice(0, 200) }));
  }
  for (const extra of extras) rec(extra.name, extra.ok, extra.detail);
}

/**
 * Run the Appendix A multi-turn + edit/reject/vision QA suite.
 * @param {QaWebContents} wc
 * @param {{ workspaceConnected?: boolean, workspacePath?: string }} [helpers]
 */
async function runAppendixAQa(wc, helpers = {}) {
  /** @type {QaStep[]} */
  const steps = [];
  const rec = makeRecorder(steps, { tag: '[DSH_QA_APPENDIX]', maxDetail: 600, allowOptional: false });
  const ctx = { code: '' };

  rec('appendix.workspace', Boolean(helpers.workspaceConnected || helpers.workspacePath), helpers.workspacePath || '');

  const composer = await waitUntil(() => pageEvalHelpers(wc, ({ dshShown }) => {
    const card = document.querySelector('[data-composer-card]');
    return card && dshShown(card) ? true : null;
  }), 20_000);
  rec('appendix.composer', Boolean(composer), composer ? '' : 'composer missing');

  if (composer) {
    await runAppendixSession(wc, helpers, steps, rec, ctx);
  }

  const names = new Set(steps.map((step) => step.name));
  const failed = steps.filter((step) => !step.ok).map((step) => step.name);
  const missingTurns = APPENDIX_TURNS.map((turn) => turn.id).filter((id) => !names.has(id));
  const missingExtras = APPENDIX_EXTRA_STEPS.filter((id) => !names.has(id));
  return {
    ok: failed.length === 0 && missingTurns.length === 0 && missingExtras.length === 0 && names.has('appendix.composer'),
    failed: [...failed, ...missingTurns.map((id) => `${id}:missing`), ...missingExtras.map((id) => `${id}:missing`)],
    steps,
    codePresent: Boolean(ctx.code),
  };
}

/**
 * Assert that every required Appendix A step ran and passed.
 * @param {{ ok?: boolean, failed?: string[], steps?: QaStep[] } | null | undefined} qa
 */
function assertAppendixAQaResult(qa) {
  const required = [
    'appendix.workspace',
    'appendix.composer',
    ...APPENDIX_TURNS.map((turn) => turn.id),
    ...APPENDIX_EXTRA_STEPS,
  ];
  if (!qa || qa.ok !== true) {
    throw new Error(`In-app appendix A failed: ${(qa?.failed || []).join(', ') || 'unknown'}`);
  }
  const names = new Set((qa.steps || []).map((step) => step.name));
  const missing = required.filter((name) => !names.has(name));
  if (missing.length > 0) {
    throw new Error(`In-app appendix A omitted ${missing.join(', ')}`);
  }
  const failed = (qa.steps || []).filter((step) => required.includes(step.name) && !step.ok);
  if (failed.length > 0) {
    throw new Error(`In-app appendix A failed ${failed.map((step) => step.name).join(', ')}`);
  }
}

module.exports = {
  APPENDIX_TURNS,
  APPENDIX_EXTRA_STEPS,
  runAppendixAQa,
  assertAppendixAQaResult,
  extractCode,
  pinAgentDefaultModel,
  stripVisionFallback,
};
