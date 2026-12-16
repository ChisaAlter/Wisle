'use strict';

// Three-layout CJS loader for canonical `vendor/dsh-shared/lib/secret-redactor.cjs`:
// - Dev / tests: `<repo>/vendor/dsh-shared/lib/secret-redactor.cjs`
// - Packaged Electron (`app.asar` + `extraResources`): `<resourcesPath>/vendor/dsh-shared/lib/secret-redactor.cjs`
// - Packaged `app.asar.unpacked` worker threads (no `process.resourcesPath`): `<resources>/app.asar.unpacked/src/shared -> ../../../vendor/dsh-shared/lib/secret-redactor.cjs`
const fs = require('node:fs');
const path = require('node:path');

const candidates = [
  path.join(__dirname, '..', '..', 'vendor', 'dsh-shared', 'lib', 'secret-redactor.cjs'),
  ...(typeof process.resourcesPath === 'string' && process.resourcesPath
    ? [path.join(process.resourcesPath, 'vendor', 'dsh-shared', 'lib', 'secret-redactor.cjs')]
    : []),
  path.join(__dirname, '..', '..', '..', 'vendor', 'dsh-shared', 'lib', 'secret-redactor.cjs'),
];

const target = candidates.find((candidate) => fs.existsSync(candidate));
if (!target) {
  throw new Error(
    `secret-redactor: unable to locate vendor/dsh-shared/lib/secret-redactor.cjs; checked:\n  ${candidates.join('\n  ')}`,
  );
}

/** @type {{ REDACTED_MARKER: string, SECRET_KEY_NAME_RE: RegExp, redactText: (raw: unknown, options?: { profile?: 'tool-output' | 'memory' | 'audit', marker?: string, extraSecrets?: string[] }) => { ok: boolean, text: string, redacted: boolean, matchCount: number }, redactValue: (value: unknown, options?: { profile?: 'tool-output' | 'memory' | 'audit', marker?: string, extraSecrets?: string[], maxDepth?: number, maxArrayLength?: number }) => unknown }} */
const redactor = require(target);

module.exports = {
  REDACTED_MARKER: redactor.REDACTED_MARKER,
  SECRET_KEY_NAME_RE: redactor.SECRET_KEY_NAME_RE,
  redactText: redactor.redactText,
  redactValue: redactor.redactValue,
};
