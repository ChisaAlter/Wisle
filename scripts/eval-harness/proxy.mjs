/**
 * Local loopback HTTP metering proxy forwarding requests to `--base-url` while capturing
 * token usage, payload sizes, step-1 system role/tool inventory, and finish reasons
 * without recording or exposing credentials.
 * @module scripts/eval-harness/proxy
 */

import http from 'node:http';
import https from 'node:https';
import { readBodyLimited } from '../../src/shared/secret.js';

const MAX_PROXY_BODY_BYTES = 16 * 1024 * 1024;
const MAX_RESPONSE_INSPECT_BYTES = 8 * 1024 * 1024;
const TOOL_ERROR_TEXT_RE = /^(?:Error:|\[tool error\])/iu;

// Static closed allowlist of trusted tool names recorded in metrics/reports.
// Any undeclared or synthetic tool name is normalized to '<unrecognized>'.
const ALLOWED_REPORTED_TOOL_NAMES = new Set([
  'subagent',
  'subagent_fork',
  'subagent_codex',
  'subagent_claude_code',
  'send_message',
  'glob',
  'grep',
  'read',
  'write',
  'edit',
  'bash',
  'ls',
  'whale_ui_guide',
  'render_ui',
]);
const UNRECOGNIZED_TOOL_NAME = '<unrecognized>';

/**
 * @typedef {'worktree' | 'none' | null} ToolCallIsolation
 */

/**
 * @typedef {object} RecordedToolCall
 * @property {string} name
 * @property {ToolCallIsolation} isolation
 * @property {boolean} hasResult
 * @property {boolean} isError
 */

/**
 * @typedef {object} MeteringMetrics
 * @property {number} httpRequests
 * @property {number} mainHttpRequests
 * @property {number | null} step1Bytes
 * @property {number | null} step1PromptTokens
 * @property {number} totalPromptTokens
 * @property {number} totalCompletionTokens
 * @property {string | null} step1SystemRole
 * @property {number | null} step1ToolCount
 * @property {string[]} step1Tools
 * @property {string[]} finishReasons
 * @property {RecordedToolCall[]} toolCalls
 */

/**
 * Safely parse JSON without throwing on malformed or partial chunks.
 * @param {string} text
 * @returns {Record<string, unknown> | null}
 */
function safeParseJsonObject(text) {
  try {
    const parsed = JSON.parse(text);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return /** @type {Record<string, unknown>} */ (parsed);
    }
    return null;
  } catch (error) {
    // Malformed upstream or streaming line fragments do not interrupt proxy forwarding.
    void error;
    return null;
  }
}

/**
 * Extract tool names from OpenAI Chat Completions, Responses, or Anthropic tool specs.
 * @param {unknown} rawTools
 * @returns {string[]}
 */
function extractToolNames(rawTools) {
  if (!Array.isArray(rawTools)) return [];
  /** @type {string[]} */
  const names = [];
  for (const item of rawTools) {
    if (typeof item !== 'object' || item === null) continue;
    const rec = /** @type {Record<string, unknown>} */ (item);
    if (typeof rec.name === 'string') {
      names.push(rec.name);
      continue;
    }
    if (typeof rec.function === 'object' && rec.function !== null) {
      const fnName = /** @type {Record<string, unknown>} */ (rec.function).name;
      if (typeof fnName === 'string') names.push(fnName);
    }
  }
  return names;
}

/**
 * Extract only the closed-enum `isolation` value (`'worktree' | 'none' | null`) from tool
 * arguments. Every other argument field and free-form string is discarded so credentials
 * or arbitrary payloads can never enter metrics or JSON reports.
 * @param {unknown} rawArgs
 * @returns {ToolCallIsolation}
 */
function extractIsolationEnum(rawArgs) {
  /** @type {Record<string, unknown> | null} */
  let parsed = null;
  if (typeof rawArgs === 'string') {
    parsed = safeParseJsonObject(rawArgs);
  } else if (typeof rawArgs === 'object' && rawArgs !== null && !Array.isArray(rawArgs)) {
    parsed = /** @type {Record<string, unknown>} */ (rawArgs);
  }
  if (!parsed) return null;
  if (parsed.isolation === 'worktree') return 'worktree';
  if (parsed.isolation === 'none') return 'none';
  return null;
}

/**
 * @typedef {{ dedupKey: string, name: string, isolation: ToolCallIsolation }} ExtractedToolCall
 */

/**
 * @typedef {{ dedupKey: string, isError: boolean }} ExtractedToolResult
 */

/**
 * Restrict recorded tool names to the static closed allowlist enum so arbitrary
 * or synthetic free-text tool names can never enter metrics or JSON reports.
 * @param {string} rawName
 * @returns {string}
 */
function normalizeReportedToolName(rawName) {
  return ALLOWED_REPORTED_TOOL_NAMES.has(rawName) ? rawName : UNRECOGNIZED_TOOL_NAME;
}

/**
 * Extract OpenAI Chat Completions `messages[].tool_calls[].function` entries from one message.
 * @param {Record<string, unknown>} msg
 * @param {number} msgIndex
 * @returns {ExtractedToolCall[]}
 */
function extractCompletionsToolCalls(msg, msgIndex) {
  if (!Array.isArray(msg.tool_calls)) return [];
  /** @type {ExtractedToolCall[]} */
  const calls = [];
  for (let i = 0; i < msg.tool_calls.length; i += 1) {
    const tc = msg.tool_calls[i];
    if (typeof tc !== 'object' || tc === null) continue;
    const rec = /** @type {Record<string, unknown>} */ (tc);
    const fn = typeof rec.function === 'object' && rec.function !== null
      ? /** @type {Record<string, unknown>} */ (rec.function)
      : null;
    if (!fn || typeof fn.name !== 'string' || fn.name.length === 0) continue;
    const name = normalizeReportedToolName(fn.name);
    const rawId = typeof rec.id === 'string' && rec.id.length > 0 ? rec.id : null;
    const dedupKey = rawId ? `id:${rawId}` : `anon:oaic:${msgIndex}:${i}:${name}`;
    calls.push({ dedupKey, name, isolation: extractIsolationEnum(fn.arguments) });
  }
  return calls;
}

/**
 * Extract Anthropic Messages `messages[].content[]` (`type === 'tool_use'`) entries from one message.
 * @param {Record<string, unknown>} msg
 * @param {number} msgIndex
 * @returns {ExtractedToolCall[]}
 */
function extractAnthropicToolCalls(msg, msgIndex) {
  if (!Array.isArray(msg.content)) return [];
  /** @type {ExtractedToolCall[]} */
  const calls = [];
  for (let i = 0; i < msg.content.length; i += 1) {
    const block = msg.content[i];
    if (typeof block !== 'object' || block === null) continue;
    const rec = /** @type {Record<string, unknown>} */ (block);
    if (rec.type !== 'tool_use' || typeof rec.name !== 'string' || rec.name.length === 0) continue;
    const name = normalizeReportedToolName(rec.name);
    const rawId = typeof rec.id === 'string' && rec.id.length > 0 ? rec.id : null;
    const dedupKey = rawId ? `id:${rawId}` : `anon:anth:${msgIndex}:${i}:${name}`;
    calls.push({ dedupKey, name, isolation: extractIsolationEnum(rec.input) });
  }
  return calls;
}

/**
 * Extract OpenAI Responses `function_call` and `custom_tool_call` items from request `input[]`
 * or response `output[]` arrays.
 * @param {unknown} rawItems
 * @param {string} sourceTag
 * @returns {ExtractedToolCall[]}
 */
function extractResponsesToolCalls(rawItems, sourceTag) {
  if (!Array.isArray(rawItems)) return [];
  /** @type {ExtractedToolCall[]} */
  const calls = [];
  for (let i = 0; i < rawItems.length; i += 1) {
    const item = rawItems[i];
    if (typeof item !== 'object' || item === null) continue;
    const rec = /** @type {Record<string, unknown>} */ (item);
    if (rec.type !== 'function_call' && rec.type !== 'custom_tool_call') continue;
    if (typeof rec.name !== 'string' || rec.name.length === 0) continue;
    const name = normalizeReportedToolName(rec.name);
    const rawId = typeof rec.call_id === 'string' && rec.call_id.length > 0
      ? rec.call_id
      : typeof rec.id === 'string' && rec.id.length > 0
        ? rec.id
        : null;
    const dedupKey = rawId ? `id:${rawId}` : `anon:${sourceTag}:${i}:${name}`;
    const rawArgs = rec.type === 'custom_tool_call' ? (rec.input ?? rec.arguments) : (rec.arguments ?? rec.input);
    calls.push({ dedupKey, name, isolation: extractIsolationEnum(rawArgs) });
  }
  return calls;
}

/**
 * Extract OpenAI Responses tool calls from a single response JSON object or SSE data event
 * (`output[]`, `response.output[]`, or completed `item`), supporting `previous_response_id` chains.
 * @param {Record<string, unknown>} obj
 * @returns {ExtractedToolCall[]}
 */
function extractResponseEventToolCalls(obj) {
  /** @type {ExtractedToolCall[]} */
  const calls = [];
  if (Array.isArray(obj.output)) {
    calls.push(...extractResponsesToolCalls(obj.output, 'oair-res'));
  }
  if (typeof obj.response === 'object' && obj.response !== null) {
    const resp = /** @type {Record<string, unknown>} */ (obj.response);
    if (Array.isArray(resp.output)) {
      calls.push(...extractResponsesToolCalls(resp.output, 'oair-sse-res'));
    }
  }
  if (obj.type !== 'response.output_item.added' && typeof obj.item === 'object' && obj.item !== null) {
    calls.push(...extractResponsesToolCalls([obj.item], 'oair-sse-item'));
  }
  return calls;
}

/**
 * Extract model-initiated tool calls from request conversation history across
 * OpenAI Chat Completions, OpenAI Responses, and Anthropic Messages protocols.
 * @param {Record<string, unknown>} payload
 * @returns {ExtractedToolCall[]}
 */
function extractToolCallsFromPayload(payload) {
  /** @type {ExtractedToolCall[]} */
  const calls = [];
  if (Array.isArray(payload.messages)) {
    for (let i = 0; i < payload.messages.length; i += 1) {
      const msg = payload.messages[i];
      if (typeof msg !== 'object' || msg === null) continue;
      const rec = /** @type {Record<string, unknown>} */ (msg);
      calls.push(...extractCompletionsToolCalls(rec, i));
      calls.push(...extractAnthropicToolCalls(rec, i));
    }
  }
  calls.push(...extractResponsesToolCalls(payload.input, 'oair-req'));
  return calls;
}

/**
 * Read plain text from a wire tool-result payload purely in memory for boolean error detection.
 * Tool output text is never stored in metrics or reports.
 * @param {unknown} rawContent
 * @returns {string}
 */
function extractToolResultText(rawContent) {
  if (typeof rawContent === 'string') return rawContent;
  if (!Array.isArray(rawContent)) return '';
  /** @type {string[]} */
  const parts = [];
  for (const block of rawContent) {
    if (typeof block === 'string') {
      parts.push(block);
      continue;
    }
    if (typeof block !== 'object' || block === null) continue;
    const text = /** @type {Record<string, unknown>} */ (block).text;
    if (typeof text === 'string') parts.push(text);
  }
  return parts.join('\n');
}

/**
 * Determine boolean error status from wire flags or the dsh-tools `Error: ` envelope
 * (`vendor/deepseek-harness/packages/core/tools/src/pipeline.ts:740`).
 * @param {Record<string, unknown>} rec
 * @param {unknown} rawContent
 * @returns {boolean}
 */
function detectToolResultError(rec, rawContent) {
  if (typeof rec.is_error === 'boolean') return rec.is_error;
  if (typeof rec.isError === 'boolean') return rec.isError;
  if (rec.status === 'error' || rec.status === 'failed') return true;
  const text = extractToolResultText(rawContent).trim();
  return TOOL_ERROR_TEXT_RE.test(text);
}

/**
 * Extract OpenAI Chat Completions `role: 'tool'` result status from one message.
 * @param {Record<string, unknown>} msg
 * @returns {ExtractedToolResult[]}
 */
function extractCompletionsToolResults(msg) {
  if (msg.role !== 'tool') return [];
  const rawId = typeof msg.tool_call_id === 'string' && msg.tool_call_id.length > 0 ? msg.tool_call_id : null;
  if (!rawId) return [];
  return [{ dedupKey: `id:${rawId}`, isError: detectToolResultError(msg, msg.content) }];
}

/**
 * Extract Anthropic Messages `messages[].content[]` (`type === 'tool_result'`) status.
 * @param {Record<string, unknown>} msg
 * @returns {ExtractedToolResult[]}
 */
function extractAnthropicToolResults(msg) {
  if (!Array.isArray(msg.content)) return [];
  /** @type {ExtractedToolResult[]} */
  const results = [];
  for (const block of msg.content) {
    if (typeof block !== 'object' || block === null) continue;
    const rec = /** @type {Record<string, unknown>} */ (block);
    if (rec.type !== 'tool_result') continue;
    const rawId = typeof rec.tool_use_id === 'string' && rec.tool_use_id.length > 0 ? rec.tool_use_id : null;
    if (!rawId) continue;
    results.push({ dedupKey: `id:${rawId}`, isError: detectToolResultError(rec, rec.content) });
  }
  return results;
}

/**
 * Extract OpenAI Responses `input[]` (`function_call_output` / `custom_tool_call_output`) status.
 * @param {unknown} rawInput
 * @returns {ExtractedToolResult[]}
 */
function extractResponsesToolResults(rawInput) {
  if (!Array.isArray(rawInput)) return [];
  /** @type {ExtractedToolResult[]} */
  const results = [];
  for (const item of rawInput) {
    if (typeof item !== 'object' || item === null) continue;
    const rec = /** @type {Record<string, unknown>} */ (item);
    if (rec.type !== 'function_call_output' && rec.type !== 'custom_tool_call_output') continue;
    const rawId = typeof rec.call_id === 'string' && rec.call_id.length > 0 ? rec.call_id : null;
    if (!rawId) continue;
    results.push({ dedupKey: `id:${rawId}`, isError: detectToolResultError(rec, rec.output) });
  }
  return results;
}

/**
 * Extract boolean tool-result statuses across OpenAI Chat Completions, OpenAI Responses,
 * and Anthropic Messages request history without retaining tool output payloads.
 * @param {Record<string, unknown>} payload
 * @returns {ExtractedToolResult[]}
 */
function extractToolResultsFromPayload(payload) {
  /** @type {ExtractedToolResult[]} */
  const results = [];
  if (Array.isArray(payload.messages)) {
    for (const msg of payload.messages) {
      if (typeof msg !== 'object' || msg === null) continue;
      const rec = /** @type {Record<string, unknown>} */ (msg);
      results.push(...extractCompletionsToolResults(rec));
      results.push(...extractAnthropicToolResults(rec));
    }
  }
  results.push(...extractResponsesToolResults(payload.input));
  return results;
}

/**
 * Detect system/developer prompt placement in step-1 payload.
 * @param {Record<string, unknown>} payload
 * @returns {string | null}
 */
function extractSystemRole(payload) {
  if (Array.isArray(payload.messages) && payload.messages.length > 0) {
    const first = payload.messages[0];
    if (typeof first === 'object' && first !== null) {
      const role = /** @type {Record<string, unknown>} */ (first).role;
      if (typeof role === 'string') return role;
    }
  }
  if (typeof payload.instructions === 'string') return 'instructions';
  if (payload.system !== undefined) return 'anthropic-system';
  return null;
}

/**
 * Extract numeric usage tokens from OpenAI Chat/Responses or Anthropic payloads.
 * @param {Record<string, unknown>} obj
 * @returns {{ promptTokens: number, completionTokens: number }}
 */
function extractUsageFromEvent(obj) {
  const responseObj = typeof obj.response === 'object' && obj.response !== null
    ? /** @type {Record<string, unknown>} */ (obj.response)
    : null;
  const usageSource = obj.usage ?? responseObj?.usage;
  if (typeof usageSource !== 'object' || usageSource === null) {
    return { promptTokens: 0, completionTokens: 0 };
  }
  const usage = /** @type {Record<string, unknown>} */ (usageSource);
  const rawPrompt = typeof usage.prompt_tokens === 'number'
    ? usage.prompt_tokens
    : typeof usage.input_tokens === 'number'
      ? usage.input_tokens
      : 0;
  const rawCompletion = typeof usage.completion_tokens === 'number'
    ? usage.completion_tokens
    : typeof usage.output_tokens === 'number'
      ? usage.output_tokens
      : 0;
  return { promptTokens: rawPrompt, completionTokens: rawCompletion };
}

/**
 * Extract finish reason from a JSON response or SSE chunk.
 * @param {Record<string, unknown>} obj
 * @returns {string | null}
 */
function extractFinishReason(obj) {
  if (Array.isArray(obj.choices) && obj.choices.length > 0) {
    const first = obj.choices[0];
    if (typeof first === 'object' && first !== null) {
      const reason = /** @type {Record<string, unknown>} */ (first).finish_reason;
      if (typeof reason === 'string') return reason;
    }
  }
  if (typeof obj.delta === 'object' && obj.delta !== null) {
    const stopReason = /** @type {Record<string, unknown>} */ (obj.delta).stop_reason;
    if (typeof stopReason === 'string') return stopReason;
  }
  if (typeof obj.stop_reason === 'string') return obj.stop_reason;
  return null;
}

/**
 * Parse accumulated JSON or SSE response body for token counts, finish reasons,
 * and Responses API tool calls (`output[]`, `response.output[]`, or completed `item`).
 * @param {string} rawText
 * @returns {{
 *   promptTokens: number,
 *   completionTokens: number,
 *   finishReason: string | null,
 *   toolCalls: ExtractedToolCall[],
 * }}
 */
function inspectResponseBody(rawText) {
  const trimmed = rawText.trim();
  if (!trimmed) return { promptTokens: 0, completionTokens: 0, finishReason: null, toolCalls: [] };
  if (trimmed.startsWith('{')) {
    const parsed = safeParseJsonObject(trimmed);
    if (!parsed) return { promptTokens: 0, completionTokens: 0, finishReason: null, toolCalls: [] };
    const usage = extractUsageFromEvent(parsed);
    return {
      ...usage,
      finishReason: extractFinishReason(parsed),
      toolCalls: extractResponseEventToolCalls(parsed),
    };
  }
  let promptTokens = 0;
  let completionTokens = 0;
  /** @type {string | null} */
  let finishReason = null;
  /** @type {ExtractedToolCall[]} */
  const toolCalls = [];
  for (const line of trimmed.split(/\r?\n/u)) {
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') continue;
    const parsed = safeParseJsonObject(data);
    if (!parsed) continue;
    const usage = extractUsageFromEvent(parsed);
    if (usage.promptTokens > promptTokens) promptTokens = usage.promptTokens;
    if (usage.completionTokens > completionTokens) completionTokens = usage.completionTokens;
    const reason = extractFinishReason(parsed);
    if (reason) finishReason = reason;
    toolCalls.push(...extractResponseEventToolCalls(parsed));
  }
  return { promptTokens, completionTokens, finishReason, toolCalls };
}

/**
 * Combine upstream target base URL and incoming path without duplicating trailing `/v1`.
 * @param {URL} upstreamBase
 * @param {string} incomingPath
 * @returns {URL}
 */
function buildForwardUrl(upstreamBase, incomingPath) {
  const basePath = upstreamBase.pathname.replace(/\/+$/u, '');
  let pathPart = incomingPath.startsWith('/') ? incomingPath : `/${incomingPath}`;
  if (basePath.endsWith('/v1') && (pathPart === '/v1' || pathPart.startsWith('/v1/'))) {
    pathPart = pathPart.slice(3) || '/';
  }
  const url = new URL(upstreamBase.toString());
  const parsedIncoming = new URL(pathPart, 'http://proxy.invalid');
  url.pathname = `${basePath}${parsedIncoming.pathname}` || '/';
  url.search = parsedIncoming.search;
  return url;
}

/**
 * Strip hop-by-hop headers before forwarding upstream.
 * @param {http.IncomingHttpHeaders} incoming
 * @param {string} targetHost
 * @param {number} bodyLength
 * @returns {Record<string, string | string[]>}
 */
function buildForwardHeaders(incoming, targetHost, bodyLength) {
  /** @type {Record<string, string | string[]>} */
  const out = {};
  for (const [key, value] of Object.entries(incoming)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (lower === 'host' || lower === 'connection' || lower === 'content-length') continue;
    out[key] = value;
  }
  out.host = targetHost;
  if (bodyLength > 0) {
    out['content-length'] = String(bodyLength);
  }
  return out;
}

/**
 * Create a mutable metering accumulator and bind per-request capture.
 * @returns {{
 *   recordRequest: (requestBytes: number, bodyText: string) => { isMain: boolean, isStep1: boolean },
 *   recordResponse: (rawResponseText: string, isStep1: boolean) => void,
 *   snapshot: () => MeteringMetrics,
 * }}
 */
function createMetricsState() {
  let httpRequests = 0;
  let mainHttpRequests = 0;
  /** @type {number | null} */
  let step1Bytes = null;
  /** @type {number | null} */
  let step1PromptTokens = null;
  let totalPromptTokens = 0;
  let totalCompletionTokens = 0;
  /** @type {string | null} */
  let step1SystemRole = null;
  /** @type {number | null} */
  let step1ToolCount = null;
  /** @type {string[]} */
  let step1Tools = [];
  /** @type {string[]} */
  const finishReasons = [];
  /** @type {Map<string, RecordedToolCall>} */
  const toolCallsByKey = new Map();
  /** @type {Map<string, boolean>} */
  const pendingResults = new Map();
  /** @type {RecordedToolCall[]} */
  const toolCalls = [];

  /**
   * Register deduplicated tool calls into the shared call table, preserving any
   * previously observed pending result status and upgrading `null` isolation when known.
   * @param {readonly ExtractedToolCall[]} calls
   */
  function registerToolCalls(calls) {
    for (const call of calls) {
      const existing = toolCallsByKey.get(call.dedupKey);
      if (existing) {
        if (existing.isolation === null && call.isolation !== null) {
          existing.isolation = call.isolation;
        }
        continue;
      }
      const pendingIsError = pendingResults.get(call.dedupKey);
      /** @type {RecordedToolCall} */
      const entry = {
        name: call.name,
        isolation: call.isolation,
        hasResult: pendingIsError !== undefined,
        isError: pendingIsError ?? false,
      };
      if (pendingIsError !== undefined) pendingResults.delete(call.dedupKey);
      toolCallsByKey.set(call.dedupKey, entry);
      toolCalls.push(entry);
    }
  }

  /**
   * Merge deduplicated tool calls and boolean result statuses from one parsed request payload.
   * @param {Record<string, unknown>} payload
   */
  function recordToolActivity(payload) {
    registerToolCalls(extractToolCallsFromPayload(payload));
    for (const res of extractToolResultsFromPayload(payload)) {
      const existing = toolCallsByKey.get(res.dedupKey);
      if (existing) {
        existing.hasResult = true;
        if (res.isError) existing.isError = true;
      } else {
        const prev = pendingResults.get(res.dedupKey) ?? false;
        pendingResults.set(res.dedupKey, prev || res.isError);
      }
    }
  }

  return {
    recordRequest(requestBytes, bodyText) {
      httpRequests += 1;
      const parsed = safeParseJsonObject(bodyText);
      const tools = parsed ? extractToolNames(parsed.tools) : [];
      const hasMessages = Boolean(parsed && (Array.isArray(parsed.messages) || parsed.input !== undefined));
      const isMain = hasMessages && tools.length > 0;
      if (isMain) mainHttpRequests += 1;
      const isStep1 = isMain && step1Bytes === null;
      if (isStep1 && parsed) {
        step1Bytes = requestBytes;
        step1ToolCount = tools.length;
        step1Tools = tools;
        step1SystemRole = extractSystemRole(parsed);
      }
      if (parsed) {
        recordToolActivity(parsed);
      }
      return { isMain, isStep1 };
    },
    recordResponse(rawResponseText, isStep1) {
      const parsed = inspectResponseBody(rawResponseText);
      totalPromptTokens += parsed.promptTokens;
      totalCompletionTokens += parsed.completionTokens;
      if (isStep1 && parsed.promptTokens > 0) {
        step1PromptTokens = parsed.promptTokens;
      }
      if (parsed.finishReason) {
        finishReasons.push(parsed.finishReason);
      }
      if (parsed.toolCalls.length > 0) {
        registerToolCalls(parsed.toolCalls);
      }
    },
    snapshot() {
      return {
        httpRequests,
        mainHttpRequests,
        step1Bytes,
        step1PromptTokens,
        totalPromptTokens,
        totalCompletionTokens,
        step1SystemRole,
        step1ToolCount,
        step1Tools: [...step1Tools],
        finishReasons: [...finishReasons],
        toolCalls: toolCalls.map(call => ({ ...call })),
      };
    },
  };
}

/**
 * Forward one request through `http`/`https` without inheriting ambient proxy settings.
 * @param {URL} targetUrl
 * @param {string} method
 * @param {Record<string, string | string[]>} headers
 * @param {Buffer} bodyBuf
 * @param {http.ServerResponse} clientRes
 * @param {(responseText: string) => void} onComplete
 */
function forwardUpstream(targetUrl, method, headers, bodyBuf, clientRes, onComplete) {
  const transport = targetUrl.protocol === 'https:' ? https : http;
  const upstreamReq = transport.request(
    targetUrl,
    { method, headers },
    (upstreamRes) => {
      clientRes.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
      /** @type {Buffer[]} */
      const captured = [];
      let capturedBytes = 0;
      upstreamRes.on('data', (chunk) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (capturedBytes + buf.byteLength <= MAX_RESPONSE_INSPECT_BYTES) {
          captured.push(buf);
          capturedBytes += buf.byteLength;
        }
        clientRes.write(buf);
      });
      upstreamRes.on('end', () => {
        clientRes.end();
        onComplete(Buffer.concat(captured).toString('utf8'));
      });
      upstreamRes.on('error', (error) => {
        if (!clientRes.headersSent) clientRes.writeHead(502);
        if (!clientRes.writableEnded) clientRes.end(String(error));
        onComplete('');
      });
    },
  );
  upstreamReq.on('error', (error) => {
    if (!clientRes.headersSent) {
      clientRes.writeHead(502, { 'content-type': 'application/json' });
    }
    if (!clientRes.writableEnded) {
      clientRes.end(JSON.stringify({ error: { message: error.message } }));
    }
    onComplete('');
  });
  if (bodyBuf.byteLength > 0) upstreamReq.write(bodyBuf);
  upstreamReq.end();
}

/**
 * Start a localhost HTTP metering proxy forwarding requests to `targetBaseUrl`.
 * @param {string} targetBaseUrl
 * @returns {Promise<{
 *   url: string,
 *   snapshotMetrics: () => MeteringMetrics,
 *   resetMetrics: () => void,
 *   close: () => Promise<void>,
 * }>}
 */
export async function startMeteringProxy(targetBaseUrl) {
  const upstreamBase = new URL(targetBaseUrl);
  let state = createMetricsState();

  const server = http.createServer(async (req, res) => {
    /** @type {Buffer} */
    let bodyBuf;
    try {
      const read = await readBodyLimited(req, MAX_PROXY_BODY_BYTES, { buffer: true, res });
      bodyBuf = Buffer.isBuffer(read) ? read : Buffer.from(read);
    } catch (error) {
      if (!res.headersSent) {
        const status = /** @type {{ code?: string } | undefined} */ (error)?.code === 'BODY_TOO_LARGE' ? 413 : 400;
        res.writeHead(status, { connection: 'close' });
      }
      if (!res.writableEnded) res.end();
      return;
    }
    const targetUrl = buildForwardUrl(upstreamBase, req.url ?? '/');
    const headers = buildForwardHeaders(req.headers, upstreamBase.host, bodyBuf.byteLength);
    const meta = state.recordRequest(bodyBuf.byteLength, bodyBuf.toString('utf8'));
    forwardUpstream(targetUrl, req.method ?? 'POST', headers, bodyBuf, res, (responseText) => {
      state.recordResponse(responseText, meta.isStep1);
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve(undefined);
    });
  });

  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('Failed to bind metering proxy on loopback');
  }
  const url = `http://127.0.0.1:${address.port}`;

  return {
    url,
    snapshotMetrics: () => state.snapshot(),
    resetMetrics: () => {
      state = createMetricsState();
    },
    close: () => new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    }),
  };
}
