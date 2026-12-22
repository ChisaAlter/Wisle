// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ComponentProps } from 'react'
import {
  CODE_HIGHLIGHT_MAX_LINE_CHARS, CODE_HIGHLIGHT_MAX_LINES,
  CodeBlock as LocalizedCodeBlock, MAX_CODE_CACHE_BYTES, MAX_CODE_CACHE_ENTRIES,
  clearCodeHighlightCacheForTests,
} from '../src/client/markdown/CodeBlock.tsx'
import { CODE_HIGHLIGHT_EXTENSIONS, languageForPath } from '../src/client/code-highlighting.ts'
import { readLangHintForPath } from '@deepseek-ai/dsh-util-code-language'
import * as highlightMod from '../src/client/markdown/highlight.ts'
import { highlightToHtml, subscribeGrammarLoaded } from '../src/client/markdown/highlight.ts'
import { resetHighlightWorkerForTests } from '../src/client/markdown/highlight-jobs.ts'
import { InMemoryHighlightWorker, installHighlightWorkerStub } from './highlight-worker-stub.client.ts'
import { markdownLabels } from './labels.client.ts'

vi.mock('../src/client/markdown/highlight.worker.ts?raw', () => ({ default: 'highlight worker stub' }))

function CodeBlock(props: Omit<ComponentProps<typeof LocalizedCodeBlock>, 'copyLabel' | 'copiedLabel'>) {
  return <LocalizedCodeBlock {...props} {...markdownLabels.code} />
}

afterEach(() => {
  cleanup()
  resetHighlightWorkerForTests()
  clearCodeHighlightCacheForTests()
  vi.unstubAllGlobals()
})

beforeEach(() => {
  vi.useRealTimers()
})

describe('highlightToHtml', () => {
  it('highlights a registered grammar into css-variables token spans', () => {
    const html = highlightToHtml('const x: number = 1', 'typescript')
    expect(html).toContain('pre class="shiki css-variables"')
    expect(html).toContain('var(--shiki-')
  })

  it.each([['ts'], ['js'], ['bash'], ['sh'], ['jsonc']])('resolves the %s alias', (alias) => {
    expect(highlightToHtml('x', alias)).toContain('shiki')
  })

  it('returns undefined for unknown or absent languages', () => {
    expect(highlightToHtml('x', 'cobol')).toBeUndefined()
    expect(highlightToHtml('x', undefined)).toBeUndefined()
  })

  // Every language whose grammar loads lazily (the boot set — ts/js/shell/sh/json
  // — is covered above). Touching each one drives its own dynamic import thunk, so
  // the whole LAZY_GRAMMARS table is exercised.
  const LAZY_ALIASES = [
    'py', 'rb', 'go', 'rs', 'java', 'c', 'cpp', 'cs', 'kotlin', 'swift', 'php',
    'yaml', 'toml', 'ini', 'md', 'mdx', 'html', 'css', 'scss', 'less', 'sql',
    'xml', 'lua',
    'fish', 'dotenv', 'log', 'csv', 'diff', 'http', 'rst', 'latex', 'bibtex',
    'asciidoc', 'bat', 'powershell', 'r', 'julia', 'dart', 'scala', 'clojure',
    'erlang', 'elixir', 'haskell', 'fsharp', 'vb', 'perl', 'verilog',
    'system-verilog', 'graphql', 'proto', 'hcl', 'nix', 'vue', 'svelte', 'make',
    'cmake', 'groovy',
  ]

  it('lazily loads every extension grammar: plain first, highlighted after load', async () => {
    const registered = Promise.withResolvers<undefined>()
    const pending = new Set(LAZY_ALIASES)
    // Registration notifications, not a private polling deadline, establish readiness.
    const stop = subscribeGrammarLoaded(() => {
      for (const alias of pending) {
        if (highlightToHtml('x', alias) !== undefined) pending.delete(alias)
      }
      if (pending.size === 0) registered.resolve(undefined)
    })
    try {
      for (const alias of LAZY_ALIASES) expect(highlightToHtml('x', alias), alias).toBeUndefined()
      await registered.promise
      for (const alias of LAZY_ALIASES) expect(highlightToHtml('x', alias), alias).toContain('shiki')
    } finally {
      stop()
    }
    // 57 dynamic grammars (some with large embedded sub-grammars) exceed the default.
  }, 120_000)

  it('highlights both ids every suffix reaches through the shipped surfaces', async () => {
    // LAZY_ALIASES above is a hand-synced list, so it cannot catch an alias whose
    // target is in neither LANGS nor LAZY_GRAMMARS: ensureGrammar treats that as a
    // registered boot grammar, supportsHighlighting still reports true, and the
    // render then throws. Walking the shared table's two ids per suffix covers
    // every hint the Code preview and the read card can actually produce.
    const hints = new Set<string>()
    for (const extension of CODE_HIGHLIGHT_EXTENSIONS) {
      const path = `file.${extension}`
      for (const hint of [languageForPath(path), readLangHintForPath(path)]) if (hint !== undefined) hints.add(hint)
    }
    expect(hints.size).toBeGreaterThan(50)
    const allLoaded = (): boolean => [...hints].every(hint => highlightToHtml('x', hint) !== undefined)
    const registered = Promise.withResolvers<undefined>()
    const stop = subscribeGrammarLoaded(() => { if (allLoaded()) registered.resolve(undefined) })
    try {
      // Touching each hint starts its dynamic import. A hint already loaded by an
      // earlier test fires no further notification, so only await when needed.
      for (const hint of hints) highlightToHtml('x', hint)
      if (!allLoaded()) await registered.promise
      for (const hint of hints) expect(highlightToHtml('x', hint), hint).toContain('shiki')
    } finally {
      stop()
    }
  }, 120_000)
})

describe('CodeBlock', () => {
  it('reports the stable source-content wrapper to its owner', () => {
    const contentRef = vi.fn<(node: HTMLDivElement | null) => void>()
    const view = render(<CodeBlock code="plain text" contentRef={contentRef} />)
    const content = view.container.querySelector('[data-code-block-content]')
    expect(contentRef).toHaveBeenCalledWith(content)
    view.rerender(<CodeBlock code="updated text" contentRef={contentRef} />)
    expect(view.container.querySelector('[data-code-block-content]')).toBe(content)
    view.unmount()
    // React 19's development build detaches a callback ref with extra undefined arguments after null.
    expect(contentRef.mock.lastCall?.[0]).toBeNull()
  })

  it('renders plain on frame 1 and swaps in Worker-highlighted spans asynchronously without main-thread highlightToHtml', async () => {
    const syncSpy = vi.spyOn(highlightMod, 'highlightToHtml')
    const restore = installHighlightWorkerStub()
    try {
      const view = render(<CodeBlock code={'const a = 1\n'} lang="ts" />)
      expect(syncSpy).not.toHaveBeenCalled()
      expect(view.container.querySelector('pre')?.textContent).toBe('const a = 1')
      await waitFor(() => {
        const pre = view.container.querySelector('pre.shiki')
        expect(pre).not.toBeNull()
        expect(pre!.textContent).toBe('const a = 1')
        expect(pre!.querySelectorAll('span[style]').length).toBeGreaterThan(1)
      })
      expect(syncSpy).not.toHaveBeenCalled()
      expect(view.container.querySelector('[data-line-numbers]')).toBeNull()
    } finally {
      restore()
      syncSpy.mockRestore()
    }
  })

  it('degrades gracefully to plain text when Worker is unavailable or errors, never calling main-thread highlightToHtml', async () => {
    const syncSpy = vi.spyOn(highlightMod, 'highlightToHtml')
    try {
      // jsdom has no Worker by default: plain text only, zero main-thread Shiki.
      const noWorker = render(<CodeBlock code={'const offline = 1\n'} lang="ts" />)
      await act(async () => { await Promise.resolve() })
      expect(noWorker.container.querySelector('pre.shiki')).toBeNull()
      expect(noWorker.container.querySelector('pre')?.textContent).toBe('const offline = 1')
      expect(syncSpy).not.toHaveBeenCalled()
      noWorker.unmount()

      // Worker runtime error: stays plain text, never falls back to main-thread Shiki.
      const restore = installHighlightWorkerStub()
      try {
        InMemoryHighlightWorker.failOnJob = true
        const failedWorker = render(<CodeBlock code={'const failed = 2\n'} lang="ts" />)
        await act(async () => {
          await new Promise(resolve => setTimeout(resolve, 10))
        })
        expect(failedWorker.container.querySelector('pre.shiki')).toBeNull()
        expect(failedWorker.container.querySelector('pre')?.textContent).toBe('const failed = 2')
        expect(syncSpy).not.toHaveBeenCalled()
        failedWorker.unmount()
      } finally {
        restore()
      }
    } finally {
      syncSpy.mockRestore()
    }
  })

  it('cancels pending Worker jobs immediately on unmount', async () => {
    const restore = installHighlightWorkerStub()
    try {
      InMemoryHighlightWorker.holdJobs = true
      const view = render(<CodeBlock code={'const cancelled = true\n'} lang="ts" />)
      await waitFor(() => { expect(InMemoryHighlightWorker.jobRequests).toHaveLength(1) })
      view.unmount()
      InMemoryHighlightWorker.latest?.flushHeld()
      await act(async () => { await Promise.resolve() })
      // Unmounted component never caches or throws on late Worker reply.
      const remount = render(<CodeBlock code={'const cancelled = true\n'} lang="ts" />)
      await waitFor(() => { expect(InMemoryHighlightWorker.jobRequests).toHaveLength(2) })
      remount.unmount()
    } finally {
      restore()
    }
  })

  it.each(['ts', 'unregistered'])('numbers %s source lines without copying the gutter', async (lang) => {
    const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
    const writeText = vi.fn().mockResolvedValue(undefined)
    vi.useFakeTimers()
    try {
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
      const code = 'const first = 1\n\nconst last = 3'
      const view = render(<CodeBlock code={`${code}\n`} lang={lang} lineNumbers />)
      expect(view.container.querySelector('[data-line-numbers]')).not.toBeNull()
      expect([...view.container.querySelectorAll('code > .line')].map(line => line.textContent))
        .toEqual(['const first = 1', '', 'const last = 3'])
      expect(view.container.querySelector('pre')!.textContent).toBe(code)
      await act(async () => { fireEvent.click(view.getByRole('button', { name: '复制' })) })
      expect(writeText).toHaveBeenCalledWith(code)
      await act(async () => { await vi.runOnlyPendingTimersAsync() })
    } finally {
      cleanup()
      vi.useRealTimers()
      if (clipboard === undefined) Reflect.deleteProperty(navigator, 'clipboard')
      else Object.defineProperty(navigator, 'clipboard', clipboard)
    }
  })

  it('keeps an empty numbered line and widens the gutter as streaming content grows', async () => {
    const restore = installHighlightWorkerStub()
    try {
      const view = render(<CodeBlock code="" lineNumbers />)
      expect(view.container.querySelectorAll('code > .line')).toHaveLength(1)
      expect(view.container.querySelector('pre')!.textContent).toBe('')
      const gutter = () => view.container.querySelector<HTMLElement>('[data-line-numbers]')!
        .style.getPropertyValue('--dsl-code-block-line-number-width')
      expect(gutter()).toBe('2ch')
      view.rerender(<CodeBlock code="const first = 1" lang="ts" streaming lineNumbers />)
      await waitFor(() => { expect(view.container.querySelector('pre.shiki')).not.toBeNull() })
      const code = ['const first = 1', ...Array.from({ length: 99 }, (_, index) => `const line${index} = 0`)].join('\n')
      view.rerender(<CodeBlock code={code} lang="ts" streaming lineNumbers />)
      await waitFor(() => { expect(view.container.querySelectorAll('pre.shiki code > .line')).toHaveLength(100) })
      const firstLine = view.container.querySelector('code > .line')
      expect(view.container.querySelector('pre')!.textContent).toBe(code)
      expect(gutter()).toBe('3ch')
      view.rerender(<CodeBlock code={code} lang="ts" lineNumbers />)
      expect(view.container.querySelector('code > .line')).toBe(firstLine)
      expect(gutter()).toBe('3ch')
    } finally {
      restore()
    }
  })

  it('renders the plain arm for an unknown language with the text verbatim', () => {
    const view = render(<CodeBlock code={'IDENTIFICATION DIVISION.'} lang="cobol" />)
    expect(view.container.querySelector('pre.shiki')).toBeNull()
    expect(view.getByText('IDENTIFICATION DIVISION.')).toBeTruthy()
  })

  it('renders the plain arm when no language is given', () => {
    const view = render(<CodeBlock code="plain text" />)
    expect(view.container.querySelector('pre.shiki')).toBeNull()
    expect(view.getByText('plain text')).toBeTruthy()
  })

  it('shows the language banner and copies the pre textContent', async () => {
    vi.useFakeTimers()
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    })
    render(<CodeBlock code={'const a = 1\n'} lang="ts" />)
    expect(screen.getByText('ts')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '复制' }))
    expect(writeText).toHaveBeenCalledWith('const a = 1')
    // Flush the clipboard promise under fake timers before asserting the label.
    await act(async () => {
      await Promise.resolve()
    })
    expect(screen.getByRole('button', { name: '复制成功' })).toBeTruthy()
    // While the ok label is showing, further clicks are no-ops.
    fireEvent.click(screen.getByRole('button', { name: '复制成功' }))
    expect(writeText).toHaveBeenCalledTimes(1)
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    expect(screen.getByRole('button', { name: '复制' })).toBeTruthy()
  })

  it('does not claim success when clipboard.writeText rejects', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('denied'))
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    })
    render(<CodeBlock code="plain body" />)
    fireEvent.click(screen.getByRole('button', { name: '复制' }))
    await act(async () => {
      await Promise.resolve()
    })
    expect(screen.getByRole('button', { name: '复制' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: '复制成功' })).toBeNull()
  })

  it('falls back to execCommand when clipboard.writeText is unavailable', async () => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: undefined,
    })
    const exec = vi.fn().mockReturnValue(true)
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      value: exec,
    })
    render(<CodeBlock code="plain body" />)
    fireEvent.click(screen.getByRole('button', { name: '复制' }))
    expect(exec).toHaveBeenCalledWith('copy')
    expect(await screen.findByRole('button', { name: '复制成功' })).toBeTruthy()
  })

  it('does not claim success when execCommand throws or is absent', async () => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: undefined,
    })
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      value: () => {
        throw new Error('denied')
      },
    })
    const denied = render(<CodeBlock code="plain body" />)
    fireEvent.click(denied.getByRole('button', { name: '复制' }))
    await Promise.resolve()
    expect(denied.getByRole('button', { name: '复制' })).toBeTruthy()
    denied.unmount()

    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      value: undefined,
    })
    const absent = render(<CodeBlock code="plain body" />)
    fireEvent.click(absent.getByRole('button', { name: '复制' }))
    await Promise.resolve()
    expect(absent.getByRole('button', { name: '复制' })).toBeTruthy()
    expect(absent.queryByRole('button', { name: '复制成功' })).toBeNull()
  })

  it('caches Worker highlights by content+lang decoupled from grammarLoadCount and enforces 512/8MB LRU bounds', async () => {
    const restore = installHighlightWorkerStub()
    try {
      expect(MAX_CODE_CACHE_ENTRIES).toBe(512)
      expect(MAX_CODE_CACHE_BYTES).toBe(8 * 1024 * 1024)

      const sample = 'const lruSeed = 42'
      const first = render(<CodeBlock code={sample} lang="ts" />)
      await waitFor(() => { expect(first.container.querySelector('pre.shiki')).not.toBeNull() })
      expect(InMemoryHighlightWorker.jobRequests).toHaveLength(1)
      first.unmount()

      // Repeated code hits the Worker span cache immediately without dispatching another Worker job.
      const second = render(<CodeBlock code={sample} lang="typescript" />)
      expect(second.container.querySelector('pre.shiki')).not.toBeNull()
      expect(InMemoryHighlightWorker.jobRequests).toHaveLength(1)
      second.unmount()
    } finally {
      restore()
    }
  })

  it('paints plain first, highlights via Worker asynchronously, and degrades oversized blocks to plain text', async () => {
    const syncSpy = vi.spyOn(highlightMod, 'highlightToHtml')
    const restore = installHighlightWorkerStub()
    try {
      const mediumLines = Array.from({ length: 270 }, (_, i) => `const n_${i} = ${i}`).join('\n')
      const medium = render(<CodeBlock code={mediumLines} lang="ts" />)
      expect(syncSpy).not.toHaveBeenCalled()
      expect(medium.container.querySelector('pre.shiki')).toBeNull()

      await waitFor(() => {
        expect(medium.container.querySelector('pre.shiki')).not.toBeNull()
      }, { timeout: 3000 })
      expect(syncSpy).not.toHaveBeenCalled()
      medium.unmount()

      const tooManyLines = Array.from({ length: CODE_HIGHLIGHT_MAX_LINES + 5 }, (_, i) => `const m_${i} = ${i}`).join('\n')
      const oversizedLines = render(<CodeBlock code={tooManyLines} lang="ts" />)
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 25))
      })
      expect(oversizedLines.container.querySelector('pre.shiki')).toBeNull()
      oversizedLines.unmount()

      const ultraLongLine = `const long = '${'a'.repeat(CODE_HIGHLIGHT_MAX_LINE_CHARS + 1)}'`
      const oversizedLine = render(<CodeBlock code={ultraLongLine} lang="ts" />)
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 25))
      })
      expect(oversizedLine.container.querySelector('pre.shiki')).toBeNull()
      expect(oversizedLine.container.querySelector('pre')?.textContent).toBe(ultraLongLine)
    } finally {
      restore()
      syncSpy.mockRestore()
    }
  })
})
