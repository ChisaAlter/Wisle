/**
 * Runtime-first progressive-disclosure info trigger (ⓘ) with a local fallback.
 * Uses the host `ui-primitives` InfoTip when available; otherwise renders a
 * local hover/click/focus popover with the same copy contract.
 */
import * as React from 'react'
import * as Primitives from '@deepseek-ai/dsh-client-ui-primitives'

export interface InfoTipProps {
  content: string
  subject?: string
  ariaLabel?: string
  className?: string
}

const STYLE_ID = 'dsw-ust-info-tip-style'
const CSS = `
.ust-infoTipTrigger{display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;margin-left:4px;padding:0;border:0;border-radius:50%;background:transparent;color:var(--dsw-alias-label-tertiary,inherit);cursor:help;vertical-align:middle;opacity:.72}
.ust-infoTipTrigger:hover,.ust-infoTipTrigger[aria-expanded="true"]{opacity:1;color:var(--dsw-alias-label-secondary,inherit)}
.ust-infoTipTrigger:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#2f6bff);outline-offset:1px}
.ust-infoTipPopover{position:fixed;z-index:9999;padding:10px 12px;border:.5px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-1);box-shadow:0 8px 24px rgba(0,0,0,.16);color:var(--dsw-alias-label-primary);font-size:12px;line-height:18px;text-align:start;white-space:normal;pointer-events:auto}
.ust-infoTipBody p{margin:0 0 6px}
.ust-infoTipBody p:last-child{margin-bottom:0}
.ust-infoTipBody ul{display:flex;flex-direction:column;gap:4px;margin:0;padding-left:14px}
`
let styled = false
function ensureStyle(): void {
  if (styled || typeof document === 'undefined') return
  styled = true
  if (document.querySelector(`style[data-plugin-css="${STYLE_ID}"]`)) return
  const style = document.createElement('style')
  style.dataset.plugin = 'dsh-usage-panel'
  style.dataset.pluginCss = STYLE_ID
  style.textContent = CSS
  document.head.appendChild(style)
}
function isComponent(value: unknown): boolean {
  return typeof value === 'function' || (typeof value === 'object' && value !== null && '$$typeof' in value)
}
function ariaLabelFor(subject?: string, explicit?: string): string {
  if (explicit) return explicit
  const text = (subject || '').trim()
  if (!text) return '说明'
  return /[\u3400-\u9fff]/.test(text) ? `关于「${text}」的说明` : `About ${text}`
}
function renderContent(content: string): React.ReactNode {
  const blocks: Array<{ kind: 'p'; text: string } | { kind: 'ul'; items: string[] }> = []
  let list: string[] | null = null
  for (const raw of content.replace(/⏎/g, '\n').split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) { list = null; continue }
    const bullet = /^(?:[•·●▪]|-)\s+(.+)$/.exec(line)
    if (bullet) {
      if (list === null) { list = []; blocks.push({ kind: 'ul', items: list }) }
      list.push(bullet[1]!)
    } else {
      list = null
      blocks.push({ kind: 'p', text: line })
    }
  }
  return blocks.map((block, index) => block.kind === 'p'
    ? <p key={index}>{block.text}</p>
    : <ul key={index}>{block.items.map((item, i) => <li key={i}>{item}</li>)}</ul>)
}

export function InfoTip(props: InfoTipProps): JSX.Element | null {
  ensureStyle()
  if (!props.content || !props.content.trim()) return null
  const subject = props.subject
  const ariaLabel = ariaLabelFor(subject, props.ariaLabel)
  const runtime = (Primitives as unknown as Record<string, unknown>).InfoTip
  if (isComponent(runtime)) {
    const Comp = runtime as React.ComponentType<Record<string, unknown>>
    return <Comp {...props} content={props.content.replace(/⏎/g, '\n')} subject={subject} ariaLabel={ariaLabel} className={props.className ? `ust-infoTipTrigger ${props.className}` : 'ust-infoTipTrigger'} />
  }
  return <FallbackInfoTip {...props} subject={subject} ariaLabel={ariaLabel} />
}

function FallbackInfoTip({ content, subject, ariaLabel, className }: InfoTipProps & { ariaLabel: string }): JSX.Element | null {
  const [open, setOpen] = React.useState(false)
  const [pos, setPos] = React.useState<{ left: number; top: number } | null>(null)
  const id = React.useId()
  const anchorRef = React.useRef<HTMLButtonElement | null>(null)
  const show = React.useCallback(() => {
    const rect = anchorRef.current?.getBoundingClientRect()
    if (!rect) return
    const width = Math.min(320, Math.max(180, window.innerWidth - 24))
    setPos({ left: Math.max(12, Math.min(rect.left + rect.width / 2 - width / 2, window.innerWidth - width - 12)), top: Math.min(rect.bottom + 8, window.innerHeight - 64) })
    setOpen(true)
  }, [])
  React.useEffect(() => {
    if (!open) return
    const close = (event: Event): void => {
      const target = event.target as Node | null
      if (anchorRef.current?.contains(target)) return
      if ((event.target as HTMLElement | null)?.closest?.('.ust-infoTipPopover')) return
      setOpen(false)
    }
    const key = (event: KeyboardEvent): void => { if (event.key === 'Escape' || event.key === 'Tab') setOpen(false) }
    document.addEventListener('pointerdown', close, true)
    document.addEventListener('keydown', key, true)
    return () => {
      document.removeEventListener('pointerdown', close, true)
      document.removeEventListener('keydown', key, true)
    }
  }, [open])
  return <>
    <button ref={anchorRef} type="button" className={className ? `ust-infoTipTrigger ${className}` : 'ust-infoTipTrigger'}
      aria-label={ariaLabel} aria-expanded={open} aria-describedby={open ? id : undefined}
      onPointerEnter={show} onFocus={show} onClick={() => setOpen((value) => !open)}>
      <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <circle cx="8" cy="8" r="6.25" stroke="currentColor" strokeWidth="1.25" />
        <path d="M8 7.2v3.6M8 5.1h.01" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
      </svg>
    </button>
    {open && pos !== null && (
      <div id={id} className="ust-infoTipPopover" role="tooltip" style={{ left: pos.left, top: pos.top, width: 'min(320px, calc(100vw - 24px))' }}
        onPointerLeave={() => setOpen(false)}>
        <div className="ust-infoTipBody">{renderContent(content)}</div>
      </div>
    )}
  </>
}
