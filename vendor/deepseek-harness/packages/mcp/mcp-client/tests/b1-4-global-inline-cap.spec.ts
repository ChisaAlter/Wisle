import { describe, expect, it, onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createScope, type Scope } from '@deepseek-ai/dsh-scope'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import {
  countInlineMcpTools,
  createGlobalInlineToolBudget,
  DEFAULT_GLOBAL_INLINE_TOOL_CAP,
  resolveToolDiscoveryStrategy,
} from '../src/deferred-tools.ts'
import { syncTools } from '../src/tools.ts'
import { McpStatusCell } from '../src/status.ts'
import { Config as ConfigSchema } from '../src/index.ts'

function makeTools(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    name: `t_${i + 1}`,
    description: `Tool ${i + 1}`,
    inputSchema: { type: 'object', properties: {} },
  }))
}

function fakeClient(toolCount: number) {
  return {
    getServerCapabilities: () => ({ tools: {} }),
    listTools: async () => ({ tools: makeTools(toolCount) }),
    callTool: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
  } as never
}

async function createCtx(): Promise<Context> {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  return ctx
}

describe('K6 cross-server MCP global inline tool cap (20)', () => {
  it('auto-folds the 3rd 10-tool MCP server once cumulative inline tools exceed 20', () => {
    expect(DEFAULT_GLOBAL_INLINE_TOOL_CAP).toBe(20)
    const budget = createGlobalInlineToolBudget(20)

    expect(budget.allocate('srv-a', 10, 'auto', 16)).toBe('eager')
    expect(budget.used).toBe(10)
    expect(budget.remaining()).toBe(10)

    expect(budget.allocate('srv-b', 10, 'auto', 16)).toBe('eager')
    expect(budget.used).toBe(20)
    expect(budget.remaining()).toBe(0)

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

  it('validates toolCount and never folds 0-tool servers to deferred meta-tools', () => {
    expect(() => resolveToolDiscoveryStrategy(-1)).toThrow(RangeError)
    expect(() => resolveToolDiscoveryStrategy(1.5)).toThrow(RangeError)
    expect(() => resolveToolDiscoveryStrategy(Number.NaN)).toThrow(RangeError)

    expect(resolveToolDiscoveryStrategy(0, 'auto', 16, { existingInlineCount: 20, globalInlineCap: 20 })).toBe('eager')
    expect(resolveToolDiscoveryStrategy(0, 'deferred', 16, { existingInlineCount: 20, globalInlineCap: 20 })).toBe('eager')

    const budget = createGlobalInlineToolBudget(20)
    expect(() => budget.allocate('bad', -1)).toThrow(RangeError)
    expect(budget.allocate('empty', 0, 'deferred')).toBe('eager')
    expect(budget.used).toBe(0)
  })

  it('respects explicit eager/deferred modes even with global budget supplied', () => {
    expect(resolveToolDiscoveryStrategy(10, 'auto', 16, { existingInlineCount: 15, globalInlineCap: 20 })).toBe('deferred')
    expect(resolveToolDiscoveryStrategy(10, 'eager', 16, { existingInlineCount: 20, globalInlineCap: 20 })).toBe('eager')
    expect(resolveToolDiscoveryStrategy(2, 'deferred', 16, { existingInlineCount: 0, globalInlineCap: 20 })).toBe('deferred')
  })

  it('isolates inline counts per scope, honors globalInlineCap & inlineToolThreshold > 20, and keeps list_changed sticky under threshold', async () => {
    const rootCtx = await createCtx()
    const signal = new AbortController().signal

    // Config schema accepts globalInlineCap
    const parsed = ConfigSchema({
      transport: 'stdio',
      serverName: 'cfg-test',
      command: 'echo',
      globalInlineCap: 32,
      inlineToolThreshold: 25,
    } as never)
    expect(parsed.globalInlineCap).toBe(32)

    // Explicit inlineToolThreshold > 20 is NOT silently truncated by default globalInlineCap (20).
    const registrar = () => new McpStatusCell(() => {})
    const big = await syncTools(fakeClient(24), rootCtx, {
      serverName: 'big-srv',
      toolCallTimeoutMs: 5_000,
      signal,
      registrar: registrar(),
      toolDiscoveryMode: 'auto',
      inlineToolThreshold: 25,
    }, new Map())
    expect(big.size).toBe(24)
    expect(countInlineMcpTools(rootCtx)).toBe(24)
    for (const dispose of big.values()) dispose()
    expect(countInlineMcpTools(rootCtx)).toBe(0)

    // Scope isolation: agentA and agentB do not collide in each other's inline budget.
    let scopeA!: Scope
    let scopeB!: Scope
    await rootCtx.plugin({
      inject: ['tools'],
      apply(inner: Context) {
        scopeA = createScope(inner, {})
        scopeB = createScope(inner, {})
      },
    })
    const ctxA = scopeA.ctx
    const ctxB = scopeB.ctx
    const dA = await syncTools(fakeClient(12), ctxA, { serverName: 'srv-a', toolCallTimeoutMs: 5_000, signal, registrar: registrar() }, new Map())
    const dB = await syncTools(fakeClient(12), ctxB, { serverName: 'srv-b', toolCallTimeoutMs: 5_000, signal, registrar: registrar() }, new Map())
    expect(dA.size).toBe(12)
    expect(dB.size).toBe(12)
    expect(countInlineMcpTools(ctxA)).toBe(12)
    expect(countInlineMcpTools(ctxB)).toBe(12)
    for (const d of dA.values()) d()
    for (const d of dB.values()) d()

    // Sticky list_changed: srv-1 (10) + srv-2 (10) = 20. When srv-1 grows to 11 (<= 16), it stays inline
    // instead of collapsing mid-turn, while a brand new srv-3 (5) folds to deferred.
    const srv1Reg = registrar()
    let s1 = await syncTools(fakeClient(10), rootCtx, { serverName: 'srv-1', toolCallTimeoutMs: 5_000, signal, registrar: srv1Reg }, new Map())
    const s2 = await syncTools(fakeClient(10), rootCtx, { serverName: 'srv-2', toolCallTimeoutMs: 5_000, signal, registrar: registrar() }, new Map())
    s1 = await syncTools(fakeClient(11), rootCtx, { serverName: 'srv-1', toolCallTimeoutMs: 5_000, signal, registrar: srv1Reg }, s1)
    expect(s1.size).toBe(11)
    expect(s1.has('mcp__srv-1__search_tools')).toBe(false)

    const s3 = await syncTools(fakeClient(5), rootCtx, { serverName: 'srv-3', toolCallTimeoutMs: 5_000, signal, registrar: registrar() }, new Map())
    expect([...s3.keys()]).toEqual(['mcp__srv-3__search_tools', 'mcp__srv-3__call_tool'])

    // Growing srv-1 past its own inlineToolThreshold (17 > 16) still switches to deferred.
    s1 = await syncTools(fakeClient(17), rootCtx, { serverName: 'srv-1', toolCallTimeoutMs: 5_000, signal, registrar: srv1Reg }, s1)
    expect([...s1.keys()]).toEqual(['mcp__srv-1__search_tools', 'mcp__srv-1__call_tool'])

    for (const d of s1.values()) d()
    for (const d of s2.values()) d()
    for (const d of s3.values()) d()
    expect(countInlineMcpTools(rootCtx)).toBe(0)
  })
})
