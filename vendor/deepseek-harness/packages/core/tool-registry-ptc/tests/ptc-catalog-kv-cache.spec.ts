import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import { type SessionId } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import SessionProjections from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, {
  defineTool,
  END_TURN_NAME,
  registerEndTurnTool,
  RUN_CODE_NAME,
} from '@deepseek-ai/dsh-tools'
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import { PtcRuntime, type PtcRunRequest, type PtcRunResult, type PtcRunSpec } from '@deepseek-ai/dsh-ptc-runtime'
import { createLiveSession, createUnpublishedSession, MemorySessionDataService, provideWorkingDirectoryFixture } from '@deepseek-ai/dsh-agent-loop-testkit'
import {
  isDeferredCatalogTool,
  PTC_CACHE_BOUNDARY,
  PTC_CATALOG_GLOBAL,
  PtcToolRegistry,
  renderCoreToolsSdk,
  renderToolsSdk,
} from '../src/index.ts'
import type { Agent } from '@deepseek-ai/dsh-agent'

class FakePtcRuntime extends PtcRuntime {
  readonly language = 'typescript'
  readonly isolation = 'fake'
  behavior: (request: PtcRunRequest) => Promise<PtcRunResult> = async () => ({ output: [] })

  resolve(request: PtcRunRequest): PtcRunSpec {
    return { ...request, cwd: request.cwd ?? process.cwd(), timeoutMs: request.timeoutMs ?? 60_000 }
  }

  run(request: PtcRunRequest): Promise<PtcRunResult> {
    return this.behavior(request)
  }
}

async function setupPtc(config: { maxSubCallsPerMinute?: number } = {}) {
  const ctx = new Context()
  provideWorkingDirectoryFixture(ctx)
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjections)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(FakePtcRuntime)
  const registry = new PtcToolRegistry(ctx, { name: RUN_CODE_NAME, config })
  registry.mountRoot()
  const runtime = ctx.ptcRuntime as FakePtcRuntime
  return { ctx, registry, runtime }
}

function registerSimpleTool(
  ctx: Context,
  name: string,
  description: string,
  opts: { deferLoading?: true } = {},
) {
  return ctx.tools.register(defineTool({
    name,
    description,
    ...(opts.deferLoading === true ? { deferLoading: true as const } : {}),
    parameters: {
      input: { type: 'string', required: true, description: `Input for ${name}` },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args) {
      return `${name}:${args.input}`
    },
  }))
}

/** Deterministic wire serialization matching the provider request prefix (system prompt + tools). */
async function serializePromptRequest(ctx: Context, sessionId: string): Promise<string> {
  const session = await createUnpublishedSession(ctx, { id: brandString<SessionId>(sessionId) })
  const agent = { ctx, id: session.id, session } as unknown as Agent
  const assembly = await ctx.systemPrompt.assemble({ session, scope: agent, toolStep: ToolStep.capture(ctx.tools, agent) })
  const systemText = assembly.sections
    .filter(section => !section.retire && section.text.trim().length > 0)
    .map(section => section.text.trim())
    .join('\n\n')
  return JSON.stringify({
    tools: assembly.tools,
    messages: [{ role: 'system', content: systemText }],
  })
}

describe('two-tier PTC codemode lazy catalog and KV-Cache prefix invariant', () => {
  it('classifies deferLoading, mcp__*, and bot_* tools into the dynamic tier after PTC_CACHE_BOUNDARY', () => {
    expect(isDeferredCatalogTool({ name: 'read' })).toBe(false)
    expect(isDeferredCatalogTool({ name: 'end_turn' })).toBe(false)
    expect(isDeferredCatalogTool({ name: 'heavy_tool', deferLoading: true })).toBe(true)
    expect(isDeferredCatalogTool({ name: 'mcp__github__list_issues' })).toBe(true)
    expect(isDeferredCatalogTool({ name: 'bot_git_inspect' })).toBe(true)
  })

  it('maintains byte-exact serialize(req1).slice(0, K) === serialize(req2).slice(0, K) (=== P_epoch) across deferred/mcp__/bot_* churn', async () => {
    const { ctx, registry } = await setupPtc()
    try {
      // Stable Core tools
      registerSimpleTool(ctx, 'read', 'Read a workspace file.')
      registerSimpleTool(ctx, 'write', 'Write a workspace file.')

      const reqBaseline = await serializePromptRequest(ctx, 'kv-req-0')
      // Find exact byte end K of P_epoch inside the serialized request JSON (right before closing `"` of system text)
      const pEpochText = renderCoreToolsSdk(
        registry.bindings().map(def => ({
          name: def.name,
          description: def.description,
          parameters: def.parameters,
          output: def.output.schema,
        })),
        'function-body',
      )
      const encodedPEpoch = JSON.stringify(pEpochText).slice(1, -1)
      const pEpochStart = reqBaseline.indexOf(encodedPEpoch)
      expect(pEpochStart).toBeGreaterThan(0)
      const K = pEpochStart + encodedPEpoch.length

      // Mutation 1: Add mcp__*, bot_*, and deferLoading: true tools
      const d1 = registerSimpleTool(ctx, 'mcp__github__list_issues', 'List GitHub issues.')
      const d2 = registerSimpleTool(ctx, 'bot_git_inspect', 'Inspect local Git repository.')
      const d3 = registerSimpleTool(ctx, 'deferred_search', 'Deferred search tool.', { deferLoading: true })
      const reqWithDeferredA = await serializePromptRequest(ctx, 'kv-req-1')

      // Mutation 2: Remove one MCP tool and add a different MCP tool + bot tool
      d1()
      const d4 = registerSimpleTool(ctx, 'mcp__linear__create_issue', 'Create a Linear issue.')
      const d5 = registerSimpleTool(ctx, 'bot_gh_inspect', 'Inspect GitHub PRs.')
      const reqWithDeferredB = await serializePromptRequest(ctx, 'kv-req-2')

      // Mutation 3: Remove all deferred tools again
      d2(); d3(); d4(); d5()
      const reqAfterRemoval = await serializePromptRequest(ctx, 'kv-req-3')

      // Hard byte-level KV-Cache prefix invariant: P_epoch prefix up to byte offset K is 100% byte-identical!
      expect(reqBaseline.slice(0, K)).toBe(reqWithDeferredA.slice(0, K))
      expect(reqWithDeferredA.slice(0, K)).toBe(reqWithDeferredB.slice(0, K))
      expect(reqWithDeferredB.slice(0, K)).toBe(reqAfterRemoval.slice(0, K))
      expect(reqWithDeferredA.slice(K)).toContain(PTC_CACHE_BOUNDARY)
      expect(reqWithDeferredA.slice(K)).toContain('mcp__github__list_issues')
      expect(reqWithDeferredA.slice(K)).toContain('bot_git_inspect')
      expect(reqWithDeferredB.slice(K)).toContain('mcp__linear__create_issue')
      expect(reqWithDeferredB.slice(K)).not.toContain('mcp__github__list_issues')

      // Pure renderToolsSdk prefix invariant as well
      const sdkA = renderToolsSdk([
        { name: 'read', description: 'Read', parameters: { type: 'object', properties: {} }, output: { type: 'string' } },
        { name: 'mcp__alpha__op', description: 'Alpha op', parameters: { type: 'object', properties: {} }, output: { type: 'string' } },
      ])
      const sdkB = renderToolsSdk([
        { name: 'read', description: 'Read', parameters: { type: 'object', properties: {} }, output: { type: 'string' } },
        { name: 'mcp__zeta__op', description: 'Zeta op', parameters: { type: 'object', properties: {} }, output: { type: 'string' } },
        { name: 'bot_extra', description: 'Bot extra', parameters: { type: 'object', properties: {} }, output: { type: 'string' } },
      ])
      const boundaryIdx = sdkA.indexOf(PTC_CACHE_BOUNDARY)
      expect(boundaryIdx).toBeGreaterThan(0)
      expect(sdkA.slice(0, boundaryIdx)).toBe(sdkB.slice(0, boundaryIdx))
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('injects __ptcCatalog.describe/search exempt from maxSubCalls, dynamically enforces visibility whitelist, and routes real calls through guarded pipeline', async () => {
    // Set maxSubCallsPerMinute = 1 (with 60_000ms timeout -> maxSubCalls = 1)
    const { ctx, runtime } = await setupPtc({ maxSubCallsPerMinute: 1 })
    try {
      registerSimpleTool(ctx, 'read', 'Read workspace files.')
      const disposeMcp = registerSimpleTool(ctx, 'mcp__github__list_issues', 'List GitHub issues for repo.', { deferLoading: true })
      const disposeSecret = registerSimpleTool(ctx, 'mcp__secret__vault', 'Secret vault tool.')

      const signal = new AbortController().signal
      let catalogDescriptor = ''
      let searchBefore: unknown
      let searchAfterRevoke: unknown
      let actualCallResult: unknown

      runtime.behavior = async (request) => {
        const toolsNs = request.bindings.find(b => b.global === 'tools')
        const catalogNs = request.bindings.find(b => b.global === PTC_CATALOG_GLOBAL)
        expect(toolsNs).toBeDefined()
        expect(catalogNs).toBeDefined()

        // Call __ptcCatalog many times — MUST NOT consume maxSubCalls (budget = 1)
        searchBefore = await catalogNs!.functions.search!('github')
        catalogDescriptor = String(await catalogNs!.functions.describe!('mcp__github__list_issues'))
        await catalogNs!.functions.search!('')
        await catalogNs!.functions.describe!('read')
        await catalogNs!.functions.describe!('mcp__secret__vault')

        // Dynamically revoke mcp__secret__vault mid-run: __ptcCatalog MUST NOT leak it!
        disposeSecret()
        await expect(catalogNs!.functions.describe!('mcp__secret__vault'))
          .rejects.toThrow(/not available in this step/)
        searchAfterRevoke = await catalogNs!.functions.search!('secret')

        // Now execute 1 real tool call through `tools` guarded pipeline — succeeds because catalog calls did not count!
        actualCallResult = await toolsNs!.functions.mcp__github__list_issues!({ input: 'repo-1' })

        // A 2nd real tool call exceeds maxSubCalls=1
        await expect(toolsNs!.functions.read!({ input: 'a.txt' }))
          .rejects.toThrow(/exceeded its limit of 1/)

        return { output: [{ type: 'text', text: String(actualCallResult) }] }
      }

      const batch = await ctx.tools.execute({
        calls: [{
          type: 'tool-call',
          id: brandString<ToolCallId>('call-ptc-catalog'),
          name: RUN_CODE_NAME,
          arguments: JSON.stringify({ code: '/* fake runtime */', description: 'Discover and call deferred tool' }),
        }],
        signal,
      })

      expect(batch.results[0]!.result.isError).toBe(false)
      expect(searchBefore).toEqual([
        { name: 'mcp__github__list_issues', description: 'List GitHub issues for repo.', deferred: true },
      ])
      expect(catalogDescriptor).toContain('List GitHub issues for repo.')
      expect(catalogDescriptor).toContain('input: string;')
      expect(searchAfterRevoke).toEqual([])
      expect(actualCallResult).toBe('mcp__github__list_issues:repo-1')
      disposeMcp()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('forwards silent end_turn conclusion from inside PTC run_code to ToolBatchResult.conclusion', async () => {
    const { ctx, runtime } = await setupPtc()
    try {
      registerEndTurnTool(ctx)
      const session = await createLiveSession(ctx, { id: brandString<SessionId>('ptc-end-turn') })
      session.append('turn/start', { turn: 1 })
      const agent = { ctx, id: session.id, session } as unknown as Agent

      runtime.behavior = async (request) => {
        const toolsNs = request.bindings.find(b => b.global === 'tools')
        const res = await toolsNs!.functions[END_TURN_NAME]!({ reason: 'quiet from ptc' })
        return { output: [{ type: 'text', text: JSON.stringify(res) }] }
      }

      const batch = await ctx.tools.execute({
        calls: [{
          type: 'tool-call',
          id: brandString<ToolCallId>('call-ptc-end-turn'),
          name: RUN_CODE_NAME,
          arguments: JSON.stringify({ code: 'await tools.end_turn({ reason: "quiet from ptc" })', description: 'Conclude silently from PTC' }),
        }],
        agent,
        signal: new AbortController().signal,
      })

      expect(batch.concluded).toBe(true)
      expect(batch.conclusion).toEqual({
        presentation: 'silent',
        reason: 'quiet from ptc',
      })
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
