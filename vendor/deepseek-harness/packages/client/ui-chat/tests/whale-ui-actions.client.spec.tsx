// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { allowAllAccess, contextMenuHook, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { en } from '../src/client/locale.ts'
import { OpenUiFrame } from '../src/client/chat/OpenUiFrame.tsx'
import { WhaleUiSurfaceView } from '../src/client/chat/WhaleUiSurfaceView.tsx'
import {
  readOpenUiState,
  saveOpenUiState,
  validateWorkspaceSavePath,
  type AssistantOpenUi,
} from '../src/client/chat/openui.ts'

const t = makeTranslate(en)

function installMockShell(): void {
  Object.defineProperty(window, 'shell', {
    configurable: true,
    value: {
      openuiViewer: vi.fn(async () => '<!doctype html><html><body>viewer</body></html>'),
      openuiApi: vi.fn(async () => ({ status: 200, body: {} })),
      openuiBundle: vi.fn(async () => ''),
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

describe('Whale UI workspace actions and Pin/Pop out', () => {
  it('validates workspace save paths and rejects escapes or .git targets', () => {
    expect(validateWorkspaceSavePath('src/config/rate-limit.json')).toBe('src/config/rate-limit.json')
    expect(validateWorkspaceSavePath('src\\config\\rate-limit.json')).toBe('src/config/rate-limit.json')
    expect(validateWorkspaceSavePath('../outside.txt')).toBeNull()
    expect(validateWorkspaceSavePath('a/../../outside.txt')).toBeNull()
    expect(validateWorkspaceSavePath('/etc/passwd')).toBeNull()
    expect(validateWorkspaceSavePath('C:\\Windows\\win.ini')).toBeNull()
    expect(validateWorkspaceSavePath('.git/config')).toBeNull()
    expect(validateWorkspaceSavePath('nested/.GIT/hooks/pre-commit')).toBeNull()
    expect(validateWorkspaceSavePath('   ')).toBeNull()
  })

  it('handles open-file (with revealLine) and open-diff host actions while keeping strict sandbox', async () => {
    installMockShell()
    const openFile = vi.fn(async () => ({ ok: true as const }))
    const openDiff = vi.fn(async () => ({ ok: true as const }))
    const openUi: AssistantOpenUi = {
      identity: 's1:node1',
      theme: null,
      locale: 'en',
      send: vi.fn(async () => ({ ok: true as const })),
      readState: readOpenUiState,
      saveState: saveOpenUiState,
      openFile,
      openDiff,
    }

    const view = render(
      <OpenUiFrame
        instanceId="s1:node1:0"
        program="root = Text('ok')"
        streaming={false}
        openUi={openUi}
        t={t}
      />,
    )

    const iframe = await waitFor(() => {
      const el = view.container.querySelector('iframe')
      expect(el).not.toBeNull()
      return el as HTMLIFrameElement
    })
    expect(iframe.getAttribute('sandbox')).toBe('allow-scripts')

    const bridge = attachFrameBridge(iframe)
    act(() => { bridge.emit({ instanceId: 's1:node1:0', type: 'ready' }) })
    act(() => {
      bridge.emit({
        instanceId: 's1:node1:0',
        type: 'action',
        requestId: 'req-file',
        action: 'open-file',
        path: 'src/limiter.ts',
        revealLine: 42,
      })
    })

    await waitFor(() => {
      expect(openFile).toHaveBeenCalledWith('src/limiter.ts', { line: 42 })
      expect(bridge.posted.some(m => m.type === 'action-response' && m.requestId === 'req-file')).toBe(true)
    })

    act(() => {
      bridge.emit({
        instanceId: 's1:node1:0',
        type: 'action',
        requestId: 'req-diff',
        action: 'open-diff',
        path: 'src/limiter.ts',
      })
    })

    await waitFor(() => {
      expect(openDiff).toHaveBeenCalledWith('src/limiter.ts')
      expect(bridge.posted.some(m => m.type === 'action-response' && m.requestId === 'req-diff')).toBe(true)
    })
  })

  it('requires interactive path confirmation before save-file writes and rejects .git or escape paths', async () => {
    installMockShell()
    const saveFile = vi.fn(async () => ({ ok: true as const }))
    const openUi: AssistantOpenUi = {
      identity: 's1:node2',
      theme: null,
      locale: 'en',
      send: vi.fn(async () => ({ ok: true as const })),
      readState: readOpenUiState,
      saveState: saveOpenUiState,
      saveFile,
    }

    const view = render(
      <OpenUiFrame
        instanceId="s1:node2:0"
        program="root = Text('ok')"
        streaming={false}
        openUi={openUi}
        t={t}
      />,
    )

    const iframe = await waitFor(() => {
      const el = view.container.querySelector('iframe')
      expect(el).not.toBeNull()
      return el as HTMLIFrameElement
    })
    const bridge = attachFrameBridge(iframe)
    act(() => { bridge.emit({ instanceId: 's1:node2:0', type: 'ready' }) })

    // Disallowed .git path is rejected immediately without showing confirmation or writing.
    act(() => {
      bridge.emit({
        instanceId: 's1:node2:0',
        type: 'action',
        requestId: 'req-bad',
        action: 'save-file',
        path: '.git/config',
        content: 'bad',
      })
    })
    await waitFor(() => {
      const resp = bridge.posted.find(m => m.type === 'action-response' && m.requestId === 'req-bad')
      expect(resp).toBeDefined()
      expect((resp?.result as { ok: boolean }).ok).toBe(false)
    })
    expect(saveFile).not.toHaveBeenCalled()

    // Valid path opens inline confirmation bar without writing yet.
    act(() => {
      bridge.emit({
        instanceId: 's1:node2:0',
        type: 'action',
        requestId: 'req-save',
        action: 'save-file',
        path: 'src/config/rate-limit.json',
        content: '{"rps":120}',
      })
    })
    const input = await waitFor(() => {
      const region = view.container.querySelector('[data-whale-ui-save-confirm]')
      expect(region).not.toBeNull()
      return region?.querySelector('input') as HTMLInputElement
    })
    expect(input.value).toBe('src/config/rate-limit.json')
    expect(saveFile).not.toHaveBeenCalled()

    // User edits path and confirms Save.
    fireEvent.change(input, { target: { value: 'src/config/custom.json' } })
    fireEvent.click(view.getByRole('button', { name: 'Save' }))

    await waitFor(() => {
      expect(saveFile).toHaveBeenCalledWith('src/config/custom.json', '{"rps":120}')
      const resp = bridge.posted.find(m => m.type === 'action-response' && m.requestId === 'req-save')
      expect(resp?.result).toEqual({ ok: true })
    })
  })

  it('preserves viewer state across Pin to panel and Pop out using shared instanceId', async () => {
    installMockShell()
    const instanceId = 's1:sim:0'
    saveOpenUiState(instanceId, { rps: 250, burst: 40 })

    const pinToPanel = vi.fn()
    const popOut = vi.fn()
    const onClose = vi.fn()

    const inlineView = render(
      <OpenUiFrame
        instanceId={instanceId}
        program="root = Text('sim')"
        streaming={false}
        openUi={{
          identity: 's1:sim',
          theme: null,
          locale: 'en',
          send: vi.fn(async () => ({ ok: true as const })),
          readState: readOpenUiState,
          saveState: saveOpenUiState,
          pinToPanel,
          popOut,
        }}
        t={t}
      />,
    )

    fireEvent.click(inlineView.getByRole('button', { name: 'Pin to panel' }))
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
        sessionId={'s1' as SessionId}
        instanceId={instanceId}
        title="Rate Limit Simulator"
        code="root = Text('sim')"
        active
        onClose={onClose}
        useOpenUiTheme={selector => selector(null)}
        useOpenUiLocale={selector => selector('en')}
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
        sendOpenUiAction={vi.fn(async () => ({ ok: true as const }))}
        readOpenUiState={readOpenUiState}
        saveOpenUiState={saveOpenUiState}
        popOutWhaleUi={popOut}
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
    expect(renderMsg?.state).toEqual({ rps: 250, burst: 40 })

    fireEvent.click(surfaceView.getByRole('button', { name: 'Pop out' }))
    expect(popOut).toHaveBeenCalledWith({
      instanceId,
      title: 'Whale UI',
      code: "root = Text('sim')",
    })
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})
