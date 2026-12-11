/**
 * Dedicated hidden preset (`dsh-project-coordinator`) and durable coordinator role recognition
 * for Wisle Projects.
 *
 * New Project coordinator sessions are created with `agentPreset: 'dsh-project-coordinator'`
 * so coding-only prompts (`wisle:engineering-policy`) exclude them deterministically.
 * Historical coordinator sessions created before this preset existed continue to be recognized
 * via their durable role persisted in `project.json` (`coordinatorSessionId`) or session metadata.
 */
import { COORDINATOR_PRESET_ID, messageOf } from './schema.js';

export { COORDINATOR_PRESET_ID };

export const LEGACY_PRESET_ALIASES = Object.freeze([
  'project-coordinator',
  'project-worker',
  'project-worker-readonly',
  'project-worker-research',
  'project-worker-docs',
  'project-worker-development',
]);

const DURABLE_COORDINATOR_ORIGINS = Object.freeze(new Set([
  'project-coordinator',
  COORDINATOR_PRESET_ID,
]));

/**
 * Hidden preset definition for Project coordinator sessions.
 * Coordinator sessions clarify, fan out workers via `projects_*`, manage memory/library,
 * and summarize results — they do not run direct coding/shell tools.
 */
export function coordinatorPresetDefinition() {
  return {
    id: COORDINATOR_PRESET_ID,
    name: 'Project Coordinator',
    description: 'Dedicated hidden preset for Wisle Project coordinator sessions.',
    order: 93,
    hidden: true,
    plugins: [
      { id: 'persona', name: '@deepseek-ai/dsh-persona', config: { includeRuntimeContext: true, prefix: '' } },
      { id: 'time-context', name: '@deepseek-ai/dsh-time-context' },
      { id: 'agent-instructions', name: '@deepseek-ai/dsh-agent-instructions', config: { maxBytes: 65536 } },
      { id: 'tool-ask-user', name: '@deepseek-ai/dsh-tool-ask-user' },
      { id: 'present', name: '@deepseek-ai/dsh-tool-present' },
      {
        id: 'compaction',
        name: 'cordis:group',
        group: true,
        isolate: { compaction: true, toolResultPruner: true },
        config: [
          { id: 'compaction-basic', name: '@deepseek-ai/dsh-compaction-basic' },
          { id: 'command-compact', name: '@deepseek-ai/dsh-command-compact' },
          {
            id: 'tool-result-pruner',
            name: '@deepseek-ai/dsh-compaction-tool-result-pruner',
            config: { thresholdChars: 8192, headChars: 4096, tailChars: 1024 },
          },
        ],
      },
    ],
  };
}

/** @param {any} target */
function extractSessionTarget(target) {
  if (typeof target === 'string') {
    return { agent: null, session: null, sessionId: target.trim() };
  }
  const agent = target.agent ?? (target.session ? target : null);
  const session = agent?.session ?? (target.header ? target : target.session) ?? null;
  const rawId = session?.id ?? agent?.id ?? target.id ?? '';
  return { agent, session, sessionId: typeof rawId === 'string' ? rawId.trim() : '' };
}

/** @param {any} agent @param {any} session @param {any} ctx */
function hasCoordinatorPreset(agent, session, ctx) {
  const presets = agent?.ctx?.get?.('agentPresets') ?? ctx?.get?.('agentPresets') ?? ctx?.agentPresets;
  if (!presets) return false;
  if (agent?.ctx && typeof presets.composedPreset === 'function'
    && presets.composedPreset(agent.ctx) === COORDINATOR_PRESET_ID) {
    return true;
  }
  return Boolean(session && typeof presets.presetForSession === 'function'
    && presets.presetForSession(session) === COORDINATOR_PRESET_ID);
}

/** @param {any} session */
function hasCoordinatorHeaderRole(session) {
  const header = session?.header;
  if (!header || typeof header !== 'object') return false;
  const origin = typeof header.origin === 'string' ? header.origin.trim().toLowerCase() : '';
  const role = typeof header.role === 'string' ? header.role.trim().toLowerCase() : '';
  if (DURABLE_COORDINATOR_ORIGINS.has(origin) || role === 'coordinator' || DURABLE_COORDINATOR_ORIGINS.has(role)) {
    return true;
  }
  return header.presentation?.owner === 'dsh-project';
}

/**
 * Identify whether a live context, agent, or historical session holds the Project Coordinator role.
 * Checks durable `project.json` coordinator ownership first, then live/persisted preset and header markers.
 *
 * @param {any} store
 * @param {any} target Session, agent, or assemble/tool context
 * @param {any} [ctx]
 * @returns {boolean}
 */
export function isCoordinatorSessionRole(store, target, ctx = null) {
  if (!target) return false;
  const { agent, session, sessionId } = extractSessionTarget(target);
  if (sessionId && store?.getCoordinatorInfo?.(sessionId)) return true;
  if (hasCoordinatorPreset(agent, session, ctx)) return true;
  return hasCoordinatorHeaderRole(session);
}

/**
 * Register the dedicated `dsh-project-coordinator` preset plus legacy compatibility aliases.
 * @param {any} ctx
 */
export function registerProjectPresets(ctx) {
  ctx.inject(['agentPresets'], async (/** @type {any} */ presetCtx) => {
    const registry = presetCtx.agentPresets;
    if (!registry || typeof registry.register !== 'function') return;
    let existing = new Set();
    try {
      if (typeof registry.list === 'function') {
        const rows = await registry.list();
        existing = new Set((Array.isArray(rows) ? rows : []).map((row) => row?.id).filter(Boolean));
      }
    } catch {
      existing = new Set();
    }

    const definitions = [
      coordinatorPresetDefinition(),
      ...LEGACY_PRESET_ALIASES.map((id) => ({
        id,
        name: `Legacy ${id}`,
        hidden: true,
        plugins: [],
      })),
    ];

    for (const def of definitions) {
      if (existing.has(def.id)) continue;
      try {
        const dispose = await registry.register(def);
        if (typeof dispose === 'function') {
          presetCtx.effect(() => dispose, `dsh-project: preset ${def.id}`);
        }
      } catch (error) {
        console.warn(`dsh-project: could not register preset ${def.id}: ${messageOf(error)}`);
      }
    }
  });
}
