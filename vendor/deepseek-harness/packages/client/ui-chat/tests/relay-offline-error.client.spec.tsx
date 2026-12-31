// @vitest-environment jsdom

import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import { en as commonEn } from '@deepseek-ai/dsh-client-locale/src/locales/en.ts'
import type { ChatNodeViewProps } from '../src/client/contract/slots.ts'
import type { TurnErrorNode } from '../src/client/contract/snapshot.ts'
import { TurnErrorNodeView, failureMessage } from '../src/client/chat/MessageItem.tsx'
import { zh, en } from '../src/client/locale.ts'

afterEach(() => { cleanup() })

const zhT: ChatNodeViewProps['t'] = makeTranslate(zh, commonZh)
const enT: ChatNodeViewProps['t'] = makeTranslate(en, commonEn)

function turnErrorNode(message: string, code?: string): TurnErrorNode {
  return {
    kind: 'turn-error', seq: 3, time: 1_000, turn: 1, step: 0, message,
    ...(code === undefined ? {} : { code }),
  }
}

function renderTurnError(node: TurnErrorNode, t: ChatNodeViewProps['t']) {
  const props = {
    node: { kind: 'turn-error', key: 'turn-error:3', data: node },
    t,
  } as ChatNodeViewProps<'turn-error'>
  return render(<TurnErrorNodeView {...props} />)
}

describe('relay failure display copy and turn-error renderer', () => {
  it('keeps the failure message and omits the generic fallback code', () => {
    const node = turnErrorNode('Service unavailable', 'UNKNOWN')
    const view = renderTurnError(node, enT)
    expect(view.getByRole('status').textContent).toContain(node.message)
    expect(view.getByRole('status').textContent).not.toContain('UNKNOWN')
    expect(node.code).toBe('UNKNOWN')
  })

  it.each(['QUOTA', 'ACCOUNT_QUOTA'])('shows a localized label for %s', (code) => {
    const node = turnErrorNode('provider response', code)
    const view = renderTurnError(node, zhT)
    const row = view.getByRole('status')
    expect(row.textContent).toContain(zh['message.failure.quota'])
    expect(row.textContent).toContain(zh['message.failure.quotaLabel'])
    expect(row.textContent).not.toContain(code)
    expect(node.code).toBe(code)
  })

  it('renders TurnErrorNodeView without a raw status-code badge or English adapter diagnostics', () => {
    const offlineView = renderTurnError(turnErrorNode('来源设备当前离线', 'MODEL_SOURCE_OFFLINE'), zhT)
    expect(offlineView.getByRole('status').textContent).toContain('来源设备当前离线')
    expect(offlineView.getByRole('status').querySelector('code')).toBeNull()
    expect(offlineView.container.textContent).not.toMatch(/MODEL_SOURCE_OFFLINE|NO_ADAPTER|no adapter registered/u)
    cleanup()

    const legacyView = renderTurnError(
      turnErrorNode('no adapter registered for provider "wisle-relay-abc"', 'NO_ADAPTER'),
      enT,
    )
    expect(legacyView.getByRole('status').textContent).toContain('Source device is offline')
    expect(legacyView.getByRole('status').querySelector('code')).toBeNull()
    expect(legacyView.container.textContent).not.toMatch(/no adapter registered|NO_ADAPTER|modelSetup/u)
  })

  it('keeps non-relay NO_ADAPTER modelSetup copy and code badge unchanged', () => {
    const view = renderTurnError(turnErrorNode('no adapter registered for provider "openai"', 'NO_ADAPTER'), zhT)
    expect(view.getByRole('status').textContent).toContain(zh['message.failure.modelSetup'])
    expect(view.getByRole('status').querySelector('code')?.textContent).toBe('NO_ADAPTER')

    expect(failureMessage('no adapter registered for provider "openai"', 'NO_ADAPTER', enT))
      .toBe(en['message.failure.modelSetup'])
  })
})
