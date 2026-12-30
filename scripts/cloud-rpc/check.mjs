import { createUniqueDir } from '../../src/shared/fs-safe.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { globSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { signature } from './rpc-signature.mjs';
import contract from './rpc-contract.json' with { type: 'json' };
import baseline from './desktop-api.json' with { type: 'json' };

const root = resolve(import.meta.dirname, '../..');
const harness = join(root, 'vendor/deepseek-harness');
const packages = join(harness, 'packages');
/** @param {string} file */
const json = file => JSON.parse(readFileSync(file, 'utf8'));
const build = json(join(root, 'package.json')).wisleHarnessBuild;
assert.ok(build.startsWith(json(join(harness, 'package.json')).version + '+wisle.'));
/** @param {string} dir */
const load = async dir => (await import(pathToFileURL(join(dir, 'lib/typert.remote-client.js')).href)).default.spec.methods;
/** @type {Record<string, Record<string, string>>} */
const desktop = {};
/** @type {Record<string, string[]>} */
const wire = contract.wire;
for (const file of globSync('*/*/lib/typert.remote-client.js', { cwd: packages })) {
  const key = file.split(/[\\/]/).slice(0, 2).join('/');
  if (key.startsWith('experimental/')) continue;
  const methods = await load(join(packages, key));
  desktop[key] = Object.fromEntries(Object.entries(methods).map(([name, method]) => [name, signature(method)]));
}
assert.deepEqual(desktop, baseline, 'RPC surface changed. Review the legacy client/server matrix before updating desktop-api.json.');
const min = Object.values(contract.required).flat();
for (const [method, { fallback }] of Object.entries(contract.optional)) {
  assert.ok(min.includes(fallback), method + ' needs a mandatory legacy fallback');
}
const all = Object.assign({}, ...Object.values(desktop));
for (const name of [...min, ...Object.keys(contract.optional)]) {
  assert.ok(wire[name]?.includes(all[name]), 'Unreviewed desktop RPC signature: ' + name);
}
if (process.argv.includes('--cloud')) {
  const plugin = resolve(process.env.WISLE_CLOUD_ROOT || join(root, '../Wisle-Cloud'), 'docker/wisle-sandbox-plugin');
  assert.deepEqual(json(join(plugin, 'rpc-contract.json')), contract, 'Cloud and desktop RPC policies differ');
  assert.equal(readFileSync(join(plugin, 'rpc-signature.mjs'), 'utf8'), readFileSync(new URL('rpc-signature.mjs', import.meta.url), 'utf8'));
}
if (process.argv.includes('--published')) {
  // Use the published controller declarations, not the locally patched packages
  // with matching semver. Never execute install scripts.
  for (const [controller, names] of Object.entries(contract.required)) {
    const dir = createUniqueDir(tmpdir(), 'wisle-rpc-');
    try {
      const pkg = '@deepseek-ai/dsh-api-' + controller + '-controller@0.3.0-rc.4';
      const [pack] = JSON.parse(execFileSync('npm', ['pack', pkg, '--ignore-scripts', '--json'], { cwd: dir, encoding: 'utf8' }));
      execFileSync('tar', ['-xzf', pack.filename, 'package/lib/typert.remote-client.js', 'package/package.json'], { cwd: dir });
      symlinkSync(join(packages, 'api', controller + '-controller/node_modules'), join(dir, 'package/node_modules'), 'junction');
      const legacy = await load(join(dir, 'package'));
      for (const method of names) {
        assert.ok(legacy[method] && wire[method].includes(signature(legacy[method])), 'Legacy RPC incompatible: ' + method);
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
}
console.log(build, Object.keys(all).length, 'desktop RPCs checked, contract revision', contract.revision);
