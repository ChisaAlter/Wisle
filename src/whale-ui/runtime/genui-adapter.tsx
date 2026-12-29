import { useCallback, useContext, useEffect, useMemo } from 'react';
import { z } from 'zod/v4';
import { defineComponent, useComponentIdentity, useComponentState, useIsStreaming, useTriggerAction } from '../react/index.ts';
import { ExportableGenuiBlock, COMPONENT_SCHEMAS, GENUI_NATIVE_TYPES, processGenuiSpec, resolveFence, type BlockInteractionState, type GenuiActionHandler, type GenuiProcessResult, type GenuiSpec } from '../genui/embed.ts';
import { loadGenuiAsset, type GenuiAssetName } from '../genui/client/asset-loader.ts';
import { CORE_PRESETS } from '../genui/client/echarts-engine.ts';
import { specFingerprint } from '../genui/client/GenuiBlock.tsx';
import { walkRawGenuiNodes } from '../genui/client/walk-spec.ts';
import { t, type MessageKey } from '../components/locale.ts';
import type { Diagnostic, SourceLanguage } from '../viewer/protocol.ts';
import { specialized } from './genui-definitions.ts';
import { RenderDiagnosticsContext } from './render-diagnostics.ts';
import type { GenuiRenderDiagnosticsSnapshot } from '../genui/client/render-diagnostics.tsx';

export const HEAVY_STREAMING_TYPES = new Set(['echart', 'map', 'scene3d', 'mermaid', 'plot', 'diagram']);

const HEAVY_DEFAULT_HEIGHTS: Record<string, number> = {
  map: 320,
  echart: 300,
  scene3d: 240,
  diagram: 240,
  plot: 220,
  mermaid: 200,
};

const STREAMING_LABELS: Record<string, MessageKey> = {
  map: 'streamingMap',
  echart: 'streamingEchart',
  plot: 'streamingPlot',
  scene3d: 'streamingScene3d',
  mermaid: 'streamingMermaid',
  diagram: 'streamingDiagram',
};

function echartAssetForRawNode(node: Record<string, unknown>): GenuiAssetName {
  if (node.option !== undefined) return 'echarts-full';
  const preset = typeof node.preset === 'string' ? node.preset : (typeof node.chart === 'string' ? node.chart : 'bar');
  return CORE_PRESETS.has(preset) ? 'echarts-core' : 'echarts-full';
}

function heavyAssetForNode(type: string, node: Record<string, unknown>): GenuiAssetName | null {
  switch (type) {
    case 'map': return 'maplibre';
    case 'mermaid': return 'mermaid';
    case 'scene3d': return 'three';
    case 'echart': return echartAssetForRawNode(node);
    default: return null;
  }
}

function clampPlaceholderHeight(height: unknown, kind?: string): number {
  const fallback = (kind && HEAVY_DEFAULT_HEIGHTS[kind]) || 160;
  const raw = typeof height === 'number' && Number.isFinite(height) && height > 0 ? Math.round(height) : fallback;
  return Math.max(120, Math.min(960, raw));
}

export interface HeavyStreamingInfo {
  hasHeavy: boolean;
  kind?: string;
  height?: number;
  assets: GenuiAssetName[];
}

export function collectHeavyStreamingInfo(spec: unknown): HeavyStreamingInfo {
  let hasHeavy = false;
  let kind: string | undefined;
  let declaredHeight: number | undefined;
  let maxDefaultHeight = 0;
  const assets = new Set<GenuiAssetName>();
  walkRawGenuiNodes(spec, node => {
    if (typeof node.type !== 'string' || !HEAVY_STREAMING_TYPES.has(node.type)) return;
    hasHeavy = true;
    kind ??= node.type;
    if (typeof node.height === 'number' && Number.isFinite(node.height) && node.height > 0) {
      declaredHeight = Math.max(declaredHeight ?? 0, Math.round(node.height));
    } else {
      maxDefaultHeight = Math.max(maxDefaultHeight, HEAVY_DEFAULT_HEIGHTS[node.type] ?? 160);
    }
    const asset = heavyAssetForNode(node.type, node);
    if (asset !== null) assets.add(asset);
  });
  return {
    hasHeavy,
    kind,
    height: hasHeavy ? clampPlaceholderHeight(declaredHeight ?? maxDefaultHeight, kind) : undefined,
    assets: [...assets],
  };
}

export function containsHeavyStreamingNode(spec: unknown): boolean {
  return collectHeavyStreamingInfo(spec).hasHeavy;
}

function StreamingPlaceholder({ kind, height, assets }: { kind?: string; height?: number; assets?: readonly GenuiAssetName[] }) {
  const assetsKey = assets?.join(',') ?? '';
  useEffect(() => {
    if (!assetsKey) return;
    for (const asset of assetsKey.split(',') as GenuiAssetName[]) {
      void loadGenuiAsset(asset).catch(() => {});
    }
  }, [assetsKey]);
  const resolvedHeight = clampPlaceholderHeight(height, kind);
  const label = t((kind && STREAMING_LABELS[kind]) || 'streamingVisual');
  return <div className="whale-streaming-placeholder" role="status" aria-busy="true" data-whale-streaming-kind={kind} style={{ minHeight: `${resolvedHeight}px` }}>
    <span className="whale-streaming-placeholder-label">{label}</span>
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
  const heavyInfo = useMemo(() => (streaming ? collectHeavyStreamingInfo(spec) : null), [streaming, spec]);
  if (heavyInfo?.hasHeavy) return <StreamingPlaceholder kind={heavyInfo.kind} height={heavyInfo.height} assets={heavyInfo.assets} />;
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
    const heavyInfo = useMemo(() => (streaming ? collectHeavyStreamingInfo(result.spec ?? props.spec) : null), [streaming, result.spec, props.spec]);
    if (heavyInfo?.hasHeavy) return <StreamingPlaceholder kind={heavyInfo.kind} height={heavyInfo.height} assets={heavyInfo.assets} />;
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
    if (streaming && HEAVY_STREAMING_TYPES.has(type)) {
      const asset = heavyAssetForNode(type, props.options);
      const height = typeof props.options.height === 'number' ? props.options.height : undefined;
      return <StreamingPlaceholder kind={type} height={height} assets={asset ? [asset] : undefined} />;
    }
    if (!result.spec || result.errors.length) throw new Error(result.errors.join('\n') || `${name} options are invalid.`);
    return <GenuiContent spec={result.spec} identity={statementId ?? name} />;
  },
}))];

export type CompiledDocument = { program: string; diagnostics: Diagnostic[]; complete: boolean; failed?: boolean; panel?: { spec: GenuiSpec; append: boolean } };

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
  if (!result.spec) return { program: 'root = Col([])', diagnostics, complete: false, failed: true };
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
