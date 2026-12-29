/**
 * TeX-to-React via KaTeX, replicating the rehype-katex pipeline this renderer
 * replaced: the same three-arm error chain (strict render, `strict: 'ignore'`
 * retry, error span) and a DOM-identical element tree, so settled math keeps
 * its exact markup. KaTeX emits an HTML string; the browser's own HTML parser
 * (`DOMParser`, applying the spec's SVG/MathML foreign-content attribute
 * adjustments KaTeX output relies on) turns it into a tree this module maps
 * onto React elements — KaTeX output is a static span/MathML/SVG vocabulary
 * with no raw user HTML, the same trust shiki's tree gets in CodeBlock.
 *
 * React 18 has no MathML support, so the `.katex-mathml` subtree's elements
 * land in the HTML namespace — exactly as they did under the replaced
 * hast-util-to-jsx-runtime pipeline. The visual arm is the `.katex-html`
 * span tree; the MathML arm serves assistive technology, which reads it by
 * tag name regardless of namespace.
 */

import { createElement } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import katex from 'katex'
import type { KatexOptions } from 'katex'

function isZhCopy(): boolean {
  const injected = (globalThis as { __DSH_LOCALE__?: unknown }).__DSH_LOCALE__
  if (typeof injected === 'string' && injected.trim() !== '') return injected.toLowerCase().startsWith('zh')
  if (typeof document !== 'undefined' && document.documentElement.lang.trim() !== '') return document.documentElement.lang.toLowerCase().startsWith('zh')
  if (typeof navigator === 'object' && navigator.language.trim() !== '') return navigator.language.toLowerCase().startsWith('zh')
  return true
}


/** KaTeX's parse-only entry, which its typings omit. */
interface ParsingKatex {
  /** Parse TeX source to a syntax tree, throwing KaTeX's `ParseError` for source that does not parse. */
  __parse(tex: string, options: KatexOptions): object
}

/** The KaTeX module including that entry. */
const parsingKatex = katex as typeof katex & ParsingKatex

export const MAX_KATEX_CACHE_ENTRIES = 256
export const MAX_KATEX_CACHE_BYTES = 2 * 1024 * 1024
export const MAX_KATEX_SOURCE_CHARS = 32 * 1024
const MAX_KATEX_ENTRY_BYTES = 512 * 1024

interface KatexCacheEntry {
  node: ReactNode
  bytes: number
}

const katexCache = new Map<string, KatexCacheEntry>()
let katexCacheBytes = 0

function touchKatexCache(key: string): ReactNode | undefined {
  const entry = katexCache.get(key)
  if (entry === undefined) return undefined
  katexCache.delete(key)
  katexCache.set(key, entry)
  return entry.node
}

function storeKatexCache(key: string, node: ReactNode, htmlChars: number): void {
  const bytes = Math.max(64, (key.length + htmlChars) * 2)
  if (bytes > MAX_KATEX_ENTRY_BYTES) return
  const existing = katexCache.get(key)
  if (existing !== undefined) {
    katexCache.delete(key)
    katexCacheBytes -= existing.bytes
  }
  while (
    katexCache.size > 0
    && (katexCache.size >= MAX_KATEX_CACHE_ENTRIES || katexCacheBytes + bytes > MAX_KATEX_CACHE_BYTES)
  ) {
    const oldest = katexCache.entries().next().value
    if (oldest === undefined) break
    const [oldestKey, oldestEntry] = oldest
    katexCache.delete(oldestKey)
    katexCacheBytes -= oldestEntry.bytes
  }
  katexCache.set(key, { node, bytes })
  katexCacheBytes += bytes
}

/**
 * Convert one inline `style` attribute string into React's style object.
 * KaTeX emits only plain kebab-case declarations (no custom properties and no
 * nameless declarations), so camel-casing the property is the whole mapping.
 */
function styleObject(css: string): CSSProperties {
  const style: Record<string, string> = {}
  for (const declaration of css.split(';')) {
    const colon = declaration.indexOf(':')
    if (colon === -1) continue
    const name = declaration.slice(0, colon).trim()
    const key = name.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase())
    style[key] = declaration.slice(colon + 1).trim()
  }
  return style
}

/** Map one parsed DOM node onto a React element (text nodes pass through). */
function domToReact(node: ChildNode, key: number): ReactNode {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent
  /* v8 ignore next 2 -- KaTeX output holds only elements and text; other
     node kinds cannot appear in its serialized vocabulary. */
  if (node.nodeType !== Node.ELEMENT_NODE) return null
  const element = node as Element
  const props: Record<string, unknown> = { key }
  for (const attribute of element.attributes) {
    if (attribute.name === 'class') props['className'] = attribute.value
    else if (attribute.name === 'style') props['style'] = styleObject(attribute.value)
    else props[attribute.name] = attribute.value
  }
  const children = [...element.childNodes].map(domToReact)
  return children.length === 0
    ? createElement(element.localName, props)
    : createElement(element.localName, props, ...children)
}

/**
 * Whether KaTeX typesets TeX source without a parse error.
 * @param value - The TeX source.
 * @param displayMode - Display (block) versus inline rendering; some commands, such as `\tag`, parse in one only.
 * @returns `false` for source that {@link renderTexToReact} would render as an error.
 */
export function texParses(value: string, displayMode: boolean): boolean {
  try {
    // KaTeX's parse-only entry, which skips building the typeset tree.
    parsingKatex.__parse(value, { displayMode, strict: 'ignore' })
    return true
  } catch {
    return false
  }
}

/**
 * Render TeX source to React elements through KaTeX.
 * @param value - The TeX source (math node value; fenced `math` blocks append
 * their trailing newline to match the replaced pipeline's text extraction).
 * @param displayMode - Display (block) versus inline rendering.
 * @returns KaTeX's element tree, or the error span when the source does not
 * parse (colored with KaTeX's stock `errorColor`, matching rehype-katex).
 */
export function renderTexToReact(value: string, displayMode: boolean): ReactNode {
  if (value.length > MAX_KATEX_SOURCE_CHARS) {
    return (
      <span
        className="katex-error"
        style={{ color: 'var(--dsw-alias-state-error-primary)' }}
        title={isZhCopy() ? `公式超过 ${MAX_KATEX_SOURCE_CHARS} 个字符，无法渲染` : `Formula exceeds ${MAX_KATEX_SOURCE_CHARS} characters and can’t be rendered`}
      >
        {value}
      </span>
    )
  }
  const cacheKey = `${displayMode ? '1' : '0'}:${value}`
  const cached = touchKatexCache(cacheKey)
  if (cached !== undefined) return cached

  let html: string
  try {
    html = katex.renderToString(value, { displayMode, throwOnError: true })
  } catch (error) {
    try {
      html = katex.renderToString(value, { displayMode, strict: 'ignore', throwOnError: false })
    } catch {
      // KaTeX renders ParseErrors itself under throwOnError: false; only its
      // internal errors reach here, so mirror rehype-katex's manual span.
      /* v8 ignore next 8 */
      return (
        <span
          className="katex-error"
          style={{ color: 'var(--dsw-alias-state-error-primary)' }}
          title={String(error)}
        >
          {value}
        </span>
      )
    }
  }
  const parsed = new DOMParser().parseFromString(html, 'text/html')
  const rendered = [...parsed.body.childNodes].map(domToReact)
  storeKatexCache(cacheKey, rendered, html.length)
  return rendered
}
