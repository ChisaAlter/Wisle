'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const YAML = require('yaml');

const {
  validateBundlePluginSpec,
  validateBundleSkill,
  inspectWorkspaceBundle,
  applyWorkspaceBundle,
  exportWorkspaceBundle,
} = require('./workspace-bundle');

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

test('validateBundlePluginSpec accepts pinned npm and github specs and rejects unsafe/dropped specs', () => {
  const npmOk = validateBundlePluginSpec({ name: 'dsh-composer-expand', spec: '^1.2.3' });
  assert.equal(npmOk.valid, true);
  assert.equal(npmOk.reinstallSpec, 'dsh-composer-expand@^1.2.3');

  const ghOk = validateBundlePluginSpec({ name: 'dsh-status-rotator', spec: 'github:01Virex/dsh-status-rotator#v0.4.2' });
  assert.equal(ghOk.valid, true);
  assert.equal(ghOk.reinstallSpec, 'github:01Virex/dsh-status-rotator#v0.4.2');

  assert.equal(validateBundlePluginSpec({ name: 'evil', spec: 'file:../evil' }).valid, false);
  assert.equal(validateBundlePluginSpec({ name: 'evil', spec: 'link:/tmp/evil' }).valid, false);
  assert.equal(validateBundlePluginSpec({ name: 'evil', spec: 'https://evil.example/pkg.tgz' }).valid, false);
  assert.equal(validateBundlePluginSpec({ name: 'evil', spec: 'latest' }).valid, false);
  assert.equal(validateBundlePluginSpec({ name: '@dsh-external/dsh-genui', spec: '1.0.0' }).valid, false);
});

test('validateBundleSkill confines project paths and validates GitHub skill sources', (t) => {
  const root = makeTempDir(t, 'wisle-bundle-skill-');
  const projOk = validateBundleSkill({ id: 'review', source: './skills/review' }, root);
  assert.equal(projOk.valid, true);
  assert.equal(projOk.sourceType, 'project');

  const ghOk = validateBundleSkill({ id: 'audit', source: 'github:acme/skills#security/audit' }, root);
  assert.equal(ghOk.valid, true);
  assert.equal(ghOk.sourceType, 'github');
  assert.deepEqual(ghOk.github, { owner: 'acme', repo: 'skills', subpath: 'security/audit' });

  assert.equal(validateBundleSkill({ id: 'escape', source: '../../etc/passwd' }, root).valid, false);
  assert.equal(validateBundleSkill({ id: 'abs', source: '/etc/passwd' }, root).valid, false);
  assert.equal(validateBundleSkill({ id: 'badgh', source: 'github:acme/skills#../escape' }, root).valid, false);
});

test('inspectWorkspaceBundle diffs installed vs missing items and masks env values', (t) => {
  const tmp = makeTempDir(t, 'wisle-bundle-inspect-');
  const projectRoot = path.join(tmp, 'repo');
  const dshHome = path.join(tmp, 'dsh-home');
  fs.mkdirSync(dshHome, { recursive: true });

  writeFile(path.join(projectRoot, '.dsh', 'bundle.yaml'), YAML.stringify({
    version: 1,
    name: 'team-bundle',
    plugins: [
      { name: 'dsh-composer-expand', spec: '^1.2.0' },
      { name: 'dsh-status-rotator', spec: 'github:01Virex/dsh-status-rotator#v0.4.2' },
    ],
    skills: [
      { id: 'code-review', name: 'Code Review', source: './skills/code-review' },
      { id: 'sec-audit', name: 'Security Audit', source: 'github:acme/skills#sec-audit' },
    ],
    mcpServers: [
      {
        id: 'github',
        name: 'GitHub MCP',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-github'],
        env: { GITHUB_TOKEN: '${GITHUB_TOKEN}' },
      },
      {
        id: 'linear',
        name: 'Linear MCP',
        transport: 'streamable-http',
        url: 'https://mcp.linear.app/sse',
        headers: { Authorization: 'Bearer ${LINEAR_API_KEY}' },
      },
    ],
  }));

  // Pre-install one skill and one MCP server
  writeFile(path.join(dshHome, 'skills', 'code-review', 'SKILL.md'), '---\nname: Code Review\n---\n');
  writeFile(path.join(dshHome, 'mcp-servers.yaml'), YAML.stringify({
    servers: [{ id: 'github', serverName: 'GitHub MCP', enabled: true, transport: 'stdio', command: 'npx' }],
  }));

  const diff = inspectWorkspaceBundle({
    projectRoot,
    dshHome,
    installedPlugins: [{ name: 'dsh-composer-expand', version: '1.2.0' }],
    env: { GITHUB_TOKEN: 'ghp_secret_must_not_leak' },
  });

  assert.equal(diff.ok, true);
  assert.equal(diff.exists, true);
  assert.equal(diff.summary.total, 6);
  assert.equal(diff.summary.installed, 3);
  assert.equal(diff.summary.missing, 3);

  assert.equal(diff.plugins.find((p) => p.name === 'dsh-composer-expand').status, 'installed');
  assert.equal(diff.plugins.find((p) => p.name === 'dsh-status-rotator').status, 'missing');
  assert.equal(diff.skills.find((s) => s.id === 'code-review').status, 'installed');
  assert.equal(diff.skills.find((s) => s.id === 'sec-audit').status, 'missing');
  assert.equal(diff.mcpServers.find((m) => m.id === 'github').status, 'installed');
  assert.equal(diff.mcpServers.find((m) => m.id === 'linear').status, 'missing');

  const ghEnv = diff.requiredEnvVars.find((v) => v.name === 'GITHUB_TOKEN');
  const linEnv = diff.requiredEnvVars.find((v) => v.name === 'LINEAR_API_KEY');
  assert.equal(ghEnv.isSet, true);
  assert.equal(linEnv.isSet, false);
  assert.equal(JSON.stringify(diff).includes('ghp_secret_must_not_leak'), false);
});

test('applyWorkspaceBundle requires explicit confirmation and orchestrates plugins, skills, and MCP servers', async (t) => {
  const tmp = makeTempDir(t, 'wisle-bundle-apply-');
  const projectRoot = path.join(tmp, 'repo');
  const dshHome = path.join(tmp, 'dsh-home');
  fs.mkdirSync(dshHome, { recursive: true });

  writeFile(path.join(projectRoot, 'skills', 'local-skill', 'SKILL.md'), '---\nname: Local Skill\n---\n# Hi\n');
  writeFile(path.join(projectRoot, '.dsh', 'bundle.yaml'), YAML.stringify({
    version: 1,
    plugins: [
      { name: 'dsh-composer-expand', spec: '^1.2.0' },
      { name: 'bad-local', spec: 'file:../evil' },
    ],
    skills: [
      { id: 'local-skill', source: './skills/local-skill' },
      { id: 'remote-skill', source: 'github:acme/skills#remote' },
    ],
    mcpServers: [
      {
        id: 'linear',
        name: 'Linear',
        transport: 'streamable-http',
        url: 'https://mcp.linear.app/sse',
        headers: { Authorization: 'Bearer ${LINEAR_API_KEY}' },
      },
    ],
  }));

  // 1. Without confirmed: true, nothing runs
  let pluginCalls = 0;
  const blocked = await applyWorkspaceBundle({
    projectRoot,
    dshHome,
    confirmed: false,
    installPluginFn: async () => { pluginCalls += 1; return { ok: true }; },
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.requiresConfirmation, true);
  assert.equal(pluginCalls, 0);

  // 2. With confirmed: true, valid plugin installs, unsafe plugin is rejected before reaching installer
  const installedSpecs = [];
  const githubSkillCalls = [];
  const applied = await applyWorkspaceBundle({
    projectRoot,
    dshHome,
    confirmed: true,
    envValues: { LINEAR_API_KEY: 'lin_api_real_secret' },
    installPluginFn: async (spec) => {
      installedSpecs.push(spec);
      return { ok: true };
    },
    installGithubSkillFn: async (skill) => {
      githubSkillCalls.push(skill);
      writeFile(path.join(skill.destDir, 'SKILL.md'), '---\nname: Remote\n---\n');
      return { ok: true };
    },
  });

  assert.equal(applied.needsRestart, true);
  assert.deepEqual(installedSpecs, ['dsh-composer-expand@^1.2.0']);
  assert.equal(applied.plugins.find((p) => p.name === 'dsh-composer-expand').status, 'installed');
  assert.equal(applied.plugins.find((p) => p.name === 'bad-local').status, 'rejected');

  assert.equal(applied.skills.find((s) => s.id === 'local-skill').status, 'installed');
  assert.equal(applied.skills.find((s) => s.id === 'remote-skill').status, 'installed');
  assert.equal(githubSkillCalls.length, 1);
  assert.equal(fs.existsSync(path.join(dshHome, 'skills', 'local-skill', 'SKILL.md')), true);

  assert.equal(applied.mcpServers.find((m) => m.id === 'linear').status, 'installed');
  const writtenMcp = YAML.parse(fs.readFileSync(path.join(dshHome, 'mcp-servers.yaml'), 'utf8'));
  assert.equal(writtenMcp.servers[0].headers.Authorization, 'Bearer lin_api_real_secret');
});

test('exportWorkspaceBundle writes valid secret-free .dsh/bundle.yaml with ${ENV_VAR} placeholders', (t) => {
  const tmp = makeTempDir(t, 'wisle-bundle-export-');
  const projectRoot = path.join(tmp, 'repo');
  const dshHome = path.join(tmp, 'dsh-home');
  fs.mkdirSync(projectRoot, { recursive: true });
  fs.mkdirSync(dshHome, { recursive: true });

  writeFile(path.join(projectRoot, '.dsh', 'skills', 'repo-skill', 'SKILL.md'), '---\nname: Repo Skill\n---\n');
  writeFile(path.join(dshHome, 'mcp-servers.yaml'), YAML.stringify({
    servers: [
      {
        id: 'github',
        serverName: 'GitHub MCP',
        enabled: true,
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-github'],
        env: { GITHUB_PERSONAL_ACCESS_TOKEN: 'ghp_raw_secret_token_999' },
      },
      {
        id: 'linear',
        serverName: 'Linear MCP',
        enabled: true,
        transport: 'streamable-http',
        url: 'https://mcp.linear.app/sse',
        headers: { Authorization: 'Bearer lin_raw_bearer_secret_888' },
      },
    ],
  }));

  const exported = exportWorkspaceBundle({
    projectRoot,
    dshHome,
    name: 'exported-bundle',
    installedPlugins: [
      { name: 'dsh-composer-expand', version: '1.4.0' },
      { name: '@dsh-external/dsh-genui', version: '0.1.0' },
    ],
    write: true,
  });

  assert.equal(exported.ok, true);
  assert.equal(exported.counts.plugins, 1);
  assert.equal(exported.counts.skills, 1);
  assert.equal(exported.counts.mcpServers, 2);

  // Zero raw secrets in exported YAML or on disk
  const onDisk = fs.readFileSync(path.join(projectRoot, '.dsh', 'bundle.yaml'), 'utf8');
  assert.equal(onDisk.includes('ghp_raw_secret_token_999'), false);
  assert.equal(onDisk.includes('lin_raw_bearer_secret_888'), false);
  assert.ok(onDisk.includes('${GITHUB_PERSONAL_ACCESS_TOKEN}'));
  assert.ok(onDisk.includes('Bearer ${LINEAR_TOKEN}'));

  const reparsed = inspectWorkspaceBundle({ projectRoot, dshHome, installedPlugins: [{ name: 'dsh-composer-expand', version: '1.4.0' }] });
  assert.equal(reparsed.ok, true);
  assert.equal(reparsed.summary.total, 4);
  assert.equal(reparsed.summary.installed, 4);
  assert.equal(reparsed.summary.missing, 0);
});
