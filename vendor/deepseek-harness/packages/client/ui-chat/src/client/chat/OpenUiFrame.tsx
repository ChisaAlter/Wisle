import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import {
  Button,
  CodeBlock,
  IconBrowseOutlineRegular,
  IconCloseOutlineRegular,
  IconCodeOutlineRegular,
  IconPanelRightOutline16,
  IconPinOutlineRegular,
  Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { ChatViewSlotProps } from '../contract/slots.ts'
import {
  validateWorkspaceRelativePath,
  validateWorkspaceSavePath,
  type AssistantOpenUi,
  type WhaleActionResult,
  type WhaleSourceLanguage,
} from './openui.ts'
import type { WhalePanelOrder } from './whale-ui-store.ts'
import a11yCss from './accessibility.module.css'
import css from './OpenUiFrame.module.css'

const CHANNEL = 'whale-ui'
const VERSION = 2
const API_PATHS = new Set(['/api/wiki', '/api/image-search', '/api/street-route'])
const BUNDLES = new Set(['mermaid.js', 'three.js', 'echarts-core.js', 'echarts-full.js', 'icons.js', 'maplibre.js', 'standalone-runtime.js'])
/** Minimum interval between streaming iframe render pushes (coalesced with rAF). */
export const OPENUI_STREAM_THROTTLE_MS = 64
/** Generous viewport margin before idle, stateless Whale UI iframes hibernate. */
export const OPENUI_HIBERNATE_ROOT_MARGIN = '1200px 0px'
/** Timeout before a manual wake without a ready handshake resets and restores focus. */
export const OPENUI_WAKE_TIMEOUT_MS = 10_000

interface OpenUiShell {
  openuiViewer(): Promise<string>
  openuiApi(input: { path: string; query: Record<string, string> }): Promise<{ status: number; body: unknown }>
  openuiBundle(input: { name: string }): Promise<string>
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
  /** Optional callback invoked after popping out from a pinned workbench tab. */
  readonly onPopOut?: () => void
  /** Host-owned coordinates; the viewer cannot choose its Session or ordering. */
  readonly panelSource?: { readonly sourceId: string; readonly order: WhalePanelOrder } | undefined
  readonly openUi: AssistantOpenUi
  readonly t: ChatViewSlotProps['t']
}

interface PendingSave {
  readonly suggestedPath: string
  readonly content: string
  readonly resolve: (result: WhaleActionResult) => void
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

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Determine whether the persisted/live Whale UI interaction record holds
 * active user form or input state that must keep the iframe alive.
 * @param state - opaque interaction record from `readOpenUiState` or `'state'` message.
 * @returns true when the user has non-empty form/input state.
 */
export function hasActiveOpenUiState(state: Record<string, unknown>): boolean {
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
  readonly theme: AssistantOpenUi['theme']
  readonly domEpoch: number
  readonly appearance: 'light' | 'dark'
  readonly variables: Record<string, string>
}

function readThemeVariables(frameElement: HTMLIFrameElement, themeProp: AssistantOpenUi['theme']): {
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
    throw new Error(t('openui.invalidFilename'))
  }
  if (!/^[\w.+-]+\/[\w.+-]+(?:;[\w=.+ -]+)*$/u.test(mime)) throw new Error(t('openui.invalidMediaType'))
  let data: BlobPart = content
  if (content.startsWith('data:')) {
    const comma = content.indexOf(',')
    if (comma < 0) throw new Error(t('openui.invalidDownload'))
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
export function OpenUiFrame({
  instanceId, program, language = 'whale-ui', streaming, panel = false, inSurface = false, onPopOut, panelSource, openUi, t,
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
  const [pendingSave, setPendingSave] = useState<PendingSave | null>(null)
  const [savePathInput, setSavePathInput] = useState('')
  const [saving, setSaving] = useState(false)
  const pendingSaveRef = useRef<PendingSave | null>(null)
  pendingSaveRef.current = pendingSave
  const [hasActiveState, setHasActiveState] = useState(false)
  const [focused, setFocused] = useState(false)
  const [inViewportRange, setInViewportRange] = useState(true)
  const [waking, setWaking] = useState(false)
  const sourceRef = useRef(false)
  sourceRef.current = source
  const state = useRef<Record<string, unknown>>({})
  const current = useRef({ program, language, streaming, panel, panelSource, openUi, t })
  current.current = { program, language, streaming, panel, panelSource, openUi, t }
  const themeCacheRef = useRef<CachedThemePayload | null>(null)
  const renderTimerRef = useRef<number | null>(null)
  const renderFrameRef = useRef<number | null>(null)
  const lastRenderAtRef = useRef(0)
  const hasRenderedRef = useRef(false)
  const lastRenderedMetaRef = useRef<{
    readonly language: WhaleSourceLanguage
    readonly panel: boolean
    readonly theme: AssistantOpenUi['theme']
    readonly locale: string
    readonly t: ChatViewSlotProps['t']
  } | null>(null)

  const canHibernate = !streaming
    && !panel
    && !inSurface
    && pendingSave === null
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

  const resolveTheme = (frameElement: HTMLIFrameElement, themeProp: AssistantOpenUi['theme']): {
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

  const renderNow = (): void => {
    cancelScheduledRender()
    if (!ready.current || frame.current === null || !alive.current) return
    const props = current.current
    const locale = props.openUi.locale ?? 'en'
    const theme = resolveTheme(frame.current, props.openUi.theme)
    lastRenderAtRef.current = typeof performance === 'undefined' ? Date.now() : performance.now()
    hasRenderedRef.current = true
    lastRenderedMetaRef.current = {
      language: props.language,
      panel: props.panel,
      theme: props.openUi.theme,
      locale,
      t: props.t,
    }
    post('render', {
      program: props.program, language: props.language, streaming: props.streaming, state: state.current,
      theme, locale, panel: props.panel,
    })
  }

  const scheduleRender = (): void => {
    if (!ready.current || frame.current === null || !alive.current) return
    const props = current.current
    const locale = props.openUi.locale ?? 'en'
    const lastMeta = lastRenderedMetaRef.current
    const metaChanged = lastMeta === null
      || lastMeta.language !== props.language
      || lastMeta.panel !== props.panel
      || lastMeta.theme !== props.openUi.theme
      || lastMeta.locale !== locale
      || lastMeta.t !== props.t
    if (!props.streaming || !hasRenderedRef.current || metaChanged) {
      renderNow()
      return
    }
    if (renderTimerRef.current !== null || renderFrameRef.current !== null) return
    const now = typeof performance === 'undefined' ? Date.now() : performance.now()
    const waitMs = Math.max(0, OPENUI_STREAM_THROTTLE_MS - (now - lastRenderAtRef.current))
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
    }, { root, rootMargin: OPENUI_HIBERNATE_ROOT_MARGIN })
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
    }, OPENUI_WAKE_TIMEOUT_MS)
    return () => { window.clearTimeout(timer) }
  }, [waking, error])

  useEffect(() => {
    let active = true
    alive.current = true
    const label = (key: Parameters<ChatViewSlotProps['t']>[0]): string => current.current.t(key)
    const shell = (window as Window & { shell?: OpenUiShell }).shell
    const hostFailure = (cause: unknown, source: Source): void => {
      if (active && sameSource(source, current.current)) {
        setActionError({ source, error: `${label('openui.actionFailed')} ${messageOf(cause)}` })
      }
    }
    try {
      state.current = current.current.openUi.readState(instanceId)
      setHasActiveState(hasActiveOpenUiState(state.current))
    } catch (cause: unknown) { setError(`${label('openui.stateFailed')} ${messageOf(cause)}`) }
    if (shell?.openuiViewer === undefined) {
      setError(label('openui.desktopOnly'))
    } else {
      void shell.openuiViewer().then(document => {
        if (!document.trim()) throw new Error(label('openui.emptyViewer'))
        if (active) setHtml(document)
      }).catch((cause: unknown) => {
        if (active) setError(`${label('openui.loadFailed')} ${messageOf(cause)}`)
      })
    }
    const action = async (data: Record<string, unknown>): Promise<WhaleActionResult> => {
      switch (data.action) {
        case 'assistant': {
          if (typeof data.message !== 'string' || data.message.trim() === '') throw new Error(label('openui.invalidAction'))
          // The viewer owns form membership; a document-wide state snapshot is not a form payload.
          return current.current.openUi.send({ message: data.message,
            ...(data.formState === undefined ? {} : { formState: data.formState }),
            ...(data.context === undefined ? {} : { context: data.context }) })
        }
        case 'open-url': {
          if (typeof data.url !== 'string') throw new Error(label('openui.invalidAction'))
          const url = new URL(data.url)
          if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error(label('openui.invalidAction'))
          if (shell?.openExternal === undefined) throw new Error(label('openui.desktopOnly'))
          const result = await shell.openExternal(url.href)
          if (result === false) throw new Error(label('openui.actionFailed'))
          return { ok: true }
        }
        case 'clipboard':
          if (typeof data.text !== 'string') throw new Error(label('openui.invalidAction'))
          await navigator.clipboard.writeText(data.text)
          return { ok: true }
        case 'download':
          if (typeof data.filename !== 'string' || typeof data.mime !== 'string' || typeof data.content !== 'string') {
            throw new Error(label('openui.invalidAction'))
          }
          download(data.filename, data.mime, data.content, current.current.t)
          return { ok: true }
        case 'open-file': {
          const rawPath = typeof data.path === 'string' ? data.path
            : typeof data.relativePath === 'string' ? data.relativePath : ''
          const normalized = validateWorkspaceRelativePath(rawPath, { allowGit: true })
          if (normalized === null) throw new Error(label('openui.invalidAction'))
          const rawLine = typeof data.revealLine === 'number' ? data.revealLine
            : typeof data.line === 'number' ? data.line : undefined
          const line = rawLine !== undefined && Number.isFinite(rawLine) && rawLine >= 1
            ? Math.floor(rawLine)
            : undefined
          if (current.current.openUi.openFile !== undefined) {
            return current.current.openUi.openFile(normalized, line === undefined ? undefined : { line })
          }
          window.dispatchEvent(new CustomEvent('dshd-open-surface', {
            detail: { kind: 'file', relativePath: normalized, ...(line === undefined ? {} : { revealLine: line }) },
          }))
          return { ok: true }
        }
        case 'open-diff': {
          const rawPath = typeof data.path === 'string' ? data.path
            : typeof data.relativePath === 'string' ? data.relativePath : undefined
          const normalized = rawPath === undefined || rawPath.trim() === ''
            ? undefined
            : validateWorkspaceRelativePath(rawPath, { allowGit: true })
          if (rawPath !== undefined && rawPath.trim() !== '' && normalized === null) {
            throw new Error(label('openui.invalidAction'))
          }
          if (current.current.openUi.openDiff !== undefined) {
            return current.current.openUi.openDiff(normalized ?? undefined)
          }
          window.dispatchEvent(new CustomEvent('dshd-open-surface', {
            detail: { kind: 'diff', ...(normalized ? { relativePath: normalized } : {}) },
          }))
          return { ok: true }
        }
        case 'save-file': {
          const rawPath = typeof data.path === 'string' ? data.path
            : typeof data.relativePath === 'string' ? data.relativePath : ''
          if (typeof data.content !== 'string') throw new Error(label('openui.invalidAction'))
          const normalized = validateWorkspaceSavePath(rawPath)
          if (normalized === null) throw new Error(label('openui.invalidSavePath'))
          if (current.current.openUi.saveFile === undefined) throw new Error(label('openui.desktopOnly'))
          if (pendingSaveRef.current !== null) {
            pendingSaveRef.current.resolve({ ok: false, error: label('openui.saveCancelled') })
          }
          const content = data.content
          return new Promise<WhaleActionResult>((resolve) => {
            const next: PendingSave = { suggestedPath: normalized, content, resolve }
            pendingSaveRef.current = next
            setSavePathInput(normalized)
            setPendingSave(next)
          })
        }
        default: throw new Error(label('openui.invalidAction'))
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
          if (typeof data.title === 'string') setTitle(data.title.trim().slice(0, 120))
          break
        case 'state':
          if (!record(data.state)) return
          state.current = data.state
          setHasActiveState(hasActiveOpenUiState(data.state))
          try { current.current.openUi.saveState(instanceId, data.state) }
          catch (cause: unknown) { setError(`${label('openui.stateFailed')} ${messageOf(cause)}`) }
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
            post('resource-response', { requestId, status: 400, body: { error: label('openui.invalidResource') } })
            return
          }
          if (shell?.openuiApi === undefined) {
            post('resource-response', { requestId, status: 503, body: { error: label('openui.desktopOnly') } })
            return
          }
          void shell.openuiApi({ path: data.path, query: data.query as Record<string, string> }).then(
            result => { if (active) post('resource-response', { requestId, ...result }) },
            (cause: unknown) => { if (active) post('resource-response', { requestId, status: 502, body: { error: messageOf(cause) } }) },
          )
          break
        }
        case 'bundle': {
          if (typeof data.requestId !== 'string' || typeof data.name !== 'string') return
          const { requestId, name } = data
          if (!BUNDLES.has(name)) {
            post('bundle-response', { requestId, name, error: label('openui.invalidBundle') })
            return
          }
          if (shell?.openuiBundle === undefined) {
            post('bundle-response', { requestId, name, error: label('openui.desktopOnly') })
            return
          }
          void shell.openuiBundle({ name }).then(
            base64 => { if (active) post('bundle-response', { requestId, name, base64 }) },
            (cause: unknown) => { if (active) post('bundle-response', { requestId, name, error: messageOf(cause) }) },
          )
          break
        }
        case 'panel': {
          const owner = current.current
          if (owner.panel || owner.streaming || owner.panelSource === undefined || owner.openUi.publishPanel === undefined) return
          if (!record(data.operation) || !record(data.operation.spec) || !Array.isArray(data.operation.spec.items)
            || typeof data.operation.append !== 'boolean') return
          try {
            owner.openUi.publishPanel({ sourceId: owner.panelSource.sourceId, order: owner.panelSource.order,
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
    window.addEventListener('message', receive)
    return () => {
      active = false
      alive.current = false
      ready.current = false
      if (pendingSaveRef.current !== null) {
        pendingSaveRef.current.resolve({ ok: false, error: label('openui.saveCancelled') })
        pendingSaveRef.current = null
      }
      hasRenderedRef.current = false
      cancelScheduledRender()
      window.removeEventListener('message', receive)
    }
  }, [instanceId])

  useEffect(() => {
    if (hibernated) return
    scheduleRender()
  }, [hibernated, program, language, streaming, panel, openUi.theme, openUi.locale, t])

  const visibleError = error ?? (actionError !== null && sameSource(actionError.source, { program, language, streaming })
    ? actionError.error : null) ?? viewerError
  const published = publishedProgram === program
  const sourceLabel = t(source ? 'openui.preview' : 'openui.source')
  const effectiveTitle = title || t('openui.title')
  const wakeLabel = `${effectiveTitle}: ${t('openui.resume')}`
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

  const cancelPendingSave = (): void => {
    const currentSave = pendingSaveRef.current
    if (currentSave === null) return
    pendingSaveRef.current = null
    setPendingSave(null)
    setSaving(false)
    currentSave.resolve({ ok: false, error: t('openui.saveCancelled') })
  }

  const confirmPendingSave = (): void => {
    const currentSave = pendingSaveRef.current
    if (currentSave === null || saving) return
    const confirmedPath = validateWorkspaceSavePath(savePathInput)
    if (confirmedPath === null) {
      setActionError({
        source: { program, language, streaming },
        error: `${t('openui.actionFailed')} ${t('openui.invalidSavePath')}`,
      })
      return
    }
    const saveFile = current.current.openUi.saveFile
    if (saveFile === undefined) {
      cancelPendingSave()
      return
    }
    setSaving(true)
    void saveFile(confirmedPath, currentSave.content)
      .catch((cause: unknown): WhaleActionResult => ({ ok: false, error: messageOf(cause) }))
      .then((result) => {
        if (pendingSaveRef.current === currentSave) {
          pendingSaveRef.current = null
          setPendingSave(null)
        }
        setSaving(false)
        currentSave.resolve(result)
      })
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
        style={{ '--openui-height': `${height}px` } as CSSProperties}
      />}
      {showPlaceholder && <div
        className={css.placeholder}
        data-openui-hibernated={hibernated ? 'true' : undefined}
        style={{ '--openui-height': `${height}px` } as CSSProperties}
      >
        <Button
          variant="outline"
          size="sm"
          loading={waking}
          feedback={waking ? t('openui.loading') : undefined}
          aria-label={wakeLabel}
          onClick={handleWake}
        >
          {t('openui.resume')}
        </Button>
      </div>}
      {source && <CodeBlock code={program} lang={language} streaming={streaming}
        copyLabel={t('copy')} copiedLabel={t('copied')} />}
      {!hibernated && !waking && !source && !published && !loaded && error === null && <div className={css.loading} role="status">{t('openui.loading')}</div>}
      {pendingSave !== null && <div className={css.saveBar} role="region" aria-label={t('openui.saveConfirmTitle')} data-whale-ui-save-confirm>
        <label className={css.saveLabel} htmlFor={`whale-save-${instanceId}`}>
          {t('openui.saveDestination')}:
        </label>
        <input
          id={`whale-save-${instanceId}`}
          type="text"
          className={css.saveInput}
          value={savePathInput}
          disabled={saving}
          onChange={event => { setSavePathInput(event.target.value) }}
          onKeyDown={event => {
            if (event.key === 'Enter') {
              event.preventDefault()
              confirmPendingSave()
            } else if (event.key === 'Escape') {
              event.preventDefault()
              cancelPendingSave()
            }
          }}
        />
        <div className={css.saveActions}>
          <Button variant="ghost" size="sm" disabled={saving} onClick={cancelPendingSave}>
            {t('openui.saveCancel')}
          </Button>
          <Button variant="primary" size="sm" disabled={saving} onClick={confirmPendingSave}>
            {t('openui.saveConfirm')}
          </Button>
        </div>
      </div>}
      {visibleError !== null && <div className={css.error} role="alert">
        <span>{visibleError}</span>
        {loaded && <Button ref={dismissButtonRef} size="sm" onClick={() => { setError(null); setActionError(null); setViewerError(null) }}
          aria-label={t('openui.dismiss')} icon={<IconCloseOutlineRegular />} />}
      </div>}
    </div>
    <div className={css.controls}>
      {!inSurface && openUi.pinToPanel !== undefined && <Tooltip label={t('openui.pinToPanel')} side="left" portal>
        <Button className={css.sourceToggle} variant="ghost" size="sm"
          onClick={() => { openUi.pinToPanel?.({ instanceId, title: effectiveTitle, code: program }) }}
          aria-label={t('openui.pinToPanel')}
          icon={<IconPinOutlineRegular />} />
      </Tooltip>}
      {openUi.popOut !== undefined && <Tooltip label={t('openui.popOut')} side="left" portal>
        <Button className={css.sourceToggle} variant="ghost" size="sm"
          onClick={() => {
            openUi.popOut?.({ instanceId, title: effectiveTitle, code: program })
            onPopOut?.()
          }}
          aria-label={t('openui.popOut')}
          icon={<IconPanelRightOutline16 />} />
      </Tooltip>}
      <Tooltip label={sourceLabel} side="left" portal>
        <Button className={css.sourceToggle} variant="ghost" size="sm" onClick={() => setSource(value => !value)}
          aria-label={sourceLabel} aria-pressed={source}
          icon={source ? <IconBrowseOutlineRegular /> : <IconCodeOutlineRegular />} />
      </Tooltip>
    </div>
    <span className={a11yCss.visuallyHidden} role="status" aria-live="polite" aria-atomic="true">
      {pending > 0 ? t('openui.sending') : published ? t('openui.panelPublished') : null}
    </span>
  </section>
}
