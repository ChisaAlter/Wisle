'use strict';

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { withOwnedTempDir } = require('../src/shared/fs-safe');

/**
 * Resolve Apple notarization credentials from environment variables.
 * Supports App Store Connect API key (preferred) or Apple ID + app-specific password.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ mode: 'api-key', keyPath: string, keyId: string, issuer: string } | { mode: 'apple-id', appleId: string, password: string, teamId: string } | null}
 */
function resolveNotarizeCredentials(env = process.env) {
  const apiKey = String(env.APPLE_API_KEY || '').trim();
  const apiKeyId = String(env.APPLE_API_KEY_ID || '').trim();
  const apiIssuer = String(env.APPLE_API_ISSUER || '').trim();
  if (apiKey && apiKeyId && apiIssuer) {
    return { mode: 'api-key', keyPath: apiKey, keyId: apiKeyId, issuer: apiIssuer };
  }
  const appleId = String(env.APPLE_ID || '').trim();
  const password = String(env.APPLE_APP_SPECIFIC_PASSWORD || '').trim();
  const teamId = String(env.APPLE_TEAM_ID || '').trim();
  if (appleId && password && teamId) {
    return { mode: 'apple-id', appleId, password, teamId };
  }
  return null;
}

/**
 * Build `xcrun notarytool submit` arguments for the resolved credentials.
 * @param {string} targetPath
 * @param {NonNullable<ReturnType<typeof resolveNotarizeCredentials>>} creds
 * @returns {string[]}
 */
function buildNotarytoolArgs(targetPath, creds) {
  if (creds.mode === 'api-key') {
    return [
      'notarytool', 'submit', targetPath,
      '--key', creds.keyPath,
      '--key-id', creds.keyId,
      '--issuer', creds.issuer,
      '--wait',
    ];
  }
  return [
    'notarytool', 'submit', targetPath,
    '--apple-id', creds.appleId,
    '--password', creds.password,
    '--team-id', creds.teamId,
    '--wait',
  ];
}

/**
 * Run a macOS signing/notarization tool and surface stderr/stdout on failure.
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
 * Verify code signature, submit to Apple notarization, staple ticket, and assess with Gatekeeper.
 * @param {any} context - electron-builder afterSign context
 * @param {{ env?: NodeJS.ProcessEnv, execFileSync?: typeof execFileSync, logger?: Pick<Console, 'log'> }} [deps]
 */
async function notarizeAndVerifyApp(context, deps = {}) {
  if (!context || context.electronPlatformName !== 'darwin') {
    return { skipped: true, reason: 'non-darwin' };
  }
  const env = deps.env || process.env;
  const execFn = deps.execFileSync || execFileSync;
  const log = deps.logger || console;
  const requireNotarize = env.WISLE_REQUIRE_MAC_NOTARIZE === '1';
  const creds = resolveNotarizeCredentials(env);

  if (!creds) {
    if (requireNotarize) {
      throw new Error(
        'macOS notarization is required (WISLE_REQUIRE_MAC_NOTARIZE=1) but Apple notarization credentials are missing',
      );
    }
    log.log('[afterSign] Skipping macOS notarization: Apple credentials not configured.');
    return { skipped: true, reason: 'missing-credentials' };
  }

  const productFilename = context.packager?.appInfo?.productFilename || 'Wisle';
  const appPath = path.join(context.appOutDir, `${productFilename}.app`);
  if (!fs.existsSync(appPath)) {
    throw new Error(`macOS app bundle not found for notarization: ${appPath}`);
  }

  // 1. Verify Developer ID signature before submitting to Apple.
  runTool('codesign', ['--verify', '--deep', '--strict', '--verbose=2', appPath], execFn, 'codesign verify');

  // 2. Archive the .app bundle into a temporary zip for notarytool submission.
  await withOwnedTempDir('wisle-notarize-', async (tempDir) => {
    const archivePath = path.join(tempDir, `${productFilename}.zip`);
    runTool('ditto', ['-c', '-k', '--keepParent', appPath, archivePath], execFn, 'ditto archive');
    runTool('xcrun', buildNotarytoolArgs(archivePath, creds), execFn, 'xcrun notarytool submit (app)');
  });

  // 3. Staple and validate the notarization ticket on the .app bundle.
  runTool('xcrun', ['stapler', 'staple', appPath], execFn, 'xcrun stapler staple (app)');
  runTool('xcrun', ['stapler', 'validate', appPath], execFn, 'xcrun stapler validate (app)');

  // 4. Verify Gatekeeper acceptance.
  runTool('spctl', ['--assess', '--type', 'execute', '--verbose=4', appPath], execFn, 'spctl assess (app)');

  log.log(`[afterSign] Notarized, stapled, and verified ${appPath}`);
  return { skipped: false, appPath, mode: creds.mode };
}

/**
 * electron-builder afterSign entry point.
 * @param {object} context
 */
async function afterSign(context) {
  return notarizeAndVerifyApp(context);
}

afterSign.resolveNotarizeCredentials = resolveNotarizeCredentials;
afterSign.buildNotarytoolArgs = buildNotarytoolArgs;
afterSign.notarizeAndVerifyApp = notarizeAndVerifyApp;

module.exports = afterSign;
