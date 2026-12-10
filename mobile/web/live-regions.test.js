import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { statusNode, errorNode } from './app/nodes.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

test('mobile/web/app/nodes.js statusNode and errorNode emit semantic live roles', () => {
  const prevDoc = globalThis.document;
  globalThis.document = {
    createElement(tag) {
      return {
        tagName: tag.toUpperCase(),
        className: '',
        textContent: '',
        attrs: new Map(),
        setAttribute(k, v) { this.attrs.set(k, String(v)); },
        getAttribute(k) { return this.attrs.get(k) ?? null; },
      };
    },
  };
  try {
    const st = statusNode('正在读取更改…');
    assert.equal(st.tagName, 'P');
    assert.equal(st.className, 'row-desc');
    assert.equal(st.getAttribute('role'), 'status');
    assert.equal(st.textContent, '正在读取更改…');

    const err = errorNode('读取失败：超时', 'cloud-error');
    assert.equal(err.tagName, 'P');
    assert.equal(err.className, 'cloud-error');
    assert.equal(err.getAttribute('role'), 'alert');
    assert.equal(err.textContent, '读取失败：超时');
  } finally {
    globalThis.document = prevDoc;
  }
});

test('mobile/web/index.html sets role="log" on #log, role="status" on #banner, and avoids wrapping #approval buttons in role="alert"', () => {
  const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
  assert.match(html, /<p class="banner hidden" id="banner" role="status"><\/p>/);
  assert.match(html, /<div class="log" id="log" role="log" aria-live="polite" aria-relevant="additions"><\/div>/);
  const approvalMatch = html.match(/<div class="approval hidden" id="approval"[^>]*>/);
  assert.ok(approvalMatch, '#approval container should exist');
  assert.doesNotMatch(approvalMatch[0], /role="alert"|aria-live=/);
});

test('mobile/web/app/work-panes.js and log.js wire semantic status/error helpers and assertive approval announcer', () => {
  const workPanes = fs.readFileSync(path.join(__dirname, 'app/work-panes.js'), 'utf8');
  assert.match(workPanes, /errorNode\(`读取失败：\$\{pane\.error\}`/);
  assert.match(workPanes, /statusNode\('正在读取更改…'\)/);
  assert.match(workPanes, /statusNode\('电脑端差异达到输出上限，内容不完整。'\)/);

  const logSrc = fs.readFileSync(path.join(__dirname, 'app/log.js'), 'utf8');
  assert.match(logSrc, /import \{ announce \} from '\.\.\/ui\/live-announcer\.js'/);
  assert.match(logSrc, /announce\(parts\.join\(' · '\), \{ politeness: 'assertive', dedupeKey: approvalKey \}\)/);
});
