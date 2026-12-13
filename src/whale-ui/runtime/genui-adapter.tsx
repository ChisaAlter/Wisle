import { useCallback, useContext, useEffect, useMemo } from 'react';
import { z } from 'zod/v4';
import { defineComponent, useComponentIdentity, useComponentState, useIsStreaming, useTriggerAction } from '../react/index.ts';
import { ExportableGenuiBlock, COMPONENT_SCHEMAS, GENUI_NATIVE_TYPES, processGenuiSpec, resolveFence, type BlockInteractionState, type GenuiActionHandler, type GenuiProcessResult, type GenuiSpec } from '../genui/embed.ts';
import { specFingerprint } from '../genui/client/GenuiBlock.tsx';
import { walkRawGenuiNodes } from '../genui/client/walk-spec.ts';
import type { Diagnostic, SourceLanguage } from '../viewer/protocol.ts';
import { specialized } from './genui-definitions.ts';
import { RenderDiagnosticsContext } from './render-diagnostics.ts';
import type { GenuiRenderDiagnosticsSnapshot } from '../genui/client/render-diagnostics.tsx';

export const HEAVY_STREAMING_TYPES = new Set(['echart', 'map', 'scene3d', 'mermaid', 'plot', 'diagram']);

export function containsHeavyStreamingNode(spec: unknown): boolean {
  let found = false;
  walkRawGenuiNodes(spec, node => {
    if (typeof node.type === 'string' && HEAVY_STREAMING_TYPES.has(node.type)) found = true;
  });
  return found;
}

function StreamingPlaceholder({ kind }: { kind?: string }) {
  return <div className="whale-streaming-placeholder" role="status" aria-busy="true" data-whale-streaming-kind={kind}>
    <span className="whale-streaming-placeholder-bar" />
    <span className="whale-streaming-placeholder-bar short" />
  </div>;
}

const EMPTY_GENUI_STATE: BlockInteractionState = {};
const processedSpecCache = new WeakMap<Record<string, unknown>, GenuiProcessResult>();
const specializedSpecCache = new WeakMap<Record<string, unknown>, Map<string, GenuiProcessResult>>();

function getProcessedSpec(spec: Record<string, unknown>): GenuiProcessResult {
  const cached = processedSpecCache.get(spec);
  if (cached !== undefined) return cached;
  const result = processGenuiSpec(spec);
  processedSpecCache.set(spec, result);
  return result;
}

function getProcessedSpecialized(type: string, options: Record<string, unknown>): GenuiProcessResult {
  let byType = specializedSpecCache.get(options);
  const cached = byType?.get(type);
  if (cached !== undefined) return cached;
  const result = processGenuiSpec({ items: [{ ...options, type }] });
  if (byType === undefined) {
    byType = new Map();
    specializedSpecCache.set(options, byType);
  }
  byType.set(type, result);
  return result;
}

function GenuiContent({ spec, identity }: { spec: GenuiSpec; identity: string }) {
  const [state, setState] = useComponentState<BlockInteractionState>(`genui:${identity}`, EMPTY_GENUI_STATE);
  const streaming = useIsStreaming();
  const owner = useContext(RenderDiagnosticsContext);
  const componentIdentity = useComponentIdentity();
  const onDiagnostics = useCallback((snapshot: GenuiRenderDiagnosticsSnapshot) => {
    owner?.report(componentIdentity, snapshot.sourceId, snapshot.diagnostics.map(diagnostic => ({ phase: 'render', code: diagnostic.code, path: diagnostic.path, message: diagnostic.message })));
  }, [owner, componentIdentity]);
  useEffect(() => () => owner?.report(componentIdentity, owner.sourceId, []), [owner, componentIdentity]);
  const trigger = useTriggerAction();
  const act = useCallback<GenuiActionHandler>(async (action, payload) => {
    try {
      await trigger(action, undefined, { type: 'continue_conversation', params: { context: { action, ...payload } } });
      return { status: 'queued' };
    } catch (error) { return { status: 'failed', message: error instanceof Error ? error.message : String(error) }; }
  }, [trigger]);
  const update = useCallback((value: BlockInteractionState) => { setState(value); }, [setState]);
  const hasHeavyStreaming = useMemo(() => (streaming ? containsHeavyStreamingNode(spec) : false), [streaming, spec]);
  if (hasHeavyStreaming) return <StreamingPlaceholder />;
  const diagnosticSourceId = owner?.sourceId ?? specFingerprint(spec);
  return <ExportableGenuiBlock spec={spec} stateKey={identity} animateEntrance={streaming} exportEnabled={!streaming}
    initialState={state} onStateChange={update} onAction={streaming ? undefined : act}
    diagnosticSourceId={diagnosticSourceId} onRenderDiagnostics={onDiagnostics} />;
}

const specValue = z.record(z.string(), z.unknown());
const Genui = defineComponent({
  name: 'Genui',
  props: z.object({ spec: specValue }),
  description: 'Render an existing declarative GenUI specification with the shared Whale UI state and action host.',
  component: ({ props, statementId }) => {
    const streaming = useIsStreaming();
    const result = useMemo(() => getProcessedSpec(props.spec), [props.spec]);
    if (streaming && containsHeavyStreamingNode(result.spec ?? props.spec)) return <StreamingPlaceholder />;
    if (!result.spec || result.errors.length) throw new Error(result.errors.join('\n') || 'The GenUI specification is invalid.');
    return <GenuiContent spec={result.spec} identity={statementId ?? 'genui'} />;
  },
});

/** Specialized families use the same component registry, store and awaited action executor. */
export const genuiComponents = [Genui, ...specialized.map(([name, type, description]) => defineComponent({
  name,
  props: z.object({ options: specValue }),
  description: `${description} Pass the options object from the ${type} component schema.`,
  component: ({ props, statementId }) => {
    const streaming = useIsStreaming();
    const result = useMemo(() => getProcessedSpecialized(type, props.options), [props.options]);
    if (streaming && HEAVY_STREAMING_TYPES.has(type)) return <StreamingPlaceholder kind={type} />;
    if (!result.spec || result.errors.length) throw new Error(result.errors.join('\n') || `${name} options are invalid.`);
    return <GenuiContent spec={result.spec} identity={statementId ?? name} />;
  },
}))];

export type CompiledDocument = { program: string; diagnostics: Diagnostic[]; complete: boolean; panel?: { spec: GenuiSpec; append: boolean } };

/** Strip panel routing flags so the rendered spec and panel payload stay aligned. */
function stripPanelFlags(spec: GenuiSpec): { spec: GenuiSpec; panel: boolean; append: boolean } {
  const { panel, append, ...clean } = spec;
  return { spec: clean, panel: panel === true, append: append === true };
}

/** Whale UI JSON specs and DSL programs enter one renderer and one state owner. */
export function compileDocument(program: string, language: SourceLanguage, streaming: boolean): CompiledDocument {
  if (language !== 'whale-ui' || !program.trimStart().startsWith('{')) return { program, diagnostics: [], complete: true };
  const result = resolveFence(program, { settled: !streaming });
  const diagnostics: Diagnostic[] = result.errors.map(message => ({ phase: 'parse', code: 'genui-invalid', message }));
  if (!result.spec) return { program: 'root = Col([])', diagnostics, complete: false };
  const { spec, panel, append } = stripPanelFlags(result.spec);
  return {
    program: `root = Col([genui])\ngenui = Genui(${JSON.stringify(spec)})`,
    diagnostics,
    complete: result.complete,
    ...(panel ? { panel: { spec, append } } : {}),
  };
}

/** The model guide and typed adapters read this same runtime metadata. */
export const genuiSchema = Object.fromEntries(Object.entries(COMPONENT_SCHEMAS).filter(([name]) => GENUI_NATIVE_TYPES.has(name)));
