// app/markdown.js — split from app.js (#442).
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

/** Fenced code: language caption + copy, horizontally scrolling body. */
function markdownCodeNode(block) {
  const wrap = document.createElement('div');
  wrap.className = 'md-code-block';
  wrap._codeText = block.text;
  const head = document.createElement('div');
  head.className = 'md-code-head';
  const lang = document.createElement('span');
  lang.textContent = block.lang || '代码';
  const copy = document.createElement('button');
  copy.type = 'button';
  copy.className = 'md-code-copy';
  copy.textContent = '复制';
  copy.setAttribute('aria-label', `复制${block.lang ? ` ${block.lang} ` : ''}代码`);
  copy.addEventListener('click', () => { void copyText(wrap._codeText, { done: '代码已复制' }); });
  head.append(lang, copy);
  const pre = document.createElement('pre');
  pre.className = 'md-code';
  const code = document.createElement('code');
  code.textContent = block.text;
  pre.append(code);
  wrap._codeEl = code;
  wrap._langEl = lang;
  wrap._copyBtn = copy;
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

export function reconcileWithPinnedChildren(parent, nextNodes) {
  const nextSet = new Set(nextNodes);
  for (const child of Array.from(parent.childNodes)) {
    if (!nextSet.has(child)) parent.removeChild(child);
  }
  let cursor = parent.firstChild;
  for (const node of nextNodes) {
    if (node === cursor) {
      cursor = cursor.nextSibling;
    } else {
      parent.insertBefore(node, cursor);
    }
  }
}

function spansSignature(spans) {
  if (!Array.isArray(spans) || !spans.length) return '';
  let out = '';
  for (let i = 0; i < spans.length; i += 1) {
    const s = spans[i];
    out += `${i > 0 ? '\u001f' : ''}${s.kind}:${s.text}${s.href ? `:${s.href}` : ''}`;
  }
  return out;
}

function blockSignature(block, { streaming = false, fenceIndex = -1 } = {}) {
  if (block.kind === 'code') {
    const ui = Boolean(block.uiFence || isUiFenceLang(block.lang));
    const isStreaming = Boolean(block.streaming || streaming);
    return `code|${block.lang || ''}|${ui ? `ui:${fenceIndex}:${isStreaming ? 1 : 0}` : 'txt'}|${block.text || ''}`;
  }
  if (block.kind === 'heading') return `h${block.level}|${spansSignature(block.spans)}`;
  if (block.kind === 'rule') return 'rule';
  if (block.kind === 'quote') return `quote|${spansSignature(block.spans)}`;
  if (block.kind === 'list') {
    let items = '';
    for (let i = 0; i < block.items.length; i += 1) {
      const m = block.meta?.[i] || {};
      items += `${i > 0 ? '\u001e' : ''}${m.depth || 0}:${m.ordered ? 1 : 0}:${m.checked}:${spansSignature(block.items[i])}`;
    }
    return `list|${block.ordered ? 1 : 0}|${block.start || 1}|${items}`;
  }
  if (block.kind === 'table') {
    const head = block.header.map(spansSignature).join('\u001f');
    const rows = block.rows.map((r) => r.map(spansSignature).join('\u001f')).join('\u001e');
    return `table|${(block.align || []).join(',')}|${head}|${rows}`;
  }
  return `p|${spansSignature(block.spans)}`;
}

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

function patchBlockNodeInPlace(node, prevBlock, nextBlock, { rowId = '', streaming = false, fenceIndex = 0 } = {}) {
  if (!prevBlock || prevBlock.kind !== nextBlock.kind) return null;
  if (nextBlock.kind === 'paragraph' && node.tagName === 'P') {
    const spans = nextBlock.spans || [];
    if (spans.length === 1 && spans[0].kind === 'text' && node.childNodes.length === 1 && node.firstChild.nodeType === 3) {
      node.firstChild.nodeValue = spans[0].text;
    } else {
      node.replaceChildren(...markdownSpanNodes(spans));
    }
    return node;
  }
  if (nextBlock.kind === 'code') {
    const prevUi = Boolean(prevBlock.uiFence || isUiFenceLang(prevBlock.lang));
    const nextUi = Boolean(nextBlock.uiFence || isUiFenceLang(nextBlock.lang));
    if (prevUi && nextUi) {
      const key = `${rowId || 'md'}:fence:${fenceIndex}`;
      return markdownUiCardNode(nextBlock, { cardKey: key, streaming: Boolean(nextBlock.streaming || streaming) });
    }
    if (!prevUi && !nextUi && node._codeEl) {
      node._codeText = nextBlock.text;
      node._codeEl.textContent = nextBlock.text;
      if (node._langEl) node._langEl.textContent = nextBlock.lang || '代码';
      if (node._copyBtn) node._copyBtn.setAttribute('aria-label', `复制${nextBlock.lang ? ` ${nextBlock.lang} ` : ''}代码`);
      return node;
    }
  }
  return null;
}

const markdownPatchState = new WeakMap();

/**
 * Incrementally patch a markdown container in place. Stable completed blocks
 * above the active tail keep their exact DOM nodes; only the trailing changed
 * block is patched or appended, and pinned `.whale-ui-card` iframes are never
 * detached or reloaded.
 */
export function patchMarkdownContainer(container, text, { rowId = '', streaming = false, trailingNode = null } = {}) {
  const prev = markdownPatchState.get(container) || null;
  const nextBlocks = parseMarkdown(text);
  const nextSigs = [];
  const nextFenceIndices = [];
  let fenceIndex = 0;
  for (let i = 0; i < nextBlocks.length; i += 1) {
    const block = nextBlocks[i];
    const isUi = block.kind === 'code' && Boolean(block.uiFence || isUiFenceLang(block.lang));
    const fi = isUi ? fenceIndex++ : -1;
    nextFenceIndices.push(fi);
    nextSigs.push(blockSignature(block, { streaming, fenceIndex: fi }));
  }

  const nextNodes = [];
  let hasWhaleCard = false;
  const anchorTrailing = prev?.trailingNode && prev.trailingNode.parentNode === container ? prev.trailingNode : null;

  for (let i = 0; i < nextBlocks.length; i += 1) {
    const block = nextBlocks[i];
    const fi = nextFenceIndices[i];
    const prevNode = prev && i < prev.nodes.length && prev.nodes[i].parentNode === container ? prev.nodes[i] : null;
    let node = null;
    if (prevNode && prev.sigs[i] === nextSigs[i]) {
      node = prevNode;
    } else if (prevNode) {
      node = patchBlockNodeInPlace(prevNode, prev.blocks[i], block, { rowId, streaming, fenceIndex: fi });
      if (!node) {
        node = buildMarkdownBlockNode(block, { rowId, streaming, fenceIndex: fi });
        if (node !== prevNode) container.replaceChild(node, prevNode);
      } else if (node !== prevNode) {
        container.replaceChild(node, prevNode);
      }
    } else {
      node = buildMarkdownBlockNode(block, { rowId, streaming, fenceIndex: fi });
      if (node.parentNode !== container) {
        container.insertBefore(node, anchorTrailing);
      }
    }
    if (node.classList?.contains('whale-ui-card')) hasWhaleCard = true;
    nextNodes.push(node);
  }

  if (prev && prev.nodes.length > nextBlocks.length) {
    for (let i = nextBlocks.length; i < prev.nodes.length; i += 1) {
      const stale = prev.nodes[i];
      if (stale.parentNode === container) container.removeChild(stale);
    }
  }

  if (prev?.trailingNode && prev.trailingNode !== trailingNode && prev.trailingNode.parentNode === container) {
    container.removeChild(prev.trailingNode);
  }
  if (trailingNode) {
    if (trailingNode.parentNode !== container || container.lastChild !== trailingNode) {
      container.appendChild(trailingNode);
    }
  }

  markdownPatchState.set(container, {
    blocks: nextBlocks,
    sigs: nextSigs,
    nodes: nextNodes,
    trailingNode: trailingNode || null,
  });
  return { hasWhaleCard };
}

export function buildMarkdownNodes(text, { rowId = '', streaming = false } = {}) {
  const out = [];
  let fenceIndex = 0;
  for (const block of parseMarkdown(text)) {
    const isUi = block.kind === 'code' && Boolean(block.uiFence || isUiFenceLang(block.lang));
    out.push(buildMarkdownBlockNode(block, { rowId, streaming, fenceIndex: isUi ? fenceIndex++ : 0 }));
  }
  return out;
}

export function renderMarkdownInto(node, text, options = {}) {
  node.append(...buildMarkdownNodes(text, options));
}
