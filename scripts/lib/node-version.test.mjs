import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { assertNodeVersion } from './node-version.mjs';

test('assertNodeVersion accepts matching ^ and >= ranges with || unions', () => {
  const req = '^24.22.3 || >=26.13.1';
  assert.equal(assertNodeVersion('24.22.3', req), req);
  assert.equal(assertNodeVersion('v24.25.0', req), req);
  assert.equal(assertNodeVersion('26.13.1', req), req);
  assert.equal(assertNodeVersion('27.0.0-rc.1', req), req);
  assert.equal(assertNodeVersion('0.2.5', '^0.2.3'), '^0.2.3');
  assert.equal(assertNodeVersion('0.0.4', '^0.0.4'), '^0.0.4');
});

test('assertNodeVersion rejects out-of-range and malformed versions or ranges', () => {
  const req = '^24.22.3 || >=26.13.1';
  assert.throws(() => assertNodeVersion('24.22.2', req), /不满足 engines 要求/);
  assert.throws(() => assertNodeVersion('25.0.0', req), /不满足 engines 要求/);
  assert.throws(() => assertNodeVersion('26.13.0', req), /不满足 engines 要求/);
  assert.throws(() => assertNodeVersion('0.3.0', '^0.2.3'), /不满足 engines 要求/);
  assert.throws(() => assertNodeVersion('0.0.5', '^0.0.4'), /不满足 engines 要求/);
  assert.throws(() => assertNodeVersion('not-a-version', req), /无法解析当前 Node 版本/);
  assert.throws(() => assertNodeVersion('24.22.3', ''), /无法解析 package\.json 中 engines\.node/);
  assert.throws(() => assertNodeVersion('24.22.3', '~24.22.3'), /无法解析 package\.json 中 engines\.node/);
});

test('repository .nvmrc satisfies package.json engines.node', () => {
  const nvmrc = readFileSync(new URL('../../.nvmrc', import.meta.url), 'utf8').trim();
  const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  assert.equal(assertNodeVersion(nvmrc, pkg.engines.node), pkg.engines.node);
});
