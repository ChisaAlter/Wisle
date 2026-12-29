// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import {
  hasActiveWhaleUiState,
  WHALE_UI_HIBERNATE_ROOT_MARGIN,
  WHALE_UI_STREAM_THROTTLE_MS,
  WHALE_UI_WAKE_TIMEOUT_MS,
  WhaleUiFrame,
} from '../src/client/chat/WhaleUiFrame.tsx'
import {
  formatActiveWhaleUiState,
  readWhaleUiState,
  saveWhaleUiState,
  whaleUiSurfaceRegistry,
} from '../src/client/chat/whale-ui.ts'
import { en } from '../src/client/locale.ts'

const VIEWER = '<!doctype html><html><body><main id="whale-ui"></main></body></html>'
const INSTANCE = 'original-session:assistant-1:0:24'
const previousShell = Object.getOwnPropertyDescriptor(window, 'shell')
const previousClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
type FrameProps = Parameters<typeof WhaleUiFrame>[0]

beforeEach(() => {
  localStorage.clear()
  whaleUiSurfaceRegistry.clear()
})
afterEach(() => {
  vi.useRealTimers()
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  if (previousShell === undefined) Reflect.deleteProperty(window, 'shell')
  else Object.defineProperty(window, 'shell', previousShell)
  if (previousClipboard === undefined) Reflect.deleteProperty(navigator, 'clipboard')
  else Object.defineProperty(navigator, 'clipboard', previousClipboard)
})

function harness(instanceId = INSTANCE) {
  const shell = {
    whaleUiViewer: vi.fn(async () => VIEWER),
    whaleUiApi: vi.fn(async (_input: unknown) => ({ status: 200, body: { title: 'Lookup result' } })),
    whaleUiBundle: vi.fn(async (_input: { name: string }) => 'YWJj'),
    openExternal: vi.fn(async (_url: string) => {}),
  }
  Object.defineProperty(window, 'shell', { configurable: true, value: shell })
  const send = vi.fn<FrameProps['whaleUi']['send']>().mockResolvedValue({ ok: true })
  const props: FrameProps = {
    instanceId, program: 'root = Col([Text("Ready")])', language: 'whale-ui', streaming: true,
    whaleUi: { identity: 'original-session:assistant-1', theme: null, locale: 'en', send,
      readState: readWhaleUiState, saveState: saveWhaleUiState },
    t: makeTranslate(en),
  }
  return { shell, send, props }
}

function emit(frame: HTMLIFrameElement, payload: Record<string, unknown>, source: MessageEventSource | null = frame.contentWindow) {
  act(() => {
    window.dispatchEvent(new MessageEvent('message', {
      source, data: { channel: 'whale-ui', version: 2, instanceId: INSTANCE, ...payload },
    }))
  })
}

async function connect(view: ReturnType<typeof render>) {
  await waitFor(() => { expect(view.container.querySelector('iframe')).not.toBeNull() })
  const frame = view.container.querySelector('iframe')!
  const outbound = vi.spyOn(frame.contentWindow!, 'postMessage').mockImplementation(() => {})
  emit(frame, { type: 'ready' })
  return { frame, outbound }
}

function expectAction(outbound: unknown, requestId: string, result: object) {
  expect(outbound).toHaveBeenCalledWith(expect.objectContaining({ type: 'action-response', requestId, result }), '*')
}

describe('Whale UI parent bridge', () => {
  it('keeps one isolated viewer across streamed programs, settlement, theme, locale and source changes', async () => {
    const h = harness()
    const view = render(<WhaleUiFrame {...h.props} />)
    const { frame, outbound } = await connect(view)
    expect(frame.name).toBe(`whale-ui:${INSTANCE}`)
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts')
    expect(frame.allowFullscreen).toBe(true)
    expect(frame.getAttribute('srcdoc')).toBe(VIEWER)
    view.rerender(<WhaleUiFrame {...h.props} program='root = Col([Text("Completed")])' streaming={false}
      whaleUi={{ ...h.props.whaleUi, locale: 'zh', theme: { active: { colorScheme: 'light' } } as never }} />)
    expect(outbound.mock.calls.at(-1)?.[0]).toMatchObject({ channel: 'whale-ui', version: 2, type: 'render',
      language: 'whale-ui', streaming: false, locale: 'zh', theme: { appearance: 'light' } })
    fireEvent.click(screen.getByRole('button', { name: en['whaleUi.source'] }))
    expect(frame.hidden).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: en['whaleUi.preview'] }))
    expect(view.container.querySelector('iframe')).toBe(frame)
    expect(frame.hidden).toBe(false)
    expect(h.shell.whaleUiViewer).toHaveBeenCalledOnce()
  })

  it('names the accessible viewer without repeating its title or a status toolbar above the answer', async () => {
    const h = harness()
    const view = render(<WhaleUiFrame {...h.props} />)
    const { frame } = await connect(view)
    expect(view.container.querySelector('header')).toBeNull()
    expect(frame.title).toBe(en['whaleUi.title'])
    expect(screen.queryByText(en['whaleUi.title'])).toBeNull()
    expect(screen.getByRole('status').textContent).toBe('')
    const toggle = screen.getByRole('button', { name: en['whaleUi.source'] })
    expect(toggle.textContent).toBe('')
    expect(toggle.getAttribute('type')).toBe('button')
    expect(toggle.querySelector('svg')).not.toBeNull()
    emit(frame, { type: 'title', title: '  ChisaBot repository overview ' })
    expect(frame.title).toBe('ChisaBot repository overview')
    expect(screen.queryByText('ChisaBot repository overview')).toBeNull()
    emit(frame, { type: 'title', title: 42 })
    expect(frame.title).toBe('ChisaBot repository overview')
    emit(frame, { type: 'title', title: '' })
    expect(frame.title).toBe(en['whaleUi.title'])
  })

  it.each(['keyboard', 'touch'] as const)('keeps the icon source toggle reachable by %s and retains the same edited iframe', async input => {
    const h = harness()
    const view = render(<WhaleUiFrame {...h.props} />)
    const { frame, outbound } = await connect(view)
    emit(frame, { type: 'state', state: { amount: 42 } })
    const toggle = screen.getByRole('button', { name: en['whaleUi.source'] })
    if (input === 'keyboard') {
      fireEvent.keyDown(document, { key: 'Tab' })
      act(() => { toggle.focus() })
      expect(document.activeElement).toBe(toggle)
      expect(toggle.tabIndex).toBe(0)
      // Native keyboard button activation dispatches a click with no pointer detail.
      fireEvent.click(toggle, { detail: 0 })
    } else {
      fireEvent.pointerDown(toggle, { pointerType: 'touch', pointerId: 1 })
      fireEvent.pointerUp(toggle, { pointerType: 'touch', pointerId: 1 })
      fireEvent.click(toggle)
    }
    expect(frame.hidden).toBe(true)
    expect(screen.getByRole('button', { name: en['whaleUi.preview'] }).getAttribute('aria-pressed')).toBe('true')
    expect(view.container.querySelector('code')?.textContent).toBe(h.props.program)
    fireEvent.click(screen.getByRole('button', { name: en['whaleUi.preview'] }), { detail: input === 'keyboard' ? 0 : 1 })
    expect(frame.hidden).toBe(false)
    expect(view.container.querySelector('iframe')).toBe(frame)
    expect(readWhaleUiState(INSTANCE)).toEqual({ amount: 42 })
    view.rerender(<WhaleUiFrame {...h.props} streaming={false} />)
    expect(outbound.mock.calls.at(-1)?.[0]).toMatchObject({ state: { amount: 42 } })
  })

  it('requires the exact contentWindow, channel, version and instance for actions and state', async () => {
    const h = harness()
    const saveState = vi.fn(h.props.whaleUi.saveState)
    const view = render(<WhaleUiFrame {...h.props} whaleUi={{ ...h.props.whaleUi, saveState }} />)
    const { frame, outbound } = await connect(view)
    const action = { type: 'action', action: 'assistant', requestId: 'send-1', message: 'Calculate' }
    emit(frame, action, window)
    emit(frame, { ...action, channel: 'wrong-channel' })
    emit(frame, { ...action, version: 1 })
    emit(frame, { ...action, instanceId: 'another' })
    emit(frame, { type: 'state', state: { amount: 999 }, instanceId: 'another' })
    expect(h.send).not.toHaveBeenCalled()
    expect(saveState).not.toHaveBeenCalled()
    emit(frame, { type: 'state', state: { amount: 42, secretOutsideForm: 'unrelated' } })
    emit(frame, { ...action, formState: { amount: 42 }, context: { panel: 'costs' } })
    await waitFor(() => { expectAction(outbound, 'send-1', { ok: true }) })
    expect(h.send).toHaveBeenCalledWith({ message: 'Calculate', formState: { amount: 42 }, context: { panel: 'costs' } })
    emit(frame, { ...action, requestId: 'send-2' })
    await waitFor(() => { expectAction(outbound, 'send-2', { ok: true }) })
    expect(h.send).toHaveBeenLastCalledWith({ message: 'Calculate' })
    expect(saveState).toHaveBeenCalledWith(INSTANCE, { amount: 42, secretOutsideForm: 'unrelated' })
  })

  it('persists and restores opaque v2 state records independently', async () => {
    const h = harness()
    const view = render(<WhaleUiFrame {...h.props} />)
    const { frame } = await connect(view)
    const state = { format: 'whale-ui-state', version: 1, values: { '$amount': 13, '$component:timer': { left: 7 } } }
    emit(frame, { type: 'state', state })
    view.unmount()
    const history = render(<WhaleUiFrame {...h.props} streaming={false} />)
    const restored = await connect(history)
    expect(restored.outbound.mock.calls.at(-1)?.[0]).toMatchObject({ state })
    expect(readWhaleUiState(`${INSTANCE}:another-fence`)).toEqual({})
  })

  it('acknowledges the actual queue result only after settlement and shows structured failures', async () => {
    const h = harness()
    let settle: (value: { ok: true }) => void = () => { throw new Error('Action was not started') }
    h.send.mockImplementationOnce(() => new Promise(resolve => { settle = resolve }))
    const view = render(<WhaleUiFrame {...h.props} />)
    const { frame, outbound } = await connect(view)
    emit(frame, { type: 'action', action: 'assistant', requestId: 'queue', message: 'Apply' })
    expect(outbound.mock.calls.some(call => (call[0] as Record<string, unknown>).type === 'action-response')).toBe(false)
    expect(view.container.querySelector('section')?.getAttribute('aria-busy')).toBe('true')
    expect(screen.getByRole('status').textContent).toBe(en['whaleUi.sending'])
    expect(view.container.querySelector('header')).toBeNull()
    await act(async () => { settle({ ok: true }) })
    expectAction(outbound, 'queue', { ok: true })
    expect(view.container.querySelector('section')?.getAttribute('aria-busy')).toBe('false')
    expect(screen.getByRole('status').textContent).toBe('')
    h.send.mockResolvedValueOnce({ ok: false, error: 'Permission denied' })
    emit(frame, { type: 'action', action: 'assistant', requestId: 'denied', message: 'Apply' })
    expect((await screen.findByRole('alert')).textContent).toContain('Permission denied')
    expectAction(outbound, 'denied', { ok: false, error: 'Permission denied' })
    expect(view.container.querySelector('iframe')).toBe(frame)
  })

  it('contains action rejections and persistence failures without replacing the viewer', async () => {
    const h = harness()
    h.send.mockRejectedValueOnce(new Error('Original Session unavailable'))
    const view = render(<WhaleUiFrame {...h.props} whaleUi={{ ...h.props.whaleUi, saveState: () => { throw new Error('Storage full') } }} />)
    const { frame, outbound } = await connect(view)
    emit(frame, { type: 'action', action: 'assistant', requestId: 'send', message: 'Apply' })
    expect((await screen.findByRole('alert')).textContent).toContain('Original Session unavailable')
    expectAction(outbound, 'send', { ok: false, error: 'Original Session unavailable' })
    fireEvent.click(screen.getByRole('button', { name: en['whaleUi.dismiss'] }))
    emit(frame, { type: 'state', state: { count: 3 } })
    expect(screen.getByRole('alert').textContent).toContain('Storage full')
    expect(view.container.querySelector('iframe')).toBe(frame)
  })

  it('acknowledges late assistant and link failures without showing them on a replacement source', async () => {
    const h = harness()
    let settleSend: (result: { ok: false; error: string }) => void = () => { throw new Error('Send did not start') }
    let rejectLink: (error: Error) => void = () => { throw new Error('Link did not start') }
    h.send.mockImplementationOnce(() => new Promise(resolve => { settleSend = resolve }))
    h.shell.openExternal.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectLink = reject }))
    const view = render(<WhaleUiFrame {...h.props} />)
    const { frame, outbound } = await connect(view)
    emit(frame, { type: 'action', action: 'assistant', requestId: 'old-send', message: 'From original' })
    emit(frame, { type: 'action', action: 'open-url', requestId: 'old-link', url: 'https://example.test/old' })
    view.rerender(<WhaleUiFrame {...h.props} program='root = Col([Text("Replacement")])' streaming={false} />)
    await act(async () => {
      settleSend({ ok: false, error: 'Original queue failure' })
      rejectLink(new Error('Original link failure'))
    })
    expectAction(outbound, 'old-send', { ok: false, error: 'Original queue failure' })
    expectAction(outbound, 'old-link', { ok: false, error: 'Original link failure' })
    expect(screen.queryByRole('alert')).toBeNull()
    expect(view.container.querySelector('iframe')).toBe(frame)
    h.send.mockResolvedValueOnce({ ok: false, error: 'Replacement queue failure' })
    emit(frame, { type: 'action', action: 'assistant', requestId: 'new-send', message: 'From replacement' })
    expect((await screen.findByRole('alert')).textContent).toContain('Replacement queue failure')
    view.rerender(<WhaleUiFrame {...h.props} program='root = Col([Text("Third")])' streaming={false} />)
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('keeps persistence errors visible when a later action succeeds on a replacement source', async () => {
    const h = harness()
    const whaleUi = { ...h.props.whaleUi, saveState: () => { throw new Error('State could not be saved') } }
    const view = render(<WhaleUiFrame {...h.props} whaleUi={whaleUi} />)
    const { frame, outbound } = await connect(view)
    emit(frame, { type: 'state', state: { amount: 7 } })
    expect(screen.getByRole('alert').textContent).toContain('State could not be saved')
    view.rerender(<WhaleUiFrame {...h.props} program='root = Col([Text("Replacement")])' streaming={false} whaleUi={whaleUi} />)
    emit(frame, { type: 'action', action: 'assistant', requestId: 'success', message: 'Go' })
    await waitFor(() => { expectAction(outbound, 'success', { ok: true }) })
    expect(screen.getByRole('alert').textContent).toContain('State could not be saved')
  })

  it('clears current viewer diagnostics on complete success while retaining host failures', async () => {
    const h = harness()
    const view = render(<WhaleUiFrame {...h.props} />)
    const { frame } = await connect(view)
    emit(frame, { type: 'diagnostics', program: h.props.program, complete: false,
      diagnostics: [{ phase: 'parse', code: 'incomplete', message: 'Unclosed string', path: 'root' }] })
    expect(screen.getByRole('alert').textContent).toContain('root: Unclosed string')
    emit(frame, { type: 'diagnostics', program: 'old', complete: true, diagnostics: [] })
    emit(frame, { type: 'diagnostics', program: h.props.program, complete: false, diagnostics: [] })
    expect(screen.getByRole('alert')).not.toBeNull()
    emit(frame, { type: 'diagnostics', program: h.props.program, complete: true, diagnostics: [] })
    expect(screen.queryByRole('alert')).toBeNull()
    h.send.mockResolvedValueOnce({ ok: false, error: 'Session action denied' })
    emit(frame, { type: 'action', action: 'assistant', requestId: 'denied', message: 'Apply' })
    expect((await screen.findByRole('alert')).textContent).toContain('Session action denied')
    emit(frame, { type: 'diagnostics', program: h.props.program, complete: true, diagnostics: [] })
    expect(screen.getByRole('alert').textContent).toContain('Session action denied')
  })

  it('reports saved-state corruption and missing desktop viewers visibly', async () => {
    const h = harness()
    localStorage.setItem(`whale-ui:state:v2:${INSTANCE}`, '{"version":3,"state":{}}')
    const view = render(<WhaleUiFrame {...h.props} />)
    expect((await screen.findByRole('alert')).textContent).toContain(en['whaleUi.stateFailed'])
    await connect(view)
    view.unmount()
    Reflect.deleteProperty(window, 'shell')
    render(<WhaleUiFrame {...h.props} />)
    expect((await screen.findByRole('alert')).textContent).toContain(en['whaleUi.desktopOnly'])
  })

  it('acknowledges clipboard and links and enforces the exact resource and bundle allowlists', async () => {
    const h = harness()
    const writeText = vi.fn<(value: string) => Promise<void>>().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    const view = render(<WhaleUiFrame {...h.props} />)
    const { frame, outbound } = await connect(view)
    emit(frame, { type: 'action', action: 'clipboard', requestId: 'copy-1', text: 'Actual text' })
    await waitFor(() => { expectAction(outbound, 'copy-1', { ok: true }) })
    writeText.mockRejectedValueOnce(new Error('Clipboard blocked'))
    emit(frame, { type: 'action', action: 'clipboard', requestId: 'copy-2', text: 'Cannot copy' })
    await waitFor(() => { expectAction(outbound, 'copy-2', { ok: false, error: 'Clipboard blocked' }) })
    emit(frame, { type: 'resource', requestId: 'resource-1', path: '/api/wiki', query: { query: 'Whales' } })
    await waitFor(() => { expect(outbound).toHaveBeenCalledWith(expect.objectContaining({ type: 'resource-response', requestId: 'resource-1', status: 200 }), '*') })
    emit(frame, { type: 'resource', requestId: 'bad-resource', path: '/api/arbitrary', query: {} })
    expect(h.shell.whaleUiApi).toHaveBeenCalledOnce()
    expect(outbound).toHaveBeenCalledWith(expect.objectContaining({ type: 'resource-response', requestId: 'bad-resource', status: 400 }), '*')
    emit(frame, { type: 'bundle', requestId: 'bundle-1', name: 'echarts-full.js' })
    await waitFor(() => { expect(outbound).toHaveBeenCalledWith(expect.objectContaining({ type: 'bundle-response', requestId: 'bundle-1', name: 'echarts-full.js', base64: 'YWJj' }), '*') })
    emit(frame, { type: 'bundle', requestId: 'bad-bundle', name: '../secret.js' })
    expect(h.shell.whaleUiBundle).toHaveBeenCalledOnce()
    expect(outbound).toHaveBeenCalledWith(expect.objectContaining({ type: 'bundle-response', requestId: 'bad-bundle', error: en['whaleUi.invalidBundle'] }), '*')
    emit(frame, { type: 'action', action: 'open-url', requestId: 'bad-url', url: 'javascript:alert(1)' })
    await waitFor(() => { expectAction(outbound, 'bad-url', { ok: false, error: en['whaleUi.invalidAction'] }) })
    expect(h.shell.openExternal).not.toHaveBeenCalled()
    emit(frame, { type: 'action', action: 'open-url', requestId: 'url', url: 'https://example.test/details' })
    await waitFor(() => { expectAction(outbound, 'url', { ok: true }) })
    expect(h.shell.openExternal).toHaveBeenCalledWith('https://example.test/details')
  })

  it('converts data downloads to a Blob and clicks a host anchor with a safe filename', async () => {
    const h = harness()
    const createObjectURL = vi.fn((_blob: Blob) => 'blob:whale-download')
    const revokeObjectURL = vi.fn()
    vi.stubGlobal('URL', class extends URL { static override createObjectURL = createObjectURL; static override revokeObjectURL = revokeObjectURL })
    const clicks: { href: string; filename: string; attached: boolean }[] = []
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clicks.push({ href: this.href, filename: this.download, attached: this.isConnected })
    })
    const view = render(<WhaleUiFrame {...h.props} />)
    const { frame, outbound } = await connect(view)
    emit(frame, { type: 'action', action: 'download', requestId: 'download', filename: 'results.json', mime: 'application/json', content: 'data:application/json;base64,eyJhIjoxfQ==' })
    await waitFor(() => { expectAction(outbound, 'download', { ok: true }) })
    expect(createObjectURL.mock.calls[0]?.[0].size).toBe(7)
    expect(createObjectURL.mock.calls[0]?.[0].type).toBe('application/json')
    expect(clicks).toEqual([{ href: 'blob:whale-download', filename: 'results.json', attached: true }])
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:whale-download')
    expect(h.shell.openExternal).not.toHaveBeenCalled()
    emit(frame, { type: 'action', action: 'download', requestId: 'unsafe', filename: '../bad.html', mime: 'text/html', content: 'test' })
    await waitFor(() => { expectAction(outbound, 'unsafe', { ok: false, error: 'The download filename is invalid.' }) })
    expect(clicks).toHaveLength(1)
  })

  it('publishes settled normalized panels with only host-owned source and real sequence order', async () => {
    const h = harness()
    const publishPanel = vi.fn()
    const panelSource = { sourceId: INSTANCE, order: [30, 0, 24] as const }
    const view = render(<WhaleUiFrame {...h.props} language="whale-ui" panelSource={panelSource}
      whaleUi={{ ...h.props.whaleUi, publishPanel }} />)
    const { frame } = await connect(view)
    const spec = { panel: true, items: [{ type: 'text', text: 'Panel content' }] }
    const operation = { sourceId: 'another-session', order: [9999, 0, 0], append: true, spec }
    emit(frame, { type: 'panel', operation })
    expect(publishPanel).not.toHaveBeenCalled()
    view.rerender(<WhaleUiFrame {...h.props} language="whale-ui" streaming={false} panelSource={panelSource}
      whaleUi={{ ...h.props.whaleUi, publishPanel }} />)
    emit(frame, { type: 'panel', operation })
    expect(publishPanel).toHaveBeenCalledWith({ ...panelSource, append: true, spec })
    expect(screen.getByRole('status').textContent).toBe(en['whaleUi.panelPublished'])
    expect(view.container.querySelector('header')).toBeNull()
    expect(frame.hidden).toBe(true)
    expect(view.container.querySelector('iframe')).toBe(frame)
    fireEvent.click(screen.getByRole('button', { name: en['whaleUi.source'] }))
    expect(view.container.querySelector('code')?.textContent).toBe(h.props.program)
    expect(frame.hidden).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: en['whaleUi.preview'] }))
    expect(view.container.querySelector('code')).toBeNull()
    expect(view.container.querySelector('iframe')).toBe(frame)
    view.rerender(<WhaleUiFrame {...h.props} language="whale-ui" streaming={false} panel panelSource={panelSource}
      whaleUi={{ ...h.props.whaleUi, publishPanel }} />)
    emit(frame, { type: 'panel', operation })
    expect(publishPanel).toHaveBeenCalledOnce()
  })
})

describe('Whale UI performance optimization guards', () => {
  it('caches resolved theme CSS variables across streaming token updates and invalidates on theme signal', async () => {
    const getComputedStyleSpy = vi.spyOn(window, 'getComputedStyle')
    const h = harness()
    const view = render(<WhaleUiFrame {...h.props} streaming={true} program='root = Col([Text("Start")])' />)
    const { outbound } = await connect(view)

    expect(getComputedStyleSpy.mock.calls.length).toBeGreaterThan(0)
    getComputedStyleSpy.mockClear()
    outbound.mockClear()

    // Simulate multiple streaming token updates without changing theme
    for (let i = 1; i <= 5; i++) {
      view.rerender(<WhaleUiFrame {...h.props} streaming={true} program={`root = Col([Text("Token ${i}")])`} />)
    }
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, WHALE_UI_STREAM_THROTTLE_MS + 25))
    })
    expect(getComputedStyleSpy).not.toHaveBeenCalled()

    // Theme prop change invalidates cache and re-reads CSS variables
    view.rerender(
      <WhaleUiFrame
        {...h.props}
        streaming={true}
        program='root = Col([Text("Theme changed")])'
        whaleUi={{ ...h.props.whaleUi, theme: { active: { colorScheme: 'light' } } as never }}
      />,
    )
    expect(getComputedStyleSpy.mock.calls.length).toBeGreaterThan(0)

    // DOM theme attribute change invalidates cache via MutationObserver
    getComputedStyleSpy.mockClear()
    document.documentElement.dataset.theme = 'custom-night'
    try {
      await act(async () => {
        await Promise.resolve()
      })
      view.rerender(
        <WhaleUiFrame
          {...h.props}
          streaming={true}
          program='root = Col([Text("DOM theme changed")])'
          whaleUi={{ ...h.props.whaleUi, theme: { active: { colorScheme: 'light' } } as never }}
        />,
      )
      expect(getComputedStyleSpy.mock.calls.length).toBeGreaterThan(0)
    } finally {
      delete document.documentElement.dataset.theme
    }
  })

  it('throttles rapid streaming renders and flushes the final frame immediately when streaming ends', async () => {
    vi.useFakeTimers()
    const h = harness()
    const view = render(<WhaleUiFrame {...h.props} streaming={true} program='root = Col([Text("A")])' />)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    const frame = view.container.querySelector('iframe')!
    expect(frame).not.toBeNull()
    const outbound = vi.spyOn(frame.contentWindow!, 'postMessage').mockImplementation(() => {})
    emit(frame, { type: 'ready' })
    expect(outbound).toHaveBeenCalledWith(expect.objectContaining({ type: 'render', program: 'root = Col([Text("A")])' }), '*')
    outbound.mockClear()

    // Rapid streaming updates within the throttle window are coalesced rather than posted synchronously each time
    view.rerender(<WhaleUiFrame {...h.props} streaming={true} program='root = Col([Text("AB")])' />)
    view.rerender(<WhaleUiFrame {...h.props} streaming={true} program='root = Col([Text("ABC")])' />)
    view.rerender(<WhaleUiFrame {...h.props} streaming={true} program='root = Col([Text("ABCD")])' />)
    expect(outbound).not.toHaveBeenCalled()

    await act(async () => {
      vi.advanceTimersByTime(WHALE_UI_STREAM_THROTTLE_MS + 30)
    })
    const throttledRenders = outbound.mock.calls.filter(call => (call[0] as { type?: string })?.type === 'render')
    expect(throttledRenders).toHaveLength(1)
    expect(throttledRenders[0]?.[0]).toMatchObject({ type: 'render', program: 'root = Col([Text("ABCD")])', streaming: true })
    outbound.mockClear()

    // Queue another throttled streaming update, then immediately end streaming -> must flush synchronously
    view.rerender(<WhaleUiFrame {...h.props} streaming={true} program='root = Col([Text("ABCDE")])' />)
    expect(outbound).not.toHaveBeenCalled()

    view.rerender(<WhaleUiFrame {...h.props} streaming={false} program='root = Col([Text("FINAL")])' />)
    const finalRenders = outbound.mock.calls.filter(call => (call[0] as { type?: string })?.type === 'render')
    expect(finalRenders).toHaveLength(1)
    expect(finalRenders[0]?.[0]).toMatchObject({ type: 'render', program: 'root = Col([Text("FINAL")])', streaming: false })
  })

  it('detects active user form state accurately via hasActiveWhaleUiState', () => {
    expect(hasActiveWhaleUiState({})).toBe(false)
    expect(hasActiveWhaleUiState({ format: 'whale-ui-state', version: 1, values: {} })).toBe(false)
    expect(hasActiveWhaleUiState({ amount: 42 })).toBe(true)
    expect(hasActiveWhaleUiState({ format: 'whale-ui-state', version: 1, values: { email: 'user@example.com' } })).toBe(true)
  })

  it('hibernates distant idle stateless frames with cached height and skips hibernation when streaming, panel, active state, pending, or focused', async () => {
    let observerCallback: IntersectionObserverCallback | null = null
    let observerOptions: IntersectionObserverInit | undefined
    let activeObserver: MockIntersectionObserver | null = null
    const observe = vi.fn()
    const disconnect = vi.fn()

    class MockIntersectionObserver implements IntersectionObserver {
      readonly root: Element | Document | null
      readonly rootMargin: string
      readonly scrollMargin = ''
      readonly thresholds: ReadonlyArray<number> = [0]
      disconnected = false
      constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
        observerCallback = callback
        observerOptions = options
        activeObserver = this
        this.root = options?.root ?? null
        this.rootMargin = options?.rootMargin ?? '0px'
      }
      observe = observe
      unobserve = vi.fn()
      disconnect = () => {
        this.disconnected = true
        disconnect()
      }
      takeRecords = vi.fn(() => [])
    }

    vi.stubGlobal('IntersectionObserver', MockIntersectionObserver)

    const h = harness()
    const view = render(
      <div data-conversation-scroll="true">
        <WhaleUiFrame {...h.props} streaming={false} />
      </div>,
    )
    const { frame } = await connect(view)
    emit(frame, { type: 'height', height: 420 })

    const scrollContainer = view.container.querySelector('[data-conversation-scroll="true"]')
    const rootSection = view.container.querySelector('section')!
    expect(observerOptions?.rootMargin).toBe(WHALE_UI_HIBERNATE_ROOT_MARGIN)
    expect(observerOptions?.root).toBe(scrollContainer)
    expect(observe).toHaveBeenCalledWith(rootSection)

    const triggerIntersection = (isIntersecting: boolean) => {
      act(() => {
        if (activeObserver === null || activeObserver.disconnected) return
        observerCallback?.(
          [{ isIntersecting, target: rootSection, intersectionRatio: isIntersecting ? 1 : 0 } as unknown as IntersectionObserverEntry],
          activeObserver,
        )
      })
    }

    // Distant & idle & stateless -> hibernate to placeholder preserving height
    triggerIntersection(false)
    expect(rootSection.getAttribute('data-whale-ui-hibernated')).toBe('true')
    expect(view.container.querySelector('iframe')).toBeNull()
    const placeholder = view.container.querySelector('div[data-whale-ui-hibernated="true"]') as HTMLElement | null
    expect(placeholder).not.toBeNull()
    expect(placeholder?.style.getPropertyValue('--whale-ui-height')).toBe('420px')

    // Re-enter viewport -> remount iframe from cached html without re-invoking whaleUiViewer
    triggerIntersection(true)
    expect(rootSection.getAttribute('data-whale-ui-hibernated')).toBeNull()
    const wokenFrame = await waitFor(() => {
      const el = view.container.querySelector('iframe')
      expect(el).not.toBeNull()
      return el!
    })
    expect(h.shell.whaleUiViewer).toHaveBeenCalledOnce()
    const wokenOutbound = vi.spyOn(wokenFrame.contentWindow!, 'postMessage').mockImplementation(() => {})
    emit(wokenFrame, { type: 'ready' })
    expect(wokenOutbound).toHaveBeenCalledWith(expect.objectContaining({ type: 'render', program: h.props.program }), '*')

    // Guard 1: streaming=true prevents hibernation
    view.rerender(
      <div data-conversation-scroll="true">
        <WhaleUiFrame {...h.props} streaming={true} />
      </div>,
    )
    triggerIntersection(false)
    expect(view.container.querySelector('iframe')).not.toBeNull()
    triggerIntersection(true)

    // Guard 2: panel=true prevents hibernation
    view.rerender(
      <div data-conversation-scroll="true">
        <WhaleUiFrame {...h.props} streaming={false} panel />
      </div>,
    )
    triggerIntersection(false)
    expect(view.container.querySelector('iframe')).not.toBeNull()

    // Guard 3: active user form state prevents hibernation
    view.rerender(
      <div data-conversation-scroll="true">
        <WhaleUiFrame {...h.props} streaming={false} />
      </div>,
    )
    emit(wokenFrame, { type: 'state', state: { name: 'Bob' } })
    triggerIntersection(false)
    expect(view.container.querySelector('iframe')).not.toBeNull()

    // Return to viewport before clearing form state, then verify focus prevents hibernation
    triggerIntersection(true)
    emit(wokenFrame, { type: 'state', state: {} })
    fireEvent.focus(wokenFrame)
    triggerIntersection(false)
    expect(view.container.querySelector('iframe')).not.toBeNull()
    triggerIntersection(true)
    fireEvent.blur(wokenFrame)

    // Guard 4: unresolved pending action prevents hibernation
    let resolveSend!: (value: { ok: true }) => void
    const pendingSend = vi.fn(() => new Promise<{ ok: true }>(resolve => { resolveSend = resolve }))
    view.rerender(
      <div data-conversation-scroll="true">
        <WhaleUiFrame {...h.props} streaming={false} whaleUi={{ ...h.props.whaleUi, send: pendingSend }} />
      </div>,
    )
    emit(wokenFrame, { type: 'action', action: 'assistant', requestId: 'req-1', message: 'hi' })
    triggerIntersection(false)
    expect(view.container.querySelector('iframe')).not.toBeNull()

    await act(async () => {
      resolveSend({ ok: true })
      await Promise.resolve()
    })

    // Once settled and stateless again, offscreen hibernates cleanly
    triggerIntersection(false)
    expect(view.container.querySelector('iframe')).toBeNull()
    expect(view.container.querySelector('div[data-whale-ui-hibernated="true"]')).not.toBeNull()

    view.unmount()
    expect(disconnect).toHaveBeenCalled()
  })

  it('includes detected capabilities on initial render and sends lightweight context messages for theme/locale/panel-only updates', async () => {
    const h = harness()
    const view = render(<WhaleUiFrame {...h.props} streaming={false} />)
    const { outbound } = await connect(view)

    expect(outbound).toHaveBeenCalledOnce()
    expect(outbound.mock.calls[0]?.[0]).toMatchObject({
      channel: 'whale-ui',
      version: 2,
      instanceId: INSTANCE,
      type: 'render',
      program: h.props.program,
      streaming: false,
      capabilities: {
        actions: ['assistant', 'clipboard', 'download', 'open-url'],
        resources: ['/api/wiki', '/api/image-search', '/api/street-route'],
        offline: false,
      },
    })

    outbound.mockClear()
    const lightTheme = { active: { colorScheme: 'light' } } as never
    view.rerender(<WhaleUiFrame {...h.props} streaming={false} whaleUi={{ ...h.props.whaleUi, theme: lightTheme }} />)
    expect(outbound).toHaveBeenCalledOnce()
    const themeMsg = outbound.mock.calls[0]?.[0] as Record<string, unknown>
    expect(themeMsg).toMatchObject({
      channel: 'whale-ui',
      version: 2,
      instanceId: INSTANCE,
      type: 'context',
      locale: 'en',
      panel: false,
      theme: { appearance: 'light' },
      capabilities: {
        actions: ['assistant', 'clipboard', 'download', 'open-url'],
        resources: ['/api/wiki', '/api/image-search', '/api/street-route'],
      },
    })
    expect(themeMsg).not.toHaveProperty('program')

    outbound.mockClear()
    view.rerender(<WhaleUiFrame {...h.props} streaming={false} whaleUi={{ ...h.props.whaleUi, theme: lightTheme, locale: 'zh' }} />)
    expect(outbound).toHaveBeenCalledOnce()
    const localeMsg = outbound.mock.calls[0]?.[0] as Record<string, unknown>
    expect(localeMsg).toMatchObject({ type: 'context', locale: 'zh', panel: false })
    expect(localeMsg).not.toHaveProperty('program')

    outbound.mockClear()
    view.rerender(<WhaleUiFrame {...h.props} streaming={false} program='root = Col([Text("Updated")])' whaleUi={{ ...h.props.whaleUi, theme: lightTheme, locale: 'zh' }} />)
    expect(outbound).toHaveBeenCalledOnce()
    expect(outbound.mock.calls[0]?.[0]).toMatchObject({
      type: 'render',
      program: 'root = Col([Text("Updated")])',
      locale: 'zh',
    })
  })

  it('pushes state-patch to live iframes, persists patches for hibernated frames, and formats <=2KB active UI state', async () => {
    let observerCallback: IntersectionObserverCallback | null = null
    let activeObserver: IntersectionObserver | null = null
    class StubObserver implements IntersectionObserver {
      readonly root = null
      readonly rootMargin = ''
      readonly scrollMargin = ''
      readonly thresholds = [0]
      constructor(callback: IntersectionObserverCallback) {
        observerCallback = callback
        activeObserver = this
      }
      observe = vi.fn()
      unobserve = vi.fn()
      disconnect = vi.fn()
      takeRecords = vi.fn(() => [])
    }
    vi.stubGlobal('IntersectionObserver', StubObserver)

    const h = harness()
    const view = render(<WhaleUiFrame {...h.props} streaming={false} />)
    const { frame, outbound } = await connect(view)
    emit(frame, { type: 'title', title: 'Budget Planner' })
    emit(frame, { type: 'state', state: { format: 'whale-ui-state', version: 1, values: { $budget: 1000 } } })

    outbound.mockClear()
    const livePatch = whaleUiSurfaceRegistry.applyStatePatch('original-session', INSTANCE, { $region: 'CN' })
    expect(livePatch).toEqual({ applied: true, deduplicated: false, targetId: INSTANCE, patchedKeys: ['$region'] })
    expect(outbound).toHaveBeenCalledWith(expect.objectContaining({
      channel: 'whale-ui',
      version: 2,
      instanceId: INSTANCE,
      type: 'state-patch',
      patch: { $region: 'CN' },
    }), '*')
    expect(readWhaleUiState(INSTANCE)).toEqual({
      format: 'whale-ui-state',
      version: 1,
      values: { $budget: 1000, $region: 'CN' },
    })

    const formatted = formatActiveWhaleUiState('original-session')
    expect(formatted).toBe(`<whale-ui-state origin="whale-ui" surface="${INSTANCE}" title="Budget Planner">\n{"$budget":1000,"$region":"CN"}\n</whale-ui-state>`)

    emit(frame, {
      type: 'state',
      state: {
        format: 'whale-ui-state',
        version: 1,
        values: { $keep: 'ok', $huge: 'x'.repeat(2500), $tail: 1 },
      },
    })
    const truncated = formatActiveWhaleUiState('original-session', 2048)
    expect(truncated).not.toBeNull()
    expect(new TextEncoder().encode(truncated!).byteLength).toBeLessThanOrEqual(2048)
    const jsonBody = truncated!.split('\n')[1] ?? ''
    expect(JSON.parse(jsonBody)).toEqual({ $keep: 'ok', __truncated: true })
    view.unmount()

    const sleepingId = 'original-session:tool:hibernated'
    const sleepingView = render(<WhaleUiFrame {...h.props} instanceId={sleepingId} streaming={false} />)
    await waitFor(() => { expect(sleepingView.container.querySelector('iframe')).not.toBeNull() })
    const sleepingFrame = sleepingView.container.querySelector('iframe')!
    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        source: sleepingFrame.contentWindow,
        data: { channel: 'whale-ui', version: 2, instanceId: sleepingId, type: 'ready' },
      }))
    })
    act(() => {
      observerCallback?.(
        [{ isIntersecting: false, target: sleepingView.container.querySelector('section')!, intersectionRatio: 0 } as unknown as IntersectionObserverEntry],
        activeObserver!,
      )
    })
    expect(sleepingView.container.querySelector('iframe')).toBeNull()

    const hibernatedPatch = whaleUiSurfaceRegistry.applyStatePatch('original-session', sleepingId, { $status: 'updated-offscreen' })
    expect(hibernatedPatch.applied).toBe(true)
    expect(sleepingView.container.querySelector('iframe')).toBeNull()
    expect(readWhaleUiState(sleepingId)).toEqual({
      format: 'whale-ui-state',
      version: 1,
      values: { $status: 'updated-offscreen' },
    })

    act(() => {
      observerCallback?.(
        [{ isIntersecting: true, target: sleepingView.container.querySelector('section')!, intersectionRatio: 1 } as unknown as IntersectionObserverEntry],
        activeObserver!,
      )
    })
    const woken = await waitFor(() => {
      const el = sleepingView.container.querySelector('iframe')
      expect(el).not.toBeNull()
      return el!
    })
    const wokenOutbound = vi.spyOn(woken.contentWindow!, 'postMessage').mockImplementation(() => {})
    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        source: woken.contentWindow,
        data: { channel: 'whale-ui', version: 2, instanceId: sleepingId, type: 'ready' },
      }))
    })
    expect(wokenOutbound).toHaveBeenCalledWith(expect.objectContaining({
      type: 'render',
      state: { format: 'whale-ui-state', version: 1, values: { $status: 'updated-offscreen' } },
    }), '*')
  })

  it('enforces session ownership and existence on persisted statePatch fallback without leaking metadata to viewer state', async () => {
    const h = harness('session-a:tool:budget')
    const view = render(
      <WhaleUiFrame
        {...h.props}
        instanceId="session-a:tool:budget"
        streaming={false}
        whaleUi={{ ...h.props.whaleUi, sessionId: 'session-a' }}
      />,
    )
    const { frame } = await connect(view)
    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        source: frame.contentWindow,
        data: {
          channel: 'whale-ui',
          version: 2,
          instanceId: 'session-a:tool:budget',
          type: 'state',
          state: { format: 'whale-ui-state', version: 1, values: { $budget: 1000 } },
        },
      }))
    })
    view.unmount()

    // Persisted envelope tracks session ownership while viewer readWhaleUiState stays pure.
    const rawEnvelope = JSON.parse(localStorage.getItem('whale-ui:state:v2:session-a:tool:budget') ?? '{}') as Record<string, unknown>
    expect(rawEnvelope.sessionId).toBe('session-a')
    expect(readWhaleUiState('session-a:tool:budget')).toEqual({
      format: 'whale-ui-state',
      version: 1,
      values: { $budget: 1000 },
    })

    // Cross-session explicit target and latest must both fail without mutating session-a state.
    const crossExplicit = whaleUiSurfaceRegistry.applyStatePatch('session-b', 'session-a:tool:budget', { $budget: 9999 })
    expect(crossExplicit).toEqual({ applied: false, deduplicated: false, targetId: 'session-a:tool:budget', patchedKeys: [] })
    const crossLatest = whaleUiSurfaceRegistry.applyStatePatch('session-b', 'latest', { $budget: 9999 })
    expect(crossLatest).toEqual({ applied: false, deduplicated: false, targetId: null, patchedKeys: [] })
    expect(readWhaleUiState('session-a:tool:budget')).toEqual({
      format: 'whale-ui-state',
      version: 1,
      values: { $budget: 1000 },
    })

    // Nonexistent targetId must fail and must NOT create any storage entry.
    const missing = whaleUiSurfaceRegistry.applyStatePatch('session-a', 'session-a:tool:missing', { $budget: 500 })
    expect(missing).toEqual({ applied: false, deduplicated: false, targetId: 'session-a:tool:missing', patchedKeys: [] })
    expect(localStorage.getItem('whale-ui:state:v2:session-a:tool:missing')).toBeNull()

    // Same-session persisted fallback resolves both latest and explicit target cleanly.
    const sameLatest = whaleUiSurfaceRegistry.applyStatePatch('session-a', 'latest', { $region: 'CN' }, 'call-persisted-1')
    expect(sameLatest).toEqual({ applied: true, deduplicated: false, targetId: 'session-a:tool:budget', patchedKeys: ['$region'] })
    expect(readWhaleUiState('session-a:tool:budget')).toEqual({
      format: 'whale-ui-state',
      version: 1,
      values: { $budget: 1000, $region: 'CN' },
    })
  })

  function stubWakeObservers() {
    let observerCallback: IntersectionObserverCallback | null = null
    let activeObserver: IntersectionObserver | null = null

    class MockIntersectionObserver implements IntersectionObserver {
      readonly root: Element | Document | null = null
      readonly rootMargin = WHALE_UI_HIBERNATE_ROOT_MARGIN
      readonly scrollMargin = ''
      readonly thresholds: ReadonlyArray<number> = [0]
      constructor(callback: IntersectionObserverCallback) {
        observerCallback = callback
      }
      observe = vi.fn()
      unobserve = vi.fn()
      disconnect = vi.fn()
      takeRecords = vi.fn(() => [])
    }

    class MockResizeObserver implements ResizeObserver {
      observe = vi.fn()
      unobserve = vi.fn()
      disconnect = vi.fn()
    }

    vi.stubGlobal('IntersectionObserver', function MockIO(callback: IntersectionObserverCallback) {
      const instance = new MockIntersectionObserver(callback)
      activeObserver = instance
      return instance
    })
    vi.stubGlobal('ResizeObserver', MockResizeObserver)

    return {
      triggerIntersection(target: Element, isIntersecting: boolean) {
        act(() => {
          if (activeObserver === null) return
          observerCallback?.(
            [{ isIntersecting, target, intersectionRatio: isIntersecting ? 1 : 0 } as unknown as IntersectionObserverEntry],
            activeObserver,
          )
        })
      },
    }
  }

  it('exposes a named region and wake Button before sourceToggle, keeps passive focus stable, and wakes on Enter with focus transfer', async () => {
    const observers = stubWakeObservers()

    const h = harness()
    const view = render(
      <div data-conversation-scroll="true">
        <WhaleUiFrame {...h.props} streaming={false} />
      </div>,
    )
    const { frame } = await connect(view)
    emit(frame, { type: 'title', title: 'Quarterly revenue chart' })
    emit(frame, { type: 'height', height: 380 })

    const region = screen.getByRole('region', { name: 'Quarterly revenue chart' })
    const scrollIntoView = vi.fn()
    Object.defineProperty(region, 'scrollIntoView', { configurable: true, value: scrollIntoView })

    // Hibernate offscreen: region remains named and exposes wake Button before sourceToggle in Tab order.
    observers.triggerIntersection(region, false)
    expect(screen.getByRole('region', { name: 'Quarterly revenue chart' })).toBe(region)
    expect(view.container.querySelector('iframe')).toBeNull()

    const wakeButton = screen.getByRole('button', { name: `Quarterly revenue chart: ${en['whaleUi.resume']}` })
    const sourceToggle = screen.getByRole('button', { name: en['whaleUi.source'] })
    const buttons = screen.getAllByRole('button')
    expect(buttons.indexOf(wakeButton)).toBeLessThan(buttons.indexOf(sourceToggle))
    expect(wakeButton.tabIndex).toBe(0)
    expect(sourceToggle.tabIndex).toBe(0)

    // Passive focus on wakeButton or sourceToggle must NOT wake or unmount the placeholder.
    act(() => { wakeButton.focus() })
    expect(document.activeElement).toBe(wakeButton)
    expect(region.getAttribute('data-whale-ui-hibernated')).toBe('true')
    expect(view.container.querySelector('iframe')).toBeNull()

    act(() => { sourceToggle.focus() })
    expect(document.activeElement).toBe(sourceToggle)
    expect(region.getAttribute('data-whale-ui-hibernated')).toBe('true')
    expect(view.container.querySelector('iframe')).toBeNull()

    // Toggling source while hibernated renders CodeBlock without mounting the iframe.
    fireEvent.click(sourceToggle, { detail: 0 })
    expect(view.container.querySelector('code')?.textContent).toBe(h.props.program)
    expect(view.container.querySelector('iframe')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: en['whaleUi.preview'] }), { detail: 0 })
    expect(view.container.querySelector('iframe')).toBeNull()

    // Keyboard activation (Enter -> click with detail: 0) wakes iframe, shows loading state,
    // scrolls into view, and focuses iframe on ready.
    const restoredWakeButton = screen.getByRole('button', { name: `Quarterly revenue chart: ${en['whaleUi.resume']}` })
    act(() => { restoredWakeButton.focus() })
    fireEvent.keyDown(restoredWakeButton, { key: 'Enter' })
    fireEvent.click(restoredWakeButton, { detail: 0 })

    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' })
    expect(restoredWakeButton.getAttribute('aria-busy')).toBe('true')
    expect((restoredWakeButton as HTMLButtonElement).disabled).toBe(true)

    const wokenFrame = await waitFor(() => {
      const el = view.container.querySelector('iframe')
      expect(el).not.toBeNull()
      return el!
    })
    const frameFocusSpy = vi.spyOn(wokenFrame, 'focus')
    const wokenOutbound = vi.spyOn(wokenFrame.contentWindow!, 'postMessage').mockImplementation(() => {})
    emit(wokenFrame, { type: 'ready' })

    expect(frameFocusSpy).toHaveBeenCalledOnce()
    expect(view.container.querySelector('[data-whale-ui-hibernated="true"]')).toBeNull()
    const renderCalls = wokenOutbound.mock.calls.filter(call => (call[0] as { type?: string })?.type === 'render')
    expect(renderCalls).toHaveLength(1)
  })

  it('clears manual wake cleanly when viewport re-entry happens during wake without duplicate render posts', async () => {
    const observers = stubWakeObservers()

    const h = harness()
    const view = render(
      <div data-conversation-scroll="true">
        <WhaleUiFrame {...h.props} streaming={false} />
      </div>,
    )
    await connect(view)
    const region = screen.getByRole('region', { name: en['whaleUi.title'] })

    observers.triggerIntersection(region, false)
    const wakeButton = screen.getByRole('button', { name: `${en['whaleUi.title']}: ${en['whaleUi.resume']}` })
    fireEvent.click(wakeButton, { detail: 0 })

    const wokenFrame = view.container.querySelector('iframe')!
    expect(wokenFrame).not.toBeNull()
    const frameFocusSpy = vi.spyOn(wokenFrame, 'focus')
    const wokenOutbound = vi.spyOn(wokenFrame.contentWindow!, 'postMessage').mockImplementation(() => {})

    // Embed scrolls back into viewport range before ready arrives.
    observers.triggerIntersection(region, true)
    expect(view.container.querySelector('iframe')).toBe(wokenFrame)

    emit(wokenFrame, { type: 'ready' })
    expect(frameFocusSpy).toHaveBeenCalledOnce()
    const renderCalls = wokenOutbound.mock.calls.filter(call => (call[0] as { type?: string })?.type === 'render')
    expect(renderCalls).toHaveLength(1)
  })

  it('clears waking state and restores focus to the section when ready never arrives or whaleUiViewer fails', async () => {
    vi.useFakeTimers()
    const observers = stubWakeObservers()

    // Subcase 1: ready never arrives -> timeout clears waking and focuses section.
    const h = harness()
    const view = render(
      <div data-conversation-scroll="true">
        <WhaleUiFrame {...h.props} streaming={false} />
      </div>,
    )
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    const initialFrame = view.container.querySelector('iframe')!
    vi.spyOn(initialFrame.contentWindow!, 'postMessage').mockImplementation(() => {})
    emit(initialFrame, { type: 'ready' })

    const region = screen.getByRole('region', { name: en['whaleUi.title'] })
    observers.triggerIntersection(region, false)
    const wakeButton = screen.getByRole('button', { name: `${en['whaleUi.title']}: ${en['whaleUi.resume']}` })
    fireEvent.click(wakeButton, { detail: 0 })
    expect(wakeButton.getAttribute('aria-busy')).toBe('true')

    act(() => { vi.advanceTimersByTime(WHALE_UI_WAKE_TIMEOUT_MS + 10) })
    expect(document.activeElement).toBe(region)
    const resetWakeButton = screen.getByRole('button', { name: `${en['whaleUi.title']}: ${en['whaleUi.resume']}` })
    expect(resetWakeButton.getAttribute('aria-busy')).toBeNull()
    expect((resetWakeButton as HTMLButtonElement).disabled).toBe(false)

    // Subcase 2: whaleUiViewer rejects while waking -> clears waking and keeps focus on section.
    view.unmount()
    let rejectViewer!: (error: Error) => void
    const h2 = harness('original-session:assistant-2:0:24')
    h2.shell.whaleUiViewer.mockImplementationOnce(() => new Promise<string>((_resolve, reject) => { rejectViewer = reject }))
    render(
      <div data-conversation-scroll="true">
        <WhaleUiFrame {...h2.props} streaming={false} />
      </div>,
    )
    const region2 = screen.getByRole('region', { name: en['whaleUi.title'] })
    observers.triggerIntersection(region2, false)
    const wakeButton2 = screen.getByRole('button', { name: `${en['whaleUi.title']}: ${en['whaleUi.resume']}` })
    fireEvent.click(wakeButton2, { detail: 0 })
    expect(wakeButton2.getAttribute('aria-busy')).toBe('true')

    await act(async () => {
      rejectViewer(new Error('Viewer bundle missing'))
      await Promise.resolve()
    })
    expect(screen.getByRole('alert').textContent).toContain('Viewer bundle missing')
    expect(document.activeElement).toBe(region2)
  })

  it('hides the Pin to sidebar button when rightbarDisabled is true', () => {
    const h = harness()
    const pinToPanel = vi.fn()
    const view = render(<WhaleUiFrame {...h.props} whaleUi={{ ...h.props.whaleUi, pinToPanel }} />)
    expect(screen.getByRole('button', { name: en['whaleUi.pinToPanel'] })).toBeTruthy()

    view.rerender(<WhaleUiFrame {...h.props} rightbarDisabled whaleUi={{ ...h.props.whaleUi, pinToPanel }} />)
    expect(screen.queryByRole('button', { name: en['whaleUi.pinToPanel'] })).toBeNull()
  })

  it('advertises open-file only when openWhaleUiFile is provided, updates via context, and validates/dispatches open-file actions', async () => {
    const h = harness()
    const openWhaleUiFile = vi.fn(async (_path: string, _line?: number): Promise<{ ok: true } | { ok: false; error?: string }> => ({ ok: true }))
    const view = render(
      <WhaleUiFrame {...h.props} streaming={false} whaleUi={{ ...h.props.whaleUi, openWhaleUiFile }} />,
    )
    const { frame, outbound } = await connect(view)
    expect(outbound.mock.calls[0]?.[0]).toMatchObject({
      type: 'render',
      capabilities: {
        actions: ['assistant', 'clipboard', 'download', 'open-url', 'open-file'],
      },
    })

    // Valid open-file with and without line
    emit(frame, { type: 'action', action: 'open-file', requestId: 'open-1', path: 'src/app.ts', line: 42 })
    await waitFor(() => { expectAction(outbound, 'open-1', { ok: true }) })
    expect(openWhaleUiFile).toHaveBeenCalledWith('src/app.ts', 42)

    emit(frame, { type: 'action', action: 'open-file', requestId: 'open-2', path: 'README.md' })
    await waitFor(() => { expectAction(outbound, 'open-2', { ok: true }) })
    expect(openWhaleUiFile).toHaveBeenLastCalledWith('README.md', undefined)

    // Invalid path or line values are rejected with whaleUi.invalidAction
    const invalidPayloads: Array<Record<string, unknown>> = [
      { path: '' },
      { path: '   ' },
      { path: 123 },
      { path: 'src/app.ts', line: 0 },
      { path: 'src/app.ts', line: -3 },
      { path: 'src/app.ts', line: 1.5 },
      { path: 'src/app.ts', line: '10' },
      { path: 'src/app.ts', line: Number.NaN },
    ]
    for (const [index, payload] of invalidPayloads.entries()) {
      const requestId = `bad-open-${index}`
      emit(frame, { type: 'action', action: 'open-file', requestId, ...payload })
      await waitFor(() => { expectAction(outbound, requestId, { ok: false, error: en['whaleUi.invalidAction'] }) })
    }
    expect(openWhaleUiFile).toHaveBeenCalledTimes(2)

    // Failure from opener shows alert without unmounting the iframe
    openWhaleUiFile.mockResolvedValueOnce({ ok: false, error: 'Outside workspace' })
    emit(frame, { type: 'action', action: 'open-file', requestId: 'open-fail', path: '../secret' })
    await waitFor(() => { expectAction(outbound, 'open-fail', { ok: false, error: 'Outside workspace' }) })
    expect(screen.getByRole('alert').textContent).toContain('Outside workspace')
    expect(view.container.querySelector('iframe')).toBe(frame)

    // Removing openWhaleUiFile sends context without open-file and rejects open-file with desktopOnly
    outbound.mockClear()
    view.rerender(<WhaleUiFrame {...h.props} streaming={false} whaleUi={{ ...h.props.whaleUi, openWhaleUiFile: undefined }} />)
    expect(outbound).toHaveBeenCalledWith(expect.objectContaining({
      type: 'context',
      capabilities: expect.objectContaining({
        actions: ['assistant', 'clipboard', 'download', 'open-url'],
      }),
    }), '*')

    emit(frame, { type: 'action', action: 'open-file', requestId: 'open-disabled', path: 'src/app.ts' })
    await waitFor(() => { expectAction(outbound, 'open-disabled', { ok: false, error: en['whaleUi.desktopOnly'] }) })
  })
})
