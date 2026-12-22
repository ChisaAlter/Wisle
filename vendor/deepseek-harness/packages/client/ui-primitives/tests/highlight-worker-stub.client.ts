import { vi } from 'vitest'
import {
  grammarForHint, grammarRegistered, registerGrammarModules, tokenizeLines,
  type LangModule,
} from '../src/client/markdown/highlight-engine.ts'
import { clearCodeHighlightCacheForTests } from '../src/client/markdown/CodeBlock.tsx'
import { resetHighlightWorkerForTests } from '../src/client/markdown/highlight-jobs.ts'

type StubRequest =
  | {
    readonly op: 'job'
    readonly run: number
    readonly job: number
    readonly code: string
    readonly lang?: string
    readonly preserveTrailingEmptyLine?: boolean
  }
  | { readonly op: 'langs'; readonly registrations: LangModule['default'] }

/**
 * In-memory jsdom Worker stub implementing the exact `highlight.worker.ts`
 * message protocol via microtasks so CodeBlock tests exercise real Worker
 * dispatch, cancellation, lazy grammar transfer, and LRU caching while keeping
 * first-frame plain rendering verifiable.
 */
export class InMemoryHighlightWorker extends EventTarget {
  static latest: InMemoryHighlightWorker | undefined
  static jobRequests: Array<Extract<StubRequest, { op: 'job' }>> = []
  static failOnJob = false
  static holdJobs = false
  private readonly held: Array<Extract<StubRequest, { op: 'job' }>> = []
  terminated = false

  constructor() {
    super()
    InMemoryHighlightWorker.latest = this
    queueMicrotask(() => {
      if (this.terminated) return
      this.dispatchEvent(new MessageEvent('message', { data: { op: 'ready' } }))
    })
  }

  postMessage(message: StubRequest): void {
    if (this.terminated) return
    if (message.op === 'langs') {
      registerGrammarModules(message.registrations)
      return
    }
    InMemoryHighlightWorker.jobRequests.push(message)
    if (InMemoryHighlightWorker.failOnJob) {
      queueMicrotask(() => {
        if (!this.terminated) this.dispatchEvent(new Event('error'))
      })
      return
    }
    if (InMemoryHighlightWorker.holdJobs) {
      this.held.push(message)
      return
    }
    this.processJob(message)
  }

  flushHeld(): void {
    const batch = this.held.splice(0)
    for (const msg of batch) this.processJob(msg)
  }

  private processJob(message: Extract<StubRequest, { op: 'job' }>): void {
    queueMicrotask(() => {
      if (this.terminated) return
      const resolved = grammarForHint(message.lang)
      if (resolved !== undefined && !grammarRegistered(resolved)) {
        this.dispatchEvent(new MessageEvent('message', {
          data: { op: 'missing', run: message.run, job: message.job, resolved },
        }))
        return
      }
      const spans = tokenizeLines(message.code, message.lang, message.preserveTrailingEmptyLine === true)
      this.dispatchEvent(new MessageEvent('message', {
        data: { op: 'done', run: message.run, job: message.job, spans, workMs: 1 },
      }))
    })
  }

  terminate(): void {
    this.terminated = true
  }
}

export function installHighlightWorkerStub(): () => void {
  resetHighlightWorkerForTests()
  clearCodeHighlightCacheForTests()
  InMemoryHighlightWorker.latest = undefined
  InMemoryHighlightWorker.jobRequests = []
  InMemoryHighlightWorker.failOnJob = false
  InMemoryHighlightWorker.holdJobs = false
  vi.stubGlobal('Worker', InMemoryHighlightWorker)
  vi.stubGlobal('URL', class extends URL {
    static override createObjectURL = vi.fn(() => 'blob:highlight-stub')
    static override revokeObjectURL = vi.fn<(url: string) => void>()
  })
  return () => {
    resetHighlightWorkerForTests()
    clearCodeHighlightCacheForTests()
    InMemoryHighlightWorker.latest = undefined
    InMemoryHighlightWorker.jobRequests = []
    InMemoryHighlightWorker.failOnJob = false
    InMemoryHighlightWorker.holdJobs = false
    vi.unstubAllGlobals()
  }
}
