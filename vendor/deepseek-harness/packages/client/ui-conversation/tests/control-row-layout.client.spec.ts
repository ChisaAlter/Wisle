// @vitest-environment jsdom
import './control-row-dom.ts'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { observeControlRow } from '../src/client/skeleton/control-row-layout.ts'

afterEach(() => {
  document.body.replaceChildren()
  vi.unstubAllGlobals()
})

function fixture() {
  const row = document.createElement('div')
  row.style.padding = '2px 8px 6px'
  row.style.columnGap = '12px'
  const tools = document.createElement('div')
  const trailing = document.createElement('div')
  const label = document.createElement('span')
  label.textContent = 'Long model'
  trailing.append(label)
  row.append(tools, trailing)
  document.body.append(row)
  const sizes = { row: 400, tools: 180, trailing: 220 }
  const rowRect = vi.fn(() => new DOMRect(0, 0, sizes.row, 36))
  row.getBoundingClientRect = rowRect
  tools.getBoundingClientRect = () => new DOMRect(0, 0, tools.hidden ? 0 : sizes.tools, 28)
  trailing.getBoundingClientRect = () => new DOMRect(0, 0,
    row.hasAttribute('data-model-compact') ? 70 : sizes.trailing, 28)
  const observe = vi.fn()
  const disconnect = vi.fn()
  let resized: () => void = () => {}
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) { resized = callback }
    observe = observe
    disconnect = disconnect
  })
  let nextFrameId = 1
  const frames = new Map<number, FrameRequestCallback>()
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    const id = nextFrameId++
    frames.set(id, cb)
    return id
  })
  const cancelFrame = vi.fn((id: number) => { frames.delete(id) })
  vi.stubGlobal('cancelAnimationFrame', cancelFrame)
  const flushFrames = () => {
    const pending = [...frames.entries()]
    frames.clear()
    for (const [, cb] of pending) cb(performance.now())
  }
  const dispose = observeControlRow(row)
  onTestFinished(dispose)
  return { row, tools, label, sizes, rowRect, observe, disconnect, dispose, resize: () => { resized() }, frames, cancelFrame, flushFrames }
}

describe('composer control row measurement', () => {
  it('avoids synchronous forced reflow on mount and coalesces DOM mutations into one animation frame', async () => {
    const { row, tools, label, rowRect, flushFrames } = fixture()
    // Zero synchronous layout reads on mount.
    expect(rowRect).not.toHaveBeenCalled()
    expect(row.hasAttribute('data-model-compact')).toBe(false)

    // Multiple mutations before the frame coalesce into a single measurement.
    label.firstChild!.textContent = 'Longer model name'
    tools.append(document.createElement('button'))
    await Promise.resolve()
    expect(rowRect).not.toHaveBeenCalled()

    flushFrames()
    expect(rowRect).toHaveBeenCalledTimes(1)
    expect(row.hasAttribute('data-model-compact')).toBe(true)
  })

  it('collapses on expanded demand and remains stable across resize deliveries', () => {
    const { row, sizes, observe, resize, flushFrames } = fixture()
    expect(observe).toHaveBeenCalledTimes(3)
    flushFrames()
    expect(row.hasAttribute('data-model-compact')).toBe(true)
    for (let i = 0; i < 3; i++) {
      resize()
      flushFrames()
      expect(row.hasAttribute('data-model-compact')).toBe(true)
    }
    sizes.row = 428
    resize()
    flushFrames()
    expect(row.hasAttribute('data-model-compact')).toBe(false)
    sizes.row -= 0.25
    resize()
    flushFrames()
    expect(row.hasAttribute('data-model-compact')).toBe(true)
  })

  it('leaves the observed row unchanged inside a size notification and measures once in the next frame', () => {
    const { row, sizes, resize, frames, flushFrames } = fixture()
    flushFrames()
    sizes.row = 428
    resize()
    resize()
    expect(row.hasAttribute('data-model-compact')).toBe(true)
    expect(frames.size).toBe(1)
    flushFrames()
    expect(row.hasAttribute('data-model-compact')).toBe(false)
  })

  it('remeasures changed text while collapsed without a row resize', async () => {
    const { row, label, sizes, flushFrames } = fixture()
    flushFrames()
    sizes.trailing = 100
    label.firstChild!.textContent = 'Short'
    await Promise.resolve()
    flushFrames()
    expect(row.hasAttribute('data-model-compact')).toBe(false)
    sizes.trailing = 250
    label.replaceChildren('Another long model')
    await Promise.resolve()
    flushFrames()
    expect(row.hasAttribute('data-model-compact')).toBe(true)
  })

  it('accounts for inserted controls and hidden groups', async () => {
    const { row, tools, sizes, flushFrames } = fixture()
    flushFrames()
    tools.hidden = true
    await Promise.resolve()
    flushFrames()
    expect(row.hasAttribute('data-model-compact')).toBe(false)
    tools.hidden = false
    await Promise.resolve()
    flushFrames()
    expect(row.hasAttribute('data-model-compact')).toBe(true)
    sizes.tools = 100
    tools.append(document.createElement('button'))
    await Promise.resolve()
    flushFrames()
    expect(row.hasAttribute('data-model-compact')).toBe(false)
  })

  it('remeasures after font loading and disconnects all notifications', async () => {
    const { row, label, sizes, disconnect, dispose, resize, cancelFrame, frames, flushFrames } = fixture()
    flushFrames()
    sizes.trailing = 100
    document.fonts.dispatchEvent(new Event('loadingdone'))
    flushFrames()
    expect(row.hasAttribute('data-model-compact')).toBe(false)
    resize()
    expect(frames.size).toBe(1)
    const pending = [...frames.keys()][0]
    dispose()
    expect(cancelFrame).toHaveBeenCalledWith(pending)
    expect(frames.size).toBe(0)
    expect(disconnect).toHaveBeenCalledOnce()
    sizes.trailing = 300
    label.replaceChildren('Unobserved model')
    document.fonts.dispatchEvent(new Event('loadingdone'))
    await Promise.resolve()
    flushFrames()
    expect(row.hasAttribute('data-model-compact')).toBe(false)
  })
})
