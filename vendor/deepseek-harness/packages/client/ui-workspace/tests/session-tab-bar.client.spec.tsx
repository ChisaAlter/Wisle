// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { allowAllAccess, contextMenuHook, responsiveHooks, themeHooks } from '@deepseek-ai/dsh-client-test-runtime'
import type { GlobalStandardProps } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionListState, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { WorkspaceId, WorkspaceSnapshot } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { zh } from '../src/client/locales.ts'
import { SessionTabBar } from '../src/client/SessionTabBar.tsx'

const sid = (id: string) => id as SessionId
const useResource = (() => ({ status: 'none' as const, value: undefined, failure: undefined })) as GlobalStandardProps['useResource']

function makeSession(
  id: string,
  title: string,
  active = false,
  blank = false,
  extra?: Partial<SessionSummary>,
): SessionSummary {
  return {
    id: sid(id),
    displayTitle: title,
    running: false,
    blank,
    updatedAt: 1,
    retainedBy: active ? { mainView: 1 } : {},
    ...extra,
  }
}

function makeHarness(
  initialSessions: readonly SessionSummary[],
  renderLeadingSlot?: (sessionId: SessionId) => ReactNode,
  phase: SessionListState['phase'] = 'ready',
) {
  const openSession = vi.fn()
  const startSession = vi.fn()
  const focusConversation = vi.fn()

  const buildList = (items: readonly SessionSummary[]): SessionListState => ({
    ids: items.map(s => s.id),
    byId: Object.fromEntries(items.map(s => [s.id, s])),
    phase,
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

  const renderSlot = renderLeadingSlot
    ? ((name: string, owner: { sessionId?: SessionId }) => (
        name === 'shell.titlebar.tabs.leading' && owner.sessionId !== undefined
          ? <span data-slot="shell.titlebar.tabs.leading">{renderLeadingSlot(owner.sessionId)}</span>
          : null
      )) as never
    : undefined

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
      {...responsiveHooks()}
      {...themeHooks()}
      {...renderSlot === undefined ? {} : { renderSlot }}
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
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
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

    const tab = screen.getByRole('tab')
    // Switching to an unopened session s2 from the sidebar replaces s1 in place instead of growing the strip.
    h.updateSessions([
      makeSession('s1', '闲聊确认能力', false),
      makeSession('s2', '生成三位数验证码请求', true),
    ])
    expect(h.tabIds()).toEqual(['s2'])
    expect(screen.getAllByRole('tab')).toHaveLength(1)
    expect(screen.getByRole('tab')).toBe(tab)
  })

  it('waits for layout before reading overflow or FLIP positions when replacing the active tab', () => {
    let report: () => void = () => { throw new Error('missing size observer') }
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: () => void) { report = callback }
      observe() {}
      disconnect() {}
    })
    const h = makeHarness([makeSession('s1', 'one', true), makeSession('s2', 'two')])
    const strip = document.querySelector<HTMLElement>('[data-dsh-session-tabs] > [role="tablist"]')!
    const scrollWidth = vi.spyOn(strip, 'scrollWidth', 'get')
    const offsetWidth = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get')
    h.updateSessions([makeSession('s1', 'one'), makeSession('s2', 'two', true)])
    expect(scrollWidth).not.toHaveBeenCalled()
    expect(offsetWidth).not.toHaveBeenCalled()
    report()
    expect(scrollWidth).toHaveBeenCalledOnce()
    expect(offsetWidth).toHaveBeenCalledOnce()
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
    let resize: () => void = () => { throw new Error('missing size observer') }
    vi.stubGlobal('ResizeObserver', class {
      constructor(private readonly report: () => void) {}
      observe(element: HTMLElement) { if (element.getAttribute('role') === 'tablist') resize = this.report }
      disconnect() {}
    })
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
    const active = strip.querySelector<HTMLElement>('[data-dsh-session-tab="s2"]')!
    Object.defineProperty(active, 'offsetLeft', { configurable: true, value: 180 })
    Object.defineProperty(active, 'offsetWidth', { configurable: true, value: 180 })
    act(() => { resize() })
    expect(strip.scrollLeft).toBe(180)

    const overflowBtn = document.querySelector<HTMLButtonElement>('[data-dsh-session-tabs-overflow]')
    expect(overflowBtn).not.toBeNull()
    fireEvent.click(overflowBtn!)

    const menuItems = screen.getAllByRole('menuitem')
    expect(menuItems.map(el => el.textContent?.trim())).toEqual(['会话一', '会话二'])
    fireEvent.click(menuItems[0]!)
    expect(h.openSession).toHaveBeenCalledWith(sid('s1'))
  })

  it('supports roving tabIndex and ArrowLeft/ArrowRight/Home/End navigation with wrap-around', () => {
    window.localStorage.setItem('dsh.desktop.sessionTabs.v1', JSON.stringify(['s1', 's2', 's3']))
    const h = makeHarness([
      makeSession('s1', '会话一', true),
      makeSession('s2', '会话二', false),
      makeSession('s3', '会话三', false),
    ])
    expect(h.tabIds()).toEqual(['s1', 's2', 's3'])

    const tab1 = document.querySelector<HTMLDivElement>('[data-dsh-session-tab="s1"]')!
    const tab2 = document.querySelector<HTMLDivElement>('[data-dsh-session-tab="s2"]')!
    const tab3 = document.querySelector<HTMLDivElement>('[data-dsh-session-tab="s3"]')!
    const close1 = document.querySelector<HTMLButtonElement>('[data-dsh-session-tab-close="s1"]')!
    const close2 = document.querySelector<HTMLButtonElement>('[data-dsh-session-tab-close="s2"]')!
    const close3 = document.querySelector<HTMLButtonElement>('[data-dsh-session-tab-close="s3"]')!

    // Only the active tab and its close button start in the sequential Tab order.
    expect(tab1.tabIndex).toBe(0)
    expect(tab2.tabIndex).toBe(-1)
    expect(tab3.tabIndex).toBe(-1)
    expect(close1.tabIndex).toBe(0)
    expect(close2.tabIndex).toBe(-1)
    expect(close3.tabIndex).toBe(-1)

    tab1.focus()
    expect(document.activeElement).toBe(tab1)

    fireEvent.keyDown(tab1, { key: 'ArrowRight' })
    expect(document.activeElement).toBe(tab2)
    expect(tab2.tabIndex).toBe(0)
    expect(close2.tabIndex).toBe(0)
    expect(tab1.tabIndex).toBe(-1)
    expect(close1.tabIndex).toBe(-1)

    fireEvent.keyDown(tab2, { key: 'End' })
    expect(document.activeElement).toBe(tab3)
    expect(tab3.tabIndex).toBe(0)

    // ArrowRight wraps from last tab to first tab.
    fireEvent.keyDown(tab3, { key: 'ArrowRight' })
    expect(document.activeElement).toBe(tab1)

    // ArrowLeft wraps from first tab to last tab.
    fireEvent.keyDown(tab1, { key: 'ArrowLeft' })
    expect(document.activeElement).toBe(tab3)

    // Home jumps back to the first tab.
    fireEvent.keyDown(tab3, { key: 'Home' })
    expect(document.activeElement).toBe(tab1)

    // Pressing Enter or Space on an inactive focused tab selects it.
    fireEvent.keyDown(tab1, { key: 'ArrowRight' })
    expect(document.activeElement).toBe(tab2)
    fireEvent.keyDown(tab2, { key: 'Enter' })
    expect(h.openSession).toHaveBeenCalledWith(sid('s2'))
  })

  it('does not intercept Enter or Space on closeBtn and closes without selecting the tab', () => {
    window.localStorage.setItem('dsh.desktop.sessionTabs.v1', JSON.stringify(['s1', 's2']))
    const h = makeHarness([
      makeSession('s1', '会话一', true),
      makeSession('s2', '会话二', false),
    ])

    const tab1 = document.querySelector<HTMLDivElement>('[data-dsh-session-tab="s1"]')!
    const tab2 = document.querySelector<HTMLDivElement>('[data-dsh-session-tab="s2"]')!
    const close2 = document.querySelector<HTMLButtonElement>('[data-dsh-session-tab-close="s2"]')!

    // Move roving focus to inactive tab2, then focus its close button.
    tab1.focus()
    fireEvent.keyDown(tab1, { key: 'ArrowRight' })
    expect(document.activeElement).toBe(tab2)
    expect(close2.tabIndex).toBe(0)

    close2.focus()
    const enterEvent = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    close2.dispatchEvent(enterEvent)
    expect(enterEvent.defaultPrevented).toBe(false)
    expect(h.openSession).not.toHaveBeenCalled()

    const spaceEvent = new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true })
    close2.dispatchEvent(spaceEvent)
    expect(spaceEvent.defaultPrevented).toBe(false)
    expect(h.openSession).not.toHaveBeenCalled()

    // Native button activation triggers click -> onClose without calling onSelect.
    fireEvent.click(close2)
    expect(h.tabIds()).toEqual(['s1'])
    expect(h.openSession).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(tab1)
  })

  it('closes the focused tab on Delete or Backspace and moves focus to an adjacent tab', () => {
    window.localStorage.setItem('dsh.desktop.sessionTabs.v1', JSON.stringify(['s1', 's2', 's3']))
    const h = makeHarness([
      makeSession('s1', '会话一', true),
      makeSession('s2', '会话二', false),
      makeSession('s3', '会话三', false),
    ])

    const tab1 = document.querySelector<HTMLDivElement>('[data-dsh-session-tab="s1"]')!
    const tab2 = document.querySelector<HTMLDivElement>('[data-dsh-session-tab="s2"]')!
    const tab3 = document.querySelector<HTMLDivElement>('[data-dsh-session-tab="s3"]')!

    // Focus tab2 and press Delete -> closes s2 and moves focus to previous tab s1.
    tab2.focus()
    fireEvent.keyDown(tab2, { key: 'Delete' })
    expect(h.tabIds()).toEqual(['s1', 's3'])
    expect(document.activeElement).toBe(tab1)

    // Focus first tab s1 and press Backspace -> closes s1 and moves focus to next tab s3.
    fireEvent.keyDown(tab1, { key: 'Backspace' })
    expect(h.tabIds()).toEqual(['s3'])
    expect(document.activeElement).toBe(tab3)
  })

  it('keeps one focusable tab stop on the last active tab while a global panel is open', () => {
    window.localStorage.setItem('dsh.desktop.sessionTabs.v1', JSON.stringify(['s1', 's2']))
    const sessions = [
      makeSession('s1', '会话一', false),
      makeSession('s2', '会话二', true),
    ]
    const h = makeHarness(sessions)
    expect(h.tabIds()).toEqual(['s1', 's2'])

    // Open a global panel: no tab is aria-selected, but last active tab s2 stays focusable.
    h.updateSessions(sessions, 'plugins')
    const tab1 = document.querySelector<HTMLDivElement>('[data-dsh-session-tab="s1"]')!
    const tab2 = document.querySelector<HTMLDivElement>('[data-dsh-session-tab="s2"]')!
    expect(tab1.getAttribute('aria-selected')).toBe('false')
    expect(tab2.getAttribute('aria-selected')).toBe('false')
    expect(tab1.tabIndex).toBe(-1)
    expect(tab2.tabIndex).toBe(0)

    // Pressing Enter on the focusable tab closes the panel and returns to the session.
    tab2.focus()
    fireEvent.keyDown(tab2, { key: 'Enter' })
    expect(h.focusConversation).toHaveBeenCalledOnce()
  })

  it('renders lightweight stroke fallback icons without monogram squares and mounts custom leading slot avatars', () => {
    window.localStorage.setItem('dsh.desktop.sessionTabs.v1', JSON.stringify(['s-plain', 's-preset', 's-bot']))
    makeHarness(
      [
        makeSession('s-plain', '普通会话', true),
        makeSession('s-preset', '预设会话', false, false, { projectionValues: { agentPreset: 'architect' } }),
        makeSession('s-bot', '千咲', false, false, { presentation: { owner: 'dsh-whale', title: '千咲' } }),
      ],
      sessionId => (sessionId === sid('s-bot') ? <img data-testid="bot-tab-avatar" alt="千咲" /> : null),
    )

    const plainTab = document.querySelector<HTMLElement>('[data-dsh-session-tab="s-plain"]')!
    const presetTab = document.querySelector<HTMLElement>('[data-dsh-session-tab="s-preset"]')!
    const botTab = document.querySelector<HTMLElement>('[data-dsh-session-tab="s-bot"]')!

    const plainIcon = plainTab.querySelector('[data-dsh-session-tab-fallback-icon] svg')
    expect(plainIcon).not.toBeNull()
    expect(plainIcon?.getAttribute('width')).toBe('16')
    expect(plainIcon?.getAttribute('height')).toBe('16')
    expect(plainTab.textContent).toBe('普通会话')
    const presetIcon = presetTab.querySelector('[data-icon="dsw-icon-agent-preset-outline-medium"]')
    expect(presetIcon).not.toBeNull()
    expect(presetIcon?.getAttribute('width')).toBe('16')
    expect(presetIcon?.getAttribute('height')).toBe('16')
    expect(botTab.querySelector('[data-testid="bot-tab-avatar"]')).not.toBeNull()
  })

  it('keeps 40px strip, 30px borderless capsule tabs, 18px slots, explicit natural width, and no gradient fade mask in CSS', () => {
    const cssText = readFileSync(
      resolve(__dirname, '../src/client/SessionTabBar.module.css'),
      'utf8',
    ).replace(/\/\*[\s\S]*?\*\//g, ' ')

    expect(cssText).toMatch(/\.bar\s*\{[^}]*flex:\s*1\s+1\s+0;[^}]*width:\s*100%;[^}]*height:\s*100%;/s)
    expect(cssText).toMatch(/\.bar\[data-session-drag-active='true'\]\s*\{[^}]*-webkit-app-region:\s*no-drag;/s)
    expect(cssText).toMatch(/\.stripEmpty\s+\.strip\s*\{/s)
    expect(cssText).toMatch(/\.strip\s*\{[^}]*height:\s*100%;/s)
    expect(cssText).not.toMatch(/\.stripOverflow\b/)
    expect(cssText).not.toMatch(/mask-image\s*:/)
    expect(cssText).toMatch(/\.tab\s*\{[^}]*flex:\s*0\s+1\s+196px;[^}]*width:\s*196px;/s)
    expect(cssText).toMatch(/\.tab\s*\{[^}]*min-width:\s*116px;[^}]*max-width:\s*216px;[^}]*height:\s*30px;[^}]*border:\s*none;/s)
    expect(cssText).toMatch(/\.tab\.tabDragging\s*\{[^}]*opacity:\s*1;[^}]*background:\s*var\(--dsh-panel-elevated-bg/s)
    expect(cssText).toMatch(/\.title\s*\{[^}]*line-height:\s*18px;/s)
    expect(cssText).not.toMatch(/\.title\s*\{[^}]*padding-(?:top|bottom):/s)
    expect(cssText).toMatch(/\.leadingIcon\s*\{[^}]*width:\s*18px;[^}]*height:\s*18px;/s)
    expect(cssText).toMatch(/\.trailing\s*\{[^}]*width:\s*18px;[^}]*height:\s*18px;/s)
    expect(cssText).not.toMatch(/^.tabActive:not\(\.hasDot\)\s+\.closeBtn\s*\{/m)
    expect(cssText).toMatch(/@media\s*\(hover:\s*none\)\s*\{\s*\.tabActive:not\(\.hasDot\)\s+\.closeBtn/s)
  })

  function mockSequentialTabRects(width = 196, gap = 4): HTMLElement[] {
    const tabs = Array.from(document.querySelectorAll<HTMLElement>('[data-dsh-session-tab]'))
    tabs.forEach((tab, index) => {
      const left = index * (width + gap)
      vi.spyOn(tab, 'getBoundingClientRect').mockReturnValue({
        x: left,
        y: 5,
        left,
        top: 5,
        right: left + width,
        bottom: 35,
        width,
        height: 30,
        toJSON: () => ({}),
      })
    })
    return tabs
  }

  function pointerDragTab(
    tab: HTMLElement,
    startX: number,
    endX: number,
    options?: {
      readonly button?: number
      readonly pointerId?: number
      readonly endEvent?: 'pointerup' | 'pointercancel' | 'escape' | 'blur'
      readonly midCheck?: () => void
    },
  ): void {
    const button = options?.button ?? 0
    const pointerId = options?.pointerId ?? 1
    fireEvent.pointerDown(tab, { button, clientX: startX, clientY: 20, pointerId })
    fireEvent.pointerMove(window, { clientX: endX, clientY: 20, pointerId })
    options?.midCheck?.()
    const endEvent = options?.endEvent ?? 'pointerup'
    if (endEvent === 'pointerup') {
      fireEvent.pointerUp(window, { clientX: endX, clientY: 20, pointerId })
    } else if (endEvent === 'pointercancel') {
      fireEvent.pointerCancel(window, { clientX: endX, clientY: 20, pointerId })
    } else if (endEvent === 'escape') {
      fireEvent.keyDown(window, { key: 'Escape' })
    } else {
      fireEvent.blur(window)
    }
  }

  it('reorders tabs forward, to trailing end, and backward via pointer drag and persists order', () => {
    window.localStorage.setItem('dsh.desktop.sessionTabs.v1', JSON.stringify(['s1', 's2', 's3']))
    const h = makeHarness([
      makeSession('s1', '会话一', true),
      makeSession('s2', '会话二', false),
      makeSession('s3', '会话三', false),
    ])
    expect(h.tabIds()).toEqual(['s1', 's2', 's3'])

    // Forward: drag s1 (0..196) past s2 midpoint (298) -> before s3 -> [s2, s1, s3].
    let tabs = mockSequentialTabRects()
    pointerDragTab(tabs[0]!, 80, 320, {
      midCheck: () => {
        expect(tabs[0]!.getAttribute('data-dragging')).toBe('true')
        expect(tabs[1]!.style.transform).toBe('translateX(-200px)')
        expect(tabs[2]!.style.transform).toBe('')
        expect(tabs[2]!.getAttribute('data-drop-before')).toBe('true')
        expect(tabs[2]!.getAttribute('data-drop-after')).toBeNull()
      },
    })
    expect(h.tabIds()).toEqual(['s2', 's1', 's3'])
    expect(tabs[1]!.style.transform).toBe('')
    expect(JSON.parse(window.localStorage.getItem('dsh.desktop.sessionTabs.v1') ?? '[]')).toEqual(['s2', 's1', 's3'])
    expect(document.querySelector('[data-dragging="true"]')).toBeNull()
    expect(document.querySelector('[data-drop-before="true"]')).toBeNull()

    // Trailing end: drag s2 (now index 0) past s3 midpoint (498) -> after s3 -> [s1, s3, s2].
    tabs = mockSequentialTabRects()
    pointerDragTab(tabs[0]!, 80, 540, {
      midCheck: () => {
        expect(tabs[0]!.getAttribute('data-dragging')).toBe('true')
        expect(tabs[1]!.style.transform).toBe('translateX(-200px)')
        expect(tabs[2]!.style.transform).toBe('translateX(-200px)')
        expect(tabs[2]!.getAttribute('data-drop-after')).toBe('true')
      },
    })
    expect(h.tabIds()).toEqual(['s1', 's3', 's2'])
    expect(JSON.parse(window.localStorage.getItem('dsh.desktop.sessionTabs.v1') ?? '[]')).toEqual(['s1', 's3', 's2'])

    // Backward to start: drag s2 (index 2) before s1 midpoint (98) -> before s1 -> [s2, s1, s3].
    tabs = mockSequentialTabRects()
    pointerDragTab(tabs[2]!, 500, 40, {
      midCheck: () => {
        expect(tabs[2]!.getAttribute('data-dragging')).toBe('true')
        expect(tabs[0]!.style.transform).toBe('translateX(200px)')
        expect(tabs[1]!.style.transform).toBe('translateX(200px)')
        expect(tabs[0]!.getAttribute('data-drop-before')).toBe('true')
      },
    })
    expect(h.tabIds()).toEqual(['s2', 's1', 's3'])
    expect(tabs[0]!.style.transform).toBe('')
    expect(tabs[1]!.style.transform).toBe('')
    expect(JSON.parse(window.localStorage.getItem('dsh.desktop.sessionTabs.v1') ?? '[]')).toEqual(['s2', 's1', 's3'])
  })

  it('keeps active session unchanged when dragging an inactive tab and suppresses trailing click, while short clicks still select', () => {
    window.localStorage.setItem('dsh.desktop.sessionTabs.v1', JSON.stringify(['s1', 's2', 's3']))
    const h = makeHarness([
      makeSession('s1', '会话一', true),
      makeSession('s2', '会话二', false),
      makeSession('s3', '会话三', false),
    ])
    const tabs = mockSequentialTabRects()

    // Drag inactive s3 before s1 and fire the browser's trailing synthetic click.
    pointerDragTab(tabs[2]!, 500, 40)
    fireEvent.click(tabs[2]!)
    expect(h.tabIds()).toEqual(['s3', 's1', 's2'])
    expect(h.openSession).not.toHaveBeenCalled()
    expect(document.querySelector('[data-dsh-session-tab="s1"]')?.getAttribute('aria-selected')).toBe('true')

    // Below-threshold movement (< 5px) followed by click still selects the tab normally.
    const nextTabs = mockSequentialTabRects()
    pointerDragTab(nextTabs[0]!, 80, 82, {
      midCheck: () => {
        expect(nextTabs[0]!.getAttribute('data-dragging')).toBeNull()
      },
    })
    fireEvent.click(nextTabs[0]!)
    expect(h.openSession).toHaveBeenCalledWith(sid('s3'))
  })

  it('ignores close button pointerdown, single-tab drags, and non-primary buttons', () => {
    window.localStorage.setItem('dsh.desktop.sessionTabs.v1', JSON.stringify(['s1', 's2']))
    const h = makeHarness([
      makeSession('s1', '会话一', true),
      makeSession('s2', '会话二', false),
    ])
    const tabs = mockSequentialTabRects()
    const close2 = document.querySelector<HTMLButtonElement>('[data-dsh-session-tab-close="s2"]')!

    // Pressing on close button must not start a drag.
    fireEvent.pointerDown(close2, { button: 0, clientX: 380, clientY: 20, pointerId: 1 })
    fireEvent.pointerMove(window, { clientX: 40, clientY: 20, pointerId: 1 })
    expect(tabs[1]!.getAttribute('data-dragging')).toBeNull()
    fireEvent.pointerUp(window, { clientX: 40, clientY: 20, pointerId: 1 })
    expect(h.tabIds()).toEqual(['s1', 's2'])

    // Right-click pointerdown must not start a drag.
    pointerDragTab(tabs[1]!, 300, 40, {
      button: 2,
      midCheck: () => {
        expect(tabs[1]!.getAttribute('data-dragging')).toBeNull()
      },
    })
    expect(h.tabIds()).toEqual(['s1', 's2'])

    // Closing s2 leaves a single tab, which cannot enter drag state.
    fireEvent.click(close2)
    expect(h.tabIds()).toEqual(['s1'])
    const soleTabs = mockSequentialTabRects()
    pointerDragTab(soleTabs[0]!, 80, 300, {
      midCheck: () => {
        expect(soleTabs[0]!.getAttribute('data-dragging')).toBeNull()
      },
    })
    expect(h.tabIds()).toEqual(['s1'])
  })

  it('cancels pointer drag cleanly on Escape, pointercancel, and window blur without mutating order', () => {
    window.localStorage.setItem('dsh.desktop.sessionTabs.v1', JSON.stringify(['s1', 's2', 's3']))
    const h = makeHarness([
      makeSession('s1', '会话一', true),
      makeSession('s2', '会话二', false),
      makeSession('s3', '会话三', false),
    ])

    for (const endEvent of ['escape', 'pointercancel', 'blur'] as const) {
      const tabs = mockSequentialTabRects()
      pointerDragTab(tabs[2]!, 500, 40, {
        endEvent,
        midCheck: () => {
          expect(tabs[2]!.getAttribute('data-dragging')).toBe('true')
          expect(tabs[0]!.getAttribute('data-drop-before')).toBe('true')
        },
      })
      fireEvent.click(tabs[2]!)
      expect(h.tabIds()).toEqual(['s1', 's2', 's3'])
      expect(JSON.parse(window.localStorage.getItem('dsh.desktop.sessionTabs.v1') ?? '[]')).toEqual(['s1', 's2', 's3'])
      expect(document.querySelector('[data-dragging="true"]')).toBeNull()
      expect(document.querySelector('[data-drop-before="true"]')).toBeNull()
      expect(tabs[0]!.style.transform).toBe('')
      expect(tabs[1]!.style.transform).toBe('')
      expect(h.openSession).not.toHaveBeenCalled()
    }
  })

  it('keeps click suppressed after Escape until the delayed pointerup release, then restores normal clicks', async () => {
    window.localStorage.setItem('dsh.desktop.sessionTabs.v1', JSON.stringify(['s1', 's2', 's3']))
    const h = makeHarness([
      makeSession('s1', '会话一', true),
      makeSession('s2', '会话二', false),
      makeSession('s3', '会话三', false),
    ])
    const tabs = mockSequentialTabRects()

    fireEvent.pointerDown(tabs[2]!, { button: 0, clientX: 500, clientY: 20, pointerId: 7 })
    fireEvent.pointerMove(window, { clientX: 40, clientY: 20, pointerId: 7 })
    expect(tabs[2]!.getAttribute('data-dragging')).toBe('true')
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(tabs[2]!.getAttribute('data-dragging')).toBeNull()

    // Wait past any 0ms timer while mouse button is still held down, then release & fire click.
    await new Promise((done) => { window.setTimeout(done, 15) })
    fireEvent.pointerUp(window, { clientX: 40, clientY: 20, pointerId: 7 })
    fireEvent.click(tabs[2]!)
    expect(h.tabIds()).toEqual(['s1', 's2', 's3'])
    expect(h.openSession).not.toHaveBeenCalled()

    // Next fresh click selects normally.
    fireEvent.pointerDown(tabs[2]!, { button: 0, clientX: 500, clientY: 20, pointerId: 8 })
    fireEvent.pointerUp(window, { clientX: 500, clientY: 20, pointerId: 8 })
    fireEvent.click(tabs[2]!)
    expect(h.openSession).toHaveBeenCalledWith(sid('s3'))
  })

  it('preserves hidden non-ready tab IDs in storage and keeps keyboard roving focus in the reordered sequence', () => {
    window.localStorage.setItem('dsh.desktop.sessionTabs.v1', JSON.stringify(['s1', 'pending-hidden', 's2', 's3']))
    const h = makeHarness(
      [
        makeSession('s1', '会话一', true),
        makeSession('s2', '会话二', false),
        makeSession('s3', '会话三', false),
      ],
      undefined,
      'pending',
    )
    expect(h.tabIds()).toEqual(['s1', 's2', 's3'])

    const tabs = mockSequentialTabRects()
    pointerDragTab(tabs[2]!, 500, 40)
    expect(h.tabIds()).toEqual(['s3', 's1', 's2'])
    expect(JSON.parse(window.localStorage.getItem('dsh.desktop.sessionTabs.v1') ?? '[]')).toEqual([
      's3', 'pending-hidden', 's1', 's2',
    ])

    const tab3 = document.querySelector<HTMLDivElement>('[data-dsh-session-tab="s3"]')!
    const tab1 = document.querySelector<HTMLDivElement>('[data-dsh-session-tab="s1"]')!
    const tab2 = document.querySelector<HTMLDivElement>('[data-dsh-session-tab="s2"]')!
    tab1.focus()
    fireEvent.keyDown(tab1, { key: 'ArrowLeft' })
    expect(document.activeElement).toBe(tab3)
    fireEvent.keyDown(tab3, { key: 'ArrowRight' })
    expect(document.activeElement).toBe(tab1)
    fireEvent.keyDown(tab1, { key: 'ArrowRight' })
    expect(document.activeElement).toBe(tab2)
  })

  it('places an already-open sidebar session cleanly before or after a target tab without off-by-one shift', () => {
    window.localStorage.setItem('dsh.desktop.sessionTabs.v1', JSON.stringify(['s1', 's2', 's3']))
    const h = makeHarness([
      makeSession('s1', '会话一', true),
      makeSession('s2', '会话二', false),
      makeSession('s3', '会话三', false),
    ])
    const dataTransfer = {
      types: ['application/x-dsh-session'],
      dropEffect: 'none',
      getData: (type: string) => (type === 'application/x-dsh-session' ? 's1' : ''),
    }

    const dispatchDrag = (
      type: 'dragover' | 'drop',
      target: HTMLElement,
      clientX: number,
    ): void => {
      const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX, clientY: 20 })
      Object.defineProperty(event, 'dataTransfer', { value: dataTransfer })
      fireEvent(target, event)
    }

    // Drag already-open s1 onto left half of s3 (400..596) -> inserts right before s3 -> [s2, s1, s3].
    let tabs = mockSequentialTabRects()
    dispatchDrag('dragover', tabs[2]!, 430)
    expect(tabs[2]!.getAttribute('data-drop-before')).toBe('true')
    dispatchDrag('drop', tabs[2]!, 430)
    expect(h.tabIds()).toEqual(['s2', 's1', 's3'])

    // Drag s1 onto right half of s3 -> inserts after s3 -> [s2, s3, s1].
    tabs = mockSequentialTabRects()
    dispatchDrag('dragover', tabs[2]!, 560)
    expect(tabs[2]!.getAttribute('data-drop-after')).toBe('true')
    dispatchDrag('drop', tabs[2]!, 560)
    expect(h.tabIds()).toEqual(['s2', 's3', 's1'])
  })

  it('BUG-D1: immediately purges matching cloud tabs on dsh:sessions-purged event and updates localStorage', () => {
    const cloudId = 'cloud:spc_hub_a:peer~mch_00000000000000000000000000001111~sess_a'
    window.localStorage.setItem('dsh.desktop.sessionTabs.v1', JSON.stringify(['s1', cloudId]))
    const h = makeHarness([
      makeSession('s1', '本地会话', false),
      makeSession(cloudId, 'Account A 远端会话', true),
    ])
    expect(h.tabIds()).toEqual(['s1', cloudId])

    act(() => {
      window.dispatchEvent(new CustomEvent('dsh:sessions-purged', {
        detail: { predicate: (id: string) => id.startsWith('cloud:') },
      }))
    })

    expect(h.tabIds()).toEqual(['s1'])
    expect(JSON.parse(window.localStorage.getItem('dsh.desktop.sessionTabs.v1') ?? '[]')).toEqual(['s1'])
  })

  it('replaces a middle tab in place on dsh:session-replaced preserving slotKey and index without clobbering tabIds[0]', () => {
    window.localStorage.setItem('dsh.desktop.sessionTabs.v1', JSON.stringify(['s0', 's1', 's3']))
    const cloudId = 'cloud:sp1:s2'
    const h = makeHarness([
      makeSession('s0', '首标签', false),
      makeSession('s1', '迁出中会话', true),
      makeSession('s3', '尾标签', false),
      makeSession(cloudId, '已迁入云端会话', false),
    ])
    expect(h.tabIds()).toEqual(['s0', 's1', 's3'])
    const middleTabEl = document.querySelector<HTMLDivElement>('[data-dsh-session-tab="s1"]')!

    act(() => {
      window.dispatchEvent(new CustomEvent('dsh:session-replaced', {
        detail: { fromId: 's1', toId: cloudId, activate: true },
      }))
    })

    // Exact in-place swap: index 1 becomes cloudId, s0 at index 0 is untouched, DOM node (slotKey) is preserved.
    expect(h.tabIds()).toEqual(['s0', cloudId, 's3'])
    expect(document.querySelector<HTMLDivElement>(`[data-dsh-session-tab="${cloudId}"]`)).toBe(middleTabEl)
    expect(JSON.parse(window.localStorage.getItem('dsh.desktop.sessionTabs.v1') ?? '[]')).toEqual(['s0', cloudId, 's3'])
    expect(h.openSession).toHaveBeenCalledWith(sid(cloudId))

    // Follow-up list/selection update removing s1 and activating cloudId must keep ['s0', cloudId, 's3'] intact.
    h.updateSessions([
      makeSession('s0', '首标签', false),
      makeSession(cloudId, '已迁入云端会话', true),
      makeSession('s3', '尾标签', false),
    ])
    expect(h.tabIds()).toEqual(['s0', cloudId, 's3'])
  })

  it('handles background dsh:session-replaced (activate: false) and 1-tick list lag without switching active tab or overwriting tabIds[0]', () => {
    window.localStorage.setItem('dsh.desktop.sessionTabs.v1', JSON.stringify(['s0', 's1', 's3']))
    const cloudId = 'cloud:sp1:s2-lag'
    const h = makeHarness([
      makeSession('s0', '当前活跃首标签', true),
      makeSession('s1', '后台迁移会话', false),
      makeSession('s3', '尾标签', false),
    ])
    expect(h.tabIds()).toEqual(['s0', 's1', 's3'])

    // Dispatch before cloudId has landed in sessions.list, with activate: false while user stays on s0.
    act(() => {
      window.dispatchEvent(new CustomEvent('dsh:session-replaced', {
        detail: { fromId: 's1', toId: cloudId, activate: false },
      }))
    })
    expect(h.openSession).not.toHaveBeenCalled()
    expect(JSON.parse(window.localStorage.getItem('dsh.desktop.sessionTabs.v1') ?? '[]')).toEqual(['s0', cloudId, 's3'])

    // Once cloudId lands in sessions.list, it appears at index 1 while s0 remains active at index 0.
    h.updateSessions([
      makeSession('s0', '当前活跃首标签', true),
      makeSession(cloudId, '后台迁移完成会话', false),
      makeSession('s3', '尾标签', false),
    ])
    expect(h.tabIds()).toEqual(['s0', cloudId, 's3'])
    expect(document.querySelector('[data-dsh-session-tab="s0"]')?.getAttribute('data-active')).toBe('true')
  })

  it('opens toId normally on dsh:session-replaced when fromId is absent from tabs and activate is true', () => {
    window.localStorage.setItem('dsh.desktop.sessionTabs.v1', JSON.stringify(['s0']))
    const cloudId = 'cloud:sp1:s-new'
    const h = makeHarness([
      makeSession('s0', '首标签', true),
      makeSession(cloudId, '云端会话', false),
    ])

    act(() => {
      window.dispatchEvent(new CustomEvent('dsh:session-replaced', {
        detail: { fromId: 's-absent', toId: cloudId, activate: true },
      }))
    })
    expect(h.openSession).toHaveBeenCalledWith(sid(cloudId))
  })

  it('accepts drops in 0-tab empty bar, leading edge, inter-tab gaps, and trailing blank lane while toggling data-session-drag-active', async () => {
    const h = makeHarness([
      makeSession('s1', '会话一', true),
      makeSession('s2', '会话二', false),
      makeSession('s3', '会话三', false),
      makeSession('s4', '会话四', false),
    ])

    // 1. Close sole tab to enter 0-tab empty draft mode, then drop s2 onto the empty bar.
    fireEvent.click(document.querySelector<HTMLButtonElement>('[data-dsh-session-tab-close="s1"]')!)
    expect(h.tabIds()).toEqual([])
    await Promise.resolve()
    h.updateSessions([
      makeSession('s1', '会话一', false),
      makeSession('s2', '会话二', false),
      makeSession('s3', '会话三', false),
      makeSession('s4', '会话四', false),
      makeSession('draft-empty', '', true, true),
    ])
    expect(h.tabIds()).toEqual([])

    const bar = document.querySelector<HTMLElement>('[data-dsh-session-tabs]')!
    const strip = bar.querySelector<HTMLElement>('[role="tablist"]')!
    vi.spyOn(strip, 'getBoundingClientRect').mockReturnValue({
      x: 0, y: 0, left: 0, top: 0, right: 600, bottom: 40, width: 600, height: 40, toJSON: () => ({}),
    })

    const makeTransfer = (id: string) => ({
      types: ['application/x-dsh-session'],
      dropEffect: 'none',
      getData: (type: string) => (type === 'application/x-dsh-session' ? id : ''),
    })

    // Document dragstart marks the bar active for no-drag, and mousemove(buttons: 0) or drop clears it.
    const docStart = new Event('dragstart', { bubbles: true, cancelable: true })
    Object.defineProperty(docStart, 'dataTransfer', { value: makeTransfer('s2') })
    fireEvent(document, docStart)
    expect(bar.getAttribute('data-session-drag-active')).toBe('true')

    const dragEnterEmpty = new MouseEvent('dragenter', { bubbles: true, cancelable: true, clientX: 320, clientY: 20 })
    Object.defineProperty(dragEnterEmpty, 'dataTransfer', { value: makeTransfer('s2') })
    fireEvent(bar, dragEnterEmpty)
    expect(dragEnterEmpty.defaultPrevented).toBe(true)
    expect(bar.getAttribute('data-empty')).toBe('true')

    const dropEmpty = new MouseEvent('drop', { bubbles: true, cancelable: true, clientX: 320, clientY: 20 })
    Object.defineProperty(dropEmpty, 'dataTransfer', { value: makeTransfer('s2') })
    fireEvent(bar, dropEmpty)
    expect(bar.getAttribute('data-session-drag-active')).toBeNull()
    expect(h.tabIds()).toEqual(['s2'])
    expect(h.openSession).toHaveBeenCalledWith(sid('s2'))
    h.updateSessions([
      makeSession('s1', '会话一', false),
      makeSession('s2', '会话二', true),
      makeSession('s3', '会话三', false),
      makeSession('s4', '会话四', false),
    ])

    // 2. Drag s1 onto the trailing blank lane (clientX >= strip.right = 600) -> appends [s2, s1].
    const dragOverTrailing = new MouseEvent('dragover', { bubbles: true, cancelable: true, clientX: 720, clientY: 20 })
    Object.defineProperty(dragOverTrailing, 'dataTransfer', { value: makeTransfer('s1') })
    fireEvent(bar, dragOverTrailing)
    const dropTrailing = new MouseEvent('drop', { bubbles: true, cancelable: true, clientX: 720, clientY: 20 })
    Object.defineProperty(dropTrailing, 'dataTransfer', { value: makeTransfer('s1') })
    fireEvent(bar, dropTrailing)
    expect(h.tabIds()).toEqual(['s2', 's1'])

    // 3. Drag s3 onto the 4px gap between tab0 (0..196) and tab1 (200..396) at clientX=198 -> inserts at index 1 -> [s2, s3, s1].
    let tabs = mockSequentialTabRects()
    const dragOverGap = new MouseEvent('dragover', { bubbles: true, cancelable: true, clientX: 198, clientY: 20 })
    Object.defineProperty(dragOverGap, 'dataTransfer', { value: makeTransfer('s3') })
    fireEvent(bar, dragOverGap)
    expect(tabs[1]!.getAttribute('data-drop-before')).toBe('true')
    const dropGap = new MouseEvent('drop', { bubbles: true, cancelable: true, clientX: 198, clientY: 20 })
    Object.defineProperty(dropGap, 'dataTransfer', { value: makeTransfer('s3') })
    fireEvent(bar, dropGap)
    expect(h.tabIds()).toEqual(['s2', 's3', 's1'])

    // 4. Drag s4 onto the leading edge before tab0 (clientX=10) -> inserts at index 0 -> [s4, s2, s3, s1].
    tabs = mockSequentialTabRects()
    const dragOverLead = new MouseEvent('dragover', { bubbles: true, cancelable: true, clientX: 10, clientY: 20 })
    Object.defineProperty(dragOverLead, 'dataTransfer', { value: makeTransfer('s4') })
    fireEvent(bar, dragOverLead)
    expect(tabs[0]!.getAttribute('data-drop-before')).toBe('true')
    const dropLead = new MouseEvent('drop', { bubbles: true, cancelable: true, clientX: 10, clientY: 20 })
    Object.defineProperty(dropLead, 'dataTransfer', { value: makeTransfer('s4') })
    fireEvent(bar, dropLead)
    expect(h.tabIds()).toEqual(['s4', 's2', 's3', 's1'])

    // Fallback cleanup when source unmounts mid-drag: button-free mousemove clears data-session-drag-active.
    const docStartFallback = new Event('dragstart', { bubbles: true, cancelable: true })
    Object.defineProperty(docStartFallback, 'dataTransfer', { value: makeTransfer('s4') })
    fireEvent(document, docStartFallback)
    expect(bar.getAttribute('data-session-drag-active')).toBe('true')
    fireEvent.mouseMove(document, { buttons: 0 })
    expect(bar.getAttribute('data-session-drag-active')).toBeNull()
  })

  it('retains a newly dragged session dropped at the trailing end when already at MAX_TABS=16', () => {
    const initialIds = Array.from({ length: 16 }, (_, idx) => `s${idx + 1}`)
    window.localStorage.setItem('dsh.desktop.sessionTabs.v1', JSON.stringify(initialIds))
    const sessions = [
      ...initialIds.map((id, idx) => makeSession(id, `会话 ${idx + 1}`, idx === 0)),
      makeSession('s17', '新拖入会话 17', false),
    ]
    const h = makeHarness(sessions)
    expect(h.tabIds()).toHaveLength(16)

    const bar = document.querySelector<HTMLElement>('[data-dsh-session-tabs]')!
    const dataTransfer = {
      types: ['application/x-dsh-session'],
      dropEffect: 'none',
      getData: (type: string) => (type === 'application/x-dsh-session' ? 's17' : ''),
    }
    const over = new MouseEvent('dragover', { bubbles: true, cancelable: true, clientX: 900, clientY: 20 })
    Object.defineProperty(over, 'dataTransfer', { value: dataTransfer })
    fireEvent(bar, over)
    const drop = new MouseEvent('drop', { bubbles: true, cancelable: true, clientX: 900, clientY: 20 })
    Object.defineProperty(drop, 'dataTransfer', { value: dataTransfer })
    fireEvent(bar, drop)

    const after = h.tabIds()
    expect(after).toHaveLength(16)
    expect(after.at(-1)).toBe('s17')
    expect(after[0]).toBe('s2')
    expect(h.openSession).toHaveBeenCalledWith(sid('s17'))
  })

  it('stops dragover/drop propagation from the bar so document-level acceptance cannot overwrite dropEffect to move', () => {
    const h = makeHarness([
      makeSession('s1', '会话一', true),
      makeSession('s2', '会话二', false),
    ])
    const docDragOver = vi.fn((event: DragEvent) => {
      if (event.defaultPrevented) return
      event.preventDefault()
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
    })
    document.addEventListener('dragover', docDragOver)
    try {
      const bar = document.querySelector<HTMLElement>('[data-dsh-session-tabs]')!
      const dataTransfer = {
        types: ['application/x-dsh-session'],
        dropEffect: 'none',
        getData: (type: string) => (type === 'application/x-dsh-session' ? 's2' : ''),
      }
      const over = new MouseEvent('dragover', { bubbles: true, cancelable: true, clientX: 500, clientY: 20 })
      Object.defineProperty(over, 'dataTransfer', { value: dataTransfer })
      fireEvent(bar, over)

      expect(dataTransfer.dropEffect).toBe('copy')
      expect(docDragOver).not.toHaveBeenCalled()

      const drop = new MouseEvent('drop', { bubbles: true, cancelable: true, clientX: 500, clientY: 20 })
      Object.defineProperty(drop, 'dataTransfer', { value: dataTransfer })
      fireEvent(bar, drop)
      expect(h.tabIds()).toEqual(['s1', 's2'])
    } finally {
      document.removeEventListener('dragover', docDragOver)
    }
  })
})
