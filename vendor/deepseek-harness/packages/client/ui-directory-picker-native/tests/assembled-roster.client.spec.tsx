// @vitest-environment jsdom
/**
 * Wisle pins browse for remote clients. Exercise that composition and the
 * adaptive Host configuration, where only auto occupies the flow slots.
 */
import { afterEach, expect, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { applyBrowseFactories, inject } from '@deepseek-ai/dsh-client-ui-directory-picker-browse/client'
import { ClientRoster, createClientTest, webApp } from '@deepseek-ai/dsh-client-test-runtime/src/assembly/index.ts'

const wisle = createClientTest({ roster: webApp })
const test = createClientTest({
  roster: ClientRoster.of([
    ...webApp.rows,
    {
      name: '@deepseek-ai/dsh-host-directory-picker-auto',
      inject: ['@deepseek-ai/dsh-client-ui-renderer', '@deepseek-ai/dsh-client-ui-workspace'],
      immediately: false,
    },
  ]),
  provide: {
    '@deepseek-ai/dsh-client-ui-directory-picker-browse': {
      inject, apply: applyBrowseFactories,
    },
  },
})

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

const HOLES = [
  'conversation.hero.workspace.directoryFlow', 'sidebar.workspaces.directoryFlow', 'workspace.picker.directoryFlow',
] as const
const FACTORIES = ['directory.browser.web', 'directory.browser.native'] as const

wisle('mounts one browse flow with a remote outlet for each workspace entry', async ({ start }) => {
  const client = await start()
  for (const hole of HOLES) {
    const entries = client.ctx.slots.entries(hole)
    expect(entries).toHaveLength(1)
    expect(entries[0]?.module).toBe('@deepseek-ai/dsh-client-ui-directory-picker-browse')
    expect(client.ctx.slots.spec(`${hole}.remote`)).toEqual({ kind: 'single', scope: 'root' })
  }
}, 60_000)

test('both provider Factories register with no backend mounted and no advertisement; no hole is occupied', async ({ start }) => {
  const client = await start()
  for (const name of FACTORIES) {
    expect(client.ctx.slots.snapshot(`factory:${name}`)).toMatchObject([{ type: 'factory', name, scope: 'root' }])
  }
  expect(client.ctx.slots.snapshot('factory:directory.browser')).toEqual([])
  for (const hole of HOLES) expect(client.ctx.slots.entries(hole)).toEqual([])
}, 60_000)

test('a native boot advertisement registers the unified Factory and occupies all three holes over the always-registered providers', async ({ start }) => {
  vi.stubGlobal('__DSH_DIRECTORY_PICKER_BACKEND__', { kind: 'native' })
  const client = await start()
  for (const name of [...FACTORIES, 'directory.browser']) {
    expect(client.ctx.slots.snapshot(`factory:${name}`)).toMatchObject([{ type: 'factory', name, scope: 'root' }])
  }
  for (const hole of HOLES) expect(client.ctx.slots.entries(hole)).toHaveLength(1)
}, 60_000)

test('an unknown advertised kind occupies nothing while both providers stay registered', async ({ start }) => {
  vi.stubGlobal('__DSH_DIRECTORY_PICKER_BACKEND__', { kind: 'future-interaction' })
  const client = await start()
  for (const name of FACTORIES) {
    expect(client.ctx.slots.snapshot(`factory:${name}`)).toMatchObject([{ type: 'factory', name, scope: 'root' }])
  }
  expect(client.ctx.slots.snapshot('factory:directory.browser')).toEqual([])
  for (const hole of HOLES) expect(client.ctx.slots.entries(hole)).toEqual([])
}, 60_000)
