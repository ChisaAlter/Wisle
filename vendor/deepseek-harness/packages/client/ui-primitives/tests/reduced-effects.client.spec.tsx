// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'
import { useMinimalMode } from '../src/client/reduced-effects.ts'

afterEach(() => {
  cleanup()
  document.documentElement.removeAttribute('data-dsh-minimal')
  vi.restoreAllMocks()
})

function Probe() {
  return <i data-minimal={useMinimalMode() ? '1' : '0'} />
}

function Many({ count }: { count: number }) {
  return <>{Array.from({ length: count }, (_, index) => <Probe key={index} />)}</>
}

describe('useMinimalMode', () => {
  it('shares one document listener across consumers and remounts', () => {
    const add = vi.spyOn(document, 'addEventListener')
    const remove = vi.spyOn(document, 'removeEventListener')
    const view = render(<Many count={24} />)
    // A session switch unmounts and remounts every decorative primitive.
    view.rerender(<></>)
    view.rerender(<Many count={24} />)
    const renderModeCalls = (spy: typeof add) => spy.mock.calls.filter(([type]) => type === 'dsh:render-mode').length
    expect(renderModeCalls(add)).toBeLessThanOrEqual(1)
    expect(renderModeCalls(remove)).toBe(0)
  })

  it('follows live render-mode broadcasts in every consumer', () => {
    const { container } = render(<Many count={3} />)
    const states = () => [...container.querySelectorAll('i')].map(node => node.getAttribute('data-minimal'))
    expect(states()).toEqual(['0', '0', '0'])
    act(() => {
      document.documentElement.setAttribute('data-dsh-minimal', '')
      document.dispatchEvent(new Event('dsh:render-mode'))
    })
    expect(states()).toEqual(['1', '1', '1'])
    act(() => {
      document.documentElement.removeAttribute('data-dsh-minimal')
      document.dispatchEvent(new Event('dsh:render-mode'))
    })
    expect(states()).toEqual(['0', '0', '0'])
  })

  it('reads the policy at mount without waiting for a broadcast', () => {
    document.documentElement.setAttribute('data-dsh-minimal', '')
    const { container } = render(<Probe />)
    expect(container.querySelector('i')?.getAttribute('data-minimal')).toBe('1')
  })
})
