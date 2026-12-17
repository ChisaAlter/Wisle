/**
 * Framework-free boot page and failure report. It remains available when a
 * client plugin fails because React arrives only with the UI renderer.
 * @module @deepseek-ai/dsh-client-web/src/boot-page
 */
import type { LoaderEntryState } from './loader-status.ts'
import css from './boot-page.module.css'

/** Create a div with one module class and optional text. */
function div(className: string | undefined, text?: string): HTMLDivElement {
  const el = document.createElement('div')
  el.className = className ?? ''
  if (text !== undefined) el.textContent = text
  return el
}

/** Detect whether the boot page should render Chinese copy before the locale plugin loads. */
function isChineseBootLocale(): boolean {
  const injected = (globalThis as { __DSH_LOCALE__?: unknown }).__DSH_LOCALE__
  if (typeof injected === 'string' && injected.trim() !== '') {
    return injected.toLowerCase().startsWith('zh')
  }
  const browserLang = typeof navigator === 'object' ? navigator.language : ''
  if (typeof browserLang === 'string' && browserLang.trim() !== '') {
    return browserLang.toLowerCase().startsWith('zh')
  }
  return true
}

/** Kernel-owned page mounted below the application's root element. */
export class BootPage {
  private readonly root: HTMLDivElement
  private readonly card: HTMLDivElement
  private readonly wordmark: HTMLDivElement
  private readonly spinner: HTMLDivElement
  private readonly hint: HTMLDivElement
  private readonly zh: boolean
  private readonly states = new Map<string, LoaderEntryState>()
  private readonly active = new Set<string>()
  private total = 0
  private failure: string | undefined

  /**
   * Build and attach the boot page.
   * @param container - Application mount point.
   */
  constructor(container: HTMLElement) {
    this.zh = isChineseBootLocale()
    this.root = div(css.boot)
    this.root.dataset.dshBoot = ''
    this.card = div(css.card)
    this.wordmark = div(css.wordmark, 'Wisle')
    this.spinner = div(css.spinner)
    this.spinner.dataset.dshBootSpinner = ''
    this.hint = div(css.hint, this.zh ? '正在加载插件…' : 'Loading plugins…')
    this.card.append(this.wordmark, this.spinner, this.hint)
    this.root.append(this.card)
    container.append(this.root)
    this.updateProgress()
  }

  /**
   * Set the number of loader entries represented by the progress arc.
   * @param total - Complete boot roster size.
   */
  setTotal(total: number): void {
    this.total = total
    this.updateProgress()
  }

  /**
   * Project one loader entry's fiber state.
   * @param id - Loader entry name.
   * @param state - Projected fiber state.
   */
  setState(id: string, state: LoaderEntryState): void {
    this.states.set(id, state)
    if (state === 'active') this.active.add(id)
    this.updateProgress()
    this.render()
  }

  /**
   * Display the boot failure report.
   * @param message - Failure report text.
   */
  fail(message: string): void {
    this.failure = message
    this.render()
  }

  /** Detach the page before or after the UI renderer takes the mount point. */
  dispose(): void {
    this.root.remove()
  }

  /** Redraw the state-dependent content below the wordmark. */
  private render(): void {
    this.updateProbe()
    const failed = [...this.states].filter(([, state]) => state === 'failed').map(([id]) => id)
    if (this.failure === undefined && failed.length === 0) {
      if (this.spinner.parentElement !== this.card) {
        this.card.replaceChildren(this.wordmark, this.spinner, this.hint)
      }
      return
    }
    const report = div(css.failed)
    report.setAttribute('role', 'alert')

    const header = div(css.failedHeader)
    const dot = div(css.failedDot)
    dot.setAttribute('aria-hidden', 'true')
    header.append(dot, div(css.failedTitle, this.zh ? '插件加载失败' : 'Failed to load plugins'))
    report.append(header)

    const summary = this.buildFailureSummary(failed)
    if (summary !== '') {
      report.append(div(css.failedSummary, summary))
    }

    const detailLines = [
      ...failed,
      ...(this.failure !== undefined && this.failure.trim() !== '' ? [this.failure] : []),
    ]
    const detailText = detailLines.join('\n')
    if (detailText !== '') {
      const pre = document.createElement('pre')
      pre.className = css.failedItem ?? ''
      pre.textContent = detailText
      report.append(pre)
    }

    const footer = div(css.failedActions)
    if (detailText !== '') {
      const copyBtn = document.createElement('button')
      copyBtn.type = 'button'
      copyBtn.className = css.failedButton ?? ''
      copyBtn.textContent = this.zh ? '复制详情' : 'Copy details'
      copyBtn.addEventListener('click', () => {
        const write = navigator.clipboard?.writeText
        if (typeof write !== 'function') return
        void Promise.resolve(write.call(navigator.clipboard, detailText)).then(() => {
          copyBtn.textContent = this.zh ? '已复制' : 'Copied'
        }, () => {
          /* Clipboard access may be denied in restricted contexts. */
        })
      })
      footer.append(copyBtn)
    }

    const retryBtn = document.createElement('button')
    retryBtn.type = 'button'
    retryBtn.className = `${css.failedButton ?? ''} ${css.failedPrimary ?? ''}`.trim()
    retryBtn.textContent = this.zh ? '重试' : 'Retry'
    retryBtn.addEventListener('click', () => {
      window.location.reload()
    })
    footer.append(retryBtn)
    report.append(footer)

    this.card.replaceChildren(this.wordmark, report)
  }

  private buildFailureSummary(failed: readonly string[]): string {
    if (this.failure !== undefined && this.failure.trim() !== '') {
      const firstLine = this.failure.split(/\r?\n/).map(line => line.trim()).find(line => line !== '') ?? ''
      if (firstLine !== '') {
        return firstLine.length > 160 ? `${firstLine.slice(0, 159).trimEnd()}…` : firstLine
      }
    }
    if (failed.length > 0) {
      return this.zh
        ? `${String(failed.length)} 个插件未能激活，可复制详情后重试。`
        : `${String(failed.length)} ${failed.length === 1 ? 'plugin' : 'plugins'} failed to activate.`
    }
    return ''
  }

  /** Grow the rotating arc monotonically as loader entries activate. */
  private updateProgress(): void {
    const ratio = this.total === 0 ? 0 : Math.min(this.active.size / this.total, 1)
    this.spinner.style.setProperty('--dsh-boot-arc', `${String(Math.round(72 + ratio * 216))}deg`)
    this.updateProbe()
  }

  // data-dshd-boot-* is the desktop shell's boot probe surface (it must not
  // scrape rendered copy to decide when the harness view may be revealed).
  private updateProbe(): void {
    const failed = [...this.states].filter(([, state]) => state === 'failed').map(([id]) => id)
    const loud = this.failure !== undefined || failed.length > 0
    const report = [this.failure, ...failed]
      .filter((item): item is string => item !== undefined && item !== '')
      .join('\n')
      .slice(0, 400)
    this.root.dataset.dshdBootStatus = loud ? 'failed' : 'loading'
    this.root.dataset.dshdBootReady = String(this.active.size)
    this.root.dataset.dshdBootTotal = String(this.total)
    this.root.dataset.dshdBootError = loud ? report : ''
    this.hint.textContent = this.total > 0
      ? (this.zh
          ? `正在加载插件 ${String(this.active.size)}/${String(this.total)}`
          : `Loading plugins ${String(this.active.size)}/${String(this.total)}`)
      : (this.zh ? '正在加载插件…' : 'Loading plugins…')
  }
}
