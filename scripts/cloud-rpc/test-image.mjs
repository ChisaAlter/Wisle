import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { build } from 'esbuild';
import { join } from 'node:path';
import { IMAGE_TEST_USAGE, resolveLegacyImage } from './image-mode.mjs';

if (process.argv.includes('--help') || process.argv.includes('-h')) {
  console.log(IMAGE_TEST_USAGE);
  process.exit(0);
}

const legacyImage = resolveLegacyImage(process.argv.slice(2), process.env);
const { outputFiles } = await build({
  entryPoints: [join(import.meta.dirname, 'runtime-probe.mjs')],
  platform: 'node', bundle: true, format: 'cjs', write: false,
});
const input = outputFiles[0].contents;
if (process.argv.includes('--local-runner')) {
  execFileSync(process.execPath, ['-'], { input, timeout: 105000, stdio: ['pipe', 'inherit', 'inherit'] });
} else {
  const image = process.env.WISLE_SANDBOX_IMAGE;
  if (!image || !/^(?:[a-z0-9./:_-]+@)?sha256:[a-f0-9]{64}$/.test(image)) {
    throw new Error('WISLE_SANDBOX_IMAGE must be a pinned registry digest or a local image ID');
  }
  /** @param {string[]} args */
  const docker = (...args) => execFileSync(process.env.WISLE_DOCKER_BIN || 'docker', args, { encoding: 'utf8', timeout: 120000 }).trim();
  const id = docker('image', 'inspect', '--format', '{{.Id}}', image);
  console.log(JSON.stringify({ image, id, legacyImage }));
  const name = 'wisle-rpc-' + randomUUID();
  const container = docker('run', '--detach', '--network', 'none', '--name', name,
    '--cap-drop=ALL', '--security-opt=no-new-privileges', '--pids-limit=256', '--memory=2g',
    '-e', 'WISLE_SPACE_ID=' + name, '-e', 'WISLE_SANDBOX_INTERNAL_TOKEN=' + randomUUID(),
    '-e', 'DEEPSEEK_API_KEY=loopback-only', '-e', 'DEEPSEEK_BASE_URL=http://127.0.0.1:1',
    '-e', 'WISLE_SANDBOX_STUB=0', '-e', 'WISLE_HARNESS_ENTRY=', id);
  try {
    execFileSync(process.env.WISLE_DOCKER_BIN || 'docker', ['exec', '-i', '-e', 'WISLE_RPC_IMAGE_TEST=1',
      '-e', 'WISLE_RPC_LEGACY_IMAGE=' + (legacyImage ? '1' : '0'),
      container, 'node', '-'], { input, timeout: 105000, stdio: ['pipe', 'inherit', 'inherit'] });
  } finally { docker('rm', '--force', '--volumes', container); }
}
