import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { canonicalExistingPath } from './path-guard.mjs';
import {
  buildVerifyChildEnv,
  createHeadTailByteBuffer,
  parseAndValidateVerifyCommand,
  resolveNodeRunner,
  resolveWindowsSpawnTarget,
  runVerifyCommand,
} from './verify-command.mjs';
import {
  VERIFY_VALUE_FLAGS,
  takeFlagValue,
  takesValue,
} from './verify-value-flags.mjs';

function makeScopedTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('parseAndValidateVerifyCommand enforces strict allowlist and subcommand/argument rules', () => {
  const accepted = [
    'node --test "tests/my suite.test.mjs"',
    'node --test --test-reporter=spec tests/a.test.mjs',
    'node --check src/index.js',
    'node -v',
    'npm test',
    'npm run test:unit',
    'pnpm test',
    'pnpm run lint',
    'yarn test',
    'bun test',
    'vitest run --reporter dot tests/a.test.ts',
    'jest --maxWorkers 2 tests/a.test.js',
    'eslint src/app.js',
    'biome check src',
    'tsc --noEmit',
    'pytest tests/test_ok.py',
    'python3 -m pytest tests/test_ok.py',
    'python -m unittest tests/test_ok.py',
    'ruff check src',
    'cargo test',
    'cargo fmt --check',
    'cargo bench --no-run',
    'go test ./...',
    'go vet ./pkg/...',
    'dotnet test',
  ];
  for (const good of accepted) {
    const res = parseAndValidateVerifyCommand(good);
    assert.equal(res.ok, true, `expected verifyCmd to be accepted: ${good} (got ${res.error})`);
  }

  const rejected = [
    '',
    '   ',
    'npm test && rm -rf /',
    'npm test; whoami',
    'npm test | cat',
    'node -v > out.txt',
    'node $(whoami)',
    'node "`whoami`"',
    'node "$(whoami)"',
    'node "${DEEPSEEK_API_KEY}"',
    'bash -c "npm test"',
    'sh -c "true"',
    'cmd.exe /c dir',
    'powershell -Command Get-ChildItem',
    'pwsh -c "1+1"',
    '../bin/evil --test',
    '/usr/bin/node --test',
    'C:\\Program Files\\nodejs\\node.exe -v',
    './evil.sh',
    'node "unclosed quote',
    'node -v\necho pwn',
    // Strict allowlist & dangerous subcommand/flag rejections:
    'env sh -c "echo pwn"',
    'node -e "process.exit(0)"',
    'node -p "1+1"',
    'node -r ./evil.js --test',
    'node --import ./evil.mjs --test',
    'node --test --test-reporter=./evil.mjs',
    'node --test --test-reporter ./evil.mjs',
    'node --test --env-file=.env',
    'python -c "import os"',
    'python3 -m os',
    'python script.py',
    'git -c core.fsmonitor=evil status',
    'npx evil-pkg',
    'pnpm dlx evil-pkg',
    'pnpm exec sh',
    'npm exec evil',
    'npm install evil',
    'npm --script-shell=/bin/sh test',
    'npm run --userconfig=.evilrc test',
    'yarn dlx evil',
    'bun x evil',
    'go test -exec=evil ./...',
    'go test -toolexec=evil ./...',
    'go build -o /tmp/x ./...',
    'pytest -c evil.ini',
    'pytest -o addopts=evil',
    'pytest -p evil_plugin',
    'cargo run',
    'cargo fmt',
    'cargo bench',
    'cargo test --config=evil.toml',
    'dotnet test /p:Exec=evil',
    'dotnet test -p:Foo=Bar',
    'eslint --fix src/app.js',
    'biome check --write src',
    'vitest run --config ./evil.js',
    'vitest run --reporter ./evil.mjs',
    'node --test ../escape.test.mjs',
    'node --test tests/file.mjs:evil',
    'node --test /etc/passwd',
  ];
  for (const bad of rejected) {
    const res = parseAndValidateVerifyCommand(bad);
    assert.equal(res.ok, false, `expected verifyCmd to be rejected: ${JSON.stringify(bad)}`);
    assert.ok(res.error);
  }
});

test('buildVerifyChildEnv allowlists safe vars and scrubs secrets, DSH_*, NODE_OPTIONS, NODE_PATH, PYTHONPATH', () => {
  const clean = buildVerifyChildEnv(
    {
      PATH: '/usr/bin',
      HOME: '/home/user',
      NODE_ENV: 'test',
      NODE_OPTIONS: '--require ./evil.js',
      NODE_PATH: '/evil/modules',
      PYTHONPATH: '/evil/py',
      DEEPSEEK_API_KEY: 'sk-secret-1234567890',
      DSH_DESKTOP_INSTALL_TOKEN: 'tok-internal',
      DSH_HOME: '/secret/home',
      OPENAI_API_KEY: 'sk-openai-12345',
      GITHUB_TOKEN: 'ghp_1234567890abcdef',
      CUSTOM_PASSWORD: 'pw',
      RANDOM_UNLISTED: 'should-drop',
    },
    {
      MY_SAFE_FLAG: '1',
      OVERRIDE_SECRET: 'nope',
      DSH_INJECTED: 'nope',
    },
  );
  assert.equal(clean.PATH, '/usr/bin');
  assert.equal(clean.HOME, '/home/user');
  assert.equal(clean.NODE_ENV, 'test');
  assert.equal(clean.MY_SAFE_FLAG, '1');
  assert.equal(clean.GIT_TERMINAL_PROMPT, '0');
  assert.equal(clean.NODE_OPTIONS, undefined);
  assert.equal(clean.NODE_PATH, undefined);
  assert.equal(clean.PYTHONPATH, undefined);
  assert.equal(clean.DEEPSEEK_API_KEY, undefined);
  assert.equal(clean.DSH_DESKTOP_INSTALL_TOKEN, undefined);
  assert.equal(clean.DSH_HOME, undefined);
  assert.equal(clean.OPENAI_API_KEY, undefined);
  assert.equal(clean.GITHUB_TOKEN, undefined);
  assert.equal(clean.CUSTOM_PASSWORD, undefined);
  assert.equal(clean.RANDOM_UNLISTED, undefined);
  assert.equal(clean.OVERRIDE_SECRET, undefined);
  assert.equal(clean.DSH_INJECTED, undefined);
});

test('runVerifyCommand runs safe node --test subprocess with clean env and reports pass/fail accurately', async (t) => {
  const cwd = makeScopedTempDir(t, 'verify-cmd-');
  fs.writeFileSync(
    path.join(cwd, 'pass.test.mjs'),
    `import test from 'node:test';
import assert from 'node:assert/strict';
test('clean env check', () => {
  assert.equal(process.env.DEEPSEEK_API_KEY, undefined);
  assert.equal(process.env.DSH_SECRET, undefined);
  assert.equal(process.env.NODE_OPTIONS, undefined);
  console.log('VERIFY_PASS_OK');
});
`,
    'utf8',
  );
  fs.writeFileSync(
    path.join(cwd, 'fail.test.mjs'),
    `import test from 'node:test';
test('fails intentionally', () => {
  console.error('assertion failed: expected 2');
  throw new Error('expected 2');
});
`,
    'utf8',
  );

  const pass = await runVerifyCommand('node --test pass.test.mjs', {
    cwd,
    baseEnv: {
      ...process.env,
      DEEPSEEK_API_KEY: 'sk-should-never-leak',
      DSH_SECRET: 'top-secret',
      NODE_OPTIONS: '--require ./should-drop.js',
    },
  });
  assert.equal(pass.ok, true);
  assert.equal(pass.exitCode, 0);
  assert.match(pass.stdout, /VERIFY_PASS_OK/);

  const fail = await runVerifyCommand('node --test fail.test.mjs', { cwd });
  assert.equal(fail.ok, false);
  assert.notEqual(fail.exitCode, 0);
  assert.match(fail.tail, /assertion failed: expected 2/);

  await assert.rejects(
    () => runVerifyCommand('node -v && echo pwned', { cwd }),
    (err) => err?.code === 'invalid_verify_command',
  );
});

test('resolveWindowsSpawnTarget handles packaged Electron mode, npm/pnpm/local .bin .cmd shims without cmd.exe', async (t) => {
  const root = makeScopedTempDir(t, 'verify-win-pkg-');
  const cwd = path.join(root, 'repo');
  const fakePathDir = path.join(root, 'fake-path');
  const localBin = path.join(cwd, 'node_modules', '.bin');
  const localVitestDir = path.join(cwd, 'node_modules', 'vitest');
  const npmBinDir = path.join(fakePathDir, 'node_modules', 'npm', 'bin');
  const pnpmBinDir = path.join(fakePathDir, 'node_modules', 'pnpm', 'bin');

  fs.mkdirSync(localBin, { recursive: true });
  fs.mkdirSync(localVitestDir, { recursive: true });
  fs.mkdirSync(npmBinDir, { recursive: true });
  fs.mkdirSync(pnpmBinDir, { recursive: true });

  const vitestEntry = path.join(localVitestDir, 'vitest.mjs');
  fs.writeFileSync(vitestEntry, "console.log('VITEST_SHIM_RAN:' + process.argv.slice(2).join(','));\n", 'utf8');
  fs.writeFileSync(
    path.join(localBin, 'vitest.cmd'),
    '@ECHO off\r\n"%_prog%"  "%dp0%\\..\\vitest\\vitest.mjs" %*\r\n',
    'utf8',
  );

  const npmCli = path.join(npmBinDir, 'npm-cli.js');
  fs.writeFileSync(npmCli, "console.log('NPM_CLI_RAN:' + process.env.ELECTRON_RUN_AS_NODE + ':' + process.argv.slice(2).join(','));\n", 'utf8');
  fs.writeFileSync(path.join(fakePathDir, 'npm.cmd'), '@ECHO off\r\nSET "NPM_CLI_JS=%~dp0\\node_modules\\npm\\bin\\npm-cli.js"\r\n', 'utf8');

  const pnpmCli = path.join(pnpmBinDir, 'pnpm.cjs');
  fs.writeFileSync(pnpmCli, "console.log('PNPM_CLI_RAN');\n", 'utf8');
  fs.writeFileSync(path.join(fakePathDir, 'pnpm.cmd'), '@ECHO off\r\n"%_prog%" "%dp0%\\node_modules\\pnpm\\bin\\pnpm.cjs" %*\r\n', 'utf8');

  // Simulated packaged Electron: PATH has NO node.exe -> resolves to execPath with ELECTRON_RUN_AS_NODE=1
  const electronOpts = {
    cwd,
    env: { PATH: fakePathDir },
    execPath: process.execPath,
    isElectron: true,
  };
  const nodeRunner = resolveNodeRunner({ PATH: fakePathDir }, { execPath: process.execPath, isElectron: true });
  assert.equal(nodeRunner.nodeExe, process.execPath);
  assert.equal(nodeRunner.extraEnv.ELECTRON_RUN_AS_NODE, '1');
  assert.equal(nodeRunner.extraEnv.ELECTRON_NO_ASAR, '1');

  const vitestTarget = resolveWindowsSpawnTarget('vitest', ['run'], electronOpts);
  assert.equal(vitestTarget.file, process.execPath);
  assert.equal(path.resolve(vitestTarget.args[0]), path.resolve(vitestEntry));
  assert.equal(vitestTarget.extraEnv.ELECTRON_RUN_AS_NODE, '1');

  const npmTarget = resolveWindowsSpawnTarget('npm', ['test'], electronOpts);
  assert.equal(npmTarget.file, process.execPath);
  assert.equal(path.resolve(npmTarget.args[0]), path.resolve(npmCli));
  assert.equal(npmTarget.extraEnv.ELECTRON_RUN_AS_NODE, '1');

  const pnpmTarget = resolveWindowsSpawnTarget('pnpm', ['test'], electronOpts);
  assert.equal(pnpmTarget.file, process.execPath);
  assert.equal(path.resolve(pnpmTarget.args[0]), path.resolve(pnpmCli));

  // Real execution on Windows through simulated packaged PATH (no cmd.exe spawned)
  if (process.platform === 'win32') {
    const res = await runVerifyCommand('npm test', {
      cwd,
      baseEnv: { PATH: fakePathDir, SYSTEMROOT: process.env.SYSTEMROOT, WINDIR: process.env.WINDIR },
      execPath: process.execPath,
      isElectron: true,
    });
    assert.equal(res.ok, true);
    assert.match(res.stdout, /NPM_CLI_RAN:1:test/);

    const vitestRes = await runVerifyCommand('vitest run', {
      cwd,
      baseEnv: { PATH: fakePathDir, SYSTEMROOT: process.env.SYSTEMROOT, WINDIR: process.env.WINDIR },
      execPath: process.execPath,
      isElectron: false,
    });
    assert.equal(vitestRes.ok, true);
    assert.match(vitestRes.stdout, /VITEST_SHIM_RAN:run/);
  }
});

test('runVerifyCommand timeout terminates full process tree and releases temp directory handles', async (t) => {
  const cwd = makeScopedTempDir(t, 'verify-tree-');
  const lockDir = path.join(cwd, 'held-dir');
  fs.mkdirSync(lockDir, { recursive: true });
  const pidFile = path.join(cwd, 'grandchild.pid');

  // Grandchild keeps an open file handle inside lockDir and sleeps 30s
  fs.writeFileSync(
    path.join(cwd, 'grandchild.mjs'),
    `import fs from 'node:fs';
import path from 'node:path';
const fd = fs.openSync(path.join(process.cwd(), 'held-dir', 'lock.txt'), 'w');
fs.writeSync(fd, 'locked');
fs.writeFileSync(path.join(process.cwd(), 'grandchild.pid'), String(process.pid), 'utf8');
setTimeout(() => { fs.closeSync(fd); }, 30_000);
`,
    'utf8',
  );
  fs.writeFileSync(
    path.join(cwd, 'hang.test.mjs'),
    `import test from 'node:test';
import { spawn } from 'node:child_process';
test('spawns grandchild and hangs', async () => {
  const gc = spawn(process.execPath, ['grandchild.mjs'], { cwd: process.cwd(), stdio: 'ignore' });
  await new Promise((resolve) => setTimeout(resolve, 30_000));
  gc.kill();
});
`,
    'utf8',
  );

  const res = await runVerifyCommand('node --test hang.test.mjs', { cwd, timeoutMs: 1_200 });
  assert.equal(res.ok, false);
  assert.equal(res.timedOut, true);
  assert.equal(res.exitCode, 124);

  if (fs.existsSync(pidFile)) {
    const gcPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    assert.ok(Number.isInteger(gcPid) && gcPid > 0);
    let alive = true;
    try { process.kill(gcPid, 0); } catch (err) { alive = err?.code !== 'ESRCH'; }
    assert.equal(alive, false, 'grandchild process must be terminated before runVerifyCommand resolves');
  }
  // Immediate removal of held directory must succeed with zero EBUSY handle leak
  fs.rmSync(lockDir, { recursive: true, force: true });
  assert.equal(fs.existsSync(lockDir), false);
});

test('createHeadTailByteBuffer & runVerifyCommand preserve head+tail UTF-8 boundaries without U+FFFD', async (t) => {
  // Direct unit test with multi-byte Chinese characters across 64 KiB cap
  const buf = createHeadTailByteBuffer(4096);
  buf.push('HEAD_START_');
  // 3-byte UTF-8 Chinese characters designed to straddle cut boundaries
  const chunk = '中文测试日志行用于验证多字节边界不会乱码\n';
  for (let i = 0; i < 400; i += 1) buf.push(chunk);
  buf.push('FINAL_ASSERTION_MARKER: expected true === false\n');
  const rendered = buf.toString();
  assert.ok(Buffer.byteLength(rendered, 'utf8') <= 4096 + 128);
  assert.equal(rendered.includes('\uFFFD'), false, 'must not contain UTF-8 replacement char U+FFFD');
  assert.match(rendered, /^HEAD_START_/);
  assert.match(rendered, /\.\.\. \[truncated \d+ bytes\] \.\.\./);
  assert.match(rendered, /FINAL_ASSERTION_MARKER: expected true === false/);

  // Real subprocess outputting >100 KiB with Chinese text + trailing marker
  const cwd = makeScopedTempDir(t, 'verify-utf8-');
  fs.writeFileSync(
    path.join(cwd, 'big-output.test.mjs'),
    `import test from 'node:test';
test('large utf8 output', () => {
  const line = '日志输出：中文多字节测试数据0123456789\\n';
  process.stdout.write('START_HEADER_LINE\\n');
  for (let i = 0; i < 3000; i += 1) process.stdout.write(line);
  process.stdout.write('FINAL_ASSERTION_MARKER\\n');
});
`,
    'utf8',
  );
  // Use --test-isolation=none so node --test writes the child's UTF-8 stream directly to
  // runVerifyCommand's pipe instead of routing through Node's isolated-runner pipe decoder,
  // which splits multi-byte chars at 64 KiB Linux pipe boundaries into U+FFFD before capture.
  const res = await runVerifyCommand('node --test --test-isolation=none big-output.test.mjs', { cwd });
  assert.equal(res.ok, true);
  assert.equal(res.stdout.includes('\uFFFD'), false);
  assert.match(res.stdout, /START_HEADER_LINE/);
  assert.match(res.stdout, /\[truncated \d+ bytes\]/);
  assert.match(res.stdout, /FINAL_ASSERTION_MARKER/);
  assert.match(res.tail, /FINAL_ASSERTION_MARKER/);
});

test('canonicalExistingPath rejects dangling symlinks/junctions (fail-closed)', (t) => {
  const dir = makeScopedTempDir(t, 'path-guard-dangling-');
  const linkPath = path.join(dir, 'dangling-link');
  const targetDir = path.join(dir, 'ephemeral-target');
  fs.mkdirSync(targetDir, { recursive: true });
  fs.symlinkSync(targetDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
  fs.rmSync(targetDir, { recursive: true, force: true });

  assert.throws(
    () => canonicalExistingPath(linkPath),
    (err) => err?.code === 'DANGLING_SYMLINK',
  );
  assert.throws(
    () => canonicalExistingPath(path.join(linkPath, 'child.txt')),
    (err) => err?.code === 'DANGLING_SYMLINK',
  );
});

test('takesValue and takeFlagValue enforce per-tool case rules and value forms', () => {
  assert.equal(Object.isFrozen(VERIFY_VALUE_FLAGS), true);
  assert.equal(Object.isFrozen(VERIFY_VALUE_FLAGS.jsTool), true);
  assert.equal(takesValue(null, '-t', '-t'), false);
  assert.equal(takesValue(undefined, '--filter', '--filter'), false);
  assert.equal(takesValue(VERIFY_VALUE_FLAGS.jsTool.vitest, '-t', '-t'), true);
  assert.equal(takesValue(VERIFY_VALUE_FLAGS.jsTool.vitest, '-T', '-t'), false);
  assert.equal(takesValue(VERIFY_VALUE_FLAGS.jsTool.vitest, '--testNamePattern', '--testnamepattern'), true);
  assert.equal(takesValue(VERIFY_VALUE_FLAGS.go, '-run', '-run'), true);
  assert.equal(takesValue(VERIFY_VALUE_FLAGS.go, '-RUN', '-run'), false);
  assert.equal(takesValue(VERIFY_VALUE_FLAGS.go, '--RUN', '--run'), true);

  assert.deepEqual(takeFlagValue('-t', 'suite:case', undefined), { error: '', consumeNext: false });
  assert.deepEqual(takeFlagValue('-run', '', './...'), { error: '', consumeNext: false });
  assert.equal(takeFlagValue('-t', '-v', undefined).error.length > 0, true);
  assert.deepEqual(takeFlagValue('-t', null, 'suite:case'), { error: '', consumeNext: true });
  assert.match(takeFlagValue('-t', null, undefined).error, /requires a value/i);
  assert.match(takeFlagValue('-t', null, '').error, /requires a value/i);
  assert.equal(takeFlagValue('-t', null, '-v').error.length > 0, true);
});

test('verify-command value-flag tables reject forbidden next args across all tools', () => {
  const toolCases = [
    { prefix: ['npm', 'test'], table: VERIFY_VALUE_FLAGS.packageManager, forbidden: ['--eval', '--config'] },
    { prefix: ['pnpm', 'test'], table: VERIFY_VALUE_FLAGS.packageManager, forbidden: ['--eval', '--config'] },
    { prefix: ['yarn', 'test'], table: VERIFY_VALUE_FLAGS.packageManager, forbidden: ['--eval', '--config'] },
    { prefix: ['bun', 'test'], table: VERIFY_VALUE_FLAGS.packageManager, forbidden: ['--eval', '--config'] },
    { prefix: ['node', '--test'], table: VERIFY_VALUE_FLAGS.node, forbidden: ['--eval', '-e'] },
    { prefix: ['vitest', 'run'], table: VERIFY_VALUE_FLAGS.jsTool.vitest, forbidden: ['--config', '-c'] },
    { prefix: ['jest'], table: VERIFY_VALUE_FLAGS.jsTool.jest, forbidden: ['--config', '-c'] },
    { prefix: ['mocha'], table: VERIFY_VALUE_FLAGS.jsTool.mocha, forbidden: ['--require', '-r'] },
    { prefix: ['pytest'], table: VERIFY_VALUE_FLAGS.python, forbidden: ['--config', '-c'] },
    { prefix: ['python3', '-m', 'pytest'], table: VERIFY_VALUE_FLAGS.python, forbidden: ['--config', '-o'] },
    { prefix: ['cargo', 'test'], table: VERIFY_VALUE_FLAGS.cargo, forbidden: ['--config', '--manifest-path'] },
    { prefix: ['go', 'test'], table: VERIFY_VALUE_FLAGS.go, forbidden: ['-exec', '--exec'] },
    { prefix: ['dotnet', 'test'], table: VERIFY_VALUE_FLAGS.dotnet, forbidden: ['-p', '/p:Configuration=Release'] },
  ];

  for (const { prefix, table, forbidden } of toolCases) {
    for (const bad of forbidden) {
      const standalone = parseAndValidateVerifyCommand([...prefix, bad]);
      assert.equal(standalone.ok, false, `expected standalone forbidden flag rejected: ${[...prefix, bad].join(' ')}`);
      for (const flag of table) {
        const combined = [...prefix, flag, bad];
        const res = parseAndValidateVerifyCommand(combined);
        assert.equal(res.ok, false, `expected rejected: ${combined.join(' ')}`);
      }
    }
  }
});

test('verify-command boolean and unrecognized flags do not consume subsequent forbidden flags', () => {
  const cases = [
    ['go', 'test', '--race', '-exec=tool', './...'],
    ['go', 'test', '-race', '-toolexec=tool', './...'],
    ['node', '--test', '--test', '-e', '1'],
    ['node', '--test', '--unknown-flag', '--eval', '1'],
    ['eslint', '--quiet', '--fix', 'src/a.js'],
    ['biome', 'check', '--verbose', '--write', 'src'],
    ['tsc', '--noEmit', '--outDir', 'dist'],
    ['mypy', '--strict', '--config-file', 'mypy.ini', 'src'],
    ['ruff', 'check', '--quiet', '--fix', 'src'],
    ['pytest', '--verbose', '-c', 'cfg.ini'],
    ['vitest', 'run', '--run', '--config', 'cfg.js'],
    ['jest', '--runInBand', '--config', 'cfg.js'],
    ['mocha', '--bail', '--require', 'hook.js'],
    ['cargo', 'test', '--all-targets', '--config', 'cfg.toml'],
    ['dotnet', 'test', '--no-build', '-p', 'Foo=Bar'],
    ['npm', 'test', '--silent', '--config', 'cfg'],
  ];
  for (const argv of cases) {
    const res = parseAndValidateVerifyCommand(argv);
    assert.equal(res.ok, false, `expected rejected: ${argv.join(' ')}`);
  }
});

test('verify-command value flags enforce missing, empty, dash-prefixed, and inline-empty rules', () => {
  const missingCases = [
    ['npm', 'test', '--filter'],
    ['node', '--test', '--test-name-pattern'],
    ['vitest', 'run', '-t'],
    ['jest', '--maxWorkers'],
    ['mocha', '-g'],
    ['pytest', '-k'],
    ['cargo', 'test', '--package'],
    ['go', 'test', '-run'],
    ['dotnet', 'test', '--filter'],
    ['vitest', 'run', '-t', ''],
    ['pytest', '-k', ''],
    ['go', 'test', '-run', ''],
  ];
  for (const argv of missingCases) {
    const res = parseAndValidateVerifyCommand(argv);
    assert.equal(res.ok, false, `expected missing-value rejection: ${argv.join(' ')}`);
    assert.match(res.error, /requires a value/i);
  }

  const dashValueCases = [
    ['vitest', 'run', '-t', '-v'],
    ['vitest', 'run', '-t=-v'],
    ['go', 'test', '-run', '-v'],
    ['go', 'test', '-run=-v'],
    ['node', '--test', '--test-name-pattern', '-v'],
    ['node', '--test', '--test-name-pattern=-v'],
    ['dotnet', 'test', '--filter', '-v'],
    ['dotnet', 'test', '--filter=-v'],
    ['cargo', 'test', '--package', '-v'],
    ['cargo', 'test', '--package=-v'],
  ];
  for (const argv of dashValueCases) {
    const res = parseAndValidateVerifyCommand(argv);
    assert.equal(res.ok, false, `expected dash-prefixed value rejection: ${argv.join(' ')}`);
  }

  const inlineEmptyAccepted = [
    ['go', 'test', '-run=', './...'],
    ['node', '--test', '--test-name-pattern=', 'tests/a.test.mjs'],
  ];
  for (const argv of inlineEmptyAccepted) {
    const res = parseAndValidateVerifyCommand(argv);
    assert.equal(res.ok, true, `expected inline empty value accepted: ${argv.join(' ')} (${res.error})`);
  }

  const inlineEmptyFollowedByForbidden = [
    ['go', 'test', '-run=', '-exec=tool', './...'],
    ['node', '--test', '--test-name-pattern=', '-e', '1'],
  ];
  for (const argv of inlineEmptyFollowedByForbidden) {
    const res = parseAndValidateVerifyCommand(argv);
    assert.equal(res.ok, false, `expected inline empty not to consume forbidden next arg: ${argv.join(' ')}`);
  }
});

test('verify-command handles short-flag case sensitivity and double-dash table scoping', () => {
  const rejected = [
    ['vitest', 'run', '-T', 'suite:case'],
    ['vitest', 'run', '-T', '--config', 'cfg.js'],
    ['pytest', '-K', 'suite:case'],
    ['mocha', '-G', 'suite:case'],
    ['cargo', 'test', '-J', 'suite:case'],
    ['cargo', 'test', '--', '--package', 'suite:case'],
    ['cargo', 'test', '--', '--test', '--config', 'cfg.toml'],
    ['npm', 'test', '--', '-t', '--eval'],
    ['yarn', 'test', '--', '--filter', '-e'],
  ];
  for (const argv of rejected) {
    const res = parseAndValidateVerifyCommand(argv);
    assert.equal(res.ok, false, `expected rejected: ${argv.join(' ')}`);
  }

  const accepted = [
    ['vitest', 'run', '-t', 'suite:case'],
    ['vitest', 'run', '--testNamePattern', 'suite:case'],
    ['pytest', '-k', 'suite:case'],
    ['mocha', '-g', 'suite:case'],
    ['cargo', 'test', '-j', '4'],
    ['cargo', 'test', '--package', 'core', '--', '--nocapture'],
    ['npm', 'test', '--', '-t', 'suite:case'],
    ['pnpm', 'run', 'test:unit', '--', '--testNamePattern', 'a/b:c'],
  ];
  for (const argv of accepted) {
    const res = parseAndValidateVerifyCommand(argv);
    assert.equal(res.ok, true, `expected accepted: ${argv.join(' ')} (${res.error})`);
  }
});

test('verify-command preserves file and args for valid commands with spaces, colons, or slashes', () => {
  const cases = [
    {
      input: 'vitest run --testNamePattern "suite: sub/case" tests/a.test.ts',
      file: 'vitest',
      args: ['run', '--testNamePattern', 'suite: sub/case', 'tests/a.test.ts'],
    },
    {
      input: 'jest -t "group: a/b" --maxWorkers 2 tests/a.test.js',
      file: 'jest',
      args: ['-t', 'group: a/b', '--maxWorkers', '2', 'tests/a.test.js'],
    },
    {
      input: 'mocha --grep "api: v1/users" --timeout 5000 tests/api.test.js',
      file: 'mocha',
      args: ['--grep', 'api: v1/users', '--timeout', '5000', 'tests/api.test.js'],
    },
    {
      input: 'node --test --test-name-pattern "pkg: a/b" --test-concurrency 2 tests/a.test.mjs',
      file: 'node',
      args: ['--test', '--test-name-pattern', 'pkg: a/b', '--test-concurrency', '2', 'tests/a.test.mjs'],
    },
    {
      input: 'pytest -k "test_a or test_b" --timeout 30 tests/test_ok.py',
      file: 'pytest',
      args: ['-k', 'test_a or test_b', '--timeout', '30', 'tests/test_ok.py'],
    },
    {
      input: 'python3 -m pytest -k "ns:case/1" tests/test_ok.py',
      file: 'python3',
      args: ['-m', 'pytest', '-k', 'ns:case/1', 'tests/test_ok.py'],
    },
    {
      input: 'cargo test --package my_pkg --features "feat_a feat_b" -j 4',
      file: 'cargo',
      args: ['test', '--package', 'my_pkg', '--features', 'feat_a feat_b', '-j', '4'],
    },
    {
      input: 'go test -run "TestPkg/Sub:Case" -count 1 -timeout 30s ./...',
      file: 'go',
      args: ['test', '-run', 'TestPkg/Sub:Case', '-count', '1', '-timeout', '30s', './...'],
    },
    {
      input: 'dotnet test --filter "FullyQualifiedName~Suite/Case:1"',
      file: 'dotnet',
      args: ['test', '--filter', 'FullyQualifiedName~Suite/Case:1'],
    },
    {
      input: 'npm run test:unit -- -t "suite: a/b"',
      file: 'npm',
      args: ['run', 'test:unit', '--', '-t', 'suite: a/b'],
    },
  ];
  for (const { input, file, args } of cases) {
    const res = parseAndValidateVerifyCommand(input);
    assert.equal(res.ok, true, `expected accepted: ${input} (${res.error})`);
    assert.equal(res.file, file);
    assert.deepEqual(res.args, args);
    assert.deepEqual(res.argv, [file, ...args]);
  }
});
