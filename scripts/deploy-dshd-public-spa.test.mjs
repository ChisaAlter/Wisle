import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { atomicWriteFileSync, withOwnedTempDir } from '../src/shared/fs-safe.js';
import {
  packageMobileSpa,
  validateMobileWebSources,
} from './package-dshd-public-spa.mjs';
import {
  buildScpArgs,
  buildSshArgs,
  deployMobileSpa,
  parseDeployConfig,
  verifyDeployedHttp,
} from './deploy-dshd-public-spa.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const VALID_ENV = Object.freeze({
  DSHD_SSH_HOST: 'deploy.example.test',
  DSHD_SSH_PORT: '2222',
  DSHD_SSH_USER: 'dshd-deploy',
  DSHD_PUBLIC_BASE_URL: 'https://deploy.example.test/dshd/',
  DSHD_SSH_PRIVATE_KEY: '-----BEGIN OPENSSH PRIVATE KEY-----\nTEST-KEY\n-----END OPENSSH PRIVATE KEY-----\n',
  DSHD_SSH_KNOWN_HOSTS: '[deploy.example.test]:2222 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITESTKEY\n',
});

/**
 * Start a local HTTP server serving files from `<remoteRoot>/current` under `/dshd/`.
 * @param {string} remoteRoot
 * @param {() => number | null} [forceStatus]
 */
async function startStaticCurrentServer(remoteRoot, forceStatus = () => null) {
  const server = createServer((req, res) => {
    const forced = forceStatus();
    if (forced !== null) {
      res.writeHead(forced, { 'content-type': 'text/plain' });
      res.end(`forced status ${forced}`);
      return;
    }
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    if (!reqUrl.pathname.startsWith('/dshd/')) {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    const relPath = reqUrl.pathname.slice('/dshd/'.length) || 'index.html';
    const filePath = join(remoteRoot, 'current', ...relPath.split('/'));
    if (!existsSync(filePath)) {
      res.writeHead(404);
      res.end('missing');
      return;
    }
    const content = readFileSync(filePath);
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    res.end(content);
  });
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return {
    baseUrl: `http://127.0.0.1:${address.port}/dshd/`,
    close: () => new Promise((resolveClose) => server.close(resolveClose)),
  };
}

test('packageMobileSpa produces a deterministic stamped bundle with zero *.test.js and valid SHA256SUMS', async () => {
  await withOwnedTempDir('dshd-spa-pkg-test-', async (tmp) => {
    const outA = join(tmp, 'run-a');
    const outB = join(tmp, 'run-b');
    const stamp = '20261210T120000Z-abc1234';

    const resA = packageMobileSpa({ outputDir: outA, deployStamp: stamp, basePath: '/dshd/' });
    const resB = packageMobileSpa({ outputDir: outB, deployStamp: stamp, basePath: '/dshd/' });

    assert.equal(resA.archiveSha256, resB.archiveSha256, 'same stamp must yield bit-for-bit identical archive');
    assert.ok(resA.fileCount > 50, 'expected mobile/web bundle files');
    assert.ok(resA.stampedAssets.includes(`app.js?v=${stamp}`));
    assert.ok(resA.stampedAssets.includes(`app.css?v=${stamp}`));
    assert.ok(resA.stampedAssets.includes(`tokens.css?v=${stamp}`));
    assert.equal(
      Object.keys(resA.checksums).some((rel) => rel.endsWith('.test.js')),
      false,
      'bundle checksums must exclude *.test.js',
    );

    const indexHtml = readFileSync(join(resA.bundleDir, 'index.html'), 'utf8');
    assert.ok(indexHtml.includes('<base href="/dshd/">'));
    assert.ok(indexHtml.includes(`./app.js?v=${stamp}`));

    // Verify archive extracts cleanly with system tar and passes sha256sum -c on POSIX hosts.
    if (process.platform !== 'win32') {
      const extractDir = join(tmp, 'extract');
      mkdirSync(extractDir, { recursive: true });
      const tarRes = spawnSync('tar', ['-xzf', resA.archivePath, '-C', extractDir], { encoding: 'utf8' });
      assert.equal(tarRes.status, 0, `tar -xzf failed: ${tarRes.stderr}`);
      const shaRes = spawnSync('sh', ['-c', 'sha256sum -c SHA256SUMS'], { cwd: extractDir, encoding: 'utf8' });
      assert.equal(shaRes.status, 0, `sha256sum -c failed: ${shaRes.stderr}`);
    }
  });
});

test('validateMobileWebSources rejects stale fetchAgents or missing hostCall session.list', async () => {
  await withOwnedTempDir('dshd-spa-guard-test-', async (tmp) => {
    mkdirSync(join(tmp, 'host'), { recursive: true });
    mkdirSync(join(tmp, 'app'), { recursive: true });
    atomicWriteFileSync(join(tmp, 'index.html'), '<head></head>', { encoding: 'utf8' });
    atomicWriteFileSync(join(tmp, 'host', 'backend.js'), 'export const ok = 1;\n', { encoding: 'utf8' });
    atomicWriteFileSync(join(tmp, 'host', 'catalog.js'), 'export const ok = 1;\n', { encoding: 'utf8' });
    atomicWriteFileSync(join(tmp, 'app.js'), 'const legacy = fetchAgents;\n', { encoding: 'utf8' });
    atomicWriteFileSync(join(tmp, 'app', 'session.js'), "hostCall(client, 'session.list');\n", { encoding: 'utf8' });

    const files = [
      { local: join(tmp, 'index.html'), rel: 'index.html' },
      { local: join(tmp, 'host', 'backend.js'), rel: 'host/backend.js' },
      { local: join(tmp, 'host', 'catalog.js'), rel: 'host/catalog.js' },
      { local: join(tmp, 'app.js'), rel: 'app.js' },
      { local: join(tmp, 'app', 'session.js'), rel: 'app/session.js' },
    ];

    assert.throws(() => validateMobileWebSources(tmp, files), /fetchAgents/);

    atomicWriteFileSync(join(tmp, 'app.js'), 'export const clean = 1;\n', { encoding: 'utf8' });
    atomicWriteFileSync(join(tmp, 'app', 'session.js'), 'export const missing = 1;\n', { encoding: 'utf8' });
    assert.throws(() => validateMobileWebSources(tmp, files), /hostCall session\.list/);
  });
});

test('deploy-dshd-public-spa.mjs removes hardcoded VPS IP, root default, password auth, paramiko, and Nginx mutation', () => {
  const source = readFileSync(join(ROOT, 'scripts', 'deploy-dshd-public-spa.mjs'), 'utf8');
  assert.doesNotMatch(source, /125\.124\.85\.212/);
  assert.doesNotMatch(source, /\bparamiko\b/i);
  assert.doesNotMatch(source, /DSHD_SSH_PASS/);
  assert.doesNotMatch(source, /auth_password/);
  assert.doesNotMatch(source, /\/etc\/nginx\/sites-enabled/);
  assert.doesNotMatch(source, /systemctl\s+reload\s+nginx/);
});

test('parseDeployConfig requires explicit non-root SSH config, key, known_hosts, and public URL', () => {
  assert.throws(() => parseDeployConfig({}), /DSHD_SSH_HOST is required/);
  assert.throws(
    () => parseDeployConfig({ ...VALID_ENV, DSHD_SSH_USER: 'root' }),
    /non-root deploy user/,
  );
  assert.throws(
    () => parseDeployConfig({ ...VALID_ENV, DSHD_SSH_PRIVATE_KEY: '' }),
    /DSHD_SSH_PRIVATE_KEY/,
  );
  assert.throws(
    () => parseDeployConfig({ ...VALID_ENV, DSHD_SSH_KNOWN_HOSTS: '' }),
    /DSHD_SSH_KNOWN_HOSTS/,
  );
  assert.throws(
    () => parseDeployConfig({ ...VALID_ENV, DSHD_PUBLIC_BASE_URL: '' }),
    /DSHD_PUBLIC_BASE_URL is required/,
  );

  const cfg = parseDeployConfig(VALID_ENV);
  assert.equal(cfg.host, 'deploy.example.test');
  assert.equal(cfg.port, 2222);
  assert.equal(cfg.user, 'dshd-deploy');
  assert.equal(cfg.basePath, '/dshd/');
  assert.equal(cfg.keepReleases, 5);
});

test('OpenSSH CLI args enforce StrictHostKeyChecking=yes, BatchMode=yes, key-only auth, and UserKnownHostsFile', () => {
  const cfg = parseDeployConfig(VALID_ENV);
  const sshArgs = buildSshArgs(cfg, '/tmp/key', '/tmp/known_hosts', 'echo ok');
  const scpArgs = buildScpArgs(cfg, '/tmp/key', '/tmp/known_hosts', ['/tmp/a.tar.gz'], '/var/www/dshd-app/.staging');

  for (const args of [sshArgs, scpArgs]) {
    assert.ok(args.includes('StrictHostKeyChecking=yes'));
    assert.ok(args.includes('BatchMode=yes'));
    assert.ok(args.includes('PasswordAuthentication=no'));
    assert.ok(args.includes('KbdInteractiveAuthentication=no'));
    assert.ok(args.includes('IdentitiesOnly=yes'));
    assert.ok(args.includes('UserKnownHostsFile=/tmp/known_hosts'));
  }
});

test('verifyDeployedHttp checks index.html, stamped CSS, and stamped app.js', async () => {
  const responses = new Map([
    ['https://example.test/dshd/index.html', { status: 200, body: '<head><base href="/dshd/"><link href="./app.css?v=s1"></head><script src="./app.js?v=s1"></script>' }],
    ['https://example.test/dshd/app.css?v=s1', { status: 200, body: 'body{}' }],
    ['https://example.test/dshd/app.js?v=s1', { status: 200, body: 'export {};' }],
  ]);
  /** @type {typeof fetch} */
  const fakeFetch = async (url) => {
    const entry = responses.get(String(url));
    if (!entry) return new Response('missing', { status: 404 });
    return new Response(entry.body, { status: entry.status });
  };

  const okRes = await verifyDeployedHttp({
    publicBaseUrl: 'https://example.test/dshd/',
    deployStamp: 's1',
    stampedAssets: ['app.css?v=s1', 'app.js?v=s1'],
    fetchImpl: fakeFetch,
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.checkedUrls.length, 3);

  const failRes = await verifyDeployedHttp({
    publicBaseUrl: 'https://example.test/dshd/',
    deployStamp: 's2',
    stampedAssets: ['app.css?v=s2', 'app.js?v=s2'],
    fetchImpl: fakeFetch,
  });
  assert.equal(failRes.ok, false);
  assert.ok(failRes.errors.some((e) => e.includes('?v=s2')));
});

test('staging deploy swaps symlink atomically, reverts on failed HTTP smoke check, prunes old releases, and supports rollback', { skip: process.platform === 'win32' }, async () => {
  await withOwnedTempDir('dshd-spa-staging-', async (tmp) => {
    const remoteRoot = join(tmp, 'var-www-dshd-app');
    let forcedHttpStatus = /** @type {number | null} */ (null);
    const server = await startStaticCurrentServer(remoteRoot, () => forcedHttpStatus);

    /** @param {string[]} _args @param {string} remoteCmd */
    const localRunSsh = (_args, remoteCmd) => {
      const res = spawnSync('sh', ['-c', remoteCmd], { encoding: 'utf8' });
      return { status: res.status ?? 1, stdout: res.stdout || '', stderr: res.stderr || '' };
    };

    /** @param {string[]} _args @param {string[]} localFiles @param {string} remoteDir */
    const localRunScp = (_args, localFiles, remoteDir) => {
      mkdirSync(remoteDir, { recursive: true });
      for (const file of localFiles) {
        copyFileSync(file, join(remoteDir, file.split('/').pop() || ''));
      }
      return { status: 0, stdout: '', stderr: '' };
    };

    const baseEnv = {
      ...VALID_ENV,
      DSHD_PUBLIC_BASE_URL: server.baseUrl,
      DSHD_REMOTE_ROOT: remoteRoot,
      DSHD_KEEP_RELEASES: '2',
    };

    try {
      // 1. First release succeeds and sets current symlink.
      const first = await deployMobileSpa({
        env: { ...baseEnv, DSHD_DEPLOY_STAMP: '20261210T010000Z' },
        runSsh: localRunSsh,
        runScp: localRunScp,
        runTests: () => {},
      });
      assert.equal(first.activeStamp, '20261210T010000Z');
      assert.ok(lstatSync(join(remoteRoot, 'current')).isSymbolicLink());
      assert.equal(readlinkSync(join(remoteRoot, 'current')), join(remoteRoot, 'releases', '20261210T010000Z'));

      // 2. Second release swaps symlink atomically.
      const second = await deployMobileSpa({
        env: { ...baseEnv, DSHD_DEPLOY_STAMP: '20261210T020000Z' },
        runSsh: localRunSsh,
        runScp: localRunScp,
        runTests: () => {},
      });
      assert.equal(second.activeStamp, '20261210T020000Z');
      assert.equal(readlinkSync(join(remoteRoot, 'current')), join(remoteRoot, 'releases', '20261210T020000Z'));

      // 3. Third release fails HTTP smoke check and automatically restores symlink to second release.
      forcedHttpStatus = 502;
      await assert.rejects(
        () => deployMobileSpa({
          env: { ...baseEnv, DSHD_DEPLOY_STAMP: '20261210T030000Z' },
          runSsh: localRunSsh,
          runScp: localRunScp,
          runTests: () => {},
        }),
        /reverted current/,
      );
      assert.equal(
        readlinkSync(join(remoteRoot, 'current')),
        join(remoteRoot, 'releases', '20261210T020000Z'),
        'failed smoke check must automatically restore previous symlink',
      );

      // 4. Fourth release succeeds and prunes releases beyond keepReleases=2.
      forcedHttpStatus = null;
      const fourth = await deployMobileSpa({
        env: { ...baseEnv, DSHD_DEPLOY_STAMP: '20261210T040000Z' },
        runSsh: localRunSsh,
        runScp: localRunScp,
        runTests: () => {},
      });
      assert.equal(fourth.activeStamp, '20261210T040000Z');
      const remaining = readdirSync(join(remoteRoot, 'releases')).sort();
      assert.equal(remaining.length, 2, `expected retention count 2, got ${remaining.join(', ')}`);
      assert.ok(remaining.includes('20261210T040000Z'));

      // 5. Explicit rollback switches current to the previous verified release and passes HTTP 200 check.
      const rolled = await deployMobileSpa({
        env: baseEnv,
        rollback: true,
        runSsh: localRunSsh,
        runScp: localRunScp,
        runTests: () => {},
      });
      assert.equal(rolled.mode, 'rollback');
      assert.notEqual(rolled.activeStamp, '20261210T040000Z');
      assert.equal(readlinkSync(join(remoteRoot, 'current')), join(remoteRoot, 'releases', rolled.activeStamp));
    } finally {
      await server.close();
    }
  });
});

test('static Nginx provisioning snippet points /dshd/ to /var/www/dshd-app/current/', () => {
  const snippet = readFileSync(join(ROOT, 'deploy', 'nginx', 'dshd-app.conf'), 'utf8');
  assert.match(snippet, /location\s*=\s*\/dshd\s*\{[\s\S]*return\s+301\s+\/dshd\/;/);
  assert.match(snippet, /location\s+\/dshd\/\s*\{[\s\S]*alias\s+\/var\/www\/dshd-app\/current\/;/);
  assert.match(snippet, /Cache-Control\s+"no-cache"/);
});

test('deploy-mobile-spa.yml follows security and SHA-pinning conventions', () => {
  const workflowPath = join(ROOT, '.github', 'workflows', 'deploy-mobile-spa.yml');
  const raw = readFileSync(workflowPath, 'utf8');
  const workflow = parseYaml(raw);

  assert.equal(workflow.permissions?.contents, 'read', 'default workflow permissions must be contents: read');
  assert.equal(workflow.concurrency?.group, 'deploy-mobile-spa');
  assert.equal(workflow.concurrency?.['cancel-in-progress'], false);
  assert.ok(workflow.jobs?.deploy?.environment, 'deploy job must use a protected GitHub Environment');

  for (const [jobName, job] of Object.entries(workflow.jobs || {})) {
    for (const step of job.steps || []) {
      if (typeof step.uses === 'string' && !step.uses.startsWith('./')) {
        assert.match(
          step.uses,
          /@[0-9a-f]{40}$/,
          `job ${jobName} action ${step.uses} must be pinned to a full 40-char commit SHA`,
        );
      }
      if (typeof step.run === 'string') {
        assert.doesNotMatch(
          step.run,
          /\$\{\{\s*inputs\./,
          `job ${jobName} step must pass workflow inputs via env, never interpolate directly into run`,
        );
      }
    }
  }
});
