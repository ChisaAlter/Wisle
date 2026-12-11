import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Linter } from 'eslint';
import { noCircularDeps } from './no-circular-deps.mjs';

function withTempWorkspace(files, run) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wisle-circular-rule-'));
  try {
    for (const [relPath, content] of Object.entries(files)) {
      const fullPath = path.join(root, relPath);
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      fs.writeFileSync(fullPath, content, 'utf8');
    }
    return run(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function lintFile(cwd, relPath, ruleOptions = { rootDir: 'src/main' }) {
  const absPath = path.join(cwd, relPath);
  const code = fs.readFileSync(absPath, 'utf8');
  const linter = new Linter({ cwd });
  return linter.verify(code, [{
    files: ['**/*.js'],
    plugins: { whaleisle: { rules: { 'no-circular-deps': noCircularDeps } } },
    languageOptions: { ecmaVersion: 'latest', sourceType: 'commonjs' },
    rules: { 'whaleisle/no-circular-deps': ['error', ruleOptions] },
  }], absPath);
}

describe('whaleisle/no-circular-deps', () => {
  it('allows an acyclic module graph', () => {
    withTempWorkspace({
      'src/main/leaf.js': 'module.exports = { value: 1 };\n',
      'src/main/mid.js': "const leaf = require('./leaf');\nmodule.exports = { leaf };\n",
      'src/main/top.js': "const mid = require('./mid');\nconst leaf = require('./leaf');\nmodule.exports = { mid, leaf };\n",
    }, (cwd) => {
      assert.deepEqual(lintFile(cwd, 'src/main/leaf.js'), []);
      assert.deepEqual(lintFile(cwd, 'src/main/mid.js'), []);
      assert.deepEqual(lintFile(cwd, 'src/main/top.js'), []);
    });
  });

  it('reports direct 2-module cycles', () => {
    withTempWorkspace({
      'src/main/a.js': "const b = require('./b');\nmodule.exports = { b };\n",
      'src/main/b.js': "const a = require('./a');\nmodule.exports = { a };\n",
    }, (cwd) => {
      const messages = lintFile(cwd, 'src/main/a.js');
      assert.equal(messages.length, 1);
      assert.equal(messages[0].ruleId, 'whaleisle/no-circular-deps');
      assert.match(messages[0].message, /src\/main\/a\.js -> src\/main\/b\.js -> src\/main\/a\.js/);
    });
  });

  it('reports indirect 3-module cycles including inline lazy require()', () => {
    withTempWorkspace({
      'src/main/a.js': "const b = require('./b');\nmodule.exports = { b };\n",
      'src/main/b.js': "const c = require('./c');\nmodule.exports = { c };\n",
      'src/main/c.js': "function lazy() { return require('./a'); }\nmodule.exports = { lazy };\n",
    }, (cwd) => {
      const messages = lintFile(cwd, 'src/main/a.js');
      assert.equal(messages.length, 1);
      assert.match(messages[0].message, /src\/main\/a\.js -> src\/main\/b\.js -> src\/main\/c\.js -> src\/main\/a\.js/);
    });
  });

  it('ignores commented-out require() calls', () => {
    withTempWorkspace({
      'src/main/a.js': "const b = require('./b');\nmodule.exports = { b };\n",
      'src/main/b.js': "// const a = require('./a');\nmodule.exports = {};\n",
    }, (cwd) => {
      assert.deepEqual(lintFile(cwd, 'src/main/a.js'), []);
    });
  });

  it('respects explicitly allowlisted cycles', () => {
    withTempWorkspace({
      'src/main/a.js': "const b = require('./b');\nmodule.exports = { b };\n",
      'src/main/b.js': "const a = require('./a');\nmodule.exports = { a };\n",
    }, (cwd) => {
      const messages = lintFile(cwd, 'src/main/a.js', {
        rootDir: 'src/main',
        allowCycles: [['src/main/a.js', 'src/main/b.js']],
      });
      assert.deepEqual(messages, []);
    });
  });
});
