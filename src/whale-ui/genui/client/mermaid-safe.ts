/**
 * Pure mermaid source utilities — no mermaid import, so this module can ship
 * in the main client bundle while the heavy mermaid engine lives in a lazy
 * asset bundle (`lib/assets/mermaid.js`, loaded on demand by mermaid-lazy).
 * @module @changfenhuang/dsh-genui/client/mermaid-safe
 */

/** Elements mermaid 11 emits across the whitelisted diagram kinds (verified
 * against real renders of flowchart, sequence, class, state, gantt, pie, er,
 * journey, gitGraph, timeline and quadrantChart) plus the inert SVG
 * vocabulary those kinds may produce under other inputs (gradients,
 * clipPath, patterns, filters, linked `<use>`/`<a>`/`<image>`). mermaid's
 * default `htmlLabels` renders label text inside `foreignObject` as XHTML —
 * journey emits it even with htmlLabels off — so the HTML formatting
 * elements mermaid can generate for labels (marked's vocabulary) are
 * whitelisted too. Everything scriptable or embedding foreign content
 * (`script`, `iframe`, `object`, `embed`, `audio`, `video`, `form`, `meta`,
 * `link`, `math`, SMIL animation, …) is absent, hence rejected.
 * Compared lowercased: XML parsing is case-sensitive while the injected
 * markup is re-parsed by the case-folding HTML parser. */
const SAFE_SVG_ELEMENTS = new Set([
  // document structure
  'svg', 'g', 'defs', 'symbol', 'use', 'switch', 'title', 'desc',
  // geometry and text
  'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon',
  'text', 'tspan', 'textpath',
  // paint servers, clipping, markers
  'marker', 'clippath', 'mask', 'pattern',
  'lineargradient', 'radialgradient', 'stop',
  // filters (all primitives are inert; url-bearing attributes are checked below)
  'filter', 'feblend', 'fecolormatrix', 'fecomponenttransfer', 'fecomposite',
  'feconvolvematrix', 'fediffuselighting', 'fedisplacementmap', 'fedistantlight',
  'fedropshadow', 'feflood', 'fefunca', 'fefuncb', 'fefuncg', 'fefuncr',
  'fegaussianblur', 'feimage', 'femerge', 'femergenode', 'femorphology',
  'feoffset', 'fepointlight', 'fespecularlighting', 'fespotlight', 'fetile',
  'feturbulence',
  // embedded diagram stylesheet (content checked separately)
  'style',
  // links / images — URL attributes are checked below
  'a', 'image', 'img',
  // htmlLabels: the XHTML label body mermaid emits inside <foreignObject>
  'foreignobject',
  'div', 'span', 'p', 'br', 'wbr', 'hr',
  'em', 'strong', 'b', 'i', 'u', 's', 'del', 'ins', 'code', 'pre',
  'kbd', 'samp', 'var', 'sub', 'sup', 'small', 'mark', 'abbr', 'cite', 'q',
  'dfn', 'time', 'bdi', 'bdo',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'ul', 'ol', 'li', 'dl', 'dt', 'dd', 'blockquote',
  'table', 'caption', 'colgroup', 'col', 'thead', 'tbody', 'tfoot',
  'tr', 'th', 'td',
  // markdown task lists render a disabled checkbox
  'input',
])

/** Attributes whose value is navigated to or fetched: only same-document `#`
 * fragments survive; `javascript:`, `vbscript:`, `data:`, remote `http(s):`
 * and everything else throw — the whitelisted diagram kinds never reference
 * resources outside their own document, so a remote URL here is only good for
 * tracking or smuggling context out (#507). Compared by local name so
 * `xlink:href` is covered. */
const SVG_URL_ATTRIBUTES = new Set([
  'href', 'src', 'data', 'action', 'formaction', 'poster', 'ping',
  'background', 'lowsrc', 'dynsrc', 'base', 'cite', 'longdesc', 'profile',
])

/** Whitespace, control and format characters a URL loader ignores — stripped
 * before scheme matching so `java\tscript:` or `&#xAD;` splits cannot hide a
 * scheme. */
const URL_NOISE = /[\s\p{Cc}\p{Cf}]/gu

/** CSS constructs that reach script or the network: `@import`, `expression(`,
 * `-moz-binding`, `behavior:`, `vbscript:`/`javascript:` in any value,
 * `image-set(` (which accepts bare string URLs without `url()`), and
 * `url(...)` whose target is not a same-document `#` fragment. Matched on the
 * CSS-unescaped, noise-stripped, lowercased text. */
const CSS_HAZARD = /@import|expression\(|behaviou?r:|-moz-binding|javascript:|vbscript:|(?:-webkit-)?image-set\(/
const CSS_URL = /url\(['"]?/g
/** CSS Syntax Level 3 §4.3.7 escape sequences: 1-6 hex digits with an optional
 * single trailing whitespace (CRLF counts as one), or a single non-hex,
 * non-newline character. Sticky `/y` so the scanner decodes at the current
 * offset without re-scanning. */
const CSS_ESCAPE_AT = /\\(?:([0-9a-fA-F]{1,6})(?:\r\n|[ \t\r\n\f])?|([^\r\n\f0-9a-fA-F]))/y

const TEXT_NODE = 3
const CDATA_SECTION_NODE = 4
const COMMENT_NODE = 8

function decodeCssEscapeAt(raw: string, index: number): { text: string; nextIndex: number } | null {
  CSS_ESCAPE_AT.lastIndex = index
  const match = CSS_ESCAPE_AT.exec(raw)
  if (match === null) return null
  const hex = match[1]
  if (hex !== undefined) {
    const cp = Number.parseInt(hex, 16)
    const text = (cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff))
      ? '\uFFFD'
      : String.fromCodePoint(cp)
    return { text, nextIndex: CSS_ESCAPE_AT.lastIndex }
  }
  return { text: match[2] ?? '', nextIndex: CSS_ESCAPE_AT.lastIndex }
}

function isUnquotedUrlStart(raw: string, openParenIndex: number, decodedPrefix: string): boolean {
  if (!/(?:^|[^a-z0-9_-])url$/i.test(decodedPrefix)) return false
  let j = openParenIndex + 1
  while (j < raw.length && (raw[j] === ' ' || raw[j] === '\t' || raw[j] === '\n' || raw[j] === '\r' || raw[j] === '\f')) {
    j++
  }
  return j < raw.length && raw[j] !== '"' && raw[j] !== "'"
}

function unescapeCssText(raw: string): string {
  // Single-pass CSS Syntax Level 3 scanner: track '...'/"..." strings
  // (including backslash-newline line continuations) and unquoted url(...)
  // tokens, decode escapes at the current offset, and only strip /*...*/
  // comments outside strings and unquoted url() tokens.
  let out = ''
  let quote = ''
  let inUnquotedUrl = false
  let i = 0
  while (i < raw.length) {
    const ch = raw[i]!
    if (quote !== '') {
      if (ch === '\\') {
        const next = raw[i + 1]
        if (next === '\r' && raw[i + 2] === '\n') { i += 3; continue }
        if (next === '\n' || next === '\r' || next === '\f') { i += 2; continue }
        const esc = decodeCssEscapeAt(raw, i)
        if (esc !== null) { out += esc.text; i = esc.nextIndex; continue }
        out += ch
        i++
        continue
      }
      out += ch
      i++
      if (ch === quote || ch === '\n' || ch === '\r' || ch === '\f') quote = ''
      continue
    }

    if (inUnquotedUrl) {
      if (ch === '\\') {
        const esc = decodeCssEscapeAt(raw, i)
        if (esc !== null) { out += esc.text; i = esc.nextIndex; continue }
      }
      out += ch
      i++
      if (ch === ')') inUnquotedUrl = false
      continue
    }

    if (ch === '\\') {
      const esc = decodeCssEscapeAt(raw, i)
      if (esc !== null) { out += esc.text; i = esc.nextIndex; continue }
      out += ch
      i++
      continue
    }

    if (ch === '/' && raw[i + 1] === '*') {
      // Replace comments with a single space so a comment boundary cannot
      // merge tokens while URL_NOISE still collapses spaces afterwards.
      out += ' '
      const end = raw.indexOf('*/', i + 2)
      if (end === -1) break
      i = end + 2
      continue
    }

    if (ch === '"' || ch === "'") {
      quote = ch
      out += ch
      i++
      continue
    }

    if (ch === '(' && isUnquotedUrlStart(raw, i, out)) {
      inUnquotedUrl = true
    }

    out += ch
    i++
  }
  return out
}

function assertSafeCssText(raw: string, where: string, rejectRemainingBackslash = false): void {
  // Decode CSS escapes BEFORE stripping URL_NOISE: a trailing space terminates
  // a 1-to-5-digit CSS hex escape (e.g. `\75 rl(`).
  const decoded = unescapeCssText(raw)
  if (rejectRemainingBackslash && decoded.includes('\\')) {
    throw new Error(`mermaid output failed the sanitization check: unsafe CSS escape in ${where}`)
  }
  const compact = decoded.toLowerCase().replace(URL_NOISE, '')
  if (CSS_HAZARD.test(compact)) {
    throw new Error(`mermaid output failed the sanitization check: unsafe CSS in ${where}`)
  }
  CSS_URL.lastIndex = 0
  let match
  while ((match = CSS_URL.exec(compact)) !== null) {
    if (compact[CSS_URL.lastIndex] !== '#') {
      throw new Error(`mermaid output failed the sanitization check: external url() in ${where}`)
    }
  }
}

function validateElementTree(root: Element, fail: (reason: string) => never): void {
  const elements = root.getElementsByTagName('*')
  for (let index = -1; index < elements.length; index++) {
    const el = index === -1 ? root : elements[index]!
    const tag = el.localName.toLowerCase()
    if (!SAFE_SVG_ELEMENTS.has(tag)) fail(`element <${el.tagName}>`)
    const children = el.childNodes
    for (let i = 0; i < children.length; i++) {
      const child = children[i]!
      if (child.nodeType === CDATA_SECTION_NODE) fail('CDATA section')
      if (tag === 'style') {
        if (child.nodeType === COMMENT_NODE) fail('comment inside <style>')
        if (child.nodeType !== TEXT_NODE) fail('non-text node inside <style>')
      }
    }
    const attrs = el.attributes
    for (let i = 0; i < attrs.length; i++) {
      const attr = attrs[i]!
      const name = attr.name.toLowerCase()
      const local = (attr.localName ?? name).toLowerCase()
      if (name.startsWith('on') || local.startsWith('on')) {
        fail(`event handler ${attr.name}`)
      }
      const compact = attr.value.toLowerCase().replace(URL_NOISE, '')
      if (SVG_URL_ATTRIBUTES.has(local) || SVG_URL_ATTRIBUTES.has(name)) {
        if (!compact.startsWith('#')) {
          fail(`URL ${attr.name}=${JSON.stringify(attr.value)}`)
        }
      }
      const isStyleAttr = name === 'style' || local === 'style'
      assertSafeCssText(attr.value, `attribute ${attr.name}`, isStyleAttr)
    }
    if (tag === 'style') {
      const cssText = el.textContent ?? ''
      if (cssText.includes('<')) fail('raw `<` inside <style>')
      assertSafeCssText(cssText, '<style>', true)
    }
  }
}

function parseAndValidateHtml5Svg(
  parser: DOMParser,
  markup: string,
  fail: (reason: string) => never,
): Element {
  const htmlDoc = parser.parseFromString(markup, 'text/html')
  if (htmlDoc.head.children.length > 0) fail('unexpected <head> content under HTML5 parsing')
  if (htmlDoc.body.children.length !== 1) fail('expected single root element under HTML5 parsing')
  const htmlRoot = htmlDoc.body.firstElementChild
  if (htmlRoot === null || htmlRoot.localName.toLowerCase() !== 'svg') {
    fail('HTML5 root is not <svg>')
  }
  const bodyNodes = htmlDoc.body.childNodes
  for (let i = 0; i < bodyNodes.length; i++) {
    const node = bodyNodes[i]!
    if (node === htmlRoot) continue
    if (node.nodeType === CDATA_SECTION_NODE) fail('CDATA section')
    if (node.nodeType === TEXT_NODE && (node.textContent ?? '').trim() !== '') {
      fail('unexpected text outside <svg> under HTML5 parsing')
    }
  }
  validateElementTree(htmlRoot, fail)
  return htmlRoot
}

/** Throws when `svg` — validated under both XML (`image/svg+xml`) and HTML5
 * (`text/html`, matching the `dangerouslySetInnerHTML` injection sink) —
 * contains a non-whitelisted element, an `on*` event-handler attribute, a URL
 * attribute pointing outside the document, CDATA/comment parser differentials,
 * or hostile CSS. Returns the canonical HTML5-serialized `<svg>` markup so the
 * injected string matches the validated DOM. Under mermaid's strict security
 * level a legitimate diagram contains none of these, so a hit means the
 * sanitizer failed (a mermaid regression or a bypass): throw and let the caller
 * show the plain source fallback instead of injecting the markup. Exported for
 * tests; `renderMermaid` is the only caller in production. */
export function assertSafeSvg(svg: string): string {
  const fail: (reason: string) => never = (reason) => {
    throw new Error(`mermaid output failed the sanitization check: ${reason}; refusing to render`)
  }
  // A processing instruction (`<?xml-stylesheet href=…?>`) can attach an
  // external stylesheet to the document; mermaid output never carries one.
  if (svg.includes('<?')) fail('processing instruction')
  // CDATA sections are inert in XML `<style>` but break out under HTML5
  // parsing inside `<foreignObject><style>`.
  if (svg.includes('<![CDATA[')) fail('CDATA section')
  const parser = new DOMParser()
  const xmlDoc = parser.parseFromString(svg, 'image/svg+xml')
  if (xmlDoc.doctype !== null || xmlDoc.getElementsByTagName('parsererror').length > 0) {
    fail('unparseable or DTD-bearing markup')
  }
  const xmlRoot = xmlDoc.documentElement
  if (xmlRoot === null || xmlRoot.localName.toLowerCase() !== 'svg') fail('root is not <svg>')
  validateElementTree(xmlRoot, fail)

  // Re-validate under the HTML5 parser to eliminate XML-to-HTML parser
  // differentials before injecting via dangerouslySetInnerHTML.
  const htmlRoot = parseAndValidateHtml5Svg(parser, svg, fail)
  const serialized = htmlRoot.outerHTML
  // Re-parse and re-validate the serialized markup under HTML5 so no
  // serialization mutation (mXSS) can survive round-tripping.
  if (serialized.includes('<?')) fail('processing instruction')
  if (serialized.includes('<![CDATA[')) fail('CDATA section')
  parseAndValidateHtml5Svg(parser, serialized, fail)
  return serialized
}

/**
 * Best-effort repair of common model-authored label mistakes in graph /
 * flowchart sources, used only when the original fails to render:
 * - drop backticks — lexically illegal in mermaid labels (models embed
 *   ```dsh-ui style fences, which break the parser with "Lexical error");
 * - strip `<br/>` tags, which require htmlLabels (never enabled here);
 * - quote unquoted node labels containing CJK, spaces, or other characters
 *   mermaid's bare-label grammar rejects (observed live: `A[模型生成 spec]`).
 * Conservative by design: already-quoted labels, plain ASCII labels without
 * spaces, and non-flowchart kinds are left untouched (apart from the
 * backtick/`<br/>` sanitation above, which is harmless everywhere in a
 * flowchart).
 *
 * Labeled-edge spans (`-- 文本 -->`, `== 文本 ==>`, `-. 文本 .->`) are free
 * text and must never be quoted: wrapping them breaks the parser
 * ("Expecting 'LINK' … got 'STR'"), observed live with
 * `H -- 否(流式中) --> J`. Each span is swapped for a bracket-free
 * placeholder before quoting and restored verbatim afterwards, so the quote
 * pass can neither corrupt it nor be thrown off by inserted quotes
 * elsewhere on the line.
 *
 * Pipe-style edge labels (`-->|文本|`) are the opposite: an UNQUOTED pipe
 * label containing `@`, `[` or `]` breaks the parser ("Parse error", observed
 * live with `-->|6. 用户交互 → [genui-action]|`) because the brackets are
 * node grammar. Quoting the label text is display-neutral (mermaid renders
 * `-->|"文本"|` without the quotes) and parses. These spans are masked too,
 * so the node-label quote pass below cannot reach inside them and produce
 * nested quotes, and restored last.
 */
export function mermaidKind(code: string): string {
  const source = code.replace(/^\s*%%[^\n]*(?:\n|$)/gm, '').trim()
  return /^([A-Za-z]+)/.exec(source)?.[1] ?? ''
}

export function repairMermaidSource(code: string): string {
  const kind = mermaidKind(code)
  if (kind !== 'graph' && kind !== 'flowchart') return code
  const cleaned = code.replace(/`/g, '').replace(/<br\s*\/?>/gi, ' ')
  // A labeled edge is `--`/`==`/`-.` (not immediately `-->`/`==>`), a label
  // made of non-dash chars or single dashes (never `--`, which would start a
  // new edge), then the arrow. `[ \t]*` — never newlines — keeps the span on
  // one line.
  const EDGE = /(--|==|-\.)(?!>)[ \t]*([^-\n]|-(?!--))*?[ \t]*(-->|==>|\.->)/g
  const spans: string[] = []
  const masked = cleaned.replace(EDGE, (span) => {
    // Extra-length arrows are operator-only links, not free-text labels.
    if (/^[-=.<>]+$/.test(span)) return span
    spans.push(span)
    return `\uE000${spans.length - 1}\uE001`
  })
  // Only a link outside node shapes, quoted text and comments can introduce
  // a pipe edge label. Mask every such label before the node-quoting pass,
  // including already-quoted labels and labels containing parentheses.
  const PIPE_LINK = /(?:<|[ox])?(?:-{2,}[>ox]?|={2,}[>ox]?|-\.+-[>ox]?)[ \t]*\|/y
  const pipeSpans: string[] = []
  const closers: string[] = []
  let inQuote = false
  let copied = 0
  let maskedPipes = ''
  for (let i = 0; i < masked.length; i++) {
    const ch = masked[i]!
    if (inQuote) {
      if (ch === '\\') i++
      else if (ch === '"') inQuote = false
      continue
    }
    if (ch === '"') { inQuote = true; continue }
    if (ch === '%' && masked[i + 1] === '%') {
      const end = masked.indexOf('\n', i)
      if (end === -1) break
      i = end
      continue
    }
    if ('[({'.includes(ch)) { closers.push(ch === '[' ? ']' : ch === '(' ? ')' : '}'); continue }
    if (ch === closers[closers.length - 1]) { closers.pop(); continue }
    if (closers.length > 0 || !'<ox-='.includes(ch)) continue
    // Do not retry suffixes of a long operator run when no pipe follows it.
    if (i > 0 && '-=.'.includes(masked[i - 1]!)) continue
    PIPE_LINK.lastIndex = i
    const link = PIPE_LINK.exec(masked)
    if (link === null) continue
    const start = PIPE_LINK.lastIndex
    let end = start
    let labelQuote = false
    for (; end < masked.length && masked[end] !== '\n'; end++) {
      if (masked[end] === '\\' && labelQuote) { end++; continue }
      if (masked[end] === '"') labelQuote = !labelQuote
      if (masked[end] === '|' && !labelQuote) break
    }
    if (masked[end] !== '|') continue
    const text = masked.slice(start, end)
    const trimmed = text.trim()
    const label = /[@\[\]]/.test(trimmed) && !trimmed.includes('"') ? `"${trimmed}"` : text
    pipeSpans.push(`${link[0]}${label}|`)
    maskedPipes += masked.slice(copied, i) + `\uE002${pipeSpans.length - 1}\uE003`
    copied = end + 1
    i = end
  }
  maskedPipes += masked.slice(copied)
  const quoted = maskedPipes.replace(
    /([\[\(])([^\[\]\(\)\{\}"'\n]*)([\]\)])/g,
    (whole, open: string, label: string, close: string) => {
      const trimmed = label.trim()
      if (trimmed === '') return whole
      if (/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(trimmed) || /\s/.test(trimmed)) {
        return `${open}"${trimmed}"${close}`
      }
      return whole
    },
  )
  // PIPE spans can contain an earlier EDGE placeholder: restore inside-out.
  return quoted
    .replace(/\uE002(\d+)\uE003/g, (whole, i: string) => pipeSpans[Number(i)] ?? whole)
    .replace(/\uE000(\d+)\uE001/g, (whole, i: string) => spans[Number(i)] ?? whole)
}

/** Flowchart edge arrows. The negative lookahead on `-->(?!>)` keeps
 * sequence-diagram message arrows (`-->>`) from matching. */
const FLOWCHART_EDGE = /-->(?!>)|==>|-\.->/

/**
 * Lenient repair for sources that omit the mandatory diagram-type
 * declaration line — the #1 failure mode of model-generated mermaid (chat
 * assistants routinely emit `A --> B` without the leading `graph TD`).
 *
 * When the first token is not an already-declared `graph`/`flowchart` kind
 * but the body contains flowchart edge arrows, prepend `graph TD` so the
 * diagram renders instead of tripping the kind gate. Anything else — an
 * explicitly declared kind, a sequence/gantt/pie body (no flowchart edges),
 * or plain text — is returned unchanged: we never guess at the diagram type.
 */
export function ensureFlowchartKind(code: string): string {
  const trimmed = code.trim()
  const kind = mermaidKind(trimmed)
  if (['graph', 'flowchart', 'sequenceDiagram', 'classDiagram', 'stateDiagram', 'gantt', 'pie', 'erDiagram', 'journey', 'gitGraph'].includes(kind)) return code
  if (!FLOWCHART_EDGE.test(trimmed)) return code
  return `graph TD\n${trimmed}`
}
