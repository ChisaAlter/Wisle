/** Registers the Diff page type in the right Sidebar. */
import type { Context } from '@deepseek-ai/cordis'
import { sessionWorkingDirectory } from '@deepseek-ai/dsh-api-session-controller/client/directories'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type { ShortcutCommand, ShortcutCommandId } from '@deepseek-ai/dsh-client-shortcuts/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type {} from '@deepseek-ai/dsh-client-ui-surfaces/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import { IconFilesDiffOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { DiffPanel, type DiffPanelInjected } from './DiffPanel.tsx'
import { appendToDraft } from './draft.ts'
import { en, NS, zh, type DiffKey } from './locales.ts'
import { readDiffShell, type DiffCommandAction, type DiffShellInjected } from './shell.ts'

export type { DiffPanelInjected, DiffPanelProps } from './DiffPanel.tsx'
export type { DiffKey } from './locales.ts'
export type { DiffBranchRef, DiffCommandAction, DiffFile, DiffHunk, DiffLine, DiffShellInjected, GitBranchListResult, GitDiffOptions, GitDiffResult, GitStatusEntriesResult, GitStatusEntry } from './shell.ts'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Diff surface copy. */
    diff: DiffKey
  }
}

/** The implementation identity, and the key its body registers under. */
export const DIFF_ID = '@deepseek-ai/dsh-client-ui-diff'

/** The page kind opened through the right Sidebar. */
export const DIFF_KIND = 'diff'

/** Services required by the diff plugin. */
export const inject = ['slots', 'locale', 'sidebarRightTabs', 'sessions', 'workspaces']

interface WorkspacePathOpener {
  openPath?: (path: string, options?: { sessionId?: string }) => Promise<void>
}

function isAbsolutePath(path: string): boolean {
  return path.startsWith('/') || path.startsWith('\\') || /^[A-Za-z]:[/\\]/.test(path)
}

function resolveWorkspacePath(cwd: string | undefined, path: string): string {
  if (isAbsolutePath(path) || cwd === undefined || cwd === '') return path
  const separator = /^[A-Za-z]:[/\\]/.test(cwd) && cwd.includes('\\') ? '\\' : '/'
  return `${cwd.replace(/[/\\]+$/, '')}${separator}${path.replace(/^[/\\]+/, '')}`
}

interface DiffShortcutSpec {
  id: string
  action: DiffCommandAction
  labelKey: DiffKey
  aliases: readonly string[]
  defaults: ShortcutCommand['defaults']
}

const DIFF_SHORTCUTS: readonly DiffShortcutSpec[] = [
  {
    id: 'diff.nextHunk',
    action: 'next-hunk',
    labelKey: 'shortcut.nextHunk',
    aliases: ['diff next hunk', 'next hunk'],
    defaults: {
      'desktop:macos': { code: 'ArrowDown', modifiers: ['alt'] },
      'desktop:windows': { code: 'ArrowDown', modifiers: ['alt'] },
      'desktop:linux': { code: 'ArrowDown', modifiers: ['alt'] },
      'web:macos': { code: 'ArrowDown', modifiers: ['primary', 'alt'] },
      'web:windows': { code: 'ArrowDown', modifiers: ['primary', 'alt'] },
    },
  },
  {
    id: 'diff.prevHunk',
    action: 'prev-hunk',
    labelKey: 'shortcut.prevHunk',
    aliases: ['diff previous hunk', 'previous hunk'],
    defaults: {
      'desktop:macos': { code: 'ArrowUp', modifiers: ['alt'] },
      'desktop:windows': { code: 'ArrowUp', modifiers: ['alt'] },
      'desktop:linux': { code: 'ArrowUp', modifiers: ['alt'] },
      'web:macos': { code: 'ArrowUp', modifiers: ['primary', 'alt'] },
      'web:windows': { code: 'ArrowUp', modifiers: ['primary', 'alt'] },
    },
  },
  {
    id: 'diff.nextFile',
    action: 'next-file',
    labelKey: 'shortcut.nextFile',
    aliases: ['diff next file', 'next file'],
    defaults: {
      'desktop:macos': { code: 'ArrowDown', modifiers: ['alt', 'shift'] },
      'desktop:windows': { code: 'ArrowDown', modifiers: ['alt', 'shift'] },
      'desktop:linux': { code: 'ArrowDown', modifiers: ['alt', 'shift'] },
      'web:macos': { code: 'ArrowDown', modifiers: ['primary', 'alt', 'shift'] },
      'web:windows': { code: 'ArrowDown', modifiers: ['primary', 'alt', 'shift'] },
    },
  },
  {
    id: 'diff.prevFile',
    action: 'prev-file',
    labelKey: 'shortcut.prevFile',
    aliases: ['diff previous file', 'previous file'],
    defaults: {
      'desktop:macos': { code: 'ArrowUp', modifiers: ['alt', 'shift'] },
      'desktop:windows': { code: 'ArrowUp', modifiers: ['alt', 'shift'] },
      'desktop:linux': { code: 'ArrowUp', modifiers: ['alt', 'shift'] },
      'web:macos': { code: 'ArrowUp', modifiers: ['primary', 'alt', 'shift'] },
      'web:windows': { code: 'ArrowUp', modifiers: ['primary', 'alt', 'shift'] },
    },
  },
  {
    id: 'diff.toggleStageHunk',
    action: 'toggle-stage-hunk',
    labelKey: 'shortcut.toggleStageHunk',
    aliases: ['diff stage hunk', 'stage hunk', 'unstage hunk'],
    defaults: {
      'desktop:macos': { code: 'KeyS', modifiers: ['alt'] },
      'desktop:windows': { code: 'KeyS', modifiers: ['alt'] },
      'desktop:linux': { code: 'KeyS', modifiers: ['alt'] },
      'web:macos': { code: 'KeyS', modifiers: ['primary', 'alt'] },
      'web:windows': { code: 'KeyS', modifiers: ['primary', 'alt'] },
    },
  },
  {
    id: 'diff.toggleSplit',
    action: 'toggle-split',
    labelKey: 'shortcut.toggleSplit',
    aliases: ['diff split view', 'toggle split'],
    defaults: {
      'desktop:macos': { code: 'KeyV', modifiers: ['alt', 'shift'] },
      'desktop:windows': { code: 'KeyV', modifiers: ['alt', 'shift'] },
      'desktop:linux': { code: 'KeyV', modifiers: ['alt', 'shift'] },
      'web:macos': { code: 'KeyV', modifiers: ['primary', 'alt', 'shift'] },
      'web:windows': { code: 'KeyV', modifiers: ['primary', 'alt', 'shift'] },
    },
  },
]

/**
 * Register the Diff page type, dictionaries, and its right-Sidebar body.
 * @param ctx - Client root context.
 */
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'ui-diff: dictionaries')
  const t = ctx.locale.bind(NS)

  const panels = new Map<Element, (action: DiffCommandAction) => void>()
  const registerDiffCommands = (element: HTMLElement, handler: (action: DiffCommandAction) => void): () => void => {
    panels.set(element, handler)
    return () => {
      if (panels.get(element) === handler) panels.delete(element)
    }
  }
  const resolvePanelHandler = (target: Element | null): ((action: DiffCommandAction) => void) | undefined => {
    const ancestor = target?.closest('[data-diff-panel]')
    if (ancestor !== null && ancestor !== undefined) {
      const direct = panels.get(ancestor)
      if (direct !== undefined) return direct
    }
    let fallback: ((action: DiffCommandAction) => void) | undefined
    for (const [element, handler] of panels) {
      if (element.isConnected) fallback = handler
    }
    return fallback
  }

  ctx.inject(['shortcuts'], (ctx) => {
    for (const spec of DIFF_SHORTCUTS) {
      ctx.effect(() => ctx.shortcuts.register({
        id: spec.id as ShortcutCommandId,
        label: () => t(spec.labelKey),
        aliases: spec.aliases,
        defaults: spec.defaults,
        regions: ['page'],
        modals: [],
        resolve: ({ target }) => {
          const handler = resolvePanelHandler(target)
          if (handler === undefined) return { status: 'pass' }
          return { status: 'handled', run: () => { handler(spec.action) } }
        },
      }), `ui-diff: shortcut ${spec.id}`)
    }
  })

  ctx.effect(() => ctx.sidebarRightTabs.register({
    id: DIFF_ID,
    kind: DIFF_KIND,
    priority: 'extension',
    title: () => t('type.label'),
    guide: [{
      id: 'workspace',
      order: 30,
      title: () => t('guide.title'),
      description: () => t('guide.description'),
      icon: IconFilesDiffOutlineRegular,
    }],
  }), 'ui-diff: page type')

  const injectedShell = (): DiffShellInjected => ({
    ...readDiffShell(),
    appendComposerText: (targetSessionId, text) => {
      appendToDraft(ctx, targetSessionId, text)
    },
    registerDiffCommands,
  })

  ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
    name: 'sidebar.right.pane.tab',
    key: DIFF_ID,
    locale: NS,
    inject: (sessionId): DiffPanelInjected => ({
      ...injectedShell(),
      openFile: async (relativePath) => {
        const workspaces = ctx.get('workspaces') as WorkspacePathOpener | undefined
        const openPath = workspaces?.openPath
        if (openPath === undefined) throw new Error('workspace path opener is unavailable')
        const cwd = sessionWorkingDirectory(ctx.sessions.list.getSnapshot().byId[sessionId])
        await openPath.call(workspaces, resolveWorkspacePath(cwd, relativePath), { sessionId })
      },
    }),
  }, DiffPanel)), 'ui-diff: page body')

  ctx.effect(() => ctx.slots.inject('surfaces.diff', () => ctx.slots.register({
    name: 'surfaces.diff', locale: NS, inject: injectedShell,
  }, DiffPanel)), 'ui-diff: DSHD surface')
}
