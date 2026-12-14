// @vitest-environment jsdom
import type { ComponentProps } from 'react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  PluginDetailActions,
  PluginDetailBadges,
  PluginDetailSection,
  resetPluginCapabilityStore,
  type PluginDesktopDetailInjected,
} from '../src/client/PluginDesktopDetail.tsx'
import type { PluginCapabilityInfo } from '../src/client/desktop-shell.ts'
import { en, type MarketLocaleKey } from '../src/client/locales.ts'

afterEach(() => {
  cleanup()
  resetPluginCapabilityStore()
})

const t = ((key: MarketLocaleKey, vars?: Record<string, string>): string => {
  let text: string = en[key]
  for (const [name, value] of Object.entries(vars ?? {})) text = text.replaceAll(`{${name}}`, value)
  return text
}) as never

function makeInfo(overrides: Partial<PluginCapabilityInfo> = {}): PluginCapabilityInfo {
  return {
    ok: true,
    pluginId: '@community/note-sync',
    desktopApiVersion: '1',
    hostDesktopApiVersion: '1',
    compatibility: 'compatible',
    declaredCapabilities: ['confirm', 'html-preview'],
    grantedCapabilities: [],
    toolEffects: {
      note_sync_write: 'local',
    },
    spec: 'link:/tmp/note-sync',
    isLocalDev: true,
    ...overrides,
  }
}

const subject = {
  kind: 'bundle' as const,
  pkg: {
    name: '@community/note-sync',
    installed: true,
    official: false,
  },
} as never

function renderAllSlots(overrides: Partial<PluginDesktopDetailInjected> = {}) {
  const initialInfo = makeInfo()
  const injected: PluginDesktopDetailInjected = {
    getPluginCapabilities: vi.fn(async () => initialInfo),
    setPluginCapability: vi.fn(async (_pluginId, capability, granted) => makeInfo({
      grantedCapabilities: granted ? [capability] : [],
    })),
    reloadPlugin: vi.fn(async () => ({ ok: true, pluginId: '@community/note-sync', info: initialInfo })),
    reloadHarness: vi.fn(async () => ({ ok: true, harnessStarted: true })),
    ...overrides,
  }

  // Mirror src/client/index.ts where each slot registration creates a fresh wrapper function.
  const makeSlotProps = () => ({
    subject,
    t,
    getPluginCapabilities: (pluginId: string) => injected.getPluginCapabilities(pluginId),
    setPluginCapability: (pluginId: string, capability: string, granted: boolean) => injected.setPluginCapability(pluginId, capability, granted),
    reloadPlugin: (pluginId: string) => injected.reloadPlugin(pluginId),
    reloadHarness: () => injected.reloadHarness(),
  })

  render(
    <div>
      <PluginDetailActions {...(makeSlotProps() as unknown as ComponentProps<typeof PluginDetailActions>)} />
      <PluginDetailBadges {...(makeSlotProps() as unknown as ComponentProps<typeof PluginDetailBadges>)} />
      <PluginDetailSection {...(makeSlotProps() as unknown as ComponentProps<typeof PluginDetailSection>)} />
    </div>,
  )

  return injected
}

describe('PluginDesktopDetail', () => {
  it('offers a protected DSH restart for pure Web plugins, not a metadata-only reload', async () => {
    const injected = renderAllSlots({
      getPluginCapabilities: vi.fn(async () => makeInfo({
        isLocalDev: false, desktopApiVersion: '', declaredCapabilities: [], toolEffects: {},
        spec: '0.1.4',
      })),
    })
    const restart = await screen.findByRole('button', { name: en.reloadHarness })
    expect(screen.queryByRole('button', { name: en.reloadPlugin })).toBeNull()
    fireEvent.click(restart)
    expect(await screen.findByText(en.reloadHarnessDone)).toBeTruthy()
    expect(injected.reloadHarness).toHaveBeenCalledTimes(1)
    expect(injected.reloadPlugin).not.toHaveBeenCalled()
  })

  it('does not report a completed restart when task protection declined it', async () => {
    const reloadHarness = vi.fn(async () => ({ ok: true, proceeded: false, harnessStarted: false }))
    renderAllSlots({ reloadHarness })
    fireEvent.click(await screen.findByRole('button', { name: en.reloadHarness }))
    expect(await screen.findByText(en.restartNotApplied)).toBeTruthy()
    expect(screen.queryByText(en.reloadHarnessDone)).toBeNull()
  })

  it('deduplicates getPluginCapabilities across all three slots on a single detail page open', async () => {
    const injected = renderAllSlots()

    expect(await screen.findByRole('button', { name: en.reloadPlugin })).toBeTruthy()
    expect(screen.getByText(en.localDevBadge)).toBeTruthy()
    expect(screen.getByText(en.capConfirmTitle)).toBeTruthy()
    expect(injected.getPluginCapabilities).toHaveBeenCalledTimes(1)
    expect(injected.getPluginCapabilities).toHaveBeenCalledWith('@community/note-sync')
  })

  it('toggles capabilities live without crashing and syncs state across repeated toggles', async () => {
    const grantedSet = new Set<string>()
    const setPluginCapability = vi.fn(async (_pluginId: string, capability: string, granted: boolean) => {
      if (granted) grantedSet.add(capability)
      else grantedSet.delete(capability)
      return makeInfo({ grantedCapabilities: Array.from(grantedSet) })
    })

    renderAllSlots({ setPluginCapability })

    const confirmSwitch = await screen.findByRole('switch', { name: en.capConfirmTitle })
    expect(confirmSwitch.getAttribute('aria-checked')).toBe('false')

    fireEvent.click(confirmSwitch)
    await waitFor(() => {
      expect(screen.getByRole('switch', { name: en.capConfirmTitle }).getAttribute('aria-checked')).toBe('true')
    })

    fireEvent.click(screen.getByRole('switch', { name: en.capConfirmTitle }))
    await waitFor(() => {
      expect(screen.getByRole('switch', { name: en.capConfirmTitle }).getAttribute('aria-checked')).toBe('false')
    })

    expect(setPluginCapability).toHaveBeenNthCalledWith(1, '@community/note-sync', 'confirm', true)
    expect(setPluginCapability).toHaveBeenNthCalledWith(2, '@community/note-sync', 'confirm', false)
  })

  it('syncs returned info across all three slots on plugin reload and shows success feedback', async () => {
    const updatedInfo = makeInfo({
      compatibility: 'incompatible',
      desktopApiVersion: '2',
      declaredCapabilities: ['confirm', 'show-secret'],
      grantedCapabilities: ['confirm'],
      toolEffects: { note_sync_purge: 'destructive' },
    })
    const reloadPlugin = vi.fn(async () => ({
      ok: true,
      pluginId: '@community/note-sync',
      info: updatedInfo,
    }))

    renderAllSlots({ reloadPlugin })

    const reloadBtn = await screen.findByRole('button', { name: en.reloadPlugin })
    fireEvent.click(reloadBtn)

    expect(await screen.findByText(en.reloadPluginDone)).toBeTruthy()
    expect(screen.getByText(en.compatibilityBadgeIncompatible.replace('{declared}', '2'))).toBeTruthy()
    expect(screen.getByText(en.capShowSecretTitle)).toBeTruthy()
    expect(screen.getByText('note_sync_purge')).toBeTruthy()
    expect(screen.getByRole('switch', { name: en.capConfirmTitle }).getAttribute('aria-checked')).toBe('true')
  })

  it('shows a readable error toast when reloading a plugin fails', async () => {
    const reloadPlugin = vi.fn(async () => ({
      ok: false,
      pluginId: '@community/note-sync',
      error: 'Invalid dsh.desktop.desktopApiVersion',
      info: makeInfo(),
    }))

    renderAllSlots({ reloadPlugin })

    fireEvent.click(await screen.findByRole('button', { name: en.reloadPlugin }))
    expect(await screen.findByText('Invalid dsh.desktop.desktopApiVersion')).toBeTruthy()
  })
})
