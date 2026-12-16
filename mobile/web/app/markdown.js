import { parseMarkdown, isUiFenceLang } from '../conversation/markdown.js?v=20261028-mobile';
import { copyText } from './chrome.js?v=20261117-app-split';
import { markdownUiCardNode } from './whale-ui.js?v=20261117-app-split';

// —— 安全 Markdown 渲染：结构化 block/span → createElement/textContent —— //

function markdownSpanNodes(spans) {
  return (spans || []).map((span) => {
    if (span.kind === 'code') {
      const code = document.createElement('code');
      code.textContent = span.text;
      return code;
    }
    if (span.kind === 'strong') {
      const strong = document.createElement('strong');
      strong.textContent = span.text;
      return strong;
    }
    if (span.kind === 'em') {
      const em = document.createElement('em');
      em.textContent = span.text;
      return em;
    }
    if (span.kind === 'strike') {
      const del = document.createElement('del');
      del.textContent = span.text;
      return del;
    }
    if (span.kind === 'link') {
      const link = document.createElement('a');
      link.textContent = span.text;
      link.href = span.href;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      return link;
    }
    return document.createTextNode(span.text);
  });
}

/** @type {WeakMap<HTMLElement, { codeText: string, codeEl: HTMLElement, langEl: HTMLElement, copyBtn: HTMLButtonElement }>} */
const codeBlockMeta = new WeakMap();

/** Fenced code: language caption + copy, horizontally scrolling body. */
function markdownCodeNode(block) {
  const wrap = document.createElement('div');
  wrap.className = 'md-code-block';
  const head = document.createElement('div');
  head.className = 'md-code-head';
  const lang = document.createElement('span');
  lang.textContent = block.lang || '代码';
  const copy = document.createElement('button');
  copy.type = 'button';
  copy.className = 'md-code-copy';
  copy.textContent = '复制';
  copy.setAttribute('aria-label', `复制${block.lang ? ` ${block.lang} ` : ''}代码`);
  copy.addEventListener('click', () => {
    const meta = codeBlockMeta.get(wrap);
    void copyText(meta ? meta.codeText : block.text, { done: '代码已复制' });
  });
  head.append(lang, copy);
  const pre = document.createElement('pre');
  pre.className = 'md-code';
  const code = document.createElement('code');
  code.textContent = block.text;
  pre.append(code);
  codeBlockMeta.set(wrap, { codeText: block.text, codeEl: code, langEl: lang, copyBtn: copy });
  wrap.append(head, pre);
  return wrap;
}

/** Flat list items with depth metadata become real nested lists. */
function markdownListNode(block) {
  const root = document.createElement(block.ordered ? 'ol' : 'ul');
  root.className = 'md-list';
  if (block.ordered && block.start > 1) root.start = block.start;
  const stack = [{ list: root, depth: 0, last: null }];
  block.items.forEach((spans, index) => {
    const meta = block.meta?.[index] || { depth: 0, ordered: block.ordered, checked: null };
    while (stack.length > 1 && meta.depth < stack[stack.length - 1].depth) stack.pop();
    let top = stack[stack.length - 1];
    if (meta.depth > top.depth && top.last) {
      const child = document.createElement(meta.ordered ? 'ol' : 'ul');
      child.className = 'md-list md-sublist';
      top.last.append(child);
      top = { list: child, depth: meta.depth, last: null };
      stack.push(top);
    }
    const li = document.createElement('li');
    if (meta.checked === true || meta.checked === false) {
      li.className = 'md-task';
      const box = document.createElement('span');
      box.className = 'md-check';
      box.dataset.checked = String(meta.checked);
      box.setAttribute('role', 'img');
      box.setAttribute('aria-label', meta.checked ? '已完成' : '未完成');
      li.append(box);
    }
    li.append(...markdownSpanNodes(spans));
    top.list.append(li);
    top.last = li;
  });
  return root;
}

function markdownTableNode(block) {
  const wrap = document.createElement('div');
  wrap.className = 'md-table-wrap';
  const table = document.createElement('table');
  table.className = 'md-table';
  const width = block.header.length;
  const cell = (tag, spans, index) => {
    const node = document.createElement(tag);
    if (block.align[index]) node.style.textAlign = block.align[index];
    node.append(...markdownSpanNodes(spans || []));
    return node;
  };
  const head = document.createElement('thead');
  const headRow = document.createElement('tr');
  block.header.forEach((spans, index) => headRow.append(cell('th', spans, index)));
  head.append(headRow);
  const body = document.createElement('tbody');
  for (const row of block.rows) {
    const tr = document.createElement('tr');
    for (let index = 0; index < width; index += 1) tr.append(cell('td', row[index], index));
    body.append(tr);
  }
  table.append(head, body);
  wrap.append(table);
  return wrap;
}

/** @param {any} spans */
function spansSignature(spans) {
  if (!Array.isArray(spans) || !spans.length) return '';
  let out = '';
  for (let i = 0; i < spans.length; i += 1) {
    const s = spans[i];
    out += `${i > 0 ? '\u001f' : ''}${s.kind}:${s.text}${s.href ? `:${s.href}` : ''}`;
  }
  return out;
}

/**
 * @param {any} block
 * @param {boolean} streaming
 * @param {number} fenceIndex
 */
function codeBlockSignature(block, streaming, fenceIndex) {
  const ui = Boolean(block.uiFence || isUiFenceLang(block.lang));
  const isStreaming = Boolean(block.streaming || streaming);
  return `code|${block.lang || ''}|${ui ? `ui:${fenceIndex}:${isStreaming ? 1 : 0}` : 'txt'}|${block.text || ''}`;
}

/** @param {any} block */
function listBlockSignature(block) {
  let items = '';
  for (let i = 0; i < block.items.length; i += 1) {
    const m = block.meta?.[i] || {};
    items += `${i > 0 ? '\u001e' : ''}${m.depth || 0}:${m.ordered ? 1 : 0}:${m.checked}:${spansSignature(block.items[i])}`;
  }
  return `list|${block.ordered ? 1 : 0}|${block.start || 1}|${items}`;
}

/** @param {any} block */
function tableBlockSignature(block) {
  const head = block.header.map(spansSignature).join('\u001f');
  const rows = block.rows.map((/** @type {any} */ r) => r.map(spansSignature).join('\u001f')).join('\u001e');
  return `table|${(block.align || []).join(',')}|${head}|${rows}`;
}

/**
 * @param {any} block
 * @param {{ streaming?: boolean, fenceIndex?: number }} [options]
 */
function blockSignature(block, { streaming = false, fenceIndex = -1 } = {}) {
  if (block.kind === 'code') return codeBlockSignature(block, streaming, fenceIndex);
  if (block.kind === 'heading') return `h${block.level}|${spansSignature(block.spans)}`;
  if (block.kind === 'rule') return 'rule';
  if (block.kind === 'quote') return `quote|${spansSignature(block.spans)}`;
  if (block.kind === 'list') return listBlockSignature(block);
  if (block.kind === 'table') return tableBlockSignature(block);
  return `p|${spansSignature(block.spans)}`;
}

/**
 * @param {any} block
 * @param {{ rowId?: string, streaming?: boolean, fenceIndex?: number }} [options]
 */
function buildMarkdownBlockNode(block, { rowId = '', streaming = false, fenceIndex = 0 } = {}) {
  if (block.kind === 'code') {
    if (block.uiFence || isUiFenceLang(block.lang)) {
      const key = `${rowId || 'md'}:fence:${fenceIndex}`;
      return markdownUiCardNode(block, { cardKey: key, streaming: Boolean(block.streaming || streaming) });
    }
    return markdownCodeNode(block);
  }
  if (block.kind === 'table') return markdownTableNode(block);
  if (block.kind === 'rule') {
    const rule = document.createElement('hr');
    rule.className = 'md-rule';
    return rule;
  }
  if (block.kind === 'heading') {
    const heading = document.createElement(`h${Math.min(block.level + 3, 6)}`);
    heading.className = 'md-heading';
    heading.append(...markdownSpanNodes(block.spans));
    return heading;
  }
  if (block.kind === 'list') return markdownListNode(block);
  if (block.kind === 'quote') {
    const quote = document.createElement('blockquote');
    quote.className = 'md-quote';
    quote.append(...markdownSpanNodes(block.spans));
    return quote;
  }
  const paragraph = document.createElement('p');
  paragraph.append(...markdownSpanNodes(block.spans));
  return paragraph;
}

/**
 * @param {any} node
 * @param {any} nextBlock
 */
function patchParagraphInPlace(node, nextBlock) {
  if (node.tagName !== 'P') return null;
  const spans = nextBlock.spans || [];
  if (spans.length === 1 && spans[0].kind === 'text' && node.childNodes.length === 1 && node.firstChild.nodeType === 3) {
    node.firstChild.nodeValue = spans[0].text;
  } else {
    node.replaceChildren(...markdownSpanNodes(spans));
  }
  return node;
}

/**
 * @param {any} node
 * @param {any} prevBlock
 * @param {any} nextBlock
 * @param {{ rowId?: string, streaming?: boolean, fenceIndex?: number }} options
 */
function patchCodeBlockInPlace(node, prevBlock, nextBlock, { rowId = '', streaming = false, fenceIndex = 0 }) {
  const prevUi = Boolean(prevBlock.uiFence || isUiFenceLang(prevBlock.lang));
  const nextUi = Boolean(nextBlock.uiFence || isUiFenceLang(nextBlock.lang));
  if (prevUi && nextUi) {
    const key = `${rowId || 'md'}:fence:${fenceIndex}`;
    return markdownUiCardNode(nextBlock, { cardKey: key, streaming: Boolean(nextBlock.streaming || streaming) });
  }
  const meta = !prevUi && !nextUi ? codeBlockMeta.get(node) : null;
  if (!meta) return null;
  meta.codeText = nextBlock.text;
  meta.codeEl.textContent = nextBlock.text;
  meta.langEl.textContent = nextBlock.lang || '代码';
  meta.copyBtn.setAttribute('aria-label', `复制${nextBlock.lang ? ` ${nextBlock.lang} ` : ''}代码`);
  return node;
}

/**
 * @param {any} node
 * @param {any} prevBlock
 * @param {any} nextBlock
 * @param {{ rowId?: string, streaming?: boolean, fenceIndex?: number }} [options]
 */
function patchBlockNodeInPlace(node, prevBlock, nextBlock, options = {}) {
  if (!prevBlock || prevBlock.kind !== nextBlock.kind) return null;
  if (nextBlock.kind === 'paragraph') return patchParagraphInPlace(node, nextBlock);
  if (nextBlock.kind === 'code') return patchCodeBlockInPlace(node, prevBlock, nextBlock, options);
  return null;
}

/**
 * @param {any[]} blocks
 * @param {boolean} streaming
 */
function computeBlockPlan(blocks, streaming) {
  /** @type {string[]} */
  const sigs = [];
  /** @type {number[]} */
  const fenceIndices = [];
  let fenceIndex = 0;
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i];
    const isUi = block.kind === 'code' && Boolean(block.uiFence || isUiFenceLang(block.lang));
    const fi = isUi ? fenceIndex++ : -1;
    fenceIndices.push(fi);
    sigs.push(blockSignature(block, { streaming, fenceIndex: fi }));
  }
  return { sigs, fenceIndices };
}

/**
 * @param {any} container
 * @param {any} prev
 * @param {number} index
 * @param {any} block
 * @param {string} sig
 * @param {any} anchorTrailing
 * @param {{ rowId: string, streaming: boolean, fenceIndex: number }} opts
 */
function reconcileBlockAt(container, prev, index, block, sig, anchorTrailing, opts) {
  const prevNode = prev && index < prev.nodes.length && prev.nodes[index].parentNode === container
    ? prev.nodes[index]
    : null;
  if (prevNode && prev.sigs[index] === sig) return prevNode;
  if (prevNode) {
    const patched = patchBlockNodeInPlace(prevNode, prev.blocks[index], block, opts);
    const node = patched || buildMarkdownBlockNode(block, opts);
    if (node !== prevNode) container.replaceChild(node, prevNode);
    return node;
  }
  const node = buildMarkdownBlockNode(block, opts);
  if (node.parentNode !== container) container.insertBefore(node, anchorTrailing);
  return node;
}

/**
 * @param {any} container
 * @param {any} prevTrailing
 * @param {any} trailingNode
 */
function syncTrailingNode(container, prevTrailing, trailingNode) {
  if (prevTrailing && prevTrailing !== trailingNode && prevTrailing.parentNode === container) {
    container.removeChild(prevTrailing);
  }
  if (trailingNode && (trailingNode.parentNode !== container || container.lastChild !== trailingNode)) {
    container.appendChild(trailingNode);
  }
}

const markdownPatchState = new WeakMap();

/**
 * Incrementally patch a markdown container in place. Stable completed blocks
 * above the active tail keep their exact DOM nodes; only the trailing changed
 * block is patched or appended, and pinned `.whale-ui-card` iframes are never
 * detached or reloaded.
 * @param {any} container
 * @param {string} text
 * @param {{ rowId?: string, streaming?: boolean, trailingNode?: any }} [options]
 */
export function patchMarkdownContainer(container, text, { rowId = '', streaming = false, trailingNode = null } = {}) {
  const prev = markdownPatchState.get(container) || null;
  const nextBlocks = parseMarkdown(text);
  const { sigs: nextSigs, fenceIndices: nextFenceIndices } = computeBlockPlan(nextBlocks, streaming);

  /** @type {any[]} */
  const nextNodes = [];
  let hasWhaleCard = false;
  const anchorTrailing = prev?.trailingNode && prev.trailingNode.parentNode === container ? prev.trailingNode : null;

  for (let i = 0; i < nextBlocks.length; i += 1) {
    const node = reconcileBlockAt(container, prev, i, nextBlocks[i], nextSigs[i], anchorTrailing, {
      rowId,
      streaming,
      fenceIndex: nextFenceIndices[i],
    });
    if (node.classList?.contains('whale-ui-card')) hasWhaleCard = true;
    nextNodes.push(node);
  }

  if (prev && prev.nodes.length > nextBlocks.length) {
    for (let i = nextBlocks.length; i < prev.nodes.length; i += 1) {
      const stale = prev.nodes[i];
      if (stale.parentNode === container) container.removeChild(stale);
    }
  }

  syncTrailingNode(container, prev?.trailingNode || null, trailingNode);
  markdownPatchState.set(container, {
    blocks: nextBlocks,
    sigs: nextSigs,
    nodes: nextNodes,
    trailingNode: trailingNode || null,
  });
  return { hasWhaleCard };
}

/**
 * @param {string} text
 * @param {{ rowId?: string, streaming?: boolean, historical?: boolean }} [options]
 */
function buildMarkdownNodes(text, { rowId = '', streaming = false, historical = false } = {}) {
  const out = [];
  let fenceIndex = 0;
  for (const block of parseMarkdown(text)) {
    const isUi = block.kind === 'code' && Boolean(block.uiFence || isUiFenceLang(block.lang));
    // A history preview must never mount, move or patch a live session card.
    if (historical && isUi) {
      out.push(document.createTextNode('交互卡片'));
      continue;
    }
    out.push(buildMarkdownBlockNode(block, { rowId, streaming, fenceIndex: isUi ? fenceIndex++ : 0 }));
  }
  return out;
}

export function renderMarkdownInto(node, text, options = {}) {
  node.append(...buildMarkdownNodes(text, options));
}
