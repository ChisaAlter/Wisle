// Keyed DOM reuse for long, frequently repainted lists (the conversation log).
// A row keeps its node while its content signature is unchanged, so a live
// tick rebuilds only the rows that changed; expanded disclosures, loaded
// images and text selection inside untouched rows survive the repaint.

/** @param {string} str */
function fnv1a(str) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < str.length; i += 1) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

/** @param {any} value */
function textSig(value) {
  if (typeof value !== 'string' || !value) return '';
  if (value.length <= 64) return value;
  return `${value.length}:${fnv1a(value)}:${value.slice(-16)}`;
}

/** @param {any} image */
function imageSig(image) {
  if (!image || typeof image !== 'object') return '';
  const data = typeof image.data === 'string'
    ? (image.data.length > 64 ? `#${image.data.length}:${image.data.slice(-16)}` : image.data)
    : '';
  return `${image.mediaType || ''}|${image.attachmentId || ''}|${data}`;
}

/** @param {any} result */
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
  const metaUi = result.meta?.whaleUi;
  const uiSig = metaUi ? whaleUiSig(metaUi) : '';
  return `${result.isError ? 'E' : 'O'}|${contentSig}|${errSig}|${uiSig}`;
}

/** @param {any} ui */
function whaleUiSig(ui) {
  if (!ui || typeof ui !== 'object') return '';
  if (ui.mode === 'state-patch') {
    const keys = ui.statePatch && typeof ui.statePatch === 'object' ? Object.keys(ui.statePatch).join(',') : '';
    return `state-patch|${ui.outcome}|${ui.result?.applied}|${ui.streaming ? 1 : 0}|${ui.callId || ''}|${ui.targetId || ''}|${textSig(keys)}`;
  }
  return `${ui.language || ''}|${ui.streaming ? 1 : 0}|${ui.title || ''}|${textSig(ui.program || '')}`;
}

/** @param {any} c */
function callSig(c) {
  if (!c || typeof c !== 'object') return '';
  return `\u001eC:${c.callId || ''}|${c.name || ''}|${c.interrupted ? 1 : 0}|${textSig(c.argsRaw)}|${toolResultSig(c.result)}`;
}

/** @param {any} d */
function detailSig(d) {
  if (!d || typeof d !== 'object') return '';
  return `\u001eD:${d.bodyKind || ''}|${textSig(d.summary)}|${textSig(d.body)}|${d.childSessionId || ''}`;
}

/** @param {any} row */
function childRowsSig(row) {
  if (!Array.isArray(row.rows)) return '';
  let out = `\u001eR:${row.toolCalls || 0}:${row.subagents || 0}:${row.messages || 0}:`;
  for (let i = 0; i < row.rows.length; i += 1) {
    out += `${i > 0 ? '\u001d' : ''}${rowSignature(row.rows[i])}`;
  }
  return out;
}

/** @param {any} row */
function collectionsSig(row) {
  let out = '';
  if (Array.isArray(row.images) && row.images.length) {
    out += `\u001eI:${row.images.map(imageSig).join(',')}`;
  }
  if (Array.isArray(row.items)) {
    out += `\u001eT:${row.items.map((/** @type {any} */ item) => `${item?.completed ? 1 : 0}:${textSig(item?.text)}`).join(',')}`;
  }
  if (Array.isArray(row.files)) {
    out += `\u001eF:${row.files.map((/** @type {any} */ file) => `${file?.path || ''}:${file?.additions ?? ''}:${file?.deletions ?? ''}`).join(',')}`;
  }
  return out;
}

/**
 * Lightweight structural content signature (no JSON.stringify).
 * @param {any} row
 * @returns {string}
 */
function rowSignature(row) {
  if (row == null) return String(row);
  if (typeof row !== 'object') return `${typeof row}:${String(row)}`;
  return `${row.role || ''}\u001f${row.id ?? ''}\u001f${row.running ? 1 : 0}\u001f${row.status || ''}\u001f${row.card || ''}\u001f${row.title || ''}\u001f${row.code || ''}\u001f${textSig(row.text)}`
    + collectionsSig(row)
    + callSig(row.call)
    + detailSig(row.detail)
    + (row.whaleUi ? `\u001eW:${whaleUiSig(row.whaleUi)}` : '')
    + childRowsSig(row);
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
