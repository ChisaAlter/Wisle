// @vitest-environment jsdom

import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import { en as commonEn } from '@deepseek-ai/dsh-client-locale/src/locales/en.ts'
import type { ChatNodeViewProps } from '../src/client/contract/slots.ts'
import { failureMessage } from '../src/client/chat/MessageItem.tsx'
import { zh, en } from '../src/client/locale.ts'

afterEach(() => { cleanup() })

const zhT: ChatNodeViewProps['t'] = makeTranslate(zh, commonZh)
const enT: ChatNodeViewProps['t'] = makeTranslate(en, commonEn)

describe('relay failure display copy', () => {
  it('renders clean offline copy without raw codes, English adapter text, or code badges', () => {
    const view = render(
      <div>
        <p data-testid="a">{failureMessage('no adapter registered for provider "wisle-relay-abc"', 'NO_ADAPTER', zhT)}</p>
        <p data-testid="b">{failureMessage('来源设备当前离线', 'MODEL_SOURCE_OFFLINE', zhT)}</p>
        <p data-testid="c">{failureMessage('来源设备当前离线', 'MODEL_SOURCE_OFFLINE', enT)}</p>
        <p data-testid="d">{failureMessage('no adapter registered for provider "wisle-relay-abc"', 'NO_ADAPTER', enT)}</p>
      </div>,
    )
    expect(view.getByTestId('a').textContent).toBe('来源设备当前离线')
    expect(view.getByTestId('b').textContent).toBe('来源设备当前离线')
    expect(view.getByTestId('c').textContent).toBe('Source device is offline')
    expect(view.getByTestId('d').textContent).toBe('Source device is offline')
  })

  it('keeps ordinary non-relay NO_ADAPTER setup guidance unchanged', () => {
    expect(failureMessage('no adapter registered for provider "openai"', 'NO_ADAPTER', zhT))
      .toBe(zh['message.failure.modelSetup'])
    expect(failureMessage('no adapter registered for provider "openai"', 'NO_ADAPTER', enT))
      .toBe(en['message.failure.modelSetup'])
  })
})
