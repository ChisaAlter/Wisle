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

function makeSession(id: string, title: string, active = false): SessionSummary {
  return {
    id: sid(id),
    displayTitle: title,
    running: false,
    blank: false,
    updatedAt: 1,
    retainedBy: active ? { mainView: 1 } : {},
  }
}

describe('SessionTabBar', () => {
  beforeEach(() => {
    window.localStorage.clear()
  })

  afterEach(() => {
    cleanup()
    window.localStorage.clear()
  })

  it('tracks active session tabs, switches, creates, and closes adjacent tabs', () => {
    const openSession = vi.fn()
    const startSession = vi.fn()
    const focusConversation = vi.fn()

    let listState: SessionListState = {
      ids: [sid('s1'), sid('s2')],
      byId: {
        [sid('s1')]: makeSession('s1', '闲聊确认能力', true),
        [sid('s2')]: makeSession('s2', '生成三位数验证码请求', false),
      },
      phase: 'ready',
      projectionsBySession: {},
    }
    const wsState: WorkspaceSnapshot = {
      items: [{
        workspaceId: 'ws-1' as WorkspaceId,
        path: 'C:/repo/Whale Isle',
        title: 'Whale Isle',
        sessionIds: [sid('s1'), sid('s2')],
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      }],
      archivedSessionIds: [],
      pinnedSessionIds: [],
      state: 'idle',
      phase: 'ready',
      error: null,
    }

    const renderBar = (activePanelId: string | null = null) => (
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

    const { rerender } = render(renderBar())
    expect(screen.getByRole('tab', { name: /闲聊确认能力/ })).toBeTruthy()
    // Single tab hides close button.
    expect(document.querySelector('[data-dsh-session-tab-close="s1"]')).toBeNull()

    // Simulate switching to s2 in sidebar -> second tab appears.
    listState = {
      ...listState,
      byId: {
        [sid('s1')]: makeSession('s1', '闲聊确认能力', false),
        [sid('s2')]: makeSession('s2', '生成三位数验证码请求', true),
      },
    }
    rerender(renderBar())
    expect(screen.getAllByRole('tab')).toHaveLength(2)

    // Clicking tab s1 opens s1.
    fireEvent.click(screen.getByRole('tab', { name: /闲聊确认能力/ }))
    expect(openSession).toHaveBeenCalledWith(sid('s1'))

    // Clicking '+' starts a new session.
    fireEvent.click(screen.getByRole('button', { name: zh['session.new.label'] }))
    expect(startSession).toHaveBeenCalledOnce()

    // Closing active tab s2 removes it and falls back to s1.
    const closeS2 = document.querySelector('[data-dsh-session-tab-close="s2"]') as HTMLButtonElement
    expect(closeS2).toBeTruthy()
    fireEvent.click(closeS2)
    expect(screen.getAllByRole('tab')).toHaveLength(1)
  })
})
