// @vitest-environment jsdom
/** Git plugin injects the split button into the trailing cluster at order 20. */
import { createElement } from 'react'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { allowAllAccess, contextMenuHook, stubConfigForm, responsiveHooks, themeHooks } from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import { apply, inject } from '../src/client/index.ts'
import { GitActionsControl } from '../src/client/GitActionsControl.tsx'
import { GitChromeRow } from '../src/client/GitChromeRow.tsx'
import type { GitChromeRowInjected } from '../src/client/GitChromeRow.tsx'
import type { GitActionsInjected, GitActionsProps } from '../src/client/GitActionsControl.tsx'
import type { VcsStatus } from '../src/client/git-logic.ts'

afterEach(() => {
  cleanup()
  Reflect.deleteProperty(window, 'shell')
})

function declare(slots: SlotRegistry): () => void {
  return slots.register({
    name: 'root',
    children: {
      'shell.titlebar.trailing': { kind: 'list', scope: 'root' },
      'settings.interface.item': { kind: 'list', scope: 'root' },
    },
  } as never, () => null)
}

function provideSettings(ctx: Context): void {
  ctx.provide('connection', { api: { settings: {} }, isLoopback: false })
  ctx.provide('remote', { $on: () => () => {} })
  ctx.provide('configForms', { get: () => stubConfigForm().scope } as never)
}

async function bench() {
  const ctx = new Context()
  await ctx.plugin(SlotRegistry).await()
  const slots = ctx.get('slots') as SlotRegistry
  const declaration = declare(slots)
  ctx.provide('locale', new LocaleRuntime(ctx))
  provideSettings(ctx)
  const fiber = ctx.plugin({ inject: [...inject], apply })
  await fiber.await()
  return { ctx, slots, declaration, fiber }
}

describe('ui-git apply', () => {
  it('declares only the services it uses', () => {
    expect(inject).toEqual(['slots', 'locale', 'connection', 'remote', 'configForms'])
  })

  it('injects git actions into shell.titlebar.trailing at order 20', async () => {
    const b = await bench()
    const entry = b.slots.entries('shell.titlebar.trailing')[0]
    expect(entry?.component).toBe(GitActionsControl)
    expect(entry?.options).toMatchObject({ id: 'git-actions', order: 20 })
    const chrome = b.slots.entries('settings.interface.item')[0]
    expect(chrome?.component).toBe(GitChromeRow)
    expect(chrome?.options).toMatchObject({ id: 'titlebar-git', order: 20 })
    const chromeInjected = (chrome?.inject as unknown as () => GitChromeRowInjected)()
    expect(chromeInjected.hooks.titlebarGit.getSnapshot()).toBe(true)
    chromeInjected.setTitlebarGit(false)
    expect(chromeInjected.hooks.titlebarGit.getSnapshot()).toBe(false)
    await b.fiber.dispose()
    expect(b.slots.entries('shell.titlebar.trailing')).toHaveLength(0)
    expect(b.slots.entries('settings.interface.item')).toHaveLength(0)
  })

  it('re-registers after the declaring titlebar slot collapses and returns', async () => {
    const b = await bench()
    b.declaration()
    expect(b.slots.entries('shell.titlebar.trailing')).toHaveLength(0)
    const redeclare = declare(b.slots)
    await Promise.resolve()
    expect(b.slots.entries('shell.titlebar.trailing')[0]?.component).toBe(GitActionsControl)
    expect(b.slots.entries('shell.titlebar.trailing')[0]?.options).toMatchObject({
      id: 'git-actions',
      order: 20,
    })
    redeclare()
    await b.fiber.dispose()
  })

  it('binds missing-shell git fallbacks', async () => {
    const b = await bench()
    const injected = (b.slots.entries('shell.titlebar.trailing')[0]?.inject as unknown as () => GitActionsInjected)()
    await expect(injected.gitStatus('/tmp')).resolves.toBeNull()
    await expect(injected.gitFetchForStatus('/tmp')).resolves.toBeNull()
    await expect(injected.gitReadPullRequest('/tmp')).resolves.toEqual({
      ok: false, message: 'Git status is unavailable.', pr: null,
    })
    await expect(injected.gitInit('/tmp')).resolves.toEqual({
      ok: false, message: 'Git status is unavailable.',
    })
    await expect(injected.gitCommit('/tmp', 'msg')).resolves.toEqual({
      ok: false, message: 'Git status is unavailable.',
    })
    expect('gitChangedFiles' in injected).toBe(false)
    await expect(injected.gitPush('/tmp')).resolves.toEqual({
      ok: false, message: 'Git status is unavailable.',
    })
    await expect(injected.gitPull('/tmp')).resolves.toEqual({
      ok: false, message: 'Git status is unavailable.',
    })
    await expect(injected.gitCreateChangeRequest('/tmp', { title: 't', body: '' })).resolves.toEqual({
      ok: false, message: 'Git status is unavailable.',
    })
    await expect(injected.gitBranchList('/tmp')).resolves.toEqual({
      ok: false, message: 'Git status is unavailable.', branches: [],
    })
    await expect(injected.gitSwitchBranch('/tmp', 'main')).resolves.toEqual({
      ok: false, message: 'Git status is unavailable.',
    })
    await expect(injected.gitCreateBranch('/tmp', 'feature/x')).resolves.toEqual({
      ok: false, message: 'Git status is unavailable.',
    })
    await expect(injected.openExternal('https://example.com')).resolves.toBe(false)
    expect(typeof injected.onGitProgress(() => {})).toBe('function')
    injected.onGitProgress(() => {})()
    expect(typeof injected.onWorkspacesChanged(() => {})).toBe('function')
    injected.onWorkspacesChanged(() => {})()
    await b.fiber.dispose()
  })

  it('preloads active session gitStatus at plugin level so lazy mounts render branch on first frame', async () => {
    let repoStatus: VcsStatus = {
      refName: 'feature/preloaded',
      hasWorkingTreeChanges: false,
      hasUpstream: true,
      aheadCount: 0,
      behindCount: 0,
      pr: null,
      isDefaultRef: false,
      hasPrimaryRemote: true,
      isRepo: true,
      workingTree: { files: [], insertions: 0, deletions: 0 },
    }
    let workspaceListener: (() => void) | undefined
    const gitStatus = vi.fn(async () => repoStatus)
    Object.assign(window, {
      shell: {
        gitStatus,
        gitFetchForStatus: vi.fn(async () => repoStatus),
        gitReadPullRequest: vi.fn(async () => ({ ok: true, pr: null })),
        onGitWorkspacesChanged: vi.fn((handler: () => void) => {
          workspaceListener = handler
          return () => { workspaceListener = undefined }
        }),
      },
    })

    const b = await bench()
    const SID = 's-git-cache' as SessionId
    const sessionsList = createSnapshotStore<SessionListState>({
      ids: [SID],
      byId: {
        [SID]: {
          id: SID,
          displayTitle: 'Repo',
          running: false,
          blank: false,
          updatedAt: 1,
          retainedBy: { mainView: 1 },
          cwd: '/repo',
        },
      },
      phase: 'ready',
      projectionsBySession: {},
    })
    b.ctx.provide('sessions', { list: sessionsList } as never)

    await waitFor(() => {
      expect(gitStatus).toHaveBeenCalledWith('/repo')
    })

    const injected = (b.slots.entries('shell.titlebar.trailing')[0]?.inject as unknown as () => GitActionsInjected)()
    expect(injected.statusStore).toBeDefined()
    await waitFor(() => {
      expect(injected.statusStore?.snapshot.getSnapshot()['/repo']?.loaded).toBe(true)
    })

    const usePanelInfo: GitActionsProps['usePanelInfo'] = sel => sel({ activePanelId: null })
    const useWorkspaces = (() => ({ items: [] })) as GitActionsProps['useWorkspaces']
    const mountControl = () => render(
      createElement(GitActionsControl, {
        ...allowAllAccess,
        ...responsiveHooks(),
        ...themeHooks(),
        useContextMenu: contextMenuHook(),
        usePanelInfo,
        useResource: (() => ({ status: 'none' as const, value: undefined, failure: undefined })) as never,
        surfaces: 0,
        rightbarShown: false,
        terminalDrawer: 0,
        managedSession: false,
        useSessions: sel => sel(sessionsList.getSnapshot()),
        useSessionStatus: sel => sel(new Map()),
        useSessionRetainInfo: () => undefined,
        useWorkspaces,
        useTitlebarGit: sel => sel(injected.hooks.titlebarGit.getSnapshot()),
        gitStatus: injected.gitStatus,
        gitFetchForStatus: injected.gitFetchForStatus,
        gitReadPullRequest: injected.gitReadPullRequest,
        gitInit: injected.gitInit,
        gitCommitPreview: injected.gitCommitPreview,
        gitCommit: injected.gitCommit,
        gitPush: injected.gitPush,
        gitPull: injected.gitPull,
        onGitProgress: injected.onGitProgress,
        onWorkspacesChanged: injected.onWorkspacesChanged,
        gitCreateChangeRequest: injected.gitCreateChangeRequest,
        gitPublishRepository: injected.gitPublishRepository,
        gitBranchList: injected.gitBranchList,
        gitCheckLargeFiles: injected.gitCheckLargeFiles,
        gitSwitchBranch: injected.gitSwitchBranch,
        gitCreateBranch: injected.gitCreateBranch,
        openExternal: injected.openExternal,
        openWorkspacePath: injected.openWorkspacePath,
        statusStore: injected.statusStore,
        t: key => key,
      }),
    )

    // First render frame already displays branch/git controls from plugin cache.
    const firstMount = mountControl()
    expect(screen.getByRole('button', { name: 'branch.open' }).textContent).toContain('feature/preloaded')

    // Closing (unmounting) and reopening renders immediately from cache and tracks workspace refreshes.
    firstMount.unmount()
    const callsBeforeNotify = gitStatus.mock.calls.length
    repoStatus = { ...repoStatus, refName: 'feature/updated' }
    workspaceListener?.()
    await waitFor(() => {
      expect(gitStatus.mock.calls.length).toBeGreaterThan(callsBeforeNotify)
      expect(injected.statusStore?.snapshot.getSnapshot()['/repo']?.status?.refName).toBe('feature/updated')
    })

    mountControl()
    expect(screen.getByRole('button', { name: 'branch.open' }).textContent).toContain('feature/updated')
    await b.fiber.dispose()
  })

  it('does not preload gitStatus when the active mainView session is a Whale/Bot session', async () => {
    const gitStatus = vi.fn(async () => null)
    Object.assign(window, { shell: { gitStatus } })
    const b = await bench()
    const botSid = 's-bot-home' as SessionId
    const sessionsList = createSnapshotStore<SessionListState>({
      ids: [botSid],
      byId: {
        [botSid]: {
          id: botSid,
          displayTitle: '剁椒鱼头',
          running: false,
          blank: false,
          updatedAt: 1,
          retainedBy: { mainView: 1 },
          cwd: '/home/user/.whaleisle/bots/bot-1',
          presentation: { owner: 'dsh-bots:home', title: '剁椒鱼头' },
        },
      },
      phase: 'ready',
      projectionsBySession: {},
    })
    b.ctx.provide('sessions', { list: sessionsList } as never)
    await Promise.resolve()
    expect(gitStatus).not.toHaveBeenCalled()
    await b.fiber.dispose()
  })

  it('deduplicates setActiveCwd by canonicalCwd within the 15s TTL across same-workspace switches', async () => {
    const gitStatus = vi.fn(async () => null)
    const gitFetchForStatus = vi.fn(async () => null)
    const gitReadPullRequest = vi.fn(async () => ({ ok: true, pr: null }))
    Object.assign(window, { shell: { gitStatus, gitFetchForStatus, gitReadPullRequest } })
    const b = await bench()
    const s1 = 's-same-repo-1' as SessionId
    const s2 = 's-same-repo-2' as SessionId
    const sessionsList = createSnapshotStore<SessionListState>({
      ids: [s1, s2],
      byId: {
        [s1]: { id: s1, displayTitle: 'One', running: false, blank: false, updatedAt: 1, retainedBy: { mainView: 1 }, cwd: 'C:\\Repo\\App\\' },
        [s2]: { id: s2, displayTitle: 'Two', running: false, blank: false, updatedAt: 2, retainedBy: {}, cwd: 'c:/Repo/App' },
      },
      phase: 'ready',
      projectionsBySession: {},
    })
    b.ctx.provide('sessions', { list: sessionsList } as never)
    await waitFor(() => { expect(gitStatus).toHaveBeenCalledTimes(1) })

    // Switch to another session in the same canonical workspace -> 0 extra git IPC within TTL.
    sessionsList.update((draft) => {
      draft.byId[s1] = { ...draft.byId[s1]!, retainedBy: {} }
      draft.byId[s2] = { ...draft.byId[s2]!, retainedBy: { mainView: 1 } }
    })
    await Promise.resolve()
    expect(gitStatus).toHaveBeenCalledTimes(1)
    await b.fiber.dispose()
  })
})
