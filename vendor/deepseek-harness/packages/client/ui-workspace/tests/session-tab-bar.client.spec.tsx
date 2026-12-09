// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { allowAllAccess, contextMenuHook } from '@deepseek-ai/dsh-client-test-runtime'
import type { GlobalStandardProps } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionListState, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { WorkspaceId, WorkspaceSnapshot } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { zh } from '../src/client/locales.ts'
import { SessionTabBar } from '../src/client/SessionTabBar.tsx'

const sid = (id: string) => id as SessionId
const useResource = (() => ({ status: 'none' as const, value: undefined, failure: undefined })) as GlobalStandardProps['useResource']

function makeSession(id: string, title: string, active = false, blank = false): SessionSummary {
  return {
    id: sid(id),
    displayTitle: title,
    running: false,
    blank,
    updatedAt: 1,
    retainedBy: active ? { mainView: 1 } : {},
  }
}

function makeHarness(initialSessions: readonly SessionSummary[]) {
  const openSession = vi.fn()
  const startSession = vi.fn()
  const focusConversation = vi.fn()

  const buildList = (items: readonly SessionSummary[]): SessionListState => ({
    ids: items.map(s => s.id),
    byId: Object.fromEntries(items.map(s => [s.id, s])),
    phase: 'ready',
    projectionsBySession: {},
  })

  let listState = buildList(initialSessions)
  const wsState: WorkspaceSnapshot = {
    items: [{
      workspaceId: 'ws-1' as WorkspaceId,
      path: 'C:/repo/Whale Isle',
      title: 'Whale Isle',
      sessionIds: initialSessions.map(s => s.id),
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }],
    archivedSessionIds: [],
    pinnedSessionIds: [],
    state: 'idle',
    phase: 'ready',
    error: null,
  }

  const element = (activePanelId: string | null = null) => (
    <SessionTabBar
      useSessions={sel => sel(listState)}
      useWorkspaces={sel => sel(wsState)}
      useSessionStatus={sel => sel(new Map())}
      usePanelInfo={sel => sel({ activePanelId } as never)}
      useSessionRetainInfo={() => undefined}
      useResource={useResource}
      useContextMenu={contextMenuHook()}
      {...allowAllAccess}
      openSession={openSession}
      startSession={startSession}
      focusConversation={focusConversation}
      t={key => (zh as Record<string, string>)[key] ?? key}
    />
  )

  const utils = render(element())
  const updateSessions = (items: readonly SessionSummary[], activePanelId: string | null = null) => {
    listState = buildList(items)
    utils.rerender(element(activePanelId))
  }
  const tabIds = () => Array.from(document.querySelectorAll<HTMLElement>('[data-dsh-session-tab]'))
    .map(el => el.getAttribute('data-dsh-session-tab'))

  return { ...utils, openSession, startSession, focusConversation, updateSessions, tabIds }
}

describe('SessionTabBar', () => {
  beforeEach(() => {
    window.localStorage.clear()
  })

  afterEach(() => {
    cleanup()
    window.localStorage.clear()
  })

  it('allows closing a single tab into an empty draft bar and restores the same session when reopened', async () => {
    const h = makeHarness([
      makeSession('s1', '闲聊确认能力', true),
      makeSession('s2', '生成三位数验证码请求', false),
    ])

    expect(h.tabIds()).toEqual(['s1'])
    const closeS1 = document.querySelector<HTMLButtonElement>('[data-dsh-session-tab-close="s1"]')
    expect(closeS1).not.toBeNull()
    expect(document.querySelector('[data-dsh-session-tab-new]')).not.toBeNull()

    // Closing the sole tab empties the top bar (no tabs, no '+') and starts a blank draft session.
    fireEvent.click(closeS1!)
    expect(h.tabIds()).toEqual([])
    expect(document.querySelector('[data-dsh-session-tab-new]')).toBeNull()
    expect(document.querySelector('[data-dsh-session-tabs]')?.getAttribute('data-empty')).toBe('true')
    await Promise.resolve()
    expect(h.startSession).toHaveBeenCalledOnce()

    // Landing on the newly created blank draft keeps the top bar empty.
    h.updateSessions([
      makeSession('s1', '闲聊确认能力', false),
      makeSession('s2', '生成三位数验证码请求', false),
      makeSession('draft-1', '', true, true),
    ])
    expect(h.tabIds()).toEqual([])
    expect(document.querySelector('[data-dsh-session-tab-new]')).toBeNull()

    // Immediately reopening the just-closed s1 from the sidebar restores [s1] in the top bar.
    h.updateSessions([
      makeSession('s1', '闲聊确认能力', true),
      makeSession('s2', '生成三位数验证码请求', false),
      makeSession('draft-1', '', false, true),
    ])
    expect(h.tabIds()).toEqual(['s1'])
    expect(document.querySelector('[data-dsh-session-tab-new]')).not.toBeNull()
  })

  it('replaces the active tab in place when switching sessions from the sidebar', () => {
    const h = makeHarness([
      makeSession('s1', '闲聊确认能力', true),
      makeSession('s2', '生成三位数验证码请求', false),
    ])
    expect(h.tabIds()).toEqual(['s1'])

    // Switching to an unopened session s2 from the sidebar replaces s1 in place instead of growing the strip.
    h.updateSessions([
      makeSession('s1', '闲聊确认能力', false),
      makeSession('s2', '生成三位数验证码请求', true),
    ])
    expect(h.tabIds()).toEqual(['s2'])
    expect(screen.getAllByRole('tab')).toHaveLength(1)
  })

  it('spawns new tabs only via "+" or drag-drop and falls back to an adjacent tab when closing active tab', async () => {
    const h = makeHarness([
      makeSession('s1', '闲聊确认能力', true),
      makeSession('s2', '生成三位数验证码请求', false),
      makeSession('s3', '审查样式回归', false),
    ])
    expect(h.tabIds()).toEqual(['s1'])

    // Clicking '+' starts a new session and appends it as a second tab once activated.
    fireEvent.click(screen.getByRole('button', { name: zh['session.new.label'] }))
    expect(h.startSession).toHaveBeenCalledOnce()
    h.updateSessions([
      makeSession('s1', '闲聊确认能力', false),
      makeSession('s2', '生成三位数验证码请求', true),
      makeSession('s3', '审查样式回归', false),
    ])
    expect(h.tabIds()).toEqual(['s1', 's2'])

    // Dragging sidebar session s3 onto the tab strip appends it as a third tab and opens it.
    const strip = document.querySelector<HTMLElement>('[data-dsh-session-tabs]')!
    const dataTransfer = {
      types: ['application/x-dsh-session'],
      dropEffect: 'none',
      getData: (type: string) => (type === 'application/x-dsh-session' ? 's3' : ''),
    }
    fireEvent.dragOver(strip, { dataTransfer })
    fireEvent.drop(strip, { dataTransfer })
    expect(h.openSession).toHaveBeenCalledWith(sid('s3'))
    h.updateSessions([
      makeSession('s1', '闲聊确认能力', false),
      makeSession('s2', '生成三位数验证码请求', false),
      makeSession('s3', '审查样式回归', true),
    ])
    expect(h.tabIds()).toEqual(['s1', 's2', 's3'])

    // Clicking an existing tab activates it without duplicating.
    fireEvent.click(screen.getByRole('tab', { name: /闲聊确认能力/ }))
    expect(h.openSession).toHaveBeenCalledWith(sid('s1'))
    expect(h.tabIds()).toEqual(['s1', 's2', 's3'])

    // Closing the active tab s3 removes it and falls back to adjacent tab s2.
    h.openSession.mockClear()
    const closeS3 = document.querySelector<HTMLButtonElement>('[data-dsh-session-tab-close="s3"]')!
    fireEvent.click(closeS3)
    expect(h.tabIds()).toEqual(['s1', 's2'])
    await Promise.resolve()
    expect(h.openSession).toHaveBeenCalledWith(sid('s2'))
  })

  it('shows the tab overflow menu trigger when the tab strip overflows and lets users jump to any open tab', () => {
    const h = makeHarness([
      makeSession('s1', '会话一', true),
      makeSession('s2', '会话二', false),
    ])
    fireEvent.click(screen.getByRole('button', { name: zh['session.new.label'] }))
    h.updateSessions([
      makeSession('s1', '会话一', false),
      makeSession('s2', '会话二', true),
    ])

    const strip = document.querySelector<HTMLElement>('[data-dsh-session-tabs] > [role="tablist"]')!
    expect(strip).not.toBeNull()
    expect(document.querySelector('[data-dsh-session-tabs-overflow]')).toBeNull()

    Object.defineProperty(strip, 'clientWidth', { configurable: true, value: 180 })
    Object.defineProperty(strip, 'scrollWidth', { configurable: true, value: 360 })
    fireEvent(window, new Event('resize'))

    const overflowBtn = document.querySelector<HTMLButtonElement>('[data-dsh-session-tabs-overflow]')
    expect(overflowBtn).not.toBeNull()
    fireEvent.click(overflowBtn!)

    const menuItems = screen.getAllByRole('menuitem')
    expect(menuItems.map(el => el.textContent?.trim())).toEqual(['会话一', '会话二'])
    fireEvent.click(menuItems[0]!)
    expect(h.openSession).toHaveBeenCalledWith(sid('s1'))
  })
})
