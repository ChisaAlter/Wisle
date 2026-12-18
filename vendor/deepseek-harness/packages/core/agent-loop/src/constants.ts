/** Shared agent-loop scheduler defaults.
 * @module dsh-agent-loop/constants
 */
import {
  DEFAULT_TURN_STOPPING_DEADLINE_MS,
  MAX_TURN_STOPPING_INTERCEPTS,
} from '@deepseek-ai/dsh-agent'

/** Default maximum in-flight parallel-safe calls per agent step, shared with tool batches that set no limit. */
export { DEFAULT_MAX_PARALLEL_TOOL_CALLS } from '@deepseek-ai/dsh-tools/pipeline'

/** Default maximum consecutive auto-recovery continuations after max-tokens truncation. */
export const DEFAULT_MAX_TOKENS_RECOVERY_LIMIT = 2

/** Default maximum steps per turn before halting runaway loops. */
export const DEFAULT_MAX_STEPS_PER_TURN = 200

export { DEFAULT_TURN_STOPPING_DEADLINE_MS, MAX_TURN_STOPPING_INTERCEPTS }
