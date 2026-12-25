// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { allowAllAccess, contextMenuHook, makeTranslate, responsiveHooks, themeHooks } from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { en } from '../src/client/locale.ts'
import { WhaleUiFrame } from '../src/client/chat/WhaleUiFrame.tsx'
import { WhaleUiSurfaceView } from '../src/client/chat/WhaleUiSurfaceView.tsx'
import {
  readWhaleUiState,
  saveWhaleUiState,
} from '../src/client/chat/whale-ui.ts'

const t = makeTranslate(en)

function installMockShell(): void {
  Object.defineProperty(window, 'shell', {
    configurable: true,
    value: {
      whaleUiViewer: vi.fn(async () => '<!doctype html><html><body>viewer</body></html>'),
      whaleUiApi: vi.fn(async () => ({ status: 200, body: {} })),
      whaleUiBundle: vi.fn(async () => ''),
      openExternal: vi.fn(async () => true),
    },
  })
}

function attachFrameBridge(iframe: HTMLIFrameElement): {
  posted: Array<Record<string, unknown>>
  emit: (payload: Record<string, unknown>) => void
} {
  const posted: Array<Record<string, unknown>> = []
  const fakeWindow = {
    postMessage: (message: Record<string, unknown>) => {
      posted.push(message)
    },
  }
  Object.defineProperty(iframe, 'contentWindow', {
    configurable: true,
    value: fakeWindow,
  })
  return {
    posted,
    emit(payload: Record<string, unknown>) {
      window.dispatchEvent(new MessageEvent('message', {
        source: fakeWindow as unknown as MessageEventSource,
        data: { channel: 'whale-ui', version: 2, ...payload },
      }))
    },
  }
}

afterEach(() => {
  cleanup()
  localStorage.clear()
  Reflect.deleteProperty(window, 'shell')
})

describe('Whale UI Pin to panel', () => {
  it('preserves viewer state across Pin to panel using shared instanceId', async () => {
    installMockShell()
    const instanceId = 's1:sim:0'
    saveWhaleUiState(instanceId, { rps: 250, burst: 40 })

    const pinToPanel = vi.fn()
    const onClose = vi.fn()

    const inlineView = render(
      <WhaleUiFrame
        instanceId={instanceId}
        program="root = Text('sim')"
        streaming={false}
        whaleUi={{
          identity: 's1:sim',
          theme: null,
          locale: 'en',
          send: vi.fn(async () => ({ ok: true as const })),
          readState: readWhaleUiState,
          saveState: saveWhaleUiState,
          pinToPanel,
        }}
        t={t}
      />,
    )

    fireEvent.click(inlineView.getByRole('button', { name: 'Pin to sidebar' }))
    expect(pinToPanel).toHaveBeenCalledWith({
      instanceId,
      title: 'Whale UI',
      code: "root = Text('sim')",
    })
    inlineView.unmount()

    // Render pinned WhaleUiSurfaceView with the same instanceId and verify state is restored on ready.
    const neverHook = (() => { throw new Error('unexpected hook read') }) as never
    const surfaceView = render(
      <WhaleUiSurfaceView
        {...allowAllAccess}
        {...responsiveHooks()}
        {...themeHooks()}
        sessionId={'s1' as SessionId}
        instanceId={instanceId}
        title="Rate Limit Simulator"
        code="root = Text('sim')"
        active
        onClose={onClose}
        useWhaleUiTheme={selector => selector(null)}
        useWhaleUiLocale={selector => selector('en')}
        useSession={neverHook}
        useSessions={(() => undefined) as never}
        useWorkspaces={neverHook}
        useProjection={neverHook}
        useConversation={neverHook}
        useSessionStatus={neverHook}
        useSessionRetainInfo={neverHook}
        useInput={neverHook}
        inputActions={undefined}
        useContextMenu={contextMenuHook()}
        usePanelInfo={((selector: (s: unknown) => unknown) => selector({ activePanelId: null })) as never}
        useResource={(() => ({ status: 'none' as const, value: undefined, failure: undefined })) as never}
        sendWhaleUiAction={vi.fn(async () => ({ ok: true as const }))}
        readWhaleUiState={readWhaleUiState}
        saveWhaleUiState={saveWhaleUiState}
        t={t}
      />,
    )

    const iframe = await waitFor(() => {
      const el = surfaceView.container.querySelector('iframe')
      expect(el).not.toBeNull()
      return el as HTMLIFrameElement
    })
    const bridge = attachFrameBridge(iframe)
    act(() => { bridge.emit({ instanceId, type: 'ready' }) })

    const renderMsg = bridge.posted.find(m => m.type === 'render')
    expect(renderMsg?.language).toBe('whale-ui')
    expect(renderMsg?.state).toEqual({ rps: 250, burst: 40 })
  })

  it('plumbs openWhaleUiFile into pinned WhaleUiSurfaceView frames', async () => {
    installMockShell()
    const instanceId = 's1:pinned:0'
    const openWhaleUiFile = vi.fn(async (_path: string, _line?: number) => ({ ok: true as const }))
    const neverHook = (() => { throw new Error('unexpected hook read') }) as never
    const surfaceView = render(
      <WhaleUiSurfaceView
        {...allowAllAccess}
        {...responsiveHooks()}
        {...themeHooks()}
        sessionId={'s1' as SessionId}
        instanceId={instanceId}
        title="Pinned Card"
        code="root = Text('sim')"
        active
        onClose={vi.fn()}
        useWhaleUiTheme={selector => selector(null)}
        useWhaleUiLocale={selector => selector('en')}
        useSession={neverHook}
        useSessions={(() => undefined) as never}
        useWorkspaces={neverHook}
        useProjection={neverHook}
        useConversation={neverHook}
        useSessionStatus={neverHook}
        useSessionRetainInfo={neverHook}
        useInput={neverHook}
        inputActions={undefined}
        useContextMenu={contextMenuHook()}
        usePanelInfo={((selector: (s: unknown) => unknown) => selector({ activePanelId: null })) as never}
        useResource={(() => ({ status: 'none' as const, value: undefined, failure: undefined })) as never}
        sendWhaleUiAction={vi.fn(async () => ({ ok: true as const }))}
        readWhaleUiState={readWhaleUiState}
        saveWhaleUiState={saveWhaleUiState}
        openWhaleUiFile={openWhaleUiFile}
        t={t}
      />,
    )

    const iframe = await waitFor(() => {
      const el = surfaceView.container.querySelector('iframe')
      expect(el).not.toBeNull()
      return el as HTMLIFrameElement
    })
    const bridge = attachFrameBridge(iframe)
    act(() => { bridge.emit({ instanceId, type: 'ready' }) })
    expect(bridge.posted.find(m => m.type === 'render')?.capabilities).toMatchObject({
      actions: expect.arrayContaining(['open-file']),
    })

    act(() => {
      bridge.emit({ instanceId, type: 'action', action: 'open-file', requestId: 'surface-open', path: 'src/index.ts', line: 7 })
    })
    await waitFor(() => { expect(openWhaleUiFile).toHaveBeenCalledWith('src/index.ts', 7) })
  })
})
