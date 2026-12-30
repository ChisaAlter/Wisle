import { createUniqueDir } from '../../src/shared/fs-safe.js';
// Runs the actual desktop renderer, control plane, IPC, HTTP and stream gateway.
// A fresh disposable runner is launched for each space, with no user credentials.
import { execFileSync } from 'node:child_process';
import { writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

const root = resolve(import.meta.dirname, '../..');
const cloud = resolve(process.env.WISLE_CLOUD_ROOT || join(root, '../Wisle-Cloud'));
const temp = createUniqueDir(tmpdir(), 'wisle-rpc-ui-');
const label = 'wisle.rpc=' + randomUUID();
/** @type {NodeJS.ProcessEnv} */
const env = { ...process.env, WISLE_REQUIRE_CLOUD_E2E: '1', WISLE_CLOUD_DIST_SERVER: join(cloud, 'dist/server.js') };
delete env.WISLE_CLOUD_TEST_SANDBOX_ENTRY;
const image = process.argv.includes('--image');
const native = process.argv.includes('--native');
/** @param {string[]} args */
const docker = (...args) => execFileSync(process.env.WISLE_DOCKER_BIN || 'docker', args, { encoding: 'utf8', timeout: 60000 }).trim();
try {
  if (image || native) {
    const script = join(temp, 'runner.mjs');
    /** @type {Record<string,string>} */
    const config = { label };
    if (image) {
      const ref = env.WISLE_SANDBOX_IMAGE;
      if (!ref || !/^(?:[a-z0-9./:_-]+@)?sha256:[a-f0-9]{64}$/.test(ref)) throw new Error('Expected immutable image');
      config.docker = env.WISLE_DOCKER_BIN || 'docker';
      config.image = docker('image', 'inspect', '--format', '{{.Id}}', ref);
      console.log(JSON.stringify({ image: ref, id: config.image }));
    } else {
      if (!env.WISLE_NATIVE_HARNESS_ROOT) throw new Error('Missing native Harness root');
      config.root = resolve(env.WISLE_NATIVE_HARNESS_ROOT);
      config.vendor = join(cloud, 'docker/vendor');
    }
    const source = readFileSync(new URL('./runner-template.mjs', import.meta.url), 'utf8');
    writeFileSync(script, source);
    writeFileSync(join(temp, 'runner.json'), JSON.stringify(config));
    env.WISLE_CLOUD_TEST_SANDBOX_ENTRY = script;
  }
  execFileSync(process.execPath, [
    '--test', '--test-force-exit', '--test-name-pattern=new conversation in a cloud project',
    'src/main/cloud-v2/desktop-switch-e2e.test.js',
  ], { cwd: root, env, stdio: 'inherit', timeout: 390000 });
} finally {
  rmSync(temp, { recursive: true, force: true });
  if (image) {
    const ids = docker('ps', '-aq', '--filter', 'label=' + label);
    if (ids) docker('rm', '--force', '--volumes', ...ids.split(/\s+/));
  }
}
