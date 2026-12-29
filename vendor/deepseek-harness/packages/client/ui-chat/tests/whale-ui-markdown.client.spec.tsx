// @vitest-environment jsdom
import { act, cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { AssistantMarkdown, type AssistantMarkdownProps } from '../src/client/chat/AssistantMarkdown.tsx'
import type { AssistantWhaleUi } from '../src/client/chat/whale-ui.ts'
import { useDetailedPresentation } from './presentation-fixture.client.ts'
import { unusedImageLoader } from './reasoning-component-fixture.tsx'
import { useDisclosure } from '../src/client/chat/use-disclosure.ts'
import { useSearchableHidden } from '../src/client/chat/searchable-hidden.ts'
import { en } from '../src/client/locale.ts'

const previousShell = Object.getOwnPropertyDescriptor(window, 'shell')
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  if (previousShell === undefined) Reflect.deleteProperty(window, 'shell')
  else Object.defineProperty(window, 'shell', previousShell)
})

function props(whaleUi: AssistantWhaleUi, text: string, streaming: boolean): AssistantMarkdownProps {
  return { blocks: [{ kind: 'text', text }], streaming, whaleUi, renderSlot: () => null,
    useDisclosure, useGroupAction: useSearchableHidden, usePresentation: useDetailedPresentation,
    loadImage: unusedImageLoader, t: makeTranslate(en) }
}

function ready(frame: HTMLIFrameElement, instanceId: string) {
  act(() => {
    window.dispatchEvent(new MessageEvent('message', { source: frame.contentWindow,
      data: { channel: 'whale-ui', version: 2, instanceId, type: 'ready' } }))
  })
}

function owner(): AssistantWhaleUi {
  return { identity: 'session-side:assistant-7', seq: 37, theme: null, locale: 'en', send: async () => ({ ok: true }),
    readState: () => ({}), saveState: () => {}, publishPanel: vi.fn() }
}

describe('Whale UI direct Markdown fence hook', () => {
  it('keeps source-offset identity after preceding math and across streaming settlement', async () => {
    const whaleUiViewer = vi.fn(async () => '<!doctype html><main id="whale-ui"></main>')
    Object.defineProperty(window, 'shell', { configurable: true, value: { whaleUiViewer } })
    const whaleUi = owner()
    const prefix = 'Before.\n\n```math\nx^2\n```\n\n'
    const original = `${prefix}\`\`\`whale-ui\nroot = Col([Text("stream")])\n\`\`\``
    const expectedId = `${whaleUi.identity}:0:${prefix.length}`
    const view = render(<AssistantMarkdown {...props(whaleUi, original, true)} />)
    await waitFor(() => { expect(view.container.querySelectorAll('iframe')).toHaveLength(1) })
    const frame = view.container.querySelector('iframe')!
    expect(frame.name).toBe(`whale-ui:${expectedId}`)
    const messages = vi.spyOn(frame.contentWindow!, 'postMessage').mockImplementation(() => {})
    ready(frame, expectedId)
    const completed = original.replace('stream', 'completed')
    view.rerender(<AssistantMarkdown {...props(whaleUi, completed, false)} />)
    expect(view.container.querySelector('iframe')).toBe(frame)
    expect(whaleUiViewer).toHaveBeenCalledOnce()
    expect(messages.mock.calls.at(-1)?.[0]).toMatchObject({ type: 'render', language: 'whale-ui', streaming: false,
      program: 'root = Col([Text("completed")])' })
    expect(view.container.querySelector('.katex')).not.toBeNull()
    act(() => {
      window.dispatchEvent(new MessageEvent('message', { source: frame.contentWindow, data: {
        channel: 'whale-ui', version: 2, instanceId: expectedId, type: 'panel',
        operation: { sourceId: 'forged', order: [9000, 0, 0], append: false, spec: { items: [] } },
      } }))
    })
    expect(whaleUi.publishPanel).toHaveBeenCalledWith({ sourceId: expectedId, order: [37, 0, prefix.length], append: false, spec: { items: [] } })
  })

  it('sends only whale-ui fences through the viewer and keeps legacy/ordinary fences as code', async () => {
    Object.defineProperty(window, 'shell', { configurable: true, value: {
      whaleUiViewer: async () => '<!doctype html><main></main>',
    } })
    const whaleUi = owner()
    const text = '```typescript\nconst kept = 1\n```\n\n```openui\nroot = Col([])\n```\n\n```dsh-ui\n{"items":[]}\n```\n\n```whale-ui\nroot = Col([])\n```'
    const view = render(<AssistantMarkdown {...props(whaleUi, text, false)} />)
    await waitFor(() => { expect(view.container.querySelectorAll('iframe')).toHaveLength(1) })
    const frame = view.container.querySelector('iframe')!
    const messages = vi.spyOn(frame.contentWindow!, 'postMessage').mockImplementation(() => {})
    ready(frame, `${whaleUi.identity}:0:${text.indexOf('```whale-ui')}`)
    expect(messages.mock.calls.at(-1)?.[0]).toMatchObject({ type: 'render', language: 'whale-ui' })
    expect(view.container.textContent).toContain('const kept = 1')
    expect(view.container.textContent).toContain('{"items":[]}')
  })

  it('forwards openWhaleUiFile to inline WhaleUiFrame and advertises open-file capability', async () => {
    Object.defineProperty(window, 'shell', { configurable: true, value: {
      whaleUiViewer: async () => '<!doctype html><main></main>',
    } })
    const openWhaleUiFile = vi.fn(async () => ({ ok: true as const }))
    const whaleUi: AssistantWhaleUi = { ...owner(), openWhaleUiFile }
    const text = '```whale-ui\nroot = Col([])\n```'
    const instanceId = `${whaleUi.identity}:0:0`
    const view = render(<AssistantMarkdown {...props(whaleUi, text, false)} />)
    await waitFor(() => { expect(view.container.querySelectorAll('iframe')).toHaveLength(1) })
    const frame = view.container.querySelector('iframe')!
    const messages = vi.spyOn(frame.contentWindow!, 'postMessage').mockImplementation(() => {})
    ready(frame, instanceId)
    expect(messages.mock.calls.at(-1)?.[0]).toMatchObject({
      type: 'render',
      capabilities: { actions: expect.arrayContaining(['open-file']) },
    })
    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        source: frame.contentWindow,
        data: { channel: 'whale-ui', version: 2, instanceId, type: 'action', requestId: 'open-1', action: 'open-file', path: 'src/app.ts', line: 12 },
      }))
    })
    await waitFor(() => { expect(openWhaleUiFile).toHaveBeenCalledWith('src/app.ts', 12) })
  })
})
