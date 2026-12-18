// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { Toast } from '../src/client/Toast.tsx'
import { Modal } from '../src/client/Modal.tsx'

afterEach(cleanup)

const settle = () => act(async () => { await Promise.resolve() })

describe('Toast', () => {
  it('announces its text in the mounting commit and reports done after the hold-and-fade lifetime', () => {
    vi.useFakeTimers()
    try {
      const onDone = vi.fn()
      const view = render(<Toast text="最多添加 50 张图片" icon={<svg data-testid="icon" />} onDone={onDone} />)
      const banner = view.getByRole('alert')
      expect(banner.textContent).toContain('最多添加 50 张图片')
      expect(view.getByTestId('icon')).toBeTruthy()
      vi.advanceTimersByTime(3999)
      expect(onDone).not.toHaveBeenCalled()
      vi.advanceTimersByTime(1)
      expect(onDone).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('holds for the owner\'s window and hands the stylesheet the same value', async () => {
    vi.useFakeTimers()
    try {
      const onDone = vi.fn()
      const view = render(<Toast text="切换失败" holdMs={6000} onDone={onDone} />)
      await settle()
      // One value drives both, so a banner can never unmount mid-fade: the
      // timer waits the hold plus the fade, and the stylesheet delays the
      // fade by the same hold.
      expect(view.getByRole('alert').style.getPropertyValue('--dsh-toast-hold')).toBe('6000ms')
      vi.advanceTimersByTime(6999)
      expect(onDone).not.toHaveBeenCalled()
      vi.advanceTimersByTime(1)
      expect(onDone).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps its original expiry across rerenders and calls the latest completion handler', async () => {
    vi.useFakeTimers()
    try {
      const first = vi.fn()
      const latest = vi.fn()
      const view = render(<Toast text="archived" onDone={first} />)
      await settle()
      vi.advanceTimersByTime(1000)
      view.rerender(<Toast text="archived" onDone={latest} />)
      vi.advanceTimersByTime(2999)
      expect(first).not.toHaveBeenCalled()
      expect(latest).not.toHaveBeenCalled()
      vi.advanceTimersByTime(1)
      expect(first).not.toHaveBeenCalled()
      expect(latest).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps a notice clear of its overlapping composer without shifting an unobstructed notice', async () => {
    vi.useFakeTimers()
    const anchor = document.createElement('div')
    const measured = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.hasAttribute('data-dsh-toast')) return new DOMRect(620, 580, 318, 40)
      return new DOMRect()
    })
    try {
      document.body.appendChild(anchor)
      anchor.getBoundingClientRect = () => new DOMRect(120, window.innerHeight - 212, 712, 170)
      const view = render(<Toast text="anchored" anchor={anchor} onDone={vi.fn()} />)
      await settle()
      const stack = view.getByRole('alert').parentElement!
      expect(stack.style.left).toBe('')
      expect(window.innerHeight - Number.parseFloat(stack.style.bottom)).toBeLessThanOrEqual(anchor.getBoundingClientRect().top - 8)
      anchor.getBoundingClientRect = () => new DOMRect(100, window.innerHeight - 212, 400, 170)
      fireEvent(window, new Event('resize'))
      await settle()
      expect(stack.style.left).toBe('')
      expect(stack.style.bottom).toBe('')
    } finally { measured.mockRestore(); anchor.remove(); vi.useRealTimers() }
  })

  it('renders action chip buttons alongside text and hands each press to the owner', async () => {
    vi.useFakeTimers()
    try {
      const undo = vi.fn()
      const filter = vi.fn()
      const view = render(
        <Toast
          text="会话已归档，可"
          tone="success"
          actions={[
            { label: '撤销', onClick: undo },
            { prefix: '或', label: '筛选已归档会话', onClick: filter },
          ]}
          onDone={vi.fn()}
        />,
      )
      await settle()
      // The success tone brings the circled green check itself; no icon prop.
      const banner = view.getByRole('alert')
      const glyph = banner.querySelector('[aria-hidden]')
      expect(glyph?.className).toContain('success')
      expect(glyph?.querySelector('svg')).toBeTruthy()
      expect(banner.textContent).toBe('会话已归档，可撤销或筛选已归档会话')
      expect(banner.querySelector('[class*="actions"]')).toBeTruthy()
      fireEvent.click(view.getByRole('button', { name: '撤销' }))
      expect(undo).toHaveBeenCalledTimes(1)
      fireEvent.click(view.getByRole('button', { name: '筛选已归档会话' }))
      expect(filter).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('renders the default neutral info badge when no tone or icon is passed and cancels timer on unmount', async () => {
    vi.useFakeTimers()
    try {
      const onDone = vi.fn()
      const view = render(<Toast text="plain" onDone={onDone} />)
      await settle()
      const glyph = view.getByRole('alert').querySelector('[aria-hidden]')
      expect(glyph?.className).toContain('info')
      expect(glyph?.querySelector('svg')).toBeTruthy()
      view.unmount()
      vi.advanceTimersByTime(10_000)
      expect(onDone).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('renders semantic leading glyphs and data-tone for error and warning banners', async () => {
    const first = render(<Toast text="工作目录不存在" tone="error" onDone={vi.fn()} />)
    await settle()
    const errorBanner = first.getByRole('alert')
    expect(errorBanner.getAttribute('data-tone')).toBe('error')
    const errorGlyph = errorBanner.querySelector('[aria-hidden]')
    expect(errorGlyph?.className).toContain('error')
    const errorIconId = errorGlyph?.querySelector('svg')?.getAttribute('data-icon')
    expect(errorIconId).toBeTruthy()
    first.unmount()

    const second = render(<Toast text="目录已降级" tone="warning" onDone={vi.fn()} />)
    await settle()
    const warnBanner = second.getByRole('alert')
    expect(warnBanner.getAttribute('data-tone')).toBe('warning')
    const warnGlyph = warnBanner.querySelector('[aria-hidden]')
    expect(warnGlyph?.className).toContain('warning')
    const warnIconId = warnGlyph?.querySelector('svg')?.getAttribute('data-icon')
    expect(warnIconId).toBeTruthy()
    expect(errorIconId).not.toBe(warnIconId)
  })

  it('shares a body stack across owners and releases it after the final notice unmounts', async () => {
    const first = render(<section style={{ transform: 'translateX(10px)' }}><Toast text="First" holdMs={null} onDone={vi.fn()} /></section>)
    const second = render(<Toast text="Second" holdMs={null} onDone={vi.fn()} />)
    await settle()
    const [one, two] = screen.getAllByRole('alert')
    expect(one?.parentElement).toBe(two?.parentElement)
    expect(one?.parentElement?.parentElement).toBe(document.body)
    expect(first.container.contains(one!)).toBe(false)
    expect(document.querySelectorAll('[data-dsh-toast-stack]')).toHaveLength(1)
    first.unmount()
    expect(screen.getByRole('alert').textContent).toBe('Second')
    second.unmount()
    await settle()
    expect(document.querySelector('[data-dsh-toast-stack]')).toBeNull()
  })

  it('holds actionable failures for the action window, then fades, and preserves disabled action gates', async () => {
    vi.useFakeTimers()
    try {
      const retry = vi.fn(), discard = vi.fn(), dismissed = vi.fn()
      render(<Toast text="Rejected" holdMs={null} dismissLabel="Dismiss notice" onDone={dismissed}
        actions={[{ label: 'Retry', disabled: true, onClick: retry }, { label: 'Discard', onClick: discard }]} />)
      await settle()
      act(() => { vi.advanceTimersByTime(6_000) })
      expect(screen.getByRole('alert').textContent).toContain('Rejected')
      expect(dismissed).not.toHaveBeenCalled()
      expect(screen.getAllByRole('button').map(button => button.textContent)).toEqual(['Retry', 'Discard'])
      const retryButton = screen.getByRole('button', { name: 'Retry' })
      expect(retryButton).toHaveProperty('disabled', true)
      fireEvent.click(retryButton)
      expect(retry).not.toHaveBeenCalled()
      fireEvent.click(screen.getByRole('button', { name: 'Discard' }))
      expect(discard).toHaveBeenCalledOnce()
      act(() => { vi.advanceTimersByTime(1_000) })
      expect(dismissed).toHaveBeenCalledOnce()
    } finally { vi.useRealTimers() }
  })

  it('hides a retained inactive owner and resumes only the remaining visible lifetime', async () => {
    vi.useFakeTimers()
    try {
      const done = vi.fn()
      const view = render(<section><Toast text="Saved" onDone={done} /></section>)
      await settle()
      act(() => { vi.advanceTimersByTime(1000) })
      view.rerender(<section hidden><Toast text="Saved" onDone={done} /></section>)
      await settle()
      expect(screen.queryByRole('alert')).toBeNull()
      act(() => { vi.advanceTimersByTime(10_000) })
      expect(done).not.toHaveBeenCalled()
      view.rerender(<section><Toast text="Saved" onDone={done} /></section>)
      await settle()
      expect(screen.getByRole('alert').textContent).toBe('Saved')
      act(() => { vi.advanceTimersByTime(2999) })
      expect(done).not.toHaveBeenCalled()
      act(() => { vi.advanceTimersByTime(1) })
      expect(done).toHaveBeenCalledOnce()
    } finally { vi.useRealTimers() }
  })

  it.each([false, true])('includes sibling notice actions in its modal keyboard order with background notice %s', async (withBackground) => {
    const retry = vi.fn(), discard = vi.fn()
    function Owner() {
      const [open, setOpen] = useState(true)
      const [notice, setNotice] = useState(true)
      return <><section>
        <Modal open={open} title="Settings" closeLabel="Close settings" onClose={() => { setOpen(false) }}
          onKeyDownCapture={event => { if (event.key === 'Tab') event.preventDefault() }}>
          <button>Inside</button>
        </Modal>
        {notice && <Toast text="Conflict" holdMs={null} onDone={() => { setNotice(false) }}
          actions={[{ label: 'Retry', onClick: retry }, { label: 'Discard', onClick: discard }, { label: 'Dismiss conflict', onClick: () => { setNotice(false) } }]} />}
      </section>{withBackground && <section><Toast text="Background" holdMs={null} onDone={() => {}} actions={[{ label: 'Background action', onClick: vi.fn() }]} /></section>}</>
    }
    render(<Owner />)
    await settle()
    const background = withBackground ? screen.getByText('Background').closest<HTMLElement>('[data-dsh-toast]')! : null
    if (background !== null) expect(background.inert).toBe(true)
    const inside = screen.getByRole('button', { name: 'Inside' })
    inside.focus()
    fireEvent.keyDown(inside, { key: 'Tab' })
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Retry' }))
    fireEvent.click(document.activeElement!)
    expect(retry).toHaveBeenCalledOnce()
    fireEvent.keyDown(document.activeElement!, { key: 'Tab' })
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Discard' }))
    fireEvent.click(document.activeElement!)
    expect(discard).toHaveBeenCalledOnce()
    fireEvent.keyDown(document.activeElement!, { key: 'Tab' })
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Dismiss conflict' }))
    fireEvent.click(document.activeElement!)
    await settle()
    expect(screen.queryByText('Conflict')).toBeNull()
    expect(screen.getByRole('dialog', { name: 'Settings' })).toBeTruthy()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Close settings' }))
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    await settle()
    expect(screen.queryByRole('dialog')).toBeNull()
    if (background !== null) expect(background.inert).toBe(false)
  })

  it('avoids overlapping modal header/footer geometrically while docking bottom-right when clear', async () => {
    let headerTop = 96
    let footerTop = 736
    let modalHorizontalStart = 420
    let modalHorizontalWidth = 480
    const measured = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.hasAttribute('data-dsh-modal-header')) return new DOMRect(modalHorizontalStart, headerTop, modalHorizontalWidth, 62)
      if (this.hasAttribute('data-dsh-modal-footer')) return new DOMRect(modalHorizontalStart, footerTop, modalHorizontalWidth, 36)
      if (this.hasAttribute('data-dsh-toast')) return new DOMRect(580, 680, 420, 64)
      return new DOMRect()
    })
    const height = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute('data-dsh-toast-stack') ? 64 : 0
    })
    try {
      render(<section><Modal open title="Add connection" closeLabel="Close connection" onClose={() => {}}
        footer={<button>Cancel connection</button>}><input aria-label="Connection name" /></Modal>
      <Toast text="A connection name is required" holdMs={null} onDone={() => {}} actions={[{ label: 'Dismiss validation', onClick: () => {} }]} /></section>)
      await settle()
      const notice = screen.getByRole('alert')
      const stack = notice.parentElement!
      const bottomEdge = window.innerHeight - Number.parseFloat(stack.style.bottom)
      const limit = Number.parseFloat(stack.style.maxHeight)
      expect(bottomEdge).toBeLessThanOrEqual(footerTop - 8)
      expect(bottomEdge - limit).toBeGreaterThanOrEqual(headerTop + 62 + 8)
      expect(screen.getByRole('button', { name: 'Close connection' })).toHaveProperty('disabled', false)
      expect(screen.getByRole('button', { name: 'Cancel connection' })).toHaveProperty('disabled', false)
      headerTop = 640
      footerTop = 716
      fireEvent(window, new Event('resize'))
      await settle()
      const resizedBottom = window.innerHeight - Number.parseFloat(stack.style.bottom)
      const resizedLimit = Number.parseFloat(stack.style.maxHeight)
      expect(resizedBottom).toBeLessThanOrEqual(headerTop - 8)
      expect(resizedBottom - resizedLimit).toBeGreaterThanOrEqual(24)
      modalHorizontalStart = 20
      modalHorizontalWidth = 220
      fireEvent(window, new Event('resize'))
      await settle()
      expect(stack.style.top).toBe('')
      expect(stack.style.bottom).toBe('')
    } finally { measured.mockRestore(); height.mockRestore() }
  })

  it('prefers a usable side gutter over squeezing toast below renderedHeight into a 4px vertical sliver', async () => {
    const measured = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      // At 1024x768, dialog rect [36..748] leaves only a 4px vertical band [24, 28], while right gutter is 1024 - 20 - (820 + 8) = 176px.
      if (this.getAttribute('role') === 'dialog') return new DOMRect(204, 36, 616, 712)
      if (this.hasAttribute('data-dsh-toast')) return new DOMRect(584, 684, 420, 64)
      return new DOMRect()
    })
    const height = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute('data-dsh-toast-stack') ? 64 : 0
    })
    try {
      render(<section><Modal open headless title="Tall dialog" onClose={() => {}}><input aria-label="Dialog field" /></Modal>
      <Toast text="Notification" holdMs={null} onDone={() => {}} actions={[{ label: 'Dismiss', onClick: () => {} }]} /></section>)
      await settle()
      const stack = screen.getByRole('alert').parentElement!
      expect(stack.dataset.dshAvoidGutter).toBe('')
      expect(stack.style.width).toBe('176px')
      expect(stack.style.maxHeight).toBe('724px')
    } finally { measured.mockRestore(); height.mockRestore() }
  })

  it('keeps simultaneous notices free of custom dialog header overlap and adjusts on height resize', async () => {
    let contentHeight = 100
    const measured = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.hasAttribute('data-dsh-modal-header')) return new DOMRect(480, 620, 480, 140)
      if (this.hasAttribute('data-dsh-toast')) return new DOMRect(580, 768 - contentHeight - 20, 420, contentHeight)
      return new DOMRect()
    })
    const height = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute('data-dsh-toast-stack') ? contentHeight : 0
    })
    try {
      render(<section><Modal open headless title="Shortcuts" onClose={() => {}}>
        <header data-dsh-modal-header=""><button>Close shortcuts</button></header>
        <input aria-label="Search shortcuts" />
      </Modal>
      <Toast text="Saved" tone="success" onDone={() => {}} actions={[{ label: 'Dismiss result', onClick: () => {} }]} />
      <Toast text="Conflict" holdMs={null} onDone={() => {}} actions={[{ label: 'Dismiss conflict', onClick: () => {} }]} /></section>)
      await settle()
      const notices = screen.getAllByRole('alert')
      const stack = notices[0]!.parentElement!
      const bottomEdge = window.innerHeight - Number.parseFloat(stack.style.bottom)
      const limit = Number.parseFloat(stack.style.maxHeight)
      expect(bottomEdge).toBeLessThanOrEqual(620 - 8)
      expect(limit).toBeGreaterThanOrEqual(contentHeight)
      expect(notices.every(notice => !notice.inert)).toBe(true)
      expect(screen.getByRole('textbox', { name: 'Search shortcuts' })).toBeTruthy()
      contentHeight = 180
      fireEvent(window, new Event('resize'))
      await settle()
      expect(window.innerHeight - Number.parseFloat(stack.style.bottom)).toBeLessThanOrEqual(620 - 8)
      expect(Number.parseFloat(stack.style.maxHeight)).toBeGreaterThanOrEqual(contentHeight)
    } finally { measured.mockRestore(); height.mockRestore() }
  })

  it('gives an editor sibling notice ownership before its enclosing settings dialog', async () => {
    function Settings() {
      const [editor, setEditor] = useState(false)
      const [failure, setFailure] = useState(false)
      return <Modal open title="Settings" closeLabel="Close settings" onClose={() => {}}>
        <section>
          <button onClick={() => { setEditor(true) }}>Edit prices</button>
          <Modal open={editor} title="Prices" closeLabel="Close prices" onClose={() => { setEditor(false) }}>
            <input aria-label="Draft price" defaultValue="invalid price" />
            <button onClick={() => { setFailure(true) }}>Save prices</button>
          </Modal>
          {failure && <Toast text="Prices rejected" holdMs={null} onDone={() => { setFailure(false) }}
            actions={[{ label: 'Dismiss price error', onClick: () => { setFailure(false) } }]} />}
        </section>
      </Modal>
    }
    render(<Settings />)
    fireEvent.click(screen.getByRole('button', { name: 'Edit prices' }))
    await settle()
    const save = screen.getByRole('button', { name: 'Save prices' })
    fireEvent.click(save)
    await settle()
    expect(screen.getByRole('alert').inert).toBe(false)
    save.focus()
    fireEvent.keyDown(save, { key: 'Tab' })
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Dismiss price error' }))
    fireEvent.click(document.activeElement!)
    await settle()
    expect(screen.queryByText('Prices rejected')).toBeNull()
    expect(screen.getByRole('dialog', { name: 'Prices' })).toBeTruthy()
    expect(screen.getByRole('textbox', { name: 'Draft price' })).toHaveProperty('value', 'invalid price')
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Close prices' }))
  })

  it('assigns a notice registered before its sibling editor to that editor in the opening commit', async () => {
    function Settings() {
      const [editor, setEditor] = useState(false)
      const [notice, setNotice] = useState('Ready')
      return <Modal open title="Settings" closeLabel="Close settings" onClose={() => {}}>
        <section>
          <button onClick={() => { setEditor(true); setNotice('Prices rejected') }}>Edit prices</button>
          <Toast text={notice} holdMs={null} onDone={() => {}} actions={[{ label: 'Dismiss price error', onClick: () => {} }]} />
          <Modal open={editor} title="Prices" closeLabel="Close prices" onClose={() => { setEditor(false) }}>
            <input aria-label="Draft price" />
          </Modal>
        </section>
      </Modal>
    }
    render(<Settings />)
    await settle()
    fireEvent.click(screen.getByRole('button', { name: 'Edit prices' }))
    const notice = screen.getByRole('alert')
    expect(notice.textContent).toContain('Prices rejected')
    expect(notice.inert).toBe(false)
    const input = screen.getByRole('textbox', { name: 'Draft price' })
    input.focus()
    fireEvent.keyDown(input, { key: 'Tab' })
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Dismiss price error' }))
    await settle()
    expect(notice.inert).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'Close prices' }))
    await settle()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByRole('dialog', { name: 'Settings' })).toBeTruthy()
  })

  it('keeps a closed editor notice hidden under its parent and restores it when the editor remounts', async () => {
    vi.useFakeTimers()
    try {
      function Settings() {
        const [editor, setEditor] = useState(true)
        return <Modal open title="Settings" closeLabel="Close settings" onClose={() => {}}>
          <section>
            <button onClick={() => { setEditor(true) }}>Edit prices</button>
            <Modal open={editor} title="Prices" closeLabel="Close prices" onClose={() => { setEditor(false) }}>
              <input aria-label="Draft price" defaultValue="invalid price" />
            </Modal>
            <Toast text="Prices rejected" holdMs={null} onDone={() => {}} actions={[{ label: 'Dismiss price error', onClick: () => {} }]} />
          </section>
        </Modal>
      }
      render(<Settings />)
      await settle()
      const notice = screen.getByRole('alert')
      const firstEditor = screen.getByRole('dialog', { name: 'Prices' })
      fireEvent.click(screen.getByRole('button', { name: 'Close prices' }))
      await act(async () => { vi.advanceTimersByTime(200); await Promise.resolve() })
      expect(firstEditor.isConnected).toBe(false)
      expect(screen.getByRole('dialog', { name: 'Settings' })).toBeTruthy()
      expect(screen.queryByRole('alert')).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: 'Edit prices' }))
      await settle()
      expect(screen.getByRole('alert')).toBe(notice)
      expect(notice.inert).toBe(false)
      const input = screen.getByRole('textbox', { name: 'Draft price' })
      input.focus()
      fireEvent.keyDown(input, { key: 'Tab' })
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Dismiss price error' }))
    } finally { vi.useRealTimers() }
  })

  it('pauses auto-dismiss on pointer hover and keyboard focus, then resumes remaining time', async () => {
    vi.useFakeTimers()
    try {
      const onDone = vi.fn()
      render(
        <Toast
          text="Saved"
          holdMs={3000}
          actions={[{ label: 'Undo', onClick: vi.fn() }]}
          onDone={onDone}
        />,
      )
      await settle()
      const banner = screen.getByRole('alert')
      expect(banner.getAttribute('aria-atomic')).toBe('true')

      act(() => { vi.advanceTimersByTime(1000) })
      fireEvent.mouseEnter(banner)
      expect(banner.getAttribute('data-paused')).toBe('true')
      act(() => { vi.advanceTimersByTime(10_000) })
      expect(onDone).not.toHaveBeenCalled()

      // Moving focus inside before mouse leaves keeps the timer paused.
      const undo = screen.getByRole('button', { name: 'Undo' })
      fireEvent.focus(undo)
      fireEvent.mouseLeave(banner)
      expect(banner.getAttribute('data-paused')).toBe('true')
      act(() => { vi.advanceTimersByTime(10_000) })
      expect(onDone).not.toHaveBeenCalled()

      fireEvent.blur(undo, { relatedTarget: document.body })
      expect(banner.getAttribute('data-paused')).toBeNull()
      act(() => { vi.advanceTimersByTime(2999) })
      expect(onDone).not.toHaveBeenCalled()
      act(() => { vi.advanceTimersByTime(1) })
      expect(onDone).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })

  it('dismisses on Escape when focused and restores non-modal focus on unmount', async () => {
    function Harness() {
      const [open, setOpen] = useState(true)
      return (
        <div>
          <button type="button">Trigger button</button>
          {open && (
            <Toast
              text="Action failed"
              tone="error"
              actions={[{ label: 'Retry', onClick: vi.fn() }]}
              onDone={() => { setOpen(false) }}
            />
          )}
        </div>
      )
    }

    render(<Harness />)
    await settle()
    const trigger = screen.getByRole('button', { name: 'Trigger button' })
    const retry = screen.getByRole('button', { name: 'Retry' })
    trigger.focus()
    expect(document.activeElement).toBe(trigger)

    fireEvent.focusIn(retry, { relatedTarget: trigger })
    retry.focus()
    expect(document.activeElement).toBe(retry)

    fireEvent.keyDown(retry, { key: 'Escape' })
    await settle()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(document.activeElement).toBe(trigger)
  })

  it('lets Escape reach document menu listeners when an active menu popover is open', async () => {
    const onDone = vi.fn()
    const docEscape = vi.fn((event: KeyboardEvent) => event.defaultPrevented)
    document.addEventListener('keydown', docEscape)
    try {
      render(
        <div>
          <div data-menu-material="translucent" role="group">Open popover</div>
          <Toast
            text="Catalog failed"
            tone="warning"
            actions={[{ label: 'Reload', onClick: vi.fn() }]}
            onDone={onDone}
          />
        </div>,
      )
      await settle()
      const reload = screen.getByRole('button', { name: 'Reload' })
      reload.focus()
      fireEvent.keyDown(reload, { key: 'Escape' })
      expect(onDone).toHaveBeenCalledOnce()
      expect(docEscape).toHaveBeenCalledOnce()
      expect(docEscape.mock.results[0]?.value).toBe(false)
    } finally {
      document.removeEventListener('keydown', docEscape)
    }
  })

  it('defaults error notices to an 8s hold and dismisses immediately via the close button when dismissible', async () => {
    vi.useFakeTimers()
    try {
      const onDone = vi.fn()
      render(<Toast text="保存失败" tone="error" dismissible dismissLabel="关闭通知" onDone={onDone} />)
      await settle()
      const banner = screen.getByRole('alert')
      expect(banner.style.getPropertyValue('--dsh-toast-hold')).toBe('8000ms')
      act(() => { vi.advanceTimersByTime(4000) })
      expect(onDone).not.toHaveBeenCalled()
      fireEvent.click(screen.getByRole('button', { name: '关闭通知' }))
      expect(onDone).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })

  it('collapses stack-trace errors into a concise summary with expandable scrollable detail, copy, and timer pause', async () => {
    vi.useFakeTimers()
    const writeText = vi.fn(async () => {})
    const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    try {
      const onDone = vi.fn()
      const stackText = [
        'dsh: startup failed: 3 required plugins did not activate',
        'Failed plugins (3):',
        '  web-startup',
        '    Package: @deepseek-ai/dsh-web-app/startup',
        '    Error [ERR_MODULE_NOT_FOUND]: Cannot find module',
        '    at ModuleLoader.resolve (node:internal/modules/esm/loader:123:45)',
      ].join('\n')
      render(
        <Toast
          text={stackText}
          tone="error"
          detailsLabel="详情"
          hideDetailsLabel="收起"
          copyLabel="复制"
          copiedLabel="已复制"
          onDone={onDone}
        />,
      )
      await settle()
      const banner = screen.getByRole('alert')
      expect(banner.textContent).toContain('dsh: startup failed: 3 required plugins did not activate')
      expect(banner.querySelector('[data-dsh-toast-detail]')).toBeNull()

      const toggle = screen.getByRole('button', { name: '详情' })
      expect(toggle.getAttribute('aria-expanded')).toBe('false')
      fireEvent.click(toggle)
      expect(toggle.getAttribute('aria-expanded')).toBe('true')
      expect(banner.getAttribute('data-paused')).toBe('true')
      const detailPre = banner.querySelector('[data-dsh-toast-detail]')
      expect(detailPre?.textContent).toBe(stackText)

      // Expanding pauses auto-dismiss indefinitely until collapsed.
      act(() => { vi.advanceTimersByTime(20_000) })
      expect(onDone).not.toHaveBeenCalled()

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: '复制' }))
        await Promise.resolve()
      })
      expect(writeText).toHaveBeenCalledWith(stackText)
      expect(screen.getByRole('button', { name: '已复制' })).toBeTruthy()
      const closeBtn = banner.querySelector('button[aria-label]') as HTMLButtonElement | null
      expect(closeBtn).toBeTruthy()
      fireEvent.click(closeBtn!)
      expect(onDone).toHaveBeenCalledOnce()
    } finally {
      if (originalClipboard) Object.defineProperty(navigator, 'clipboard', originalClipboard)
      vi.useRealTimers()
    }
  })
})
