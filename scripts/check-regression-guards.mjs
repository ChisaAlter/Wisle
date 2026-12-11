#!/usr/bin/env node
// Zero-dependency structural gate keeping WhaleIsle's anti-regression system intact
// (runs in CI before `npm ci`; `.cursor/rules` YAML and renderer `knip.json` guards
// live in `scripts/check-project-guards.mjs`):
// 1. Every custom ESLint rule in scripts/eslint-rules/index.mjs has a unit test.
// 2. Retired .i18n.yaml files and internal docs/**/*.en.md duplicates stay out.
// 3. Every active docs/features/*.md card is indexed in docs/features/README.md.
// 4. Every harness-desktop-forks marker carries at least one assertion token.
// 5. Design-language & motion CSS/HTML invariants stay enforced in code.
// 6. Retired HTTP RemoteGateway stack and legacy relay URL stay removed.
// 7. Root AGENTS.md stays concise (<= 512 B), CLAUDE.md/GEMINI.md remain @AGENTS.md shims,
//    and pruned/unauthorized agent rules or skills stay removed.
// 8. .nvmrc satisfies package.json#engines.node.
// 9. No hardcoded personal user paths or real #offer= pairing payloads in host source/docs.
// 10. No cross-layer dependency cycles (SCCs) across production modules, and no stale
//     entries in scripts/layer-boundary-baseline.json.
import { join, posix } from 'node:path';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { repoRoot, fail, walk, rel, isMain, read } from './lib/gate.mjs';
import { assertNodeVersion } from './lib/node-version.mjs';
import { resolveMarkdownTarget, splitMarkdownLink } from './verify-md-links.mjs';

const localRequire = createRequire(import.meta.url);
const MAX_AGENTS_MD_BYTES = 512;
const FORBIDDEN_GLOBAL_AGENT_FILES = [
  '.cursorrules',
  '.windsurfrules',
  '.clinerules',
  '.github/copilot-instructions.md',
];
const LEAK_SCAN_DIRS = ['src', 'scripts', 'tools', 'mobile', 'dsh-acp', '.cursor', '.devin', '.github', 'docs'];
const LEAK_SCAN_EXT_RE = /\.(?:js|mjs|cjs|ts|tsx|jsx|json|md|mdc|yml|yaml|sh|ps1|py|kt|kts|html|css)$/i;
const LEAK_TEST_OR_FIXTURE_RE = /(?:^|\/)(?:[^/]+\.(?:test|spec|fixture)\.[^/]+|[^/]+-test-kit\.[^/]+)$/i;
const WIN_USER_PATH_RE = /[A-Za-z]:[/\\]Users[/\\]([A-Za-z0-9._-]+)/g;
const MAC_USER_PATH_RE = /(?:^|[\s'"`(=])\/Users\/([A-Za-z0-9._-]+)(?=\/|$)/gm;
const OFFER_PAYLOAD_RE = /#offer=[A-Za-z0-9._~%+/=-]{20,}/;
const GENERIC_USER_NAMES = new Set([
  'user', 'username', 'your-user', 'your_user', 'you', 'me', 'alice', 'bob',
  'dev', 'developer', 'demo', 'example', 'runner', 'admin', 'name', 'test',
  'default', 'public',
]);
const LINK_RE = /!?\[[^\]]*\]\(([^)\s]+)\)/g;
const DESIGN_SCAN_DIRS = ['src/renderer', 'src/shared', 'src/whale-ui', 'mobile/web', 'prototypes/boot-page'];
const BOOT_VAR_ALLOWED = new Set([
  'src/renderer/boot.css',
  'src/renderer/boot-tokens.css',
  'src/renderer/boot.html',
  'prototypes/boot-page/boot-prototype.css',
  'prototypes/boot-page/boot-prototype.html',
]);
const SCROLLBAR_ALLOWED = new Set(['src/shared/dsh-webui-tokens.css']);
const RETIRED_HTTP_REMOTE_FILES = [
  'src/main/remote.js',
  'src/main/remote.test.js',
  'src/shared/offer.js',
  'src/shared/relay-frames.js',
  'mobile/web/host/login.js',
  'mobile/web/host/offer.js',
  'mobile/web/host/handshake.js',
  'mobile/web/host/events.js',
];

/** @param {string} text */
function stripFencesAndCode(text) {
  return text
    .replace(/```[\s\S]*?```/g, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/`[^`\n]*`/g, ' ');
}

/**
 * @param {string} root
 * @param {string[]} violations
 */
function checkEslintRulesTested(root, violations) {
  const indexFile = join(root, 'scripts/eslint-rules/index.mjs');
  if (!existsSync(indexFile)) return;
  const source = read(indexFile);
  const block = /rules:\s*\{([\s\S]*?)\}\s*,?\s*\}/.exec(source);
  if (!block) {
    fail(violations, 'scripts/eslint-rules/index.mjs', 'cannot locate exported rules object');
    return;
  }
  const rulesDir = join(root, 'scripts/eslint-rules');
  let corpus = '';
  for (const p of walk(rulesDir)) {
    if (p.endsWith('.test.mjs')) corpus += '\n' + read(p);
  }
  for (const rawLine of block[1].split('\n')) {
    const line = rawLine.replace(/\/\/.*$/, '').trim().replace(/,$/, '');
    if (!line) continue;
    const kv = /^['"]?([a-z0-9-]+)['"]?\s*:\s*([A-Za-z0-9_$]+)$/.exec(line);
    const shorthand = /^([A-Za-z0-9_$]+)$/.exec(line);
    const key = kv ? kv[1] : (shorthand ? shorthand[1] : null);
    const ident = kv ? kv[2] : (shorthand ? shorthand[1] : null);
    if (!key || !ident) continue;
    const covered = corpus.includes(`whaleisle/${key}`)
      || corpus.includes(`'${key}'`)
      || corpus.includes(`"${key}"`)
      || new RegExp(`\\b${ident}\\b`).test(corpus);
    if (!covered) {
      fail(violations, 'scripts/eslint-rules/index.mjs', `custom ESLint rule "${key}" has no test in scripts/eslint-rules/*.test.mjs`);
    }
  }
}

/**
 * @param {string} root
 * @param {string[]} violations
 */
function checkRetiredDocBloat(root, violations) {
  for (const name of readdirSync(root).sort()) {
    if (name.endsWith('.i18n.yaml')) {
      fail(violations, name, 'retired .i18n.yaml metadata must be removed');
    }
  }
  for (const p of walk(join(root, '.github'))) {
    if (p.endsWith('.i18n.yaml')) {
      fail(violations, rel(root, p), 'retired .i18n.yaml metadata must be removed');
    }
  }
  for (const p of walk(join(root, 'docs'))) {
    const r = rel(root, p);
    if (r.endsWith('.i18n.yaml')) {
      fail(violations, r, 'retired .i18n.yaml metadata must be removed');
    } else if (r.endsWith('.en.md')) {
      fail(violations, r, 'internal docs/**/*.en.md duplicate must be removed; keep English only on external docs');
    }
  }
}

/**
 * @param {string} root
 * @param {string[]} violations
 */
function checkFeatureIndex(root, violations) {
  const featuresDir = join(root, 'docs/features');
  if (!existsSync(featuresDir)) return;
  const cards = readdirSync(featuresDir)
    .sort()
    .filter((name) => name.endsWith('.md') && !name.endsWith('.en.md') && name !== 'README.md' && name !== '_template.md');
  const indexFile = join(featuresDir, 'README.md');
  if (!existsSync(indexFile)) {
    for (const name of cards) {
      fail(violations, `docs/features/${name}`, 'active feature card requires docs/features/README.md index');
    }
    return;
  }
  const indexText = stripFencesAndCode(read(indexFile));
  const prefix = 'docs/features/';
  /** @type {Set<string>} */
  const linked = new Set();
  for (const m of indexText.matchAll(LINK_RE)) {
    const raw = m[1].replace(/<|>/g, '');
    if (/^[a-z]+:/i.test(raw) || raw.startsWith('//')) continue;
    const { target } = splitMarkdownLink(raw);
    if (!target) continue;
    const resolved = resolveMarkdownTarget(root, indexFile, target, false);
    if (!resolved || resolved.escapedRoot) {
      fail(violations, 'docs/features/README.md', `indexed feature card "${raw}" is invalid`);
      continue;
    }
    const resolvedRel = rel(root, resolved.dest);
    if (!resolvedRel.startsWith(prefix)) continue;
    const cardName = resolvedRel.slice(prefix.length);
    if (!cardName || cardName.includes('/') || !cardName.endsWith('.md')) continue;
    linked.add(cardName);
  }
  for (const name of cards) {
    if (!linked.has(name)) {
      fail(violations, `docs/features/${name}`, 'active feature card is not indexed in docs/features/README.md');
    }
  }
  for (const target of [...linked].sort()) {
    if (!existsSync(join(featuresDir, target))) {
      fail(violations, 'docs/features/README.md', `indexed feature card "${target}" does not exist`);
    }
  }
}

/**
 * @typedef {{ desktopPackages: number, compositionRows: number, forkMarkers: number, npmVersion: string }} ForkVerificationStats
 */

/**
 * Determine whether `root` is the official desktop repository or a fork-guarded fixture
 * where missing vendor pin/tree/assertion artifacts must fail closed instead of skipping.
 * @param {string} root
 * @returns {boolean}
 */
function isForkGuardRequired(root) {
  if (
    existsSync(join(root, 'src/shared/harness-desktop-forks.js'))
    || existsSync(join(root, 'vendor/harness-upstream.json'))
    || existsSync(join(root, 'vendor/deepseek-harness/package.json'))
  ) {
    return true;
  }
  const pkgPath = join(root, 'package.json');
  if (!existsSync(pkgPath)) return false;
  try {
    const pkg = JSON.parse(read(pkgPath));
    return pkg?.name === 'deepseek-harness-desktop';
  } catch {
    return false;
  }
}

/**
 * Load canonical pin reader from `src/shared/harness-upstream.js`.
 * @param {string} root
 * @returns {{ readPin: (rootDir: string) => { repo: string, ref: string, sha: string, npm: string } }}
 */
function loadUpstreamPinModule(root) {
  const rootModule = join(root, 'src/shared/harness-upstream.js');
  if (existsSync(rootModule)) {
    return localRequire(rootModule);
  }
  return localRequire('../src/shared/harness-upstream.js');
}

/**
 * @param {string} root
 * @param {any} mod
 * @param {string[]} violations
 * @returns {ForkVerificationStats | null}
 */
function verifyVendorForks(root, mod, violations) {
  const vendorRoot = join(root, 'vendor/deepseek-harness');
  const vendorPkgPath = join(vendorRoot, 'package.json');
  const upstreamMetaPath = join(root, 'vendor/harness-upstream.json');
  let missingPrerequisite = false;
  if (!existsSync(vendorPkgPath)) {
    fail(violations, 'vendor/deepseek-harness/package.json', 'missing pinned vendor harness package.json; cannot skip fork verification');
    missingPrerequisite = true;
  }
  if (!existsSync(upstreamMetaPath)) {
    fail(violations, 'vendor/harness-upstream.json', 'missing vendor/harness-upstream.json pin; cannot skip fork verification');
    missingPrerequisite = true;
  }
  if (typeof mod.assertDesktopForks !== 'function') {
    fail(violations, 'src/shared/harness-desktop-forks.js', 'assertDesktopForks must be exported as a function');
    missingPrerequisite = true;
  }
  if (missingPrerequisite) return null;

  try {
    const { readPin } = loadUpstreamPinModule(root);
    const pin = readPin(root);
    const result = mod.assertDesktopForks(vendorRoot, pin.npm);
    return {
      desktopPackages: typeof result?.desktopPackages === 'number' ? result.desktopPackages : mod.DESKTOP_PACKAGES.length,
      compositionRows: typeof result?.compositionRows === 'number' ? result.compositionRows : mod.COMPOSITION_ROWS.length,
      forkMarkers: typeof result?.forkMarkers === 'number' ? result.forkMarkers : mod.FORK_FILE_MARKERS.length,
      npmVersion: pin.npm,
    };
  } catch (error) {
    fail(violations, 'src/shared/harness-desktop-forks.js', error instanceof Error ? error.message : String(error));
    return null;
  }
}

/**
 * @param {any[]} markers
 * @param {string[]} violations
 */
function validateForkMarkerEntries(markers, violations) {
  for (const entry of markers) {
    if (!entry?.file || typeof entry.file !== 'string') {
      fail(violations, 'src/shared/harness-desktop-forks.js', 'fork marker entry is missing a valid file path');
      continue;
    }
    const lists = [
      ['includes', entry.includes],
      ['excludes', entry.excludes],
    ];
    for (const [field, value] of lists) {
      if (value === undefined) continue;
      if (!Array.isArray(value)) {
        fail(violations, 'src/shared/harness-desktop-forks.js', `fork marker entry for "${entry.file}" ${field} must be an array`);
        continue;
      }
      for (const token of value) {
        if (typeof token !== 'string' || token.length === 0) {
          fail(violations, 'src/shared/harness-desktop-forks.js', `fork marker entry for "${entry.file}" contains an empty assertion string`);
        }
      }
    }
  }
}

/**
 * @param {string} root
 * @param {string[]} violations
 * @returns {ForkVerificationStats | null}
 */
function checkForkMarkers(root, violations) {
  const forksFile = join(root, 'src/shared/harness-desktop-forks.js');
  if (!existsSync(forksFile)) {
    if (isForkGuardRequired(root)) {
      fail(violations, 'src/shared/harness-desktop-forks.js', 'missing harness-desktop-forks.js in fork-guarded repository');
    }
    return null;
  }
  let mod;
  try {
    mod = localRequire(forksFile);
  } catch (error) {
    fail(
      violations,
      'src/shared/harness-desktop-forks.js',
      `failed to load harness-desktop-forks.js: ${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  }
  if (!mod || typeof mod !== 'object') {
    fail(violations, 'src/shared/harness-desktop-forks.js', 'harness-desktop-forks.js must export an object');
    return null;
  }
  let hasInvalidExport = false;
  if (!Array.isArray(mod.DESKTOP_PACKAGES) || mod.DESKTOP_PACKAGES.length === 0) {
    fail(violations, 'src/shared/harness-desktop-forks.js', 'DESKTOP_PACKAGES must not be empty');
    hasInvalidExport = true;
  }
  if (!Array.isArray(mod.COMPOSITION_ROWS) || mod.COMPOSITION_ROWS.length === 0) {
    fail(violations, 'src/shared/harness-desktop-forks.js', 'COMPOSITION_ROWS must not be empty');
    hasInvalidExport = true;
  }
  if (!Array.isArray(mod.FORK_FILE_MARKERS) || mod.FORK_FILE_MARKERS.length === 0) {
    fail(violations, 'src/shared/harness-desktop-forks.js', 'FORK_FILE_MARKERS must not be empty');
    hasInvalidExport = true;
  }
  if (hasInvalidExport) return null;
  validateForkMarkerEntries(mod.FORK_FILE_MARKERS, violations);
  return verifyVendorForks(root, mod, violations);
}

/** @param {string} r */
function isIgnoredDesignAsset(r) {
  return r.includes('/node_modules/')
    || r.startsWith('src/renderer/openui/')
    || r.startsWith('src/renderer/whale-ui/')
    || r.startsWith('src/renderer/pet-live2d/ort/')
    || r === 'src/renderer/welcome/welcome.js'
    || r === 'src/renderer/pet-live2d/anime4k.js';
}

/** @param {string} text */
function stripCssComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, '');
}

/**
 * @param {string} root
 * @param {string[]} violations
 */
function checkDesignInvariants(root, violations) {
  for (const dir of DESIGN_SCAN_DIRS) {
    for (const p of walk(join(root, dir))) {
      const r = rel(root, p);
      if (isIgnoredDesignAsset(r)) continue;
      if (!r.endsWith('.css') && !r.endsWith('.html')) continue;
      const raw = read(p);
      const text = r.endsWith('.css') ? stripCssComments(raw) : raw.replace(/<!--[\s\S]*?-->/g, '');
      if (!BOOT_VAR_ALLOWED.has(r) && /--boot-/.test(text)) {
        fail(violations, r, 'forbidden --boot-* token outside boot canvas');
      }
      if (!r.endsWith('.css')) continue;
      if (/#(?:2b5cff|6ea8ff|3964fe)\b/i.test(text)) {
        fail(violations, r, 'forbidden parallel blue palette color; use --dsw-alias-* tokens');
      }
      if (/font-weight\s*:\s*650\b/.test(text)) {
        fail(violations, r, 'forbidden font-weight: 650; use 400/500/600/700');
      }
      if (/(?:transition|animation)[^;{}]*backdrop-filter/i.test(text)) {
        fail(violations, r, 'forbidden transition/animation on backdrop-filter; animate opacity/transform only');
      }
      if (!SCROLLBAR_ALLOWED.has(r) && /::-webkit-scrollbar/.test(text)) {
        fail(violations, r, 'forbidden component ::-webkit-scrollbar; use shared src/shared/dsh-webui-tokens.css');
      }
    }
  }
}

/**
 * @param {string} root
 * @param {string[]} violations
 */
function checkRetiredHttpRemote(root, violations) {
  for (const relPath of RETIRED_HTTP_REMOTE_FILES) {
    if (existsSync(join(root, relPath))) {
      fail(violations, relPath, 'retired HTTP RemoteGateway stack file must stay removed');
    }
  }
  for (const dir of ['src', 'mobile/web']) {
    for (const p of walk(join(root, dir))) {
      const r = rel(root, p);
      if (isIgnoredDesignAsset(r) || r === 'mobile/web/chisacode/daemon-client.bundle.js') continue;
      if (!/\.(?:js|mjs|cjs)$/.test(r) || /\.test\.(?:js|mjs|cjs)$/.test(r) || r === 'src/shared/lan.js') continue;
      const text = read(p);
      if (text.includes('http://125.124.85.212:8411')) {
        fail(violations, r, 'retired legacy HTTP relay URL http://125.124.85.212:8411 must not appear in runtime code');
      }
      if (/\bnew\s+RemoteGateway\b/.test(text)) {
        fail(violations, r, 'retired RemoteGateway instantiation must not be reintroduced');
      }
    }
  }
}

/**
 * @param {string} root
 * @param {string[]} violations
 */
function checkAgentContextBudget(root, violations) {
  const agentsPath = join(root, 'AGENTS.md');
  const requiresRoot = existsSync(join(root, 'CLAUDE.md'))
    || existsSync(join(root, 'GEMINI.md'))
    || existsSync(join(root, 'package.json'));
  if (!existsSync(agentsPath)) {
    if (requiresRoot) fail(violations, 'AGENTS.md', 'root AGENTS.md must exist');
  } else {
    const bytes = Buffer.byteLength(read(agentsPath), 'utf8');
    if (bytes > MAX_AGENTS_MD_BYTES) {
      fail(violations, 'AGENTS.md', `root AGENTS.md (${bytes} B) exceeds ${MAX_AGENTS_MD_BYTES} B ratchet limit`);
    }
  }
  for (const shim of ['CLAUDE.md', 'GEMINI.md']) {
    const shimPath = join(root, shim);
    if (!existsSync(shimPath)) {
      if (requiresRoot) fail(violations, shim, 'root agent shim must exist and equal "@AGENTS.md"');
      continue;
    }
    if (read(shimPath).trim() !== '@AGENTS.md') {
      fail(violations, shim, 'root agent shim must remain "@AGENTS.md"');
    }
  }
  for (const forbidden of FORBIDDEN_GLOBAL_AGENT_FILES) {
    if (existsSync(join(root, forbidden))) {
      fail(violations, forbidden, 'unauthorized global agent instruction file must not be added');
    }
  }
  for (const p of walk(join(root, '.cursor/rules'))) {
    if (p.endsWith('.mdc')) {
      fail(violations, rel(root, p), 'pruned .cursor/rules file must not be reintroduced without ablation evidence');
    }
  }
  for (const p of walk(join(root, '.devin/skills'))) {
    if (p.endsWith('.md')) {
      fail(violations, rel(root, p), 'pruned .devin/skills file must not be reintroduced without ablation evidence');
    }
  }
}

/**
 * @param {string} root
 * @param {string[]} violations
 */
function checkNodeVersionPin(root, violations) {
  const nvmrcPath = join(root, '.nvmrc');
  const pkgPath = join(root, 'package.json');
  if (!existsSync(nvmrcPath) || !existsSync(pkgPath)) return;
  const pinned = read(nvmrcPath).trim();
  if (!pinned) {
    fail(violations, '.nvmrc', '.nvmrc must declare a Node version');
    return;
  }
  let enginesNode;
  try {
    enginesNode = JSON.parse(read(pkgPath))?.engines?.node;
  } catch (error) {
    fail(violations, 'package.json', `invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  if (!enginesNode) return;
  try {
    assertNodeVersion(pinned, enginesNode);
  } catch (error) {
    fail(violations, '.nvmrc', `.nvmrc (${pinned}) does not satisfy package.json#engines.node (${enginesNode}): ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * @param {string} text
 * @returns {string | null}
 */
function findPersonalUserPath(text) {
  for (const re of [WIN_USER_PATH_RE, MAC_USER_PATH_RE]) {
    re.lastIndex = 0;
    for (const match of text.matchAll(re)) {
      const user = match[1];
      if (!GENERIC_USER_NAMES.has(user.toLowerCase())) {
        return match[0].trim();
      }
    }
  }
  return null;
}

/**
 * @param {string} root
 * @returns {string[]}
 */
function collectHostLeakScanFiles(root) {
  /** @type {string[]} */
  const files = [];
  for (const name of readdirSync(root).sort()) {
    if (/\.(?:md|js|mjs|cjs)$/i.test(name)) files.push(join(root, name));
  }
  for (const dir of LEAK_SCAN_DIRS) {
    for (const full of walk(join(root, dir))) {
      const r = rel(root, full);
      if (r.includes('/node_modules/') || r.includes('/dist/') || r.includes('/build/') || r.includes('/.tmp/') || r.startsWith('dsh-acp/artifacts/')) continue;
      if (isIgnoredDesignAsset(r) || r.endsWith('.bundle.js') || r.endsWith('.min.js')) continue;
      if (LEAK_SCAN_EXT_RE.test(r)) files.push(full);
    }
  }
  return files;
}

/**
 * @param {string} root
 * @param {string[]} violations
 */
function checkNoLeakedSecretsOrUserPaths(root, violations) {
  for (const full of collectHostLeakScanFiles(root)) {
    const r = rel(root, full);
    if (LEAK_TEST_OR_FIXTURE_RE.test(r)) continue;
    const text = read(full);
    if (OFFER_PAYLOAD_RE.test(text)) {
      fail(violations, r, 'real #offer= pairing payload must not be committed');
    }
    const hit = findPersonalUserPath(text);
    if (hit) {
      fail(violations, r, `hardcoded personal user path "${hit}" must not be committed`);
    }
  }
}

const LAYER_SCAN_DIRS = ['src', 'mobile/web'];
const LAYER_NAMES = [
  'src/main-launcher',
  'src/shared',
  'src/launcher',
  'src/main',
  'src/preload',
  'src/renderer',
  'src/host',
  'mobile/web',
];
const LAYER_IGNORE_FILE_RE = /(?:^|\/)(?:[^/]+\.(?:test|spec|fixture)\.(?:js|mjs|cjs)|[^/]+-test-kit\.cjs|[^/]+\.child\.cjs)$/i;
const LAYER_IMPORT_RE = /(?:require(?:\.resolve)?\s*\(\s*['"`]([^'"`]+)['"`]\s*\)|(?:import|export)\s+(?:[^;'"`]*?\s+from\s+)?['"`]([^'"`]+)['"`]|import\s*\(\s*['"`]([^'"`]+)['"`]\s*\))/g;
const RESOLVE_EXTS = ['', '.js', '.cjs', '.mjs', '/index.js', '/index.cjs', '/index.mjs'];

/** @param {string} relPath */
function layerOfRelPath(relPath) {
  const lower = relPath.toLowerCase();
  for (const layer of LAYER_NAMES) {
    if (lower.startsWith(`${layer}/`)) return layer;
  }
  return null;
}

/**
 * Strip JS line/block comments without altering string or template literals.
 * @param {string} code
 */
function stripJsComments(code) {
  let out = '';
  let i = 0;
  while (i < code.length) {
    const c = code[i];
    const next = code[i + 1];
    if (c === '"' || c === '\'' || c === '`') {
      const quote = c;
      out += c;
      i += 1;
      while (i < code.length) {
        const ch = code[i];
        out += ch;
        i += 1;
        if (ch === '\\' && i < code.length) {
          out += code[i];
          i += 1;
          continue;
        }
        if (ch === quote) break;
      }
      continue;
    }
    if (c === '/' && next === '/') {
      while (i < code.length && code[i] !== '\n') i += 1;
      continue;
    }
    if (c === '/' && next === '*') {
      i += 2;
      while (i < code.length && !(code[i] === '*' && code[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    out += c;
    i += 1;
  }
  return out;
}

/**
 * @param {string} root
 * @returns {Map<string, Set<string>>}
 */
function buildProductionImportGraph(root) {
  /** @type {string[]} */
  const files = [];
  for (const dir of LAYER_SCAN_DIRS) {
    for (const full of walk(join(root, dir))) {
      const r = rel(root, full);
      if (r.includes('/node_modules/') || r.startsWith('src/native/') || r.startsWith('src/whale-ui/')) continue;
      if (isIgnoredDesignAsset(r) || r.endsWith('.bundle.js') || r.endsWith('.min.js')) continue;
      if (!/\.(?:js|mjs|cjs)$/.test(r) || LAYER_IGNORE_FILE_RE.test(r)) continue;
      if (!layerOfRelPath(r)) continue;
      files.push(r);
    }
  }
  const fileSet = new Set(files);
  /** @type {Map<string, Set<string>>} */
  const graph = new Map();

  /**
   * @param {string} fromRel
   * @param {string} spec
   */
  const resolveRel = (fromRel, spec) => {
    if (!spec.startsWith('.')) return null;
    const base = posix.normalize(posix.join(posix.dirname(fromRel), spec.replace(/\\/g, '/')));
    for (const ext of RESOLVE_EXTS) {
      const cand = base + ext;
      if (fileSet.has(cand)) return cand;
      const abs = join(root, cand);
      if (existsSync(abs) && statSync(abs).isFile()) return cand;
    }
    return null;
  };

  for (const f of files.sort()) {
    /** @type {Set<string>} */
    const deps = new Set();
    const text = stripJsComments(read(join(root, f)));
    LAYER_IMPORT_RE.lastIndex = 0;
    for (const match of text.matchAll(LAYER_IMPORT_RE)) {
      const spec = match[1] || match[2] || match[3];
      if (!spec || !spec.startsWith('.')) continue;
      const target = resolveRel(f, spec);
      if (target) deps.add(target);
    }
    graph.set(f, deps);
  }
  return graph;
}

/**
 * Tarjan's strongly connected components algorithm.
 * @param {Map<string, Set<string>>} graph
 * @returns {string[][]}
 */
function findStronglyConnectedComponents(graph) {
  let nextIndex = 0;
  /** @type {Map<string, number>} */
  const index = new Map();
  /** @type {Map<string, number>} */
  const lowlink = new Map();
  /** @type {Set<string>} */
  const onStack = new Set();
  /** @type {string[]} */
  const stack = [];
  /** @type {string[][]} */
  const components = [];

  /** @param {string} v */
  function strongConnect(v) {
    index.set(v, nextIndex);
    lowlink.set(v, nextIndex);
    nextIndex += 1;
    stack.push(v);
    onStack.add(v);

    for (const w of graph.get(v) || []) {
      if (!graph.has(w)) continue;
      if (!index.has(w)) {
        strongConnect(w);
        lowlink.set(v, Math.min(/** @type {number} */ (lowlink.get(v)), /** @type {number} */ (lowlink.get(w))));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(/** @type {number} */ (lowlink.get(v)), /** @type {number} */ (index.get(w))));
      }
    }

    if (lowlink.get(v) === index.get(v)) {
      /** @type {string[]} */
      const comp = [];
      for (;;) {
        const w = /** @type {string} */ (stack.pop());
        onStack.delete(w);
        comp.push(w);
        if (w === v) break;
      }
      if (comp.length > 1) components.push(comp.sort());
    }
  }

  for (const node of graph.keys()) {
    if (!index.has(node)) strongConnect(node);
  }
  return components;
}

/**
 * @param {string} root
 * @param {string[]} violations
 */
function checkCrossLayerCyclesAndRatchet(root, violations) {
  const graph = buildProductionImportGraph(root);
  for (const comp of findStronglyConnectedComponents(graph)) {
    const layers = [...new Set(comp.map(layerOfRelPath).filter(Boolean))].sort();
    if (layers.length > 1) {
      fail(
        violations,
        comp[0],
        `cross-layer dependency cycle across [${layers.join(', ')}]: ${comp.join(' <-> ')}`,
      );
    }
  }

  const baselinePath = join(root, 'scripts/layer-boundary-baseline.json');
  if (!existsSync(baselinePath)) return;
  let baseline;
  try {
    baseline = JSON.parse(read(baselinePath));
  } catch (error) {
    fail(violations, 'scripts/layer-boundary-baseline.json', `invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  const allowedEdges = baseline?.allowedEdges;
  if (!allowedEdges || typeof allowedEdges !== 'object') {
    fail(violations, 'scripts/layer-boundary-baseline.json', 'missing allowedEdges object');
    return;
  }
  for (const [from, targets] of Object.entries(allowedEdges)) {
    if (!Array.isArray(targets)) continue;
    const deps = graph.get(from);
    for (const target of targets) {
      if (!deps || !deps.has(target)) {
        fail(
          violations,
          'scripts/layer-boundary-baseline.json',
          `stale layer-boundary allowlist entry "${from} -> ${target}" no longer exists in code; remove it to tighten the ratchet`,
        );
      }
    }
  }
}

/**
 * @param {string} root
 * @returns {{ violations: string[], forkStats: ForkVerificationStats | null }}
 */
export function collectWithSummary(root) {
  /** @type {string[]} */
  const violations = [];
  checkEslintRulesTested(root, violations);
  checkRetiredDocBloat(root, violations);
  checkFeatureIndex(root, violations);
  const forkStats = checkForkMarkers(root, violations);
  checkDesignInvariants(root, violations);
  checkRetiredHttpRemote(root, violations);
  checkAgentContextBudget(root, violations);
  checkNodeVersionPin(root, violations);
  checkNoLeakedSecretsOrUserPaths(root, violations);
  checkCrossLayerCyclesAndRatchet(root, violations);
  return { violations, forkStats };
}

/**
 * @param {string} root
 * @returns {string[]}
 */
export function collect(root) {
  return collectWithSummary(root).violations;
}

if (isMain(import.meta.url)) {
  const { violations, forkStats } = collectWithSummary(repoRoot());
  if (forkStats) {
    console.log(
      `check-regression-guards: verified ${forkStats.desktopPackages} desktop packages, ${forkStats.compositionRows} composition rows, ${forkStats.forkMarkers} fork markers (pin ${forkStats.npmVersion})`,
    );
  }
  if (violations.length) {
    console.error(`check-regression-guards: ${violations.length} violation(s)`);
    for (const v of violations) console.error(`  ${v}`);
    process.exitCode = 1;
  } else {
    console.log('check-regression-guards: ok');
  }
}
