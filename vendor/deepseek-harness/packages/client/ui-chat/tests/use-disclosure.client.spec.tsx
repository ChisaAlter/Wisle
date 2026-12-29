// @vitest-environment jsdom
import { memo, useLayoutEffect, useMemo } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { createSnapshotStore, type ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { UseDisclosure } from '../src/client/contract/slots.ts'
import { bindDisclosure, DisclosureMemory, useDisclosure } from '../src/client/chat/use-disclosure.ts'

afterEach(cleanup)

function Disclosure({ useDisclosure, label }: { useDisclosure: UseDisclosure; label: string }) {
  const { expanded, toggle } = useDisclosure()
  return <button aria-expanded={expanded} onClick={toggle}>{label}</button>
}

const Forward = memo(function Forward(props: { useDisclosure: UseDisclosure; label: string }) {
  return <Disclosure {...props} />
})

describe('injected disclosure state', () => {
  it('supports local explicit reveal and collapse without a reset source', () => {
    function Group({ label }: { label: string }) {
      const { expanded, setExpanded } = useDisclosure()
      return <>
        <output>{expanded ? label : 'closed'}</output>
        <button onClick={() => { setExpanded(true) }}>Reveal</button>
        <button onClick={() => { setExpanded(false) }}>Collapse</button>
      </>
    }
    const view = render(<Group label="First" />)
    expect(view.getByText('closed')).toBeTruthy()
    fireEvent.click(view.getByRole('button', { name: 'Reveal' }))
    expect(view.getByText('First')).toBeTruthy()
    view.rerender(<Group label="Updated" />)
    expect(view.getByText('Updated')).toBeTruthy()
    fireEvent.click(view.getByRole('button', { name: 'Collapse' }))
    expect(view.getByText('closed')).toBeTruthy()
  })

  it('subscribes only where the forwarded Hook is called and releases those subscriptions', () => {
    const reset = createSnapshotStore(0)
    const release = vi.fn()
    const subscribe = vi.fn((listener: () => void) => {
      const off = reset.subscribe(listener)
      return () => { off(); release() }
    })
    const source: ObservableSnapshot<number> = {
      getSnapshot: () => reset.getSnapshot(),
      subscribe,
    }
    const useDisclosure = bindDisclosure(source)
    expect(subscribe).not.toHaveBeenCalled()
    const view = render(<Forward useDisclosure={useDisclosure} label="Details" />)
    expect(subscribe).toHaveBeenCalledTimes(1)
    const button = view.getByRole('button', { name: 'Details' })

    fireEvent.click(button)
    expect(button.getAttribute('aria-expanded')).toBe('true')
    act(() => { reset.set(1) })
    expect(button.getAttribute('aria-expanded')).toBe('false')
    expect(view.getByRole('button', { name: 'Details' })).toBe(button)
    expect(subscribe).toHaveBeenCalledTimes(1)

    view.unmount()
    expect(release).toHaveBeenCalledTimes(1)
  })

  it('keeps each disclosure independent while resetting all consumers of the same source', () => {
    const reset = createSnapshotStore(0)
    const otherReset = createSnapshotStore(0)
    const useDisclosure = bindDisclosure(reset)
    const useOtherDisclosure = bindDisclosure(otherReset)
    const view = render(<>
      <Forward useDisclosure={useDisclosure} label="First" />
      <Forward useDisclosure={useDisclosure} label="Second" />
      <Forward useDisclosure={useOtherDisclosure} label="Other Turn" />
    </>)
    const first = view.getByRole('button', { name: 'First' })
    const second = view.getByRole('button', { name: 'Second' })
    const other = view.getByRole('button', { name: 'Other Turn' })
    fireEvent.click(first)
    expect(first.getAttribute('aria-expanded')).toBe('true')
    expect(second.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(second)
    fireEvent.click(other)

    act(() => { reset.set(1) })
    expect(first.getAttribute('aria-expanded')).toBe('false')
    expect(second.getAttribute('aria-expanded')).toBe('false')
    expect(other.getAttribute('aria-expanded')).toBe('true')
    fireEvent.click(first)
    expect(first.getAttribute('aria-expanded')).toBe('true')
    fireEvent.click(first)
    expect(first.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(second)
    act(() => { reset.set(2) })
    expect(second.getAttribute('aria-expanded')).toBe('false')
  })
})

describe('disclosure state of rows that virtual scrolling unmounts', () => {
  function Item({ useDisclosure, id, nested }: { useDisclosure: UseDisclosure; id: string; nested?: string }) {
    const { expanded, toggle } = useDisclosure(id)
    return <>
      <button aria-expanded={expanded} onClick={toggle}>{id}</button>
      {expanded && nested !== undefined && <Item useDisclosure={useDisclosure} id={nested} />}
    </>
  }
  function Row({ memory, rowKey, reset }: { memory: DisclosureMemory; rowKey: string; reset: ObservableSnapshot<number> }) {
    const record = useMemo(() => memory.row(rowKey), [memory, rowKey])
    useLayoutEffect(() => record.mount(), [record])
    const bound = useMemo(() => bindDisclosure(reset, record), [reset, record])
    return <Item useDisclosure={bound} id="outer" nested="inner" />
  }
  const open = (view: ReturnType<typeof render>, name: string) =>
    view.queryByRole('button', { name })?.getAttribute('aria-expanded')

  it('restores every open disclosure when the row mounts again', () => {
    const memory = new DisclosureMemory()
    const reset = createSnapshotStore(0)
    const first = render(<Row memory={memory} rowKey="a" reset={reset} />)
    fireEvent.click(first.getByRole('button', { name: 'outer' }))
    fireEvent.click(first.getByRole('button', { name: 'inner' }))
    first.unmount()

    const again = render(<Row memory={memory} rowKey="a" reset={reset} />)
    expect(open(again, 'outer')).toBe('true')
    expect(open(again, 'inner')).toBe('true')
    const other = render(<Row memory={memory} rowKey="b" reset={reset} />, { container: document.body.appendChild(document.createElement('div')) })
    expect(other.container.querySelector('button')?.getAttribute('aria-expanded')).toBe('false')
  })

  it('forgets a nested disclosure closed with its parent, and everything a Turn reset closed', () => {
    const memory = new DisclosureMemory()
    const reset = createSnapshotStore(0)
    const view = render(<Row memory={memory} rowKey="a" reset={reset} />)
    fireEvent.click(view.getByRole('button', { name: 'outer' }))
    fireEvent.click(view.getByRole('button', { name: 'inner' }))
    fireEvent.click(view.getByRole('button', { name: 'outer' }))
    fireEvent.click(view.getByRole('button', { name: 'outer' }))
    expect(open(view, 'inner')).toBe('false')

    act(() => { reset.set(1) })
    expect(open(view, 'outer')).toBe('false')
    view.unmount()
    const again = render(<Row memory={memory} rowKey="a" reset={reset} />)
    expect(open(again, 'outer')).toBe('false')
  })

  it('holds the end of work behind a scrolled-away row until the flow unmounts', () => {
    const memory = new DisclosureMemory()
    const record = memory.row('a')
    const end = vi.fn()
    expect(record.deferEnd('edit', end)).toBe(false)

    const detach = memory.attach()
    const leave = record.mount()
    expect(record.deferEnd('edit', end)).toBe(false)
    leave()
    expect(record.deferEnd('edit', end)).toBe(true)
    const leaveAgain = memory.row('a').mount()
    leaveAgain()
    const later = vi.fn()
    expect(record.deferEnd('edit', later)).toBe(true)
    detach()
    expect(end).not.toHaveBeenCalled()
    expect(later).toHaveBeenCalledTimes(1)
    expect(record.deferEnd('edit', end)).toBe(false)
  })
})
