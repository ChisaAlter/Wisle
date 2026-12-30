// @vitest-environment jsdom
// A text-plus-image send over the built client graph. The fixture Host echoes
// the prompt requestId as source.rpcId, exercising the real Chat handoff.
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { expect, it } from 'vitest'
import { createAssembledSessionComposer, installAssembledBootEnv, mountAssembledApp } from './assembled-boot.client.ts'

installAssembledBootEnv()

it('moves a message and image to Chat on Enter and replaces the echo exactly once', async () => {
  const remote = mountAssembledApp()
  const composer = await createAssembledSessionComposer(remote)
  const image = new File([new Uint8Array([137, 80, 78, 71])], 'echoed.png', { type: 'image/png' })
  fireEvent.paste(composer, {
    clipboardData: {
      items: [{ kind: 'file', type: 'image/png', getAsFile: () => image }],
      getData: () => '',
    },
  })
  await waitFor(() => {
    if (document.querySelector('[role="group"][aria-label="Pending attachments"] img') === null) {
      throw new Error('attachment rail missing')
    }
  }, { timeout: 5_000 })
  fireEvent.paste(composer, {
    clipboardData: { items: [], getData: () => '回显这条消息' },
  })
  await waitFor(() => { expect(composer.textContent).toBe('回显这条消息') })
  fireEvent.keyDown(composer, { key: 'Enter' })

  // The image encoder yields a paint before the Host sees this submission.
  const echo = document.querySelector('[data-submission-echo]')
  expect(echo?.textContent).toContain('回显这条消息')
  expect(echo?.querySelector('img')).toBeTruthy()
  expect(composer.textContent).toBe('')
  expect(composer.getAttribute('contenteditable')).toBe('true')
  expect(document.querySelector('[role="group"][aria-label="Pending attachments"] img')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Sending message' })).toBeNull()

  await waitFor(() => {
    if (document.querySelector('[data-submission-echo]') !== null) {
      throw new Error('submission echo still present after the durable node arrived')
    }
    if (document.querySelector('[data-align="end"] img') === null) {
      throw new Error('durable user gallery missing')
    }
  }, { timeout: 10_000 })
  expect(screen.getAllByText('回显这条消息')).toHaveLength(1)
})
