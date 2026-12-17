// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { allowAllAccess, contextMenuHook, responsiveHooks, themeHooks } from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { createSurfacesStore } from '../src/client/stores.ts'
import { readBucket, writeSession } from '../src/client/persist.ts'
import { en } from '../src/client/locales.ts'
import { SurfacesRoot, type SurfacesRootProps } from '../src/client/SurfacesRoot.tsx'
import { surfaceTitle } from '../src/client/SurfaceTabs.tsx'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'

const t: SurfacesRootProps['t'] = key => (en as Record<string, string>)[key] ?? key
const SESSION_ID = 's1' as SessionId
const neverHook = (() => { throw new Error('unexpected hook read') }) as never
const panelInfoStub = ((selector: (s: unknown) => unknown) => selector({ activePanelId: null })) as never
const resourceStub = (() => ({ status: 'none' as const, value: undefined, failure: undefined })) as never
const STANDARD_PROPS = {
  SessionProvider: ({ children }: { children: React.ReactNode }) => children,
  ...allowAllAccess,
  ...responsiveHooks(),
  ...themeHooks(),
  useContextMenu: contextMenuHook(),
  usePanelInfo: panelInfoStub,
  useResource: resourceStub,
  useSession: neverHook,
  useWorkspaces: neverHook,
  useProjection: neverHook,
  useConversation: neverHook,
  useSessionStatus: neverHook,
  useSessionRetainInfo: neverHook,
  useInput: neverHook,
  inputActions: undefined,
}

afterEach(() => {
  cleanup()
  localStorage.clear()
})

describe('surfaces.whale-ui', () => {
  it('opens and updates whale-ui tabs in the surfaces store', () => {
    const { store, actions } = createSurfacesStore().create()
    actions.openWhaleUi('s1', {
      instanceId: 's1:node1:0',
      title: 'Rate Limit Simulator',
      code: 'root = Stack([])',
    })
    let bucket = store.getSnapshot().bySession.s1
    expect(bucket?.activeId).toBe('whale-ui:s1:node1:0')
    expect(bucket?.surfaces).toEqual([
      {
        id: 'whale-ui:s1:node1:0',
        kind: 'whale-ui',
        instanceId: 's1:node1:0',
        title: 'Rate Limit Simulator',
        code: 'root = Stack([])',
      },
    ])

    actions.openWhaleUi('s1', {
      instanceId: 's1:node1:0',
      title: 'Rate Limit Simulator v2',
      code: 'root = Stack(["v2"])',
    })
    bucket = store.getSnapshot().bySession.s1
    expect(bucket?.surfaces).toHaveLength(1)
    expect(bucket?.surfaces[0]).toMatchObject({
      kind: 'whale-ui',
      title: 'Rate Limit Simulator v2',
      code: 'root = Stack(["v2"])',
    })
  })

  it('persists and sanitizes whale-ui tabs while dropping malformed rows', () => {
    writeSession('s1', {
      activeId: 'whale-ui:inst-1',
      surfaces: [
        {
          id: 'whale-ui:inst-1',
          kind: 'whale-ui',
          instanceId: 'inst-1',
          title: 'Simulator',
          code: 'root = Text("hi")',
        },
      ],
    })
    const restored = readBucket(localStorage.getItem('dsh-surfaces:v1:s1'))
    expect(restored).toEqual({
      activeId: 'whale-ui:inst-1',
      surfaces: [
        {
          id: 'whale-ui:inst-1',
          kind: 'whale-ui',
          instanceId: 'inst-1',
          title: 'Simulator',
          code: 'root = Text("hi")',
        },
      ],
    })

    const malformed = readBucket(JSON.stringify({
      activeId: 'whale-ui:bad',
      surfaces: [{ id: 'whale-ui:bad', kind: 'whale-ui', instanceId: '', code: 123 }],
    }))
    expect(malformed).toBeUndefined()
  })

  it('formats whale-ui tab titles with fallback locale copy', () => {
    expect(surfaceTitle({
      id: 'whale-ui:1',
      kind: 'whale-ui',
      instanceId: '1',
      title: 'Latency Chart',
      code: 'x',
    }, t)).toBe('Latency Chart')

    expect(surfaceTitle({
      id: 'whale-ui:2',
      kind: 'whale-ui',
      instanceId: '2',
      title: '   ',
      code: 'x',
    }, t)).toBe('Interactive view')
  })

  it('renders surfaces.whale-ui and surfaces.file from dshd-open-surface events', () => {
    const { store, actions } = createSurfacesStore().create()
    const sessions = createSnapshotStore({ byId: {} as Record<string, never>, order: [] as string[] })
    const openSurfaces = vi.fn()
    const renderSlot = vi.fn((slot: string, owner: Record<string, unknown>) => {
      if (slot === 'surfaces.whale-ui') {
        return (
          <div data-testid="whale-slot">
            <span>{String(owner.title)}</span>
            <button type="button" onClick={owner.onClose as () => void}>popout-close</button>
          </div>
        )
      }
      if (slot === 'surfaces.file') {
        return (
          <div data-testid="file-slot">
            {`${String(owner.relativePath)}:${String(owner.revealLine ?? '')}`}
          </div>
        )
      }
      return <div data-testid={`slot-${slot}`} />
    })

    const view = render(
      <SurfacesRoot
        {...STANDARD_PROPS}
        sessionId={SESSION_ID}
        useStore={selector => selector(store.getSnapshot())}
        actions={actions}
        useSessions={selector => selector(sessions.getSnapshot() as never)}
        renderSlot={renderSlot as never}
        openSurfaces={openSurfaces}
        previewAvailable
        gitStatus={async () => null}
        openOfficeDocument={() => false}
        t={t}
      />,
    )

    act(() => {
      window.dispatchEvent(new CustomEvent('dshd-open-surface', {
        detail: {
          kind: 'whale-ui',
          sessionId: 's1',
          instanceId: 'inst-42',
          title: 'Rate Limit Simulator',
          code: 'root = Text("ok")',
        },
      }))
    })
    view.rerender(
      <SurfacesRoot
        {...STANDARD_PROPS}
        sessionId={SESSION_ID}
        useStore={selector => selector(store.getSnapshot())}
        actions={actions}
        useSessions={selector => selector(sessions.getSnapshot() as never)}
        renderSlot={renderSlot as never}
        openSurfaces={openSurfaces}
        previewAvailable
        gitStatus={async () => null}
        openOfficeDocument={() => false}
        t={t}
      />,
    )

    expect(openSurfaces).toHaveBeenCalledTimes(1)
    expect(view.getByTestId('whale-slot').textContent).toContain('Rate Limit Simulator')

    act(() => {
      window.dispatchEvent(new CustomEvent('dshd-open-surface', {
        detail: {
          kind: 'file',
          sessionId: 's1',
          relativePath: 'src/limiter.ts',
          revealLine: 42,
        },
      }))
    })
    view.rerender(
      <SurfacesRoot
        {...STANDARD_PROPS}
        sessionId={SESSION_ID}
        useStore={selector => selector(store.getSnapshot())}
        actions={actions}
        useSessions={selector => selector(sessions.getSnapshot() as never)}
        renderSlot={renderSlot as never}
        openSurfaces={openSurfaces}
        previewAvailable
        gitStatus={async () => null}
        openOfficeDocument={() => false}
        t={t}
      />,
    )

    expect(view.getByTestId('file-slot').textContent).toBe('src/limiter.ts:42')

    // Closing from whale-ui occupant onClose removes the tab cleanly.
    fireEvent.click(view.getByText('popout-close'))
    expect(store.getSnapshot().bySession.s1?.surfaces.some(s => s.kind === 'whale-ui')).toBe(false)
  })
})
