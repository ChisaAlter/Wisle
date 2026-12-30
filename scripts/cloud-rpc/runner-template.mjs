// The test harness writes only non-secret configuration to this module.
// The cloud fixture injects its ephemeral per-space token at spawn time.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
const config = JSON.parse(readFileSync(new URL('runner.json', import.meta.url), 'utf8'));
if (!process.env.PORT) throw new Error('Missing runner port');
Object.assign(process.env, {
  DEEPSEEK_API_KEY: 'loopback-only', DEEPSEEK_BASE_URL: 'http://127.0.0.1:1', NODE_ENV: 'production',
});
if (config.image) {
  const runner = spawn(config.docker, [
    'run', '--rm', '--pull=never', '--label', config.label,
    '--cap-drop=ALL', '--security-opt=no-new-privileges', '--pids-limit=256', '--memory=2g',
    '--publish', '127.0.0.1:' + process.env.PORT + ':8788',
    '-e', 'WISLE_SPACE_ID', '-e', 'WISLE_SANDBOX_INTERNAL_TOKEN',
    '-e', 'WISLE_SANDBOX_STUB=0', '-e', 'WISLE_HARNESS_ENTRY=',
    '-e', 'DEEPSEEK_API_KEY', '-e', 'DEEPSEEK_BASE_URL', config.image,
  ], { stdio: 'inherit' });
  process.on('SIGTERM', () => runner.kill('SIGTERM'));
  process.on('SIGINT', () => runner.kill('SIGINT'));
  runner.on('exit', code => { process.exitCode = code ?? 1; });
} else {
  process.env.DSH_HARNESS_ROOT = config.root;
  process.env.WISLE_VENDOR_DIR = config.vendor;
  const cli = join(config.root, 'node_modules/@deepseek-ai/dsh/lib/bin.js');
  if (!process.execve) throw new Error('Native tests require execve');
  process.execve(process.execPath, [process.execPath, cli, 'web', '--patch', join(config.root, 'patch.yml'),
    '--host', '127.0.0.1', '--port', process.env.PORT, '--no-open',
    '--trusted-host', '127.0.0.1', '--trusted-host', 'localhost'], process.env);
}
