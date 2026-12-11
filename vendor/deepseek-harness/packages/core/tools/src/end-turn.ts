/**
 * Built-in `end_turn` tool for silent turn conclusion shared by Native and PTC executors.
 * Calling `end_turn` signals `exec.concludeTurn({ presentation: 'silent', reason })`.
 * If the same assistant step also emits non-whitespace visible text or attachments,
 * the agent loop automatically revokes `'silent'` presentation so real replies are never swallowed.
 * @module dsh-tools/end-turn
 */

import type { Context } from '@deepseek-ai/cordis'
import { END_TURN_NAME } from './contracts.ts'
import type { ToolDefinition, ToolRegistrationOptions } from './contracts.ts'
import { defineTool } from './schema.ts'

/**
 * Create the built-in `end_turn` tool definition.
 * Native tool calls and PTC `run_code` programs share this exact contract.
 * @returns a registry-ready `end_turn` {@link ToolDefinition}.
 */
export function createEndTurnTool(): ToolDefinition {
  return defineTool({
    name: END_TURN_NAME,
    description: 'Silently conclude the current turn when no visible assistant reply is needed. If the same assistant step also outputs visible text or attachments, silent presentation is automatically revoked.',
    parameters: {
      reason: {
        type: 'string',
        description: 'Optional concise reason why the turn is concluding silently.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          presentation: { type: 'string', const: 'silent', required: true },
          reason: { type: 'string' },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.reason ? `Turn concluded silently: ${value.reason}` : 'Turn concluded silently.',
      }],
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const trimmedReason = typeof args.reason === 'string' && args.reason.trim().length > 0
        ? args.reason.trim()
        : undefined
      exec.concludeTurn({
        presentation: 'silent',
        ...(trimmedReason === undefined ? {} : { reason: trimmedReason }),
      })
      return {
        ok: true,
        presentation: 'silent' as const,
        ...(trimmedReason === undefined ? {} : { reason: trimmedReason }),
      }
    },
  })
}

/**
 * Register the built-in `end_turn` tool in the calling context's tool registry scope.
 * @param ctx - context with `tools` service mounted.
 * @param options - optional step-time activation condition.
 * @returns the exact disposer that unregisters `end_turn`.
 */
export function registerEndTurnTool(ctx: Context, options: ToolRegistrationOptions = {}): () => void {
  return ctx.tools.register(createEndTurnTool(), options)
}
