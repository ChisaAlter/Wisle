'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const YAML = require('yaml');

const {
  MASKED_VALUE,
  normalizeExternalMcpEntry,
  parseMcpJsonText,
  resolveVscodeUserMcpPath,
  scanIdePreset,
  detectIdeSources,
} = require('./ide-importers');
const { scanImportAsync, runImport } = require('./data-import');

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

function writeSkill(rootDir, name, content = '---\nname: Sample Skill\n---\n# Skill\n') {
  const dir = path.join(rootDir, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), content, 'utf8');
  return dir;
}

test('Cursor adapter reads ~/.cursor/mcp.json and <project>/.cursor/mcp.json with project precedence and secret masking', async (t) => {
  const tmp = makeTempDir(t, 'wisle-ide-cursor-');
  const homeDir = path.join(tmp, 'home');
  const projectRoot = path.join(tmp, 'project');
  const destHome = path.join(tmp, 'dest-dsh');
  const userDataDir = path.join(tmp, 'user-data');
  fs.mkdirSync(destHome, { recursive: true });

  const userCursorPath = path.join(homeDir, '.cursor', 'mcp.json');
  const projCursorPath = path.join(projectRoot, '.cursor', 'mcp.json');

  writeJson(userCursorPath, {
    mcpServers: {
      github: {
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-github'],
        env: { GITHUB_PERSONAL_ACCESS_TOKEN: 'ghp_super_secret_123' },
      },
      linear: {
        url: 'https://mcp.linear.app/sse',
        headers: { Authorization: 'Bearer lin_api_secret_xyz' },
      },
    },
  });

  writeJson(projCursorPath, {
    mcpServers: {
      github: {
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-github', '--project'],
        env: {
          GITHUB_PERSONAL_ACCESS_TOKEN: 'ghp_project_override_456',
          GITHUB_API_URL: '${GITHUB_API_URL}',
        },
      },
    },
  });

  const beforeUser = fs.readFileSync(userCursorPath, 'utf8');
  const beforeProj = fs.readFileSync(projCursorPath, 'utf8');

  const scan = await scanImportAsync({
    sourcePreset: 'cursor',
    homeDir,
    projectRoot,
    destHome,
  });

  assert.equal(scan.sourcePreset, 'cursor');
  assert.equal(scan.sourceHasData, true);
  assert.equal(scan.mcp.length, 2);

  const ghRow = scan.mcp.find((row) => row.id === 'github');
  assert.ok(ghRow);
  assert.equal(ghRow.transport, 'stdio');
  assert.equal(ghRow.hasSecrets, true);
  assert.deepEqual(ghRow.secretKeys, ['GITHUB_PERSONAL_ACCESS_TOKEN']);
  assert.equal(ghRow.maskedEnv.GITHUB_PERSONAL_ACCESS_TOKEN, MASKED_VALUE);
  assert.equal(ghRow.maskedEnv.GITHUB_API_URL, '${GITHUB_API_URL}');
  // Never leak raw secret into scan payload
  assert.equal(JSON.stringify(scan).includes('ghp_project_override_456'), false);
  assert.equal(JSON.stringify(scan).includes('ghp_super_secret_123'), false);
  assert.equal(JSON.stringify(scan).includes('lin_api_secret_xyz'), false);

  const linearRow = scan.mcp.find((row) => row.id === 'linear');
  assert.ok(linearRow);
  assert.equal(linearRow.transport, 'streamable-http');
  assert.equal(linearRow.maskedHeaders.Authorization, MASKED_VALUE);

  const result = await runImport({
    sourcePreset: 'cursor',
    homeDir,
    projectRoot,
    destHome,
    userDataDir,
    selectedMcpIds: ['github', 'linear'],
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.mcp, [
    { id: 'github', status: 'copied' },
    { id: 'linear', status: 'copied' },
  ]);

  // Verify written YAML preserves env & headers atomically and project precedence won
  const written = YAML.parse(fs.readFileSync(path.join(destHome, 'mcp-servers.yaml'), 'utf8'));
  assert.equal(written.servers.length, 2);
  const writtenGh = written.servers.find((s) => s.id === 'github');
  assert.deepEqual(writtenGh.args, ['-y', '@modelcontextprotocol/server-github', '--project']);
  assert.equal(writtenGh.env.GITHUB_PERSONAL_ACCESS_TOKEN, 'ghp_project_override_456');
  assert.equal(writtenGh.env.GITHUB_API_URL, '${GITHUB_API_URL}');
  const writtenLinear = written.servers.find((s) => s.id === 'linear');
  assert.equal(writtenLinear.transport, 'streamable-http');
  assert.equal(writtenLinear.headers.Authorization, 'Bearer lin_api_secret_xyz');

  // Verify external IDE files were strictly read-only
  assert.equal(fs.readFileSync(userCursorPath, 'utf8'), beforeUser);
  assert.equal(fs.readFileSync(projCursorPath, 'utf8'), beforeProj);
});

test('Claude adapter reads ~/.claude.json, <project>/.mcp.json, and ~/.claude/skills', async (t) => {
  const tmp = makeTempDir(t, 'wisle-ide-claude-');
  const homeDir = path.join(tmp, 'home');
  const projectRoot = path.join(tmp, 'workspace');
  const destHome = path.join(tmp, 'dest-dsh');
  const userDataDir = path.join(tmp, 'user-data');
  fs.mkdirSync(destHome, { recursive: true });

  writeJson(path.join(homeDir, '.claude.json'), {
    mcpServers: {
      postgres: {
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-postgres'],
        env: { POSTGRES_URL: 'postgres://user:pass@localhost/db' },
      },
    },
    projects: {
      [projectRoot]: {
        mcpServers: {
          sentry: {
            url: 'https://mcp.sentry.dev/mcp',
            headers: { 'X-Auth-Token': 'sntrys_secret' },
          },
        },
      },
      '/other/unrelated/project': {
        mcpServers: {
          ignored: { command: 'node', args: ['ignored.js'] },
        },
      },
    },
  });

  writeJson(path.join(projectRoot, '.mcp.json'), {
    mcpServers: {
      filesystem: {
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-filesystem', '.'],
      },
    },
  });

  writeSkill(path.join(homeDir, '.claude', 'skills'), 'code-review', '---\nname: Code Review\n---\n# Review\n');

  const scan = await scanImportAsync({
    sourcePreset: 'claude',
    homeDir,
    projectRoot,
    destHome,
  });

  assert.equal(scan.mcp.length, 3);
  assert.deepEqual(scan.mcp.map((m) => m.id).sort(), ['filesystem', 'postgres', 'sentry']);
  assert.equal(scan.skills.length, 1);
  assert.equal(scan.skills[0].name, 'code-review');
  assert.equal(scan.skills[0].displayName, 'Code Review');
  assert.equal(JSON.stringify(scan).includes('sntrys_secret'), false);

  const result = await runImport({
    sourcePreset: 'claude',
    homeDir,
    projectRoot,
    destHome,
    userDataDir,
    selectedMcpIds: ['postgres', 'filesystem'],
    selectedSkillIds: [scan.skills[0].id],
  });
  assert.equal(result.ok, true);
  assert.equal(result.skills.length, 1);
  assert.equal(result.skills[0].status, 'copied');
  assert.equal(fs.existsSync(path.join(destHome, 'skills', 'code-review', 'SKILL.md')), true);
});

test('VS Code adapter reads .vscode/mcp.json (servers key) and OS user mcp.json', (t) => {
  const tmp = makeTempDir(t, 'wisle-ide-vscode-');
  const homeDir = path.join(tmp, 'home');
  const projectRoot = path.join(tmp, 'repo');

  const userMcpPath = resolveVscodeUserMcpPath(homeDir, 'linux', {});
  writeJson(userMcpPath, {
    servers: {
      memory: {
        type: 'stdio',
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-memory'],
      },
    },
  });
  writeJson(path.join(projectRoot, '.vscode', 'mcp.json'), {
    servers: {
      docs: {
        type: 'http',
        url: 'https://docs.example.com/mcp',
      },
    },
  });

  const scanned = scanIdePreset('vscode', {
    homeDir,
    projectRoot,
    platform: 'linux',
    env: {},
  });
  assert.equal(scanned.records.length, 2);
  assert.deepEqual(scanned.records.map((r) => r.record.id).sort(), ['docs', 'memory']);

  assert.ok(resolveVscodeUserMcpPath('/Users/alice', 'darwin', {}).endsWith(path.join('Library', 'Application Support', 'Code', 'User', 'mcp.json')));
  assert.ok(resolveVscodeUserMcpPath('C:\\Users\\alice', 'win32', { APPDATA: 'C:\\Users\\alice\\AppData\\Roaming' }).endsWith(path.join('Code', 'User', 'mcp.json')));
});

test('detectIdeSources reports availability counts and parseMcpJsonText rejects invalid entries', (t) => {
  const tmp = makeTempDir(t, 'wisle-ide-detect-');
  const homeDir = path.join(tmp, 'home');
  writeJson(path.join(homeDir, '.cursor', 'mcp.json'), {
    mcpServers: { a: { command: 'node', args: ['a.js'] } },
  });

  const detected = detectIdeSources({ homeDir });
  const cursor = detected.find((d) => d.preset === 'cursor');
  const claude = detected.find((d) => d.preset === 'claude');
  assert.equal(cursor.available, true);
  assert.equal(cursor.mcpCount, 1);
  assert.equal(claude.available, false);

  assert.equal(normalizeExternalMcpEntry('bad', { url: 'ftp://invalid.example.com' }), null);
  const parsed = parseMcpJsonText('not json');
  assert.equal(parsed.ok, false);
});
