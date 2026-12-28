'use strict';

const { createHash } = require('node:crypto');
const { gzipSync, gunzipSync } = require('node:zlib');
const { z } = require('zod');
const { createCloudError } = require('../../crypto-envelope');
const { checkSecretFilePath, scanWorkspaceEntries } = require('../security/secret-scanner');

const MB = 1024 * 1024;
const MAX_FILES = 5000;
const MAX_BYTES = 32 * MB;
const MAX_FILE = 8 * MB;
const Digest = z.string().regex(/^[0-9a-f]{64}$/);
const WorkspaceFile = z.object({
  relPath: z.string().min(1).max(1024),
  sha256: Digest,
  bytes: z.number().int().min(0).max(MAX_FILE),
  mode: z.union([z.literal(0o644), z.literal(0o755)]),
  contentBase64: z.string(),
});
const WorkspaceSnapshot = z.object({
  specVersion: z.literal(1),
  projectName: z.string().min(1).max(200),
  workspaceSlug: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/).refine(s => !s.includes('..')),
  excludedRules: z.array(z.string().max(128)).max(256),
  fileCount: z.number().int().min(0).max(MAX_FILES),
  totalBytes: z.number().int().min(0).max(MAX_BYTES),
  workspaceDigest: Digest,
  codec: z.literal('gzip'),
  archiveSha256: Digest,
  archiveBase64: z.string(),
});

/** @param {Buffer | string} data */
function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

/** @param {unknown} ok @param {string} description */
function verify(ok, description) {
  if (!ok) throw createCloudError('VERIFICATION_FAILED', description);
}

/** @param {string} encoded @param {string} expected @param {number} limit */
function decodeBytes(encoded, expected, limit) {
  verify(encoded.length <= Math.ceil(limit / 3) * 4, 'Encoded payload too large');
  const bytes = Buffer.from(encoded, 'base64');
  verify(bytes.length <= limit && bytes.toString('base64') === encoded && sha256(bytes) === expected,
    'Transfer payload failed length or SHA-256 verification');
  return bytes;
}

/** @param {string} name @param {Set<string>} paths */
function validateRelativeFile(name, paths) {
  const segments = name.split('/');
  verify(!/[:\\\0-\x1f]/.test(name) && !segments.some((s) =>
    !s || s === '.' || s === '..' || /[. ]$/.test(s) || /^\.git$|^\.wisle-/i.test(s)
    || /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/i.test(s)), 'Unsafe workspace path');
  if (checkSecretFilePath(name).blocked) {
    throw createCloudError(
      'SECRET_SCAN_BLOCKED',
      `Sensitive workspace file blocked: ${name}`,
      { offendingPaths: [name] },
    );
  }
  const normalized = name.normalize('NFC').toLowerCase();
  verify(!paths.has(normalized), 'Ambiguous workspace path');
  paths.add(normalized);
}

/** @param {Array<z.infer<typeof WorkspaceFile>>} entries */
function digestWorkspace(entries) {
  return sha256(JSON.stringify(entries.map(({ relPath, sha256: hash, bytes, mode }) =>
    ({ relPath, sha256: hash, bytes, mode }))));
}

const InputWorkspace = z.object({
  projectName: z.string().optional(),
  excludedRules: z.array(z.string()).optional(),
  entries: z.array(z.object({
    path: z.string().min(1).max(1024),
    mode: z.number().int().optional(),
    contentBase64: z.string().optional(),
    content: z.union([z.string(), z.instanceof(Buffer)]).optional(),
  })).max(MAX_FILES),
});

/** @param {unknown} raw @param {string} operationId */
function encodeWorkspace(raw, operationId) {
  const workspace = InputWorkspace.parse(raw);
  let totalBytes = 0;
  const paths = new Set();
  const entries = workspace.entries.map((file) => {
    validateRelativeFile(file.path, paths);
    verify(file.contentBase64 != null || file.content != null, 'Missing workspace file');
    const bytes = file.contentBase64 == null
      ? Buffer.from(file.content ?? '') : Buffer.from(file.contentBase64, 'base64');
    verify(file.contentBase64 == null || file.contentBase64 === bytes.toString('base64'), 'Invalid workspace base64');
    totalBytes += bytes.length;
    verify(bytes.length <= MAX_FILE && totalBytes <= MAX_BYTES, 'Workspace exceeds transfer limit');
    return WorkspaceFile.parse({
      relPath: file.path, bytes: bytes.length, sha256: sha256(bytes),
      mode: (file.mode ?? 0) & 0o111 ? 0o755 : 0o644, contentBase64: bytes.toString('base64'),
    });
  }).sort((a, b) => a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0);
  const audit = scanWorkspaceEntries(entries.map((row) =>
    ({ path: row.relPath, content: Buffer.from(row.contentBase64, 'base64') })));
  if (audit.blocked) {
    const offendingPaths = [...new Set(audit.findings.map((f) => f.path).filter(Boolean))];
    const preview = offendingPaths.slice(0, 5).join(', ');
    throw createCloudError(
      'SECRET_SCAN_BLOCKED',
      preview
        ? `Workspace contains sensitive material in: ${preview}`
        : 'Workspace contains sensitive material',
      { offendingPaths, findingsCount: audit.findings.length },
    );
  }
  const archive = gzipSync(JSON.stringify({ entries }), { level: 3 });
  verify(archive.length <= MAX_BYTES, 'Workspace archive too large');
  return WorkspaceSnapshot.parse({
    specVersion: 1, projectName: workspace.projectName || 'Workspace',
    workspaceSlug: `project-${sha256(operationId).slice(0, 24)}`,
    excludedRules: workspace.excludedRules || [], fileCount: entries.length, totalBytes,
    workspaceDigest: digestWorkspace(entries), codec: 'gzip',
    archiveSha256: sha256(archive), archiveBase64: archive.toString('base64'),
  });
}

/** @param {unknown} raw */
function decodeWorkspace(raw) {
  const snapshot = WorkspaceSnapshot.parse(raw);
  const archive = decodeBytes(snapshot.archiveBase64, snapshot.archiveSha256, MAX_BYTES);
  const unpacked = gunzipSync(archive, { maxOutputLength: 48 * MB });
  const { entries } = z.object({ entries: z.array(WorkspaceFile).max(MAX_FILES) }).parse(JSON.parse(unpacked.toString()));
  verify(entries.length === snapshot.fileCount && digestWorkspace(entries) === snapshot.workspaceDigest,
    'Workspace manifest mismatch');
  const paths = new Set();
  let total = 0;
  const files = entries.map((row, index) => {
    validateRelativeFile(row.relPath, paths);
    if (index) verify(entries[index - 1].relPath < row.relPath, 'Invalid workspace order');
    const content = decodeBytes(row.contentBase64, row.sha256, row.bytes);
    total += content.length;
    verify(content.length === row.bytes && total <= snapshot.totalBytes, 'Workspace file length mismatch');
    return { path: row.relPath, content, mode: row.mode };
  });
  verify(total === snapshot.totalBytes, 'Workspace size mismatch');
  return files;
}

module.exports = { sha256, verify, decodeBytes, encodeWorkspace, decodeWorkspace };
