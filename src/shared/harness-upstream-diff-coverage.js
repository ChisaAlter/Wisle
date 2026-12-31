'use strict';

const { spawnSync } = require('node:child_process');
const { readPin } = require('./harness-upstream');

// Explicit, reviewed waivers for non-behavioral or non-text upstream changes
// under vendor/deepseek-harness/. Every entry must specify a concrete file path
// (or narrow RegExp pattern) and a non-empty rationale.
/** @type {Array<{ file?: string, pattern?: RegExp, reason: string }>} */
const NON_BEHAVIORAL_UPSTREAM_DIFFS = [
  { pattern: /^\.agents\/notes\/archived\/testing\/2026-09-26-review-diff-performance-gate(?:\.i18n\.yaml|(?:\.zh)?\.md)$/, reason: 'Archived review diff performance notes and translation metadata.' },
  { file: '.agents/notes/README.i18n.yaml', reason: 'Translation metadata for the fork note index.' },
  { pattern: /^\.agents\/notes\/implemented\/architecture\/2026-09-14-deepseek-account-login(?:\.zh)?\.md$/, reason: 'Desktop account login architecture notes.' },
  { pattern: /^docs\/(?:config-catalog|tool-catalog|subsystems\/(?:core|persistence|session|skills|user-questions|workspace))(?:\.zh)?\.md$/, reason: 'Bilingual catalog and subsystem documentation for the desktop features.' },
  { pattern: /^packages\/client\/ui-(?:agent-preset|approval|attachment|settings|settings-general|settings-models|settings-session-log|settings-subagent|sidebar-right|workspace)\/README(?:\.zh)?\.md$/, reason: 'Package guides for desktop controls and layout.' },
  { pattern: /^packages\/(?:context\/harness-dev-context|core\/(?:agent|session|tools)|deliverables\/tool-present|extensions\/ui-cordis|host\/directory-picker|interaction\/user-approval|llm\/(?:llm-deepseek-account|llm-deepseek|llm|token-meter)|session-query\/session-log-export|session\/session-persistence-jsonl|test-support\/client-runtime|workspace\/workspace)\/README(?:\.zh)?\.md$/, reason: 'Package guides for desktop host services and plugin integration.' },
  { pattern: /^packages\/(?:client\/ui-brand-official|session-query\/session-log-export)\/README\.i18n\.yaml$/, reason: 'Translation metadata for the desktop package guides.' },
  { file: 'packages/preset/agent-preset/skills/dsh-doc/references/packages.md', reason: 'Package reference index includes the desktop package.' },
  { pattern: /^(?:(?:\.github|docs|examples|native\/system|packages(?:\/experimental|\/schedule|\/web)?|scripts|vendor|website)\/)?AGENTS\.md$/, reason: 'Module guidance uses the shared Wisle contribution workflow.' },
  { pattern: /^\.agents\/notes\/(?:(?:implemented\/)?AGENTS|README(?:\.zh)?)\.md$/, reason: 'Agent note navigation and maintenance guidance.' },
  { pattern: /^\.agents\/skills\/dsh-doc-writing\/references\/(?:review|website-sync)\.md$/, reason: 'Upstream documentation review and website instructions.' },
  { file: 'THIRD_PARTY_NOTICES.md', reason: 'Remove the obsolete patch reference in acknowledgements.' },
  { pattern: /^packages\/(?:boot\/app-boot|subagent\/subagent)\/README\.(?:i18n\.yaml|(?:zh\.)?md)$/, reason: 'Bilingual description of projection and worktree removal; the runtime files have their own markers.' },
  { pattern: /^\.agents\/skills\/dsh-(?:archive-agent-notes|code-review|doc-standards|doc-writing|find-simplifications|pre-push-checks|prose-standard)\/SKILL\.md$/, reason: 'Documentation and review guidance for contributors.' },
  { pattern: /^(?:\.agents\/notes\/implemented\/architecture\/2026-08-19-sidebar-tabs-dshbot-origin|docs\/(?:cookbook\/adding-a-conversation-node|testing))\.(?:i18n\.yaml|(?:zh\.)?md)$/, reason: 'Bilingual documentation links and their paired translation metadata.' },
  { pattern: /^packages\/(?:api\/session-controller|fs\/tool-fs)\/README\.(?:i18n\.yaml|(?:zh\.)?md)$/, reason: 'Desktop cross-references in package guides and paired translation metadata.' },
  { pattern: /^packages\/client\/ui-(?:approval|attachment|chat|conversation|deliverables|primitives)\/README\.i18n\.yaml$/, reason: 'Translation metadata paired with the corresponding client package guides.' },
  { pattern: /^packages\/client\/ui-(?:reference|user-questions)\/README\.(?:i18n\.yaml|(?:zh\.)?md)$/, reason: 'Bilingual guides and pairing metadata for session labels and question controls.' },
  { pattern: /^packages\/context\/session-reference\/README\.(?:i18n\.yaml|(?:zh\.)?md)$/, reason: 'Bilingual guide and pairing metadata for localized session candidate search.' },
  { pattern: /^docs\/subsystems\/session-reference\.(?:i18n\.yaml|(?:zh\.)?md)$/, reason: 'Session reference search API documentation and translation metadata.' },
  { file: 'DESKTOP-FORK.md', reason: 'Colocated Wisle desktop fork reconciliation and sync runbook.' },
  { file: 'pnpm-lock.yaml', reason: 'Generated workspace dependency lockfile refreshed for desktop packages.' },
  { file: 'packages/client/ui-brand-official/src/client/assets/breach-atlas.webp', reason: 'Binary raster artwork asset for the home pixel whale; not text-assertable.' },
  { file: '.agents/notes/implemented/architecture/2026-08-14-web-motion-presence-and-recipes.i18n.yaml', reason: 'Vendored architecture note i18n metadata; no runtime behavior.' },
  { file: '.agents/notes/implemented/architecture/2026-08-14-web-motion-presence-and-recipes.md', reason: 'Vendored architecture note documentation; no runtime behavior.' },
  { file: '.agents/notes/implemented/architecture/2026-08-14-web-motion-presence-and-recipes.zh.md', reason: 'Vendored architecture note documentation (zh); no runtime behavior.' },
  { file: '.agents/skills/dsh-client-ui-ux/SKILL.md', reason: 'Vendored agent skill documentation; no runtime behavior.' },
  { file: '.agents/skills/dsh-client-ui-ux/references/alignment.md', reason: 'Vendored agent skill reference doc; no runtime behavior.' },
  { file: '.agents/skills/dsh-client-ui-ux/references/icons.md', reason: 'Vendored agent skill reference doc; no runtime behavior.' },
  { file: '.agents/skills/dsh-client-ui-ux/references/spacing.md', reason: 'Vendored agent skill reference doc; no runtime behavior.' },
  { file: '.agents/skills/dsh-official-plugin-artwork/SKILL.md', reason: 'Vendored agent skill documentation; no runtime behavior.' },
  { file: '.agents/skills/dsh-responsive-ui/SKILL.md', reason: 'Vendored agent skill documentation; no runtime behavior.' },
  { file: 'docs/defensive-patterns/client-components.md', reason: 'Vendored client defensive-patterns doc; no runtime behavior.' },
  { file: 'docs/defensive-patterns/client-components.zh.md', reason: 'Vendored client defensive-patterns doc (zh); no runtime behavior.' },
  { file: 'docs/persistence-catalog.i18n.yaml', reason: 'Vendored persistence catalog i18n metadata; no runtime behavior.' },
  { file: 'docs/persistence-catalog.md', reason: 'Vendored persistence catalog documentation; no runtime behavior.' },
  { file: 'docs/persistence-catalog.zh.md', reason: 'Vendored persistence catalog documentation (zh); no runtime behavior.' },
  { file: 'docs/persistence-schema.json', reason: 'Vendored persistence catalog schema metadata; no runtime behavior.' },
  { file: 'packages/bundle/web-app/README.md', reason: 'Vendored package README; no runtime behavior.' },
  { file: 'packages/bundle/web-app/README.zh.md', reason: 'Vendored package README (zh); no runtime behavior.' },
  { file: 'packages/client/AGENTS.md', reason: 'Vendored package agent notes; no runtime behavior.' },
  { file: 'packages/client/README.md', reason: 'Vendored package README; no runtime behavior.' },
  { file: 'packages/client/README.zh.md', reason: 'Vendored package README (zh); no runtime behavior.' },
  { file: 'packages/client/ui-brand-official/README.md', reason: 'Vendored package README; no runtime behavior.' },
  { file: 'packages/client/ui-brand-official/README.zh.md', reason: 'Vendored package README (zh); no runtime behavior.' },
  { file: 'packages/client/ui-chat/README.md', reason: 'Vendored package README; no runtime behavior.' },
  { file: 'packages/client/ui-chat/README.zh.md', reason: 'Vendored package README (zh); no runtime behavior.' },
  { file: 'packages/client/ui-commands/README.md', reason: 'Vendored package README; no runtime behavior.' },
  { file: 'packages/client/ui-commands/README.zh.md', reason: 'Vendored package README (zh); no runtime behavior.' },
  { file: 'packages/client/ui-conversation/README.md', reason: 'Vendored package README; no runtime behavior.' },
  { file: 'packages/client/ui-conversation/README.zh.md', reason: 'Vendored package README (zh); no runtime behavior.' },
  { file: 'packages/client/ui-deliverables/README.md', reason: 'Vendored package README; no runtime behavior.' },
  { file: 'packages/client/ui-deliverables/README.zh.md', reason: 'Vendored package README (zh); no runtime behavior.' },
  { file: 'packages/client/ui-dockkit/README.md', reason: 'Vendored package README; no runtime behavior.' },
  { file: 'packages/client/ui-dockkit/README.zh.md', reason: 'Vendored package README (zh); no runtime behavior.' },
  { file: 'packages/client/ui-input-trigger/README.md', reason: 'Vendored package README; no runtime behavior.' },
  { file: 'packages/client/ui-input-trigger/README.zh.md', reason: 'Vendored package README (zh); no runtime behavior.' },
  { file: 'packages/client/ui-jobs/README.md', reason: 'Vendored package README; no runtime behavior.' },
  { file: 'packages/client/ui-jobs/README.zh.md', reason: 'Vendored package README (zh); no runtime behavior.' },
  { file: 'packages/client/ui-layout/README.md', reason: 'Vendored package README; no runtime behavior.' },
  { file: 'packages/client/ui-layout/README.zh.md', reason: 'Vendored package README (zh); no runtime behavior.' },
  { file: 'packages/client/ui-model-selection/README.md', reason: 'Vendored package README; no runtime behavior.' },
  { file: 'packages/client/ui-model-selection/README.zh.md', reason: 'Vendored package README (zh); no runtime behavior.' },
  { pattern: /^packages\/client\/ui-open-in-app\/README\.(?:i18n\.yaml|(?:zh\.)?md)$/, reason: 'Bilingual description of the Session titlebar icon and application menu behavior.' },
  { file: 'packages/client/ui-plan/README.md', reason: 'Vendored package README; no runtime behavior.' },
  { file: 'packages/client/ui-plan/README.zh.md', reason: 'Vendored package README (zh); no runtime behavior.' },
  { file: 'packages/client/ui-primitives/README.md', reason: 'Vendored package README; no runtime behavior.' },
  { file: 'packages/client/ui-primitives/README.zh.md', reason: 'Vendored package README (zh); no runtime behavior.' },
  { file: 'packages/client/ui-schedule/README.md', reason: 'Vendored package README; no runtime behavior.' },
  { file: 'packages/client/ui-schedule/README.zh.md', reason: 'Vendored package README (zh); no runtime behavior.' },
  { file: 'packages/client/ui-session-panel/README.i18n.yaml', reason: 'Vendored package README i18n metadata; no runtime behavior.' },
  { file: 'packages/client/ui-session-panel/README.md', reason: 'Vendored package README; no runtime behavior.' },
  { file: 'packages/client/ui-session-panel/README.zh.md', reason: 'Vendored package README (zh); no runtime behavior.' },
  { file: 'packages/client/ui-settings-account/README.md', reason: 'Vendored package README; no runtime behavior.' },
  { file: 'packages/client/ui-settings-account/README.zh.md', reason: 'Vendored package README (zh); no runtime behavior.' },
  { file: 'packages/client/ui-settings-general/README.md', reason: 'Vendored package README; no runtime behavior.' },
  { file: 'packages/client/ui-sidebar/README.md', reason: 'Vendored package README; no runtime behavior.' },
  { file: 'packages/client/ui-sidebar/README.zh.md', reason: 'Vendored package README (zh); no runtime behavior.' },
  { file: 'packages/client/ui-subagent/README.md', reason: 'Vendored package README; no runtime behavior.' },
  { file: 'packages/client/ui-subagent/README.zh.md', reason: 'Vendored package README (zh); no runtime behavior.' },
  { file: 'packages/client/web/README.md', reason: 'Vendored package README; no runtime behavior.' },
  { file: 'packages/client/web/README.zh.md', reason: 'Vendored package README (zh); no runtime behavior.' },
];

const VENDOR_HARNESS_PREFIX = 'vendor/deepseek-harness/';
const UPSTREAM_PIN_PATH = 'vendor/harness-upstream.json';
const TEST_OR_SNAPSHOT_RE = /(?:^|\/)(?:tests|__tests__|snapshots|__snapshots__|benchmarks)\/|\.(?:spec|test|e2e|bench)\.[cm]?[jt]sx?$/;

/**
 * @param {string} cwd
 * @param {string[]} args
 * @returns {{ status: number, stdout: string, stderr: string }}
 */
function runGit(cwd, args) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    shell: false,
    maxBuffer: 32 * 1024 * 1024,
  });
  return {
    status: result.status ?? -1,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
  };
}

/**
 * Validates that every waiver entry carries a concrete target and non-empty reason.
 * @param {Array<{ file?: string, pattern?: RegExp, reason?: string }>} allowlist
 */
function assertValidNonBehavioralAllowlist(allowlist) {
  if (!Array.isArray(allowlist)) {
    throw new Error('NON_BEHAVIORAL_UPSTREAM_DIFFS must be an array');
  }
  for (let i = 0; i < allowlist.length; i += 1) {
    const entry = allowlist[i];
    if (!entry || typeof entry !== 'object') {
      throw new Error(`NON_BEHAVIORAL_UPSTREAM_DIFFS[${i}] must be an object`);
    }
    const hasFile = typeof entry.file === 'string' && entry.file.trim().length > 0;
    const hasPattern = entry.pattern instanceof RegExp;
    if (!hasFile && !hasPattern) {
      throw new Error(`NON_BEHAVIORAL_UPSTREAM_DIFFS[${i}] must specify a non-empty file path or RegExp pattern`);
    }
    if (typeof entry.reason !== 'string' || entry.reason.trim().length === 0) {
      throw new Error(`NON_BEHAVIORAL_UPSTREAM_DIFFS[${i}] (${entry.file || entry.pattern}) is missing a non-empty reason`);
    }
  }
}

/**
 * @param {string} relPath
 * @param {Array<{ file?: string, pattern?: RegExp, reason: string }>} allowlist
 * @returns {boolean}
 */
function isNonBehavioralWaived(relPath, allowlist) {
  for (const entry of allowlist) {
    if (typeof entry.file === 'string' && entry.file === relPath) return true;
    if (entry.pattern instanceof RegExp && entry.pattern.test(relPath)) return true;
  }
  return false;
}

/**
 * @param {string} repoRoot
 * @param {string | undefined} requestedBaseline
 * @param {(cwd: string, args: string[]) => { status: number, stdout: string, stderr: string }} git
 * @returns {{ skipped: true, reason: string } | { skipped: false, baseline: string }}
 */
function resolveBaselineCommit(repoRoot, requestedBaseline, git) {
  const inside = git(repoRoot, ['rev-parse', '--is-inside-work-tree']);
  if (inside.status !== 0 || inside.stdout.trim() !== 'true') {
    return { skipped: true, reason: 'not a git repository' };
  }
  if (requestedBaseline) {
    const exists = git(repoRoot, ['cat-file', '-e', `${requestedBaseline}^{commit}`]);
    if (exists.status !== 0) {
      return { skipped: true, reason: `baseline commit ${requestedBaseline} is absent` };
    }
    return { skipped: false, baseline: requestedBaseline };
  }
  const logResult = git(repoRoot, ['log', '--first-parent', '-n', '1', '--format=%H', '--', UPSTREAM_PIN_PATH]);
  const baseline = logResult.status === 0 ? logResult.stdout.trim() : '';
  if (!baseline) {
    return { skipped: true, reason: `no git history found for ${UPSTREAM_PIN_PATH}` };
  }
  const shallow = git(repoRoot, ['rev-parse', '--is-shallow-repository']);
  if (shallow.status === 0 && shallow.stdout.trim() === 'true') {
    const hasParent = git(repoRoot, ['rev-parse', '--verify', `${baseline}^`]);
    if (hasParent.status !== 0) {
      return { skipped: true, reason: 'shallow clone missing baseline commit history' };
    }
  }
  return { skipped: false, baseline };
}

/**
 * During sync the pin moves before its desktop commit exists. Only exclude
 * exact upstream entries. An unstaged edit has a zero object ID in git diff
 * and must still be reviewed, even if the staged copy matched upstream.
 * @param {string} repoRoot
 * @param {string} baseline
 * @param {typeof runGit} git
 */
function pendingUpstreamEntries(repoRoot, baseline, git) {
  const entries = new Map();
  if (git(repoRoot, ['diff', '--quiet', baseline, '--', UPSTREAM_PIN_PATH]).status !== 1) return entries;
  const { sha } = readPin(repoRoot);
  const tree = git(repoRoot, ['ls-tree', '-r', '-z', sha]);
  if (tree.status !== 0) return entries;
  for (const row of tree.stdout.split('\0')) {
    if (!row) continue;
    const tab = row.indexOf('\t');
    const [mode, , oid] = row.slice(0, tab).split(' ');
    entries.set(row.slice(tab + 1), `${mode} ${oid}`);
  }
  return entries;
}

/**
 * @param {string} repoRoot
 * @param {string} baseline
 * @param {typeof runGit} git
 * @returns {Set<string>}
 */
function collectChangedVendorFiles(repoRoot, baseline, git) {
  const diffResult = git(repoRoot, [
    'diff', '--raw', '--no-abbrev', '--no-renames', '-z', '--diff-filter=ACMT',
    baseline, '--', 'vendor/deepseek-harness',
  ]);
  if (diffResult.status !== 0) {
    throw new Error(`git diff against upstream baseline ${baseline} failed: ${(diffResult.stderr || diffResult.stdout).trim()}`);
  }

  const untrackedResult = git(repoRoot, [
    'ls-files', '-z', '--others', '--exclude-standard',
    '--', 'vendor/deepseek-harness',
  ]);
  if (untrackedResult.status !== 0) {
    throw new Error(`git ls-files under vendor/deepseek-harness failed: ${(untrackedResult.stderr || untrackedResult.stdout).trim()}`);
  }

  const upstream = pendingUpstreamEntries(repoRoot, baseline, git);
  const changedSet = new Set();
  const records = diffResult.stdout.split('\0');
  for (let i = 0; i + 1 < records.length; i += 2) {
    const [, mode, , oid] = records[i].split(' ');
    const file = records[i + 1].slice(VENDOR_HARNESS_PREFIX.length);
    if (upstream.get(file) !== `${mode} ${oid}`) changedSet.add(file);
  }
  for (const file of untrackedResult.stdout.split('\0')) {
    if (file.startsWith(VENDOR_HARNESS_PREFIX)) changedSet.add(file.slice(VENDOR_HARNESS_PREFIX.length));
  }
  return changedSet;
}

/**
 * @param {Set<string>} changedSet
 * @param {Array<{ dir: string }>} desktopPackages
 * @param {Array<{ file: string }>} forkMarkers
 * @param {Array<{ file?: string, pattern?: RegExp, reason: string }>} nonBehavioralDiffs
 * @returns {string[]}
 */
function findUnguardedFiles(changedSet, desktopPackages, forkMarkers, nonBehavioralDiffs) {
  const desktopPrefixes = desktopPackages.map((pkg) => `${pkg.dir}/`);
  const guardedFiles = new Set(forkMarkers.map((marker) => marker.file));
  const unguarded = [];

  for (const relPath of [...changedSet].sort()) {
    if (desktopPrefixes.some((prefix) => relPath.startsWith(prefix))) continue;
    if (TEST_OR_SNAPSHOT_RE.test(relPath)) continue;
    if (guardedFiles.has(relPath)) continue;
    if (isNonBehavioralWaived(relPath, nonBehavioralDiffs)) continue;
    unguarded.push(relPath);
  }
  return unguarded;
}

/**
 * Verifies that every modified non-test, non-snapshot upstream file under
 * vendor/deepseek-harness/ since the pinned sync baseline is either owned by
 * DESKTOP_PACKAGES, recorded in FORK_FILE_MARKERS, or explicitly waived with a
 * rationale in NON_BEHAVIORAL_UPSTREAM_DIFFS.
 *
 * Skips git-history comparison gracefully only when the repository is not a
 * git checkout or is a shallow clone missing the baseline commit object.
 *
 * @param {string} repoRoot
 * @param {{
 *   baselineCommit?: string,
 *   desktopPackages: Array<{ dir: string }>,
 *   forkMarkers: Array<{ file: string }>,
 *   nonBehavioralDiffs?: typeof NON_BEHAVIORAL_UPSTREAM_DIFFS,
 *   git?: (cwd: string, args: string[]) => { status: number, stdout: string, stderr: string },
 * }} options
 * @returns {{ skipped: boolean, reason?: string, baseline?: string, checked?: number }}
 */
function runUpstreamDiffCoverage(repoRoot, options) {
  const nonBehavioralDiffs = options.nonBehavioralDiffs || NON_BEHAVIORAL_UPSTREAM_DIFFS;
  const git = options.git || runGit;

  assertValidNonBehavioralAllowlist(nonBehavioralDiffs);

  const resolution = resolveBaselineCommit(repoRoot, options.baselineCommit, git);
  if (resolution.skipped) {
    return resolution;
  }

  const changedSet = collectChangedVendorFiles(repoRoot, resolution.baseline, git);
  const unguarded = findUnguardedFiles(
    changedSet,
    options.desktopPackages,
    options.forkMarkers,
    nonBehavioralDiffs,
  );

  if (unguarded.length > 0) {
    throw new Error(
      `unguarded upstream modifications under vendor/deepseek-harness/ (${unguarded.length} file${unguarded.length === 1 ? '' : 's'} not in DESKTOP_PACKAGES, FORK_FILE_MARKERS, or NON_BEHAVIORAL_UPSTREAM_DIFFS):\n${unguarded.map((p) => `  - ${p}`).join('\n')}`,
    );
  }

  return { skipped: false, baseline: resolution.baseline, checked: changedSet.size };
}

module.exports = {
  NON_BEHAVIORAL_UPSTREAM_DIFFS,
  runUpstreamDiffCoverage,
};
