import {
  ENGINEERING_POLICY_ORDER,
  ENGINEERING_POLICY_SECTION_NAME,
  ENGINEERING_POLICY_TEXT,
  isCodingSession,
} from './policy.js';

export * from './policy.js';

export const name = 'dsh-engineering-policy';
export const inject = ['systemPrompt'];

/**
 * @param {any} ctx
 */
export function apply(ctx) {
  ctx.systemPrompt.section({
    name: ENGINEERING_POLICY_SECTION_NAME,
    order: ENGINEERING_POLICY_ORDER,
    interpolate: false,
    text: (/** @type {any} */ assembleCtx) => (isCodingSession(ctx, assembleCtx) ? ENGINEERING_POLICY_TEXT : ''),
  });
}
