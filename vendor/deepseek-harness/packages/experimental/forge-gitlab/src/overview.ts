/**
 * GitLab writes and reads of the merge request overview: pipeline retries, review requests, reviewer candidates, rebases,
 * and automatic merges.
 */

import type {
  AutoMergeRequest, BranchUpdateRequest, ChangeRequestRef, ChangeRequestSnapshot, ForgeActionFailure, ForgeFailure,
  ForgeRerunRequest, ForgeReviewerCandidate, ForgeReviewersRequest,
} from '@deepseek-ai/dsh-experimental-forge'
import { z } from 'zod'
import type { GitLabApi } from './api.ts'
import { avatarUrlOf, checkedProject, mergeRequestPath } from './urls.ts'

/** Most accounts one candidate listing returns. */
const CANDIDATES = 20

/** Reviewers read before a review request; more than GitLab's paid tiers usually assign. */
const REVIEWERS = 100

/** Global id of a CI pipeline, which names the rerun of its jobs. */
const PIPELINE = /^gid:\/\/gitlab\/Ci::Pipeline\/([1-9]\d{0,17})$/

/** The merge request's reviewers and whether it takes more than one; variables `path` and `iid` are strings. */
export const REVIEWERS_QUERY = `query($path: ID!, $iid: String!) {
  project(fullPath: $path) { mergeRequest(iid: $iid) { allowsMultipleReviewers reviewers(first: ${REVIEWERS}) { nodes { id username } } } }
}`

/** Add reviewers by username; variables `path`, `iid`, and `usernames` name them. */
export const SET_REVIEWERS_MUTATION = `mutation($path: ID!, $iid: String!, $usernames: [String!]!) {
  mergeRequestSetReviewers(input: { projectPath: $path, iid: $iid, reviewerUsernames: $usernames, operationMode: APPEND }) { errors }
}`

/** Ask a reviewer for another review; variables `path`, `iid`, and `user`, the reviewer's global id. */
export const REREVIEW_MUTATION = `mutation($path: ID!, $iid: String!, $user: UserID!) {
  mergeRequestReviewerRereview(input: { projectPath: $path, iid: $iid, userId: $user }) { errors }
}`

/** Accounts that match a search and the merge request's author; variables `path`, `iid`, and `search` are strings. */
export const CANDIDATES_QUERY = `query($path: ID!, $iid: String!, $search: String!) {
  project(fullPath: $path) { autocompleteUsers(search: $search) { username name avatarUrl } mergeRequest(iid: $iid) { author { username } } }
}`

/**
 * Turn on the automatic merge that waits for every merge check; variables `path`, `iid`, and `sha`, the head commit, are
 * strings, and `squash` is a boolean.
 */
export const AUTO_MERGE_MUTATION = `mutation($path: ID!, $iid: String!, $sha: String!, $squash: Boolean!) {
  mergeRequestAccept(input: { projectPath: $path, iid: $iid, sha: $sha, squash: $squash, strategy: MERGE_WHEN_CHECKS_PASS }) {
    errors
  }
}`

/** The error with which `mergeRequestAccept` refuses a `sha` that is not the head commit; GitLab gives it no code. */
const HEAD_MOVED = /merge-head is not at the anticipated SHA/i

const reviewersSchema = z.object({
  project: z.object({
    mergeRequest: z.object({
      allowsMultipleReviewers: z.boolean(),
      reviewers: z.object({ nodes: z.array(z.object({ id: z.string(), username: z.string() })) }),
    }).nullable(),
  }).nullable(),
})

const candidatesSchema = z.object({
  project: z.object({
    autocompleteUsers: z.array(z.object({ username: z.string(), name: z.string(), avatarUrl: z.string().nullable() })).nullable(),
    mergeRequest: z.object({ author: z.object({ username: z.string() }).nullable() }).nullable(),
  }).nullable(),
})

/**
 * Retry the head pipeline when it has failed jobs and none pending. GitLab retries a pipeline's failed and cancelled jobs
 * together, so every job names its pipeline as its rerun; the head is read first through `read`, and a head other than
 * `request.headSha` is refused with `stale`.
 * @param api - GitLab writes.
 * @param read - reads the merge request's status with all its checks.
 * @param ref - merge request, with a project path already checked for inlining.
 * @param request - the head commit whose checks the user saw.
 * @param signal - cancellation of the read and the retries.
 * @returns undefined once GitLab accepted every retry, or why it did not.
 */
export async function rerunGitLabChecks(
  api: GitLabApi, read: () => Promise<ChangeRequestSnapshot | ForgeFailure>, ref: ChangeRequestRef, request: ForgeRerunRequest,
  signal: AbortSignal,
): Promise<ForgeActionFailure | undefined> {
  const snapshot = await read()
  if ('code' in snapshot) return { code: snapshot.code === 'unauthenticated' ? 'unauthenticated' : 'failed', message: snapshot.message }
  if (snapshot.headSha.toLowerCase() !== request.headSha.toLowerCase()) {
    return { code: 'stale', message: `合并请求有新的提交，请刷新后重试。` }
  }
  const failed = new Set<string>()
  const running = new Set<string>()
  for (const check of snapshot.checks) {
    const pipeline = check.rerun === null ? undefined : PIPELINE.exec(check.rerun)?.[1]
    if (pipeline === undefined) continue
    if (check.state === 'failure') failed.add(pipeline)
    else if (check.state === 'pending') running.add(pipeline)
  }
  const pipelines = [...failed].filter(pipeline => !running.has(pipeline))
  if (pipelines.length === 0) {
    return { code: 'failed', message: failed.size === 0 ? '没有可重试的失败 GitLab 作业。'
      : '头部流水线仍在运行作业；等结束后再重试失败作业' }
  }
  const project = encodeURIComponent(checkedProject(ref))
  for (const pipeline of pipelines) {
    const retried = await api.write(ref.repository.host, ['-X', 'POST', `projects/${project}/pipelines/${pipeline}/retry`], signal)
    if (!retried.ok) return retried.failure
  }
  return undefined
}

/**
 * Request reviews, adding to GitLab's reviewers. Accounts that are not reviewers yet are added by username; a reviewer
 * named again is asked for another review. GitLab 不支持团队审查人, and a merge request that takes one reviewer,
 * as on GitLab's free tier, refuses a second before anything is sent.
 * @param api - GitLab reads and writes.
 * @param ref - merge request, with a project path already checked for inlining.
 * @param request - the reviewers to ask.
 * @param signal - cancellation of every request.
 * @returns undefined once GitLab accepted every request, or why it refused; a refused second review request follows
 * accepted earlier ones.
 */
export async function requestGitLabReviews(
  api: GitLabApi, ref: ChangeRequestRef, request: ForgeReviewersRequest, signal: AbortSignal,
): Promise<ForgeActionFailure | undefined> {
  if (request.reviewers.length === 0) return { code: 'failed', message: '请至少指定一位审查人。' }
  if (request.reviewers.some(reviewer => reviewer.kind === 'team')) return { code: 'failed', message: 'GitLab 不支持团队审查人' }
  const host = ref.repository.host
  const variables = { path: checkedProject(ref), iid: String(ref.number) }
  const read = await api.graphql(host, REVIEWERS_QUERY, variables, signal)
  if (!read.ok) return { code: read.failure.code === 'unauthenticated' ? 'unauthenticated' : 'failed', message: read.failure.message }
  const merge = reviewersSchema.safeParse(read.body).data?.project?.mergeRequest
  if (merge == null) return { code: 'failed', message: 'GitLab 返回了无法识别的内容，请稍后重试。' }
  const current = new Map(merge.reviewers.nodes.map(reviewer => [reviewer.username.toLowerCase(), reviewer.id]))
  const again = [...new Set(request.reviewers.flatMap(reviewer => current.get(reviewer.login.toLowerCase()) ?? []))]
  const added: string[] = []
  for (const { login } of request.reviewers) {
    const key = login.toLowerCase()
    if (!current.has(key) && !added.some(entry => entry.toLowerCase() === key)) added.push(login)
  }
  if (!merge.allowsMultipleReviewers && current.size + added.length > 1) {
    return { code: 'failed', message: '此 GitLab 合并请求仅支持一名审查人；请在 GitLab 上更改审查人' }
  }
  if (added.length > 0) {
    const set = await api.mutate(host, SET_REVIEWERS_MUTATION, { ...variables, usernames: added }, 'mergeRequestSetReviewers', signal)
    if (!('ok' in set)) return set
  }
  for (const user of again) {
    const asked = await api.mutate(host, REREVIEW_MUTATION, { ...variables, user }, 'mergeRequestReviewerRereview', signal)
    if (!('ok' in asked)) return asked
  }
  return undefined
}

/**
 * List accounts a review can be requested from: GitLab's matches for `query` among the users who can see the project,
 * without the author. GitLab suggests no reviewers on its free tier, so no account is marked suggested.
 * @param api - GitLab reads.
 * @param ref - merge request, with a project path already checked for inlining.
 * @param query - text the login or name contains.
 * @param signal - cancellation of the read.
 * @returns at most 20 accounts, each with an absolute avatar URL, or why GitLab did not list them.
 */
export async function gitLabReviewerCandidates(
  api: GitLabApi, ref: ChangeRequestRef, query: string, signal: AbortSignal,
): Promise<readonly ForgeReviewerCandidate[] | ForgeFailure> {
  const host = ref.repository.host
  const variables = { path: checkedProject(ref), iid: String(ref.number), search: query.trim() }
  const read = await api.graphql(host, CANDIDATES_QUERY, variables, signal)
  if (!read.ok) return read.failure
  const project = candidatesSchema.safeParse(read.body).data?.project
  if (project === undefined) return { code: 'unavailable', message: 'GitLab 返回了无法识别的内容，请稍后重试。' }
  if (project === null) return { code: 'not-found', message: `无法访问项目 ${checkedProject(ref)}，请检查项目路径或权限。` }
  const author = project.mergeRequest?.author?.username.toLowerCase()
  return (project.autocompleteUsers ?? []).filter(user => user.username.toLowerCase() !== author).slice(0, CANDIDATES).map(user => ({
    login: user.username, name: user.name, suggested: false,
    avatarUrl: avatarUrlOf(host, user.avatarUrl),
  }))
}

/**
 * Rebase the head branch onto the target branch. GitLab names no head commit in a rebase request, so the merge request is
 * read first and the rebase is refused with `stale` once its head is another commit; a push between the read and the
 * request is rebased too. GitLab rebases in the background and answers once it accepted the rebase.
 * @param api - GitLab reads and writes.
 * @param ref - merge request, with a project path already checked for inlining.
 * @param request - update method and the head commit the user confirmed.
 * @param signal - cancellation of the read and the request.
 * @returns undefined once GitLab accepted the rebase, `stale` when the head moved, or why GitLab refused.
 */
export async function updateGitLabBranch(
  api: GitLabApi, ref: ChangeRequestRef, request: BranchUpdateRequest, signal: AbortSignal,
): Promise<ForgeActionFailure | undefined> {
  if (request.method !== 'rebase') return { code: 'failed', message: 'GitLab 仅通过变基更新合并请求分支' }
  const host = ref.repository.host
  const read = await api.rest(host, `${mergeRequestPath(ref)}?include_rebase_in_progress=true`, signal)
  if (!read.ok) return { code: read.failure.code === 'unauthenticated' ? 'unauthenticated' : 'failed', message: read.failure.message }
  const merge = z.object({ sha: z.string(), rebase_in_progress: z.boolean().optional() }).safeParse(read.body)
  if (!merge.success) return { code: 'failed', message: 'GitLab 返回了无法识别的内容，请稍后重试。' }
  if (merge.data.sha.toLowerCase() !== request.headSha.toLowerCase()) {
    return { code: 'stale', message: `合并请求有新的提交，请刷新后重试。` }
  }
  if (merge.data.rebase_in_progress === true) return { code: 'failed', message: 'GitLab 已在变基该合并请求' }
  const rebased = await api.write(host, ['-X', 'PUT', `${mergeRequestPath(ref)}/rebase`], signal)
  return rebased.ok ? undefined : rebased.failure
}

/**
 * Turn GitLab's automatic merge of a merge request on or off, each through one request that is never sent again.
 * Turning it on calls the GraphQL `mergeRequestAccept` mutation with the strategy that waits for every merge check, the
 * confirmed head as `sha`, and `squash` for the squash method; the strategy keeps GitLab from merging at once and from
 * adding the merge request to a merge train. GitLab's refusal of a `sha` that is not the head is `stale`, and every
 * other error it lists is `failed`, such as an automatic merge that is already on. Turning it off posts REST
 * `cancel_auto_merge`, which GitLab answers with HTTP 409 for a merge request whose automatic merge is off.
 * @param api - GitLab writes.
 * @param ref - merge request, with a project path already checked for inlining.
 * @param request - whether to turn the automatic merge on, with the merge method and the head commit the user confirmed.
 * @param signal - cancellation of the request.
 * @returns undefined once GitLab accepted the request; `stale` when the head moved, `failed` when GitLab refused, and
 * `unknown` when its answer does not show whether it applied the request.
 */
export async function setGitLabAutoMerge(
  api: GitLabApi, ref: ChangeRequestRef, request: AutoMergeRequest, signal: AbortSignal,
): Promise<ForgeActionFailure | undefined> {
  const host = ref.repository.host
  if (!request.enabled) {
    const cancelled = await api.write(host, ['-X', 'POST', `${mergeRequestPath(ref)}/cancel_auto_merge`], signal)
    return cancelled.ok ? undefined : cancelled.failure
  }
  const variables = { path: checkedProject(ref), iid: String(ref.number), sha: request.headSha, squash: request.method === 'squash' }
  const accepted = await api.mutate(host, AUTO_MERGE_MUTATION, variables, 'mergeRequestAccept', signal)
  if ('ok' in accepted) return undefined
  return accepted.code === 'failed' && HEAD_MOVED.test(accepted.message) ? { code: 'stale', message: accepted.message } : accepted
}
