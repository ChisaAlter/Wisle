'use strict';

const MARKDOWN_EXTENSIONS = new Set(['.md', '.markdown', '.mdx']);
/** @type {Record<string, string>} */
const CODE_EXTENSION_MAP = {
  '.js': 'js', '.mjs': 'js', '.cjs': 'js', '.jsx': 'js',
  '.ts': 'ts', '.mts': 'ts', '.cts': 'ts', '.tsx': 'ts',
  '.json': 'json', '.jsonc': 'json',
  '.css': 'css', '.scss': 'css', '.less': 'css',
  '.py': 'python', '.pyw': 'python',
  '.go': 'go', '.rs': 'rust', '.java': 'java',
  '.c': 'c', '.h': 'c', '.cpp': 'cpp', '.hpp': 'cpp', '.cc': 'cpp',
  '.sh': 'bash', '.bash': 'bash', '.zsh': 'bash',
  '.yml': 'yaml', '.yaml': 'yaml', '.toml': 'toml',
  '.sql': 'sql', '.xml': 'xml', '.html': 'html', '.htm': 'html',
};

/** @type {Record<string, Set<string>>} */
const KEYWORDS_BY_LANG = {
  js: new Set([
    'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger',
    'default', 'delete', 'do', 'else', 'export', 'extends', 'false', 'finally', 'for',
    'from', 'function', 'if', 'import', 'in', 'instanceof', 'let', 'new', 'null', 'of',
    'return', 'static', 'super', 'switch', 'this', 'throw', 'true', 'try', 'typeof',
    'undefined', 'var', 'void', 'while', 'yield',
  ]),
  ts: new Set([
    'abstract', 'as', 'async', 'await', 'boolean', 'break', 'case', 'catch', 'class',
    'const', 'continue', 'declare', 'default', 'delete', 'do', 'else', 'enum', 'export',
    'extends', 'false', 'finally', 'for', 'from', 'function', 'if', 'implements', 'import',
    'in', 'infer', 'instanceof', 'interface', 'keyof', 'let', 'never', 'new', 'null',
    'number', 'of', 'private', 'protected', 'public', 'readonly', 'return', 'satisfies',
    'static', 'string', 'super', 'switch', 'this', 'throw', 'true', 'try', 'type', 'typeof',
    'undefined', 'unknown', 'var', 'void', 'while', 'yield',
  ]),
  python: new Set([
    'and', 'as', 'assert', 'async', 'await', 'break', 'class', 'continue', 'def', 'del',
    'elif', 'else', 'except', 'False', 'finally', 'for', 'from', 'global', 'if', 'import',
    'in', 'is', 'lambda', 'None', 'nonlocal', 'not', 'or', 'pass', 'raise', 'return',
    'True', 'try', 'while', 'with', 'yield',
  ]),
  go: new Set([
    'break', 'case', 'chan', 'const', 'continue', 'default', 'defer', 'else', 'fallthrough',
    'false', 'for', 'func', 'go', 'goto', 'if', 'import', 'interface', 'map', 'nil',
    'package', 'range', 'return', 'select', 'struct', 'switch', 'true', 'type', 'var',
  ]),
  rust: new Set([
    'as', 'async', 'await', 'break', 'const', 'continue', 'crate', 'else', 'enum', 'extern',
    'false', 'fn', 'for', 'if', 'impl', 'in', 'let', 'loop', 'match', 'mod', 'move', 'mut',
    'pub', 'ref', 'return', 'self', 'Self', 'static', 'struct', 'super', 'trait', 'true',
    'type', 'unsafe', 'use', 'where', 'while',
  ]),
  bash: new Set([
    'case', 'do', 'done', 'elif', 'else', 'esac', 'export', 'fi', 'for', 'function', 'if',
    'in', 'local', 'readonly', 'return', 'then', 'until', 'while',
  ]),
  sql: new Set([
    'SELECT', 'FROM', 'WHERE', 'INSERT', 'INTO', 'VALUES', 'UPDATE', 'SET', 'DELETE',
    'CREATE', 'TABLE', 'INDEX', 'DROP', 'ALTER', 'JOIN', 'LEFT', 'RIGHT', 'INNER', 'ON',
    'GROUP', 'BY', 'ORDER', 'LIMIT', 'AS', 'AND', 'OR', 'NOT', 'NULL', 'PRIMARY', 'KEY',
  ]),
};

/** @param {string} nameOrPath */
function fileExtension(nameOrPath) {
  const value = String(nameOrPath || '').toLowerCase();
  const slash = Math.max(value.lastIndexOf('/'), value.lastIndexOf('\\'));
  const base = slash >= 0 ? value.slice(slash + 1) : value;
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot) : '';
}

/** @param {string} nameOrPath */
function isMarkdownFile(nameOrPath) {
  return MARKDOWN_EXTENSIONS.has(fileExtension(nameOrPath));
}

/**
 * @param {string} nameOrPath
 * @param {string} [explicitLang]
 */
function detectCodeLanguage(nameOrPath, explicitLang) {
  if (explicitLang) {
    const normalized = String(explicitLang).trim().toLowerCase();
    if (normalized === 'javascript' || normalized === 'jsx') return 'js';
    if (normalized === 'typescript' || normalized === 'tsx') return 'ts';
    if (normalized === 'py') return 'python';
    if (normalized === 'sh' || normalized === 'shell' || normalized === 'zsh') return 'bash';
    if (normalized === 'yml') return 'yaml';
    if (normalized) return normalized;
  }
  return CODE_EXTENSION_MAP[fileExtension(nameOrPath)] || null;
}

/**
 * @param {string} line
 * @param {number} i
 * @param {boolean} hashComment
 * @param {boolean} sqlComment
 */
function isLineCommentStart(line, i, hashComment, sqlComment) {
  const ch = line[i];
  const next = i + 1 < line.length ? line[i + 1] : '';
  if (!hashComment && !sqlComment && ch === '/' && next === '/') return true;
  if (hashComment && ch === '#') return true;
  return sqlComment && ch === '-' && next === '-';
}

/**
 * @param {string} line
 * @param {number} start
 * @param {string | null} lang
 */
function readStringToken(line, start, lang) {
  const quote = line[start];
  let j = start + 1;
  while (j < line.length) {
    if (line[j] === '\\') {
      j += 2;
      continue;
    }
    if (line[j] === quote) {
      j += 1;
      break;
    }
    j += 1;
  }
  const value = line.slice(start, j);
  const isJsonKey = lang === 'json' && quote === '"' && /^\s*:/.test(line.slice(j));
  return { end: j, token: { type: isJsonKey ? 'property' : 'string', value } };
}

/**
 * @param {string} line
 * @param {number} start
 */
function readNumberToken(line, start) {
  let j = start;
  while (j < line.length && /[0-9a-fA-FxXoObB._]/.test(line[j])) j += 1;
  return { end: j, token: { type: 'number', value: line.slice(start, j) } };
}

/**
 * @param {string} line
 * @param {number} start
 * @param {string | null} lang
 * @param {Set<string> | null} keywords
 */
function readIdentifierToken(line, start, lang, keywords) {
  let j = start + 1;
  while (j < line.length && /[A-Za-z0-9_$-]/.test(line[j])) j += 1;
  const word = line.slice(start, j);
  const isKw = keywords && (lang === 'sql' ? keywords.has(word.toUpperCase()) : keywords.has(word));
  const isYamlKey = (lang === 'yaml' || lang === 'toml') && /^\s*[:=]/.test(line.slice(j));
  if (!isKw && !isYamlKey) return { end: j, token: null };
  return { end: j, token: { type: isYamlKey ? 'property' : 'keyword', value: word } };
}

/**
 * Lightweight, safe tokenizer for syntax highlighting a single line of code.
 * Returns an array of `{ type: 'plain'|'comment'|'string'|'keyword'|'number'|'property', value: string }`.
 * @param {string} line
 * @param {string | null} lang
 */
function tokenizeCodeLine(line, lang) {
  /** @type {Array<{ type: string, value: string }>} */
  const tokens = [];
  if (!line) return tokens;
  const keywords = lang ? (KEYWORDS_BY_LANG[lang] || KEYWORDS_BY_LANG.js) : null;
  const hashComment = lang === 'python' || lang === 'bash' || lang === 'yaml' || lang === 'toml';
  const sqlComment = lang === 'sql';
  const len = line.length;
  let i = 0;
  let plainStart = 0;

  const flushPlain = (/** @type {number} */ end) => {
    if (end > plainStart) tokens.push({ type: 'plain', value: line.slice(plainStart, end) });
  };

  while (i < len) {
    const ch = line[i];
    if (isLineCommentStart(line, i, hashComment, sqlComment)) {
      flushPlain(i);
      tokens.push({ type: 'comment', value: line.slice(i) });
      return tokens;
    }
    if (ch === '/' && line[i + 1] === '*') {
      flushPlain(i);
      const endIdx = line.indexOf('*/', i + 2);
      const stop = endIdx >= 0 ? endIdx + 2 : len;
      tokens.push({ type: 'comment', value: line.slice(i, stop) });
      i = stop;
      plainStart = i;
      continue;
    }
    if (ch === '"' || ch === '\'' || ch === '`') {
      flushPlain(i);
      const result = readStringToken(line, i, lang);
      tokens.push(result.token);
      i = result.end;
      plainStart = i;
      continue;
    }
    if (/[0-9]/.test(ch) && (i === 0 || !/[A-Za-z0-9_$]/.test(line[i - 1]))) {
      flushPlain(i);
      const result = readNumberToken(line, i);
      tokens.push(result.token);
      i = result.end;
      plainStart = i;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const result = readIdentifierToken(line, i, lang, keywords);
      if (result.token) {
        flushPlain(i);
        tokens.push(result.token);
        plainStart = result.end;
      }
      i = result.end;
      continue;
    }
    i += 1;
  }
  flushPlain(len);
  return tokens;
}

/**
 * Render syntax-highlighted code into a safe DOM container.
 * @param {Document} doc
 * @param {string} text
 * @param {string | null} lang
 * @param {{ showLineNumbers?: boolean }} [options]
 */
function renderHighlightedCode(doc, text, lang, options = {}) {
  const showLineNumbers = options.showLineNumbers !== false;
  const pre = doc.createElement('pre');
  pre.className = showLineNumbers ? 'code codeNumbered' : 'code';
  if (lang) pre.setAttribute('data-lang', lang);
  const code = doc.createElement('code');
  const lines = String(text || '').split('\n');
  for (let idx = 0; idx < lines.length; idx += 1) {
    const row = doc.createElement('span');
    row.className = 'codeLine';
    if (showLineNumbers) {
      const num = doc.createElement('span');
      num.className = 'lineNum';
      num.setAttribute('aria-hidden', 'true');
      num.textContent = String(idx + 1);
      row.append(num);
    }
    const content = doc.createElement('span');
    content.className = 'lineContent';
    const tokens = tokenizeCodeLine(lines[idx], lang);
    if (tokens.length === 0) {
      content.textContent = '';
    } else {
      for (const token of tokens) {
        if (token.type === 'plain') {
          content.append(doc.createTextNode(token.value));
        } else {
          const span = doc.createElement('span');
          span.className = `tok-${token.type}`;
          span.textContent = token.value;
          content.append(span);
        }
      }
    }
    row.append(content);
    if (idx < lines.length - 1) row.append(doc.createTextNode('\n'));
    code.append(row);
  }
  pre.append(code);
  return pre;
}

/**
 * @param {Document} doc
 * @param {HTMLElement} parent
 * @param {string} text
 */
function appendInlineMarkdown(doc, parent, text) {
  const pattern = /(`[^`]+`|\*\*[^*]+\*\*|__[^_]+__|\*[^*]+\*|_[^_]+_|\[[^\]]+\]\(([^)]+)\))/g;
  let lastIndex = 0;
  let match;
  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parent.append(doc.createTextNode(text.slice(lastIndex, match.index)));
    }
    const raw = match[0];
    if (raw.startsWith('`') && raw.endsWith('`')) {
      const code = doc.createElement('code');
      code.className = 'mdInlineCode';
      code.textContent = raw.slice(1, -1);
      parent.append(code);
    } else if ((raw.startsWith('**') && raw.endsWith('**')) || (raw.startsWith('__') && raw.endsWith('__'))) {
      const strong = doc.createElement('strong');
      strong.textContent = raw.slice(2, -2);
      parent.append(strong);
    } else if ((raw.startsWith('*') && raw.endsWith('*')) || (raw.startsWith('_') && raw.endsWith('_'))) {
      const em = doc.createElement('em');
      em.textContent = raw.slice(1, -1);
      parent.append(em);
    } else if (raw.startsWith('[')) {
      const closeBracket = raw.indexOf(']');
      const label = raw.slice(1, closeBracket);
      const href = String(match[2] || '').trim();
      if (/^https?:\/\//i.test(href)) {
        const anchor = doc.createElement('a');
        anchor.className = 'mdLink';
        anchor.href = href;
        anchor.rel = 'noopener noreferrer';
        anchor.target = '_blank';
        anchor.textContent = label;
        parent.append(anchor);
      } else {
        const span = doc.createElement('span');
        span.className = 'mdLinkText';
        span.textContent = label;
        parent.append(span);
      }
    }
    lastIndex = pattern.lastIndex;
  }
  if (lastIndex < text.length) {
    parent.append(doc.createTextNode(text.slice(lastIndex)));
  }
}

/** @param {string} line */
function parseTableRow(line) {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split('|').map((cell) => cell.trim());
}

/** @param {string} line */
function isTableSeparator(line) {
  const trimmed = line.trim();
  if (!trimmed.includes('|') || !trimmed.includes('-')) return false;
  const cells = parseTableRow(trimmed);
  return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell));
}

/**
 * @param {Document} doc
 * @param {string[]} lines
 * @param {number} start
 * @param {RegExpMatchArray} fenceMatch
 */
function consumeFencedCodeBlock(doc, lines, start, fenceMatch) {
  const fenceChar = fenceMatch[1][0];
  const fenceLen = fenceMatch[1].length;
  const lang = detectCodeLanguage('', fenceMatch[2]);
  const codeLines = [];
  let i = start + 1;
  const closeRe = new RegExp(`^${fenceChar}{${fenceLen},}\\s*$`);
  while (i < lines.length) {
    if (closeRe.test(lines[i])) {
      i += 1;
      break;
    }
    codeLines.push(lines[i]);
    i += 1;
  }
  const block = doc.createElement('div');
  block.className = 'mdCodeBlock';
  block.append(renderHighlightedCode(doc, codeLines.join('\n'), lang, { showLineNumbers: false }));
  return { node: block, nextIndex: i };
}

/**
 * @param {Document} doc
 * @param {string[]} lines
 * @param {number} start
 */
function consumeMarkdownTable(doc, lines, start) {
  const tableWrap = doc.createElement('div');
  tableWrap.className = 'mdTableWrap';
  const table = doc.createElement('table');
  table.className = 'mdTable';
  const thead = doc.createElement('thead');
  const headRow = doc.createElement('tr');
  for (const cell of parseTableRow(lines[start])) {
    const th = doc.createElement('th');
    appendInlineMarkdown(doc, th, cell);
    headRow.append(th);
  }
  thead.append(headRow);
  table.append(thead);
  let i = start + 2;
  const tbody = doc.createElement('tbody');
  while (i < lines.length && lines[i].trim() !== '' && lines[i].includes('|')) {
    const tr = doc.createElement('tr');
    for (const cell of parseTableRow(lines[i])) {
      const td = doc.createElement('td');
      appendInlineMarkdown(doc, td, cell);
      tr.append(td);
    }
    tbody.append(tr);
    i += 1;
  }
  table.append(tbody);
  tableWrap.append(table);
  return { node: tableWrap, nextIndex: i };
}

/**
 * @param {Document} doc
 * @param {string[]} lines
 * @param {number} start
 */
function consumeMarkdownQuote(doc, lines, start) {
  const quote = doc.createElement('blockquote');
  quote.className = 'mdQuote';
  const quoteLines = [];
  let i = start;
  while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
    quoteLines.push(lines[i].replace(/^\s*>\s?/, ''));
    i += 1;
  }
  const p = doc.createElement('p');
  appendInlineMarkdown(doc, p, quoteLines.join(' '));
  quote.append(p);
  return { node: quote, nextIndex: i };
}

/**
 * @param {Document} doc
 * @param {string[]} lines
 * @param {number} start
 * @param {boolean} ordered
 */
function consumeMarkdownList(doc, lines, start, ordered) {
  const list = doc.createElement(ordered ? 'ol' : 'ul');
  list.className = 'mdList';
  const itemRe = ordered ? /^\s*\d+\.\s+(.+)$/ : /^\s*[-*+]\s+(.+)$/;
  let i = start;
  while (i < lines.length) {
    const m = lines[i].match(itemRe);
    if (!m) break;
    const li = doc.createElement('li');
    appendInlineMarkdown(doc, li, m[1]);
    list.append(li);
    i += 1;
  }
  return { node: list, nextIndex: i };
}

/**
 * @param {string[]} lines
 * @param {number} i
 */
function isParagraphLine(lines, i) {
  const line = lines[i];
  if (line.trim() === '') return false;
  if (/^(`{3,}|~{3,})|^#{1,6}\s+|^\s*>\s?|^\s*[-*+]\s+|^\s*\d+\.\s+/.test(line)) return false;
  if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) return false;
  return true;
}

/**
 * @param {Document} doc
 * @param {string[]} lines
 * @param {number} start
 */
function consumeMarkdownParagraph(doc, lines, start) {
  const paraLines = [];
  let i = start;
  while (i < lines.length && isParagraphLine(lines, i)) {
    paraLines.push(lines[i]);
    i += 1;
  }
  const p = doc.createElement('p');
  p.className = 'mdParagraph';
  appendInlineMarkdown(doc, p, paraLines.join(' '));
  return { node: p, nextIndex: i };
}

/**
 * Render Markdown text safely into DOM nodes (headings, tables, lists,
 * blockquotes, inline formatting, and syntax-highlighted fenced code blocks).
 * @param {Document} doc
 * @param {string} markdown
 */
function renderMarkdownDocument(doc, markdown) {
  const container = doc.createElement('article');
  container.className = 'markdownDoc';
  const lines = String(markdown || '').replace(/\r\n/g, '\n').split('\n');
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (line.trim() === '') {
      i += 1;
      continue;
    }
    const fenceMatch = line.match(/^(`{3,}|~{3,})\s*([^\s`]*)/);
    if (fenceMatch) {
      const res = consumeFencedCodeBlock(doc, lines, i, fenceMatch);
      container.append(res.node);
      i = res.nextIndex;
      continue;
    }
    const headingMatch = line.match(/^(#{1,6})\s+(.+?)\s*#*$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const heading = doc.createElement(`h${level}`);
      heading.className = `mdHeading mdH${level}`;
      appendInlineMarkdown(doc, heading, headingMatch[2]);
      container.append(heading);
      i += 1;
      continue;
    }
    if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
      const hr = doc.createElement('hr');
      hr.className = 'mdHr';
      container.append(hr);
      i += 1;
      continue;
    }
    if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const res = consumeMarkdownTable(doc, lines, i);
      container.append(res.node);
      i = res.nextIndex;
      continue;
    }
    if (/^\s*>\s?/.test(line)) {
      const res = consumeMarkdownQuote(doc, lines, i);
      container.append(res.node);
      i = res.nextIndex;
      continue;
    }
    if (/^\s*(?:[-*+]|\d+\.)\s+/.test(line)) {
      const res = consumeMarkdownList(doc, lines, i, /^\s*\d+\.\s+/.test(line));
      container.append(res.node);
      i = res.nextIndex;
      continue;
    }
    const res = consumeMarkdownParagraph(doc, lines, i);
    container.append(res.node);
    i = res.nextIndex;
  }

  return container;
}

if (typeof document === 'object' && document !== null && typeof window === 'object' && window !== null) {
  const win = /** @type {any} */ (window);
  const root = /** @type {HTMLElement} */ (document.getElementById('preview'));
  /** @type {any} */
  let truncationNotice;
  /** @type {any} */
  let currentState = null;
  let followUpdates = true;
  /** @type {HTMLElement | null} */
  let activeScrollEl = null;

  /** @param {any} theme */
  function applyTheme(theme) {
    const dark = theme?.scheme === 'dark';
    document.documentElement.toggleAttribute('data-ds-dark-theme', dark);
    document.body?.toggleAttribute('data-ds-dark-theme', dark);
    document.documentElement.style.colorScheme = dark ? 'dark' : 'light';
    const applyShellTheme = /** @type {{ applyShellTheme?: (theme: unknown) => void }} */ (/** @type {unknown} */ (window)).applyShellTheme;
    if (typeof applyShellTheme === 'function' && typeof theme?.scheme === 'string') {
      applyShellTheme(theme);
    }
  }

  /**
   * @param {any} state
   * @param {'loading' | 'failed' | 'truncated' | 'textRegion' | 'previewPrefix' | 'live' | 'paused' | 'followLabel' | 'openInWorkbench'} key
   */
  function textFor(state, key) {
    const en = state?.locale === 'en';
    const labels = {
      loading: en ? 'Loading preview…' : '正在加载预览…',
      failed: en ? 'Couldn’t load this preview. Try again.' : '无法加载预览，请重试。',
      truncated: en ? 'File is too large; showing the beginning.' : '文件过长，仅显示开头。',
      textRegion: en ? 'File content preview' : '文件内容预览',
      previewPrefix: en ? 'Preview' : '预览',
      live: en ? 'Live' : '实时',
      paused: en ? 'Paused' : '已暂停',
      followLabel: en ? 'Follow updates' : '跟随更新',
      openInWorkbench: en ? 'Open in main window' : '在主窗口打开',
    };
    return labels[key];
  }

  /** @param {string} message */
  function status(message) {
    activeScrollEl = null;
    const node = document.createElement('p');
    node.className = 'status';
    node.textContent = message;
    root.replaceChildren(node);
  }

  /** @param {HTMLElement} child */
  function mediaStage(child) {
    activeScrollEl = null;
    const stage = document.createElement('div');
    stage.className = 'mediaStage';
    stage.append(child);
    root.replaceChildren(stage);
  }

  /** @param {any} state */
  function buildTextBody(state) {
    const text = typeof state.text === 'string' ? state.text : '';
    const pathHint = state.relativePath || state.name || '';
    if (isMarkdownFile(pathHint)) {
      return renderMarkdownDocument(document, text);
    }
    const lang = detectCodeLanguage(pathHint);
    if (lang) {
      return renderHighlightedCode(document, text, lang, { showLineNumbers: true });
    }
    const code = document.createElement('pre');
    code.className = 'code';
    code.textContent = text;
    return code;
  }

  /**
   * @param {any} state
   * @param {boolean} isLiveUpdate
   */
  function renderTextShell(state, isLiveUpdate) {
    const prevScrollTop = activeScrollEl ? activeScrollEl.scrollTop : 0;
    const prevScrollLeft = activeScrollEl ? activeScrollEl.scrollLeft : 0;

    if (isLiveUpdate && activeScrollEl && root.querySelector('.textShell')) {
      const contentHost = root.querySelector('.textBody');
      if (contentHost) {
        contentHost.replaceChildren(buildTextBody(state));
        if (followUpdates) {
          activeScrollEl.scrollTop = activeScrollEl.scrollHeight;
        } else {
          activeScrollEl.scrollTop = prevScrollTop;
          activeScrollEl.scrollLeft = prevScrollLeft;
        }
        return;
      }
    }

    const shell = document.createElement('div');
    shell.className = 'textShell';

    // Header bar (title + Live/Follow updates toggle)
    const header = document.createElement('header');
    header.className = 'previewHeader';
    const titleGroup = document.createElement('div');
    titleGroup.className = 'previewTitleGroup';
    const titleEl = document.createElement('span');
    titleEl.className = 'previewTitle';
    titleEl.textContent = `${textFor(state, 'previewPrefix')} · ${state.name || (state?.locale === 'en' ? 'File' : '文件')}`;
    if (state.relativePath) titleEl.title = state.relativePath;
    titleGroup.append(titleEl);

    const liveBtn = document.createElement('button');
    liveBtn.type = 'button';
    liveBtn.className = followUpdates ? 'liveToggle isLive' : 'liveToggle';
    liveBtn.setAttribute('aria-pressed', String(followUpdates));
    liveBtn.setAttribute('aria-label', textFor(state, 'followLabel'));
    liveBtn.title = textFor(state, 'followLabel');
    liveBtn.textContent = textFor(state, followUpdates ? 'live' : 'paused');
    liveBtn.addEventListener('click', () => {
      followUpdates = !followUpdates;
      liveBtn.classList.toggle('isLive', followUpdates);
      liveBtn.setAttribute('aria-pressed', String(followUpdates));
      liveBtn.textContent = textFor(currentState || state, followUpdates ? 'live' : 'paused');
    });
    header.append(titleGroup, liveBtn);

    // Scrollable body
    const wrap = document.createElement('div');
    wrap.className = 'textWrap';
    wrap.tabIndex = 0;
    wrap.setAttribute('role', 'region');
    wrap.setAttribute('aria-label', state.name || textFor(state, 'textRegion'));
    const body = document.createElement('div');
    body.className = 'textBody';
    body.append(buildTextBody(state));
    wrap.append(body);
    activeScrollEl = wrap;

    // Footer bar (Open in workbench button)
    const footer = document.createElement('footer');
    footer.className = 'previewFooter';
    const jumpBtn = document.createElement('button');
    jumpBtn.type = 'button';
    jumpBtn.className = 'workbenchBtn';
    jumpBtn.textContent = textFor(state, 'openInWorkbench');
    jumpBtn.addEventListener('click', () => {
      if (win.filePreview && typeof win.filePreview.openInWorkbench === 'function') {
        void win.filePreview.openInWorkbench();
      }
    });
    footer.append(jumpBtn);

    shell.append(header, wrap, footer);
    root.replaceChildren(shell);
  }

  /** @param {any} state */
  function defaultPreviewTitle(state) {
    return state.name || (state.locale === 'en' ? 'File preview' : '文件预览');
  }

  /**
   * @param {any} state
   * @param {boolean} [isLiveUpdate]
   */
  function render(state, isLiveUpdate = false) {
    currentState = state;
    truncationNotice?.close();
    truncationNotice = undefined;
    if (!state || typeof state !== 'object') {
      status(textFor(state, 'failed'));
      return;
    }
    applyTheme(state);
    document.documentElement.lang = state.locale === 'en' ? 'en' : 'zh-CN';
    document.title = defaultPreviewTitle(state);
    if (state.message) {
      status(state.message);
      return;
    }
    if (state.kind === 'image') {
      const image = document.createElement('img');
      image.className = 'image';
      image.alt = state.name || '';
      image.src = state.url;
      image.addEventListener('error', () => status(textFor(state, 'failed')), { once: true });
      mediaStage(image);
      return;
    }
    if (state.kind === 'video' || state.kind === 'audio') {
      const media = document.createElement(state.kind);
      media.className = state.kind;
      media.controls = true;
      media.preload = 'metadata';
      media.src = state.url;
      media.addEventListener('error', () => status(textFor(state, 'failed')), { once: true });
      mediaStage(media);
      return;
    }
    if (state.kind === 'pdf' || state.kind === 'html') {
      activeScrollEl = null;
      const frame = document.createElement('iframe');
      frame.className = 'document';
      frame.title = defaultPreviewTitle(state);
      frame.referrerPolicy = 'no-referrer';
      if (state.kind === 'html') frame.setAttribute('sandbox', 'allow-scripts');
      else frame.setAttribute('sandbox', '');
      frame.src = state.url;
      root.replaceChildren(frame);
      return;
    }
    if (state.kind === 'text') {
      if (state.truncated && win.shellFeedback && typeof win.shellFeedback.notice === 'function') {
        truncationNotice = win.shellFeedback.notice({ body: textFor(state, 'truncated') });
      }
      renderTextShell(state, isLiveUpdate);
      return;
    }
    status(textFor(state, 'failed'));
  }

  function uiLocale() {
    return /^en/i.test(typeof navigator === 'object' ? navigator.language || '' : '') ? 'en' : 'zh';
  }

  if (root) {
    if (!win.filePreview || typeof win.filePreview.getState !== 'function') {
      status(uiLocale() === 'en' ? 'File preview is unavailable right now. Try again later.' : '预览服务暂不可用，请稍后重试。');
    } else {
      win.filePreview.onTheme(applyTheme);
      if (typeof win.filePreview.onUpdate === 'function') {
        win.filePreview.onUpdate((/** @type {any} */ nextState) => render(nextState, true));
      }
      win.filePreview.getState().then((/** @type {any} */ s) => render(s, false)).catch(() => status(textFor({ locale: uiLocale() }, 'failed')));
    }
  }
}

if (typeof module === 'object' && module.exports) {
  module.exports = {
    isMarkdownFile,
    detectCodeLanguage,
    tokenizeCodeLine,
    renderHighlightedCode,
    renderMarkdownDocument,
  };
}
