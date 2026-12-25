import '../components/styles.css';
import 'katex/dist/katex.min.css';
import './styles.css';
import { Component, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { createStore, type OpenUIError, type ParseResult, type ActionEvent } from '../language/index.ts';
import { Renderer } from '../react/index.ts';
import { createWhaleLibrary } from '../library.ts';
import { compileDocument, genuiComponents } from '../runtime/genui-adapter.tsx';
import { RenderDiagnosticsContext } from '../runtime/render-diagnostics.ts';
import { createPersistentStore, documentState, restoreDocumentState } from '../runtime/state.ts';
import { setGenuiAssetLoader, setGenuiBundleLoader, setGenuiDownloadHandler, setGenuiLocale, setGenuiMapConfig } from '../genui/embed.ts';
import { GenuiFileLinkContext } from '../genui/client/file-link-context.tsx';
import { createHostBridge } from './bridge.ts';
import { applyTheme } from './theme.ts';
import {
  DEFAULT_WHALE_CAPABILITIES,
  resolveWhaleCapabilities,
  type Diagnostic,
  type HostMessage,
  type InteractionState,
  type SourceLanguage,
  type WhaleCapabilities,
  type WhaleTheme,
} from './protocol.ts';

// Trusted host basemaps for the map nodes — never model JSON. Raster
// tiles match Carto basemaps across light and dark themes.
type CartoMapConfig = NonNullable<Parameters<typeof setGenuiMapConfig>[0]>;
function cartoRasterConfig(variant: 'light_all' | 'dark_all'): CartoMapConfig {
  return {
    style: {
      version: 8,
      sources: {
        carto: {
          type: 'raster',
          tiles: [`https://basemaps.cartocdn.com/${variant}/{z}/{x}/{y}.png`],
          tileSize: 256,
          attribution: '© OpenStreetMap contributors © CARTO',
        },
      },
      layers: [{ id: 'carto', type: 'raster', source: 'carto' }],
    },
  };
}
const CARTO_MAP_CONFIGS: Record<'light' | 'dark', CartoMapConfig> = {
  light: cartoRasterConfig('light_all'),
  dark: cartoRasterConfig('dark_all'),
};
const library = createWhaleLibrary(genuiComponents);
type RenderMessage = Extract<HostMessage, { type: 'render' }>;
type ContextMessage = Extract<HostMessage, { type: 'context' }>;
type StatePatchMessage = Extract<HostMessage, { type: 'state-patch' }>;
type RenderDocument = { program: string; language: SourceLanguage; streaming: boolean; state: InteractionState };
type HostContext = {
  theme: WhaleTheme;
  locale: 'zh' | 'en';
  density?: 'coarse' | 'default';
  panel: boolean;
  capabilities: Required<WhaleCapabilities>;
};

const FALLBACK_MAX_LINES = 12;
const FALLBACK_MAX_CHARS = 600;

function buildFallbackExcerpt(source: string): string {
  const trimmed = source.trim();
  if (!trimmed) return '';
  const lines = trimmed.split(/\r?\n/);
  const slicedLines = lines.slice(0, FALLBACK_MAX_LINES);
  let excerpt = slicedLines.join('\n');
  let truncated = lines.length > FALLBACK_MAX_LINES;
  if (excerpt.length > FALLBACK_MAX_CHARS) {
    excerpt = excerpt.slice(0, FALLBACK_MAX_CHARS).trimEnd();
    truncated = true;
  }
  return truncated ? `${excerpt}\n…` : excerpt;
}

function FallbackCard({ locale, program, error, hasDiagnostics }: { locale: 'zh' | 'en'; program: string; error?: string | null; hasDiagnostics?: boolean }) {
  const excerpt = buildFallbackExcerpt(program);
  const title = error
    ? (locale === 'zh' ? '显示此内容时遇到问题' : 'Something went wrong while displaying this content')
    : (locale === 'zh' ? '无法完整显示此视图' : 'Unable to display this view completely');
  const note = hasDiagnostics
    ? (locale === 'zh' ? '以下为原始内容摘录，可展开下方诊断查看详情。' : 'Showing a readable excerpt below. Expand diagnostics for details.')
    : (locale === 'zh' ? '以下为原始内容摘录。' : 'Showing a readable excerpt below.');
  return (
    <section className="whale-viewer-fallback" role={error ? 'alert' : 'region'} aria-label={title}>
      <div className="whale-viewer-fallback-head">
        <strong className="whale-viewer-fallback-title">{title}</strong>
        {!error && <p className="whale-viewer-fallback-note">{note}</p>}
      </div>
      {error && <p className="whale-viewer-error">{error}</p>}
      {excerpt && <pre className="whale-viewer-fallback-excerpt"><code>{excerpt}</code></pre>}
    </section>
  );
}

class RenderBoundary extends Component<{ program: string; rawProgram: string; locale: 'zh' | 'en'; children: ReactNode; onError: (message: string) => void }, { error: string | null; program: string }> {
  state = { error: null as string | null, program: this.props.program };
  static getDerivedStateFromProps(props: { program: string }, state: { program: string }) { return props.program !== state.program ? { error: null, program: props.program } : null; }
  static getDerivedStateFromError(error: Error) { return { error: error.message }; }
  componentDidCatch(error: Error) { this.props.onError(error.message); }
  render() { return this.state.error ? <FallbackCard locale={this.props.locale} program={this.props.rawProgram} error={this.state.error} /> : this.props.children; }
}

function Viewer() {
  const [renderDoc, setRenderDoc] = useState<RenderDocument | null>(null);
  const [hostContext, setHostContext] = useState<HostContext | null>(null);
  const [runtimeResult, setRuntimeResult] = useState<{ key: string; errors: Diagnostic[] } | null>(null);
  const [parseResult, setParseResult] = useState<{ key: string; result: ParseResult | null } | null>(null);
  const [hostFault, setHostFault] = useState<{ key: string; error: Diagnostic } | null>(null);
  const [renderDiagnostics, setRenderDiagnostics] = useState<Record<string, { key: string; errors: Diagnostic[] }>>({});
  const [store] = useState(() => createPersistentStore(createStore));
  const initialState = useRef<{ values: Record<string, unknown>; error?: Diagnostic } | null>(null);
  const root = useRef<HTMLElement>(null);
  const variables = useRef<string[]>([]);
  const mapAppearance = useRef<'light' | 'dark' | null>(null);
  const reported = useRef('');
  const panelSource = useRef('');
  const currentKey = useRef('');
  const streamingRef = useRef(false);
  const measureRef = useRef<(() => void) | null>(null);

  const fault = useCallback((error: unknown, phase: Diagnostic['phase'] = 'render') => {
    setHostFault({ key: currentKey.current, error: { phase, code: 'runtime-error', message: error instanceof Error ? error.message : String(error) } });
  }, []);

  const [bridge] = useState(() => createHostBridge(
    (incoming: RenderMessage) => {
      setRenderDoc(previous => (
        previous !== null
        && previous.program === incoming.program
        && previous.language === incoming.language
        && previous.streaming === incoming.streaming
          ? previous
          : { program: incoming.program, language: incoming.language, streaming: incoming.streaming, state: incoming.state }
      ));
      setHostContext(previous => ({
        theme: incoming.theme,
        locale: incoming.locale,
        density: incoming.density,
        panel: incoming.panel === true,
        capabilities: incoming.capabilities !== undefined
          ? resolveWhaleCapabilities(incoming.capabilities)
          : (previous?.capabilities ?? DEFAULT_WHALE_CAPABILITIES),
      }));
    },
    {
      onContext: (incoming: ContextMessage) => {
        setHostContext(previous => {
          const base: HostContext = previous ?? {
            theme: { appearance: 'light', variables: {} },
            locale: 'en',
            panel: false,
            capabilities: DEFAULT_WHALE_CAPABILITIES,
          };
          return {
            theme: incoming.theme ?? base.theme,
            locale: incoming.locale ?? base.locale,
            density: incoming.density !== undefined ? incoming.density : base.density,
            panel: incoming.panel !== undefined ? incoming.panel : base.panel,
            capabilities: incoming.capabilities !== undefined ? resolveWhaleCapabilities(incoming.capabilities) : base.capabilities,
          };
        });
      },
      onStatePatch: (incoming: StatePatchMessage) => {
        try {
          for (const [key, value] of Object.entries(incoming.patch)) {
            if (key.startsWith('$')) store.set(key, value);
          }
        } catch (error) {
          fault(error, 'state');
        }
      },
    },
  ));

  const compiled = useMemo(
    () => (renderDoc ? compileDocument(renderDoc.program, renderDoc.language, renderDoc.streaming) : null),
    [renderDoc?.program, renderDoc?.language, renderDoc?.streaming],
  );
  const sourceKey = JSON.stringify([compiled?.program, renderDoc?.streaming]);
  currentKey.current = sourceKey;
  const reportRenderDiagnostics = useCallback((owner: string, key: string, errors: Diagnostic[]) => {
    if (key !== currentKey.current) return;
    setRenderDiagnostics(previous => {
      if (errors.length === 0 && !previous[owner]) return previous;
      if (previous[owner]?.key === key && JSON.stringify(previous[owner].errors) === JSON.stringify(errors)) return previous;
      const next = Object.fromEntries(Object.entries(previous).filter(([id, value]) => id !== owner && value.key === key));
      return errors.length ? { ...next, [owner]: { key, errors } } : next;
    });
  }, []);
  const renderDiagnosticsOwner = useMemo(() => ({ sourceId: sourceKey, report: reportRenderDiagnostics }), [sourceKey, reportRenderDiagnostics]);

  useEffect(() => {
    const uninstall = bridge.installBrowserAdapters(error => fault(error, 'action'));
    const onError = (event: ErrorEvent) => fault(event.error ?? event.message);
    const onPromise = (event: PromiseRejectionEvent) => fault(event.reason, 'action');
    window.addEventListener('error', onError);
    window.addEventListener('unhandledrejection', onPromise);
    const assets = new Map<string, Promise<Uint8Array>>();
    const bytes = (name: string) => {
      let task = assets.get(name);
      if (!task) {
        task = bridge.bundle(name).catch(error => {
          if (assets.get(name) === task) assets.delete(name);
          throw error;
        });
        assets.set(name, task);
      }
      return task;
    };
    setGenuiBundleLoader(bytes);
    setGenuiAssetLoader(async name => {
      const data = await bytes(`${name}.js`);
      const url = URL.createObjectURL(new Blob([new Uint8Array(data)], { type: 'text/javascript' }));
      try {
        await new Promise<void>((resolve, reject) => {
          const script = document.createElement('script');
          script.src = url;
          script.onload = () => { script.remove(); resolve(); };
          script.onerror = () => { script.remove(); reject(new Error(`The ${name} rendering engine could not start.`)); };
          document.head.append(script);
        });
        const key = name.replace(/-(\w)/g, (_match, character: string) => character.toUpperCase());
        const engine = (window as Window & { __GenuiAssets__?: Record<string, unknown> }).__GenuiAssets__?.[key];
        if (!engine) throw new Error(`The ${name} rendering engine did not register.`);
        return engine;
      } finally { URL.revokeObjectURL(url); }
    });
    setGenuiDownloadHandler(async (blob, filename) => { await bridge.action({ action: 'download', filename, mime: blob.type, content: await blob.text() }); });
    const unsubscribe = store.subscribePersisted(state => bridge.post({ type: 'state', state: documentState(state) }));
    return () => {
      unsubscribe(); uninstall(); bridge.dispose(); store.dispose();
      window.removeEventListener('error', onError);
      window.removeEventListener('unhandledrejection', onPromise);
    };
  }, [bridge, store, fault]);

  streamingRef.current = renderDoc?.streaming === true;

  useEffect(() => {
    const element = root.current;
    if (!element) return;
    let frame = 0;
    let lastHeight = 0;
    let streamFloor = 0;
    let lastTitle = '';
    const measure = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const rawHeight = Math.ceil(element.getBoundingClientRect().height);
        let height = rawHeight;
        if (streamingRef.current) {
          streamFloor = Math.max(streamFloor, rawHeight);
          height = streamFloor;
        } else {
          streamFloor = 0;
        }
        if (height !== lastHeight) { lastHeight = height; bridge.post({ type: 'height', height }); }
        const title = (element.querySelector('h1, h2, h3, [role="heading"]')?.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
        if (title !== lastTitle) { lastTitle = title; bridge.post({ type: 'title', title }); }
      });
    };
    measureRef.current = measure;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    const content = new MutationObserver(measure);
    content.observe(element, { childList: true, subtree: true, characterData: true });
    measure();
    bridge.post({ type: 'ready' });
    return () => { measureRef.current = null; observer.disconnect(); content.disconnect(); cancelAnimationFrame(frame); };
  }, [bridge]);

  useEffect(() => {
    measureRef.current?.();
  }, [renderDoc?.streaming]);

  useEffect(() => {
    if (!hostContext) return;
    variables.current = applyTheme(hostContext.theme, variables.current);
    const appearance = hostContext.theme.appearance === 'dark' ? 'dark' : 'light';
    if (mapAppearance.current !== appearance) {
      mapAppearance.current = appearance;
      setGenuiMapConfig(CARTO_MAP_CONFIGS[appearance]);
    }
    document.documentElement.lang = hostContext.locale === 'zh' ? 'zh-CN' : 'en';
    document.documentElement.toggleAttribute('data-density-coarse', hostContext.density === 'coarse');
    document.documentElement.toggleAttribute('data-offline', hostContext.capabilities.offline);
    setGenuiLocale(hostContext.locale);
  }, [hostContext?.theme, hostContext?.locale, hostContext?.density, hostContext?.capabilities.offline]);

  const onError = useCallback((errors: OpenUIError[]) => {
    setRuntimeResult({ key: sourceKey, errors: errors.filter(error => error.severity !== 'warning').map(error => ({ phase: error.source === 'parser' ? 'parse' : 'evaluate', code: error.code, message: error.message, path: error.path })) });
  }, [sourceKey]);
  const onParseResult = useCallback((result: ParseResult | null) => { setParseResult({ key: sourceKey, result }); }, [sourceKey]);
  const parse = parseResult?.key === sourceKey ? parseResult.result : null;
  const runtimeErrors = runtimeResult?.key === sourceKey ? runtimeResult.errors : [];
  if (renderDoc && initialState.current === null) {
    try { initialState.current = { values: restoreDocumentState(renderDoc.state) }; }
    catch (error) { initialState.current = { values: {}, error: { phase: 'state', code: 'invalid-state', message: error instanceof Error ? error.message : String(error) } }; }
  }
  const stateError = initialState.current?.error;
  const viewerLocale = hostContext?.locale === 'zh' ? 'zh' : 'en';
  const parseDiagnostics: Diagnostic[] = !renderDoc?.streaming && parse ? [
    ...(parse.meta.incomplete ? [{ phase: 'parse' as const, code: 'incomplete-input', message: viewerLocale === 'zh' ? '程序不完整，缺少语句。' : 'The completed program contains an incomplete statement.' }] : []),
    ...(parse.meta.unresolved.length ? [{ phase: 'parse' as const, code: 'unresolved-reference', message: viewerLocale === 'zh' ? `未定义的引用：${parse.meta.unresolved.join(', ')}。` : `Undefined references: ${parse.meta.unresolved.join(', ')}.` }] : []),
    ...(parse.queryStatements.length || parse.mutationStatements.length ? [{ phase: 'evaluate' as const, code: 'unsupported-business-provider', message: viewerLocale === 'zh' ? '此界面不支持直接调用业务工具，请先通过会话工具获取数据。' : 'This interface has no business-tool provider. Obtain data using session tools first.' }] : []),
  ] : [];
  const diagnostics = [...(compiled?.diagnostics ?? []), ...runtimeErrors, ...parseDiagnostics, ...(stateError ? [stateError] : []), ...(hostFault?.key === sourceKey ? [hostFault.error] : []), ...Object.values(renderDiagnostics).filter(value => value.key === sourceKey).flatMap(value => value.errors)];
  const complete = !!renderDoc && !renderDoc.streaming && compiled?.complete === true && !!parse && runtimeResult?.key === sourceKey
    && !parse.meta.incomplete && parse.meta.unresolved.length === 0 && parse.meta.errors.every(error => error.severity === 'warning') && diagnostics.length === 0;
  useEffect(() => {
    if (!renderDoc) return;
    const signature = JSON.stringify([renderDoc.program, complete, diagnostics]);
    if (signature === reported.current) return;
    reported.current = signature;
    bridge.post({ type: 'diagnostics', program: renderDoc.program, complete, diagnostics });
  }, [renderDoc?.program, complete, JSON.stringify(diagnostics), bridge]);
  useEffect(() => {
    if (!renderDoc || renderDoc.streaming || hostContext?.panel || !compiled?.panel || !complete) return;
    const signature = JSON.stringify(compiled.panel);
    if (signature === panelSource.current) return;
    panelSource.current = signature;
    bridge.post({ type: 'panel', operation: { sourceId: bridge.instanceId, order: [], append: compiled.panel.append, spec: compiled.panel.spec as unknown as Record<string, unknown> } });
  }, [compiled, renderDoc?.streaming, hostContext?.panel, bridge, complete]);

  const onAction = useCallback(async (event: ActionEvent) => {
    setHostFault(null);
    if (event.type === 'continue_conversation') await bridge.action({ action: 'assistant', message: event.humanFriendlyMessage, formState: event.formState, context: event.params?.context });
    else if (event.type === 'open_url' && typeof event.params?.url === 'string') await bridge.action({ action: 'open-url', url: event.params.url });
    else if (event.type === 'CopyToClipboard' && typeof event.params?.text === 'string') await bridge.action({ action: 'clipboard', text: event.params.text });
    else throw new Error(`Action "${event.type}" is not supported.`);
    return { ok: true };
  }, [bridge]);
  const openFileAction = useCallback((path: string, line?: number) => {
    setHostFault(null);
    const key = currentKey.current;
    void bridge.action({ action: 'open-file', path, ...(line === undefined ? {} : { line }) })
      .catch(error => { if (currentKey.current === key) fault(error, 'action'); });
  }, [bridge, fault]);
  const canOpenFile = hostContext?.capabilities.actions.includes('open-file') === true;
  const fileOpener = canOpenFile ? openFileAction : undefined;
  const locale = hostContext?.locale === 'zh' ? 'zh' : 'en';
  const compileFailed = compiled?.failed === true;
  const hasRenderedRoot = !stateError && compiled !== null && !compileFailed && parse !== null && parse.root !== null;
  const showFallback = !!renderDoc && !renderDoc.streaming && renderDoc.program.trim().length > 0 && !hasRenderedRoot
    && (compileFailed || parseResult?.key === sourceKey || !!stateError);
  return <main ref={root} className="whale-viewer-root">
    {renderDoc && compiled && !stateError && !compileFailed && <RenderDiagnosticsContext.Provider value={renderDiagnosticsOwner}>
      <RenderBoundary program={compiled.program} rawProgram={renderDoc.program} locale={locale} onError={fault}>
        <GenuiFileLinkContext.Provider value={fileOpener}>
          <Renderer response={compiled.program} library={library} isStreaming={renderDoc.streaming} store={store}
            initialState={initialState.current?.values ?? {}} onAction={onAction} onError={onError} onParseResult={onParseResult} />
        </GenuiFileLinkContext.Provider>
      </RenderBoundary>
    </RenderDiagnosticsContext.Provider>}
    {showFallback && renderDoc && <FallbackCard locale={locale} program={renderDoc.program} hasDiagnostics={diagnostics.length > 0} />}
    {!renderDoc?.streaming && diagnostics.length > 0 && <details className="whale-viewer-diagnostics">
      <summary>
        <span>{locale === 'zh' ? '界面诊断' : 'Interface diagnostics'}</span>
        <span className="whale-viewer-diagnostics-count" aria-label={locale === 'zh' ? `${diagnostics.length} 项诊断` : `${diagnostics.length} diagnostics`}>{diagnostics.length}</span>
      </summary>
      <ul>{diagnostics.map((diagnostic, index) => <li key={`${diagnostic.code}:${index}`}>{diagnostic.path ? `${diagnostic.path}: ` : ''}{diagnostic.message}</li>)}</ul>
    </details>}
  </main>;
}

createRoot(document.getElementById('root')!).render(<Viewer />);
