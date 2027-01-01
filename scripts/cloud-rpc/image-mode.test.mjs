import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { IMAGE_TEST_USAGE, resolveLegacyImage } from './image-mode.mjs';

const TEST_IMAGE_PATH = fileURLToPath(new URL('./test-image.mjs', import.meta.url));

test('legacy image mode resolves from --legacy-image flag or WISLE_RPC_LEGACY_IMAGE env', () => {
  assert.equal(resolveLegacyImage([], {}), false);
  assert.equal(resolveLegacyImage([], { WISLE_RPC_LEGACY_IMAGE: '0' }), false);
  assert.equal(resolveLegacyImage([], { WISLE_RPC_LEGACY_IMAGE: '' }), false);
  assert.equal(resolveLegacyImage([], { WISLE_RPC_LEGACY_IMAGE: 'yes' }), false);
  assert.equal(resolveLegacyImage(['--legacy-image'], {}), true);
  assert.equal(resolveLegacyImage([], { WISLE_RPC_LEGACY_IMAGE: '1' }), true);
  assert.equal(resolveLegacyImage([], { WISLE_RPC_LEGACY_IMAGE: 'true' }), true);
  assert.equal(resolveLegacyImage(['--legacy-image'], { WISLE_RPC_LEGACY_IMAGE: '0' }), true);
});

test('test-image.mjs --help documents manifest vs legacy modes and npm -- pitfall without touching Docker', () => {
  const res = spawnSync(process.execPath, [TEST_IMAGE_PATH, '--help'], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout.trim(), IMAGE_TEST_USAGE.trim());
  assert.match(res.stdout, /rpc-manifest\.json/);
  assert.match(res.stdout, /--legacy-image/);
  assert.match(res.stdout, /WISLE_RPC_LEGACY_IMAGE=1 npm run test:cloud-image/);
  assert.match(res.stdout, /npm run test:cloud-image -- --legacy-image/);
});
