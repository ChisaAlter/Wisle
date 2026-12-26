/** Build the Wisle Launcher React + Base UI + Shadcn + Kubai Icons bundle. */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = path.join(root, 'src/launcher-ui');
const output = path.join(root, 'src/renderer/launcher-ui');

/**
 * @param {string} file
 * @param {string} content
 */
function writeChanged(file, content) {
  if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === content) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

/**
 * @param {string} directory
 * @returns {string}
 */
function inputDigest(directory) {
  const hash = crypto.createHash('sha256');
  /** @param {string} folder */
  const walk = (folder) => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === 'node_modules' || entry.name === '__tests__' || entry.name.startsWith('.')) continue;
      const file = path.join(folder, entry.name);
      if (entry.isDirectory()) walk(file);
      else {
        hash.update(path.relative(directory, file));
        hash.update(fs.readFileSync(file));
      }
    }
  };
  walk(directory);
  hash.update(fs.readFileSync(fileURLToPath(import.meta.url)));
  return hash.digest('hex');
}

function pnpmBinary() {
  const candidates = [
    path.join(root, 'node_modules/pnpm/bin/pnpm.mjs'),
    path.join(root, 'vendor/deepseek-harness/node_modules/pnpm/bin/pnpm.mjs'),
  ];
  return candidates.find((candidate) => fs.existsSync(candidate)) || '';
}

function needsInstall() {
  const manifest = JSON.parse(fs.readFileSync(path.join(source, 'package.json'), 'utf8'));
  const allDeps = { ...(manifest.dependencies || {}), ...(manifest.devDependencies || {}) };
  for (const name of Object.keys(allDeps)) {
    const pkgFile = path.join(source, 'node_modules', name, 'package.json');
    if (!fs.existsSync(pkgFile)) return true;
  }
  return false;
}

function ensureDependencies() {
  if (!needsInstall()) return false;
  const pnpm = pnpmBinary();
  if (!pnpm) {
    throw new Error('Launcher UI dependencies are missing. Install root pnpm first.');
  }
  const lockfile = path.join(source, 'pnpm-lock.yaml');
  const args = ['install', '--dir', source, '--ignore-workspace'];
  if (fs.existsSync(lockfile)) {
    args.push('--frozen-lockfile');
  }
  args.push('--ignore-scripts');
  const result = spawnSync(process.execPath, [pnpm, ...args], {
    cwd: root,
    stdio: 'inherit',
    env: { ...process.env, CI: 'true' },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error('Launcher UI dependency installation failed.');
  }
  return true;
}

export async function prepareLauncherUi({ force = false } = {}) {
  const installed = ensureDependencies();
  const digest = inputDigest(source);
  const stamp = path.join(output, 'build.json');
  const products = ['launcher-app.js', 'launcher-app.css'];
  if (!force && !installed && fs.existsSync(stamp)) {
    try {
      const record = JSON.parse(fs.readFileSync(stamp, 'utf8'));
      if (record.digest === digest && products.every((file) => fs.existsSync(path.join(output, file)))) {
        return;
      }
    } catch {
      // Rebuild when build stamp is unreadable or corrupt.
    }
  }
  const viteBin = path.join(source, 'node_modules/vite/bin/vite.js');
  const result = spawnSync(process.execPath, [viteBin, 'build'], {
    cwd: source,
    stdio: 'inherit',
    env: { ...process.env, NODE_ENV: 'production' },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error('Launcher UI Vite build failed.');
  }
  for (const file of products) {
    if (!fs.existsSync(path.join(output, file))) {
      throw new Error(`Launcher UI build did not emit ${file}`);
    }
  }
  writeChanged(stamp, JSON.stringify({ format: 'launcher-ui-build', version: 1, digest, products }, null, 2) + '\n');
  console.log('[launcher-ui] prepared launcher React + Base UI + Kubai Icons bundle');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await prepareLauncherUi({ force: process.argv.includes('--force') });
}
