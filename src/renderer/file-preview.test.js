'use strict';

// The HTML preview iframe is a read-only surface: it keeps scripting (pages
// commonly need it to render) but must not gain form submission, modals,
// top-navigation or popup capabilities from a stray sandbox token.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  isMarkdownFile,
  detectCodeLanguage,
  tokenizeCodeLine,
  renderHighlightedCode,
  renderMarkdownDocument,
} = require('./file-preview.js');

function createFakeDocument() {
  function makeNode(tag, text) {
    return {
      tagName: tag,
      nodeType: tag === '#text' ? 3 : 1,
      className: '',
      textContent: text ?? '',
      attributes: {},
      children: [],
      setAttribute(name, value) { this.attributes[name] = String(value); },
      getAttribute(name) { return this.attributes[name] ?? null; },
      append(...nodes) {
        for (const n of nodes) this.children.push(n);
      },
    };
  }
  return {
    createElement: (tag) => makeNode(tag.toUpperCase()),
    createTextNode: (text) => makeNode('#text', String(text)),
  };
}

function collectNodes(node, predicate, out = []) {
  if (predicate(node)) out.push(node);
  for (const child of node.children || []) collectNodes(child, predicate, out);
  return out;
}

function textOf(node) {
  if (node.nodeType === 3) return node.textContent;
  if (node.children.length === 0) return node.textContent;
  return node.children.map(textOf).join('');
}

test('html preview iframe sandbox grants only allow-scripts', () => {
  const source = fs.readFileSync(path.join(__dirname, 'file-preview.js'), 'utf8');
  const match = source.match(/setAttribute\('sandbox', '([^']+)'\)/);
  assert.ok(match, 'html preview must sandbox its iframe');
  assert.equal(match[1], 'allow-scripts');
});

test('pdf preview iframe is sandboxed and theme syncs documentElement.style.colorScheme', () => {
  const source = fs.readFileSync(path.join(__dirname, 'file-preview.js'), 'utf8');
  assert.match(source, /else frame\.setAttribute\('sandbox', ''\)/);
  assert.match(source, /document\.documentElement\.style\.colorScheme = dark \? 'dark' : 'light'/);
});

test('text preview container is keyboard-focusable with region semantics and focus-visible outline', () => {
  const source = fs.readFileSync(path.join(__dirname, 'file-preview.js'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, 'file-preview.css'), 'utf8');
  assert.match(source, /wrap\.tabIndex = 0;/);
  assert.match(source, /wrap\.setAttribute\('role', 'region'\);/);
  assert.match(source, /wrap\.setAttribute\('aria-label',/);
  assert.match(css, /\.textWrap:focus-visible\s*\{[^}]*--dsw-alias-state-business-primary/s);
});

test('detectCodeLanguage and isMarkdownFile classify source code and markdown files', () => {
  assert.equal(isMarkdownFile('docs/architecture.md'), true);
  assert.equal(isMarkdownFile('README.MARKDOWN'), true);
  assert.equal(isMarkdownFile('src/main.ts'), false);
  assert.equal(detectCodeLanguage('src/main.ts'), 'ts');
  assert.equal(detectCodeLanguage('config.json'), 'json');
  assert.equal(detectCodeLanguage('script.py'), 'python');
  assert.equal(detectCodeLanguage('notes.txt'), null);
});

test('renderHighlightedCode emits syntax tokens and line numbers for source code', () => {
  const doc = createFakeDocument();
  const sample = "const port = 8080; // listen\nreturn 'ok';";
  const pre = renderHighlightedCode(doc, sample, 'js', { showLineNumbers: true });
  assert.equal(pre.getAttribute('data-lang'), 'js');
  const keywords = collectNodes(pre, n => n.className === 'tok-keyword').map(textOf);
  const numbers = collectNodes(pre, n => n.className === 'tok-number').map(textOf);
  const strings = collectNodes(pre, n => n.className === 'tok-string').map(textOf);
  const comments = collectNodes(pre, n => n.className === 'tok-comment').map(textOf);
  const lineNums = collectNodes(pre, n => n.className === 'lineNum').map(textOf);
  assert.deepEqual(keywords, ['const', 'return']);
  assert.deepEqual(numbers, ['8080']);
  assert.deepEqual(strings, ["'ok'"]);
  assert.deepEqual(comments, ['// listen']);
  assert.deepEqual(lineNums, ['1', '2']);
  assert.ok(tokenizeCodeLine('{"key": 42}', 'json').some(t => t.type === 'property' && t.value === '"key"'));
});

test('renderMarkdownDocument renders headings, GFM tables, lists, and syntax-highlighted fenced code blocks safely', () => {
  const doc = createFakeDocument();
  const md = [
    '# Service Topology',
    '',
    'Traffic enters via `API Gateway` with **strict** auth.',
    '',
    '| Service | Port |',
    '| --- | --- |',
    '| Gateway | 8080 |',
    '| Preview | 8081 |',
    '',
    '```js',
    'const target = "preview-engine:8080";',
    '```',
  ].join('\n');
  const article = renderMarkdownDocument(doc, md);
  const h1 = collectNodes(article, n => n.tagName === 'H1');
  const tables = collectNodes(article, n => n.tagName === 'TABLE');
  const ths = collectNodes(article, n => n.tagName === 'TH').map(textOf);
  const tds = collectNodes(article, n => n.tagName === 'TD').map(textOf);
  const inlineCodes = collectNodes(article, n => n.className === 'mdInlineCode').map(textOf);
  const keywords = collectNodes(article, n => n.className === 'tok-keyword').map(textOf);
  assert.equal(h1.length, 1);
  assert.equal(textOf(h1[0]), 'Service Topology');
  assert.equal(tables.length, 1);
  assert.deepEqual(ths, ['Service', 'Port']);
  assert.deepEqual(tds, ['Gateway', '8080', 'Preview', '8081']);
  assert.deepEqual(inlineCodes, ['API Gateway']);
  assert.deepEqual(keywords, ['const']);
});

test('renderer preserves scroll position when Follow updates is off and wires Open in workbench', () => {
  const source = fs.readFileSync(path.join(__dirname, 'file-preview.js'), 'utf8');
  assert.match(source, /activeScrollEl\.scrollTop = prevScrollTop/);
  assert.match(source, /activeScrollEl\.scrollLeft = prevScrollLeft/);
  assert.match(source, /filePreview\.openInWorkbench\(\)/);
  assert.match(source, /filePreview\.onUpdate/);
});
