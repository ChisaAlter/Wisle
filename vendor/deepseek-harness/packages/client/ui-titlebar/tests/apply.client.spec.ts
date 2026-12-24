/** Titlebar plugin injects panel toggles into the trailing cluster at order 40. */
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import type { ShortcutCommand } from '@deepseek-ai/dsh-client-shortcuts/client'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { apply, inject } from '../src/client/index.ts'
import type { PanelTogglesInjected } from '../src/client/PanelToggles.tsx'
import { PanelToggles } from '../src/client/PanelToggles.tsx'
import { SurfacesToggleRow, TerminalToggleRow } from '../src/client/PanelToggleRow.tsx'
import type { PanelToggleRowInjected } from '../src/client/PanelToggleRow.tsx'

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
  const host = {
    getSnapshot: () => ({ value: { terminalToggle: true, surfacesToggle: true }, writable: true }),
    subscribe: () => () => {},
    set: vi.fn(async () => {}),
  }
  ctx.provide('configForms', { get: () => host } as never)
}

async function bench() {
  const ctx = new Context()
  await ctx.plugin(SlotRegistry).await()
  const slots = ctx.get('slots') as SlotRegistry
  const declaration = declare(slots)
  const layout = { toggleTerminalDrawer: vi.fn(), toggleSurfaces: vi.fn() }
  const sidebarRight = { isExpanded: vi.fn(() => false), toggleExpanded: vi.fn() }
  const shortcuts = {
    register: vi.fn((_command: ShortcutCommand) => () => {}),
    catalog: createSnapshotStore([]),
  }
  ctx.provide('layout', layout)
  ctx.provide('sidebarRight', sidebarRight as never)
  ctx.provide('shortcuts', shortcuts as never)
  ctx.provide('locale', new LocaleRuntime(ctx))
  provideSettings(ctx)
  const fiber = ctx.plugin({ inject: [...inject], apply })
  await fiber.await()
  return { ctx, slots, declaration, fiber, layout, sidebarRight, shortcuts }
}

describe('ui-titlebar apply', () => {
  it('declares only the services it uses', () => {
    expect(inject).toEqual(['slots', 'layout', 'locale', 'connection', 'remote', 'configForms', 'shortcuts'])
  })

  it('injects panel toggles into shell.titlebar.trailing at order 40', async () => {
    const b = await bench()
    const entry = b.slots.entries('shell.titlebar.trailing')[0]
    expect(entry?.component).toBe(PanelToggles)
    expect(entry?.options).toMatchObject({ id: 'panel-toggles', order: 40 })
    const injected = (entry?.inject as unknown as () => PanelTogglesInjected)()
    expect(injected.hooks.shortcuts).toBe(b.shortcuts.catalog)
    injected.toggleTerminalDrawer()
    injected.toggleSurfaces()
    expect(b.layout.toggleTerminalDrawer).toHaveBeenCalledOnce()
    expect(b.layout.toggleSurfaces).not.toHaveBeenCalled()
    expect(b.sidebarRight.toggleExpanded).toHaveBeenCalledOnce()
    const rows = b.slots.entries('settings.interface.item')
    expect(rows.map(row => row.options.id)).toEqual(['terminal-toggle', 'surfaces-toggle'])
    expect(rows[0]?.component).toBe(TerminalToggleRow)
    expect(rows[1]?.component).toBe(SurfacesToggleRow)
    const terminalInjected = (rows[0]?.inject as unknown as () => PanelToggleRowInjected)()
    const surfacesInjected = (rows[1]?.inject as unknown as () => PanelToggleRowInjected)()
    expect(terminalInjected.hooks.visible.getSnapshot()).toBe(true)
    expect(terminalInjected.hooks.shortcuts).toBe(b.shortcuts.catalog)
    expect(surfacesInjected.hooks.shortcuts).toBe(b.shortcuts.catalog)
    terminalInjected.setVisible(false)
    expect(terminalInjected.hooks.visible.getSnapshot()).toBe(false)
    surfacesInjected.setVisible(false)
    expect(surfacesInjected.hooks.visible.getSnapshot()).toBe(false)
    await b.fiber.dispose()
    expect(b.slots.entries('shell.titlebar.trailing')).toHaveLength(0)
    expect(b.slots.entries('settings.interface.item')).toHaveLength(0)
  })

  it('toggles the same expanded panel without opening a second track', async () => {
    const b = await bench()
    b.sidebarRight.isExpanded.mockReturnValue(true)
    const entry = b.slots.entries('shell.titlebar.trailing')[0]
    const injected = (entry?.inject as unknown as () => PanelTogglesInjected)()
    injected.toggleSurfaces()
    expect(b.sidebarRight.toggleExpanded).toHaveBeenCalledOnce()
    expect(b.layout.toggleSurfaces).not.toHaveBeenCalled()

    await b.fiber.dispose()
  })

  it('keeps focus and both panels behind the active dialog, then allows the same commands after dismissal', async () => {
    const b = await bench()
    try {
      const commands = b.shortcuts.register.mock.calls.map(([command]) => command)
      expect(commands.map(command => command.id)).toEqual(['surfaces.toggle', 'terminal.drawer.toggle'])
      const input = { source: 'keyboard', region: 'editable', target: null } as const
      for (const command of commands) {
        expect(command.resolve({ ...input, modal: 'settings' })).toEqual({ status: 'blocked', reason: 'modal' })
      }
      expect(b.sidebarRight.toggleExpanded).not.toHaveBeenCalled()
      expect(b.layout.toggleTerminalDrawer).not.toHaveBeenCalled()
      for (const command of commands) {
        const action = command.resolve({ ...input, modal: null })
        expect(action.status).toBe('handled')
        if (action.status === 'handled') action.run()
      }
      expect(b.sidebarRight.toggleExpanded).toHaveBeenCalledOnce()
      expect(b.layout.toggleTerminalDrawer).toHaveBeenCalledOnce()
    } finally {
      await b.fiber.dispose()
    }
  })

  it('re-registers after the declaring titlebar slot collapses and returns', async () => {
    const b = await bench()
    b.declaration()
    expect(b.slots.entries('shell.titlebar.trailing')).toHaveLength(0)
    const redeclare = declare(b.slots)
    await Promise.resolve()
    expect(b.slots.entries('shell.titlebar.trailing')[0]?.component).toBe(PanelToggles)
    expect(b.slots.entries('shell.titlebar.trailing')[0]?.options).toMatchObject({
      id: 'panel-toggles',
      order: 40,
    })
    redeclare()
    await b.fiber.dispose()
  })

  it('routes surfaces.toggle to dsh:toggle-bot-task-deck instead of toggleExpanded when rightbar is disabled', async () => {
    const b = await bench()
    const listeners: Event[] = []
    const origWindow = globalThis.window
    const mockWindow = {
      dispatchEvent: vi.fn((event: Event) => { listeners.push(event); return true }),
    }
    Object.defineProperty(globalThis, 'window', { configurable: true, value: mockWindow })
    try {
      ;(b.sidebarRight as { isRightbarDisabled?: () => boolean }).isRightbarDisabled = () => true
      const command = b.shortcuts.register.mock.calls.map(([cmd]) => cmd).find(cmd => cmd.id === 'surfaces.toggle')!
      expect(command.resolve({ source: 'keyboard', region: 'page', target: null, modal: 'other' })).toEqual({ status: 'blocked', reason: 'modal' })
      const action = command.resolve({ source: 'keyboard', region: 'page', target: null, modal: null })
      expect(action.status).toBe('handled')
      if (action.status === 'handled') action.run()
      expect(b.sidebarRight.toggleExpanded).not.toHaveBeenCalled()
      expect(listeners.map(event => event.type)).toEqual(['dsh:toggle-bot-task-deck'])
    } finally {
      if (origWindow === undefined) Reflect.deleteProperty(globalThis, 'window')
      else Object.defineProperty(globalThis, 'window', { configurable: true, value: origWindow })
      await b.fiber.dispose()
    }
  })
})
