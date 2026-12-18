import { useEffect, useRef, useState, type ReactNode } from 'react'
import { IconCloseOutline16, StateDot, Toast } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { FIT_SETTLE_MS, hostHasFitSize } from './fit.ts'
import {
  type TerminalCommandBlock,
  type TerminalOutputChannel,
  type TerminalOutputCursor,
  type TerminalSessionRecord,
} from './stores.ts'
import {
  activateTerminalTarget,
  extractTerminalLinks,
  isTerminalLinkActivation,
  type TerminalLinkMatch,
} from './links.ts'
import { NS } from './locales.ts'
import { normalizeSelection } from './selection.ts'
import type { TerminalShellInjected } from './shell.ts'
import { readXtermFont, terminalFontOptions, terminalThemeFromApp } from './terminal-theme.ts'
import { GhosttyTerminalSurface } from './ghostty/surface.ts'
import {
  isTerminalClearShortcut,
  isTerminalDrawerShortcut,
  terminalDeleteShortcutData,
  terminalNavigationShortcutData,
} from './ghostty/terminalKeyShortcuts.ts'
import css from './TerminalWorkspace.module.css'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'

export interface TerminalPaneProps {
  /** The PTY session id backing this pane. */
  id: string
  /** Session metadata (including OSC 133 command history) for this pane. */
  session?: TerminalSessionRecord | undefined
  /** Out-of-store bounded circular chunk buffer and direct PTY stream for this pane. */
  output?: TerminalOutputChannel | undefined
  /** True when this pane is the shell's active session; the surface is focused then. */
  active: boolean
  /** Mark this pane's session active without moving DOM focus onto the chrome. */
  onActivate: () => void
  /** Move keyboard focus out of the terminal textarea without closing the drawer. */
  onFocusEscape?: (() => void) | undefined
  /** Forward terminal input to the PTY. */
  onData: (bytes: string) => void
  /** Report the fitted geometry so the PTY can be resized. */
  onResize: (cols: number, rows: number) => void
  /** Current session id for composer writes; missing is a no-op. */
  sessionId: string | undefined
  /** Session cwd used to resolve relative path links. */
  cwd: string | undefined
  mentionTerminal: TerminalShellInjected['mentionTerminal']
  writeClipboard: TerminalShellInjected['writeClipboard']
  openWorkspacePath: TerminalShellInjected['openWorkspacePath']
  openLocalUrl: TerminalShellInjected['openLocalUrl']
  openExternal: TerminalShellInjected['openExternal']
  /** Dismiss the docked failure triage bar for a specific command id. */
  onDismissFailedCommand?: (commandId: string) => void
  t: PropsLocale<typeof NS>['t']
}

/**
 * One interactive pane: Ghostty Canvas surface over a PTY. The
 * out-of-store replay ring seeds the terminal with `resetAndWrite` (PTY writer
 * detached) and streams live chunks directly via `term.write()`. Ghostty owns
 * fit, 150 ms PTY resize debounce, bold-as-700, and the engine ANSI palette.
 * @param props - pane identity, output stream channel, PTY callbacks, and work-loop injects.
 * @returns the Ghostty host element and the selection action bar.
 */
export function TerminalPane({
  id, session, output, active, onActivate, onFocusEscape, onResize, sessionId, cwd,
  mentionTerminal, writeClipboard, openWorkspacePath, openLocalUrl, openExternal,
  onDismissFailedCommand, t,
  onData,
}: TerminalPaneProps): ReactNode {
  const hostRef = useRef<HTMLDivElement | null>(null)
  const termRef = useRef<GhosttyTerminalSurface | null>(null)
  const callbacksRef = useRef({
    onData, onResize, onActivate, onFocusEscape, cwd, mentionTerminal, writeClipboard, openWorkspacePath, openLocalUrl, openExternal,
  })
  callbacksRef.current = {
    onData, onResize, onActivate, onFocusEscape, cwd, mentionTerminal, writeClipboard, openWorkspacePath, openLocalUrl, openExternal,
  }
  const [selection, setSelection] = useState('')
  const [initializing, setInitializing] = useState(true)
  const [failure, setFailure] = useState<string>()
  const outputRef = useRef(output)
  outputRef.current = output
  const activeRef = useRef(active)
  activeRef.current = active

  useEffect(() => {
    const host = hostRef.current
    /* v8 ignore next -- the host ref is attached on the div this effect reads. */
    if (host === null) return
    setInitializing(true)
    setFailure(undefined)
    let cancelled = false
    let teardown: (() => void) | undefined
    const font = readXtermFont(host)
    const setupFont = terminalFontOptions(font.fontFamily, font.fontSize)
    function handleBeforeKey(event: KeyboardEvent): boolean {
      // Ctrl/Cmd+` toggles the terminal drawer even from terminal focus:
      // refuse the key (the surface suppresses its keyup release) and let it
      // bubble to the titlebar window listener, which toggles and calls
      // preventDefault.
      if (isTerminalDrawerShortcut(event)) return false
      const navigationData = terminalNavigationShortcutData(event)
      if (navigationData !== null) {
        event.preventDefault()
        event.stopPropagation()
        callbacksRef.current.onData(navigationData)
        return false
      }
      const deleteData = terminalDeleteShortcutData(event)
      if (deleteData !== null) {
        event.preventDefault()
        event.stopPropagation()
        callbacksRef.current.onData(deleteData)
        return false
      }
      if (!isTerminalClearShortcut(event)) return true
      event.preventDefault()
      event.stopPropagation()
      callbacksRef.current.onData('\u000c')
      return false
    }
    void GhosttyTerminalSurface.create(host, {
      theme: terminalThemeFromApp(host),
      font: setupFont,
      onData: (bytes) => { callbacksRef.current.onData(bytes) },
      onResize: (cols, rows) => { callbacksRef.current.onResize(cols, rows) },
      onSelectionChange: () => {
        setSelection(normalizeSelection(termRef.current?.getSelection() ?? ''))
      },
      onCopy: (text) => { void callbacksRef.current.writeClipboard(text) },
      beforeKey: (event) => handleBeforeKey(event),
      inputLabel: t('input.label'),
      focusEscapeHint: t('focus.escapeHint'),
      onFocusEscape: () => {
        if (callbacksRef.current.onFocusEscape !== undefined) {
          callbacksRef.current.onFocusEscape()
          return
        }
        host.closest<HTMLElement>('[role="group"]')?.focus()
      },
      onLinkActivate: (text, event) => {
        if (!isTerminalLinkActivation(event)) return
        activateTerminalTarget(text, callbacksRef.current.cwd, callbacksRef.current)
      },
    }).then((terminal) => {
      if (cancelled) {
        terminal.dispose()
        return
      }
      terminal.setTheme(terminalThemeFromApp(host))
      termRef.current = terminal
      setInitializing(false)
      let cursor: TerminalOutputCursor = { epoch: 0, offset: 0 }
      let offOutput: (() => void) | undefined
      const channel = outputRef.current
      if (channel !== undefined) {
        const replay = channel.readReplay()
        if (replay.text.length > 0) terminal.resetAndWrite(replay.text)
        cursor = replay.cursor
        offOutput = channel.subscribe((event) => {
          if (cancelled) return
          if (event.kind === 'reset') {
            terminal.resetAndWrite('')
            cursor = { epoch: event.epoch, offset: event.offset }
            return
          }
          if (cursor.epoch === event.epoch && cursor.offset === event.prevOffset) {
            terminal.write(event.data)
            cursor = { epoch: event.epoch, offset: event.nextOffset }
            return
          }
          const delta = channel.readSince(cursor)
          if (delta.reset) terminal.resetAndWrite(delta.text)
          else if (delta.text.length > 0) terminal.write(delta.text)
          cursor = delta.cursor
        })
      }
      let focusFrame: number | null = null
      if (activeRef.current) {
        focusFrame = window.requestAnimationFrame(() => {
          focusFrame = null
          /* v8 ignore next -- teardown cancels this frame before it runs. */
          if (!cancelled) terminal.focus()
        })
      }
      let themeFrame: number | null = null
      const scheduleTheme = (): void => {
        if (themeFrame !== null) return
        themeFrame = window.requestAnimationFrame(() => {
          themeFrame = null
          /* v8 ignore next -- teardown cancels this frame before it runs. */
          if (!cancelled) terminal.setTheme(terminalThemeFromApp(host))
        })
      }
      const themeObserver = new MutationObserver(scheduleTheme)
      themeObserver.observe(host.ownerDocument.documentElement, {
        attributes: true,
        attributeFilter: ['class', 'style'],
      })
      themeObserver.observe(host.ownerDocument.body, {
        attributes: true,
        // The presenter writes the mixed surface tokens (the pane fill among
        // them) as inline custom properties on body, so style must be in the
        // filter for glass-slider and wallpaper changes to reach the canvas.
        attributeFilter: ['data-ds-dark-theme', 'style'],
      })
      const fitTimer = window.setTimeout(() => {
        const activeTerminal = termRef.current
        /* v8 ignore next -- teardown clears this timer when it nulls termRef. */
        if (activeTerminal === null) return
        // Do not fit a collapsed or not-yet-laid-out pane: Ghostty's default
        // grid would otherwise be reported to the PTY as a spurious resize.
        if (!hostHasFitSize(host)) return
        const wasAtBottom = activeTerminal.isAtBottom()
        activeTerminal.fit()
        if (wasAtBottom) activeTerminal.scrollToBottom()
      }, FIT_SETTLE_MS)
      teardown = () => {
        window.clearTimeout(fitTimer)
        if (themeFrame !== null) {
          window.cancelAnimationFrame(themeFrame)
          themeFrame = null
        }
        if (focusFrame !== null) {
          window.cancelAnimationFrame(focusFrame)
          focusFrame = null
        }
        offOutput?.()
        offOutput = undefined
        themeObserver.disconnect()
        /* v8 ignore next -- a replaced surface already cleared this ref. */
        if (termRef.current === terminal) termRef.current = null
        terminal.dispose()
      }
      /* v8 ignore next -- unmount during the create then() after teardown is assigned. */
      if (cancelled) teardown()
    }).catch((error: unknown) => {
      /* v8 ignore next -- cancelled create failures are dropped like Ghostty. */
      if (cancelled) return
      const message =
        error instanceof Error ? error.message : 'Unable to initialize libghostty-vt'
      setInitializing(false)
      setFailure(message)
    })
    return () => {
      cancelled = true
      teardown?.()
    }
    // The terminal instance is per-pane: rebuild when the pane id or output channel changes.
  }, [id, output])

  useEffect(() => {
    if (!active) return
    const term = termRef.current
    /* v8 ignore next -- the instance effect assigns termRef before this focus effect. */
    if (term === null) return
    const frame = requestAnimationFrame(() => { term.focus() })
    return () => { cancelAnimationFrame(frame) }
  }, [active, id])

  const link: TerminalLinkMatch | undefined = selection.length === 0
    ? undefined
    : extractTerminalLinks(selection)[0]
  const openLabel = link?.kind === 'url' ? t('action.openLink') : t('action.openPath')

  const latestCompleted: TerminalCommandBlock | undefined = (() => {
    const commands = session?.commands
    if (!commands || commands.length === 0) return undefined
    for (let index = commands.length - 1; index >= 0; index -= 1) {
      const candidate = commands[index]
      if (candidate?.phase === 'end') return candidate
    }
    return undefined
  })()
  const failedCommand = latestCompleted !== undefined
    && typeof latestCompleted.exitCode === 'number'
    && latestCompleted.exitCode !== 0
    && session?.dismissedCommandId !== latestCompleted.id
    ? latestCompleted
    : undefined

  const attachFailedCommand = (askToFix: boolean): void => {
    /* v8 ignore next -- the buttons are disabled when sessionId or failedCommand is missing. */
    if (sessionId === undefined || failedCommand === undefined) return
    mentionTerminal(sessionId, {
      command: failedCommand.command,
      cwd: failedCommand.cwd || cwd,
      exitCode: failedCommand.exitCode,
      output: failedCommand.outputTail,
      askToFix,
    })
  }

  return (
    <div className={css.paneTerminalWrap}>
      <div className={css.paneCanvasWrap}>
        {initializing && <div className={css.panePending} role="status" aria-label={t('loading')}><StateDot state="ongoing" size={28} /></div>}
        {active && failure !== undefined && <Toast key={failure} tone="error" text={t('error.initialize', { message: failure })} holdMs={null} dismissLabel={t('dismissFeedback')} onDone={() => { setFailure(undefined) }} />}
        <div
          ref={hostRef}
          // The `xterm` class declares the terminal input region to the shortcut
          // dispatcher's region detection (closest('.xterm') → 'terminal').
          className={`${css.paneTerminal} thread-terminal-drawer xterm`}
          data-terminal-pane={id}
          role="log"
          aria-label={id}
          onPointerDown={() => { callbacksRef.current.onActivate() }}
          onClick={(event) => { event.stopPropagation() }}
        />
        {selection.length > 0 ? (
          <div className={css.selectionBar} role="toolbar" aria-label={t('action.addToChat')}>
            <button
              type="button"
              className={css.selectionAction}
              onClick={() => { void writeClipboard(selection) }}
            >
              {t('action.copy')}
            </button>
            <button
              type="button"
              className={css.selectionAction}
              disabled={sessionId === undefined}
              onClick={() => {
                /* v8 ignore next -- the button is disabled when sessionId is missing. */
                if (sessionId === undefined) return
                mentionTerminal(sessionId, selection)
                termRef.current?.clearSelection()
                setSelection('')
              }}
            >
              {t('action.addToChat')}
            </button>
            {link !== undefined ? (
              <button
                type="button"
                className={css.selectionAction}
                onClick={() => {
                  activateTerminalTarget(selection, cwd, { openLocalUrl, openWorkspacePath, openExternal })
                }}
              >
                {openLabel}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
      {failedCommand !== undefined ? (
        <div
          className={css.failureBar}
          role="region"
          aria-label={t('action.askToFix')}
          data-testid="terminal-failure-bar"
          onClick={(event) => { event.stopPropagation() }}
          onPointerDown={(event) => { event.stopPropagation() }}
        >
          <div className={css.failureMeta}>
            <span className={css.failureBadge}>
              {t('command.exitCode', { code: String(failedCommand.exitCode) })}
            </span>
            <span className={css.failureCommand} title={failedCommand.command || t('command.unnamed')}>
              {failedCommand.command || t('command.unnamed')}
            </span>
          </div>
          <div className={css.failureActions}>
            <button
              type="button"
              className={css.failurePrimaryAction}
              disabled={sessionId === undefined}
              onClick={() => { attachFailedCommand(true) }}
            >
              {t('action.askToFix')}
            </button>
            <button
              type="button"
              className={css.failureSecondaryAction}
              disabled={sessionId === undefined}
              onClick={() => { attachFailedCommand(false) }}
            >
              {t('action.addToChat')}
            </button>
            <button
              type="button"
              className={css.failureDismiss}
              aria-label={t('action.dismiss')}
              title={t('action.dismiss')}
              onClick={() => { onDismissFailedCommand?.(failedCommand.id) }}
            >
              <IconCloseOutline16 size={12} />
            </button>
          </div>
        </div>
      ) : null}
    </div>
  )
}
