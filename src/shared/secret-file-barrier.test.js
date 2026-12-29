'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  SECRET_ENV_FILE_EXEMPT_NAMES,
  SENSITIVE_CREDENTIAL_SEGMENTS,
  isSecretEnvFileName,
  isSensitivePathSegment,
  hasSensitivePathSegment,
  isSensitiveSecretPath,
} = require('./secret-file-barrier');

test('isSecretEnvFileName detects .env and .env.* case-insensitively while exempting safe templates', () => {
  const blocked = [
    '.env',
    '.ENV',
    '.Env',
    '.env.',
    '.env ',
    '.ENV ',
    '.env.local',
    '.ENV.LOCAL',
    '.Env.Production',
    '.env.development.local',
    '.env.secret',
    '.env.example.local',
    '.env.defaults.prod',
  ];
  for (const name of blocked) {
    assert.equal(isSecretEnvFileName(name), true, `must block ${name}`);
  }

  const allowed = [
    '.env.example',
    '.ENV.EXAMPLE',
    '.Env.Example',
    '.env.sample',
    '.ENV.SAMPLE',
    '.env.template',
    '.Env.Template',
    '.env.dist',
    '.ENV.DIST',
    '.env.defaults',
    '.ENV.DEFAULTS',
    '.Env.Defaults',
    'env.txt',
    '.envrc',
    'my.env',
    'dotenv',
    '',
    null,
    undefined,
    42,
  ];
  for (const name of allowed) {
    assert.equal(isSecretEnvFileName(name), false, `must allow ${String(name)}`);
  }
  assert.equal(SECRET_ENV_FILE_EXEMPT_NAMES.has('.env.defaults'), true);
});

test('isSensitivePathSegment and hasSensitivePathSegment unify .ssh, .aws, .gnupg, .kube, and .env* across separators and case', () => {
  for (const seg of ['.ssh', '.SSH', '.aws', '.AWS', '.gnupg', '.GNUPG', '.kube', '.KUBE', '.kube.', '.ssh ', '.env', '.ENV', '.Env.local']) {
    assert.equal(isSensitivePathSegment(seg), true, `segment ${seg} must be sensitive`);
  }
  for (const seg of ['.env.example', '.ENV.DEFAULTS', 'src', 'ssh', 'kube-system', '.kubernetes', '.aws-sam', '.gitignore', '']) {
    assert.equal(isSensitivePathSegment(seg), false, `segment ${seg} must be allowed`);
  }

  const blockedPaths = [
    '.env',
    '.ENV',
    'apps/web/.Env.local',
    'apps\\web\\.ENV.PRODUCTION',
    '.kube/config',
    'infra/.KUBE/config',
    'C:\\Users\\alice\\.kube\\config',
    '/home/alice/.ssh/id_ed25519',
    'deploy/.AWS/credentials',
    'keys/.gnupg/secring.gpg',
  ];
  for (const p of blockedPaths) {
    assert.equal(hasSensitivePathSegment(p), true, `path ${p} must be blocked`);
  }

  const safePaths = [
    'src/index.js',
    'apps/web/.env.example',
    'apps\\web\\.ENV.DEFAULTS',
    'docs/kube/README.md',
    'infra/aws/main.tf',
    'scripts/ssh-helper.sh',
  ];
  for (const p of safePaths) {
    assert.equal(hasSensitivePathSegment(p), false, `path ${p} must be allowed`);
  }
  assert.deepEqual([...SENSITIVE_CREDENTIAL_SEGMENTS].sort(), ['.aws', '.gnupg', '.kube', '.ssh']);
});

test('isSensitiveSecretPath catches home credential directories and nested secret paths on POSIX and Win32', () => {
  assert.equal(isSensitiveSecretPath('/home/alice/.kube/config', { homeDir: '/home/alice', platform: 'linux' }), true);
  assert.equal(isSensitiveSecretPath('/home/alice/.ssh/id_rsa', { homeDir: '/home/alice', platform: 'linux' }), true);
  assert.equal(isSensitiveSecretPath('/work/proj/.ENV', { homeDir: '/home/alice', platform: 'linux' }), true);
  assert.equal(isSensitiveSecretPath('/work/proj/.env.defaults', { homeDir: '/home/alice', platform: 'linux' }), false);
  assert.equal(
    isSensitiveSecretPath('C:\\Users\\Alice\\.KUBE\\config', { homeDir: 'C:\\Users\\Alice', platform: 'win32' }),
    true,
  );
  assert.equal(
    isSensitiveSecretPath('C:\\Projects\\App\\.Env.Local', { homeDir: 'C:\\Users\\Alice', platform: 'win32' }),
    true,
  );
  assert.equal(
    isSensitiveSecretPath('C:\\Projects\\App\\.ENV.SAMPLE', { homeDir: 'C:\\Users\\Alice', platform: 'win32' }),
    false,
  );
  assert.equal(isSensitiveSecretPath(''), false);
  assert.equal(isSensitiveSecretPath(null), false);
});
