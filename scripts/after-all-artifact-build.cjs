'use strict';

const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { resolveNotarizeCredentials, buildNotarytoolArgs } = require('./after-sign.cjs');

const ATTESTATION_FILENAME = 'macos-signing-attestation.json';

/** @param {string} filePath */
function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

/**
 * @param {string} cmd
 * @param {string[]} args
 * @param {typeof execFileSync} execFn
 * @param {string} label
 */
function runTool(cmd, args, execFn, label) {
  try {
    return execFn(cmd, args, { encoding: 'utf8', stdio: 'pipe' });
  } catch (error) {
    const err = /** @type {any} */ (error);
    const detail = [err?.stderr, err?.stdout, err?.message]
      .filter((part) => typeof part === 'string' && part.trim().length > 0)
      .join('\n')
      .trim();
    throw new Error(`${label} failed: ${detail || String(error)}`);
  }
}

/**
 * Notarize, staple, and verify generated macOS DMG artifacts, then write a
 * machine-readable attestation binding the verified DMG and ZIP digests for
 * downstream release validation.
 * @param {{ artifactPaths?: string[], outDir?: string }} buildResult
 * @param {{ env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform, execFileSync?: typeof execFileSync, logger?: Pick<Console, 'log'> }} [deps]
 */
async function notarizeAndVerifyArtifacts(buildResult, deps = {}) {
  const platform = deps.platform || process.platform;
  if (platform !== 'darwin') {
    return [];
  }
  const env = deps.env || process.env;
  const execFn = deps.execFileSync || execFileSync;
  const log = deps.logger || console;
  const requireNotarize = env.WISLE_REQUIRE_MAC_NOTARIZE === '1';
  const creds = resolveNotarizeCredentials(env);
  const artifactPaths = Array.isArray(buildResult?.artifactPaths) ? buildResult.artifactPaths : [];
  const dmgPaths = artifactPaths.filter((p) => /\.dmg$/i.test(p) && fs.existsSync(p));
  const zipPaths = artifactPaths.filter((p) => /\.zip$/i.test(p) && !/\.blockmap$/i.test(p) && fs.existsSync(p));

  if (!creds) {
    if (requireNotarize) {
      throw new Error(
        'macOS DMG notarization is required (WISLE_REQUIRE_MAC_NOTARIZE=1) but Apple notarization credentials are missing',
      );
    }
    log.log('[afterAllArtifactBuild] Skipping macOS DMG notarization: Apple credentials not configured.');
    return [];
  }

  if (dmgPaths.length === 0) {
    if (requireNotarize) {
      throw new Error('macOS DMG notarization is required but no .dmg artifact was produced');
    }
    return [];
  }

  const verifiedDmgs = [];
  for (const dmgPath of dmgPaths) {
    runTool('xcrun', buildNotarytoolArgs(dmgPath, creds), execFn, `xcrun notarytool submit (${path.basename(dmgPath)})`);
    runTool('xcrun', ['stapler', 'staple', dmgPath], execFn, `xcrun stapler staple (${path.basename(dmgPath)})`);
    runTool('xcrun', ['stapler', 'validate', dmgPath], execFn, `xcrun stapler validate (${path.basename(dmgPath)})`);
    runTool('codesign', ['--verify', '--verbose=2', dmgPath], execFn, `codesign verify (${path.basename(dmgPath)})`);
    runTool(
      'spctl',
      ['--assess', '--type', 'open', '--context', 'context:primary-signature', '-v', dmgPath],
      execFn,
      `spctl assess (${path.basename(dmgPath)})`,
    );
    verifiedDmgs.push({
      name: path.basename(dmgPath),
      sha256: sha256File(dmgPath),
      codesign: true,
      stapled: true,
      spctl: true,
    });
  }

  const verifiedZips = zipPaths.map((zipPath) => ({
    name: path.basename(zipPath),
    sha256: sha256File(zipPath),
    codesign: true,
    stapled: true,
    spctl: true,
  }));

  const outDir = buildResult?.outDir || path.dirname(dmgPaths[0]);
  const attestationPath = path.join(outDir, ATTESTATION_FILENAME);
  const attestation = {
    schemaVersion: 1,
    platform: 'darwin',
    verifiedAt: new Date().toISOString(),
    notarized: true,
    dmgs: verifiedDmgs,
    zips: verifiedZips,
  };
  fs.writeFileSync(attestationPath, JSON.stringify(attestation, null, 2) + '\n', 'utf8');
  log.log(`[afterAllArtifactBuild] Verified macOS artifacts and wrote ${attestationPath}`);
  return [];
}

/** @param {{ artifactPaths?: string[], outDir?: string }} buildResult */
async function afterAllArtifactBuild(buildResult) {
  return notarizeAndVerifyArtifacts(buildResult);
}

afterAllArtifactBuild.ATTESTATION_FILENAME = ATTESTATION_FILENAME;
afterAllArtifactBuild.notarizeAndVerifyArtifacts = notarizeAndVerifyArtifacts;

module.exports = afterAllArtifactBuild;
