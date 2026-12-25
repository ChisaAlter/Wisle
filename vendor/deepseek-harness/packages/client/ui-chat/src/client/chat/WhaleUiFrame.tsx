import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import {
  Button,
  CodeBlock,
  IconBrowseOutlineRegular,
  IconCloseOutlineRegular,
  IconCodeOutlineRegular,
  IconPinOutlineRegular,
  Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ChatViewSlotProps } from '../contract/slots.ts'
import {
  mergeWhaleUiStatePatch,
  recordWhaleUiStateOwner,
  sessionIdFromInstanceId,
  whaleUiSurfaceRegistry,
  type AssistantWhaleUi,
  type WhaleActionName,
  type WhaleActionResult,
  type WhaleCapabilities,
  type WhaleSourceLanguage,
} from './whale-ui.ts'
import type { WhalePanelOrder } from './whale-ui-store.ts'
import a11yCss from './accessibility.module.css'
import css from './WhaleUiFrame.module.css'

const CHANNEL = 'whale-ui'
const VERSION = 2
const API_PATHS = new Set(['/api/wiki', '/api/image-search', '/api/street-route'])
const BUNDLES = new Set(['mermaid.js', 'three.js', 'echarts-core.js', 'echarts-full.js', 'icons.js', 'maplibre.js', 'standalone-runtime.js'])
/** Minimum interval between streaming iframe render pushes (coalesced with rAF). */
export const WHALE_UI_STREAM_THROTTLE_MS = 64
/** Generous viewport margin before idle, stateless Whale UI iframes hibernate. */
export const WHALE_UI_HIBERNATE_ROOT_MARGIN = '1200px 0px'
/** Timeout before a manual wake without a ready handshake resets and restores focus. */
export const WHALE_UI_WAKE_TIMEOUT_MS = 10_000

interface WhaleUiShell {
  whaleUiViewer(): Promise<string>
  whaleUiApi(input: { path: string; query: Record<string, string> }): Promise<{ status: number; body: unknown }>
  whaleUiBundle(input: { name: string }): Promise<string>
  openExternal(url: string): Promise<unknown>
}

interface Props {
  readonly instanceId: string
  readonly program: string
  readonly language?: WhaleSourceLanguage
  readonly streaming: boolean
  /** A dock rendering must not republish its own normalized spec. */
  readonly panel?: boolean
  /** True when rendered inside the pinned workbench `surfaces.whale-ui` tab. */
  readonly inSurface?: boolean
  /** True when the active Session suppresses the fixed right sidebar (`presentation.rightbar === 'none'`). */
  readonly rightbarDisabled?: boolean
  /** Host-owned coordinates; the viewer cannot choose its Session or ordering. */
  readonly panelSource?: { readonly sourceId: string; readonly order: WhalePanelOrder } | undefined
  readonly whaleUi: AssistantWhaleUi
  readonly t: ChatViewSlotProps['t']
}

type Source = { readonly program: string; readonly language: WhaleSourceLanguage; readonly streaming: boolean }

function sameSource(left: Source, right: Source): boolean {
  return left.program === right.program && left.language === right.language && left.streaming === right.streaming
}

const TOKEN_MAP = [
  ['--bg', '--dsw-alias-bg-base'], ['--background', '--dsw-alias-bg-base'],
  ['--surface', '--dsw-alias-bg-layer-1'], ['--text', '--dsw-alias-label-primary'],
  ['--text-secondary', '--dsw-alias-label-secondary'], ['--border', '--dsw-alias-border-l2'],
  ['--accent', '--dsw-alias-brand-primary'],
] as const

function detectCapabilities(shell: WhaleUiShell | undefined, canOpenFile: boolean): WhaleCapabilities {
  const actions: WhaleActionName[] = ['assistant', 'clipboard', 'download']
  if (typeof shell?.openExternal === 'function') actions.push('open-url')
  if (canOpenFile) actions.push('open-file')
  const resources = typeof shell?.whaleUiApi === 'function' ? [...API_PATHS] : []
  const offline = typeof navigator !== 'undefined' && navigator.onLine === false
  return { actions, resources, offline }
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Determine whether the persisted/live Whale UI interaction record holds
 * active user form or input state that must keep the iframe alive.
 * @param state - opaque interaction record from `readWhaleUiState` or `'state'` message.
 * @returns true when the user has non-empty form/input state.
 */
export function hasActiveWhaleUiState(state: Record<string, unknown>): boolean {
  if (Object.keys(state).length === 0) return false
  if (state.format === 'whale-ui-state' && 'values' in state) {
    return record(state.values) && Object.keys(state.values).length > 0
  }
  return true
}

let domThemeEpoch = 0
let domThemeObserver: MutationObserver | null = null
let domThemeHolders = 0

function getThemeDomEpoch(): number {
  if (domThemeObserver !== null && domThemeObserver.takeRecords().length > 0) {
    domThemeEpoch += 1
  }
  return domThemeEpoch
}

function retainDomThemeObserver(): () => void {
  domThemeHolders += 1
  if (domThemeHolders === 1 && typeof MutationObserver !== 'undefined' && typeof document !== 'undefined') {
    domThemeObserver = new MutationObserver((records) => {
      if (records.length > 0) domThemeEpoch += 1
    })
    domThemeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'style', 'data-theme', 'data-ds-dark-theme'],
    })
    if (document.body !== null) {
      domThemeObserver.observe(document.body, {
        attributes: true,
        attributeFilter: ['class', 'style', 'data-theme', 'data-ds-dark-theme'],
      })
    }
  }
  return () => {
    domThemeHolders = Math.max(0, domThemeHolders - 1)
    if (domThemeHolders === 0 && domThemeObserver !== null) {
      domThemeObserver.disconnect()
      domThemeObserver = null
    }
  }
}

interface CachedThemePayload {
  readonly frameElement: HTMLIFrameElement
  readonly theme: AssistantWhaleUi['theme']
  readonly domEpoch: number
  readonly appearance: 'light' | 'dark'
  readonly variables: Record<string, string>
}

function readThemeVariables(frameElement: HTMLIFrameElement, themeProp: AssistantWhaleUi['theme']): {
  readonly appearance: 'light' | 'dark'
  readonly variables: Record<string, string>
} {
  const computed = getComputedStyle(frameElement)
  const variables: Record<string, string> = {}
  for (const name of Array.from(computed)) {
    if (name.startsWith('--dsw-')) variables[name] = computed.getPropertyValue(name).trim()
  }
  for (const [name, token] of TOKEN_MAP) variables[name] = computed.getPropertyValue(token).trim()
  variables['--whale-font'] = computed.fontFamily
  variables['--whale-mono'] = computed.getPropertyValue('--ds-font-family-code').trim()
  variables['--whale-font-size'] = computed.getPropertyValue('--dsh-content-font-size').trim() || computed.fontSize
  const appearance = themeProp?.active.colorScheme
    ?? (computed.colorScheme === 'light' ? 'light' : 'dark')
  return { appearance, variables }
}

function download(filename: string, mime: string, content: string, t: ChatViewSlotProps['t']): void {
  if (filename === '' || filename.length > 240 || /[<>:"/\\|?*\u0000-\u001f\u007f]/u.test(filename)
    || filename === '.' || filename === '..' || /[. ]$/u.test(filename)) {
    throw new Error(t('whaleUi.invalidFilename'))
  }
  if (!/^[\w.+-]+\/[\w.+-]+(?:;[\w=.+ -]+)*$/u.test(mime)) throw new Error(t('whaleUi.invalidMediaType'))
  let data: BlobPart = content
  if (content.startsWith('data:')) {
    const comma = content.indexOf(',')
    if (comma < 0) throw new Error(t('whaleUi.invalidDownload'))
    const header = content.slice(0, comma)
    const payload = content.slice(comma + 1)
    data = /;base64$/u.test(header)
      ? Uint8Array.from(atob(payload), character => character.charCodeAt(0))
      : decodeURIComponent(payload)
  }
  const url = URL.createObjectURL(new Blob([data], { type: mime }))
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  anchor.hidden = true
  document.body.appendChild(anchor)
  try { anchor.click() }
  finally { anchor.remove(); URL.revokeObjectURL(url) }
}

/** A stable opaque-origin Whale UI viewer; all host actions stay in the owning Session. */
export function WhaleUiFrame({
  instanceId, program, language = 'whale-ui', streaming, panel = false, inSurface = false, rightbarDisabled = false, panelSource, whaleUi, t,
}: Props) {
  const rootRef = useRef<HTMLElement>(null)
  const frame = useRef<HTMLIFrameElement>(null)
  const dismissButtonRef = useRef<HTMLButtonElement>(null)
  const alive = useRef(false)
  const ready = useRef(false)
  const focusOnReadyRef = useRef(false)
  const [html, setHtml] = useState<string | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [source, setSource] = useState(false)
  const [height, setHeight] = useState(320)
  const [title, setTitle] = useState('')
  const [pending, setPending] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const [actionError, setActionError] = useState<{ source: Source; error: string } | null>(null)
  const [viewerError, setViewerError] = useState<string | null>(null)
  const [publishedProgram, setPublishedProgram] = useState<string | null>(null)
  const [hasActiveState, setHasActiveState] = useState(false)
  const [focused, setFocused] = useState(false)
  const [inViewportRange, setInViewportRange] = useState(true)
  const [waking, setWaking] = useState(false)
  const sourceRef = useRef(false)
  sourceRef.current = source
  const state = useRef<Record<string, unknown>>({})
  const current = useRef({ program, language, streaming, panel, panelSource, whaleUi, t })
  current.current = { program, language, streaming, panel, panelSource, whaleUi, t }
  const themeCacheRef = useRef<CachedThemePayload | null>(null)
  const renderTimerRef = useRef<number | null>(null)
  const renderFrameRef = useRef<number | null>(null)
  const lastRenderAtRef = useRef(0)
  const hasRenderedRef = useRef(false)
  const lastRenderedMetaRef = useRef<{
    readonly program: string
    readonly language: WhaleSourceLanguage
    readonly streaming: boolean
    readonly panel: boolean
    readonly theme: AssistantWhaleUi['theme']
    readonly locale: 'zh' | 'en'
    readonly canOpenFile: boolean
    readonly t: ChatViewSlotProps['t']
  } | null>(null)

  const canHibernate = !streaming
    && !panel
    && !inSurface
    && !hasActiveState
    && pending === 0
    && !focused
  const hibernated = canHibernate && !inViewportRange && !waking

  const cancelScheduledRender = (): void => {
    if (renderTimerRef.current !== null) {
      window.clearTimeout(renderTimerRef.current)
      renderTimerRef.current = null
    }
    if (renderFrameRef.current !== null) {
      window.cancelAnimationFrame(renderFrameRef.current)
      renderFrameRef.current = null
    }
  }

  const post = (type: string, payload: Record<string, unknown> = {}): void => {
    if (!alive.current) return
    frame.current?.contentWindow?.postMessage({ channel: CHANNEL, version: VERSION, instanceId, type, ...payload }, '*')
  }

  const resolveTheme = (frameElement: HTMLIFrameElement, themeProp: AssistantWhaleUi['theme']): {
    readonly appearance: 'light' | 'dark'
    readonly variables: Record<string, string>
  } => {
    const domEpoch = getThemeDomEpoch()
    const cached = themeCacheRef.current
    if (
      cached !== null
      && cached.frameElement === frameElement
      && cached.theme === themeProp
      && cached.domEpoch === domEpoch
    ) {
      return { appearance: cached.appearance, variables: cached.variables }
    }
    const fresh = readThemeVariables(frameElement, themeProp)
    themeCacheRef.current = {
      frameElement,
      theme: themeProp,
      domEpoch,
      appearance: fresh.appearance,
      variables: fresh.variables,
    }
    return fresh
  }

  const postContextNow = (): void => {
    if (!ready.current || frame.current === null || !alive.current) return
    const props = current.current
    const locale = props.whaleUi.locale ?? 'en'
    const theme = resolveTheme(frame.current, props.whaleUi.theme)
    const shell = (window as Window & { shell?: WhaleUiShell }).shell
    const canOpenFile = typeof props.whaleUi.openWhaleUiFile === 'function'
    const capabilities = detectCapabilities(shell, canOpenFile)
    const previous = lastRenderedMetaRef.current
    if (previous !== null) {
      lastRenderedMetaRef.current = {
        ...previous,
        panel: props.panel,
        theme: props.whaleUi.theme,
        locale,
        canOpenFile,
        t: props.t,
      }
    }
    post('context', { theme, locale, panel: props.panel, capabilities })
  }

  const renderNow = (): void => {
    cancelScheduledRender()
    if (!ready.current || frame.current === null || !alive.current) return
    const props = current.current
    const locale = props.whaleUi.locale ?? 'en'
    const theme = resolveTheme(frame.current, props.whaleUi.theme)
    const shell = (window as Window & { shell?: WhaleUiShell }).shell
    const canOpenFile = typeof props.whaleUi.openWhaleUiFile === 'function'
    const capabilities = detectCapabilities(shell, canOpenFile)
    lastRenderAtRef.current = typeof performance === 'undefined' ? Date.now() : performance.now()
    hasRenderedRef.current = true
    lastRenderedMetaRef.current = {
      program: props.program,
      language: props.language,
      streaming: props.streaming,
      panel: props.panel,
      theme: props.whaleUi.theme,
      locale,
      canOpenFile,
      t: props.t,
    }
    post('render', {
      program: props.program, language: props.language, streaming: props.streaming, state: state.current,
      theme, locale, panel: props.panel, capabilities,
    })
  }

  const scheduleRender = (): void => {
    if (!ready.current || frame.current === null || !alive.current) return
    const props = current.current
    const locale = props.whaleUi.locale ?? 'en'
    const canOpenFile = typeof props.whaleUi.openWhaleUiFile === 'function'
    const lastMeta = lastRenderedMetaRef.current
    if (hasRenderedRef.current && lastMeta !== null) {
      const sourceChanged = lastMeta.program !== props.program
        || lastMeta.language !== props.language
        || lastMeta.streaming !== props.streaming
      const contextChanged = lastMeta.panel !== props.panel
        || lastMeta.theme !== props.whaleUi.theme
        || lastMeta.locale !== locale
        || lastMeta.canOpenFile !== canOpenFile
      if (!sourceChanged) {
        if (contextChanged) postContextNow()
        else if (lastMeta.t !== props.t) {
          lastRenderedMetaRef.current = { ...lastMeta, t: props.t }
        }
        return
      }
    }
    const metaChanged = lastMeta === null
      || lastMeta.language !== props.language
      || lastMeta.panel !== props.panel
      || lastMeta.theme !== props.whaleUi.theme
      || lastMeta.locale !== locale
      || lastMeta.canOpenFile !== canOpenFile
      || lastMeta.t !== props.t
    if (!props.streaming || !hasRenderedRef.current || metaChanged) {
      renderNow()
      return
    }
    if (renderTimerRef.current !== null || renderFrameRef.current !== null) return
    const now = typeof performance === 'undefined' ? Date.now() : performance.now()
    const waitMs = Math.max(0, WHALE_UI_STREAM_THROTTLE_MS - (now - lastRenderAtRef.current))
    const queueFrame = (): void => {
      if (typeof window.requestAnimationFrame === 'function') {
        renderFrameRef.current = window.requestAnimationFrame(() => {
          renderFrameRef.current = null
          renderNow()
        })
      } else {
        renderNow()
      }
    }
    if (waitMs > 0) {
      renderTimerRef.current = window.setTimeout(() => {
        renderTimerRef.current = null
        queueFrame()
      }, waitMs)
    } else {
      queueFrame()
    }
  }

  useEffect(() => retainDomThemeObserver(), [])

  useEffect(() => {
    if (panel || inSurface) {
      setInViewportRange(true)
      return
    }
    const target = rootRef.current
    if (target === null || typeof IntersectionObserver === 'undefined') return
    const root = target.closest<HTMLElement>('[data-conversation-scroll]') ?? null
    let disposed = false
    const observer = new IntersectionObserver((entries) => {
      if (disposed) return
      const entry = entries.at(-1)
      if (entry === undefined) return
      if (!entry.isIntersecting && frame.current !== null && document.activeElement === frame.current) return
      if (entry.isIntersecting) setWaking(false)
      setInViewportRange(entry.isIntersecting)
    }, { root, rootMargin: WHALE_UI_HIBERNATE_ROOT_MARGIN })
    observer.observe(target)
    return () => {
      disposed = true
      observer.disconnect()
    }
  }, [panel, inSurface])

  useLayoutEffect(() => {
    if (!hibernated) return
    cancelScheduledRender()
    ready.current = false
    hasRenderedRef.current = false
    focusOnReadyRef.current = false
    lastRenderedMetaRef.current = null
    setLoaded(false)
  }, [hibernated])

  const focusFallback = (): void => {
    const target = dismissButtonRef.current ?? rootRef.current
    target?.focus()
  }

  useEffect(() => {
    if (!waking) return
    if (error !== null) {
      focusOnReadyRef.current = false
      setWaking(false)
      focusFallback()
      return
    }
    const timer = window.setTimeout(() => {
      focusOnReadyRef.current = false
      setWaking(false)
      focusFallback()
    }, WHALE_UI_WAKE_TIMEOUT_MS)
    return () => { window.clearTimeout(timer) }
  }, [waking, error])

  useEffect(() => {
    let active = true
    alive.current = true
    const sessionId = current.current.whaleUi.sessionId ?? sessionIdFromInstanceId(instanceId)
    const label = (key: Parameters<ChatViewSlotProps['t']>[0]): string => current.current.t(key)
    const shell = (window as Window & { shell?: WhaleUiShell }).shell
    const hostFailure = (cause: unknown, source: Source): void => {
      if (active && sameSource(source, current.current)) {
        setActionError({ source, error: `${label('whaleUi.actionFailed')} ${messageOf(cause)}` })
      }
    }
    let stateLoaded = false
    try {
      state.current = current.current.whaleUi.readState(instanceId)
      setHasActiveState(hasActiveWhaleUiState(state.current))
      stateLoaded = true
    } catch (cause: unknown) { setError(`${label('whaleUi.stateFailed')} ${messageOf(cause)}`) }
    if (stateLoaded) {
      try { recordWhaleUiStateOwner(instanceId, sessionId) } catch { /* ignore storage errors on ownership init */ }
    }
    const unregisterSurface = whaleUiSurfaceRegistry.register(sessionId, {
      instanceId,
      title: '',
      state: state.current,
      applyStatePatch: (patch) => {
        const nextState = mergeWhaleUiStatePatch(state.current, patch)
        state.current = nextState
        whaleUiSurfaceRegistry.updateState(sessionId, instanceId, nextState)
        try {
          current.current.whaleUi.saveState(instanceId, nextState)
          recordWhaleUiStateOwner(instanceId, sessionId, false)
        } catch (cause: unknown) { setError(`${label('whaleUi.stateFailed')} ${messageOf(cause)}`) }
        if (ready.current && frame.current !== null && alive.current) {
          setHasActiveState(hasActiveWhaleUiState(nextState))
          post('state-patch', { patch })
        }
      },
    })
    if (shell?.whaleUiViewer === undefined) {
      setError(label('whaleUi.desktopOnly'))
    } else {
      void shell.whaleUiViewer().then(document => {
        if (!document.trim()) throw new Error(label('whaleUi.emptyViewer'))
        if (active) setHtml(document)
      }).catch((cause: unknown) => {
        if (active) setError(`${label('whaleUi.loadFailed')} ${messageOf(cause)}`)
      })
    }
    const action = async (data: Record<string, unknown>): Promise<WhaleActionResult> => {
      switch (data.action) {
        case 'assistant': {
          if (typeof data.message !== 'string' || data.message.trim() === '') throw new Error(label('whaleUi.invalidAction'))
          // The viewer owns form membership; a document-wide state snapshot is not a form payload.
          return current.current.whaleUi.send({ message: data.message,
            ...(data.formState === undefined ? {} : { formState: data.formState }),
            ...(data.context === undefined ? {} : { context: data.context }) })
        }
        case 'open-url': {
          if (typeof data.url !== 'string') throw new Error(label('whaleUi.invalidAction'))
          const url = new URL(data.url)
          if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error(label('whaleUi.invalidAction'))
          if (shell?.openExternal === undefined) throw new Error(label('whaleUi.desktopOnly'))
          const result = await shell.openExternal(url.href)
          if (result === false) throw new Error(label('whaleUi.actionFailed'))
          return { ok: true }
        }
        case 'clipboard':
          if (typeof data.text !== 'string') throw new Error(label('whaleUi.invalidAction'))
          await navigator.clipboard.writeText(data.text)
          return { ok: true }
        case 'download':
          if (typeof data.filename !== 'string' || typeof data.mime !== 'string' || typeof data.content !== 'string') {
            throw new Error(label('whaleUi.invalidAction'))
          }
          download(data.filename, data.mime, data.content, current.current.t)
          return { ok: true }
        case 'open-file': {
          if (typeof data.path !== 'string' || data.path.trim() === '') throw new Error(label('whaleUi.invalidAction'))
          const line = data.line
          if (line !== undefined && (typeof line !== 'number' || !Number.isSafeInteger(line) || line < 1)) {
            throw new Error(label('whaleUi.invalidAction'))
          }
          const openFile = current.current.whaleUi.openWhaleUiFile
          if (typeof openFile !== 'function') throw new Error(label('whaleUi.desktopOnly'))
          return openFile(data.path, line)
        }
        default: throw new Error(label('whaleUi.invalidAction'))
      }
    }
    const receive = (event: MessageEvent<unknown>): void => {
      if (!active || event.source !== frame.current?.contentWindow || !record(event.data)) return
      const data = event.data
      if (data.channel !== CHANNEL || data.version !== VERSION || data.instanceId !== instanceId) return
      switch (data.type) {
        case 'ready':
          ready.current = true
          hasRenderedRef.current = false
          setLoaded(true)
          setWaking(false)
          setHasActiveState(hasActiveWhaleUiState(state.current))
          renderNow()
          if (focusOnReadyRef.current) {
            focusOnReadyRef.current = false
            if (!sourceRef.current) {
              setFocused(true)
              frame.current.focus()
            }
          }
          break
        case 'height':
          if (typeof data.height === 'number' && Number.isFinite(data.height)) {
            setHeight(Math.max(80, Math.min(2000, Math.ceil(data.height))))
          }
          break
        case 'title':
          if (typeof data.title === 'string') {
            const nextTitle = data.title.trim().slice(0, 120)
            setTitle(nextTitle)
            whaleUiSurfaceRegistry.updateTitle(sessionId, instanceId, nextTitle)
          }
          break
        case 'state':
          if (!record(data.state)) return
          state.current = data.state
          setHasActiveState(hasActiveWhaleUiState(data.state))
          whaleUiSurfaceRegistry.updateState(sessionId, instanceId, data.state)
          try {
            current.current.whaleUi.saveState(instanceId, data.state)
            recordWhaleUiStateOwner(instanceId, sessionId, false)
          } catch (cause: unknown) { setError(`${label('whaleUi.stateFailed')} ${messageOf(cause)}`) }
          break
        case 'action': {
          if (typeof data.requestId !== 'string' || data.requestId === '') return
          const requestId = data.requestId
          const owner = current.current
          const source = { program: owner.program, language: owner.language, streaming: owner.streaming }
          setActionError(null)
          setPending(value => value + 1)
          void action(data).catch((cause: unknown): WhaleActionResult => ({ ok: false, error: messageOf(cause) }))
            .then(result => {
              if (!active) return
              post('action-response', { requestId, result })
              if (!result.ok) hostFailure(result.error, source)
            }).finally(() => { if (active) setPending(value => value - 1) })
          break
        }
        case 'resource': {
          if (typeof data.requestId !== 'string') return
          const requestId = data.requestId
          if (typeof data.path !== 'string' || !API_PATHS.has(data.path) || !record(data.query)
            || !Object.values(data.query).every(value => typeof value === 'string')) {
            post('resource-response', { requestId, status: 400, body: { error: label('whaleUi.invalidResource') } })
            return
          }
          if (shell?.whaleUiApi === undefined) {
            post('resource-response', { requestId, status: 503, body: { error: label('whaleUi.desktopOnly') } })
            return
          }
          void shell.whaleUiApi({ path: data.path, query: data.query as Record<string, string> }).then(
            result => { if (active) post('resource-response', { requestId, ...result }) },
            (cause: unknown) => { if (active) post('resource-response', { requestId, status: 502, body: { error: messageOf(cause) } }) },
          )
          break
        }
        case 'bundle': {
          if (typeof data.requestId !== 'string' || typeof data.name !== 'string') return
          const { requestId, name } = data
          if (!BUNDLES.has(name)) {
            post('bundle-response', { requestId, name, error: label('whaleUi.invalidBundle') })
            return
          }
          if (shell?.whaleUiBundle === undefined) {
            post('bundle-response', { requestId, name, error: label('whaleUi.desktopOnly') })
            return
          }
          void shell.whaleUiBundle({ name }).then(
            base64 => { if (active) post('bundle-response', { requestId, name, base64 }) },
            (cause: unknown) => { if (active) post('bundle-response', { requestId, name, error: messageOf(cause) }) },
          )
          break
        }
        case 'panel': {
          const owner = current.current
          if (owner.panel || owner.streaming || owner.panelSource === undefined || owner.whaleUi.publishPanel === undefined) return
          if (!record(data.operation) || !record(data.operation.spec) || !Array.isArray(data.operation.spec.items)
            || typeof data.operation.append !== 'boolean') return
          try {
            owner.whaleUi.publishPanel({ sourceId: owner.panelSource.sourceId, order: owner.panelSource.order,
              append: data.operation.append, spec: data.operation.spec })
            setPublishedProgram(owner.program)
          } catch (cause: unknown) { hostFailure(cause, owner) }
          break
        }
        case 'diagnostics':
          if (data.program !== current.current.program || !Array.isArray(data.diagnostics)) return
          if (data.diagnostics.length > 0) {
            const messages = data.diagnostics.filter((value: unknown) => record(value) && typeof value.message === 'string')
              .map((value: Record<string, unknown>) => `${typeof value.path === 'string' ? `${value.path}: ` : ''}${String(value.message)}`)
            if (messages.length > 0) setViewerError(messages.join('\n'))
          } else if (data.complete === true) setViewerError(null)
          break
      }
    }
    const onNetworkChange = (): void => {
      if (active && hasRenderedRef.current && ready.current && frame.current !== null && alive.current) {
        postContextNow()
      }
    }
    window.addEventListener('message', receive)
    window.addEventListener('online', onNetworkChange)
    window.addEventListener('offline', onNetworkChange)
    return () => {
      active = false
      alive.current = false
      ready.current = false
      hasRenderedRef.current = false
      lastRenderedMetaRef.current = null
      cancelScheduledRender()
      unregisterSurface()
      window.removeEventListener('message', receive)
      window.removeEventListener('online', onNetworkChange)
      window.removeEventListener('offline', onNetworkChange)
    }
  }, [instanceId])

  const canOpenFile = typeof whaleUi.openWhaleUiFile === 'function'
  useEffect(() => {
    if (hibernated) return
    scheduleRender()
  }, [hibernated, program, language, streaming, panel, whaleUi.theme, whaleUi.locale, canOpenFile, t])

  const visibleError = error ?? (actionError !== null && sameSource(actionError.source, { program, language, streaming })
    ? actionError.error : null) ?? viewerError
  const published = publishedProgram === program
  const sourceLabel = t(source ? 'whaleUi.preview' : 'whaleUi.source')
  const effectiveTitle = title || t('whaleUi.title')
  const wakeLabel = `${effectiveTitle}: ${t('whaleUi.resume')}`
  const showPlaceholder = (hibernated || (waking && !loaded && error === null)) && !source && !published

  const handleWake = (): void => {
    if (error !== null) {
      focusFallback()
      return
    }
    focusOnReadyRef.current = true
    setWaking(true)
    const root = rootRef.current
    if (root !== null && typeof root.scrollIntoView === 'function') {
      root.scrollIntoView({ block: 'nearest' })
    }
  }

  return <section
    ref={rootRef}
    className={css.root}
    tabIndex={-1}
    aria-label={effectiveTitle}
    data-whale-ui-instance={instanceId}
    data-in-surface={inSurface || undefined}
    data-whale-ui-hibernated={hibernated ? 'true' : undefined}
    aria-busy={(!hibernated && !loaded && error === null) || pending > 0}
    onFocusCapture={(event) => {
      if (frame.current !== null && event.target === frame.current) {
        setFocused(true)
      }
      whaleUiSurfaceRegistry.touch(current.current.whaleUi.sessionId ?? sessionIdFromInstanceId(instanceId), instanceId)
    }}
    onBlurCapture={(event) => {
      if (frame.current === null || event.relatedTarget !== frame.current) {
        setFocused(false)
      }
    }}
  >
    <div className={css.body} data-panel-published={published && !source && visibleError === null || undefined}>
      {!hibernated && html !== null && <iframe
        ref={frame}
        name={`whale-ui:${instanceId}`}
        title={effectiveTitle}
        className={css.frame}
        sandbox="allow-scripts"
        allow="fullscreen; picture-in-picture; encrypted-media"
        allowFullScreen
        referrerPolicy="no-referrer"
        srcDoc={html}
        hidden={source || published}
        style={{ '--whale-ui-height': `${height}px` } as CSSProperties}
      />}
      {showPlaceholder && <div
        className={css.placeholder}
        data-whale-ui-hibernated={hibernated ? 'true' : undefined}
        style={{ '--whale-ui-height': `${height}px` } as CSSProperties}
      >
        <Button
          variant="outline"
          size="sm"
          loading={waking}
          feedback={waking ? t('whaleUi.loading') : undefined}
          aria-label={wakeLabel}
          onClick={handleWake}
        >
          {t('whaleUi.resume')}
        </Button>
      </div>}
      {source && <CodeBlock code={program} lang={language} streaming={streaming}
        copyLabel={t('copy')} copiedLabel={t('copied')} />}
      {!hibernated && !waking && !source && !published && !loaded && error === null && <div className={css.loading} role="status">{t('whaleUi.loading')}</div>}
      {visibleError !== null && <div className={css.error} role="alert">
        <span>{visibleError}</span>
        {loaded && <Button ref={dismissButtonRef} size="sm" onClick={() => { setError(null); setActionError(null); setViewerError(null) }}
          aria-label={t('whaleUi.dismiss')} icon={<IconCloseOutlineRegular />} />}
      </div>}
    </div>
    <div className={css.controls}>
      {!inSurface && !rightbarDisabled && whaleUi.pinToPanel !== undefined && <Tooltip label={t('whaleUi.pinToPanel')} side="left" portal>
        <Button className={css.sourceToggle} variant="ghost" size="sm"
          onClick={() => { whaleUi.pinToPanel?.({ instanceId, title: effectiveTitle, code: program }) }}
          aria-label={t('whaleUi.pinToPanel')}
          icon={<IconPinOutlineRegular />} />
      </Tooltip>}
      <Tooltip label={sourceLabel} side="left" portal>
        <Button className={css.sourceToggle} variant="ghost" size="sm" onClick={() => setSource(value => !value)}
          aria-label={sourceLabel} aria-pressed={source}
          icon={source ? <IconBrowseOutlineRegular /> : <IconCodeOutlineRegular />} />
      </Tooltip>
    </div>
    <span className={a11yCss.visuallyHidden} role="status" aria-live="polite" aria-atomic="true">
      {pending > 0 ? t('whaleUi.sending') : published ? t('whaleUi.panelPublished') : null}
    </span>
  </section>
}
