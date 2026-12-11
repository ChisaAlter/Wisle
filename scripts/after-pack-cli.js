'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

/**
 * Stage the stable unversioned CLI shim and receipt-backed command manager
 * assets under `<resources>/runtime/cli`.
 *
 * @param {{
 *   projectDir: string,
 *   resources: string,
 *   platform: string,
 *   arch: string,
 * }} options
 */
function stageCliCommandRuntime({ projectDir, resources, platform, arch }) {
  const cliRuntime = path.join(resources, 'runtime', 'cli');
  const cliBin = path.join(cliRuntime, 'bin');
  fs.mkdirSync(cliBin, { recursive: true });
  fs.copyFileSync(
    path.join(projectDir, 'src', 'main', 'command-manager-entry.js'),
    path.join(cliRuntime, 'command-manager.js'),
  );
  fs.copyFileSync(
    path.join(projectDir, 'src', 'main', 'command-installation.js'),
    path.join(cliRuntime, 'command-installation.js'),
  );
  fs.copyFileSync(
    path.join(projectDir, 'src', 'main', 'cli', 'dsh-cli-shim.mjs'),
    path.join(cliRuntime, 'dsh-cli-shim.mjs'),
  );
  fs.copyFileSync(
    path.join(projectDir, 'src', 'shared', 'dsh-install-anchor.js'),
    path.join(cliRuntime, 'dsh-install-anchor.js'),
  );
  const appPkg = JSON.parse(fs.readFileSync(path.join(projectDir, 'package.json'), 'utf8'));
  fs.writeFileSync(path.join(cliRuntime, 'version.json'), `${JSON.stringify({ version: appPkg.version })}\n`);
  if (platform === 'darwin') {
    const macShim = path.join(cliBin, 'dsh');
    fs.copyFileSync(path.join(projectDir, 'src', 'main', 'cli', 'dsh'), macShim);
    fs.chmodSync(macShim, 0o755);
    execFileSync('clang', [
      '-std=c11', '-O2', '-Wall', '-Wextra', '-Werror',
      '-arch', arch === 'arm64' ? 'arm64' : 'x86_64',
      path.join(projectDir, 'src', 'main', 'cli', 'link-entry.c'),
      '-o', path.join(cliRuntime, 'link-entry'),
    ], { stdio: 'inherit' });
  } else if (platform === 'win32') {
    fs.copyFileSync(path.join(projectDir, 'src', 'main', 'cli', 'dsh.cmd'), path.join(cliBin, 'dsh.cmd'));
    fs.copyFileSync(path.join(projectDir, 'scripts', 'command-path.ps1'), path.join(cliRuntime, 'command-path.ps1'));
  }
}

module.exports = { stageCliCommandRuntime };
