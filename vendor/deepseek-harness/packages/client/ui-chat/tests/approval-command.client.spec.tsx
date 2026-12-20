// @vitest-environment jsdom
import type { ChatSnapshot, UseChat } from '@deepseek-ai/dsh-client-ui-chat/client'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { ApprovalRequester } from '@deepseek-ai/dsh-user-approval/types'
import { PartialArguments } from '@deepseek-ai/dsh-util-values'
import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { ApprovalCommand, commandOf } from '../src/client/chat/ApprovalCommand.tsx'

function props(
  nodes: readonly unknown[],
  callId = 'call-1',
): PropsRuntime<'conversation.approval.detail'> {
  const snapshot = {
    nodes: { values: () => nodes },
  } as unknown as ChatSnapshot
  const useChat = ((selector: (value: ChatSnapshot) => unknown) => selector(snapshot)) as UseChat
  return { callId, useChat } as PropsRuntime<'conversation.approval.detail'>
}

describe('commandOf', () => {
  it('accepts only a non-empty string command from valid JSON arguments', () => {
    expect(commandOf(undefined)).toBeUndefined()
    expect(commandOf({ callId: 'c1', name: 'bash', argsRaw: '{' })).toBeUndefined()
    expect(commandOf({ callId: 'c1', name: 'bash', argsRaw: '{}' })).toBeUndefined()
    expect(commandOf({ callId: 'c1', name: 'bash', argsRaw: '{"command":42}' })).toBeUndefined()
    expect(commandOf({ callId: 'c1', name: 'bash', argsRaw: '{"command":""}' })).toBeUndefined()
    expect(commandOf({ callId: 'c1', name: 'bash', argsRaw: '{"command":"pnpm test"}' })).toBe('pnpm test')
  })

  it('reads the text typed into a terminal as its command', () => {
    expect(commandOf({ callId: 'c1', name: 'terminal_send', argsRaw: '{"sessionId":"pty-1","text":"pnpm run dev"}' })).toBe('pnpm run dev')
    expect(commandOf({ callId: 'c1', name: 'terminal_send', argsRaw: '{"sessionId":"pty-1","text":"","submit":true}' })).toBeUndefined()
    expect(commandOf({ callId: 'c1', name: 'write', argsRaw: '{"path":"notes.md","text":"draft"}' })).toBeUndefined()
  })
})

describe('ApprovalCommand', () => {
  it('renders the Host-read member command and cwd instead of a same-id Lead call', () => {
    const requester = { sessionId: 'member', label: '验证工程', cwd: 'C:\\project',
      call: { callId: 'call-1', name: 'pwsh', arguments: '{"command":"node --test\\nWrite-Output done","workdir":"src"}' } } as ApprovalRequester
    const { container } = render(<ApprovalCommand {...props([
      { kind: 'tool-call', data: { root: { phase: 'start', callId: 'call-1', argsRaw: '{"command":"wrong Lead command"}' } } },
    ])} requester={requester} />)
    expect(container.textContent).toBe('验证工程\nC:\\project\\src\nnode --test\nWrite-Output done')
  })

  it('renders the running correlated Tool command', () => {
    render(<ApprovalCommand {...props([
      { kind: 'assistant-step', data: {} },
      { kind: 'tool-call', data: { root: { phase: 'start', args: PartialArguments.fromText('{"command":"wrong"}'), callId: 'other', name: 'bash', argsRaw: '{"command":"wrong"}' } } },
      { kind: 'tool-call', data: { root: { phase: 'start', args: PartialArguments.fromText('{"command":"pnpm test"}'), callId: 'call-1', name: 'bash', argsRaw: '{"command":"pnpm test"}' } } },
    ] as never)} />)

    expect(screen.getByText('pnpm test')).toBeTruthy()
  })

  it('omits absent, uncorrelated, preparing, and settled Tool calls', () => {
    const { container, rerender } = render(<ApprovalCommand {...props([
      { kind: 'assistant-step', data: {} },
      { kind: 'tool-call', data: { root: undefined } },
      { kind: 'tool-call', data: { root: { phase: 'start', args: PartialArguments.fromText('{}'), callId: 'other', argsRaw: '{}' } } },
      { kind: 'tool-call', data: { root: { phase: 'preparing', args: PartialArguments.EMPTY, callId: 'call-1', name: 'bash' } } },
      {
        kind: 'tool-call',
        data: { root: { kind: 'tool-result', callId: 'call-1', argsRaw: '{"command":"ignored"}' } },
      },
    ] as never)} />)
    expect(container.textContent).toBe('')

    rerender(<ApprovalCommand {...props([
      { kind: 'tool-call', data: { root: { phase: 'start', args: PartialArguments.fromText('{}'), callId: 'call-1', argsRaw: '{}' } } },
    ] as never)} />)
    expect(container.textContent).toBe('')
  })

  it('renders requester label, cwd, and non-shell args for delegated non-shell tools instead of returning null', () => {
    const requester = {
      sessionId: 'member',
      label: 'Code Worker',
      cwd: '/repo',
      call: {
        callId: 'call-write',
        name: 'write',
        arguments: '{"path":"src/app.ts","content":"console.log(1)"}',
      },
    } as ApprovalRequester
    const { container } = render(<ApprovalCommand {...props([], 'call-write')} requester={requester} />)
    expect(container.textContent).toBe('Code Worker\n/repo\npath: src/app.ts')
  })

  it('keeps delegated requester label, cwd, and tool name visible even for empty or malformed non-shell arguments', () => {
    const requester = {
      sessionId: 'member',
      label: 'Ops Helper',
      cwd: '/srv/app',
      call: { callId: 'call-bad', name: 'bot_reply', arguments: '{malformed' },
    } as ApprovalRequester
    const { container } = render(<ApprovalCommand {...props([], 'call-bad')} requester={requester} />)
    expect(container.textContent).toBe('Ops Helper\n/srv/app\nbot_reply')
  })

  it('renders structured details (summary, cwd, fields) for root and delegated non-shell approvals', () => {
    const details = {
      summary: 'Send status update to #ops',
      cwd: '/Users/me/project',
      fields: [
        { label: 'Channel', value: '#ops' },
        { label: 'Target', value: 'Deploy bot' },
      ],
    }
    const { container, rerender } = render(
      <ApprovalCommand {...props([], undefined as never)} details={details} />,
    )
    expect(container.textContent).toBe('/Users/me/project\nSend status update to #ops\nChannel: #ops\nTarget: Deploy bot')

    const requester = {
      sessionId: 'member',
      label: 'Notifier',
      cwd: '/Users/me/project',
      call: { callId: 'call-reply', name: 'bot_reply', arguments: '{}' },
    } as ApprovalRequester
    rerender(<ApprovalCommand {...props([], 'call-reply')} requester={requester} details={details} />)
    expect(container.textContent).toBe('Notifier\n/Users/me/project\nSend status update to #ops\nChannel: #ops\nTarget: Deploy bot')
  })

  it('renders concise safe fallback args for root non-shell tools while redacting sensitive keys', () => {
    const { container } = render(<ApprovalCommand {...props([
      {
        kind: 'tool-call',
        data: {
          root: {
            phase: 'start',
            args: PartialArguments.fromText('{}'),
            callId: 'call-1',
            name: 'bot_delegate',
            argsRaw: JSON.stringify({
              cwd: '/repo/service',
              title: 'Check build',
              mode: 'read-only',
              apiKey: 'sk-top-secret',
              token: 'secret-token',
              content: 'very large payload skipped because preferred keys exist',
            }),
          },
        },
      },
    ] as never)} />)
    expect(container.textContent).toBe('/repo/service\ntitle: Check build\nmode: read-only')
  })
})
