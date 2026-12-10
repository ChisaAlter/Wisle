import { describe, expect, it } from 'vitest'
import {
  createGlobalInlineToolBudget,
  DEFAULT_GLOBAL_INLINE_TOOL_CAP,
  resolveToolDiscoveryStrategy,
} from '../src/deferred-tools.ts'

describe('K6 cross-server MCP global inline tool cap (20)', () => {
  it('auto-folds the 3rd 10-tool MCP server once cumulative inline tools exceed 20', () => {
    expect(DEFAULT_GLOBAL_INLINE_TOOL_CAP).toBe(20)
    const budget = createGlobalInlineToolBudget(20)

    expect(budget.allocate('srv-a', 10, 'auto', 16)).toBe('eager')
    expect(budget.used).toBe(10)

    expect(budget.allocate('srv-b', 10, 'auto', 16)).toBe('eager')
    expect(budget.used).toBe(20)

    // 20 + 10 > 20 -> automatically folds to deferred search_tools/call_tool!
    expect(budget.allocate('srv-c', 10, 'auto', 16)).toBe('deferred')
    expect(budget.used).toBe(20)

    // Re-evaluating an already-eager server does not double-count itself.
    expect(budget.allocate('srv-a', 10, 'auto', 16)).toBe('eager')
    expect(budget.used).toBe(20)

    // Releasing srv-b frees 10 slots, allowing srv-c to inline.
    budget.release('srv-b')
    expect(budget.used).toBe(10)
    expect(budget.allocate('srv-c', 10, 'auto', 16)).toBe('eager')
    expect(budget.used).toBe(20)
  })

  it('respects explicit eager/deferred modes even with global budget supplied', () => {
    expect(resolveToolDiscoveryStrategy(10, 'auto', 16, { existingInlineCount: 15, globalInlineCap: 20 })).toBe('deferred')
    expect(resolveToolDiscoveryStrategy(10, 'eager', 16, { existingInlineCount: 20, globalInlineCap: 20 })).toBe('eager')
    expect(resolveToolDiscoveryStrategy(2, 'deferred', 16, { existingInlineCount: 0, globalInlineCap: 20 })).toBe('deferred')
  })
})
