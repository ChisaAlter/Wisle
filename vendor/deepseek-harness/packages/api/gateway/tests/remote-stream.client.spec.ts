import { describe, expect, it } from 'vitest'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import { RemoteStream, isOfflineStreamFailure } from '../src/client/remote-stream.ts'

function idleConnection(): Pick<ConnectionHandle, 'generation'> {
  return {
    generation: {
      getSnapshot: () => undefined,
      subscribe: () => () => {},
    },
  }
}

async function collectFailure(stream: RemoteStream<string>): Promise<unknown> {
  try {
    for await (const _item of stream) break
  } catch (error) {
    return error
  }
  throw new Error('expected the stream to fail')
}

describe('isOfflineStreamFailure and terminalStreamFailure', () => {
  it('recognizes offline codes and offline messages wrapped as plain errors or gateway/internal', () => {
    expect(isOfflineStreamFailure(new RemoteError('peer/offline', 'peer offline', {}))).toBe(true)
    expect(isOfflineStreamFailure({ code: 'target/offline', message: 'target offline' })).toBe(true)
    expect(isOfflineStreamFailure(new Error('Target shared device is offline'))).toBe(true)
    expect(isOfflineStreamFailure(new RemoteError('gateway/internal', 'Peer device is currently offline', {}))).toBe(true)
    expect(isOfflineStreamFailure({ message: 'Source device is offline' })).toBe(true)
    expect(isOfflineStreamFailure(new RemoteError('gateway/internal', 'Socket timeout', {}))).toBe(false)
    expect(isOfflineStreamFailure('Target shared device is offline')).toBe(false)
  })

  it('keeps an already-coded peer/offline RemoteError verbatim when escaping the stream', async () => {
    const original = new RemoteError('peer/offline', 'Target shared device is offline', {})
    const stream = new RemoteStream(idleConnection(), {
      name: 'offline test',
      async * open() { throw original },
      ended: () => new Error('ended'),
    })
    const failure = await collectFailure(stream)
    expect(failure).toBe(original)
    expect(isOfflineStreamFailure(failure)).toBe(true)
  })

  it('marks an unmarked offline plain Error with its verbatim offline message so consumers reclassify it', async () => {
    const stream = new RemoteStream(idleConnection(), {
      name: 'offline test',
      async * open() { throw new Error('Target shared device is offline') },
      ended: () => new Error('ended'),
    })
    const failure = await collectFailure(stream)
    expect(isOfflineStreamFailure(failure)).toBe(true)
    expect(failure).toMatchObject({ code: 'gateway/internal', message: 'Target shared device is offline' })
  })
})
