import type { validateWhaleDocument as ValidateWhaleDocument } from './validate.ts';
import { MAX_STATE_PATCH_KEYS, STATE_PATCH_KEY_PATTERN, type SourceLanguage } from '../viewer/protocol.ts';

declare function require(id: string): unknown;

const MAX_STATE_PATCH_BYTES = 32_768;
const MAX_TARGET_ID_LENGTH = 256;
const textEncoder = new TextEncoder();

let cachedValidator: typeof ValidateWhaleDocument | undefined;
function loadValidator(): typeof ValidateWhaleDocument {
  if (cachedValidator === undefined) {
    const mod = require('./host-validator.cjs') as { validateWhaleDocument: typeof ValidateWhaleDocument };
    cachedValidator = mod.validateWhaleDocument;
  }
  return cachedValidator;
}

function record(value: unknown): value is Record<string, unknown> { return typeof value === 'object' && value !== null && !Array.isArray(value); }
const languages = new Set<SourceLanguage>(['whale-ui']);

function validateStatePatch(targetIdRaw: unknown, statePatchRaw: unknown) {
  if (typeof targetIdRaw !== 'string' || targetIdRaw.trim().length === 0 || targetIdRaw.length > MAX_TARGET_ID_LENGTH) {
    throw new Error('targetId must be a non-empty string (at most 256 characters) when using statePatch.');
  }
  if (!record(statePatchRaw)) throw new Error('statePatch must be a non-empty JSON object of $variable keys.');
  const entries = Object.entries(statePatchRaw);
  if (entries.length === 0 || entries.length > MAX_STATE_PATCH_KEYS) {
    throw new Error(`statePatch must contain between 1 and ${MAX_STATE_PATCH_KEYS} $variable keys.`);
  }
  for (const [key, value] of entries) {
    if (!STATE_PATCH_KEY_PATTERN.test(key)) throw new Error(`Invalid statePatch key "${key}": keys must start with "$" and be valid identifiers.`);
    if (value === undefined) throw new Error(`statePatch value for "${key}" must be JSON-serializable (use null instead of undefined).`);
  }
  let serialized: string;
  try { serialized = JSON.stringify(statePatchRaw); }
  catch { throw new Error('statePatch must be JSON-serializable.'); }
  if (typeof serialized !== 'string' || textEncoder.encode(serialized).length > MAX_STATE_PATCH_BYTES) {
    throw new Error(`statePatch exceeds the ${MAX_STATE_PATCH_BYTES} byte limit.`);
  }
  return {
    version: 1 as const,
    mode: 'state-patch' as const,
    targetId: targetIdRaw.trim(),
    statePatch: JSON.parse(serialized) as Record<string, unknown>,
  };
}

/** A complete program or in-place state patch is persisted as tool-owned presentation metadata for replay. */
export const renderUiTool = {
  name: 'render_ui',
  description: 'Create or update an interactive answer in this conversation. Pass a complete Whale UI program (or spec) to display a new page, or pass targetId ("latest" or an existing surface id) with statePatch to update $variable values in place without regenerating the program. Local controls run locally. After success, finish with at most one short sentence.',
  parameters: { type: 'object', properties: {
    program: { type: 'string', description: 'A complete Whale UI language program, starting with root = Col(...).' },
    language: { type: 'string', enum: ['whale-ui'], description: 'Defaults to whale-ui.' },
    spec: { type: 'object', description: 'An existing declarative interface specification. Supply exactly one of program or spec (mutually exclusive with targetId/statePatch).', additionalProperties: true },
    targetId: { type: 'string', description: 'Existing Whale UI surface/instanceId to update in place with statePatch, or "latest" for the most recent surface in this session.' },
    statePatch: { type: 'object', description: 'Partial map of mutable $variable values (keys starting with "$") to patch in place on targetId.', additionalProperties: true },
  }, additionalProperties: false },
  output: {
    schema: {
      type: 'object',
      properties: {
        version: { type: 'integer', const: 1 },
        mode: { type: 'string', enum: ['state-patch'] },
        language: { type: 'string' },
        program: { type: 'string' },
        targetId: { type: 'string' },
        statePatch: { type: 'object', additionalProperties: true },
      },
      required: ['version'],
      additionalProperties: false,
    },
    render(_args: unknown, value: unknown) {
      if (record(value) && value.mode === 'state-patch') {
        return [{ type: 'text', text: 'The existing Whale UI surface state has been updated in place. Finish now with at most one short sentence.' }];
      }
      return [{ type: 'text', text: 'The interactive interface is ready in this conversation. Finish now with at most one short sentence; the page already contains the results. Do not render it again or repeat its figures and instructions in prose.' }];
    },
    presentationMeta(_args: unknown, value: unknown) { return { whaleUi: value }; },
  },
  async execute(args: unknown) {
    if (!record(args)) throw new Error('Supply either a complete program/spec or a targetId with statePatch.');
    const hasProgram = typeof args.program === 'string';
    const hasSpec = record(args.spec);
    const hasPatch = args.targetId !== undefined || args.statePatch !== undefined;
    if (hasPatch) {
      if (hasProgram || hasSpec || args.language !== undefined) {
        throw new Error('Cannot combine targetId/statePatch with program, spec, or language.');
      }
      return validateStatePatch(args.targetId, args.statePatch);
    }
    if (hasProgram === hasSpec) throw new Error('Supply exactly one complete program or declarative spec.');
    const program = hasProgram ? args.program as string : JSON.stringify(args.spec);
    const language = args.language === undefined ? 'whale-ui' : args.language;
    if (typeof language !== 'string' || !languages.has(language as SourceLanguage)) throw new Error('The interface language is unsupported.');
    const result = loadValidator()(program, language as SourceLanguage);
    if (!result.complete) throw new Error(`The interface is incomplete or invalid:\n${result.errors.join('\n')}`);
    return { version: 1 as const, language, program };
  },
  isConcurrencySafe() { return true; },
  presentCall() { return { card: 'generic', title: 'Whale UI', kind: 'other' }; },
};
