'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const YAML = require('yaml');
const { requirePrerequisite } = require('../../scripts/lib/test-prerequisites.cjs');
const { removeTreeSync } = require('../shared/fs-safe');

const {
  validateBundlePluginSpec,
  validateBundleSkill,
  copySkillDirAtomic,
  inspectWorkspaceBundle,
  applyWorkspaceBundle,
  exportWorkspaceBundle,
} = require('./workspace-bundle');

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => removeTreeSync(dir));
  return dir;
}

function writeFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function linkDirectory(target, link) {
  fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
}

function linkFile(t, target, link) {
  try {
    fs.symlinkSync(target, link, 'file');
    return true;
  } catch (error) {
    if (process.platform !== 'win32' || error.code !== 'EPERM') throw error;
    return requirePrerequisite(t, false, 'file-symlink creation unavailable (EPERM)');
  }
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
  assert.equal(validateBundlePluginSpec({ name: '@another-scope/dsh-im', spec: '1.0.0' }).valid, false);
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
      { name: '@another-scope/dsh-im', version: '0.1.0' },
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

test('inspectWorkspaceBundle and applyWorkspaceBundle reject symlinked .dsh/bundle.yaml without leaking rawYaml', async (t) => {
  const tmp = makeTempDir(t, 'wisle-bundle-symlink-read-');
  const projectRoot = path.join(tmp, 'repo');
  const dshHome = path.join(tmp, 'dsh-home');
  const outsideFile = path.join(tmp, 'secret.txt');
  const marker = 'CANARY_SECRET_MARKER_DO_NOT_LEAK';
  fs.mkdirSync(path.join(projectRoot, '.dsh'), { recursive: true });
  fs.mkdirSync(dshHome, { recursive: true });
  fs.writeFileSync(outsideFile, `version: 1\nname: ${marker}\n`, 'utf8');

  // 1. .dsh/bundle.yaml is a symlink pointing outside projectRoot
  const bundleLink = path.join(projectRoot, '.dsh', 'bundle.yaml');
  if (!linkFile(t, outsideFile, bundleLink)) return;

  const inspected = inspectWorkspaceBundle({ projectRoot, dshHome });
  assert.equal(inspected.ok, false);
  assert.equal(inspected.error, 'unsafe-bundle-path');
  assert.equal(inspected.rawYaml, '');
  assert.equal(String(inspected.rawYaml || '').includes(marker), false);

  const applied = await applyWorkspaceBundle({ projectRoot, dshHome, confirmed: true });
  assert.equal(applied.ok, false);
  assert.equal(applied.error, 'unsafe-bundle-path');
  assert.equal(applied.rawYaml, '');

  // 2. .dsh/bundle.yaml is a dangling symlink
  fs.unlinkSync(bundleLink);
  fs.symlinkSync(path.join(tmp, 'does-not-exist.yaml'), bundleLink);
  const danglingInspect = inspectWorkspaceBundle({ projectRoot, dshHome });
  assert.equal(danglingInspect.ok, false);
  assert.equal(danglingInspect.error, 'unsafe-bundle-path');
  assert.equal(danglingInspect.rawYaml, '');
});

test('inspection and application reject a linked .dsh even without file symlink privileges', async (t) => {
  const tmp = makeTempDir(t, 'wisle-bundle-linked-dir-');
  const projectRoot = path.join(tmp, 'repo');
  const dshHome = path.join(tmp, 'dsh-home');
  fs.mkdirSync(projectRoot);
  fs.mkdirSync(dshHome);
  const outsideDir = path.join(tmp, 'outside-dsh');
  writeFile(path.join(outsideDir, 'bundle.yaml'), 'version: 1\nname: CANARY_SECRET_MARKER_DO_NOT_LEAK\n');
  linkDirectory(outsideDir, path.join(projectRoot, '.dsh'));

  const dirLinkInspect = inspectWorkspaceBundle({ projectRoot, dshHome });
  assert.equal(dirLinkInspect.ok, false);
  assert.equal(dirLinkInspect.error, 'unsafe-bundle-path');
  assert.equal(dirLinkInspect.rawYaml, '');

  const dirLinkApply = await applyWorkspaceBundle({ projectRoot, dshHome, confirmed: true });
  assert.equal(dirLinkApply.ok, false);
  assert.equal(dirLinkApply.error, 'unsafe-bundle-path');
  assert.equal(dirLinkApply.rawYaml, '');
});

test('exportWorkspaceBundle refuses a linked or non-directory .dsh', (t) => {
  const tmp = makeTempDir(t, 'wisle-bundle-symlink-export-');
  const projectRoot = path.join(tmp, 'repo');
  const dshHome = path.join(tmp, 'dsh-home');
  const outsideDir = path.join(tmp, 'outside-dir');
  fs.mkdirSync(projectRoot, { recursive: true });
  fs.mkdirSync(dshHome, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  // 1. .dsh is a symlink to outsideDir
  linkDirectory(outsideDir, path.join(projectRoot, '.dsh'));
  const expDirLink = exportWorkspaceBundle({ projectRoot, dshHome, name: 'canary-export', write: true });
  assert.equal(expDirLink.ok, false);
  assert.equal(expDirLink.error, 'unsafe-bundle-path');
  assert.equal(expDirLink.yaml, '');
  assert.equal(fs.existsSync(path.join(outsideDir, 'bundle.yaml')), false);

  // 2. .dsh is a regular file (not a directory)
  fs.unlinkSync(path.join(projectRoot, '.dsh'));
  fs.writeFileSync(path.join(projectRoot, '.dsh'), 'not-a-directory', 'utf8');
  const expFileDsh = exportWorkspaceBundle({ projectRoot, dshHome, name: 'canary-export', write: true });
  assert.equal(expFileDsh.ok, false);
  assert.equal(expFileDsh.error, 'unsafe-bundle-path');
  assert.equal(expFileDsh.yaml, '');
});

test('exportWorkspaceBundle refuses a linked bundle.yaml', (t) => {
  const tmp = makeTempDir(t, 'wisle-bundle-linked-file-');
  const projectRoot = path.join(tmp, 'repo');
  const dshHome = path.join(tmp, 'dsh-home');
  const outsideTarget = path.join(tmp, 'existing.yaml');
  fs.mkdirSync(dshHome);
  fs.writeFileSync(outsideTarget, 'ORIGINAL_CONTENT', 'utf8');
  fs.mkdirSync(path.join(projectRoot, '.dsh'), { recursive: true });
  if (!linkFile(t, outsideTarget, path.join(projectRoot, '.dsh', 'bundle.yaml'))) return;
  const expFileLink = exportWorkspaceBundle({ projectRoot, dshHome, name: 'canary-export', write: true });
  assert.equal(expFileLink.ok, false);
  assert.equal(expFileLink.error, 'unsafe-bundle-path');
  assert.equal(expFileLink.yaml, '');
  assert.equal(fs.readFileSync(outsideTarget, 'utf8'), 'ORIGINAL_CONTENT');
});

test('validateBundleSkill and applyWorkspaceBundle reject escaping or symlinked skill directories and nested symlinks', async (t) => {
  const tmp = makeTempDir(t, 'wisle-bundle-symlink-skill-');
  const projectRoot = path.join(tmp, 'repo');
  const dshHome = path.join(tmp, 'dsh-home');
  const outsideSkill = path.join(tmp, 'outside-skill');
  const outsideSecret = path.join(tmp, 'secret.txt');
  fs.mkdirSync(path.join(projectRoot, '.dsh', 'skills'), { recursive: true });
  fs.mkdirSync(dshHome, { recursive: true });
  writeFile(path.join(outsideSkill, 'SKILL.md'), '---\nname: Outside\n---\n');
  fs.writeFileSync(outsideSecret, 'SECRET_DATA', 'utf8');

  // 1. Skill directory itself is a symlink pointing outside projectRoot
  linkDirectory(outsideSkill, path.join(projectRoot, '.dsh', 'skills', 'canary-skill'));
  const valEscape = validateBundleSkill({ id: 'canary-skill', source: './.dsh/skills/canary-skill' }, projectRoot);
  assert.equal(valEscape.valid, false);
  assert.ok(valEscape.error === 'skill-path-outside-project' || valEscape.error === 'unsafe-project-skill-path');

  // 2. Skill directory is a symlink pointing inside projectRoot (still rejected)
  const internalRealSkill = path.join(projectRoot, 'real-skill');
  writeFile(path.join(internalRealSkill, 'SKILL.md'), '---\nname: Real\n---\n');
  linkDirectory(internalRealSkill, path.join(projectRoot, '.dsh', 'skills', 'internal-link-skill'));
  const valInternalLink = validateBundleSkill({ id: 'internal-link-skill', source: './.dsh/skills/internal-link-skill' }, projectRoot);
  assert.equal(valInternalLink.valid, false);
  assert.equal(valInternalLink.error, 'unsafe-project-skill-path');

  // 3. Skill directory contains a nested symlink pointing outside projectRoot
  const nestedSymlinkSkill = path.join(projectRoot, '.dsh', 'skills', 'nested-link-skill');
  writeFile(path.join(nestedSymlinkSkill, 'SKILL.md'), '---\nname: Nested\n---\n');
  fs.mkdirSync(path.join(nestedSymlinkSkill, 'sub'), { recursive: true });
  if (process.platform === 'win32') linkDirectory(outsideSkill, path.join(nestedSymlinkSkill, 'sub', 'linked-skill'));
  else fs.symlinkSync(outsideSecret, path.join(nestedSymlinkSkill, 'sub', 'leak.txt'));

  writeFile(path.join(projectRoot, '.dsh', 'bundle.yaml'), YAML.stringify({
    version: 1,
    skills: [
      { id: 'canary-skill', source: './.dsh/skills/canary-skill' },
      { id: 'nested-link-skill', source: './.dsh/skills/nested-link-skill' },
    ],
  }));

  const appliedEscape = await applyWorkspaceBundle({
    projectRoot,
    dshHome,
    confirmed: true,
    selectedSkills: ['canary-skill'],
  });
  assert.equal(appliedEscape.ok, false);
  assert.equal(fs.existsSync(path.join(dshHome, 'skills', 'canary-skill')), false);

  const appliedNested = await applyWorkspaceBundle({
    projectRoot,
    dshHome,
    confirmed: true,
    selectedSkills: ['nested-link-skill'],
  });
  assert.equal(appliedNested.ok, false);
  assert.equal(appliedNested.skills[0].status, 'failed');
  assert.equal(appliedNested.skills[0].error, 'unsafe-skill-symlink');
  assert.equal(fs.existsSync(path.join(dshHome, 'skills', 'nested-link-skill')), false);
});

test('copySkillDirAtomic rejects symlinked source, nested symlinks, out-of-project source, and symlinked destination chains', (t) => {
  const tmp = makeTempDir(t, 'wisle-bundle-copy-skill-');
  const projectRoot = path.join(tmp, 'repo');
  const dshHome = path.join(tmp, 'dsh-home');
  const destSkillsRoot = path.join(dshHome, 'skills');
  const outsideSkill = path.join(tmp, 'outside-skill');
  const outsideDest = path.join(tmp, 'outside-dest');
  fs.mkdirSync(projectRoot, { recursive: true });
  fs.mkdirSync(dshHome, { recursive: true });
  fs.mkdirSync(outsideDest, { recursive: true });
  writeFile(path.join(outsideSkill, 'SKILL.md'), '---\nname: Outside\n---\n');

  // 1. Source outside projectRoot
  assert.throws(
    () => copySkillDirAtomic(outsideSkill, path.join(destSkillsRoot, 'outside'), { projectRoot, destSkillsRoot }),
    /skill-path-outside-project/,
  );

  // 2. Source is a symlink
  const linkedSource = path.join(projectRoot, 'skills', 'linked');
  fs.mkdirSync(path.dirname(linkedSource), { recursive: true });
  linkDirectory(outsideSkill, linkedSource);
  assert.throws(
    () => copySkillDirAtomic(linkedSource, path.join(destSkillsRoot, 'linked'), { projectRoot, destSkillsRoot }),
    /skill-path-outside-project|unsafe-skill-symlink/,
  );

  // 3. Valid project skill with nested symlink fails and leaves no destination
  const nestedSkill = path.join(projectRoot, 'skills', 'with-link');
  writeFile(path.join(nestedSkill, 'SKILL.md'), '---\nname: With Link\n---\n');
  if (process.platform === 'win32') linkDirectory(outsideSkill, path.join(nestedSkill, 'extra'));
  else fs.symlinkSync(path.join(outsideSkill, 'SKILL.md'), path.join(nestedSkill, 'extra.md'));
  assert.throws(
    () => copySkillDirAtomic(nestedSkill, path.join(destSkillsRoot, 'with-link'), { projectRoot, destSkillsRoot }),
    /unsafe-skill-symlink/,
  );
  assert.equal(fs.existsSync(path.join(destSkillsRoot, 'with-link')), false);

  // 4. Destination skills root is a symlink pointing outside dshHome
  const cleanSkill = path.join(projectRoot, 'skills', 'clean');
  writeFile(path.join(cleanSkill, 'SKILL.md'), '---\nname: Clean\n---\n');
  removeTreeSync(destSkillsRoot);
  linkDirectory(outsideDest, destSkillsRoot);
  assert.throws(
    () => copySkillDirAtomic(cleanSkill, path.join(destSkillsRoot, 'clean'), { projectRoot, destSkillsRoot }),
    /unsafe-skill-dest/,
  );
  assert.equal(fs.existsSync(path.join(outsideDest, 'clean')), false);

  // 5. Normal copy succeeds when both source and destination are link-free
  fs.unlinkSync(destSkillsRoot);
  copySkillDirAtomic(cleanSkill, path.join(destSkillsRoot, 'clean'), { projectRoot, destSkillsRoot });
  assert.equal(fs.existsSync(path.join(destSkillsRoot, 'clean', 'SKILL.md')), true);

  // Replacing a previous skill removes its link, never the old linked source.
  linkDirectory(outsideSkill, path.join(destSkillsRoot, 'clean', 'linked'));
  copySkillDirAtomic(cleanSkill, path.join(destSkillsRoot, 'clean'), { projectRoot, destSkillsRoot });
  assert.equal(fs.existsSync(path.join(destSkillsRoot, 'clean', 'linked')), false);
  assert.equal(fs.readFileSync(path.join(outsideSkill, 'SKILL.md'), 'utf8'), '---\nname: Outside\n---\n');
});
