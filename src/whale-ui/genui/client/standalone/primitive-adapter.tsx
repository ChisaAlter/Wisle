import { useEffect, useRef, useState, type ReactNode } from 'react'
import css from './PrimitiveAdapter.module.css'
import { t } from '../i18n/index.ts'
import { useGenuiComponentState } from '../component-state.tsx'

export interface DiffBlockLabels {
  copy: string
  copied: string
  codeLabel: string
  wrapLabel: string
  unwrapLabel: string
  collapseAria: string
  expandAria: (hidden: number) => string
  collapse: string
  expand: (hidden: number) => string
  files: (count: number) => string
}

export interface JsonTreeLabels {
  copyValue: string
  copyJson: string
  copyPath: string
  copyPrettyJson: string
  copyCompactJson: string
  copied: string
  copyFailed: string
  collapseNode: string
  expandNode: string
  copyButtonTitle: (action: string) => string
}

/** 在独立页面显示可复制的代码内容。 */
export function CodeBlock({ code, lang, copyLabel, copiedLabel }: { code: string; lang?: string; copyLabel?: string; copiedLabel?: string }): ReactNode {
  const [copied, setCopied] = useState(false)
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => { if (timerRef.current !== undefined) clearTimeout(timerRef.current) }, [])
  const copy = async (): Promise<void> => {
    if (!await writeClipboard(code)) return
    setCopied(true)
    if (timerRef.current !== undefined) clearTimeout(timerRef.current)
    timerRef.current = setTimeout(() => { timerRef.current = undefined; setCopied(false) }, 1200)
  }
  return <div className={css.block}><div className={css.toolbar}><span>{lang ?? t('label.code')}</span><button className={css.button} type="button" onClick={() => void copy()}>{copied ? copiedLabel ?? t('label.copied') : copyLabel ?? t('label.copy')}</button></div><pre className={css.code}><code>{code}</code></pre></div>
}

/** 将单个 diff hunk 格式化为行前缀文本，避免空旧/新文本产生孤立的 "- " / "+ " 空行。 */
function formatDiffText(diff: { oldText?: string | null; newText?: string }): string {
  const lines: string[] = []
  if (typeof diff.oldText === 'string' && diff.oldText !== '') {
    for (const line of diff.oldText.split('\n')) lines.push(`- ${line}`)
  }
  if (typeof diff.newText === 'string' && diff.newText !== '') {
    for (const line of diff.newText.split('\n')) lines.push(`+ ${line}`)
  }
  return lines.join('\n')
}

function DiffItem({ diff, labels }: { diff: { path: string; oldText?: string | null; newText?: string }; labels?: DiffBlockLabels }): ReactNode {
  const [wrapped, setWrapped] = useState(true)
  const [copied, setCopied] = useState(false)
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => { if (timerRef.current !== undefined) clearTimeout(timerRef.current) }, [])
  const text = formatDiffText(diff)
  const copy = async (): Promise<void> => {
    if (!await writeClipboard(text)) return
    setCopied(true)
    if (timerRef.current !== undefined) clearTimeout(timerRef.current)
    timerRef.current = setTimeout(() => { timerRef.current = undefined; setCopied(false) }, 1200)
  }
  return (
    <section className={css.block}>
      <div className={css.toolbar}>
        <strong className={css.path}>{diff.path}</strong>
        <div className={css.group}>
          <button
            className={css.button}
            type="button"
            aria-pressed={wrapped}
            onClick={() => setWrapped(value => !value)}
          >
            {wrapped ? (labels?.unwrapLabel ?? t('label.unwrap')) : (labels?.wrapLabel ?? t('label.wrap'))}
          </button>
          <button className={css.button} type="button" onClick={() => void copy()}>
            {copied ? (labels?.copied ?? t('label.copied')) : (labels?.copy ?? t('label.copy'))}
          </button>
        </div>
      </div>
      <pre className={wrapped ? css.code : `${css.code} ${css.codeNoWrap}`}>{text}</pre>
    </section>
  )
}

/** 在独立页面以差异文本显示文件变更。 */
export function DiffBlock({ diffs, labels }: { diffs: Array<{ path: string; oldText?: string | null; newText?: string }>; labels?: DiffBlockLabels }): ReactNode {
  return (
    <div className={css.diff}>
      {diffs.length > 1 && (
        <div className={css.toolbar}>
          <span>{labels ? labels.files(diffs.length) : t('label.diffFiles', { count: diffs.length })}</span>
        </div>
      )}
      {diffs.map((diff, index) => <DiffItem key={`${diff.path}:${index}`} diff={diff} labels={labels} />)}
    </div>
  )
}

/** 在独立页面显示 JSON，并提供本地折叠控制。 */
export function JsonTree({ data, label, copyable, labels }: { data: object | unknown[]; label?: string; copyable?: boolean; labels?: JsonTreeLabels }): ReactNode {
  const [expanded, setExpanded] = useGenuiComponentState('jsonExpanded', true)
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copied' | 'failed'>('idle')
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => { if (timerRef.current !== undefined) clearTimeout(timerRef.current) }, [])
  const json = JSON.stringify(data, null, 2)
  /** 复制当前 JSON 内容并更新按钮反馈。 */
  const copy = async (): Promise<void> => {
    const ok = await writeClipboard(json)
    setCopyStatus(ok ? 'copied' : 'failed')
    if (timerRef.current !== undefined) clearTimeout(timerRef.current)
    timerRef.current = setTimeout(() => { timerRef.current = undefined; setCopyStatus('idle') }, 1200)
  }
  const toggleLabel = expanded
    ? (labels?.collapseNode ?? t('label.collapseNode'))
    : (labels?.expandNode ?? t('label.expandNode'))
  const nodeLabel = label ?? 'JSON'
  const toggleText = toggleLabel.toLowerCase().includes(nodeLabel.toLowerCase())
    ? toggleLabel
    : `${toggleLabel} ${nodeLabel}`
  const copyActionLabel = labels?.copyJson ?? t('label.copyJson')
  const copyText = copyStatus === 'copied'
    ? (labels?.copied ?? t('label.copiedDone'))
    : copyStatus === 'failed'
      ? (labels?.copyFailed ?? t('label.copyFailed'))
      : copyActionLabel
  return (
    <section className={css.block}>
      <div className={`${css.toolbar} ${css.actions}`}>
        <button
          className={css.button}
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded(value => !value)}
        >
          {toggleText}
        </button>
        {copyable && (
          <button
            className={css.button}
            type="button"
            title={labels?.copyButtonTitle(copyActionLabel)}
            onClick={() => void copy()}
          >
            {copyText}
          </button>
        )}
      </div>
      {expanded && <pre className={css.code}>{json}</pre>}
    </section>
  )
}

/** 将文本复制到系统剪贴板。 */
export async function writeClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      // Fall through to execCommand fallback in restricted iframes / non-focused contexts.
    }
  }
  if (typeof document === 'undefined' || typeof document.execCommand !== 'function') return false
  const textarea = document.createElement('textarea')
  textarea.value = text
  textarea.setAttribute('readonly', '')
  textarea.style.position = 'fixed'
  textarea.style.left = '-9999px'
  document.body.appendChild(textarea)
  try {
    textarea.select()
    return document.execCommand('copy')
  } catch {
    return false
  } finally {
    textarea.remove()
  }
}
