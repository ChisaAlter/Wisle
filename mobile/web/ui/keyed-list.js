// Keyed DOM reuse for long, frequently repainted lists (the conversation log).
// A row keeps its node while its content signature is unchanged, so a live
// tick rebuilds only the rows that changed; expanded disclosures, loaded
// images and text selection inside untouched rows survive the repaint.

function fnv1a(str) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < str.length; i += 1) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

function textSig(value) {
  if (typeof value !== 'string' || !value) return '';
  if (value.length <= 64) return value;
  return `${value.length}:${fnv1a(value)}:${value.slice(-16)}`;
}

function imageSig(image) {
  if (!image || typeof image !== 'object') return '';
  const data = typeof image.data === 'string'
    ? (image.data.length > 64 ? `#${image.data.length}:${image.data.slice(-16)}` : image.data)
    : '';
  return `${image.mediaType || ''}|${image.attachmentId || ''}|${data}`;
}

function toolResultSig(result) {
  if (!result || typeof result !== 'object') return 'P';
  const content = Array.isArray(result.content) ? result.content : [];
  let contentSig = String(content.length);
  for (let i = 0; i < content.length; i += 1) {
    const block = content[i];
    if (block && typeof block === 'object') {
      contentSig += `:${block.type || ''}:${textSig(block.text || '')}`;
    }
  }
  const errSig = result.error ? `${result.error.code || ''}:${textSig(result.error.message || '')}` : '';
  const uiSig = result.meta?.whaleUi ? textSig(result.meta.whaleUi.program || '') : '';
  return `${result.isError ? 'E' : 'O'}|${contentSig}|${errSig}|${uiSig}`;
}

function whaleUiSig(ui) {
  if (!ui || typeof ui !== 'object') return '';
  return `${ui.language || ''}|${ui.streaming ? 1 : 0}|${ui.title || ''}|${textSig(ui.program || '')}`;
}

/** Lightweight structural content signature (no JSON.stringify). */
function rowSignature(row) {
  if (row == null) return String(row);
  if (typeof row !== 'object') return `${typeof row}:${String(row)}`;
  let sig = `${row.role || ''}\u001f${row.id ?? ''}\u001f${row.running ? 1 : 0}\u001f${row.status || ''}\u001f${row.card || ''}\u001f${row.title || ''}\u001f${row.code || ''}\u001f${textSig(row.text)}`;
  if (Array.isArray(row.images) && row.images.length) {
    sig += `\u001eI:${row.images.map(imageSig).join(',')}`;
  }
  if (row.call && typeof row.call === 'object') {
    const c = row.call;
    sig += `\u001eC:${c.callId || ''}|${c.name || ''}|${c.interrupted ? 1 : 0}|${textSig(c.argsRaw)}|${toolResultSig(c.result)}`;
  }
  if (row.detail && typeof row.detail === 'object') {
    const d = row.detail;
    sig += `\u001eD:${d.bodyKind || ''}|${textSig(d.summary)}|${textSig(d.body)}|${d.childSessionId || ''}`;
  }
  if (row.whaleUi) {
    sig += `\u001eW:${whaleUiSig(row.whaleUi)}`;
  }
  if (Array.isArray(row.rows)) {
    sig += `\u001eR:${row.toolCalls || 0}:${row.subagents || 0}:${row.messages || 0}:`;
    for (let i = 0; i < row.rows.length; i += 1) {
      sig += `${i > 0 ? '\u001d' : ''}${rowSignature(row.rows[i])}`;
    }
  }
  if (Array.isArray(row.items)) {
    sig += `\u001eT:${row.items.map((item) => `${item?.completed ? 1 : 0}:${textSig(item?.text)}`).join(',')}`;
  }
  if (Array.isArray(row.files)) {
    sig += `\u001eF:${row.files.map((file) => `${file?.path || ''}:${file?.additions ?? ''}:${file?.deletions ?? ''}`).join(',')}`;
  }
  return sig;
}

function createKeyedList() {
  let cache = new Map();
  return {
    /**
     * @template T
     * @param {T[]} items
     * @param {{ key: (item: T) => string, signature?: (item: T) => string, build: (item: T) => Node, patch?: (node: Node, item: T) => Node | void }} options
     * @returns {Node[]}
     */
    nodes(items, { key, signature = rowSignature, build, patch }) {
      const next = new Map();
      const out = [];
      for (const item of items) {
        let id = String(key(item));
        // Duplicate ids must not share one node.
        while (next.has(id)) id = `${id}\u0000`;
        const sig = signature(item);
        const hit = cache.get(id);
        let node;
        if (hit && hit.sig === sig) {
          node = hit.node;
        } else if (hit && typeof patch === 'function') {
          node = patch(hit.node, item) || hit.node;
        } else {
          node = build(item);
        }
        next.set(id, { sig, node });
        out.push(node);
      }
      cache = next;
      return out;
    },
    reset() {
      cache = new Map();
    },
  };
}

/** Make `parent`'s children exactly `nodes`, removing stale nodes first so surviving nodes never move unnecessarily. */
function reconcileChildren(parent, nodes) {
  const nextSet = new Set(nodes);
  let scan = parent.firstChild;
  while (scan) {
    const next = scan.nextSibling;
    if (!nextSet.has(scan)) parent.removeChild(scan);
    scan = next;
  }
  let cursor = parent.firstChild;
  for (const node of nodes) {
    if (node === cursor) {
      cursor = cursor.nextSibling;
      continue;
    }
    parent.insertBefore(node, cursor);
  }
}

export { createKeyedList, reconcileChildren, rowSignature };
