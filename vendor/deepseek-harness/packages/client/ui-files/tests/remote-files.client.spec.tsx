// @vitest-environment jsdom
/** Regression tests for BUG-E1: remote `cloud:*` sessions route through `workspaceFiles/*` RPCs and never touch local disk. */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { SidebarRightTabRegistry } from '../../ui-sidebar-right/src/client/tab-registry.ts'
import { apply, inject } from '../src/client/index.ts'
import { SidebarFilesPanel, type SidebarFilesPanelProps } from '../src/client/FilesPanel.tsx'
import { FilePreview } from '../src/client/FilePreview.tsx'
import { en } from '../src/client/locales.ts'
import {
  isRemoteFilesSession,
  readFilesShell,
  remoteListDir,
  remoteReadFile,
  remoteReadFileMedia,
  remoteStatFile,
  type WorkspaceFilesTransportRpc,
} from '../src/client/shell.ts'

const REMOTE_SID = 'cloud:spc_hub_qa:peer~mch_00000000000000000000000000001111~sess_win_api_1' as SessionId
const LOCAL_SID = 'local-sess-1' as SessionId
const WIN_CWD = 'C:\\Users\\dev\\win-service-api'
const t: PropsLocale<'files'>['t'] = key => (en as Record<string, string>)[key] ?? key

afterEach(() => {
  cleanup()
  delete (window as Window & { shell?: unknown }).shell
  delete (window as Window & { __DSH_TRANSPORT__?: unknown }).__DSH_TRANSPORT__
})

describe('ui-files remote workspaceFiles RPC routing (BUG-E1)', () => {
  it('classifies cloud:* and cloud provenance sessions as remote', () => {
    expect(isRemoteFilesSession(REMOTE_SID)).toBe(true)
    expect(isRemoteFilesSession('local-1', { backend: 'cloud' })).toBe(true)
    expect(isRemoteFilesSession('local-1', { shareSource: 'live-peer' })).toBe(true)
    expect(isRemoteFilesSession('local-1', { shareSource: 'cloud-sandbox' })).toBe(true)
    expect(isRemoteFilesSession('local-1', { backend: 'local' })).toBe(false)
    expect(isRemoteFilesSession(undefined)).toBe(false)
  })

  it('normalizes list, read, stat, and image payloads from live-peer, mock-hub, and harness hosts', async () => {
    const rpcCall = vi.fn<WorkspaceFilesTransportRpc['call']>(async (_channel, endpoint, payload) => {
      const args = (payload as { args: { workspaceFileScopeId: string; path: string } }).args
      if (endpoint === 'workspaceFiles/list') {
        if (args.path === '') {
          return {
            ok: true,
            value: {
              path: '',
              entries: [
                { name: 'src', type: 'directory' },
                { name: 'package.json', kind: 'file' },
                { name: 'ignored-socket', type: 'other' },
              ],
            },
          }
        }
        return {
          ok: true,
          value: {
            path: 'src',
            entries: [
              { name: 'config.ts', type: 'file' },
              { name: 'server.ts', kind: 'file' },
            ],
          },
        }
      }
      if (endpoint === 'workspaceFiles/read') {
        if (args.path === 'lines.txt') {
          return { ok: true, value: { path: 'lines.txt', offset: 0, lines: ['line1', 'line2'], eof: true } }
        }
        if (args.path === 'peer.txt') {
          return { ok: true, value: { content: 'peer-content', encoding: 'utf8', eof: false } }
        }
        if (args.path === 'harness.txt') {
          return { ok: true, value: { text: 'harness-text', lines: 1, offset: 1, eof: true } }
        }
        if (args.path === 'bin.dat') {
          return { ok: false, error: { code: 'workspace-file/not-text', message: 'binary' } }
        }
      }
      if (endpoint === 'workspaceFiles/stat') {
        return { ok: true, value: { path: args.path, absolutePath: `${WIN_CWD}\\${args.path}`, type: 'file', size: 42, mtimeMs: 123 } }
      }
      if (endpoint === 'workspaceFiles/readImage') {
        if (args.path === 'logo.png') {
          return { ok: true, value: { mediaType: 'image/png', data: 'AQID' } }
        }
        return { ok: false, error: { code: 'gateway/not-found', message: 'no readImage' } }
      }
      if (endpoint === 'workspaceFiles/readBytes') {
        return { ok: true, value: { data: new Uint8Array([1, 2, 3]), eof: true } }
      }
      return { ok: false, error: { code: 'unknown', message: 'unexpected' } }
    })
    const bridge = { transportRpc: () => ({ call: rpcCall }) }

    await expect(remoteListDir(REMOTE_SID, '', bridge)).resolves.toEqual({
      ok: true,
      entries: [
        { name: 'src', kind: 'directory' },
        { name: 'package.json', kind: 'file' },
      ],
    })
    await expect(remoteListDir(REMOTE_SID, 'src', bridge)).resolves.toEqual({
      ok: true,
      entries: [
        { name: 'config.ts', kind: 'file' },
        { name: 'server.ts', kind: 'file' },
      ],
    })
    await expect(remoteReadFile(REMOTE_SID, 'lines.txt', bridge)).resolves.toEqual({
      ok: true, text: 'line1\nline2', binary: false, truncated: false,
    })
    await expect(remoteReadFile(REMOTE_SID, 'peer.txt', bridge)).resolves.toEqual({
      ok: true, text: 'peer-content', binary: false, truncated: true,
    })
    await expect(remoteReadFile(REMOTE_SID, 'harness.txt', bridge)).resolves.toEqual({
      ok: true, text: 'harness-text', binary: false, truncated: false,
    })
    await expect(remoteReadFile(REMOTE_SID, 'bin.dat', bridge)).resolves.toEqual({
      ok: true, text: '', binary: true,
    })
    await expect(remoteStatFile(REMOTE_SID, 'README.md', bridge)).resolves.toEqual({
      ok: true,
      path: 'README.md',
      absolutePath: `${WIN_CWD}\\README.md`,
      type: 'file',
      size: 42,
      mtimeMs: 123,
    })
    await expect(remoteReadFileMedia(REMOTE_SID, 'logo.png', bridge)).resolves.toEqual({
      ok: true, mime: 'image/png', base64: 'AQID', truncated: false,
    })
    await expect(remoteReadFileMedia(REMOTE_SID, 'fallback.webp', bridge)).resolves.toEqual({
      ok: true, mime: 'image/webp', base64: 'AQID', truncated: false,
    })
  })

  it('never calls local window.shell.* for cloud:* sessions and fails closed on mutations', async () => {
    const localListDir = vi.fn(async () => ({ ok: true, entries: [{ name: 'LOCAL_SECRET.txt', kind: 'file' as const }] }))
    const localReadFile = vi.fn(async () => ({ ok: true, text: 'LOCAL_DISK_LEAK' }))
    const localWriteFile = vi.fn(async () => ({ ok: true }))
    const localShowInFolder = vi.fn(async () => ({ ok: true }))
    const localSearchFiles = vi.fn(async () => ({ ok: true, files: ['LOCAL_SECRET.txt'] }))
    ;(window as Window & { shell?: unknown }).shell = {
      listDir: localListDir,
      readFile: localReadFile,
      writeFile: localWriteFile,
      showItemInFolder: localShowInFolder,
      searchFiles: localSearchFiles,
    }

    const remoteRpcCall = vi.fn<WorkspaceFilesTransportRpc['call']>(async (_ch, endpoint, payload) => {
      const args = (payload as { args: { workspaceFileScopeId: string; path: string } }).args
      if (endpoint === 'workspaceFiles/list') {
        return { ok: true, value: { path: args.path, entries: [{ name: 'README.md', type: 'file' }] } }
      }
      if (endpoint === 'workspaceFiles/read') {
        return { ok: true, value: { text: '# Remote README', eof: true } }
      }
      return { ok: false, error: { code: 'unsupported', message: 'unsupported' } }
    })
    ;(window as Window & { __DSH_TRANSPORT__?: unknown }).__DSH_TRANSPORT__ = { rpc: { call: remoteRpcCall } }

    const shell = readFilesShell({
      resolveRemoteScope: (cwd, sid) => (sid?.startsWith('cloud:') ? sid : (cwd === WIN_CWD ? REMOTE_SID : undefined)),
    })

    // Remote calls hit __DSH_TRANSPORT__ and NEVER window.shell
    const listRes = await shell.listDir('/colliding-local-path', '', REMOTE_SID)
    expect(listRes).toEqual({ ok: true, entries: [{ name: 'README.md', kind: 'file' }] })
    const readRes = await shell.readFile(WIN_CWD, 'README.md')
    expect(readRes).toEqual({ ok: true, text: '# Remote README', binary: false, truncated: false })
    const writeRes = await shell.writeFile(WIN_CWD, 'README.md', 'mutated')
    expect(writeRes.ok).toBe(false)
    expect(writeRes.code).toBe('remote/read-only')
    const showRes = await shell.showItemInFolder?.(WIN_CWD, 'README.md')
    expect(showRes?.ok).toBe(false)
    const searchRes = await shell.searchFiles?.(WIN_CWD, { query: 'README' })
    expect(searchRes?.ok).toBe(false)

    expect(localListDir).not.toHaveBeenCalled()
    expect(localReadFile).not.toHaveBeenCalled()
    expect(localWriteFile).not.toHaveBeenCalled()
    expect(localShowInFolder).not.toHaveBeenCalled()
    expect(localSearchFiles).not.toHaveBeenCalled()

    // Local session still uses window.shell normally
    const localRes = await shell.listDir('/Users/me/local-repo', '', LOCAL_SID)
    expect(localRes).toEqual({ ok: true, entries: [{ name: 'LOCAL_SECRET.txt', kind: 'file' }] })
    expect(localListDir).toHaveBeenCalledExactlyOnceWith('/Users/me/local-repo', '')
  })

  it('renders remote directory tree, expands nested folders, and hides local-only CRUD in SidebarFilesPanel via apply()', async () => {
    const localListDir = vi.fn(async () => ({ ok: false, message: 'ENOENT on macOS for C:\\Users\\dev\\win-service-api' }))
    const localSearchFiles = vi.fn(async () => ({ ok: false, message: 'ENOENT' }))
    ;(window as Window & { shell?: unknown }).shell = {
      listDir: localListDir,
      readFile: vi.fn(async () => ({ ok: false, message: 'ENOENT' })),
      writeFile: vi.fn(async () => ({ ok: false, message: 'ENOENT' })),
      createFile: vi.fn(async () => ({ ok: true })),
      createDir: vi.fn(async () => ({ ok: true })),
      searchFiles: localSearchFiles,
      searchContent: vi.fn(async () => ({ ok: true, results: [] })),
    }

    const rpcCalls: Array<{ endpoint: string; scopeId: string; path: string }> = []
    ;(window as Window & { __DSH_TRANSPORT__?: unknown }).__DSH_TRANSPORT__ = {
      rpc: {
        call: vi.fn<WorkspaceFilesTransportRpc['call']>(async (_ch, endpoint, payload) => {
          const args = (payload as { args: { workspaceFileScopeId: string; path: string } }).args
          rpcCalls.push({ endpoint, scopeId: args.workspaceFileScopeId, path: args.path })
          if (endpoint === 'workspaceFiles/list' && args.path === '') {
            return {
              ok: true,
              value: {
                path: '',
                entries: [
                  { name: 'src', type: 'directory' },
                  { name: 'package.json', type: 'file' },
                  { name: 'README.md', type: 'file' },
                ],
              },
            }
          }
          if (endpoint === 'workspaceFiles/list' && args.path === 'src') {
            return {
              ok: true,
              value: {
                path: 'src',
                entries: [
                  { name: 'config.ts', type: 'file' },
                  { name: 'server.ts', type: 'file' },
                ],
              },
            }
          }
          return { ok: true, value: { path: args.path, entries: [] } }
        }),
      },
    }

    const sessionList: SessionListState = {
      ids: [REMOTE_SID, LOCAL_SID],
      byId: {
        [REMOTE_SID]: {
          id: REMOTE_SID,
          displayTitle: 'Windows API 调试会话',
          running: false,
          blank: false,
          retainedBy: { mainView: 1 },
          updatedAt: 2,
          cwd: WIN_CWD,
          backend: 'cloud',
          shareSource: 'live-peer',
        },
        [LOCAL_SID]: {
          id: LOCAL_SID,
          displayTitle: 'Local Mac',
          running: false,
          blank: false,
          retainedBy: {},
          updatedAt: 1,
          cwd: '/Users/me/local-repo',
          backend: 'local',
        },
      },
      phase: 'ready',
      projectionsBySession: {},
    }

    const ctx = new Context()
    await ctx.plugin(SlotRegistry).await()
    const slots = ctx.get('slots') as SlotRegistry
    slots.register({
      name: 'root',
      children: {
        'shell.overlay': { kind: 'list', scope: 'global' },
        'sidebar.right.pane.tab': {
          kind: 'keyed',
          scope: 'session',
          inject: { hooks: { tabInfo: () => () => ({}) } },
        },
        'sidebar.right.pane.tab.title': {
          kind: 'keyed',
          scope: 'session',
          inject: { hooks: { tabInfo: () => () => ({}) } },
        },
        'sidebar.right.tab.document.actions': {
          kind: 'list',
          scope: 'session',
          inject: { hooks: { tabInfo: () => () => ({}) } },
        },
      },
    } as never, () => null)
    ctx.provide('locale', new LocaleRuntime(ctx))
    ctx.provide('sidebarRightTabs', new SidebarRightTabRegistry(ctx))
    ctx.provide('sidebarRight', { registerCloseHandler: vi.fn(() => () => {}) })
    ctx.provide('workspaces', { openPath: vi.fn(async () => {}) })
    ctx.provide('sessions', {
      scope: () => ({}),
      list: { getSnapshot: () => sessionList },
    })
    const fiber = ctx.plugin({ inject: [...inject], apply })
    await fiber.await()

    const injected = (slots.entries('sidebar.right.pane.tab')[0]?.inject as unknown as () => SidebarFilesPanelProps)()
    const useSessions: SidebarFilesPanelProps['useSessions'] = selector => selector(sessionList)

    render(
      <SidebarFilesPanel
        {...injected}
        sessionId={REMOTE_SID}
        useSessions={useSessions}
        t={t}
      />,
    )

    // Root entries appear via remote workspaceFiles/list
    expect(await screen.findByText('src')).toBeTruthy()
    expect(screen.getByText('package.json')).toBeTruthy()
    expect(screen.getByText('README.md')).toBeTruthy()
    expect(localListDir).not.toHaveBeenCalled()

    // Local-only create buttons and content-search toggle are hidden for remote sessions
    expect(screen.queryByRole('button', { name: en['crud.newFile'] })).toBeNull()
    expect(screen.queryByRole('button', { name: en['crud.newFolder'] })).toBeNull()
    expect(document.querySelector('[data-files-mode-toggle]')).toBeNull()

    // Expanding `src` calls remote workspaceFiles/list for `src`
    fireEvent.click(screen.getByText('src'))
    expect(await screen.findByText('config.ts')).toBeTruthy()
    expect(screen.getByText('server.ts')).toBeTruthy()
    expect(localListDir).not.toHaveBeenCalled()
    expect(rpcCalls).toEqual([
      { endpoint: 'workspaceFiles/list', scopeId: REMOTE_SID, path: '' },
      { endpoint: 'workspaceFiles/list', scopeId: REMOTE_SID, path: 'src' },
    ])

    // File search uses remote BFS listing instead of local window.shell.searchFiles
    const searchInput = screen.getByLabelText(en.search)
    fireEvent.change(searchInput, { target: { value: 'server' } })
    await waitFor(() => {
      expect(screen.getByText('src/server.ts')).toBeTruthy()
    })
    expect(localSearchFiles).not.toHaveBeenCalled()

    await fiber.dispose()
  })

  it('hides the always-disabled Save button and marks editor read-only for remote cloud:* file previews', async () => {
    const sessionList: SessionListState = {
      ids: [REMOTE_SID, LOCAL_SID],
      byId: {
        [REMOTE_SID]: {
          id: REMOTE_SID,
          displayTitle: 'Windows API',
          running: false,
          blank: false,
          retainedBy: { mainView: 1 },
          updatedAt: 2,
          cwd: WIN_CWD,
          backend: 'cloud',
          shareSource: 'live-peer',
        },
        [LOCAL_SID]: {
          id: LOCAL_SID,
          displayTitle: 'Local Mac',
          running: false,
          blank: false,
          retainedBy: {},
          updatedAt: 1,
          cwd: '/Users/me/local-repo',
          backend: 'local',
        },
      },
      phase: 'ready',
      projectionsBySession: {},
    }
    const useSessions: SidebarFilesPanelProps['useSessions'] = selector => selector(sessionList)
    const commonProps = {
      useSessions,
      relativePath: 'README.md',
      active: true,
      onDirtyChange: vi.fn(),
      readBuffer: () => undefined,
      writeBuffer: vi.fn(),
      registerSave: vi.fn(),
      listDir: vi.fn(async () => ({ ok: true, entries: [] })),
      readFile: vi.fn(async () => ({ ok: true, text: '# Hello remote', binary: false, truncated: false })),
      readFileMedia: vi.fn(async () => ({ ok: false, message: 'not image' })),
      writeFile: vi.fn(async () => ({ ok: false, code: 'remote/read-only', message: 'read-only' })),
      mentionFile: vi.fn(),
      t,
    }

    const remoteView = render(<FilePreview {...commonProps} sessionId={REMOTE_SID} />)
    const remoteTextarea = await screen.findByLabelText<HTMLTextAreaElement>('README.md')
    expect(remoteTextarea.readOnly).toBe(true)
    expect(screen.getByRole('button', { name: en['preview.render'] })).toBeTruthy()
    expect(screen.getByRole('button', { name: en['preview.wrap'] })).toBeTruthy()
    expect(screen.queryByRole('button', { name: en['preview.save'] })).toBeNull()
    remoteView.unmount()

    render(<FilePreview {...commonProps} sessionId={LOCAL_SID} />)
    expect(await screen.findByRole('button', { name: en['preview.save'] })).toBeTruthy()
  })
})
