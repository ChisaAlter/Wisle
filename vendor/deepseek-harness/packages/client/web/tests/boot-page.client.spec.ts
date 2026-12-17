// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { BootPage } from '../src/boot-page.ts'

afterEach(() => { document.body.innerHTML = '' })

function mount() {
  const el = document.createElement('div')
  document.body.append(el)
  return { el, page: new BootPage(el) }
}

describe('BootPage', () => {
  it('draws the loading skeleton before any plugin state arrives', () => {
    const { el } = mount()
    expect(el.firstElementChild?.getAttribute('data-dsh-boot')).toBe('')
    expect(el.textContent).toContain('Wisle')
    expect(el.textContent).toContain('Loading plugins…')
  })

  it('keeps loading while entries are active or loading', () => {
    const { el, page } = mount()
    page.setTotal(2)
    const spinner = el.querySelector<HTMLElement>('[data-dsh-boot-spinner]')
    expect(spinner?.style.getPropertyValue('--dsh-boot-arc')).toBe('72deg')
    page.setState('a', 'active')
    expect(spinner?.style.getPropertyValue('--dsh-boot-arc')).toBe('180deg')
    page.setState('b', 'loading')
    expect(el.querySelector('[data-dsh-boot-spinner]')).toBe(spinner)
    expect(el.textContent).toContain('Loading plugins 1/2')
    page.setState('b', 'active')
    expect(spinner?.style.getPropertyValue('--dsh-boot-arc')).toBe('288deg')
    expect(el.textContent).toContain('Loading plugins 2/2')
    expect(el.textContent).not.toContain('Failed to load plugins')
  })

  it('lists failed entries', () => {
    const { el, page } = mount()
    page.setState('@deepseek-ai/dsh-client-ui-layout', 'failed')
    page.setState('ok', 'active')
    page.setState('@deepseek-ai/dsh-client-ui-tool', 'failed')
    expect(el.textContent).toContain('@deepseek-ai/dsh-client-ui-layout')
    expect(el.textContent).toContain('@deepseek-ai/dsh-client-ui-tool')
    expect(el.textContent).not.toContain('ok')
    expect(el.textContent).not.toContain('Loading plugins')
  })

  it('shows the complete sweep report', () => {
    const { el, page } = mount()
    const report = 'web boot: 1 entry did not activate\nx: pending (waiting for service: y)'
    page.fail(report)
    page.setState('a', 'active')
    expect(el.textContent).toContain(report)
    expect(el.textContent).not.toContain('Loading plugins')
  })

  it('exposes boot progress and failure as data attributes for the desktop probe', () => {
    const { el, page } = mount()
    page.setTotal(2)
    page.setState('a', 'active')
    page.setState('b', 'loading')
    const boot = el.querySelector<HTMLElement>('[data-dshd-boot-status="loading"]')
    expect(boot).toBeTruthy()
    expect(boot?.getAttribute('data-dshd-boot-ready')).toBe('1')
    expect(boot?.getAttribute('data-dshd-boot-total')).toBe('2')
    expect(boot?.getAttribute('data-dshd-boot-error')).toBe('')
    page.fail('boom')
    const failedRoot = el.querySelector<HTMLElement>('[data-dshd-boot-status="failed"]')
    expect(failedRoot).toBeTruthy()
    expect(failedRoot?.getAttribute('data-dshd-boot-error')).toBe('boom')
  })

  it('detaches on disposal', () => {
    const { el, page } = mount()
    page.dispose()
    expect(el.childNodes).toHaveLength(0)
  })

  it('renders a bounded failure detail block with copy and retry actions', async () => {
    const { el, page } = mount()
    const report = 'web boot: 1 entry did not activate\n  x: failed to import\n    at loader.ts:1:1'
    let copied = ''
    const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (text: string) => { copied = text } },
    })
    try {
      page.fail(report)
      const alert = el.querySelector('[role="alert"]')
      expect(alert).toBeTruthy()
      const pre = el.querySelector('pre')
      expect(pre?.textContent).toBe(report)
      const buttons = [...el.querySelectorAll('button')]
      expect(buttons.map(button => button.textContent)).toEqual(['Copy details', 'Retry'])
      buttons[0]?.click()
      await Promise.resolve()
      expect(copied).toBe(report)
      expect(buttons[0]?.textContent).toBe('Copied')
    } finally {
      if (originalClipboard) Object.defineProperty(navigator, 'clipboard', originalClipboard)
    }
  })
})
