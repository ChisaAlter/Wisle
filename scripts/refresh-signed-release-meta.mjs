// Refresh release metadata after SignPath signs the Windows installer.
//
// After signing, Wisle-Setup-<version>.exe changes, so the electron-builder
// blockmap and latest.yml (sha512 + size) generated from the unsigned exe
// are stale. This script regenerates both from the signed exe:
//   1. app-builder blockmap --input <exe> --output <blockmap>
//   2. latest.yml: replace every sha512 value with the signed exe's sha512
//      and the size value with the signed exe's size (bytes).
//
// Usage:
//   node scripts/refresh-signed-release-meta.mjs <signed-exe> <blockmap> <latest.yml>
//
// All paths are relative to the repository root.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

const [exePath, blockmapPath, latestPath, checksumPath] = process.argv.slice(2);
if (!exePath || !blockmapPath || !latestPath) {
  console.error('Usage: node scripts/refresh-signed-release-meta.mjs <signed-exe> <blockmap> <latest.yml> [windows-build-checksum.json]');
  process.exit(1);
}
for (const p of [exePath, latestPath]) {
  if (!existsSync(p)) {
    console.error(`Missing file: ${p}`);
    process.exit(1);
  }
}

// 1. Regenerate the blockmap from the signed exe.
const appBuilder = join(
  'node_modules', 'app-builder-bin', 'win', 'x64', 'app-builder.exe',
);
if (!existsSync(appBuilder)) {
  console.error(`app-builder not found at ${appBuilder}; run npm ci first.`);
  process.exit(1);
}
const blockmap = spawnSync(appBuilder, ['blockmap', '--input', exePath, '--output', blockmapPath], { stdio: 'inherit' });
if (blockmap.status !== 0) {
  console.error('app-builder blockmap failed.');
  process.exit(blockmap.status ?? 1);
}

// 2. Recompute sha512 + size and patch latest.yml.
const exeBuffer = readFileSync(exePath);
const sha512 = createHash('sha512').update(exeBuffer).digest('base64');
const size = statSync(exePath).size;
let latest = readFileSync(latestPath, 'utf8');
const before = latest;
latest = latest.replace(/^(\s*sha512:\s*).+$/gm, `$1${sha512}`);
latest = latest.replace(/^(\s*size:\s*)\d+\s*$/gm, `$1${size}`);
if (latest === before) {
  console.error('latest.yml was not updated; unexpected format.');
  process.exit(1);
}
if (!/^sha512: /m.test(latest) && !/^\s+sha512: /m.test(latest)) {
  console.error('latest.yml has no sha512 field after patching.');
  process.exit(1);
}
writeFileSync(latestPath, latest);
if (checksumPath) {
  const sha256 = createHash('sha256').update(exeBuffer).digest('hex');
  writeFileSync(checksumPath, `${JSON.stringify({ file: basename(exePath), sha256 }, null, 2)}\n`);
}
console.log(`Refreshed ${blockmapPath} and ${latestPath} for signed ${exePath} (size ${size}, sha512 ${sha512.slice(0, 16)}...)`);
