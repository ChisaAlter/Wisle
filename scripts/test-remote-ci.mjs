#!/usr/bin/env node
/**
 * Targeted offline Vitest gate for vendored `vendor/chisacode-remote/`.
 * Runs the 12 core WebRTC/E2EE/relay suites plus the 7 DESKTOP-FORK.md delta
 * suites with `--maxWorkers 2` (and `fileParallelism: false` from
 * `packages/server/vitest.config.ts`) to avoid port collisions on Windows CI.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const remoteRoot = path.join(root, 'vendor', 'chisacode-remote');
const vitestBin = path.join(remoteRoot, 'node_modules', 'vitest', 'vitest.mjs');

/** @type {readonly { pkg: string, files: readonly string[] }[]} */
export const REMOTE_CI_SUITES = [
  {
    pkg: 'packages/server',
    files: [
      // Core WebRTC, E2EE, and relay suites
      'src/server/webrtc-client-host-e2e.test.ts',
      'src/server/webrtc-upgrade.integration.test.ts',
      'src/server/webrtc-host.test.ts',
      'src/server/relay-transport.test.ts',
      'src/server/lan-e2ee-transport.test.ts',
      'src/server/websocket-server.relay-reconnect.test.ts',
      'src/server/config-relay.test.ts',
      'src/server/pairing-offer.test.ts',
      // DESKTOP-FORK.md delta suites
      'src/server/relay-pairing-link-store.test.ts',
      'src/server/relay-device-credential-store.test.ts',
      'src/server/relay-device-auth.test.ts',
      'src/server/agent/providers/dsh-agent.test.ts',
    ],
  },
  {
    pkg: 'packages/client',
    files: [
      'src/daemon-client-adaptive-transport.test.ts',
      'src/relay-device-credentials.test.ts',
    ],
  },
  {
    pkg: 'packages/relay',
    files: [
      'src/encrypted-channel.test.ts',
      'src/encrypted-channel-webrtc.test.ts',
    ],
  },
  {
    pkg: 'packages/protocol',
    files: [
      'src/webrtc-signaling.test.ts',
      'src/relay-device-auth.test.ts',
    ],
  },
  {
    pkg: 'packages/cli',
    files: [
      'src/utils/client-id.test.ts',
    ],
  },
];

function main() {
  if (!fs.existsSync(vitestBin)) {
    console.error(`[test:remote:ci] vitest is missing at ${vitestBin}; run npm run prepare:dshd-remote first`);
    process.exit(1);
  }

  for (const group of REMOTE_CI_SUITES) {
    const pkgRoot = path.join(remoteRoot, group.pkg);
    for (const relFile of group.files) {
      const absFile = path.join(pkgRoot, relFile);
      if (!fs.existsSync(absFile)) {
        console.error(`[test:remote:ci] missing test file: ${path.relative(root, absFile)}`);
        process.exit(1);
      }
    }
    console.log(`[test:remote:ci] running ${group.pkg} (${group.files.length} suites)`);
    const result = spawnSync(
      process.execPath,
      [vitestBin, 'run', '--root', pkgRoot, '--maxWorkers', '2', ...group.files],
      {
        cwd: remoteRoot,
        stdio: 'inherit',
        shell: false,
      },
    );
    if (result.error) {
      console.error(`[test:remote:ci] failed to spawn vitest for ${group.pkg}:`, result.error);
      process.exit(1);
    }
    if (result.status !== 0) {
      process.exit(result.status ?? 1);
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
