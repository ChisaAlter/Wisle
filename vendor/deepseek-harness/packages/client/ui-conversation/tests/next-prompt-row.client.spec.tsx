// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { allowAllAccess, contextMenuHook, bindSnapshotSelector, makeTranslate, responsiveHooks, themeHooks } from '@deepseek-ai/dsh-client-test-runtime'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { NextPromptRow } from '../src/client/settings/NextPromptRow.tsx'
import type { NextPromptModelOption, NextPromptRowProps } from '../src/client/settings/NextPromptRow.tsx'
import { ComposerSubmissionPolicy } from '../src/client/input/submission-policy.ts'
import type { NextPromptModelRoute } from '../src/submission-settings.ts'
import { en, zh } from '../src/client/locales.ts'

afterEach(cleanup)

const unused = (): never => { throw new Error('unused by NextPromptRow') }
const useResource = (() => ({ status: 'none' as const, value: undefined, failure: undefined })) as NextPromptRowProps['useResource']

const DEFAULT_CATALOG: readonly NextPromptModelOption[] = [
  { provider: 'deepseek', providerName: 'DeepSeek', model: 'deepseek-chat', modelName: 'DeepSeek Chat' },
  { provider: 'openai', providerName: 'OpenAI', model: 'gpt-4o-mini', modelName: 'GPT-4o mini' },
  { provider: 'acp:claude', providerName: 'Claude ACP', model: 'claude-code', modelName: 'Claude Code', contextManagement: 'provider' },
  { provider: 'custom-acp', providerName: 'Custom ACP', model: 'agent-1', modelName: 'Agent 1', contextManagement: 'provider' },
]

function mount(
  copy: typeof en | typeof zh = en,
  writable = true,
  options: {
    initialModel?: NextPromptModelRoute | null
    catalog?: readonly NextPromptModelOption[]
  } = {},
) {
  const policy = new ComposerSubmissionPolicy()
  if (options.initialModel !== undefined) policy.setNextPromptModel(options.initialModel)
  const setNextPrompt = vi.fn((value: boolean) => { policy.setNextPrompt(value) })
  const setNextPromptModel = vi.fn((value: NextPromptModelRoute | null) => { policy.setNextPromptModel(value) })
  const loadNextPromptModels = vi.fn(() => Promise.resolve(options.catalog ?? DEFAULT_CATALOG))
  const props: NextPromptRowProps = {
    ...allowAllAccess,
    ...responsiveHooks(),
    ...themeHooks(),
    useContextMenu: contextMenuHook(),
    usePanelInfo: selector => selector({ activePanelId: null }),
    useResource,
    useSessions: unused,
    useSessionStatus: unused,
    useSessionRetainInfo: () => undefined,
    useWorkspaces: unused,
    useNextPrompt: bindSnapshotSelector(policy.nextPrompt),
    useNextPromptModel: bindSnapshotSelector(policy.nextPromptModel),
    useWritable: bindSnapshotSelector(createSnapshotStore(writable)),
    setNextPrompt,
    setNextPromptModel,
    loadNextPromptModels,
    t: makeTranslate(copy),
  }
  render(<NextPromptRow {...props} />)
  return { policy, setNextPrompt, setNextPromptModel, loadNextPromptModels }
}

describe('NextPromptRow', () => {
  it.each([
    {
      copy: zh,
      name: '下一句提示',
      infoName: '关于「下一句提示」的说明',
      description: /Tab.*额外调用.*模型/,
    },
    {
      copy: en,
      name: 'Next-prompt suggestions',
      infoName: 'About Next-prompt suggestions',
      description: /press Tab to accept.*extra model call/,
    },
  ])('exposes the localized label and call cost, and disables suggestions on click ($name)', ({ copy, name, infoName, description }) => {
    const mounted = mount(copy)
    const toggle = screen.getByRole('switch', { name })
    fireEvent.click(screen.getByRole('button', { name: infoName }))
    expect(screen.getByRole('tooltip').textContent).toMatch(description)
    fireEvent.pointerDown(document.body)
    expect(toggle).toHaveProperty('checked', true)
    fireEvent.click(toggle)
    expect(mounted.setNextPrompt).toHaveBeenCalledExactlyOnceWith(false)
    expect(mounted.policy.nextPrompt.getSnapshot()).toBe(false)
    expect(toggle).toHaveProperty('checked', false)
    // Dedicated model selector hides when next-prompt suggestions are disabled.
    expect(screen.queryByRole('button', { name: copy['settings.nextPrompt.model.label'] })).toBeNull()
    mounted.policy.dispose()
  })

  it('prevents changes when the Host preference is not writable', () => {
    const mounted = mount(en, false)
    const toggle = screen.getByRole('switch', { name: 'Next-prompt suggestions' })
    expect(toggle).toHaveProperty('disabled', true)
    toggle.click()
    expect(mounted.setNextPrompt).not.toHaveBeenCalled()
    expect(mounted.policy.nextPrompt.getSnapshot()).toBe(true)
    const select = screen.getByRole('button', { name: 'Suggestion model' })
    expect(select).toHaveProperty('disabled', true)
    mounted.policy.dispose()
  })

  it('lists non-ACP models, excludes provider-managed ACP models, and persists selection', async () => {
    const mounted = mount(en)
    const trigger = screen.getByRole('button', { name: 'Suggestion model' })
    expect(trigger.textContent).toContain('Follow session model')
    await waitFor(() => { expect(mounted.loadNextPromptModels).toHaveBeenCalledTimes(1) })

    fireEvent.click(trigger)
    expect(await screen.findByRole('menuitem', { name: 'Follow session model' })).toBeTruthy()
    expect(screen.getByRole('menuitem', { name: 'DeepSeek / DeepSeek Chat' })).toBeTruthy()
    expect(screen.getByRole('menuitem', { name: 'OpenAI / GPT-4o mini' })).toBeTruthy()
    expect(screen.queryByRole('menuitem', { name: /Claude ACP/ })).toBeNull()
    expect(screen.queryByRole('menuitem', { name: /Custom ACP/ })).toBeNull()

    fireEvent.click(screen.getByRole('menuitem', { name: 'OpenAI / GPT-4o mini' }))
    expect(mounted.setNextPromptModel).toHaveBeenCalledExactlyOnceWith({ provider: 'openai', model: 'gpt-4o-mini' })
    expect(mounted.policy.nextPromptModel.getSnapshot()).toEqual({ provider: 'openai', model: 'gpt-4o-mini' })

    fireEvent.click(trigger)
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Follow session model' }))
    expect(mounted.setNextPromptModel).toHaveBeenLastCalledWith(null)
    expect(mounted.policy.nextPromptModel.getSnapshot()).toBeNull()
    mounted.policy.dispose()
  })

  it('shows a saved model absent from the catalog gracefully and lets the user reset to follow session model', async () => {
    const mounted = mount(en, true, {
      initialModel: { provider: 'retired', model: 'old-fast' },
    })
    const trigger = screen.getByRole('button', { name: 'Suggestion model' })
    await waitFor(() => {
      expect(trigger.textContent).toContain('retired / old-fast (unavailable)')
    })

    fireEvent.click(trigger)
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Follow session model' }))
    expect(mounted.setNextPromptModel).toHaveBeenCalledWith(null)
    expect(mounted.policy.nextPromptModel.getSnapshot()).toBeNull()
    mounted.policy.dispose()
  })
})
