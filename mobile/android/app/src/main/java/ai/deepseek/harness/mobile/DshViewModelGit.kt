package ai.deepseek.harness.mobile

import ai.deepseek.harness.mobile.pair.*
import ai.deepseek.harness.mobile.remote.*
import ai.deepseek.harness.mobile.ui.*
import androidx.compose.runtime.*
import kotlinx.coroutines.*
import kotlinx.serialization.json.*

private suspend fun DshViewModel.fetchAndPublishGitPanel(
    connection: MobileSessionTransport,
    epoch: Long,
    owner: String,
    cwd: String,
    openedSessionRev: Long,
    expectedPanelRev: Long,
): Boolean {
    fun ownsRequest() =
        epoch == generation &&
            chat.sessionId == owner &&
            sessionRevision == openedSessionRev &&
            currentSession()?.cwd == cwd &&
            panelRevision == expectedPanelRev
    val status = connection.git("git-status", cwd).objectValue()
    if (!ownsRequest()) return false
    require(status["isRepo"]?.let { it is JsonPrimitive && it.booleanOrNull != null } == true) { nativeGitText("Git 状态不可用，请确认桌面端的工作区权限", "Git status is unavailable. Check desktop workspace permissions.") }
    val branches = if (status["isRepo"].flag()) connection.git("git-branch-list", cwd) else obj()
    if (!ownsRequest()) return false
    val entries = if (status["isRepo"].flag()) connection.git("git-status-entries", cwd, obj("includeReview" to true)) else obj()
    if (!ownsRequest()) return false
    val branch = status.string("refName").ifBlank { status.string("branch") }
    val review = entries.objectValue()["review"] as? JsonObject
    require(review == null || review.string("branch").isBlank() || review.string("branch") == branch) {
        nativeGitText("读取变更期间分支已切换，请刷新变更。", "The branch changed while reading changes. Refresh the changes.")
    }
    val wtFilesCount = status["workingTree"].objectValue().objects("files").size
    val entryCount = nativeGitEntries(entries).size
    val legacyStatusCount = (status["stagedCount"].number()?.toInt() ?: 0) +
        (status["unstagedCount"].number()?.toInt() ?: 0) +
        (status["untrackedCount"].number()?.toInt() ?: 0)
    val changeCount = when {
        entryCount > 0 -> entryCount
        wtFilesCount > 0 -> wtFilesCount
        else -> legacyStatusCount
    }
    sessionGitCache[owner] = branch to changeCount
    update { copy(gitBranchSummary = branch, gitChangeCount = changeCount) }
    panelData = obj("status" to status, "branches" to branches, "entries" to entries)
    gitNeedsRefresh = false
    return true
}
internal fun DshViewModel.openGitImpl() = panelAction { connection, epoch ->
    val owner = chat.sessionId
    val revision = panelRevision
    val opened = sessionRevision
    val cwd = currentSession()?.cwd?.takeIf { it.isNotBlank() } ?: error(nativeGitText("当前会话没有文件夹", "The current session has no folder."))
    if (fetchAndPublishGitPanel(connection, epoch, owner, cwd, opened, revision)) {
        cancelGitReview(); gitRemaining = emptyList(); gitCompleted = emptyList()
        panel = "git"
    }
}
internal fun DshViewModel.viewPullRequestImpl() = panelAction { connection, epoch ->
    val owner = chat.sessionId
    val revision = panelRevision
    val cwd = currentSession()?.cwd ?: throw IllegalStateException(nativeGitText("当前会话没有文件夹", "The current session has no folder."))
    val result = connection.git("git-pull-request", cwd).objectValue()
    val pr = (result["pr"] ?: result["value"].objectValue()["pr"]).objectValue()
    val url = pr.string("url")
    require(url.startsWith("https://") || url.startsWith("http://")) { nativeGitText("当前分支没有可查看的 PR", "There is no PR to view for the current branch.") }
    if (epoch == generation && chat.sessionId == owner && currentSession()?.cwd == cwd && panelRevision == revision) externalUrl = url
}
internal fun DshViewModel.gitActionImpl(steps: List<String>, payload: JsonObject = obj(), completed: List<String> = emptyList(), reviewedPR: JsonObject? = null) = panelAction { connection, epoch ->
    check(!cloudViewer) { nativeGitText("你在这个空间只有查看权限，不能修改 Git 仓库。", "You have view-only access in this space and cannot modify the Git repository.") }
    requireNativeGitSelection(steps, payload)
    if ("git-commit" in steps) check(!gitNeedsRefresh) { nativeGitText("请刷新变更后重新确认提交内容。", "Refresh the changes and review the commit contents again.") }
    val revision = panelRevision
    val cwd = currentSession()?.cwd ?: error("当前会话没有文件夹")
    val owner = chat.sessionId
    val opened = sessionRevision
    if (gitSession != owner || gitReviewEpoch != epoch || gitRoot != cwd) { gitDraftTitle = ""; gitDraftBody = "" }
    gitPayload = if ("git-commit" in steps) nativeCommitPayload(payload, panelData["entries"]) else payload
    gitSession = owner; gitRunEpoch = epoch; gitRoot = cwd; gitRemaining = steps; gitCompleted = completed
    fun stillCurrent() = epoch == generation && sessionRevision == opened && chat.sessionId == owner &&
        currentSession()?.cwd == cwd && panelRevision == revision
    for (step in steps) {
        if (!stillCurrent()) return@panelAction
        if (step == "git-create-change-request" && reviewedPR == null) {
            gitReviewEpoch = epoch
            gitReviewRevision++
            gitDraftCandidate = null
            gitReview = true
            return@panelAction
        }
        val request = when (step) {
            "git-create-change-request" -> obj("input" to reviewedPR)
            "git-commit" -> gitPayload
            "git-create-branch" -> obj("name" to payload.string("name"))
            "git-push" -> obj()
            else -> payload
        }
        // Never repeat a commit on a consumed snapshot, even if a later push or status read fails.
        if (step == "git-commit") gitNeedsRefresh = true
        val result = connection.git(step, cwd, request).objectValue()
        if (!stillCurrent()) return@panelAction
        require(result.string("status") != "confirmation_required") { nativeGitText("请先创建并切换工作分支，再执行此操作", "Create and switch to a work branch before continuing.") }
        if (step == "git-create-branch" && "git-commit" in steps) gitPayload = commitOnCreatedBranch(gitPayload, result)
        if (step == "git-commit") {
            requireNativeCommitReceipt(result)
            gitCommitRevision++
        }
        gitCompleted = gitCompleted + step
        gitRemaining = gitRemaining.drop(1)
    }
    if (!stillCurrent()) return@panelAction
    sessionGitCache.remove(owner)
    panel = "git"
    val resultPanel = panelRevision
    try {
        if (fetchAndPublishGitPanel(connection, epoch, owner, cwd, opened, resultPanel)) report(nativeGitText("Git 操作完成", "Git operation completed."))
    } catch (failure: Throwable) {
        if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
        if (epoch == generation && sessionRevision == opened && panelRevision == resultPanel && currentSession()?.cwd == cwd) {
            gitNeedsRefresh = true
            update { copy(gitBranchSummary = "", gitChangeCount = 0) }
            panelError = nativeGitText("Git 操作已完成，但未能重新读取状态。请刷新变更。", "The Git operation completed, but status could not be refreshed. Refresh the changes.")
        }
    }
}
internal fun DshViewModel.cancelGitReviewImpl() {
    if (desktopReturnPanel == "git") desktopReturnPanel = ""
    gitReview = false
    gitReviewRevision++
    gitDraftCandidate = null
}
private fun DshViewModel.ownsGitReview() = gitReview && gitReviewEpoch == generation && chat.sessionId == gitSession && currentSession()?.cwd == gitRoot
internal fun DshViewModel.generateGitDraftImpl() = panelAction { connection, epoch ->
    require(ownsGitReview()) { "电脑或会话已切换，请重新打开 Git" }
    val revision = gitReviewRevision
    val cwd = currentSession()?.cwd ?: error("当前会话没有文件夹")
    try {
        val result = connection.git("git-generate-change-request-draft", cwd, obj()).objectValue()
        if (epoch == generation && ownsGitReview() && revision == gitReviewRevision) gitDraftCandidate = result
    } catch (failure: Throwable) {
        if (failure is CancellationException && failure !is TimeoutCancellationException) throw failure
        val unsupported = failure.message?.trim() == "Unsupported git action: git-generate-change-request-draft"
        val msg = if (unsupported) {
            nativeGitText("当前桌面端不支持仅生成 PR 草稿", "This desktop version does not support generating a PR draft without creating it.")
        } else {
            formatRpcError(failure, nativeGitText("无法生成 PR 草稿，请重试。", "Could not generate the PR draft. Please try again."))
        }
        if (epoch == generation && ownsGitReview() && revision == gitReviewRevision) {
            panelError = msg
            report(msg)
        }
    }
}
internal fun DshViewModel.applyGitDraftImpl() {
    if (!ownsGitReview() || panelBusy) return
    val candidate = gitDraftCandidate ?: return
    gitDraftTitle = candidate.string("title")
    gitDraftBody = candidate.string("body")
    gitDraftCandidate = null
}
internal fun DshViewModel.confirmGitReviewImpl() {
    if (panelBusy || chat.offline) return
    if (!ownsGitReview()) { cancelGitReview(); report(nativeGitText("电脑或会话已切换，请重新打开 Git", "The computer or session changed. Reopen Git.")); return }
    if (gitDraftTitle.isBlank()) return
    val reviewed = obj("title" to gitDraftTitle.trim(), "body" to gitDraftBody, "preserveProvided" to true)
    cancelGitReview()
    gitAction(gitRemaining, gitPayload, gitCompleted, reviewed)
}
internal fun DshViewModel.retryGitImpl() {
    if (gitRunEpoch != generation || chat.sessionId != gitSession || currentSession()?.cwd != gitRoot) { report(nativeGitText("电脑或工作区已切换，请重新打开 Git", "The computer or workspace changed. Reopen Git.")); return }
    val completed = gitCompleted
    val remaining = gitRemaining
    gitAction(remaining, gitPayload, completed)
}
