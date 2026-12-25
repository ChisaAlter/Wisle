// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { bindSnapshotSelector, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { ThemeSnapshot } from '@deepseek-ai/dsh-client-ui-theme/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { WhaleUiPanel } from '../src/client/chat/WhaleUiPanel.tsx'
import { WhaleUiToolView } from '../src/client/chat/WhaleUiPanelToolView.tsx'
import { createWhaleUiStore } from '../src/client/chat/whale-ui-store.ts'
import { readWhaleUiState, saveWhaleUiState, whaleUiSurfaceRegistry } from '../src/client/chat/whale-ui.ts'
import { en } from '../src/client/locale.ts'

const previousShell = Object.getOwnPropertyDescriptor(window, 'shell')
beforeEach(() => {
  localStorage.clear()
  whaleUiSurfaceRegistry.clear()
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  if (previousShell === undefined) Reflect.deleteProperty(window, 'shell')
  else Object.defineProperty(window, 'shell', previousShell)
})

function fixture(presentation?: Record<string, unknown>) {
  const store = createWhaleUiStore().create('panel-session')
  const whaleUiViewer = vi.fn(async () => '<!doctype html><main></main>')
  Object.defineProperty(window, 'shell', { configurable: true, value: { whaleUiViewer } })
  const sessions = createSnapshotStore({
    ids: ['panel-session' as SessionId],
    phase: 'ready',
    projectionsBySession: {},
    byId: {
      ['panel-session' as SessionId]: {
        id: 'panel-session' as SessionId,
        displayTitle: 'Panel session',
        running: false,
        blank: false,
        retainedBy: { mainView: 1 },
        updatedAt: 1,
        ...(presentation === undefined ? {} : { presentation }),
      },
    },
  })
  const props = {
    sessionId: 'panel-session' as SessionId, useStore: bindSnapshotSelector(store), actions: store.actions,
    useSessions: bindSnapshotSelector(sessions),
    useWhaleUiTheme: bindSnapshotSelector(createSnapshotStore<ThemeSnapshot | null>(null)),
    useWhaleUiLocale: bindSnapshotSelector(createSnapshotStore<'zh' | 'en'>('en')),
    sendWhaleUiAction: vi.fn(async () => ({ ok: true as const })),
    readWhaleUiState, saveWhaleUiState, t: makeTranslate(en),
  } as Parameters<typeof WhaleUiPanel>[0]
  return { store, props, whaleUiViewer }
}

describe('Whale UI persisted Tool results', () => {
  it('renders saved metadata with the original Session action and real result seq for panels', async () => {
    const h = fixture()
    const toolProps = { ...h.props, callId: 'render-call', seq: 30,
      metadata: { whaleUi: { version: 1, language: 'whale-ui', program: '{"items":[]}' } },
    } as Parameters<typeof WhaleUiToolView>[0]
    const view = render(<WhaleUiToolView {...toolProps} />)
    await waitFor(() => { expect(view.container.querySelector('iframe')).not.toBeNull() })
    const frame = view.container.querySelector('iframe')!
    const instanceId = 'panel-session:tool:render-call'
    const messages = vi.spyOn(frame.contentWindow!, 'postMessage').mockImplementation(() => {})
    expect(frame.name).toBe(`whale-ui:${instanceId}`)
    act(() => {
      window.dispatchEvent(new MessageEvent('message', { source: frame.contentWindow, data: {
        channel: 'whale-ui', version: 2, instanceId, type: 'ready',
      } }))
    })
    expect(messages.mock.calls.at(-1)?.[0]).toMatchObject({ language: 'whale-ui', program: '{"items":[]}', streaming: false })
    h.store.actions.publish({ sourceId: 'earlier-fence', order: [12, 0, 0], append: false,
      spec: { items: [{ type: 'text', text: 'Earlier fence' }] } })
    act(() => {
      window.dispatchEvent(new MessageEvent('message', { source: frame.contentWindow, data: {
        channel: 'whale-ui', version: 2, instanceId, type: 'panel',
        operation: { sourceId: 'forged', order: [1, 0, 0], append: false,
          spec: { items: [{ type: 'text', text: 'Later tool' }] } },
      } }))
      window.dispatchEvent(new MessageEvent('message', { source: frame.contentWindow, data: {
        channel: 'whale-ui', version: 2, instanceId, type: 'action', action: 'assistant',
        requestId: 'tool-action', message: 'Go', formState: { amount: 7 },
      } }))
    })
    expect(h.store.getSnapshot().snapshot?.items).toEqual([{ type: 'text', text: 'Later tool' }])
    expect(h.store.getSnapshot().operations.at(-1)?.order).toEqual([30, 0, 0])
    await waitFor(() => { expect(h.props.sendWhaleUiAction).toHaveBeenCalledWith({ message: 'Go', formState: { amount: 7 } }) })
    expect(messages).toHaveBeenCalledWith(expect.objectContaining({ type: 'action-response', requestId: 'tool-action', result: { ok: true } }), '*')
  })

  it('rejects unknown persisted metadata without inventing a preview', () => {
    const h = fixture()
    const view = render(<WhaleUiToolView {...h.props} callId="invalid" seq={30} metadata={{ whaleUi: { version: 3, program: 'ignored' } }} />)
    expect(screen.getByRole('alert').textContent).toBe(en['whaleUi.invalidResult'])
    expect(view.container.querySelector('iframe')).toBeNull()
    expect(h.whaleUiViewer).not.toHaveBeenCalled()
  })

  it('previews streaming render_ui arguments without seq or panelSource and transitions to settled without remounting the iframe', async () => {
    const h = fixture()
    const streamingProps = {
      ...h.props,
      callId: 'stream-call',
      streaming: true,
      metadata: { whaleUi: { version: 1, language: 'whale-ui', program: 'root = Col([Text("Streaming")])' } },
    } as Parameters<typeof WhaleUiToolView>[0]
    const view = render(<WhaleUiToolView {...streamingProps} />)
    await waitFor(() => { expect(view.container.querySelector('iframe')).not.toBeNull() })
    const frame = view.container.querySelector('iframe')!
    const instanceId = 'panel-session:tool:stream-call'
    const messages = vi.spyOn(frame.contentWindow!, 'postMessage').mockImplementation(() => {})
    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        source: frame.contentWindow,
        data: { channel: 'whale-ui', version: 2, instanceId, type: 'ready' },
      }))
    })
    expect(messages.mock.calls.at(-1)?.[0]).toMatchObject({
      type: 'render',
      program: 'root = Col([Text("Streaming")])',
      streaming: true,
    })
    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        source: frame.contentWindow,
        data: {
          channel: 'whale-ui',
          version: 2,
          instanceId,
          type: 'panel',
          operation: { append: false, spec: { items: [{ type: 'text', text: 'Ignored while streaming' }] } },
        },
      }))
    })
    expect(h.store.getSnapshot().snapshot).toBeNull()

    view.rerender(<WhaleUiToolView
      {...streamingProps}
      seq={30}
      streaming={false}
      metadata={{ whaleUi: { version: 1, language: 'whale-ui', program: 'root = Col([Text("Settled")])' } }}
    />)
    expect(view.container.querySelector('iframe')).toBe(frame)
    expect(messages.mock.calls.at(-1)?.[0]).toMatchObject({
      type: 'render',
      program: 'root = Col([Text("Settled")])',
      streaming: false,
    })
    expect(h.whaleUiViewer).toHaveBeenCalledOnce()
  })

  it('does not apply or confirm streaming or malformed state patches', () => {
    const h = fixture()
    const apply = vi.spyOn(whaleUiSurfaceRegistry, 'applyStatePatchCall')
    const patch = { version: 1, mode: 'state-patch', targetId: 'latest', statePatch: { $qty: 4 } }
    const props = { ...h.props, callId: 'pending', metadata: { whaleUi: patch } } as Parameters<typeof WhaleUiToolView>[0]
    const view = render(<WhaleUiToolView {...props} streaming />)
    expect(screen.getByRole('status').textContent).toContain('Updating')
    for (const override of [
      { callId: 'other' }, { targetId: ' '.repeat(10) }, { statePatch: {} }, { statePatch: { qty: 4 } },
      { statePatch: { $qty: '值'.repeat(11000) } },
      { statePatch: Object.fromEntries(Array.from({ length: 65 }, (_, i) => ['$k' + i, i])) },
    ]) {
      view.rerender(<WhaleUiToolView {...props} seq={11} metadata={{ whaleUi: { ...patch, ...override } }} />)
      expect(screen.getByRole('alert').textContent).toContain('invalid')
    }
    expect(apply).not.toHaveBeenCalled()
    view.rerender(<WhaleUiToolView {...props} seq={11} />)
    expect(screen.getByRole('status').textContent).toContain('Couldn’t find the interface to update')
    view.rerender(<WhaleUiToolView {...props} sessionId={'other' as SessionId} streaming />)
    expect(screen.getByRole('status').textContent).toContain('Updating')
    expect(apply).toHaveBeenCalledOnce()
  })

  it('routes state-patch tool results to the target surface in place without mounting a second iframe and deduplicates by callId', async () => {
    const h = fixture()
    const targetProps = {
      ...h.props,
      callId: 'target-call',
      seq: 10,
      metadata: { whaleUi: { version: 1, language: 'whale-ui', program: 'root = Col([Text("Dashboard")])' } },
    } as Parameters<typeof WhaleUiToolView>[0]
    const patchProps = {
      ...h.props,
      callId: 'patch-call-1',
      seq: 12,
      metadata: { whaleUi: { version: 1, mode: 'state-patch', targetId: 'latest', statePatch: { $budget: 8800 } } },
    } as Parameters<typeof WhaleUiToolView>[0]
    const view = render(<WhaleUiToolView {...targetProps} />)
    await waitFor(() => { expect(view.container.querySelector('iframe')).not.toBeNull() })
    const frame = view.container.querySelector('iframe')!
    const instanceId = 'panel-session:tool:target-call'
    const messages = vi.spyOn(frame.contentWindow!, 'postMessage').mockImplementation(() => {})
    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        source: frame.contentWindow,
        data: { channel: 'whale-ui', version: 2, instanceId, type: 'ready' },
      }))
    })
    messages.mockClear()

    view.rerender(<>
      <WhaleUiToolView {...targetProps} />
      <WhaleUiToolView {...patchProps} />
    </>)

    expect(view.container.querySelectorAll('iframe')).toHaveLength(1)
    expect(view.container.querySelector('[data-whale-ui-state-patch]')?.textContent).toContain('$budget')
    const patchCalls = messages.mock.calls.filter(call => (call[0] as { type?: string })?.type === 'state-patch')
    expect(patchCalls).toHaveLength(1)
    expect(patchCalls[0]?.[0]).toMatchObject({ instanceId, type: 'state-patch', patch: { $budget: 8800 } })
    expect(readWhaleUiState(instanceId)).toEqual({
      format: 'whale-ui-state',
      version: 1,
      values: { $budget: 8800 },
    })

    // Re-mounting the same state-patch callId must not re-apply the patch.
    const replay = render(<WhaleUiToolView {...patchProps} />)
    expect(replay.container.querySelector('iframe')).toBeNull()
    expect(messages.mock.calls.filter(call => (call[0] as { type?: string })?.type === 'state-patch')).toHaveLength(1)
  })

  it('keeps historical state-patch tool views read-only after restart without overwriting newer user edits', async () => {
    const h = fixture()
    const instanceId = 'panel-session:tool:target-call'
    const targetProps = {
      ...h.props,
      callId: 'target-call',
      seq: 10,
      metadata: { whaleUi: { version: 1, language: 'whale-ui', program: 'root = Col([Text("Budget")])' } },
    } as Parameters<typeof WhaleUiToolView>[0]
    const patchProps = {
      ...h.props,
      callId: 'patch-call-persist',
      seq: 12,
      metadata: { whaleUi: { version: 1, mode: 'state-patch', targetId: 'latest', statePatch: { $budget: 8800 } } },
    } as Parameters<typeof WhaleUiToolView>[0]

    const view = render(<WhaleUiToolView {...targetProps} />)
    await waitFor(() => { expect(view.container.querySelector('iframe')).not.toBeNull() })
    const frame = view.container.querySelector('iframe')!
    const messages = vi.spyOn(frame.contentWindow!, 'postMessage').mockImplementation(() => {})
    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        source: frame.contentWindow,
        data: { channel: 'whale-ui', version: 2, instanceId, type: 'ready' },
      }))
    })
    messages.mockClear()

    // Apply initial statePatch, then simulate a later user edit saved from the viewer.
    view.rerender(<>
      <WhaleUiToolView {...targetProps} />
      <WhaleUiToolView {...patchProps} />
    </>)
    expect(readWhaleUiState(instanceId)).toEqual({
      format: 'whale-ui-state',
      version: 1,
      values: { $budget: 8800 },
    })

    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        source: frame.contentWindow,
        data: {
          channel: 'whale-ui',
          version: 2,
          instanceId,
          type: 'state',
          state: { format: 'whale-ui-state', version: 1, values: { $budget: 15000 } },
        },
      }))
    })
    expect(readWhaleUiState(instanceId)).toEqual({
      format: 'whale-ui-state',
      version: 1,
      values: { $budget: 15000 },
    })

    // Simulate full app restart: unmount everything and clear in-memory registry/dedup state.
    view.unmount()
    whaleUiSurfaceRegistry.clear()

    const reloaded = fixture()
    const reloadedTargetProps = { ...targetProps, ...reloaded.props } as Parameters<typeof WhaleUiToolView>[0]
    const reloadedPatchProps = { ...patchProps, ...reloaded.props } as Parameters<typeof WhaleUiToolView>[0]
    const restoredView = render(<>
      <WhaleUiToolView {...reloadedTargetProps} />
      <WhaleUiToolView {...reloadedPatchProps} />
    </>)
    await waitFor(() => { expect(restoredView.container.querySelector('iframe')).not.toBeNull() })
    const restoredFrame = restoredView.container.querySelector('iframe')!
    const restoredMessages = vi.spyOn(restoredFrame.contentWindow!, 'postMessage').mockImplementation(() => {})
    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        source: restoredFrame.contentWindow,
        data: { channel: 'whale-ui', version: 2, instanceId, type: 'ready' },
      }))
    })

    // Historical callId must stay read-only: newer user state ($budget=15000) is preserved and no state-patch is replayed.
    expect(readWhaleUiState(instanceId)).toEqual({
      format: 'whale-ui-state',
      version: 1,
      values: { $budget: 15000 },
    })
    expect(restoredMessages.mock.calls.filter(call => (call[0] as { type?: string })?.type === 'state-patch')).toHaveLength(0)
    expect(restoredMessages.mock.calls.at(-1)?.[0]).toMatchObject({
      type: 'render',
      state: { format: 'whale-ui-state', version: 1, values: { $budget: 15000 } },
    })
    expect(restoredView.container.querySelector('[data-whale-ui-state-patch]')?.getAttribute('data-whale-ui-state-patch')).toBe(instanceId)
  })

  it('previews streaming render_ui JSON spec payloads and settles to streaming=false without remounting the iframe', async () => {
    const h = fixture()
    const partialSpec = '{"title":"Sales","items":[{"type":"text","content":"Streaming'
    const settledSpec = JSON.stringify({ title: 'Sales', items: [{ type: 'text', content: 'Settled' }] })
    const streamingProps = {
      ...h.props,
      callId: 'spec-stream-call',
      streaming: true,
      metadata: { whaleUi: { version: 1, language: 'whale-ui', program: partialSpec } },
    } as Parameters<typeof WhaleUiToolView>[0]
    const view = render(<WhaleUiToolView {...streamingProps} />)
    await waitFor(() => { expect(view.container.querySelector('iframe')).not.toBeNull() })
    const frame = view.container.querySelector('iframe')!
    const instanceId = 'panel-session:tool:spec-stream-call'
    const messages = vi.spyOn(frame.contentWindow!, 'postMessage').mockImplementation(() => {})
    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        source: frame.contentWindow,
        data: { channel: 'whale-ui', version: 2, instanceId, type: 'ready' },
      }))
    })
    expect(messages.mock.calls.at(-1)?.[0]).toMatchObject({
      type: 'render',
      language: 'whale-ui',
      program: partialSpec,
      streaming: true,
    })

    view.rerender(<WhaleUiToolView
      {...streamingProps}
      seq={42}
      streaming={false}
      metadata={{ whaleUi: { version: 1, language: 'whale-ui', program: settledSpec } }}
    />)
    expect(view.container.querySelector('iframe')).toBe(frame)
    expect(messages.mock.calls.at(-1)?.[0]).toMatchObject({
      type: 'render',
      language: 'whale-ui',
      program: settledSpec,
      streaming: false,
    })
    expect(h.whaleUiViewer).toHaveBeenCalledOnce()
  })
})

describe('Whale UI composer panel', () => {
  it('uses the common whale-ui frame, keeps it during collapse, and restores synchronous state after remount', async () => {
    const h = fixture()
    h.store.actions.publish({ sourceId: 'source-a', order: [17, 0, 2], append: false,
      spec: { title: 'Budget', items: [{ type: 'text', text: 'Panel body' }] } })
    const view = render(<WhaleUiPanel {...h.props} />)
    await waitFor(() => { expect(view.container.querySelector('iframe')).not.toBeNull() })
    const frame = view.container.querySelector('iframe')!
    const messages = vi.spyOn(frame.contentWindow!, 'postMessage').mockImplementation(() => {})
    const instanceId = 'panel-session:panel:document'
    act(() => {
      window.dispatchEvent(new MessageEvent('message', { source: frame.contentWindow,
        data: { channel: 'whale-ui', version: 2, instanceId, type: 'ready' } }))
    })
    expect(messages.mock.calls.at(-1)?.[0]).toMatchObject({ language: 'whale-ui', panel: true,
      program: JSON.stringify(h.store.getSnapshot().snapshot) })
    act(() => {
      window.dispatchEvent(new MessageEvent('message', { source: frame.contentWindow,
        data: { channel: 'whale-ui', version: 2, instanceId, type: 'state', state: { answer: 'edited immediately' } } }))
    })
    fireEvent.click(screen.getByRole('button', { name: en['whaleUi.collapse'] }))
    expect(view.container.querySelector('iframe')).toBe(frame)
    expect(h.store.getSnapshot().collapsed).toBe(true)
    expect(readWhaleUiState(instanceId)).toEqual({ answer: 'edited immediately' })
    fireEvent.click(screen.getByRole('button', { name: en['whaleUi.expand'] }))
    expect(view.container.querySelector('iframe')).toBe(frame)
    expect(h.whaleUiViewer).toHaveBeenCalledOnce()
    view.unmount()
    const reloaded = fixture()
    expect(reloaded.store.getSnapshot().snapshot?.title).toBe('Budget')
    const history = render(<WhaleUiPanel {...reloaded.props} />)
    await waitFor(() => { expect(history.container.querySelector('iframe')).not.toBeNull() })
    const restored = history.container.querySelector('iframe')!
    const outbound = vi.spyOn(restored.contentWindow!, 'postMessage').mockImplementation(() => {})
    act(() => {
      window.dispatchEvent(new MessageEvent('message', { source: restored.contentWindow,
        data: { channel: 'whale-ui', version: 2, instanceId, type: 'ready' } }))
    })
    expect(outbound.mock.calls.at(-1)?.[0]).toMatchObject({ state: { answer: 'edited immediately' } })
    fireEvent.click(screen.getByRole('button', { name: en['whaleUi.clear'] }))
    expect(history.container.querySelector('iframe')).toBeNull()
    expect(createWhaleUiStore().create('panel-session').getSnapshot().snapshot).toBeNull()
  })

  it('hides Pin to sidebar buttons on WhaleUiPanel and WhaleUiToolView when presentation.rightbar is none', async () => {
    const pinWhaleUiToPanel = vi.fn()
    const ordinary = fixture()
    ordinary.store.actions.publish({ sourceId: 'source-a', order: [1, 0, 0], append: false,
      spec: { title: 'Budget', items: [{ type: 'text', text: 'Body' }] } })
    const ordinaryView = render(<WhaleUiPanel {...ordinary.props} pinWhaleUiToPanel={pinWhaleUiToPanel} />)
    expect(screen.getAllByRole('button', { name: en['whaleUi.pinToPanel'] })).toHaveLength(2)
    ordinaryView.unmount()

    const bot = fixture({ owner: 'bots', title: 'Bot', rightbar: 'none' })
    const botPanelView = render(<WhaleUiPanel {...bot.props} pinWhaleUiToPanel={pinWhaleUiToPanel} />)
    expect(screen.queryByRole('button', { name: en['whaleUi.pinToPanel'] })).toBeNull()
    botPanelView.unmount()

    const toolProps = {
      ...bot.props,
      pinWhaleUiToPanel,
      callId: 'render-call',
      seq: 30,
      metadata: { whaleUi: { version: 1, language: 'whale-ui', program: '{"items":[]}' } },
    } as Parameters<typeof WhaleUiToolView>[0]
    render(<WhaleUiToolView {...toolProps} />)
    await waitFor(() => { expect(document.querySelector('iframe')).not.toBeNull() })
    expect(screen.queryByRole('button', { name: en['whaleUi.pinToPanel'] })).toBeNull()
  })

  it('plumbs openWhaleUiFile through both WhaleUiToolView and WhaleUiPanel', async () => {
    const openWhaleUiFile = vi.fn(async (_path: string, _line?: number) => ({ ok: true as const }))
    const h = fixture()
    const toolProps = {
      ...h.props,
      openWhaleUiFile,
      callId: 'open-call',
      seq: 30,
      metadata: { whaleUi: { version: 1, language: 'whale-ui', program: '{"items":[]}' } },
    } as Parameters<typeof WhaleUiToolView>[0]
    const toolView = render(<WhaleUiToolView {...toolProps} />)
    await waitFor(() => { expect(toolView.container.querySelector('iframe')).not.toBeNull() })
    const toolFrame = toolView.container.querySelector('iframe')!
    const toolInstanceId = 'panel-session:tool:open-call'
    const toolMessages = vi.spyOn(toolFrame.contentWindow!, 'postMessage').mockImplementation(() => {})
    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        source: toolFrame.contentWindow,
        data: { channel: 'whale-ui', version: 2, instanceId: toolInstanceId, type: 'ready' },
      }))
    })
    expect(toolMessages.mock.calls.at(-1)?.[0]).toMatchObject({
      type: 'render',
      capabilities: expect.objectContaining({ actions: expect.arrayContaining(['open-file']) }),
    })
    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        source: toolFrame.contentWindow,
        data: { channel: 'whale-ui', version: 2, instanceId: toolInstanceId, type: 'action', action: 'open-file', requestId: 'tool-open', path: 'src/tool.ts', line: 9 },
      }))
    })
    await waitFor(() => { expect(openWhaleUiFile).toHaveBeenCalledWith('src/tool.ts', 9) })
    toolView.unmount()

    h.store.actions.publish({
      sourceId: 'source-open',
      order: [1, 0, 0],
      append: false,
      spec: { title: 'Panel', items: [{ type: 'text', text: 'Body' }] },
    })
    const panelView = render(<WhaleUiPanel {...h.props} openWhaleUiFile={openWhaleUiFile} />)
    await waitFor(() => { expect(panelView.container.querySelector('iframe')).not.toBeNull() })
    const panelFrame = panelView.container.querySelector('iframe')!
    const panelInstanceId = 'panel-session:panel:document'
    const panelMessages = vi.spyOn(panelFrame.contentWindow!, 'postMessage').mockImplementation(() => {})
    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        source: panelFrame.contentWindow,
        data: { channel: 'whale-ui', version: 2, instanceId: panelInstanceId, type: 'ready' },
      }))
    })
    expect(panelMessages.mock.calls.at(-1)?.[0]).toMatchObject({
      type: 'render',
      capabilities: expect.objectContaining({ actions: expect.arrayContaining(['open-file']) }),
    })
    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        source: panelFrame.contentWindow,
        data: { channel: 'whale-ui', version: 2, instanceId: panelInstanceId, type: 'action', action: 'open-file', requestId: 'panel-open', path: 'src/panel.ts', line: 15 },
      }))
    })
    await waitFor(() => { expect(openWhaleUiFile).toHaveBeenCalledWith('src/panel.ts', 15) })
  })
})
