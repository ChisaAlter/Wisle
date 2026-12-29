/**
 * Terminal session store: one handle owns one session table. Split honors
 * MAX_TERMINALS_PER_GROUP. Separate handles do not share sessions.
 */
import { describe, expect, it, vi } from 'vitest'
import {
  acquireCreate,
  BUFFER_REALIGN_WINDOW,
  clearTerminalOutput,
  createTerminalOutputChannel,
  createTerminalSessionStore,
  MAX_TERMINAL_BUFFER,
  MAX_TERMINALS_PER_GROUP,
  realignBufferStart,
  releaseCreate,
  sessionBuffer,
  terminalOutputOf,
} from '../src/client/stores.ts'

function sameHandleShells() {
  const instance = createTerminalSessionStore().create('session-1')
  return { drawer: instance, surface: instance }
}

describe('createTerminalSessionStore', () => {
  it('starts with no sessions and an empty active id', () => {
    const { store } = createTerminalSessionStore().create('session-1')
    expect(store.getSnapshot()).toEqual({
      sessions: [],
      activeId: '',
      groups: [],
      createFailed: false,
    })
  })

  it('routes output only while a conversation owns terminals, including after closing and reopening', () => {
    const handle = createTerminalSessionStore()
    const empty = handle.create('empty')
    const background = handle.create('background')
    const readEmpty = vi.spyOn(empty, 'getSnapshot')
    const readBackground = vi.spyOn(background, 'getSnapshot')

    background.actions.newTerminal('one', '/work')
    background.actions.split('two', '/work', 'vertical')
    handle.dispatchExit('one')
    expect(handle.dispatchData('two', 'still running', 1)).toBe(1)
    expect(terminalOutputOf(background.actions, 'two')?.readText()).toBe('still running')
    expect(readEmpty).not.toHaveBeenCalled()

    background.actions.close('two')
    readBackground.mockClear()
    expect(handle.dispatchData('two', 'late output', 2)).toBe(0)
    expect(readBackground).not.toHaveBeenCalled()

    background.actions.split('three', '/work', 'horizontal')
    expect(handle.dispatchData('three', 'reopened', 3)).toBe(3)
    handle.dispatchExit('three')
    readBackground.mockClear()
    expect(handle.dispatchData('three', 'late exit', 4)).toBe(0)
    expect(readBackground).not.toHaveBeenCalled()
  })

  it('keeps two handles on independent session tables', () => {
    const drawer = createTerminalSessionStore().create('session-1')
    const surface = createTerminalSessionStore().create('session-1')
    drawer.actions.newTerminal('term-a', '/work')
    drawer.actions.setSize('term-a', 120, 40)
    surface.actions.activate('term-a')

    expect(drawer.store.getSnapshot().activeId).toBe('term-a')
    expect(drawer.store.getSnapshot().sessions[0]).toEqual({
      id: 'term-a',
      cwd: '/work',
      cols: 120,
      rows: 40,
    })
    expect(surface.store.getSnapshot().sessions).toHaveLength(0)
    expect(surface.store.getSnapshot().activeId).toBe('')
  })

  it('refuses split once the active group reaches MAX_TERMINALS_PER_GROUP', () => {
    const { store, actions } = createTerminalSessionStore().create('session-1')
    actions.newTerminal('t1', '/work')
    for (let index = 2; index <= MAX_TERMINALS_PER_GROUP; index += 1) {
      actions.split(`t${index}`, '/work', 'horizontal')
    }
    expect(store.getSnapshot().sessions).toHaveLength(MAX_TERMINALS_PER_GROUP)
    expect(store.getSnapshot().groups[0]?.terminalIds).toHaveLength(MAX_TERMINALS_PER_GROUP)

    actions.split('overflow', '/work', 'horizontal')
    expect(store.getSnapshot().sessions).toHaveLength(MAX_TERMINALS_PER_GROUP)
    expect(store.getSnapshot().sessions.some(session => session.id === 'overflow')).toBe(false)
    expect(store.getSnapshot().activeId).toBe(`t${MAX_TERMINALS_PER_GROUP}`)
  })

  it('newTerminal opens a separate group so split can continue', () => {
    const { store, actions } = createTerminalSessionStore().create('session-1')
    actions.newTerminal('t1', '/work')
    actions.split('t2', '/work', 'horizontal')
    actions.newTerminal('n3', '/work')
    expect(store.getSnapshot().groups).toHaveLength(2)
    expect(store.getSnapshot().activeId).toBe('n3')
    expect(store.getSnapshot().groups[1]?.splitDirection).toBeUndefined()
    actions.split('t4', '/work', 'horizontal')
    expect(store.getSnapshot().groups[1]?.terminalIds).toEqual(['n3', 't4'])
  })

  it('stores vertical splitDirection and omits it for a horizontal split', () => {
    const { store, actions } = createTerminalSessionStore().create('session-1')
    actions.newTerminal('t1', '/work')
    expect(store.getSnapshot().groups[0]?.splitDirection).toBeUndefined()
    actions.split('t2', '/work', 'vertical')
    expect(store.getSnapshot().groups[0]?.splitDirection).toBe('vertical')
    expect(store.getSnapshot().groups[0]?.terminalIds).toEqual(['t1', 't2'])
    actions.close('t2')
    actions.split('n3', '/work', 'horizontal')
    expect(store.getSnapshot().groups[0]?.splitDirection).toBeUndefined()
    expect(store.getSnapshot().groups[0]?.terminalIds).toEqual(['t1', 'n3'])
  })

  it('split with no sessions opens the first group and ignores direction', () => {
    const { store, actions } = createTerminalSessionStore().create('session-1')
    actions.split('t1', '/work', 'vertical')
    expect(store.getSnapshot().sessions).toHaveLength(1)
    expect(store.getSnapshot().groups[0]?.terminalIds).toEqual(['t1'])
    expect(store.getSnapshot().groups[0]?.splitDirection).toBeUndefined()
  })

  it('close removes the session and activates a neighbor', () => {
    const { store, actions } = createTerminalSessionStore().create('session-1')
    actions.newTerminal('t1', '/work')
    actions.split('t2', '/work', 'horizontal')
    actions.close('t2')
    expect(store.getSnapshot().sessions.map(session => session.id)).toEqual(['t1'])
    expect(store.getSnapshot().activeId).toBe('t1')
    actions.close('t1')
    expect(store.getSnapshot()).toEqual({ sessions: [], activeId: '', groups: [], createFailed: false })
  })

  it('shares one in-flight create lock across two shells on the same actions object', () => {
    const { drawer, surface } = sameHandleShells()
    expect(acquireCreate(drawer.actions)).toBe(true)
    expect(acquireCreate(surface.actions)).toBe(false)
    releaseCreate(drawer.actions)
    expect(acquireCreate(surface.actions)).toBe(true)
    releaseCreate(surface.actions)
  })

  it('does not share the create lock across different handles', () => {
    const drawer = createTerminalSessionStore().create('session-1')
    const surface = createTerminalSessionStore().create('session-1')
    expect(acquireCreate(drawer.actions)).toBe(true)
    expect(acquireCreate(surface.actions)).toBe(true)
    releaseCreate(drawer.actions)
    releaseCreate(surface.actions)
  })

  it('keeps high-frequency PTY output out of React store state and snapshots', () => {
    const handle = createTerminalSessionStore()
    const instance = handle.create('session-1')
    instance.actions.newTerminal('t1', '/work')
    const listener = vi.fn()
    const unsubscribe = instance.subscribe(listener)
    const beforeSnapshot = instance.getSnapshot()

    expect(handle.dispatchData('t1', 'chunk-1\n', 1)).toBe(1)
    expect(handle.dispatchData('t1', 'chunk-2\n', 2)).toBe(2)

    expect(listener).not.toHaveBeenCalled()
    expect(instance.getSnapshot()).toBe(beforeSnapshot)
    expect(terminalOutputOf(instance.actions, 't1')?.readText()).toBe('chunk-1\nchunk-2\n')
    unsubscribe()
  })

  it('caps the retained circular chunk buffer at MAX_TERMINAL_BUFFER and drops from the head', () => {
    const handle = createTerminalSessionStore()
    const instance = handle.create('session-1')
    instance.actions.newTerminal('t1', '/work')
    const channel = terminalOutputOf(instance.actions, 't1')!
    expect(handle.dispatchData('t1', 'under', 1)).toBe(1)
    expect(channel.readText()).toBe('under')
    expect(handle.dispatchData('t1', 'x'.repeat(MAX_TERMINAL_BUFFER - 5), 2)).toBe(2)
    expect(channel.readText()).toHaveLength(MAX_TERMINAL_BUFFER)
    expect(handle.dispatchData('t1', 'YZ', 3)).toBe(3)
    const buffer = channel.readText()
    expect(buffer).toHaveLength(MAX_TERMINAL_BUFFER)
    expect(buffer.endsWith('YZ')).toBe(true)
    expect(buffer.startsWith('under')).toBe(false)
  })

  it('realigns the overflow cut to the next line start near the cap cut', () => {
    const handle = createTerminalSessionStore()
    const instance = handle.create('session-1')
    instance.actions.newTerminal('t1', '/work')
    handle.dispatchData('t1', 'ab\nrest', 1)
    handle.dispatchData('t1', 'y'.repeat(MAX_TERMINAL_BUFFER - 5), 2)
    const buffer = terminalOutputOf(instance.actions, 't1')?.readText() ?? ''
    expect(buffer.startsWith('rest')).toBe(true)
    expect(buffer.includes('\n')).toBe(false)
  })

  it('realigns the overflow cut to the next escape when no newline is near', () => {
    const handle = createTerminalSessionStore()
    const instance = handle.create('session-1')
    instance.actions.newTerminal('t1', '/work')
    handle.dispatchData('t1', 'ab\u001b[0m', 1)
    handle.dispatchData('t1', 'y'.repeat(MAX_TERMINAL_BUFFER - 4), 2)
    const buffer = terminalOutputOf(instance.actions, 't1')?.readText() ?? ''
    expect(buffer.startsWith('\u001b[0m')).toBe(true)
  })

  it('dispatches PTY data and exit once to the shared instance', () => {
    const handle = createTerminalSessionStore()
    const instance = handle.create('session-1')
    instance.actions.newTerminal('pty-1', '/work')
    expect(handle.dispatchData('pty-1', 'hello', 1)).toBe(1)
    expect(handle.dispatchData('pty-1', '!', 2)).toBe(2)
    expect(terminalOutputOf(instance.actions, 'pty-1')?.readText()).toBe('hello!')
    handle.dispatchExit('pty-1')
    expect(instance.getSnapshot().sessions).toHaveLength(0)
  })

  it('clears retained output and emits reset events without mutating React state', () => {
    const handle = createTerminalSessionStore()
    const instance = handle.create('session-1')
    instance.actions.newTerminal('pty-1', '/work')
    const channel = terminalOutputOf(instance.actions, 'pty-1')!
    const events: string[] = []
    channel.subscribe((event) => {
      events.push(event.kind === 'reset' ? `reset:${event.epoch}` : `data:${event.data}`)
    })
    handle.dispatchData('pty-1', 'before', 1)
    handle.clearOutput('pty-1')
    expect(channel.readText()).toBe('')
    handle.dispatchData('pty-1', 'after', 2)
    expect(channel.readText()).toBe('after')
    clearTerminalOutput(instance.actions, 'pty-1')
    expect(channel.readText()).toBe('')
    expect(events).toEqual(['data:before', 'reset:1', 'data:after', 'reset:2'])
  })

  it('supports incremental readSince and reset fallback past 256KiB rollover', () => {
    const channel = createTerminalOutputChannel(64)
    channel.append('aaaa')
    const initial = channel.readReplay()
    expect(initial).toEqual({ text: 'aaaa', cursor: { epoch: 0, offset: 4 } })

    channel.append('bbbb')
    const delta = channel.readSince(initial.cursor)
    expect(delta).toEqual({ reset: false, text: 'bbbb', cursor: { epoch: 0, offset: 8 } })
    expect(channel.readSince(delta.cursor)).toEqual({ reset: false, text: '', cursor: { epoch: 0, offset: 8 } })

    channel.append('c'.repeat(100))
    const rolled = channel.readSince(initial.cursor)
    expect(rolled.reset).toBe(true)
    expect(rolled.text).toHaveLength(64)
    expect(rolled.cursor.offset).toBe(108)
  })

  it('reports nothing consumed for an id no instance owns', () => {
    const handle = createTerminalSessionStore()
    const instance = handle.create('session-1')
    instance.actions.newTerminal('pty-1', '/work')
    // A frame for a session this handle never opened must stay unacknowledged,
    // so the main process keeps the backend paused instead of queuing output
    // nobody stores.
    expect(handle.dispatchData('pty-other', 'orphan', 7)).toBe(0)
    expect(terminalOutputOf(instance.actions, 'pty-1')?.readText()).toBe('')
  })

  it('reports the sequence only for instances that actually stored the frame', () => {
    const handle = createTerminalSessionStore()
    const owner = handle.create('session-1')
    const idle = handle.create('session-1')
    owner.actions.newTerminal('pty-1', '/work')
    expect(handle.dispatchData('pty-1', 'owned', 3)).toBe(3)
    expect(terminalOutputOf(owner.actions, 'pty-1')?.readText()).toBe('owned')
    expect(idle.getSnapshot().sessions).toHaveLength(0)
  })
})

describe('realignBufferStart', () => {
  it('prefers the earliest clean boundary within the window', () => {
    expect(realignBufferStart('ab\ncd\u001bef', 1)).toBe(3)
    expect(realignBufferStart('ab\u001bcd\nef', 1)).toBe(2)
  })

  it('falls back to the raw cut when no boundary is within the window', () => {
    const far = 'x'.repeat(BUFFER_REALIGN_WINDOW + 10)
    expect(realignBufferStart(`${far}\n`, 0)).toBe(0)
    expect(realignBufferStart(`${far}\u001b`, 0)).toBe(0)
    expect(realignBufferStart('plain text only', 3)).toBe(3)
  })
})

describe('sessionBuffer', () => {
  it('returns the channel text, string fallback, or empty string when missing', () => {
    expect(sessionBuffer(undefined)).toBe('')
    expect(sessionBuffer('hello')).toBe('hello')
    const channel = createTerminalOutputChannel()
    channel.append('streamed')
    expect(sessionBuffer(channel)).toBe('streamed')
  })
})

describe('OSC 133 command blocks', () => {
  it('records command start/end events, updates latestExitCode, caps history at 50, and supports dismissal', () => {
    const handle = createTerminalSessionStore()
    const inst = handle.create('osc-test')
    inst.actions.newTerminal('pty-1', '/work')

    handle.dispatchCommand({
      id: 'pty-1',
      commandId: 'cmd-1',
      phase: 'start',
      command: 'npm test',
      cwd: '/work',
      startedAt: 1000,
      outputTail: '',
    })
    let row = inst.getSnapshot().sessions[0]!
    expect(row.hasShellIntegration).toBe(true)
    expect(row.commands).toHaveLength(1)
    expect(row.commands?.[0]?.phase).toBe('start')

    handle.dispatchCommand({
      id: 'pty-1',
      commandId: 'cmd-1',
      phase: 'end',
      command: 'npm test',
      cwd: '/work',
      startedAt: 1000,
      endedAt: 1500,
      exitCode: 1,
      outputTail: 'TypeError: boom',
    })
    row = inst.getSnapshot().sessions[0]!
    expect(row.commands).toHaveLength(1)
    expect(row.latestExitCode).toBe(1)
    expect(row.commands?.[0]?.exitCode).toBe(1)
    expect(row.commands?.[0]?.outputTail).toBe('TypeError: boom')

    inst.actions.dismissFailedCommand('pty-1', 'cmd-1')
    expect(inst.getSnapshot().sessions[0]?.dismissedCommandId).toBe('cmd-1')

    for (let i = 2; i <= 55; i += 1) {
      handle.dispatchCommand({
        id: 'pty-1',
        commandId: `cmd-${i}`,
        phase: 'end',
        command: `echo ${i}`,
        cwd: '/work',
        startedAt: 2000 + i,
        endedAt: 2001 + i,
        exitCode: 0,
        outputTail: `${i}`,
      })
    }
    row = inst.getSnapshot().sessions[0]!
    expect(row.commands).toHaveLength(50)
    expect(row.commands?.[0]?.id).toBe('cmd-6')
    expect(row.commands?.at(-1)?.id).toBe('cmd-55')
    expect(row.latestExitCode).toBe(0)
  })
})
