'use strict';

const path = require('path');
const { atomicWriteFileSync, withOwnedTempDir } = require('../shared/fs-safe');

/**
 * @typedef {{
 *   asCwd: (cwd: any) => string | null,
 *   safeRefName: (value: any) => string | null,
 *   fail: (error: string) => any,
 *   ok: (data: Record<string, any>) => Record<string, any>,
 *   runGit: (cwd: string, args: string[], opts?: any) => Promise<any>,
 *   runGitWithProgress: (cwd: string, args: string[], emit: (e: any) => void, opts?: any) => Promise<any>,
 *   run: (cmd: string, args: string[], cwd: string, opts?: any) => Promise<any>,
 *   selectProviderContext: (root: string) => Promise<any>,
 *   changeRequestTerms: (provider: any) => any,
 *   resolvePushRemoteName: (root: string, branch: string) => Promise<string | null>,
 *   invalidateReadContext: (root: string) => void,
 *   gitFailureMessage: (res: any, fallback: string) => string,
 *   lookupOpenPullRequest: (root: string, branch: string) => Promise<any>,
 *   resolveBranchHeadContext: (root: string, branch: string, targetRepo: any) => Promise<any>,
 *   rememberLastKnownPr: (key: string, entry: any) => void,
 *   resolvePrBaseBranch: (root: string, branch: string, hasUpstream: boolean, targetRepo: any) => Promise<string>,
 *   collectRangeContext: (root: string, rangeSpec: string) => Promise<any>,
 *   generatePrContent: (opts: any) => Promise<any>,
 *   readPrTemplate: (root: string, ref: string) => Promise<string>,
 *   readPullRequest: (root: string, branch: string, targetRepo: any) => Promise<any>,
 *   GIT_UNAVAILABLE: string,
 *   COMMIT_TIMEOUT_MS: number,
 * }} BranchPrDeps
 */

/**
 * @param {BranchPrDeps} deps
 * @param {string} root
 * @param {string} branch
 * @param {(event: any) => void} emit
 */
async function validateAndPushBranch(deps, root, branch, emit) {
  const refCheck = await deps.runGit(root, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]);
  if (refCheck.code !== 0) {
    return { error: deps.fail(`Branch "${branch}" does not exist in this repository.`) };
  }

  const selected = await deps.selectProviderContext(root);
  const terms = deps.changeRequestTerms(selected?.provider);
  if (selected?.provider?.kind !== 'github') {
    const providerLabel = selected?.provider?.name || selected?.provider?.kind || 'this remote';
    return {
      error: deps.fail(`Creating a ${terms.singular} for ${providerLabel} is not supported yet (requires GitHub via gh).`),
    };
  }

  const remote = await deps.resolvePushRemoteName(root, branch);
  if (!remote) {
    return { error: deps.fail('Cannot push because no git remote is configured for this repository.') };
  }

  emit({ kind: 'phase', title: `Pushing ${branch}...` });
  deps.invalidateReadContext(root);
  const pushed = await deps.runGitWithProgress(
    root,
    ['push', '-u', remote, `refs/heads/${branch}:refs/heads/${branch}`],
    emit,
    { timeoutMs: deps.COMMIT_TIMEOUT_MS },
  );
  if (pushed.missing) return { error: deps.fail(deps.GIT_UNAVAILABLE) };
  if (pushed.timedOut) return { error: deps.fail('Git command timed out.') };
  if (pushed.code !== 0) return { error: deps.fail(deps.gitFailureMessage(pushed, 'git push failed.')) };
  return { remote, terms };
}

/**
 * @param {BranchPrDeps} deps
 * @param {string} root
 * @param {string} branch
 * @param {string} branchKey
 */
async function lookupExistingBranchPr(deps, root, branch, branchKey) {
  const existingLookup = await deps.lookupOpenPullRequest(root, branch);
  const targetRepository = existingLookup.targetRepository;
  const headContext = existingLookup.headContext
    || await deps.resolveBranchHeadContext(root, branch, targetRepository);

  if (existingLookup.failed) {
    return { error: deps.fail('Could not look up existing pull requests (gh failed). Try again.') };
  }
  const existing = existingLookup.pr;
  if (existing) {
    deps.rememberLastKnownPr(branchKey, {
      pr: existing,
      upstreamRef: headContext.upstreamRef,
      headBranch: headContext.headBranch,
      remoteName: headContext.remoteName,
      headRemoteUrlKey: headContext.headRemoteUrlKey,
      targetRepositoryUrlKey: headContext.targetRepositoryUrlKey,
    });
  }
  if (existing && existing.state === 'open' && existing.url) {
    return {
      existingResponse: deps.ok({
        status: 'opened_existing',
        url: existing.url,
        number: existing.number,
        title: existing.title,
        branch,
        skipped: true,
      }),
    };
  }
  return { targetRepository, headContext };
}

/**
 * @param {BranchPrDeps} deps
 * @param {{ root: string, branch: string, remote: string, baseBranch: string, input: any, terms: any, emit: (e: any) => void }} ctx
 */
async function resolvePrTitleAndBody(deps, ctx) {
  const { root, branch, remote, baseBranch, input, terms, emit } = ctx;
  const providedTitle = typeof input?.title === 'string' ? input.title.trim() : '';
  const providedBody = typeof input?.body === 'string' ? input.body : '';
  if (Boolean(input?.preserveProvided) && providedTitle) {
    return { title: providedTitle, body: providedBody };
  }
  emit({ kind: 'phase', title: `Generating ${terms.shortLabel} content...` });
  const remoteCheck = await deps.runGit(root, ['rev-parse', '--verify', '--quiet', `${remote}/${baseBranch}`]);
  const baseRangeRef = remoteCheck.code === 0 ? `${remote}/${baseBranch}` : baseBranch;
  const range = await deps.collectRangeContext(root, `${baseRangeRef}..refs/heads/${branch}`);
  const generated = await deps.generatePrContent({
    ...range,
    fallbackTitle: providedTitle || branch,
    changeRequestTemplate: await deps.readPrTemplate(root, baseRangeRef),
  });
  if (generated.error) return { error: deps.fail(generated.error) };
  return { title: generated.title, body: generated.body };
}

/**
 * @param {BranchPrDeps} deps
 * @param {{ root: string, branch: string, branchKey: string, baseBranch: string, title: string, body: string, targetRepository: any, headContext: any, terms: any, emit: (e: any) => void }} ctx
 */
async function createAndRecordBranchPr(deps, ctx) {
  const { root, branch, branchKey, baseBranch, title, body, targetRepository, headContext, terms, emit } = ctx;
  emit({ kind: 'phase', title: `Creating ${terms.singular}...` });
  const headSelector = headContext.preferredHeadSelector;
  const created = await withOwnedTempDir('dshd-pr-body-', async (dir) => {
    const bodyFile = path.join(dir, 'pr-body.md');
    atomicWriteFileSync(bodyFile, body, { encoding: 'utf8' });
    const prArgs = ['pr', 'create', '--repo', targetRepository.url, '--title', title, '--body-file', bodyFile, '--head', headSelector];
    if (baseBranch) prArgs.push('--base', baseBranch);
    return deps.run('gh', prArgs, root, { timeoutMs: deps.COMMIT_TIMEOUT_MS });
  });
  if (created.missing) return deps.fail('gh is unavailable.');
  if (created.code !== 0) return deps.fail(created.stderr.trim() || created.stdout.trim() || 'gh pr create failed.');

  const viewed = await deps.readPullRequest(root, branch, targetRepository);
  const url = viewed?.url || created.stdout.trim().split(/\r?\n/).filter(Boolean).at(-1);
  if (viewed?.url && typeof viewed.number === 'number' && viewed.number > 0) {
    deps.rememberLastKnownPr(branchKey, {
      pr: viewed,
      upstreamRef: headContext.upstreamRef,
      headBranch: headContext.headBranch,
      remoteName: headContext.remoteName,
      headRemoteUrlKey: headContext.headRemoteUrlKey,
      targetRepositoryUrlKey: headContext.targetRepositoryUrlKey,
    });
  }
  return deps.ok({
    status: 'created',
    url,
    number: viewed?.number,
    title: viewed?.title || title,
    branch,
    baseBranch,
  });
}

/**
 * Push a specific local branch (e.g. a project integration branch) and create
 * or reuse an open GitHub pull request without touching the main workspace HEAD.
 * @param {BranchPrDeps} deps
 * @param {string} cwd
 * @param {{ branch: string, baseBranch?: string, title?: string, body?: string, preserveProvided?: boolean }} input
 * @param {(event: object) => void} [onProgress]
 */
async function publishBranchPullRequest(deps, cwd, input, onProgress) {
  const emit = typeof onProgress === 'function' ? onProgress : () => {};
  const root = deps.asCwd(cwd);
  if (!root) return deps.fail('Git status is unavailable.');
  const branch = deps.safeRefName(input?.branch);
  if (!branch) return deps.fail('Invalid target branch name.');

  const pushed = await validateAndPushBranch(deps, root, branch, emit);
  if (pushed.error) return pushed.error;

  const branchKey = `${root}\u0000${branch}`;
  const existing = await lookupExistingBranchPr(deps, root, branch, branchKey);
  if (existing.error) return existing.error;
  if (existing.existingResponse) return existing.existingResponse;

  const { targetRepository, headContext } = existing;
  const requestedBase = typeof input?.baseBranch === 'string' && input.baseBranch.trim()
    ? deps.safeRefName(input.baseBranch.trim())
    : '';
  const baseBranch = requestedBase
    || await deps.resolvePrBaseBranch(root, branch, true, targetRepository);

  const content = await resolvePrTitleAndBody(deps, {
    root, branch, remote: pushed.remote || '', baseBranch, input, terms: pushed.terms, emit,
  });
  if (content.error) return content.error;
  if (!content.title) return deps.fail('Change request title is required.');
  if (!targetRepository) return deps.fail('Could not resolve the pull request target repository.');

  return createAndRecordBranchPr(deps, {
    root,
    branch,
    branchKey,
    baseBranch,
    title: content.title,
    body: content.body,
    targetRepository,
    headContext,
    terms: pushed.terms,
    emit,
  });
}

module.exports = publishBranchPullRequest;
