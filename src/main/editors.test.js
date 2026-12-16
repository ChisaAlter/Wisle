const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createWorkspaceAuthority } = require('./workspace-authority');
const {
  EDITORS,
  listAvailableEditors,
  openInEditor,
  showItemInFolder,
  revealInFolder,
  openWithSystemDefault,
  setWorkspaceAuthority,
} = require('./editors.js');
const { setDesktopDshHome, clearDesktopDshHome } = require('../shared/dsh-home');

function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-editors-'));
  setWorkspaceAuthority(createWorkspaceAuthority({ workspace: dir }));
  return dir;
}

/** Match native authority spelling, including macOS aliases and Windows DOS short names. */
function canonical(p) {
  return fs.realpathSync.native(path.resolve(p));
}

function fakeExecFile(available) {
  return (file, args, _opts, cb) => {
    const candidate = file === 'where.exe' ? args[0] : String(args[1] || '');
    const found = available.some((command) => candidate.includes(command));
    cb(found ? null : Object.assign(new Error('not found'), { code: 1 }));
  };
}

test('EDITORS copies ids, labels, commands, baseArgs, and launchStyle', () => {
  const vscode = EDITORS.find((editor) => editor.id === 'vscode');
  const zed = EDITORS.find((editor) => editor.id === 'zed');
  const idea = EDITORS.find((editor) => editor.id === 'idea');
  const kiro = EDITORS.find((editor) => editor.id === 'kiro');
  const fileManager = EDITORS.find((editor) => editor.id === 'file-manager');
  assert.deepEqual(vscode, { id: 'vscode', label: 'VS Code', commands: ['code'], launchStyle: 'goto' });
  assert.deepEqual(zed, {
    id: 'zed',
    label: 'Zed',
    commands: ['zed', 'zeditor'],
    launchStyle: 'direct-path',
  });
  assert.equal(idea.launchStyle, 'line-column');
  assert.deepEqual(kiro.baseArgs, ['ide']);
  assert.equal(fileManager.commands, null);
});

test('listAvailableEditors skips file-manager and keeps commands on PATH', async () => {
  const listed = await listAvailableEditors({
    execFile: fakeExecFile(['code', 'idea']),
    platform: 'win32',
  });
  assert.equal(listed.some((editor) => editor.id === 'file-manager'), false);
  assert.equal(listed.some((editor) => editor.id === 'vscode'), true);
  assert.equal(listed.some((editor) => editor.id === 'idea'), true);
  assert.equal(listed.some((editor) => editor.id === 'cursor'), false);
  assert.equal(listed.find((editor) => editor.id === 'vscode').label, 'VS Code');
});

test('openInEditor vscode spawns code --goto with a fake spawn', async () => {
  const cwd = makeTempDir();
  try {
    fs.writeFileSync(path.join(cwd, 'app.ts'), '');
    const spawned = [];
    const result = await openInEditor(
      { editor: 'vscode', cwd, relativePath: 'app.ts', line: 12, column: 4 },
      {
        spawn(command, args) {
          spawned.push({ command, args });
          return { unref() {} };
        },
        execFile: fakeExecFile(['code']),
        platform: 'win32',
      },
    );
    assert.equal(result.ok, true);
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0].command, 'code');
    assert.deepEqual(spawned[0].args, ['--goto', `${path.join(canonical(cwd), 'app.ts')}:12:4`]);
  } finally {
    setWorkspaceAuthority(null);
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('openInEditor returns ok false when the command is missing', async () => {
  const cwd = makeTempDir();
  try {
    fs.writeFileSync(path.join(cwd, 'app.ts'), '');
    const spawned = [];
    const result = await openInEditor(
      { editor: 'vscode', cwd, relativePath: 'app.ts', line: 1 },
      {
        spawn(command, args) {
          spawned.push({ command, args });
          return { unref() {} };
        },
        execFile: fakeExecFile([]),
        platform: 'win32',
      },
    );
    assert.equal(result.ok, false);
    assert.equal(typeof result.message, 'string');
    assert.equal(spawned.length, 0);
  } finally {
    setWorkspaceAuthority(null);
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('showItemInFolder is called with the absolute path', () => {
  const shown = [];
  const absolutePath = path.join(os.tmpdir(), 'shown.ts');
  const result = showItemInFolder(absolutePath, {
    shell: { showItemInFolder: (target) => shown.push(target) },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(shown, [absolutePath]);
});

test('openWithSystemDefault uses resolveInside and shell.openPath, not git openWorkspacePath', async () => {
  const cwd = makeTempDir();
  try {
    fs.writeFileSync(path.join(cwd, 'note.md'), 'hi\n');
    const opened = [];
    const result = await openWithSystemDefault(
      { cwd, relativePath: 'note.md' },
      {
        shell: {
          async openPath(target) {
            opened.push(target);
            return '';
          },
        },
      },
    );
    assert.equal(result.ok, true);
    assert.deepEqual(opened, [path.join(canonical(cwd), 'note.md')]);
    const escaped = await openWithSystemDefault(
      { cwd, relativePath: '../outside.txt' },
      { shell: { async openPath() { return ''; } } },
    );
    assert.equal(escaped.ok, false);
  } finally {
    setWorkspaceAuthority(null);
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('openInEditor safely handles Windows .cmd/.bat wrappers and async spawn errors', async () => {
  const { EventEmitter } = require('node:events');
  const cwd = makeTempDir();
  try {
    const weirdFile = 'a & calc %PATH%.ts';
    fs.writeFileSync(path.join(cwd, weirdFile), '');
    const spawned = [];
    const spawnErrors = [];
    const res = await openInEditor(
      { editor: 'vscode', cwd, relativePath: weirdFile, line: 3, column: 2 },
      {
        platform: 'win32',
        env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
        execFile: (file, _args, _opts, cb) => {
          assert.equal(file, 'where.exe');
          cb(null, 'C:\\Program Files\\VS Code\\bin\\code\r\nC:\\Program Files\\VS Code\\bin\\code.cmd\r\n');
        },
        spawn(command, args, options) {
          spawned.push({ command, args, options });
          const emitter = new EventEmitter();
          emitter.unref = () => {};
          process.nextTick(() => emitter.emit('error', Object.assign(new Error('ENOENT'), { code: 'ENOENT' })));
          return emitter;
        },
        onSpawnError(error) {
          spawnErrors.push(error.message);
        },
      },
    );
    assert.equal(res.ok, true);
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0].command, 'C:\\Windows\\System32\\cmd.exe');
    assert.equal(spawned[0].options.windowsVerbatimArguments, true);
    assert.equal(spawned[0].options.env.DSHD_EDITOR_CMD, 'C:\\Program Files\\VS Code\\bin\\code.cmd');
    assert.equal(spawned[0].options.env.DSHD_EDITOR_ARG_0, '--goto');
    assert.match(spawned[0].options.env.DSHD_EDITOR_ARG_1, /a & calc %PATH%\.ts:3:2$/);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(spawnErrors, ['ENOENT']);
  } finally {
    setWorkspaceAuthority(null);
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('openInEditor rejects Windows cmd quote/newline injection and missing targets', async () => {
  const cwd = makeTempDir();
  try {
    const spawned = [];
    for (const badPath of ['x"&calc.exe&rem ', 'a\nb.txt', 'missing.ts']) {
      const res = await openInEditor(
        { editor: 'vscode', cwd, relativePath: badPath },
        {
          platform: 'win32',
          execFile: (_file, _args, _opts, cb) => cb(null, 'C:\\Program Files\\VS Code\\bin\\code.cmd\r\n'),
          spawn(command, args) {
            spawned.push({ command, args });
            return { unref() {} };
          },
        },
      );
      assert.equal(res.ok, false, `must reject ${JSON.stringify(badPath)}`);
    }
    assert.equal(spawned.length, 0);
  } finally {
    setWorkspaceAuthority(null);
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('openWithSystemDefault refuses non-allowlisted extensions, bundles, and symlinks while allowing safe documents', async () => {
  const cwd = makeTempDir();
  try {
    const opened = [];
    const shell = { async openPath(target) { opened.push(target); return ''; } };
    const blockedFiles = [
      'run.bat', 'run.cmd', 'tool.exe', 'link.lnk', 'script.ps1', 'evil.vbs', 'run.command',
      'inert.tool', 'inert.jar', 'inert.chm', 'inert.msc', 'inert.msix', 'inert.webloc', 'inert.sh',
      'INERT.TOOL', 'Inert.Sh', 'script.js', 'script.py', 'page.html', 'vector.svg', 'Makefile',
    ];
    for (const filename of blockedFiles) {
      fs.writeFileSync(path.join(cwd, filename), 'echo hi\n');
      const res = await openWithSystemDefault({ cwd, relativePath: filename }, { shell });
      assert.equal(res.ok, false, `must refuse ${filename}`);
    }

    // Bundle directories are also rejected
    for (const bundle of ['Inert.scptd', 'Inert.app']) {
      fs.mkdirSync(path.join(cwd, bundle), { recursive: true });
      const res = await openWithSystemDefault({ cwd, relativePath: bundle }, { shell });
      assert.equal(res.ok, false, `must refuse bundle ${bundle}`);
    }

    // Symlink from safe extension to non-allowlisted target is refused
    try {
      fs.symlinkSync(path.join(cwd, 'inert.sh'), path.join(cwd, 'disguised.txt'));
      assert.equal((await openWithSystemDefault({ cwd, relativePath: 'disguised.txt' }, { shell })).ok, false);
    } catch (error) {
      if (error.code !== 'EPERM' && error.code !== 'ENOTSUP') throw error;
    }
    assert.deepEqual(opened, []);

    // Allowlisted safe document/config/media files still open
    for (const safeFile of ['readme.md', 'report.pdf', 'image.PNG', 'config.yaml', 'Cargo.toml', 'styles.css']) {
      fs.writeFileSync(path.join(cwd, safeFile), 'ok\n');
      const res = await openWithSystemDefault({ cwd, relativePath: safeFile }, { shell });
      assert.equal(res.ok, true, `must allow ${safeFile}`);
    }
    assert.equal(opened.length, 6);
  } finally {
    setWorkspaceAuthority(null);
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('editors production authority reveals/opens bot home files while blocking _meta and traversal', async (t) => {
  const { invalidateWorkspaceAuthorities } = require('./workspace-authority');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-editors-bot-home-'));
  const boot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-editors-bot-boot-'));
  const previousConfig = require.cache[require.resolve('./config')];
  t.after(() => {
    setWorkspaceAuthority(null);
    invalidateWorkspaceAuthorities();
    if (previousConfig) require.cache[require.resolve('./config')] = previousConfig;
    else delete require.cache[require.resolve('./config')];
    clearDesktopDshHome();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(boot, { recursive: true, force: true });
  });

  const botsDir = path.join(home, 'data', 'bots');
  const botHome = path.join(botsDir, 'bot');
  const credsDir = path.join(botsDir, '_meta', 'bot-credentials');
  fs.mkdirSync(botHome, { recursive: true });
  fs.mkdirSync(credsDir, { recursive: true });
  fs.writeFileSync(path.join(botHome, 'bot.json'), JSON.stringify({ id: 'bot-1', name: '鱼鱼' }), 'utf8');
  fs.writeFileSync(path.join(botHome, 'pelican-bicycle.html'), '<h1>hi</h1>', 'utf8');
  fs.writeFileSync(path.join(botHome, 'notes.md'), '# Notes\n', 'utf8');
  fs.writeFileSync(path.join(credsDir, 'bot-1.json'), '{}', 'utf8');

  require.cache[require.resolve('./config')] = {
    id: require.resolve('./config'),
    filename: require.resolve('./config'),
    loaded: true,
    exports: { loadConfig: () => ({ workspace: boot }) },
  };
  setDesktopDshHome(home);
  invalidateWorkspaceAuthorities();
  setWorkspaceAuthority(null);

  const shown = [];
  const opened = [];
  const shell = {
    showItemInFolder(target) { shown.push(target); },
    async openPath(target) { opened.push(target); return ''; },
  };

  assert.equal(revealInFolder(botHome, 'pelican-bicycle.html', { shell }).ok, true);
  assert.deepEqual(shown, [path.join(canonical(botHome), 'pelican-bicycle.html')]);
  assert.equal((await openWithSystemDefault({ cwd: botHome, relativePath: 'notes.md' }, { shell })).ok, true);
  assert.deepEqual(opened, [path.join(canonical(botHome), 'notes.md')]);

  const escapedReveal = revealInFolder(botHome, '../_meta/bot-credentials/bot-1.json', { shell });
  assert.equal(escapedReveal.ok, false);
  assert.equal(escapedReveal.message, 'Path is outside the workspace.');
  const metaReveal = revealInFolder(credsDir, 'bot-1.json', { shell });
  assert.equal(metaReveal.ok, false);
  assert.equal(metaReveal.message, 'Path is outside the workspace.');
});
